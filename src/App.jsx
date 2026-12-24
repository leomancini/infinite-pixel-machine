import React, { useEffect, useRef, useState } from "react";
import styled from "styled-components";
import Matter from "matter-js";
import { STAGE_WIDTH, STAGE_HEIGHT, CELL } from "../shared/canvas.js";
import { makeBody, drawBody, renderSprite } from "./pile.js";

const { Engine, Composite, Bodies, Body } = Matter;

const DISPLAY_LAG = 2; // show results this many turns behind the latest generated
const LIVE_SPEED_S = 300; // seconds between drops; override with ?speed=N
const DEMO_SPEED_S = 15; // demo mode makes no API calls, so it can drop faster

// Display key from the URL (?key=...). Required by every API call.
const DISPLAY_KEY = new URLSearchParams(window.location.search).get("key") || "";
// ?key=DEMO plays a saved set of things (src/demo.json) in a shuffled, endless
// loop. It never talks to the server, so nothing is generated or saved. The set
// is made by scripts/build-demo.mjs, which keeps only drawings whose captions
// still make sense on a day other than the one they were drawn for.
const DEMO = DISPLAY_KEY === "DEMO";
const api = (path) => `${path}${path.includes("?") ? "&" : "?"}key=${encodeURIComponent(DISPLAY_KEY)}`;

// Browser-tab icon: the latest sprite, fit into a square with nearest-neighbour
// scaling. Only when the URL has ?favicon=true.
const FAVICON_SIZE = 64;
const FAVICON_ENABLED = new URLSearchParams(window.location.search).get("favicon") === "true";
function setFavicon(item) {
  if (!FAVICON_ENABLED) return;
  try {
    const sprite = renderSprite(item); // one pixel per cell
    const scale = Math.max(1, Math.floor(FAVICON_SIZE / Math.max(item.w, item.h)));
    const canvas = document.createElement("canvas");
    canvas.width = FAVICON_SIZE;
    canvas.height = FAVICON_SIZE;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    const w = item.w * scale;
    const h = item.h * scale;
    ctx.drawImage(sprite, Math.floor((FAVICON_SIZE - w) / 2), Math.floor((FAVICON_SIZE - h) / 2), w, h);
    let link = document.querySelector('link[rel="icon"]');
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.type = "image/png";
    link.href = canvas.toDataURL("image/png");
  } catch (err) {
    console.warn("favicon failed", err);
  }
}

// Inspiration types from the URL, e.g. /?types=creature,holidays. Empty means the
// default set (everything but creature, which then only shows up on days it fits).
const TYPES = new URLSearchParams(window.location.search).get("types") || "";

// Seconds as a countdown clock: 300 -> "5:00", 59 -> "0:59", 3600 -> "60:00".
function formatClock(totalSeconds) {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// Seconds between drops from the URL, e.g. /?speed=5. Falls back to the default.
function speedFromUrl() {
  const raw = new URLSearchParams(window.location.search).get("speed");
  const n = Number(raw);
  return raw !== null && Number.isFinite(n) && n > 0 ? n : DEMO ? DEMO_SPEED_S : LIVE_SPEED_S;
}
const POLL_MS = 5_000;
const SNAPSHOT_MS = 10_000;
const FETCH_TIMEOUT_MS = 10_000; // polls and snapshot saves give up after this long
const STATE_TIMEOUT_MS = 30_000; // the initial state can carry the whole saved heap
// Abort a fetch that takes too long (skipped on browsers without AbortSignal.timeout).
const timeoutSignal = (ms) => (AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);
const CAMERA_MIN_SPEED = 1; // px per second: the view is always drifting up at least this fast
const CAMERA_START_ZONE = 160; // px below the middle where the drift begins ramping up from zero
const CAMERA_MAX_SPEED = 6; // px per second cap when catching up to a tall heap
const CAMERA_GAIN = 0.05; // fraction of the remaining distance closed per second
const PILE_TOP_SCREEN_Y = 0.4 * STAGE_HEIGHT; // heap fills the bottom 60%: its top line sits 40% down the screen
const FREEZE_BELOW = 150; // px below the bottom edge before a resting body is frozen
// The camera only moves up, so anything this far below the view can never be
// seen again and is dropped from the world (along with its sprite bitmap).
// Kept just past LAYER_MARGIN so the baked layer stays complete.
const REMOVE_BELOW = 620;
const SETTLED_SPEED = 0.35;
const SETTLE_AGE_MS = 1500;
const MAX_CATCHUP = 60; // at most this many unseen turns get dropped on load
const REVEALED_KEEP = 20; // revealed turns kept in the queue before it is compacted
const FRAME_MS = 1000 / 30; // physics and rendering run at 30fps (two 60Hz physics substeps per frame)
const LAYER_MARGIN = 512; // extra world px above and below the view kept in the baked heap layer
const BG_FADE_RATE = 0.6; // fraction of the remaining color difference closed per second

// ?debug=1 overlays a once-a-second readout of where each frame's time goes.
const DEBUG = new URLSearchParams(window.location.search).get("debug") === "1";

// Name of the graphics renderer, which shows whether the browser is drawing
// with the GPU or a software fallback (llvmpipe, SwiftShader).
function gpuRenderer() {
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    if (!gl) return "no webgl";
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    return String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  } catch {
    return "unknown";
  }
}

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

const Viewport = styled.div`
  position: fixed;
  inset: 0;
  display: flex;
  justify-content: center;
  align-items: center;
  background: #000;
  overflow: hidden;
`;

// Quarter turns clockwise from the URL (?rotate=90, 180 or 270). Lets a
// portrait display run its screen unrotated and have the browser's GPU
// compositor turn the page instead: rotating the whole screen in the X server
// is done in software and costs a Pi 3 most of a CPU core.
const ROTATE = (() => {
  const n = Number(new URLSearchParams(window.location.search).get("rotate"));
  return [90, 180, 270].includes(n) ? n : 0;
})();
const SIDEWAYS = ROTATE === 90 || ROTATE === 270;

// Fixed 768x1024 stage. Fills a 768x1024 display 1:1 and scales to fit
// (letterboxed) on any other screen size, so the layout math never changes.
const Stage = styled.div`
  position: relative;
  width: ${STAGE_WIDTH}px;
  height: ${STAGE_HEIGHT}px;
  flex: none;
  background: #000;
  color: #fff;
  overflow: hidden;
  transform: rotate(${ROTATE}deg) scale(var(--stage-scale, 1));
  transform-origin: center center;
`;

const Pixels = styled.canvas`
  position: absolute;
  inset: 0;
  width: ${STAGE_WIDTH}px;
  height: ${STAGE_HEIGHT}px;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
`;

const TEXT_MARGIN = 56; // px from the stage edge to the ink of text and digits
const CAPTION_SIZE = 40;
const CAPTION_LINE_HEIGHT = 1.25;
const COUNT_SIZE = 80;
const DIGIT_CELL_EM = 0.8;
const COLON_CELL_EM = 0.4;
const COUNT_GAP = 52; // px between the clock's left edge and the caption's first line

const Countdown = styled.div`
  position: absolute;
  /* Offsets are measured from the rendered glyphs at runtime (useOpticalAlign)
     so the digit ink sits exactly TEXT_MARGIN from the top and right edges. */
  right: var(--count-right, 28px);
  top: var(--count-top, 19px);
  font-family: "Silkscreen", ui-monospace, monospace;
  font-size: ${COUNT_SIZE}px;
  line-height: 1;
  font-weight: 400;
  color: rgba(255, 255, 255, 0.85);
  pointer-events: none;
  display: flex;

  font-variant-numeric: tabular-nums;

  /* Each digit sits in a fixed-width cell so the clock never shifts as it
     counts down; the colon gets a narrower cell of its own. */
  span {
    display: inline-block;
    width: ${DIGIT_CELL_EM}em;
    text-align: center;
  }
  span.colon {
    width: ${COLON_CELL_EM}em;
  }
`;

const NoKey = styled.div`
  position: absolute;
  inset: 0;
  display: flex;
  justify-content: center;
  align-items: center;
  font-family: "Silkscreen", ui-monospace, monospace;
  font-size: 32px;
  color: rgba(255, 255, 255, 0.85);
  text-transform: uppercase;
`;

const Caption = styled.div`
  position: absolute;
  left: var(--caption-left, 35px);
  right: ${TEXT_MARGIN}px;
  top: var(--caption-top, 24px);
  font-family: "Silkscreen", ui-monospace, monospace;
  font-size: ${CAPTION_SIZE}px;
  line-height: ${CAPTION_LINE_HEIGHT};
  color: rgba(255, 255, 255, 0.85);
  white-space: pre-wrap;
  pointer-events: none;

  /* The clock sits in the top right corner. Only the lines beside it have to
     keep clear of it, so float an invisible block of its size there; the
     lines below get the full width. Its size is measured at runtime. */
  &::before {
    content: "";
    float: right;
    width: var(--count-clear, 276px);
    height: var(--count-clear-height, ${COUNT_SIZE}px);
  }
`;

// Invisible twin of the caption used to measure where the full text wraps,
// so the typewriter can type into fixed lines instead of re-wrapping mid-word.
const CaptionGhost = styled(Caption)`
  visibility: hidden;
  white-space: normal;
`;

// Break text into the lines it will occupy in the caption box.
function wrapToLines(ghost, text) {
  ghost.replaceChildren(
    ...text.split(/\s+/).filter(Boolean).flatMap((word, i) => {
      const span = document.createElement("span");
      span.textContent = word;
      return i === 0 ? [span] : [document.createTextNode(" "), span];
    }),
  );
  const lines = [];
  let current = [];
  let lastTop = null;
  for (const span of ghost.children) {
    const top = span.offsetTop;
    if (lastTop !== null && top > lastTop) {
      lines.push(current.join(" "));
      current = [];
    }
    current.push(span.textContent);
    lastTop = top;
  }
  if (current.length) lines.push(current.join(" "));
  return lines.join("\n");
}

// Caption typewriter: the last caption stays up through the countdown. Near
// the end it untypes, then the next one types in, at one fixed rate per
// character, timed so the new caption finishes exactly as its piece drops.
// Longer captions just start sooner.
const CHAR_MS = 35; // ms per character, untyping and typing alike
const MIN_LEAD_MS = 500; // never let the swap use more than the interval minus this
function swapCaption(current, upcoming, remainingMs, intervalMs) {
  const total = current.length + upcoming.length;
  if (total === 0) return "";
  // Only slows down past CHAR_MS when the interval is too short to fit (tiny ?speed).
  const charMs = Math.min(CHAR_MS, Math.max(1, intervalMs - MIN_LEAD_MS) / total);
  const done = Math.min(total, Math.max(0, Math.floor((total * charMs - remainingMs) / charMs)));
  if (done <= current.length) return current.slice(0, current.length - done);
  return upcoming.slice(0, done - current.length);
}

// Keep --stage-scale equal to the largest scale at which 768x1024 fits the
// window (measured after any ?rotate turn).
let stageScale = 1;
function useFitScale() {
  useEffect(() => {
    const update = () => {
      const w = SIDEWAYS ? window.innerHeight : window.innerWidth;
      const h = SIDEWAYS ? window.innerWidth : window.innerHeight;
      const scale = Math.min(w / STAGE_WIDTH, h / STAGE_HEIGHT);
      stageScale = scale;
      document.documentElement.style.setProperty("--stage-scale", String(scale));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
}

// Measure where the font actually puts its ink and set CSS offsets so the
// caption's cap-height ink and the countdown's digit ink both start exactly
// TEXT_MARGIN px from the stage edges.
function useOpticalAlign() {
  useEffect(() => {
    let cancelled = false;
    const apply = () => {
      if (cancelled) return;
      const ctx = document.createElement("canvas").getContext("2d");
      const root = document.documentElement.style;

      // Caption: a capital letter at the caption size.
      ctx.font = `400 ${CAPTION_SIZE}px Silkscreen`;
      const cap = ctx.measureText("A");
      const capLine = CAPTION_SIZE * CAPTION_LINE_HEIGHT;
      const capContent = cap.fontBoundingBoxAscent + cap.fontBoundingBoxDescent;
      const capInkTop = (capLine - capContent) / 2 + cap.fontBoundingBoxAscent - cap.actualBoundingBoxAscent;
      root.setProperty("--caption-top", `${TEXT_MARGIN - capInkTop}px`);
      root.setProperty("--caption-left", `${TEXT_MARGIN + cap.actualBoundingBoxLeft}px`);

      // Countdown: a digit centred in its fixed cell, line-height 1.
      ctx.font = `400 ${COUNT_SIZE}px Silkscreen`;
      const dig = ctx.measureText("0");
      const digContent = dig.fontBoundingBoxAscent + dig.fontBoundingBoxDescent;
      const digInkTop = (COUNT_SIZE - digContent) / 2 + dig.fontBoundingBoxAscent - dig.actualBoundingBoxAscent;
      const cell = COUNT_SIZE * DIGIT_CELL_EM;
      const start = (cell - dig.width) / 2;
      const inkRight = start + dig.actualBoundingBoxRight;
      root.setProperty("--count-top", `${TEXT_MARGIN - digInkTop}px`);
      root.setProperty("--count-right", `${TEXT_MARGIN - (cell - inkRight)}px`);
      // How far the clock's ink reaches below the caption's top edge, so the
      // caption floats around exactly the lines the clock overlaps.
      const digInkHeight = dig.actualBoundingBoxAscent + dig.actualBoundingBoxDescent;
      root.setProperty("--count-clear-height", `${Math.ceil(capInkTop + digInkHeight + 4)}px`);
    };
    document.fonts.load(`400 ${COUNT_SIZE}px Silkscreen`).then(apply, apply);
    document.fonts.ready.then(apply);
    return () => {
      cancelled = true;
    };
  }, []);
}

function App() {
  useFitScale();
  useOpticalAlign();
  const canvasRef = useRef(null);
  const countdownRef = useRef(null);
  const captionRef = useRef(null);
  const ghostRef = useRef(null);
  const [noKey, setNoKey] = useState(!DISPLAY_KEY);

  useEffect(() => {
    if (!DISPLAY_KEY) return undefined;
    const canvas = canvasRef.current;
    canvas.style.transform = ""; // clear any leftover sub-pixel nudge from an earlier build
    // Opaque canvas: the background is always painted, so the compositor can
    // skip blending it with the page.
    const ctx = canvas.getContext("2d", { alpha: false });

    // --- physics world -----------------------------------------------------
    const engine = Engine.create({ enableSleeping: true });
    engine.gravity.y = 1;
    const world = engine.world;
    const WALL = 200;
    const floor = Bodies.rectangle(STAGE_WIDTH / 2, STAGE_HEIGHT + WALL / 2, STAGE_WIDTH * 3, WALL, {
      isStatic: true,
      friction: 1,
    });
    const tall = 400_000;
    const leftWall = Bodies.rectangle(-WALL / 2, STAGE_HEIGHT - tall / 2, WALL, tall, { isStatic: true });
    const rightWall = Bodies.rectangle(STAGE_WIDTH + WALL / 2, STAGE_HEIGHT - tall / 2, WALL, tall, {
      isStatic: true,
    });
    Composite.add(world, [floor, leftWall, rightWall]);

    let cameraY = 0; // world y at the top of the screen; only ever decreases

    // The camera climbs forever, so the walls are re-centred on it now and
    // then; they always reach far past everything still in the world.
    const WALL_FOLLOW_STEP = 10_000;
    const followWalls = () => {
      const y = cameraY + STAGE_HEIGHT / 2;
      if (Math.abs(leftWall.position.y - y) < WALL_FOLLOW_STEP) return;
      Body.setPosition(leftWall, { x: leftWall.position.x, y });
      Body.setPosition(rightWall, { x: rightWall.position.x, y });
    };
    let bg = [0, 0, 0]; // current background color, eased toward targetBg
    let targetBg = [0, 0, 0];
    const pieces = new Map(); // turnId -> body
    const turns = []; // queue of known turns, ascending by id; revealed ones are trimmed
    const spawned = new Set(); // turn ids currently in the world
    let shown = 0; // index into turns of the next turn to drop
    let lastKnownId = 0; // highest turn id received from the server
    let intervalMs = speedFromUrl() * 1000;
    let nextRevealAt = 0;
    let epoch = null;
    let cancelled = false;
    let pollTimer = null;
    let revealTimer = null;
    let snapshotTimer = null;
    let raf = null;
    let lastFrame = performance.now();

    const rand = (a, b) => a + Math.random() * (b - a);

    const addPiece = (turn, x, y, opts) => {
      if (spawned.has(turn.id)) return null;
      try {
        const body = makeBody(turn, x, y, opts);
        pieces.set(turn.id, body);
        spawned.add(turn.id);
        Composite.add(world, body);
        return body;
      } catch (err) {
        console.warn("could not build body for turn", turn.id, err);
        spawned.add(turn.id);
        return null;
      }
    };

    const drop = (turn) => {
      const w = turn.item.w * CELL;
      const h = turn.item.h * CELL;
      const margin = Math.min(STAGE_WIDTH / 2 - 10, w / 2 + 24);
      const x = rand(margin, STAGE_WIDTH - margin);
      const y = cameraY - h - 40;
      const body = addPiece(turn, x, y, { angle: rand(-0.4, 0.4) });
      if (body) Body.setAngularVelocity(body, rand(-0.04, 0.04));
    };

    const isSettled = (body) =>
      body.isStatic ||
      body.isSleeping ||
      (body.speed < SETTLED_SPEED && performance.now() - body.plugin.bornAt > SETTLE_AGE_MS);

    const pileTop = () => {
      let top = STAGE_HEIGHT;
      for (const body of pieces.values()) {
        if (isSettled(body) && body.bounds.min.y < top) top = body.bounds.min.y;
      }
      return top;
    };

    // --- reveal cadence ------------------------------------------------------
    let captionText = ""; // caption (pre-wrapped) of the last piece dropped
    let upcoming = null; // { turn, text }: the next piece's caption, wrapped ahead of time
    let startItem = null; // piece whose caption to show at startup, once the font is in
    const wrapNote = (item) => {
      const note = item?.note || "";
      return ghostRef.current ? wrapToLines(ghostRef.current, note) : note;
    };
    const upcomingCaption = () => {
      if (shown >= turns.length) return null;
      const turn = turns[shown];
      if (upcoming?.turn !== turn) upcoming = { turn, text: wrapNote(turn.item) };
      return upcoming.text;
    };
    const showCaption = (turn) => {
      captionText = upcoming?.turn === turn ? upcoming.text : wrapNote(turn.item);
      upcoming = null;
      startItem = null;
    };

    const setBackground = (item) => {
      if (item?.background) targetBg = hexToRgb(item.background);
    };

    // Demo mode: keep the queue topped up with the saved items, reshuffled on
    // every pass, never starting a pass with the item that ended the last one.
    let demoItems = [];
    let demoLast = null;
    const refillDemo = () => {
      if (turns.length - shown > 1 || demoItems.length === 0) return;
      const batch = demoItems.slice();
      for (let i = batch.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [batch[i], batch[j]] = [batch[j], batch[i]];
      }
      const end = batch.length - 1;
      if (end > 0 && batch[0] === demoLast) [batch[0], batch[end]] = [batch[end], batch[0]];
      demoLast = batch[end];
      for (const item of batch) turns.push({ id: ++lastKnownId, item });
    };

    const reveal = () => {
      nextRevealAt = Date.now() + intervalMs;
      if (!visible()) return;
      if (DEMO) refillDemo();
      if (shown >= turns.length) return;
      const turn = turns[shown++];
      drop(turn);
      showCaption(turn);
      setBackground(turn.item);
      setFavicon(turn.item);
      compactTurns();
    };

    // Forget revealed turns so the queue doesn't grow for as long as the page runs.
    const compactTurns = () => {
      if (shown > REVEALED_KEEP) {
        turns.splice(0, shown);
        shown = 0;
      }
    };

    const visible = () => document.visibilityState === "visible";

    const pollOnce = async () => {
      if (!visible()) return; // a hidden tab neither fetches nor keeps the server generating
      try {
        const res = await fetch(api(`/api/turns?after=${lastKnownId}&active=1`), {
          signal: timeoutSignal(FETCH_TIMEOUT_MS),
        });
        if (res.status === 401) {
          setNoKey(true);
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (epoch && data.epoch && data.epoch !== epoch) {
          // Server data was reset under us; start over cleanly.
          window.location.reload();
          return;
        }
        for (const t of data.turns) {
          if (t.id > lastKnownId) {
            turns.push(t);
            lastKnownId = t.id;
          }
        }
      } catch (err) {
        console.warn("poll failed", err);
      }
    };
    // One poll at a time: a slow response is shared rather than stacked.
    let pollInFlight = null;
    const poll = () => {
      if (!pollInFlight) {
        pollInFlight = pollOnce().finally(() => {
          pollInFlight = null;
        });
      }
      return pollInFlight;
    };

    // --- persistence ---------------------------------------------------------
    const snapshotPayload = () => ({
      epoch,
      speed: intervalMs / 1000,
      types: TYPES,
      latestTurnId: Math.max(shown > 0 ? turns[shown - 1].id : 0, ...[...pieces.keys()]),
      cameraY,
      background: `#${targetBg.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`,
      // Positions only; the server rejoins each sprite's pixels by turnId.
      // Keeps the payload small enough for sendBeacon's 64KB limit.
      bodies: [...pieces.values()].map((b) => ({
        turnId: b.plugin.turnId,
        x: Math.round(b.position.x * 10) / 10,
        y: Math.round(b.position.y * 10) / 10,
        angle: Math.round(b.angle * 1000) / 1000,
        isStatic: b.isStatic,
      })),
    });

    let snapshotInFlight = false; // periodic saves skip a beat rather than stack up
    const saveSnapshot = (useBeacon = false) => {
      if (shown === 0 && pieces.size === 0) return;
      if (!useBeacon && snapshotInFlight) return;
      const json = JSON.stringify(snapshotPayload());
      if (useBeacon && navigator.sendBeacon) {
        navigator.sendBeacon(api("/api/snapshot"), new Blob([json], { type: "application/json" }));
      } else {
        snapshotInFlight = true;
        fetch(api("/api/snapshot"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: json,
          signal: timeoutSignal(FETCH_TIMEOUT_MS),
        })
          .then((res) => {
            if (!res.ok) console.warn("snapshot rejected", res.status);
          })
          .catch((err) => console.warn("snapshot failed", err))
          .finally(() => {
            snapshotInFlight = false;
          });
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (!DEMO) saveSnapshot(true);
        return;
      }
      if (DEMO) {
        nextRevealAt = Date.now() + intervalMs;
        lastFrame = performance.now();
        return;
      }
      // Coming back: skip anything that queued up while we were away, so the
      // display picks up live rather than replaying a backlog.
      poll().then(() => {
        shown = Math.max(shown, turns.length - DISPLAY_LAG);
        compactTurns();
        nextRevealAt = Date.now() + intervalMs;
        lastFrame = performance.now();
      });
    };

    // --- rendering ------------------------------------------------------------
    // Resting sprites are baked once into an offscreen "heap layer" that covers
    // the visible window plus a margin, so each frame draws that one image plus
    // whatever is still moving. Frames are skipped entirely when nothing changed.
    const layer = document.createElement("canvas");
    const layerCtx = layer.getContext("2d");
    let layerTop = 0; // world y at the top of the layer
    let layerPx = 0; // device pixels per world unit the layer was baked at
    let layerValid = false;
    const baked = new Map(); // body -> { x, y, angle } pose it was baked with

    // Debug readout (?debug=1): counters reset every second.
    const stats = { callbacks: 0, ticks: 0, draws: 0, rebuilds: 0, physics: 0, render: 0, worst: 0, since: 0 };
    let hud = null;
    if (DEBUG) {
      hud = document.createElement("pre");
      hud.style.cssText =
        "position:fixed;left:0;bottom:0;margin:0;padding:6px 8px;z-index:9;background:rgba(0,0,0,.8);color:#0f0;font:14px/1.3 monospace;white-space:pre";
      document.body.appendChild(hud);
    }
    const renderer = DEBUG ? gpuRenderer() : "";
    const updateHud = (now) => {
      const secs = (now - stats.since) / 1000;
      if (secs < 1) return;
      let awakeCount = 0;
      for (const body of pieces.values()) if (!body.isStatic && !body.isSleeping) awakeCount++;
      const per = (ms) => (stats.ticks ? (ms / stats.ticks).toFixed(1) : "0.0");
      hud.textContent = [
        `raf ${(stats.callbacks / secs).toFixed(0)}/s  ticks ${(stats.ticks / secs).toFixed(0)}/s  draws ${(stats.draws / secs).toFixed(0)}/s`,
        `physics ${per(stats.physics)}ms  render ${per(stats.render)}ms  worst tick ${stats.worst.toFixed(0)}ms`,
        `bodies ${pieces.size} (${awakeCount} awake)  layer rebuilds ${stats.rebuilds}`,
        `canvas ${canvas.width}x${canvas.height}  window ${window.innerWidth}x${window.innerHeight}  dpr ${window.devicePixelRatio}`,
        `mem ${performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) + "MB js" : "n/a"}  cores ${navigator.hardwareConcurrency}`,
        renderer,
      ].join("\n");
      Object.assign(stats, { callbacks: 0, ticks: 0, draws: 0, rebuilds: 0, physics: 0, render: 0, worst: 0, since: now });
    };

    const atRest = (body) => body.isStatic || body.isSleeping;
    const poseChanged = (body, pose) =>
      Math.abs(body.position.x - pose.x) > 0.25 ||
      Math.abs(body.position.y - pose.y) > 0.25 ||
      Math.abs(body.angle - pose.angle) > 0.005;

    const bakeBody = (body) => {
      drawBody(layerCtx, body, layerPx);
      baked.set(body, { x: body.position.x, y: body.position.y, angle: body.angle });
    };

    const rebuildLayer = (px) => {
      stats.rebuilds++;
      layerPx = px;
      layerTop = cameraY - LAYER_MARGIN;
      const h = STAGE_HEIGHT + LAYER_MARGIN * 2;
      const bw = Math.round(STAGE_WIDTH * px);
      const bh = Math.round(h * px);
      if (layer.width !== bw || layer.height !== bh) {
        layer.width = bw;
        layer.height = bh;
      } else {
        layerCtx.setTransform(1, 0, 0, 1, 0, 0);
        layerCtx.clearRect(0, 0, bw, bh);
      }
      layerCtx.imageSmoothingEnabled = false;
      layerCtx.setTransform(px, 0, 0, px, 0, -Math.round(layerTop * px));
      baked.clear();
      for (const body of pieces.values()) {
        if (atRest(body) && body.bounds.max.y >= layerTop && body.bounds.min.y <= layerTop + h) bakeBody(body);
      }
      layerValid = true;
    };

    let lastDrawCamDev = null; // camera offset in device px at the last draw
    let lastDrawBg = [-1, -1, -1];
    let lastDrawW = 0;
    let lastDrawH = 0;

    const render = () => {
      const px = stageScale * (window.devicePixelRatio || 1);
      const bw = Math.round(STAGE_WIDTH * px);
      const bh = Math.round(STAGE_HEIGHT * px);
      const camDev = Math.round(cameraY * px);

      // Keep the baked layer in step with the world.
      if (!layerValid || px !== layerPx || cameraY < layerTop + 64 || cameraY + STAGE_HEIGHT > layerTop + STAGE_HEIGHT + LAYER_MARGIN * 2 - 64) {
        rebuildLayer(px);
      }
      let layerChanged = false;
      for (const body of pieces.values()) {
        const pose = baked.get(body);
        if (pose) {
          if (!body.isStatic && !body.isSleeping && poseChanged(body, pose)) {
            // A resting piece got knocked: rebuild so it is drawn live again.
            rebuildLayer(px);
            layerChanged = true;
            break;
          }
        } else if (atRest(body) && body.bounds.max.y >= layerTop) {
          layerCtx.setTransform(px, 0, 0, px, 0, -Math.round(layerTop * px));
          bakeBody(body);
          layerChanged = true;
        }
      }

      // Anything still moving gets drawn live.
      const bottom = cameraY + STAGE_HEIGHT;
      const live = [];
      for (const body of pieces.values()) {
        if (baked.has(body)) continue;
        if (body.bounds.max.y < cameraY - 50 || body.bounds.min.y > bottom + 50) continue;
        live.push(body);
      }

      const bgRounded = bg.map(Math.round);
      const bgChanged = bgRounded.some((c, i) => c !== lastDrawBg[i]);
      const needsDraw =
        layerChanged ||
        live.length > 0 ||
        camDev !== lastDrawCamDev ||
        bgChanged ||
        bw !== lastDrawW ||
        bh !== lastDrawH;
      if (!needsDraw) return;
      stats.draws++;

      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = `rgb(${bgRounded.join(",")})`;
      ctx.fillRect(0, 0, bw, bh);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(layer, 0, Math.round(layerTop * px) - camDev);
      ctx.setTransform(px, 0, 0, px, 0, -camDev);
      for (const body of live) drawBody(ctx, body, px);

      lastDrawCamDev = camDev;
      lastDrawBg = bgRounded;
      lastDrawW = bw;
      lastDrawH = bh;
    };

    // --- frame loop ----------------------------------------------------------
    let lastTick = 0;
    const frame = (now) => {
      raf = requestAnimationFrame(frame);
      stats.callbacks++;
      if (now - lastTick < FRAME_MS - 1) return; // 30fps cap
      const dt = Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      lastTick = now;

      // Two 60Hz physics substeps keep the simulation identical to before.
      // Once every piece is asleep or frozen nothing can move until the next
      // drop, so the engine is not stepped at all.
      const t0 = performance.now();
      let awake = false;
      for (const body of pieces.values()) {
        if (!body.isStatic && !body.isSleeping) {
          awake = true;
          break;
        }
      }
      if (awake) {
        Engine.update(engine, 1000 / 60);
        Engine.update(engine, 1000 / 60);
      }

      // Background eases toward the latest item's color.
      const k = 1 - Math.exp(-BG_FADE_RATE * dt);
      bg = bg.map((c, i) => c + (targetBg[i] - c) * k);

      // The camera holds still while the heap is low. Once the heap's top gets
      // within CAMERA_START_ZONE px of the middle the drift ramps up from zero
      // to the normal crawl, reaching full speed as the top hits the middle.
      const top = pileTop();
      const topOnScreen = top - cameraY; // 0 = screen top, STAGE_HEIGHT = floor
      const rise = Math.min(1, Math.max(0, (PILE_TOP_SCREEN_Y + CAMERA_START_ZONE - topOnScreen) / CAMERA_START_ZONE));
      const minSpeed = CAMERA_MIN_SPEED * rise;
      const target = top - PILE_TOP_SCREEN_Y;
      const gap = Math.max(0, cameraY - target);
      const speed = Math.max(minSpeed, Math.min(CAMERA_MAX_SPEED, gap * CAMERA_GAIN));
      cameraY -= speed * dt;
      followWalls();

      // Freeze resting bodies that have scrolled off the bottom; drop ones far below.
      const bottom = cameraY + STAGE_HEIGHT;
      for (const [id, body] of pieces) {
        if (body.bounds.min.y > bottom + REMOVE_BELOW) {
          Composite.remove(world, body);
          pieces.delete(id);
          baked.delete(body);
          spawned.delete(id);
          body.plugin.sprite = null; // release the bitmap
        } else if (!body.isStatic && body.bounds.min.y > bottom + FREEZE_BELOW && isSettled(body)) {
          Body.setStatic(body, true);
        }
      }

      const t1 = performance.now();
      render();
      if (hud) {
        const t2 = performance.now();
        stats.ticks++;
        stats.physics += t1 - t0;
        stats.render += t2 - t1;
        stats.worst = Math.max(stats.worst, t2 - t0);
        updateHud(now);
      }

      // Countdown to the next drop, as a clock: 4:59, 4:58 ... 0:00.
      const remaining = Math.max(0, nextRevealAt - Date.now());
      const label = countdownRef.current;
      if (label) {
        const hasNext = shown < turns.length;
        const clock = formatClock(Math.ceil(remaining / 1000));
        if (label.textContent !== clock) {
          const cells = [...clock];
          label.replaceChildren(
            ...cells.map((c) => {
              const span = document.createElement("span");
              span.textContent = c;
              if (c === ":") span.className = "colon";
              return span;
            }),
          );
          // Keep the caption's first line clear of the clock, however many cells it has.
          const width = cells.reduce((w, c) => w + (c === ":" ? COLON_CELL_EM : DIGIT_CELL_EM), 0) * COUNT_SIZE;
          document.documentElement.style.setProperty("--count-clear", `${width + COUNT_GAP}px`);
        }
        label.style.opacity = hasNext ? "1" : "0.4";
      }
      const caption = captionRef.current;
      if (caption) {
        // Wrap the startup caption only once the font has loaded and the clock
        // has set its width, so its line breaks match the real caption box.
        if (startItem && document.fonts.status === "loaded") {
          captionText = wrapNote(startItem);
          startItem = null;
        }
        // With nothing queued there's no drop coming, so the current caption just stays.
        const nextText = upcomingCaption();
        const next = nextText === null ? captionText : swapCaption(captionText, nextText, remaining, intervalMs);
        if (caption.textContent !== next) caption.textContent = next;
      }
    };

    // --- startup -------------------------------------------------------------
    const init = async () => {
      try {
        if (DEMO) {
          // Loaded on demand so the saved art stays out of the main bundle.
          const demo = (await import("./demo.json")).default;
          if (cancelled) return;
          demoItems = demo.items;
          // Start from the saved heap: the same pieces in the same places
          // every time, already filling the screen up to the heap line.
          for (const p of demo.pile || []) {
            if (demo.items[p.item]) addPiece({ id: ++lastKnownId, item: demo.items[p.item] }, p.x, p.y, { angle: p.angle });
          }
          reveal(); // the first new thing drops right away
          bg = targetBg.slice();
          revealTimer = setInterval(reveal, intervalMs);
          document.addEventListener("visibilitychange", onVisibility);
          lastFrame = performance.now();
          raf = requestAnimationFrame(frame);
          return;
        }
        // Tell the server our drop speed so it generates at the same pace.
        const res = await fetch(
          api(`/api/state?speed=${intervalMs / 1000}&types=${encodeURIComponent(TYPES)}&active=${visible() ? 1 : 0}`),
          { signal: timeoutSignal(STATE_TIMEOUT_MS) },
        );
        if (res.status === 401) {
          setNoKey(true);
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const state = await res.json();
        if (cancelled) return;
        epoch = state.epoch;

        // Restore the saved heap.
        if (state.snapshot) {
          cameraY = Math.min(0, Number(state.snapshot.cameraY) || 0);
          followWalls(); // before any restored body can move
          for (const b of state.snapshot.bodies) {
            addPiece({ id: b.turnId, item: b.item }, b.x, b.y, { angle: b.angle, isStatic: !!b.isStatic });
          }
        }

        // Turns generated since the snapshot: drop all but the last DISPLAY_LAG now.
        turns.push(...state.turns);
        lastKnownId = Math.max(
          state.snapshot?.latestTurnId || 0,
          ...state.turns.map((t) => t.id),
          ...(state.snapshot?.bodies || []).map((b) => b.turnId),
        );
        const catchUpTo = Math.max(0, turns.length - DISPLAY_LAG);
        const catchUpFrom = Math.max(0, catchUpTo - MAX_CATCHUP);
        for (let i = catchUpFrom; i < catchUpTo; i++) {
          const turn = turns[i];
          const h = turn.item.h * CELL;
          const w = turn.item.w * CELL;
          const margin = Math.min(STAGE_WIDTH / 2 - 10, w / 2 + 24);
          addPiece(turn, rand(margin, STAGE_WIDTH - margin), cameraY - h - 40 - (i - catchUpFrom) * 160, {
            angle: rand(-0.4, 0.4),
          });
        }
        shown = catchUpTo;
        if (shown > 0) {
          setBackground(turns[shown - 1].item);
          setFavicon(turns[shown - 1].item);
          startItem = turns[shown - 1].item;
          bg = targetBg.slice();
        } else if (state.snapshot?.bodies?.length) {
          const last = state.snapshot.bodies.reduce((a, b) => (b.turnId > a.turnId ? b : a));
          if (last.item) setFavicon(last.item);
          startItem = last.item;
        } else if (state.snapshot?.background) {
          targetBg = hexToRgb(state.snapshot.background);
          bg = targetBg.slice();
        }

        nextRevealAt = Date.now() + intervalMs;
        pollTimer = setInterval(poll, POLL_MS);
        revealTimer = setInterval(reveal, intervalMs);
        snapshotTimer = setInterval(() => saveSnapshot(false), SNAPSHOT_MS);
        document.addEventListener("visibilitychange", onVisibility);
        window.addEventListener("pagehide", () => saveSnapshot(true));
        lastFrame = performance.now();
        raf = requestAnimationFrame(frame);
      } catch (err) {
        console.error("init failed", err);
        if (!cancelled) setTimeout(init, 3_000);
      }
    };

    init();
    return () => {
      cancelled = true;
      clearInterval(pollTimer);
      clearInterval(revealTimer);
      clearInterval(snapshotTimer);
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", onVisibility);
      Engine.clear(engine);
      hud?.remove();
    };
  }, []);

  if (noKey) {
    return (
      <Viewport>
        <Stage>
          <NoKey>No key set</NoKey>
        </Stage>
      </Viewport>
    );
  }

  return (
    <Viewport>
      <Stage>
        <Pixels ref={canvasRef} width={STAGE_WIDTH} height={STAGE_HEIGHT} />
        <Countdown ref={countdownRef} />
        <CaptionGhost ref={ghostRef} aria-hidden="true" />
        <Caption ref={captionRef} />
      </Stage>
    </Viewport>
  );
}

export default App;
