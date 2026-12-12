/*
 * /admin/widgets/ - live gallery. Each sample is the real runtime page in
 * demo mode (/runtime/?preview=1&demo=1): it makes no API calls and feeds
 * the widget made-up data (runtime.js DEMO), so what you see is exactly
 * how the panel draws the widget.
 *
 * SAMPLES shows typical variants; any widget type in widget-types.js
 * without a sample here still gets one, built from its defaults.
 */
(function () {
  "use strict";

  const { $, h } = window.RD;
  const { TYPES } = window.RD_WIDGETS;

  // Cell size of a 1280x400 screen with the default 12x4 grid, 8 px gap and padding.
  const CELL_W = (1280 - 16 - 11 * 8) / 12;
  const CELL_H = (400 - 16 - 3 * 8) / 4;
  const GAP = 8;
  const MAX_PREVIEW_W = 560;

  const SAMPLES = [
    { type: "number", title: "With sparkline", w: 2, h: 2, cfg: { metric: "local.cpu", label: "CPU", spark: "15m", warn: 70, crit: 90 } },
    { type: "number", title: "Critical colour", w: 2, h: 2, cfg: { metric: "local.temp", label: "Temp", crit: 45 }, note: "red at or above “Critical at” (here 45 °C)" },
    { type: "number", title: "Plain", w: 2, h: 1, cfg: { metric: "local.net_down", label: "Net ↓" } },
    { type: "number", title: "Text value", w: 3, h: 1, cfg: { metric: "demo.ip", label: "Office PC address" }, note: "any text data point, e.g. from a webhook" },
    { type: "graph", title: "Two series + range buttons", w: 6, h: 3, cfg: { metrics: ["local.cpu", "local.temp"], range: "1h", ranges: ["15m", "1h", "24h", "7d"] }, note: "a second unit gets its own axis on the right" },
    { type: "graph", title: "Network, last 24 h", w: 4, h: 2, cfg: { metrics: ["local.net_down", "local.net_up"], range: "24h" } },
    { type: "gauge", title: "Normal", w: 2, h: 2, cfg: { metric: "local.cpu", label: "CPU", warn: 70, crit: 90 } },
    { type: "gauge", title: "Warning colour", w: 2, h: 2, cfg: { metric: "local.temp", label: "Temp", max: 90, warn: 45 } },
    { type: "clock", title: "Local time", w: 3, h: 2, cfg: {}, note: "on the panel: the device's time zone" },
    { type: "clock", title: "Other time zone, 12-hour", w: 3, h: 1, cfg: { tz: "America/New_York", hour12: true, seconds: false, date: false } },
    { type: "devices", title: "Device list", w: 3, h: 3, cfg: {}, note: "machines running the agent; red = not reporting" },
    { type: "text", title: "Bold label", w: 3, h: 1, cfg: { text: "Rack 42 – core switch", size: 26, bold: true } },
    { type: "text", title: "Monospace, two lines, colour", w: 3, h: 2, cfg: { text: "NAS  10.0.0.5\nPi   10.0.0.9", size: 22, font: "mono", color: "#80ed99" } },
    { type: "media", title: "Picture with caption", w: 3, h: 2, cfg: { src: "demo/sample.svg", fit: "cover", label: "Caption" } },
    { type: "media", title: "Animated GIF", w: 3, h: 2, cfg: { src: "demo/sample.gif", fit: "cover" } },
    { type: "media", title: "Video (muted, looping)", w: 3, h: 2, cfg: { src: "demo/sample.mp4", fit: "cover" } },
    { type: "html", title: "Your own HTML file", w: 3, h: 1, cfg: { src: "demo/widget.html" } },
    { type: "number", title: "Styled: border, accent, label below", w: 2, h: 2, cfg: { metric: "local.cpu", label: "CPU", spark: "15m",
      style: { bg: "#0b1f33", bgAlpha: 90, border: "#4cc9f0", borderWidth: 2, radius: 16, accent: "#4cc9f0", label: "bottom", valueSize: 120 } },
      note: "every widget has the same Style options" },
    { type: "graph", title: "Styled: own colours, filled, no grid", w: 4, h: 2, cfg: { metrics: ["local.cpu", "local.temp"], range: "1h",
      colors: ["#f72585", "#ffd166"], fill: true, grid: false, lineWidth: 2.5, style: { bgAlpha: 0, border: "#2b323c", borderWidth: 1 } } },
  ];

  function samplesFor(type) {
    const mine = SAMPLES.filter((s) => s.type === type);
    if (mine.length) return mine;
    const t = TYPES[type];
    return [{ type, title: "Default", w: t.size[0], h: t.size[1], cfg: { ...t.defaults } }];
  }

  // iframe element -> its layout. The runtime announces "ready" while it
  // loads - before the iframe's load event - so match the message's
  // source window against each frame instead of registering on load.
  const layouts = new Map();
  window.addEventListener("message", (e) => {
    if (e.origin !== location.origin || !e.data || e.data.type !== "runtime-ready") return;
    for (const [frame, layout] of layouts) {
      if (frame.contentWindow === e.source) {
        e.source.postMessage({ type: "layout", layout }, location.origin);
        return;
      }
    }
  });

  const lazy = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      lazy.unobserve(e.target);
      e.target.src = "/runtime/?preview=1&demo=1";
    });
  }, { rootMargin: "300px" });

  function preview(sample) {
    const width = sample.w * CELL_W + (sample.w - 1) * GAP + 16;
    const height = sample.h * CELL_H + (sample.h - 1) * GAP + 16;
    const scale = Math.min(1, MAX_PREVIEW_W / width);
    // Loaded only when scrolled into view: a big skin suite has a hundred previews.
    const frame = h("iframe", { title: sample.title });
    lazy.observe(frame);
    frame.style.width = width + "px";
    frame.style.height = height + "px";
    frame.style.transform = `scale(${scale})`;
    const box = h("div", { class: "wpreview" }, frame);
    box.style.width = width * scale + "px";
    box.style.height = height * scale + "px";
    layouts.set(frame, { grid: { cols: sample.w, rows: sample.h, gap: GAP },
      widgets: [{ type: sample.type, x: 0, y: 0, w: sample.w, h: sample.h, ...sample.cfg }] });
    return box;
  }

  // ------------------------------------------------------------ imported skins

  const { api, status, armOrRun } = window.RD;

  // Rainmeter tab: package list on the left, one package's previews on the
  // right (#rainmeter/<package id>) - only that package's previews load.
  let packages = [];
  let selectedPkg = null;

  async function loadSkins() {
    try {
      packages = await api("GET", "/api/skins");
    } catch (e) {
      status($("#skin-status"), "Could not list skins: " + e.message, "error");
      return;
    }
    $("#skin-count").textContent = packages.length ? `(${packages.length})` : "";
    renderSkinList();
    renderSkinDetail();
  }

  function renderSkinList() {
    const q = $("#skin-filter").value.trim().toLowerCase();
    const shown = packages.filter((p) => !q || (p.name + " " + (p.author || "")).toLowerCase().includes(q));
    const current = (packages.find((x) => x.id === selectedPkg) || packages[0] || {}).id;
    $("#skin-list").replaceChildren(...(packages.length ? shown.map((p) => {
      const normal = p.skins.filter((s) => !s.settings).length;
      return h("li", { class: p.id === current ? "selected" : "" },
        h("a", { href: "#rainmeter/" + encodeURIComponent(p.id) },
          h("span", { class: "name", textContent: p.name }),
          (p.layouts || []).length ? h("span", { class: "badge", textContent: "theme" }) : null,
          h("span", { class: "muted", textContent: String(normal) })));
    }) : [h("li", { class: "empty", textContent: "None yet – import one above." })]));
  }

  function renderSkinDetail() {
    const box = $("#skin-detail");
    if (!packages.length) {
      box.replaceChildren();
      return;
    }
    const p = packages.find((x) => x.id === selectedPkg) || packages[0];
    if (!selectedPkg) selectedPkg = p.id; // a just-imported id may not be in the list yet
    box.replaceChildren(packageCard(p));
    for (const frame of layouts.keys()) if (!frame.isConnected) layouts.delete(frame);
  }

  function packageCard(p) {
      const del = h("button", { class: "danger", type: "button", textContent: "Delete package" });
      del.addEventListener("click", () => armOrRun(del, "Delete all its skins?", async () => {
        try {
          await api("DELETE", `/api/skins/${encodeURIComponent(p.id)}?confirm=true`);
          status($("#skin-status"), `Deleted ${p.name}.`);
          selectedPkg = null;
          loadSkins();
        } catch (err) {
          status($("#skin-status"), err.message, "error");
        }
      }));
      const meta = [p.author && "by " + p.author, p.version && "v" + p.version, p.license && "license: " + p.license,
        p.source && p.source.file && "from " + p.source.file].filter(Boolean).join(" · ");
      const skinFig = (s) => h("figure", { class: "wsample" },
        s.error ? h("p", { class: "error-text", textContent: s.error })
          : preview({ type: "skin", title: s.name, w: 3, h: 2, cfg: { package: p.id, skin: s.id } }),
        h("figcaption", {}, h("strong", { textContent: s.name }), " ", h("span", { class: "muted", textContent: s.config }),
          s.error ? null : addToScreen({ package: p.id, skin: s.id }, s.name),
          s.report.length ? h("details", {}, h("summary", { class: "hint", textContent: `${s.report.length} note${s.report.length === 1 ? "" : "s"}` }),
            h("ul", { class: "notes" }, ...s.report.map((r) => h("li", { textContent: r })))) : null));
      const layoutFig = (l) => {
        const make = h("button", { type: "button", class: "primary", textContent: "New screen with this theme" });
        make.addEventListener("click", () => newThemeScreen(p, l, make));
        return h("figure", { class: "wsample" },
          preview({ type: "skin", title: l.name, w: 12, h: 4, cfg: { package: p.id, layout: l.name } }),
          h("figcaption", {}, h("strong", { textContent: "Whole theme: " + l.name }),
            h("span", { class: "muted", textContent: ` – ${l.skins} skins as the author arranged them` }), h("div", {}, make)));
      };
      const normal = p.skins.filter((s) => !s.settings);
      const panels = p.skins.filter((s) => s.settings);
      return h("section", { class: "card skin-package" },
        h("div", { class: "props-head" }, h("h2", { textContent: p.name }),
          h("span", { class: "muted", textContent: meta + ` · ${normal.length} skin${normal.length === 1 ? "" : "s"}` + ((p.layouts || []).length ? " · theme" : "") }), del),
        p.skipped && p.skipped.length ? h("p", { class: "hint", textContent: "Not imported: " + p.skipped.join(", ") + "." }) : null,
        (p.layouts || []).length ? h("div", { class: "wsamples" }, ...p.layouts.map(layoutFig)) : null,
        h("div", { class: "wsamples" }, ...normal.map(skinFig)),
        panels.length ? h("details", {}, h("summary", { class: "hint", textContent: `${panels.length} settings panel${panels.length === 1 ? "" : "s"} (meant for setting the theme up on Windows)` }),
          h("div", { class: "wsamples" }, ...panels.map(skinFig))) : null,
      );
  }

  $("#skin-filter").addEventListener("input", renderSkinList);

  // "Add to a screen…": the widget goes into the first free 3×2 (else 2×2,
  // 2×1) spot of the chosen layout screen, which is saved - or onto a new
  // screen. A full screen is refused with a clear message rather than
  // covering existing widgets.
  function freeSpot(layout, w, hgt) {
    const { cols, rows } = layout.grid;
    const used = (x, y) => layout.widgets.some((o) => x >= o.x && x < o.x + o.w && y >= o.y && y < o.y + o.h);
    for (let y = 0; y + hgt <= rows; y++) {
      for (let x = 0; x + w <= cols; x++) {
        let free = true;
        for (let yy = y; yy < y + hgt && free; yy++) for (let xx = x; xx < x + w && free; xx++) free = !used(xx, yy);
        if (free) return { x, y, w, h: hgt };
      }
    }
    return null;
  }

  function addToScreen(cfg, title) {
    const box = h("div", { class: "add-to" });
    const open = h("button", { type: "button", textContent: "Add to a screen…" });
    box.append(open);
    open.addEventListener("click", async () => {
      let screens = [];
      try {
        screens = (await api("GET", "/api/screens")).filter((s) => s.kind === "layout");
      } catch (e) { /* the select still offers a new screen */ }
      const sel = h("select", {},
        ...screens.map((s) => h("option", { value: s.id, textContent: s.name })),
        h("option", { value: "", textContent: "+ a new screen" }));
      const go = h("button", { type: "button", class: "primary", textContent: "Add" });
      const out = h("span", { class: "status" });
      const cancel = h("button", { type: "button", textContent: "Cancel", onclick: () => box.replaceChildren(open) });
      go.addEventListener("click", async () => {
        go.disabled = true;
        try {
          let id = sel.value;
          let layout;
          if (!id) {
            const display = await api("GET", "/api/display");
            const screen = await api("POST", "/api/screens", { name: title.slice(0, 60), preset: "main-stats" });
            id = screen.id;
            layout = { grid: { cols: 12, rows: 4, gap: 8 }, size: { width: display.width, height: display.height }, widgets: [] };
          } else {
            layout = await api("GET", `/api/screens/${encodeURIComponent(id)}/layout`);
          }
          const spot = freeSpot(layout, 3, 2) || freeSpot(layout, 2, 2) || freeSpot(layout, 2, 1);
          if (!spot) {
            status(out, "That screen is full – make room on it in the editor, or choose “+ a new screen”.", "error");
            go.disabled = false;
            return;
          }
          layout.widgets.push({ type: "skin", ...spot, fit: "contain", ...cfg });
          await api("PUT", `/api/screens/${encodeURIComponent(id)}/layout`, layout);
          box.replaceChildren(h("span", { class: "status" }, "Added – ",
            h("a", { href: "/admin/screens/?screen=" + encodeURIComponent(id) + "#editor", textContent: "open it in the editor" })));
        } catch (err) {
          status(out, err.message, "error");
          go.disabled = false;
        }
      });
      box.replaceChildren(h("div", { class: "inline" }, sel, go, cancel), out);
    });
    return box;
  }

  // ------------------------------------------------------------ custom HTML tab
  // Every custom-HTML screen, previewed live at the panel's size.
  async function loadHtmlScreens() {
    const box = $("#html-list");
    let list, display;
    try {
      [list, display] = await Promise.all([api("GET", "/api/screens"), api("GET", "/api/display")]);
    } catch (e) {
      status($("#html-status"), e.message, "error");
      return;
    }
    const pages = list.filter((s) => s.kind === "html");
    if (!pages.length) {
      box.replaceChildren(h("p", { class: "empty", textContent: "No custom HTML screens yet." }));
      return;
    }
    const W = display.width, H = display.height;
    const scale = Math.min(1, 560 / W, 320 / H);
    box.replaceChildren(...pages.map((s) => {
      const frame = h("iframe", { title: s.name, src: `/screens/${encodeURIComponent(s.id)}/index.html` });
      frame.style.width = W + "px";
      frame.style.height = H + "px";
      frame.style.transform = `scale(${scale})`;
      const prev = h("div", { class: "wpreview" }, frame);
      prev.style.width = W * scale + "px";
      prev.style.height = H * scale + "px";
      const onOff = h("input", { type: "checkbox", checked: s.enabled, onchange: async (e) => {
        try {
          await api("PATCH", `/api/screens/${encodeURIComponent(s.id)}`, { enabled: e.target.checked });
          status($("#html-status"), `${s.name} is ${e.target.checked ? "in" : "out of"} the rotation now.`);
        } catch (err) {
          e.target.checked = !e.target.checked;
          status($("#html-status"), err.message, "error");
        }
      } });
      return h("figure", { class: "wsample html-card" }, prev,
        h("figcaption", {},
          h("strong", { textContent: s.name }), " ",
          h("label", { class: "check inline-check" }, onOff, " on the panel"), " · ",
          h("a", { href: `/admin/screens/?screen=${encodeURIComponent(s.id)}#editor`, textContent: "Edit code" })));
    }));
  }

  $("#html-new").addEventListener("click", async () => {
    const name = $("#html-new-name").value.trim();
    if (!name) {
      status($("#html-status"), "Give it a name first.", "error");
      return;
    }
    try {
      const s = await api("POST", "/api/screens", { name, preset: null });
      location.href = `/admin/screens/?screen=${encodeURIComponent(s.id)}#editor`;
    } catch (e) {
      status($("#html-status"), e.message, "error");
    }
  });

  // A layout screen with the theme filling it, then open it in the editor.
  async function newThemeScreen(p, l, btn) {
    btn.disabled = true;
    try {
      const display = await api("GET", "/api/display");
      const screen = await api("POST", "/api/screens", { name: `${p.name} – ${l.name}`.slice(0, 60), preset: "main-stats" });
      await api("PUT", `/api/screens/${encodeURIComponent(screen.id)}/layout`, {
        grid: { cols: 12, rows: 4, gap: 0 },
        size: { width: display.width, height: display.height },
        widgets: [{ type: "skin", x: 0, y: 0, w: 12, h: 4, package: p.id, layout: l.name }],
      });
      location.href = "/admin/screens/?screen=" + encodeURIComponent(screen.id) + "#editor";
    } catch (err) {
      btn.disabled = false;
      status($("#skin-status"), "Couldn't create the screen: " + err.message, "error");
    }
  }

  $("#skin-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    status($("#skin-status"), `Importing ${file.name}…`);
    const fd = new FormData();
    fd.append("file", file);
    try {
      const p = await api("POST", "/api/skins/import", fd, true);
      const notes = p.skins.reduce((n, s) => n + s.report.length, 0);
      status($("#skin-status"), `Imported ${p.name}: ${p.skins.length} skin${p.skins.length === 1 ? "" : "s"}` +
        (notes ? `, ${notes} compatibility note${notes === 1 ? "" : "s"}.` : ".") +
        " Add one to a screen with the “Imported skin” widget.");
      location.hash = "#rainmeter/" + encodeURIComponent(p.id);
      loadSkins();
    } catch (err) {
      status($("#skin-status"), "Import failed: " + err.message, "error");
    }
  });

  // Native tab: one section per type; the chips show one type or all.
  let nativeType = "";

  function render() {
    // "skin" needs an imported package - that's the Rainmeter tab.
    const types = Object.keys(TYPES).filter((t) => t !== "skin");
    const chip = (id, label) => h("button", { type: "button", class: nativeType === id ? "chip active" : "chip", textContent: label,
      onclick: () => {
        nativeType = id;
        render();
      } });
    $("#widget-index").replaceChildren(chip("", "All"), ...types.map((id) => chip(id, TYPES[id].title)));
    $("#gallery").replaceChildren(...types.filter((id) => !nativeType || id === nativeType).map((id) => {
      const t = TYPES[id];
      return h("section", { class: "card wide wsection", id: "w-" + id },
        h("h2", {}, t.title, " ", h("code", { textContent: id })),
        h("p", { class: "hint", textContent: `Default size ${t.size[0]} × ${t.size[1]} cells · options: ` + t.fields.filter((f) => f.kind !== "hint").map((f) => f.label).join(" · ") + " · plus the shared Style options" }),
        h("div", { class: "wsamples" }, ...samplesFor(id).map((s) => h("figure", { class: "wsample" },
          preview(s),
          h("figcaption", {}, h("strong", { textContent: s.title }), ` · ${s.w}×${s.h}`, s.note ? h("div", { class: "muted", textContent: s.note }) : null),
        ))),
      );
    }));
  }

  (async function init() {
    await RD.initPage("widgets");
    let skinsLoaded = false;
    let nativeDrawn = false;
    // Each tab draws on first visit: hidden previews would only cost time.
    let htmlDrawn = false;
    RD.subTabs(["native", "html", "rainmeter", "vista"], (tab, detail) => {
      if (tab === "native" && !nativeDrawn) {
        nativeDrawn = true;
        render();
      }
      if (tab === "html" && !htmlDrawn) {
        htmlDrawn = true;
        loadHtmlScreens();
      }
      if (tab === "rainmeter") {
        if (detail && detail !== selectedPkg) {
          selectedPkg = detail;
          if (skinsLoaded) {
            renderSkinList();
            renderSkinDetail();
          }
        }
        if (!skinsLoaded) {
          skinsLoaded = true;
          loadSkins();
        }
      }
    });
  })();
})();
