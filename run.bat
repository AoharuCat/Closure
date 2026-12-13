@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "CLI_ARG=%~1"
if not "!CLI_ARG!"=="" (
    set "choice=!CLI_ARG!"
    goto runchoice
)

:menu
echo.
echo   Closure 0.5.0
echo   =============
echo.
echo   [Development ^& Build]
echo     1  dev                         (Electron dev mode)
echo     2  build                       (Build all workspace packages)
echo     3  build:desktop               (Build desktop shell only)
echo.
echo   [Quality ^& Release Gates]
echo     4  test                        (Run isolated unit/integration tests)
echo     5  typecheck                   (TypeScript check across monorepo)
echo     6  lint                        (ESLint + boundary/security gates)
echo     7  deadcode                    (Knip unused code/deps check)
echo     8  test:e2e                    (Playwright desktop E2E tests)
echo     9  credits:check               (Verify open-source license credits)
echo    10  check:sanitized             (Verify public repo sanitization)
echo.
echo   [Desktop Packaging]
echo    11  package:desktop:lite          (Standard Lite installer)
echo    12  package:desktop:full          (Full Offline model installer)
echo    13  package:desktop:portable:lite (Standard Lite portable build)
echo.
echo     0  exit
echo.
set "choice="
set /p choice="  Select [0-13]: "

:runchoice
if "!choice!"=="0" exit /b 0
if /i "!choice!"=="exit" exit /b 0
if "!choice!"=="1" goto cmd_dev
if /i "!choice!"=="dev" goto cmd_dev
if "!choice!"=="2" goto cmd_build
if /i "!choice!"=="build" goto cmd_build
if "!choice!"=="3" goto cmd_build_desktop
if /i "!choice!"=="build:desktop" goto cmd_build_desktop
if "!choice!"=="4" goto cmd_test
if /i "!choice!"=="test" goto cmd_test
if "!choice!"=="5" goto cmd_typecheck
if /i "!choice!"=="typecheck" goto cmd_typecheck
if "!choice!"=="6" goto cmd_lint
if /i "!choice!"=="lint" goto cmd_lint
if "!choice!"=="7" goto cmd_deadcode
if /i "!choice!"=="deadcode" goto cmd_deadcode
if "!choice!"=="8" goto cmd_e2e
if /i "!choice!"=="test:e2e" goto cmd_e2e
if "!choice!"=="9" goto cmd_credits
if /i "!choice!"=="credits:check" goto cmd_credits
if "!choice!"=="10" goto cmd_sanitized
if /i "!choice!"=="check:sanitized" goto cmd_sanitized
if "!choice!"=="11" goto cmd_pkg_lite
if /i "!choice!"=="package:desktop:lite" goto cmd_pkg_lite
if "!choice!"=="12" goto cmd_pkg_full
if /i "!choice!"=="package:desktop:full" goto cmd_pkg_full
if "!choice!"=="13" goto cmd_pkg_portable
if /i "!choice!"=="package:desktop:portable:lite" goto cmd_pkg_portable
if /i "!choice!"=="package:desktop:portable" goto cmd_pkg_portable

echo   Invalid option: !choice!
set "LAST_EXIT=1"
goto done

:cmd_dev
call pnpm dev
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_build
call pnpm build
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_build_desktop
call pnpm build:desktop
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_test
call pnpm test
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_typecheck
call pnpm typecheck
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_lint
call pnpm lint
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_deadcode
call pnpm deadcode
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_e2e
call pnpm test:e2e
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_credits
call pnpm credits:check
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_sanitized
node scripts/publish-public.mjs --check-sanitized
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_pkg_lite
call pnpm package:desktop:lite
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_pkg_full
call pnpm package:desktop:full
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:cmd_pkg_portable
call pnpm package:desktop:portable:lite
set "LAST_EXIT=!ERRORLEVEL!"
goto done

:done
if not "!CLI_ARG!"=="" exit /b !LAST_EXIT!
echo.
pause
goto menu
