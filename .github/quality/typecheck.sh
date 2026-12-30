#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix apps/extension --ignore-scripts --no-audit --no-fund
npm ci --prefix apps/handoff --ignore-scripts --no-audit --no-fund
npm ci --prefix apps/mobile --ignore-scripts --no-audit --no-fund
npm --prefix apps/mobile run postinstall

npm run typecheck:tooling
npm run typecheck:tooling-tests
node_modules/.bin/tsc -p tooling/tsconfig.declarations.json
npm --prefix apps/extension run typecheck
npm --prefix apps/handoff run typecheck
npm --prefix apps/mobile run typecheck
apps/mobile/node_modules/.bin/tsc -p apps/mobile/tsconfig.declarations.json
