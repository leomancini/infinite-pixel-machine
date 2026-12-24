// Which drawings still make sense on a day other than the one they were drawn for.
//
// Every drawing is made for a moment: its caption gives the reason it belonged to that
// day (the holiday, the hour, the bloom, the news). Demo mode plays saved drawings on
// some other day, where "for Scrapple Day, sizzling past midnight" or "blooming tonight
// in Brooklyn" is simply wrong. This file is the one definition of what may be replayed:
// scripts/build-demo.mjs uses it to make src/demo.json, and the Quad OS port of the
// display plays that same file.
//
// A drawing is kept when all of this holds:
//
//   1. Its subject is timeless: a creature from the Classic of Mountains and Seas, or a
//      piece of history (the caption carries a year at least ten years before the day
//      it was drawn). Drawings of the hour, the sky, the weather, what is in bloom or
//      what is in the news are about the present and are left out whatever they say.
//   2. Its caption names no holiday or observance ("... Day", Thanksgiving, an
//      anniversary): that is a claim about the date.
//   3. Its caption has no word that points at the moment it was written: a clock time,
//      a part of the day, a weekday, a month, a recent year, "today", "now", "soon".
//
// Captions are never reworded, only cut: "on this day in 1989" becomes "in 1989", and a
// clause after the first comma that fails 2 or 3 is dropped when the rest still passes
// ("Glowing X-ray hand for Röntgen's 1895 discovery, up past midnight"). A caption that
// only passes by losing its first clause is not kept. Cutting cannot make a caption say
// something new, so no drawing ends up with a fact its author did not write.

// Captions about a prediction market (the machine's later prompt forbids these outright).
const MARKET = /\b(markets?|odds|chances|bets?|betting|trading|traders?|percent)\b|%/i;

// Sources whose whole reason is the present state of the world.
const PRESENT_SOURCES = {
  time: "hour",
  sky: "sky",
  weather: "weather",
  plants: "bloom",
  market: "news",
};

const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December";
const SEASONS = "spring|summer|autumn|fall|winter";

// Proper names that contain a time word without being about the time.
const NOT_TIME = [/\bNight of Broken Glass\b/g, /\bNight of the Long Knives\b/g, /\bLong March\b/g, /\bMarch on\b/g];

// Words that point at the moment of writing, by kind. Case matters only for the months.
const MOMENT = [
  ["clock", /\b\d{1,2}:\d{2}\b|\b\d{1,2}\s?[ap]\.?m\b\.?|\bo'clock\b/i],
  [
    "part of day",
    /\b(to|mid|over)?nights?\b|\bnight(fall|time)\b|\b(tonight's|morning|afternoon|evening|dawn|daybreak|dusk|sunrise|sunset|sundown|noon|midday|twilight|late-night|bedtime)\b|\b(small|wee) hours\b/i,
  ],
  ["weekday", /\b(mon|tues|wednes|thurs|fri|satur|sun)days?\b|\bweek(end|night|day)s?\b/i],
  ["month or season", new RegExp(`\\b(${MONTHS})\\b`)],
  ["month or season", new RegExp(`\\b(this|early|late|mid)[ -](${SEASONS})\\b|\\b(${SEASONS.replace("|fall", "")})'s\\b`, "i")],
  [
    "today, now, soon",
    /\b(today|tomorrow|yesterday)('s)?\b|\b(right )?now\b|\bsoon\b|\bat last\b|\bis here\b|\bthese days\b|\blately\b|\bcurrently\b|\bupcoming\b|\bthis (very )?(day|week|month|year|season|hour|minute|moment|holiday)\b|\b(last|final|next|past) (hours?|minutes?|week|month|year)\b|\bany (day|minute)\b|\ball year\b|\byear'?s?[ -]end\b|\bthe year ends\b/i,
  ],
];

// A named holiday or observance: "Scrapple Day", "Bear Day", "Christmas Eve", and the
// ones that do not end in such a word.
const HOLIDAY = new RegExp(
  "\\b[A-Z][\\w'’.-]*\\s+(Day|Eve|Week|Month|Festival)\\b" +
    "|\\b(Thanksgiving|Christmas|Xmas|Halloween|Hanukkah|Chanukah|Easter|Passover|Diwali|Kwanzaa|Ramadan|Eid|Solstice|Equinox|" +
    "Black Friday|Cyber Monday|New Year|Valentine|Mardi Gras|Festivus|Yule|Yuletide|Advent|Juneteenth|Oktoberfest)\\b" +
    "|\\b(holidays?|birthdays?|anniversar(y|ies))\\b",
);

const PAST_YEARS_AGO = 10; // a year counts as history when it is at least this far back
const yearsIn = (text) => [...text.matchAll(/(?<![\d$#])\b(1\d{3}|20\d{2})\b(?![\d%]|:\d)/g)].map((m) => Number(m[1]));

// What in a piece of caption ties it to its day: a list of kinds, empty when nothing does.
export function ties(text, drawnYear) {
  let t = text;
  for (const name of NOT_TIME) t = t.replace(name, "~");
  // A full historical date ("October 4, 1957") is history, not this month.
  t = t.replace(new RegExp(`\\b(${MONTHS})( \\d{1,2}(st|nd|rd|th)?)?,? (of )?(?=(1\\d{3}|20\\d{2})\\b)`, "g"), (m, _a, _b, _c, _d, y) =>
    Number(y) <= drawnYear - PAST_YEARS_AGO ? "" : m,
  );
  const found = new Set();
  for (const [kind, re] of MOMENT) if (re.test(t)) found.add(kind);
  if (yearsIn(t).some((y) => y > drawnYear - PAST_YEARS_AGO)) found.add("recent year");
  if (HOLIDAY.test(t)) found.add("holiday");
  return [...found];
}

// A caption cut off at the display's 90 characters ends mid-word: cut it back to the
// end of its last whole clause, or failing that its last whole word. (A whole caption of
// exactly 90 characters loses its last clause too: the two cannot be told apart.)
const NOTE_LIMIT = 90;
function untruncate(note) {
  if (note.length < NOTE_LIMIT) return note;
  const comma = note.lastIndexOf(", ");
  if (comma > 0 && note.slice(0, comma).split(" ").length >= 4) return note.slice(0, comma);
  return note.slice(0, note.lastIndexOf(" ")).replace(/[,;:\s]+$/, "");
}

// The verdict on one drawing.
//   item: a normalized drawing ({ source, name, note, ... }); drawnAt: when it was made.
// Returns { keep, note (the caption to show), kind ("creature" | "history" | null),
//   reasons (what ties it to its day: every kind found, most telling first), cut (whether
//   the caption was shortened to get here) }.
export function judge(item, drawnAt) {
  const drawnYear = new Date(drawnAt).getUTCFullYear();
  const original = String(item.note || "");
  const reasons = new Set();
  const out = (extra) => {
    for (const r of [].concat(extra || [])) reasons.add(r);
    // Everything else the caption says about its day, for the count of what was found.
    for (const r of ties(original, drawnYear)) reasons.add(r);
    return { keep: false, note: original, kind: null, reasons: [...reasons], cut: false };
  };

  if (PRESENT_SOURCES[item.source]) return out(PRESENT_SOURCES[item.source]);
  if (MARKET.test(original)) return out("news");

  let note = untruncate(original).replace(/,?\s+(?:on )?this day,?\s+(?:in\s+)?(\d{4})\b/gi, " in $1");
  const clauses = note.split(/,\s+/);
  const first = ties(clauses[0], drawnYear);
  if (first.length) return out(first);
  note = clauses.filter((c, i) => i === 0 || ties(c, drawnYear).length === 0).join(", ");
  note = note.replace(/[,;:\s]+$/, "");

  const creature = item.source === "creature" || /\bMountains and Seas\b/i.test(note);
  const history = yearsIn(note).some((y) => y <= drawnYear - PAST_YEARS_AGO);
  if (!creature && !history) {
    // Nothing timeless left to hold on to: a bloom, the news, or the mood of the hour.
    if (/\bbloom|\bblossom/i.test(original)) return out("bloom");
    return out(ties(original, drawnYear).length ? [] : "news");
  }
  if (note.split(" ").length < 3) return out();
  return { keep: true, note, kind: creature ? "creature" : "history", reasons: [], cut: note !== original };
}
