#!/bin/sh
# `neutrino backup`, `verify` and `restore` inside the container, as the user the server runs as:
# `docker exec` starts as root, and a file root made is one the server can't open.
if [ "$(id -u)" = 0 ]; then
    if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then chown appuser:appuser "$BACKUP_DIR"; fi
    exec gosu appuser /usr/local/bin/service "$@"
fi
exec /usr/local/bin/service "$@"
