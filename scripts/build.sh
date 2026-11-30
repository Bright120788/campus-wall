#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p dist/server dist/.openai dist/drizzle
cat ui.mjs > dist/server/index.js
tail -n +2 worker.mjs >> dist/server/index.js
cp .openai/hosting.json dist/.openai/hosting.json
cp drizzle/*.sql dist/drizzle/
node --check dist/server/index.js
