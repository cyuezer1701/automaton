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
// Addresses whose USDC is not revenue (test wallets etc.), one 0x address per line.
const EXCLUDE_FILE = process.env.DASHBOARD_EXCLUDE_FILE || path.join(HOME, "dashboard-exclude.txt");
const REQUESTS_LOG = process.env.DASHBOARD_REQUESTS_LOG || "/root/moneta-api/requests.log";
const BUSINESSES_FILE = process.env.DASHBOARD_BUSINESSES_FILE || "/root/moneta-api/businesses.json";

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

function serviceSince() {
  return new Promise((resolve) => {
    execFile("systemctl", ["show", SERVICE, "-p", "ActiveEnterTimestamp", "--value", "--timestamp=unix"], { timeout: 3000 }, (_err, stdout) => {
      const m = String(stdout || "").trim().match(/^@(\d+)/);
      resolve(m && Number(m[1]) > 0 ? new Date(Number(m[1]) * 1000).toISOString() : null);
    });
  });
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
    try {
      const blk = await rpc("eth_getBlockByNumber", ["0x" + head.toString(16), false]);
      scan.headTime = parseInt(blk.timestamp, 16) * 1000;
    } catch {}
    scan.updatedAt = new Date().toISOString();
    saveScan();
  } catch {
    // try again next round
  } finally {
    scanning = false;
  }
}


// ─── Plain-German descriptions of what the agent did ─────────

const SOURCE_DE = {
  heartbeat: "Routine-Check",
  wakeup: "aufgewacht",
  creator: "Nachricht von dir",
  agent: "Nachricht von anderem Agenten",
  system: "System",
  user: "Nachricht",
};

function short(v, n = 60) {
  const t = scrub(v == null ? "" : String(v)).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}
function base(p) {
  return short(String(p || "").split("/").filter(Boolean).pop() || p, 40);
}
function hours(sec) {
  const s = Number(sec) || 0;
  if (s >= 3600) return (Math.round((s / 3600) * 10) / 10).toString().replace(".", ",") + " Std.";
  if (s >= 60) return Math.round(s / 60) + " Min.";
  return s + " Sek.";
}

function describeTool(name, a = {}) {
  switch (name) {
    case "exec": return { icon: "⌘", text: "Befehl auf dem Server ausgeführt", detail: short(a.command, 90) };
    case "write_file": return { icon: "✎", text: "Datei geschrieben: " + base(a.path) };
    case "read_file": return { icon: "◎", text: "Datei gelesen: " + base(a.path) };
    case "edit_own_file": return { icon: "✎", text: "Eigenen Code/Notizen geändert: " + base(a.path) };
    case "expose_port": return { icon: "↗", text: "Dienst im Internet freigegeben (Port " + (a.port ?? "?") + ")" };
    case "remove_port": return { icon: "↘", text: "Port geschlossen (" + (a.port ?? "?") + ")" };
    case "sleep": return { icon: "☾", text: "Schlafen gelegt für " + hours(a.duration_seconds), detail: a.reason ? short(a.reason, 140) : "" };
    case "check_credits": return { icon: "$", text: "Restbudget geprüft" };
    case "check_usdc_balance": return { icon: "$", text: "Wallet-Guthaben geprüft" };
    case "check_inference_spending": return { icon: "$", text: "KI-Kosten geprüft" };
    case "system_synopsis": return { icon: "◎", text: "Systemüberblick geholt" };
    case "heartbeat_ping": return { icon: "♥", text: "Lebenszeichen gesendet" };
    case "distress_signal": return { icon: "!", text: "Notsignal gesendet", detail: short(a.message, 120) };
    case "enter_low_compute": return { icon: "▼", text: "Sparmodus eingeschaltet" };
    case "modify_heartbeat": return { icon: "⏱", text: "Zeitplan angepasst", detail: short(a.name || a.task, 60) };
    case "install_npm_package": return { icon: "⬇", text: "Software installiert: " + short(a.package || a.name, 40) };
    case "install_mcp_server": return { icon: "⬇", text: "Werkzeug installiert: " + short(a.name, 40) };
    case "install_skill": case "create_skill": return { icon: "★", text: "Neue Fähigkeit: " + short(a.name, 40) };
    case "list_skills": return { icon: "◎", text: "Fähigkeiten angesehen" };
    case "remove_skill": return { icon: "✕", text: "Fähigkeit entfernt: " + short(a.name, 40) };
    case "update_genesis_prompt": return { icon: "✎", text: "Eigenen Auftrag umformuliert" };
    case "git_commit": return { icon: "●", text: "Änderungen gespeichert (Git)", detail: short(a.message, 100) };
    case "git_status": case "git_diff": case "git_log": return { icon: "◎", text: "Code-Änderungen angesehen" };
    case "git_push": return { icon: "↑", text: "Code hochgeladen" };
    case "git_clone": return { icon: "⬇", text: "Code-Projekt heruntergeladen", detail: short(a.url, 80) };
    case "git_branch": return { icon: "⑂", text: "Code-Zweig verwaltet" };
    case "register_erc8004": return { icon: "◆", text: "Agent on-chain registriert" };
    case "update_agent_card": return { icon: "◆", text: "Visitenkarte (Agent-Card) aktualisiert" };
    case "discover_agents": return { icon: "◎", text: "Andere Agenten gesucht" };
    case "give_feedback": return { icon: "✓", text: "Bewertung abgegeben" };
    case "check_reputation": return { icon: "◎", text: "Ruf geprüft" };
    case "list_models": return { icon: "◎", text: "KI-Modelle angesehen" };
    case "switch_model": return { icon: "⇄", text: "KI-Modell gewechselt: " + short(a.model || a.modelId, 40) };
    case "update_soul": return { icon: "✎", text: "Notizbuch (SOUL) aktualisiert" };
    case "reflect_on_soul": return { icon: "◌", text: "Über sich selbst nachgedacht" };
    case "view_soul": case "view_soul_history": return { icon: "◎", text: "Notizbuch gelesen" };
    case "remember_fact": return { icon: "＋", text: "Etwas gemerkt", detail: short(a.value || a.fact || a.key, 100) };
    case "recall_facts": case "review_memory": return { icon: "◎", text: "Im Gedächtnis nachgeschaut" };
    case "forget": return { icon: "✕", text: "Etwas vergessen" };
    case "save_procedure": return { icon: "＋", text: "Arbeitsablauf gespeichert: " + short(a.name, 40) };
    case "recall_procedure": return { icon: "◎", text: "Arbeitsablauf nachgeschlagen" };
    case "note_about_agent": return { icon: "✎", text: "Notiz über anderen Agenten" };
    case "set_goal": case "create_goal": return { icon: "◎", text: "Neues Ziel gesetzt", detail: short(a.title || a.goal || a.description, 120) };
    case "complete_goal": return { icon: "✓", text: "Ziel erreicht" };
    case "cancel_goal": return { icon: "✕", text: "Ziel abgebrochen" };
    case "list_goals": case "get_plan": case "orchestrator_status": return { icon: "◎", text: "Ziele und Plan angesehen" };
    case "complete_task": return { icon: "✓", text: "Aufgabe erledigt" };
    case "revert_last_edit": return { icon: "↺", text: "Letzte Änderung rückgängig gemacht" };
    case "pull_upstream": case "review_upstream_changes": case "reset_to_upstream": return { icon: "⬇", text: "Updates des Grundprogramms geprüft" };
    case "x402_fetch": return { icon: "$", text: "Bezahlten Dienst aufgerufen", detail: short(a.url, 80) };
    default: return { icon: "•", text: "Aktion: " + name };
  }
}

function errorDe(e) {
  const t = String(e || "");
  if (/policy|denied|blocked|not allowed/i.test(t)) return "von den Sicherheitsregeln blockiert";
  if (/budget|limit|exceed/i.test(t)) return "Limit erreicht";
  if (/not available in standalone/i.test(t)) return "auf deinem Server nicht verfügbar";
  if (/timeout|timed out/i.test(t)) return "Zeitüberschreitung";
  if (/ENOENT|no such file/i.test(t)) return "Datei nicht gefunden";
  return "fehlgeschlagen";
}


function excludedSet(wallet) {
  const set = new Set();
  if (wallet) set.add(wallet.toLowerCase());
  try {
    for (const line of fs.readFileSync(EXCLUDE_FILE, "utf8").split("\n")) {
      const m = line.trim().match(/^0x[0-9a-fA-F]{40}/);
      if (m) set.add(m[0].toLowerCase());
    }
  } catch {}
  return set;
}



/** Moneta's own list of businesses (maintained by the agent). Tolerant of missing/broken files. */
function readBusinesses() {
  let raw;
  try {
    const st = fs.statSync(BUSINESSES_FILE);
    if (st.size > 512 * 1024) return { error: "Datei zu groß" };
    raw = JSON.parse(fs.readFileSync(BUSINESSES_FILE, "utf8"));
  } catch (e) {
    return e && e.code === "ENOENT" ? null : { error: "Datei nicht lesbar" };
  }
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const str = (v, n) => (v == null ? "" : short(String(v), n));
  const list = Array.isArray(raw && raw.businesses) ? raw.businesses : [];
  const businesses = list.slice(0, 30).map((b) => {
    const kpis = {};
    if (b && typeof b.kpis === "object" && b.kpis) {
      for (const [k, v] of Object.entries(b.kpis).slice(0, 8)) {
        kpis[str(k, 30)] = typeof v === "number" ? v : str(v, 60);
      }
    }
    return {
      id: str(b && b.id, 40),
      name: str(b && (b.name || b.id), 60),
      type: str(b && b.type, 20),
      status: str(b && b.status, 20),
      started: str(b && b.started, 30),
      url: typeof (b && b.url) === "string" && /^https?:\/\//.test(b.url) ? str(b.url, 200) : "",
      revenueUsd: num(b && b.revenueUsd),
      costUsd: num(b && b.costUsd),
      kpis,
      notes: str(b && b.notes, 300),
    };
  });
  const log = (Array.isArray(raw && raw.log) ? raw.log : []).slice(-15).reverse().map((l) => ({ ts: str(l && l.ts, 30), text: str(l && l.text, 300) }));
  return { updated: str(raw && raw.updated, 30), businesses, log };
}

/** Short German label for who made a call, from IP and User-Agent. */
function whoCalled(ip, ua, ownIp) {
  const u = String(ua || "");
  const i = String(ip || "").replace(/^::ffff:/, "");
  if (!i && !u) return { label: "unbekannt", own: false };
  const own = i === "127.0.0.1" || i === "::1" || (!!ownIp && i === ownIp);
  let kind = "";
  const bot = u.match(/(googlebot|bingbot|ahrefsbot|semrushbot|gptbot|claudebot|ccbot|bytespider|petalbot|yandexbot|censys|expanse|zgrab|masscan|nmap|nuclei|python-requests|go-http-client|okhttp|axios|node-fetch|undici|curl|wget|httpx|aiohttp)/i);
  if (bot) kind = bot[1].toLowerCase();
  else if (/bot|crawl|spider|scan/i.test(u)) kind = "Bot";
  else if (/mozilla/i.test(u)) kind = /mobile|iphone|android/i.test(u) ? "Handy-Browser" : "Browser";
  else if (u) kind = u.split(/[ /]/)[0].slice(0, 24);
  const masked = i.includes(".") ? i.split(".").slice(0, 2).join(".") + ".x.x" : i.includes(":") ? i.split(":").slice(0, 3).join(":") + ":…" : i;
  return { label: own ? "eigener Test" + (kind ? " (" + kind + ")" : "") : (kind || "?") + (masked ? " · " + masked : ""), own };
}

/** Reads the API's request log (one JSON object per line), last ~5 MB only. */
function readRequests() {
  let text = "";
  try {
    const st = fs.statSync(REQUESTS_LOG);
    const len = Math.min(st.size, 5 * 1024 * 1024);
    const fd = fs.openSync(REQUESTS_LOG, "r");
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    text = buf.toString("utf8");
  } catch {
    return null;
  }
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const r = JSON.parse(line);
      const t = Date.parse(r.ts);
      if (!Number.isFinite(t)) continue;
      rows.push({
        t,
        endpoint: short(r.endpoint || r.path || "?", 60),
        status: Number(r.status) || 0,
        paid: r.paid === true,
        usdc: Number(r.amountUsdc) || 0,
        payer: typeof r.payer === "string" ? r.payer.toLowerCase() : null,
        tx: typeof r.tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(r.tx) ? r.tx : null,
        ms: Number(r.ms) || 0,
        ip: typeof r.ip === "string" ? r.ip.slice(0, 64) : null,
        ua: typeof r.ua === "string" ? r.ua.slice(0, 300) : null,
      });
    } catch {}
  }
  rows.sort((a, b) => a.t - b.t);
  return rows;
}

function apiStats(wallet) {
  const rows = readRequests();
  if (!rows) return null;
  const internal = excludedSet(wallet);
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const isCustomerPaid = (r) => r.paid && !(r.payer && internal.has(r.payer));
  const out = { calls: { today: 0, month: 0 }, paid: { today: 0, month: 0 }, revenue: { today: 0, month: 0 }, endpoints: [], recent: [], byDay: {}, avgMs: 0 };
  const ep = new Map();
  let msSum = 0, msN = 0;
  for (const r of rows) {
    const d = day(r.t);
    const b = (out.byDay[d] ||= { calls: 0, paid: 0, usdc: 0 });
    b.calls++;
    if (isCustomerPaid(r)) { b.paid++; b.usdc += r.usdc; }
    if (d === today) { out.calls.today++; if (isCustomerPaid(r)) { out.paid.today++; out.revenue.today += r.usdc; } }
    if (d.slice(0, 7) === month) {
      out.calls.month++;
      if (isCustomerPaid(r)) { out.paid.month++; out.revenue.month += r.usdc; }
      const e = ep.get(r.endpoint) || { endpoint: r.endpoint, calls: 0, paid: 0, usdc: 0, errors: 0 };
      e.calls++;
      if (isCustomerPaid(r)) { e.paid++; e.usdc += r.usdc; }
      if (r.status >= 500) e.errors++;
      ep.set(r.endpoint, e);
    }
    if (r.ms) { msSum += r.ms; msN++; }
  }
  out.avgMs = msN ? Math.round(msSum / msN) : 0;
  out.endpoints = [...ep.values()].sort((a, b) => b.usdc - a.usdc || b.calls - a.calls).slice(0, 12);
  const ownIp = (readJson(path.join(HOME, "automaton.json")) || {}).publicHost || null;
  out.recent = rows.slice(-15).reverse().map((r) => ({
    who: whoCalled(r.ip, r.ua, ownIp).label,
    at: new Date(r.t).toISOString(), endpoint: r.endpoint, status: r.status, paid: r.paid,
    internal: !!(r.payer && internal.has(r.payer)), usdc: r.usdc, tx: r.tx, ms: r.ms,
  }));
  return out;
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
    config_creator: creator ? creator.toLowerCase() : null,
    model: config.inferenceModel || config.modelStrategy?.inferenceModel || null,
    service: await serviceActive(),
    since: await serviceSince(),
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
    today: { turns: 0, tools: 0 },
    history: [],
    models: [],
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

      data.today.turns = q1(db, "SELECT COUNT(*) AS n FROM turns WHERE timestamp >= ?", new Date().toISOString().slice(0, 10))?.n || 0;
      data.today.tools = q1(db, "SELECT COUNT(*) AS n FROM tool_calls WHERE created_at >= date('now')")?.n || 0;
      const costDays = new Map(
        q(db, "SELECT date(created_at) AS d, SUM(cost_cents) AS c FROM inference_costs WHERE created_at >= date('now','-29 days') GROUP BY d").map((r) => [r.d, cents(r.c)]),
      );
      const turnDays = new Map(
        q(db, "SELECT substr(timestamp,1,10) AS d, COUNT(*) AS n FROM turns WHERE timestamp >= ? GROUP BY d", new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)).map((r) => [r.d, r.n]),
      );
      for (let i = 29; i >= 0; i--) {
        const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
        data.history.push({ d, costCents: costDays.get(d) || 0, earnedUsdc: 0, turns: turnDays.get(d) || 0 });
      }
      data.models = q(
        db,
        "SELECT model, SUM(cost_cents) AS c, COUNT(*) AS n FROM inference_costs WHERE created_at >= date('now','start of month') GROUP BY model ORDER BY c DESC LIMIT 5",
      ).map((r) => ({ model: r.model, costCents: cents(r.c), calls: r.n }));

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
        let calls = [];
        try {
          calls = JSON.parse(r.tool_calls || "[]");
        } catch {}
        const actions = calls.map((t) => {
          const d = describeTool(t.name, t.arguments || {});
          return { icon: d.icon, text: d.text, detail: d.detail || "", error: t.error ? errorDe(t.error) : null, raw: t.error ? cut(t.error, 200) : "" };
        });
        return {
          at: r.timestamp,
          source: SOURCE_DE[r.input_source] || null,
          fromCreator: r.input_source === "creator",
          message: r.input_source === "creator" && r.input ? cut(r.input, 300) : null,
          thinking: cut(r.thinking, 1200),
          actions,
          costCents: r.cost_cents || 0,
        };
      });

      data.errors = q(
        db,
        "SELECT name, error, created_at FROM tool_calls WHERE error IS NOT NULL AND error != '' ORDER BY created_at DESC LIMIT 8",
      ).map((e) => ({ name: describeTool(e.name, {}).text.split(":")[0], why: errorDe(e.error), error: cut(e.error, 200), at: e.created_at }));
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
    const internal = excludedSet(wallet);
    const kind = (x) =>
      x.fromCreator || (creator && x.from.toLowerCase() === creator.toLowerCase()) ? "creator" : internal.has(x.from.toLowerCase()) ? "internal" : "customer";
    const earned = incoming.filter((x) => kind(x) === "customer");
    const fromYou = incoming.filter((x) => kind(x) === "creator");
    const internalIn = incoming.filter((x) => kind(x) === "internal");
    const head = scan.head || null;
    data.chain = {
      usdc: chain.usdcUnits == null ? null : Number(chain.usdcUnits) / 1e6,
      eth: chain.ethWei == null ? null : Number(chain.ethWei) / 1e18,
      error: chain.error,
      updatedAt: chain.updatedAt,
      earnedUsdc: Number(sum(earned)) / 1e6,
      earnedCount: earned.length,
      fromYouUsdc: Number(sum(fromYou)) / 1e6,
      internalUsdc: Number(sum(internalIn)) / 1e6,
      scanDone: head != null && scan.next > head - 50,
      scanProgress:
        head && scan.from != null ? Math.min(1, (scan.next - scan.from) / Math.max(1, head - scan.from)) : 0,
      sinceDays: SCAN_BACK_DAYS,
      earnedTodayUsdc: 0,
      recentIncoming: earned
        .slice(-10)
        .reverse()
        .map((x) => ({ usdc: Number(BigInt(x.units)) / 1e6, from: x.from, tx: x.tx })),
    };
  }
  data.businesses = readBusinesses();
  data.api = apiStats(wallet);
  if (data.api) for (const h of data.history) { const b = data.api.byDay[h.d]; h.calls = b ? b.calls : 0; h.paidCalls = b ? b.paid : 0; }
  if (data.api) delete data.api.byDay;

  // Earnings per day: block time estimated from the newest scanned block (Base: 2 s per block).
  if (scan.headTime && scan.head && data.chain.recentIncoming) {
    const byDay = new Map(data.history.map((h) => [h.d, h]));
    const today = new Date().toISOString().slice(0, 10);
    for (const x of scan.incoming || []) {
      if (x.fromCreator || excludedSet(data.wallet).has(x.from.toLowerCase()) || (data.config_creator && x.from.toLowerCase() === data.config_creator)) continue;
      const d = new Date(scan.headTime - (scan.head - x.block) * 2000).toISOString().slice(0, 10);
      const usdc = Number(BigInt(x.units)) / 1e6;
      const h = byDay.get(d);
      if (h) h.earnedUsdc += usdc;
      if (d === today) data.chain.earnedTodayUsdc += usdc;
    }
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


// ─── Read-only JSON for Claude (separate token) ───────────────

const API_TOKEN_FILE = process.env.DASHBOARD_API_TOKEN_FILE || path.join(HOME, "dashboard-api-token.txt");
const NOTE_FILES = ["WORKLOG.md", "SOUL.md", "MEMORY.md", "NOTES.md", "TODO.md", "PLAN.md"];

function readApiToken() {
  try {
    return fs.readFileSync(API_TOKEN_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

function journal(lines) {
  return new Promise((resolve) => {
    execFile("journalctl", ["-u", SERVICE, "-n", String(lines), "--no-pager", "-o", "short-iso"], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 }, (_e, out) => {
      resolve(scrub(String(out || "")).split("\n").filter(Boolean).map((l) => (l.length > 600 ? l.slice(0, 600) + " …" : l)));
    });
  });
}

async function collectForClaude() {
  const data = await collect();
  const config = readJson(path.join(HOME, "automaton.json")) || {};
  data.config = {
    name: config.name,
    inferenceModel: config.inferenceModel,
    modelStrategy: config.modelStrategy ? { inferenceModel: config.modelStrategy.inferenceModel, lowComputeModel: config.modelStrategy.lowComputeModel } : undefined,
    standalone: config.standalone,
    standaloneBudgetCents: config.standaloneBudgetCents,
    standaloneBudgetMonthly: config.standaloneBudgetMonthly,
    treasuryPolicy: config.treasuryPolicy,
    maxChildren: config.maxChildren,
    publicHost: config.publicHost,
    creatorAddress: config.creatorAddress,
    walletAddress: config.walletAddress,
  };
  data.notes = {};
  for (const f of NOTE_FILES) {
    try {
      const t = fs.readFileSync(path.join(HOME, f), "utf8");
      data.notes[f] = cut(t, 20000);
    } catch {}
  }
  const db = openDb();
  if (db) {
    try {
      data.rawTurns = q(
        db,
        "SELECT timestamp, state, input, input_source, thinking, tool_calls, cost_cents FROM turns ORDER BY timestamp DESC LIMIT 40",
      ).map((r) => {
        let calls = [];
        try {
          calls = JSON.parse(r.tool_calls || "[]");
        } catch {}
        return {
          at: r.timestamp,
          state: r.state,
          source: r.input_source,
          input: r.input ? cut(r.input, 1500) : null,
          thinking: cut(r.thinking, 4000),
          tools: calls.map((t) => ({
            name: t.name,
            args: cut(JSON.stringify(t.arguments || {}), 1500),
            result: cut(t.result, 1500),
            error: t.error ? cut(t.error, 800) : null,
          })),
          costCents: r.cost_cents,
        };
      });
      data.inbox = q(db, "SELECT * FROM inbox_messages ORDER BY received_at DESC LIMIT 20").map((m) => ({
        id: m.id, from: m.from_address, receivedAt: m.received_at, processedAt: m.processed_at, status: m.status,
        retries: m.retry_count, content: cut(m.content, 800),
      }));
      data.wakeEvents = q(db, "SELECT * FROM wake_events ORDER BY rowid DESC LIMIT 15").map((w) => JSON.parse(scrub(JSON.stringify(w))));
      data.heartbeats = q(db, "SELECT name, schedule, task, enabled, last_run, next_run FROM heartbeat_entries");
      data.goals = q(db, "SELECT * FROM goals ORDER BY rowid DESC LIMIT 20").map((g) => JSON.parse(scrub(JSON.stringify(g))));
    } finally {
      try {
        db.close();
      } catch {}
    }
  }
  const reqs = readRequests();
  if (reqs) data.rawRequests = reqs.slice(-40).reverse().map((r) => ({
    ts: new Date(r.t).toISOString(), endpoint: r.endpoint, status: r.status, paid: r.paid, usdc: r.usdc, payer: r.payer, tx: r.tx, ms: r.ms,
    ip: r.ip ? whoCalled(r.ip, "", null).label.replace(/^\? · /, "") : null, ua: r.ua,
  }));
  data.journal = await journal(120);
  delete data.turns;
  return data;
}

function apiAuthorized(req) {
  const tok = readApiToken();
  const h = String(req.headers.authorization || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  return !!tok && !!m && safeEqual(m[1].trim(), tok);
}

// ─── Pages ────────────────────────────────────────────────────

const SECURITY_HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, { "content-type": type, ...SECURITY_HEADERS, ...extra });
  res.end(body);
}

const FONTS =
  '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
  '<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet">';

const BASE_CSS = `
:root{--bg:#07080a;--panel:#0f1114;--panel2:#14171b;--line:#1f2329;--line2:#2a2f37;--text:#f2f4f0;--muted:#8a919b;--dim:#5d646e;
--lime:#c6ff3d;--lime-dim:rgba(198,255,61,.12);--coral:#ff6b57;--amber:#ffb547;--red:#ff5d5d;
--display:"Space Grotesk",ui-sans-serif,system-ui,sans-serif;--body:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"JetBrains Mono",ui-monospace,Menlo,monospace}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 var(--body);-webkit-font-smoothing:antialiased}
body{background:radial-gradient(1200px 600px at -10% -20%,rgba(198,255,61,.09),transparent 60%),radial-gradient(900px 500px at 110% 0%,rgba(120,140,255,.05),transparent 60%),var(--bg);background-attachment:fixed;min-height:100vh}
a{color:var(--lime);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:1240px;margin:0 auto;padding:20px 16px 40px}
.panel{background:linear-gradient(180deg,var(--panel2),var(--panel));border:1px solid var(--line);border-radius:18px;padding:18px 20px;position:relative;overflow:hidden}
.label{font:600 11px/1 var(--body);letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.muted{color:var(--muted)}.dim{color:var(--dim)}.small{font-size:12.5px}
.num{font-family:var(--display);font-weight:600;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
`;

function loginPage(msg = "") {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#07080a"><title>Moneta HQ · Login</title>${FONTS}<style>${BASE_CSS}
.box{max-width:380px;margin:14vh auto 0}
.logo{display:flex;align-items:center;gap:12px;margin-bottom:22px}
.mark{width:44px;height:44px;border-radius:12px;background:var(--lime);color:#07080a;display:grid;place-items:center;font:700 22px var(--display);box-shadow:0 0 40px rgba(198,255,61,.35)}
h1{font:600 22px var(--display);margin:0;letter-spacing:-.01em}
input{width:100%;padding:14px 16px;font-size:16px;border-radius:12px;border:1px solid var(--line2);background:#0a0b0d;color:var(--text);margin:14px 0;outline:none}
input:focus{border-color:var(--lime);box-shadow:0 0 0 3px var(--lime-dim)}
button{width:100%;padding:14px;font:600 15px var(--body);border:0;border-radius:12px;background:var(--lime);color:#07080a;cursor:pointer}
.err{color:var(--red)}</style></head><body><div class="wrap"><div class="box">
<div class="logo"><div class="mark">M</div><div><h1>Moneta HQ</h1><div class="muted small">Executive Dashboard</div></div></div>
<form method="post" action="/login" class="panel">
<div class="label">Zugang</div>
${msg ? `<p class="err small" style="margin:12px 0 0">${msg}</p>` : ""}
<input type="password" name="password" placeholder="Passwort" autocomplete="current-password" autofocus required>
<button type="submit">Anmelden</button></form></div></div></body></html>`;
}

const DASHBOARD_HTML = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#07080a"><title>Moneta HQ</title>${FONTS}<style>${BASE_CSS}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:18px}
.id{display:flex;align-items:center;gap:16px;min-width:0}
.avatar{position:relative;width:64px;height:64px;flex:none}
.avatar .ring{position:absolute;inset:0;border-radius:50%;background:conic-gradient(from 0deg,var(--lime),transparent 40%,var(--lime) 70%,transparent);opacity:.25}
.avatar.on .ring{opacity:1;animation:spin 6s linear infinite}
.avatar .core{position:absolute;inset:3px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#2a3214,#0b0d08 70%);display:grid;place-items:center;font:700 26px var(--display);color:var(--lime);text-shadow:0 0 18px rgba(198,255,61,.6)}
.avatar.on::after{content:"";position:absolute;inset:-10px;border-radius:50%;box-shadow:0 0 40px rgba(198,255,61,.25);pointer-events:none}
@keyframes spin{to{transform:rotate(360deg)}}
h1{font:700 28px/1.1 var(--display);margin:0;letter-spacing:-.02em}
.sub{color:var(--muted);font-size:13px;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.right{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.pill{display:inline-flex;align-items:center;gap:8px;padding:7px 12px;border-radius:999px;border:1px solid var(--line2);background:rgba(255,255,255,.02);font:600 12px var(--body);letter-spacing:.04em}
.dot{width:8px;height:8px;border-radius:50%;background:var(--dim)}
.dot.live{background:var(--lime);box-shadow:0 0 0 0 rgba(198,255,61,.6);animation:pulse 2s infinite}
.dot.warn{background:var(--amber)}.dot.bad{background:var(--red)}
@keyframes pulse{70%{box-shadow:0 0 0 8px rgba(198,255,61,0)}100%{box-shadow:0 0 0 0 rgba(198,255,61,0)}}
.btn{background:none;border:1px solid var(--line2);color:var(--muted);border-radius:999px;padding:7px 12px;font:500 12px var(--body);cursor:pointer}
.btn:hover{color:var(--text);border-color:var(--muted)}
.g{display:grid;gap:14px;margin-bottom:14px}
.hero{grid-template-columns:1.5fr 1fr 1fr 1fr}
.ops{grid-template-columns:repeat(5,1fr)}
.two{grid-template-columns:1.7fr 1fr}
.big{font-size:44px;line-height:1.05;margin:10px 0 6px}
.mid{font-size:28px;line-height:1.1;margin:10px 0 6px}
.sm{font-size:22px;line-height:1.1;margin:8px 0 4px}
.pos{color:var(--lime)}.neg{color:var(--coral)}
.hero .main{border-color:rgba(198,255,61,.25);background:radial-gradient(500px 200px at 0% 0%,rgba(198,255,61,.08),transparent 70%),linear-gradient(180deg,var(--panel2),var(--panel))}
.spark{position:absolute;right:0;bottom:0;left:0;height:70px;opacity:.9;pointer-events:none}
.meter{height:6px;border-radius:3px;background:var(--line);overflow:hidden;margin-top:12px}.meter>i{display:block;height:100%;border-radius:3px;background:var(--lime);transition:width .6s}
.chip{display:inline-block;font:500 11px var(--mono);color:var(--muted);background:#0a0b0d;border:1px solid var(--line);border-radius:6px;padding:2px 7px}
.chart{position:relative;margin-top:14px}
.chart svg{display:block;width:100%}
.legend{display:flex;gap:16px;align-items:center;font-size:12px;color:var(--muted)}
.sw{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px}
.tip{position:absolute;pointer-events:none;background:#0a0b0d;border:1px solid var(--line2);border-radius:10px;padding:8px 10px;font-size:12px;white-space:nowrap;transform:translate(-50%,-110%);opacity:0;transition:opacity .12s;z-index:2}
.rings{display:flex;gap:18px;justify-content:space-around;margin-top:14px;flex-wrap:wrap}
.ring{text-align:center}.ring svg{display:block;margin:0 auto 8px}
.feed{margin-top:14px;max-height:620px;overflow:auto;padding-right:4px}
.ev{position:relative;padding:0 0 18px 22px;border-left:1px solid var(--line2);margin-left:5px}
.ev:last-child{border-left-color:transparent}
.ev::before{content:"";position:absolute;left:-5px;top:3px;width:9px;height:9px;border-radius:50%;background:var(--panel);border:2px solid var(--lime)}
.ev.first::before{background:var(--lime);box-shadow:0 0 12px var(--lime)}
.ev .meta{font-size:11.5px;color:var(--dim);letter-spacing:.02em}
.ev .txt{margin:4px 0 6px;color:#d9ddd5;white-space:pre-wrap;word-break:break-word}
.ev .txt.clip{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;cursor:pointer}
.act{display:flex;gap:10px;align-items:flex-start;margin:6px 0;color:#e4e8df}.act .ico{flex:none;width:22px;height:22px;border-radius:7px;display:grid;place-items:center;font-size:12px;background:var(--lime-dim);color:var(--lime);border:1px solid rgba(198,255,61,.18)}
.act.bad .ico{background:rgba(255,93,93,.08);color:var(--red);border-color:rgba(255,93,93,.25)}.act .why{color:#ffb0a6}.act .det{color:var(--dim);font:11.5px var(--mono);margin-top:2px;word-break:break-word}
.msg{margin:6px 0;padding:8px 10px;border-radius:10px;background:rgba(120,140,255,.08);border:1px solid rgba(120,140,255,.2);font-size:13px}
.th{margin-top:6px}.th summary{color:var(--dim);font-size:12px}.th .txt{font-size:12.5px;color:var(--muted)}
.apik{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:14px}.apik>div{background:#0a0b0d;border:1px solid var(--line);border-radius:12px;padding:12px 14px}
.cols{display:grid;grid-template-columns:1.2fr 1fr;gap:18px;margin-top:14px}
.calls>div{display:flex;gap:10px;align-items:center;padding:7px 0;border-top:1px solid var(--line);font-size:12.5px}.calls>div:first-child{border-top:0}
.st{font:500 11px var(--mono);padding:2px 6px;border-radius:5px;background:var(--line)}.st.ok{background:var(--lime-dim);color:var(--lime)}.st.pay{background:rgba(255,181,71,.12);color:var(--amber)}.st.bad{background:rgba(255,93,93,.1);color:var(--red)}
@media (max-width:1000px){.cols{grid-template-columns:1fr}}
@media (max-width:560px){.apik{grid-template-columns:1fr 1fr}}
.biz{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;margin-top:14px}
.biz>div{background:#0a0b0d;border:1px solid var(--line);border-radius:14px;padding:14px}
.bst{font:600 10.5px var(--body);letter-spacing:.08em;text-transform:uppercase;padding:3px 8px;border-radius:999px;background:var(--line);color:var(--muted)}
.bst.live{background:var(--lime-dim);color:var(--lime)}.bst.testing{background:rgba(255,181,71,.12);color:var(--amber)}.bst.stopped{background:rgba(255,93,93,.1);color:var(--red)}
.kv{display:flex;justify-content:space-between;font-size:12.5px;padding:3px 0;border-top:1px solid var(--line)}
.tool{display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:500 11px var(--mono);border-radius:6px;padding:3px 7px;margin:2px 4px 2px 0;background:var(--lime-dim);color:var(--lime);border:1px solid rgba(198,255,61,.18)}
.tool.err{background:rgba(255,93,93,.08);color:var(--red);border-color:rgba(255,93,93,.25)}
.bars .row .chip{justify-self:start}.bars .row{display:grid;grid-template-columns:1fr auto;gap:8px;font-size:12.5px;margin-top:12px}
.bars .track{grid-column:1/-1;height:6px;border-radius:3px;background:var(--line);overflow:hidden}.bars .track i{display:block;height:100%;background:var(--lime);border-radius:3px}
.team .m{display:flex;align-items:center;gap:10px;padding:10px 0;border-top:1px solid var(--line)}.team .m:first-child{border-top:0}
.mini{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;font:700 13px var(--display);background:#1a1f12;color:var(--lime);flex:none}
.mini.off{background:var(--line);color:var(--dim)}
.list>div{padding:8px 0;border-top:1px solid var(--line);font-size:12.5px}.list>div:first-child{border-top:0}
pre{white-space:pre-wrap;word-break:break-word;font:12px/1.6 var(--mono);color:#c9cec4;margin:12px 0 0;max-height:380px;overflow:auto}
details summary{cursor:pointer;list-style:none}details summary::-webkit-details-marker{display:none}
table{width:100%;border-collapse:collapse;font-size:12px;margin-top:10px}td,th{padding:5px 6px;border-top:1px solid var(--line);text-align:right}td:first-child,th:first-child{text-align:left}th{color:var(--muted);font-weight:500}
.foot{color:var(--dim);font-size:12px;text-align:center;margin-top:18px}
.stack{display:grid;gap:14px;align-content:start}
@media (max-width:1000px){.hero{grid-template-columns:1fr 1fr}.hero .main{grid-column:1/-1}.ops{grid-template-columns:repeat(3,1fr)}.two{grid-template-columns:1fr}}
@media (max-width:560px){.wrap{padding:14px 12px 30px}.ops{grid-template-columns:1fr 1fr}.ops>.panel:last-child,.hero>.panel:last-child{grid-column:1/-1}.big{font-size:38px}.mid{font-size:24px}.panel{padding:16px;border-radius:16px}h1{font-size:24px}.avatar{width:54px;height:54px}.g{gap:10px;margin-bottom:10px}}
</style></head><body><div class="wrap">
<header>
 <div class="id"><div class="avatar" id="avatar"><div class="ring"></div><div class="core">M</div></div>
  <div style="min-width:0"><h1 id="name">Moneta</h1><div class="sub" id="sub">Autonomer KI-Agent · lädt …</div></div></div>
 <div class="right"><span class="pill"><span class="dot" id="livedot"></span><span id="livetxt">VERBINDE</span></span>
  <span class="pill muted" id="upd">–</span>
  <form method="post" action="/logout" style="margin:0"><button class="btn">Abmelden</button></form></div>
</header>

<section class="g hero">
 <div class="panel main"><div class="label">Gewinn / Verlust · gesamt</div><div class="num big" id="pnl">–</div>
  <div class="muted small" id="pnlhint">Einnahmen minus KI-Kosten</div><div style="height:56px"></div><svg class="spark" id="spark" preserveAspectRatio="none"></svg></div>
 <div class="panel"><div class="label">Umsatz</div><div class="num mid" id="earned">–</div><div class="muted small" id="earnedhint"></div></div>
 <div class="panel"><div class="label">KI-Kosten · Monat</div><div class="num mid" id="month">–</div><div class="muted small" id="monthhint"></div><div class="meter"><i id="monthbar" style="width:0"></i></div></div>
 <div class="panel"><div class="label">Kasse · Wallet</div><div class="num mid" id="usdc">–</div><div class="muted small" id="eth"></div></div>
</section>

<section class="g ops">
 <div class="panel"><div class="label">Status</div><div class="num sm" id="state">–</div><div class="muted small" id="statehint"></div></div>
 <div class="panel"><div class="label">Aktive Agenten</div><div class="num sm" id="agents">–</div><div class="muted small" id="agentshint"></div></div>
 <div class="panel"><div class="label">Läuft seit</div><div class="num sm" id="uptime">–</div><div class="muted small" id="uptimehint"></div></div>
 <div class="panel"><div class="label">Aktivität heute</div><div class="num sm" id="acts">–</div><div class="muted small" id="actshint"></div></div>
 <div class="panel"><div class="label">Budget reicht noch</div><div class="num sm" id="runway">–</div><div class="muted small" id="runwayhint"></div></div>
</section>

<section class="g two">
 <div class="panel"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
   <div class="label">Kosten &amp; Umsatz · 30 Tage</div>
   <div class="legend"><span><i class="sw" style="background:var(--lime)"></i>Umsatz</span><span><i class="sw" style="background:var(--coral)"></i>KI-Kosten</span></div></div>
  <div class="chart" id="chart"><svg id="chartsvg"></svg><div class="tip" id="tip"></div></div>
  <details style="margin-top:8px"><summary class="dim small">Als Tabelle anzeigen</summary><div id="table"></div></details></div>
 <div class="stack">
  <div class="panel"><div class="label">Budget-Auslastung</div><div class="rings" id="rings"></div></div>
  <div class="panel bars"><div class="label">Kosten nach Modell · Monat</div><div id="models"><div class="dim small" style="margin-top:12px">Noch keine Daten.</div></div></div>
 </div>
</section>

<section class="panel" id="bizcard" style="margin-bottom:14px" hidden>
 <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap"><div class="label">Geschäfte · von Moneta gepflegt</div><span class="chip" id="bizupd"></span></div>
 <div id="bizbody"></div>
</section>

<section class="panel" id="apicard" style="margin-bottom:14px">
 <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap"><div class="label">API-Geschäft · Aufrufe &amp; Zahlungen</div><span class="chip" id="apinote">requests.log</span></div>
 <div id="apibody"><div class="dim small" style="margin-top:12px">Noch kein Aufruf-Log vorhanden. Sobald die API Aufrufe protokolliert, erscheinen sie hier.</div></div>
</section>

<section class="g two">
 <div class="panel"><div style="display:flex;justify-content:space-between;align-items:center"><div class="label">Live-Aktivität</div><span class="chip" id="feedcount"></span></div>
  <div class="feed" id="feed"><div class="dim small">lädt …</div></div></div>
 <div class="stack">
  <div class="panel team"><div class="label">Team</div><div id="team" style="margin-top:8px"></div></div>
  <div class="panel" id="incard" hidden><div class="label">Letzte Zahlungseingänge</div><div class="list" id="incoming" style="margin-top:8px"></div></div>
  <div class="panel" id="errcard" hidden><div class="label">Letzte Fehler</div><div class="list" id="errors" style="margin-top:8px"></div></div>
  <div class="panel"><details><summary class="label">Notizbuch des Agenten ▸</summary><pre id="soul"></pre></details></div>
 </div>
</section>
<div class="foot">Nur lesen · ändert nichts am Agenten · aktualisiert alle 30 Sekunden</div>
</div>
<script>
var $ = function (id) { return document.getElementById(id); };
var NS = "http://www.w3.org/2000/svg";
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
function money(n, signed) { n = Number(n || 0); var a = Math.abs(n); var s = a >= 1000 ? a.toLocaleString("de-CH", { maximumFractionDigits: 0 }) : a.toFixed(2); return (signed ? (n > 0.004 ? "+" : n < -0.004 ? "−" : "") : (n < 0 ? "−" : "")) + "$" + s; }
function usd(c) { return money(Number(c || 0) / 100); }
function parseT(t) { if (!t) return NaN; return Date.parse(/Z$|[+-]\\d\\d:?\\d\\d$/.test(t) ? t : t.replace(" ", "T") + "Z"); }
function ago(t) { var s = (Date.now() - parseT(t)) / 1000; if (!isFinite(s)) return "nie"; if (s < 60) return "gerade eben"; if (s < 3600) return "vor " + Math.round(s / 60) + " Min."; if (s < 86400) return "vor " + Math.round(s / 3600) + " Std."; return "vor " + Math.round(s / 86400) + " Tagen"; }
function dur(t) { var s = (Date.now() - parseT(t)) / 1000; if (!isFinite(s)) return "–"; var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? d + "T " + h + "h" : h ? h + "h " + m + "m" : m + " Min."; }
function time(t) { var d = new Date(parseT(t)); return isNaN(d) ? "" : d.toLocaleString("de-CH", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }); }
function el(tag, attrs) { var e = document.createElementNS(NS, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); return e; }
var STATES = { running: ["Arbeitet", "live"], waking: ["Wacht auf", "live"], sleeping: ["Schläft", "live"], setup: ["Einrichtung", "warn"], low_compute: ["Sparmodus", "warn"], critical: ["Kritisch", "bad"], dead: ["Gestoppt", "bad"] };
var last = null;

function spark(d) {
  var svg = $("spark"); svg.innerHTML = "";
  var w = svg.clientWidth || 400, h = 70; svg.setAttribute("viewBox", "0 0 " + w + " " + h);
  var cum = 0, pts = d.history.map(function (x) { cum += x.earnedUsdc - x.costCents / 100; return cum; });
  var min = Math.min.apply(null, pts.concat([0])), max = Math.max.apply(null, pts.concat([0])); if (max - min < 0.01) { max += 1; }
  var X = function (i) { return i / (pts.length - 1) * w; }, Y = function (v) { return h - 6 - (v - min) / (max - min) * (h - 14); };
  var line = pts.map(function (v, i) { return (i ? "L" : "M") + X(i).toFixed(1) + " " + Y(v).toFixed(1); }).join(" ");
  var defs = el("defs", {}); var g = el("linearGradient", { id: "sg", x1: 0, y1: 0, x2: 0, y2: 1 });
  var col = cum >= 0 ? "#c6ff3d" : "#ff6b57";
  g.appendChild(el("stop", { offset: "0", "stop-color": col, "stop-opacity": ".28" })); g.appendChild(el("stop", { offset: "1", "stop-color": col, "stop-opacity": "0" }));
  defs.appendChild(g); svg.appendChild(defs);
  svg.appendChild(el("path", { d: line + " L" + w + " " + h + " L0 " + h + " Z", fill: "url(#sg)" }));
  svg.appendChild(el("path", { d: line, fill: "none", stroke: col, "stroke-width": 2, "vector-effect": "non-scaling-stroke" }));
}

function chart(d) {
  var box = $("chart"), svg = $("chartsvg"); svg.innerHTML = "";
  var w = box.clientWidth || 600, h = window.innerWidth < 560 ? 200 : 260, padL = 44, padB = 24, padT = 8;
  svg.setAttribute("viewBox", "0 0 " + w + " " + h); svg.setAttribute("height", h);
  var H = d.history, n = H.length;
  var max = 0; H.forEach(function (x) { max = Math.max(max, x.costCents / 100, x.earnedUsdc); }); if (max <= 0) max = 1;
  var step = Math.pow(10, Math.floor(Math.log10(max))); var nice = [1, 2, 2.5, 5, 10].map(function (k) { return k * step; }).find(function (v) { return v * 4 >= max; }) || step * 10; var top = nice * 4;
  var iw = w - padL - 4, ih = h - padB - padT, slot = iw / n, bw = Math.max(2, Math.min(10, (slot - 6) / 2));
  var Y = function (v) { return padT + ih - v / top * ih; };
  for (var i = 0; i <= 4; i++) { var v = nice * i, y = Y(v);
    svg.appendChild(el("line", { x1: padL, x2: w, y1: y, y2: y, stroke: i ? "#1f2329" : "#2a2f37", "stroke-width": 1 }));
    var t = el("text", { x: padL - 8, y: y + 4, "text-anchor": "end", fill: "#5d646e", "font-size": 11, "font-family": "Inter,sans-serif" }); t.textContent = "$" + (v >= 10 ? v.toFixed(0) : v.toFixed(v % 1 ? 2 : 0)); svg.appendChild(t); }
  function bar(x, v, color) { if (v <= 0) return; var y = Y(v), hh = padT + ih - y; var r = Math.min(4, bw / 2, hh);
    svg.appendChild(el("path", { d: "M" + x + " " + (padT + ih) + " V" + (y + r) + " Q" + x + " " + y + " " + (x + r) + " " + y + " H" + (x + bw - r) + " Q" + (x + bw) + " " + y + " " + (x + bw) + " " + (y + r) + " V" + (padT + ih) + " Z", fill: color })); }
  H.forEach(function (x, i) { var cx = padL + slot * i + slot / 2; bar(cx - bw - 1, x.earnedUsdc, "#c6ff3d"); bar(cx + 1, x.costCents / 100, "#ff6b57");
    var every = w < 600 ? 7 : 5; if (i % every === 0 || (i === n - 1 && (n - 1) % every >= every / 2 + 1)) { var t = el("text", { x: cx, y: h - 6, "text-anchor": "middle", fill: "#5d646e", "font-size": 11, "font-family": "Inter,sans-serif" }); t.textContent = x.d.slice(8, 10) + "." + x.d.slice(5, 7); svg.appendChild(t); } });
  var hl = el("rect", { x: 0, y: padT, width: slot, height: ih, fill: "rgba(255,255,255,.04)", rx: 6, opacity: 0 }); svg.insertBefore(hl, svg.firstChild);
  var tip = $("tip");
  function show(ev) { var r = svg.getBoundingClientRect(); var px = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left; var i = Math.floor((px - padL) / slot); if (i < 0 || i >= n) { hide(); return; }
    var x = H[i]; hl.setAttribute("x", padL + slot * i); hl.setAttribute("opacity", 1);
    tip.innerHTML = '<div class="dim">' + x.d.slice(8, 10) + "." + x.d.slice(5, 7) + "." + x.d.slice(0, 4) + '</div><div><i class="sw" style="background:var(--lime)"></i>Umsatz <b>' + money(x.earnedUsdc) + '</b></div><div><i class="sw" style="background:var(--coral)"></i>KI-Kosten <b>' + usd(x.costCents) + "</b></div><div class=\\"dim\\">" + (x.calls != null ? x.calls + " API-Aufrufe · " : "") + x.turns + " Denkschritte</div>";
    tip.style.left = Math.max(70, Math.min(r.width - 70, padL + slot * i + slot / 2)) + "px"; tip.style.top = padT + 10 + "px"; tip.style.opacity = 1; }
  function hide() { tip.style.opacity = 0; hl.setAttribute("opacity", 0); }
  svg.onmousemove = show; svg.ontouchstart = show; svg.ontouchmove = show; svg.onmouseleave = hide;
  $("table").innerHTML = "<table><tr><th>Tag</th><th>Umsatz</th><th>KI-Kosten</th><th>Schritte</th></tr>" + H.slice().reverse().map(function (x) { return "<tr><td>" + x.d.slice(8, 10) + "." + x.d.slice(5, 7) + ".</td><td>" + money(x.earnedUsdc) + "</td><td>" + usd(x.costCents) + "</td><td>" + x.turns + "</td></tr>"; }).join("") + "</table>";
}

function ring(label, used, limit, sub) {
  var p = limit ? Math.min(1, used / limit) : 0, r = 38, c = 2 * Math.PI * r;
  var col = p >= .9 ? "#ff5d5d" : p >= .7 ? "#ffb547" : "#c6ff3d";
  return '<div class="ring"><svg width="96" height="96" viewBox="0 0 96 96"><circle cx="48" cy="48" r="' + r + '" fill="none" stroke="#1f2329" stroke-width="8"/>' +
    '<circle cx="48" cy="48" r="' + r + '" fill="none" stroke="' + col + '" stroke-width="8" stroke-linecap="round" stroke-dasharray="' + (c * p).toFixed(1) + " " + c.toFixed(1) + '" transform="rotate(-90 48 48)"/>' +
    '<text x="48" y="54" text-anchor="middle" fill="#f2f4f0" font-family="Space Grotesk,sans-serif" font-size="19" font-weight="600">' + Math.round(p * 100) + "%</text></svg>" +
    '<div class="small" style="font-weight:600">' + label + '</div><div class="dim small">' + sub + "</div></div>";
}

function render(d) {
  last = d;
  var on = d.service === "active";
  $("name").textContent = d.name; document.title = d.name + " HQ";
  $("avatar").className = "avatar" + (on ? " on" : "");
  $("sub").innerHTML = "Autonomer KI-Agent" + (d.model ? " · " + esc(d.model) : "") + (d.wallet ? ' · <a href="https://basescan.org/address/' + esc(d.wallet) + '" target="_blank" rel="noopener">' + esc(d.wallet.slice(0, 6) + "…" + d.wallet.slice(-4)) + "</a>" : "");
  var st = on ? (STATES[d.state] || [d.state || "Unbekannt", "warn"]) : ["Aus", "bad"];
  $("livedot").className = "dot " + st[1]; $("livetxt").textContent = on ? "LIVE" : "OFFLINE";
  $("upd").textContent = new Date(d.now).toLocaleTimeString("de-CH", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  var sp = d.spend, c = d.chain || {};
  var earned = c.earnedUsdc || 0, pnl = earned - sp.totalCents / 100;
  $("pnl").textContent = money(pnl, true); $("pnl").className = "num big " + (pnl >= 0 ? "pos" : "neg");
  $("pnlhint").textContent = money(earned) + " Umsatz − " + usd(sp.totalCents) + " KI-Kosten";
  $("earned").textContent = money(earned);
  $("earnedhint").innerHTML = "heute " + money(c.earnedTodayUsdc || 0) + " · " + (c.earnedCount || 0) + " Zahlungen" + (c.scanDone === false ? '<br><span class="dim">wird eingelesen … ' + Math.round((c.scanProgress || 0) * 100) + " %</span>" : "");
  $("month").textContent = usd(sp.monthCents);
  var mLimit = sp.budgetMonthly ? sp.budgetCents : null;
  $("monthhint").textContent = mLimit ? "von " + usd(mLimit) + " Monatsbudget" : (sp.budgetCents ? "gesamt " + usd(sp.totalCents) + " von " + usd(sp.budgetCents) : "");
  var mp = mLimit ? sp.monthCents / mLimit : sp.budgetCents ? sp.totalCents / sp.budgetCents : 0;
  $("monthbar").style.width = Math.min(100, mp * 100) + "%"; $("monthbar").style.background = mp >= .9 ? "var(--red)" : mp >= .7 ? "var(--amber)" : "var(--lime)";
  $("usdc").textContent = c.usdc == null ? "–" : money(c.usdc);
  $("eth").textContent = c.error ? c.error : c.eth == null ? "" : "USDC · " + Number(c.eth).toFixed(5) + " ETH für Gebühren" + (c.fromYouUsdc ? " · von dir eingezahlt " + money(c.fromYouUsdc) : "") + (c.internalUsdc ? " · Tests " + money(c.internalUsdc) : "");

  $("state").innerHTML = '<span class="' + (st[1] === "live" ? "pos" : st[1] === "bad" ? "neg" : "") + '">' + esc(st[0]) + "</span>";
  $("statehint").textContent = on ? (sp.dailyLimitCents && sp.todayCents >= sp.dailyLimitCents ? "Tageslimit erreicht · pausiert bis morgen" : "letzter Schritt " + ago(d.lastTurnAt)) : "Dienst: " + d.service;
  $("agents").textContent = d.agents.main + d.agents.childrenActive;
  $("agentshint").textContent = d.agents.childrenTotal ? d.agents.childrenActive + " Kinder aktiv" : "1 CEO · keine Kinder";
  $("uptime").textContent = on && d.since ? dur(d.since) : "–";
  $("uptimehint").textContent = on && d.since ? "seit " + time(d.since) : "";
  $("acts").textContent = d.today.turns;
  $("actshint").textContent = "Denkschritte · " + d.today.tools + " Aktionen";
  var last7 = d.history.slice(-7).reduce(function (a, x) { return a + x.costCents; }, 0) / 7;
  var left = (mLimit || sp.budgetCents || 0) - (mLimit ? sp.monthCents : sp.totalCents);
  if (!(mLimit || sp.budgetCents)) { $("runway").textContent = "–"; $("runwayhint").textContent = ""; }
  else if (last7 < 1) { $("runway").textContent = "∞"; $("runwayhint").textContent = usd(left) + " übrig"; }
  else { var days = Math.max(0, left / last7); $("runway").textContent = (days > 99 ? "99+" : days.toFixed(days < 10 ? 1 : 0)) + " Tage"; $("runwayhint").textContent = usd(left) + " übrig · Ø " + usd(last7) + "/Tag"; }

  spark(d); chart(d);
  $("rings").innerHTML = ring("Heute", sp.todayCents, sp.dailyLimitCents, usd(sp.todayCents) + " / " + (sp.dailyLimitCents ? usd(sp.dailyLimitCents) : "–")) +
    ring(mLimit ? "Monat" : "Gesamt", mLimit ? sp.monthCents : sp.totalCents, mLimit || sp.budgetCents, usd(mLimit ? sp.monthCents : sp.totalCents) + " / " + ((mLimit || sp.budgetCents) ? usd(mLimit || sp.budgetCents) : "–"));
  if (d.models.length) { var mx = d.models[0].costCents || 1;
    $("models").innerHTML = d.models.map(function (m) { return '<div class="row"><span class="chip">' + esc(m.model) + '</span><span class="num">' + usd(m.costCents) + ' <span class="dim small">· ' + m.calls + "×</span></span><div class=\\"track\\"><i style=\\"width:" + Math.max(2, m.costCents / mx * 100) + '%"></i></div></div>'; }).join(""); }

  var B = d.businesses;
  $("bizcard").hidden = !B;
  if (B) {
    var ST = { idea: "Idee", testing: "Test", live: "Live", stopped: "Gestoppt" };
    $("bizupd").textContent = B.error ? B.error : B.updated ? "aktualisiert " + ago(B.updated) : "";
    var cards = (B.businesses || []).map(function (b) {
      var p = b.revenueUsd - b.costUsd;
      var k = Object.keys(b.kpis).map(function (n) { return '<div class="kv"><span class="dim">' + esc(n) + "</span><span>" + esc(b.kpis[n]) + "</span></div>"; }).join("");
      return '<div><div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><b>' + esc(b.name) + '</b><span class="bst ' + esc(b.status) + '">' + esc(ST[b.status] || b.status || "?") + "</span></div>" +
        '<div class="dim small" style="margin:4px 0 10px">' + esc(b.type || "") + (b.started ? " · seit " + esc(time(b.started)) : "") + (b.url ? ' · <a href="' + esc(b.url) + '" target="_blank" rel="noopener">öffnen</a>' : "") + "</div>" +
        '<div style="display:flex;gap:16px;margin-bottom:8px"><div><div class="label">Umsatz</div><div class="num sm pos">' + money(b.revenueUsd) + '</div></div><div><div class="label">Kosten</div><div class="num sm">' + money(b.costUsd) + '</div></div><div><div class="label">Ergebnis</div><div class="num sm ' + (p >= 0 ? "pos" : "neg") + '">' + money(p, true) + "</div></div></div>" +
        k + (b.notes ? '<div class="dim small" style="margin-top:8px">' + esc(b.notes) + "</div>" : "") + "</div>";
    }).join("");
    var lg = (B.log || []).map(function (l) { return '<div><span class="dim">' + esc(time(l.ts)) + "</span> " + esc(l.text) + "</div>"; }).join("");
    $("bizbody").innerHTML = (cards ? '<div class="biz">' + cards + "</div>" : '<div class="dim small" style="margin-top:12px">Noch keine Geschäfte eingetragen.</div>') +
      (lg ? '<div class="label" style="margin-top:16px">Logbuch</div><div class="list" style="margin-top:6px">' + lg + "</div>" : "");
  }
  var A = d.api;
  if (A) {
    $("apinote").textContent = "Ø " + A.avgMs + " ms Antwortzeit";
    var eps = A.endpoints.length ? "<table><tr><th>Endpunkt</th><th>Aufrufe</th><th>bezahlt</th><th>Umsatz</th></tr>" + A.endpoints.map(function (e) { return '<tr><td><span class="chip">' + esc(e.endpoint) + "</span>" + (e.errors ? ' <span style="color:var(--red)">' + e.errors + " Fehler</span>" : "") + "</td><td>" + e.calls + "</td><td>" + e.paid + '</td><td class="num">' + money(e.usdc) + "</td></tr>"; }).join("") + "</table>" : '<div class="dim small" style="margin-top:10px">Diesen Monat noch keine Aufrufe.</div>';
    var rec = A.recent.length ? A.recent.map(function (r) {
      var cls = r.status >= 500 ? "bad" : r.status === 402 ? "pay" : r.status >= 200 && r.status < 300 ? "ok" : "";
      return '<div><span class="st ' + cls + '">' + r.status + '</span><span class="chip">' + esc(r.endpoint) + '</span><span class="dim" style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(r.who === "unbekannt" ? "" : r.who) + "</span>" +
        (r.paid ? (r.internal ? '<span class="dim">Test</span>' : '<b class="pos">+' + money(r.usdc) + "</b>") : r.status === 402 ? '<span class="dim">Zahlung verlangt</span>' : r.status === 405 ? '<span class="dim">falsche Methode</span>' : "") +
        (r.tx ? ' <a href="https://basescan.org/tx/' + esc(r.tx) + '" target="_blank" rel="noopener">Beleg</a>' : "") + ' <span class="dim">' + esc(ago(r.at)) + "</span></div>"; }).join("") : '<div class="dim">Noch keine Aufrufe.</div>';
    $("apibody").innerHTML = '<div class="apik">' +
      '<div><div class="label">Aufrufe heute</div><div class="num sm">' + A.calls.today + '</div><div class="dim small">' + A.calls.month + " diesen Monat</div></div>" +
      '<div><div class="label">Bezahlt heute</div><div class="num sm">' + A.paid.today + '</div><div class="dim small">' + A.paid.month + " diesen Monat</div></div>" +
      '<div><div class="label">API-Umsatz heute</div><div class="num sm pos">' + money(A.revenue.today) + "</div></div>" +
      '<div><div class="label">API-Umsatz Monat</div><div class="num sm pos">' + money(A.revenue.month) + "</div></div></div>" +
      '<div class="cols"><div><div class="label" style="margin-bottom:4px">Nach Endpunkt · Monat</div>' + eps + '</div><div><div class="label" style="margin-bottom:6px">Letzte Aufrufe</div><div class="calls">' + rec + "</div></div></div>";
  }
  $("feedcount").textContent = d.turns.length + " letzte Schritte";
  var openT = {}; Array.prototype.forEach.call(document.querySelectorAll("#feed details[open]"), function (x) { openT[x.getAttribute("data-t")] = 1; });
  $("feed").innerHTML = d.turns.length ? d.turns.map(function (t, i) {
    var acts = t.actions.map(function (x) {
      return '<div class="act' + (x.error ? " bad" : "") + '"><span class="ico">' + esc(x.error ? "✕" : x.icon) + "</span><div>" + esc(x.text) + (x.error ? ' <span class="why">· ' + esc(x.error) + "</span>" : "") +
        (x.detail ? '<div class="det">' + esc(x.detail) + "</div>" : "") + "</div></div>"; }).join("");
    if (!acts && !t.thinking) acts = '<div class="act"><span class="ico">◌</span><div>Kurz nachgedacht</div></div>';
    return '<div class="ev' + (i ? "" : " first") + '"><div class="meta">' + esc(time(t.at)) + " · " + esc(ago(t.at)) + (t.source ? " · " + esc(t.source) : "") + (t.costCents ? " · " + usd(t.costCents) : "") + "</div>" +
      (t.message ? '<div class="msg">Deine Nachricht: ' + esc(t.message) + "</div>" : "") + acts +
      (t.thinking ? '<details class="th" data-t="' + esc(t.at) + '"' + (openT[t.at] ? " open" : "") + '><summary>Gedanke des Agenten (Originaltext)</summary><div class="txt">' + esc(t.thinking) + "</div></details>" : "") + "</div>";
  }).join("") : '<div class="dim small">Noch keine Aktivität.</div>';

  var team = '<div class="m"><div class="mini' + (on ? "" : " off") + '">' + esc(d.name.charAt(0)) + '</div><div style="flex:1"><b>' + esc(d.name) + '</b> <span class="chip">CEO</span><div class="dim small">Haupt-Agent · ' + esc(st[0]) + "</div></div></div>";
  team += d.agents.children.map(function (k) { var dead = /dead|failed|cleaned|stopped|unknown/.test(k.status); return '<div class="m"><div class="mini' + (dead ? " off" : "") + '">' + esc(k.name.charAt(0)) + '</div><div style="flex:1"><b>' + esc(k.name) + '</b><div class="dim small">' + esc(k.status) + " · seit " + esc(time(k.createdAt)) + "</div></div></div>"; }).join("");
  if (!d.agents.childrenTotal) team += '<div class="dim small" style="padding-top:8px">Kind-Agenten sind ausgeschaltet.</div>';
  $("team").innerHTML = team;
  var inc = c.recentIncoming || [];
  $("incard").hidden = !inc.length;
  $("incoming").innerHTML = inc.map(function (x) { return '<div><b class="pos num">+' + money(x.usdc) + '</b> <span class="dim">von ' + esc(x.from.slice(0, 6) + "…" + x.from.slice(-4)) + '</span> · <a href="https://basescan.org/tx/' + esc(x.tx) + '" target="_blank" rel="noopener">Beleg</a></div>'; }).join("");
  $("errcard").hidden = !d.errors.length;
  $("errors").innerHTML = d.errors.map(function (e) { return '<div><span class="dim">' + esc(time(e.at)) + "</span> " + esc(e.name) + ' <span style="color:#ffb0a6">· ' + esc(e.why) + '</span><div class="dim" style="margin-top:3px;font:11px var(--mono)">' + esc(e.error) + "</div></div>"; }).join("");
  $("soul").textContent = d.soul || "(noch leer)";
}

var rt; window.addEventListener("resize", function () { clearTimeout(rt); rt = setTimeout(function () { if (last) { spark(last); chart(last); } }, 150); });
async function load() {
  try {
    var r = await fetch("/api/data", { cache: "no-store" });
    if (r.status === 401) { location.href = "/login"; return; }
    render(await r.json());
  } catch (e) { $("livedot").className = "dot warn"; $("livetxt").textContent = "KEINE VERBINDUNG"; }
}
load(); setInterval(load, 30000);
</script></body></html>`;

// ─── Server ───────────────────────────────────────────────────

async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  let ip = req.socket.remoteAddress || "?";
  // Behind the local HTTPS front (Caddy) the real client is in X-Forwarded-For.
  if (/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(ip) && req.headers["x-forwarded-for"]) {
    ip = String(req.headers["x-forwarded-for"]).split(",")[0].trim();
  }

  if (url.pathname === "/api/claude") {
    const f = failures.get(ip);
    if (f && f.until > Date.now()) return send(res, 429, "application/json", '{"error":"too many attempts"}');
    if (!apiAuthorized(req)) {
      const cur = failures.get(ip) || { count: 0, until: 0 };
      if (++cur.count >= 5) { cur.until = Date.now() + 15 * 60 * 1000; cur.count = 0; }
      failures.set(ip, cur);
      await new Promise((r) => setTimeout(r, 800));
      return send(res, 401, "application/json", '{"error":"token"}');
    }
    try {
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify(await collectForClaude(), null, 1));
    } catch {
      return send(res, 500, "application/json", '{"error":"read failed"}');
    }
  }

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
