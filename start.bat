@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Opening the download page...
  start "" https://nodejs.org/
  pause
  exit /b 1
)
if not exist .env (
  copy .env.example .env >nul
  echo Paste your API keys into Notepad, save, then close Notepad.
  echo You can also close it as is to play in practice mode.
  notepad .env
)
if not exist node_modules (
  echo Installing... first run only.
  call npm install --omit=dev --no-audit --no-fund
  if errorlevel 1 (
    echo Install failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)
node server.js --open
pause
