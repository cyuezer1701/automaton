#!/bin/sh
# Send a message from the creator to the agent:
#   sudo automaton-message "your text"
if [ "$(id -u)" != "0" ]; then exec sudo "$0" "$@"; fi
if [ -z "$*" ]; then
  echo 'Usage: sudo automaton-message "your text"' >&2
  exit 1
fi
cd /opt/automaton && HOME=/root node dist/index.js --message "$*" 2>&1 | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const l of d.split("\n")){try{console.log(JSON.parse(l).message)}catch{if(l)console.log(l)}}})'
