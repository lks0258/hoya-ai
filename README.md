<div align="center">

# WorxArt

**多模型 AI 图像创作平台** —— 桌面版（Windows）· 第三代

![version](https://img.shields.io/badge/version-3.0.0-blue)
![electron](https://img.shields.io/badge/electron-33-47848F)
![license](https://img.shields.io/badge/license-proprietary-lightgrey)

[功能](#-功能) · [目录结构](#-目录结构) · [开发](#-开发) · [打包](#-打包)

</div>

---

## 📖 简介

WorxArt 是一个本地优先的 AI 生图工作台：聚合多家生图服务商（GPT-Image / Nano / Grok / MJ 系），
内置任务队列与作品库。

**第三代变更**：剔除「画布」（open-canvas 集成）与「视频转剧本」（Python 侧车）两大功能及其全部代码，
应用回归纯生图工作台，不再依赖内嵌 Python 运行时。

## ✨ 功能

- **生图**：多家服务商统一接入，按已配置的 Key 自动出选项
- **任务**：队列化提交、进度轮询、崩溃自动重启（1 分钟内上限 3 次）
- **资产**：作品库检索、缩略图、压缩归档

## 📁 目录结构

```
hoya-ai/
├── app/          # Electron 应用源码
│   ├── electron/ # 主进程（窗口、更新）
│   ├── dist/     # 前端构建产物（直接使用，无需二次构建）
│   ├── server/   # 本地 Express 服务（作品记录、压缩、缩略图）
│   └── build/    # 打包资源（icon.ico）
└── pkgsrc/       # Electron resources 资源（config.example.json 等）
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
# 产物：dist-pack/WorxArt-3.0.0-setup.exe
```

## 🔑 API Key

应用内右上角「设置 API Key」填写各服务商 Key，仅保存在本机 `data/config.json`。

## 📄 许可证

专有项目，仅供内部使用。
