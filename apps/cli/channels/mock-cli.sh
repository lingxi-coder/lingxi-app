#!/bin/sh
set -eu
test "$1 $2 $3 $4 $5 $6 $7 $8 $9" = "-p --bare --strict-mcp-config --tools  --permission-mode dontAsk --output-format json"
id=11111111-1111-4111-8111-111111111111
case "$(cat)" in
  External*hello*) test "$#" = 9;;
  External*next*) test "${10}" = --resume && test "${11}" = "$id";;
  *) exit 1;;
esac
echo "{\"type\":\"result\",\"session_id\":\"$id\",\"result\":\"ok\"}"
