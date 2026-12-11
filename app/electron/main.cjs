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
