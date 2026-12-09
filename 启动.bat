@echo off
rem ============================================================
rem  基坑计算 AI 工具 - 一键启动
rem  1) 启动本地服务 server.py（只监听本机 127.0.0.1，不对外网开放）
rem  2) 自动打开浏览器 http://127.0.0.1:8765/
rem  说明：不写死本机绝对路径，一律使用 %~dp0（本文件所在目录）
rem ============================================================
setlocal EnableExtensions
title 基坑计算 AI 工具 - 启动
cd /d "%~dp0"

set "PORT=8765"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"

if not exist "%~dp0server.py" (
  echo.
  echo [错误] 找不到 server.py。
  echo        请确认本启动文件和 server.py 放在同一个文件夹里。
  echo.
  pause
  exit /b 1
)

rem ---------- 1. 选择 Python：项目自带优先，其次 py 启动器、python 命令 ----------
if exist "%~dp0python\python.exe" goto :start_project
if exist "%~dp0runtime\python.exe" goto :start_runtime

py -3 -c "import sys" >nul 2>nul
if not errorlevel 1 goto :start_py
python -c "import sys" >nul 2>nul
if not errorlevel 1 goto :start_plain

echo.
echo [错误] 没有找到可用的 Python（需要 Python 3.8 或更高版本）。
echo        办法 1：安装 Python，安装时勾选 "Add Python to PATH"；
echo        办法 2：把绿色版 Python 解压到本目录 python\ 下（即 python\python.exe）。
echo.
pause
exit /b 1

:start_project
echo 正在启动本地服务（使用项目自带 Python，端口 %PORT%）...
start "基坑AI工具-本地服务" /min "%~dp0python\python.exe" "%~dp0server.py" --port %PORT% --no-browser
goto :open_browser

:start_runtime
echo 正在启动本地服务（使用项目 runtime Python，端口 %PORT%）...
start "基坑AI工具-本地服务" /min "%~dp0runtime\python.exe" "%~dp0server.py" --port %PORT% --no-browser
goto :open_browser

:start_py
echo 正在启动本地服务（使用 py -3，端口 %PORT%）...
start "基坑AI工具-本地服务" /min py -3 "%~dp0server.py" --port %PORT% --no-browser
goto :open_browser

:start_plain
echo 正在启动本地服务（使用 python，端口 %PORT%）...
start "基坑AI工具-本地服务" /min python "%~dp0server.py" --port %PORT% --no-browser
goto :open_browser

:open_browser
timeout /t 2 /nobreak >nul 2>nul
start "" "http://127.0.0.1:%PORT%/"
echo.
echo ============================================================
echo  基坑计算 AI 工具已启动
echo  页面地址：http://127.0.0.1:%PORT%/
echo.
echo  如果浏览器没有自动打开：请手动在地址栏输入上面的网址。
echo  AI 功能需要 DeepSeek API Key（在页面「⑤ AI 助手」中填写）；
echo  不填 Key 也能正常录入参数、计算、校验和导出计算书（离线模式）。
echo.
echo  要停止服务：关闭任务栏里那个最小化的「基坑AI工具-本地服务」窗口即可。
echo ============================================================
echo.
echo 本窗口将在 8 秒后自动关闭。
timeout /t 8 /nobreak >nul 2>nul
exit /b 0
