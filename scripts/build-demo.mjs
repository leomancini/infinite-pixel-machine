#!/usr/bin/env node
// Makes src/demo.json: the drawings ?key=DEMO plays, and the heap it opens on.
//
//   npm run demo [-- path/to/data.sqlite] [--list] [--check]
//
// It reads every drawing in the database (through the sqlite3 command line tool, opened
// read-only) together with the drawings already saved in src/demo.json, so the set only
// grows when it is rebuilt from a database that has since been pruned. Each one is judged
// by scripts/evergreen.mjs, which keeps only what still makes sense on any day; of
// drawings that share a name the newest is kept. Then some of them are dropped, with the
// display's own physics, until the heap reaches the line the display holds it at: that
// heap is what the demo opens on. The falls are seeded, so the same drawings always give
// the same file. Nothing here calls the model.
//
// --list prints the verdict on every drawing; --check writes nothing.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Matter from "matter-js";
import { CELL, STAGE_HEIGHT, STAGE_WIDTH, normalizeItem } from "../shared/canvas.js";
import { makeShape } from "../src/pile.js";
import { judge } from "./evergreen.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const list = args.includes("--list");
const check = args.includes("--check");
const dbFile = resolve(args.find((a) => !a.startsWith("--")) || join(root, "data.sqlite"));
const outFile = join(root, "src/demo.json");

// ---- the drawings ----
// Saved drawings have their palette as an object; normalizeItem takes the model's list.
const tidy = (raw) =>
  normalizeItem(
    raw && raw.palette && !Array.isArray(raw.palette)
      ? { ...raw, palette: Object.entries(raw.palette).map(([char, color]) => ({ char, color })) }
      : raw,
  );

const seen = new Map(); // when it was drawn -> { at, item }
if (existsSync(outFile)) {
  for (const saved of JSON.parse(readFileSync(outFile, "utf8")).items || []) {
    if (saved.at) seen.set(saved.at, { at: saved.at, item: tidy(saved) });
  }
}
let fromDb = 0;
if (existsSync(dbFile)) {
  const rows = JSON.parse(
    execFileSync("sqlite3", ["-readonly", "-json", dbFile, "select created_at, item from turns order by id"], {
      maxBuffer: 512 << 20,
    }).toString() || "[]",
  );
  for (const row of rows) {
    let raw = null;
    try {
      raw = JSON.parse(row.item);
    } catch {
      /* not a drawing */
    }
    seen.set(row.created_at, { at: row.created_at, item: tidy(raw) });
    fromDb++;
  }
} else {
  console.warn(`No database at ${dbFile}: judging only the drawings already in src/demo.json.`);
}

const byName = new Map();
const tally = { read: seen.size, undrawable: 0, kept: 0, cut: 0, creature: 0, history: 0 };
const why = {}; // what tied the left-out drawings to their day: kind -> how many captions had it
const verdicts = [];
for (const { at, item } of [...seen.values()].sort((a, b) => a.at.localeCompare(b.at))) {
  if (!item || item.w < 4 || item.h < 4) {
    tally.undrawable++;
    continue;
  }
  const v = judge(item, at);
  verdicts.push({ at, item, ...v });
  if (!v.keep) {
    for (const r of v.reasons) why[r] = (why[r] || 0) + 1;
    continue;
  }
  tally.kept++;
  if (v.cut) tally.cut++;
  const key = item.name.toLowerCase();
  byName.delete(key); // the newest of a name wins, and takes its place in the order
  byName.set(key, { id: Date.parse(at).toString(36), at, ...item, source: item.source || v.kind, note: v.note, kind: v.kind });
}
const items = [...byName.values()].map(({ kind, ...item }) => {
  tally[kind]++;
  return item;
});

if (list) {
  for (const v of verdicts) {
    const mark = v.keep ? (v.cut ? "CUT " : "KEEP") : "DROP";
    console.log(`${mark} ${v.at.slice(0, 10)} ${v.item.name} | ${v.item.note}${v.cut ? `\n       -> ${v.note}` : ""}${v.keep ? "" : `   [${v.reasons.join(", ")}]`}`);
  }
}

// ---- the heap it opens on ----
function mulberry(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = mulberry(768);
const rand = (a, b) => a + random() * (b - a);
const HEAP_LINE = 0.4 * STAGE_HEIGHT; // as PILE_TOP_SCREEN_Y in src/App.jsx
const MAX_PILE = 80;

const { Engine, Composite, Bodies, Body } = Matter;
const engine = Engine.create({ enableSleeping: true });
engine.gravity.y = 1;
const WALL = 200;
Composite.add(engine.world, [
  Bodies.rectangle(STAGE_WIDTH / 2, STAGE_HEIGHT + WALL / 2, STAGE_WIDTH * 3, WALL, { isStatic: true, friction: 1 }),
  Bodies.rectangle(-WALL / 2, 0, WALL, 40000, { isStatic: true }),
  Bodies.rectangle(STAGE_WIDTH + WALL / 2, 0, WALL, 40000, { isStatic: true }),
]);
const order = items.map((_, i) => i);
for (let i = order.length - 1; i > 0; i--) {
  const j = Math.floor(random() * (i + 1));
  [order[i], order[j]] = [order[j], order[i]];
}
const bodies = [];
const step = (n) => {
  for (let i = 0; i < n; i++) Engine.update(engine, 1000 / 60);
};
const top = () => Math.min(STAGE_HEIGHT, ...bodies.map((b) => b.bounds.min.y));
// Round and round the shuffled set, should it be too small to reach the line in one pass.
for (let n = 0; items.length && n < MAX_PILE && top() > HEAP_LINE + 12; n++) {
  const index = order[n % order.length];
  const item = items[index];
  const margin = Math.min(STAGE_WIDTH / 2 - 10, (item.w * CELL) / 2 + 24);
  const body = makeShape(item, rand(margin, STAGE_WIDTH - margin), -item.h * CELL - 40, { angle: rand(-0.4, 0.4) });
  body.plugin.index = index;
  Body.setAngularVelocity(body, rand(-0.04, 0.04));
  Composite.add(engine.world, body);
  bodies.push(body);
  step(150);
}
step(1200); // let it all come to rest
const round = (n, to) => Math.round(n * to) / to;
const pile = bodies.map((b) => ({
  item: b.plugin.index,
  x: round(b.position.x, 10),
  y: round(b.position.y, 10),
  angle: round(b.angle, 1000),
}));

// ---- the file ----
const built = seen.size ? [...seen.keys()].sort().pop().slice(0, 10) : null; // the newest drawing it was made from
// One drawing per line: the file stays readable and its diffs small.
const text =
  `{"built":${JSON.stringify(built)},"rule":"scripts/evergreen.mjs",\n"items":[\n` +
  items.map((t) => JSON.stringify(t)).join(",\n") +
  `\n],\n"pile":${JSON.stringify(pile)}}\n`;
if (!check) writeFileSync(outFile, text);

const leftOut = verdicts.length - tally.kept;
console.log(
  `${tally.read} drawings read (${fromDb} from the database): ${tally.kept} make sense on any day ` +
    `(${tally.cut} of them with the caption cut), ${leftOut} are tied to their day, ${tally.undrawable} not drawable.`,
);
console.log(
  `Kept after one per name: ${items.length} (${tally.creature} creatures, ${tally.history} pieces of history).`,
);
console.log(
  `What tied the others to their day (a caption can have several): ` +
    Object.entries(why).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", "),
);
console.log(
  `Opening heap: ${pile.length} things, top at ${Math.round(top())} px. ` +
    `${check ? "Would write" : "Wrote"} ${outFile} (${Math.round(text.length / 1024)} KB).`,
);
