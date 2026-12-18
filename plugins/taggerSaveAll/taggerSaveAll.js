(function () {
  "use strict";
  const Api = window.PluginApi;
  const { React, ReactDOM } = Api;
  const { Bootstrap, Intl, Apollo, Mousetrap } = Api.libraries;
  const { Button, Modal, ProgressBar } = Bootstrap;
  const h = React.createElement;

  const SEL = {
    header: ".tagger-container-header .d-flex > .d-flex",
    source: ".tagger-container-header select.input-control",
    busy: ".tagger-container-header select.input-control:disabled",
    row: ".tagger-container .search-item",
    result: ".search-result",
    save: ".search-result.selected-result .row.no-gutters.mt-2.justify-content-end > button",
    sceneLink: ":scope > .row a.scene-link",
    skipped: ".search-result.selected-result .btn-group > button:nth-child(2).btn-primary",
  };
  const SAVE_TIMEOUT = 60000;
  const QUEUE_TIMEOUT = 2000;

  // Selection comes from SceneList's props: checked rows may be hidden or on another page.
  let selectedIds = new Set();
  const listeners = new Set();
  Api.patch.before("SceneList", function (props) {
    const next = props.selectedIds || new Set();
    if (next !== selectedIds) {
      selectedIds = next;
      queueMicrotask(() => listeners.forEach((fn) => fn()));
    }
    return Array.from(arguments);
  });

  function sceneIdOf(row) {
    const link = row.querySelector(SEL.sceneLink);
    const m = link && /\/scenes\/(\d+)/.exec(link.getAttribute("href"));
    return m ? m[1] : undefined;
  }

  function collect() {
    const items = [];
    document.querySelectorAll(SEL.row).forEach((row) => {
      const id = sceneIdOf(row);
      if (!id || !row.querySelector(SEL.save)) return;
      if (selectedIds.size && !selectedIds.has(id)) return;
      items.push({
        id,
        row,
        title: row.querySelector(SEL.sceneLink).textContent,
        multiple: row.querySelectorAll(SEL.result).length > 1,
        skipped: !!row.querySelector(SEL.skipped),
      });
    });
    return items;
  }

  // Resolves with the predicate's first truthy value, or undefined on timeout.
  function waitFor(predicate, subscribe, timeout) {
    return new Promise((resolve) => {
      let unsub = () => {};
      let timer;
      const done = (v) => {
        clearTimeout(timer);
        unsub();
        resolve(v);
      };
      const check = () => {
        const v = predicate();
        if (v) done(v);
      };
      timer = setTimeout(() => done(undefined), timeout);
      unsub = subscribe(check);
      check();
    });
  }

  // Observes GraphQL operations, without changing them, until stopped.
  function observeOperations(onResult) {
    const client = Api.utils.StashService.getClient();
    const original = client.link;
    const observer = new Apollo.ApolloLink(
      (op, forward) =>
        new Apollo.Observable((o) => {
          const sub = forward(op).subscribe({
            next(r) {
              onResult(op, !(r.errors && r.errors.length), r);
              o.next(r);
            },
            error(e) {
              onResult(op, false);
              o.error(e);
            },
            complete() {
              o.complete();
            },
          });
          return () => sub.unsubscribe();
        }),
    );
    client.setLink(observer.concat(original));
    return () => client.setLink(original);
  }

  function SaveAll() {
    const intl = Intl.useIntl();
    const toast = Api.hooks.useToast();
    const config = Api.utils.StashService.useConfiguration();
    const queue = config.data?.configuration?.ui?.taggerConfig?.fingerprintQueue;
    const [host, setHost] = React.useState(null);
    const [view, setView] = React.useState({ count: 0, selected: false, busy: false });
    const [batch, setBatch] = React.useState(null);
    const [progress, setProgress] = React.useState(null);
    const [summary, setSummary] = React.useState(null);
    const stopping = React.useRef(false);
    const cancelRef = React.useRef(null);
    const queueRef = React.useRef({ queue, listeners: new Set() });

    React.useEffect(() => {
      queueRef.current.queue = queue;
      queueRef.current.listeners.forEach((fn) => fn());
    }, [queue]);

    React.useEffect(() => {
      let timer;
      let slot;
      function refresh() {
        timer = undefined;
        const header = document.querySelector(SEL.header);
        if (!header) {
          slot = undefined;
          setHost(null);
          return;
        }
        if (!slot || slot.parentElement !== header) {
          slot = document.createElement("div");
          slot.className = "ml-1";
          setHost(slot);
        }
        // Stash adds and removes its own buttons, so keep ours just before the settings button.
        const settings = header.lastElementChild;
        if (settings !== slot && settings.previousElementSibling !== slot)
          header.insertBefore(slot, settings);
        const next = {
          count: collect().length,
          selected: selectedIds.size > 0,
          busy: !!document.querySelector(SEL.busy),
        };
        setView((v) =>
          v.count === next.count && v.selected === next.selected && v.busy === next.busy ? v : next,
        );
      }
      const schedule = () => {
        if (!timer) timer = setTimeout(refresh, 50);
      };
      const mo = new MutationObserver(schedule);
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "disabled"],
      });
      listeners.add(schedule);
      refresh();
      return () => {
        clearTimeout(timer);
        mo.disconnect();
        listeners.delete(schedule);
        if (slot) slot.remove();
      };
    }, []);

    async function saveOne(item, ops) {
      const button = item.row.isConnected && item.row.querySelector(SEL.save);
      if (!button) return "skipped";
      ops.results.clear();
      ops.queued = false;
      button.click();
      const subscribe = (fn) => {
        ops.listeners.add(fn);
        return () => ops.listeners.delete(fn);
      };
      const result = await waitFor(() => ops.results.get(item.id), subscribe, SAVE_TIMEOUT);
      if (!result) return "unconfirmed";
      if (!result.ok) return "failed";
      if (result.input.stash_ids) {
        // v0.32.1 rewrites the whole queue from rendered config, so wait until it is rendered.
        const q = queueRef.current;
        await waitFor(
          () => ops.queued || Object.values(q.queue || {}).some((ids) => ids.includes(item.id)),
          (fn) => {
            const un = subscribe(fn);
            q.listeners.add(fn);
            return () => {
              un();
              q.listeners.delete(fn);
            };
          },
          QUEUE_TIMEOUT,
        );
      }
      // Not requestAnimationFrame: that stops in background tabs.
      await new Promise((r) => setTimeout(r, 0));
      return "saved";
    }

    async function run(items) {
      setBatch(null);
      stopping.current = false;
      const ops = { results: new Map(), queued: false, listeners: new Set() };
      const outcome = { saved: [], failed: [], unconfirmed: [], skipped: [] };
      const restore = observeOperations((op, ok, r) => {
        if (op.operationName === "SceneUpdate") {
          const input = op.variables.input;
          ops.results.set(String(input.id), { ok: ok && !!r.data?.sceneUpdate, input });
        } else if (op.operationName === "QueueStashBoxFingerprints") {
          ops.queued = true;
        }
        ops.listeners.forEach((fn) => fn());
      });
      Mousetrap.pause();
      try {
        for (let i = 0; i < items.length && !stopping.current; i++) {
          setProgress({ done: i + 1, total: items.length });
          outcome[await saveOne(items[i], ops)].push(items[i]);
        }
      } finally {
        restore();
        Mousetrap.unpause();
        setProgress(null);
      }
      const text = `Saved ${outcome.saved.length} of ${items.length} scenes`;
      if (outcome.saved.length === items.length) toast.success(text);
      setSummary({ text, outcome, stopped: stopping.current });
    }

    const n = (c, one, many) => `${c} ${c === 1 ? one : many}`;
    const label = view.selected ? "Save selected.." : "Save all..";
    const items = batch || [];
    const multiple = items.filter((i) => i.multiple).length;
    const skipped = items.filter((i) => i.skipped).length;
    const unmatched = batch && view.selected ? selectedIds.size - items.length : 0;

    return h(
      React.Fragment,
      null,
      host &&
        ReactDOM.createPortal(
          h(
            Button,
            { id: "tagger-save-all", disabled: view.busy || !view.count, onClick: () => setBatch(collect()) },
            label,
          ),
          host,
        ),
      h(
        Modal,
        {
          show: !!batch,
          onHide: () => setBatch(null),
          onEntered: () => cancelRef.current?.focus(),
          id: "tsa-confirm",
        },
        h(Modal.Header, null, view.selected ? "Save selected scenes?" : "Save all scenes?"),
        h(
          Modal.Body,
          null,
          h(
            "p",
            null,
            `This will save scraped metadata to ${n(items.length, "scene", "scenes")} on this page. This can't be undone.`,
          ),
          h(
            "ul",
            null,
            multiple > 0 &&
              h(
                "li",
                null,
                `${n(multiple, "scene has", "scenes have")} more than one match. The selected match will be used.`,
              ),
            skipped > 0 &&
              h(
                "li",
                null,
                `${n(skipped, "scene has", "scenes have")} performers or a studio set to Skip. Those won't be added.`,
              ),
            unmatched > 0 &&
              h(
                "li",
                null,
                `${n(unmatched, "selected scene has", "selected scenes have")} no match here and won't be saved.`,
              ),
            batch &&
              document.querySelector(SEL.source)?.value.startsWith("stashbox:") &&
              h(
                "li",
                null,
                "Fingerprints will be queued. Nothing is sent to stash-box until you submit them.",
              ),
          ),
        ),
        h(
          Modal.Footer,
          null,
          h(
            Button,
            { variant: "secondary", ref: cancelRef, onClick: () => setBatch(null) },
            intl.formatMessage({ id: "actions.cancel" }),
          ),
          h(
            Button,
            { id: "tsa-ok", disabled: !items.length, onClick: () => run(items) },
            `Save ${n(items.length, "scene", "scenes")}`,
          ),
        ),
      ),
      h(
        Modal,
        { show: !!progress, backdrop: "static", keyboard: false, onHide: () => {}, id: "tsa-progress" },
        progress &&
          h(
            Modal.Body,
            null,
            h("p", null, `Saving ${progress.done} of ${progress.total}`),
            h(ProgressBar, { now: (progress.done / progress.total) * 100 }),
          ),
        h(
          Modal.Footer,
          null,
          h(
            Button,
            {
              id: "tsa-stop",
              variant: "danger",
              onClick: () => {
                stopping.current = true;
              },
            },
            intl.formatMessage({ id: "actions.stop" }),
          ),
        ),
      ),
      h(
        Modal,
        { show: !!summary, onHide: () => setSummary(null), id: "tsa-summary" },
        summary &&
          h(
            Modal.Body,
            { className: "tagger-save-all-list" },
            h("p", null, summary.text + (summary.stopped ? " (stopped)" : "")),
            [
              ["failed", "Failed"],
              ["unconfirmed", "Not confirmed"],
              ["skipped", "No longer on the page"],
            ].map(
              ([k, t]) =>
                summary.outcome[k].length > 0 &&
                h(
                  "div",
                  { key: k, "data-outcome": k },
                  t,
                  h(
                    "ul",
                    null,
                    summary.outcome[k].map((i) =>
                      h(
                        "li",
                        { key: i.id },
                        h("a", { href: `scenes/${i.id}`, target: "_blank", rel: "noreferrer" }, i.title),
                      ),
                    ),
                  ),
                ),
            ),
          ),
        h(
          Modal.Footer,
          null,
          h(
            Button,
            { id: "tsa-close", onClick: () => setSummary(null) },
            intl.formatMessage({ id: "actions.close" }),
          ),
        ),
      ),
    );
  }

  Api.patch.after("FilteredSceneList", function () {
    const result = arguments[arguments.length - 1];
    return h(React.Fragment, null, result, h(SaveAll));
  });
})();
