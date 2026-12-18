const fs = require("fs"),
  http = require("http"),
  { spawn } = require("child_process"),
  assert = require("assert");
const { chromium } = require("playwright-core");
const URL0 = "http://127.0.0.1:19999",
  EP = "http://127.0.0.1:18080/graphql";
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
scrapers_path: /rig/scrapers
plugins_path: /rig/plugins
nobrowser: true
`,
);
// ---- fake stash-box
const byHash = {};
const mk = (k, v) => ({
  id: `00000000-0000-4000-8000-0000000${String(k).padStart(3, "0")}${v}0`,
  title: `Match ${k}${v ? " alt" : ""}`,
  code: "C" + k,
  details: "Details " + k,
  director: null,
  duration: 2,
  date: "2020-01-01",
  production_date: null,
  urls: [{ url: "http://example.invalid/" + k, type: "STUDIO" }],
  images: withCover
    ? [
        {
          id: "30000000-0000-4000-8000-000000000001",
          url: "http://127.0.0.1:18080/cover.jpg",
          width: 1280,
          height: 720,
        },
      ]
    : [],
  studio:
    withStudio && k === 1
      ? { id: STUDIO, name: "Remote Studio", aliases: [], urls: [], parent: null, images: [] }
      : null,
  tags: [],
  fingerprints: [],
  performers: [
    {
      as: null,
      performer: {
        id: `10000000-0000-4000-8000-000000000${String(k).padStart(3, "0")}`,
        name: "Remote P" + k,
        disambiguation: null,
        aliases: [],
        gender: null,
        merged_ids: [],
        deleted: false,
        merged_into_id: null,
        urls: [],
        images: [],
        birth_date: null,
        death_date: null,
        ethnicity: null,
        country: null,
        eye_color: null,
        hair_color: null,
        height: null,
        measurements: { band_size: null, cup_size: null, waist: null, hip: null },
        breast_type: null,
        career_start_year: null,
        career_end_year: null,
        tattoos: [],
        piercings: [],
      },
    },
  ],
});
let matchable = (k) => k <= 10,
  withCover = false,
  withStudio = false;
const STUDIO = "20000000-0000-4000-8000-000000000001";
const cover = fs.readFileSync("/rig/cover.jpg");
http
  .createServer((q, r) => {
    if (q.url === "/cover.jpg") {
      r.setHeader("content-type", "image/jpeg");
      return r.end(cover);
    }
    let b = "";
    q.on("data", (d) => (b += d)).on("end", () => {
      const j = JSON.parse(b);
      let data = {};
      if (/FindScenesBySceneFingerprints/.test(j.query))
        data = {
          findScenesBySceneFingerprints: j.variables.fingerprints.map((fs) => {
            const k = fs.map((f) => byHash[f.hash]).find(Boolean);
            return k && matchable(k) ? (k === 10 ? [mk(k, 0), mk(k, 1)] : [mk(k, 0)]) : [];
          }),
        };
      else if (/submitFingerprints/.test(j.query)) data = { submitFingerprints: [] };
      else if (/SubmitFingerprint/.test(j.query)) {
        data = { submitFingerprint: true };
      } else if (/query Me/.test(j.query)) data = { me: { name: "fake" } };
      r.setHeader("content-type", "application/json");
      r.end(JSON.stringify({ data }));
    });
  })
  .listen(18080, "127.0.0.1");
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
    } catch (e) {}
    if (v) return v;
    if (Date.now() - t > ms) throw Error("timeout: " + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const baseCfg = {
  blacklist: [],
  mode: "auto",
  setCoverImage: true,
  setTags: true,
  tagOperation: "merge",
  fingerprintQueue: {},
  excludedPerformerFields: ["name"],
  markSceneAsOrganizedOnSave: false,
  excludedStudioFields: ["name"],
  excludedTagFields: ["name"],
  createParentStudios: true,
  createParentTags: true,
  selectedEndpoint: EP,
};
let K = {},
  ID = {},
  perf,
  dev = false; // id->k, k->id
async function scenes() {
  const d = await gql(
    "{findScenes(filter:{per_page:-1}){scenes{id title code organized studio{id} performers{id} stash_ids{stash_id} files{basename fingerprints{type value}}}}}",
  );
  return d.findScenes.scenes;
}
async function byK() {
  const o = {};
  for (const s of await scenes()) o[K[s.id]] = s;
  return o;
}
async function queuedCount() {
  if (dev)
    return (await gql("query($e:String!){pendingStashBoxFingerprintCount(stash_box_endpoint:$e)}", { e: EP }))
      .pendingStashBoxFingerprintCount;
  const d = await gql("{configuration{ui}}");
  return new Set((d.configuration.ui.taggerConfig.fingerprintQueue || {})[EP] || []).size;
}
async function reset(cfg = {}) {
  matchable = (k) => k <= 10;
  withCover = withStudio = false;
  if (dev) {
    await gql("mutation($i:[SceneUpdateInput!]!){scenesUpdate(input:$i){id}}", {
      i: Object.keys(K).map((id) => ({ id, locked_fields: [] })),
    });
    if (await queuedCount()) {
      await gql("mutation($e:String!){submitStashBoxPendingFingerprints(stash_box_endpoint:$e)}", { e: EP });
      await until(async () => (await queuedCount()) === 0, "queue cleared");
    }
  }
  await gql("mutation($i:[SceneUpdateInput!]!){scenesUpdate(input:$i){id}}", {
    i: Object.keys(K).map((id) => ({
      id,
      title: "",
      code: "",
      details: "",
      date: null,
      organized: false,
      performer_ids: [],
      stash_ids: [],
      urls: [],
    })),
  });
  await gql('mutation($v:Any){configureUISetting(key:"taggerConfig",value:$v)}', {
    v: { ...baseCfg, ...cfg },
  });
}
let browser;
async function open(
  path = "/scenes?disp=3&sortby=path&sortdir=asc",
  { fail = [], hang = [], delay = 0, cfgDelay = 0, js, init } = {},
) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const p = await ctx.newPage();
  if (init) await p.addInitScript(init);
  p.updates = [];
  p.maxInflight = 0;
  p.errs = [];
  let inflight = 0;
  p.on("pageerror", (e) => p.errs.push(e.message));
  if (js)
    await p.route("**/plugin/taggerSaveAll/javascript*", async (r) => {
      const x = await r.fetch();
      const t = await x.text(),
        n = js(t);
      assert.notEqual(t, n);
      p.patched = true;
      await r.fulfill({ response: x, body: n });
    });
  await p.route("**/graphql", async (r) => {
    let b = {};
    try {
      b = JSON.parse(r.request().postData() || "{}");
    } catch (e) {}
    if (b.operationName === "SceneUpdate") {
      const id = b.variables.input.id;
      p.updates.push(b.variables.input);
      inflight++;
      p.maxInflight = Math.max(p.maxInflight, inflight);
      if (hang.includes(id)) {
        inflight--;
        return new Promise(() => {});
      }
      if (delay) await new Promise((x) => setTimeout(x, delay));
      if (fail.includes(id)) {
        inflight--;
        return r.fulfill({ json: { data: null, errors: [{ message: "forced failure" }] } });
      }
      const resp = await r.fetch();
      inflight--;
      return r.fulfill({ response: resp });
    }
    if (b.operationName === "ConfigureUISetting" && cfgDelay) {
      await new Promise((x) => setTimeout(x, cfgDelay));
    }
    return r.continue();
  });
  await p.goto(URL0 + path);
  await p.waitForSelector("#tagger-save-all");
  return p;
}
const btn = (p) => p.locator("#tagger-save-all");
const saveable = (p) =>
  p.locator(".search-result.selected-result .row.no-gutters.mt-2.justify-content-end > button");
async function scrape(p, n) {
  await p.locator(".tagger-container-header .ml-1 button:not(#tagger-save-all)").last().click();
  await until(
    async () => (await saveable(p).count()) === n,
    `${n} saveable, have ${await saveable(p).count()}`,
  );
  await until(() => btn(p).isEnabled(), "button enabled");
}
const row = (p, k) =>
  p.locator(".search-item", { has: p.locator(`:scope > .row a.scene-link[href*="/scenes/${ID[k]}?"]`) });
const check = (p, k) => row(p, k).locator(".search-item-check").click();
async function confirm(p) {
  await btn(p).click();
  const t = await p.locator(".modal-dialog").innerText();
  await p.click("#tsa-ok");
  return t;
}
async function summary(p) {
  await p.waitForSelector("#tsa-close", { timeout: 30000 });
  return p.locator(".modal-dialog", { has: p.locator("#tsa-close") }).innerText();
}
const hide = (p) => p.locator(".tagger-container-header .d-flex > .d-flex > button").first().click();
const savedKs = async () =>
  Object.entries(await byK())
    .filter(([k, s]) => s.title.startsWith("Match"))
    .map(([k]) => +k);
const R = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
// ---- tests
const T = {
  "cancel and escape save nothing": async () => {
    const p = await open();
    assert(await btn(p).isDisabled());
    await scrape(p, 10);
    assert.equal(await btn(p).innerText(), "Save all..");
    await until(
      () =>
        p.evaluate(() => {
          const s = document.querySelector("#tagger-save-all").parentElement,
            c = [...s.parentElement.children];
          return c.length === 4 && c.indexOf(s) === 2;
        }),
      "button between Scrape All and settings",
      3000,
    );
    await btn(p).click();
    const t = await p.locator(".modal-dialog").innerText();
    assert.match(t, /to 10 scenes/);
    assert.match(t, /1 scene has more than one match/);
    assert.match(t, /10 scenes have performers/);
    assert.match(t, /Fingerprints will be queued/);
    await p.screenshot({ path: "/rig/shots/confirm.png" });
    await until(
      () => p.evaluate(() => document.activeElement.textContent === "Cancel"),
      "Cancel focused",
      3000,
    );
    await p.keyboard.press("Escape");
    await p.waitForSelector("#tsa-ok", { state: "detached" });
    await btn(p).click();
    await p.click(".modal-footer .btn-secondary");
    await p.waitForSelector("#tsa-ok", { state: "detached" });
    assert.equal(p.updates.length, 0);
    assert.deepEqual(await savedKs(), []);
    return p;
  },
  "save all: once each, in order, one at a time, fingerprints queued": async () => {
    const p = await open(undefined, { delay: 60, cfgDelay: 150 });
    await scrape(p, 10);
    await confirm(p);
    assert.match(await summary(p), /Saved 10 of 10/);
    assert.deepEqual(
      p.updates.map((u) => K[u.id]),
      R(1, 10),
    );
    assert.equal(p.maxInflight, 1);
    assert.deepEqual(await savedKs(), R(1, 10));
    await until(async () => (await queuedCount()) === 10, "10 queued, have " + (await queuedCount()), 5000);
    return p;
  },
  "CONTROL: without the queue wait, fingerprints are lost": async () => {
    const p = await open(undefined, {
      cfgDelay: 150,
      js: (t) => t.replace("if (result.input.stash_ids)", "if (false)"),
    });
    await scrape(p, 10);
    await confirm(p);
    await summary(p);
    assert(p.patched);
    await p.waitForTimeout(800);
    const q = await queuedCount();
    console.log("    queued without wait:", q, "of 10");
    assert(q < 10);
    return p;
  },
  "row edits are respected (excluded title, picked performer)": async () => {
    const p = await open();
    await scrape(p, 10);
    const r = row(p, 3);
    await r.locator(".selected-result h4 .include-exclude-button").click();
    await r.locator(".btn-group input").first().fill("Local");
    await p
      .locator('.react-select__option, [class*="-option"]')
      .filter({ hasText: "Local A" })
      .first()
      .click();
    await until(async () => /Local A/.test(await r.locator(".btn-group").innerText()), "performer picked");
    const t = await confirm(p);
    assert.match(t, /9 scenes have performers/);
    await summary(p);
    const s = (await byK())[3];
    assert(!s.title.startsWith("Match"), s.title);
    assert.equal(s.code, "C3");
    assert.deepEqual(
      s.performers.map((x) => x.id),
      [perf],
    );
    assert.equal((await savedKs()).length, 9);
    return p;
  },
  "one failure: rest saved, failure named": async () => {
    const p = await open(undefined, { fail: [ID[4]] });
    await scrape(p, 10);
    await confirm(p);
    const t = await summary(p);
    assert.match(t, /Saved 9 of 10/);
    assert.equal(await p.locator(`[data-outcome=failed] a[href="scenes/${ID[4]}"]`).count(), 1);
    assert.deepEqual(
      await savedKs(),
      R(1, 10).filter((k) => k !== 4),
    );
    return p;
  },
  "stop finishes current scene only": async () => {
    const p = await open(undefined, { delay: 400 });
    await scrape(p, 10);
    await confirm(p);
    await until(() => p.updates.length === 2, "2nd save");
    await p.click("#tsa-stop");
    assert.match(await summary(p), /Saved 2 of 10 scenes \(stopped\)/);
    assert.deepEqual(await savedKs(), [1, 2]);
    assert.equal(p.updates.length, 2);
    return p;
  },
  "selection limits the save": async () => {
    const p = await open();
    await scrape(p, 10);
    await check(p, 2);
    await check(p, 5);
    await check(p, 11);
    await until(async () => (await btn(p).innerText()) === "Save selected..", "label");
    const t = await confirm(p);
    assert.match(t, /to 2 scenes/);
    assert.match(t, /1 selected scene has no match/);
    assert.match(await summary(p), /Saved 2 of 2/);
    assert.deepEqual(await savedKs(), [2, 5]);
    return p;
  },
  "hidden selected scenes never fall back to all": async () => {
    const p = await open();
    await scrape(p, 10);
    await check(p, 11);
    await check(p, 12);
    await hide(p);
    await until(async () => (await p.locator(".search-item").count()) === 10, "hidden");
    await until(
      async () => (await btn(p).innerText()) === "Save selected.." && (await btn(p).isDisabled()),
      "selected+disabled",
    );
    return p;
  },
  "hide unmatched: all saved and reported": async () => {
    const p = await open();
    await scrape(p, 10);
    await hide(p);
    await until(async () => (await p.locator(".search-item").count()) === 10, "hidden");
    await confirm(p);
    assert.match(await summary(p), /Saved 10 of 10/);
    assert.equal(await p.locator(".search-item").count(), 0);
    assert.deepEqual(await savedKs(), R(1, 10));
    await p.screenshot({ path: "/rig/shots/summary.png" });
    return p;
  },
  "hide unmatched, every scene matched": async () => {
    matchable = () => true;
    const p = await open();
    await scrape(p, 12);
    await hide(p);
    await confirm(p);
    assert.match(await summary(p), /Saved 12 of 12/);
    assert.deepEqual(await savedKs(), R(1, 12));
    await p.click("#tsa-close");
    await p.waitForSelector("#tsa-close", { state: "detached" });
    await until(() => btn(p).isDisabled(), "disabled");
    return p;
  },
  "selection on another page is not saved": async () => {
    const p = await open("/scenes?disp=3&sortby=path&sortdir=asc&perPage=5");
    await check(p, 2);
    await p.locator(".pagination button").filter({ hasText: /^2$/ }).first().click();
    await row(p, 6).waitFor();
    await row(p, 6).locator(".text-right button").first().click();
    await until(async () => (await saveable(p).count()) === 1, "row scraped");
    await until(
      async () => (await btn(p).innerText()) === "Save selected.." && (await btn(p).isDisabled()),
      "disabled",
    );
    return p;
  },
  "organized filter: saved rows leave the list": async () => {
    await gql('mutation($v:Any){configureUISetting(key:"taggerConfig",value:$v)}', {
      v: { ...baseCfg, markSceneAsOrganizedOnSave: true },
    });
    const p = await open(
      "/scenes?disp=3&sortby=path&sortdir=asc&perPage=5&c=" +
        encodeURIComponent('("type":"organized","value":"false","modifier":"EQUALS")'),
    );
    assert.equal(await p.locator(".search-item").count(), 5);
    await scrape(p, 5);
    await confirm(p);
    const t = await summary(p);
    assert.match(t, /Saved 5 of 5/);
    assert.deepEqual(await savedKs(), R(1, 5));
    const o = await byK();
    assert(R(1, 5).every((k) => o[k].organized));
    return p;
  },
  "button only in Tagger, single after view switches": async () => {
    const p = await open();
    for (let i = 0; i < 2; i++) {
      await p.goto(URL0 + "/scenes?disp=0");
      await p.waitForSelector(".scene-card");
      assert.equal(await btn(p).count(), 0);
      await p.goBack();
      await btn(p).waitFor();
      assert.equal(await btn(p).count(), 1);
    }
    return p;
  },
  "performer scenes tab": async () => {
    await gql("mutation($i:[SceneUpdateInput!]!){scenesUpdate(input:$i){id}}", {
      i: [1, 2, 3].map((k) => ({ id: ID[k], performer_ids: [perf] })),
    });
    const p = await open(`/performers/${perf}/scenes?disp=3&sortby=path&sortdir=asc`);
    await scrape(p, 3);
    await confirm(p);
    assert.match(await summary(p), /Saved 3 of 3/);
    assert.deepEqual(await savedKs(), [1, 2, 3]);
    return p;
  },
  "fake scraper source, unmatched rows": async () => {
    const p = await open();
    await p.locator(".tagger-container-header select").first().selectOption("scraper:fake");
    await scrape(p, 10);
    assert.doesNotMatch(await confirm(p), /Fingerprints/);
    assert.match(await summary(p), /Saved 10 of 10/);
    assert.equal(p.updates.filter((u) => u.stash_ids).length, 0);
    return p;
  },
  "cover images are saved": async () => {
    withCover = true;
    const p = await open();
    await scrape(p, 10);
    await confirm(p);
    assert.match(await summary(p), /Saved 10 of 10/);
    assert(p.updates.every((u) => /^data:image\/jpeg;base64,/.test(u.cover_image)));
    for (const k of [1, 10]) {
      const b = Buffer.from(await (await fetch(`${URL0}/scene/${ID[k]}/screenshot`)).arrayBuffer());
      assert(b.equals(cover), "cover of " + k);
    }
    return p;
  },
  "cover download fails: reported, rest saved": async () => {
    withCover = true;
    const p = await open(undefined, {
      js: (t) => t.replace("SAVE_TIMEOUT = 60000", "SAVE_TIMEOUT = 2500"),
      init: () => {
        const f = window.fetch;
        let n = 0;
        window.fetch = (u, ...a) =>
          String(u).startsWith("data:") && n++ === 0
            ? Promise.reject(new TypeError("forced cover failure"))
            : f(u, ...a);
      },
    });
    await scrape(p, 10);
    await confirm(p);
    assert.match(await summary(p), /Saved 9 of 10/);
    assert.equal(await p.locator(`[data-outcome=unconfirmed] a[href="scenes/${ID[1]}"]`).count(), 1);
    assert.deepEqual(await savedKs(), R(2, 10));
    p.errs = p.errs.filter((e) => !/forced cover failure/.test(e));
    return p;
  },
  "no answer: reported as not confirmed, rest saved": async () => {
    const p = await open(undefined, {
      hang: [ID[3]],
      js: (t) => t.replace("SAVE_TIMEOUT = 60000", "SAVE_TIMEOUT = 2500"),
    });
    await scrape(p, 10);
    await confirm(p);
    assert.match(await summary(p), /Saved 9 of 10/);
    assert.equal(await p.locator(`[data-outcome=unconfirmed] a[href="scenes/${ID[3]}"]`).count(), 1);
    assert.deepEqual(
      await savedKs(),
      R(1, 10).filter((k) => k !== 3),
    );
    return p;
  },
  "matched performer and studio are saved": async () => {
    withStudio = true;
    const pid = (
      await gql("mutation($i:PerformerCreateInput!){performerCreate(input:$i){id}}", {
        i: {
          name: "Known Performer",
          stash_ids: [{ endpoint: EP, stash_id: mk(1, 0).performers[0].performer.id }],
        },
      })
    ).performerCreate.id;
    const sid = (
      await gql("mutation($i:StudioCreateInput!){studioCreate(input:$i){id}}", {
        i: { name: "Known Studio", stash_ids: [{ endpoint: EP, stash_id: STUDIO }] },
      })
    ).studioCreate.id;
    try {
      const p = await open();
      await scrape(p, 10);
      await row(p, 1).getByText("Known Studio").waitFor();
      assert.match(await confirm(p), /9 scenes have performers/);
      assert.match(await summary(p), /Saved 10 of 10/);
      const u = p.updates.find((u) => K[u.id] === 1);
      assert.deepEqual(u.performer_ids, [pid]);
      assert.equal(u.studio_id, sid);
      const s = (await byK())[1];
      assert.deepEqual(
        s.performers.map((x) => x.id),
        [pid],
      );
      assert.equal(s.studio.id, sid);
      return p;
    } finally {
      await gql("mutation($p:ID!,$s:ID!){performerDestroy(input:{id:$p}) studioDestroy(input:{id:$s})}", {
        p: pid,
        s: sid,
      });
    }
  },
  "unopened search results are not saved": async () => {
    const p = await open();
    await p.locator(".tagger-container-header select").first().selectOption("scraper:fake");
    await row(p, 1).locator(".input-group-append button").click();
    await until(async () => (await row(p, 1).locator(".search-result").count()) === 2, "2 search results");
    assert(await btn(p).isDisabled());
    await row(p, 2).locator(".text-right button").first().click();
    await until(async () => (await saveable(p).count()) === 1, "row 2 scraped");
    await until(() => btn(p).isEnabled(), "enabled");
    assert.match(await confirm(p), /to 1 scene on/);
    await summary(p);
    await p.click("#tsa-close");
    await p.waitForSelector("#tsa-close", { state: "detached" });
    assert.deepEqual(
      p.updates.map((u) => K[u.id]),
      [2],
    );
    await row(p, 1).locator(".search-result").nth(1).click();
    await until(async () => (await saveable(p).count()) === 1, "opened");
    await until(() => btn(p).isEnabled(), "enabled");
    await confirm(p);
    assert.match(await summary(p), /Saved 1 of 1/);
    assert.equal((await byK())[1].title, "Match from Search B");
    return p;
  },
  "DEVELOP: locked fields are kept": async () => {
    await gql("mutation($i:SceneUpdateInput!){sceneUpdate(input:$i){id}}", {
      i: { id: ID[1], locked_fields: ["TITLE", "PERFORMERS"] },
    });
    const p = await open();
    await scrape(p, 10);
    assert.match(await confirm(p), /9 scenes have performers/);
    assert.match(await summary(p), /Saved 10 of 10/);
    assert.deepEqual(await savedKs(), R(2, 10));
    assert.equal((await byK())[1].code, "C1");
    return p;
  },
  "German interface": async () => {
    await gql('mutation{configureInterface(input:{language:"de-DE"}){language}}');
    try {
      const p = await open();
      await scrape(p, 10);
      assert.notEqual(await saveable(p).first().innerText(), "Save");
      await confirm(p);
      assert.match(await summary(p), /Saved 10 of 10/);
      return p;
    } finally {
      await gql('mutation{configureInterface(input:{language:"en-GB"}){language}}');
    }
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
    console.log(
      "stash:",
      JSON.stringify(await gql("{systemStatus{databasePath configPath} version{version}}")),
    );
    const job = (await gql("mutation{metadataScan(input:{})}")).metadataScan;
    await until(
      async () => {
        const j = (await gql("query($i:ID!){findJob(input:{id:$i}){status}}", { i: job })).findJob;
        return !j || j.status === "FINISHED";
      },
      "scan",
      60000,
    );
    dev = (await gql('{__type(name:"Query"){fields{name}}}')).__type.fields.some(
      (f) => f.name === "pendingStashBoxFingerprintCount",
    );
    const ss = await scenes();
    assert.equal(ss.length, 12);
    for (const s of ss) {
      const k = +s.files[0].basename.match(/\d+/)[0];
      K[s.id] = k;
      ID[k] = s.id;
      for (const f of s.files[0].fingerprints) byHash[f.value] = k;
    }
    fs.writeFileSync("/rig/ids.json", JSON.stringify(K));
    perf = (await gql('mutation{performerCreate(input:{name:"Local A"}){id}}')).performerCreate.id;
    await gql("mutation($b:[StashBoxInput!]){configureGeneral(input:{stashBoxes:$b}){databasePath}}", {
      b: [{ endpoint: EP, api_key: "x", name: "fake", max_requests_per_minute: 6000 }],
    });
    await gql('mutation{configureUISetting(key:"lastNoteSeen",value:99999999)}');
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ["--no-sandbox"] });
    const only = process.argv[2];
    const shard = +process.argv[3] || 0,
      shards = +process.argv[4] || 1;
    let ti = 0;
    for (const [n, f] of Object.entries(T)) {
      if (only && !n.includes(only)) continue;
      if (ti++ % shards !== shard) continue;
      if (n.startsWith(dev ? "CONTROL" : "DEVELOP")) {
        console.log("SKIP", n);
        continue;
      }
      await reset();
      const t = Date.now();
      let p;
      try {
        p = await f();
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
  } catch (e) {
    fails++;
    console.log("SETUP FAIL", e.stack, fs.readFileSync("/rig/stash.log", "utf8").slice(-2500));
  }
  await browser?.close();
  st.kill("SIGTERM");
  process.exit(fails ? 1 : 0);
})();
