/**
 * WorxArt Electron 主进程
 * - 生产：启动本地 Express，数据存安装目录下 data/
 * - 开发：HOYA_DEV=1 时加载 Vite(5173)，数据仍用项目 data/（方便调试）
 */
const { app, BrowserWindow, dialog } = require('electron')
const { autoUpdater } = require('electron-updater')
const path = require('path')
const fs = require('fs')
const http = require('http')

const { DEFAULT_PORT } = require('../server/default-port.cjs')

const isDev = process.env.HOYA_DEV === '1'
const PORT = String(process.env.PORT || DEFAULT_PORT)

let mainWindow = null
let httpServer = null

function getProjectRoot() {
  if (!app.isPackaged) return path.join(__dirname, '..')
  // 打包后应用代码在 app.asar 内，与 node_modules 同上下文，require 才能解析依赖
  return app.getAppPath()
}

function getInstallDir() {
  if (!app.isPackaged) return getProjectRoot()
  return path.dirname(app.getPath('exe'))
}

function getDataDir() {
  if (!app.isPackaged || isDev) {
    return path.join(getProjectRoot(), 'data')
  }
  const installData = path.join(getInstallDir(), 'data')
  const legacyData = path.join(app.getPath('userData'), 'data')
  if (!fs.existsSync(installData) && fs.existsSync(legacyData)) {
    try {
      fs.cpSync(legacyData, installData, { recursive: true })
    } catch (err) {
      console.error('[hoya] 迁移旧数据失败，继续使用 AppData：', err.message)
      return legacyData
    }
  }
  return installData
}

function getConfigExamplePath() {
  const candidates = [
    path.join(getProjectRoot(), 'data', 'config.example.json'),
    path.join(process.resourcesPath, 'data', 'config.example.json'),
    path.join(__dirname, '..', 'data', 'config.example.json'),
  ]
  return candidates.find((p) => fs.existsSync(p))
}

function ensureDataDir(dataDir) {
  fs.mkdirSync(path.join(dataDir, 'images'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'refs'), { recursive: true })
  const recordsFile = path.join(dataDir, 'records.json')
  const configFile = path.join(dataDir, 'config.json')
  // 仅初始化缺失文件，绝不覆盖已有用户数据
  if (!fs.existsSync(recordsFile)) fs.writeFileSync(recordsFile, '[]')
  if (!fs.existsSync(configFile)) {
    const example = getConfigExamplePath()
    if (example) fs.copyFileSync(example, configFile)
    else fs.writeFileSync(configFile, JSON.stringify({ twelveKey: '' }, null, 2))
  }
}

function waitForServer(maxMs = 30000) {
  const url = `http://127.0.0.1:${PORT}/api/config`
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(url, (res) => {
        res.resume()
        if (res.statusCode && res.statusCode < 500) resolve()
        else retry()
      })
      req.on('error', retry)
      req.setTimeout(2000, () => { req.destroy(); retry() })
    }
    const retry = () => {
      if (Date.now() - start > maxMs) reject(new Error('服务启动超时'))
      else setTimeout(tick, 400)
    }
    tick()
  })
}

function startServer() {
  const root = getProjectRoot()
  const dataDir = getDataDir()
  ensureDataDir(dataDir)
  const serverPath = path.join(root, 'server', 'index.cjs')
  if (!fs.existsSync(serverPath)) {
    return Promise.reject(new Error('找不到 server/index.cjs：' + serverPath))
  }

  process.env.HOYA_APP_ROOT = root
  process.env.HOYA_DATA_DIR = dataDir
  process.env.PORT = PORT

  try {
    // 主进程内加载服务，避免 ELECTRON_RUN_AS_NODE 子进程无法解析 asar 内 node_modules
    const mod = require(serverPath)
    httpServer = mod?.server ?? null
  } catch (err) {
    const msg = err?.message || String(err)
    return Promise.reject(new Error('服务加载失败：' + msg))
  }

  return waitForServer().catch((err) => {
    if (httpServer) {
      try { httpServer.close() } catch { /* ignore */ }
      httpServer = null
    }
    return Promise.reject(err)
  })
}

function stopServer() {
  if (!httpServer) return
  try { httpServer.close() } catch { /* ignore */ }
  httpServer = null
}

function createWindow() {
  const url = isDev ? 'http://localhost:5173' : `http://127.0.0.1:${PORT}`

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 680,
    title: 'WorxArt',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.loadURL(url)

  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  }

  mainWindow.on('closed', () => { mainWindow = null })
}

function setupAutoUpdater() {
  if (!app.isPackaged) return
  // 独立发行版：未配置更新源（HOYA_UPDATE_URL）时完全跳过 updater，
  // 避免 electron-updater 找不到 app-update.yml 时的反复报错
  if (!process.env.HOYA_UPDATE_URL) return

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  autoUpdater.setFeedURL({ provider: 'generic', url: process.env.HOYA_UPDATE_URL })

  autoUpdater.on('update-downloaded', () => {
    dialog.showMessageBox({
      type: 'info',
      title: 'WorxArt 更新',
      message: '新版本已下载，重启应用后生效。',
      buttons: ['立即重启', '稍后'],
    }).then(({ response }) => {
      if (response === 0) autoUpdater.quitAndInstall()
    })
  })

  autoUpdater.on('error', (err) => console.error('[autoUpdater]', err.message))

  setTimeout(() => {
    autoUpdater.checkForUpdates().catch((e) => console.error('[autoUpdater]', e.message))
  }, 5000)
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(async () => {
    try {
      await startServer()
      createWindow()
      setupAutoUpdater()
    } catch (err) {
      dialog.showErrorBox('WorxArt 启动失败', String(err.message || err))
      app.quit()
    }
  })

  app.on('before-quit', stopServer)
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}

/* =====================================================================
 * 「视频转剧本」Python 侧车管理补丁（duanju sidecar patch）
 * - app ready 后 spawn duanju_web venv 的 uvicorn（127.0.0.1:8330）
 * - 轮询 /api/health 记录就绪态
 * - 崩溃自动重启：1 分钟内上限 3 次，超出放弃（下次启动重试）
 * - will-quit 终止子进程树
 * ===================================================================== */
const { spawn } = require('child_process')

// 开发机回退：通过环境变量指定（打包版走内嵌 runtime/，不会用到这两项）
const DUANJU_DEV_CWD = process.env.WORXART_DEV_CWD || 'duanju_web'
const DUANJU_DEV_PYTHON = process.env.WORXART_DEV_PYTHON || 'python'
const DUANJU_PORT = 8330
const DUANJU_HEALTH_URL = `http://127.0.0.1:${DUANJU_PORT}/api/health`
const DUANJU_RESTART_WINDOW_MS = 60 * 1000
const DUANJU_RESTART_LIMIT = 3
const DUANJU_HF_ENDPOINT = 'https://hf-mirror.com' // Whisper 模型首次下载走国内镜像

/**
 * 解析侧车运行时：
 * 1) 内嵌模式（安装包离线自包含）：{installDir}\runtime\ 下有 python.exe + duanju_web/server.py
 *    —— python/ 为 embeddable 解释器，pylibs/ 为 site-packages（python313._pth 已指向 ../pylibs），
 *       ffmpeg/ 为静态单文件（通过 PATH 注入侧车子进程）
 * 2) 回退模式（开发机）：上方硬编码的 venv 路径
 */
function resolveDuanjuRuntime() {
  const installDir = getInstallDir()
  // 候选根：安装根目录（原始布局）与 resources 目录（electron-builder extraResources 布局）
  const runtimeRoots = [
    path.join(installDir, 'runtime'),
    path.join(process.resourcesPath || '', 'runtime'),
  ]
  const root = runtimeRoots.find((r) =>
    r && fs.existsSync(path.join(r, 'python', 'python.exe')) &&
    fs.existsSync(path.join(r, 'duanju_web', 'server.py')))
  if (root) {
    return {
      mode: 'embedded',
      python: path.join(root, 'python', 'python.exe'),
      cwd: path.join(root, 'duanju_web'),
      pylibs: path.join(root, 'pylibs'),
      ffmpeg: path.join(root, 'ffmpeg'),
      modelDir: path.join(root, 'models', 'faster-whisper-small'),
    }
  }
  return { mode: 'dev-fallback', python: DUANJU_DEV_PYTHON, cwd: DUANJU_DEV_CWD, pylibs: null, ffmpeg: null }
}

let duanjuChild = null
let duanjuStopping = false
let duanjuRestartTimes = []
let duanjuHealthLogged = false

function duanjuLog(msg) {
  console.log(`[duanju-sidecar] ${msg}`)
}

function duanjuLogToFile(msg) {
  try {
    const logPath = path.join(getInstallDir(), 'duanju-sidecar.log')
    const line = `[${new Date().toISOString()}] ${msg}\n`
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 5 * 1024 * 1024) {
      fs.writeFileSync(logPath, line)
    } else {
      fs.appendFileSync(logPath, line)
    }
  } catch { /* 日志失败不影响主流程 */ }
}

/** 就绪探测：轮询 /api/health */
function pollDuanjuHealth(maxMs = 120000) {
  const start = Date.now()
  return new Promise((resolve) => {
    const tick = () => {
      const req = http.get(DUANJU_HEALTH_URL, (res) => {
        res.resume()
        if (res.statusCode && res.statusCode < 500) {
          if (!duanjuHealthLogged) {
            duanjuHealthLogged = true
            duanjuLog(`侧车就绪：${DUANJU_HEALTH_URL}`)
            duanjuLogToFile(`ready (${res.statusCode})`)
          }
          resolve(true)
        } else {
          retry()
        }
      })
      req.on('error', retry)
      req.setTimeout(2000, () => { req.destroy(); retry() })
    }
    const retry = () => {
      if (Date.now() - start > maxMs) resolve(false)
      else setTimeout(tick, 1000)
    }
    tick()
  })
}

function startDuanjuSidecar() {
  if (duanjuStopping) return

  // 服务已在运行（用户手动启动等场景）则不重复拉起
  const precheck = http.get(DUANJU_HEALTH_URL, (res) => {
    res.resume()
    duanjuLog(`检测到 8330 端口已有服务（HTTP ${res.statusCode}），跳过 spawn`)
    duanjuLogToFile('already-running, skip spawn')
  })
  precheck.on('error', () => spawnDuanju())
  precheck.setTimeout(1500, () => { precheck.destroy(); spawnDuanju() })
}

function spawnDuanju() {
  const rt = resolveDuanjuRuntime()
  duanjuLog(`spawn (${rt.mode}): ${rt.python} -m uvicorn server:app --host 127.0.0.1 --port ${DUANJU_PORT}`)
  duanjuLogToFile(`spawn mode=${rt.mode} python=${rt.python} cwd=${rt.cwd}`)

  // 侧车子进程环境：内嵌模式注入 pylibs 与 ffmpeg，Whisper 走 hf-mirror
  const childEnv = Object.assign({}, process.env, {
    HF_ENDPOINT: process.env.HF_ENDPOINT || DUANJU_HF_ENDPOINT,
  })
  if (rt.modelDir && fs.existsSync(path.join(rt.modelDir, 'model.bin'))) {
    childEnv.DUANJU_MODEL_DIR = rt.modelDir
  }
  if (rt.mode === 'embedded') {
    childEnv.PYTHONPATH = rt.pylibs
    childEnv.PATH = rt.ffmpeg + path.delimiter + (process.env.PATH || '')
  }

  try {
    duanjuChild = spawn(
      rt.python,
      ['-m', 'uvicorn', 'server:app', '--host', '127.0.0.1', '--port', String(DUANJU_PORT)],
      { cwd: rt.cwd, windowsHide: true, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] }
    )
  } catch (err) {
    duanjuLog(`spawn 失败：${err.message}`)
    duanjuLogToFile(`spawn-failed: ${err.message}`)
    return
  }

  duanjuChild.stdout?.on('data', (d) => duanjuLogToFile('stdout: ' + String(d).trim()))
  duanjuChild.stderr?.on('data', (d) => duanjuLogToFile('stderr: ' + String(d).trim()))

  duanjuChild.on('exit', (code, signal) => {
    duanjuLog(`侧车退出 code=${code} signal=${signal}`)
    duanjuLogToFile(`exit code=${code} signal=${signal}`)
    duanjuChild = null
    duanjuHealthLogged = false
    if (duanjuStopping) return

    // 崩溃自动重启（滚动 1 分钟窗口内限 3 次）
    const now = Date.now()
    duanjuRestartTimes = duanjuRestartTimes.filter((t) => now - t < DUANJU_RESTART_WINDOW_MS)
    if (duanjuRestartTimes.length >= DUANJU_RESTART_LIMIT) {
      duanjuLog(`1 分钟内重启已达 ${DUANJU_RESTART_LIMIT} 次，放弃（下次启动应用时重试）`)
      duanjuLogToFile('restart-limit-reached, give up')
      return
    }
    duanjuRestartTimes.push(now)
    duanjuLog('1 秒后自动重启侧车…')
    setTimeout(() => startDuanjuSidecar(), 1000)
  })

  duanjuChild.on('error', (err) => {
    duanjuLog(`子进程错误：${err.message}`)
    duanjuLogToFile(`child-error: ${err.message}`)
  })

  pollDuanjuHealth()
}

/** 终止侧车子进程树（Windows 用 taskkill /T 确保连带 uvicorn 工作线程） */
function stopDuanjuSidecar() {
  duanjuStopping = true
  if (!duanjuChild) return
  const pid = duanjuChild.pid
  duanjuLog(`终止侧车进程树 pid=${pid}`)
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    } else {
      duanjuChild.kill('SIGTERM')
    }
  } catch (err) {
    duanjuLog(`终止失败：${err.message}`)
  }
  duanjuChild = null
}

app.whenReady().then(() => {
  startDuanjuSidecar()
})
app.on('will-quit', () => {
  stopDuanjuSidecar()
})
/* ===== duanju sidecar patch end ===== */
