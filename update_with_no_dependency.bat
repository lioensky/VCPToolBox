@echo off
echo Updating Cherry-Var-Reborn using Git...

REM Navigate to the script's directory
cd /d "%~dp0"

REM Run pre-update Git and Fork preflight check
echo Running pre-update Git and Fork preflight check...
node scripts\update_git_preflight.js
if errorlevel 1 (
    echo [ERROR] Pre-update Git and Fork preflight check failed. Update aborted.
    exit /b 1
)

set "PULL_REMOTE="
set "PULL_BRANCH="
for /f "tokens=1,2" %%A in ('node scripts\update_git_preflight.js --no-fetch --print-pull-target 2^>nul') do (
    set "PULL_REMOTE=%%A"
    set "PULL_BRANCH=%%B"
)

REM Discard local tracked modifications in AdminPanel-Vue/dist before pulling
git checkout -- AdminPanel-Vue/dist >nul 2>&1

REM Pull latest changes from Git
echo Pulling latest changes...
if defined PULL_REMOTE (
    git pull --ff-only "%PULL_REMOTE%" "%PULL_BRANCH%"
) else (
    git pull --ff-only
)
if errorlevel 1 (
    echo [ERROR] Git pull failed.
    exit /b 1
)

echo Verifying AdminPanel-Vue frontend...
call npm run ensure:admin

echo Git update complete.