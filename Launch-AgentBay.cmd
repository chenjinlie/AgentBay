@echo off
setlocal
title AgentBay
chcp 65001 >nul

set "AGENTBAY_PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%AGENTBAY_PS%" (
  echo.
  echo [AgentBay] Windows PowerShell 5 was not found.
  echo [AgentBay] This launcher needs Windows PowerShell, which is included with Windows 10 and 11.
  echo.
  pause
  exit /b 1
)

if not exist "%~dp0Start-AgentBay.ps1" (
  echo.
  echo [AgentBay] Start-AgentBay.ps1 was not found next to this launcher.
  echo [AgentBay] Keep Launch-AgentBay.cmd and Start-AgentBay.ps1 together in the AgentBay folder.
  echo.
  pause
  exit /b 1
)

"%AGENTBAY_PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-AgentBay.ps1"
set "AGENTBAY_EXIT=%ERRORLEVEL%"

if not "%AGENTBAY_EXIT%"=="0" (
  echo.
  echo [AgentBay] Startup did not complete. Read the message above, then press any key to close.
  pause >nul
)

exit /b %AGENTBAY_EXIT%
