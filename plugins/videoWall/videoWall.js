(function () {
  "use strict";
  const Api = window.PluginApi;
  const Core = window.VideoWallCore;
  const Second = window.VideoWallSecond;
  const { React } = Api;
  const { Apollo, Bootstrap, Intl, ReactRouterDOM, FontAwesomeSolid: Icons } = Api.libraries;
  const { Button, ButtonGroup, Form, Nav } = Bootstrap;
  const { useEffect, useRef, useState } = React;
  const { gql } = Apollo;
  const h = React.createElement;

  // Not under /plugin/: Stash's server answers that itself, so reloading the page would give "Not Found".
  const PATH = "/video-wall";
  const STORE_KEY = "videoWall";

  // Browsers allow six connections to a server, and each picture can hold one. More than four would block the rest.
  const SIZES = [2, 4];
  const PACES = [3, 5, 10, 15, 30, 60]; // Seconds
  // Where the small pictures go
  const LAYOUTS = [
    ["right", "Right"],
    ["left", "Left"],
    ["below", "Below"],
    ["inside", "Inside"],
  ];
  const isLayout = (name) => LAYOUTS.some(([l]) => l === name);
  // What it fills when it starts
  const SCREENS = [
    ["page", "This page"],
    ["full", "Full screen"],
    ["two", "Two monitors"],
  ];
  const isScreen = (name) => SCREENS.some(([s]) => s === name);
  const DEFAULTS = { tags: [], size: 4, layout: "right", screen: "page", pace: 10, sound: true };

  const STREAM_TIMEOUT = 30000;
  const STALL_CUT = 3000; // The big picture stands still for this long: cut to another.
  const STALL_TIMEOUT = 30000; // Any picture stands still for this long: replace it.
  const MAX_FAILURES = 5; // In a row for one picture, before it takes a break.
  const RETRY_AFTER = 15000;
  const MAX_PUT_OFF = 3; // Scenes to pass over, looking for one that doesn't need transcoding.
  const FADE = 400; // From preview to video, as in the CSS
  const OSD_TIME = 4000;
  const NOTICE_TIME = 10000;

  const client = () => Api.utils.StashService.getClient();
  const Icon = (props) => h(Api.components.Icon, props);

  // ---- Data
  const GET_TAG = gql`
    query VideoWallTag($id: ID!) {
      findTag(id: $id) {
        id
        name
        aliases
      }
    }
  `;
  const GET_SCENES = gql`
    query VideoWallScenes($filter: FindFilterType, $scene_filter: SceneFilterType) {
      findScenes(filter: $filter, scene_filter: $scene_filter) {
        scenes {
          id
          files {
            duration
          }
        }
      }
    }
  `;
  const GET_SCENE = gql`
    query VideoWallScene($id: ID!) {
      findScene(id: $id) {
        id
        title
        files {
          basename
        }
        studio {
          id
          name
        }
        performers {
          id
          name
        }
        paths {
          screenshot
          preview
        }
        sceneStreams {
          url
          mime_type
          label
        }
      }
    }
  `;

  // Kept out of Apollo's cache: these are partial scenes, and a whole library of them can be large.
  async function query(q, variables) {
    const { data } = await client().query({ query: q, variables, fetchPolicy: "no-cache" });
    return data;
  }

  async function loadScenes(tagIds) {
    const data = await query(GET_SCENES, {
      filter: { per_page: -1 },
      scene_filter: tagIds.length ? { tags: { value: tagIds, modifier: "INCLUDES", depth: -1 } } : {},
    });
    return data.findScenes.scenes
      .map((s) => ({ id: s.id, duration: s.files.length ? s.files[0].duration : 0 }))
      .filter((s) => s.duration > 0);
  }

  const sceneTitle = (scene) => scene.title || (scene.files[0] && scene.files[0].basename) || `#${scene.id}`;

  // ---- Settings kept in this browser
  function readStore() {
    try {
      return JSON.parse(localStorage.getItem(STORE_KEY)) || {};
    } catch {
      return {};
    }
  }
  function writeStore(values) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ ...readStore(), ...values }));
    } catch {
      // Private browsing. The settings then last until the page closes.
    }
  }

  // ---- Playback
  // Loads a stream, paused at the given second. Rejects if it can't play, or when the signal aborts.
  function openStream(video, stream, at, signal) {
    return new Promise((resolve, reject) => {
      const local = new AbortController();
      const settle = (fn) => {
        clearTimeout(timer);
        local.abort();
        fn();
      };
      const timer = setTimeout(() => settle(reject), STREAM_TIMEOUT);
      const on = (target, name, fn) => target.addEventListener(name, fn, { signal: local.signal });
      const ready = () => !video.seeking && video.readyState >= 3 && settle(resolve);
      on(signal, "abort", () => settle(reject));
      on(video, "error", () => settle(reject));
      on(video, "loadedmetadata", () => {
        // The browser can play the sound but not the picture.
        if (!video.videoWidth) return settle(reject);
        if (stream.seekable) video.currentTime = at;
      });
      on(video, "canplay", ready);
      on(video, "seeked", ready);
      if (stream.seekable) {
        video.src = stream.url;
      } else {
        const url = new URL(stream.url, location.href);
        url.searchParams.set("start", at.toFixed(2));
        video.src = url.href;
      }
      video.load();
    });
  }

  // Plays scenes on all the <video>s and decides which one is big. Calls onChange with its state:
  //   status: loading | playing | paused | failed
  //   places: indexes of the pictures by where they are. The first is the big one.
  //   tiles: for each picture { scene, ready }. Until it's ready, the scene's preview plays.
  //   held: no cuts until released, soundBlocked: the browser only allowed it without sound
  function createDirector(videos, previews, scenes, options, onChange) {
    const safari = /^((?!chrome|chromium|android|crios|fxios).)*safari/i.test(navigator.userAgent);
    const picker = Core.createPicker(scenes);
    const needsLive = new Set(); // Scenes that only play transcoded
    const tiles = videos.map((video, index) => ({
      index,
      video,
      preview: previews[index], // A second <video>, behind the first
      id: null, // The scene that's on or loading
      scene: null,
      ready: false,
      live: false,
      since: 0, // When it came on
      at: 0, // Seconds into the scene where it starts
      offset: 0, // Seconds into the scene where the stream starts
      load: null, // Aborted to drop the current stream
      restAt: 0, // When it gave up finding something that plays
      moved: { time: 0, at: 0 },
    }));
    const places = tiles.map((t) => t.index);
    const big = () => tiles[places[0]];
    let { pace, volume, muted } = options;
    let paused = false;
    let hidden = false; // Paused because the page is out of sight
    let held = false;
    let wanted = false; // Cut as soon as another picture is ready.
    let picked = null; // Cut to this picture as soon as it's ready.
    let elapsed = 0; // Milliseconds since the last cut
    let lastTick = Date.now();
    let soundBlocked = false;
    let status = "loading";
    let destroyed = false;

    function emit() {
      if (destroyed) return;
      if (status !== "failed") status = paused ? "paused" : big().ready ? "playing" : "loading";
      onChange({
        status,
        places: [...places],
        tiles: tiles.map(({ scene, ready }) => ({ scene, ready })),
        held,
        soundBlocked,
      });
    }

    // Also makes Stash stop transcoding.
    function stop(tile) {
      if (tile.load) tile.load.abort();
      Object.assign(tile, { load: null, id: null, scene: null, ready: false, live: false });
      if (tile.video.hasAttribute("src")) {
        tile.video.removeAttribute("src");
        tile.video.load();
      }
      hidePreview(tile);
    }

    function showPreview(tile, { paths }) {
      const { preview } = tile;
      // The still shows until the preview has loaded, or instead of it if Stash hasn't generated one.
      if (paths.screenshot) preview.poster = paths.screenshot;
      if (!paths.preview) return;
      preview.src = paths.preview;
      if (!paused) preview.play().catch(() => {});
    }
    function hidePreview({ preview }) {
      preview.removeAttribute("poster");
      if (!preview.hasAttribute("src")) return;
      preview.removeAttribute("src");
      preview.load();
    }

    // Returns "ok", "failed" or "busy": it needs transcoding, and there's enough of that going on.
    async function tryScene(tile, { id, duration }, mayGoLive, signal) {
      let scene;
      try {
        scene = (await query(GET_SCENE, { id })).findScene;
      } catch {
        return "failed";
      }
      if (!scene || signal.aborted) return "failed"; // Deleted since the list was loaded, or replaced
      const at = Core.startAt(duration);
      for (const stream of Core.pickStreams(scene.sceneStreams, safari)) {
        if (stream.live) {
          needsLive.add(id);
          if (!mayGoLive()) return "busy";
        } else if (needsLive.has(id)) {
          continue;
        }
        tile.live = stream.live;
        // Before the preview, so that it's first in line for a connection.
        const opening = openStream(tile.video, stream, at, signal);
        if (tile.scene !== scene) {
          Object.assign(tile, { scene, at });
          hidePreview(tile);
          showPreview(tile, scene);
          emit();
        }
        try {
          await opening;
          tile.offset = stream.seekable ? 0 : at;
          return "ok";
        } catch {
          if (signal.aborted) return "failed";
        }
      }
      return "failed";
    }

    // Puts a new scene in a picture.
    async function fill(tile) {
      const last = tile.id;
      stop(tile);
      const { signal } = (tile.load = new AbortController());
      tile.restAt = 0;
      emit();
      let putOff = 0;
      let failures = 0;
      const mayGoLive = () => putOff >= MAX_PUT_OFF || !tiles.some((t) => t !== tile && t.live);
      while (failures < MAX_FAILURES) {
        const next = picker.next(new Set(tiles.filter((t) => t !== tile).map((t) => t.id)), last);
        if (!next) break;
        tile.id = next.id;
        tile.live = false;
        const result = needsLive.has(next.id) && !mayGoLive() ? "busy" : await tryScene(tile, next, mayGoLive, signal);
        if (signal.aborted) return;
        if (result === "ok") return arrive(tile, signal);
        if (result === "busy") putOff++;
        else {
          failures++;
          picker.drop(next.id);
        }
      }
      stop(tile);
      tile.restAt = Date.now();
      if (tiles.every((t) => t.restAt)) status = "failed";
      emit();
    }

    function arrive(tile, signal) {
      tile.ready = true;
      tile.since = Date.now();
      tile.moved = { time: -1, at: Date.now() };
      tile.video.addEventListener("error", () => lose(tile), { signal });
      if (!big().ready) show(tile);
      else if (picked === tile) cut(tile.index);
      else applySound();
      if (!paused) play(tile);
      setTimeout(() => !signal.aborted && hidePreview(tile), FADE);
      emit();
    }

    function play(tile) {
      const silent = tile.video.muted;
      tile.video.play().catch((e) => {
        if (destroyed || !tile.ready || e.name !== "NotAllowedError") return;
        if (silent) return pause(); // Not even without sound
        soundBlocked = true;
        applySound();
        resume();
      });
    }

    // Only the big picture has sound.
    function applySound() {
      for (const t of tiles) {
        const silent = t !== big() || muted || soundBlocked;
        t.video.volume = volume;
        if (t.video.muted === silent) continue;
        t.video.muted = silent;
        // Browsers that block sound pause the video here, and say why when it's asked to play.
        if (!silent && t.ready && !paused) play(t);
      }
    }

    // Trades places with the big picture.
    function show(tile) {
      const place = places.indexOf(tile.index);
      [places[0], places[place]] = [places[place], places[0]];
      elapsed = 0;
      wanted = false;
      picked = null;
      held = false;
      applySound();
      emit();
    }

    // To a given picture, or the director's choice. Returns false when none is ready.
    function cut(index) {
      const before = big();
      if (index === undefined) {
        const now = Date.now();
        const waiting = tiles.filter((t) => t !== before && t.ready && now - t.moved.at < STALL_CUT);
        index = Core.pickTurn(waiting);
      }
      if (index < 0 || tiles[index] === before || !tiles[index].ready) return false;
      show(tiles[index]);
      fill(before); // It has had its turn.
      return true;
    }

    // A picture broke or reached its end.
    function lose(tile) {
      if (destroyed || !tile.ready) return;
      if (tile !== big() || !cut()) fill(tile);
    }

    function pause() {
      paused = true;
      for (const t of tiles) {
        t.video.pause();
        t.preview.pause();
      }
      emit();
    }
    function resume() {
      paused = false;
      hidden = false;
      lastTick = Date.now();
      for (const t of tiles) {
        t.moved.at = Date.now();
        if (t.ready) play(t);
        else if (t.preview.hasAttribute("src")) t.preview.play().catch(() => {});
      }
      emit();
    }

    function tick() {
      const now = Date.now();
      const passed = now - lastTick;
      lastTick = now;
      if (paused || status === "failed") return;
      for (const t of tiles) {
        if (t.restAt && now - t.restAt > RETRY_AFTER) fill(t);
        if (!t.ready) continue;
        if (t.video.currentTime !== t.moved.time) t.moved = { time: t.video.currentTime, at: now };
        if (t.video.ended || now - t.moved.at > STALL_TIMEOUT) lose(t);
        else if (t.video.paused) play(t); // Some browsers pause silent videos to save power.
      }
      if (!big().ready) return;
      const still = now - big().moved.at;
      if (still < 500) elapsed += passed;
      if (wanted || (!held && (elapsed >= pace * 1000 || still > STALL_CUT))) cut();
    }
    const ticker = setInterval(tick, 50);

    // The browser can pause and play it too, for example from a headset button.
    const events = new AbortController();
    for (const t of tiles) {
      const on = (name, fn) => t.video.addEventListener(name, fn, { signal: events.signal });
      on("pause", () => t === big() && t.ready && t.video.paused && !t.video.ended && !paused && pause());
      on("play", () => t === big() && t.ready && !t.video.paused && paused && resume());
    }
    // Nobody is watching, so spare the server.
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden && !paused) {
          hidden = true;
          pause();
        } else if (!document.hidden && hidden) resume();
      },
      { signal: events.signal },
    );

    for (const v of [...videos, ...previews]) v.muted = true; // Until it's big, and previews always
    tiles.forEach(fill);

    return {
      cut() {
        if (paused) resume();
        if (!cut()) wanted = true;
      },
      // place: where the small picture is, from 1
      pick(place) {
        if (place >= places.length) return;
        if (paused) resume();
        if (!cut(places[place])) picked = tiles[places[place]];
      },
      toggleHold() {
        held = !held;
        wanted = false;
        elapsed = 0; // Once released, it gets a full turn.
        emit();
      },
      togglePause() {
        if (paused) resume();
        else pause();
      },
      setPace(seconds) {
        pace = seconds;
      },
      setSound(v, m) {
        volume = v;
        muted = m;
        soundBlocked = false;
        applySound();
        emit();
      },
      // For the second window
      small: () =>
        places.slice(1).map((i) => {
          const { video, preview, ready, scene } = tiles[i];
          return {
            video,
            preview,
            ready,
            title: scene ? `${sceneTitle(scene)}${ready ? "" : " (loading)"}` : "",
            cover: scene && scene.paths.screenshot,
          };
        }),
      progress: () => (held ? 0 : Math.min(1, elapsed / (pace * 1000))),
      position: () => (big().ready ? big().offset + big().video.currentTime : big().at),
      destroy() {
        destroyed = true;
        clearInterval(ticker);
        events.abort();
        tiles.forEach(stop);
      },
    };
  }

  // ---- The wall
  function Wall({ scenes, options, change, onRetry, onChange }) {
    const { size, pace, layout } = options;
    const [state, setState] = useState(() => ({
      status: "loading",
      places: Array.from({ length: size }, (_, i) => i),
      tiles: Array.from({ length: size }, () => ({ scene: null, ready: false })),
      held: false,
      soundBlocked: false,
    }));
    const [volume, setVolume] = useState(() => readStore().volume ?? 1);
    const [muted, setMuted] = useState(!options.sound);
    const [awake, setAwake] = useState(true);
    const [split, setSplit] = useState(false); // The small pictures are in a second window.
    const [blocked, setBlocked] = useState(false);
    const second = useRef(null); // Closes that window, or "opening"
    const gone = useRef(false);
    const stage = useRef(null);
    const videos = useRef([]);
    const previews = useRef([]);
    const bar = useRef(null);
    const director = useRef(null);
    const sleepTimer = useRef(null);

    const failed = state.status === "failed";
    const { scene } = state.tiles[state.places[0]];

    function wake() {
      setAwake(true);
      clearTimeout(sleepTimer.current);
      sleepTimer.current = setTimeout(() => setAwake(false), OSD_TIME);
    }

    useEffect(() => {
      const d = createDirector(videos.current, previews.current, scenes, { pace, volume, muted }, setState);
      director.current = d;
      wake();
      // The click on Start still counts as permission.
      if (options.screen === "full" && !document.fullscreenElement) toggleFullscreen();
      if (options.screen === "two") toggleSecond();
      const timer = setInterval(() => {
        if (bar.current) bar.current.style.width = `${d.progress() * 100}%`;
      }, 100);
      return () => {
        clearInterval(timer);
        clearTimeout(sleepTimer.current);
        gone.current = true;
        if (typeof second.current === "function") second.current();
        d.destroy();
      };
    }, []);

    function changeSound(v, m) {
      const value = Math.round(Math.min(1, Math.max(0, v)) * 20) / 20;
      director.current.setSound(value, m);
      setVolume(value);
      setMuted(m);
      writeStore({ volume: value });
      wake();
    }
    const silent = muted || state.soundBlocked || volume === 0;
    const toggleMute = () => changeSound(silent && volume === 0 ? 0.5 : volume, !silent);
    function changePace(step) {
      const value = PACES[PACES.indexOf(pace) + step];
      if (value) {
        director.current.setPace(value);
        change({ pace: value });
      }
      wake();
    }
    function nextLayout() {
      const index = LAYOUTS.findIndex(([l]) => l === layout);
      change({ layout: LAYOUTS[(index + 1) % LAYOUTS.length][0] });
      wake();
    }
    function act(name, ...args) {
      director.current[name](...args);
      wake();
    }
    function toggleFullscreen() {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (stage.current.requestFullscreen) stage.current.requestFullscreen().catch(() => {});
    }

    async function toggleSecond() {
      if (second.current === "opening") return;
      if (second.current) return second.current();
      second.current = "opening";
      setBlocked(false);
      const close = await Second.open({
        stage: stage.current,
        getTiles: () => director.current.small(),
        onKey: (e) => onKey.current(e),
        onPick: (place) => act("pick", place),
        onClose: () => {
          second.current = null;
          if (!gone.current) setSplit(false);
        },
      });
      second.current = close;
      if (gone.current) return close && close();
      setSplit(!!close);
      if (close) return;
      setBlocked(true);
      setTimeout(() => !gone.current && setBlocked(false), NOTICE_TIME);
    }

    // Listens before Stash's own shortcuts do.
    const onKey = useRef(null);
    onKey.current = (e) => {
      if (failed || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".modal.show")) return;
      const target = e.target instanceof Element ? e.target : document.body;
      const isSlider = target.matches("input[type=range]");
      if (!isSlider && target.closest("input, select, textarea, [contenteditable=true]")) return;
      const actions = {
        ArrowRight: () => act("cut"),
        h: () => act("toggleHold"),
        ArrowUp: () => changeSound(volume + 0.05, false),
        ArrowDown: () => changeSound(volume - 0.05, false),
        "+": () => changePace(1),
        "-": () => changePace(-1),
        l: () => !split && nextLayout(),
        w: toggleSecond,
        m: toggleMute,
        f: toggleFullscreen,
      };
      let action = actions[e.key];
      if (/^[1-9]$/.test(e.key) && Number(e.key) < size) action = () => act("pick", Number(e.key));
      // On a button or link, the space bar presses it.
      if (e.key === " " && !target.closest("button, a")) action = () => act("togglePause");
      if (!action) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat || e.key === "ArrowUp" || e.key === "ArrowDown") action();
    };
    useEffect(() => {
      const listener = (e) => onKey.current(e);
      window.addEventListener("keydown", listener, true);
      return () => window.removeEventListener("keydown", listener, true);
    }, []);

    const button = (title, icon, onClick, props) =>
      h(Button, { className: "minimal", title, "aria-label": title, onClick, ...props }, h(Icon, { icon }));

    return h(
      "div",
      {
        id: "videowall-stage",
        ref: stage,
        className: `videowall-${size} videowall-${split ? "inside videowall-split" : layout}${awake || state.status !== "playing" ? "" : " videowall-idle"}`,
        "data-status": state.status,
        onMouseMove: wake,
        onTouchStart: wake,
      },
      // The pictures stay where they are in the page, and only trade places on the screen. Moving them would stop them.
      state.tiles.map((tile, i) => {
        const place = state.places.indexOf(i);
        return h(
          "div",
          {
            key: i,
            className: `videowall-tile videowall-place-${place}`,
            "data-ready": tile.ready,
            title: place && tile.scene ? sceneTitle(tile.scene) : undefined,
            onClick: (e) => {
              if (place) act("pick", place);
              // A tap on the big picture only shows the controls.
              else if (e.nativeEvent.pointerType !== "touch") act("togglePause");
            },
          },
          h("video", {
            ref: (v) => {
              previews.current[i] = v;
            },
            className: "videowall-preview",
            preload: "auto",
            loop: true,
            playsInline: true,
            disableRemotePlayback: true,
          }),
          h("video", {
            ref: (v) => {
              videos.current[i] = v;
            },
            className: "videowall-main",
            preload: "auto",
            playsInline: true,
            disableRemotePlayback: true,
          }),
          !tile.ready && !failed && h("div", { className: "videowall-loading", role: place ? undefined : "status" }, "Loading…"),
          place > 0 && !failed && h("span", { className: "videowall-number videowall-osd" }, place),
        );
      }),
      failed
        ? h(
            "div",
            { className: "videowall-failed" },
            h("h4", null, "The wall stopped"),
            h("p", null, "None of the scenes it tried would play in your browser."),
            h(Button, { id: "videowall-retry", onClick: onRetry }, "Try again"),
            " ",
            h(Button, { variant: "secondary", onClick: onChange }, "Change the wall"),
          )
        : h(
            "div",
            { className: "videowall-overlay" },
            state.held && h("div", { id: "videowall-held" }, h(Icon, { icon: Icons.faLock }), " Holding"),
            blocked &&
              h(
                "div",
                { id: "videowall-blocked", role: "status" },
                "Your browser blocked the second window. Allow pop-ups for this page, then press W to try again.",
              ),
            state.soundBlocked &&
              h(
                Button,
                { id: "videowall-sound", onClick: () => changeSound(volume, false) },
                h(Icon, { icon: Icons.faVolumeXmark }),
                " Turn on sound",
              ),
            h(
              "div",
              { className: "videowall-bottom videowall-osd" },
              h(
                "div",
                { className: "videowall-info" },
                scene &&
                  h(
                    ReactRouterDOM.Link,
                    {
                      to: () => `/scenes/${scene.id}?t=${Math.floor(director.current ? director.current.position() : 0)}`,
                      className: "videowall-scene",
                      title: "Open this scene",
                    },
                    sceneTitle(scene),
                  ),
                scene &&
                  h(
                    "div",
                    null,
                    [scene.studio && scene.studio.name, scene.performers.map((p) => p.name).join(", ")]
                      .filter(Boolean)
                      .join(" · "),
                  ),
              ),
              h(
                "div",
                { className: "videowall-controls" },
                button(
                  state.status === "paused" ? "Play" : "Pause",
                  state.status === "paused" ? Icons.faPlay : Icons.faPause,
                  () => act("togglePause"),
                ),
                button("Cut now", Icons.faForwardStep, () => act("cut"), { id: "videowall-cut" }),
                button(state.held ? "Let go" : "Hold this one", state.held ? Icons.faLock : Icons.faLockOpen, () => act("toggleHold"), {
                  id: "videowall-hold",
                  "aria-pressed": state.held,
                }),
                button("Cut more often", Icons.faMinus, () => changePace(-1), { disabled: pace === PACES[0] }),
                h("span", { id: "videowall-pace", title: "Time between cuts" }, `${pace} s`),
                button("Cut less often", Icons.faPlus, () => changePace(1), { disabled: pace === PACES[PACES.length - 1] }),
                button(silent ? "Unmute" : "Mute", silent ? Icons.faVolumeXmark : Icons.faVolumeHigh, toggleMute, {
                  id: "videowall-mute",
                }),
                h("input", {
                  type: "range",
                  min: 0,
                  max: 1,
                  step: 0.05,
                  value: silent ? 0 : volume,
                  "aria-label": "Volume",
                  onChange: (e) => changeSound(Number(e.target.value), false),
                }),
                button("Move the small pictures", Icons.faTableColumns, nextLayout, {
                  id: "videowall-layout",
                  disabled: split,
                }),
                button(split ? "Back to one monitor" : "Use two monitors", Icons.faDisplay, toggleSecond, {
                  id: "videowall-second",
                  "aria-pressed": split,
                }),
                button("Change the wall", Icons.faSliders, onChange, { id: "videowall-edit" }),
                button("Full screen", Icons.faExpand, toggleFullscreen),
              ),
              h("div", { className: "videowall-bar" }, h("div", { ref: bar })),
            ),
          ),
    );
  }

  // ---- Choosing what goes on the wall
  function Choice({ id, label, values, value, onChange, help }) {
    return h(
      Form.Group,
      null,
      h(Form.Label, null, label),
      h(
        "div",
        null,
        h(
          ButtonGroup,
          { id, "aria-label": label },
          values.map(([v, text]) =>
            h(
              Button,
              {
                key: String(v),
                variant: v === value ? "primary" : "secondary",
                "aria-pressed": v === value,
                onClick: () => onChange(v),
              },
              text,
            ),
          ),
        ),
      ),
      help && h(Form.Text, { className: "text-muted" }, help),
    );
  }

  function summary(scenes, tags) {
    if (scenes.length) return `${scenes.length} ${scenes.length === 1 ? "scene" : "scenes"} to choose from.`;
    return tags.length ? "No scenes have these tags." : "Your library has no scenes yet.";
  }

  function Setup({ options, change, scenes, error, onRetry, onStart }) {
    const intl = Intl.useIntl();
    const loading = Api.hooks.useLoadComponents([Api.loadableComponents.Tags]);
    return h(
      "div",
      { id: "videowall-setup" },
      h("h2", null, "Video wall"),
      h("p", null, "Several scenes play at once, and they take turns on the big picture."),
      h(
        Form.Group,
        null,
        h(Form.Label, null, intl.formatMessage({ id: "tags" })),
        loading || !options.tags
          ? h("div", null, "Loading…")
          : h(Api.components.TagSelect, {
              isMulti: true,
              creatable: false,
              values: options.tags,
              onSelect: (tags) => change({ tags }),
            }),
        h(Form.Text, { className: "text-muted" }, "Scenes with any of these tags. Leave empty to use your whole library."),
      ),
      h(Choice, {
        id: "videowall-size",
        label: "Videos at once",
        values: SIZES.map((n) => [n, n]),
        value: options.size,
        onChange: (size) => change({ size }),
        help: "Two is easier on your server and browser.",
      }),
      h(Choice, {
        id: "videowall-layout-choice",
        label: "Small pictures",
        values: LAYOUTS,
        value: options.layout,
        onChange: (layout) => change({ layout }),
        help: "Beside, below or inside the big picture. On an upright screen, right and left go below it.",
      }),
      h(Choice, {
        id: "videowall-screen-choice",
        label: "Show it on",
        values: SCREENS,
        value: options.screen,
        onChange: (screen) => change({ screen }),
        help: "With two monitors, one gets the big picture and the other gets the small ones, in a window of its own.",
      }),
      h(Choice, {
        id: "videowall-sound-choice",
        label: "Sound",
        values: [
          [true, "On"],
          [false, "Off"],
        ],
        value: options.sound,
        onChange: (sound) => change({ sound }),
        help: "You hear the big picture only.",
      }),
      h(Choice, {
        id: "videowall-pace-choice",
        label: "Seconds between cuts",
        values: PACES.map((s) => [s, s]),
        value: options.pace,
        onChange: (pace) => change({ pace }),
      }),
      error
        ? h(
            "p",
            { className: "text-danger" },
            `Can't load your scenes: ${error} `,
            h(Button, { variant: "secondary", size: "sm", onClick: onRetry }, "Try again"),
          )
        : h("p", { id: "videowall-summary", role: "status" }, scenes ? summary(scenes, options.tags) : "Looking for scenes…"),
      h(
        Button,
        { id: "videowall-start", size: "lg", disabled: !scenes || !scenes.length, onClick: onStart },
        h(Icon, { icon: Icons.faPlay }),
        " Start",
      ),
    );
  }

  function readOptions() {
    const { size, layout, screen, pace, sound } = readStore();
    return {
      tags: null, // Until their names are loaded
      size: SIZES.includes(size) ? size : DEFAULTS.size,
      layout: isLayout(layout) ? layout : DEFAULTS.layout,
      screen: isScreen(screen) ? screen : DEFAULTS.screen,
      pace: PACES.includes(pace) ? pace : DEFAULTS.pace,
      sound: typeof sound === "boolean" ? sound : DEFAULTS.sound,
    };
  }

  function Page() {
    const [options, setOptions] = useState(readOptions);
    const [scenes, setScenes] = useState(null);
    const [error, setError] = useState(null);
    const [attempt, setAttempt] = useState(0);
    const [run, setRun] = useState(0); // 0: choosing. Each new number is a new wall.
    const change = (values) => setOptions((o) => ({ ...o, ...values }));

    useEffect(() => {
      const title = document.title;
      document.title = "Video wall | Stash";
      return () => {
        document.title = title;
      };
    }, []);

    // Look up last time's tags, as they may have been renamed or deleted since.
    useEffect(() => {
      if (options.tags) return;
      let gone = false;
      Promise.all((readStore().tags || DEFAULTS.tags).map((id) => query(GET_TAG, { id }).then((d) => d.findTag))).then(
        (tags) => !gone && change({ tags: tags.filter(Boolean) }),
        (e) => !gone && setError(e.message),
      );
      return () => {
        gone = true;
      };
    }, [attempt]);

    const tagKey = options.tags && options.tags.map((t) => t.id).join();
    useEffect(() => {
      if (!options.tags) return;
      let gone = false;
      setScenes(null);
      setError(null);
      loadScenes(options.tags.map((t) => t.id)).then(
        (s) => !gone && setScenes(s),
        (e) => !gone && setError(e.message),
      );
      return () => {
        gone = true;
      };
    }, [tagKey, attempt]);

    useEffect(() => {
      if (!options.tags) return;
      writeStore({ ...options, tags: options.tags.map((t) => t.id) });
    }, [options]);

    if (run) {
      return h(Wall, {
        key: run,
        scenes,
        options,
        change,
        onRetry: () => setRun(run + 1),
        onChange: () => {
          if (document.fullscreenElement) document.exitFullscreen();
          setRun(0);
        },
      });
    }
    return h(Setup, {
      options,
      change,
      scenes,
      error,
      onRetry: () => {
        setError(null);
        setAttempt((n) => n + 1);
      },
      onStart: () => setRun(1),
    });
  }

  // ---- Menu item
  function MenuItem() {
    const { pathname } = ReactRouterDOM.useLocation();
    return h(
      Nav.Link,
      { as: "div", eventKey: PATH, className: "col-4 col-sm-3 col-md-2 col-lg-auto" },
      h(
        Button,
        {
          as: ReactRouterDOM.Link,
          to: PATH,
          id: "videowall-menu",
          className:
            "minimal p-4 p-xl-2 d-flex d-xl-inline-block flex-column justify-content-between align-items-center" +
            (pathname === PATH ? " active" : ""),
        },
        h(Icon, { icon: Icons.faTableCellsLarge, className: "nav-menu-icon d-block d-xl-inline mb-2 mb-xl-0" }),
        h("span", null, "Video wall"),
      ),
    );
  }

  Api.register.route(PATH, Page);
  Api.patch.before("MainNavBar.MenuItems", (props) => [
    { ...props, children: h(React.Fragment, null, props.children, h(MenuItem)) },
  ]);
})();
