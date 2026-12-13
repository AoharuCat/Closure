#!/usr/bin/env bash
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

show_menu() {
  echo ""
  echo "  Closure 0.5.0"
  echo "  ============="
  echo ""
  echo "  [Development & Build]"
  echo "    1) dev                         Electron dev mode"
  echo "    2) build                       Build all workspace packages"
  echo "    3) build:desktop               Build desktop shell only"
  echo ""
  echo "  [Quality & Release Gates]"
  echo "    4) test                        Run isolated unit/integration tests"
  echo "    5) typecheck                   TypeScript check across monorepo"
  echo "    6) lint                        ESLint + boundary/security gates"
  echo "    7) deadcode                    Knip unused code/deps check"
  echo "    8) test:e2e                    Playwright desktop E2E tests"
  echo "    9) credits:check               Verify open-source license credits"
  echo "   10) check:sanitized             Verify public repo sanitization"
  echo ""
  echo "  [Desktop Packaging]"
  echo "   11) package:desktop:lite          Standard Lite installer"
  echo "   12) package:desktop:full          Full Offline model installer"
  echo "   13) package:desktop:portable:lite Standard Lite portable build"
  echo ""
  echo "    0) exit"
  echo ""
}

run_choice() {
  case "$1" in
    1|dev) pnpm dev ;;
    2|build) pnpm build ;;
    3|build:desktop) pnpm build:desktop ;;
    4|test) pnpm test ;;
    5|typecheck) pnpm typecheck ;;
    6|lint) pnpm lint ;;
    7|deadcode) pnpm deadcode ;;
    8|test:e2e) pnpm test:e2e ;;
    9|credits:check) pnpm credits:check ;;
    10|check:sanitized) node scripts/publish-public.mjs --check-sanitized ;;
    11|package:desktop:lite) pnpm package:desktop:lite ;;
    12|package:desktop:full) pnpm package:desktop:full ;;
    13|package:desktop:portable:lite|package:desktop:portable) pnpm package:desktop:portable:lite ;;
    0|exit) exit 0 ;;
    *)
      echo "  Invalid option: $1"
      return 1
      ;;
  esac
}

if [ $# -gt 0 ] && [ -n "$1" ]; then
  run_choice "$1"
  exit $?
fi

while true; do
  show_menu
  read -rp "  Select [0-13]: " choice || exit 0
  run_choice "$choice" || true
  echo ""
done
