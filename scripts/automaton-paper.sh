#!/bin/sh
# Show the agent's paper-trading (play money) portfolio:
#   sudo automaton-paper
if [ "$(id -u)" != "0" ]; then exec sudo "$0" "$@"; fi
cd /opt/automaton && HOME=/root node dist/index.js --paper 2>&1 | grep -v '^{"timestamp"'
