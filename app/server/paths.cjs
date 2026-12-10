const path = require('path')

/** 应用根目录（含 dist、server） */
function getAppRoot() {
  return process.env.HOYA_APP_ROOT || path.join(__dirname, '..')
}

/** 用户数据目录（config、records、images），Electron 下为 AppData */
function getDataDir() {
  if (process.env.HOYA_DATA_DIR) return process.env.HOYA_DATA_DIR
  return path.join(getAppRoot(), 'data')
}

module.exports = { getAppRoot, getDataDir }
