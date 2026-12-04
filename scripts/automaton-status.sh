#!/bin/sh
# Show the automaton's status, service state and recent log.
# The agent's files live in /root, so this re-runs itself with sudo.
if [ "$(id -u)" != "0" ]; then
  exec sudo "$0" "$@"
fi
cd /opt/automaton && HOME=/root node dist/index.js --status 2>&1 | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const l of d.split("\n")){try{console.log(JSON.parse(l).message)}catch{if(l)console.log(l)}}})'
HOME=/root node -e '
try {
  const Database = require("/opt/automaton/node_modules/better-sqlite3");
  const cfg = JSON.parse(require("fs").readFileSync("/root/.automaton/automaton.json", "utf8"));
  const db = new Database("/root/.automaton/state.db", { readonly: true });
  const d = new Date();
  const since = cfg.standaloneBudgetMonthly
    ? d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-01 00:00:00"
    : "0000";
  const spent = db.prepare("SELECT COALESCE(SUM(cost_cents),0) AS t FROM inference_costs WHERE created_at >= ?").get(since).t;
  const budget = cfg.standaloneBudgetCents || 0;
  const daily = (cfg.treasuryPolicy || {}).maxInferenceDailyCents || 0;
  console.log("AI spent:   $" + (spent / 100).toFixed(2) + " of $" + (budget / 100).toFixed(2) +
    (cfg.standaloneBudgetMonthly ? " this month" : " total") + ", max $" + (daily / 100).toFixed(2) + " per day");
} catch (e) {}
' 2>/dev/null
echo
systemctl --no-pager --lines=0 status automaton | head -3
echo
journalctl -u automaton -n 15 --no-pager -o cat
