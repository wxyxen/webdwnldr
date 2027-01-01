@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install_host.ps1" %*
set EXIT_CODE=%ERRORLEVEL%
if "%~1"=="" (
    pause
) else if not "%EXIT_CODE%"=="0" (
    pause
)
exit /b %EXIT_CODE%
