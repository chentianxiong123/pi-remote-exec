#!/bin/bash
set -e
echo "→ TS check"
npx tsc
echo "→ Go build"
go build -o smartdash ./cmd/server
echo "→ OK"
