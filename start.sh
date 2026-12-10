#!/bin/sh
# Start the chat server on macOS / Linux:  ./start.sh   (extra options are passed through, e.g. ./start.sh --port 9000)
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null 2>&1 || { echo "Node.js is not installed. Install the LTS version from https://nodejs.org"; exit 1; }
exec node --no-warnings scripts/run.js "$@"
