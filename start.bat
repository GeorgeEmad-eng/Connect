@echo off
rem Double-click to start the chat server on Windows.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
node --no-warnings scripts\run.js %*
echo.
echo The server has stopped.
pause
