@echo off
setlocal
set "ROOT=%~dp0"
if exist "%ROOT%paheflow.exe" (
    set "PATH=%ROOT%bin;%ROOT%.uv\win\bin;%ROOT%.uv\win\Scripts;%ROOT%.uv\bin;%ROOT%.uv\Scripts;%PATH%"
    "%ROOT%paheflow.exe" %*
    exit /b %ERRORLEVEL%
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ROOT%paheflow.ps1" %*
exit /b %ERRORLEVEL%
