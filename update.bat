@echo off
cd /d "%~dp0"
where git >nul 2>nul
if errorlevel 1 (
  echo Git is required. https://git-scm.com/
  pause
  exit /b 1
)
git pull --ff-only
if errorlevel 1 (
  echo Update failed. If you edited game files, send this message to Claude.
  pause
  exit /b 1
)
call npm install --omit=dev --no-audit --no-fund
echo Update finished. Run start.bat to play.
pause
