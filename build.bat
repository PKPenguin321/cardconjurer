@echo off
setlocal
rem Builds Card Conjurer Desktop (release, no console window) into
rem desktop\release\Card Conjurer\  (the exe plus its assets folder).
rem
rem   build.bat              build the portable folder
rem   build.bat -Zip         also make desktop\release\Card Conjurer.zip
rem   build.bat -SkipBuild   only refresh the assets (no recompile)

cd /d "%~dp0"

where cargo >nul 2>nul
if errorlevel 1 (
    echo Rust's cargo wasn't found. Install Rust from https://rustup.rs, then try again.
    goto :done
)
if not exist "img\" (
    echo Note: the img folder is missing, so the app will have no frame images.
    echo Download it with:  git sparse-checkout add img
    echo.
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0desktop\package.ps1" %*
if errorlevel 1 (
    echo.
    echo Build failed. See the messages above.
) else (
    echo.
    echo Built: "%~dp0desktop\release\Card Conjurer"
)

:done
rem Keep the window open when the file was double-clicked.
echo %cmdcmdline% | findstr /i /c:"/c" >nul && pause
endlocal
