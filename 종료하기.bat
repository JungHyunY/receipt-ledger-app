@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 교회 회계관리 프로그램 종료

echo ========================================================
echo    교회 회계관리 시스템 종료 중...
echo ========================================================
echo.

set "STOPPED=0"
for /f "tokens=5" %%a in ('netstat -aon ^| findstr :3980 ^| findstr LISTENING') do (
    taskkill /F /PID %%a >nul 2>nul
    set "STOPPED=1"
    echo [*] 포트 3980 서버 프로세스(PID: %%a)를 정상 종료했습니다.
)

if "%STOPPED%"=="0" (
    echo [안내] 실행 중인 서버 프로세스를 찾지 못했습니다. (이미 종료되었거나 실행되지 않음)
) else (
    echo.
    echo [*] 회계관리 시스템이 안전하게 종료되었습니다.
    echo     이제 USB 드라이브를 안전하게 분리하실 수 있습니다.
)

echo.
timeout /t 3 >nul
exit
