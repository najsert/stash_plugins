// Tests for core.js. They need only Node: node --test core.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

global.window = {};
eval(fs.readFileSync(path.join(__dirname, "../../plugins/mixtape/core.js"), "utf8"));
const { buildClips, makeMix, length, expectedLength, pickStreams } = window.MixtapeCore;

let nextId = 1;
const marker = (scene, seconds, end_seconds = null, duration = 1000) => ({
  id: String(nextId++),
  seconds,
  end_seconds,
  scene: { id: scene, files: duration === null ? [] : [{ duration }] },
});
const times = (clips) => clips.map((c) => [c.start, c.end]);
// The same numbers on every run
function seeded(seed) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
}

test("a clip ends at the marker's end, the longest clip or the scene's end", () => {
  const clips = buildClips(
    [[marker("a", 10), marker("b", 10, 20), marker("c", 10, 500), marker("d", 90, null, 100), marker("e", 10, 10)]],
    30,
  );
  assert.deepEqual(times(clips), [[10, 40], [10, 20], [10, 40], [90, 100], [10, 40]]);
});

test("leaves out markers with nothing to show", () => {
  const clips = buildClips([[marker("a", 10, 11), marker("b", 99, null, 100), marker("c", 0, null, null)]], 30);
  assert.deepEqual(clips, []);
});

test("clips from one scene never overlap", () => {
  const clips = buildClips([[marker("a", 50), marker("a", 10), marker("a", 25), marker("a", 11)]], 30);
  assert.deepEqual(times(clips), [[10, 25], [25, 50], [50, 80]]);
});

test("a marker found through two tags is one clip that counts for both", () => {
  const shared = marker("a", 10);
  const clips = buildClips([[shared, marker("b", 10)], [shared]], 30);
  assert.equal(clips.length, 2);
  assert.deepEqual(clips[0].tags, [0, 1]);
});

test("the mix is exactly as long as asked when there's enough", () => {
  const markers = Array.from({ length: 200 }, (_, i) => marker("s" + (i % 20), i * 40, null, 9000));
  for (let seed = 1; seed < 20; seed++) {
    const mix = makeMix(buildClips([markers], 30), 610, { random: seeded(seed) });
    assert.ok(Math.abs(length(mix) - 610) < 3, String(length(mix)));
    let from = 0;
    for (const [i, c] of mix.entries()) {
      assert.equal(c.from, from);
      from += c.end - c.start;
      if (i) assert.notEqual(c.sceneId, mix[i - 1].sceneId);
    }
    assert.equal(new Set(mix.map((c) => c.id)).size, mix.length);
    assert.equal(new Set(mix.slice(0, 20).map((c) => c.sceneId)).size, 20); // Every scene before one returns
  }
});

test("uses everything when there isn't enough", () => {
  const clips = buildClips([[marker("a", 10), marker("a", 100), marker("b", 10)]], 30);
  assert.equal(makeMix(clips, 3600).length, 3);
  assert.deepEqual(makeMix([], 3600), []);
});

test("a rare tag gets as much time as a common one", () => {
  const many = Array.from({ length: 300 }, (_, i) => marker("m" + i, 10));
  const few = Array.from({ length: 10 }, (_, i) => marker("f" + i, 10));
  const mix = makeMix(buildClips([many, few], 30), 600);
  assert.equal(mix.filter((c) => c.tags.includes(1)).length, 10);
});

test("a new mix uses other clips while there are any", () => {
  const clips = buildClips([Array.from({ length: 40 }, (_, i) => marker("s" + i, 10))], 30);
  const first = makeMix(clips, 600);
  const seen = new Set(first.map((c) => c.id));
  assert.ok(makeMix(clips, 600, { recent: seen }).every((c) => !seen.has(c.id)));
  assert.equal(makeMix(clips, 1200, { recent: seen }).length, 40);
});

test("random lengths stay in the range, start at the marker and never pass its end", () => {
  const markers = Array.from({ length: 400 }, (_, i) => marker("s" + i, 10, i % 4 ? null : 22));
  const clips = buildClips([markers], 60);
  const mix = makeMix(clips, 3600, { minLength: 20, maxLength: 60, random: seeded(7) });
  assert.ok(Math.abs(length(mix) - 3600) < 3);
  const lengths = mix.slice(0, -1).map((c) => c.end - c.start); // The last one is cut to fit
  assert.ok(mix.every((c) => c.start === 10));
  assert.ok(lengths.every((l) => l >= 12 && l <= 60));
  assert.ok(Math.min(...lengths.filter((l) => l > 12)) < 25 && Math.max(...lengths) > 55);
  const short = new Set(markers.filter((m) => m.end_seconds).map((m) => m.id));
  assert.ok(mix.slice(0, -1).every((c) => (short.has(c.id) ? c.end <= 22 : c.end >= 30)));
});

test("random starts stay in the range, and move back to keep the length", () => {
  const ends = [null, 400, 50, 20]; // Long, long, too short for the latest start, too short for the length
  const markers = Array.from({ length: 400 }, (_, i) => marker("s" + i, 10, ends[i % 4]));
  const kind = new Map(markers.map((m, i) => [m.id, i % 4]));
  const mix = makeMix(buildClips([markers], 30 + 60), 1e6, {
    minLength: 30,
    maxLength: 30,
    minStart: 5,
    maxStart: 60,
    random: seeded(5),
  });
  assert.equal(mix.length, 400);
  const starts = [[], [], [], []];
  for (const c of mix) {
    starts[kind.get(c.id)].push(c.start - 10);
    assert.ok(Math.abs(c.end - c.start - (kind.get(c.id) === 3 ? 10 : 30)) < 1e-6);
  }
  for (const long of [starts[0], starts[1]]) {
    assert.ok(Math.min(...long) >= 5 && Math.min(...long) < 10);
    assert.ok(Math.max(...long) <= 60 && Math.max(...long) > 55);
  }
  assert.ok(starts[2].every((s) => s >= 5 && s <= 10));
  assert.ok(starts[3].every((s) => s === 0));
});

test("random starts don't make clips overlap", () => {
  const markers = Array.from({ length: 50 }, (_, i) => marker("a", i * 17, i % 2 ? null : i * 17 + 100, 2000));
  const mix = makeMix(buildClips([markers], 90), 1e6, { minLength: 10, maxLength: 30, maxStart: 60, random: seeded(9) });
  mix.sort((a, b) => a.start - b.start);
  assert.ok(mix.every((c, i) => !i || c.start >= mix[i - 1].end));
});

test("the same shortest and longest give a fixed length", () => {
  const clips = buildClips([[marker("a", 10), marker("b", 10)]], 30);
  assert.equal(length(makeMix(clips, 600, { minLength: 30, maxLength: 30 })), 60);
  assert.equal(expectedLength(clips, 30, 30), 60);
});

test("the expected length matches what mixes come to", () => {
  const markers = [5, 15, 25, 50, 90].map((s, i) => marker("s" + i, 10, 10 + s));
  const clips = buildClips([markers], 60);
  const options = { minLength: 10, maxLength: 60, random: seeded(3) };
  let sum = 0;
  for (let i = 0; i < 5000; i++) sum += length(makeMix(clips, 3600, options));
  assert.ok(Math.abs(sum / 5000 - expectedLength(clips, 10, 60)) < 1);
});

test("a large library is quick", () => {
  const markers = Array.from({ length: 10000 }, (_, i) => marker("s" + (i % 1500), (i / 1500) * 60, null, 9000));
  const began = Date.now();
  makeMix(buildClips([markers], 10), 5400);
  assert.ok(Date.now() - began < 3000, `${Date.now() - began} ms`);
});

test("plays directly first, then transcodes at up to 1080p", () => {
  const url = (x) => ({ url: `http://stash/scene/1/${x}` });
  const streams = ["stream", "stream.mp4", "stream.mp4?resolution=FULL_HD", "stream.m3u8", "stream.webm"].map(url);
  const names = (safari) => pickStreams(streams, safari).map((s) => [s.url.split("/").pop(), s.seekable]);
  assert.deepEqual(names(false), [
    ["stream", true],
    ["stream.mp4?resolution=FULL_HD", false],
    ["stream.webm", false],
  ]);
  assert.deepEqual(names(true), [["stream", true], ["stream.m3u8", true]]);
});
