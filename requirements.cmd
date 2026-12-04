@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0requirements.ps1" %*
exit /b %ERRORLEVEL%
