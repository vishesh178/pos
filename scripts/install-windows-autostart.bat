@echo off
setlocal
cd /d "%~dp0\.."

net session >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Please right-click this file and select "Run as administrator".
  pause
  exit /b 1
)

set "REPO_DIR=%CD%"
set "RUNNER=%~dp0run-server-headless.bat"

:: Allow LAN devices (staff phones/tablets/PCs) to reach port 5001
netsh advfirewall firewall delete rule name="CuratedArtPOS" >nul 2>&1
netsh advfirewall firewall add rule name="CuratedArtPOS" dir=in action=allow protocol=TCP localport=5001 >nul

:: Register Windows startup task running as SYSTEM (starts on power-on before login, no 72h timeout)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c ' + [char]34 + $env:RUNNER + [char]34) -WorkingDirectory $env:REPO_DIR; $trigger = New-ScheduledTaskTrigger -AtStartup; $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest; $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1); Register-ScheduledTask -TaskName 'CuratedArtPOS' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null; Start-ScheduledTask -TaskName 'CuratedArtPOS'"

if errorlevel 1 (
  echo [ERROR] Failed to register startup task.
  pause
  exit /b 1
)

echo.
echo [SUCCESS] Curated Art POS is installed to auto-start on boot (no monitor or login needed).
echo Firewall rule added for TCP port 5001.
echo Logs: %REPO_DIR%\logs\server.log
echo To remove later: schtasks /Delete /TN "CuratedArtPOS" /F
echo.
pause
