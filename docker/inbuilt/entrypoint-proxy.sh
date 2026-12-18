#!/bin/sh

# This script is used by the compose file as an entrypoint proxy for the api container.
# Waits for postgres and redis to be available before running any following startup commands.

set -e

pg_host=$1
pg_port=$2
redis_host=$3
redis_port=$4
shift 4
cmd="$@"

echo "Entrypoint script for $NODE_ENV"

# Wait for Postgres
echo "Waiting for Postgres at $pg_host:$pg_port..."
until pg_isready -h "$pg_host" -p "$pg_port"; do
  echo "Postgres is unavailable - sleeping"
  sleep 1
done
echo "Postgres is up"

# Wait for Redis (bounded by wall-clock deadline so a Redis outage or hang never blocks API startup)
echo "Waiting for Redis at $redis_host:$redis_port..."
redis_ready=0
redis_deadline=$(( $(date +%s) + 30 ))
while [ "$(date +%s)" -lt "$redis_deadline" ]; do
  if timeout 3 redis-cli -h "$redis_host" -p "$redis_port" ping 2>&1 | grep -q "PONG"; then
    redis_ready=1
    break
  fi
  echo "Redis is unavailable - sleeping"
  sleep 1
done
if [ "$redis_ready" -eq 1 ]; then
  echo "Redis is up"
else
  echo "Redis is still unavailable after 30s - continuing startup (REST remains online; GraphQL/cache degraded until Redis recovers)"
fi

echo "Running any sequelize migrations/seeders..."
if [ "$NODE_ENV" != "indexing" ]; then
  echo "Running migrations"
  npx sequelize-cli db:migrate
else
  echo "Skipping migrations for indexing environment"
fi
echo "Running seeders"
npx sequelize-cli db:seed:all

echo "Proceeding to api entrypoint"
exec $cmd
