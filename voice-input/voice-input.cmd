@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found in PATH. Please install Node.js 18+ and try again.
  pause
  exit /b 1
)
node "%~dp0voice-input.mjs" gui >nul
if errorlevel 1 (
  echo Failed to open the voice input window. Run this for details:
  echo   node "%~dp0voice-input.mjs" gui
  pause
)
endlocal
