@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1

REM Resolve the service interpreter in this launcher, not in the PM2 daemon.
if not defined VCP_NODE_INTERPRETER if exist "..\runtimes\node\node.exe" set "VCP_NODE_INTERPRETER=..\runtimes\node\node.exe"
if not defined VCP_NODE_INTERPRETER for %%I in (node.exe) do set "VCP_NODE_INTERPRETER=%%~$PATH:I"
if defined VCP_NODE_INTERPRETER for %%I in ("%VCP_NODE_INTERPRETER%") do set "VCP_NODE_INTERPRETER=%%~fI"
if not exist "%VCP_NODE_INTERPRETER%" (
    echo [ERROR] Node interpreter not found: "%VCP_NODE_INTERPRETER%". Set VCP_NODE_INTERPRETER to node.exe.
    pause
    exit /b 1
)
"%VCP_NODE_INTERPRETER%" --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Cannot run Node interpreter: "%VCP_NODE_INTERPRETER%".
    pause
    exit /b 1
)
echo [Runtime] Node interpreter: "%VCP_NODE_INTERPRETER%"

echo ============================================
echo   VCPToolBox - Starting Services via PM2
echo ============================================
echo.
echo Working directory: %CD%
echo.

REM Increase libuv worker pool before PM2 starts Node processes.
REM This must be set before node.exe starts; setting it inside JS is usually too late.
set UV_THREADPOOL_SIZE=64
echo [Runtime] UV_THREADPOOL_SIZE=%UV_THREADPOOL_SIZE%
echo [Runtime] Enlarged Node.js libuv worker pool to reduce native async task starvation.
echo [Runtime] If CPU contention is too high, try 32; if native tasks still stall, try 128 temporarily.
echo.

REM 0. Check and ensure AdminPanel-Vue frontend assets
echo [Build] Verifying AdminPanel-Vue frontend assets...
call npm run ensure:admin
if errorlevel 1 (
    echo [Build] WARNING: AdminPanel-Vue verification/build reported issues.
) else (
    echo [Build] AdminPanel-Vue frontend is ready.
)
echo.

REM 1. Cleanup old processes to ensure a clean start
echo [Cleanup] Removing existing PM2 processes...
call pm2 delete vcp-main 2>nul
call pm2 delete vcp-admin 2>nul
call pm2 delete server 2>nul

echo.
REM 2. Start Main Service & Admin Panel via unified ecosystem.config.js SSOT
echo [1/1] Starting vcp-main and vcp-admin via ecosystem.config.js...
REM ecosystem.config.js enforces VCP_NODE_INTERPRETER, UV_THREADPOOL_SIZE=64,
REM shutdown_with_message=true (graceful vector DB & plugin shutdown on Windows),
REM and deterministic min_uptime / max_restarts / restart_delay guards.
call pm2 start ecosystem.config.js

echo.
echo ============================================
echo   All services started!
echo ============================================
echo.
call pm2 list
echo.
pause
