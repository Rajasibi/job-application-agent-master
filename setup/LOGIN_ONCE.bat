@echo off
REM One-time login for Naukri, Indeed and foundit.
REM Sign in manually; each site uses the same persistent profile as the agent.
setlocal
cd /d "%~dp0.."
set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE_EXE%" (
  set "NODE_EXE="
  for /f "delims=" %%N in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%N"
)
if not defined NODE_EXE (
  echo ERROR: Node.js was not found. Install Node.js or add node.exe to PATH.
  pause
  exit /b 1
)
set "PATH=%ProgramFiles%\nodejs;%APPDATA%\npm;%PATH%"
if not exist "playwright\save_auth.js" (
  echo ERROR: playwright\save_auth.js was not found.
  pause
  exit /b 1
)

echo.
echo ============================================
echo   One-time login (Naukri, Indeed, foundit)
echo ============================================
echo A browser opens for each site. Log in and solve any checks yourself.
echo Close the browser window after you are logged in to continue to the next site.
echo Run with "indeed" to set up only the Indeed profile.
echo.

if not "%~1"=="" if /I not "%~1"=="indeed" (
  echo ERROR: The only supported site argument is indeed.
  pause
  exit /b 2
)
if /I "%~1"=="indeed" (
  call :login indeed || goto failed
  goto done
)

call :login naukri || goto failed
call :login indeed || goto failed
call :login foundit || goto failed

:done
echo.
echo Done. Persistent profiles are in setup\profiles.
echo.
echo Next: start the agent. It will reuse these site profiles.
pause
endlocal
exit /b 0

:login
echo.
echo === %1 ===
"%NODE_EXE%" playwright\save_auth.js %1
exit /b %errorlevel%

:failed
echo.
echo ERROR: Login setup stopped because a site login script failed.
echo No claim of successful setup is made. Fix the error above and run this file again.
pause
endlocal
exit /b 1
