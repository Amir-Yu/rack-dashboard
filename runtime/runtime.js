/*
 * Renders a layout screen: reads the screen's layout.json, places each
 * widget on a CSS grid, feeds them live values over one SSE stream, and
 * lets graph-type widgets pull history from /api/metrics/query.
 *
 *   /runtime/?screen=<id>            what the kiosk player iframes
 *   /runtime/?screen=<id>&preview=1  what the admin editor iframes - it
 *        doesn't fetch the layout, it re-renders on every
 *        postMessage({type: "layout", layout}) from the editor, so edits
 *        show before they're saved.
 *
 * Adding a widget type = adding a WIDGETS.<type> function below that
 * returns {series, live(values), resize(), destroy()} (all optional),
 * plus its fields in admin/admin.js so the editor can configure it.
 */
(function () {
  "use strict";

  const params = new URLSearchParams(location.search);
  const screenId = params.get("screen");
  const preview = params.has("preview");
  // ?demo=1 (the Widgets gallery): no API calls at all - every widget is
  // fed made-up but plausible data from DEMO below.
  const demo = params.has("demo");
  const root = document.getElementById("root");

  // Picked for contrast on the dark panels; series take them in order.
  const PALETTE = ["#4cc9f0", "#f4a261", "#80ed99", "#f72585", "#b8b8ff", "#ffd166"];
  const AXIS = { stroke: "#8b95a3", grid: "rgba(255,255,255,0.08)", font: '11px "DejaVu Sans", sans-serif' };

  let meta = {};      // series -> {label, unit}, from /api/metrics
  let mounted = [];   // [{el, inst}]
  let live = null;    // EventSource
  let resizeObs = null;

  // ------------------------------------------------------------ helpers

  function getJSON(url) {
    return fetch(url).then((r) => {
      if (!r.ok) throw new Error(url + " -> " + r.status);
      return r.json();
    });
  }

  function seriesQuery(list) {
    return list.map((s) => "series=" + encodeURIComponent(s)).join("&");
  }

  // ------------------------------------------------------------ demo data
  // Deterministic per series (same key -> same curve on every load), a mix
  // of a daily, an hourly and a 10-minute wave plus a little noise, so
  // every range from 15 min to 7 days looks like real data.

  const DEMO = {
    meta: {
      "local.cpu": { label: "Hub CPU", unit: "%" },
      "local.temp": { label: "Hub temp", unit: "°C" },
      "local.mem": { label: "Hub memory", unit: "%" },
      "local.net_down": { label: "Hub net ↓", unit: "bps" },
      "local.net_up": { label: "Hub net ↑", unit: "bps" },
      "local.mem_used": { label: "Hub memory used", unit: "B" },
      "local.mem_total": { label: "Hub memory total", unit: "B" },
      "local.disk_free": { label: "Hub disk free", unit: "B" },
      "local.disk_used": { label: "Hub disk used", unit: "B" },
      "local.disk_total": { label: "Hub disk size", unit: "B" },
      "local.uptime": { label: "Hub uptime", unit: "s" },
      "demo.gold": { label: "Gold", unit: "USD" },
      "demo.ip": { label: "Office PC address", unit: "" },
      "demo.online": { label: "Office PC online", unit: "" },
    },
    text: { "demo.ip": "192.168.1.20", "demo.online": true },
    devices: [
      { id: "nas", name: "NAS", stale: false, last_status: { host: { load1: 0.42 }, docker_containers: [1, 2, 3] } },
      { id: "docker-1", name: "Docker host", stale: false, last_status: { host: { load1: 1.87 }, docker_containers: [1, 2, 3, 4, 5, 6, 7] } },
      { id: "router", name: "Router", stale: true, last_status: null },
    ],
    hash(s) {
      let x = 2166136261;
      for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619);
      return (x >>> 0) / 4294967296;
    },
    shape(series) {
      const unit = (DEMO.meta[series] || {}).unit || (/temp/.test(series) ? "°C" : /net|bps/.test(series) ? "bps" : "%");
      if (unit === "°C") return { base: 50, amp: 5, noise: 0.8, min: 20, max: 90 };
      if (unit === "bps") return { base: 4e6, amp: 2.5e6, noise: 6e5, min: 0, max: 1e9 };
      if (unit === "USD") return { base: 2410, amp: 25, noise: 4, min: 0, max: 1e9 };
      return { base: 35, amp: 18, noise: 7, min: 0, max: 100 };
    },
    // Byte totals / uptime: fixed, plausible for a Pi 2 with a 32 GB card.
    fixed: { "local.mem_total": 970 * 2 ** 20, "local.disk_total": 29.5 * 2 ** 30 },
    value(series, t) {
      if (series in DEMO.text) return DEMO.text[series];
      if (series in DEMO.fixed) return DEMO.fixed[series];
      if (series === "local.uptime") return 3 * 86400 + 4 * 3600 + (t % 3600);
      if (series === "local.mem_used") return (0.25 + 0.1 * Math.sin(t / 600)) * DEMO.fixed["local.mem_total"];
      if (series === "local.disk_used") return 0.41 * DEMO.fixed["local.disk_total"];
      if (series === "local.disk_free") return 0.59 * DEMO.fixed["local.disk_total"];
      const s = DEMO.shape(series);
      const ph = DEMO.hash(series) * 6.283;
      const wave = 0.5 * Math.sin((t / 86400) * 6.283 + ph) + 0.3 * Math.sin((t / 3600) * 6.283 + ph * 2) + 0.2 * Math.sin((t / 600) * 6.283 + ph * 3);
      const noise = (DEMO.hash(series + Math.floor(t / 5)) - 0.5) * s.noise;
      return Math.max(s.min, Math.min(s.max, s.base + s.amp * wave + noise));
    },
    history(series, range, points) {
      const secs = rangeSeconds(range);
      const n = Math.max(20, Math.min(300, Math.round(points || 200)));
      const now = Date.now() / 1000;
      const ts = [];
      for (let i = 0; i <= n; i++) ts.push(Math.round(now - secs + (secs * i) / n));
      const out = {};
      series.forEach((s) => (out[s] = ts.map((t) => (typeof DEMO.value(s, t) === "number" ? DEMO.value(s, t) : null))));
      return Promise.resolve({ step: secs / n, ts, series: out });
    },
    live(series) {
      const tick = () => {
        const now = Date.now() / 1000;
        const values = {};
        series.forEach((s) => (values[s] = DEMO.value(s, now)));
        deliver(values);
      };
      tick();
      const id = setInterval(tick, 1000);
      return { close: () => clearInterval(id) };
    },
  };

  // points = the plot's width in px; the API averages down to about one
  // point per pixel so dense 5 s data doesn't draw as a solid block.
  function history(series, range, points) {
    if (demo) return DEMO.history(series, range, points);
    const p = points ? "&points=" + Math.max(10, Math.min(4000, Math.round(points))) : "";
    return getJSON("/api/metrics/query?" + seriesQuery(series) + "&range=" + encodeURIComponent(range) + p);
  }

  // Axis tick labels: decimals follow the tick spacing, so a 0.1°C step
  // shows 46.3/46.4/46.5 instead of repeating a rounded "46.4".
  function axisValues(unit) {
    return (plot, ticks, axisIdx, space, incr) => {
      if (unit === "bps") return ticks.map((t) => fmt(t, unit, 0));
      const d = incr > 0 ? Math.max(0, Math.min(3, -Math.floor(Math.log10(incr)))) : 0;
      return ticks.map((t) => fmt(t, unit, d));
    };
  }

  function rangeSeconds(range) {
    const m = /^(\d+)([smhd])$/.exec(range || "");
    if (!m) return 3600;
    return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
  }

  // Short ranges come from the 5 s in-memory tier and move visibly;
  // longer ones are 1-min averages, so refetching faster is wasted work.
  function refreshMs(range) {
    return rangeSeconds(range) <= 3600 ? 5000 : 60000;
  }

  function unitOf(series, override) {
    if (override != null && override !== "") return override;
    return (meta[series] && meta[series].unit) || "";
  }

  function labelOf(series) {
    return (meta[series] && meta[series].label) || series;
  }

  function fmt(value, unit, decimals) {
    if (value == null) return "–";
    // Text / yes-no data points (an IP, a hostname, a status) as-is.
    if (typeof value === "string") return value + (unit ? " " + unit : "");
    if (typeof value === "boolean") return value ? "yes" : "no";
    if (isNaN(value)) return "–";
    if (unit === "bps") {
      const names = ["b/s", "Kb/s", "Mb/s", "Gb/s"];
      let v = value;
      let i = 0;
      while (Math.abs(v) >= 1000 && i < names.length - 1) {
        v /= 1000;
        i++;
      }
      return v.toFixed(decimals != null ? decimals : v < 10 ? 1 : 0) + " " + names[i];
    }
    if (unit === "B") {
      const names = ["B", "KB", "MB", "GB", "TB"];
      let v = value;
      let i = 0;
      while (Math.abs(v) >= 1024 && i < names.length - 1) {
        v /= 1024;
        i++;
      }
      return v.toFixed(decimals != null ? decimals : v < 10 && i ? 1 : 0) + " " + names[i];
    }
    if (unit === "s" && decimals == null) {
      // Durations (uptime): "3d 4h", "4h 12m", "12m 5s".
      const s = Math.max(0, Math.floor(value));
      const d = Math.floor(s / 86400), hr = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
      return d ? d + "d " + hr + "h" : hr ? hr + "h " + m + "m" : m + "m " + (s % 60) + "s";
    }
    const d = decimals != null ? decimals : unit === "%" ? 0 : unit === "°C" ? 1 : 2;
    const tight = unit === "%" || unit === "°C";
    return value.toFixed(d) + (unit ? (tight ? unit : " " + unit) : "");
  }

  function level(value, cfg) {
    if (value == null) return "";
    if (cfg.crit != null && value >= cfg.crit) return "crit";
    if (cfg.warn != null && value >= cfg.warn) return "warn";
    return "";
  }

  function sizeOf(el) {
    const r = el.getBoundingClientRect();
    return { width: Math.max(10, Math.floor(r.width)), height: Math.max(10, Math.floor(r.height)) };
  }

  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  // Translucent area fill for a #rrggbb colour; named colours get no fill.
  function fillOf(color) {
    return /^#[0-9a-f]{6}$/i.test(color) ? color + "26" : undefined;
  }

  function columns(data, series) {
    return [data.ts].concat(series.map((s) => data.series[s] || []));
  }

  // Polls fn now and every `ms`; returns a stop function.
  function every(ms, fn) {
    fn();
    const id = setInterval(fn, ms);
    return () => clearInterval(id);
  }

  // ------------------------------------------------------------ widgets

  const WIDGETS = {};

  // Big current value, optional sparkline under it, warn/crit colouring.
  WIDGETS.number = function (el, cfg) {
    el.classList.add("w-number");
    const unit = unitOf(cfg.metric, cfg.unit);
    el.appendChild(h("div", "w-label", cfg.label || labelOf(cfg.metric)));
    const valueEl = el.appendChild(h("div", "w-value", "–"));
    const sparkEl = el.appendChild(h("div", "w-spark"));

    let plot = null;
    let stop = null;
    let spark = cfg.spark;   // changes with the spark.next touch action
    const color = cfg.color || accentOf(cfg) || PALETTE[0];
    const startSpark = () => {
      if (stop) stop();
      stop = every(refreshMs(spark), () => {
        history([cfg.metric], spark, sizeOf(sparkEl).width).then((d) => {
          const cols = columns(d, [cfg.metric]);
          if (!plot) {
            plot = new uPlot({
              ...sizeOf(sparkEl),
              cursor: { show: false },
              legend: { show: false },
              select: { show: false },
              padding: [4, 0, 0, 0],
              axes: [{ show: false }, { show: false }],
              scales: { x: { time: true, range: () => [Date.now() / 1000 - rangeSeconds(spark), Date.now() / 1000] } },
              series: [{}, { stroke: color, width: 1.5, fill: fillOf(color), points: { show: false }, spanGaps: true }],
            }, cols, sparkEl);
          } else {
            plot.setData(cols);
          }
        }).catch((e) => console.warn("spark", cfg.metric, e));
      });
    };
    if (spark) startSpark();
    else el.classList.add("no-spark");
    const SPARKS = ["15m", "1h", "24h", "7d"];

    return {
      series: [cfg.metric],
      actions: spark ? {
        "spark.next": () => {
          spark = SPARKS[(SPARKS.indexOf(spark) + 1) % SPARKS.length];
          startSpark();
        },
      } : {},
      live(values) {
        const v = values[cfg.metric];
        valueEl.textContent = fmt(v, unit, cfg.decimals);
        el.dataset.level = level(v, cfg);
      },
      resize() {
        if (plot) plot.setSize(sizeOf(sparkEl));
      },
      destroy() {
        if (stop) stop();
        if (plot) plot.destroy();
      },
    };
  };

  // Multi-series time graph. Series with different units get their own
  // y scale (first unit on the left axis, second on the right).
  WIDGETS.graph = function (el, cfg) {
    el.classList.add("w-graph");
    const series = (cfg.metrics || []).filter(Boolean);
    let range = cfg.range || "1h";
    const ranges = cfg.ranges || [];

    // Per-series colours (cfg.colors), else the accent for the first, else the palette.
    const colorOf = (i) => ((cfg.colors || [])[i]) || (i === 0 && accentOf(cfg)) || PALETTE[i % PALETTE.length];
    const head = el.appendChild(h("div", "w-graph-head"));
    const legend = head.appendChild(h("div", "w-legend"));
    const valEls = {};
    if (cfg.label) legend.appendChild(h("span", "w-label", cfg.label));
    series.forEach((s, i) => {
      const item = legend.appendChild(h("span", "item"));
      const dot = item.appendChild(h("span", "dot"));
      dot.style.background = colorOf(i);
      item.appendChild(document.createTextNode(labelOf(s)));
      valEls[s] = item.appendChild(h("span", "val", ""));
    });

    const plotEl = el.appendChild(h("div", "w-plot"));
    if (!series.length) {
      plotEl.appendChild(h("div", "w-error", "No metrics selected"));
      return {};
    }

    const units = [];
    series.forEach((s) => {
      const u = unitOf(s);
      if (units.indexOf(u) < 0) units.push(u);
    });
    const scaleKey = (u) => "u:" + u;

    const scales = { x: { time: true, range: () => [Date.now() / 1000 - rangeSeconds(range), Date.now() / 1000] } };
    units.forEach((u, i) => {
      scales[scaleKey(u)] = {};
      // Optional fixed bounds apply to the first (left-axis) unit.
      if (i === 0 && (cfg.min != null || cfg.max != null)) {
        scales[scaleKey(u)].range = (plot, lo, hi) => [cfg.min != null ? cfg.min : lo, cfg.max != null ? cfg.max : hi];
      }
    });

    const showGrid = cfg.grid !== false;
    const axes = [{ stroke: AXIS.stroke, font: AXIS.font, grid: { show: showGrid, stroke: AXIS.grid }, ticks: { stroke: AXIS.grid }, size: 24 }];
    units.slice(0, 2).forEach((u, i) => {
      axes.push({
        scale: scaleKey(u),
        side: i === 0 ? 3 : 1,
        stroke: AXIS.stroke,
        font: AXIS.font,
        size: 54,
        // Min px between y ticks - uPlot's default packs a 1920px-tall
        // graph with a label every few percent.
        space: 40,
        grid: { show: i === 0 && showGrid, stroke: AXIS.grid },
        ticks: { stroke: AXIS.grid },
        values: axisValues(u),
      });
    });

    const opts = () => ({
      ...sizeOf(plotEl),
      cursor: { show: false },
      legend: { show: false },
      select: { show: false },
      scales,
      axes,
      series: [{}].concat(series.map((s, i) => ({
        label: labelOf(s),
        scale: scaleKey(unitOf(s)),
        stroke: colorOf(i),
        width: cfg.lineWidth || 1.5,
        fill: cfg.fill ? fillOf(colorOf(i)) : undefined,
        points: { show: false },
        // Series are aligned on shared timestamps; one that reports less
        // often than 5 s (agents: every 10 s) has nulls in between that
        // would otherwise break its line into fragments.
        spanGaps: true,
      }))),
    });

    let plot = null;
    let stop = null;
    function load() {
      history(series, range, sizeOf(plotEl).width).then((d) => {
        const cols = columns(d, series);
        if (!plot) plot = new uPlot(opts(), cols, plotEl);
        else plot.setData(cols);
      }).catch((e) => console.warn("graph", e));
    }
    function start() {
      if (stop) stop();
      stop = every(refreshMs(range), load);
    }

    let bar = null;
    const setRange = (r) => {
      range = r;
      if (bar) bar.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x.textContent === r));
      start();
    };
    if (ranges.length) {
      bar = head.appendChild(h("div", "w-ranges"));
      ranges.forEach((r) => {
        const b = bar.appendChild(h("button", r === range ? "active" : "", r));
        // data-touch: the player leaves taps on this alone (it's a button).
        b.dataset.touch = "";
        b.addEventListener("click", () => setRange(r));
      });
    }
    start();
    // Touch actions: step through the range buttons' list (or a default one).
    const cycle = ranges.length ? ranges : ["15m", "1h", "24h", "7d"];
    const step = (d) => setRange(cycle[(cycle.indexOf(range) + d + cycle.length) % cycle.length]);

    return {
      series,
      actions: { "range.next": () => step(1), "range.prev": () => step(-1) },
      live(values) {
        series.forEach((s) => {
          valEls[s].textContent = fmt(values[s], unitOf(s));
        });
      },
      resize() {
        if (plot) plot.setSize(sizeOf(plotEl));
      },
      destroy() {
        if (stop) stop();
        if (plot) plot.destroy();
      },
    };
  };

  // 240° arc gauge.
  WIDGETS.gauge = function (el, cfg) {
    el.classList.add("w-gauge");
    const min = cfg.min != null ? cfg.min : 0;
    const max = cfg.max != null ? cfg.max : 100;
    const unit = unitOf(cfg.metric, cfg.unit);
    el.appendChild(h("div", "w-label", cfg.label || labelOf(cfg.metric)));

    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 100 80");
    const pt = (deg) => {
      const a = (deg * Math.PI) / 180;
      return (50 + 40 * Math.cos(a)).toFixed(2) + " " + (50 + 40 * Math.sin(a)).toFixed(2);
    };
    // From 150° to 390° (clockwise, SVG y-down), leaving the gap at the bottom.
    const d = "M " + pt(150) + " A 40 40 0 1 1 " + pt(30);
    const track = document.createElementNS(NS, "path");
    const fill = document.createElementNS(NS, "path");
    [track, fill].forEach((p, i) => {
      p.setAttribute("d", d);
      p.setAttribute("fill", "none");
      p.setAttribute("stroke-width", String(cfg.arcWidth || 9));
      p.setAttribute("stroke-linecap", "round");
      p.setAttribute("pathLength", "100");
      p.setAttribute("class", i ? "fill" : "track");
      svg.appendChild(p);
    });
    fill.setAttribute("stroke-dasharray", "0 100");
    const text = document.createElementNS(NS, "text");
    text.setAttribute("x", "50");
    text.setAttribute("y", "56");
    text.setAttribute("text-anchor", "middle");
    text.setAttribute("font-size", String(16 * valueScale(cfg)));
    text.textContent = "–";
    svg.appendChild(text);
    el.appendChild(svg);

    return {
      series: [cfg.metric],
      live(values) {
        const v = values[cfg.metric];
        const pct = v == null ? 0 : Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100));
        fill.setAttribute("stroke-dasharray", pct.toFixed(1) + " 100");
        text.textContent = fmt(v, unit, cfg.decimals);
        el.dataset.level = level(v, cfg);
      },
    };
  };

  WIDGETS.clock = function (el, cfg) {
    el.classList.add("w-clock");
    // The first zone is the clock's own; `zones` are extra ones the
    // tz.next touch action steps through ("" = the device's local time).
    const zones = [cfg.tz || ""].concat((cfg.zones || []).filter(Boolean));
    let zi = 0;
    let timeFmt;
    let dateFmt;
    const labelEl = h("div", "w-label");
    const setZone = (i) => {
      const tz = zones[i] || undefined;
      try {
        timeFmt = new Intl.DateTimeFormat(undefined, {
          timeZone: tz, hour: "2-digit", minute: "2-digit",
          second: cfg.seconds === false ? undefined : "2-digit", hour12: !!cfg.hour12,
        });
        dateFmt = new Intl.DateTimeFormat(undefined, { timeZone: tz, weekday: "short", day: "numeric", month: "short" });
      } catch (e) {
        return "Unknown time zone: " + tz;
      }
      zi = i;
      // A custom label names the clock's own zone; extra zones show their city.
      labelEl.textContent = i === 0 && cfg.label ? cfg.label : tz ? tz.split("/").pop().replace(/_/g, " ") : "";
      labelEl.hidden = !labelEl.textContent;
      return null;
    };
    const err = setZone(0);
    if (err) {
      el.appendChild(h("div", "w-error", err));
      return {};
    }
    el.appendChild(labelEl);
    const timeEl = el.appendChild(h("div", "time"));
    const dateEl = cfg.date === false ? null : el.appendChild(h("div", "date"));
    const tick = () => {
      const now = new Date();
      timeEl.textContent = timeFmt.format(now);
      if (dateEl) dateEl.textContent = dateFmt.format(now);
    };
    const stop = every(1000, tick);
    return {
      destroy: stop,
      actions: zones.length > 1 ? {
        "tz.next": () => {
          let i = zi;
          do { i = (i + 1) % zones.length; } while (setZone(i) && i !== zi);
          tick();
        },
      } : {},
    };
  };

  // Agent-reporting machines: green/red by staleness, load and container count.
  WIDGETS.devices = function (el, cfg) {
    el.classList.add("w-devices");
    const head = el.appendChild(h("div", "head"));
    head.appendChild(h("div", "w-label", cfg.label || "Devices"));
    const summary = head.appendChild(h("div", "summary"));
    const list = el.appendChild(h("ul"));
    const only = cfg.devices && cfg.devices.length ? cfg.devices : null;

    const stop = every(10000, () => {
      (demo ? Promise.resolve(DEMO.devices.slice()) : getJSON("/api/devices")).then((devices) => {
        if (only) devices = devices.filter((d) => only.indexOf(d.id) >= 0);
        list.textContent = "";
        if (!devices.length) {
          list.appendChild(h("li", "empty", "No devices reporting yet"));
          summary.textContent = "";
          return;
        }
        let up = 0;
        devices.forEach((d) => {
          if (!d.stale) up++;
          const li = list.appendChild(h("li", d.stale ? "stale" : ""));
          li.appendChild(h("span", "dot"));
          li.appendChild(h("span", "name", d.name));
          const st = d.last_status || {};
          const load = st.host && st.host.load1 != null ? "load " + st.host.load1.toFixed(2) : "";
          const ctrs = st.docker_containers ? st.docker_containers.length + " ctr" : "";
          li.appendChild(h("span", "meta", d.stale ? "offline" : [load, ctrs].filter(Boolean).join(" · ")));
        });
        summary.textContent = up + " up" + (devices.length - up ? " / " + (devices.length - up) + " down" : "");
      }).catch((e) => console.warn("devices", e));
    });
    return { destroy: stop };
  };

  // Fonts that are actually installed on the Pi (fonts-dejavu-core).
  const FONTS = {
    sans: '"DejaVu Sans", system-ui, sans-serif',
    serif: '"DejaVu Serif", Georgia, serif',
    mono: '"DejaVu Sans Mono", Consolas, monospace',
  };

  WIDGETS.text = function (el, cfg) {
    el.classList.add("w-text");
    const t = el.appendChild(h("div", "w-text-body", cfg.text || ""));
    t.style.fontSize = (cfg.size || 24) + "px";
    t.style.textAlign = cfg.align || "left";
    t.style.fontFamily = FONTS[cfg.font] || FONTS.sans;
    t.style.fontWeight = cfg.bold ? "700" : "400";
    if (cfg.color) t.style.color = cfg.color;
    return {};
  };

  // A web page: a file from this screen's own folder ("widget.html") or an
  // external http(s) address. External pages are a different origin, so
  // they can't reach this page or the hub's API; they run sandboxed (no
  // top-level navigation, no downloads). Sites that forbid framing
  // (X-Frame-Options) stay blank - nothing to do about that from here.
  WIDGETS.html = function (el, cfg) {
    el.classList.add("w-html");
    const src = (cfg.src || "").trim();
    const external = /^https?:\/\//i.test(src);
    if (!external && (!/^[\w\-./]+$/.test(src) || src.indexOf("..") >= 0 || (!screenId && !demo))) {
      el.appendChild(h("div", "w-error", "web page: set a file in this screen's folder or an https:// address"));
      return {};
    }
    const frame = el.appendChild(h("iframe"));
    if (external) frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
    frame.setAttribute("referrerpolicy", "no-referrer");
    const url = external ? src : demo ? "/runtime/" + src : "/screens/" + encodeURIComponent(screenId) + "/" + src;
    frame.src = url;
    // Zoom: render the page bigger/smaller than the cell (e.g. 50 % shows a
    // desktop-width page in a small cell).
    const zoom = cfg.zoom && cfg.zoom !== 100 ? Math.max(10, Math.min(400, cfg.zoom)) / 100 : 1;
    if (zoom !== 1) {
      frame.style.flex = "none";
      frame.style.width = 100 / zoom + "%";
      frame.style.height = 100 / zoom + "%";
      frame.style.transform = "scale(" + zoom + ")";
      frame.style.transformOrigin = "0 0";
    }
    let timer = null;
    if (cfg.refresh > 0) {
      timer = setInterval(() => {
        frame.src = url + (external ? (url.indexOf("?") < 0 ? "?" : "&") + "_t=" + Date.now() : "");
      }, Math.max(10, cfg.refresh) * 1000);
    }
    return { destroy: () => timer && clearInterval(timer) };
  };

  // Picture / animated GIF / short video, from this screen's media/ folder
  // ("media/cat.gif", uploaded in the editor) or an http(s) URL. Videos
  // play muted and looped - there's no audio path on the kiosk, and
  // browsers only autoplay muted video anyway.
  const VIDEO_EXT = /\.(mp4|m4v|webm|mov)$/i;

  function mediaUrl(src) {
    if (/^https?:\/\//i.test(src)) return src;
    if (!/^[\w\-./]+$/.test(src) || src.indexOf("..") >= 0) return null;
    // Gallery: bundled samples in /runtime/demo/.
    if (demo) return "/runtime/" + src;
    // Local: a plain relative path inside this screen's folder.
    if (screenId) {
      return "/screens/" + encodeURIComponent(screenId) + "/" + src;
    }
    return null;
  }

  WIDGETS.media = function (el, cfg) {
    el.classList.add("w-media");
    // The card's own file plus an optional playlist the media.next touch
    // action steps through (pictures and videos can be mixed).
    const items = [(cfg.src || "").trim()].concat((cfg.playlist || []).map((s) => String(s).trim())).filter(Boolean);
    if (!items.length) {
      el.appendChild(h("div", "w-error", "media: no file or URL chosen"));
      return {};
    }
    const fit = cfg.fit === "cover" ? "cover" : "contain";
    let node = null;
    let timer = null;
    let current = 0;

    const release = () => {
      if (timer) clearInterval(timer);
      timer = null;
      if (node && node.tagName === "VIDEO") {
        // Release the decoder: a Pi 2 has one hardware H.264 decoder.
        node.pause();
        node.removeAttribute("src");
        node.load();
      }
      if (node) node.remove();
      node = null;
    };

    const show = (i) => {
      release();
      current = i;
      const src = items[i];
      const url = mediaUrl(src);
      el.querySelectorAll(".w-error").forEach((e) => e.remove());
      if (!url) {
        el.appendChild(h("div", "w-error", "media: src must be media/<file> or an http(s) URL: " + src));
        return;
      }
      const isVideo = cfg.kind ? cfg.kind === "video" : VIDEO_EXT.test(src.split(/[?#]/)[0]);
      const fail = (what) => {
        if (node) node.remove();
        el.appendChild(h("div", "w-error", "Could not load " + what + ": " + src));
      };
      if (isVideo) {
        node = document.createElement("video");
        node.muted = true;          // property as well as attribute: WebKit checks the property for autoplay
        node.setAttribute("muted", "");
        node.autoplay = true;
        node.loop = cfg.loop !== false;
        node.playsInline = true;
        node.preload = "auto";
        node.addEventListener("error", () => fail("video"));
        node.src = url;
        const p = node.play();
        if (p && p.catch) p.catch(() => {}); // autoplay refusals surface as the error handler / a still frame
      } else {
        node = document.createElement("img");
        node.alt = cfg.label || "";
        node.decoding = "async";
        node.addEventListener("error", () => fail("image"));
        node.src = url;
        // Optional re-fetch for URLs whose content changes (a webcam
        // snapshot, a status image). Cache-busted so the kiosk re-downloads.
        if (cfg.refresh > 0) {
          timer = setInterval(() => {
            node.src = url + (url.indexOf("?") < 0 ? "?" : "&") + "_t=" + Date.now();
          }, Math.max(5, cfg.refresh) * 1000);
        }
      }
      node.className = "w-media-el";
      node.style.objectFit = fit;
      el.insertBefore(node, el.firstChild);
    };

    show(0);
    if (cfg.label) el.appendChild(h("div", "w-media-label", cfg.label));
    const actions = {
      "video.toggle": () => {
        if (node && node.tagName === "VIDEO") {
          if (node.paused) node.play().catch(() => {});
          else node.pause();
        }
      },
    };
    if (items.length > 1) actions["media.next"] = () => show((current + 1) % items.length);
    return { actions, destroy: release };
  };

  // An imported skin (runtime/skin.js, docs/DESIGN-platform.md §12a).
  // Its data points are only known once the package has loaded, so it
  // adds them to the live stream itself.
  WIDGETS.skin = function (el, cfg) {
    if (!window.RD_SKIN) {
      el.appendChild(h("div", "w-error", "skin support didn't load"));
      return {};
    }
    if (cfg.panel) el.classList.add("w-panel");
    return window.RD_SKIN.mount(el, cfg, {
      error: (msg) => h("div", "w-error", msg),
      onSeries: addSeries,
      unitOf: (series) => unitOf(series),
      // Preview only: the editor sizes the widget's cell to the skin's real size.
      onSize: (w, hgt) => {
        if (preview && parent !== window) parent.postMessage({ type: "widget-size", index: Number(el.dataset.index), w, h: hgt }, location.origin);
      },
    });
  };

  // ------------------------------------------------------------ shared style
  // cfg.style, the same block for every widget type (docs/DESIGN-platform.md
  // §12b item 6). Everything is optional; unset = the theme's look.

  function rgba(hex, alphaPct) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    const a = alphaPct == null ? 1 : Math.max(0, Math.min(100, alphaPct)) / 100;
    return "rgba(" + (n >> 16) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + a + ")";
  }

  function applyStyle(el, s) {
    if (!s) return;
    const st = el.style;
    if (s.bg || s.bgAlpha != null) st.background = rgba(s.bg || "#12161c", s.bgAlpha != null ? s.bgAlpha : 85);
    if (s.border || s.borderWidth) st.border = (s.borderWidth != null ? s.borderWidth : 1) + "px solid " + (s.border || "rgba(255,255,255,0.12)");
    if (s.radius != null) st.borderRadius = s.radius + "px";
    if (s.padding != null) st.padding = s.padding + "px";
    if (s.font && FONTS[s.font]) st.fontFamily = FONTS[s.font];
    if (s.color) {
      st.color = s.color;
      st.setProperty("--text", s.color);
    }
    if (s.labelColor) st.setProperty("--muted", s.labelColor);
    if (s.accent) st.setProperty("--ok", s.accent);
    if (s.valueSize) st.setProperty("--value-scale", String(s.valueSize / 100));
    if (s.label) el.dataset.label = s.label; // "hide" | "bottom"
  }

  // The widget's accent colour (graph line, sparkline, gauge), if styled.
  const accentOf = (cfg) => (cfg.style && cfg.style.accent) || null;
  const valueScale = (cfg) => (cfg.style && cfg.style.valueSize ? cfg.style.valueSize / 100 : 1);

  // ------------------------------------------------------------ rendering

  function teardown() {
    if (live) live.close();
    live = null;
    liveSeries = [];
    if (resizeObs) resizeObs.disconnect();
    mounted.forEach((m) => {
      try {
        if (m.inst.destroy) m.inst.destroy();
      } catch (e) {
        console.warn(e);
      }
    });
    mounted = [];
    root.textContent = "";
  }

  function setSizeVars(el) {
    const r = el.getBoundingClientRect();
    el.style.setProperty("--wh", r.height + "px");
    el.style.setProperty("--ww", r.width + "px");
  }

  let liveSeries = [];

  // One live update: each widget draws its value, then its rules and
  // placeholders (dynamics) are applied on top.
  function deliver(values) {
    Object.assign(latest, values);
    mounted.forEach((m) => {
      try {
        if (m.inst.live) m.inst.live(values);
        if (m.dyn) m.dyn.post();
      } catch (e) {
        console.warn("widget update", e);
      }
    });
  }

  // ------------------------------------------------------------ globals, placeholders, rules
  // docs/DESIGN-platform.md §12b items 3-5. Constants come from
  // /api/globals; computed globals are data points g.<name> on the live
  // stream. Formulas: runtime/formula.js (no eval).

  let latest = {};                                   // every live value seen
  let consts = {};                                   // global constants
  let computed = new Set();                          // names of computed globals
  const DEMO_GLOBALS = { accent: "#4cc9f0", site: "Rack 42", cpu_hot: 80 };

  function loadGlobals() {
    if (demo) {
      consts = { ...DEMO_GLOBALS };
      computed = new Set();
      return Promise.resolve();
    }
    return getJSON("/api/globals").then((g) => {
      consts = {};
      computed = new Set();
      (g.items || []).forEach((it) => {
        if (it.formula != null) computed.add(it.name);
        else consts[it.name] = it.value;
      });
    }).catch(() => {});
  }

  // A name in a formula / placeholder -> the series to stream for it (or null).
  function seriesFor(name, mainSeries) {
    if (name === "value") return mainSeries || null;
    if (computed.has(name)) return "g." + name;
    if (name in consts) return null;
    return name.indexOf(".") > 0 ? name : null;
  }

  function lookupFor(mainSeries) {
    return (name) => {
      if (name === "value") return mainSeries ? latest[mainSeries] : null;
      if (computed.has(name)) return latest["g." + name];
      if (name in consts) {
        const c = consts[name];
        const n = Number(c);
        return typeof c === "string" && c !== "" && !isNaN(n) ? n : c;
      }
      return latest[name];
    };
  }

  // "{value}", "{local.cpu}", "{local.cpu:1}" (decimals), "{site}" (constant).
  const PLACEHOLDER = /\{([A-Za-z_][\w.]*)(?::(\d))?\}/g;

  function fillText(tpl, mainSeries) {
    const look = lookupFor(mainSeries);
    return String(tpl).replace(PLACEHOLDER, (all, name, dec) => {
      const v = look(name);
      if (v == null || v === "") return name in consts ? "" : "–";
      if (typeof v === "number") {
        const series = seriesFor(name, mainSeries);
        return dec != null ? v.toFixed(Number(dec)) : series ? fmt(v, unitOf(series)) : String(v);
      }
      return String(v);
    });
  }

  function templateNames(tpl) {
    const out = [];
    String(tpl || "").replace(PLACEHOLDER, (all, name) => out.push(name));
    return out;
  }

  // Set up a widget's rules + placeholders. Returns null if it has none.
  function dynamics(el, cfg) {
    const main = cfg.metric || (cfg.metrics || [])[0] || null;
    const templates = [];
    const addTpl = (tpl, node) => {
      if (tpl && String(tpl).indexOf("{") >= 0 && node) templates.push({ tpl, node });
    };
    addTpl(cfg.label, el.querySelector(".w-label"));
    if (cfg.type === "text") addTpl(cfg.text, el.querySelector(".w-text-body"));
    if (cfg.type === "media") addTpl(cfg.label, el.querySelector(".w-media-label"));
    const rules = (cfg.rules || []).filter((r) => r && r.if);
    if (!templates.length && !rules.length) return null;

    const names = new Set();
    templates.forEach((t) => templateNames(t.tpl).forEach((n) => names.add(n)));
    rules.forEach((r) => {
      RD_FORMULA.names(r.if).forEach((n) => names.add(n));
      templateNames(r.text).forEach((n) => names.add(n));
    });
    const series = Array.from(names).map((n) => seriesFor(n, main)).filter(Boolean);

    // The widget's own look, to return to when no rule applies.
    const st = el.style;
    const base = { color: st.color, background: st.background, text: st.getPropertyValue("--text"), ok: st.getPropertyValue("--ok") };
    const valueNode = () => el.querySelector(".w-value, .w-text-body, .w-clock .time, .w-gauge text");
    const look = lookupFor(main);
    let lastError = null;

    return {
      series,
      post() {
        templates.forEach((t) => {
          const s = fillText(t.tpl, main);
          if (t.node.textContent !== s) t.node.textContent = s;
        });
        if (!rules.length) return;
        // Later rules win; nothing matching = the widget's own style.
        const fx = {};
        rules.forEach((r) => {
          try {
            const v = RD_FORMULA.evaluate(r.if, look);
            if (typeof v === "string" ? v !== "" && v !== "0" : !!v) Object.assign(fx, r);
            lastError = null;
          } catch (e) {
            if (String(e.message) !== lastError) console.warn("rule", r.if, e.message);
            lastError = String(e.message);
          }
        });
        st.color = fx.color || base.color;
        st.setProperty("--text", fx.color || base.text);
        st.background = fx.bg || base.background;
        st.setProperty("--ok", fx.accent || base.ok);
        st.visibility = fx.hide ? "hidden" : "";
        if (fx.text != null && fx.text !== "") {
          const node = valueNode();
          if (node) node.textContent = fillText(fx.text, main);
        }
      },
    };
  }

  // Widgets that learn their data points late (skins) extend the stream.
  function addSeries(list) {
    const missing = list.filter((s) => s && liveSeries.indexOf(s) < 0);
    if (!missing.length) return;
    if (live) live.close();
    live = null;
    startLive(liveSeries.concat(missing));
  }

  function startLive(series) {
    liveSeries = series.slice();
    if (!series.length) return;
    if (demo) {
      live = DEMO.live(series);
      return;
    }
    live = new EventSource("/api/metrics/live?" + seriesQuery(series));
    live.onmessage = (e) => deliver(JSON.parse(e.data));
    // EventSource reconnects on its own after errors (e.g. API restart).
  }

  function loadMeta() {
    if (demo) {
      meta = { ...DEMO.meta };
      return Promise.resolve();
    }
    return getJSON("/api/metrics").then((list) => {
      meta = {};
      list.forEach((m) => (meta[m.series] = m));
    }).catch(() => {});
  }

  let renderSeq = 0;

  async function render(layout) {
    // In preview the editor can post several layouts in quick succession;
    // only the newest one may build once metadata has loaded.
    const seq = ++renderSeq;
    await Promise.all([loadMeta(), loadGlobals()]);
    if (seq !== renderSeq) return;
    teardown();
    const grid = layout.grid || { cols: 12, rows: 4 };
    root.style.gridTemplateColumns = "repeat(" + grid.cols + ", minmax(0, 1fr))";
    root.style.gridTemplateRows = "repeat(" + grid.rows + ", minmax(0, 1fr))";
    root.style.gap = (grid.gap != null ? grid.gap : 8) + "px";

    const wanted = new Set();
    (layout.widgets || []).forEach((cfg, index) => {
      const el = root.appendChild(h("div", "widget"));
      el.dataset.index = index;
      el.style.gridColumn = cfg.x + 1 + " / span " + cfg.w;
      el.style.gridRow = cfg.y + 1 + " / span " + cfg.h;
      setSizeVars(el);
      applyStyle(el, cfg.style);
      let inst;
      try {
        const make = WIDGETS[cfg.type];
        if (!make) throw new Error("unknown widget type: " + cfg.type);
        inst = make(el, cfg) || {};
      } catch (e) {
        // One broken widget shouldn't take the rest of the screen down.
        el.textContent = "";
        el.appendChild(h("div", "w-error", String(e.message || e)));
        inst = {};
      }
      (inst.series || []).forEach((s) => s && wanted.add(s));
      let dyn = null;
      try {
        dyn = dynamics(el, cfg);
      } catch (e) {
        console.warn("rules", e);
      }
      if (dyn) dyn.series.forEach((s) => wanted.add(s));
      mounted.push({ el, inst, cfg, dyn });
    });

    resizeObs = new ResizeObserver((entries) => {
      entries.forEach((entry) => {
        const m = mounted.find((x) => x.el === entry.target);
        if (!m) return;
        setSizeVars(m.el);
        if (m.inst.resize) m.inst.resize();
      });
    });
    mounted.forEach((m) => resizeObs.observe(m.el));
    startLive(Array.from(wanted));
    // Placeholders with constants only (and last known values) show at once.
    mounted.forEach((m) => m.dyn && m.dyn.post());
  }

  // Called by the player (same origin) when a gesture lands on a widget:
  // docs/DESIGN-platform.md §11. The widget's layout.json `touch` maps
  // event -> action. Its own actions (range.next, media.next, ...) run
  // here; screen-level ones (view.next, screen.off, ...) go back to the
  // player. Returns null when the widget doesn't map this event.
  window.RD_RUNTIME = {
    touch(el, event) {
      const m = mounted.find((x) => x.el === el);
      const action = m && m.cfg.touch && m.cfg.touch[event];
      if (!action || action === "none") return null;
      const own = m.inst.actions && m.inst.actions[action];
      if (own) {
        own();
        return { handled: true, action };
      }
      return { screen: action };
    },
  };

  function showError(msg) {
    teardown();
    root.appendChild(h("div", "w-error", msg));
  }

  if (preview) {
    window.addEventListener("message", (e) => {
      if (e.origin !== location.origin) return;
      if (e.data && e.data.type === "layout") render(e.data.layout);
    });
    parent.postMessage({ type: "runtime-ready" }, location.origin);
  } else if (!screenId) {
    showError("No screen id given");
  } else {
    const load = () =>
      getJSON("/api/screens/" + encodeURIComponent(screenId) + "/layout")
        .then(render)
        .catch((e) => {
          showError("Could not load layout: " + e.message);
          setTimeout(load, 10000);
        });
    load();
  }
})();
