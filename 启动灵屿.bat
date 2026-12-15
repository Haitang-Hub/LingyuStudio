@echo off
rem Lingyu launcher: keeps the installed copy in sync, then starts it.
rem Rebuilds the release exe when source files changed since the last build.
rem Keep this file ASCII-only with CRLF line endings (cmd.exe parses in ANSI codepage).
setlocal
cd /d "%~dp0"
set "EXE=%~dp0apps\lingyu\src-tauri\target\release\lingyu.exe"
set "INSTALLED_EXE="
set "INSTALLED_RES="
for /f "delims=" %%I in ('powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\resolve-installed.ps1"') do set "INSTALLED_EXE=%%I"
if defined INSTALLED_EXE for %%I in ("%INSTALLED_EXE%") do set "INSTALLED_RES=%%~dpIresources"

rem ---- locate pnpm ----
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

rem ---- app already built and up to date: launch silently and exit ----
if exist "%EXE%" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\check-build-stale.ps1" -Root "%~dp0." -Executable "%EXE%" >nul 2>nul
  if not errorlevel 1 (
    call :launch
    exit /b 0
  )
  echo [Lingyu] Source files changed since last build, rebuilding ...
)

rem ---- build the release exe ----
echo [Lingyu] Building the release app (takes a few minutes) ...
taskkill /IM lingyu.exe /F >nul 2>nul
call %PNPM_CMD% --filter @lingyu/lingyu tauri build --no-bundle
if errorlevel 1 (
  echo [!] Build failed. The old exe was not started.
  echo     For development with visible logs run:  pnpm dev
  pause
  exit /b 1
)
if not exist "%EXE%" (
  echo [!] Build finished but the exe was not found.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\check-build-stale.ps1" -Root "%~dp0." -Executable "%EXE%" >nul 2>nul
if errorlevel 1 (
  echo [!] Built exe is still older than the source files. Please rebuild.
  pause
  exit /b 1
)
call :launch
exit /b 0

:launch
if not defined INSTALLED_EXE goto :launch_build
powershell -NoProfile -Command "$src=(Get-Item -LiteralPath '%EXE%').LastWriteTimeUtc; $dst=(Get-Item -LiteralPath '%INSTALLED_EXE%' -ErrorAction SilentlyContinue).LastWriteTimeUtc; if(-not $dst -or $src -gt $dst){exit 0}; exit 1" >nul 2>nul
if errorlevel 1 goto :launch_installed
echo [Lingyu] Updating installed copy so the taskbar keeps the app icon ...
taskkill /IM lingyu.exe /F >nul 2>nul
copy /Y "%EXE%" "%INSTALLED_EXE%" >nul 2>nul
if errorlevel 1 goto :launch_build
if defined INSTALLED_RES robocopy "%EXE%\..\resources" "%INSTALLED_RES%" /E /NFL /NDL /NJH /NJS /NP >nul 2>nul
if errorlevel 8 goto :launch_build
:launch_installed
echo [Lingyu] Launching %INSTALLED_EXE%
start "" "%INSTALLED_EXE%"
exit /b 0
:launch_build
echo [Lingyu] Launching %EXE%
start "" "%EXE%"
exit /b 0
