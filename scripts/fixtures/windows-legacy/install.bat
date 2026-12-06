@echo off
setlocal
cd /d C:\OEM
set "PATH=C:\OEM\node-v22.23.5-win-x64;%PATH%"
sc.exe config seclogon start= demand >nul
net start seclogon >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File run.ps1 -ArchivedLauncher C:\OEM\launch.mjs > C:\OEM\probe.log 2>&1
set "probeExit=%ERRORLEVEL%"
copy /y C:\OEM\probe.log \\host.lan\Data\probe.log
>\\host.lan\Data\exit.txt echo %probeExit%
