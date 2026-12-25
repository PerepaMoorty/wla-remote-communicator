@echo off
rem Starts or stops the WhatsApp laptop agent:  agent start   agent stop   or just: agent
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0agent.ps1" %*
