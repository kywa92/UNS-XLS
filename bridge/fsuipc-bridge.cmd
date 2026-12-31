@echo off
rem The UNS-XLS bridge to FSUIPC, for UNS-XLS on another computer. README.txt says what it is.
title UNS-XLS bridge to FSUIPC
set "UNS_XLS_BRIDGE=%~dp0fsuipc-bridge.cs"
rem From a window of PowerShell 7 this comes with the places of that one, and Windows' own PowerShell then misses its commands.
set "PSModulePath="
if not exist "%UNS_XLS_BRIDGE%" goto missing
echo Starting. This takes a few seconds.
echo.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -Command "$ErrorActionPreference = 'Stop'; try { Add-Type -IgnoreWarnings -LiteralPath $env:UNS_XLS_BRIDGE; $code = [UnsXls.FsuipcBridge]::Run(@('--network')) } catch { Write-Host $_.Exception.Message; $code = 3 }; exit $code"
echo.
echo The bridge has ended.
pause
exit /b
:missing
echo The file fsuipc-bridge.cs is not beside this one.
echo Copy the whole folder "bridge" to this computer, and start the bridge from there.
echo (If this is inside a ZIP file, unpack it first.)
pause
exit /b 1
