@echo off
setlocal
title Curated Art POS ^& ERP
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js is not installed on this PC.
  echo Install Node.js 22 LTS from https://nodejs.org/ and run start-pos.bat again.
  pause
  exit /b 1
)

if not exist ".env" (
  echo Creating .env from .env.example...
  copy /Y ".env.example" ".env" >nul
)

set "IS_FRESH_DB=0"
if not exist "server\database\curated_art.db" set "IS_FRESH_DB=1"

if not exist "node_modules\.bin\vite.cmd" (
  echo Installing dependencies ^(first-time setup^)...
  call npm install --include=dev || (echo npm install failed! & pause & exit /b 1)
  call npx prisma generate --schema=server/prisma/schema.prisma || (echo Prisma generate failed! & pause & exit /b 1)
  call npx prisma db push --schema=server/prisma/schema.prisma || (echo Database sync failed! & pause & exit /b 1)
) else if "%IS_FRESH_DB%"=="1" (
  call npx prisma db push --schema=server/prisma/schema.prisma || (echo Database sync failed! & pause & exit /b 1)
)

if "%IS_FRESH_DB%"=="1" (
  echo Initializing fresh database with default showroom accounts...
  call npm run seed || (echo Seed failed! & pause & exit /b 1)
)

if not exist "dist\index.html" (
  echo Building Curated Art POS interface...
  call npm run build:client || (echo Frontend build failed! & pause & exit /b 1)
)

echo.
echo Starting Curated Art POS & ERP on http://localhost:5001
echo Keep this window open while billing. Close it to stop the server.
echo.
start "" /min cmd /c "ping -n 3 127.0.0.1 >nul && start http://localhost:5001"
node server/index.js
pause
