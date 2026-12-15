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

:: Allow LAN devices (staff phones/tablets/PCs) to reach port 5001 and mDNS (.local)
netsh advfirewall firewall delete rule name="CuratedArtPOS" >nul 2>&1
netsh advfirewall firewall add rule name="CuratedArtPOS" dir=in action=allow protocol=TCP localport=5001 >nul
netsh advfirewall firewall delete rule name="CuratedArtPOS-mDNS" >nul 2>&1
netsh advfirewall firewall add rule name="CuratedArtPOS-mDNS" dir=in action=allow protocol=UDP localport=5353 >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -ne 'DomainAuthenticated' } | ForEach-Object { Set-NetConnectionProfile -InterfaceIndex $_.InterfaceIndex -NetworkCategory Private -ErrorAction SilentlyContinue }" >nul 2>&1

:: Rename PC to "curatedart" so http://curatedart.local:5001 works on any Wi-Fi
set "NEEDS_REBOOT=0"
if /i not "%COMPUTERNAME%"=="curatedart" (
  set "RENAME_PC=Y"
  set /p RENAME_PC=Rename this PC from "%COMPUTERNAME%" to "curatedart" for http://curatedart.local:5001? [Y/n]: 
  if /i "%RENAME_PC%"=="Y" (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Rename-Computer -NewName 'curatedart' -Force"
    if errorlevel 1 (
      echo [WARNING] Could not rename PC automatically. Rename it in Windows Settings -^> System -^> About.
    ) else (
      set "NEEDS_REBOOT=1"
    )
  )
)

:: Register Windows startup task running as SYSTEM (starts on power-on before login, no 72h timeout)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c ' + [char]34 + $env:RUNNER + [char]34) -WorkingDirectory $env:REPO_DIR; $trigger = New-ScheduledTaskTrigger -AtStartup; $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest; $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1); Register-ScheduledTask -TaskName 'CuratedArtPOS' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null; Start-ScheduledTask -TaskName 'CuratedArtPOS'"

if errorlevel 1 (
  echo [ERROR] Failed to register startup task.
  pause
  exit /b 1
)

echo.
echo [SUCCESS] Curated Art POS is installed to auto-start on boot ^(no monitor or login needed^).
echo Firewall rules added for port 5001 and .local discovery ^(mDNS^).
echo Staff URL on Wi-Fi: http://curatedart.local:5001
echo Host PC URL:        http://localhost:5001
if "%NEEDS_REBOOT%"=="1" (
  echo.
  echo [ACTION NEEDED] Restart Windows once now so http://curatedart.local:5001 becomes active.
)
echo Logs: %REPO_DIR%\logs\server.log
echo To remove later: schtasks /Delete /TN "CuratedArtPOS" /F
echo.
pause
