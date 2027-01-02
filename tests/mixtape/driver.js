const fs = require("fs"),
  { spawn, execSync } = require("child_process"),
  assert = require("assert");
const { chromium } = require("playwright-core");
const URL0 = "http://127.0.0.1:19999";
const PAGE = "/mixtape";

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
async function open(path = PAGE, { init, options } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 800 } });
  const p = await ctx.newPage();
  p.errs = [];
  p.on("pageerror", (e) => p.errs.push(e.message));
  if (options)
    await p.addInitScript((o) => {
      if (!localStorage.mixtape) localStorage.mixtape = JSON.stringify(o);
    }, options);
  if (init) await p.addInitScript(init);
  await p.goto(URL0 + path);
  return p;
}
const status = (p) => p.getAttribute("#mixtape-player", "data-status");
const waitStatus = (p, s, ms) => until(async () => (await status(p)) === s, `status ${s}`, ms);
const front = (p, f) => p.$eval("#mixtape-player > video.mixtape-front", new Function("v", "return " + f));
const marker = (p) => p.locator(".mixtape-marker").innerText();
const summary = (p) => p.locator("#mixtape-summary").innerText();
const waitSummary = (p, re) => until(async () => re.test(await summary(p)), "summary " + re);
async function start(p) {
  await p.click("#mixtape-start:not([disabled])");
  await waitStatus(p, "playing");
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
// Notes which marker shows, and for how long the picture stands still.
const record = (p) =>
  p.evaluate(() => {
    window.seen = [];
    window.stuck = 0;
    let last = null;
    let since = Date.now();
    setInterval(() => {
      const title = document.querySelector(".mixtape-marker")?.innerText;
      if (title && title !== window.seen.at(-1)) window.seen.push(title);
      const v = document.querySelector(".mixtape-front");
      if (!v) return;
      const key = v.src + v.currentTime;
      if (key !== last) since = Date.now();
      last = key;
      window.stuck = Math.max(window.stuck, Date.now() - since);
    }, 20);
  });

// ---- tests
const T = {
  async "first visit: choose tags and a length, then watch"() {
    const p = await open("/");
    await p.click("#mixtape-menu");
    await waitSummary(p, /^9 clips from 4 scenes/);
    const input = p.locator("#mixtape-setup .react-select__control input").first();
    await input.fill("Par");
    await p.locator(".react-select__option", { hasText: "Parent" }).first().click();
    await waitSummary(p, /^4 clips from 2 scenes/); // One of them only has the sub-tag
    await p.click("#mixtape-length button:has-text('10')");
    await p.selectOption("#mixtape-clip", "10");
    await waitSummary(p, /0:40 in total.*shorter/);
    await p.screenshot({ path: "/rig/shots/setup.png" });
    await start(p);
    assert.match(await marker(p), /^p[1-4]$/);
    await p.waitForSelector(".mixtape-scene");
    await sleep(600);
    await p.mouse.move(300, 300);
    await p.screenshot({ path: "/rig/shots/playing.png" });
    await p.setViewportSize({ width: 390, height: 780 });
    await p.screenshot({ path: "/rig/shots/phone.png" });
    await p.click("#mixtape-edit");
    await p.screenshot({ path: "/rig/shots/phone-setup.png" });
    await p.reload();
    await waitSummary(p, /^4 clips.*0:40/); // Remembers the choices
    assert.match(await p.locator("#mixtape-setup .react-select__multi-value").innerText(), /Parent/);
    return p;
  },

  async "random clip lengths"() {
    const p = await open(PAGE, { options: { tags: [X.parent], minutes: 5, clip: 20 } });
    await waitSummary(p, /, 1:20 in total/); // Choices saved before there was a shortest clip
    assert.equal(await p.inputValue("#mixtape-clip-min"), "20");
    await p.selectOption("#mixtape-clip-min", "30"); // Longer than the longest
    assert.equal(await p.inputValue("#mixtape-clip"), "30");
    await p.selectOption("#mixtape-clip-min", "10");
    await waitSummary(p, /about 1:20 in total/);
    await p.screenshot({ path: "/rig/shots/range.png" });
    await p.reload();
    await waitSummary(p, /about 1:20 in total/);
    await start(p);
    const parts = await p.$$eval(".mixtape-bar > div", (ds) => ds.map((d) => Number(d.style.flexGrow)));
    assert.equal(parts.length, 4);
    assert.ok(parts.every((s) => s >= 10 && s <= 30), parts.join());
    assert.ok(new Set(parts).size > 1, parts.join());
    return p;
  },

  async "random starts after the marker"() {
    const p = await open(PAGE, { options: { tags: [X.parent], minutes: 5, clip: 10 } });
    await waitSummary(p, /, 0:40 in total/);
    assert.equal(await p.inputValue("#mixtape-start-max"), "0");
    await p.selectOption("#mixtape-start-min", "20");
    assert.equal(await p.inputValue("#mixtape-start-max"), "20"); // Moves along
    await p.selectOption("#mixtape-start-max", "30");
    await waitSummary(p, /, 0:40 in total/);
    await p.screenshot({ path: "/rig/shots/starts.png" });
    await p.reload();
    await waitSummary(p, /, 0:40 in total/);
    assert.equal(await p.inputValue("#mixtape-start-min"), "20");
    await start(p);
    const at = { p1: 20, p2: 100, p3: 200, p4: 50 };
    const name = await marker(p);
    const late = (await front(p, "v.currentTime")) - at[name];
    assert.ok(late >= 20 && late < 33, `${name} started ${late} s late`);
    return p;
  },

  async "plays the whole mix without stopping, then ends"() {
    const p = await open(PAGE, { options: { tags: [X.short], minutes: 5, clip: 10 } });
    await start(p);
    await record(p);
    const first = await marker(p);
    const began = Date.now();
    await until(async () => (await status(p)) === "ended", "ended", 40000);
    const took = (Date.now() - began) / 1000;
    const { seen, stuck } = await p.evaluate(() => ({ seen: window.seen, stuck: window.stuck }));
    assert.deepEqual([...seen].sort(), ["s1", "s2", "s3"]);
    assert.equal(seen[0], first);
    assert.ok(took > 11 && took < 15, `took ${took} s for 13`);
    assert.ok(stuck < 700, `stood still for ${stuck} ms`);
    await p.screenshot({ path: "/rig/shots/ended.png" });
    await p.click("#mixtape-again");
    await waitStatus(p, "playing");
    assert.equal(await marker(p), first);
    return p;
  },

  async "starts each clip at its marker"() {
    const p = await open(PAGE, { options: { tags: [X.parent], minutes: 5, clip: 10 } });
    await start(p);
    const at = { p1: 20, p2: 100, p3: 200, p4: 50 };
    for (let i = 0; i < 4; i++) {
      const name = await marker(p);
      const time = await front(p, "v.currentTime");
      assert.ok(time >= at[name] && time < at[name] + 3, `${name} at ${time}`);
      if (i === 3) break;
      await p.keyboard.press("ArrowRight");
      await until(async () => (await marker(p)) !== name, "next clip");
      await waitStatus(p, "playing");
    }
    return p;
  },

  async "keys, buttons and the bar"() {
    const p = await open(PAGE, { options: { tags: [X.parent], minutes: 5, clip: 30 } });
    await start(p);
    const first = await marker(p);
    await p.keyboard.press("ArrowDown");
    await until(async () => (await front(p, "v.volume")) === 0.95, "volume");
    await p.keyboard.press("m");
    assert.equal(await front(p, "v.muted"), true);
    await p.keyboard.press("m");
    await p.keyboard.press("Space");
    await waitStatus(p, "paused");
    const time = await front(p, "v.currentTime");
    await sleep(500);
    assert.equal(await front(p, "v.currentTime"), time);
    await p.keyboard.press("Space");
    await waitStatus(p, "playing");
    await p.click("#mixtape-next");
    await until(async () => (await marker(p)) !== first, "next");
    await waitStatus(p, "playing");
    await p.keyboard.press("ArrowLeft");
    await until(async () => (await marker(p)) === first, "previous");
    await waitStatus(p, "playing");
    // The bar: into the last of four equal clips, a third of the way.
    const box = await p.locator(".mixtape-bar").boundingBox();
    await p.mouse.click(box.x + box.width * (3.34 / 4), box.y + box.height / 2);
    const clock = async () => {
      const [m, s] = (await p.locator(".mixtape-timeline > span").first().innerText()).split(":");
      return m * 60 + +s;
    };
    await until(async () => (await clock()) >= 100, "jumped");
    assert.ok((await clock()) <= 103);
    await waitStatus(p, "playing");
    return p;
  },

  async "pressing next quickly only ends up on the last one"() {
    const p = await open(PAGE, { options: { tags: [], minutes: 20, clip: 10 } });
    await start(p);
    for (let i = 0; i < 3; i++) await p.keyboard.press("ArrowRight");
    await sleep(300);
    await waitStatus(p, "playing");
    await sleep(600); // The fade
    const playing = await p.$$eval("#mixtape-player > video", (vs) => vs.filter((v) => !v.paused).length);
    assert.equal(playing, 1);
    return p;
  },

  async "a new mix starts from the beginning, and stays full screen"() {
    const p = await open(PAGE, { options: { tags: [X.parent], minutes: 5, clip: 10 } });
    await start(p);
    await p.keyboard.press("f");
    await until(() => p.evaluate(() => !!document.fullscreenElement), "full screen");
    await sleep(1500);
    await p.click("button[title='New mix']");
    await until(async () => (await p.locator(".mixtape-timeline > span").first().innerText()) === "0:00", "from the start");
    await waitStatus(p, "playing");
    assert.ok(await p.evaluate(() => !!document.fullscreenElement));
    return p;
  },

  async "transcodes from the marker, and stops when you leave"() {
    const p = await open(PAGE, { options: { tags: [X.avi], minutes: 5, clip: 20 } });
    const urls = [];
    p.on("request", (r) => /stream.*start=/.test(r.url()) && urls.push(r.url()));
    await p.click("#mixtape-start:not([disabled])");
    await waitStatus(p, "playing", 40000);
    assert.equal(Number(new URL(urls.pop()).searchParams.get("start")), 300);
    await sleep(1500);
    await p.click(".navbar-brand a");
    await p.waitForSelector("#mixtape-player", { state: "detached" });
    await until(() => !running(), "ffmpeg stopped");
    return p;
  },

  async "skips clips that won't play"() {
    const p = await open(PAGE, { options: { tags: [X.parent], minutes: 5, clip: 10 } });
    await failStreams(p, [ID[1]]); // p1, p2 and p3
    await start(p);
    assert.equal(await marker(p), "p4");
    await p.keyboard.press("ArrowRight");
    await waitStatus(p, "ended");
    assert.match(await p.locator(".mixtape-over").innerText(), /3 clips wouldn't play/);
    return p;
  },

  async "gives up when nothing plays"() {
    const p = await open(PAGE, { options: { tags: [], minutes: 20, clip: 10 } });
    await failStreams(p);
    await p.click("#mixtape-start:not([disabled])");
    await waitStatus(p, "failed");
    await p.unroute(/\/scene\/\d+\/stream/);
    await p.click("#mixtape-new");
    await waitStatus(p, "playing");
    return p;
  },

  async "moves on when a clip breaks halfway"() {
    const p = await open(PAGE, { options: { tags: [X.parent], minutes: 5, clip: 30 } });
    await start(p);
    const name = await marker(p);
    await p.$eval(".mixtape-front", (v) => v.dispatchEvent(new Event("error")));
    await until(async () => (await marker(p)) !== name, "next clip");
    await waitStatus(p, "playing");
    return p;
  },

  async "explains empty tags, and forgets deleted ones"() {
    const p = await open(PAGE, { options: { tags: [X.empty, "9999"], minutes: 5, clip: 10 } });
    await waitSummary(p, /No markers have these tags/);
    assert.equal(await p.locator("#mixtape-start").isDisabled(), true);
    assert.equal(await p.locator(".react-select__multi-value").count(), 1);
    return p;
  },

  async "says when the markers can't be loaded, and tries again"() {
    const p = await open("/stats");
    await p.route("**/graphql", (r) =>
      /MixtapeMarkers/.test(r.request().postData() || "")
        ? r.fulfill({ json: { data: null, errors: [{ message: "forced failure" }] } })
        : r.continue(),
    );
    await p.click("#mixtape-menu");
    await until(async () => /forced failure/.test(await p.locator("#mixtape-setup").innerText()), "error shown");
    await p.unroute("**/graphql");
    await p.click("#mixtape-setup .text-danger button");
    await waitSummary(p, /^9 clips/);
    return p;
  },

  async "starts muted when the browser blocks sound"() {
    const p = await open(PAGE, {
      options: { tags: [X.parent], minutes: 5, clip: 10 },
      init: () => {
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () {
          return this.muted || window.allow
            ? play.call(this)
            : Promise.reject(new DOMException("blocked", "NotAllowedError"));
        };
      },
    });
    await start(p);
    assert.equal(await front(p, "v.muted"), true);
    await p.evaluate(() => (window.allow = true));
    await p.click("#mixtape-sound");
    assert.equal(await front(p, "v.muted"), false);
    assert.equal(await p.locator("#mixtape-sound").count(), 0);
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
    assert.equal(scenes.length, 4);
    for (const s of scenes) ID[+s.files[0].basename.match(/\d+/)[0]] = s.id;

    const createTag = async (input) =>
      (await gql("mutation($i:TagCreateInput!){tagCreate(input:$i){id}}", { i: input })).tagCreate.id;
    X.parent = await createTag({ name: "Parent" });
    X.child = await createTag({ name: "Child", parent_ids: [X.parent] });
    X.short = await createTag({ name: "Short" });
    X.avi = await createTag({ name: "AVI" });
    X.other = await createTag({ name: "Other" });
    X.empty = await createTag({ name: "Empty" });
    const mark = (k, title, seconds, end_seconds, primary_tag_id, tag_ids = []) =>
      gql("mutation($i:SceneMarkerCreateInput!){sceneMarkerCreate(input:$i){id}}", {
        i: { scene_id: ID[k], title, seconds, end_seconds, primary_tag_id, tag_ids },
      });
    await mark(1, "p1", 20, null, X.parent);
    await mark(1, "p2", 100, 160, X.parent);
    await mark(1, "p3", 200, null, X.child);
    await mark(2, "p4", 50, null, X.other, [X.parent]);
    await mark(3, "s1", 30, 35, X.short);
    await mark(3, "s2", 120, 124, X.short);
    await mark(2, "s3", 240, 244, X.short);
    await mark(3, "", 180, null, X.other); // Shown by its tag's name
    await mark(4, "a1", 300, null, X.avi);
    await gql('mutation{configureUISetting(key:"lastNoteSeen",value:99999999)}');

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM,
      args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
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
