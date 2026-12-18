"use strict";

/*
 * Shared logic: reading sales, building link guesses, writing the Telegram
 * messages, and the scheduler. index.js (Railway) and the browser test script
 * both run exactly this code.
 */

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const IST_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Kolkata",
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  hour12: true,
});

function istParts(ms) {
  const p = {};
  for (const part of IST_FORMAT.formatToParts(new Date(ms))) p[part.type] = part.value;
  return p;
}

/** 1797498600000 -> "Thu, 17 Dec 2026 · 2:40 PM IST" */
function formatIST(ms) {
  const p = istParts(ms);
  return `${p.weekday}, ${p.day} ${p.month} ${p.year} · ${p.hour}:${p.minute} ${p.dayPeriod} IST`;
}

function formatISTClock(ms) {
  const p = istParts(ms);
  return `${p.hour}:${p.minute}:${p.second} ${p.dayPeriod} IST`;
}

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

/** Accepts epoch milliseconds, epoch seconds or an ISO string. Returns ms or null. */
function toEpochMs(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (Number.isFinite(n)) {
    if (n <= 0) return null;
    return n < 1e11 ? n * 1000 : n;
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

const escapeHtml = (v) =>
  String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const plainText = (html) =>
  html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const slugify = (v) =>
  String(v == null ? "" : v)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** Accepts a slug or a full District link. */
function cleanSlug(input) {
  return String(input || "")
    .trim()
    .replace(/^https?:\/\/[^/]+\/(?:events\/)?/i, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/-buy-tickets$/i, "");
}

/** Readable name for a page whose title is not known yet, so a slug never shows in a message. */
function displayName(name, slug) {
  if (name) return name;
  return String(slug)
    .split(/-+/)
    .map((w) => {
      if (/^(odi|t20i?)$/.test(w)) return w.toUpperCase();
      if (w === "vs" || /^\d/.test(w)) return w;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(" ");
}

const eventUrl = (slug) => `https://www.district.in/events/${slug}-buy-tickets`;

/* ------------------------------------------------------------------ */
/* Reading the event                                                   */
/* ------------------------------------------------------------------ */

function normalizeStatus(v) {
  const s = String(v == null ? "" : v).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "soldout") return "sold_out";
  if (s === "comingsoon" || s === "upcoming") return "coming_soon";
  return s || "unknown";
}

/** Finds the sales array wherever it sits in the response. Returns null when there is none. */
function findSales(root) {
  if (!root || typeof root !== "object") return null;
  if (Array.isArray(root.sales)) return root.sales;
  const queue = [[root, 0]];
  while (queue.length) {
    const [node, depth] = queue.shift();
    if (!node || typeof node !== "object" || depth > 7) continue;
    if (!Array.isArray(node) && Array.isArray(node.sales)) return node.sales;
    for (const child of Object.values(node)) {
      if (child && typeof child === "object") queue.push([child, depth + 1]);
    }
  }
  return null;
}

/**
 * District lists several sales with the same title ("Additional Sale" three or
 * four times), so a sale is tracked by its id or, without one, by its position
 * among the sales that share its title.
 */
function readSales(data) {
  const raw = findSales(data);
  if (!raw) return null;
  const seen = {};
  return raw
    .filter((s) => s && typeof s === "object")
    .map((s) => {
      const title = String(s.title || s.name || "Sale").trim();
      const base = slugify(title);
      seen[base] = (seen[base] || 0) + 1;
      const id = s.id != null ? s.id : s.sale_id != null ? s.sale_id : null;
      return {
        key: id != null && id !== "" ? `id:${id}` : `${base}#${seen[base]}`,
        title,
        status: normalizeStatus(s.status),
        start: toEpochMs(s.start_utc_timestamp),
        end: toEpochMs(s.end_utc_timestamp),
      };
    });
}

function readEvent(data) {
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  const venue = data.venue;
  return {
    name: text(data.name) || text(data.title) || text(data.event_name),
    venue:
      text(venue) ||
      (venue && typeof venue === "object" ? text(venue.name) || text(venue.title) : "") ||
      text(data.venue_name),
    sales: readSales(data),
  };
}

function titleMatches(title, rules) {
  if (rules.includes("*")) return true;
  const t = slugify(title);
  return rules.some((r) => t.includes(slugify(r)));
}

/* ------------------------------------------------------------------ */
/* Link guesses                                                        */
/* ------------------------------------------------------------------ */

const ORDINAL = /\b(\d+)(?:st|nd|rd|th)\b/i;

/**
 * Real links from this series:
 *   muthoot-fincorp-series-1st-odi-india-vs-sri-lanka-vizag
 *   muthoot-fincorp-series-2nd-odi--india-vs-sri-lanka--bengaluru
 *   muthoot-fincorp-series-3rd-t20i-india-vs-sri-lanka-pune
 * Those shapes go first ("hot"); the remaining spellings follow ("cold").
 */
function buildCandidates(m, coldLimit) {
  const seriesSlug = slugify(m.series);
  const bare = seriesSlug.replace(/-series$/, "");
  const seriesList = [seriesSlug, seriesSlug === bare ? (bare ? `${bare}-series` : "") : bare, ""];
  const venues = String(m.venue || "").split("/").map(slugify).filter(Boolean);
  const match = slugify(m.match);
  const format = slugify(m.format);
  const a = slugify(m.teamA);
  const b = slugify(m.teamB);
  const women = (t) => (/-women$/.test(t) ? t : `${t}-women`);
  const teams = m.women ? [`${women(a)}-vs-${women(b)}`] : [`${a}-vs-${b}`];
  if (a.includes("-") || b.includes("-")) teams.push(teams[0].replace(/-(?!vs-)(?<!-vs-)/g, ""));

  const joins = (blocks, pattern) => {
    let s = blocks[0];
    for (let i = 1; i < blocks.length; i++) s += (pattern & (1 << (i - 1)) ? "--" : "-") + blocks[i];
    return s;
  };
  // Every mix of "-" and "--"; the first gap (after the series name) stays single first.
  const patterns = (n) =>
    Array.from({ length: 1 << Math.max(0, n - 1) }, (_, i) => i).sort((x, y) => (x & 1) - (y & 1) || x - y);

  const seen = new Set();
  const hot = [];
  const cold = [];
  const add = (list, blocks, pattern) => {
    const s = joins(blocks, pattern);
    if (s && !seen.has(s)) {
      seen.add(s);
      list.push(s);
    }
  };

  const mf = [match, format].filter(Boolean).join("-");
  for (const blocks of [
    [seriesSlug, mf, teams[0], venues[0]].filter(Boolean),
    [seriesSlug, teams[0], mf, venues[0]].filter(Boolean),
  ]) {
    for (const p of patterns(blocks.length)) add(hot, blocks, p);
  }

  for (const simple of [true, false]) {
    for (const series of seriesList) {
      for (const team of teams) {
        for (const venue of [...venues, ""]) {
          for (const tag of [mf, match, ""]) {
            if (!venue && !tag) continue; // too vague: could be any match between the two teams
            for (const blocks of [
              [series, tag, team, venue].filter(Boolean),
              [series, team, tag, venue].filter(Boolean),
            ]) {
              const all = (1 << (blocks.length - 1)) - 1;
              for (const p of patterns(blocks.length)) {
                const isSimple = p === 0 || p === (all & ~1);
                if (isSimple === simple) add(cold, blocks, p);
              }
            }
          }
        }
      }
    }
  }
  return { hot, cold: cold.slice(0, coldLimit) };
}

/** Rejects cafe screenings and other matches that happen to answer to a guessed link. */
function isWantedMatch(event, m) {
  const name = slugify(event.name);
  if (!name) return true;
  if (/(^|-)(screening|screenings|watch-party|fan-park)(-|$)/.test(name)) return false;
  if (!name.includes(slugify(m.teamA)) || !name.includes(slugify(m.teamB))) return false;
  if (!m.women && /(^|-)women(-|$)/.test(name)) return false;
  const kind = (v) => (slugify(v).match(/(?:^|-)(odi|t20|test)/) || [])[1];
  if (kind(event.name) && kind(m.format) && kind(event.name) !== kind(m.format)) return false;
  const got = event.name.match(ORDINAL);
  const want = String(m.match || "").match(ORDINAL);
  if (got && want) return got[1] === want[1];
  const place = `${name}-${slugify(event.venue)}`;
  return String(m.venue || "").split("/").some((v) => slugify(v) && place.includes(slugify(v)));
}

const matchLabel = (m) =>
  `${[m.match, m.format].filter(Boolean).join(" ")} · ${m.teamA} vs ${m.teamB} · ${String(m.venue).split("/")[0]}`;

/* ------------------------------------------------------------------ */
/* Telegram messages                                                   */
/* ------------------------------------------------------------------ */

const STATUS_VIEW = {
  live: { icon: "🟢", label: "Live" },
  coming_soon: { icon: "🟡", label: "Coming soon" },
  sold_out: { icon: "🔴", label: "Sold out" },
};
const statusView = (s) =>
  STATUS_VIEW[s] || { icon: "⚪️", label: s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) };

/**
 * start_utc_timestamp cases: 0 or missing = not announced, in the future,
 * a few minutes away, or already reached.
 */
function saleTimeLine(sale, now) {
  if (sale.status === "live") {
    if (!sale.start) return "🗓 Open now";
    return sale.start > now ? `🗓 Open now, listed time ${formatIST(sale.start)}` : `🗓 Opened ${formatIST(sale.start)}`;
  }
  if (!sale.start) return "🗓 Date and time not announced yet";
  if (sale.start > now) {
    return `🗓 <b>${formatIST(sale.start)}</b>\n⏳ Opens in ${formatDuration(sale.start - now)}`;
  }
  return sale.status === "coming_soon"
    ? `🗓 <b>${formatIST(sale.start)}</b>\n⏳ Time reached, District still shows "coming soon"`
    : `🗓 Opened ${formatIST(sale.start)}`;
}

const button = (text, url) => ({ inline_keyboard: [[{ text, url }]] });

function saleMessage(kind, ctx) {
  const { slug, name, venue, sale, previous, now, soonMs = 0 } = ctx;
  const left = sale.status === "coming_soon" && sale.start ? sale.start - now : Infinity;
  const immediate = left <= soonMs;
  const heads = {
    live: "🟢 <b>SALE IS LIVE, BOOK NOW</b>",
    coming_soon: "🟡 <b>SALE COMING SOON</b>",
    time_set: "⏰ <b>SALE TIME ANNOUNCED</b>",
    time_changed: "⏰ <b>SALE TIME CHANGED</b>",
    time_removed: "⏰ <b>SALE TIME WITHDRAWN</b>",
    status_changed: "🔄 <b>SALE STATUS CHANGED</b>",
  };
  const head = !immediate
    ? heads[kind]
    : left > 0
      ? `🚨 <b>SALE OPENS IN ${formatDuration(left).toUpperCase()}</b>`
      : "🚨 <b>SALE TIME REACHED, OPEN THE PAGE NOW</b>";

  const card = [`🎟 <b>${escapeHtml(sale.title)}</b>`, saleTimeLine(sale, now)];
  if (venue) card.push(`📍 ${escapeHtml(venue)}`);

  const lines = [head, "", `<b>${escapeHtml(displayName(name, slug))}</b>`, `<blockquote>${card.join("\n")}</blockquote>`];
  if (previous && previous.status !== sale.status) {
    const from = statusView(previous.status);
    const to = statusView(sale.status);
    lines.push(`${from.icon} ${escapeHtml(from.label)}  →  ${to.icon} <b>${escapeHtml(to.label)}</b>`);
  }
  if (kind === "time_changed" || kind === "time_removed") lines.push(`Earlier time: <s>${formatIST(previous.start)}</s>`);
  lines.push(`<i>Checked at ${formatISTClock(now)}</i>`);

  const live = kind === "live";
  return {
    text: lines.join("\n"),
    reply_markup: button(live ? "🎟  Book now" : "🎟  Open buy page", eventUrl(slug)),
    preview: live || immediate ? null : eventUrl(slug),
    urgent: live || immediate,
    saleAlert: live || sale.status === "coming_soon",
  };
}

function linkFoundMessage(ctx) {
  const { slug, name, venue, label, saleCount, everySec, now } = ctx;
  const card = [];
  if (label) card.push(`🏏 ${escapeHtml(label)}`);
  if (venue) card.push(`📍 ${escapeHtml(venue)}`);
  card.push(saleCount ? "🎟 Sale details follow in the next message" : "🎟 No open or upcoming sale listed yet");
  return {
    text: [
      "🎯 <b>MATCH LINK FOUND</b>",
      "",
      `<b>${escapeHtml(displayName(name, slug))}</b>`,
      `<blockquote>${card.join("\n")}</blockquote>`,
      `<i>Found at ${formatISTClock(now)}. Now checking it every ${everySec}s.</i>`,
    ].join("\n"),
    reply_markup: button("🔗  Open event page", eventUrl(slug)),
    preview: eventUrl(slug),
    urgent: true,
  };
}

function hourlyEventMessage(ctx) {
  const { slug, name, exists, sales, checks, ok, lastOkAt, now } = ctx;
  const lines = ["🕐 <b>HOURLY STATUS</b>", "", `<b>${escapeHtml(displayName(name, slug))}</b>`];
  if (!exists) {
    lines.push("<blockquote>⚪️ Page is not up on District yet</blockquote>");
  } else if (!sales.length) {
    lines.push("<blockquote>⚪️ No open or upcoming sale right now</blockquote>");
  } else {
    for (const s of sales) {
      const v = statusView(s.status);
      lines.push(
        `<blockquote>${v.icon} <b>${escapeHtml(s.title)}</b> · ${escapeHtml(v.label)}\n${saleTimeLine(s, now)}</blockquote>`,
      );
    }
  }
  lines.push(
    `<i>${ok} of ${checks} checks answered this hour${lastOkAt ? `, last at ${formatISTClock(lastOkAt)}` : ""}</i>`,
  );
  return {
    text: lines.join("\n"),
    reply_markup: exists ? button("🔗  Open event page", eventUrl(slug)) : undefined,
    silent: true,
  };
}

function hourlySearchMessage(ctx) {
  const { label, probes, rounds } = ctx;
  return {
    text: [
      "🕐 <b>HOURLY STATUS</b>",
      "",
      `<b>${escapeHtml(label)}</b>`,
      "<blockquote>🔎 Link not up yet, still searching</blockquote>",
      `<i>${probes} links tried this hour, likeliest ones checked ${rounds} ${rounds === 1 ? "time" : "times"}</i>`,
    ].join("\n"),
    silent: true,
  };
}

function startedMessage(ctx) {
  const { watching, searching, everySec, hourlyMin } = ctx;
  const lines = ["🚀 <b>SALE WATCHER STARTED</b>", ""];
  if (watching.length) {
    lines.push(`<b>Checking every ${everySec}s</b>`);
    lines.push(`<blockquote>${watching.map((s) => `🎟 ${escapeHtml(s)}`).join("\n")}</blockquote>`);
  }
  if (searching.length) {
    lines.push("<b>Searching for the link</b>");
    lines.push(`<blockquote>${searching.map((s) => `🔎 ${escapeHtml(s)}`).join("\n")}</blockquote>`);
  }
  lines.push(`<i>Changes arrive at once. Status arrives every ${formatDuration(hourlyMin * 60000)}.</i>`);
  return { text: lines.join("\n"), silent: true };
}

function troubleMessage(ctx) {
  const { reason, since, retryMs, now } = ctx;
  return {
    text: [
      "⚠️ <b>DISTRICT IS NOT ANSWERING</b>",
      "",
      `<blockquote>${escapeHtml(reason)}\nNo good answer for ${formatDuration(now - since)}</blockquote>`,
      `Sale changes may be missed until this clears. Next try in about ${formatDuration(retryMs)}.`,
    ].join("\n"),
    urgent: true,
  };
}

function recoveredMessage(ctx) {
  return {
    text: `✅ <b>DISTRICT IS ANSWERING AGAIN</b>\n\nNormal checks are back after a gap of ${formatDuration(ctx.gapMs)}.`,
  };
}

/* ------------------------------------------------------------------ */
/* Telegram sender                                                     */
/* ------------------------------------------------------------------ */

/**
 * One message at a time, live alerts first, under Telegram's limit of
 * 20 messages a minute per group, with retries.
 */
function createTelegram({ token, chatId, apiBase, request, log, sleep, now, dryRun, showLinks = DEFAULTS.showLinks }) {
  const queue = [];
  const sentAt = [];
  let working = false;

  const headline = (msg) => {
    const l = plainText(msg.text).split("\n").filter((x) => x && !x.startsWith("🧪"));
    return l.slice(0, 2).join(" | ");
  };

  const body = (msg, plain) => {
    const withLink = showLinks === "all" || (showLinks === "sales" && Boolean(msg.saleAlert));
    const out = { chat_id: chatId, disable_notification: Boolean(msg.silent) };
    if (plain) {
      out.text = plainText(msg.text);
      if (withLink && msg.reply_markup) out.reply_markup = msg.reply_markup;
      return out;
    }
    out.text = msg.text;
    out.parse_mode = "HTML";
    out.link_preview_options = withLink && msg.preview
      ? { url: msg.preview, prefer_large_media: true, show_above_text: true }
      : { is_disabled: true };
    if (withLink && msg.reply_markup) out.reply_markup = msg.reply_markup;
    return out;
  };

  async function deliver(msg) {
    let plain = false;
    for (let attempt = 1; attempt <= 8; attempt++) {
      while (sentAt.length && now() - sentAt[0] > 60000) sentAt.shift();
      if (sentAt.length >= 18) await sleep(60000 - (now() - sentAt[0]) + 250);
      let res;
      try {
        res = await request(`${apiBase}/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body(msg, plain)),
          timeoutMs: 10000,
        });
      } catch (e) {
        const why = String((e && e.message) || e).split(token).join("***");
        log("warn", `Telegram did not answer (${why}), retry ${attempt} of 8`);
        await sleep(Math.min(30000, 1000 * 2 ** attempt));
        continue;
      }
      if (res.status === 200) {
        sentAt.push(now());
        log("sent", `delivered to Telegram: ${headline(msg)}`);
        return true;
      }
      const why = (res.json && res.json.description) || `HTTP ${res.status}`;
      if (res.status === 429) {
        const wait = ((res.json && res.json.parameters && res.json.parameters.retry_after) || 5) * 1000;
        log("warn", `Telegram asked to wait ${wait / 1000}s`);
        await sleep(wait + 250);
        continue;
      }
      if (res.status >= 500) {
        await sleep(Math.min(30000, 1000 * 2 ** attempt));
        continue;
      }
      if (res.status === 400 && !plain && !/chat not found/i.test(why)) {
        log("warn", `Telegram refused the formatting (${why}), sending as plain text`);
        plain = true;
        continue;
      }
      log("error", `Telegram refused the message: ${why}. Check the bot token, the chat ID, and that the bot is in the chat (an admin, if it is a channel).`);
      return false;
    }
    log("error", "Telegram message dropped after 8 tries");
    return false;
  }

  async function work() {
    if (working) return;
    working = true;
    try {
      while (queue.length) {
        const i = queue.findIndex((m) => m.urgent);
        const msg = queue.splice(i < 0 ? 0 : i, 1)[0];
        await deliver(msg);
        if (queue.length) await sleep(1100);
      }
    } finally {
      working = false;
    }
  }

  return {
    send(msg) {
      log("message", plainText(msg.text));
      if (dryRun) return;
      queue.push(msg);
      work();
    },
    async idle(maxMs) {
      const until = now() + maxMs;
      while ((working || queue.length) && now() < until) await sleep(50);
      return !working && !queue.length;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Watcher                                                             */
/* ------------------------------------------------------------------ */

const BLOCK_STATUSES = new Set([401, 403, 429, 503]);

function createWatcher({ config: cfg, probe, telegram, log, now, saved, onChange, random = Math.random }) {
  const changed = () => onChange && onChange();
  const old = saved || { events: {}, found: {} };

  const soonMs = cfg.remindBeforeMin * 60000;

  const events = new Map();
  const searches = [];

  function addEvent(slug, rules, label) {
    if (events.has(slug)) return events.get(slug);
    const s = old.events[slug] || {};
    const e = {
      slug,
      rules,
      label: label || "",
      name: s.name || "",
      venue: s.venue || "",
      exists: Boolean(s.exists),
      missingReported: Boolean(s.missingReported),
      sales: s.sales || {},
      view: [],
      nextAt: 0,
      busy: false,
      fails: 0,
      misses: 0,
      checks: 0,
      ok: 0,
      lastOkAt: 0,
    };
    events.set(slug, e);
    return e;
  }

  for (const slug of cfg.watchSlugs) addEvent(slug, cfg.saleTitles);
  for (const m of cfg.findMatches) {
    const label = matchLabel(m);
    const known = old.found[label];
    if (known) {
      addEvent(known, cfg.saleTitles, label);
      continue;
    }
    const { hot, cold } = buildCandidates(m, cfg.coldLimit);
    searches.push({ m, label, hot, cold, hotAt: 0, coldAt: 0, turn: 0, probes: 0, rounds: 0, busy: false, swept: false, skip: new Set() });
  }

  // Link search and sale checks share one pace, so the search can never crowd out a sale check.
  const net = {
    lastStartAt: 0,
    inFlight: 0,
    pausedUntil: 0,
    blocks: 0,
    slow: 1,
    okRun: 0,
    failingSince: 0,
    lastReason: "",
    reported: false,
    searchFloorMs: 0,
    searchFloorAt: 0,
  };
  let nextSearchAt = 0;
  let searchTurn = 0;
  let nextHourlyAt = 0;
  let startedAt = 0;
  let lastTickAt = 0;
  let stopped = true;
  let timer = null;

  /* ---- pace: ease off when District pushes back ---- */

  function noteGood() {
    net.blocks = 0;
    net.okRun++;
    if (net.okRun >= 30 && net.slow > 1) {
      net.slow = Math.max(1, net.slow / 2);
      net.okRun = 0;
      log("info", `answers are steady, pace now x${net.slow}`);
    }
    if (net.failingSince) {
      const gap = now() - net.failingSince;
      if (net.reported) telegram.send(recoveredMessage({ gapMs: gap }));
      net.failingSince = 0;
      net.reported = false;
    }
  }

  function noteBad(reason) {
    net.okRun = 0;
    net.lastReason = reason;
    if (!net.failingSince) net.failingSince = now();
  }

  function noteBlock(r) {
    // Several requests can be in flight when a block lands; count it once.
    if (now() < net.pausedUntil) return noteBad(r.detail);
    net.blocks++;
    net.slow = Math.min(4, net.slow * 2);
    net.searchFloorMs = Math.min(10000, Math.max(1000, net.searchFloorMs) * 2);
    net.searchFloorAt = now();
    const base = r.status === 503 ? 10000 : 30000;
    let wait = Math.min(300000, base * 2 ** (net.blocks - 1));
    if (r.retryAfterMs) wait = Math.max(wait, Math.min(3600000, r.retryAfterMs));
    wait = Math.round(wait * (1 + random() * 0.2));
    net.pausedUntil = now() + wait;
    noteBad(r.detail);
    log("warn", `${r.detail}. Pausing all checks for ${formatDuration(wait)}, then pace x${net.slow}, link search every ${net.searchFloorMs / 1000}s`);
  }

  /* ---- comparing one event with what was seen before ---- */

  function applyEvent(e, data) {
    const ev = readEvent(data);
    if (ev.name) e.name = ev.name;
    if (ev.venue) e.venue = ev.venue;
    const appeared = !e.exists;
    const sales = ev.sales ? ev.sales.filter((s) => titleMatches(s.title, e.rules)) : null;
    const open = (sales || []).filter((s) => !cfg.ignoreStatuses.includes(s.status));

    if (appeared) {
      e.exists = true;
      if (e.label || e.missingReported) {
        telegram.send(
          linkFoundMessage({
            slug: e.slug,
            name: e.name,
            venue: e.venue,
            label: e.label,
            saleCount: open.length,
            everySec: cfg.everySec,
            now: now(),
          }),
        );
      }
      changed();
    }
    if (!sales) return; // no sales block in this answer: keep what is known

    e.view = open;
    for (const sale of sales) {
      const previous = e.sales[sale.key] || null;
      const kind = alertKind(previous, sale);
      if (!previous || previous.status !== sale.status || previous.start !== sale.start) {
        e.sales[sale.key] = { ...previous, status: sale.status, start: sale.start };
        changed();
        log("info", `${e.slug}: ${sale.title} [${sale.key}] ${previous ? previous.status : "new"} -> ${sale.status}${sale.start ? ` @ ${formatIST(sale.start)}` : ""}`);
      }
      if (kind) sendSale(kind, e, sale, previous);
    }
  }

  function sendSale(kind, e, sale, previous) {
    const t = now();
    if (sale.status === "coming_soon" && sale.start) {
      // This message already says how close the sale is, so do not repeat it.
      const known = e.sales[sale.key];
      if (sale.start - t <= soonMs) known.reminded = sale.start;
      if (sale.start <= t) known.reached = sale.start;
      changed();
    }
    telegram.send(saleMessage(kind, { slug: e.slug, name: e.name, venue: e.venue, sale, previous, now: t, soonMs }));
  }

  /** Runs on the clock, so it still fires if District is not answering at that moment. */
  function timeAlerts(t) {
    for (const e of events.values()) {
      for (const sale of e.view) {
        if (sale.status !== "coming_soon" || !sale.start) continue;
        const known = e.sales[sale.key];
        if (!known) continue;
        const left = sale.start - t;
        if (left > 0 && left <= soonMs && known.reminded !== sale.start) sendSale("reminder", e, sale, null);
        // A check runs at the exact start time; give it a moment, so an on-time sale only sends "live".
        else if (left <= -12000 && known.reached !== sale.start) sendSale("reached", e, sale, null);
      }
    }
  }

  function alertKind(previous, sale) {
    if (cfg.ignoreStatuses.includes(sale.status)) return null;
    if (!previous || previous.status !== sale.status) {
      if (sale.status === "live") return "live";
      if (sale.status === "coming_soon") return "coming_soon";
      return previous ? "status_changed" : null; // an old sale that had already ended
    }
    if (sale.status === "coming_soon" && (previous.start || null) !== sale.start) {
      if (!sale.start) return "time_removed";
      return previous.start ? "time_changed" : "time_set";
    }
    return null;
  }

  /* ---- one request ---- */

  async function call(slug) {
    net.lastStartAt = now();
    net.inFlight++;
    let r;
    try {
      r = await probe(slug);
    } catch (e) {
      r = { kind: "error", status: 0, detail: `network error: ${(e && e.message) || e}` };
    } finally {
      net.inFlight--;
    }
    if (r.kind === "found" || r.kind === "missing") noteGood();
    else if (r.kind === "blocked") noteBlock(r);
    else noteBad(r.detail);
    return r;
  }

  async function checkEvent(e) {
    e.busy = true;
    const begun = now();
    e.checks++;
    try {
      const r = await call(e.slug);
      if (r.kind === "found") {
        e.ok++;
        e.fails = 0;
        e.misses = 0;
        e.lastOkAt = now();
        applyEvent(e, r.data);
      } else if (r.kind === "missing") {
        e.ok++;
        e.fails = 0;
        e.lastOkAt = now();
        e.misses++;
        // Three misses in a row, so one odd answer does not look like a removed page.
        if (e.misses === 3 && (e.exists || !e.missingReported)) {
          e.exists = false;
          e.missingReported = true;
          e.view = [];
          log("warn", `${e.slug}: District says there is no such page`);
          changed();
        }
      } else if (r.kind === "error") {
        e.fails++;
        log("warn", `${e.slug}: ${r.detail}`);
      }
    } catch (err) {
      log("error", `${e.slug}: ${(err && err.stack) || err}`);
    } finally {
      const every = cfg.everySec * 1000 * Math.min(2, net.slow); // sale pages keep priority over link search
      const wait = e.fails > 2 ? Math.min(60000, every * 2 ** (e.fails - 2)) : every;
      let next = begun + wait;
      // Extra check at the exact moment a sale is due to open.
      for (const s of e.view) if (s.status === "coming_soon" && s.start > now()) next = Math.min(next, s.start + 250);
      e.nextAt = Math.max(next, now());
      e.busy = false;
    }
  }

  const sweeping = (s) => s.hotAt < s.hot.length || s.coldAt < s.cold.length;

  function nextGuess(s) {
    // First sweep: every likely link, then every other spelling, back to back.
    if (s.hotAt >= s.hot.length && s.coldAt < s.cold.length && !s.swept) return s.cold[s.coldAt++];
    if (!sweeping(s)) s.swept = true;
    // After that: three likely links, then one long shot, round and round.
    if (s.swept) s.turn++;
    if (s.swept && s.turn % 4 === 0 && s.cold.length) return s.cold[s.coldAt++ % s.cold.length];
    const slug = s.hot[s.hotAt++ % s.hot.length];
    if (s.hotAt % s.hot.length === 0) s.rounds++; // all likely links checked once more
    return slug;
  }

  async function search(s) {
    s.busy = true;
    try {
      const slug = nextGuess(s);
      if (s.skip.has(slug)) return;
      s.probes++;
      const r = await call(slug);
      if (cfg.verbose) log("info", `search ${s.label}: ${slug} -> ${r.detail || r.kind}`);
      if (r.kind !== "found") return;
      if (!isWantedMatch(readEvent(r.data), s.m)) {
        log("info", `search ${s.label}: ${slug} is a different event, skipping it`);
        s.skip.add(slug);
        return;
      }
      log("info", `search ${s.label}: FOUND ${eventUrl(slug)}`); // the log is private, the chat is not
      searches.splice(searches.indexOf(s), 1);
      old.found[s.label] = slug;
      const e = addEvent(slug, cfg.saleTitles, s.label);
      e.label = s.label;
      e.rules = cfg.saleTitles;
      e.checks++;
      e.ok++;
      e.lastOkAt = now();
      e.nextAt = now() + cfg.everySec * 1000;
      applyEvent(e, r.data);
      changed();
    } catch (err) {
      log("error", `search ${s.label}: ${(err && err.stack) || err}`);
    } finally {
      s.busy = false;
    }
  }

  /** No wait in the first sweep. If District ever pushes back, the search stays slower for a while. */
  function searchGap(s, t) {
    while (net.searchFloorMs && t - net.searchFloorAt > 1800000) {
      net.searchFloorMs = net.searchFloorMs > 2000 ? net.searchFloorMs / 2 : 0;
      net.searchFloorAt = t;
    }
    if (net.searchFloorMs) return net.searchFloorMs;
    return s.swept ? cfg.searchGapSec * 1000 : cfg.minGapMs;
  }

  /* ---- clock ---- */

  function hourly() {
    for (const e of events.values()) {
      telegram.send(hourlyEventMessage({ ...e, sales: e.view, now: now() }));
      e.checks = 0;
      e.ok = 0;
    }
    for (const s of searches) {
      telegram.send(hourlySearchMessage(s));
      s.probes = 0;
      s.rounds = 0;
    }
  }

  function tick() {
    const t = now();
    lastTickAt = t;

    if (net.failingSince && !net.reported && t - net.failingSince >= cfg.troubleAfterMs) {
      net.reported = true;
      telegram.send(
        troubleMessage({
          reason: net.lastReason,
          since: net.failingSince,
          retryMs: Math.max(cfg.everySec * 1000, net.pausedUntil - t),
          now: t,
        }),
      );
    }
    timeAlerts(t);
    if (t >= nextHourlyAt) {
      nextHourlyAt = t + cfg.hourlyMin * 60000;
      hourly();
    }

    if (t < net.pausedUntil) return;
    if (t - net.lastStartAt < cfg.minGapMs) return;
    if (net.inFlight >= cfg.maxInFlight) return;

    let due = null;
    for (const e of events.values()) {
      if (!e.busy && e.nextAt <= t && (!due || e.nextAt < due.nextAt)) due = e;
    }
    if (due) {
      checkEvent(due);
      return;
    }
    if (searches.length && t >= nextSearchAt) {
      const s = searches[searchTurn++ % searches.length];
      if (!s.busy) {
        nextSearchAt = t + searchGap(s, t);
        search(s);
      }
    }
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      startedAt = now();
      nextHourlyAt = startedAt + cfg.hourlyMin * 60000;
      let i = 0;
      for (const e of events.values()) e.nextAt = startedAt + (i++ * cfg.everySec * 1000) / events.size;
      telegram.send(
        startedMessage({
          watching: [...events.values()].map((e) => displayName(e.name, e.slug)),
          searching: searches.map((s) => s.label),
          everySec: cfg.everySec,
          hourlyMin: cfg.hourlyMin,
        }),
      );
      timer = setInterval(() => {
        try {
          tick();
        } catch (err) {
          log("error", `tick: ${(err && err.stack) || err}`);
        }
      }, cfg.tickMs);
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    hourly,
    toSave() {
      const out = { events: {}, found: old.found };
      for (const e of events.values()) {
        out.events[e.slug] = {
          name: e.name,
          venue: e.venue,
          exists: e.exists,
          missingReported: e.missingReported,
          sales: e.sales,
        };
      }
      return out;
    },
    status() {
      const t = now();
      return {
        running: !stopped,
        upFor: formatDuration(t - startedAt),
        tickAgeMs: t - lastTickAt,
        pace: `x${net.slow}`,
        pausedForSec: Math.max(0, Math.round((net.pausedUntil - t) / 1000)),
        lastProblem: net.failingSince ? net.lastReason : null,
        watching: [...events.values()].map((e) => ({
          slug: e.slug,
          name: e.name,
          pageUp: e.exists,
          lastAnswer: e.lastOkAt ? formatISTClock(e.lastOkAt) : null,
          sales: e.view.map((s) => ({
            title: s.title,
            status: s.status,
            startsIST: s.start ? formatIST(s.start) : "not announced yet",
          })),
        })),
        searching: searches.map((s) => ({ match: s.label, likelyLinks: s.hot.length, otherLinks: s.cold.length, triedThisHour: s.probes })),
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* District request                                                    */
/* ------------------------------------------------------------------ */

function districtHeaders(city) {
  return {
    accept: "*/*",
    "accept-language": "en-GB,en-US;q=0.9,en;q=0.8",
    "cache-control": "no-cache, no-store, must-revalidate",
    pragma: "no-cache",
    expires: "0",
    platform: "district_web",
    "x-app-type": "ed_web",
    "x-cart-version": "V_1",
    "x-city-id": String(city.cityId || 7),
    "x-city-name": city.cityName || "Chennai",
    "x-country-id": "1",
    "x-device-id": city.deviceId || "sale-watcher",
    "x-event-country-id": "1",
    "x-event-state-config": "true",
    "x-pcity-name": city.pCityName || "Chennai",
    "x-screen-type": "mobileweb",
    "x-guest-token": city.guestToken || "1212",
  };
}

function createProbe({ origin, city, request, timeoutMs, now }) {
  return async function probe(slug) {
    const url =
      `${origin}/gw/consumer/events/v1/event/getBySlug/${encodeURIComponent(slug)}` +
      `?tagSummaryView=true&_nc=${now()}&_r=${Math.random().toString(36).slice(2)}`;
    let res;
    try {
      res = await request(url, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        headers: districtHeaders(city()),
        timeoutMs,
      });
    } catch (e) {
      const timedOut = e && (e.name === "AbortError" || e.name === "TimeoutError");
      return {
        kind: "error",
        status: 0,
        detail: timedOut ? `No answer within ${timeoutMs / 1000}s` : `Network error: ${(e && e.message) || e}`,
      };
    }
    const { status, json, text } = res;
    const said = ((json && json.message) || text || "").toString().replace(/\s+/g, " ").slice(0, 120);
    if (status === 404) return { kind: "missing", status, detail: "no such event" };
    if (BLOCK_STATUSES.has(status) || /access token/i.test(said)) {
      const why =
        status === 429
          ? "District is rate limiting (HTTP 429)"
          : status === 503
            ? "District is busy (HTTP 503)"
            : /access token/i.test(said)
              ? `District wants a sign-in token (HTTP ${status}: ${said})`
              : `District refused the request (HTTP ${status})`;
      return { kind: "blocked", status, detail: why, retryAfterMs: res.retryAfterMs };
    }
    if (status < 200 || status > 299) return { kind: "error", status, detail: `HTTP ${status}${said ? `: ${said}` : ""}` };
    if (!json) return { kind: "error", status, detail: "The answer was not JSON" };
    if (!json.data) return { kind: "missing", status, detail: "200 but no event data" };
    return { kind: "found", status, detail: "event found", data: json.data };
  };
}

/** fetch with a hard timeout that also covers reading the body. */
function createRequest(fetchFn) {
  return async function request(url, { timeoutMs, ...init }) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, { ...init, signal: ctl.signal });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      const ra = res.headers.get("retry-after");
      let retryAfterMs = 0;
      if (ra) {
        const sec = Number(ra);
        retryAfterMs = Number.isFinite(sec) ? sec * 1000 : Math.max(0, Date.parse(ra) - Date.now()) || 0;
      }
      return { status: res.status, json, text, retryAfterMs };
    } finally {
      clearTimeout(t);
    }
  };
}

/** Example messages, marked as samples, to see the look in Telegram. */
function sampleMessages(now) {
  const base = {
    slug: "muthoot-fincorp-series-3rd-t20i-india-vs-sri-lanka-pune",
    name: "Muthoot Fincorp Series 3rd T20I : India vs Sri Lanka | Pune",
    venue: "Maharashtra Cricket Association Stadium, Gahunje",
    now,
  };
  const soon = { title: "Additional Sale", status: "coming_soon", start: now + 95 * 60000 };
  const close = { ...soon, start: now + 10 * 60000 };
  const live = { title: "Additional Sale", status: "live", start: now - 20000 };
  const tag = (m) => ({ ...m, text: `🧪 <i>Sample, not a real alert</i>\n${m.text}` });
  return [
    tag(saleMessage("coming_soon", { ...base, sale: { ...soon, start: null }, previous: null })),
    tag(saleMessage("time_set", { ...base, sale: soon, previous: { status: "coming_soon", start: null } })),
    tag(saleMessage("reminder", { ...base, sale: close, previous: null, soonMs: 600000 })),
    tag(saleMessage("live", { ...base, sale: { ...live, title: "General Sale" }, previous: { status: "coming_soon", start: live.start } })),
    tag(
      linkFoundMessage({
        slug: "muthoot-fincorp-series-3rd-odi-india-vs-zimbabwe-mumbai",
        name: "Muthoot Fincorp Series 3rd ODI : India vs Zimbabwe | Mumbai",
        venue: "Wankhede Stadium, Mumbai",
        label: "3rd ODI · India vs Zimbabwe · Mumbai",
        saleCount: 1,
        everySec: 10,
        now,
      }),
    ),
    tag(hourlyEventMessage({ ...base, exists: true, sales: [soon], checks: 360, ok: 360, lastOkAt: now - 4000 })),
  ];
}

const DEFAULTS = {
  // Pages checked every 10 seconds. A WATCH_SLUGS variable in Railway replaces this list.
  watchSlugs: [
    "muthoot-fincorp-series-3rd-t20i-india-vs-sri-lanka-pune",
    "muthoot-fincorp-series-1st-odi--india-vs-zimbabwe--kolkata",
    "muthoot-fincorp-series-2nd-t20i--india-vs-sri-lanka--cuttack",
  ],
  // Where the buy-page link appears: "sales" = coming soon and live alerts only, "all", or "none"
  showLinks: "sales",
  findMatches: [
    { series: "Muthoot Fincorp Series", teamA: "India", teamB: "Zimbabwe", match: "2nd", format: "ODI", venue: "Hyderabad/Uppal" },
    { series: "Muthoot Fincorp Series", teamA: "India", teamB: "Zimbabwe", match: "3rd", format: "ODI", venue: "Mumbai/Wankhede" },
  ],
  saleTitles: ["*"], // every sale title; or for example ["Additional Sale", "General Sale"]
  ignoreStatuses: ["sold_out", "ended", "expired", "closed", "completed", "past", "over"],
  everySec: 10,
  hourlyMin: 60,
  remindBeforeMin: 10,
  searchGapSec: 1,
  minGapMs: 400,
  maxInFlight: 4,
  timeoutMs: 8000,
  troubleAfterMs: 180000,
  coldLimit: 120,
  tickMs: 250,
  verbose: false,
};

module.exports = {
  DEFAULTS,
  formatIST,
  formatISTClock,
  formatDuration,
  toEpochMs,
  cleanSlug,
  slugify,
  eventUrl,
  readSales,
  readEvent,
  normalizeStatus,
  buildCandidates,
  isWantedMatch,
  matchLabel,
  createTelegram,
  createWatcher,
  createProbe,
  createRequest,
  sampleMessages,
};
