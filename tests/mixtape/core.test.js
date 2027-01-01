// Tests for core.js. They need only Node: node --test core.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

global.window = {};
eval(fs.readFileSync(path.join(__dirname, "../../plugins/mixtape/core.js"), "utf8"));
const { buildClips, makeMix, length, pickStreams } = window.MixtapeCore;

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
    const mix = makeMix(buildClips([markers], 30), 610, new Set(), seeded(seed));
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
  assert.ok(makeMix(clips, 600, seen).every((c) => !seen.has(c.id)));
  assert.equal(makeMix(clips, 1200, seen).length, 40);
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
