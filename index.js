"use strict";

/*
 * District sale watcher for Railway (also runs on any PC with Node 20.12+).
 *
 *   npm start        run the watcher
 *   npm run check    ask District once and print the answer, no Telegram
 *   npm run demo     send six sample messages to Telegram
 */

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const core = require("./core.js");

try {
  process.loadEnvFile(path.join(__dirname, ".env"));
} catch {
  // No .env file: on Railway the values come from the Variables tab.
}

/* ---------------- settings ---------------- */

const env = (name, fallback) => {
  const v = process.env[name];
  return v == null || v.trim() === "" ? fallback : v.trim();
};
const num = (name, fallback, min) => {
  const v = Number(env(name, fallback));
  return Number.isFinite(v) ? Math.max(min, v) : fallback;
};
const list = (name, fallback) => {
  const v = env(name, null);
  if (v == null) return fallback;
  if (/^(none|off)$/i.test(v)) return [];
  return v.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
};

function parseMatches(text) {
  if (text == null) return core.DEFAULTS.findMatches;
  if (/^(none|off)$/i.test(text)) return [];
  return text
    .split(/[;\n]/)
    .map((row) => row.split("|").map((s) => s.trim()))
    .filter((row) => row.length >= 6)
    .map(([series, teamA, teamB, match, format, venue, women]) => ({
      series,
      teamA,
      teamB,
      match,
      format,
      venue,
      women: /^women$/i.test(women || ""),
    }));
}

const config = {
  ...core.DEFAULTS,
  watchSlugs: [...new Set(list("WATCH_SLUGS", core.DEFAULTS.watchSlugs).map(core.cleanSlug).filter(Boolean))],
  findMatches: parseMatches(env("FIND_MATCHES", null)),
  saleTitles: list("SALE_TITLES", core.DEFAULTS.saleTitles),
  ignoreStatuses: list("IGNORE_STATUSES", core.DEFAULTS.ignoreStatuses).map(core.normalizeStatus),
  everySec: num("CHECK_EVERY_SEC", core.DEFAULTS.everySec, 5),
  hourlyMin: num("STATUS_EVERY_MIN", core.DEFAULTS.hourlyMin, 1),
  remindBeforeMin: num("REMIND_BEFORE_MIN", core.DEFAULTS.remindBeforeMin, 0),
  searchGapSec: num("SEARCH_GAP_SEC", core.DEFAULTS.searchGapSec, 0.4),
  verbose: env("VERBOSE", "") === "true",
};

const TOKEN = env("TELEGRAM_BOT_TOKEN", "6579577472:AAEYpRLy_Ngec9NEr-IjtnMl7u32u2Crt0s");
const CHAT_ID = env("TELEGRAM_CHAT_ID", "-1002094766619");
const DISTRICT_ORIGIN = env("DISTRICT_ORIGIN", "https://www.district.in");
const TELEGRAM_API = env("TELEGRAM_API", "https://api.telegram.org");

/* ---------------- plumbing ---------------- */

const now = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (level, msg) => {
  if (level === "message") msg = `message:\n${msg.replace(/^(?=.)/gm, "        | ")}`;
  const line = `${core.formatISTClock(now())}  ${msg}`;
  if (level === "error") console.error(`ERROR ${line}`);
  else if (level === "warn") console.warn(`WARN  ${line}`);
  else console.log(`      ${line}`);
};

const request = core.createRequest(fetch);
const probe = core.createProbe({
  origin: DISTRICT_ORIGIN,
  city: () => ({
    cityId: env("CITY_ID", "7"),
    cityName: env("CITY_NAME", "Chennai"),
    pCityName: env("CITY_NAME", "Chennai"),
    deviceId: env("DEVICE_ID", "sale-watcher"),
    guestToken: env("GUEST_TOKEN", "1212"),
  }),
  request,
  timeoutMs: config.timeoutMs,
  now,
});
const makeTelegram = () =>
  core.createTelegram({ token: TOKEN, chatId: CHAT_ID, apiBase: TELEGRAM_API, request, log, sleep, now });

/* ---------------- saved state ---------------- */

// With a Railway volume attached, a redeploy does not repeat old alerts.
const STATE_DIR = env("STATE_DIR", env("RAILWAY_VOLUME_MOUNT_PATH", path.join(__dirname, "data")));
const STATE_FILE = path.join(STATE_DIR, "state.json");

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (s && s.events && s.found) return s;
  } catch {}
  return { events: {}, found: {} };
}

function saveState(watcher) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(watcher.toSave()));
    fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
  } catch (e) {
    log("warn", `could not save state: ${e.message}`);
  }
}

/* ---------------- commands ---------------- */

async function check() {
  console.log("\nAsking District once for each page.\n");
  const slugs = [...config.watchSlugs, ...config.findMatches.map((m) => core.buildCandidates(m, 0).hot[0])];
  let working = false;
  for (const slug of slugs) {
    const r = await probe(slug);
    if (r.kind === "found") {
      working = true;
      const ev = core.readEvent(r.data);
      console.log(`FOUND    ${slug}\n         ${ev.name || "(no name)"}${ev.venue ? ` · ${ev.venue}` : ""}`);
      if (!ev.sales) console.log("         no sales list in the answer");
      for (const s of ev.sales || []) {
        console.log(`         - ${s.title}: ${s.status}, ${s.start ? core.formatIST(s.start) : "time not announced yet"}`);
      }
    } else {
      if (r.kind === "missing") working = true;
      console.log(`${r.kind.toUpperCase().padEnd(8)} ${slug}\n         ${r.detail}`);
    }
    await sleep(1500);
  }
  console.log(working ? "\nDistrict is answering this computer.\n" : "\nDistrict is NOT answering this computer.\n");
  process.exitCode = working ? 0 : 1;
}

async function demo() {
  const tg = makeTelegram();
  for (const m of core.sampleMessages(now())) tg.send(m);
  await tg.idle(60000);
}

function run() {
  const telegram = makeTelegram();
  let saveTimer = null;
  const watcher = core.createWatcher({
    config,
    probe,
    telegram,
    log,
    now,
    saved: loadState(),
    onChange: () => {
      if (saveTimer) return;
      saveTimer = setTimeout(() => {
        saveTimer = null;
        saveState(watcher);
      }, 500);
    },
  });

  const server = http.createServer((req, res) => {
    const s = watcher.status();
    const healthy = s.running && s.tickAgeMs < 30000;
    res.writeHead(healthy ? 200 : 503, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(s, null, 2));
  });
  server.on("error", (e) => log("warn", `status page is off: ${e.message}`));
  server.listen(Number(env("PORT", "3000")), "0.0.0.0");

  const shutdown = async (code) => {
    watcher.stop();
    saveState(watcher);
    await telegram.idle(5000);
    process.exit(code);
  };
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.on("unhandledRejection", (e) => log("error", `unhandled: ${(e && e.stack) || e}`));
  process.on("uncaughtException", (e) => {
    log("error", `crash: ${(e && e.stack) || e}`);
    shutdown(1);
  });

  watcher.start();
  if (env("SEND_SAMPLES_ON_START", "") === "true") for (const m of core.sampleMessages(now())) telegram.send(m);
  log("info", `watching ${config.watchSlugs.length} link(s), searching for ${config.findMatches.length} match(es)`);
}

const mode = process.argv[2];
if (mode === "--check") {
  check();
} else if (!TOKEN) {
  console.error("TELEGRAM_BOT_TOKEN is missing. Add it under Variables in Railway, or in a .env file on your PC.");
  process.exitCode = 1;
} else if (mode === "--demo") {
  demo();
} else {
  run();
}
