@echo off
title Sansara - Loja Pessoal PS5
cd /d "%~dp0"
set PORT=8555

echo ==========================================
echo    SANSARA - Biblioteca ^& Instalador PS5
echo ==========================================
echo.

where python >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERRO] Python 3 nao encontrado!
    echo Baixe e instale em: https://www.python.org/downloads/
    echo IMPORTANTE: Marque a opcao "Add Python to PATH" na instalacao.
    pause
    exit /b 1
)

for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":%PORT%" ^| findstr "LISTENING"') do (
    taskkill /F /PID %%a >nul 2>nul
)

echo Iniciando Sansara na porta %PORT%...
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:%PORT%"
python server.py --port %PORT%
pause
