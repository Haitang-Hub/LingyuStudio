@echo off
rem Lingyu dev launcher: starts Vite dev server + Tauri dev window (HMR enabled).
rem Keep this file ASCII-only with CRLF line endings (cmd.exe parses in ANSI codepage).
setlocal
cd /d "%~dp0"

rem ---- close running instance so the single-instance plugin won't forward to an old window ----
tasklist /FI "IMAGENAME eq lingyu.exe" 2>nul | find /I "lingyu.exe" >nul
if not errorlevel 1 echo [Lingyu] Closing running Lingyu instance to avoid single-instance forwarding ...
taskkill /IM lingyu.exe /F >nul 2>nul

rem ---- locate pnpm (fallback: npx pnpm@12.23.0) ----
where pnpm >nul 2>nul
if errorlevel 1 goto :no_pnpm
set "PNPM_CMD=pnpm"
goto :start
:no_pnpm
where npx >nul 2>nul
if errorlevel 1 goto :no_npx
set "PNPM_CMD=npx pnpm@12.23.0"
goto :start
:no_npx
echo [!] Neither pnpm nor npx was found in PATH.
echo     Install Node.js first:  https://nodejs.org
pause
exit /b 1

:start
echo [Lingyu] Starting dev mode (Vite HMR + Tauri) ...
echo [Lingyu] Dev server: http://localhost:1420
echo [Lingyu] Close the Lingyu window to stop both the app and the dev server.
%PNPM_CMD% dev
set "LINGYU_RC=%errorlevel%"
if not "%LINGYU_RC%"=="0" (
  echo [!] Dev mode exited with code %LINGYU_RC%.
  pause
)
exit /b %LINGYU_RC%
