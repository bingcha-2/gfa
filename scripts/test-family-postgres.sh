#!/bin/bash
# Never touch the local console or a developer database.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -z "${GFA_TEST_BROWSER_CHANNEL:-}" && -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]]; then
  export GFA_TEST_BROWSER_CHANNEL=chrome
fi
pg=""; cache=""
cleanup(){
  if [[ -n "$cache" ]]; then docker rm -fv "$cache" >/dev/null; fi
  if [[ -n "$pg" ]]; then docker rm -fv "$pg" >/dev/null; fi
}
trap cleanup EXIT
password=$(openssl rand -hex 24)
pg=$(docker run -d -e POSTGRES_USER=gfa -e POSTGRES_DB=gfa_test -e POSTGRES_PASSWORD="$password" -p 127.0.0.1::5432 postgres:18-alpine)
cache=$(docker run -d -p 127.0.0.1::6379 redis:7-alpine)
export DATABASE_URL="postgresql://gfa:$password@127.0.0.1:$(docker port "$pg" 5432|cut -d: -f2)/gfa_test"
export GFA_TEST_REDIS_PORT="$(docker port "$cache" 6379|cut -d: -f2)"
export REDIS_HOST=127.0.0.1 REDIS_PORT="$GFA_TEST_REDIS_PORT" REDIS_URL="redis://127.0.0.1:$GFA_TEST_REDIS_PORT"
for ((i=0;i<45;i++)); do docker exec "$pg" pg_isready -h 127.0.0.1 -U gfa -d gfa_test >/dev/null && break; sleep 1; done
pnpm prisma migrate deploy
pnpm prisma generate
pnpm --filter @gfa/shared build
pnpm --filter @gfa/server build
pnpm --dir apps/worker exec vitest run src/__tests__/ --exclude '**/*.smoke.spec.ts' --exclude '**/*.e2e.spec.ts' --fileParallelism=false
pnpm --dir apps/server exec vitest run src/google-family/family-group src/google-family/scheduler src/google-family/task src/google-family/automation/{allocate-seats.spec.ts,verification-status.spec.ts,__tests__/agent-account.service.spec.ts}
(cd apps/web && pnpm exec vitest run src/test/console/family*)
node --import tsx scripts/test-family-runtime.cjs
