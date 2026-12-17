#!/bin/bash
# usage: api/check.sh api/src/ext-foo.js  -> syntax-checks core + that fragment (does not touch api/worker.js)
set -e
d=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp /tmp/chk-XXXXXX.mjs)
cat "$d/src/00-core.js" "$@" > "$out"
node --check "$out" && echo "SYNTAX_OK ($*)"
rm -f "$out"
