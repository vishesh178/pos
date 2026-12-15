@echo off
setlocal
cd /d "%~dp0\.."

if exist "C:\Program Files\nodejs\node.exe" set "PATH=C:\Program Files\nodejs;%PATH%"
if not exist "logs" mkdir logs

if not exist ".env" if exist ".env.example" copy /Y ".env.example" ".env" >nul

if not exist "node_modules\.bin\vite.cmd" (
  echo [%date% %time%] Running first-time npm install... >> logs\server.log
  call npm install --include=dev >> logs\server.log 2>&1
  call npx prisma generate --schema=server/prisma/schema.prisma >> logs\server.log 2>&1
)

if not exist "server\database\curated_art.db" (
  echo [%date% %time%] Initializing fresh database... >> logs\server.log
  call npx prisma db push --schema=server/prisma/schema.prisma >> logs\server.log 2>&1
  call npm run seed >> logs\server.log 2>&1
)

if not exist "dist\index.html" (
  echo [%date% %time%] Building frontend bundle... >> logs\server.log
  call npm run build:client >> logs\server.log 2>&1
)

:loop
echo [%date% %time%] Starting Curated Art POS Server... >> logs\server.log
node server/index.js >> logs\server.log 2>&1
echo [%date% %time%] Server exited with code %errorlevel%. Restarting in 5s... >> logs\server.log
ping -n 6 127.0.0.1 >nul
goto loop
