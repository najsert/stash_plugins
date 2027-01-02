(function () {
  "use strict";
  const Api = window.PluginApi;
  const Core = window.MixtapeCore;
  const { React } = Api;
  const { Apollo, Bootstrap, Intl, ReactRouterDOM, FontAwesomeSolid: Icons } = Api.libraries;
  const { Button, ButtonGroup, Form, Nav } = Bootstrap;
  const { useEffect, useMemo, useRef, useState } = React;
  const { gql } = Apollo;
  const h = React.createElement;

  // Not under /plugin/: Stash's server answers that itself, so reloading the page would give "Not Found".
  const PATH = "/mixtape";
  const STORE_KEY = "mixtape";

  const LENGTHS = [5, 10, 20, 30, 60, 90]; // Minutes
  const CLIP_LENGTHS = [5, 10, 20, 30, 60, 120, 300]; // Seconds
  const STARTS = [0, 5, 10, 20, 30, 60, 120, 300, 600]; // Seconds after the marker
  const DEFAULTS = { tags: [], minutes: 20, clip: 30 }; // clip: the longest

  const STREAM_TIMEOUT = 30000;
  const STALL_TIMEOUT = 30000;
  const CUE_AHEAD = 15; // Seconds before a clip ends to start loading the next one.
  const FADE = 400;
  const MAX_FAILURES = 5; // In a row, before giving up.
  const OSD_TIME = 4000;

  const client = () => Api.utils.StashService.getClient();
  const Icon = (props) => h(Api.components.Icon, props);

  // ---- Data
  const GET_TAG = gql`
    query MixtapeTag($id: ID!) {
      findTag(id: $id) {
        id
        name
        aliases
      }
    }
  `;
  const GET_MARKERS = gql`
    query MixtapeMarkers($filter: FindFilterType, $marker_filter: SceneMarkerFilterType) {
      findSceneMarkers(filter: $filter, scene_marker_filter: $marker_filter) {
        scene_markers {
          id
          title
          seconds
          end_seconds
          primary_tag {
            id
            name
          }
          scene {
            id
            files {
              duration
            }
          }
        }
      }
    }
  `;
  const GET_SCENE = gql`
    query MixtapeScene($id: ID!) {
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
        sceneStreams {
          url
          mime_type
          label
        }
      }
    }
  `;

  // Kept out of Apollo's cache: these are partial objects, and there can be a lot of markers.
  async function query(q, variables) {
    const { data } = await client().query({ query: q, variables, fetchPolicy: "no-cache" });
    return data;
  }

  // One list of markers for each tag, so that the mix can share its time between them. Without tags, all markers.
  function loadPools(tagIds) {
    const filters = tagIds.length
      ? tagIds.map((id) => ({ tags: { value: [id], modifier: "INCLUDES", depth: -1 } }))
      : [{}];
    return Promise.all(
      filters.map(async (marker_filter) => {
        const data = await query(GET_MARKERS, { filter: { per_page: -1 }, marker_filter });
        return data.findSceneMarkers.scene_markers;
      }),
    );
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
  // One <video> that loads a clip and waits with its first frame ready.
  function createDeck(video, onBroken) {
    let attempt = null; // Aborted to drop the current stream.
    let position = () => 0;

    // Also makes Stash stop transcoding.
    function stop() {
      if (attempt) attempt.abort();
      attempt = null;
      if (video.hasAttribute("src")) {
        video.removeAttribute("src");
        video.load();
      }
    }

    function open(stream, at, signal) {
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
          position = () => video.currentTime;
          video.src = stream.url;
        } else {
          const url = new URL(stream.url, location.href);
          url.searchParams.set("start", at.toFixed(2));
          position = () => at + video.currentTime;
          video.src = url.href;
        }
        video.load();
      });
    }

    return {
      video,
      stop,
      position: () => position(),
      // Resolves to whether the clip can play. false as well when another load replaced this one.
      async load(loadStreams, at) {
        stop();
        const current = (attempt = new AbortController());
        try {
          for (const stream of await loadStreams()) {
            if (current.signal.aborted) return false;
            try {
              await open(stream, at, current.signal);
              video.addEventListener("error", onBroken, { signal: current.signal });
              return true;
            } catch {
              // Try the next stream.
            }
          }
        } catch {
          // Couldn't ask Stash for the streams.
        }
        return false;
      },
    };
  }

  // Plays a mix on two <video>s: one plays while the other gets the next clip ready. Calls onChange with its state:
  //   status: loading | playing | paused | ended | failed
  //   index: the clip that's on or loading, front: which <video> shows, skipped: how many clips wouldn't play
  //   soundBlocked: the browser only allowed it to start muted
  function createPlayer(videos, clips, getScene, onChange) {
    const safari = /^((?!chrome|chromium|android|crios|fxios).)*safari/i.test(navigator.userAgent);
    const decks = videos.map((v) => createDeck(v, () => decks[front].video === v && broken()));
    const dead = new Set(); // Clips that wouldn't play
    let state = { status: "loading", index: 0, front: 0, skipped: 0, soundBlocked: false };
    let front = 0;
    let playing = null; // The clip on the front deck
    let cued = null; // What's on the back deck: { index, at, ready, promise }
    let goId = 0; // Identifies the latest go(), so that earlier ones can tell they've been replaced.
    let failures = 0;
    let fade = null;
    let volume = 1;
    let muted = false;
    let moved = { position: 0, time: 0, fresh: false };
    let destroyed = false;

    function set(values) {
      if (destroyed) return;
      state = { ...state, ...values };
      onChange(state);
    }

    function applySound(progress = 1) {
      decks[front].video.volume = volume * progress;
      decks[1 - front].video.volume = volume * (1 - progress);
      for (const d of decks) d.video.muted = muted || state.soundBlocked;
    }

    function endFade() {
      if (!fade) return;
      clearInterval(fade);
      fade = null;
      decks[1 - front].stop();
      applySound();
    }
    function startFade() {
      const start = Date.now();
      applySound(0);
      fade = setInterval(() => {
        const progress = (Date.now() - start) / FADE;
        if (progress >= 1) endFade();
        else applySound(progress);
      }, 30);
    }

    function cue(index, at) {
      endFade();
      const entry = { index, at, ready: false };
      const streams = async () => {
        const scene = await getScene(clips[index].sceneId);
        return scene ? Core.pickStreams(scene.sceneStreams, safari) : []; // Deleted since the mix was made
      };
      entry.promise = decks[1 - front].load(streams, at).then((ok) => {
        if (cued !== entry) return false;
        entry.ready = ok;
        if (!ok) bury(index);
        return ok;
      });
      cued = entry;
    }
    function bury(index) {
      dead.add(index);
      failures++;
      cued = null;
      set({ skipped: dead.size });
    }

    // Plays a clip, or the first one after it that works.
    async function go(index, at = null) {
      const id = ++goId;
      for (; ; index++, at = null) {
        if (failures >= MAX_FAILURES) return halt("failed");
        if (index >= clips.length) return halt(dead.size === clips.length ? "failed" : "ended");
        if (dead.has(index)) continue;
        const start = at ?? clips[index].start;
        if (!cued || cued.index !== index || cued.at !== start) cue(index, start);
        if (!cued.ready) {
          decks[front].video.pause();
          set({ status: "loading", index });
          const ok = await cued.promise;
          if (destroyed || id !== goId) return;
          if (!ok) continue;
        }
        break;
      }
      cued = null;
      front = 1 - front;
      playing = clips[index];
      moved = { position: -1, time: Date.now(), fresh: true };
      set({ front, index });
      startFade();
      await start(id);
    }

    async function start(id) {
      const { video } = decks[front];
      const attemptPlay = () => video.play().then(() => null, (e) => e);
      let error = await attemptPlay();
      if (destroyed || id !== goId) return;
      const blocked = () => error && error.name === "NotAllowedError";
      if (blocked() && !video.muted) {
        set({ soundBlocked: true });
        for (const d of decks) d.video.muted = true;
        error = await attemptPlay();
        if (destroyed || id !== goId) return;
      }
      if (blocked()) set({ status: "paused" });
      else if (!error) set({ status: "playing" });
      else if (error.name !== "AbortError") broken(); // AbortError: paused before it got going
    }

    function halt(status) {
      goId++;
      endFade();
      cued = null;
      playing = null;
      for (const d of decks) d.stop();
      set({ status });
    }

    // The clip that's on stopped working.
    function broken() {
      if (destroyed || !playing || playing !== clips[state.index]) return;
      bury(state.index);
      go(state.index + 1);
    }

    function tick() {
      if (state.status !== "playing") return;
      const position = decks[front].position();
      const now = Date.now();
      if (position !== moved.position) {
        // Once per clip: failures while getting the next one ready must still add up.
        if (moved.fresh && moved.position >= 0) failures = 0;
        moved = { position, time: now, fresh: moved.fresh && moved.position < 0 };
      } else if (now - moved.time > STALL_TIMEOUT && !decks[front].video.ended) {
        return broken();
      }
      if (position >= playing.end || decks[front].video.ended) return go(state.index + 1);
      if (playing.end - position < CUE_AHEAD && !cued && !fade) {
        let next = state.index + 1;
        while (dead.has(next)) next++;
        if (next < clips.length && failures < MAX_FAILURES) cue(next, clips[next].start);
      }
    }
    const ticker = setInterval(tick, 50);

    // The browser can pause it too, for example from a headset button.
    for (const v of videos) {
      v.addEventListener("pause", onPause);
      v.addEventListener("play", onPlay);
    }
    function onPause(e) {
      const { video } = decks[front];
      if (e.target === video && video.paused && !video.ended && state.status === "playing") {
        endFade();
        set({ status: "paused" });
      }
    }
    function onPlay(e) {
      const { video } = decks[front];
      if (e.target === video && !video.paused && state.status === "paused") {
        moved.time = Date.now();
        set({ status: "playing" });
      }
    }

    // Seconds into the mix
    function position() {
      if (state.status === "ended") return Core.length(clips);
      const clip = clips[state.index];
      if (playing !== clip) return clip.from;
      return clip.from + Math.min(clip.end, Math.max(clip.start, decks[front].position())) - clip.start;
    }

    return {
      go,
      position,
      next: () => go(state.index + 1),
      // Back to the start of the clip, or to the one before when it has only just started.
      previous() {
        let index = state.index;
        if (position() - clips[index].from < 3) {
          do index--;
          while (dead.has(index));
        }
        return go(Math.max(0, index));
      },
      seek(time) {
        let index = clips.findIndex((c) => time < c.from + c.end - c.start);
        if (index < 0) index = clips.length - 1;
        const clip = clips[index];
        // Not so close to the end that it's over at once.
        const at = Math.min(clip.start + Math.max(0, time - clip.from), clip.end - 1);
        return go(index, at);
      },
      togglePause() {
        if (state.status === "playing") decks[front].video.pause();
        else if (state.status === "paused") start(goId);
      },
      setSound(v, m) {
        volume = v;
        muted = m;
        if (!fade) applySound();
      },
      allowSound() {
        if (!state.soundBlocked) return;
        set({ soundBlocked: false });
        applySound();
      },
      destroy() {
        destroyed = true;
        clearInterval(ticker);
        clearInterval(fade);
        for (const v of videos) {
          v.removeEventListener("pause", onPause);
          v.removeEventListener("play", onPlay);
        }
        for (const d of decks) d.stop();
      },
    };
  }

  // ---- The player's page
  function clock(seconds) {
    const s = Math.floor(seconds);
    const pad = (n) => String(n).padStart(2, "0");
    const hours = Math.floor(s / 3600);
    const minutes = Math.floor(s / 60) % 60;
    return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(s % 60)}`;
  }

  const markerTitle = (marker) => marker.title || marker.primary_tag.name;

  function Bar({ mix, time, total, onSeek }) {
    const click = (e) => {
      const box = e.currentTarget.getBoundingClientRect();
      onSeek(((e.clientX - box.left) / box.width) * total);
    };
    return h(
      "div",
      { className: `mixtape-bar${mix.length > 100 ? " mixtape-bar-dense" : ""}`, onClick: click, title: "Click to jump" },
      mix.map((c) => {
        const seconds = c.end - c.start;
        const done = Math.min(1, Math.max(0, (time - c.from) / seconds));
        return h("div", { key: c.id, style: { flexGrow: seconds } }, h("div", { style: { width: `${done * 100}%` } }));
      }),
    );
  }

  function Player({ mix, markers, stage, onAgain, onNew, onChange }) {
    const [state, setState] = useState({ status: "loading", index: 0, front: 0, skipped: 0 });
    const [details, setDetails] = useState({}); // Scene ID -> scene
    const [time, setTime] = useState(0);
    const [volume, setVolume] = useState(() => readStore().volume ?? 1);
    const [muted, setMuted] = useState(() => !!readStore().muted);
    const [awake, setAwake] = useState(true);
    const videos = [useRef(null), useRef(null)];
    const player = useRef(null);
    const sleepTimer = useRef(null);

    const total = Core.length(mix);
    const clip = mix[state.index];
    const marker = markers.get(clip.id);
    const scene = details[clip.sceneId];
    const over = state.status === "ended" || state.status === "failed";

    function wake() {
      setAwake(true);
      clearTimeout(sleepTimer.current);
      sleepTimer.current = setTimeout(() => setAwake(false), OSD_TIME);
    }

    useEffect(() => {
      const scenes = new Map();
      let gone = false;
      const getScene = (id) => {
        if (!scenes.has(id)) {
          const promise = query(GET_SCENE, { id }).then((d) => d.findScene);
          scenes.set(id, promise);
          promise.then(
            (s) => s && !gone && setDetails((all) => ({ ...all, [id]: s })),
            () => scenes.delete(id),
          );
        }
        return scenes.get(id);
      };
      const p = createPlayer(
        videos.map((v) => v.current),
        mix,
        getScene,
        setState,
      );
      player.current = p;
      p.setSound(volume, muted);
      p.go(0);
      const timer = setInterval(() => setTime(p.position()), 250);
      return () => {
        gone = true;
        clearInterval(timer);
        clearTimeout(sleepTimer.current);
        p.destroy();
      };
    }, []);
    useEffect(wake, [state.index]);

    function changeSound(v, m) {
      const value = Math.round(Math.min(1, Math.max(0, v)) * 20) / 20;
      player.current.setSound(value, m);
      player.current.allowSound();
      setVolume(value);
      setMuted(m);
      writeStore({ volume: value, muted: m });
      wake();
    }
    // When the browser blocked the sound, the button turns it on.
    const toggleMute = () => changeSound(volume, state.soundBlocked ? false : !muted);
    function act(name, ...args) {
      player.current.allowSound();
      player.current[name](...args);
      wake();
    }
    function toggleFullscreen() {
      const front = videos[state.front].current;
      if (document.fullscreenElement) document.exitFullscreen();
      else if (stage.current.requestFullscreen) stage.current.requestFullscreen().catch(() => {});
      else if (front.webkitEnterFullscreen) front.webkitEnterFullscreen(); // iPhone
    }

    // Listens before Stash's own shortcuts do.
    const onKey = useRef(null);
    onKey.current = (e) => {
      if (over || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".modal.show")) return;
      const target = e.target instanceof Element ? e.target : document.body;
      const isSlider = target.matches("input[type=range]");
      if (!isSlider && target.closest("input, select, textarea, [contenteditable=true]")) return;
      const actions = {
        ArrowRight: () => act("next"),
        ArrowLeft: () => act("previous"),
        ArrowUp: () => changeSound(volume + 0.05, false),
        ArrowDown: () => changeSound(volume - 0.05, false),
        m: toggleMute,
        f: toggleFullscreen,
      };
      let action = actions[e.key];
      // On a button or link, the space bar presses it.
      if (e.key === " " && !target.closest("button, a")) action = () => act("togglePause");
      if (!action) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      action();
    };
    useEffect(() => {
      const listener = (e) => onKey.current(e);
      window.addEventListener("keydown", listener, true);
      return () => window.removeEventListener("keydown", listener, true);
    }, []);

    const button = (title, icon, onClick, props) =>
      h(Button, { className: "minimal", title, "aria-label": title, onClick, ...props }, h(Icon, { icon }));
    const silent = muted || state.soundBlocked || volume === 0;
    const people = scene ? scene.performers.map((p) => p.name).join(", ") : "";
    const skipped =
      state.skipped > 0 && `${state.skipped} ${state.skipped === 1 ? "clip" : "clips"} wouldn't play and got skipped.`;

    return h(
      "div",
      {
        id: "mixtape-player",
        className: awake || state.status !== "playing" ? "" : "mixtape-idle",
        "data-status": state.status,
        onMouseMove: wake,
        onTouchStart: wake,
      },
      videos.map((ref, i) =>
        h("video", {
          key: i,
          ref,
          className: i === state.front && !over ? "mixtape-front" : "",
          preload: "auto",
          playsInline: true,
          disableRemotePlayback: true,
          // A tap only shows the controls.
          onClick: (e) => e.nativeEvent.pointerType !== "touch" && act("togglePause"),
        }),
      ),
      state.status === "loading" && h("div", { className: "mixtape-loading", role: "status" }, "Loading…"),
      over &&
        h(
          "div",
          { className: "mixtape-over" },
          h("h4", null, state.status === "ended" ? "That was your mix" : "The mix stopped"),
          state.status === "failed" && h("p", null, "Several clips in a row wouldn't play in your browser."),
          state.status === "ended" && skipped && h("p", null, skipped),
          h(
            "div",
            null,
            h(Button, { id: "mixtape-new", onClick: onNew }, "New mix"),
            h(Button, { id: "mixtape-again", variant: "secondary", onClick: onAgain }, "Play it again"),
            h(Button, { id: "mixtape-change", variant: "secondary", onClick: onChange }, "Change the mix"),
          ),
        ),
      !over &&
        h(
          "div",
          { className: "mixtape-osd" },
          h(
            "div",
            { className: "mixtape-bottom" },
            h(
              "div",
              { className: "mixtape-info" },
              h("div", { className: "mixtape-marker" }, markerTitle(marker)),
              scene &&
                h(
                  ReactRouterDOM.Link,
                  {
                    to: `/scenes/${scene.id}?t=${Math.floor(clip.start)}`,
                    className: "mixtape-scene",
                    title: "Open this scene",
                  },
                  sceneTitle(scene),
                ),
              h("div", null, [scene && scene.studio && scene.studio.name, people].filter(Boolean).join(" · ")),
              skipped && h("small", null, skipped),
            ),
            h(
              "div",
              { className: "mixtape-controls" },
              button("Previous clip", Icons.faBackwardStep, () => act("previous")),
              button(
                state.status === "paused" ? "Play" : "Pause",
                state.status === "paused" ? Icons.faPlay : Icons.faPause,
                () => act("togglePause"),
              ),
              button("Next clip", Icons.faForwardStep, () => act("next"), { id: "mixtape-next" }),
              button(silent ? "Unmute" : "Mute", silent ? Icons.faVolumeXmark : Icons.faVolumeHigh, toggleMute),
              h("input", {
                type: "range",
                min: 0,
                max: 1,
                step: 0.05,
                value: silent ? 0 : volume,
                "aria-label": "Volume",
                onChange: (e) => changeSound(Number(e.target.value), false),
              }),
              button("New mix", Icons.faShuffle, onNew),
              button("Change the mix", Icons.faSliders, onChange, { id: "mixtape-edit" }),
              button("Full screen", Icons.faExpand, toggleFullscreen),
            ),
            h(
              "div",
              { className: "mixtape-timeline" },
              h("span", null, clock(time)),
              h(Bar, { mix, time, total, onSeek: (t) => act("seek", t) }),
              h("span", null, clock(total)),
            ),
          ),
        ),
      !over &&
        state.soundBlocked &&
        h(
          Button,
          { id: "mixtape-sound", onClick: toggleMute },
          h(Icon, { icon: Icons.faVolumeXmark }),
          " Turn on sound",
        ),
    );
  }

  // ---- Choosing what goes in the mix
  const clipLabel = (s) => (s < 60 ? `${s} seconds` : s === 60 ? "1 minute" : `${s / 60} minutes`);

  function summary(clips, { minutes, tags, clipMin, clip }) {
    if (!clips.length) {
      return tags.length
        ? "No markers have these tags."
        : "Your library has no markers yet. Add some on a scene's Markers tab first.";
    }
    const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const scenes = new Set(clips.map((c) => c.sceneId)).size;
    const seconds = Core.expectedLength(clips, clipMin, clip);
    const about = clipMin < clip ? "about " : "";
    const found = `${count(clips.length, "clip")} from ${count(scenes, "scene")}, ${about}${clock(seconds)} in total.`;
    // Clips cut to a few seconds can leave the mix a moment short, which isn't worth mentioning.
    return seconds < minutes * 60 - 5 ? `${found} That's all there is, so the mix will be shorter than you asked.` : found;
  }

  function Setup({ options, setOptions, pools, clips, error, onRetry, onStart }) {
    const intl = Intl.useIntl();
    const loading = Api.hooks.useLoadComponents([Api.loadableComponents.Tags]);
    const change = (values) => setOptions((o) => ({ ...o, ...values }));
    const secondsSelect = (id, label, choices, value, onPick) =>
      h(
        Form.Control,
        {
          as: "select",
          className: "input-control",
          id,
          "aria-label": label,
          value,
          onChange: (e) => onPick(Number(e.target.value)),
        },
        choices.map((s) => h("option", { key: s, value: s }, clipLabel(s))),
      );
    return h(
      "div",
      { id: "mixtape-setup" },
      h("h2", null, "Mixtape"),
      h("p", null, "A continuous mix, cut from the markers in your library."),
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
        h(Form.Text, { className: "text-muted" }, "Each tag gets an equal share of the mix. Leave empty to use every marker."),
      ),
      h(
        Form.Group,
        null,
        h(Form.Label, null, "Length in minutes"),
        h(
          "div",
          null,
          h(
            ButtonGroup,
            { id: "mixtape-length", "aria-label": "Length in minutes" },
            LENGTHS.map((m) =>
              h(
                Button,
                {
                  key: m,
                  variant: m === options.minutes ? "primary" : "secondary",
                  "aria-pressed": m === options.minutes,
                  onClick: () => change({ minutes: m }),
                },
                m,
              ),
            ),
          ),
        ),
      ),
      h(
        Form.Group,
        null,
        h(Form.Label, null, "Clip length"),
        h(
          "div",
          { className: "mixtape-range" },
          secondsSelect("mixtape-clip-min", "Shortest clip", CLIP_LENGTHS, options.clipMin, (clipMin) =>
            change({ clipMin, clip: Math.max(clipMin, options.clip) }),
          ),
          h("span", null, "to"),
          secondsSelect("mixtape-clip", "Longest clip", CLIP_LENGTHS, options.clip, (clip) =>
            change({ clip, clipMin: Math.min(clip, options.clipMin) }),
          ),
        ),
        h(
          Form.Text,
          { className: "text-muted" },
          options.clipMin < options.clip
            ? "Each clip gets a random length in between, or stops where its marker ends."
            : "Every clip gets this length, or stops where its marker ends. Choose two lengths to vary it.",
        ),
      ),
      h(
        Form.Group,
        null,
        h(Form.Label, null, "Start after the marker"),
        h(
          "div",
          { className: "mixtape-range" },
          secondsSelect("mixtape-start-min", "Earliest start", STARTS, options.startMin, (startMin) =>
            change({ startMin, startMax: Math.max(startMin, options.startMax) }),
          ),
          h("span", null, "to"),
          secondsSelect("mixtape-start-max", "Latest start", STARTS, options.startMax, (startMax) =>
            change({ startMax, startMin: Math.min(startMax, options.startMin) }),
          ),
        ),
        h(
          Form.Text,
          { className: "text-muted" },
          options.startMax === 0
            ? "Every clip starts right at its marker. Choose a later time to vary it."
            : "Each clip starts at a random moment in between, or earlier if its marker is too short.",
        ),
      ),
      error
        ? h(
            "p",
            { className: "text-danger" },
            `Can't load your markers: ${error} `,
            h(Button, { variant: "secondary", size: "sm", onClick: onRetry }, "Try again"),
          )
        : h(
            "p",
            { id: "mixtape-summary", role: "status" },
            pools ? summary(clips, options) : "Looking for markers…",
          ),
      h(
        Button,
        { id: "mixtape-start", size: "lg", disabled: !pools || !clips.length, onClick: onStart },
        h(Icon, { icon: Icons.faPlay }),
        " Play",
      ),
    );
  }

  function readOptions() {
    const { minutes, ...stored } = readStore();
    const clip = CLIP_LENGTHS.includes(stored.clip) ? stored.clip : DEFAULTS.clip;
    const startMax = STARTS.includes(stored.startMax) ? stored.startMax : 0;
    return {
      tags: null, // Until their names are loaded
      minutes: LENGTHS.includes(minutes) ? minutes : DEFAULTS.minutes,
      clip,
      // Equal to the longest unless chosen: every clip then gets the same length.
      clipMin: CLIP_LENGTHS.includes(stored.clipMin) && stored.clipMin < clip ? stored.clipMin : clip,
      startMin: STARTS.includes(stored.startMin) && stored.startMin < startMax ? stored.startMin : startMax,
      startMax,
    };
  }

  function Page() {
    const [options, setOptions] = useState(readOptions);
    const [pools, setPools] = useState(null);
    const [error, setError] = useState(null);
    const [attempt, setAttempt] = useState(0);
    const [playing, setPlaying] = useState(null); // { mix, run }
    const recent = useRef(new Set());
    const stage = useRef(null); // Stays when a new mix starts, so that it can stay full screen.

    useEffect(() => {
      const title = document.title;
      document.title = "Mixtape | Stash";
      return () => {
        document.title = title;
      };
    }, []);

    // Look up last time's tags, as they may have been renamed or deleted since.
    useEffect(() => {
      if (options.tags) return;
      let gone = false;
      Promise.all((readStore().tags || DEFAULTS.tags).map((id) => query(GET_TAG, { id }).then((d) => d.findTag))).then(
        (tags) => !gone && setOptions((o) => ({ ...o, tags: tags.filter(Boolean) })),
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
      setPools(null);
      setError(null);
      loadPools(options.tags.map((t) => t.id)).then(
        (p) => !gone && setPools(p),
        (e) => !gone && setError(e.message),
      );
      return () => {
        gone = true;
      };
    }, [tagKey, attempt]);

    useEffect(() => {
      if (!options.tags) return;
      const { tags, ...rest } = options;
      writeStore({ ...rest, tags: tags.map((t) => t.id) });
    }, [options]);

    const clips = useMemo(
      () => (pools ? Core.buildClips(pools, options.clip + options.startMax) : []),
      [pools, options.clip, options.startMax],
    );
    const markers = useMemo(() => new Map((pools || []).flat().map((m) => [m.id, m])), [pools]);

    function play(mix) {
      setPlaying((p) => ({ mix, run: p ? p.run + 1 : 1 }));
    }
    function newMix() {
      const mix = Core.makeMix(clips, options.minutes * 60, {
        recent: recent.current,
        minLength: options.clipMin,
        maxLength: options.clip,
        minStart: options.startMin,
        maxStart: options.startMax,
      });
      recent.current = new Set(mix.map((c) => c.id));
      play(mix);
    }
    function change() {
      if (document.fullscreenElement) document.exitFullscreen();
      setPlaying(null);
    }

    if (playing) {
      return h(
        "div",
        { id: "mixtape-stage", ref: stage },
        h(Player, {
          key: playing.run,
          mix: playing.mix,
          markers,
          stage,
          onAgain: () => play(playing.mix),
          onNew: newMix,
          onChange: change,
        }),
      );
    }
    return h(Setup, {
      options,
      setOptions,
      pools,
      clips,
      error,
      onRetry: () => {
        setError(null);
        setAttempt((n) => n + 1);
      },
      onStart: newMix,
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
          id: "mixtape-menu",
          className:
            "minimal p-4 p-xl-2 d-flex d-xl-inline-block flex-column justify-content-between align-items-center" +
            (pathname === PATH ? " active" : ""),
        },
        h(Icon, { icon: Icons.faRecordVinyl, className: "nav-menu-icon d-block d-xl-inline mb-2 mb-xl-0" }),
        h("span", null, "Mixtape"),
      ),
    );
  }

  Api.register.route(PATH, Page);
  Api.patch.before("MainNavBar.MenuItems", (props) => [
    { ...props, children: h(React.Fragment, null, props.children, h(MenuItem)) },
  ]);
})();
