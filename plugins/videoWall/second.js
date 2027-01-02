// The second window, for another monitor. It shows the small pictures, and the page keeps the big one.
// It draws them from the page's own videos: moving a <video> to another window would stop it.
(function () {
  "use strict";
  const Core = window.VideoWallCore;
  const AWAKE_TIME = 4000;

  function style(element, css) {
    element.style.cssText = css;
    return element;
  }

  // Where the other monitor is. Only some browsers can tell, and only on HTTPS or localhost. The rest return null.
  async function findScreens() {
    if (!window.getScreenDetails) return null;
    try {
      const { screens, currentScreen } = await window.getScreenDetails(); // Asks for permission the first time
      const other = screens.find((s) => s !== currentScreen);
      return other ? { current: currentScreen, other } : null;
    } catch {
      return null; // Refused
    }
  }

  // Opens the window. Has to be called from a click or key press. Returns null if the browser blocked it, or else
  // a function that closes it.
  //   stage: what fills this monitor, when the other one can be found
  //   getTiles: the small pictures, in order: [{ video, preview, ready, title, cover }]
  //   onKey, onPick(place from 1), onClose
  async function open({ stage, getTiles, onKey, onPick, onClose }) {
    const screens = await findScreens();
    // First, because one click is enough for both only in this order.
    if (screens && !document.fullscreenElement) {
      await stage.requestFullscreen({ screen: screens.current }).catch(() => {});
    }
    const { availLeft, availTop, availWidth, availHeight } = screens ? screens.other : {};
    const place = screens
      ? `left=${availLeft},top=${availTop},width=${availWidth},height=${availHeight}`
      : "width=960,height=540";
    const win = window.open("", "", `popup,${place}`);
    if (!win) return null;

    const doc = win.document;
    doc.title = "Video wall";
    style(doc.body, "margin:0;background:#000;overflow:hidden");
    const canvas = style(doc.createElement("canvas"), "display:block;width:100vw;height:100vh");
    const hint = style(
      doc.createElement("button"),
      "position:fixed;left:50%;bottom:2rem;transform:translateX(-50%);padding:0.75rem 1.25rem;border:0;" +
        "border-radius:6px;background:#137cbd;color:#fff;font:1rem sans-serif;cursor:pointer",
    );
    hint.id = "videowall-fill";
    hint.textContent = screens
      ? "Click to fill this screen"
      : "Drag this window to your other monitor, then click here to fill the screen";
    doc.body.append(canvas, hint);
    const context = canvas.getContext("2d");
    const covers = new Map(); // URL -> image
    let awakeUntil = Date.now() + AWAKE_TIME;
    let boxes = [];
    let closed = false;

    function toggleFullscreen() {
      if (doc.fullscreenElement) doc.exitFullscreen();
      else if (doc.documentElement.requestFullscreen) doc.documentElement.requestFullscreen().catch(() => {});
    }

    // What to show for a picture, or null when nothing has loaded yet
    function sourceOf({ video, preview, ready, cover }) {
      if (ready) return [video, video.videoWidth, video.videoHeight];
      if (preview.readyState >= 2) return [preview, preview.videoWidth, preview.videoHeight];
      if (!cover) return null;
      if (!covers.has(cover)) {
        if (covers.size > 20) covers.clear(); // Only the latest few matter.
        covers.set(cover, Object.assign(new Image(), { src: cover }));
      }
      const image = covers.get(cover);
      return image.naturalWidth ? [image, image.naturalWidth, image.naturalHeight] : null;
    }

    function label(text, x, y, width) {
      context.font = "16px sans-serif";
      context.fillStyle = "rgba(0, 0, 0, 0.6)";
      const size = Math.min(width - 16, context.measureText(text).width + 16);
      context.fillRect(x, y, size, 26);
      context.fillStyle = "#fff";
      context.fillText(text, x + 8, y + 19, size - 16);
    }

    function draw() {
      if (closed) return;
      win.requestAnimationFrame(draw);
      const ratio = win.devicePixelRatio || 1;
      const [width, height] = [win.innerWidth, win.innerHeight];
      if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      const tiles = getTiles();
      const awake = Date.now() < awakeUntil;
      boxes = Core.arrange(tiles.length, width, height);
      tiles.forEach((tile, i) => {
        const box = boxes[i];
        const source = sourceOf(tile);
        if (source) {
          const [image, w, h] = source;
          const scale = Math.min(box.width / w, box.height / h);
          context.drawImage(
            image,
            box.x + (box.width - w * scale) / 2,
            box.y + (box.height - h * scale) / 2,
            w * scale,
            h * scale,
          );
        }
        if (awake) label(`${i + 1}  ${tile.title}`, box.x + 8, box.y + 8, box.width);
      });
      hint.style.display = doc.fullscreenElement ? "none" : "";
      canvas.style.cursor = awake ? "pointer" : "none";
    }

    const wake = () => (awakeUntil = Date.now() + AWAKE_TIME);
    hint.addEventListener("click", toggleFullscreen);
    doc.addEventListener("mousemove", wake);
    canvas.addEventListener("click", (e) => {
      wake();
      const index = boxes.findIndex(
        (b) => e.clientX >= b.x && e.clientX < b.x + b.width && e.clientY >= b.y && e.clientY < b.y + b.height,
      );
      if (index >= 0) onPick(index + 1);
    });
    doc.addEventListener("keydown", (e) => {
      if (e.key === "f" && !e.ctrlKey && !e.metaKey && !e.altKey) toggleFullscreen();
      else onKey(e);
    });

    function close() {
      if (closed) return;
      closed = true;
      clearInterval(watch);
      window.removeEventListener("pagehide", close);
      win.close();
      onClose();
    }
    const watch = setInterval(() => win.closed && close(), 300);
    window.addEventListener("pagehide", close); // The page is reloading or closing.
    draw();
    return close;
  }

  window.VideoWallSecond = { open };
})();
