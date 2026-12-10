<div align="center">

# WorxArt

**多模型 AI 图像创作平台** —— 桌面版（Windows）

![version](https://img.shields.io/badge/version-1.6.2-blue)
![electron](https://img.shields.io/badge/electron-33-47848F)
![license](https://img.shields.io/badge/license-proprietary-lightgrey)

[功能](#-功能) · [目录结构](#-目录结构) · [开发](#-开发) · [打包](#-打包)

</div>

---

## 📖 简介

WorxArt 是一个本地优先的 AI 生图工作台：聚合多家生图服务商（GPT-Image / Nano / Grok / MJ 系），
内置任务队列、作品库、画布视图与「视频转剧本」侧车（Python + FastAPI + faster-whisper）。

## ✨ 功能

- **生图**：多家服务商统一接入，按已配置的 Key 自动出选项
- **任务**：队列化提交、进度轮询、崩溃自动重启（1 分钟内上限 3 次）
- **资产**：作品库检索、缩略图、压缩归档
- **画布**：与 open-canvas 无限画布集成
- **视频转剧本**：内嵌 Python 侧车（127.0.0.1:8330），faster-whisper 转写

## 📁 目录结构

```
hoya-ai/
├── app/          # Electron 应用源码
│   ├── electron/ # 主进程（窗口、侧车管理、更新）
│   ├── dist/     # 前端构建产物（直接使用，无需二次构建）
│   ├── server/   # 本地 Express 服务（作品记录、压缩、缩略图、画布 API）
│   └── build/    # 打包资源（icon.ico）
├── pkgsrc/       # Electron resources 资源（config.example.json 等）
└── runtime/      # 内嵌 Python 运行时（embeddable python + pylibs + duanju_web + ffmpeg + whisper 模型）
```

## 🛠 开发

```bash
cd app
npm install
# 加载 Vite 开发前端（需另行启动 Vite:5173）
set HOYA_DEV=1 && electron .
```

## 📦 打包

```bash
cd app
npm install
npx electron-builder --win nsis
# 产物：dist-pack/WorxArt-1.6.2-setup.exe
```

安装包为离线自包含：`runtime/`（Python 侧车 + 依赖）与 `data/config.example.json`
经 `extraResources` 注入 resources 目录，主进程自动探测 `resources/runtime` 与安装根目录
`runtime/` 两种布局。

> ⚠️ **runtime 二进制说明**：本仓库按通用 git 策略不含编译二进制（`*.pyd/*.dll/*.exe`），
> 因此仓库中的 `runtime/pylibs` 缺少编译层。打包时需从一份完整参考环境回填
> （参考打包机：`E:\剧镜\runtime\pylibs` 的同名包目录，版本与本仓库 pydantic 2.14.1 等一致），
> 回填后 `runtime/python/python.exe -c "import fastapi, faster_whisper, cv2"` 全部通过即为完整。
> Release 页的安装包已包含完整 runtime。Whisper 模型不随包分发，首次转写时经 hf-mirror 自动下载。

## 🔑 API Key

应用内右上角「设置 API Key」填写各服务商 Key，仅保存在本机 `data/config.json`。

## 📄 许可证

专有项目，仅供内部使用。
