@echo off
title Sirenes RTP MIDI - Instance 2
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 18 ou plus recent est requis.
  echo Telechargement : https://nodejs.org/
  pause
  exit /b 1
)
set "RTP_MIDI_HTTP_PORT=4781"
set "RTP_MIDI_PORT=5010"
set "RTP_MIDI_SESSION_NAME=Sirenes RTP MIDI 2"
set "RTP_MIDI_SETTINGS_FILE=settings.instance-2.json"
node src\server.js
if errorlevel 1 pause
