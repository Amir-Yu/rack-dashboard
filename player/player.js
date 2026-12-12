/*
 * Kiosk player. Polls the API for the active screen list, rotates
 * through them, applies each screen's background and brightness, and
 * turns touches into gestures (see the "touch" section): hot zones and
 * screen-level gestures run here, widget-level ones in the runtime.
 */
const DEFAULT_ROTATE_MS = 15000;

const stage = document.getElementById("stage");
const frame = document.getElementById("screen-frame");

let screens = [];
let index = 0;
let paused = false;
let timer = null;
let rotateMs = DEFAULT_ROTATE_MS;
let shownKey = null; // id + updated_at of what's in the iframe now
let rotation = 0;    // clockwise degrees, from /api/display (settings)

// Sizes the stage to the logical dashboard and turns it onto the panel.
// The physical size is the viewport - whatever mode the Pi is actually
// driving - so this stays right even when the panel's EDID was missing.
// Transform lists apply right-to-left: rotate about the top-left corner,
// then shift the result back into view.
function applyRotation() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const sideways = rotation === 90 || rotation === 270;
  const w = sideways ? vh : vw;
  const h = sideways ? vw : vh;
  stage.style.width = w + "px";
  stage.style.height = h + "px";
  stage.style.transform = {
    0: "none",
    90: `translate(${vw}px, 0) rotate(90deg)`,
    180: `translate(${vw}px, ${vh}px) rotate(180deg)`,
    270: `translate(0, ${vh}px) rotate(270deg)`,
  }[rotation];
}
window.addEventListener("resize", applyRotation);

async function fetchJSON(url, fallback) {
  try {
    const res = await fetch(url);
    return res.ok ? await res.json() : fallback;
  } catch (e) {
    return fallback;
  }
}

function srcFor(screen) {
  // Layout screens are rendered by the shared runtime; html screens are
  // their own page. updated_at busts the cache after an edit.
  return screen.kind === "layout"
    ? `/runtime/?screen=${encodeURIComponent(screen.id)}&v=${screen.updated_at}`
    : `/screens/${screen.id}/index.html`;
}

// Tells the screen's page about panel events, if it uses the screen API
// (runtime/screen-api.js, documented in docs/SCREEN-API.md).
function emitToScreen(name, detail) {
  try {
    const api = frame.contentWindow && frame.contentWindow.RackDash;
    if (api && api._emit) api._emit(name, detail || {});
  } catch (e) {
    /* a page from elsewhere, or mid-navigation */
  }
}

function showScreen(screen) {
  const key = `${screen.id}@${screen.updated_at}`;
  if (key !== shownKey) {
    emitToScreen("hide");
    shownKey = key;
    frame.src = srcFor(screen);
  }
  if (screen.background) {
    stage.style.backgroundImage = `url(/backgrounds/${screen.background})`;
  } else {
    stage.style.backgroundImage = "none";
  }
}

function advance(delta) {
  if (screens.length === 0) return;
  index = (index + delta + screens.length) % screens.length;
  showScreen(screens[index]);
}

// How long the screen now showing stays up: its own duration_seconds,
// or the global rotate_seconds setting when it has none.
function currentDurationMs() {
  const s = screens[index];
  return s && s.duration_seconds ? s.duration_seconds * 1000 : rotateMs;
}

// ms = how long the current screen stays from now (default: its duration).
// A "leaving" event goes to the page 3 s before it rotates away.
let leaveTimer = null;
const LEAVING_MS = 3000;
function scheduleNext(ms) {
  clearTimeout(timer);
  clearTimeout(leaveTimer);
  timer = leaveTimer = null;
  if (paused || screens.length < 2) return;
  const dur = ms != null ? ms : currentDurationMs();
  timer = setTimeout(() => {
    advance(1);
    scheduleNext();
  }, dur);
  if (dur > LEAVING_MS + 1000) leaveTimer = setTimeout(() => emitToScreen("leaving", { in_ms: LEAVING_MS }), dur - LEAVING_MS);
}

// Rotation + brightness, polled every 5 s so a brightness slider in the
// editor takes effect almost immediately (screens/settings stay on 30 s).
const dim = document.getElementById("dim");
async function pollDisplay() {
  const display = await fetchJSON("/api/display", null);
  if (!display) return;
  touchIgnore = display.touch_ignore || {};
  if (display.rotation !== rotation) {
    rotation = display.rotation;
    applyRotation();
  }
  const b = display.brightness;
  baseDimOpacity = b ? b.overlay_opacity : 0;
  applyDim();
}

// Until an admin account exists, show the setup code and where to use it.
// /api/auth/status only includes the code for requests from the device
// itself - i.e. this kiosk.
const setupBox = document.getElementById("setup");
async function refreshSetup() {
  const st = await fetchJSON("/api/auth/status", null);
  if (!st || !st.setup_required || !st.setup_code) {
    setupBox.hidden = true;
    return;
  }
  const url = (st.urls || [])[0] || "http://<this device>:8000/login/";
  setupBox.textContent = "";
  const line = (text, cls) => {
    const d = document.createElement("div");
    if (cls) d.className = cls;
    d.textContent = text;
    setupBox.appendChild(d);
  };
  line("Set up the admin account – open " + url + " and enter:");
  line(st.setup_code.slice(0, 3) + " " + st.setup_code.slice(3), "code");
  setupBox.hidden = false;
}

async function refresh() {
  refreshSetup();
  const settings = await fetchJSON("/api/settings", null);
  if (settings && settings.touch) touchCfg = settings.touch;
  if (settings && settings.rotate_seconds) {
    const ms = settings.rotate_seconds * 1000;
    if (ms !== rotateMs) {
      rotateMs = ms;
      scheduleNext();
    }
  }

  const fresh = await fetchJSON("/api/screens/active", []);
  if (fresh.length === 0) return;
  // Stay on the same screen across list changes where possible.
  const currentId = screens[index] && screens[index].id;
  screens = fresh;
  const same = screens.findIndex((s) => s.id === currentId);
  index = same >= 0 ? same : Math.min(index, screens.length - 1);
  // Only reloads the iframe if this screen changed (see showScreen).
  showScreen(screens[index]);
  // Rotation may have been idle with a single screen; restart it if a
  // second one appeared.
  if (!paused && timer === null) scheduleNext();
}

// ------------------------------------------------------------ touch
// docs/DESIGN-platform.md §11. The Wisecoco's panel reports taps, long
// presses, swipes and two fingers (measured); Cog delivers them as
// pointer events. A gesture goes to the first of:
//   screen off (any touch wakes, nothing else) -> hot zone -> interactive
//   element (button) -> the widget's own touch map -> screen-level gesture.

let touchCfg = { long_press_ms: 600, dim_level: 20, zones: [], gestures: {} };
let screenOff = false;
let dimmed = false;
let baseDimOpacity = 0;             // from brightness settings (pollDisplay)
const offLayer = document.getElementById("off");

const stageW = () => parseFloat(stage.style.width) || window.innerWidth;
const stageH = () => parseFloat(stage.style.height) || window.innerHeight;

function logicalPoint(clientX, clientY) {
  const w = stageW(), h = stageH();
  switch (rotation) {
    case 90: return { x: clientY, y: h - clientX };
    case 180: return { x: w - clientX, y: h - clientY };
    case 270: return { x: w - clientY, y: clientX };
    default: return { x: clientX, y: clientY };
  }
}

function applyDim() {
  const dimOpacity = dimmed ? 1 - touchCfg.dim_level / 100 : 0;
  dim.style.opacity = String(Math.max(baseDimOpacity, dimOpacity));
}

// Screen-level actions (the widget-level ones run inside the runtime).
function runScreenAction(action) {
  if (!action || action === "none") return false;
  if (action === "view.next" || action === "view.prev") {
    advance(action === "view.next" ? 1 : -1);
    scheduleNext();
  } else if (action.startsWith("view.goto:")) {
    const i = screens.findIndex((s) => s.id === action.slice(10));
    if (i < 0) return false;
    index = i;
    showScreen(screens[index]);
    scheduleNext();
  } else if (action === "rotation.toggle") {
    paused = !paused;
    scheduleNext(); // clears the timer when paused
    emitToScreen(paused ? "pause" : "resume");
  } else if (action === "dim.toggle") {
    dimmed = !dimmed;
    applyDim();
    emitToScreen("dim", { on: dimmed });
  } else if (action === "screen.off") {
    screenOff = true;
    offLayer.hidden = false;
    emitToScreen("off");
  } else {
    return false;
  }
  return true;
}

// ------------------------------------------------------------ screen API bridge
// Private: only runtime/screen-api.js (window.RackDash) talks to this. The
// public, documented surface is RackDash - see docs/SCREEN-API.md.
window.__rdPlayer = {
  version: 1,
  info() {
    const s = screens[index] || {};
    return {
      screen: { id: s.id, name: s.name, kind: s.kind, duration_s: currentDurationMs() / 1000 },
      display: { width: stageW(), height: stageH(), rotation },
      paused, dimmed, count: screens.length, position: index,
      screens: screens.map((x) => ({ id: x.id, name: x.name })),
    };
  },
  action(name, arg) {
    switch (name) {
      case "next": return runScreenAction("view.next");
      case "prev": return runScreenAction("view.prev");
      case "go": return runScreenAction("view.goto:" + arg);
      case "pause": if (!paused) runScreenAction("rotation.toggle"); return true;
      case "resume": if (paused) runScreenAction("rotation.toggle"); return true;
      case "dim": if (arg == null ? true : !!arg !== dimmed) runScreenAction("dim.toggle"); return true;
      case "off": return runScreenAction("screen.off");
      case "hold":
        // Keep this screen up: its full time again, or at least `arg` seconds.
        scheduleNext(arg ? Math.max(arg * 1000, 1000) : undefined);
        return true;
      default: return false;
    }
  },
};

function zoneAt(p) {
  const w = stageW(), h = stageH();
  return (touchCfg.zones || []).find((z) => {
    const zw = (w * z.w_pct) / 100, zh = (h * z.h_pct) / 100;
    const left = p.x <= zw, right = p.x >= w - zw, top = p.y <= zh, bottom = p.y >= h - zh;
    return {
      "top-left": left && top, "top-right": right && top, "bottom-left": left && bottom, "bottom-right": right && bottom,
      left, right, top, bottom,
    }[z.anchor];
  });
}

// Routes a recognised gesture. Returns a short description for the log.
function dispatch(event, p, target) {
  const zone = zoneAt(p);
  if (zone && zone.actions && zone.actions[event]) {
    runScreenAction(zone.actions[event]);
    return `hot zone ${zone.anchor} -> ${zone.actions[event]}`;
  }
  // Screen API (docs/SCREEN-API.md): an element marked data-touch owns every
  // gesture that starts on it (drag, swipe, long press, two fingers) - a
  // drawing pad or slider doesn't flip screens. Hot zones above still win.
  if (target && target.closest && target.closest("[data-touch]")) {
    return "handled by the screen ([data-touch])";
  }
  if (event === "tap" && target && target.closest && target.closest("button, a, input, select, textarea")) {
    return "a button in the screen (handled by it)";
  }
  // The widget under the finger (layout screens only).
  const widget = target && target.closest && target.closest(".widget");
  const rt = frame.contentWindow && frame.contentWindow.RD_RUNTIME;
  if (widget && rt) {
    const r = rt.touch(widget, event);
    if (r && r.handled) return `widget -> ${r.action}`;
    if (r && r.screen) {
      runScreenAction(r.screen);
      return `widget -> ${r.screen}`;
    }
  }
  const g = (touchCfg.gestures || {})[event];
  if (g && g !== "none") {
    runScreenAction(g);
    return `screen gesture -> ${g}`;
  }
  return "nothing mapped";
}

// One recogniser per document (the player page and each loaded screen).
// toLogical maps an event to stage coordinates: inside the screen's own
// document clientX/Y already are (the browser maps touches through the
// CSS rotation); on the player page they're physical.
function attachGestures(doc, toLogical) {
  const pts = new Map();   // pointerId -> {x0, y0, x, y}
  let t0 = 0, maxPts = 0, longTimer = null, longFired = false, waking = false, startTarget = null, startP = null;
  const slop = () => stageW() * 0.03;

  const reset = () => {
    clearTimeout(longTimer);
    longTimer = null;
    longFired = waking = false;
    maxPts = 0;
  };

  doc.addEventListener("pointerdown", (e) => {
    const p = toLogical(e);
    if (pts.size === 0) {
      reset();
      t0 = Date.now();
      startTarget = e.target;
      startP = p;
      if (screenOff) {
        // Any touch wakes the screen and does nothing else [decided].
        waking = true;
        screenOff = false;
        offLayer.hidden = true;
        console.log("touch: woke the screen");
        emitToScreen("wake");
      } else if (e.target && e.target.closest && e.target.closest("[data-touch]")) {
        // Someone is using the screen's own controls: keep it up its full
        // time again rather than rotating away mid-use.
        scheduleNext();
      }
    }
    pts.set(e.pointerId, { x0: p.x, y0: p.y, x: p.x, y: p.y });
    maxPts = Math.max(maxPts, pts.size);
    clearTimeout(longTimer);
    if (pts.size === 1 && !waking) {
      longTimer = setTimeout(() => {
        const q = pts.get(e.pointerId);
        if (!q || pts.size !== 1 || Math.hypot(q.x - q.x0, q.y - q.y0) > slop()) return;
        longFired = true;  // fires while still held - feedback without lifting
        console.log(`touch: long_press at (${Math.round(q.x)},${Math.round(q.y)}) -> ${dispatch("long_press", q, startTarget)}`);
      }, touchCfg.long_press_ms);
    } else {
      longTimer = null;
    }
  }, true);

  doc.addEventListener("pointermove", (e) => {
    const q = pts.get(e.pointerId);
    if (!q) return;
    const p = toLogical(e);
    q.x = p.x;
    q.y = p.y;
    if (Math.hypot(q.x - q.x0, q.y - q.y0) > slop()) clearTimeout(longTimer);
  }, true);

  const end = (e) => {
    const q = pts.get(e.pointerId);
    if (!q) return;
    pts.delete(e.pointerId);
    if (pts.size > 0) return;           // wait for the last finger
    clearTimeout(longTimer);
    if (e.type === "pointercancel") {
      console.log("touch: cancelled by the browser (it took the gesture over)");
      return;
    }
    if (waking || longFired) return;
    const dx = q.x - q.x0, dy = q.y - q.y0, dist = Math.hypot(dx, dy), ms = Date.now() - t0;
    let event = null;
    if (maxPts >= 2) {
      if (dist < slop() * 2 && ms < touchCfg.long_press_ms) event = "two_finger_tap";
    } else if (Math.abs(dx) >= stageW() * 0.08 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      event = dx < 0 ? "swipe_left" : "swipe_right";
    } else if (Math.abs(dy) >= stageH() * 0.25 && Math.abs(dy) > Math.abs(dx) * 1.5) {
      event = dy < 0 ? "swipe_up" : "swipe_down";
    } else if (dist <= slop()) {
      event = "tap";
    }
    if (!event) {
      console.log(`touch: unrecognised (moved ${Math.round(dist)} px in ${ms} ms, ${maxPts} finger(s))`);
      return;
    }
    // Swipes are routed by where they started; taps by where they are.
    const at = event.startsWith("swipe") ? startP : q;
    console.log(`touch: ${event} at (${Math.round(at.x)},${Math.round(at.y)}) -> ${dispatch(event, at, startTarget)}`);
  };
  doc.addEventListener("pointerup", end, true);
  doc.addEventListener("pointercancel", end, true);
}

// Phantom-touch filter (display profile `touch.ignore_edges_px`, via
// /api/display): a touch that *starts* within N px of a physical panel edge
// is dropped before anything sees it - gestures, the screen's own handlers,
// the click that would follow. The Wisecoco reported hundreds of fake taps
// on its top pixel row at night, one of which paused the rotation.
let touchIgnore = {};
let ignoredCount = 0;
setInterval(() => {
  if (ignoredCount) console.log(`touch: ignored ${ignoredCount} touch(es) at the panel edge (phantom filter)`);
  ignoredCount = 0;
}, 60000);

// Distance of a logical (stage) point to each physical panel edge.
function physicalEdgeDist(p) {
  const w = stageW(), h = stageH(), x = p.x, y = p.y;
  switch (rotation) {
    case 90: return { top: x, right: y, bottom: w - x, left: h - y };
    case 180: return { top: h - y, right: x, bottom: y, left: w - x };
    case 270: return { top: w - x, right: h - y, bottom: x, left: y };
    default: return { top: y, right: w - x, bottom: h - y, left: x };
  }
}

function attachTouchFilter(win, toLogical) {
  const ignored = new Set();   // pointerIds of dropped touches
  let dropClickUntil = 0;
  const swallow = (e) => { e.stopImmediatePropagation(); e.preventDefault(); };
  win.addEventListener("pointerdown", (e) => {
    const edges = Object.keys(touchIgnore);
    if (!edges.length) return;
    const d = physicalEdgeDist(toLogical(e));
    if (edges.some((k) => d[k] < touchIgnore[k])) {
      ignored.add(e.pointerId);
      ignoredCount++;
      swallow(e);
    }
  }, true);
  win.addEventListener("pointermove", (e) => { if (ignored.has(e.pointerId)) swallow(e); }, true);
  for (const type of ["pointerup", "pointercancel"]) {
    win.addEventListener(type, (e) => {
      if (!ignored.delete(e.pointerId)) return;
      dropClickUntil = Date.now() + 500;
      swallow(e);
    }, true);
  }
  win.addEventListener("click", (e) => { if (Date.now() < dropClickUntil) swallow(e); }, true);
}

// The screen's own document (same-origin iframe) gets the touches while
// a screen is showing; the player page gets them when nothing covers it
// (e.g. the black "off" layer).
frame.addEventListener("load", () => {
  try {
    // Users' own HTML screens don't know about our gestures: stop the
    // browser from claiming swipes as scrolls there too.
    frame.contentDocument.documentElement.style.touchAction = "none";
    attachTouchFilter(frame.contentWindow, (e) => ({ x: e.clientX, y: e.clientY }));
    attachGestures(frame.contentDocument, (e) => ({ x: e.clientX, y: e.clientY }));
  } catch (err) {
    // Cross-origin screen (shouldn't happen) - touches just won't be handled.
  }
});
attachTouchFilter(window, (e) => logicalPoint(e.clientX, e.clientY));
attachGestures(document, (e) => logicalPoint(e.clientX, e.clientY));

(async function init() {
  applyRotation();
  await pollDisplay();
  setInterval(pollDisplay, 5000);
  await refresh();
  // Picks up screen add/remove/reorder/edit and settings changes without
  // a kiosk restart.
  setInterval(refresh, 30000);
})();
