@echo off
rem Lingyu launcher shim. All logic lives in tools\launch.ps1.
rem Keep this file ASCII-only with CRLF line endings (cmd.exe parses in ANSI codepage).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\launch.ps1" -Root "%~dp0."
set "LINGYU_RC=%errorlevel%"
if not "%LINGYU_RC%"=="0" pause
exit /b %LINGYU_RC%
