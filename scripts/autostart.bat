@echo off
rem Windows runs this as a scheduled task when the laptop starts or wakes from hibernation. "agent stop" switches it off.
rem control sees the file and tells me on WhatsApp as soon as everything is ready.
echo start> "%ProgramData%\WhatsAppLaptopAgent\control\announce-start"
for %%t in (control bridge agent runner runner-net) do schtasks /run /tn "\WhatsAppLaptopAgent\%%t"
exit /b 0
