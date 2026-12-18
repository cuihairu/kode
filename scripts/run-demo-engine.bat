@echo off
rem Mini ARPG demo real-engine acceptance, Windows twin of run-demo-engine.sh
rem (DEMO-GAME-072). Same contract: copy the demo assets to a scratch run dir,
rem rewrite res/server/kbengine.xml with database/NIC overrides, then boot the
rem engine from the run dir. Engine binaries are NOT rebuilt here -- they come
rem from KBE_ROOT\kbe\bin\server (the upstream start_server.bat convention
rem lives in the assets root; this scaffold only assembles the environment).
rem
rem Usage:
rem   scripts\run-demo-engine.bat start [KBE_ROOT]   copy assets -> boot 9 procs
rem   scripts\run-demo-engine.bat bots               headless player bots (after start)
rem   scripts\run-demo-engine.bat stop               kill engine processes of this group
rem   scripts\run-demo-engine.bat clean              stop + delete the run dir
rem
rem Cross-server arena (DEMO-GAME-036): KBE_DEMO_GROUP=2 starts group 2.
rem   1) scripts\run-demo-engine.bat start            (group 1 home, creates DB)
rem   2) scripts\run-demo-engine.bat bots
rem   3) set KBE_DEMO_GROUP=2 & scripts\run-demo-engine.bat start
rem   group 2: uid=UUID=1002; cid remapped into the 9-space (disjoint from
rem   group 1); -arena run dir; client ports shifted by +100; no machine.exe
rem   (per-host singleton); no DB reset (shared kode_demo).
rem
rem Environment knobs (same names as run-demo-engine.sh):
rem   KBE_ROOT          engine repo root (default %USERPROFILE%\workspaces\kbengine)
rem   KBE_DEMO_ASSETS   asset source dir (default templates\assets; override
rem                     with the fixture mirror to include training assets)
rem   KBE_DEMO_RUN      run dir (default %USERPROFILE%\.cache\kode-demo-engine-run)
rem   KBE_DEMO_DB       MySQL host (default 127.0.0.1:3306, db kode_demo)
rem   KBE_DEMO_NIC      engine internalInterface (default: first LAN/global IPv4)
rem   KBE_DEMO_DB_RESET rebuild a clean DB before start (default 1; 0 skips)
rem   KBE_DEMO_MYSQL_BIN mysql client (default mysql; PATH or full path)
rem   KBE_DEMO_DB_USER  database account (default root)
rem   KBE_DEMO_DB_PASS  database password (default kbengine_root_pw_2026)
rem   KBE_DEMO_GROUP    service group (default 1=home; 2=cross-server arena)
rem
rem Acceptance anchors (grep the run dir logs/ after start) mirror the .sh:
rem   "Spaces[?] created" / "Space[?] created (index=1)" / "spawn done" /
rem   "Avatar[?].onEnterSpace"; group 2: "ArenaMgr[?] created" / "ENTRANT".
rem Note: Windows has no stdbuf line-buffering twin, so stdout anchors from
rem the engine's embedded Python may appear in logs-proc only after a flush;
rem the acceptance readout is the logs/ script face either way.
setlocal EnableExtensions EnableDelayedExpansion

set "REPO_ROOT=%~dp0.."
for %%i in ("%REPO_ROOT%") do set "REPO_ROOT=%%~fi"
if not defined KBE_DEMO_ASSETS set "KBE_DEMO_ASSETS=%REPO_ROOT%\templates\assets"
if not defined KBE_ROOT set "KBE_ROOT=%USERPROFILE%\workspaces\kbengine"
set "GROUP=%KBE_DEMO_GROUP%"
if not defined GROUP set "GROUP=1"
set "RUN_DIR=%KBE_DEMO_RUN%"
if not defined RUN_DIR set "RUN_DIR=%USERPROFILE%\.cache\kode-demo-engine-run"
if "%GROUP%"=="2" set "RUN_DIR=%RUN_DIR%-arena"
set "DB_HOST_PORT=%KBE_DEMO_DB%"
if not defined DB_HOST_PORT set "DB_HOST_PORT=127.0.0.1:3306"
if not defined KBE_DEMO_DB_NAME set "KBE_DEMO_DB_NAME=kode_demo"
rem DEMO-GAME-042: boot a merged copy with KBE_DEMO_DB_NAME + KBE_DEMO_DB_RESET=0.
set "DB_NAME=%KBE_DEMO_DB_NAME%"
set "DB_USER=%KBE_DEMO_DB_USER%"
if not defined DB_USER set "DB_USER=root"
set "DB_PASS=%KBE_DEMO_DB_PASS%"
if not defined DB_PASS set "DB_PASS=kbengine_root_pw_2026"
for /f "tokens=1,2 delims=:" %%a in ("%DB_HOST_PORT%") do (
    set "DB_HOST=%%a"
    set "DB_PORT=%%b"
)
if not defined DB_PORT set "DB_PORT=3306"

set "ACTION=%~1"
if /i "%ACTION%"=="start" (
    if not "%~2"=="" set "KBE_ROOT=%~2"
    goto :do_start
)
if /i "%ACTION%"=="bots" goto :do_bots
if /i "%ACTION%"=="stop" goto :do_stop
if /i "%ACTION%"=="clean" goto :do_clean
goto :usage
:usage
echo Usage: scripts\run-demo-engine.bat ^| start ^| bots ^| stop ^| clean
echo.
echo   start [KBE_ROOT]   copy demo assets to a scratch run dir, rewrite
echo                      res\server\kbengine.xml (db/nic), reset DB, boot engine
echo   bots               headless player bots (run after start)
echo   stop               kill this group's engine processes (cid-scoped)
echo   clean              stop + delete the run dir
echo.
echo Env: KBE_ROOT KBE_DEMO_ASSETS KBE_DEMO_RUN KBE_DEMO_DB KBE_DEMO_NIC
echo      KBE_DEMO_DB_NAME KBE_DEMO_DB_RESET KBE_DEMO_MYSQL_BIN KBE_DEMO_DB_USER
echo      KBE_DEMO_DB_PASS
echo      KBE_DEMO_GROUP (2 = cross-server arena, shared DB, ports +100)
echo Full contract: scripts\run-demo-engine.sh (POSIX twin, same knobs/anchors).
endlocal & exit /b 2

:usage_env
echo run-demo-engine: KBE_DEMO_ASSETS not found: "%KBE_DEMO_ASSETS%" 1>&2
endlocal & exit /b 1

:err_engine_bin
echo run-demo-engine: engine binary not found: "%KBE_BIN_PATH%%ERR_BIN%" 1>&2
echo set KBE_ROOT to the engine checkout whose kbe\bin\server holds the 1>&2
echo Windows build (DEMO-GAME-030/031 distribution); aborting. 1>&2
endlocal & exit /b 1

:err_mysql
echo run-demo-engine: mysql client not found (set KBE_DEMO_MYSQL_BIN) 1>&2
endlocal & exit /b 1

:err_db_reset
echo run-demo-engine: database reset FAILED, aborting start 1>&2
echo (a stale DB would poison the run) 1>&2
endlocal & exit /b 1

:err_nic
echo run-demo-engine: no usable IPv4 address found, set KBE_DEMO_NIC 1>&2
endlocal & exit /b 1

:err_run_dir
echo run-demo-engine: run dir not prepared at "%RUN_DIR%", run start first 1>&2
endlocal & exit /b 1

rem group2 (arena) component-id transform, the twin of cid_arena() in the .sh:
rem keep the type digit, swap the leading digit to 9 and drop the uniform
rem second char -> every id distinct within group2 and disjoint from group1.
:cid_arena
set "CID_IN=%~1"
set "CID_ARENA=9%CID_IN:~0,1%%CID_IN:~2%"
exit /b 0

rem detect_nic: KBE_DEMO_NIC wins; otherwise prefer a 192.168.x IPv4 (LAN
rem engine discovery), else the first non-loopback/non-link-local IPv4.
:detect_nic
set "NIC=%KBE_DEMO_NIC%"
if defined NIC exit /b 0
set "NIC="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "$a=(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -like '192.168.*' } | Select-Object -First 1).IPAddress; if (-not $a) { $a=(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -First 1).IPAddress }; if ($a) { Write-Output $a }"`) do set "NIC=%%i"
if not defined NIC goto :err_nic
exit /b 0

:prepare_run_dir
if not exist "%KBE_DEMO_ASSETS%\scripts\entities.xml" goto :usage_env
call :detect_nic
if exist "%RUN_DIR%" rmdir /s /q "%RUN_DIR%"
mkdir "%RUN_DIR%" || (echo run-demo-engine: cannot create run dir "%RUN_DIR%" 1>&2 & exit /b 1)
xcopy "%KBE_DEMO_ASSETS%" "%RUN_DIR%\" /e /i /y /q >nul
rem xcopy returns 1 when files were COPIED (success); >=2 means abort/error
if errorlevel 2 (echo run-demo-engine: asset copy from "%KBE_DEMO_ASSETS%" failed 1>&2 & exit /b 1)
rem strip IDE settings leftovers from the mirror, keep the run dir clean
if exist "%RUN_DIR%\.vscode" rmdir /s /q "%RUN_DIR%\.vscode"
if not exist "%RUN_DIR%\res\server" mkdir "%RUN_DIR%\res\server"
call :write_kbengine_xml
echo run dir: %RUN_DIR% (group=%GROUP% nic=%NIC% db=%DB_HOST%:%DB_PORT%/%DB_NAME%)
exit /b 0

:write_kbengine_xml
rem group2 client-port shift: the two groups share the host, so the arena
rem side moves every client-facing port +100 to stay bindable. Empty for
rem group1; injected right after each internalInterface element.
set "LOGINAPP_PORTS="
set "BASEAPP_PORTS="
set "INTERFACES_PORTS="
set "CELL_TELNET_PORT=33301"
set "BASE_TELNET_PORT=33300"
if "%GROUP%"=="2" (
    set "LOGINAPP_PORTS=<externalTcpPorts_min> 20113 </externalTcpPorts_min><externalTcpPorts_max> 0 </externalTcpPorts_max><http_cbport> 21113 </http_cbport>"
    set "BASEAPP_PORTS=<externalTcpPorts_min> 20115 </externalTcpPorts_min><externalTcpPorts_max> 20119 </externalTcpPorts_max><externalUdpPorts_min> 20105 </externalUdpPorts_min><externalUdpPorts_max> 20109 </externalUdpPorts_max>"
    set "INTERFACES_PORTS=<port_min> 30198 </port_min><port_max> 30199 </port_max>"
    set "CELL_TELNET_PORT=33401"
    set "BASE_TELNET_PORT=33400"
)
> "%RUN_DIR%\res\server\kbengine.xml" (
    echo ^<root^>
    echo   ^<trace_packet^>^<debug_type^> 0 ^</debug_type^>^</trace_packet^>
    echo   ^<publish^>^<state^> 0 ^</state^>^<script_version^> 0.1.0 ^</script_version^>^</publish^>
    echo   ^<dbmgr^>
    echo     ^<InterfacesServiceAddr^>^<enable^> false ^</enable^>^</InterfacesServiceAddr^>
    echo     ^<account_system^>
    echo       ^<account_resetPassword^>^<enable^> true ^</enable^>^</account_resetPassword^>
    echo       ^<account_registration^>^<enable^> true ^</enable^>^<loginAutoCreate^> true ^</loginAutoCreate^>^</account_registration^>
    echo     ^</account_system^>
    echo     ^<databaseInterfaces^>
    echo       ^<default^>
    echo         ^<type^> mysql ^</type^>
    echo         ^<host^> %DB_HOST% ^</host^>
    echo         ^<port^> %DB_PORT% ^</port^>
    echo         ^<auth^>^<username^> %DB_USER% ^</username^>^<password^> %DB_PASS% ^</password^>^<encrypt^> false ^</encrypt^>^</auth^>
    echo         ^<databaseName^> %DB_NAME% ^</databaseName^>
    echo       ^</default^>
    echo     ^</databaseInterfaces^>
    echo     ^<shareDB^> true ^</shareDB^>
    echo   ^</dbmgr^>
    echo   ^<machine^>^<internalInterface^> %NIC% ^</internalInterface^>^</machine^>
    echo   ^<logger^>^<internalInterface^> %NIC% ^</internalInterface^>^</logger^>
    echo   ^<interfaces^>^<internalInterface^> %NIC% ^</internalInterface^>!INTERFACES_PORTS!^</interfaces^>
    echo   ^<baseappmgr^>^<internalInterface^> %NIC% ^</internalInterface^>^</baseappmgr^>
    echo   ^<cellappmgr^>^<internalInterface^> %NIC% ^</internalInterface^>^</cellappmgr^>
    echo   ^<cellapp^>^<internalInterface^> %NIC% ^</internalInterface^>
    echo     ^<telnet_service^>
    echo       ^<port^> %CELL_TELNET_PORT% ^</port^>
    echo       ^<password^> kbe-demo-cell ^</password^>
    echo       ^<default_layer^> python ^</default_layer^>
    echo     ^</telnet_service^>
    echo   ^</cellapp^>
    echo   ^<loginapp^>^<internalInterface^> %NIC% ^</internalInterface^>!LOGINAPP_PORTS!^</loginapp^>
    echo   ^<bots^>^<internalInterface^> %NIC% ^</internalInterface^>^</bots^>
    echo   ^<baseapp^>^<backupPeriod^> 500 ^</backupPeriod^>^<internalInterface^> %NIC% ^</internalInterface^>!BASEAPP_PORTS!
    echo     ^<telnet_service^>
    echo       ^<port^> %BASE_TELNET_PORT% ^</port^>
    echo       ^<password^> kbe-demo-base ^</password^>
    echo       ^<default_layer^> python ^</default_layer^>
    echo     ^</telnet_service^>
    echo   ^</baseapp^>
    echo ^</root^>
)
exit /b 0

:reset_database
rem dbmgr refuses to reuse a previously-run database (stale tables/accounts
rem fail app::initialize and no engine port listens): rebuild a clean one
rem before start unless KBE_DEMO_DB_RESET=0. The reset failure must abort
rem the start -- a silent fall-through boots the engine on a STALE database
rem (DEMO-GAME-037 live finding).
if "%GROUP%"=="2" (
    echo db reset skipped (group2 shares the home database; reset only from group1^)
    exit /b 0
)
if not "%KBE_DEMO_DB_RESET%"=="1" (
    if defined KBE_DEMO_DB_RESET (
        echo db reset skipped (KBE_DEMO_DB_RESET^=%KBE_DEMO_DB_RESET%^)
        exit /b 0
    )
)
set "MYSQL_BIN=%KBE_DEMO_MYSQL_BIN%"
if not defined MYSQL_BIN set "MYSQL_BIN=mysql"
if "%MYSQL_BIN%"=="mysql" (
    where mysql >nul 2>nul
    if errorlevel 1 goto :err_mysql
) else (
    if not exist "%MYSQL_BIN%" goto :err_mysql
)
set "MYSQL_PWD=%DB_PASS%"
call "%MYSQL_BIN%" -h %DB_HOST% -P %DB_PORT% -u %DB_USER% -e "DROP DATABASE IF EXISTS %DB_NAME%; CREATE DATABASE %DB_NAME%;"
set "RESET_RC=%ERRORLEVEL%"
set "MYSQL_PWD="
if not "%RESET_RC%"=="0" goto :err_db_reset
echo database %DB_NAME% reset on %DB_HOST%:%DB_PORT%/%DB_NAME%
exit /b 0

:engine_env
rem the engine reads the same env face as the .sh twin; KBE_RES_PATH follows
rem the upstream Windows convention (semicolon-separated, forward slashes).
set "ENGINE_ROOT=%KBE_ROOT%\kbe"
if exist "%KBE_ROOT%\bin\server" set "ENGINE_ROOT=%KBE_ROOT%"
set "KBE_RES_PATH=%ENGINE_ROOT%/res/;%RUN_DIR%/res/;%RUN_DIR%/scripts/;%RUN_DIR%/"
set "KBE_BIN_PATH=%ENGINE_ROOT%/bin/server/"
set "PATH=%ENGINE_ROOT%\lib;%ENGINE_ROOT%\bin\server;%PATH%"
set "KBE_DEMO_LOG_DIR=%RUN_DIR%\logs-proc"
set "KBE_DEMO_EVIDENCE=%RUN_DIR%\evidence.log"
set "KBE_DEMO_GROUP=%GROUP%"
rem group2 engine uid: getUserUID() reads env UUID first (platform.h); a
rem distinct uid is what makes the machine register both groups side by
rem side. The hot-reload HTTP ports shift +100 as well: both groups host a
rem baseapp/cellapp pair and the defaults (8090/8091) bind only once.
if "%GROUP%"=="2" (
    set "UUID=1002"
    set "KODE_HOT_RELOAD_BASE_PORT=8190"
    set "KODE_HOT_RELOAD_CELL_PORT=8191"
    set "KBE_DEMO_INTERFACES_POLL_PORT=31040"
)
echo KBE_ROOT=%KBE_ROOT%
echo KBE_RES_PATH=%KBE_RES_PATH%
echo KBE_BIN_PATH=%KBE_BIN_PATH%
echo KBE_DEMO_LOG_DIR=%KBE_DEMO_LOG_DIR%
echo KBE_DEMO_EVIDENCE=%KBE_DEMO_EVIDENCE%
echo KBE_DEMO_GROUP=%KBE_DEMO_GROUP%
exit /b 0

:launch
rem %1=exe name, %2=cid, %3=gus; runs detached in the run dir (the engine's
rem working directory decides which kbengine.xml/res tree it loads) with
rem stdout+stderr per-proc redirected (no stdbuf on Windows -- flush
rem behavior is the engine's own).
pushd "%RUN_DIR%"
start "" /b cmd /c ""%KBE_BIN_PATH%%~1" --cid=%~2 --gus=%~3 1>"%KBE_DEMO_LOG_DIR%\%~1.out" 2>&1"
popd
exit /b 0

:do_start
call :prepare_run_dir
if errorlevel 1 endlocal & exit /b 1
call :reset_database
if errorlevel 1 endlocal & exit /b 1
call :engine_env
rem log4cxx DailyRollingFileAppender does not create parent dirs: logs/ must
rem exist before the processes start, else the script-face INFO anchors
rem (space setup / spawn / enter-world) are silently lost.
mkdir "%KBE_DEMO_LOG_DIR%" 2>nul
mkdir "%RUN_DIR%\logs" 2>nul
if "%GROUP%"=="2" goto :start_group2
for %%e in (machine.exe logger.exe interfaces.exe dbmgr.exe baseappmgr.exe cellappmgr.exe baseapp.exe cellapp.exe loginapp.exe) do (
    if not exist "%KBE_BIN_PATH%%%e" (
        set "ERR_BIN=%%e"
        goto :err_engine_bin
    )
)
call :launch machine.exe 2129652375332859700 1
rem machine owns UDP 20086 (component discovery). Starting the remaining
rem components immediately can let one of them bind first and make machine
rem abort with WSA 10048; mirror the one-second stagger in the POSIX runner.
rem PowerShell sleep works with redirected stdin and does not depend on networking.
powershell.exe -NoProfile -NonInteractive -Command "Start-Sleep -Milliseconds 1000"
call :launch logger.exe 1129653375331859700 2
call :launch interfaces.exe 1129652375332859700 3
call :launch dbmgr.exe 3129652375332859700 4
call :launch baseappmgr.exe 4129652375332859700 5
call :launch cellappmgr.exe 5129652375332859700 6
call :launch baseapp.exe 6129652375332859700 7
call :launch cellapp.exe 7129652375332859700 8
call :launch loginapp.exe 8129652375332859700 9
echo 9 processes starting; logs: %KBE_DEMO_LOG_DIR%\, script log: %RUN_DIR%\logs\
endlocal & exit /b 0

:start_group2
rem arena group: no machine.exe (per-host singleton, group1's machine
rem registers both uids), every cid remapped into the 9-space.
for %%e in (logger.exe interfaces.exe dbmgr.exe baseappmgr.exe cellappmgr.exe baseapp.exe cellapp.exe loginapp.exe) do (
    if not exist "%KBE_BIN_PATH%%%e" (
        set "ERR_BIN=%%e"
        goto :err_engine_bin
    )
)
rem two lines per exe on purpose: the cid transform must complete before the
rem launch line is parsed, so %CID_ARENA% never expands a stale value
call :cid_arena 1129653375331859700
call :launch logger.exe %CID_ARENA% 2
call :cid_arena 1129652375332859700
call :launch interfaces.exe %CID_ARENA% 3
call :cid_arena 3129652375332859700
call :launch dbmgr.exe %CID_ARENA% 4
call :cid_arena 4129652375332859700
call :launch baseappmgr.exe %CID_ARENA% 5
call :cid_arena 5129652375332859700
call :launch cellappmgr.exe %CID_ARENA% 6
call :cid_arena 6129652375332859700
call :launch baseapp.exe %CID_ARENA% 7
call :cid_arena 7129652375332859700
call :launch cellapp.exe %CID_ARENA% 8
call :cid_arena 8129652375332859700
call :launch loginapp.exe %CID_ARENA% 9
echo 8 processes starting (group2 arena, uid=1002^); logs: %KBE_DEMO_LOG_DIR%\
endlocal & exit /b 0

:do_bots
if not exist "%RUN_DIR%\res\server\kbengine.xml" goto :err_run_dir
call :engine_env
call :launch bots.exe 8129652375332859701 1
echo bots started (group=%GROUP% headless players; see %RUN_DIR%\logs\ for onEnterSpace^)
endlocal & exit /b 0

:do_stop
call :kill_group
echo engine processes stopped (group=%GROUP%^)
endlocal & exit /b 0

:kill_group
rem group-scoped kill, the twin of pkill -f in the .sh: match the cid prefix
rem baked into the command lines so stopping one group leaves the other alive.
if "%GROUP%"=="2" (
    powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'cid=9[0-9]2965' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>nul
) else (
    powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'cid=[1-8]12965' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>nul
)
exit /b 0

:do_clean
call :kill_group
if exist "%RUN_DIR%" rmdir /s /q "%RUN_DIR%"
echo cleaned %RUN_DIR%
endlocal & exit /b 0
