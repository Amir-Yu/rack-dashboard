/*
 * Imported widget skins (docs/DESIGN-platform.md §12a) - draws a
 * Rainmeter skin parsed by api/rainmeter.py, driven by our data points.
 *
 * Nothing from the skin is executed: options are parsed as numbers,
 * colours and formulas (our own small evaluator below), and all text is
 * set with textContent.
 *
 * Flow per update (the skin's Update=, at least 250 ms):
 *   measures  <- data point values (inputs) / clock / Calc formulas
 *   meters    <- text, values; then natural sizes are read, positions
 *                (X=10R, formulas, [Meter:W]) resolved in file order and
 *                applied - Rainmeter re-lays out every update too.
 * The skin is drawn at its own pixel size and scaled to fit the widget.
 *
 * Behaviour follows the Rainmeter manual (docs.rainmeter.net); this is a
 * re-implementation, not Rainmeter code.
 */
(function () {
  "use strict";

  const packages = new Map(); // id -> Promise<package>
  const fontsLoaded = new Map(); // package id -> Promise

  // Only the skin / theme layout this widget draws, not the whole suite.
  function loadPackage(id, cfg) {
    const q = cfg.layout ? "layout=" + encodeURIComponent(cfg.layout) : "skin=" + encodeURIComponent(cfg.skin || "");
    const key = id + "?" + q;
    if (!packages.has(key)) {
      packages.set(key, fetch("/api/skins/" + encodeURIComponent(id) + "/subset?" + q).then((r) => {
        if (!r.ok) throw new Error("skin package " + id + " not found (deleted?)");
        return r.json();
      }));
      packages.get(key).catch(() => packages.delete(key));
    }
    return packages.get(key);
  }

  function fileUrl(pkg, rel) {
    return "/skins/" + encodeURIComponent(pkg.id) + "/files/" + rel.split("/").map(encodeURIComponent).join("/");
  }

  function loadFonts(pkg) {
    if (!fontsLoaded.has(pkg.id)) {
      const jobs = (pkg.fonts || []).map((f) => {
        const names = [f.family, f.full, f.typographic].filter(Boolean);
        return Promise.all(Array.from(new Set(names)).map((name) => {
          try {
            const face = new FontFace(name, "url(" + JSON.stringify(fileUrl(pkg, f.file)) + ")",
              name === f.typographic ? { weight: String(f.weight || 400), style: f.italic ? "italic" : "normal" } : {});
            document.fonts.add(face);
            return face.load().catch(() => null);
          } catch (e) {
            return null;
          }
        }));
      });
      fontsLoaded.set(pkg.id, Promise.all(jobs));
    }
    return fontsLoaded.get(pkg.id);
  }

  function loadImage(url) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ url, w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve({ url, w: 0, h: 0, failed: true });
      img.src = url;
    });
  }

  // ------------------------------------------------------------ formulas
  // Rainmeter Calc syntax: + - * / % ^ (power), comparisons (= != <> < >
  // <= >=), && ||, ?:, functions, measure names as variables.

  const FUNCS = {
    abs: Math.abs, sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos,
    atan: Math.atan, atan2: Math.atan2, sqrt: Math.sqrt, ln: Math.log, log: Math.log10, exp: Math.exp,
    floor: Math.floor, ceil: Math.ceil, trunc: Math.trunc, sgn: Math.sign,
    frac: (x) => x - Math.trunc(x),
    round: (x, n) => { const p = Math.pow(10, n || 0); return Math.round(x * p) / p; },
    min: Math.min, max: Math.max, clamp: (x, a, b) => Math.min(Math.max(x, a), b),
    rad: (x) => (x * Math.PI) / 180, deg: (x) => (x * 180) / Math.PI,
  };
  const CONSTS = { pi: Math.PI, e: Math.E };

  function tokenize(src) {
    const out = [];
    const re = /\s*(0x[0-9a-f]+|\d+\.?\d*(?:e[+-]?\d+)?|\.\d+|[A-Za-z_@][\w@]*|&&|\|\||<=|>=|!=|<>|\*\*|[-+*/%^()?:,<>=!&|~])/giy;
    let m;
    let pos = 0;
    re.lastIndex = 0;
    while (pos < src.length) {
      re.lastIndex = pos;
      m = re.exec(src);
      if (!m) {
        if (/^\s*$/.test(src.slice(pos))) break;
        throw new Error("bad formula near " + src.slice(pos, pos + 10));
      }
      out.push(m[1]);
      pos = re.lastIndex;
    }
    return out;
  }

  // Precedence climbing. lookup(name) -> number (measure values).
  function evaluate(src, lookup) {
    const toks = tokenize(String(src));
    let i = 0;
    const peek = () => toks[i];
    const next = () => toks[i++];
    const BIN = {
      "||": [1, (a, b) => (a || b ? 1 : 0)], "&&": [2, (a, b) => (a && b ? 1 : 0)],
      "|": [3, (a, b) => a | b], "&": [4, (a, b) => a & b],
      "=": [5, (a, b) => (a === b ? 1 : 0)], "!=": [5, (a, b) => (a !== b ? 1 : 0)], "<>": [5, (a, b) => (a !== b ? 1 : 0)],
      "<": [6, (a, b) => (a < b ? 1 : 0)], ">": [6, (a, b) => (a > b ? 1 : 0)],
      "<=": [6, (a, b) => (a <= b ? 1 : 0)], ">=": [6, (a, b) => (a >= b ? 1 : 0)],
      "+": [7, (a, b) => a + b], "-": [7, (a, b) => a - b],
      "*": [8, (a, b) => a * b], "/": [8, (a, b) => (b === 0 ? 0 : a / b)], "%": [8, (a, b) => (b === 0 ? 0 : a % b)],
      "^": [10, (a, b) => Math.pow(a, b)], "**": [10, (a, b) => Math.pow(a, b)],
    };
    function primary() {
      const t = next();
      if (t === undefined) throw new Error("formula ends early");
      if (t === "(") {
        const v = ternary();
        if (next() !== ")") throw new Error("missing )");
        return v;
      }
      if (t === "-") return -unary();
      if (t === "+") return unary();
      if (t === "!") return unary() ? 0 : 1;
      if (t === "~") return ~unary();
      if (/^0x/i.test(t)) return parseInt(t, 16);
      if (/^[\d.]/.test(t)) return parseFloat(t);
      const low = t.toLowerCase();
      if (peek() === "(" && FUNCS[low]) {
        next();
        const args = [];
        if (peek() !== ")") {
          args.push(ternary());
          while (peek() === ",") {
            next();
            args.push(ternary());
          }
        }
        if (next() !== ")") throw new Error("missing ) after " + t);
        return FUNCS[low].apply(null, args);
      }
      if (low in CONSTS) return CONSTS[low];
      const v = lookup(t);
      return typeof v === "number" && isFinite(v) ? v : 0;
    }
    function unary() {
      return primary();
    }
    function binary(minPrec) {
      let left = unary();
      for (;;) {
        const op = peek();
        const def = BIN[op];
        if (!def || def[0] < minPrec) return left;
        next();
        const right = binary(op === "^" || op === "**" ? def[0] : def[0] + 1);
        left = def[1](left, right);
      }
    }
    function ternary() {
      const cond = binary(1);
      if (peek() !== "?") return cond;
      next();
      const a = ternary();
      if (next() !== ":") throw new Error("missing : in ?:");
      const b = ternary();
      return cond ? a : b;
    }
    const v = ternary();
    if (i < toks.length) throw new Error("unexpected " + toks[i]);
    return v;
  }

  // A number option: "12", "(#W#/2)" (vars already substituted), "-5".
  function num(text, lookup, dflt) {
    if (text == null || text === "") return dflt;
    const s = String(text).trim();
    if (/^[-+]?\d*\.?\d+$/.test(s)) return parseFloat(s);
    try {
      const v = evaluate(s, lookup || (() => 0));
      return isFinite(v) ? v : dflt;
    } catch (e) {
      return dflt;
    }
  }

  // ------------------------------------------------------------ colours

  function color(text, dflt) {
    if (text == null || text === "") return dflt;
    const s = String(text).trim();
    if (/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s)) {
      const a = s.length === 8 ? parseInt(s.slice(6, 8), 16) / 255 : 1;
      return "rgba(" + parseInt(s.slice(0, 2), 16) + "," + parseInt(s.slice(2, 4), 16) + "," + parseInt(s.slice(4, 6), 16) + "," + a.toFixed(3) + ")";
    }
    const parts = s.split(",").map((p) => num(p.trim(), null, NaN));
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => !isNaN(n))) {
      const a = parts.length >= 4 && !isNaN(parts[3]) ? parts[3] / 255 : 1;
      return "rgba(" + parts.slice(0, 3).map((n) => Math.round(Math.max(0, Math.min(255, n)))).join(",") + "," + Math.max(0, Math.min(1, a)).toFixed(3) + ")";
    }
    return dflt;
  }

  // ------------------------------------------------------------ time
  // strftime as Rainmeter uses it (%#d = no leading zero).

  const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  function strftime(fmt, d) {
    const pad = (n, w) => String(n).padStart(w || 2, "0");
    return fmt.replace(/%(#?)([a-zA-Z%])/g, (all, hash, c) => {
      const p = hash ? (n) => String(n) : pad;
      switch (c) {
        case "H": return p(d.getHours());
        case "I": return p(d.getHours() % 12 || 12);
        case "M": return p(d.getMinutes());
        case "S": return p(d.getSeconds());
        case "p": return d.getHours() < 12 ? "AM" : "PM";
        case "d": return p(d.getDate());
        case "e": return String(d.getDate());
        case "m": return p(d.getMonth() + 1);
        case "y": return pad(d.getFullYear() % 100);
        case "Y": return String(d.getFullYear());
        case "A": return DAYS[d.getDay()];
        case "a": return DAYS[d.getDay()].slice(0, 3);
        case "B": return MONTHS[d.getMonth()];
        case "b": case "h": return MONTHS[d.getMonth()].slice(0, 3);
        case "w": return String(d.getDay());
        case "u": return String(d.getDay() || 7);
        case "j": {
          const start = new Date(d.getFullYear(), 0, 1);
          return p(Math.floor((d - start) / 86400000) + 1, 3);
        }
        case "c": return d.toLocaleString();
        case "x": return d.toLocaleDateString();
        case "X": return d.toLocaleTimeString();
        case "Z": case "z": return "";
        case "%": return "%";
        default: return all;
      }
    });
  }

  // Rainmeter Uptime Format: %1 seconds, %2 minutes, %3 hours, %4 days, with
  // printf-ish flags: "%4!i!d %3!02i!:%2!02i!".
  function uptimeFormat(fmt, secs) {
    const total = Math.max(0, Math.floor(secs));
    const vals = { 1: total % 60, 2: Math.floor(total / 60) % 60, 3: Math.floor(total / 3600) % 24, 4: Math.floor(total / 86400) };
    return fmt.replace(/%([1-4])(?:!(0?)(\d*)i!)?/g, (all, n, zero, width) => {
      const v = String(vals[n]);
      return zero && width ? v.padStart(Number(width), "0") : v;
    });
  }

  // ------------------------------------------------------------ number text

  function scaled(value, mode, decimals) {
    // AutoScale: 1 = 1024 steps (k M G T), 2 = 1000 steps; "1k"/"2k" start at k.
    const m = String(mode || "0").toLowerCase();
    if (m === "0" || m === "") return { v: value, suffix: "" };
    const base = m[0] === "2" ? 1000 : 1024;
    const names = ["", "k", "M", "G", "T"];
    let i = 0;
    let v = value;
    while (Math.abs(v) >= base && i < names.length - 1) {
      v /= base;
      i++;
    }
    if (m.endsWith("k") && i === 0) {
      v /= base;
      i = 1;
    }
    return { v, suffix: names[i] };
  }

  // ------------------------------------------------------------ the skin

  function Skin(el, pkg, skin, cfg, ctx) {
    this.el = el;
    this.pkg = pkg;
    this.skin = skin;
    this.cfg = cfg;
    this.ctx = ctx;
    this.values = {};       // data point values (live)
    this.observedMax = {};  // measure -> running max, for inputs with no max
    this.measures = {};     // name (lower) -> {name, type, opts, value, str, min, max, avg}
    this.meters = [];
    this.tick = 0;
  }

  Skin.prototype.setupMeasures = function () {
    const inputs = {};
    (this.skin.inputs || []).forEach((inp) => (inputs[inp.measure.toLowerCase()] = inp));
    const chosen = this.cfg.inputs || {};
    Object.keys(this.skin.measures || {}).forEach((name) => {
      const opts = this.skin.measures[name];
      const type = (opts.measure || "").toLowerCase();
      const inp = inputs[name.toLowerCase()];
      const m = {
        name, type, opts, value: 0, str: "", history: [],
        min: num(opts.minvalue, null, 0),
        maxOpt: opts.maxvalue != null ? num(opts.maxvalue, null, null) : null,
        divider: Math.max(1, Math.round(num(opts.updatedivider, null, 1))),
        avg: Math.max(1, Math.round(num(opts.averagesize, null, 1))),
        input: null,
      };
      if (inp) {
        // The user's choice wins over the suggestion ("" = nothing).
        const own = Object.prototype.hasOwnProperty.call(chosen, name) ? chosen[name] : undefined;
        m.input = own === undefined ? {
          series: inp.series || [],
          scale: inp.scale || 1,
          maxSeries: inp.max_series || null,
          max: inp.max != null ? inp.max : null,
        } : {
          // Re-pointed by the user: a % value tops out at 100, a *_used /
          // *_free value at its *_total; anything else at the highest seen.
          series: own ? [own] : [],
          scale: 1,
          maxSeries: /_(used|free)$/.test(own || "") ? own.replace(/_(used|free)$/, "_total") : null,
          max: (this.ctx.unitOf && this.ctx.unitOf(own) === "%") ? 100 : null,
        };
      }
      if (type === "loop") m.value = num(opts.startvalue, null, 1);
      this.measures[name.toLowerCase()] = m;
    });
  };

  Skin.prototype.series = function () {
    const out = new Set();
    Object.values(this.measures).forEach((m) => {
      if (!m.input) return;
      m.input.series.forEach((s) => out.add(s));
      if (m.input.maxSeries) out.add(m.input.maxSeries);
    });
    return Array.from(out);
  };

  Skin.prototype.lookup = function (name) {
    const m = this.measures[String(name).toLowerCase()];
    return m ? m.value : 0;
  };

  Skin.prototype.maxOf = function (m) {
    if (m.maxOpt != null) return m.maxOpt;
    if (m.input) {
      if (m.input.maxSeries && typeof this.values[m.input.maxSeries] === "number") return this.values[m.input.maxSeries];
      if (m.input.max != null) return m.input.max;
      return Math.max(1, this.observedMax[m.name] || 1);
    }
    if (m.type === "loop") return num(m.opts.endvalue, null, 100);
    return 1;
  };

  Skin.prototype.updateMeasures = function () {
    const now = new Date();
    const lookup = (n) => this.lookup(n);
    Object.values(this.measures).forEach((m) => {
      // UpdateDivider=N: every Nth update - but a data-fed measure also
      // updates as soon as its first data arrives (Rainmeter has data at
      // load; ours comes a moment later over the live stream).
      const firstData = m.input && !m.hasData && m.input.series.some((s) => this.values[s] != null);
      if (firstData) m.hasData = true;
      if (this.tick % m.divider !== 0 && !firstData) return;
      const o = m.opts;
      let v = m.value;
      let str = null;
      if (m.input) {
        const vals = m.input.series.map((s) => this.values[s]);
        if (vals.some((x) => typeof x === "string" || typeof x === "boolean")) {
          str = vals.map((x) => (x == null ? "" : String(x))).join(" ");
          v = parseFloat(str) || 0;
        } else {
          v = vals.reduce((a, x) => a + (typeof x === "number" ? x : 0), 0) * m.input.scale;
        }
        if (v > (this.observedMax[m.name] || 0)) this.observedMax[m.name] = v;
        if (m.type === "uptime") str = uptimeFormat(o.format || "%4!i!d %3!i!:%2!02i!", v);
      } else if (m.type === "time") {
        let d = now;
        if (o.timezone && o.timezone.toLowerCase() !== "local") {
          const off = parseFloat(o.timezone) || 0;
          d = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + off * 3600000);
        }
        str = o.format ? strftime(o.format, d) : d.toLocaleTimeString();
        // A numeric format (e.g. %H) is the number value; otherwise local
        // seconds on Windows' 1601 timeline, so ValueRemainder=43200 works.
        v = o.format && /^\s*-?\d+(\.\d+)?\s*$/.test(str) ? parseFloat(str)
          : (d.getTime() - d.getTimezoneOffset() * 60000) / 1000 + 11644473600;
      } else if (m.type === "calc") {
        try {
          let f = o.formula || "0";
          // [mHour] inside a formula (DynamicVariables) = that measure's value now.
          if (f.indexOf("[") >= 0) f = this.sectionVars(f);
          if (/random/i.test(f)) {
            const lo = num(o.lowbound, null, 0);
            const hi = num(o.highbound, null, 100);
            f = f.replace(/random/gi, String(lo + Math.random() * (hi - lo)));
          }
          v = evaluate(f, lookup);
        } catch (e) {
          v = 0;
        }
      } else if (m.type === "plugin" && /chameleon/i.test(o.plugin || "")) {
        // Chameleon = colours from the Windows wallpaper. No wallpaper here:
        // a fixed palette that reads well on a dark panel.
        const rgb = chameleon(o.color);
        str = rgb ? ((o.format || "").toLowerCase() === "hex" ? rgb.map((n) => n.toString(16).padStart(2, "0")).join("") : rgb.join(",")) : "";
        v = 0;
      } else if (m.type === "string") {
        str = o.string || "";
        v = parseFloat(str) || 0;
      } else if (m.type === "loop") {
        const start = num(o.startvalue, null, 1);
        const end = num(o.endvalue, null, 100);
        const inc = num(o.increment, null, 1);
        v = m.ticked ? v + inc : start;
        m.ticked = true;
        if ((inc > 0 && v > end) || (inc < 0 && v < end)) v = start;
      } else {
        v = 0;
        str = "";
      }
      if (o.invertmeasure === "1" && !m.input) v = this.maxOf(m) - v + m.min;
      if (m.avg > 1) {
        m.history.push(v);
        if (m.history.length > m.avg) m.history.shift();
        v = m.history.reduce((a, x) => a + x, 0) / m.history.length;
      }
      if (str != null && o.substitute) str = substitute(str, o.substitute);
      m.value = v;
      m.str = str;
    });
    this.tick++;
  };

  const CHAMELEON = {
    foreground1: [232, 236, 241], foreground2: [76, 201, 240], background1: [22, 26, 32], background2: [38, 44, 54],
    average: [58, 68, 82], light1: [210, 216, 224], light2: [180, 190, 202], light3: [150, 162, 176], light4: [120, 132, 148],
    dark1: [16, 18, 22], dark2: [30, 34, 40], dark3: [44, 50, 60], dark4: [60, 68, 80],
  };

  function chameleon(name) {
    if (!name) return null; // the parent measure (Type=Desktop) has no colour of its own
    return CHAMELEON[String(name).toLowerCase()] || CHAMELEON.average;
  }

  function substitute(str, rule) {
    // Substitute="a":"b","c":"d"
    const re = /"([^"]*)"\s*:\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(rule))) {
      if (m[1] === "") {
        if (str === "") str = m[2];
      } else str = str.split(m[1]).join(m[2]);
    }
    return str;
  }

  // 0..1 of the measure's range. ValueRemainder is a *meter* option
  // (Rotator/Roundline: 43200 = one turn per 12 h) - reading it from the
  // measure froze every analog clock at 12 (found with real Rainmeter).
  Skin.prototype.pct = function (m, meter) {
    // No (or an unknown) measure: Rainmeter draws Roundline/Bar full - skins
    // use that for static rings and backgrounds (EqClock's face).
    if (!m) return meter && (meter.type === "roundline" || meter.type === "bar") ? 1 : 0;
    const o = m.opts;
    let v = m.value;
    // "ValueReminder" (sic) is accepted too - Rainmeter treats it as an alias.
    const mo = meter ? meter.o : {};
    const rem = num(mo.valueremainder || mo.valuereminder || o.valueremainder, null, 0);
    if (rem) return ((v % rem) + rem) % rem / rem;
    const max = this.maxOf(m);
    const span = max - m.min;
    return span ? Math.max(0, Math.min(1, (v - m.min) / span)) : 0;
  };

  // Section variables in dynamic options: [Measure], [Measure:], [Measure:2],
  // [Measure:%], [Measure:MaxValue], [Meter:X] / :Y / :W / :H.
  Skin.prototype.sectionVars = function (text) {
    if (text.indexOf("[") < 0) return text;
    return text.replace(/\[&?([\w@.\-]+)(?::([\w%,]*))?\]/g, (all, name, mod) => {
      const m = this.measures[name.toLowerCase()];
      if (m) {
        if (mod === undefined) return m.str != null ? m.str : String(Math.round(m.value * 1e5) / 1e5);
        const low = (mod || "").toLowerCase();
        if (low === "maxvalue") return String(this.maxOf(m));
        if (low === "minvalue") return String(m.min);
        if (low.startsWith("%")) {
          const d = parseInt(low.split(",")[1] || "0", 10);
          return (this.pct(m) * 100).toFixed(d);
        }
        if (/^\d+$/.test(low)) return m.value.toFixed(Number(low));
        return String(m.value);
      }
      const meter = this.meterByName[name.toLowerCase()];
      if (meter && meter.box) {
        const k = (mod || "").toUpperCase();
        if (k === "X") return String(meter.box.x);
        if (k === "Y") return String(meter.box.y);
        if (k === "W") return String(meter.box.w);
        if (k === "H") return String(meter.box.h);
      }
      return all;
    });
  };

  Skin.prototype.opt = function (meter, key, dflt) {
    const raw = meter.o[key];
    if (raw == null || raw === "") return dflt;
    // Rainmeter resolves [Measure] only with DynamicVariables=1 (else once,
    // at load); resolving it whenever it appears gives the same picture.
    const s = String(raw);
    return s.indexOf("[") >= 0 ? this.sectionVars(s) : s;
  };

  Skin.prototype.num = function (meter, key, dflt) {
    return num(this.opt(meter, key, null), (n) => this.lookup(n), dflt);
  };

  // ------------------------------------------------------------ building

  const NS = "http://www.w3.org/2000/svg";

  function div(cls) {
    const d = document.createElement("div");
    if (cls) d.className = cls;
    return d;
  }

  function svgEl(tag, attrs) {
    const e = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach((k) => e.setAttribute(k, attrs[k]));
    return e;
  }

  Skin.prototype.build = async function () {
    const pkg = this.pkg;
    const sk = this.skin;
    await loadFonts(pkg);
    // Preload every image so natural sizes are known for the first layout.
    const urls = new Set();
    const imageKeys = ["imagename", "barimage", "bitmapimage", "buttonimage", "primaryimage"];
    sk.meters.forEach((o) => imageKeys.forEach((k) => o[k] && urls.add(o[k])));
    if (sk.rainmeter && sk.rainmeter.background) urls.add(sk.rainmeter.background);
    this.images = {};
    const loaded = await Promise.all(Array.from(urls).map((rel) => loadImage(fileUrl(pkg, rel)).then((r) => [rel, r])));
    loaded.forEach(([rel, r]) => (this.images[rel] = r));

    this.setupMeasures();
    // Values first: options like ImageTint=[ColorMeasure] are read while building.
    this.updateMeasures();

    const root = div("skin-root");
    this.root = root;
    const rain = sk.rainmeter || {};
    const bgMode = rain.backgroundmode != null ? String(rain.backgroundmode) : rain.background ? "0" : "1";
    this.bg = null;
    if (rain.background && this.images[rain.background] && (bgMode === "0" || bgMode === "3" || bgMode === "4")) {
      const b = this.images[rain.background];
      this.bg = { img: b, mode: bgMode };
      root.style.backgroundImage = "url(" + JSON.stringify(b.url) + ")";
      root.style.backgroundRepeat = bgMode === "4" ? "repeat" : "no-repeat";
      root.style.backgroundSize = bgMode === "3" ? "100% 100%" : "auto";
    } else if (bgMode === "2") {
      root.style.background = color(rain.solidcolor, "rgba(128,128,128,0.8)");
    }

    this.meterByName = {};
    sk.meters.forEach((o) => {
      const meter = { o, type: (o.meter || "").toLowerCase(), name: o._name, dynamic: o.dynamicvariables === "1", box: null };
      meter.el = div("skin-meter skin-" + meter.type);
      root.appendChild(meter.el);
      this.meterByName[(o._name || "").toLowerCase()] = meter;
      this.meters.push(meter);
      try {
        this.make(meter);
      } catch (e) {
        meter.error = e;
        console.warn("skin meter", o._name, e);
      }
    });

    this.el.appendChild(root);
    this.updateMeasures();
    this.update();
    if (!this.noFit) this.fit();
  };

  Skin.prototype.make = function (meter) {
    const o = meter.o;
    const el = meter.el;
    switch (meter.type) {
      case "string": {
        meter.text = div("skin-text");
        el.appendChild(meter.text);
        const size = num(o.fontsize, null, 10) * (4 / 3);
        const style = (o.stringstyle || "").toLowerCase();
        const t = meter.text.style;
        t.fontFamily = (o.fontface ? JSON.stringify(o.fontface) + ", " : "") + '"DejaVu Sans", sans-serif';
        t.fontSize = size + "px";
        t.lineHeight = "1.2";
        t.color = color(this.opt(meter, "fontcolor", ""), "rgba(0,0,0,1)");
        t.fontWeight = o.fontweight ? String(Math.round(num(o.fontweight, null, 400) / 100) * 100) : style.indexOf("bold") >= 0 ? "700" : "400";
        t.fontStyle = style.indexOf("italic") >= 0 ? "italic" : "normal";
        const effect = (o.stringeffect || "").toLowerCase();
        const ec = color(this.opt(meter, "fonteffectcolor", ""), "rgba(0,0,0,1)");
        if (effect === "shadow") t.textShadow = "1px 1px 0 " + ec;
        if (effect === "border") t.textShadow = "-1px 0 " + ec + ", 1px 0 " + ec + ", 0 -1px " + ec + ", 0 1px " + ec;
        const clip = o.clipstring || "0";
        t.whiteSpace = clip === "2" ? "pre-wrap" : "pre";
        if (clip !== "0") {
          t.overflow = "hidden";
          if (clip === "1") t.textOverflow = "ellipsis";
        }
        // StringAlign: Left|Center|Right, optionally + Top|Center|Bottom.
        const align = (o.stringalign || "Left").toLowerCase();
        meter.halign = align.startsWith("center") ? "center" : align.startsWith("right") ? "right" : "left";
        const vpart = align.slice(meter.halign.length);
        meter.valign = vpart === "center" ? "center" : vpart === "bottom" ? "bottom" : "top";
        t.textAlign = meter.halign;
        meter.case = (o.stringcase || "none").toLowerCase();
        break;
      }
      case "image":
      case "button":
      case "bitmap": {
        const key = meter.type === "image" ? "imagename" : meter.type === "button" ? "buttonimage" : "bitmapimage";
        meter.img = o[key] ? this.images[o[key]] : null;
        if (meter.type === "image" && o.imagename_pattern) {
          // Picked by a value at run time - see dynamicImage().
          meter.pattern = o.imagename_pattern;
          meter.pic = div("skin-pic");
          el.appendChild(meter.pic);
          if (o.imagealpha) meter.pic.style.opacity = String(num(o.imagealpha, null, 255) / 255);
          break;
        }
        if (meter.img && !meter.img.failed) {
          meter.pic = div("skin-pic");
          el.appendChild(meter.pic);
          const p = meter.pic.style;
          const tint = o.imagetint ? color(this.opt(meter, "imagetint", ""), null) : null;
          p.backgroundImage = "url(" + JSON.stringify(meter.img.url) + ")";
          p.backgroundRepeat = o.tile === "1" ? "repeat" : "no-repeat";
          if (tint && meter.type === "image") {
            // ImageTint multiplies the image's colours (grey shading stays),
            // clipped to the image's own alpha. Flat colourising flooded
            // e.g. RadarClock's dish solid green (seen against Rainmeter).
            const m = /rgba\(([\d.]+),([\d.]+),([\d.]+),([\d.]+)\)/.exec(tint);
            p.backgroundColor = m ? "rgb(" + m[1] + "," + m[2] + "," + m[3] + ")" : tint;
            p.backgroundBlendMode = "multiply";
            p.webkitMaskImage = p.maskImage = p.backgroundImage;
            p.webkitMaskRepeat = p.maskRepeat = p.backgroundRepeat;
            if (m && Number(m[4]) < 1) meter.tintAlpha = Number(m[4]);
            meter.tinted = true;
          }
          const alpha = (o.imagealpha ? num(o.imagealpha, null, 255) / 255 : 1) * (meter.tintAlpha != null ? meter.tintAlpha : 1);
          if (alpha < 1) p.opacity = String(alpha);
          if (o.greyscale === "1") p.filter = "grayscale(1)";
          const flip = (o.imageflip || "").toLowerCase();
          if (flip) p.transform = flip === "horizontal" ? "scaleX(-1)" : flip === "vertical" ? "scaleY(-1)" : flip === "both" ? "scale(-1,-1)" : "";
          if (o.imagerotate) p.transform = (p.transform || "") + " rotate(" + num(o.imagerotate, null, 0) + "deg)";
          if (meter.type !== "image") {
            const frames = meter.type === "button" ? 3 : Math.max(1, Math.round(num(o.bitmapframes, null, 1)));
            meter.frames = frames;
            meter.horizontal = meter.img.w > meter.img.h;
            meter.fw = meter.horizontal ? meter.img.w / frames : meter.img.w;
            meter.fh = meter.horizontal ? meter.img.h : meter.img.h / frames;
            if (meter.type === "bitmap" && o.bitmapdigits) {
              meter.digits = Math.max(0, Math.round(num(o.bitmapdigits, null, 0)));
              meter.pic.remove();
              meter.pic = null;
            }
          }
        }
        break;
      }
      case "bar": {
        meter.fill = div("skin-fill");
        el.appendChild(meter.fill);
        meter.barImg = o.barimage ? this.images[o.barimage] : null;
        const f = meter.fill.style;
        if (meter.barImg && !meter.barImg.failed) {
          f.backgroundImage = "url(" + JSON.stringify(meter.barImg.url) + ")";
          f.backgroundRepeat = "no-repeat";
        } else {
          f.background = color(this.opt(meter, "barcolor", ""), "rgba(0,255,0,1)");
        }
        meter.vertical = (o.barorientation || "vertical").toLowerCase() !== "horizontal";
        meter.flip = o.flip === "1";
        break;
      }
      case "rotator": {
        meter.img = o.imagename ? this.images[o.imagename] : null;
        if (meter.img && !meter.img.failed) {
          meter.pic = div("skin-pic");
          const ps = meter.pic.style;
          ps.backgroundImage = "url(" + JSON.stringify(meter.img.url) + ")";
          ps.width = meter.img.w + "px";
          ps.height = meter.img.h + "px";
          const tint = o.imagetint ? color(this.opt(meter, "imagetint", ""), null) : null;
          const tm = tint && /rgba\(([\d.]+),([\d.]+),([\d.]+),([\d.]+)\)/.exec(tint);
          if (tm) {
            ps.backgroundColor = "rgb(" + tm[1] + "," + tm[2] + "," + tm[3] + ")";
            ps.backgroundBlendMode = "multiply";
            ps.webkitMaskImage = ps.maskImage = ps.backgroundImage;
          }
          const alpha = (o.imagealpha ? num(o.imagealpha, null, 255) / 255 : 1) * (tm ? Number(tm[4]) : 1);
          if (alpha < 1) ps.opacity = String(alpha);
          el.appendChild(meter.pic);
        }
        break;
      }
      case "roundline": {
        meter.svg = svgEl("svg", { class: "skin-svg" });
        meter.path = svgEl("path", {});
        meter.svg.appendChild(meter.path);
        el.appendChild(meter.svg);
        break;
      }
      case "line":
      case "histogram": {
        meter.canvas = document.createElement("canvas");
        meter.canvas.className = "skin-canvas";
        el.appendChild(meter.canvas);
        meter.samples = [];
        break;
      }
      case "shape": {
        meter.svg = svgEl("svg", { class: "skin-svg" });
        el.appendChild(meter.svg);
        break;
      }
      default:
        break;
    }
  };

  // ------------------------------------------------------------ per update

  function measureNames(o) {
    const out = [];
    if (o.measurename) out.push(o.measurename);
    for (let i = 2; i < 20; i++) {
      if (o["measurename" + i]) out.push(o["measurename" + i]);
      else break;
    }
    return out;
  }

  Skin.prototype.meterMeasure = function (meter, i) {
    const names = measureNames(meter.o);
    const n = names[i || 0];
    return n ? this.measures[n.toLowerCase()] : null;
  };

  Skin.prototype.valueText = function (meter, m) {
    const o = meter.o;
    if (!m) return "";
    if (m.str != null && m.str !== "" && o.percentual !== "1" && !(o.autoscale && o.autoscale !== "0")) {
      const asNum = Number(m.str);
      if (isNaN(asNum) || m.type === "time" || m.type === "string" || m.type === "uptime") return m.str;
    }
    let v = m.value;
    if (o.percentual === "1") v = this.pct(m, meter) * 100;
    const sc = num(o.scale, null, 1);
    if (sc && sc !== 1) v = v / sc;
    const decimals = Math.max(0, Math.round(num(o.numofdecimals, null, o.autoscale && o.autoscale !== "0" ? 1 : 0)));
    const s = scaled(v, o.autoscale, decimals);
    return s.v.toFixed(decimals) + s.suffix;
  };

  Skin.prototype.update = function () {
    const lookup = (n) => this.lookup(n);
    // 1. content
    this.meters.forEach((meter) => {
      if (meter.error) return;
      const o = meter.o;
      const hidden = this.opt(meter, "hidden", "0") === "1";
      meter.hidden = hidden;
      meter.el.style.display = hidden ? "none" : "";
      if (meter.type === "string" && meter.text) {
        const names = measureNames(o);
        let text = this.opt(meter, "text", names.length ? "%1" : "");
        text = text.replace(/%(\d+)/g, (all, n) => {
          const m = names[Number(n) - 1] ? this.measures[names[Number(n) - 1].toLowerCase()] : null;
          return m ? this.valueText(meter, m) : "";
        });
        text = this.opt(meter, "prefix", "") + text + this.opt(meter, "postfix", "");
        text = text.replace(/#CRLF#/gi, "\n");
        if (meter.case === "upper") text = text.toUpperCase();
        else if (meter.case === "lower") text = text.toLowerCase();
        else if (meter.case === "proper") text = text.replace(/\b\w/g, (c) => c.toUpperCase());
        // Variables only the skin's scripts would set: show nothing, not "#Name#".
        text = text.replace(/#[\w@.\-]+#/g, "");
        if (meter.shownText !== text) {
          meter.shownText = text;
          this.setText(meter, text);
        }
      }
      if (meter.pattern) this.dynamicImage(meter);
    });
    // 2. read natural sizes (one layout pass for all strings)
    this.meters.forEach((meter) => {
      if (meter.type === "string" && meter.text && !meter.hidden) {
        meter.natW = Math.ceil(meter.text.scrollWidth);
        meter.natH = Math.ceil(meter.text.scrollHeight);
      }
    });
    // 3. geometry, in file order (r/R refer to the previous meter)
    this.geometry();
    // 4. apply + draw, once
    this.meters.forEach((meter) => {
      if (meter.error || meter.hidden) return;
      const o = meter.o;
      const b = meter.box;
      const pad = meter.pad;
      const s = meter.el.style;
      s.left = b.x + "px";
      s.top = b.y + "px";
      s.width = b.w + "px";
      s.height = b.h + "px";
      s.padding = pad[1] + "px " + pad[2] + "px " + pad[3] + "px " + pad[0] + "px";
      const solid = color(this.opt(meter, "solidcolor", ""), null);
      const solid2 = color(this.opt(meter, "solidcolor2", ""), null);
      s.background = solid && solid2 ? "linear-gradient(" + (90 - num(o.gradientangle, null, 0)) + "deg," + solid + "," + solid2 + ")" : solid || "";
      // TransformationMatrix=a;b;c;d;e;f works in skin coordinates.
      const tm = this.opt(meter, "transformationmatrix", "");
      if (tm) {
        const v = tm.split(";").map((n) => num(n.trim(), lookup, 0));
        if (v.length === 6) {
          s.transformOrigin = -b.x + "px " + -b.y + "px";
          s.transform = "matrix(" + v.join(",") + ")";
        }
      }
      try {
        this.draw(meter, b.w - pad[0] - pad[2], b.h - pad[1] - pad[3]);
      } catch (e) {
        console.warn("skin draw", meter.name, e);
      }
    });
    this.root.style.width = this.width + "px";
    this.root.style.height = this.height + "px";
  };

  // Positions and sizes of every meter, and the skin's size.
  Skin.prototype.geometry = function () {
    const lookup = (n) => this.lookup(n);
    let prev = { x: 0, y: 0, w: 0, h: 0 };
    let maxW = 0;
    let maxH = 0;
    this.meters.forEach((meter) => {
      const pad = (this.opt(meter, "padding", "0,0,0,0").split(",").map((p) => num(p, lookup, 0)).concat([0, 0, 0, 0])).slice(0, 4);
      let w = this.num(meter, "w", null);
      let h = this.num(meter, "h", null);
      const natural = this.naturalSize(meter, w, h);
      if (w == null) w = natural.w;
      if (h == null) h = natural.h;
      const pos = (key, axis) => {
        const raw = this.opt(meter, key, "0").trim();
        // "Y=50%": Rainmeter reads the number and ignores the "%" (50 px) -
        // confirmed against real Rainmeter renders, not a percentage.
        const p = /^(-?\d*\.?\d+)%$/.exec(raw);
        if (p) return parseFloat(p[1]);
        const m = /^(.*?)([rR])$/.exec(raw);
        const base = num(m ? m[1] || "0" : raw, lookup, 0);
        if (!m) return base;
        if (m[2] === "r") return base + (axis === "x" ? prev.x : prev.y);
        return base + (axis === "x" ? prev.x + prev.w : prev.y + prev.h);
      };
      let x = pos("x", "x");
      let y = pos("y", "y");
      const fullW = w + pad[0] + pad[2];
      const fullH = h + pad[1] + pad[3];
      // String alignment: X/Y are the anchor point.
      if (meter.type === "string") {
        if (meter.halign === "center") x -= fullW / 2;
        else if (meter.halign === "right") x -= fullW;
        if (meter.valign === "center") y -= fullH / 2;
        else if (meter.valign === "bottom") y -= fullH;
      }
      meter.box = { x, y, w: fullW, h: fullH };
      meter.pad = pad;
      prev = meter.box;
      if (meter.error || meter.hidden) return;
      maxW = Math.max(maxW, x + fullW);
      maxH = Math.max(maxH, y + fullH);
    });
    const rain = this.skin.rainmeter || {};
    if (this.bg && this.bg.mode === "0") {
      maxW = Math.max(maxW, this.bg.img.w);
      maxH = Math.max(maxH, this.bg.img.h);
    }
    const sw = num(rain.skinwidth, lookup, null);
    const sh = num(rain.skinheight, lookup, null);
    this.width = Math.max(1, Math.ceil(sw || maxW));
    this.height = Math.max(1, Math.ceil(sh || maxH));
  };

  // InlineSetting=Color | 255,0,0 with InlinePattern=<regex> (default: the
  // whole text): styles parts of a String meter. Built from spans with
  // textContent - never HTML. Supported: Color, Size, Weight, Face, Italic,
  // Case, Shadow/GradientColor fall back to the first colour.
  Skin.prototype.setText = function (meter, text) {
    const o = meter.o;
    const rules = [];
    for (let i = 1; i < 20; i++) {
      const raw = o[i === 1 ? "inlinesetting" : "inlinesetting" + i];
      if (raw == null) {
        if (i > 1) break;
        continue;
      }
      const parts = this.sectionVars(String(raw)).split("|").map((s) => s.trim());
      const pat = o[i === 1 ? "inlinepattern" : "inlinepattern" + i];
      rules.push({ kind: (parts[0] || "").toLowerCase(), args: parts.slice(1), pattern: pat });
    }
    if (!rules.length) {
      meter.text.textContent = text;
      return;
    }
    // Per character: the style each rule gives it.
    // UTF-16 units, the same indexes the regex matches use.
    const chars = text.split("");
    const styles = chars.map(() => ({}));
    rules.forEach((r) => {
      let re;
      try {
        // Rainmeter uses PCRE; drop its leading (?siU)-style flags.
        const src = (r.pattern || ".*").replace(/^\(\?[a-zA-Z]+\)/, "");
        re = new RegExp(src, "g" + (/\(\?[a-zA-Z]*i/.test(r.pattern || "") ? "i" : "") + "s");
      } catch (e) {
        return;
      }
      let m;
      let guard = 0;
      while ((m = re.exec(text)) && guard++ < 500) {
        if (m[0] === "") {
          re.lastIndex++;
          continue;
        }
        // With a capture group, only the group is styled.
        const start = m[1] != null ? m.index + m[0].indexOf(m[1]) : m.index;
        const len = m[1] != null ? m[1].length : m[0].length;
        for (let k = start; k < start + len && k < styles.length; k++) {
          const st = styles[k];
          const a = r.args;
          if (r.kind === "color" || r.kind === "gradientcolor" || r.kind === "shadow") st.color = color(a[0], st.color);
          else if (r.kind === "size") st.fontSize = num(a[0], null, 10) * (4 / 3) + "px";
          else if (r.kind === "weight") st.fontWeight = String(Math.round(num(a[0], null, 400) / 100) * 100);
          else if (r.kind === "face") st.fontFamily = JSON.stringify(a[0] || "") + ', "DejaVu Sans", sans-serif';
          else if (r.kind === "italic") st.fontStyle = "italic";
          else if (r.kind === "characterspacing") st.letterSpacing = num(a[0], null, 0) + "px";
          else if (r.kind === "case") st.textTransform = /upper/i.test(a[0]) ? "uppercase" : /lower/i.test(a[0]) ? "lowercase" : "capitalize";
        }
      }
    });
    meter.text.textContent = "";
    let run = "";
    let runKey = null;
    let runStyle = null;
    const flush = () => {
      if (!run) return;
      const span = document.createElement("span");
      Object.assign(span.style, runStyle);
      span.textContent = run;
      meter.text.appendChild(span);
      run = "";
    };
    chars.forEach((ch, k) => {
      const key = JSON.stringify(styles[k]);
      if (key !== runKey) {
        flush();
        runKey = key;
        runStyle = styles[k];
      }
      run += ch;
    });
    flush();
  };

  // ImageName=#@#digits\%1.png / [MeasureIcon].png: fill in the value and
  // find the file in the package (case-insensitive, ".png" optional, as on
  // Windows). Unknown images load on first use; the meter shows from the
  // next update on.
  Skin.prototype.dynamicImage = function (meter) {
    if (!this.imageIndex) {
      this.imageIndex = {};
      (this.pkg.images || []).forEach((rel) => (this.imageIndex[rel.toLowerCase()] = rel));
    }
    const names = measureNames(meter.o);
    let path = meter.dynamic || /\[/.test(meter.pattern) ? this.sectionVars(meter.pattern) : meter.pattern;
    path = path.replace(/%(\d+)/g, (all, n) => {
      const m = names[Number(n) - 1] ? this.measures[names[Number(n) - 1].toLowerCase()] : null;
      if (!m) return "";
      return m.str != null && m.str !== "" ? m.str : String(Math.round(m.value));
    }).replace(/\\/g, "/");
    const low = path.toLowerCase();
    const rel = this.imageIndex[low] || this.imageIndex[low + ".png"];
    if (rel === meter.imgRel) return;
    meter.imgRel = rel;
    if (!rel) {
      meter.img = null;
      meter.pic.style.backgroundImage = "";
      return;
    }
    const show = (img) => {
      if (meter.imgRel !== rel) return;
      meter.img = img;
      meter.pic.style.backgroundImage = img.failed ? "" : "url(" + JSON.stringify(img.url) + ")";
    };
    if (this.images[rel]) show(this.images[rel]);
    else loadImage(fileUrl(this.pkg, rel)).then((img) => {
      this.images[rel] = img;
      show(img);
    });
  };

  Skin.prototype.naturalSize = function (meter, w, h) {
    const o = meter.o;
    switch (meter.type) {
      case "string":
        return { w: meter.natW || 0, h: meter.natH || 0 };
      case "image": {
        const img = meter.img;
        if (!img || img.failed) return { w: 0, h: 0 };
        const crop = o.imagecrop ? o.imagecrop.split(",").map((n) => num(n, null, 0)) : null;
        const iw = crop ? crop[2] : img.w;
        const ih = crop ? crop[3] : img.h;
        // Only one of W/H set: the other follows the image's proportions.
        if (w != null && h == null) return { w, h: iw ? (w * ih) / iw : 0 };
        if (h != null && w == null) return { w: ih ? (h * iw) / ih : 0, h };
        return { w: iw, h: ih };
      }
      case "button":
      case "bitmap": {
        if (!meter.img || meter.img.failed) return { w: 0, h: 0 };
        if (meter.digits != null) {
          const n = meter.digits || 1;
          const sep = num(o.bitmapseparation, null, 0);
          return { w: n * meter.fw + (n - 1) * sep, h: meter.fh };
        }
        return { w: meter.fw, h: meter.fh };
      }
      case "rotator":
        return meter.img ? { w: meter.img.w, h: meter.img.h } : { w: 0, h: 0 };
      case "bar":
        // No W/H: the bar is as big as its BarImage (Morphed's bars).
        return meter.barImg && !meter.barImg.failed ? { w: meter.barImg.w, h: meter.barImg.h } : { w: 0, h: 0 };
      case "shape":
        return meter.shapeBox || { w: 0, h: 0 };
      default:
        return { w: 0, h: 0 };
    }
  };

  Skin.prototype.draw = function (meter, w, h) {
    const o = meter.o;
    const m = this.meterMeasure(meter, 0);
    switch (meter.type) {
      case "string": {
        const t = meter.text.style;
        if (o.w) t.width = w + "px";
        if (o.h) t.height = h + "px";
        const angle = num(o.angle, null, 0);
        t.transform = angle ? "rotate(" + angle + "rad)" : "";
        break;
      }
      case "image": {
        if (!meter.pic) break;
        const p = meter.pic.style;
        p.width = w + "px";
        p.height = h + "px";
        const crop = o.imagecrop ? o.imagecrop.split(",").map((n) => num(n, null, 0)) : null;
        const size = o.preserveaspectratio === "1" ? "contain" : o.preserveaspectratio === "2" ? "cover" : crop ? "auto" : "100% 100%";
        // ScaleMargins=l,t,r,b: corners keep their size, the middle stretches.
        const sm = o.scalemargins && meter.img && !meter.img.failed && !meter.tinted
          ? o.scalemargins.split(",").map((n) => Math.max(0, num(n, null, 0))) : null;
        if (sm && sm.length === 4) {
          p.backgroundImage = "none";
          p.boxSizing = "border-box";
          p.borderStyle = "solid";
          p.borderColor = "transparent";
          p.borderWidth = sm[1] + "px " + sm[2] + "px " + sm[3] + "px " + sm[0] + "px";
          p.borderImage = "url(" + JSON.stringify(meter.img.url) + ") " + sm[1] + " " + sm[2] + " " + sm[3] + " " + sm[0] + " fill stretch";
          break;
        }
        if (o.tile !== "1") {
          p.backgroundSize = size;
          p.backgroundPosition = crop ? -crop[0] + "px " + -crop[1] + "px" : "center";
          if (meter.tinted) {
            p.webkitMaskSize = p.maskSize = p.backgroundSize;
            p.webkitMaskPosition = p.maskPosition = p.backgroundPosition;
          }
        }
        break;
      }
      case "button":
      case "bitmap": {
        if (!meter.img || meter.img.failed) break;
        if (meter.digits != null) return this.drawDigits(meter, m, w, h);
        let frame = 0;
        if (meter.type === "bitmap" && m) {
          const pct = this.pct(m, meter);
          if (o.bitmapzeroframe === "1") frame = pct <= 0 ? 0 : 1 + Math.min(meter.frames - 2, Math.floor(pct * (meter.frames - 1)));
          else frame = Math.min(meter.frames - 1, Math.floor(pct * meter.frames));
        }
        const p = meter.pic.style;
        p.width = meter.fw + "px";
        p.height = meter.fh + "px";
        p.backgroundPosition = meter.horizontal ? -frame * meter.fw + "px 0" : "0 " + -frame * meter.fh + "px";
        break;
      }
      case "bar": {
        const pct = this.pct(m, meter);
        const border = this.num(meter, "barborder", 0);
        const f = meter.fill.style;
        const span = (meter.vertical ? h : w) - 2 * border;
        const len = Math.max(0, span * pct);
        // The fill reveals the bar image in place (not scaled), as Rainmeter does.
        const [pl, pt] = meter.pad;
        f.position = "absolute";
        if (meter.vertical) {
          f.left = pl + "px";
          f.width = w + "px";
          f.height = len + "px";
          f.top = pt + (meter.flip ? border : h - border - len) + "px";
          if (meter.barImg) f.backgroundPosition = "0 " + (meter.flip ? -border : -(h - border - len)) + "px";
        } else {
          f.top = pt + "px";
          f.height = h + "px";
          f.width = len + "px";
          f.left = pl + (meter.flip ? w - border - len : border) + "px";
          if (meter.barImg) f.backgroundPosition = (meter.flip ? -(w - border - len) : -border) + "px 0";
        }
        break;
      }
      case "rotator": {
        if (!meter.pic) break;
        const pct = this.pct(m, meter);
        const start = this.num(meter, "startangle", 0);
        const range = this.num(meter, "rotationangle", 2 * Math.PI);
        const ox = this.num(meter, "offsetx", 0);
        const oy = this.num(meter, "offsety", 0);
        const a = start + range * pct;
        const p = meter.pic.style;
        p.left = meter.pad[0] + w / 2 - ox + "px";
        p.top = meter.pad[1] + h / 2 - oy + "px";
        p.transformOrigin = ox + "px " + oy + "px";
        p.transform = "rotate(" + a + "rad)";
        break;
      }
      case "roundline": {
        const pct = this.pct(m, meter);
        const start = this.num(meter, "startangle", 0);
        const range = this.num(meter, "rotationangle", 2 * Math.PI);
        const r0 = this.num(meter, "linestart", 0);
        const r1 = this.num(meter, "linelength", 20);
        const cx = w / 2;
        const cy = h / 2;
        const col = color(this.opt(meter, "linecolor", ""), "rgba(0,0,0,1)");
        // The ring may reach far outside the meter's box (CornerBatteryControl:
        // H=11, no W, radius 108) - Rainmeter draws it anyway. No viewBox
        // (1 unit = 1 px) and overflow visible; a 0-size viewport drew nothing.
        meter.svg.setAttribute("width", Math.max(1, w));
        meter.svg.setAttribute("height", Math.max(1, h));
        meter.svg.removeAttribute("viewBox");
        meter.svg.style.overflow = "visible";
        const a0 = start;
        const a1 = start + range * pct;
        const pt = (r, a) => (cx + r * Math.cos(a)).toFixed(2) + " " + (cy + r * Math.sin(a)).toFixed(2);
        if (o.solid === "1") {
          if (pct <= 0) {
            meter.path.setAttribute("d", "");
            break;
          }
          const sweep = range >= 0 ? 1 : 0;
          const large = Math.abs(a1 - a0) > Math.PI ? 1 : 0;
          const full = Math.abs(a1 - a0) >= 2 * Math.PI - 1e-6;
          const b1 = full ? a0 + (range >= 0 ? 1 : -1) * (2 * Math.PI - 1e-3) : a1;
          let d = "M " + pt(r1, a0) + " A " + r1 + " " + r1 + " 0 " + large + " " + sweep + " " + pt(r1, b1);
          if (r0 > 0) d += " L " + pt(r0, b1) + " A " + r0 + " " + r0 + " 0 " + large + " " + (1 - sweep) + " " + pt(r0, a0) + " Z";
          else d += " L " + cx + " " + cy + " Z";
          meter.path.setAttribute("d", d);
          meter.path.setAttribute("fill", col);
          meter.path.setAttribute("stroke", "none");
        } else {
          meter.path.setAttribute("d", "M " + pt(r0, a1) + " L " + pt(r1, a1));
          meter.path.setAttribute("stroke", col);
          meter.path.setAttribute("stroke-width", this.num(meter, "linewidth", 1));
          meter.path.setAttribute("fill", "none");
        }
        break;
      }
      case "line":
      case "histogram":
        this.drawGraph(meter, w, h);
        break;
      case "shape":
        this.drawShape(meter);
        break;
      default:
        break;
    }
  };

  Skin.prototype.drawDigits = function (meter, m, w, h) {
    const o = meter.o;
    meter.el.querySelectorAll(".skin-pic").forEach((n) => n.remove());
    let v = m ? Math.round(Math.abs(m.value)) : 0;
    let digits = String(v);
    if (meter.digits) digits = digits.padStart(meter.digits, "0").slice(-meter.digits);
    const sep = num(o.bitmapseparation, null, 0);
    const align = (o.bitmapalign || "left").toLowerCase();
    const total = digits.length * meter.fw + (digits.length - 1) * sep;
    let x0 = align === "right" ? w - total : align === "center" ? (w - total) / 2 : 0;
    for (const ch of digits) {
      const d = Math.min(meter.frames - 1, Number(ch));
      const p = div("skin-pic");
      p.style.cssText = "position:absolute;left:" + (meter.pad[0] + x0) + "px;top:" + meter.pad[1] + "px;width:" + meter.fw + "px;height:" + meter.fh +
        "px;background-image:url(" + JSON.stringify(meter.img.url) + ");background-repeat:no-repeat;background-position:" +
        (meter.horizontal ? -d * meter.fw + "px 0" : "0 " + -d * meter.fh + "px");
      meter.el.appendChild(p);
      x0 += meter.fw + sep;
    }
  };

  Skin.prototype.drawGraph = function (meter, w, h) {
    const o = meter.o;
    const c = meter.canvas;
    const W = Math.max(1, Math.round(w));
    const H = Math.max(1, Math.round(h));
    if (c.width !== W) c.width = W;
    if (c.height !== H) c.height = H;
    c.style.width = W + "px";
    c.style.height = H + "px";
    const names = measureNames(o);
    const count = meter.type === "line" ? Math.max(1, Math.round(num(o.linecount, null, 1))) : Math.min(2, names.length || 1);
    // One sample per update, as Rainmeter does.
    const sample = [];
    for (let i = 0; i < count; i++) {
      const m = names[i] ? this.measures[names[i].toLowerCase()] : null;
      sample.push(m ? (o.autoscale === "1" ? m.value : this.pct(m, meter)) : 0);
    }
    meter.samples.push(sample);
    if (meter.samples.length > W) meter.samples.shift();
    const ctx2 = c.getContext("2d");
    ctx2.clearRect(0, 0, W, H);
    let top = 1;
    if (o.autoscale === "1") {
      top = 0;
      meter.samples.forEach((s) => s.forEach((v) => (top = Math.max(top, v))));
      top = top || 1;
    }
    const n = meter.samples.length;
    const fromLeft = (o.graphstart || "right").toLowerCase() === "left";
    const xOf = (i) => (fromLeft ? n - 1 - i : W - n + i);
    const yOf = (v) => (o.flip === "1" ? (v / top) * H : H - (v / top) * H);
    if (o.horizontallines === "1") {
      ctx2.strokeStyle = color(o.horizontalcolor, "rgba(0,0,0,0.3)");
      ctx2.lineWidth = 1;
      for (let k = 1; k < 4; k++) {
        ctx2.beginPath();
        ctx2.moveTo(0, Math.round((H * k) / 4) + 0.5);
        ctx2.lineTo(W, Math.round((H * k) / 4) + 0.5);
        ctx2.stroke();
      }
    }
    if (meter.type === "histogram") {
      ctx2.fillStyle = color(this.opt(meter, "primarycolor", ""), "rgba(0,128,0,1)");
      meter.samples.forEach((s, i) => {
        const v = Math.max(0, Math.min(top, s[0]));
        const y = yOf(v);
        ctx2.fillRect(xOf(i), o.flip === "1" ? 0 : y, 1, o.flip === "1" ? y : H - y);
      });
      return;
    }
    for (let k = 0; k < count; k++) {
      ctx2.strokeStyle = color(this.opt(meter, k ? "linecolor" + (k + 1) : "linecolor", ""), "rgba(255,255,255,1)");
      ctx2.lineWidth = this.num(meter, "linewidth", 1);
      ctx2.beginPath();
      meter.samples.forEach((s, i) => {
        const v = Math.max(0, Math.min(top, s[k] || 0));
        if (i === 0) ctx2.moveTo(xOf(i) + 0.5, yOf(v));
        else ctx2.lineTo(xOf(i) + 0.5, yOf(v));
      });
      ctx2.stroke();
    }
  };

  // Shape meter: Rectangle / Ellipse / Line with Fill Color, Stroke Color,
  // StrokeWidth modifiers. Other shapes are listed in the import report.
  Skin.prototype.drawShape = function (meter) {
    const o = meter.o;
    const lookup = (n) => this.lookup(n);
    const svg = meter.svg;
    svg.textContent = "";
    let maxX = 0;
    let maxY = 0;
    Object.keys(o).filter((k) => /^shape\d*$/.test(k)).sort((a, b) => (parseInt(a.slice(5) || "1", 10) - parseInt(b.slice(5) || "1", 10)))
      .forEach((k) => {
        let parts = this.opt(meter, k, "").split("|").map((s) => s.trim());
        // "Extend MyColors, MyStroke": add the modifiers kept in those options.
        parts = [].concat(...parts.map((part) => {
          const ext = /^extend\s+(.+)$/i.exec(part);
          if (!ext) return [part];
          return [].concat(...ext[1].split(",").map((name) => this.opt(meter, name.trim().toLowerCase(), "").split("|").map((s) => s.trim()).filter(Boolean)));
        }));
        const head = parts.shift() || "";
        const sp = head.indexOf(" ");
        const kind = (sp < 0 ? head : head.slice(0, sp)).toLowerCase();
        const args = sp < 0 ? [] : splitArgs(head.slice(sp + 1)).map((a) => num(a, lookup, 0));
        let fill = "rgba(255,255,255,1)";
        let stroke = "rgba(0,0,0,1)";
        let sw = 1;
        let rotate = null;
        parts.forEach((mod) => {
          const msp = mod.indexOf(" ");
          const name = (msp < 0 ? mod : mod.slice(0, msp)).toLowerCase();
          const rest = msp < 0 ? "" : mod.slice(msp + 1).trim();
          if (name === "fill") fill = /^color/i.test(rest) ? color(rest.replace(/^color\s*/i, ""), fill) : "none";
          else if (name === "stroke") stroke = /^color/i.test(rest) ? color(rest.replace(/^color\s*/i, ""), stroke) : "none";
          else if (name === "strokewidth") sw = num(rest, lookup, 1);
          else if (name === "rotate") rotate = splitArgs(rest).map((a) => num(a, lookup, 0));
        });
        let node = null;
        if (kind === "rectangle") {
          const [x, y, w, h, rx, ry] = args;
          node = svgEl("rect", { x, y, width: Math.max(0, w || 0), height: Math.max(0, h || 0), rx: rx || 0, ry: ry != null ? ry : rx || 0 });
          maxX = Math.max(maxX, x + w + sw / 2);
          maxY = Math.max(maxY, y + h + sw / 2);
        } else if (kind === "ellipse") {
          const [cx, cy, rx, ry] = args;
          node = svgEl("ellipse", { cx, cy, rx: rx || 0, ry: ry != null ? ry : rx || 0 });
          maxX = Math.max(maxX, cx + (rx || 0) + sw / 2);
          maxY = Math.max(maxY, cy + (ry != null ? ry : rx || 0) + sw / 2);
        } else if (kind === "line") {
          const [x1, y1, x2, y2] = args;
          node = svgEl("line", { x1, y1, x2, y2 });
          maxX = Math.max(maxX, x1, x2);
          maxY = Math.max(maxY, y1, y2);
        } else if (kind === "arc") {
          // Arc StartX,StartY,EndX,EndY[,RadiusX,RadiusY,Angle,SweepDirection,Size,ArcOpen]
          const [sx, sy, ex, ey] = args;
          const half = Math.hypot(ex - sx, ey - sy) / 2;
          const rx = args[4] != null ? args[4] : half;
          const ry = args[5] != null ? args[5] : rx;
          const rot = args[6] || 0;
          const sweep = args[7] === 1 ? 0 : 1; // Rainmeter 0 = clockwise = SVG sweep 1
          const large = args[8] === 1 ? 1 : 0;
          const open = args[9] !== 0;
          node = svgEl("path", { d: "M " + sx + " " + sy + " A " + rx + " " + ry + " " + rot + " " + large + " " + sweep + " " + ex + " " + ey + (open ? "" : " Z") });
          // Bounds: the end points plus the radius around their middle (generous, never clipped).
          maxX = Math.max(maxX, sx, ex, (sx + ex) / 2 + rx + sw);
          maxY = Math.max(maxY, sy, ey, (sy + ey) / 2 + ry + sw);
        }
        if (!node) return;
        node.setAttribute("fill", kind === "line" ? "none" : fill);
        node.setAttribute("stroke", sw > 0 ? stroke : "none");
        node.setAttribute("stroke-width", sw);
        if (rotate && rotate.length) node.setAttribute("transform", "rotate(" + rotate[0] + (rotate.length > 2 ? " " + rotate[1] + " " + rotate[2] : "") + ")");
        svg.appendChild(node);
      });
    meter.shapeBox = { w: Math.ceil(maxX), h: Math.ceil(maxY) };
    svg.setAttribute("width", Math.max(1, meter.shapeBox.w));
    svg.setAttribute("height", Math.max(1, meter.shapeBox.h));
  };

  // "1,2,(3+4)" -> ["1","2","(3+4)"] (commas inside parentheses stay).
  function splitArgs(s) {
    const out = [];
    let depth = 0;
    let cur = "";
    for (const ch of s) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) {
        out.push(cur.trim());
        cur = "";
      } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  // Scale the skin's pixel box into the widget cell.
  Skin.prototype.fit = function () {
    if (!this.root) return;
    const r = this.el.getBoundingClientRect();
    const sx = r.width / this.width;
    const sy = r.height / this.height;
    const mode = this.cfg.fit || "contain";
    let tx = 0;
    let ty = 0;
    let scaleX = sx;
    let scaleY = sy;
    if (mode !== "stretch") {
      const s = Math.min(sx, sy);
      scaleX = scaleY = s;
      tx = (r.width - this.width * s) / 2;
      ty = (r.height - this.height * s) / 2;
    }
    this.root.style.transform = "translate(" + tx + "px," + ty + "px) scale(" + scaleX + "," + scaleY + ")";
  };

  // ------------------------------------------------------------ widget entry

  // A theme's saved Layout: several skins at their desktop positions,
  // scaled together into the widget. Sizes change with values (text), so
  // the group's bounds are re-measured on every update.
  function Group(el, cfg) {
    this.el = el;
    this.cfg = cfg;
    this.box = div("skin-group");
    el.appendChild(this.box);
    this.members = []; // {skin, slot, x, y}
  }

  Group.prototype.fit = function () {
    let w = 1;
    let h = 1;
    this.members.forEach((m) => {
      w = Math.max(w, m.x + m.skin.width);
      h = Math.max(h, m.y + m.skin.height);
    });
    this.width = w;
    this.height = h;
    this.box.style.width = w + "px";
    this.box.style.height = h + "px";
    Skin.prototype.fit.call({ el: this.el, root: this.box, width: w, height: h, cfg: this.cfg });
  };

  // Called by WIDGETS.skin in runtime.js. ctx.onSeries(list) tells the
  // runtime which data points to stream once the package has loaded.
  // cfg.skin = one skin; cfg.layout = a theme layout (all its skins).
  function mount(el, cfg, ctx) {
    el.classList.add("w-skin");
    let skins = [];       // every Skin drawn by this widget
    let fitter = null;    // the Skin itself, or the Group
    let timer = null;
    let dead = false;
    const pending = {};
    const inst = {
      series: [],
      live(values) {
        Object.assign(pending, values);
        skins.forEach((s) => Object.assign(s.values, values));
      },
      resize() {
        if (fitter) fitter.fit();
      },
      destroy() {
        dead = true;
        if (timer) clearInterval(timer);
      },
    };
    if (!cfg.package || (!cfg.skin && !cfg.layout)) {
      el.appendChild(ctx.error("skin: choose a skin package and a skin"));
      return inst;
    }
    loadPackage(cfg.package, cfg).then(async (pkg) => {
      if (dead) return;
      const find = (id) => {
        const s = (pkg.skins || []).find((x) => x.id === id);
        if (!s) throw new Error("skin " + id + " isn't in package " + pkg.name);
        return s;
      };
      if (cfg.layout) {
        const layout = (pkg.layouts || []).find((l) => l.name === cfg.layout);
        if (!layout) throw new Error("layout " + cfg.layout + " isn't in package " + pkg.name);
        const group = new Group(el, cfg);
        const minX = Math.min(...layout.items.map((i) => i.x));
        const minY = Math.min(...layout.items.map((i) => i.y));
        for (const item of layout.items) {
          const slot = div("skin-slot");
          slot.style.left = item.x - minX + "px";
          slot.style.top = item.y - minY + "px";
          group.box.appendChild(slot);
          const skin = new Skin(slot, pkg, find(item.skin), cfg, ctx);
          skin.noFit = true;
          group.members.push({ skin, x: item.x - minX, y: item.y - minY });
          skins.push(skin);
        }
        await Promise.all(skins.map((s) => s.build()));
        fitter = group;
      } else {
        const skin = new Skin(el, pkg, find(cfg.skin), cfg, ctx);
        skins = [skin];
        await skin.build();
        fitter = skin;
      }
      if (dead) return;
      skins.forEach((s) => Object.assign(s.values, pending));
      fitter.fit();
      // Tell the editor how big the skin really is (it sizes the cell to it).
      if (ctx.onSize) ctx.onSize(fitter.width, fitter.height);
      const series = Array.from(new Set([].concat(...skins.map((s) => s.series()))));
      inst.series = series;
      if (series.length) ctx.onSeries(series);
      // One timer; each skin still runs at its own Update= (min 250 ms).
      const periods = skins.map((s) => Math.max(250, num((s.skin.rainmeter || {}).update, null, 1000)));
      const tickMs = Math.min(...periods);
      const due = periods.map(() => 0);
      timer = setInterval(() => {
        const now = Date.now();
        skins.forEach((s, i) => {
          if (now < due[i]) return;
          due[i] = now + periods[i] - 20;
          s.updateMeasures();
          s.update();
        });
        fitter.fit();
      }, tickMs);
    }).catch((e) => {
      if (dead) return;
      el.textContent = "";
      el.appendChild(ctx.error(String(e.message || e)));
    });
    return inst;
  }

  window.RD_SKIN = { mount, evaluate, strftime, loadPackage };
})();
