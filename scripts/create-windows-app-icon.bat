@echo off
setlocal
cd /d "%~dp0\.."

set "APP_URL=http://localhost:5001"
set /p INPUT_URL=Enter POS URL [Press Enter for %APP_URL%, or enter http://PC-IP:5001 / https://...]: 
if not "%INPUT_URL%"=="" set "APP_URL=%INPUT_URL%"

set "ICO_PATH=%CD%\public\icon.ico"
set "BROWSER=msedge.exe"
if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" set "BROWSER=C:\Program Files\Google\Chrome\Application\chrome.exe"
if exist "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe" set "BROWSER=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if "%BROWSER%"=="msedge.exe" if exist "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" set "BROWSER=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$desktop = [Environment]::GetFolderPath('Desktop'); $ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut((Join-Path $desktop 'Curated Art POS.lnk')); $s.TargetPath = $env:BROWSER; $s.Arguments = ('--app=' + $env:APP_URL); $s.IconLocation = $env:ICO_PATH; $s.Description = 'Curated Art POS & ERP'; $s.Save()"

if errorlevel 1 (
  echo [ERROR] Could not create Desktop shortcut.
  pause
  exit /b 1
)

echo.
echo [SUCCESS] Desktop app icon "Curated Art POS" created for %APP_URL%!
echo.
pause
