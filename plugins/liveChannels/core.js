// The parts with no page or network access: the schedule, and turning saved filters into queries.
(function () {
  "use strict";

  // The broadcast day starts at 05:00 local time. Each day gets its own order.
  const DAY_START_HOUR = 5;

  function hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
    }
    // FNV alone leaves similar strings close together, so mix the bits.
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
  }

  function broadcastDay(now) {
    const d = new Date(now);
    const back = d.getHours() < DAY_START_HOUR ? 1 : 0;
    const day = (n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - back + n, DAY_START_HOUR);
    const start = day(0);
    return {
      key: `${start.getFullYear()}-${start.getMonth() + 1}-${start.getDate()}`,
      start: start.getTime(),
      end: day(1).getTime(),
    };
  }

  // Sorting by a hash of each ID, instead of shuffling the list, means a scene added to the library slots in
  // without reordering the others.
  function shuffled(scenes, seed) {
    return scenes
      .map((scene) => ({ scene, rank: hash(`${seed}:${scene.id}`) }))
      .sort((a, b) => a.rank - b.rank || Number(a.scene.id) - Number(b.scene.id))
      .map((x) => x.scene);
  }

  function roundOrder(scenes, channelId, dayKey, round) {
    // Two scenes can only alternate, so keep them in the same order.
    if (scenes.length < 3) return shuffled(scenes, `${channelId}:${dayKey}`);
    const order = shuffled(scenes, `${channelId}:${dayKey}:${round}`);
    if (round > 0) {
      const previous = shuffled(scenes, `${channelId}:${dayKey}:${round - 1}`);
      if (previous[previous.length - 1].id === order[0].id) {
        [order[0], order[1]] = [order[1], order[0]];
      }
    }
    return order;
  }

  // The guide and the player ask for the same rounds again and again, and sorting a large library is slow.
  const knownOrders = new WeakMap();
  function cachedOrder(scenes, channelId, dayKey, round) {
    if (!knownOrders.has(scenes)) knownOrders.set(scenes, new Map());
    const known = knownOrders.get(scenes);
    const key = `${channelId}:${dayKey}:${round}`;
    if (!known.has(key)) {
      if (known.size > 20) known.clear();
      known.set(key, roundOrder(scenes, channelId, dayKey, round));
    }
    return known.get(key);
  }

  // Whole milliseconds, so that the times add up exactly.
  const length = (scene) => Math.max(1, Math.round(scene.duration * 1000));

  // What a channel shows from one time to another, including what's already on at the start.
  // Depends only on the arguments, so every device agrees.
  // scenes: [{ id, duration }], with the duration in seconds and above 0.
  function programmesBetween(scenes, channelId, from, to) {
    const out = [];
    const total = scenes.reduce((sum, s) => sum + length(s), 0);
    if (!total) return out;
    let time = from;
    while (time < to) {
      const day = broadcastDay(time);
      const round = Math.floor((time - day.start) / total);
      let start = day.start + round * total;
      for (const scene of cachedOrder(scenes, channelId, day.key, round)) {
        const end = start + length(scene);
        if (time < end) {
          time = Math.min(end, day.end);
          out.push({ id: scene.id, start, end: time });
          if (time >= to || time === day.end) break;
        }
        start = end;
      }
    }
    return out;
  }

  function programmeAt(scenes, channelId, time) {
    return programmesBetween(scenes, channelId, time, time + 1)[0] || null;
  }

  // Turns programmes into cells for the guide. Short ones in a row share a cell, because they'd be too narrow to
  // read, but a cell never runs past a multiple of `mark`.
  function guideCells(programmes, shortest, mark) {
    const cells = [];
    for (const p of programmes) {
      const short = p.end - p.start < shortest;
      const last = cells[cells.length - 1];
      if (short && last && last.short && Math.floor(last.start / mark) === Math.floor(p.start / mark)) {
        last.end = p.end;
        last.ids.push(p.id);
      } else {
        cells.push({ start: p.start, end: p.end, short, ids: [p.id] });
      }
    }
    return cells;
  }

  // ---- Saved filters
  // Stash stores a saved filter in the form its filter dialog uses, and converts it in the browser with code that
  // plugins can't reach. This mirrors toCriterionInput() in Stash's ui/v2.5/src/models/list-filter/criteria.
  const RESOLUTIONS = {
    "144p": "VERY_LOW",
    "240p": "LOW",
    "360p": "R360P",
    "480p": "STANDARD",
    "540p": "WEB_HD",
    "720p": "STANDARD_HD",
    "1080p": "FULL_HD",
    "1440p": "QUAD_HD",
    "4k": "FOUR_K",
    "5k": "FIVE_K",
    "6k": "SIX_K",
    "7k": "SEVEN_K",
    "8k": "EIGHT_K",
    Huge: "HUGE",
  };
  const CAPTION_LANGUAGES = {
    Deutsche: "de",
    English: "en",
    Español: "es",
    Français: "fr",
    Italiano: "it",
    日本: "ja",
    한국인: "ko",
    Holandés: "nl",
    Português: "pt",
    Русский: "ru",
    Unknown: "00",
  };

  const ids = (items) => (items || []).map((i) => i.id);
  const text = (c) => ({ value: c.value ?? "", modifier: c.modifier });
  const plain = (c) => c.value;
  const bool = (c) => c.value === "true";

  function range(empty) {
    return (c) => {
      const v = c.value !== null && typeof c.value === "object" ? c.value : { value: c.value, value2: c.value2 };
      return { modifier: c.modifier, value: v.value ?? empty, value2: v.value2 };
    };
  }
  const number = range(0);
  const date = range("");

  function timestamp(c) {
    const { value, value2 } = date(c);
    const convert = (v) => {
      const t = v.trim();
      return /^\d{4}-\d{2}-\d{2}(( |T)\d{2}:\d{2})?$/.test(t) ? t.replace(" ", "T") : "";
    };
    return { modifier: c.modifier, value: convert(value), value2: value2 ? convert(value2) : null };
  }

  function linked(c) {
    const v = Array.isArray(c.value) ? { items: c.value } : c.value || {};
    let value = ids(v.items);
    let excludes = ids(v.excluded);
    let modifier = c.modifier;
    if (modifier === "EXCLUDES") {
      modifier = "INCLUDES";
      excludes = excludes.concat(value);
      value = [];
    } else if (modifier !== "INCLUDES" && modifier !== "INCLUDES_ALL") {
      excludes = [];
    }
    return { value, excludes, modifier };
  }
  const nested = (c) => ({
    ...linked(c),
    depth: c.modifier === "EQUALS" ? 0 : (c.value && c.value.depth) || 0,
  });

  function duplicated(c) {
    if (c.value === undefined) return c;
    return typeof c.value === "string" ? { phash: c.value === "true" } : c.value;
  }

  const CONVERT = {
    title: text,
    code: text,
    path: text,
    details: text,
    director: text,
    oshash: text,
    checksum: text,
    video_codec: text,
    audio_codec: text,
    url: text,
    organized: bool,
    performer_favorite: bool,
    interactive: bool,
    has_markers: plain,
    is_missing: plain,
    rating100: number,
    o_counter: number,
    framerate: number,
    bitrate: number,
    duration: number,
    resume_time: number,
    play_duration: number,
    play_count: number,
    tag_count: number,
    performer_count: number,
    performer_age: number,
    stash_id_count: number,
    interactive_speed: number,
    file_count: number,
    date: date,
    production_date: date,
    last_played_at: timestamp,
    created_at: timestamp,
    updated_at: timestamp,
    tags: nested,
    performer_tags: nested,
    studios: nested,
    groups: nested,
    performers: linked,
    galleries: (c) => ({ value: ids(c.value), modifier: c.modifier }),
    duplicated,
    resolution: (c) => ({ value: RESOLUTIONS[c.value], modifier: c.modifier }),
    orientation: (c) => ({ value: (c.value || []).map((v) => v.toUpperCase()) }),
    captions: (c) => ({ value: CAPTION_LANGUAGES[c.value] ?? "", modifier: c.modifier }),
    phash_distance: (c) => ({ value: c.value.value, distance: c.value.distance, modifier: c.modifier }),
    stash_id_endpoint: (c) => {
      const v = c.value !== null && typeof c.value === "object" ? c.value : { endpoint: "", stashID: c.value };
      return { endpoint: v.endpoint, stash_id: v.stashID, modifier: c.modifier };
    },
  };

  // Throws on a criterion it doesn't know. Ignoring it would quietly put the wrong scenes on the channel.
  function savedFilterToSceneFilter(objectFilter) {
    const out = {};
    for (const [type, criterion] of Object.entries(objectFilter || {})) {
      if (type === "folder") {
        out.files_filter = { parent_folder: nested(criterion) };
      } else if (type === "custom_fields") {
        out.custom_fields = criterion;
      } else if (Object.hasOwn(CONVERT, type)) {
        out[type] = CONVERT[type](criterion);
      } else {
        throw new Error(`This saved filter uses "${type}", which Live Channels doesn't support.`);
      }
    }
    return out;
  }

  // ---- Streams
  // The order to try a scene's streams in. Live transcodes can't be seeked, so they start at an offset instead.
  function pickStreams(streams, safari) {
    const path = (s) => new URL(s.url, "http://localhost").pathname;
    const transcode = (ext) => {
      const all = streams.filter((s) => path(s).endsWith(ext));
      // The first is the highest allowed. Full HD is plenty, and easier to keep up with live.
      return all.find((s) => /[?&]resolution=FULL_HD\b/.test(s.url)) || all[0];
    };
    const direct = streams.find((s) => path(s).endsWith("/stream"));
    const offset = (s) => s && { url: s.url, seekable: false };
    const seek = (s) => s && { url: s.url, seekable: true };
    // Safari only plays live transcodes as HLS, and no other browser needs it.
    const rest = safari
      ? [seek(transcode(".m3u8"))]
      : [offset(transcode(".mkv")), offset(transcode(".mp4")), offset(transcode(".webm"))];
    return [seek(direct), ...rest].filter(Boolean);
  }

  window.LiveChannelsCore = {
    broadcastDay,
    programmeAt,
    programmesBetween,
    guideCells,
    savedFilterToSceneFilter,
    pickStreams,
  };
})();
