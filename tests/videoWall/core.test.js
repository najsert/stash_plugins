// Tests for core.js. They need only Node: node --test core.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

global.window = {};
eval(fs.readFileSync(path.join(__dirname, "../../plugins/videoWall/core.js"), "utf8"));
const { createPicker, startAt, pickTurn, arrange, pickStreams } = window.VideoWallCore;

const scenes = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i), duration: 1000 }));

test("shows every scene before one returns", () => {
  const picker = createPicker(scenes(20));
  for (let round = 0; round < 3; round++) {
    const ids = Array.from({ length: 20 }, () => picker.next().id);
    assert.equal(new Set(ids).size, 20);
  }
});

test("doesn't pick a scene that's on the wall", () => {
  const picker = createPicker(scenes(5));
  const wall = [null, null, null, null];
  for (let i = 0; i < 200; i++) {
    const others = new Set(wall.filter((_, n) => n !== i % 4));
    const { id } = picker.next(others, wall[i % 4]);
    assert.ok(!others.has(id) && id !== wall[i % 4]);
    wall[i % 4] = id;
  }
});

test("with just enough scenes, the one that left returns", () => {
  const picker = createPicker(scenes(4));
  for (let i = 0; i < 20; i++) assert.equal(picker.next(new Set(["0", "1", "2"]), "3").id, "3");
});

test("repeats a scene only when there are too few", () => {
  const picker = createPicker(scenes(1));
  assert.equal(picker.next(new Set(["0"])).id, "0");
  picker.drop("0");
  assert.equal(picker.next(), null);
  assert.equal(createPicker([]).next(), null);
});

test("a dropped scene doesn't return", () => {
  const picker = createPicker(scenes(3));
  picker.next();
  picker.drop("1");
  for (let i = 0; i < 20; i++) assert.notEqual(picker.next().id, "1");
});

test("starts past the intro, with time left", () => {
  assert.equal(startAt(3600, () => 0), 360);
  assert.ok(Math.abs(startAt(3600, () => 1) - 3060) < 0.001);
  assert.equal(startAt(600, () => 1), 420);
  assert.equal(startAt(60, () => 1), 0);
});

test("the turn goes to one that has waited, not the newest", () => {
  const waiting = [
    { index: 0, since: 30 },
    { index: 2, since: 10 },
    { index: 3, since: 20 },
  ];
  assert.equal(pickTurn(waiting, () => 0), 2);
  assert.equal(pickTurn(waiting, () => 0.99), 3);
  assert.equal(pickTurn(waiting.slice(0, 1), () => 0.99), 0);
  assert.equal(pickTurn([]), -1);
});

test("the second window's pictures are as large as they fit", () => {
  assert.deepEqual(arrange(1, 1920, 1080), [{ x: 0, y: 0, width: 1920, height: 1080 }]);
  assert.deepEqual(arrange(3, 1920, 1080), [
    { x: 0, y: 0, width: 960, height: 540 },
    { x: 960, y: 0, width: 960, height: 540 },
    { x: 480, y: 540, width: 960, height: 540 },
  ]);
  const upright = arrange(3, 1080, 1920); // In one column
  assert.deepEqual(upright.map((b) => b.width), [1080, 1080, 1080]);
  assert.ok(upright[2].y + upright[2].height <= 1920);
});

test("plays directly first, then transcodes at up to 720p", () => {
  const url = (x) => ({ url: `http://stash/scene/1/${x}` });
  const streams = ["stream", "stream.mp4", "stream.mp4?resolution=STANDARD_HD", "stream.m3u8", "stream.webm"].map(url);
  const names = (safari) => pickStreams(streams, safari).map((s) => [s.url.split("/").pop(), s.seekable, s.live]);
  assert.deepEqual(names(false), [
    ["stream", true, false],
    ["stream.mp4?resolution=STANDARD_HD", false, true],
    ["stream.webm", false, true],
  ]);
  assert.deepEqual(names(true), [
    ["stream", true, false],
    ["stream.m3u8", true, true],
  ]);
});
