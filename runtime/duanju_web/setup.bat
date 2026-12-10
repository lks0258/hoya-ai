@echo off
chcp 65001 > nul
set VENV=C:\Users\Administrator\.workbuddy\binaries\python\envs\duanju
set PY=%VENV%\Scripts\python.exe

echo   正在安装依赖，首次运行需要几分钟...
echo.

if not exist "%PY%" (
  echo   [1/2] 创建虚拟环境...
  py -3.13 -m venv "%VENV%" 2>nul || python -m venv "%VENV%"
)

echo   [2/2] 安装依赖包...
cd /d "%~dp0"
"%PY%" -m pip install --upgrade pip -q
"%PY%" -m pip install -q fastapi "uvicorn[standard]" python-multipart httpx pillow python-docx opencv-python-headless numpy

echo.
echo   完成。双击 启动.bat 开始使用。
pause