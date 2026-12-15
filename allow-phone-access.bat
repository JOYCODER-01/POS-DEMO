@echo off
title Allow phone access to POS
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Please RIGHT-CLICK this file and choose "Run as administrator".
  pause
  exit /b
)
netsh advfirewall firewall delete rule name="POS HTTP" >nul 2>&1
netsh advfirewall firewall delete rule name="POS HTTPS" >nul 2>&1
netsh advfirewall firewall add rule name="POS HTTP" dir=in action=allow protocol=TCP localport=3000 profile=any
netsh advfirewall firewall add rule name="POS HTTPS" dir=in action=allow protocol=TCP localport=3443 profile=any
echo.
echo Done. Your phone can now reach the POS. Now run start-pos.bat
pause
