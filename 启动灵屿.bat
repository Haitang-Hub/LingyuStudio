@echo off
rem Lingyu launcher: starts the built app directly (no console after first build).
rem Keep this file ASCII-only with CRLF line endings (cmd.exe parses in ANSI codepage).
setlocal
cd /d "%~dp0"
set "EXE=%~dp0apps\lingyu\src-tauri\target\release\lingyu.exe"

rem ---- app already built: launch silently and exit ----
if exist "%EXE%" (
  start "" "%EXE%"
  exit /b 0
)

rem ---- first run: build the release exe once ----
set "PNPM_CMD=pnpm"
where pnpm >nul 2>nul
if not %errorlevel%==0 (
  set "PNPM_CMD=npx pnpm@12.23.0"
  where npx >nul 2>nul
  if not %errorlevel%==0 (
    echo [!] Neither pnpm nor npx was found in PATH.
    echo     Install Node.js first:  https://nodejs.org
    pause
    exit /b 1
  )
)
echo [Lingyu] First run: building the release app (takes a few minutes) ...
call %PNPM_CMD% --filter @lingyu/lingyu tauri build --no-bundle
if exist "%EXE%" (
  start "" "%EXE%"
  exit /b 0
)
echo [!] Build failed. For development with visible logs run:  pnpm dev
pause
exit /b 1
