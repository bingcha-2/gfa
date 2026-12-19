#!/usr/bin/env bash
# Drain BullMQ before replacing the worker. Queued jobs stay in Redis.
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose -f docker-compose.local.yml)
"${compose[@]}" build server
if [[ -n $("${compose[@]}" ps -q worker) ]]; then
  "${compose[@]}" stop -t 900 worker
  code=$(docker inspect -f '{{.State.ExitCode}}' gfa-local-worker)
  if [[ "$code" != 0 ]]; then
    echo "Worker 未正常退出，停止部署并恢复原容器" >&2
    "${compose[@]}" start worker
    exit 1
  fi
fi
"${compose[@]}" up -d --wait --no-recreate postgres redis
"${compose[@]}" run --rm --no-deps migrate
"${compose[@]}" up -d --no-deps --no-build server web worker
