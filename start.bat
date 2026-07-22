@echo off
title Sirenes RTP MIDI
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 18 ou plus recent est requis.
  echo Telechargement : https://nodejs.org/
  pause
  exit /b 1
)
node src\server.js
if errorlevel 1 pause
