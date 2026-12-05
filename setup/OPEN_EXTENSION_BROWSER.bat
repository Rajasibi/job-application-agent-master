@echo off
REM Opens a browser with the Job Agent Capture extension loaded (separate profile). Log in yourself.
setlocal
cd /d "%~dp0.."
set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE_EXE%" (
  set "NODE_EXE="
  for /f "delims=" %%N in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%N"
)
if not defined NODE_EXE (
  echo ERROR: Node.js was not found.
  pause
  exit /b 1
)
"%NODE_EXE%" playwright\launch_extension_browser.js
pause
