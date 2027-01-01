// The programme guide: what every channel shows over the next day.
(function () {
  "use strict";
  const { React } = window.PluginApi;
  const { Apollo, Bootstrap, ReactRouterDOM, FontAwesomeSolid: Icons } = window.PluginApi.libraries;
  const { Button } = Bootstrap;
  const { useEffect, useRef, useState } = React;
  const Core = window.LiveChannelsCore;
  const h = React.createElement;

  const MINUTE = 60000;
  const STEP = 30 * MINUTE;
  const LAST_PAGE_START = 24 * 60 * MINUTE; // How far ahead the guide goes.
  const TITLES_PER_CELL = 5; // For a cell of several short scenes.

  const GET_TITLES = Apollo.gql`
    query LiveChannelsTitles($ids: [ID!]) {
      findScenes(ids: $ids, filter: { per_page: -1 }) {
        scenes {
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
        }
      }
    }
  `;

  window.LiveChannelsGuide = ({ query, sceneTitle, clock, Icon }) =>
    function Guide({ channels, current, now, keys, scenesOf, onWatch, onClose }) {
      const narrow = window.innerWidth < 700;
      const span = (narrow ? 3 : 6) * STEP;
      const base = Math.floor(now / STEP) * STEP; // Half hours are the same in UTC, save for a few time zones.

      // The selection is a channel and a time, not a cell, so it survives the schedule being reloaded.
      const [selected, setSelected] = useState({ channel: current, time: now });
      const [shift, setShift] = useState(0); // How far the page starts after the current half hour
      const [lists, setLists] = useState({}); // channel ID -> { scenes } or { error }
      const [scenes, setScenes] = useState({}); // scene ID -> its title and so on, null if it's gone
      const requested = useRef(new Set());
      const selectedRow = useRef(null);

      const from = base + shift;
      const to = from + span;

      useEffect(() => {
        let gone = false;
        const put = (id, value) => !gone && setLists((l) => ({ ...l, [id]: value }));
        channels.forEach((c) =>
          scenesOf(c).then(
            (list) => put(c.id, { scenes: list }),
            (e) => put(c.id, { error: e.message }),
          ),
        );
        return () => {
          gone = true;
        };
      }, [channels, base]);

      const cellsOf = (channelId, a, b) => {
        const list = lists[channelId];
        if (!list || !list.scenes) return [];
        return Core.guideCells(
          Core.programmesBetween(list.scenes, channelId, a, b),
          (narrow ? 5 : 8) * MINUTE,
          STEP,
        );
      };
      const rows = channels.map((c) => ({ channel: c, list: lists[c.id], cells: cellsOf(c.id, from, to) }));

      const time = Math.max(selected.time, now, from);
      const rowIndex = Math.max(0, channels.findIndex((c) => c.id === selected.channel));
      const row = rows[rowIndex];
      const cell = row.cells.find((c) => c.start <= time && time < c.end);

      const visible = [...new Set(rows.flatMap((r) => r.cells.flatMap((c) => c.ids.slice(0, TITLES_PER_CELL))))];
      const visibleKey = visible.join();
      useEffect(() => {
        const ids = visible.filter((id) => !requested.current.has(id));
        if (!ids.length) return;
        ids.forEach((id) => requested.current.add(id));
        query(GET_TITLES, { ids }).then(
          (d) => {
            const found = Object.fromEntries(ids.map((id) => [id, null]));
            d.findScenes.scenes.forEach((s) => (found[s.id] = s));
            setScenes((known) => ({ ...known, ...found }));
          },
          // Asked for again when the page changes.
          () => ids.forEach((id) => requested.current.delete(id)),
        );
      }, [visibleKey]);

      useEffect(() => {
        if (selectedRow.current) selectedRow.current.scrollIntoView({ block: "nearest" });
      }, [rowIndex]);

      // Selects a time, and turns the page if it isn't on this one.
      function select(channel, t) {
        const limit = base + LAST_PAGE_START + span - 1;
        const target = Math.min(Math.max(t, now), limit);
        setSelected({ channel, time: target });
        if (target < from || target >= to) {
          setShift(Math.min(LAST_PAGE_START, Math.max(0, Math.floor((target - base) / STEP) * STEP)));
        }
      }
      function turnPage(direction) {
        const next = Math.min(LAST_PAGE_START, Math.max(0, shift + direction * (span - STEP)));
        setShift(next);
        setSelected({ channel: row.channel.id, time: Math.max(now, base + next) });
      }
      const selectRow = (step) =>
        select(channels[(rowIndex + step + channels.length) % channels.length].id, time);

      keys.current = {
        ArrowUp: () => selectRow(-1),
        ArrowDown: () => selectRow(1),
        ArrowLeft: () => select(row.channel.id, (cell ? cell.start : from) - 1),
        ArrowRight: () => select(row.channel.id, cell ? cell.end : to),
        PageUp: () => turnPage(-1),
        PageDown: () => turnPage(1),
        Enter: () => onWatch(row.channel.id),
        Escape: onClose,
      };

      const title = (id) =>
        scenes[id] ? sceneTitle(scenes[id]) : scenes[id] === null ? "Removed scene" : "…";
      const cellTitle = (c) => (c.ids.length > 1 ? `${c.ids.length} short scenes` : title(c.ids[0]));
      const left = (t) => `${((Math.max(t, from) - from) / span) * 100}%`;
      const width = (a, b) => `${((Math.min(b, to) - Math.max(a, from)) / span) * 100}%`;

      function details() {
        if (!cell) return h("h4", null, row.channel.name);
        const scene = cell.ids.length === 1 && scenes[cell.ids[0]];
        const people = scene && scene.performers.map((p) => p.name).join(", ");
        const more = cell.ids.length - TITLES_PER_CELL;
        return h(
          React.Fragment,
          null,
          h("h4", null, cellTitle(cell)),
          h(
            "div",
            null,
            `${clock(cell.start)} – ${clock(cell.end)} · ${row.channel.name}`,
            cell.start <= now && " · On now",
          ),
          scene && h("div", null, [scene.studio && scene.studio.name, people].filter(Boolean).join(" · ")),
          cell.ids.length > 1 &&
            h(
              "div",
              null,
              cell.ids.slice(0, TITLES_PER_CELL).map(title).join(", ") + (more > 0 ? ` and ${more} more` : ""),
            ),
          h(
            "div",
            { className: "live-channels-details-buttons" },
            h(
              Button,
              { size: "sm", id: "live-channels-watch", onClick: () => onWatch(row.channel.id) },
              "Watch this channel",
            ),
            scene &&
              h(
                ReactRouterDOM.Link,
                { className: "btn btn-secondary btn-sm", to: `/scenes/${scene.id}` },
                "Open scene",
              ),
          ),
        );
      }

      function track({ channel, list, cells }) {
        if (!list) return h("div", { className: "live-channels-row-message" }, "Loading…");
        if (list.error) {
          const text = `Can't load: ${list.error}`;
          return h("div", { className: "live-channels-row-message", title: text }, text);
        }
        if (!cells.length) return h("div", { className: "live-channels-row-message" }, "No scenes");
        return cells.map((c) => {
          const isSelected = channel.id === row.channel.id && c === cell;
          return h(
            "button",
            {
              key: c.start,
              type: "button",
              tabIndex: -1,
              className: "live-channels-cell" + (c.start <= now && now < c.end ? " live-channels-on-now" : ""),
              style: { left: left(c.start), width: width(c.start, c.end) },
              title: `${clock(c.start)} ${cellTitle(c)}`,
              "aria-pressed": isSelected,
              onClick: () => (isSelected ? onWatch(channel.id) : select(channel.id, Math.max(c.start, from))),
            },
            cellTitle(c),
          );
        });
      }

      const nowLine = now >= from && h("div", { className: "live-channels-now", style: { left: left(now) } });
      const arrow = (label, icon, direction, disabled) =>
        h(
          Button,
          {
            className: "minimal",
            size: "sm",
            title: label,
            "aria-label": label,
            disabled,
            onClick: () => turnPage(direction),
          },
          h(Icon, { icon }),
        );

      return h(
        "div",
        { className: "live-channels-guide", role: "dialog", "aria-label": "Programme guide" },
        h("div", { className: "live-channels-details", "aria-live": "polite" }, details()),
        h(
          Button,
          {
            className: "minimal live-channels-close",
            title: "Close the guide",
            "aria-label": "Close the guide",
            onClick: onClose,
          },
          h(Icon, { icon: Icons.faXmark }),
        ),
        h(
          "div",
          { className: "live-channels-grid" },
          h(
            "div",
            { className: "live-channels-row live-channels-header" },
            h(
              "div",
              null,
              arrow("Earlier", Icons.faChevronLeft, -1, shift === 0),
              arrow("Later", Icons.faChevronRight, 1, shift === LAST_PAGE_START),
            ),
            h(
              "div",
              { className: "live-channels-track" },
              Array.from({ length: span / STEP }, (_, i) => from + i * STEP).map((t) =>
                h("div", { key: t, className: "live-channels-time", style: { left: left(t) } }, clock(t)),
              ),
            ),
          ),
          h(
            "div",
            { className: "live-channels-rows" },
            rows.map((r, i) =>
              h(
                "div",
                { key: r.channel.id, className: "live-channels-row", ref: i === rowIndex ? selectedRow : null },
                h(
                  "button",
                  {
                    type: "button",
                    title: `Watch ${r.channel.name}`,
                    "aria-current": r.channel.id === current,
                    onClick: () => onWatch(r.channel.id),
                  },
                  h("span", null, i + 1),
                  h("span", null, r.channel.name),
                ),
                h("div", { className: "live-channels-track" }, track(r), r.cells.length > 0 && nowLine),
              ),
            ),
          ),
        ),
      );
    };
})();
