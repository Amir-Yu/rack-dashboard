/*
 * Rack Dashboard screen API, version 1 - for custom-HTML screens.
 * Reference: docs/SCREEN-API.md. Include it with
 *
 *   <script src="/runtime/screen-api.js"></script>
 *
 * and use window.RackDash. Works on the panel, in the editor's preview and
 * in a normal browser; panel controls only act on the panel (elsewhere
 * they do nothing and return false). Data calls work everywhere the hub's
 * API is reachable.
 */
(function () {
  "use strict";

  if (window.RackDash) return; // included twice

  // The panel's player, if this page is showing on the panel.
  function bridge() {
    try {
      return window.parent !== window && window.parent.__rdPlayer ? window.parent.__rdPlayer : null;
    } catch (e) {
      return null; // a parent from another origin
    }
  }

  // ------------------------------------------------------------ events
  const handlers = {};
  function on(name, fn) {
    (handlers[name] = handlers[name] || []).push(fn);
    // "show" already happened if the page is up: late listeners still get it.
    if (name === "show" && shown) setTimeout(() => fn({}), 0);
    return () => off(name, fn);
  }
  function off(name, fn) {
    handlers[name] = (handlers[name] || []).filter((f) => f !== fn);
  }
  function emit(name, detail) {
    (handlers[name] || []).slice().forEach((fn) => {
      try {
        fn(detail || {});
      } catch (e) {
        console.error("RackDash '" + name + "' handler:", e);
      }
    });
  }
  let shown = false;
  function fireShow() {
    shown = true;
    emit("show", {});
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fireShow);
  else setTimeout(fireShow, 0);

  // ------------------------------------------------------------ data
  function getJSON(url) {
    return fetch(url, { cache: "no-store" }).then((r) => {
      if (!r.ok) throw new Error(url + " -> HTTP " + r.status);
      return r.json();
    });
  }
  const q = (keys) => [].concat(keys).map((k) => "series=" + encodeURIComponent(k)).join("&");

  // One live stream for the whole page, reopened when the set of keys changes.
  const subs = new Set(); // {keys, cb}
  let stream = null;
  let streamKeys = "";
  let latest = {};
  function restream() {
    const keys = Array.from(new Set([].concat(...Array.from(subs).map((s) => s.keys)))).sort();
    const joined = keys.join(",");
    if (joined === streamKeys) return;
    streamKeys = joined;
    if (stream) stream.close();
    stream = null;
    if (!keys.length) return;
    stream = new EventSource("/api/metrics/live?" + q(keys));
    stream.onmessage = (e) => {
      const values = JSON.parse(e.data);
      Object.assign(latest, values);
      subs.forEach((s) => {
        const mine = {};
        s.keys.forEach((k) => (mine[k] = values[k] === undefined ? null : values[k]));
        try {
          s.cb(mine);
        } catch (err) {
          console.error("RackDash.subscribe callback:", err);
        }
      });
    };
  }

  // ------------------------------------------------------------ formatting
  function format(value, unit, decimals) {
    if (value == null) return "–";
    if (typeof value !== "number") return String(value) + (unit ? " " + unit : "");
    const scaleBy = (base, names) => {
      let v = value;
      let i = 0;
      while (Math.abs(v) >= base && i < names.length - 1) {
        v /= base;
        i++;
      }
      return v.toFixed(decimals != null ? decimals : v < 10 && i ? 1 : 0) + " " + names[i];
    };
    if (unit === "bps") return scaleBy(1000, ["b/s", "Kb/s", "Mb/s", "Gb/s"]);
    if (unit === "B") return scaleBy(1024, ["B", "KB", "MB", "GB", "TB"]);
    if (unit === "s" && decimals == null) { // durations, as widgets show them: "3d 4h", "4h 12m", "12m 5s"
      const s = Math.max(0, Math.floor(value));
      const dd = Math.floor(s / 86400), hr = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
      return dd ? dd + "d " + hr + "h" : hr ? hr + "h " + m + "m" : m + "m " + (s % 60) + "s";
    }
    const d = decimals != null ? decimals : unit === "%" ? 0 : unit === "°C" ? 1 : 2;
    return value.toFixed(d) + (unit ? (unit === "%" || unit === "°C" ? unit : " " + unit) : "");
  }

  // ------------------------------------------------------------ the API
  const act = (name, arg) => {
    const b = bridge();
    return b ? !!b.action(name, arg) : false;
  };

  window.RackDash = {
    version: 1,

    // Where this page runs.
    get onPanel() { return !!bridge(); },
    screen() {
      const b = bridge();
      return b ? b.info().screen : null;
    },
    display() {
      const b = bridge();
      return b ? b.info().display : { width: window.innerWidth, height: window.innerHeight, rotation: 0 };
    },
    screens() {
      const b = bridge();
      return b ? b.info().screens : [];
    },
    get paused() {
      const b = bridge();
      return b ? b.info().paused : false;
    },

    // Panel control (true = done, false = not on the panel / not possible).
    next: () => act("next"),
    prev: () => act("prev"),
    go: (screenId) => act("go", screenId),
    pause: () => act("pause"),
    resume: () => act("resume"),
    hold: (seconds) => act("hold", seconds),
    dim: (on) => act("dim", on),
    screenOff: () => act("off"),

    // Events: show, hide, leaving {in_ms}, pause, resume, dim {on}, off, wake.
    // on(name, fn) returns a function that stops listening; off(name, fn) too.
    on, off,

    // Data.
    points: () => getJSON("/api/datapoints"),
    get: (keys) => getJSON("/api/datapoints").then((list) => {
      const want = new Set([].concat(keys));
      const out = {};
      want.forEach((k) => (out[k] = null));
      list.forEach((p) => { if (want.has(p.key)) out[p.key] = p.value; });
      return out;
    }),
    subscribe(keys, cb) {
      const sub = { keys: [].concat(keys), cb };
      subs.add(sub);
      restream();
      return () => {
        subs.delete(sub);
        restream();
      };
    },
    latest: (key) => (key in latest ? latest[key] : null),
    history: (keys, range, points) => getJSON("/api/metrics/query?" + q(keys) + "&range=" + encodeURIComponent(range || "1h") +
      (points ? "&points=" + Math.max(10, Math.min(4000, Math.round(points))) : "")),
    globals: () => getJSON("/api/globals").then((g) => {
      const out = {};
      (g.items || []).forEach((it) => (out[it.name] = it.formula != null ? it.current : it.value));
      return out;
    }),
    format,

    // Internal: the player delivers events here.
    _emit: emit,
  };
})();
