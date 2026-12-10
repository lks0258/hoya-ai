@echo off
chcp 65001 > nul
title 短剧转剧本

set VENV=C:\Users\Administrator\.workbuddy\binaries\python\envs\duanju
set PORT=8330

echo.
echo   短剧转剧本
echo   ----------------------------------------
echo.

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo   [警告] 没找到 ffmpeg，抽帧会失败。
  echo          请安装：winget install Gyan.FFmpeg
  echo.
) else (
  echo   [OK] ffmpeg 已就绪
)

if not exist "%VENV%\Scripts\python.exe" (
  echo   [错误] 虚拟环境不存在：%VENV%
  echo          请先运行 setup.bat 一键创建
  pause
  exit /b 1
)

echo   [OK] Python 环境已就绪
echo.
echo   启动中... 浏览器请访问
echo.
echo       http://127.0.0.1:%PORT%
echo.
echo   关掉这个窗口即停止服务
echo.
echo   ----------------------------------------
echo.

start "" http://127.0.0.1:%PORT%

cd /d "%~dp0"
"%VENV%\Scripts\python.exe" -m uvicorn server:app --host 127.0.0.1 --port %PORT%

pause