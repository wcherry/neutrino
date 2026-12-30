#!/bin/sh
# Packs the server, the worker, the web app and the face-detection model out of a built image into
# one download, then checks that it starts on a plain Debian 12 with nothing but OpenSSL added.
#   scripts/package-release.sh <image> <name>     makes <name>.tar.gz
set -eu
image="$1"
name="$2"
work="$(mktemp -d)"
trap 'rm -rf "$work"; docker rm -f neutrino-release-check >/dev/null 2>&1 || true' EXIT

mkdir "$work/neutrino"
id="$(docker create "$image")"
docker cp "$id:/usr/local/bin/service" "$work/neutrino/neutrino"
docker cp "$id:/usr/local/bin/worker" "$work/neutrino/neutrino-worker"
docker cp "$id:/app/web" "$work/neutrino/web"
docker cp "$id:/usr/local/models" "$work/neutrino/models"
docker rm "$id" >/dev/null
cp LICENSE "$work/neutrino/"
tar -czf "$name.tar.gz" -C "$work" neutrino

docker run -d --name neutrino-release-check -v "$PWD/$name.tar.gz:/release.tar.gz:ro" \
  -e JWT_SECRET=check -e WORKER_SECRET=check -e PORT=8080 -e WEB_DIR=/opt/neutrino/web \
  -e DATABASE_URL=/tmp/neutrino.db -e STORAGE_PATH=/tmp/storage \
  -e FACE_MODEL_PATH=/opt/neutrino/models/seeta_fd_frontal_v1.0.bin debian:bookworm-slim sh -c '
    apt-get update -qq && apt-get install -yqq libssl3 curl ca-certificates >/dev/null
    tar -xzf /release.tar.gz -C /opt && mkdir -p /tmp/storage && cd /tmp
    /opt/neutrino/neutrino & sleep 5; /opt/neutrino/neutrino-worker & wait' >/dev/null
for _ in $(seq 60); do
  if docker exec neutrino-release-check curl -fsS http://localhost:8080/health >/dev/null 2>&1; then
    docker exec neutrino-release-check curl -fsS http://localhost:8080/ | grep -qi neutrino
    sleep 6
    docker exec neutrino-release-check sh -c 'grep -lz neutrino-worker /proc/[0-9]*/cmdline' >/dev/null
    echo "$name.tar.gz starts"
    exit 0
  fi
  sleep 2
done
docker logs neutrino-release-check
exit 1
