@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 교회 회계관리 프로그램 (Receipt Ledger App)

echo ========================================================
echo    교회 회계관리 시스템 (USB 포터블 버전)
echo ========================================================
echo.

:: 1. 런타임(Node.js) 경로 탐색 (로컬 runtime 폴더 우선, 없으면 시스템 node)
set "NODE_BIN=runtime\node.exe"
if not exist "%NODE_BIN%" (
    where node >nul 2>nul
    if %errorlevel% equ 0 (
        set "NODE_BIN=node"
    ) else (
        echo [오류] Node.js 실행 환경을 찾을 수 없습니다.
        echo runtime 폴더에 node.exe가 존재하는지 확인해주세요.
        echo.
        pause
        exit /b 1
    )
)

:: 2. 기존 실행 중인 3980 포트 확인
set "OLD_PID="
for /f "tokens=5" %%a in ('netstat -aon ^| findstr :3980 ^| findstr LISTENING') do (
    set "OLD_PID=%%a"
)
if defined OLD_PID (
    echo [안내] 이미 회계관리 서버가 실행 중입니다. (PID: %OLD_PID%)
) else (
    echo [1/2] 회계 시스템 백엔드 서버를 시작합니다...
    start /min "ReceiptLedgerServer" "%NODE_BIN%" server\index.js
    timeout /t 2 /nobreak >nul
)

:: 3. 브라우저 자동 실행
echo [2/2] 웹 브라우저를 실행합니다...
start http://localhost:3980

echo.
echo ========================================================
echo  * 프로그램이 성공적으로 실행되었습니다!
echo  * 접속 주소: http://localhost:3980
echo  * 프로그램을 종료하려면 [종료하기.bat]을 더블 클릭하세요.
echo ========================================================
echo.
timeout /t 4 >nul
exit
