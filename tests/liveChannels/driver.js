const fs = require("fs"),
  { spawn, execSync } = require("child_process"),
  assert = require("assert");
const { chromium } = require("playwright-core");
const URL0 = "http://127.0.0.1:19999";
const PAGE = "/live-channels";

fs.writeFileSync(
  "/rig/config.yml",
  `host: 127.0.0.1
port: 19999
stash:
  - path: /rig/media
    excludevideo: false
    excludeimage: false
database: /rig/stash.sqlite
generated: /rig/generated
cache: /rig/cache
blobs_path: /rig/blobs
blobs_storage: FILESYSTEM
plugins_path: /rig/plugins
nobrowser: true
`,
);

// ---- helpers
async function gql(query, variables) {
  const r = await fetch(URL0 + "/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors) throw Error(JSON.stringify(j.errors));
  return j.data;
}
async function until(f, what, ms = 20000) {
  const t = Date.now();
  for (;;) {
    let v;
    try {
      v = await f();
    } catch {}
    if (v) return v;
    if (Date.now() - t > ms) throw Error("timeout: " + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ID = {}; // clip number -> scene ID
const X = {}; // IDs of the other objects
const ch = (id, type, ref, name = id) => ({ id, type, ref, label: name, name });
const setChannels = (list) =>
  gql("mutation($i:Map!){configurePlugin(plugin_id:\"liveChannels\",input:$i)}", {
    i: { channels: JSON.stringify(list) },
  });
const getChannels = async () =>
  JSON.parse((await gql("{configuration{plugins}}")).configuration.plugins.liveChannels?.channels || "[]");
const saveFilter = async (name, object_filter, find_filter = {}) =>
  (
    await gql("mutation($i:SaveFilterInput!){saveFilter(input:$i){id}}", {
      i: { mode: "SCENES", name, object_filter, find_filter },
    })
  ).saveFilter.id;

let browser;
async function open(path = PAGE, { init } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 800 } });
  const p = await ctx.newPage();
  p.errs = [];
  p.streams = [];
  p.on("pageerror", (e) => p.errs.push(e.message));
  p.on("request", (r) => /\/scene\/\d+\/stream/.test(r.url()) && p.streams.push(r.url()));
  // Lets a test move the clock.
  await p.addInitScript(() => {
    const real = Date.now;
    window.skew = 0;
    Date.now = () => real() + window.skew;
  });
  if (init) await p.addInitScript(init);
  await p.goto(URL0 + path);
  return p;
}
const status = (p) => p.getAttribute("#live-channels", "data-status");
const waitStatus = (p, s, ms) => until(async () => (await status(p)) === s, `status ${s}`, ms);
const video = (p, f) => p.$eval("#live-channels video", new Function("v", "return " + f));
const shown = (p) =>
  p.locator(".live-channels-title").getAttribute("href").then((x) => x.match(/\d+$/)[0]);
const channelText = (p) => p.locator(".live-channels-channel").innerText();
// What should be on, and how far into it
const expected = (p, channel, scenes) =>
  p.evaluate(
    ([c, s]) => {
      const now = Date.now();
      const slot = window.LiveChannelsCore.programmeAt(s, c, now);
      return { ...slot, now, offset: (now - slot.start) / 1000 };
    },
    [channel, scenes],
  );
const clips = async (ks) => {
  const d = await gql("{findScenes(filter:{per_page:-1}){scenes{id files{duration}}}}");
  const ids = ks.map((k) => ID[k]);
  return d.findScenes.scenes
    .filter((s) => ids.includes(s.id))
    .map((s) => ({ id: s.id, duration: s.files[0].duration }));
};
async function assertLive(p, channel, ks) {
  const want = await expected(p, channel, await clips(ks));
  assert.equal(await shown(p), want.id);
  const time = await video(p, "v.currentTime");
  assert.ok(Math.abs(time - want.offset) < 4, `at ${time}, expected ${want.offset}`);
}
// Moves the clock to just before the end of what's on, which also leaves the page to catch up.
async function nearEnd(p, channel, ks, seconds) {
  const want = await expected(p, channel, await clips(ks));
  await p.evaluate((ms) => (window.skew += ms), want.end - want.now - seconds * 1000);
  return want;
}

// ---- tests
const T = {
  async "first visit: add channels in the editor, then watch"() {
    const p = await open("/");
    await p.click("#live-channels-menu");
    await p.click("#live-channels-first");
    const pick = async (typed, option) => {
      await p.locator(".live-channels-picker input").first().fill(typed);
      await p.locator(".live-channels-picker .react-select__option", { hasText: option }).first().click();
    };
    await pick("Par", "Parent");
    await p.selectOption(".live-channels-add > select", "studio");
    await pick("Stu", "Studio");
    await p.selectOption(".live-channels-add > select", "performer");
    await pick("Perf", "Performer");
    await p.selectOption(".live-channels-add > select", "filter");
    await p.locator(".live-channels-picker select").selectOption({ label: "Clips 7 and 8" });
    await until(async () => (await p.locator(".live-channels-list li").count()) === 4, "four channels");
    await p.locator(".live-channels-list li").nth(1).locator("button[title='Move up']").click();
    await p.locator(".live-channels-list input").nth(0).fill("My studio");
    await p.screenshot({ path: "/rig/shots/editor.png" });
    await p.click("#live-channels-save");
    await waitStatus(p, "playing");
    assert.match(await channelText(p), /1\s+My studio/);
    const list = await getChannels();
    assert.deepEqual(
      list.map((c) => [c.type, c.ref, c.name]),
      [
        ["studio", X.studio, "My studio"],
        ["tag", X.parent, "Parent"],
        ["performer", X.performer, "Performer"],
        ["filter", X.filter, "Clips 7 and 8"],
      ],
    );
    await p.screenshot({ path: "/rig/shots/playing.png" });
    await p.setViewportSize({ width: 390, height: 780 });
    await p.mouse.move(100, 100);
    await p.screenshot({ path: "/rig/shots/phone.png" });
    await p.click("#live-channels-edit");
    await p.screenshot({ path: "/rig/shots/phone-editor.png" });
    return p;
  },

  async "tunes in mid-scene, on every kind of channel"() {
    const list = [
      [ch("t", "tag", X.parent), [1, 2, 3]], // 3 only has a sub-tag
      [ch("s", "studio", X.studio), [3, 4]],
      [ch("p", "performer", X.performer), [5, 6]],
      [ch("f", "filter", X.filter), [7, 8]],
    ];
    await setChannels(list.map(([c]) => c));
    const p = await open();
    for (const [c, ks] of list) {
      await until(async () => (await channelText(p)).includes(c.name), "channel " + c.name);
      // The name changes a moment before the status does, so the old channel may still count as playing.
      await until(async () => (await video(p, "v.currentTime")) > 0 && ks.map((k) => ID[k]).includes(await shown(p)), "tuned in");
      await waitStatus(p, "playing");
      await assertLive(p, c.id, ks);
      await p.keyboard.press("ArrowUp");
    }
    await until(async () => (await channelText(p)).includes("t"), "wrapped around");
    assert.ok(p.streams.every((u) => !u.includes(".mp4")), "played directly");
    return p;
  },

  async "zapping: arrows, numbers, and only the last channel starts"() {
    await setChannels(["a", "b", "c", "d", "e"].map((n) => ch(n, "tag", X.parent, "chan-" + n)));
    const p = await open();
    await waitStatus(p, "playing");
    p.streams = [];
    for (let i = 0; i < 4; i++) await p.keyboard.press("ArrowUp");
    await until(async () => (await channelText(p)).includes("chan-e"), "channel e");
    await waitStatus(p, "playing");
    assert.equal(new Set(p.streams).size, 1, p.streams.join());
    await p.keyboard.press("ArrowDown");
    await until(async () => (await channelText(p)).includes("chan-d"), "channel d");
    await p.keyboard.press("2");
    await until(async () => (await channelText(p)).includes("chan-b"), "channel b");
    await p.reload();
    await until(async () => (await channelText(p)).includes("chan-b"), "remembers the channel");
    return p;
  },

  async "sound keys, pause and back to live"() {
    await setChannels([ch("t", "tag", X.parent)]);
    const p = await open();
    await waitStatus(p, "playing");
    await p.keyboard.press("ArrowLeft");
    await p.keyboard.press("ArrowLeft");
    assert.equal(await video(p, "v.volume"), 0.9);
    await p.keyboard.press("m");
    assert.equal(await video(p, "v.muted"), true);
    await p.keyboard.press("m");
    assert.equal(await video(p, "v.muted"), false);
    await p.keyboard.press("Space");
    await waitStatus(p, "paused");
    await p.evaluate(() => (window.skew += 60000));
    await sleep(2500);
    assert.equal(await status(p), "paused");
    await p.keyboard.press("Space");
    await waitStatus(p, "playing");
    await assertLive(p, "t", [1, 2, 3]);
    return p;
  },

  async "moves on to the next scene when one ends"() {
    await setChannels([ch("t", "tag", X.parent)]);
    const p = await open();
    await waitStatus(p, "playing");
    const old = await nearEnd(p, "t", [1, 2, 3], 4);
    await p.keyboard.press("Space"); // Pause and go live, to follow the moved clock.
    await waitStatus(p, "paused");
    await p.keyboard.press("Space");
    await waitStatus(p, "playing");
    assert.equal(await shown(p), old.id);
    await until(async () => (await shown(p)) !== old.id, "next scene");
    await waitStatus(p, "playing");
    await assertLive(p, "t", [1, 2, 3]);
    assert.ok((await video(p, "v.currentTime")) < 10);
    return p;
  },

  async "skips ahead after falling behind"() {
    await setChannels([ch("t", "tag", X.parent)]);
    const p = await open();
    await waitStatus(p, "playing");
    await p.evaluate(() => (window.skew += 45000));
    await sleep(2500);
    await waitStatus(p, "playing");
    await assertLive(p, "t", [1, 2, 3]);
    return p;
  },

  async "transcodes from the right position, and stops when you leave"() {
    await setChannels([ch("v", "filter", X.avi)]);
    const p = await open();
    await waitStatus(p, "playing", 40000);
    const want = await expected(p, "v", await clips([9]));
    const used = p.streams.filter((u) => u.includes("start=")).pop();
    const start = Number(new URL(used).searchParams.get("start"));
    assert.ok(want.offset - start < 15 && want.offset >= start, `${start} for ${want.offset}`);
    await sleep(3000);
    assert.equal(await status(p), "playing");
    const running = () => {
      try {
        return execSync("pgrep -x ffmpeg").toString().trim();
      } catch {
        return "";
      }
    };
    await p.click(".navbar-brand a");
    await p.waitForSelector("#live-channels", { state: "detached" });
    await until(() => !running(), "ffmpeg stopped");
    return p;
  },

  async "shows no signal when nothing plays, then recovers"() {
    await setChannels([ch("t", "tag", X.parent)]);
    const p = await open("/stats");
    await p.route(/\/scene\/\d+\/stream/, (r) => r.fulfill({ status: 500, body: "" }));
    await p.click("#live-channels-menu");
    await waitStatus(p, "nosignal");
    const old = await nearEnd(p, "t", [1, 2, 3], 1);
    await p.unroute(/\/scene\/\d+\/stream/);
    await waitStatus(p, "playing");
    assert.notEqual(await shown(p), old.id);
    return p;
  },

  async "explains empty, unsupported and missing sources"() {
    await setChannels([
      ch("empty", "tag", X.empty),
      ch("odd", "filter", X.odd),
      ch("gone", "filter", "9999"),
    ]);
    const p = await open();
    await waitStatus(p, "empty");
    await p.keyboard.press("ArrowUp");
    await waitStatus(p, "error");
    assert.match(await p.locator("[role=status]").innerText(), /something_new/);
    await p.keyboard.press("ArrowUp");
    await until(async () => /no longer exists/.test(await p.locator("[role=status]").innerText()), "missing");
    return p;
  },

  async "starts muted when the browser blocks sound"() {
    await setChannels([ch("t", "tag", X.parent)]);
    const p = await open(PAGE, {
      init: () => {
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () {
          return this.muted || window.allow
            ? play.call(this)
            : Promise.reject(new DOMException("blocked", "NotAllowedError"));
        };
      },
    });
    await waitStatus(p, "playing");
    assert.equal(await video(p, "v.muted"), true);
    await p.evaluate(() => (window.allow = true));
    await p.click("#live-channels-sound");
    assert.equal(await video(p, "v.muted"), false);
    assert.equal(await p.locator("#live-channels-sound").count(), 0);
    return p;
  },

  async "removing every channel stops the picture"() {
    await setChannels([ch("t", "tag", X.parent)]);
    const p = await open();
    await waitStatus(p, "playing");
    await p.click("#live-channels-edit");
    await p.click(".live-channels-list button[title=Remove]");
    await p.click("#live-channels-save");
    await p.waitForSelector("#live-channels-first");
    assert.equal(await video(p, "v.hasAttribute('src')"), false);
    assert.deepEqual(await getChannels(), []);
    return p;
  },

  async "keeps the editor open when saving fails"() {
    await setChannels([ch("t", "tag", X.parent)]);
    const p = await open();
    await waitStatus(p, "playing");
    await p.route("**/graphql", (r) =>
      /LiveChannelsSave/.test(r.request().postData() || "")
        ? r.fulfill({ json: { data: null, errors: [{ message: "forced failure" }] } })
        : r.continue(),
    );
    await p.click("#live-channels-edit");
    await p.fill(".live-channels-list input", "New name");
    await p.click("#live-channels-save");
    await until(async () => /forced failure/.test(await p.locator(".modal-body").innerText()), "error shown");
    assert.equal(await p.inputValue(".live-channels-list input"), "New name");
    return p;
  },

  async "guide: shows the schedule, and tunes in from it"() {
    const list = [
      [ch("t", "tag", X.parent, "Tag channel"), [1, 2, 3]],
      [ch("s", "studio", X.studio, "Studio channel"), [3, 4]],
      [ch("v", "filter", X.avi, "AVI channel"), [9]],
      [ch("e", "tag", X.empty, "Empty channel"), []],
      [ch("o", "filter", X.odd, "Odd channel"), []],
    ];
    await setChannels(list.map(([c]) => c));
    const p = await open();
    await waitStatus(p, "playing");
    await p.keyboard.press("g");
    await until(async () => !(await p.locator(".live-channels-rows").innerText()).match(/…/), "titles loaded");
    const rows = await p.locator(".live-channels-rows .live-channels-row").allInnerTexts();
    assert.match(rows[3], /No scenes/);
    assert.match(rows[4], /something_new/);
    assert.equal(await status(p), "playing");

    const details = () => p.locator(".live-channels-details").innerText();
    const title = async (id) => {
      const s = (await gql("query($i:ID!){findScene(id:$i){title files{basename}}}", { i: id })).findScene;
      return s.title || s.files[0].basename;
    };
    assert.match(await details(), /On now/);
    assert.ok((await details()).startsWith(await title((await expected(p, "t", await clips([1, 2, 3]))).id)));

    // Along the channel, past the edge of the page, compared with the schedule
    const scenes = await clips([1, 2, 3]);
    let at = await p.evaluate(() => Date.now());
    const next = (t) =>
      p.evaluate(([s, x]) => window.LiveChannelsCore.programmeAt(s, "t", x).end, [scenes, t]);
    for (let i = 0; i < 22; i++) {
      await p.keyboard.press("ArrowRight");
      at = await next(at);
      const id = await p.evaluate(([s, x]) => window.LiveChannelsCore.programmeAt(s, "t", x).id, [scenes, at]);
      const want = await title(id);
      await until(async () => (await details()).startsWith(want), `programme ${i}: ${want}`);
      assert.equal(await p.locator('.live-channels-cell[aria-pressed="true"]').count(), 1);
    }
    assert.ok(!/On now/.test(await details()));
    await p.screenshot({ path: "/rig/shots/guide-later.png" });
    for (let i = 0; i < 30; i++) await p.keyboard.press("ArrowLeft");
    assert.match(await details(), /On now/);

    await p.screenshot({ path: "/rig/shots/guide.png" });
    await p.keyboard.press("ArrowDown");
    assert.match(await details(), /Studio channel/);
    await p.keyboard.press("Enter");
    await p.waitForSelector(".live-channels-guide", { state: "detached" });
    await until(async () => (await channelText(p)).includes("Studio channel"), "studio channel");
    await until(async () => (await video(p, "v.currentTime")) > 0, "tuned in");
    await waitStatus(p, "playing");
    await assertLive(p, "s", [3, 4]);

    // With the mouse: the first click selects, the second tunes in.
    await p.mouse.move(300, 300);
    await p.click("#live-channels-open-guide");
    const other = p.locator(".live-channels-row", { hasText: "Tag channel" }).locator(".live-channels-cell").nth(1);
    await other.click();
    assert.match(await details(), /Tag channel/);
    await p.setViewportSize({ width: 390, height: 780 });
    await sleep(1200);
    await p.screenshot({ path: "/rig/shots/guide-phone.png" });
    await p.setViewportSize({ width: 1400, height: 800 });
    await p.locator('.live-channels-cell[aria-pressed="true"]').click();
    await until(async () => (await channelText(p)).includes("Tag channel"), "tag channel");
    await p.keyboard.press("g");
    await p.waitForSelector(".live-channels-guide");
    await p.keyboard.press("Escape");
    await p.waitForSelector(".live-channels-guide", { state: "detached" });
    return p;
  },

  async "guide: stops a day ahead, and pages there and back"() {
    await setChannels([ch("t", "tag", X.parent)]);
    const p = await open();
    await waitStatus(p, "playing");
    await p.keyboard.press("g");
    await p.waitForSelector(".live-channels-cell");
    const later = p.locator("button[title=Later]"),
      earlier = p.locator("button[title=Earlier]");
    assert.ok(await earlier.isDisabled());
    for (let i = 0; i < 20 && (await later.isEnabled()); i++) await p.keyboard.press("PageDown");
    assert.ok(await later.isDisabled());
    for (let i = 0; i < 30; i++) await p.keyboard.press("ArrowRight");
    assert.equal(await p.locator('.live-channels-cell[aria-pressed="true"]').count(), 1);
    for (let i = 0; i < 20 && (await earlier.isEnabled()); i++) await p.keyboard.press("PageUp");
    await until(async () => /On now/.test(await p.locator(".live-channels-details").innerText()), "back to now");
    return p;
  },

  // Stash's front page runs saved filters through Stash's own conversion, so compare with what it sends.
  async "converts saved filters as Stash does"() {
    const item = { id: X.parent, label: "Parent" };
    const person = { id: X.performer, label: "Performer" };
    const range = { value: 1, value2: 5 };
    const day = { value: "2020-01-01", value2: "2024-01-01" };
    const filters = [
      {
        title: { value: "a", modifier: "INCLUDES" },
        path: { value: "", modifier: "NOT_NULL" },
        organized: { value: "false", modifier: "EQUALS" },
        performer_favorite: { value: "true", modifier: "EQUALS" },
        has_markers: { value: "false", modifier: "EQUALS" },
        is_missing: { value: "cover", modifier: "EQUALS" },
        rating100: { value: range, modifier: "NOT_BETWEEN" },
        duration: { value: { value: 60 }, modifier: "GREATER_THAN" },
        resolution: { value: "720p", modifier: "LESS_THAN" },
        orientation: { value: ["Landscape", "Square"] },
        captions: { value: "English", modifier: "EXCLUDES" },
        date: { value: day, modifier: "NOT_BETWEEN" },
        created_at: { value: { value: "2020-01-01 10:00" }, modifier: "GREATER_THAN" },
        updated_at: { value: { value: "2020-01-01", value2: "2030-01-01" }, modifier: "BETWEEN" },
        tags: { value: { items: [item], excluded: [item], depth: -1 }, modifier: "INCLUDES_ALL" },
        studios: { value: { items: [item], excluded: [], depth: 1 }, modifier: "EXCLUDES" },
        performers: { value: { items: [person], excluded: [] }, modifier: "EXCLUDES" },
        galleries: { value: [item], modifier: "INCLUDES" },
        duplicated: { value: { phash: false }, modifier: "EQUALS" },
        phash_distance: { value: { value: "abc", distance: 4 }, modifier: "NOT_EQUALS" },
        stash_id_endpoint: { value: { endpoint: "", stashID: "x" }, modifier: "NOT_EQUALS" },
        folder: { value: { items: [item], excluded: [], depth: -1 }, modifier: "INCLUDES" },
        custom_fields: [{ field: "f", modifier: "NOT_EQUALS", value: ["1"] }],
      },
      {
        tags: { value: { items: [item], excluded: [], depth: 2 }, modifier: "EQUALS" },
        performers: { value: [person], modifier: "INCLUDES_ALL" },
        duplicated: { value: "true", modifier: "EQUALS" },
        play_count: { value: { value: 0 }, modifier: "EQUALS" },
        last_played_at: { value: { value: "" }, modifier: "IS_NULL" },
        resolution: { value: "4k", modifier: "EQUALS" },
      },
      { groups: { value: { items: [item], excluded: [], depth: 0 }, modifier: "INCLUDES" } },
    ];
    const ids = [];
    for (const [i, f] of filters.entries()) ids.push(await saveFilter("parity " + i, f));
    await gql('mutation($v:Any){configureUISetting(key:"frontPageContent",value:$v)}', {
      v: ids.map((id) => ({ __typename: "SavedFilter", savedFilterId: id })),
    });
    const sent = [];
    const p = await open("/stats");
    p.on("request", (r) => {
      const b = r.url().endsWith("/graphql") && JSON.parse(r.postData() || "{}");
      if (b && b.operationName === "FindScenes") sent.push(b.variables.scene_filter);
    });
    await p.click(".navbar-brand a");
    await until(() => sent.length >= filters.length, "front page queries");
    const plain = (x) => JSON.parse(JSON.stringify(x, (k, v) => (v === null ? undefined : v)));
    const ours = await p.evaluate((fs) => fs.map(window.LiveChannelsCore.savedFilterToSceneFilter), filters);
    for (const o of ours) {
      const match = sent.find((s) => Object.keys(s).sort().join() === Object.keys(o).sort().join());
      assert.ok(match, "Stash sent " + sent.map((s) => Object.keys(s)).join(" | "));
      assert.deepEqual(plain(o), plain(match));
      await gql("query($f:SceneFilterType){findScenes(scene_filter:$f){count}}", { f: o });
    }
    return p;
  },
};

(async () => {
  const log = fs.openSync("/rig/stash.log", "w");
  const st = spawn("/opt/stash-linux", ["--config", "/rig/config.yml", "--nobrowser"], {
    stdio: ["ignore", log, log],
  });
  let fails = 0;
  try {
    await until(
      async () => (await gql("{systemStatus{status}}")).systemStatus.status === "OK",
      "stash ready",
      60000,
    );
    console.log("stash:", (await gql("{version{version}}")).version.version);
    const job = (await gql("mutation{metadataScan(input:{})}")).metadataScan;
    await until(
      async () => {
        const j = (await gql("query($i:ID!){findJob(input:{id:$i}){status}}", { i: job })).findJob;
        return !j || j.status === "FINISHED";
      },
      "scan",
      60000,
    );
    const { scenes } = (await gql("{findScenes(filter:{per_page:-1}){scenes{id files{basename}}}}")).findScenes;
    assert.equal(scenes.length, 9);
    for (const s of scenes) ID[+s.files[0].basename.match(/\d+/)[0]] = s.id;

    const create = async (type, input) =>
      (await gql(`mutation($i:${type}CreateInput!){r:${type.toLowerCase()}Create(input:$i){id}}`, { i: input })).r.id;
    X.parent = await create("Tag", { name: "Parent" });
    X.child = await create("Tag", { name: "Child", parent_ids: [X.parent] });
    X.empty = await create("Tag", { name: "Empty" });
    X.studio = await create("Studio", { name: "Studio" });
    X.performer = await create("Performer", { name: "Performer" });
    const update = (k, input) =>
      gql("mutation($i:SceneUpdateInput!){sceneUpdate(input:$i){id}}", { i: { id: ID[k], ...input } });
    await update(1, { tag_ids: [X.parent], title: "First scene" });
    await update(2, { tag_ids: [X.parent], title: "Second scene" });
    await update(3, { tag_ids: [X.child], studio_id: X.studio });
    await update(4, { studio_id: X.studio });
    await update(5, { performer_ids: [X.performer] });
    await update(6, { performer_ids: [X.performer] });
    X.filter = await saveFilter("Clips 7 and 8", { path: { value: "clip0[78]", modifier: "MATCHES_REGEX" } });
    X.avi = await saveFilter("AVI", {}, { q: "clip09" });
    X.odd = await saveFilter("Odd", { something_new: { value: "1", modifier: "EQUALS" } });
    await gql('mutation{configureUISetting(key:"lastNoteSeen",value:99999999)}');

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM,
      args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
    });
    const [only, shard, shards] = [process.argv[2], +process.argv[3] || 0, +process.argv[4] || 1];
    const selected = Object.entries(T).filter(([n]) => !only || n.includes(only));
    for (const [i, [n, f]] of selected.entries()) {
      if (i % shards !== shard) continue;
      await setChannels([]);
      const t = Date.now();
      try {
        const p = await f();
        assert.deepEqual(p.errs, []);
        console.log("PASS", n, Date.now() - t + "ms");
      } catch (e) {
        fails++;
        console.log("FAIL", n, "\n    ", String(e.stack).split("\n").slice(0, 9).join("\n     "));
        for (const c of browser.contexts())
          for (const q of c.pages())
            await q
              .screenshot({ path: "/rig/shots/fail-" + n.replace(/\W+/g, "_").slice(0, 40) + ".png" })
              .catch(() => {});
      }
      for (const c of browser.contexts()) await c.close();
    }
    // Watching must not change the library.
    const after = await gql("{findScenes(filter:{per_page:-1}){scenes{play_count resume_time play_duration}}}");
    for (const s of after.findScenes.scenes)
      assert.ok(!s.play_count && !s.resume_time && !s.play_duration, "changed: " + JSON.stringify(s));
  } catch (e) {
    fails++;
    console.log("SETUP OR CLEANUP FAIL", e.stack, fs.readFileSync("/rig/stash.log", "utf8").slice(-2500));
  }
  await browser?.close();
  st.kill("SIGTERM");
  process.exit(fails ? 1 : 0);
})();
