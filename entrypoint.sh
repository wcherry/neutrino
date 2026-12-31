#!/bin/sh
chown -R appuser:appuser /usr/local/data /usr/local/logs
if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then chown appuser:appuser "$BACKUP_DIR"; fi
exec gosu appuser "$@"
