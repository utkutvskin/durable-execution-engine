#!/usr/bin/env bash
# Records test/fixtures/upgrade-v0.2.0/fixture.json with the code of the v0.2.0 release.
# Usage: test/fixtures/upgrade-v0.2.0/record.sh [commit], with DATABASE_URL pointing at Postgres.
set -euo pipefail

commit="${1:-b9f7057}"
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(git -C "$here" rev-parse --show-toplevel)"
checkout="$(mktemp -d)/v0.2.0"

git -C "$repo" worktree add --detach "$checkout" "$commit"
trap 'git -C "$repo" worktree remove --force "$checkout"' EXIT

target="$checkout/test/fixtures/upgrade-v0.2.0"
mkdir -p "$target"
cp "$here/workflows.ts" "$target/workflows.ts"
cp "$here/record.ts" "$target/record.test.ts"
if [ ! -f "$checkout/packages/api/src/internal.ts" ]; then
  echo 'export * from "./index.ts";' > "$checkout/packages/api/src/internal.ts"
fi

(cd "$checkout" && pnpm install --frozen-lockfile && \
  UPGRADE_FIXTURE_OUT="$here/fixture.json" pnpm exec vitest run test/fixtures/upgrade-v0.2.0/record.test.ts)
npx prettier --write "$here/fixture.json"
