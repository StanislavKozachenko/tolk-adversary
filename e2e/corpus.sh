#!/usr/bin/env bash
# Run tolk-adversary against every contract of an Acton project that keeps one
# sub-project per directory (<dir>/contracts, <dir>/wrappers), such as
# ton-blockchain/acton-contracts.
#
#   e2e/corpus.sh <project root> <report dir>
#
# For each ABI: inspect it, generate the adversarial tests next to the
# contract's own tests and run them under `acton test`. Writes one line per
# contract to <report dir>/results.txt:
#
#   <Contract> <generate: ok|fail|no-wrapper> <test: pass|fail|-> <passed>/<total>
set -uo pipefail

cli="$PWD/dist/cli.js"
report="$(mkdir -p "$2" && cd "$2" && pwd)"
cd "$1" || exit 1

acton build --output-abi build/abi --color never || exit 1
mkdir -p "$report/abi" "$report/generated" "$report/logs"
: > "$report/results.txt"

for abi in build/abi/*.json; do
  name="$(basename "$abi" .json)"
  cp "$abi" "$report/abi/"
  node "$cli" inspect "$abi" > "$report/logs/$name.inspect.txt" 2>&1

  wrapper="$(ls */wrappers/"$name".gen.tolk 2>/dev/null | head -n 1)"
  if [ -z "$wrapper" ]; then
    echo "$name no-wrapper - 0/0" >> "$report/results.txt"
    continue
  fi
  project="${wrapper%%/*}"
  out="$project/tests/$name.adversarial.test.tolk"

  if ! node "$cli" generate "$abi" --project "$project" --out "$out" > "$report/logs/$name.generate.txt" 2>&1; then
    echo "$name fail - 0/0" >> "$report/results.txt"
    continue
  fi
  cp "$out" "$report/generated/"

  total="$(grep -c '^get fun `test ' "$out")"
  if acton test "$out" --color never > "$report/logs/$name.test.txt" 2>&1; then verdict=pass; else verdict=fail; fi
  passed="$(grep -c '^ *✓ ' "$report/logs/$name.test.txt")"
  echo "$name ok $verdict $passed/$total" >> "$report/results.txt"
done

column -t "$report/results.txt"
