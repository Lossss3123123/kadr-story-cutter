@echo off
cd /d "%~dp0"
set "HOST=127.0.0.1"
set "ALLOW_BROWSER_COOKIES=1"
set "PATH=%LOCALAPPDATA%\Microsoft\WinGet\Links;%PATH%"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Установите Node.js и запустите этот файл ещё раз.
  pause
  exit /b 1
)
set "NEEDYTDLP=0"
set "NEEDFFMPEG=0"
where yt-dlp >nul 2>nul
if errorlevel 1 set "NEEDYTDLP=1"
where ffmpeg >nul 2>nul
if errorlevel 1 set "NEEDFFMPEG=1"
where ffprobe >nul 2>nul
if errorlevel 1 set "NEEDFFMPEG=1"
if "%NEEDYTDLP%%NEEDFFMPEG%"=="00" goto :run
echo Для обработки YouTube-ссылок нужны yt-dlp и FFmpeg.
echo WinGet установит только отсутствующие программы.
where winget >nul 2>nul
if errorlevel 1 (
  echo WinGet не найден. Установите yt-dlp и FFmpeg вручную, затем повторите запуск.
  pause
  exit /b 1
)
choice /m "Установить недостающие программы сейчас"
if errorlevel 2 exit /b 1
if "%NEEDYTDLP%"=="1" (
  winget install --source winget --id yt-dlp.yt-dlp --exact --accept-package-agreements --accept-source-agreements
  if errorlevel 1 goto :install_failed
)
if "%NEEDFFMPEG%"=="1" (
  winget install --source winget --id Gyan.FFmpeg --exact --accept-package-agreements --accept-source-agreements
  if errorlevel 1 goto :install_failed
)
set "PATH=%LOCALAPPDATA%\Microsoft\WinGet\Links;%PATH%"
where yt-dlp >nul 2>nul
if errorlevel 1 goto :install_failed
where ffmpeg >nul 2>nul
if errorlevel 1 goto :install_failed
where ffprobe >nul 2>nul
if errorlevel 1 goto :install_failed
:run
node server.js
pause
exit /b
:install_failed
echo Не удалось найти yt-dlp, ffmpeg или ffprobe после установки.
echo Откройте новое окно терминала и запустите start.bat ещё раз.
pause
