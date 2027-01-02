const fs = require("fs"),
  { spawn, execSync } = require("child_process"),
  assert = require("assert");
const { chromium } = require("playwright-core");
const URL0 = "http://127.0.0.1:19999";
const PAGE = "/video-wall";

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

let browser;
async function open(path = PAGE, { init, options, viewport = { width: 1400, height: 800 } } = {}) {
  const ctx = await browser.newContext({ viewport });
  const p = await ctx.newPage();
  p.errs = [];
  p.on("pageerror", (e) => p.errs.push(e.message));
  if (options)
    await p.addInitScript((o) => {
      if (!localStorage.videoWall) localStorage.videoWall = JSON.stringify(o);
    }, options);
  if (init) await p.addInitScript(init);
  await p.goto(URL0 + path);
  return p;
}
const status = (p) => p.getAttribute("#videowall-stage", "data-status");
const waitStatus = (p, s, ms) => until(async () => (await status(p)) === s, `status ${s}`, ms);
const video = (p, place, f) =>
  p.$eval(`.videowall-place-${place} > .videowall-main`, new Function("v", "return " + f));
const sceneAt = (p, place) => video(p, place, "(v.src.match(/scene\\/(\\d+)/) || [])[1]");
const ready = (p) => p.locator(".videowall-tile[data-ready=true]").count();
const allReady = (p, n = 4) => until(async () => (await ready(p)) === n, `${n} ready`, 40000);
const waitOther = (p, id, ms) => until(async () => (await status(p)) === "playing" && (await sceneAt(p, 0)) !== id, "a cut", ms);
const summary = (p) => p.locator("#videowall-summary").innerText();
const waitSummary = (p, re) => until(async () => re.test(await summary(p)), "summary " + re);
const audible = (p) => p.$$eval("#videowall-stage .videowall-main", (vs) => vs.filter((v) => !v.muted && !v.paused).length);
async function start(p, n) {
  await p.click("#videowall-start:not([disabled])");
  await waitStatus(p, "playing", 40000);
  await allReady(p, n);
}
const running = () => {
  try {
    return execSync("pgrep -x ffmpeg").toString().trim();
  } catch {
    return "";
  }
};
const failStreams = (p, scenes) =>
  p.route(/\/scene\/\d+\/stream/, (r) =>
    !scenes || scenes.includes(r.request().url().match(/scene\/(\d+)/)[1])
      ? r.fulfill({ status: 500, body: "" })
      : r.continue(),
  );

// Keeps videos from loading until the returned function is called.
async function holdStreams(p) {
  let release;
  const gate = new Promise((r) => (release = r));
  await p.route(/\/scene\/\d+\/stream/, async (r) => {
    await gate;
    await r.continue().catch(() => {});
  });
  return release;
}

// Whether each small picture in the second window shows something, and a fingerprint of the whole.
const painted = (win, count) =>
  win.evaluate((n) => {
    const canvas = document.querySelector("canvas");
    const context = canvas.getContext("2d");
    const [w, h] = [canvas.width, canvas.height];
    const spots = n === 1 ? [[0.5, 0.5]] : [[0.25, 0.3], [0.75, 0.3], [0.5, 0.75]];
    const sum = ([x, y]) => {
      const { data } = context.getImageData(w * x - w / 20, h * y - h / 20, w / 10, h / 10);
      return data.reduce((a, v, i) => a + (i % 4 === 3 ? 0 : v), 0);
    };
    const sums = spots.map(sum);
    return { all: sums.every(Boolean), key: sums.join() };
  }, count);
async function grantScreens(p) {
  const page = await p.context().newCDPSession(p);
  const { targetInfo } = await page.send("Target.getTargetInfo");
  const all = await browser.newBrowserCDPSession();
  await all.send("Browser.grantPermissions", {
    permissions: ["windowManagement"],
    origin: URL0,
    browserContextId: targetInfo.browserContextId,
  });
}

// ---- tests
const SLOW = { tags: [], layout: "right", size: 4, pace: 60, sound: true }; // Nothing happens by itself
const T = {
  async "first visit: choose, then watch"() {
    const p = await open("/");
    await p.click("#videowall-menu");
    await waitSummary(p, /^7 scenes/);
    await p.locator("#videowall-setup .react-select__control input").first().fill("Par");
    await p.locator(".react-select__option", { hasText: "Parent" }).first().click();
    await waitSummary(p, /^6 scenes/); // One of them only has the sub-tag
    await p.click("#videowall-pace-choice button:has-text('60')");
    await p.screenshot({ path: "/rig/shots/setup.png" });
    await start(p);
    await p.mouse.move(300, 300);
    await sleep(500);
    await p.screenshot({ path: "/rig/shots/four.png" });
    await p.setViewportSize({ width: 390, height: 780 });
    await sleep(300);
    await p.screenshot({ path: "/rig/shots/phone.png" });
    await p.click("#videowall-edit");
    await p.screenshot({ path: "/rig/shots/phone-setup.png" });
    await p.setViewportSize({ width: 1400, height: 800 });
    await p.click("#videowall-size button:has-text('2')");
    await p.click("#videowall-sound-choice button:has-text('Off')");
    await p.reload();
    await waitSummary(p, /^6 scenes/); // Remembers the choices
    assert.match(await p.locator(".react-select__multi-value").innerText(), /Parent/);
    await start(p, 2);
    assert.equal(await p.locator("#videowall-stage .videowall-main").count(), 2);
    assert.equal(await audible(p), 0);
    await p.mouse.move(300, 300);
    await p.screenshot({ path: "/rig/shots/two.png" });
    return p;
  },

  async "plays previews until the videos have loaded"() {
    const p = await open(PAGE, { options: SLOW });
    const release = await holdStreams(p);
    await p.click("#videowall-start:not([disabled])");
    const previews = () =>
      p.$$eval(".videowall-preview", (vs) =>
        vs.map((v) => ({
          scene: (v.src.match(/scene\/(\d+)/) || [])[1],
          poster: !!v.poster,
          on: v.currentTime > 0.3 && !v.paused,
          paused: v.paused,
          muted: v.muted,
        })),
      );
    // Stash has previews for scenes 1 to 4. The others only have a cover.
    const generated = [1, 2, 3, 4].map((k) => ID[k]);
    await until(async () => {
      const list = await previews();
      return list.every((v) => v.poster && v.muted) && list.every((v) => v.on === generated.includes(v.scene));
    }, "previews playing");
    assert.equal(await status(p), "loading");
    assert.match(await p.locator(".videowall-scene").innerText(), /^Scene/);
    await sleep(800);
    await p.screenshot({ path: "/rig/shots/previews.png" });
    await p.keyboard.press("Space");
    assert.ok((await previews()).every((v) => v.paused));
    await p.keyboard.press("Space");
    await until(async () => (await previews()).some((v) => v.on), "previews go on");
    release();
    await allReady(p);
    await until(async () => (await previews()).every((v) => !v.scene && !v.poster), "previews gone");
    return p;
  },

  async "a picture picked while it loads gets its turn when it's ready"() {
    const p = await open(PAGE, { options: SLOW });
    await start(p);
    const release = await holdStreams(p);
    await p.keyboard.press("1"); // What was big now loads a new scene in place 1.
    const big = await sceneAt(p, 0);
    const picked = await until(() => sceneAt(p, 1), "loading");
    await p.click(".videowall-place-1");
    assert.equal(await sceneAt(p, 0), big);
    release();
    await until(async () => (await sceneAt(p, 0)) === picked, "picked one is big");
    assert.equal(await status(p), "playing");
    return p;
  },

  async "the small pictures can go in four places"() {
    const p = await open(PAGE, { options: SLOW });
    await p.click("#videowall-layout-choice button:has-text('Left')");
    await start(p);
    const check = async (size, layout, screen) => {
      const stage = await p.locator("#videowall-stage").boundingBox();
      const boxes = [];
      for (let n = 0; n < size; n++) boxes.push(await p.locator(`.videowall-place-${n}`).boundingBox());
      const [big, ...small] = boxes;
      const apart = (a, b) =>
        a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1 || a.y + a.height <= b.y + 1 || b.y + b.height <= a.y + 1;
      for (const [i, s] of small.entries()) {
        const what = `${size} ${layout} ${screen} ${i + 1}: ${JSON.stringify({ s, big })}`;
        assert.ok(s.x >= 0 && s.x + s.width <= stage.x + stage.width + 1, what);
        assert.ok(s.y >= stage.y && s.y + s.height <= stage.y + stage.height + 1, what);
        assert.ok(s.width > 90 && s.height > 50 && s.width * s.height < big.width * big.height * 0.7, what);
        for (const other of small.slice(i + 1)) assert.ok(apart(s, other), what);
        if (layout === "right") assert.ok(s.x >= big.x + big.width, what);
        if (layout === "left") assert.ok(s.x + s.width <= big.x, what);
        if (layout === "below") assert.ok(s.y >= big.y + big.height, what);
        if (layout === "inside") assert.ok(!apart(s, big), what);
      }
      await p.screenshot({ path: `/rig/shots/${size}-${layout}-${screen}.png` });
    };
    const round = async (size) => {
      const src = await video(p, 0, "v.src");
      for (const layout of ["left", "below", "inside", "right"]) {
        await until(() => p.locator(`.videowall-${layout}`).count(), layout);
        await check(size, layout, "wide");
        await p.setViewportSize({ width: 390, height: 780 });
        await check(size, layout === "inside" ? layout : "below", "phone");
        await p.setViewportSize({ width: 1400, height: 800 });
        await p.keyboard.press("l");
      }
      assert.equal(await video(p, 0, "v.src"), src); // Moving them doesn't interrupt anything.
      assert.equal(await status(p), "playing");
    };
    await round(4);
    await p.click("#videowall-edit");
    await p.click("#videowall-size button:has-text('2')");
    await start(p, 2);
    await round(2);
    assert.equal(await p.evaluate(() => JSON.parse(localStorage.videoWall).layout), "left");
    return p;
  },

  async "two monitors: one click fills one and puts the small pictures on the other"() {
    const p = await open(PAGE, { options: SLOW, viewport: null });
    await grantScreens(p);
    await p.click("#videowall-screen-choice button:has-text('Two monitors')");
    const opened = p.context().waitForEvent("page");
    await start(p);
    const win = await opened;
    const where = () => win.evaluate(() => [screenX, screenY, outerWidth]);
    await until(async () => (await where())[0] === 1920 && (await where())[2] === 1920, "on the other monitor");
    await until(() => p.evaluate(() => document.fullscreenElement?.id === "videowall-stage"), "full screen");
    await until(async () => (await painted(win, 3)).all, "pictures");
    await win.click("#videowall-fill");
    await until(() => win.evaluate(() => !!document.fullscreenElement), "second one full screen");
    assert.ok(await p.evaluate(() => !!document.fullscreenElement), "the first stays full screen");
    await sleep(300);
    assert.equal(await win.locator("#videowall-fill").isVisible(), false);
    await win.mouse.move(500, 500);
    await sleep(200);
    await win.screenshot({ path: "/rig/shots/second.png" });
    await p.screenshot({ path: "/rig/shots/first.png" });
    await win.keyboard.press("w").catch(() => {}); // The window can be gone before the key is released.
    await until(() => win.isClosed(), "closed");
    await p.waitForSelector(".videowall-right");
    return p;
  },

  async "two monitors: when the browser can't tell where they are"() {
    const p = await open(PAGE, { options: SLOW, init: () => delete window.getScreenDetails });
    await start(p);
    const opened = p.context().waitForEvent("page");
    await p.keyboard.press("w");
    const win = await opened;
    win.on("pageerror", (e) => p.errs.push(e.message));
    await p.waitForSelector(".videowall-split");
    const box = await p.locator(".videowall-place-0").boundingBox();
    assert.equal(box.width, 1400); // The big one has the page for itself.
    assert.match(await win.locator("#videowall-fill").innerText(), /^Drag/);
    await until(async () => (await painted(win, 3)).all, "pictures");
    const { key } = await painted(win, 3);
    await until(async () => (await painted(win, 3)).key !== key, "moving pictures");
    await win.screenshot({ path: "/rig/shots/second-drag.png" });
    // Picking with a click and a key, from there
    const size = await win.evaluate(() => [innerWidth, innerHeight]);
    const second = await sceneAt(p, 2);
    await win.mouse.click(size[0] * 0.75, size[1] * 0.3);
    await until(async () => (await sceneAt(p, 0)) === second, "clicked one is big");
    assert.equal(await audible(p), 1);
    const first = await sceneAt(p, 1);
    await win.keyboard.press("1");
    await until(async () => (await sceneAt(p, 0)) === first, "key");
    await win.keyboard.press("Space");
    await waitStatus(p, "paused");
    await win.keyboard.press("Space");
    await waitStatus(p, "playing");
    // While loading, it shows previews and covers.
    await allReady(p);
    const release = await holdStreams(p);
    await p.keyboard.press("3");
    await p.keyboard.press("2");
    await until(async () => (await ready(p)) === 2, "loading");
    await until(async () => (await painted(win, 3)).all, "previews");
    release();
    // Closing the window puts them back.
    await win.close();
    await p.waitForSelector(".videowall-right");
    const again = p.context().waitForEvent("page");
    await p.keyboard.press("w");
    const other = await again;
    await p.waitForSelector(".videowall-split");
    await p.click("#videowall-edit");
    await until(() => other.isClosed(), "closed with the wall");
    return p;
  },

  async "two monitors: says when the window is blocked, and two videos"() {
    const p = await open(PAGE, {
      options: { ...SLOW, size: 2 },
      init: () => {
        delete window.getScreenDetails;
        const real = window.open;
        window.open = (...args) => (window.allow ? real(...args) : null);
      },
    });
    await start(p, 2);
    await p.keyboard.press("w");
    await p.waitForSelector("#videowall-blocked");
    assert.equal(await p.locator(".videowall-split").count(), 0);
    await p.evaluate(() => (window.allow = true));
    const opened = p.context().waitForEvent("page");
    await p.keyboard.press("w");
    const win = await opened;
    await until(async () => (await painted(win, 1)).all, "picture");
    assert.equal(await p.locator("#videowall-blocked").count(), 0);
    await p.reload();
    await until(() => win.isClosed(), "closed with the page");
    return p;
  },

  async "cuts by itself, at the chosen pace, to scenes that are already playing"() {
    const p = await open(PAGE, { options: { ...SLOW, tags: [X.parent], pace: 5 } });
    await start(p);
    await p.evaluate(() => {
      window.cuts = [];
      window.stuck = 0;
      let last, time, since = Date.now();
      setInterval(() => {
        const v = document.querySelector(".videowall-place-0 > .videowall-main");
        if (v !== last) window.cuts.push({ at: Date.now(), src: v.src, ready: v.readyState, played: !!v.currentTime });
        if (v !== last || v.currentTime !== time) since = Date.now();
        [last, time] = [v, v.currentTime];
        window.stuck = Math.max(window.stuck, Date.now() - since);
      }, 20);
    });
    await sleep(17000);
    const { cuts, stuck } = await p.evaluate(() => ({ cuts: window.cuts, stuck: window.stuck }));
    assert.ok(cuts.length >= 3 && cuts.length <= 5, `${cuts.length} cuts`);
    for (let i = 2; i < cuts.length; i++) {
      const gap = cuts[i].at - cuts[i - 1].at;
      assert.ok(gap > 4800 && gap < 6500, `gap ${gap}`);
    }
    for (const c of cuts) assert.ok(c.ready >= 2 && c.played, JSON.stringify(c));
    for (let i = 1; i < cuts.length; i++) assert.notEqual(cuts[i].src, cuts[i - 1].src);
    assert.ok(stuck < 700, `stood still for ${stuck} ms`);
    return p;
  },

  async "a scene that had its turn is swapped for a new one, in the same place"() {
    const p = await open(PAGE, { options: { ...SLOW, tags: [X.parent] } });
    await start(p);
    for (let i = 0; i < 6; i++) {
      const before = await Promise.all([0, 1, 2, 3].map((n) => sceneAt(p, n)));
      assert.equal(new Set(before).size, 4, "all different");
      await p.keyboard.press("ArrowRight");
      await waitOther(p, before[0]);
      await allReady(p);
      const after = await Promise.all([0, 1, 2, 3].map((n) => sceneAt(p, n)));
      const place = before.indexOf(after[0]);
      assert.ok(place > 0);
      assert.notEqual(after[place], before[0]);
      for (const n of [1, 2, 3]) if (n !== place) assert.equal(after[n], before[n]);
    }
    return p;
  },

  async "only the big picture has sound"() {
    const p = await open(PAGE, { options: SLOW });
    await start(p);
    for (let i = 0; i < 3; i++) {
      assert.equal(await audible(p), 1);
      assert.equal(await video(p, 0, "v.muted"), false);
      const before = await sceneAt(p, 0);
      await p.mouse.move(300 + i, 300); // Shows the controls
      await p.click("#videowall-cut");
      await waitOther(p, before);
      await allReady(p);
    }
    await p.keyboard.press("ArrowDown");
    assert.equal(await video(p, 0, "v.volume"), 0.95);
    await p.keyboard.press("m");
    assert.equal(await audible(p), 0);
    return p;
  },

  async "without sound, cuts stay silent until you turn it on"() {
    const p = await open(PAGE, { options: { ...SLOW, sound: false } });
    await start(p);
    assert.equal(await audible(p), 0);
    const before = await sceneAt(p, 0);
    await p.keyboard.press("ArrowRight");
    await waitOther(p, before);
    assert.equal(await audible(p), 0);
    await p.keyboard.press("m");
    assert.equal(await video(p, 0, "v.muted"), false);
    await p.click("#videowall-edit");
    assert.equal(await p.getAttribute("#videowall-sound-choice button:has-text('Off')", "aria-pressed"), "true");
    return p;
  },

  async "hold, and pick one yourself"() {
    const p = await open(PAGE, { options: { ...SLOW, pace: 3 } });
    await p.click("#videowall-start:not([disabled])");
    await waitStatus(p, "playing");
    await p.keyboard.press("h");
    await p.waitForSelector("#videowall-held");
    await allReady(p);
    const held = await sceneAt(p, 0);
    await sleep(5000);
    assert.equal(await sceneAt(p, 0), held);
    await p.screenshot({ path: "/rig/shots/held.png" });
    const second = await sceneAt(p, 2);
    await p.keyboard.press("2");
    assert.equal(await sceneAt(p, 0), second);
    assert.equal(await p.locator("#videowall-held").count(), 0); // Goes on by itself again
    await waitOther(p, second, 6000);
    await p.keyboard.press("h");
    await allReady(p);
    const third = await sceneAt(p, 3);
    await p.click(".videowall-place-3");
    assert.equal(await sceneAt(p, 0), third);
    return p;
  },

  async "pause stops everything, and the pace can change"() {
    const p = await open(PAGE, { options: { ...SLOW, pace: 10 } });
    await start(p);
    await p.keyboard.press("Space");
    await waitStatus(p, "paused");
    const times = () => p.$$eval("#videowall-stage .videowall-main", (vs) => vs.map((v) => v.currentTime).join());
    await sleep(200);
    const before = await times();
    await sleep(700);
    assert.equal(await times(), before);
    await p.keyboard.press("Space");
    await waitStatus(p, "playing");
    await until(async () => (await times()) !== before, "moving");
    const pace = () => p.locator("#videowall-pace").innerText();
    await p.keyboard.press("-");
    await until(async () => (await pace()) === "5 s", "5 s");
    await p.keyboard.press("-");
    await until(async () => (await pace()) === "3 s", "3 s");
    await p.keyboard.press("-");
    assert.equal(await pace(), "3 s");
    assert.equal(await p.evaluate(() => JSON.parse(localStorage.videoWall).pace), 3);
    return p;
  },

  async "pausing while scenes load keeps them paused"() {
    const p = await open(PAGE, { options: SLOW });
    await start(p);
    await p.keyboard.press("ArrowRight");
    await p.keyboard.press("Space");
    await allReady(p);
    await sleep(300);
    assert.equal(await p.$$eval("#videowall-stage .videowall-main", (vs) => vs.filter((v) => !v.paused).length), 0);
    await p.keyboard.press("Space");
    await until(
      async () => (await p.$$eval("#videowall-stage .videowall-main", (vs) => vs.filter((v) => !v.paused).length)) === 4,
      "all playing",
    );
    return p;
  },

  async "pauses out of sight, and goes on when you're back"() {
    const p = await open(PAGE, { options: SLOW });
    await start(p);
    const look = (hidden) =>
      p.evaluate((value) => {
        Object.defineProperty(document, "hidden", { value, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      }, hidden);
    await look(true);
    await waitStatus(p, "paused");
    await look(false);
    await waitStatus(p, "playing");
    await p.keyboard.press("Space");
    await look(true);
    await look(false);
    assert.equal(await status(p), "paused"); // It was paused by hand.
    return p;
  },

  async "cutting quickly never leaves the picture empty"() {
    const p = await open(PAGE, { options: SLOW });
    await start(p);
    for (let i = 0; i < 8; i++) {
      await p.keyboard.press("ArrowRight");
      assert.equal(await status(p), "playing");
    }
    await allReady(p);
    assert.equal(await audible(p), 1);
    return p;
  },

  async "a scene that ends or breaks makes way"() {
    const p = await open(PAGE, { options: SLOW });
    await start(p);
    let before = await sceneAt(p, 0);
    await video(p, 0, "v.currentTime = v.duration - 0.3");
    await waitOther(p, before, 5000);
    await allReady(p);
    before = await sceneAt(p, 0);
    await video(p, 0, "v.dispatchEvent(new Event('error'))");
    await waitOther(p, before, 5000);
    await allReady(p);
    const big = await sceneAt(p, 0);
    before = await sceneAt(p, 1);
    await video(p, 1, "v.dispatchEvent(new Event('error'))");
    await until(async () => (await sceneAt(p, 1)) !== before, "replaced");
    await allReady(p);
    assert.equal(await sceneAt(p, 0), big);
    return p;
  },

  async "fewer scenes than pictures"() {
    const p = await open(PAGE, { options: { ...SLOW, tags: [X.single] } });
    await waitSummary(p, /^1 scene /);
    await start(p);
    await p.keyboard.press("ArrowRight");
    await allReady(p);
    return p;
  },

  async "transcodes one at a time while other scenes play directly"() {
    const p = await open(PAGE, { options: { ...SLOW, tags: [X.parent] } });
    // Two of the six only play transcoded.
    await p.route(/\/stream$|\/stream\?(?!.*start=)/, (r) =>
      [ID[1], ID[2]].includes(r.request().url().match(/scene\/(\d+)/)[1]) ? r.fulfill({ status: 500, body: "" }) : r.continue(),
    );
    await start(p);
    let seen = 0;
    for (let i = 0; i < 8; i++) {
      const live = await p.$$eval("#videowall-stage .videowall-main", (vs) => vs.filter((v) => /start=/.test(v.src)).length);
      assert.ok(live <= 1, `${live} at once`);
      seen += live;
      const before = await sceneAt(p, 0);
      await p.keyboard.press("ArrowRight");
      await waitOther(p, before);
      await allReady(p);
    }
    assert.ok(seen > 0, "they still get a turn");
    return p;
  },

  async "transcodes from the right moment, and stops when you leave"() {
    const p = await open(PAGE, { options: { ...SLOW, tags: [X.avi] } });
    await p.click("#videowall-start:not([disabled])");
    await waitStatus(p, "playing", 40000);
    const href = await video(p, 0, "v.src");
    const from = Number(new URL(href).searchParams.get("start"));
    assert.ok(from >= 30 && from <= 120, href);
    const link = await p.getAttribute(".videowall-scene", "href");
    assert.ok(Number(link.split("t=")[1]) >= Math.floor(from), link); // Opens at the moment that's on
    await p.click(".navbar-brand a");
    await p.waitForSelector("#videowall-stage", { state: "detached" });
    await until(() => !running(), "ffmpeg stopped");
    return p;
  },

  async "skips scenes that won't play"() {
    const p = await open(PAGE, { options: { ...SLOW, tags: [X.parent] } });
    await failStreams(p, [ID[1], ID[2]]);
    await start(p);
    const shown = await Promise.all([0, 1, 2, 3].map((n) => sceneAt(p, n)));
    assert.deepEqual(shown.sort(), [3, 4, 5, 6].map((n) => ID[n]).sort());
    return p;
  },

  async "gives up when nothing plays"() {
    const p = await open(PAGE, { options: SLOW });
    await failStreams(p);
    await p.click("#videowall-start:not([disabled])");
    await waitStatus(p, "failed");
    await p.screenshot({ path: "/rig/shots/failed.png" });
    await p.unroute(/\/scene\/\d+\/stream/);
    await p.click("#videowall-retry");
    await waitStatus(p, "playing");
    return p;
  },

  async "full screen"() {
    const p = await open(PAGE, { options: { ...SLOW, screen: "full" } });
    await start(p); // From the start
    await until(() => p.evaluate(() => !!document.fullscreenElement), "full screen at once");
    await p.keyboard.press("f");
    await until(() => p.evaluate(() => !document.fullscreenElement), "left with the key");
    await p.keyboard.press("f");
    await until(() => p.evaluate(() => document.fullscreenElement?.id === "videowall-stage"), "full screen");
    await p.click("#videowall-edit");
    await until(() => p.evaluate(() => !document.fullscreenElement), "left full screen");
    return p;
  },

  async "explains empty tags, and forgets deleted ones"() {
    const p = await open(PAGE, { options: { ...SLOW, tags: [X.empty, "9999"] } });
    await waitSummary(p, /No scenes have these tags/);
    assert.equal(await p.locator("#videowall-start").isDisabled(), true);
    assert.equal(await p.locator(".react-select__multi-value").count(), 1);
    return p;
  },

  async "says when the scenes can't be loaded, and tries again"() {
    const p = await open("/stats");
    await p.route("**/graphql", (r) =>
      /VideoWallScenes/.test(r.request().postData() || "")
        ? r.fulfill({ json: { data: null, errors: [{ message: "forced failure" }] } })
        : r.continue(),
    );
    await p.click("#videowall-menu");
    await until(async () => /forced failure/.test(await p.locator("#videowall-setup").innerText()), "error shown");
    await p.unroute("**/graphql");
    await p.click("#videowall-setup .text-danger button");
    await waitSummary(p, /^7 scenes/);
    return p;
  },

  async "starts muted when the browser blocks sound"() {
    const p = await open(PAGE, {
      options: SLOW,
      init: () => {
        // As Chromium does it: unmuting pauses, and playing with sound is refused.
        const play = HTMLMediaElement.prototype.play;
        const muted = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "muted");
        Object.defineProperty(HTMLMediaElement.prototype, "muted", {
          get: muted.get,
          set(v) {
            muted.set.call(this, v);
            if (!v && !window.allow) this.pause();
          },
        });
        HTMLMediaElement.prototype.play = function () {
          return this.muted || window.allow
            ? play.call(this)
            : Promise.reject(new DOMException("blocked", "NotAllowedError"));
        };
      },
    });
    await start(p);
    await p.waitForSelector("#videowall-sound");
    assert.equal(await audible(p), 0);
    const before = await sceneAt(p, 0);
    await p.keyboard.press("ArrowRight");
    await waitOther(p, before);
    await p.evaluate(() => (window.allow = true));
    await p.click("#videowall-sound");
    await until(async () => (await audible(p)) === 1, "sound");
    assert.equal(await status(p), "playing");
    assert.equal(await p.locator("#videowall-sound").count(), 0);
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
    assert.equal(scenes.length, 7);
    for (const s of scenes) ID[+s.files[0].basename.match(/\d+/)[0]] = s.id;

    const createTag = async (input) =>
      (await gql("mutation($i:TagCreateInput!){tagCreate(input:$i){id}}", { i: input })).tagCreate.id;
    X.parent = await createTag({ name: "Parent" });
    X.child = await createTag({ name: "Child", parent_ids: [X.parent] });
    X.avi = await createTag({ name: "AVI" });
    X.single = await createTag({ name: "Single" });
    X.empty = await createTag({ name: "Empty" });
    const studio = (await gql('mutation{studioCreate(input:{name:"Studio"}){id}}')).studioCreate.id;
    const performer = (await gql('mutation{performerCreate(input:{name:"Performer"}){id}}')).performerCreate.id;
    const tags = { 1: [X.child, X.single], 7: [X.avi] };
    for (let k = 1; k <= 7; k++)
      await gql("mutation($i:SceneUpdateInput!){sceneUpdate(input:$i){id}}", {
        i: {
          id: ID[k],
          title: `Scene ${k}`,
          studio_id: studio,
          performer_ids: [performer],
          tag_ids: tags[k] || [X.parent],
        },
      });
    const generate = await gql("mutation($i:GenerateMetadataInput!){metadataGenerate(input:$i)}", {
      i: {
        previews: true,
        sceneIDs: [1, 2, 3, 4].map((k) => ID[k]),
        previewOptions: { previewSegments: 3, previewSegmentDuration: 1, previewPreset: "ultrafast" },
      },
    });
    await until(
      async () => {
        const j = (await gql("query($i:ID!){findJob(input:{id:$i}){status}}", { i: generate.metadataGenerate })).findJob;
        return !j || j.status === "FINISHED";
      },
      "previews",
      60000,
    );
    await gql('mutation{configureUISetting(key:"lastNoteSeen",value:99999999)}');

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM,
      args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--screen-info={1920x1080}{1920x1080}"],
    });
    const [only, shard, shards] = [process.argv[2], +process.argv[3] || 0, +process.argv[4] || 1];
    const selected = Object.entries(T).filter(([n]) => !only || n.includes(only));
    for (const [i, [n, f]] of selected.entries()) {
      if (i % shards !== shard) continue;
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
