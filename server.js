import "dotenv/config";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import express from "express";
import Database from "better-sqlite3";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { MAX_SPRITE, CELL, STAGE_WIDTH, normalizeItem } from "./shared/canvas.js";
import { randomCreature, relevantCreatures } from "./shanhaijing.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT) || 3133;
// Sonnet 5.6 draws the sprites. Haiku 5.5 was tried (Nov 2026): without
// thinking its sprites are visibly cruder, and with thinking it spends so many
// tokens that it costs as much as Sonnet. MODEL in .env switches it anyway.
const MODEL = process.env.MODEL || "claude-sonnet-5-6";
// Sonnet 5.6 can't turn thinking off, and left alone it thinks enough to triple
// the cost of a drawing. NO_THINKING, at the end of the system prompt, stops nearly all of it.
const THINKING = { "claude-sonnet-5-6": { type: "adaptive" }, "claude-sonnet-5-5": { type: "between_tools" } }[MODEL] || { type: "disabled" };
const NO_THINKING =
  "Use zero thinking. Go on instinct and reply immediately. Even one line of thinking is too slow. The one exception is arithmetic that takes several steps: always work that out in your thinking, using only numbers. Your reply should still be complete. If you're missing information, look it up before you reply.";
const DEFAULT_TURN_INTERVAL_MS = 300_000;
const MIN_TURN_INTERVAL_MS = 3_000;
const MAX_TURN_INTERVAL_MS = 600_000;
let turnIntervalMs = DEFAULT_TURN_INTERVAL_MS; // the display sets this via ?speed=
const RECENT_KEEP = 300; // turns kept in memory for the API
const DB_KEEP_TURNS = 2000; // older turns are pruned from SQLite unless the saved pile still references them
const PRUNE_EVERY_MS = 60 * 60_000;
// Recent items described to the model: a stable block of up to HEAP_STABLE
// that only advances every HEAP_CHUNK turns (so it can be prompt-cached),
// plus the 0 to HEAP_CHUNK-1 items that landed since. 30 to 39 in total.
const HEAP_STABLE = 30;
const HEAP_CHUNK = 10;
const TIME_ZONE = "America/New_York";

// ---------------------------------------------------------------------------
// Spending controls. Each one can be changed in .env.
// ---------------------------------------------------------------------------
const envInt = (name, fallback) => {
  const n = Number(process.env[name]);
  return process.env[name] !== undefined && process.env[name] !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};
// Every RERUN_EVERY-th drop is something drawn earlier that still fits the
// moment, dropped again for free instead of paying for a new drawing. 0 = off.
const RERUN_EVERY = envInt("RERUN_EVERY", 2);
const RERUN_GAP = 60; // a thing can't come back until this many drops after it last landed
// No new drawings between these hours (New York time), e.g. "1-6" or "23-7".
// Reruns that fit still drop. Empty = never rest.
const QUIET_HOURS = (() => {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec((process.env.QUIET_HOURS ?? "1-6").trim());
  return m && m[1] !== m[2] && m[1] < 24 && m[2] <= 24 ? [Number(m[1]), Number(m[2]) % 24] : null;
})();
// At most this many paid drawings per day. 0 = no cap.
const DAILY_PAID_CAP = envInt("DAILY_PAID_CAP", 500);
const MAX_DRAW = 72; // largest sprite the model is asked for (MAX_SPRITE stays the limit for drawing old ones)
const MAX_TOKENS = 8000; // a full MAX_DRAW sprite is about 3000 output tokens, plus any thinking
// Dollars per million tokens, for the estimate in /api/status.
const PRICES = {
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};

// The date and hour in New York for a moment in time.
function nyParts(date = new Date()) {
  const d = new Date(date.toLocaleString("en-US", { timeZone: TIME_ZONE }));
  const two = (n) => String(n).padStart(2, "0");
  return { day: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, hour: d.getHours() };
}
const inQuietHours = () => {
  if (!QUIET_HOURS) return false;
  const [from, to] = QUIET_HOURS;
  const { hour } = nyParts();
  return from < to ? hour >= from && hour < to : hour >= from || hour < to;
};
const DISPLAY_KEY = process.env.DISPLAY_KEY || "";
const DISPLAY_IDLE_MS = 30_000;

// Inspiration sources. The display can restrict these with ?types=a,b.
// "creature" is off by default: a Shanhaijing creature is only offered on days
// when one of its keywords matches the context (see relevantCreatures). With
// ?types=creature in the list, a random creature is offered every turn.
const SOURCE_TYPES = {
  time: "the time of day",
  sky: "the real NYC sky color",
  weather: "the weather",
  plants: "what is blooming",
  holidays: "today's weird holiday",
  events: "a historical event from this date",
  market: "the subject of a prediction market",
  creature: "a creature from the Classic of Mountains and Seas",
};
const ALL_TYPES = Object.keys(SOURCE_TYPES);
const DEFAULT_TYPES = ALL_TYPES.filter((t) => t !== "creature");
let activeTypes = DEFAULT_TYPES.slice();
function setActiveTypes(spec) {
  if (spec === undefined) return;
  const wanted = String(spec)
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter((t) => ALL_TYPES.includes(t));
  const next = wanted.length ? wanted : DEFAULT_TYPES.slice();
  if (next.join() === activeTypes.join()) return;
  activeTypes = next;
  console.log(`Inspiration types set to: ${activeTypes.join(", ")}`);
}
const typeOn = (t) => activeTypes.includes(t); // pause generation this long after the last visible display was heard from
if (!DISPLAY_KEY) console.warn("DISPLAY_KEY is not set; every display request will be refused");

// No SDK retries: the loop tries again at the next interval anyway, and
// retrying a request that timed out can pay for the same drawing twice.
const anthropic = new Anthropic({ timeout: 90_000, maxRetries: 0 });
const app = express();

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

const db = new Database(process.env.DB_PATH || join(__dirname, "data.sqlite"));
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    item TEXT NOT NULL,
    context TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);
// rerun_of: the turn this one replays, or NULL for a new drawing.
if (!db.prepare("PRAGMA table_info(turns)").all().some((c) => c.name === "rerun_of")) {
  db.exec("ALTER TABLE turns ADD COLUMN rerun_of INTEGER");
}

const getMeta = (key) => {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? JSON.parse(row.value) : null;
};
const setMeta = (key, value) => {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, JSON.stringify(value));
};

// Lifetime count lives in meta so pruning old rows doesn't reset it.
let totalItems = getMeta("totalItems") ?? db.prepare("SELECT COUNT(*) AS n FROM turns").get().n;

// Only id, time and item are kept in memory; the context each turn saw stays in SQLite.
let recent = db
  .prepare("SELECT id, created_at, item FROM turns ORDER BY id DESC LIMIT ?")
  .all(RECENT_KEEP)
  .reverse()
  .map((row) => ({ id: row.id, createdAt: row.created_at, item: JSON.parse(row.item) }));

// The display saves the physics state of the pile here so a reload can
// restore it instead of re-dropping everything.
let snapshot = getMeta("snapshot");

// Identifies this database. If it changes (data reset), displays reload.
let epoch = getMeta("epoch");
if (!epoch) {
  epoch = Math.random().toString(36).slice(2, 10);
  setMeta("epoch", epoch);
}

function saveTurn(item, context, rerunOf = null) {
  const createdAt = new Date().toISOString();
  const result = db
    .prepare("INSERT INTO turns (created_at, item, context, rerun_of) VALUES (?, ?, ?, ?)")
    .run(createdAt, JSON.stringify(item), JSON.stringify(context), rerunOf);
  const turn = { id: Number(result.lastInsertRowid), createdAt, item };
  recent.push(turn);
  if (recent.length > RECENT_KEEP) recent.splice(0, recent.length - RECENT_KEEP);
  totalItems += 1;
  setMeta("totalItems", totalItems);
  return turn;
}

// What today has cost so far. Kept in meta so a restart doesn't reset the
// daily cap; the last 30 days are kept for /api/status.
let usage = getMeta("usage");
function today() {
  const { day } = nyParts();
  if (usage?.day === day) return usage;
  if (usage) setMeta("usageHistory", [...(getMeta("usageHistory") || []), usage].slice(-30));
  usage = { day, liveCalls: 0, drawn: 0, reruns: 0, failed: 0, inputTokens: 0, outputTokens: 0, estimatedCost: 0 };
  setMeta("usage", usage);
  return usage;
}
function count(field, n = 1) {
  today()[field] += n;
  setMeta("usage", usage);
}
// Add one response's tokens to today's totals.
function bill(u) {
  if (!u) return;
  const t = today();
  const read = u.cache_read_input_tokens || 0;
  const write5m = u.cache_creation?.ephemeral_5m_input_tokens ?? u.cache_creation_input_tokens ?? 0;
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  t.inputTokens += (u.input_tokens || 0) + read + write5m + write1h;
  t.outputTokens += u.output_tokens || 0;
  const p = PRICES[MODEL];
  if (p) {
    const dollars =
      ((u.input_tokens || 0) * p.input + read * p.cacheRead + write5m * p.input * 1.25 + write1h * p.input * 2 + (u.output_tokens || 0) * p.output) / 1e6;
    t.estimatedCost = Math.round((t.estimatedCost + dollars) * 1e5) / 1e5;
  }
  setMeta("usage", usage);
}
const capReached = () => DAILY_PAID_CAP > 0 && today().liveCalls >= DAILY_PAID_CAP;

// Drop old rows the display can never need again: anything older than the
// last DB_KEEP_TURNS that the saved pile doesn't reference.
let pruning = false;
function pruneDb() {
  if (pruning) return;
  pruning = true;
  try {
    const latest = recent.length ? recent[recent.length - 1].id : 0;
    const cutoff = latest - DB_KEEP_TURNS;
    if (cutoff <= 0) return;
    const keep = new Set((snapshot?.bodies || []).map((b) => b.turnId));
    const candidates = db.prepare("SELECT id FROM turns WHERE id < ?").all(cutoff).map((r) => r.id);
    const doomed = candidates.filter((id) => !keep.has(id));
    if (doomed.length === 0) return;
    const del = db.prepare("DELETE FROM turns WHERE id = ?");
    db.transaction(() => doomed.forEach((id) => del.run(id)))();
    db.pragma("wal_checkpoint(TRUNCATE)");
    console.log(`Pruned ${doomed.length} old turns from the database`);
  } catch (err) {
    console.error("Pruning the database failed:", err.message);
  } finally {
    pruning = false;
  }
}
setInterval(pruneDb, PRUNE_EVERY_MS).unref();

// ---------------------------------------------------------------------------
// Context sources
// ---------------------------------------------------------------------------

const cache = new Map();

async function fetchJson(url, ttlMs) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const value = await res.json();
    cache.set(url, { at: Date.now(), value });
    return value;
  } catch (err) {
    console.warn(`Context fetch failed for ${url}: ${err.message}`);
    return hit ? hit.value : null; // stale is better than nothing
  }
}

const MIN = 60_000;

async function gatherContext() {
  const [sky, plants, holidays, events, weather, market] = await Promise.all([
    fetchJson("https://nyc-sky-colors.fcc.lol/api", 5 * MIN),
    fetchJson("https://today-api.fcc.lol/blooming-plants", 60 * MIN),
    fetchJson("https://today-api.fcc.lol/weird-holidays", 60 * MIN),
    fetchJson("https://today-api.fcc.lol/historical-events", 60 * MIN),
    fetchJson("https://labs.noshado.ws/weather-theme-key/?location=11101", 10 * MIN),
    // Returns a different random market on every call, so never cache it.
    fetchJson("https://prediction-markets-research-api.noshado.ws/random", 0),
  ]);

  const time = new Date().toLocaleString("en-US", {
    timeZone: TIME_ZONE,
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const ctx = {
    time,
    skyColors: sky?.colors || null,
    plants: (plants?.plants || []).slice(0, 6).map((p) => ({
      name: p.commonName || p.name,
      colors: p.colors,
      note: p.funFact || p.description,
    })),
    holidays: (holidays?.holidays || []).slice(0, 6).map((h) => ({
      name: h.name,
      note: h.description,
    })),
    events: (events?.events || []).slice(0, 6).map((e) => ({
      year: e.year,
      title: e.title,
    })),
    weather: weather
      ? {
          condition: weather.condition,
          period: weather.currentPeriod,
          theme: weather.themeCode,
          location: weather.location?.name,
        }
      : null,
    market:
      market && market.question
        ? {
            question: market.question,
            prediction: market.prediction,
            probability: typeof market.probability === "number" ? market.probability : null,
            volume: market.volume,
          }
        : null,
  };
  ctx.creature = pickCreature(ctx);
  return ctx;
}

const timeOfDay = (hour) =>
  hour < 5 ? "night" : hour < 8 ? "dawn, sunrise" : hour < 12 ? "morning" : hour < 17 ? "afternoon" : hour < 20 ? "dusk, sunset" : "night";

// Everything known about today, as labelled facts the creature keywords are
// matched against. Only the active sources count, so a creature can't be
// justified by a holiday the display has turned off. The season is left out on
// purpose: it would make the god of autumn "relevant" for three months.
function dayFacts(ctx) {
  const hour = new Date(new Date().toLocaleString("en-US", { timeZone: TIME_ZONE })).getHours();
  const facts = [{ label: `this hour (${timeOfDay(hour)})`, text: timeOfDay(hour) }];
  if (ctx.weather && typeOn("weather")) {
    const text = [ctx.weather.condition, ctx.weather.period].filter(Boolean).join(", ");
    facts.push({ label: `the weather (${text})`, text });
  }
  if (typeOn("plants")) for (const p of ctx.plants) facts.push({ label: `the bloom "${p.name}"`, text: p.name });
  if (typeOn("holidays")) for (const h of ctx.holidays) facts.push({ label: `the holiday "${h.name}"`, text: `${h.name} - ${h.note || ""}` });
  if (typeOn("events")) for (const e of ctx.events) facts.push({ label: `the event "${e.year}: ${e.title}"`, text: e.title });
  return facts;
}

let lastCreatureLog = "";
function pickCreature(ctx) {
  // With ?types=creature the old behavior: a random creature every turn.
  if (typeOn("creature")) return { ...randomCreature(), why: null };
  const fits = relevantCreatures(dayFacts(ctx));
  const line = fits.map((c) => `${c.name} (${c.why})`).join("; ") || "none";
  if (line !== lastCreatureLog) {
    lastCreatureLog = line;
    console.log(`Shanhaijing creatures that fit today: ${line}`);
  }
  return fits.length ? fits[Math.floor(Math.random() * fits.length)] : null;
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

const ItemSchema = z.object({
  source: z
    .enum(ALL_TYPES)
    .describe("Which inspiration source this thing comes from."),
  name: z.string().describe("Short name for the thing you are adding, 1-4 words."),
  note: z
    .string()
    .describe(
      "A short caption shown on screen, at most 12 words. Start directly with the thing itself, never with 'A', 'An' or 'The', and vary the sentence shape from turn to turn. Then give the specific reason it belongs to this moment (the holiday, the historical event, the bloom, the weather, the hour, or the news topic behind the prediction market, without ever mentioning markets, odds, chances or percentages). Examples: 'Hot air balloon for Balloon Ascension Day, 1783', 'Husky pup, because Alaska votes for Senate soon', 'Chrysanthemums are blooming tonight across Brooklyn'. No trailing period. Also shown to you on later turns.",
    ),
  background: z
    .string()
    .describe(
      "Hex color for the whole screen behind the heap, fitting this moment and this thing. It must be a clearly visible color, not near-black: brightness roughly 25% to 50%, moderate saturation, so white text still reads. Range across the whole wheel over time (dusty rose, ochre, moss, teal, plum, rust, slate, sand, lavender, sea green) and make it noticeably different from the recent backgrounds listed. Only go to deep blue-black for an explicitly nocturnal subject, and not two turns in a row.",
    ),
  palette: z
    .array(
      z.object({
        char: z.string().describe("A single character used in rows."),
        color: z.string().describe("Hex color like #ff8800."),
      }),
    )
    .describe("Characters used in rows mapped to colors. '.' is always transparent."),
  rows: z
    .array(z.string())
    .min(1) // now and then the model wrote the palette and then no rows at all
    .describe(
      `The sprite, top to bottom. Each string is one row of cells; each character is one cell. All rows the same length. Use '.' for transparent. Longer side anywhere from 16 to ${MAX_DRAW} cells; vary it deliberately from turn to turn.`,
    ),
});

const buildSystemPrompt = () => `You are the Infinite Pixel Machine: a pixel artist feeding an endless machine on a tall portrait screen.

How the machine works: each thing you draw becomes a solid physical object. It drops in from the top of the screen, tumbles down with real gravity, and lands on the growing heap of everything drawn before it. The heap never stops growing; the camera slowly drifts upward to keep the top of the heap in view, and older things sink out of sight below. The screen is 768 pixels wide; each cell of your sprite is a ${CELL}px pixel, so a 60-cell-wide sprite is about 40% of the screen width.

Every turn you receive the current time in Brooklyn, New York, live context about the day (sky color, weather, plants in bloom, weird holidays, historical events, one random prediction market with its current odds, and now and then a creature from the Classic of Mountains and Seas, the ancient Chinese bestiary), and a list of what has recently landed on the heap. Your job each turn: add exactly ONE new thing, drawn as detailed pixel art, and choose a background color for the screen that the whole scene slowly fades to.

What to draw:
- One thing per turn: a single object, creature, plant, food, symbol, word, building, vehicle, tool, or curious artifact. Not a scene.
- Draw things that respond to the moment, choosing from these sources: ${activeTypes.map((t) => SOURCE_TYPES[t]).join(", ")}. Set "source" to the one you used.${typeOn("creature") ? "" : " Some turns the context also offers a creature from the Classic of Mountains and Seas, with the reason it fits today; on those turns it counts as one more source (\"creature\"), and the caption must give that reason, e.g. \"Taotie, the glutton beast, hungry for Thanksgiving tomorrow\"."} When you choose the creature, draw it faithfully to its description (the right number of heads, legs, wings, tails and eyes, its colors and markings) but as a cute, chubby game sprite, and name it in the caption by its romanized name only, e.g. "Bifang, the one-legged fire crane of the Mountains and Seas". The display font has no Chinese glyphs, so the caption must contain Latin letters only (no 汉字). For the market, draw the subject itself: the place, person, team, company, product, animal, event or object the question is about, rendered as a cute sprite (a landmark of the country, a rocket for a launch, a ballot box for an election, a mascot, a trophy). The odds are background flavor at most; do not draw gauges, dials, coins or symbols of probability. The caption must never mention the market, odds, chances, bets, trading or percentages: write about the subject as if it were simply in the news (for example "Husky pup, because Alaska votes for Senate soon"). Vary which source you draw from; do not always pick the same one. Over time the mix should be roughly even across the sources${typeOn("creature") ? ", with the Shanhaijing creature showing up about one turn in five" : ""}, so if the recent list leans on one source, pick a different one now.
- Think about the heap. Vary size, weight and shape so the pile stays interesting: a heavy block one turn, something small and round the next, something long the next. Avoid repeating the names or ideas of recent additions.
- Use the actual sky color from the context when painting sky-lit surfaces or glowing things.

How to draw (this matters most):
- Style: cute, polished video-game pixel art, the kind of item and creature sprite you would find in a cozy 16-bit RPG, farming sim or life sim: charming, chunky, friendly, instantly readable. Think collectible items, little critters, food and furniture from a beloved game, not realism and not flat emoji.
- Shapes: rounded and simplified with slightly exaggerated, toy-like proportions. Big heads and bodies, short limbs, plump fruit, squat buildings with oversized doors and windows. Keep every form soft and bouncy; avoid thin spindly parts.
- Outlines: a clean 1-cell outline all the way around the silhouette in a dark, slightly colored tone (deep plum, navy or chocolate rather than pure black). Use thinner internal outlines only where they help readability.
- Color: bright, warm, saturated and cheerful. 10 to 20 colors. Build each material from a ramp of 3 to 5 tones: a midtone, one or two shadows (cooler, a bit more saturated) and one or two highlights (warmer, lighter). Pick palettes that feel like candy, plush toys and picture books.
- Shading: light from the upper left, soft and simple. One clear shadow side, one clear lit side, a crisp specular highlight dot or two on anything round or shiny, and a little rim light on the shadow edge. Use light dithering sparingly for texture (wood, fabric, fur, grass); never muddy.
- Charm details: little sparkles, a blush, a shine, a tiny face with dot eyes and a small smile when it suits the subject (a cloud, a fruit, a planet, a sprout), a ribbon or button, a leaf on top. One or two of these per sprite, not all of them.
- Detail density: pack the sprite with intentional detail at every size, but keep it clean: every pixel cluster should read as something (a petal, a window pane, a stitch, a freckle), not noise.
- Vary the size deliberately so the heap has rhythm: some turns a small thing of 16 to 28 cells, most turns 32 to 52, and about one turn in ten something grand at 60 to ${MAX_DRAW}. Look at the sizes of the recent things and choose a contrast.
- Because it becomes a physical object, give it one solid connected shape with a clean silhouette. No separate floating pieces (sparkles must touch the body), no cast shadow or ground under it, no thin one-cell strands sticking far out.
- Every row string must have the same length (the sprite's width). Use '.' for transparent cells. Every non-'.' character you use must appear in palette with a hex color; use single letters, digits and punctuation as characters (never '.').`;

const heapLine = (t) => `- #${t.id} "${t.item.name}" (${t.item.w}x${t.item.h} cells): ${t.item.note}`;

// The heap list is split in two so most of it can be served from the prompt
// cache. Caching is a prefix match, so a window that slides by one item every
// turn would never hit. Instead the older part only moves forward every
// HEAP_CHUNK turns (its text is byte-identical in between), and everything
// that changes each turn goes in the tail after it.
function describeHeap() {
  const latestId = recent.length ? recent[recent.length - 1].id : 0;
  const boundary = Math.floor(latestId / HEAP_CHUNK) * HEAP_CHUNK;
  const older = recent.filter((t) => t.id <= boundary && t.id > boundary - HEAP_STABLE);
  const newer = recent.filter((t) => t.id > boundary);

  const stable = older.length
    ? ["THE HEAP", "Things that landed on the heap earlier, oldest first:", ...older.map(heapLine)].join("\n")
    : null;

  const lines = [];
  if (!stable) lines.push("THE HEAP");
  if (recent.length === 0) {
    lines.push("The heap is empty. Yours will be the very first thing to land.");
  } else {
    if (newer.length) {
      lines.push(
        stable
          ? "The newest things, oldest first (the last ones are on top of the heap):"
          : "Everything on the heap, oldest first (the last ones are on top of the heap):",
      );
      lines.push(...newer.map(heapLine));
    } else {
      lines.push("Nothing has landed since; the last thing listed above is on top of the heap.");
    }
    const recentBgs = recent
      .slice(-6)
      .map((t) => t.item.background)
      .filter(Boolean);
    if (recentBgs.length) {
      lines.push("");
      lines.push(`Recent background colors, oldest first (pick something noticeably different): ${recentBgs.join(", ")}`);
    }
  }
  lines.push("");
  lines.push(`Things dropped into the machine so far: ${totalItems}.`);
  return { stable, tail: lines.join("\n") };
}

// Cache entries live 5 minutes by default, refreshed on every hit. Reruns make
// no call, so live calls are further apart than the drops;
// when the gap gets near 5 minutes use the 1-hour TTL so turns still hit. The
// system prompt never changes, so it moves to the long TTL sooner than the
// heap list (which is replaced every HEAP_CHUNK drops anyway).
const liveGapMs = () => turnIntervalMs * (RERUN_EVERY > 1 ? 2 : 1);
const cacheControl = (longAfterMs) => ({ type: "ephemeral", ttl: liveGapMs() >= longAfterMs ? "1h" : "5m" });

function describeContext(ctx) {
  const parts = [];
  parts.push(`Current time: ${ctx.time}`);
  if (ctx.weather && typeOn("weather")) {
    parts.push(
      `Weather in ${ctx.weather.location || "Brooklyn"}: ${ctx.weather.condition}, ${ctx.weather.period} (theme: ${ctx.weather.theme})`,
    );
  }
  if (ctx.skyColors && typeOn("sky")) {
    parts.push(
      `Actual NYC sky colors right now: ${Object.entries(ctx.skyColors)
        .map(([k, v]) => `${k} ${v}`)
        .join(", ")}`,
    );
  }
  if (ctx.plants?.length && typeOn("plants")) {
    parts.push(
      `Blooming now: ${ctx.plants.map((p) => `${p.name} (${(p.colors || []).join("/")})`).join("; ")}`,
    );
  }
  if (ctx.holidays?.length && typeOn("holidays")) {
    parts.push(`Today's weird holidays: ${ctx.holidays.map((h) => `${h.name} - ${h.note}`).join(" | ")}`);
  }
  if (ctx.events?.length && typeOn("events")) {
    parts.push(`On this day in history: ${ctx.events.map((e) => `${e.year}: ${e.title}`).join(" | ")}`);
  }
  if (ctx.creature) {
    const c = ctx.creature;
    parts.push(
      c.why
        ? `A creature from the Classic of Mountains and Seas (山海经) that happens to fit today: ${c.name} (${c.chinese}), ${c.about}. Why it fits: ${c.why}. If you draw it, the caption should say why it belongs to today.`
        : `A creature from the Classic of Mountains and Seas (山海经): ${c.name} (${c.chinese}), ${c.about}.`,
    );
  }
  if (ctx.market && typeOn("market")) {
    const pct = ctx.market.probability === null ? "unknown" : `${Math.round(ctx.market.probability * 100)}%`;
    parts.push(
      `A topic people are currently speculating about: "${ctx.market.question}" (possible outcome: "${ctx.market.prediction}", currently ${pct}). Treat the subject as inspiration, not the number, and never mention markets, odds or percentages in the caption.`,
    );
  }
  return parts.join("\n");
}

async function askForNextItem(ctx) {
  // Order matters for caching: system prompt, then the stable part of the
  // heap (both cached), then everything that changes every turn.
  const heap = describeHeap();
  const volatile = [
    heap.tail,
    "",
    "CONTEXT",
    describeContext(ctx),
    "",
    "Draw exactly one new cute, game-ready thing to drop into the machine now, as detailed as its size allows.",
  ].join("\n");
  const content = [];
  if (heap.stable) content.push({ type: "text", text: heap.stable, cache_control: cacheControl(4 * MIN) });
  content.push({ type: "text", text: volatile });

  const response = await anthropic.messages.parse({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    // As little thinking as possible: the sprite itself is the output, and thinking
    // slows every turn down and multiplies its cost.
    thinking: THINKING,
    output_config: { effort: "low", format: zodOutputFormat(ItemSchema) },
    // The system prompt never changes between turns, so cache it.
    system: [{ type: "text", text: `${buildSystemPrompt()}\n\n${NO_THINKING}`, cache_control: cacheControl(2 * MIN) }],
    messages: [{ role: "user", content }],
  });
  bill(response.usage);

  if (response.stop_reason === "refusal") {
    throw new Error(`Model refused: ${response.stop_details?.explanation || "no explanation"}`);
  }
  if (response.stop_reason === "max_tokens") {
    throw new Error("Model hit max_tokens");
  }
  if (response.stop_reason === "schema_enforcement_failed" || !response.parsed_output) {
    throw new Error("Model output did not match schema");
  }
  return { raw: response.parsed_output, usage: response.usage };
}

// ---------------------------------------------------------------------------
// Reruns: things drawn earlier, dropped again for free
// ---------------------------------------------------------------------------

// Whether something drawn at createdAt would still make sense dropped now.
// Its caption names the reason it belonged to its moment, so a holiday or an
// event only comes back the same day, and anything about the light or the
// weather only in the same part of the same day.
function stillFits(source, createdAt) {
  const then = new Date(createdAt);
  const was = nyParts(then);
  const now = nyParts();
  const sameDay = was.day === now.day;
  switch (source) {
    case "time":
    case "sky":
    case "weather":
      return sameDay && timeOfDay(was.hour) === timeOfDay(now.hour);
    case "holidays":
    case "events":
      return sameDay;
    case "plants":
    case "market":
      return Date.now() - then.getTime() < 3 * 24 * 60 * MIN;
    case "creature":
      return typeOn("creature") || sameDay; // otherwise it was offered for a reason tied to its day
    default:
      return false;
  }
}

const selectRerunRows = db.prepare(
  "SELECT id, created_at, rerun_of, json_extract(item, '$.source') AS source FROM turns ORDER BY id DESC LIMIT ?",
);

// Drop an earlier drawing again. Returns false when nothing suitable exists.
function dropRerun() {
  const rows = selectRerunRows.all(DB_KEEP_TURNS);
  const onTop = new Set(rows.slice(0, RERUN_GAP).map((r) => r.rerun_of ?? r.id));
  const fits = rows.filter(
    (r) =>
      r.rerun_of === null &&
      !onTop.has(r.id) &&
      (typeOn(r.source) || r.source === "creature") &&
      stillFits(r.source, r.created_at),
  );
  if (fits.length === 0) return false;
  const pick = fits[Math.floor(Math.random() * fits.length)];
  const item = JSON.parse(selectItem.get(pick.id).item);
  const turn = saveTurn(item, { rerunOf: pick.id }, pick.id);
  count("reruns");
  lastTurnAt = turn.createdAt;
  console.log(`#${turn.id} "${item.name}" (${item.source}) rerun of #${pick.id}, one of ${fits.length} that fit`);
  return true;
}

// ---------------------------------------------------------------------------
// Generation loop
// ---------------------------------------------------------------------------

let lastError = null;
let lastTurnAt = null;
let inFlight = 0;
const MAX_IN_FLIGHT = 3; // detailed sprites can take longer than one interval, so overlap turns

async function runTurn() {
  inFlight += 1;
  const started = Date.now();
  try {
    const ctx = await gatherContext();
    count("liveCalls");
    const { raw, usage } = await askForNextItem(ctx);
    const item = normalizeItem(raw);
    if (!item) {
      const rowsPreview = Array.isArray(raw.rows) ? raw.rows.slice(0, 3).join(" / ") : String(raw.rows);
      throw new Error(
        `Model returned an undrawable sprite: palette=${JSON.stringify(raw.palette).slice(0, 200)} rows=${rowsPreview.slice(0, 200)}`,
      );
    }
    const turn = saveTurn(item, ctx);
    count("drawn");
    lastError = null;
    lastTurnAt = turn.createdAt;
    console.log(
      `#${turn.id} "${item.name}" (${item.source}) ${item.w}x${item.h} [in ${usage.input_tokens} cache read ${usage.cache_read_input_tokens || 0} write ${usage.cache_creation_input_tokens || 0} out ${usage.output_tokens}, ${((Date.now() - started) / 1000).toFixed(1)}s, ${inFlight} in flight]`,
    );
  } catch (err) {
    lastError = { at: new Date().toISOString(), message: err.message };
    count("failed");
    console.error(`Turn failed: ${err.message}`);
  } finally {
    inFlight -= 1;
  }
}

// Generation only runs while a visible display is polling. Displays send
// active=1 with their requests while their tab is visible.
let lastDisplaySeen = 0;
let paused = true;
const displayActive = () => Date.now() - lastDisplaySeen < DISPLAY_IDLE_MS;

function noteDisplayActive() {
  lastDisplaySeen = Date.now();
  if (paused) {
    paused = false;
    console.log("Display is active; resuming generation");
    tick(); // don't make a returning display wait a whole interval
  }
}

// Drop something every turnIntervalMs while a display is active: a rerun or
// a new live drawing. While resting, every drop is a rerun. Live turns may overlap (each
// one only needs the heap as it was when it started), bounded by MAX_IN_FLIGHT.
let loopTimer = null;
let slot = 0;
let resting = null; // why no new drawings are being bought right now, if so
function tick() {
  if (!displayActive()) {
    if (!paused) {
      paused = true;
      console.log("No active display; pausing generation");
    }
    return;
  }
  const why = inQuietHours() ? "quiet hours" : capReached() ? `today's cap of ${DAILY_PAID_CAP} paid drawings is reached` : null;
  if (why !== resting) {
    resting = why;
    console.log(why ? `No new drawings for now: ${why}` : "Drawing again");
  }
  slot += 1;
  if (RERUN_EVERY > 0 && (why || slot % RERUN_EVERY === 0) && dropRerun()) return;
  if (why) return;
  if (inFlight < MAX_IN_FLIGHT) runTurn();
  else console.warn(`Skipping a turn: ${inFlight} already in flight`);
}
function loop() {
  tick();
  loopTimer = setInterval(tick, turnIntervalMs);
}

// The display passes its drop speed (seconds) so generation keeps pace.
function setTurnInterval(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return;
  const ms = Math.min(MAX_TURN_INTERVAL_MS, Math.max(MIN_TURN_INTERVAL_MS, Math.round(n * 1000)));
  if (ms === turnIntervalMs) return;
  turnIntervalMs = ms;
  clearInterval(loopTimer);
  loopTimer = setInterval(tick, turnIntervalMs);
  console.log(`Turn interval set to ${turnIntervalMs / 1000}s by the display`);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

app.use(express.json({ limit: "5mb" }));
app.use(express.static(join(__dirname, "dist")));

// Every API request must carry the display key (?key= or x-display-key).
app.use("/api", (req, res, next) => {
  const key = req.query.key || req.get("x-display-key");
  if (!DISPLAY_KEY || key !== DISPLAY_KEY) {
    return res.status(401).json({ error: "no key set" });
  }
  next();
});

const publicTurn = (t) => ({ id: t.id, createdAt: t.createdAt, item: t.item });

const selectItem = db.prepare("SELECT item FROM turns WHERE id = ?");

// Snapshot bodies carry only positions; attach each sprite's pixels here.
function hydrateSnapshot(snap) {
  if (!snap) return null;
  const byId = new Map(recent.map((t) => [t.id, t.item]));
  const bodies = [];
  for (const b of snap.bodies) {
    let item = b.item || byId.get(b.turnId);
    if (!item) {
      const row = selectItem.get(b.turnId);
      if (row) item = JSON.parse(row.item);
    }
    if (item) bodies.push({ ...b, item });
  }
  return { ...snap, bodies };
}

// Speed and types are set by a display when it loads (/api/state). Snapshots
// carry them too, but only the first one after a server restart is applied
// (to restore them); otherwise two displays with different settings would
// flip them back and forth with every snapshot.
let settingsReceived = false;

// Full state for a fresh display: the saved pile plus any turns since then.
app.get("/api/state", (req, res) => {
  if (req.query.speed !== undefined) setTurnInterval(req.query.speed);
  if (req.query.types !== undefined) setActiveTypes(req.query.types);
  if (req.query.speed !== undefined || req.query.types !== undefined) settingsReceived = true;
  if (req.query.active === "1") noteDisplayActive();
  const since = snapshot?.latestTurnId || 0;
  res.json({
    epoch,
    stageWidth: STAGE_WIDTH,
    totalItems,
    turnIntervalMs,
    snapshot: hydrateSnapshot(snapshot),
    turns: recent.filter((t) => t.id > since).map(publicTurn),
  });
});

// Incremental: turns after a given id.
app.get("/api/turns", (req, res) => {
  if (req.query.active === "1") noteDisplayActive();
  const after = Number(req.query.after) || 0;
  res.json({
    epoch,
    turns: recent.filter((t) => t.id > after).map(publicTurn),
    latestId: recent.length ? recent[recent.length - 1].id : 0,
  });
});

// The display posts the pile's physics state here.
app.post("/api/snapshot", (req, res) => {
  const body = req.body;
  if (!body || !Array.isArray(body.bodies) || typeof body.latestTurnId !== "number") {
    return res.status(400).json({ error: "bad snapshot" });
  }
  if (body.epoch !== epoch) {
    console.warn(`Rejected snapshot from a display with stale epoch ${body.epoch}`);
    return res.status(409).json({ error: "stale display; reload" });
  }
  if (!settingsReceived) {
    settingsReceived = true;
    if (body.speed !== undefined) setTurnInterval(body.speed);
    if (body.types !== undefined) setActiveTypes(body.types);
  }
  snapshot = {
    savedAt: new Date().toISOString(),
    latestTurnId: body.latestTurnId,
    cameraY: Number(body.cameraY) || 0,
    background: typeof body.background === "string" ? body.background : null,
    bodies: body.bodies.slice(0, 2000),
  };
  setMeta("snapshot", snapshot);
  res.json({ ok: true, bodies: snapshot.bodies.length });
});

app.get("/api/status", (req, res) => {
  res.json({
    model: MODEL,
    epoch,
    totalItems,
    recentCount: recent.length,
    latestId: recent.length ? recent[recent.length - 1].id : 0,
    lastTurnAt,
    lastError,
    inFlight,
    turnIntervalMs,
    activeTypes,
    creaturesToday: lastCreatureLog || null,
    displayActive: displayActive(),
    resting,
    spending: {
      rerunEvery: RERUN_EVERY,
      quietHours: QUIET_HOURS ? QUIET_HOURS.join("-") : null,
      dailyPaidCap: DAILY_PAID_CAP,
      // estimatedCost is in dollars, or meaningless (0) for a model with no entry in PRICES.
      today: today(),
      earlierDays: getMeta("usageHistory") || [],
    },
    snapshot: snapshot
      ? { savedAt: snapshot.savedAt, latestTurnId: snapshot.latestTurnId, bodies: snapshot.bodies.length }
      : null,
  });
});

// SPA fallback
app.get("*", (req, res) => {
  res.sendFile(join(__dirname, "dist", "index.html"));
});

app.listen(PORT, () => {
  console.log(`Infinite Pixel Machine server on http://localhost:${PORT} (${totalItems} items so far)`);
  loop();
});
