#!/bin/sh
# A new Fly volume mounts owned by root, and files copied onto it over ssh are root's too.
# Started as root: give the data folder to the node user, then run the command as node.
# busybox su execs the shell in place (no fork), and the shell execs node, so node gets the stop signal.
# Started as any other user: run the command as it is.
set -eu

if [ "$(id -u)" = 0 ]; then
  dir="${DATA_DIR:-/data}"
  mkdir -p "$dir"
  chown -R node:node "$dir"
  exec su -s /bin/sh -c 'exec "$0" "$@"' -- node "$@"
fi

exec "$@"
