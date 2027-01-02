// The parts with no page or network access: cutting markers into clips, and putting the clips in a mix.
(function () {
  "use strict";

  const MIN_CLIP = 3; // Seconds. Anything shorter is over before you see what it is.

  // pools: for each chosen tag, the markers it matches: [{ id, seconds, end_seconds, scene: { id, files } }].
  // Returns clips that never overlap, so that a mix doesn't show the same moment twice. Each has:
  //   id: the marker's, sceneId, start and end: seconds into the scene, tags: the indexes of the pools it's in
  // A clip here is the longest stretch that can be used. makeMix() picks a part of it.
  function buildClips(pools, maxLength) {
    const byId = new Map();
    pools.forEach((markers, tag) => {
      for (const m of markers) {
        const known = byId.get(m.id);
        if (known) known.tags.push(tag);
        else byId.set(m.id, { marker: m, tags: [tag] });
      }
    });

    const byScene = new Map();
    for (const { marker, tags } of byId.values()) {
      const duration = marker.scene.files.length ? marker.scene.files[0].duration : 0;
      const start = marker.seconds;
      // Older markers, and many newer ones, have no end.
      const markedEnd = marker.end_seconds > start ? marker.end_seconds : Infinity;
      const end = Math.min(markedEnd, start + maxLength, duration);
      if (end - start < MIN_CLIP) continue;
      const clip = { id: marker.id, sceneId: marker.scene.id, start, end, tags };
      if (!byScene.has(clip.sceneId)) byScene.set(clip.sceneId, []);
      byScene.get(clip.sceneId).push(clip);
    }

    const out = [];
    for (const clips of byScene.values()) {
      clips.sort((a, b) => a.start - b.start || Number(a.id) - Number(b.id));
      let last = null;
      for (const clip of clips) {
        if (last && clip.start < last.end) {
          if (clip.start - last.start < MIN_CLIP) {
            // Two markers on the same moment make one clip that counts for both.
            last.tags = [...new Set([...last.tags, ...clip.tags])];
            continue;
          }
          last.end = clip.start;
        }
        out.push(clip);
        last = clip;
      }
    }
    return out;
  }

  const length = (clips) => clips.reduce((sum, c) => sum + c.end - c.start, 0);

  // How long the clips add up to on average, when makeMix() gives each a random length from min to max.
  function expectedLength(clips, min, max) {
    return clips.reduce((sum, c) => {
      const all = c.end - c.start;
      if (all <= min || min >= max) return sum + Math.min(all, max);
      const top = Math.min(all, max);
      // The lengths up to `top` are equally likely. Any longer one is cut to the whole clip.
      return sum + ((top * top - min * min) / 2 + all * (max - top)) / (max - min);
    }, 0);
  }

  // Picks clips until the mix is as long as asked, or there are none left. Shares the time evenly between the
  // tags, and between scenes, and avoids two clips in a row from one scene.
  // recent: IDs to use only when the rest have run out.
  // minLength, maxLength: each clip gets a random length between these, but never runs past its own end.
  // minStart, maxStart: it starts a random time between these after the marker, or earlier to fit its length.
  function makeMix(
    clips,
    target,
    {
      recent = new Set(),
      minLength = Infinity,
      maxLength = Infinity,
      minStart = 0,
      maxStart = 0,
      random = Math.random,
    } = {},
  ) {
    const between = (min, max) => (min < max ? min + random() * (max - min) : max);
    const left = new Set(clips.map((clip) => ({ clip, rank: random() })));
    const tagTime = new Map(); // Tag -> seconds in the mix so far
    const waiting = new Map(); // Tag -> clips left
    for (const c of clips) {
      for (const t of c.tags) {
        tagTime.set(t, 0);
        waiting.set(t, (waiting.get(t) || 0) + 1);
      }
    }
    const sceneUses = new Map();
    const mix = [];
    let total = 0;
    let lastScene = null;

    while (left.size && target - total >= MIN_CLIP) {
      let tag = null;
      for (const [t, time] of tagTime) {
        if (waiting.get(t) && (tag === null || time < tagTime.get(tag))) tag = t;
      }
      let best = null;
      let bestScore = Infinity;
      for (const entry of left) {
        const { clip, rank } = entry;
        if (!clip.tags.includes(tag)) continue;
        // In order of weight. The rank, from 0 to 1, decides between equals.
        const score =
          (clip.sceneId === lastScene ? 1e9 : 0) +
          (recent.has(clip.id) ? 1e8 : 0) +
          (sceneUses.get(clip.sceneId) || 0) * 2 +
          rank;
        if (score < bestScore) {
          best = entry;
          bestScore = score;
        }
      }
      left.delete(best);
      for (const t of best.clip.tags) waiting.set(t, waiting.get(t) - 1);
      const { clip } = best;
      const seconds = Math.min(clip.end - clip.start, between(minLength, maxLength), target - total);
      const room = clip.end - clip.start - seconds;
      const start = clip.start + between(Math.min(minStart, room), Math.min(maxStart, room));
      mix.push({ ...clip, start, end: start + seconds, from: total }); // from: when it starts in the mix
      total += seconds;
      for (const t of clip.tags) tagTime.set(t, tagTime.get(t) + seconds);
      sceneUses.set(clip.sceneId, (sceneUses.get(clip.sceneId) || 0) + 1);
      lastScene = clip.sceneId;
    }
    return mix;
  }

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

  window.MixtapeCore = { buildClips, makeMix, length, expectedLength, pickStreams };
})();
