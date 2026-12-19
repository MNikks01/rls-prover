#!/usr/bin/env bash
# The built image against the Compose database: the right exit code and the right failures for a good schema, a broken one and none.
set -euo pipefail
cd "$(dirname "$0")/.."

sql() { docker compose exec -T db psql -qU postgres -v ON_ERROR_STOP=1 "$@"; }
prover() { # <database> <command...>: prints the output and sets $code
  code=0
  out=$(docker compose run --rm -T -e DATABASE_URL="postgres://postgres:${POSTGRES_PASSWORD:-postgres}@$1" prover "${@:2}" 2>&1) || code=$?
}
expect() { # <exit code> <text>
  if [ "$code" != "$1" ] || ! grep -qF -- "$2" <<<"$out"; then
    printf 'expected exit %s and "%s", got exit %s:\n%s\n' "$1" "$2" "$code" "$out"
    exit 1
  fi
  echo "ok: exit $1, $2"
}

if [ "$(sql -Atc "select count(*) from pg_database where datname = 'mistakes'")" = 0 ]; then
  sql -c "create database mistakes template postgres"
  sql -d mistakes <examples/teams/mistakes.sql
fi

prover db/postgres test --allow-host db
expect 0 "175 of 175 tests passed"
prover db/mistakes test --allow-host db
expect 1 'max cannot update "max becomes admin"'
expect 1 "view-bypass  public.invoice_totals"
prover db/postgres test
expect 2 "Refused to run tests on db"
prover db:1/postgres check
expect 2 "ECONNREFUSED"

test "$(sql -Atc 'select (select count(*) from teams) + (select count(*) from auth.users)')" = 0
echo "ok: the runs left no rows behind"
