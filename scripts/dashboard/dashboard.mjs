#!/usr/bin/env node
/**
 * Automaton dashboard
 *
 * A small, read-only, password-protected web page that shows what the agent is doing:
 * status, recent thoughts and actions, number of agents, AI spend vs. limits,
 * wallet balances on Base and incoming USDC (earnings).
 *
 * It never reads or shows the wallet private key or AI keys, opens the database
 * read-only and changes nothing about the agent.
 *
 * Settings (environment variables, all optional):
 *   DASHBOARD_PORT       default 8090
 *   DASHBOARD_PASSWORD_FILE  default /root/.automaton/dashboard-password.txt
 *   DASHBOARD_TLS_DIR    folder with cert.pem + key.pem; HTTPS if present
 *   AUTOMATON_HOME       default /root/.automaton
 *   AUTOMATON_DIR        default /opt/automaton (for better-sqlite3)
 *   AUTOMATON_SERVICE    default automaton (systemd unit name)
 */

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";

const PORT = Number(process.env.DASHBOARD_PORT || 8090);
const HOME = process.env.AUTOMATON_HOME || "/root/.automaton";
const APP_DIR = process.env.AUTOMATON_DIR || "/opt/automaton";
const SERVICE = process.env.AUTOMATON_SERVICE || "automaton";
const PASSWORD_FILE =
  process.env.DASHBOARD_PASSWORD_FILE || path.join(HOME, "dashboard-password.txt");
const TLS_DIR = process.env.DASHBOARD_TLS_DIR || "";
const STATE_FILE = process.env.DASHBOARD_STATE_FILE || path.join(HOME, "dashboard-state.json");

const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const RPCS = (process.env.BASE_RPC_URLS ||
  "https://mainnet.base.org,https://base-rpc.publicnode.com,https://base.llamarpc.com")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const BLOCKS_PER_DAY = 43200; // Base: one block every 2 seconds
const SCAN_BACK_DAYS = Number(process.env.DASHBOARD_SCAN_DAYS || 14);

// ─── Database (read-only) ──────────────────────────────────────

const require = createRequire(path.join(APP_DIR, "package.json"));
let Database;
try {
  Database = require("better-sqlite3");
} catch {
  Database = null;
}

function openDb() {
  const file = path.join(HOME, "state.db");
  if (!fs.existsSync(file)) return null;
  if (Database) return new Database(file, { readonly: true, fileMustExist: true });
  // Fallback: Node's built-in SQLite (Node 22.5+)
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  return db;
}

function q(db, sql, ...args) {
  try {
    return db.prepare(sql).all(...args);
  } catch {
    return [];
  }
}
function q1(db, sql, ...args) {
  try {
    return db.prepare(sql).get(...args) ?? null;
  } catch {
    return null;
  }
}

// ─── Helpers ──────────────────────────────────────────────────

/** Removes anything that looks like a secret before it is shown. */
function scrub(text) {
  if (text == null) return "";
  return String(text)
    .replace(/sk-ant-[A-Za-z0-9_\-]{8,}/g, "[key hidden]")
    .replace(/sk-(proj-)?[A-Za-z0-9_\-]{16,}/g, "[key hidden]")
    .replace(/\b0x[0-9a-fA-F]{64}\b/g, "[hidden]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[private key hidden]")
    .replace(/("?(privateKey|private_key|apiKey|api_key|mnemonic|secret|password)"?\s*[:=]\s*)"[^"]*"/gi, '$1"[hidden]"');
}

function cut(text, n) {
  const s = scrub(text).trim();
  return s.length > n ? s.slice(0, n) + " …" : s;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function serviceActive() {
  return new Promise((resolve) => {
    execFile("systemctl", ["is-active", SERVICE], { timeout: 3000 }, (_err, stdout) => {
      resolve(String(stdout || "").trim() || "unknown");
    });
  });
}

// ─── Base chain (balances + incoming USDC) ────────────────────

let rpcIndex = 0;
async function rpc(method, params) {
  let lastErr;
  for (let i = 0; i < RPCS.length; i++) {
    const url = RPCS[(rpcIndex + i) % RPCS.length];
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(10000),
      });
      const body = await res.json();
      if (body.error) throw new Error(body.error.message || "rpc error");
      rpcIndex = (rpcIndex + i) % RPCS.length;
      return body.result;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("no rpc");
}

const pad32 = (addr) => "0x" + addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");

const chain = {
  ethWei: null,
  usdcUnits: null,
  updatedAt: null,
  triedAt: 0,
  error: null,
};

async function refreshBalances(wallet) {
  chain.triedAt = Date.now();
  try {
    const [eth, usdc] = await Promise.all([
      rpc("eth_getBalance", [wallet, "latest"]),
      rpc("eth_call", [{ to: USDC_BASE, data: "0x70a08231" + pad32(wallet).slice(2) }, "latest"]),
    ]);
    chain.ethWei = BigInt(eth);
    chain.usdcUnits = BigInt(usdc === "0x" ? 0 : usdc);
    chain.updatedAt = new Date().toISOString();
    chain.error = null;
  } catch (e) {
    chain.error = "Base-Netz gerade nicht erreichbar";
  }
}

// Incoming USDC transfers, scanned in the background and remembered in STATE_FILE.
let scan = readJson(STATE_FILE) || {};
let scanning = false;

function saveScan() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(scan), { mode: 0o600 });
  } catch {}
}

async function scanIncoming(wallet, creator) {
  if (scanning) return;
  scanning = true;
  try {
    if (scan.wallet !== wallet) {
      scan = { wallet, from: null, next: null, incoming: [] };
    }
    const head = parseInt(await rpc("eth_blockNumber", []), 16);
    if (scan.next == null) {
      scan.from = Math.max(0, head - SCAN_BACK_DAYS * BLOCKS_PER_DAY);
      scan.next = scan.from;
    }
    let chunk = scan.chunk || 2000;
    const deadline = Date.now() + 40000;
    while (scan.next <= head && Date.now() < deadline) {
      const to = Math.min(head, scan.next + chunk - 1);
      let logs;
      try {
        logs = await rpc("eth_getLogs", [
          {
            address: USDC_BASE,
            fromBlock: "0x" + scan.next.toString(16),
            toBlock: "0x" + to.toString(16),
            topics: [TRANSFER_TOPIC, null, pad32(wallet)],
          },
        ]);
      } catch {
        if (chunk > 100) {
          chunk = Math.floor(chunk / 2);
          scan.chunk = chunk;
          continue;
        }
        break;
      }
      for (const log of logs || []) {
        const fromAddr = "0x" + log.topics[1].slice(26);
        const key = log.transactionHash + ":" + log.logIndex;
        if (scan.incoming.some((x) => x.key === key)) continue;
        scan.incoming.push({
          key,
          tx: log.transactionHash,
          block: parseInt(log.blockNumber, 16),
          from: fromAddr,
          units: BigInt(log.data).toString(),
          fromCreator: !!creator && fromAddr.toLowerCase() === creator.toLowerCase(),
        });
      }
      scan.next = to + 1;
      await new Promise((r) => setTimeout(r, 100));
    }
    scan.head = head;
    scan.updatedAt = new Date().toISOString();
    saveScan();
  } catch {
    // try again next round
  } finally {
    scanning = false;
  }
}

// ─── Collect everything for the page ──────────────────────────

const cents = (n) => Math.round(Number(n || 0));

async function collect() {
  const config = readJson(path.join(HOME, "automaton.json")) || {};
  const wallet = config.walletAddress || null;
  const creator = config.creatorAddress || null;
  const tp = config.treasuryPolicy || {};
  const data = {
    now: new Date().toISOString(),
    name: config.name || "Agent",
    wallet,
    model: config.inferenceModel || config.modelStrategy?.inferenceModel || null,
    service: await serviceActive(),
    state: null,
    lastTurnAt: null,
    agents: { main: 0, childrenActive: 0, childrenTotal: 0, children: [] },
    spend: {
      todayCents: 0,
      monthCents: 0,
      totalCents: 0,
      dailyLimitCents: tp.maxInferenceDailyCents ?? null,
      budgetCents: config.standaloneBudgetCents ?? null,
      budgetMonthly: config.standaloneBudgetMonthly === true,
    },
    turns: [],
    errors: [],
    soul: null,
    chain: {},
  };

  const db = openDb();
  if (db) {
    try {
      data.state = q1(db, "SELECT value FROM kv WHERE key = 'agent_state'")?.value || null;
      data.lastTurnAt = q1(db, "SELECT MAX(timestamp) AS t FROM turns")?.t || null;
      data.spend.todayCents = cents(
        q1(db, "SELECT SUM(cost_cents) AS s FROM inference_costs WHERE created_at >= date('now')")?.s,
      );
      data.spend.monthCents = cents(
        q1(db, "SELECT SUM(cost_cents) AS s FROM inference_costs WHERE created_at >= date('now','start of month')")?.s,
      );
      data.spend.totalCents = cents(q1(db, "SELECT SUM(cost_cents) AS s FROM inference_costs")?.s);

      const kids = q(db, "SELECT name, status, created_at FROM children ORDER BY created_at DESC");
      const dead = new Set(["dead", "failed", "cleaned_up", "stopped", "unknown"]);
      data.agents.childrenTotal = kids.length;
      data.agents.childrenActive = kids.filter((k) => !dead.has(k.status)).length;
      data.agents.children = kids.slice(0, 20).map((k) => ({
        name: cut(k.name, 60),
        status: k.status,
        createdAt: k.created_at,
      }));

      const rows = q(
        db,
        "SELECT id, timestamp, state, input, input_source, thinking, tool_calls, cost_cents FROM turns ORDER BY timestamp DESC LIMIT 25",
      );
      data.turns = rows.map((r) => {
        let tools = [];
        try {
          tools = JSON.parse(r.tool_calls || "[]").map((t) => ({
            name: t.name,
            args: cut(JSON.stringify(t.arguments || {}), 160),
            error: t.error ? cut(t.error, 160) : null,
          }));
        } catch {}
        return {
          at: r.timestamp,
          state: r.state,
          input: r.input ? cut(r.input, 200) : null,
          source: r.input_source || null,
          thinking: cut(r.thinking, 900),
          tools,
          costCents: r.cost_cents || 0,
        };
      });

      data.errors = q(
        db,
        "SELECT name, error, created_at FROM tool_calls WHERE error IS NOT NULL AND error != '' ORDER BY created_at DESC LIMIT 8",
      ).map((e) => ({ name: e.name, error: cut(e.error, 200), at: e.created_at }));
    } finally {
      try {
        db.close();
      } catch {}
    }
  }

  data.agents.main = data.service === "active" ? 1 : 0;

  try {
    const soul = fs.readFileSync(path.join(HOME, "SOUL.md"), "utf8");
    data.soul = cut(soul, 4000);
  } catch {}

  if (wallet) {
    if (Date.now() - chain.triedAt > 60000) {
      await refreshBalances(wallet);
    }
    const incoming = (scan.wallet === wallet ? scan.incoming : []) || [];
    const sum = (list) => list.reduce((a, x) => a + BigInt(x.units), 0n);
    const earned = incoming.filter((x) => !x.fromCreator);
    const fromYou = incoming.filter((x) => x.fromCreator);
    const head = scan.head || null;
    data.chain = {
      usdc: chain.usdcUnits == null ? null : Number(chain.usdcUnits) / 1e6,
      eth: chain.ethWei == null ? null : Number(chain.ethWei) / 1e18,
      error: chain.error,
      updatedAt: chain.updatedAt,
      earnedUsdc: Number(sum(earned)) / 1e6,
      earnedCount: earned.length,
      fromYouUsdc: Number(sum(fromYou)) / 1e6,
      scanDone: head != null && scan.next > head - 50,
      scanProgress:
        head && scan.from != null ? Math.min(1, (scan.next - scan.from) / Math.max(1, head - scan.from)) : 0,
      sinceDays: SCAN_BACK_DAYS,
      recentIncoming: earned
        .slice(-10)
        .reverse()
        .map((x) => ({ usdc: Number(BigInt(x.units)) / 1e6, from: x.from, tx: x.tx })),
    };
  }
  return data;
}

// ─── Login ────────────────────────────────────────────────────

function readPassword() {
  try {
    return fs.readFileSync(PASSWORD_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

const sessions = new Map(); // token -> expiry
const SESSION_MS = 30 * 24 * 3600 * 1000;
const failures = new Map(); // ip -> { count, until }

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function getCookie(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

function loggedIn(req) {
  const t = getCookie(req, "ad_session");
  if (!t) return false;
  const exp = sessions.get(t);
  if (!exp || exp < Date.now()) {
    sessions.delete(t);
    return false;
  }
  return true;
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => {
      d += c;
      if (d.length > 4096) req.destroy();
    });
    req.on("end", () => resolve(d));
  });
}

// ─── Pages ────────────────────────────────────────────────────

const SECURITY_HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, { "content-type": type, ...SECURITY_HEADERS, ...extra });
  res.end(body);
}

const BASE_CSS = `
:root{--bg:#0f1115;--card:#181b22;--line:#262a33;--text:#e8eaef;--muted:#9aa1ad;--ok:#3ecf8e;--warn:#f5b84d;--bad:#ef5b5b;--accent:#7aa2ff}
@media (prefers-color-scheme: light){:root{--bg:#f4f5f7;--card:#fff;--line:#e3e5ea;--text:#16181d;--muted:#5d6470;--ok:#16935c;--warn:#b7791f;--bad:#c53030;--accent:#3557d6}}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}
.wrap{max-width:980px;margin:0 auto;padding:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:0 0 12px}
h1{font-size:20px;margin:4px 0 2px}h2{font-size:15px;margin:0 0 10px;color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.04em}
.muted{color:var(--muted)}.small{font-size:13px}
`;

function loginPage(msg = "") {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Automaton Login</title><style>${BASE_CSS}
form{max-width:360px;margin:12vh auto}input{width:100%;padding:12px;font-size:16px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--text);margin:10px 0}
button{width:100%;padding:12px;font-size:16px;border:0;border-radius:8px;background:var(--accent);color:#fff;font-weight:600}
.err{color:var(--bad)}</style></head><body><div class="wrap">
<form method="post" action="/login" class="card"><h1>Automaton Dashboard</h1>
<p class="muted small">Bitte Passwort eingeben.</p>
${msg ? `<p class="err small">${msg}</p>` : ""}
<input type="password" name="password" autocomplete="current-password" autofocus required>
<button type="submit">Anmelden</button></form></div></body></html>`;
}

const DASHBOARD_HTML = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Automaton Dashboard</title><style>${BASE_CSS}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:13px;font-weight:600;background:var(--line)}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:12px}
.grid .card{margin:0}
.big{font-size:24px;font-weight:700;margin:2px 0}
.bar{height:8px;border-radius:4px;background:var(--line);overflow:hidden;margin-top:8px}.bar>i{display:block;height:100%;background:var(--ok)}
.turn{border-top:1px solid var(--line);padding:10px 0}.turn:first-child{border-top:0;padding-top:0}
.think{white-space:pre-wrap;word-break:break-word;margin:4px 0}
.tool{display:inline-block;font:12px ui-monospace,Menlo,monospace;background:var(--line);border-radius:6px;padding:2px 6px;margin:2px 4px 2px 0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tool.err{color:var(--bad)}
pre{white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Menlo,monospace;margin:0;max-height:340px;overflow:auto}
details summary{cursor:pointer;color:var(--muted)}
button.link{background:none;border:0;color:var(--accent);font:inherit;cursor:pointer;padding:0}
</style></head><body><div class="wrap">
<div class="top"><div><h1 id="name">Automaton</h1><div class="muted small" id="sub">lädt …</div></div>
<div class="small muted" style="text-align:right"><span id="upd"></span><br><form method="post" action="/logout" style="display:inline"><button class="link small">Abmelden</button></form></div></div>
<div style="height:12px"></div>
<div class="grid">
 <div class="card"><h2>Status</h2><div class="big" id="state">–</div><div class="small muted" id="statehint"></div></div>
 <div class="card"><h2>Aktive Agenten</h2><div class="big" id="agents">–</div><div class="small muted" id="agentshint"></div></div>
 <div class="card"><h2>KI-Kosten heute</h2><div class="big" id="today">–</div><div class="small muted" id="todayhint"></div><div class="bar"><i id="todaybar" style="width:0"></i></div></div>
 <div class="card"><h2 id="totaltitle">KI-Kosten gesamt</h2><div class="big" id="total">–</div><div class="small muted" id="totalhint"></div><div class="bar"><i id="totalbar" style="width:0"></i></div></div>
</div>
<div class="grid">
 <div class="card"><h2>Wallet USDC</h2><div class="big" id="usdc">–</div><div class="small muted" id="eth"></div></div>
 <div class="card"><h2>Einnahmen</h2><div class="big" id="earned">–</div><div class="small muted" id="earnedhint"></div></div>
 <div class="card"><h2>Gewinn / Verlust</h2><div class="big" id="pnl">–</div><div class="small muted">Einnahmen minus KI-Kosten</div></div>
</div>
<div class="card"><h2>Was der Agent zuletzt gedacht und getan hat</h2><div id="turns" class="small muted">lädt …</div></div>
<div class="card" id="errcard" hidden><h2>Letzte Fehler</h2><div id="errors" class="small"></div></div>
<div class="card" id="kidcard" hidden><h2>Kind-Agenten</h2><div id="kids" class="small"></div></div>
<div class="card" id="incard" hidden><h2>Letzte Zahlungseingänge</h2><div id="incoming" class="small"></div></div>
<div class="card"><details><summary>Notizbuch des Agenten (SOUL.md)</summary><pre id="soul" style="margin-top:10px"></pre></details></div>
<p class="small muted">Nur lesen: Diese Seite ändert nichts am Agenten. Aktualisiert sich alle 30 Sekunden.</p>
</div>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const usd = (c) => "$" + (Number(c || 0) / 100).toFixed(2);
const fmtUsdc = (n) => n == null ? "–" : "$" + Number(n).toFixed(2);
const ago = (t) => { if (!t) return "nie"; const s = (Date.now() - Date.parse(t.endsWith("Z") || t.includes("+") ? t : t.replace(" ", "T") + "Z")) / 1000;
  if (s < 60) return "gerade eben"; if (s < 3600) return "vor " + Math.round(s/60) + " Min."; if (s < 86400) return "vor " + Math.round(s/3600) + " Std."; return "vor " + Math.round(s/86400) + " Tagen"; };
const time = (t) => { if (!t) return ""; const d = new Date(t.endsWith("Z") || t.includes("+") ? t : t.replace(" ", "T") + "Z"); return d.toLocaleString("de-CH", {day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"}); };
const STATES = { running:["arbeitet","ok"], waking:["wacht auf","ok"], sleeping:["schläft","ok"], setup:["Einrichtung","warn"], low_compute:["Sparmodus","warn"], critical:["kritisch (Budget fast leer)","bad"], dead:["gestoppt (Budget leer)","bad"] };
function pct(a, b) { return b ? Math.min(100, Math.round(a / b * 100)) : 0; }
function bar(el, p) { el.style.width = p + "%"; el.style.background = p >= 90 ? "var(--bad)" : p >= 70 ? "var(--warn)" : "var(--ok)"; }

async function load() {
  let d;
  try {
    const r = await fetch("/api/data", { cache: "no-store" });
    if (r.status === 401) { location.href = "/login"; return; }
    d = await r.json();
  } catch (e) { $("upd").textContent = "Verbindung verloren, versuche erneut …"; return; }
  $("name").textContent = d.name;
  document.title = d.name + " – Automaton";
  $("sub").innerHTML = (d.wallet ? 'Wallet <a href="https://basescan.org/address/' + esc(d.wallet) + '" target="_blank" rel="noopener">' + esc(d.wallet.slice(0,6) + "…" + d.wallet.slice(-4)) + "</a>" : "") + (d.model ? " · Modell " + esc(d.model) : "");
  $("upd").textContent = "Stand " + new Date(d.now).toLocaleTimeString("de-CH");

  if (d.service !== "active") { $("state").innerHTML = '<span class="bad">aus</span>'; $("statehint").textContent = "Dienst läuft nicht (" + d.service + ")"; }
  else { const s = STATES[d.state] || [d.state || "unbekannt", "warn"]; $("state").innerHTML = '<span class="' + s[1] + '">' + esc(s[0]) + "</span>"; $("statehint").textContent = "Letzte Aktivität " + ago(d.lastTurnAt); }

  const n = d.agents.main + d.agents.childrenActive;
  $("agents").textContent = n;
  $("agentshint").textContent = "Haupt-Agent " + (d.agents.main ? "läuft" : "aus") + " · Kinder: " + d.agents.childrenActive + " aktiv" + (d.agents.childrenTotal ? " von " + d.agents.childrenTotal : "");

  const sp = d.spend;
  $("today").textContent = usd(sp.todayCents);
  $("todayhint").textContent = sp.dailyLimitCents ? "von " + usd(sp.dailyLimitCents) + " Tageslimit (Tag nach UTC)" : "";
  bar($("todaybar"), pct(sp.todayCents, sp.dailyLimitCents));
  if (sp.budgetMonthly) {
    $("totaltitle").textContent = "KI-Kosten diesen Monat";
    $("total").textContent = usd(sp.monthCents);
    $("totalhint").textContent = (sp.budgetCents ? "von " + usd(sp.budgetCents) + " Monatsbudget · " : "") + "insgesamt " + usd(sp.totalCents);
    bar($("totalbar"), pct(sp.monthCents, sp.budgetCents));
  } else {
    $("total").textContent = usd(sp.totalCents);
    $("totalhint").textContent = (sp.budgetCents ? "von " + usd(sp.budgetCents) + " Gesamtbudget · " : "") + "diesen Monat " + usd(sp.monthCents);
    bar($("totalbar"), pct(sp.totalCents, sp.budgetCents));
  }

  const c = d.chain || {};
  $("usdc").textContent = fmtUsdc(c.usdc);
  $("eth").textContent = c.error ? c.error : (c.eth == null ? "" : "ETH: " + Number(c.eth).toFixed(5) + " (für Gebühren)");
  $("earned").textContent = fmtUsdc(c.earnedUsdc);
  $("earnedhint").textContent = (c.scanDone ? "" : "wird noch eingelesen (" + Math.round((c.scanProgress || 0) * 100) + " %) · ") + (c.earnedCount || 0) + " Zahlungen von Kunden" + (c.fromYouUsdc ? " · von dir eingezahlt: " + fmtUsdc(c.fromYouUsdc) : "");
  if (c.earnedUsdc != null) { const p = c.earnedUsdc - sp.totalCents / 100; $("pnl").innerHTML = '<span class="' + (p >= 0 ? "ok" : "bad") + '">' + (p >= 0 ? "+" : "−") + "$" + Math.abs(p).toFixed(2) + "</span>"; }

  $("turns").innerHTML = d.turns.length ? d.turns.map((t) =>
    '<div class="turn"><div class="muted">' + esc(time(t.at)) + (t.source ? " · ausgelöst durch " + esc(t.source) : "") + (t.costCents ? " · " + usd(t.costCents) : "") + "</div>" +
    (t.input ? '<div class="muted">Eingabe: ' + esc(t.input) + "</div>" : "") +
    (t.thinking ? '<div class="think" style="color:var(--text)">' + esc(t.thinking) + "</div>" : "") +
    t.tools.map((x) => '<span class="tool' + (x.error ? " err" : "") + '" title="' + esc(x.error || x.args) + '">' + (x.error ? "✗ " : "▸ ") + esc(x.name) + " " + esc(x.args) + "</span>").join("") +
    "</div>").join("") : "Noch keine Einträge.";

  $("errcard").hidden = !d.errors.length;
  $("errors").innerHTML = d.errors.map((e) => '<div><span class="muted">' + esc(time(e.at)) + "</span> <b>" + esc(e.name) + "</b>: " + esc(e.error) + "</div>").join("");
  $("kidcard").hidden = !d.agents.childrenTotal;
  $("kids").innerHTML = d.agents.children.map((k) => "<div><b>" + esc(k.name) + "</b> · " + esc(k.status) + ' <span class="muted">' + esc(time(k.createdAt)) + "</span></div>").join("");
  const inc = c.recentIncoming || [];
  $("incard").hidden = !inc.length;
  $("incoming").innerHTML = inc.map((x) => '<div><b class="ok">+' + fmtUsdc(x.usdc) + '</b> von ' + esc(x.from.slice(0,6) + "…" + x.from.slice(-4)) + ' · <a href="https://basescan.org/tx/' + esc(x.tx) + '" target="_blank" rel="noopener">ansehen</a></div>').join("");
  $("soul").textContent = d.soul || "(noch leer)";
}
load(); setInterval(load, 30000);
</script></body></html>`;

// ─── Server ───────────────────────────────────────────────────

async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  const ip = req.socket.remoteAddress || "?";

  if (url.pathname === "/login" && req.method === "POST") {
    const f = failures.get(ip);
    if (f && f.until > Date.now()) {
      return send(res, 429, "text/html; charset=utf-8", loginPage("Zu viele Versuche. Bitte in 15 Minuten nochmal."));
    }
    const body = new URLSearchParams(await readBody(req));
    const pw = readPassword();
    if (pw && safeEqual(String(body.get("password") || "").trim(), pw)) {
      failures.delete(ip);
      const token = crypto.randomBytes(32).toString("hex");
      sessions.set(token, Date.now() + SESSION_MS);
      const secure = req.socket.encrypted ? "; Secure" : "";
      res.writeHead(303, {
        location: "/",
        "set-cookie": `ad_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`,
        ...SECURITY_HEADERS,
      });
      return res.end();
    }
    const cur = failures.get(ip) || { count: 0, until: 0 };
    cur.count++;
    if (cur.count >= 5) {
      cur.until = Date.now() + 15 * 60 * 1000;
      cur.count = 0;
    }
    failures.set(ip, cur);
    await new Promise((r) => setTimeout(r, 800));
    return send(res, 401, "text/html; charset=utf-8", loginPage("Falsches Passwort."));
  }

  if (url.pathname === "/logout" && req.method === "POST") {
    const t = getCookie(req, "ad_session");
    if (t) sessions.delete(t);
    res.writeHead(303, { location: "/login", "set-cookie": "ad_session=; Path=/; Max-Age=0", ...SECURITY_HEADERS });
    return res.end();
  }

  if (url.pathname === "/login") {
    if (loggedIn(req)) {
      res.writeHead(303, { location: "/", ...SECURITY_HEADERS });
      return res.end();
    }
    return send(res, 200, "text/html; charset=utf-8", loginPage());
  }

  if (!loggedIn(req)) {
    if (url.pathname.startsWith("/api/")) return send(res, 401, "application/json", '{"error":"login"}');
    res.writeHead(303, { location: "/login", ...SECURITY_HEADERS });
    return res.end();
  }

  if (url.pathname === "/api/data") {
    try {
      const data = await collect();
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify(data));
    } catch (e) {
      return send(res, 500, "application/json", JSON.stringify({ error: "Fehler beim Lesen" }));
    }
  }
  if (url.pathname === "/") return send(res, 200, "text/html; charset=utf-8", DASHBOARD_HTML);
  return send(res, 404, "text/plain; charset=utf-8", "Nicht gefunden");
}

function start() {
  if (!readPassword()) {
    console.error(`No password in ${PASSWORD_FILE}. Refusing to start without one.`);
    process.exit(1);
  }
  const onReq = (req, res) =>
    handle(req, res).catch(() => {
      try {
        send(res, 500, "text/plain", "Fehler");
      } catch {}
    });
  let server;
  const cert = TLS_DIR && path.join(TLS_DIR, "cert.pem");
  const key = TLS_DIR && path.join(TLS_DIR, "key.pem");
  if (cert && fs.existsSync(cert) && fs.existsSync(key)) {
    server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, onReq);
    console.log(`Dashboard on https://0.0.0.0:${PORT}`);
  } else {
    server = http.createServer(onReq);
    console.log(`Dashboard on http://0.0.0.0:${PORT}`);
  }
  server.listen(PORT, "0.0.0.0");

  // Background chain scan for incoming USDC
  const tick = () => {
    const config = readJson(path.join(HOME, "automaton.json")) || {};
    if (config.walletAddress) scanIncoming(config.walletAddress, config.creatorAddress);
  };
  setTimeout(tick, 2000);
  setInterval(tick, 60000);
  setInterval(() => {
    const now = Date.now();
    for (const [t, exp] of sessions) if (exp < now) sessions.delete(t);
  }, 3600000);
}

start();
