(function () {
  "use strict";
  const Api = window.PluginApi;
  const Core = window.LiveChannelsCore;
  const { React } = Api;
  const { Apollo, Bootstrap, Intl, ReactRouterDOM, FontAwesomeSolid: Icons } = Api.libraries;
  const { Button, Form, Modal, Nav } = Bootstrap;
  const { useEffect, useRef, useState } = React;
  const { gql } = Apollo;
  const h = React.createElement;

  const PLUGIN_ID = "liveChannels";
  // Not under /plugin/: Stash's server answers that itself, so reloading the page would give "Not Found".
  const PATH = "/live-channels";
  const STORE_KEY = "liveChannels";

  const ZAP_DELAY = 250; // So that zapping past a channel doesn't start its stream.
  const STREAM_TIMEOUT = 30000;
  const LIST_MAX_AGE = 30 * 60000;
  const ERROR_RETRY = 15000;
  const MAX_LAG = 30000; // How far behind the schedule playback may fall before it skips ahead.
  const MAX_EARLY = 15000; // How long before its time a scene may start, when the one before ended early.
  const OSD_TIME = 5000;
  const NUMBER_DELAY = 1000;

  const client = () => Api.utils.StashService.getClient();
  const Icon = (props) => h(Api.components.Icon, props);

  // ---- Data
  const GET_CONFIG = gql`
    query LiveChannelsConfig($ids: [ID!]) {
      configuration {
        plugins(include: $ids)
      }
    }
  `;
  const SET_CONFIG = gql`
    mutation LiveChannelsSave($id: ID!, $input: Map!) {
      configurePlugin(plugin_id: $id, input: $input)
    }
  `;
  const GET_FILTERS = gql`
    query LiveChannelsFilters {
      findSavedFilters(mode: SCENES) {
        id
        name
      }
    }
  `;
  const GET_FILTER = gql`
    query LiveChannelsFilter($id: ID!) {
      findSavedFilter(id: $id) {
        id
        find_filter {
          q
        }
        object_filter
      }
    }
  `;
  const GET_SCENES = gql`
    query LiveChannelsScenes($filter: FindFilterType, $scene_filter: SceneFilterType) {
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
    query LiveChannelsScene($id: ID!) {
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

  // Kept out of Apollo's cache: these are partial scenes, and a whole library of them can be large.
  async function query(q, variables) {
    const { data } = await client().query({ query: q, variables, fetchPolicy: "no-cache" });
    return data;
  }

  async function loadChannels() {
    const data = await query(GET_CONFIG, { ids: [PLUGIN_ID] });
    const config = data.configuration.plugins[PLUGIN_ID];
    return config && config.channels ? JSON.parse(config.channels) : [];
  }

  async function saveChannels(channels) {
    await client().mutate({
      mutation: SET_CONFIG,
      variables: { id: PLUGIN_ID, input: { channels: JSON.stringify(channels) } },
      fetchPolicy: "no-cache",
    });
  }

  async function channelFilter(channel) {
    const value = [channel.ref];
    switch (channel.type) {
      case "tag":
        return { sceneFilter: { tags: { value, modifier: "INCLUDES", depth: -1 } } };
      case "studio":
        return { sceneFilter: { studios: { value, modifier: "INCLUDES", depth: -1 } } };
      case "performer":
        return { sceneFilter: { performers: { value, modifier: "INCLUDES" } } };
      case "filter": {
        const { findSavedFilter: saved } = await query(GET_FILTER, { id: channel.ref });
        if (!saved) throw new Error("This channel's saved filter no longer exists.");
        return {
          q: saved.find_filter && saved.find_filter.q,
          sceneFilter: Core.savedFilterToSceneFilter(saved.object_filter),
        };
      }
      default:
        throw new Error("This channel was made with a newer version of the plugin.");
    }
  }

  async function loadScenes(channel) {
    const { q, sceneFilter } = await channelFilter(channel);
    const data = await query(GET_SCENES, {
      filter: { q: q || undefined, per_page: -1 },
      scene_filter: sceneFilter,
    });
    return data.findScenes.scenes
      .map((s) => ({ id: s.id, duration: s.files.length ? s.files[0].duration : 0 }))
      .filter((s) => s.duration > 0);
  }

  const sceneTitle = (scene) => scene.title || (scene.files[0] && scene.files[0].basename) || `#${scene.id}`;

  const clock = (time) => new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const Guide = window.LiveChannelsGuide({ query, sceneTitle, clock, Icon });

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

  // ---- The TV
  // Keeps a <video> on a channel's schedule. Calls onChange with its state:
  //   status: tuning | playing | paused | standby | nosignal | empty | error
  //   slot, scene: what's on, and next: what follows, once known
  //   soundBlocked: the browser only allowed it to start muted
  function createTv(video, onChange) {
    const safari = /^((?!chrome|chromium|android|crios|fxios).)*safari/i.test(navigator.userAgent);
    const lists = new Map();
    let state = { status: "tuning" };
    let channel = null;
    let tuneId = 0; // Identifies the latest tune(), so that earlier ones can tell they've been replaced.
    let attempt = null; // Aborted to drop the listeners of the current stream.
    let position = () => 0;
    let destroyed = false;

    function set(values) {
      if (destroyed) return;
      state = { ...state, ...values };
      onChange(state);
    }

    // Also makes Stash stop transcoding.
    function stopVideo() {
      if (attempt) attempt.abort();
      attempt = null;
      if (video.hasAttribute("src")) {
        video.removeAttribute("src");
        video.load();
      }
    }

    async function scenesOf(ch) {
      const key = `${ch.type}:${ch.ref}`;
      const known = lists.get(key);
      if (known && Date.now() - known.time < LIST_MAX_AGE) return known.promise;
      const promise = loadScenes(ch);
      const entry = { time: Date.now(), promise };
      lists.set(key, entry);
      promise.catch(() => lists.get(key) === entry && lists.delete(key));
      return promise;
    }

    // at: a later time to take the schedule from, for when a scene ends before its slot does.
    async function tune(at = 0, delay = 0) {
      const id = ++tuneId;
      const stale = () => destroyed || id !== tuneId;
      stopVideo();
      set({ status: "tuning", slot: null, scene: null, next: null, message: null });
      try {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (stale()) return;
        const scenes = await scenesOf(channel);
        if (stale()) return;
        const slot = Core.programmeAt(scenes, channel.id, Math.max(Date.now(), at));
        if (!slot) return set({ status: "empty" });
        const following = Core.programmeAt(scenes, channel.id, slot.end);
        const [{ findScene: scene }, next] = await Promise.all([
          query(GET_SCENE, { id: slot.id }),
          query(GET_SCENE, { id: following.id })
            .then((d) => d.findScene)
            .catch(() => null),
        ]);
        if (stale()) return;
        set({ slot, scene, next });
        if (slot.start - Date.now() > MAX_EARLY) return set({ status: "standby" });
        if (!scene) return set({ status: "nosignal" }); // Deleted since the list was loaded.
        play(slot, Core.pickStreams(scene.sceneStreams, safari), 0);
      } catch (e) {
        if (stale()) return;
        set({ status: "error", message: e.message, retryAt: Date.now() + ERROR_RETRY });
      }
    }

    function play(slot, streams, index) {
      stopVideo();
      const stream = streams[index];
      if (!stream) return set({ status: "nosignal" });
      const current = (attempt = new AbortController());
      const on = (name, fn) => video.addEventListener(name, fn, { signal: current.signal });
      const offset = () => Math.max(0, (Date.now() - slot.start) / 1000);
      const finished = () => tune(slot.end);
      let playingSince = 0;

      const timer = setTimeout(() => fail(), STREAM_TIMEOUT);
      current.signal.addEventListener("abort", () => clearTimeout(timer));
      function fail() {
        // A stream that has been playing for a while works, so it's the connection that broke.
        if (playingSince && Date.now() - playingSince > 10000) tune();
        else play(slot, streams, index + 1);
      }

      on("error", fail);
      on("ended", finished);
      on("loadedmetadata", () => {
        // The browser can play the sound but not the picture.
        if (!video.videoWidth) return fail();
        if (!stream.seekable) return;
        const target = offset();
        if (target >= video.duration) return finished();
        if (target > 0.5) video.currentTime = target;
      });
      on("playing", () => {
        clearTimeout(timer);
        playingSince = playingSince || Date.now();
        set({ status: "playing" });
      });
      // The browser also pauses a video just before it ends.
      on("pause", () => !video.ended && set({ status: "paused" }));

      if (stream.seekable) {
        position = () => video.currentTime;
        video.src = stream.url;
      } else {
        const from = offset();
        const url = new URL(stream.url, location.href);
        url.searchParams.set("start", from.toFixed(2));
        position = () => from + video.currentTime;
        video.src = url.href;
      }
      start(current);
    }

    async function start(current) {
      const attemptPlay = () => video.play().then(() => null, (e) => e);
      const blocked = (e) => e && e.name === "NotAllowedError" && !current.signal.aborted;
      if (!blocked(await attemptPlay())) return;
      if (!video.muted) {
        video.muted = true;
        set({ soundBlocked: true });
        if (!blocked(await attemptPlay())) return;
      }
      set({ status: "paused" });
    }

    function tick() {
      const now = Date.now();
      const { status, slot } = state;
      if (status === "playing") {
        if (now - slot.start - position() * 1000 > MAX_LAG) tune();
      } else if (
        (status === "standby" && now >= slot.start) ||
        (status === "nosignal" && now >= slot.end) ||
        (status === "error" && now >= state.retryAt)
      ) {
        tune();
      }
    }
    const ticker = setInterval(tick, 1000);

    return {
      watch(ch, delay) {
        channel = ch;
        return tune(0, delay);
      },
      retune: () => tune(),
      stop() {
        tuneId++;
        stopVideo();
      },
      pause: () => video.pause(),
      scenesOf,
      allowSound() {
        if (!state.soundBlocked) return;
        video.muted = false;
        set({ soundBlocked: false });
      },
      destroy() {
        destroyed = true;
        clearInterval(ticker);
        stopVideo();
      },
    };
  }

  // ---- Channel editor
  const SOURCES = [
    { type: "tag", label: "tag", select: "TagSelect" },
    { type: "studio", label: "studio", select: "StudioSelect" },
    { type: "performer", label: "performer", select: "PerformerSelect" },
    { type: "filter", label: "front_page.types.saved_filter" },
  ];

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  function FilterPicker({ onPick }) {
    const [filters, setFilters] = useState(null);
    const [error, setError] = useState(null);
    useEffect(() => {
      query(GET_FILTERS).then(
        (d) => setFilters(d.findSavedFilters),
        (e) => setError(e.message),
      );
    }, []);
    if (error) return h("div", { className: "text-danger" }, error);
    if (filters && !filters.length) return h("div", null, "You have no saved filters for scenes yet.");
    return h(
      Form.Control,
      {
        as: "select",
        className: "input-control",
        "aria-label": "Saved filter",
        value: "",
        disabled: !filters,
        onChange: (e) => onPick(filters.find((f) => f.id === e.target.value)),
      },
      h("option", { value: "" }, filters ? "Choose…" : "Loading…"),
      (filters || []).map((f) => h("option", { key: f.id, value: f.id }, f.name)),
    );
  }

  function Editor({ channels, onSave, onHide }) {
    const intl = Intl.useIntl();
    const t = (id) => intl.formatMessage({ id });
    const loading = Api.hooks.useLoadComponents([
      Api.loadableComponents.Tags,
      Api.loadableComponents.Studios,
      Api.loadableComponents.Performers,
    ]);
    const [draft, setDraft] = useState(channels);
    const [type, setType] = useState("tag");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);

    const source = SOURCES.find((s) => s.type === type);
    const sourceLabel = (ty) => {
      const s = SOURCES.find((x) => x.type === ty);
      return s ? t(s.label) : ty;
    };
    const add = (item) =>
      item && setDraft((d) => [...d, { id: newId(), type, ref: item.id, label: item.name, name: item.name }]);
    const rename = (i, name) => setDraft((d) => d.map((c, j) => (j === i ? { ...c, name } : c)));
    const remove = (i) => setDraft((d) => d.filter((_, j) => j !== i));
    const moveUp = (i) =>
      setDraft((d) => [...d.slice(0, i - 1), d[i], d[i - 1], ...d.slice(i + 1)]);

    async function save() {
      setSaving(true);
      setError(null);
      try {
        await onSave(draft.map((c) => ({ ...c, name: c.name.trim() || c.label })));
      } catch (e) {
        setError(e.message);
        setSaving(false);
      }
    }

    function picker() {
      if (!source.select) return h(FilterPicker, { onPick: add });
      if (loading) return h("div", null, "Loading…");
      return h(Api.components[source.select], {
        key: type,
        values: [],
        creatable: false,
        onSelect: (items) => add(items[0]),
      });
    }

    return h(
      Modal,
      { show: true, onHide, id: "live-channels-editor", size: "lg", backdrop: "static" },
      h(Modal.Header, null, h(Modal.Title, { as: "h5" }, "Channels")),
      h(
        Modal.Body,
        null,
        !draft.length && h("p", null, "Add your first channel below."),
        h(
          "ol",
          { className: "live-channels-list" },
          draft.map((c, i) =>
            h(
              "li",
              { key: c.id },
              h("span", { className: "live-channels-number" }, i + 1),
              h(Form.Control, {
                className: "text-input",
                "aria-label": `Name of channel ${i + 1}`,
                value: c.name,
                onChange: (e) => rename(i, e.target.value),
              }),
              h("span", { className: "live-channels-source" }, `${sourceLabel(c.type)}: ${c.label}`),
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  title: "Move up",
                  disabled: i === 0,
                  onClick: () => moveUp(i),
                },
                h(Icon, { icon: Icons.faArrowUp }),
              ),
              h(
                Button,
                { variant: "danger", size: "sm", title: "Remove", onClick: () => remove(i) },
                h(Icon, { icon: Icons.faTrash }),
              ),
            ),
          ),
        ),
        h(
          "div",
          { className: "live-channels-add" },
          h(
            Form.Control,
            {
              as: "select",
              className: "input-control",
              "aria-label": "Build a channel from",
              value: type,
              onChange: (e) => setType(e.target.value),
            },
            SOURCES.map((s) => h("option", { key: s.type, value: s.type }, t(s.label))),
          ),
          h("div", { className: "live-channels-picker" }, picker()),
        ),
        error && h("p", { className: "text-danger mt-3 mb-0" }, `Not saved: ${error}`),
      ),
      h(
        Modal.Footer,
        null,
        h(Button, { variant: "secondary", onClick: onHide, disabled: saving }, t("actions.cancel")),
        h(Button, { id: "live-channels-save", onClick: save, disabled: saving }, t("actions.save")),
      ),
    );
  }

  // ---- The page
  function message(tv) {
    switch (tv.status) {
      case "standby":
        return `Back at ${clock(tv.slot.start)}`;
      case "nosignal":
        return `No signal. This scene won't play in your browser. Next up at ${clock(tv.slot.end)}.`;
      case "empty":
        return "Nothing to show. This channel has no scenes.";
      case "error":
        return `Can't tune in: ${tv.message}`;
      default:
        return null;
    }
  }

  function Banner({ tv, now }) {
    const { slot, scene, next } = tv;
    if (!slot || !scene) return null;
    const progress = Math.min(1, Math.max(0, (now - slot.start) / (slot.end - slot.start)));
    const people = scene.performers.map((p) => p.name).join(", ");
    return h(
      "div",
      { className: "live-channels-banner" },
      h(
        ReactRouterDOM.Link,
        { to: `/scenes/${scene.id}`, className: "live-channels-title", title: "Open this scene" },
        sceneTitle(scene),
      ),
      h("div", null, [scene.studio && scene.studio.name, people].filter(Boolean).join(" · ")),
      h(
        "div",
        { className: "live-channels-times" },
        h("span", null, clock(slot.start)),
        h(
          "div",
          { className: "live-channels-progress" },
          h("div", { style: { width: `${progress * 100}%` } }),
        ),
        h("span", null, clock(slot.end)),
      ),
      next && h("div", { className: "live-channels-next" }, `Next: ${sceneTitle(next)}`),
    );
  }

  function Page() {
    const [channels, setChannels] = useState(null);
    const [loadError, setLoadError] = useState(null);
    const [current, setCurrent] = useState(null); // Channel ID
    const [tv, setTv] = useState({ status: "tuning" });
    const [editing, setEditing] = useState(false);
    const [guide, setGuide] = useState(false);
    const guideKeys = useRef({});
    const [digits, setDigits] = useState("");
    const [volume, setVolume] = useState(() => readStore().volume ?? 1);
    const [muted, setMuted] = useState(() => !!readStore().muted);
    const [now, setNow] = useState(Date.now());
    const [awakeUntil, setAwakeUntil] = useState(0);
    const root = useRef(null);
    const video = useRef(null);
    const player = useRef(null);

    const index = channels ? channels.findIndex((c) => c.id === current) : -1;
    const channel = index < 0 ? null : channels[index];
    const wake = () => setAwakeUntil(Date.now() + OSD_TIME);
    const osd = tv.status !== "playing" || now < awakeUntil;

    function load() {
      setLoadError(null);
      loadChannels().then(
        (list) => {
          setChannels(list);
          const last = list.find((c) => c.id === readStore().channel) || list[0];
          setCurrent(last ? last.id : null);
        },
        (e) => setLoadError(e.message),
      );
    }

    useEffect(() => {
      const title = document.title;
      document.title = "Live channels | Stash";
      load();
      const timer = setInterval(() => setNow(Date.now()), 1000);
      return () => {
        clearInterval(timer);
        document.title = title;
      };
    }, []);

    useEffect(() => {
      video.current.volume = volume;
      video.current.muted = muted;
      player.current = createTv(video.current, setTv);
      return () => player.current.destroy();
    }, []);

    function watchFromGuide(id) {
      player.current.allowSound();
      setGuide(false);
      setCurrent(id);
      wake();
    }

    const zapped = useRef(false);
    useEffect(() => {
      if (!channel) return;
      writeStore({ channel: channel.id });
      player.current.watch(channel, zapped.current ? ZAP_DELAY : 0);
      zapped.current = true;
      wake();
      // Have the neighbours' schedules ready for the next zap.
      const timer = setTimeout(() => {
        [1, -1].forEach((n) => player.current.scenesOf(neighbour(n)).catch(() => {}));
      }, 1000);
      return () => clearTimeout(timer);
    }, [current]);

    useEffect(wake, [tv.slot && tv.slot.start]);

    const neighbour = (step) => channels[(index + step + channels.length) % channels.length];
    function zap(step) {
      player.current.allowSound();
      if (channel) setCurrent(neighbour(step).id);
      wake();
    }
    function changeVolume(value) {
      const v = Math.round(Math.min(1, Math.max(0, value)) * 20) / 20;
      player.current.allowSound();
      video.current.volume = v;
      video.current.muted = false;
      setVolume(v);
      setMuted(false);
      writeStore({ volume: v, muted: false });
      wake();
    }
    function toggleMute() {
      // When the browser blocked the sound, the button turns it on.
      const m = tv.soundBlocked ? false : !muted;
      player.current.allowSound();
      video.current.muted = m;
      setMuted(m);
      writeStore({ muted: m });
      wake();
    }
    function togglePause() {
      player.current.allowSound();
      if (tv.status === "playing") player.current.pause();
      else if (tv.status === "paused") player.current.retune();
    }
    function toggleFullscreen() {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (root.current.requestFullscreen) root.current.requestFullscreen().catch(() => {});
      else if (video.current.webkitEnterFullscreen) video.current.webkitEnterFullscreen(); // iPhone
    }
    function edit() {
      // The dialog would be hidden behind a full-screen picture.
      if (document.fullscreenElement) document.exitFullscreen();
      setEditing(true);
    }

    async function save(list) {
      await saveChannels(list);
      setChannels(list);
      setEditing(false);
      if (!list.length) setGuide(false);
      if (!list.some((c) => c.id === current)) {
        setCurrent(list.length ? list[0].id : null);
        if (!list.length) player.current.stop();
      }
    }

    useEffect(() => {
      if (!digits) return;
      const timer = setTimeout(() => {
        setDigits("");
        const target = channels[Number(digits) - 1];
        if (target) setCurrent(target.id);
      }, NUMBER_DELAY);
      return () => clearTimeout(timer);
    }, [digits]);

    // Listens before Stash's own shortcuts do.
    const onKey = useRef(null);
    onKey.current = (e) => {
      if (editing || !channel || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".modal.show")) return;
      const target = e.target instanceof Element ? e.target : document.body;
      const isSlider = target.matches("input[type=range]");
      if (!isSlider && target.closest("input, select, textarea, [contenteditable=true]")) return;
      const shared = { m: toggleMute, f: toggleFullscreen, g: () => setGuide(!guide) };
      const watching = {
        ArrowUp: () => zap(1),
        ArrowDown: () => zap(-1),
        PageUp: () => zap(1),
        PageDown: () => zap(-1),
        ArrowRight: () => changeVolume(volume + 0.05),
        ArrowLeft: () => changeVolume(volume - 0.05),
        i: () => (now < awakeUntil ? setAwakeUntil(0) : wake()),
      };
      let action = { ...(guide ? guideKeys.current : watching), ...shared }[e.key];
      // On a button or link, Enter presses it. The guide's own cells are the exception.
      if (e.key === "Enter" && target.closest("a, button:not(.live-channels-cell)")) return;
      if (!guide && /^[0-9]$/.test(e.key)) action = () => setDigits((d) => (d + e.key).slice(-3));
      // On a button or link, the space bar presses it.
      if (e.key === " " && !target.closest("button, a")) action = togglePause;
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
    const silent = muted || tv.soundBlocked || volume === 0;
    const text = channel && message(tv);

    return h(
      "div",
      {
        ref: root,
        id: "live-channels",
        className: guide ? "live-channels-with-guide" : osd || !channel ? "" : "live-channels-idle",
        "data-status": channel ? tv.status : "off",
        onMouseMove: wake,
        onTouchStart: wake,
      },
      h(
        "div",
        { className: "live-channels-screen" },
        h("video", { ref: video, playsInline: true, disableRemotePlayback: true }),
        channel &&
          tv.status !== "playing" &&
          tv.status !== "paused" &&
          h("div", { className: "live-channels-static" }),
        text && h("div", { className: "live-channels-message", role: "status" }, text),
        channel &&
          tv.status === "paused" &&
          h(
            "div",
            { className: "live-channels-message" },
            h(Button, { id: "live-channels-resume", onClick: togglePause }, "Back to live"),
          ),
        channel &&
          tv.soundBlocked &&
          h(
            Button,
            { id: "live-channels-sound", onClick: toggleMute },
            h(Icon, { icon: Icons.faVolumeXmark }),
            " Turn on sound",
          ),
      ),
      loadError &&
        h(
          "div",
          { className: "live-channels-message" },
          h("p", null, `Can't load your channels: ${loadError}`),
          h(Button, { onClick: load }, "Try again"),
        ),
      channels &&
        !channels.length &&
        h(
          "div",
          { className: "live-channels-message" },
          h("h4", null, "No channels yet"),
          h("p", null, "Build one from a tag, studio, performer or saved filter."),
          h(Button, { id: "live-channels-first", onClick: edit }, "Add channels"),
        ),
      channel &&
        !guide &&
        h(
          "div",
          { className: "live-channels-osd" },
          h(
            "div",
            { className: "live-channels-channel", "aria-live": "polite" },
            digits ? h("span", null, digits) : [h("span", { key: 1 }, index + 1), h("small", { key: 2 }, channel.name)],
          ),
          h(
            "div",
            { className: "live-channels-bottom" },
            h(Banner, { tv, now }),
            h(
              "div",
              { className: "live-channels-controls" },
              button("Channel down", Icons.faChevronDown, () => zap(-1)),
              button("Channel up", Icons.faChevronUp, () => zap(1)),
              button(silent ? "Unmute" : "Mute", silent ? Icons.faVolumeXmark : Icons.faVolumeHigh, toggleMute),
              h("input", {
                type: "range",
                min: 0,
                max: 1,
                step: 0.05,
                value: silent ? 0 : volume,
                "aria-label": "Volume",
                onChange: (e) => changeVolume(Number(e.target.value)),
              }),
              button("Programme guide", Icons.faTableList, () => setGuide(true), { id: "live-channels-open-guide" }),
              button("Edit channels", Icons.faPen, edit, { id: "live-channels-edit" }),
              button("Full screen", Icons.faExpand, toggleFullscreen),
            ),
          ),
        ),
      guide &&
        channel &&
        h(Guide, {
          channels,
          current,
          now,
          keys: guideKeys,
          scenesOf: player.current.scenesOf,
          onWatch: watchFromGuide,
          onClose: () => setGuide(false),
        }),
      editing && h(Editor, { channels, onSave: save, onHide: () => setEditing(false) }),
    );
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
          id: "live-channels-menu",
          className:
            "minimal p-4 p-xl-2 d-flex d-xl-inline-block flex-column justify-content-between align-items-center" +
            (pathname === PATH ? " active" : ""),
        },
        h(Icon, { icon: Icons.faTv, className: "nav-menu-icon d-block d-xl-inline mb-2 mb-xl-0" }),
        h("span", null, "Live"),
      ),
    );
  }

  Api.register.route(PATH, Page);
  Api.patch.before("MainNavBar.MenuItems", (props) => [
    { ...props, children: h(React.Fragment, null, props.children, h(MenuItem)) },
  ]);
})();
