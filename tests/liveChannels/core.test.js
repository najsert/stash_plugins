// Tests for core.js. They need only Node: node --test core.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

process.env.TZ = "Europe/Stockholm"; // Has daylight saving time.
global.window = {};
eval(fs.readFileSync(path.join(__dirname, "../../plugins/liveChannels/core.js"), "utf8"));
const { broadcastDay, programmeAt, programmesBetween, guideCells, pickStreams, savedFilterToSceneFilter } = window.LiveChannelsCore;

const at = (...args) => new Date(...args).getTime();
const NOON = at(2027, 0, 10, 12);
const library = (n, duration = (i) => 600 + i * 37) =>
  Array.from({ length: n }, (_, i) => ({ id: String(i + 1), duration: duration(i) }));

function walk(scenes, channel, from, until) {
  const out = [];
  for (let t = from; t < until; ) {
    const p = programmeAt(scenes, channel, t);
    assert.ok(p.start <= t && t < p.end, "covers the time asked for");
    if (out.length) assert.equal(p.start, t, "no gap or overlap");
    out.push(p);
    t = p.end;
  }
  return out;
}

test("the broadcast day starts at 05:00 local time", () => {
  assert.equal(broadcastDay(at(2027, 0, 10, 4, 59)).start, at(2027, 0, 9, 5));
  assert.equal(broadcastDay(at(2027, 0, 10, 5)).start, at(2027, 0, 10, 5));
  assert.equal(broadcastDay(at(2027, 0, 1, 2)).key, "2026-12-31");
  const spring = broadcastDay(at(2027, 2, 27, 12)); // The clocks change that night.
  assert.equal(spring.end - spring.start, 23 * 3600e3);
});

test("the schedule runs without gaps, across days and a clock change", () => {
  walk(library(7), "a", at(2027, 2, 26, 12), at(2027, 2, 30, 12));
  walk(library(500), "a", at(2027, 0, 1, 12), at(2027, 0, 3, 12));
});

test("the order of the list doesn't matter", () => {
  const scenes = library(50);
  assert.deepEqual(programmeAt(scenes, "a", NOON), programmeAt([...scenes].reverse(), "a", NOON));
});

test("every scene plays once before any repeats, and never twice in a row", () => {
  for (const n of [2, 3, 4, 10]) {
    const scenes = library(n, () => 60);
    for (let d = 1; d < 15; d++) {
      const start = at(2027, 0, d, 5);
      const shown = walk(scenes, "a", start, at(2027, 0, d + 1, 5)).map((p) => p.id);
      assert.deepEqual(new Set(shown.slice(0, n)).size, n);
      shown.forEach((id, i) => assert.ok(i === 0 || id !== shown[i - 1], `n=${n}, day ${d}, slot ${i}`));
    }
  }
});

test("channels and days differ", () => {
  const scenes = library(100);
  const order = (ch, d) => walk(scenes, ch, at(2027, 0, d, 5), at(2027, 0, d, 20)).map((p) => p.id).join();
  assert.notEqual(order("a", 10), order("b", 10));
  assert.notEqual(order("a", 10), order("a", 11));
});

test("adding a scene keeps the order of the others", () => {
  const before = walk(library(20), "a", at(2027, 0, 10, 5), at(2027, 0, 10, 8)).map((p) => p.id);
  const after = walk(library(21), "a", at(2027, 0, 10, 5), at(2027, 0, 10, 8)).map((p) => p.id);
  assert.deepEqual(after.filter((id) => id !== "21"), before.slice(0, after.filter((id) => id !== "21").length));
});

test("one scene repeats, and no scenes gives nothing", () => {
  walk(library(1, () => 7.13), "a", at(2027, 0, 10, 5), at(2027, 0, 10, 6));
  assert.equal(programmeAt([], "a", NOON), null);
});

test("the guide lists exactly what the player shows", () => {
  const cases = [library(7), library(300), library(2, () => 33.367), library(3, (i) => 0.1 + i * 0.7)];
  for (const scenes of cases) {
    const from = at(2027, 0, 10, 4, 55);
    const to = at(2027, 0, 10, 5, 20); // Across the start of a new day.
    assert.deepEqual(programmesBetween(scenes, "a", from, to), walk(scenes, "a", from, to));
  }
  assert.deepEqual(programmesBetween([], "a", NOON, NOON + 1), []);
});

test("short scenes in a row share a guide cell, up to the half hour", () => {
  const min = 60000;
  const p = (id, start, end) => ({ id, start: start * min, end: end * min });
  const cells = guideCells(
    [p("a", 0, 20), p("b", 20, 22), p("c", 22, 29), p("d", 29, 31), p("e", 31, 33), p("f", 33, 60), p("g", 60, 61)],
    8 * min,
    30 * min,
  );
  assert.deepEqual(cells.map((c) => c.ids.join("")), ["a", "bcd", "e", "f", "g"]);
  assert.deepEqual([cells[1].start, cells[1].end], [20 * min, 31 * min]);
});

test("a large library is fast", () => {
  const scenes = library(50000);
  const t = Date.now();
  programmeAt(scenes, "a", NOON);
  assert.ok(Date.now() - t < 2000);
});

test("an unknown criterion is refused, not ignored", () => {
  assert.throws(() => savedFilterToSceneFilter({ new_thing: { value: 1 } }), /new_thing/);
  assert.throws(() => savedFilterToSceneFilter({ constructor: { value: 1 } }), /constructor/);
  assert.deepEqual(savedFilterToSceneFilter(null), {});
});

test("streams: direct first, then at most full HD, and HLS only for Safari", () => {
  const u = "http://stash/prefix/scene/7/stream";
  const streams = ["", ".mkv", ".mp4?resolution=ORIGINAL", ".mp4?resolution=FOUR_K", ".mp4?resolution=FULL_HD"]
    .concat([".webm?resolution=ORIGINAL", ".m3u8?resolution=ORIGINAL", ".mpd?resolution=ORIGINAL"])
    .map((s) => ({ url: u + s }));
  const urls = (safari, list = streams) => pickStreams(list, safari).map((s) => s.url.slice(u.length));
  assert.deepEqual(urls(false), ["", ".mkv", ".mp4?resolution=FULL_HD", ".webm?resolution=ORIGINAL"]);
  assert.deepEqual(urls(true), ["", ".m3u8?resolution=ORIGINAL"]);
  assert.deepEqual(urls(false, streams.slice(2, 3)), [".mp4?resolution=ORIGINAL"]);
  assert.deepEqual(urls(false, []), []);
});
