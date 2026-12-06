@echo off
REM ============================================================
REM  NyrCode 后端回退脚本
REM
REM  用法：
REM    rollback.bat                  回退到最早的备份点（20261128-192144）
REM    rollback.bat 20261128-201500 回退到指定备份点
REM    rollback.bat list            列出所有可用备份点
REM
REM  作用：把 src/ 与构建脚本恢复为指定备份点的状态。
REM  回退前会自动把当前 src 备份到 _backup\pre-rollback。
REM ============================================================
setlocal enabledelayedexpansion

set "PROJECT=D:\program\java\NyrCode"
set "DEFAULT_BAK=20261128-192144"
set "BAK_DIR=%PROJECT%\_backup"

if /i "%~1"=="list" goto :list

if "%~1"=="" (
    set "BAK=%DEFAULT_BAK%"
) else (
    set "BAK=%~1"
)

set "BAK_PATH=%BAK_DIR%\%BAK%"

if not exist "%BAK_PATH%\src" (
    echo [错误] 找不到备份目录: %BAK_PATH%
    echo.
    echo 可用备份点：
    call :list
    echo.
    pause
    exit /b 1
)

echo ============================================================
echo  NyrCode 后端回退
echo  目标备份点: %BAK%
echo ============================================================
echo.

echo [1/3] 备份当前 src 到 _backup\pre-rollback ...
if not exist "%BAK_DIR%\pre-rollback" mkdir "%BAK_DIR%\pre-rollback"
if exist "%BAK_DIR%\pre-rollback\src" rmdir /S /Q "%BAK_DIR%\pre-rollback\src"
xcopy "%PROJECT%\src" "%BAK_DIR%\pre-rollback\src" /E /I /Y >nul

echo [2/3] 恢复 src ...
if exist "%PROJECT%\src" rmdir /S /Q "%PROJECT%\src"
xcopy "%BAK_PATH%\src" "%PROJECT%\src" /E /I /Y >nul

echo [3/3] 恢复构建脚本 ...
if exist "%BAK_PATH%\build.gradle.kts"  copy /Y "%BAK_PATH%\build.gradle.kts"  "%PROJECT%\build.gradle.kts"  >nul
if exist "%BAK_PATH%\settings.gradle.kts" copy /Y "%BAK_PATH%\settings.gradle.kts" "%PROJECT%\settings.gradle.kts" >nul

echo.
echo 回退完成。当前 src 已恢复为 %BAK% 的状态。
echo 重新构建即可：
echo   cd /d "%PROJECT%"
echo   gradle shadowJar
echo.
pause
goto :eof

:list
echo 可用备份点：
for /d %%D in ("%BAK_DIR%\2026*") do (
    if exist "%%D\src" (
        set "N=%%~nxD"
        echo   %%~nxD
    )
)
goto :eof
