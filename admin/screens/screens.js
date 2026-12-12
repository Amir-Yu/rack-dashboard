/*
 * /admin/screens/ - screen list + layout designer. Used from a PC/phone
 * browser; the LCD only shows the result.
 *
 * The canvas is the real runtime page (/runtime/?preview=1) at the
 * display's logical size (from /api/display - e.g. 1280x400, or 480x1920
 * for a tall panel), scaled down, with a drag/resize overlay on top that
 * uses the same CSS grid as the runtime, so what you arrange is exactly
 * what the LCD shows. Edits are posted to the preview live and only
 * written to the screen's layout.json on Save.
 *
 * Widget types come from ../widget-types.js; shared helpers from
 * ../common.js. Display settings and services moved to /admin/system/.
 */
(function () {
  "use strict";

  const { RANGES, TYPES, WIDGET_ACTIONS, SCREEN_ACTIONS, TOUCH_EVENTS, STYLE_FIELDS } = window.RD_WIDGETS;
  const { $, h, api, status, armOrRun } = window.RD;

  // ------------------------------------------------------------ state

  let screens = [];
  let presets = [];
  let display = { width: 1280, height: 400, orientation: "landscape", rotation: 0, panel: {} };
  const W = () => display.width;
  const H = () => display.height;
  let backgrounds = [];
  let mediaFiles = [];     // the selected screen's uploaded media (media/ folder)
  let defaultSeconds = 15; // global rotate_seconds - per-screen durations fall back to it
  let selectedId = null;
  let layout = null;       // working copy of the selected screen's layout
  let savedJSON = null;    // what's on disk, for dirty tracking
  let selected = -1;       // index into layout.widgets
  let els = {};            // editor elements, rebuilt per screen


  const clone = (x) => JSON.parse(JSON.stringify(x));
  const dirty = () => layout != null && JSON.stringify(layout) !== savedJSON;
  const current = () => screens.find((s) => s.id === selectedId);

  // ------------------------------------------------------------ sidebar

  async function loadScreens() {
    screens = await api("GET", "/api/screens");
    renderList();
  }

  function renderList() {
    if (els.picker) els.picker.replaceChildren(...pickerOptions());
    const ul = $("#screen-list");
    ul.textContent = "";
    screens.forEach((s, i) => {
      const del = h("button", { class: "danger", title: "Delete screen", textContent: "✕" });
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        armOrRun(del, "Delete?", () => deleteScreen(s));
      });
      ul.append(h("li", {
        class: [s.id === selectedId && "selected", !s.enabled && "disabled"].filter(Boolean).join(" "),
        title: "Edit this screen",
        onclick: () => editScreen(s.id),
      },
        h("input", {
          type: "checkbox", checked: s.enabled, title: "Include in rotation",
          onclick: (e) => e.stopPropagation(),
          onchange: (e) => patchScreen(s.id, { enabled: e.target.checked }),
        }),
        h("span", { class: "name", textContent: s.name }),
        h("span", {
          class: "badge" + (s.duration_seconds ? "" : " muted"),
          title: s.duration_seconds ? "Custom time on screen" : "Uses the default time",
          textContent: (s.duration_seconds || defaultSeconds) + "s",
        }),
        h("span", { class: "badge", textContent: s.kind }),
        h("button", { title: "Move up", textContent: "↑", disabled: i === 0, onclick: (e) => { e.stopPropagation(); move(i, -1); } }),
        h("button", { title: "Move down", textContent: "↓", disabled: i === screens.length - 1, onclick: (e) => { e.stopPropagation(); move(i, 1); } }),
        h("a", { href: `/api/screens/${encodeURIComponent(s.id)}/export`, title: "Export as zip", textContent: "⤓", onclick: (e) => e.stopPropagation() }),
        del,
      ));
    });
  }


  async function patchScreen(id, body) {
    try {
      await api("PATCH", `/api/screens/${encodeURIComponent(id)}`, body);
      await loadScreens();
    } catch (e) {
      status($("#side-status"), e.message, "error");
    }
  }

  async function move(i, delta) {
    const ids = screens.map((s) => s.id);
    [ids[i], ids[i + delta]] = [ids[i + delta], ids[i]];
    await api("POST", "/api/screens/reorder", { ids });
    await loadScreens();
  }

  async function deleteScreen(s) {
    try {
      await api("DELETE", `/api/screens/${encodeURIComponent(s.id)}?confirm=true`);
      if (s.id === selectedId) {
        selectedId = null;
        layout = null;
        $("#editor").replaceChildren(h("p", { class: "empty", textContent: "Pick a screen under “Manage”." }));
      }
      await loadScreens();
      status($("#side-status"), `Deleted "${s.name}".`);
    } catch (e) {
      status($("#side-status"), e.message, "error");
    }
  }

  // Presets matching the display's shape first; the others stay usable
  // (a layout stretches to any size) but are marked.
  function presetOptions() {
    const fits = (p) => p.orientation === display.orientation;
    return presets
      .slice()
      .sort((a, b) => fits(b) - fits(a))
      .map((p) => h("option", { value: p.id, textContent: p.title + (fits(p) ? "" : ` – for ${p.orientation} displays`) }));
  }

  async function loadPresets() {
    presets = await api("GET", "/api/screens/presets");
    renderCreatePresets();
  }

  function renderCreatePresets() {
    const sel = $("#create-preset");
    sel.replaceChildren(
      ...presetOptions().map((o) => { o.textContent = "Layout: " + o.textContent; return o; }),
      h("option", { value: "", textContent: "Custom HTML (blank index.html)" }),
    );
  }

  // The canvas takes the display's logical shape (rotation/size are set
  // under System).
  async function loadDisplay() {
    display = await api("GET", "/api/display");
  }

  // Every data point: built-in (local.*, dev.*) and from data sources
  // (Data page), including text values like an IP address.
  async function loadMetrics() {
    try {
      const list = await api("GET", "/api/datapoints");
      $("#metric-list").replaceChildren(...list.map((m) => h("option", {
        value: m.key,
        label: `${m.label || m.key} (${m.type === "number" ? m.unit || "–" : m.type})`,
      })));
    } catch (e) {
      console.warn(e);
    }
  }

  async function loadBackgrounds() {
    backgrounds = await api("GET", "/api/backgrounds");
  }

  $("#create-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const preset = $("#create-preset").value || null;
      const s = await api("POST", "/api/screens", { name: $("#create-name").value, preset });
      $("#create-name").value = "";
      await loadScreens();
      editScreen(s.id);
    } catch (err) {
      status($("#new-status"), err.message, "error");
    }
  });

  // Open a screen in the Editor tab.
  function editScreen(id) {
    location.hash = "#editor";
    selectScreen(id);
  }

  $("#import-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData();
    fd.append("file", $("#import-file").files[0]);
    try {
      const s = await api("POST", `/api/screens/import?name=${encodeURIComponent($("#import-name").value)}`, fd, true);
      e.target.reset();
      await loadScreens();
      editScreen(s.id);
    } catch (err) {
      status($("#new-status"), err.message, "error");
    }
  });

  $("#settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const saved = await api("PATCH", "/api/settings", { rotate_seconds: Number($("#rotate-seconds").value) });
      defaultSeconds = saved.rotate_seconds;
      renderList(); // screens on the default show the new value
      status($("#settings-status"), "Saved");
    } catch (err) {
      status($("#settings-status"), err.message, "error");
    }
  });

  // ------------------------------------------------------------ editor shell

  // Switching away with unsaved changes asks explicitly. (It used to say
  // "click again to discard" in small print, and the second click silently
  // threw the changes away - deleted widgets "came back".)
  function confirmLeave(targetName, go) {
    const bar = h("div", { class: "banner leave-bar" },
      h("strong", { textContent: "Unsaved changes on this screen." }),
      h("span", { textContent: ` Before opening “${targetName}”:` }),
      h("button", { type: "button", class: "primary", textContent: "Save, then open it", onclick: async () => {
        await save();
        if (!dirty()) go();
      } }),
      h("button", { type: "button", class: "danger", textContent: "Discard changes", onclick: () => {
        layout = JSON.parse(savedJSON);
        go();
      } }),
      h("button", { type: "button", textContent: "Stay here", onclick: () => bar.remove() }));
    document.querySelectorAll(".leave-bar").forEach((b) => b.remove());
    $("#editor").prepend(bar);
    location.hash = "#editor";
  }

  async function selectScreen(id) {
    if (id === selectedId) return;
    if (dirty()) {
      const target = screens.find((x) => x.id === id);
      confirmLeave(target ? target.name : id, () => selectScreen(id));
      return;
    }
    selectedId = id;
    selected = -1;
    layout = null;
    renderList();
    const s = current();
    try {
      if (s.kind === "layout") {
        layout = await api("GET", `/api/screens/${encodeURIComponent(id)}/layout`);
        savedJSON = JSON.stringify(layout);
        await loadMedia();
      }
      buildEditor(s);
      history.replaceState(null, "", "?screen=" + encodeURIComponent(id) + (location.hash || "#screens"));
    } catch (e) {
      $("#editor").replaceChildren(h("p", { class: "status error", textContent: e.message }));
    }
  }

  function commonControls(s) {
    const bgSelect = h("select", {
      onchange: (e) => {
        patchScreen(s.id, { background: e.target.value || null });
        applyBackground(e.target.value);
      },
    },
      h("option", { value: "", textContent: "none" }),
      ...backgrounds.map((b) => h("option", { value: b, textContent: b, selected: b === s.background })),
    );
    const bgUpload = h("input", {
      type: "file", accept: ".png,.jpg,.jpeg,.webp",
      onchange: async (e) => {
        const fd = new FormData();
        fd.append("file", e.target.files[0]);
        try {
          const res = await api("POST", "/api/backgrounds", fd, true);
          await loadBackgrounds();
          await patchScreen(s.id, { background: res.filename });
          bgSelect.append(h("option", { value: res.filename, textContent: res.filename }));
          bgSelect.value = res.filename;
          applyBackground(res.filename);
        } catch (err) {
          status(els.status, err.message, "error");
        }
      },
    });
    // Per-screen time in the rotation; blank = follow the global default.
    const duration = h("input", {
      type: "number", min: 3, max: 86400, class: "duration",
      value: s.duration_seconds || "",
      placeholder: `${defaultSeconds} (default)`,
      title: "Seconds this screen stays up before the next one. Leave empty to use the global default.",
      onchange: (e) => {
        const v = e.target.value.trim();
        const n = Number(v);
        if (v && (!Number.isInteger(n) || n < 3 || n > 86400)) {
          status(els.status, "Show-for must be a whole number of seconds, 3–86400 (or empty for the default).", "error");
          return;
        }
        patchScreen(s.id, { duration_seconds: v ? n : null });
        status(els.status, v ? `This screen now shows for ${n} s.` : `This screen now follows the default (${defaultSeconds} s).`);
      },
    });
    // Fields for the properties panel's "Screen" tab.
    return [
      h("label", {}, "Name", h("input", { value: s.name, onchange: (e) => patchScreen(s.id, { name: e.target.value }) })),
      h("label", {}, "Show for (seconds, empty = default)", duration),
      h("label", {}, "Background picture", bgSelect),
      h("label", {}, "Upload a background", bgUpload),
    ];
  }

  function applyBackground(file) {
    if (els.wrap) els.wrap.style.backgroundImage = file ? `url(/backgrounds/${encodeURIComponent(file)})` : "none";
  }

  function buildCanvas(src) {
    const frame = h("iframe", { src });
    const overlay = h("div", { class: "overlay" });
    const canvas = h("div", { class: "canvas" }, frame, overlay);
    canvas.style.width = W() + "px";
    canvas.style.height = H() + "px";
    const wrap = h("div", { class: "canvas-wrap" }, canvas);
    wrap.style.backgroundSize = "cover";
    wrap.style.backgroundPosition = "center";
    Object.assign(els, { frame, overlay, canvas, wrap });
    return wrap;
  }

  // Fit by width for wide displays; a tall one is also capped by the
  // window height so the whole panel stays on screen, and centred.
  function fitCanvas() {
    if (!els.wrap) return;
    els.canvas.style.width = W() + "px";
    els.canvas.style.height = H() + "px";
    const avail = els.wrap.clientWidth;
    const scale = Math.min(avail / W(), (window.innerHeight * 0.75) / H());
    els.canvas.style.transform = `scale(${scale})`;
    // The overlay is drawn at panel size and scaled down; --ui keeps its
    // handles/✕/labels a usable size on screen whatever the scale.
    if (els.overlay) els.overlay.style.setProperty("--ui", String(1 / scale));
    els.canvas.style.left = Math.max(0, (avail - W() * scale) / 2) + "px";
    els.wrap.style.height = H() * scale + "px";
  }
  window.addEventListener("resize", fitCanvas);

  // Top bar: which screen, add a widget, save. The properties panel on the
  // right has three tabs: Widget (the selected one + the list), Screen
  // (name, time, background, grid, presets) and JSON.
  function screenPicker() {
    return (els.picker = h("select", { class: "screen-pick", title: "Screen to edit", onchange: (e) => {
      const id = e.target.value;
      e.target.value = selectedId; // stays put if there are unsaved changes
      selectScreen(id);
    } }, ...pickerOptions()));
  }

  function pickerOptions() {
    return screens.map((x) => h("option", { value: x.id, selected: x.id === selectedId, textContent: x.name + (x.enabled ? "" : " (off)") }));
  }

  function panelTabs(tabs) {
    // tabs: [{id, label, body}] - local to the properties panel
    const bar = h("div", { class: "ptabs" });
    const bodies = h("div", { class: "ptab-bodies" });
    const show = (id) => {
      els.ptab = id;
      bar.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.id === id));
      bodies.querySelectorAll("[data-ptab]").forEach((d) => (d.hidden = d.dataset.ptab !== id));
      if (id === "json" && els.json) els.json.value = JSON.stringify(layout, null, 2);
    };
    tabs.forEach((t) => {
      const btn = h("button", { type: "button", textContent: t.label, onclick: () => show(t.id) });
      btn.dataset.id = t.id;
      bar.append(btn);
      const body = h("div", {}, ...t.body);
      body.dataset.ptab = t.id;
      bodies.append(body);
    });
    els.showPtab = show;
    return [bar, bodies, () => show(tabs[0].id)];
  }

  // Code tab of a custom-HTML screen: pick a file, edit, save (Ctrl+S); the
  // preview reloads after a save. Text files of the screen's folder only.
  function codeEditor(s) {
    const base = `/api/screens/${encodeURIComponent(s.id)}/files`;
    const pick = h("select", {});
    const area = h("textarea", { class: "json code-area", spellcheck: false, wrap: "off" });
    const out = h("span", { class: "status" });
    let current = null;
    let savedText = "";
    const isDirty = () => current && area.value !== savedText;
    const open = async (name) => {
      try {
        const f = await api("GET", `${base}/${encodeURIComponent(name)}`);
        current = name;
        savedText = area.value = f.text;
        status(out, "");
      } catch (e) {
        status(out, e.message, "error");
      }
    };
    const saveFile = async () => {
      if (!current) return;
      try {
        await api("PUT", `${base}/${encodeURIComponent(current)}`, { text: area.value });
        savedText = area.value;
        status(out, `Saved ${current} – the panel shows it on the screen's next turn.`);
        if (els.frame) els.frame.src = `/screens/${encodeURIComponent(s.id)}/index.html?t=${Date.now()}`;
      } catch (e) {
        status(out, "Not saved: " + e.message, "error");
      }
    };
    pick.addEventListener("change", async () => {
      if (isDirty() && !confirm(`Discard your changes to ${current}?`)) {
        pick.value = current;
        return;
      }
      open(pick.value);
    });
    area.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveFile();
      }
      if (e.key === "Tab") { // indent instead of leaving the field
        e.preventDefault();
        const p = area.selectionStart;
        area.setRangeText("  ", p, area.selectionEnd, "end");
      }
    });
    area.addEventListener("input", () => { if (isDirty()) status(out, `${current}: unsaved changes`, "dirty"); });
    api("GET", base).then((files) => {
      pick.replaceChildren(...files.map((f) => h("option", { value: f.name, textContent: `${f.name}  (${Math.ceil(f.bytes / 1024)} KB)` })));
      const first = files.find((f) => f.name === "index.html") || files[0];
      if (first) {
        pick.value = first.name;
        open(first.name);
      }
    }).catch((e) => status(out, e.message, "error"));
    return h("div", { class: "props code-tab" },
      h("label", {}, "File", pick),
      area,
      h("div", { class: "inline" }, h("button", { type: "button", class: "primary", textContent: "Save file (Ctrl+S)", onclick: saveFile }),
        h("button", { type: "button", textContent: "Undo changes", onclick: () => { area.value = savedText; status(out, ""); } })),
      out,
      h("details", { class: "cheat" },
        h("summary", { textContent: "Screen API – what this page can do on the panel" }),
        h("pre", { class: "code-block", textContent:
          '<script src="/runtime/screen-api.js"></script>\n\n' +
          "RackDash.next() / prev() / go(id)   change screen\n" +
          "RackDash.pause() / resume() / hold(s) rotation\n" +
          "RackDash.dim(on) / screenOff()      the panel\n" +
          "RackDash.on('show'|'leaving'|'hide'|'pause'|'resume'|'dim'|'off'|'wake', fn)\n" +
          "RackDash.subscribe(['local.cpu'], v => …)   live values\n" +
          "RackDash.get(keys) / points() / history(keys, '1h') / globals()\n" +
          "RackDash.format(value, unit)\n" +
          "RackDash.screen() / display() / screens() / onPanel\n\n" +
          '<div data-touch> … </div>   this element owns every gesture\n' +
          "                             (drag, swipe, long press); corners still win" }),
        h("a", { href: "/docs/SCREEN-API.md", target: "_blank", textContent: "Full reference (SCREEN-API.md)" }),
        " · ",
        h("a", { href: "#", textContent: "open the API Example screen", onclick: (e) => { e.preventDefault(); selectScreen("api-example"); } })),
      h("p", { class: "hint", textContent: "To add pictures or more files, export the screen (Screens → ⤓), add them, and import the zip again." }));
  }

  function buildEditor(s) {
    els = {};
    const editor = $("#editor");
    els.status = h("p", { class: "status" });

    if (s.kind !== "layout") {
      const [bar, bodies, init] = panelTabs([
        { id: "code", label: "Code", body: [codeEditor(s)] },
        { id: "screen", label: "Screen", body: [h("div", { class: "props" }, ...commonControls(s))] },
      ]);
      editor.replaceChildren(
        h("div", { class: "toolbar" }, h("div", { class: "group" }, "Screen", screenPicker()), h("span", { class: "badge", textContent: "custom HTML screen" })),
        h("div", { class: "banner info" },
          h("span", {}, h("strong", { textContent: "This screen is one web page, not a widget layout. " }),
            "Its look comes from its own HTML, CSS and JavaScript files – so widgets can't be dragged onto it, but it can do " +
            "anything a web page can (animation, custom graphics, its own data). Edit the files in the Code tab on the right; " +
            "the preview reloads when you save. To arrange widgets instead, create a layout screen under Screens.")),
        h("div", { class: "editor-body code-wide" },
          h("div", { class: "editor-main" },
            buildCanvas(`/screens/${encodeURIComponent(s.id)}/index.html`),
            els.status),
          h("div", { class: "props-panel" }, bar, bodies)),
      );
      init();
      applyBackground(s.background);
      requestAnimationFrame(fitCanvas);
      return;
    }

    // Native types, then every imported skin by package - picking one adds
    // that exact skin (no second step in the properties panel).
    const typeSelect = h("select", { class: "type-select" },
      h("optgroup", { label: "Native widgets" },
        ...Object.entries(TYPES).filter(([k]) => k !== "skin").map(([k, t]) => h("option", { value: k, textContent: t.title }))),
      ...skinPackages.map((p) => h("optgroup", { label: "Rainmeter · " + p.name },
        ...(p.layouts || []).map((l) => h("option", { value: "theme:" + p.id + "|" + l.name, textContent: `★ Whole theme (${l.skins} skins)` })),
        ...p.skins.filter((s) => !s.error && !s.settings).map((s) => h("option", { value: "skin:" + p.id + "|" + s.id, textContent: s.name + "  (" + s.config + ")" })))),
      skinPackages.length ? null : h("optgroup", { label: "Rainmeter skins" },
        h("option", { value: "skin", textContent: "none imported yet – Widgets → Rainmeter" })));
    const presetSelect = h("select", {}, ...presetOptions());
    els.mismatch = h("div", { class: "banner", hidden: true });
    els.cols = h("input", { type: "number", min: 1, max: 24, onchange: onGridInput });
    els.rows = h("input", { type: "number", min: 1, max: 12, onchange: onGridInput });
    els.gap = h("input", { type: "number", min: 0, max: 32, onchange: onGridInput });
    els.save = h("button", { class: "primary", textContent: "Save", onclick: save });
    els.revert = h("button", { textContent: "Revert", onclick: revert });
    els.props = h("div", { class: "props" });
    els.json = h("textarea", { class: "json", spellcheck: false, hidden: true });
    const jsonApply = h("button", { textContent: "Apply JSON", hidden: true, onclick: applyJSON });
    els.jsonApply = jsonApply;

    els.json.hidden = false;
    jsonApply.hidden = false;
    const [pbar, pbodies, pinit] = panelTabs([
      { id: "widget", label: "Widget", body: [els.props] },
      { id: "screen", label: "Screen", body: [h("div", { class: "props" },
        ...commonControls(s),
        h("h4", { textContent: "Grid" }),
        h("label", {}, "Columns × rows", h("span", { class: "row" }, els.cols, "×", els.rows)),
        h("label", {}, "Gap between widgets (px)", els.gap),
        h("h4", { textContent: "Start over from a preset" }),
        h("label", {}, presetSelect),
        h("button", { type: "button", textContent: "Apply preset (replaces the widgets)", onclick: () => applyPreset(presetSelect.value) }),
      )] },
      { id: "json", label: "JSON", body: [h("p", { class: "hint", textContent: "The whole layout as text – for copying between screens or fixing by hand." }), els.json, jsonApply] },
    ]);

    editor.replaceChildren(
      h("div", { class: "toolbar" },
        h("div", { class: "group" }, "Screen", screenPicker()),
        h("div", { class: "group" }, typeSelect, h("button", { textContent: "+ Add widget", onclick: () => addWidget(typeSelect.value) })),
        h("span", { class: "spacer" }),
        els.revert,
        els.save,
      ),
      els.mismatch,
      // Canvas left, properties right (sticky) - the properties used to sit
      // under the canvas, which on a tall panel put them off-screen: adding
      // a widget looked like it did nothing (found driving the page in Edge).
      h("div", { class: "editor-body" },
        h("div", { class: "editor-main" },
          buildCanvas(`/runtime/?screen=${encodeURIComponent(s.id)}&preview=1`),
          els.status,
        ),
        h("div", { class: "props-panel" }, pbar, pbodies),
      ),
    );
    pinit();
    applyBackground(s.background);
    els.overlay.addEventListener("pointerdown", (e) => {
      if (e.target === els.overlay || e.target.classList.contains("cell")) select(-1);
    });
    requestAnimationFrame(fitCanvas);
    refreshAll();
  }

  // The preview runtime says when it's listening; send it the layout then
  // and after every edit.
  window.addEventListener("message", (e) => {
    if (e.origin !== location.origin || !els.frame || e.source !== els.frame.contentWindow) return;
    if (e.data && e.data.type === "runtime-ready") sendPreview();
    if (e.data && e.data.type === "widget-size") {
      const w = layout && layout.widgets[e.data.index];
      if (!w) return;
      naturalSize.set(w, { w: e.data.w, h: e.data.h });
      if (pendingFit.has(w)) {
        pendingFit.delete(w);
        fitWidget(w);
      }
    }
  });

  // ------------------------------------------------------------ optimal size
  // docs/DESIGN-platform.md §12b item 2. An imported skin is drawn at its own
  // pixel size scaled into its cell; a cell of the wrong shape makes it tiny
  // (CoreLoads: a 90×450 strip in a wide 3×2 cell). So the cell follows the
  // skin: the smallest block holding it at 1:1, else the largest scale that
  // fits the screen, at a free spot.
  const naturalSize = new Map(); // widget object -> {w, h} reported by the preview
  const pendingFit = new Set();  // widgets to size as soon as their size is known

  function fitWidget(w) {
    const nat = naturalSize.get(w);
    if (!nat || !nat.w || !nat.h) {
      status(els.status, "The preview hasn't reported this skin's size yet – try again in a moment.", "error");
      return;
    }
    const { cols, rows } = layout.grid;
    const gap = layout.grid.gap != null ? layout.grid.gap : 8;
    const pitchX = (W() - 16 + gap) / cols;
    const pitchY = (H() - 16 + gap) / rows;
    for (const s of [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2]) {
      const wc = Math.max(1, Math.ceil((nat.w * s + gap) / pitchX - 0.02));
      const hc = Math.max(1, Math.ceil((nat.h * s + gap) / pitchY - 0.02));
      if (wc > cols || hc > rows) continue;
      // Stay where it is if that block is free, else the first free one.
      const spot = (fitsAt(w.x, w.y, wc, hc, w) && { x: w.x, y: w.y }) || findFree(wc, hc, w);
      if (!spot) continue;
      Object.assign(w, spot, { w: wc, h: hc });
      changed();
      const shown = Math.min((wc * pitchX - gap) / nat.w, (hc * pitchY - gap) / nat.h);
      status(els.status, `Sized to the skin: ${wc}×${hc} cells, shown at ${Math.round(Math.min(shown, 9.99) * 100)}% of its own size. Save to keep.`, "dirty");
      return;
    }
    status(els.status, "No free space big enough for this skin – make room, or resize it by hand.", "error");
  }

  function fitsAt(x, y, wc, hc, self) {
    const { cols, rows } = layout.grid;
    if (x + wc > cols || y + hc > rows) return false;
    return !layout.widgets.some((o) => o !== self && x < o.x + o.w && o.x < x + wc && y < o.y + o.h && o.y < y + hc);
  }

  let previewTimer = null;
  function sendPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      if (els.frame && els.frame.contentWindow && layout) {
        els.frame.contentWindow.postMessage({ type: "layout", layout: clone(layout) }, location.origin);
      }
    }, 250);
  }

  // Call after any layout change. props=false while typing in a field,
  // so the field being edited isn't rebuilt under the cursor.
  // A layout records the display size it was made for (layout.size). On a
  // different display it still renders - the grid stretches - but e.g. a
  // wide-bar layout on a tall panel looks wrong, so say so.
  function renderMismatch() {
    if (!els.mismatch || !layout) return;
    const size = layout.size;
    const same = size && size.width === W() && size.height === H();
    els.mismatch.hidden = !!same;
    if (same) return;
    const msg = size
      ? `This layout was made for a ${size.width}×${size.height} display; this one is ${W()}×${H()} (${display.orientation}).` +
        (orientationOf(size) !== display.orientation ? " Consider applying a " + display.orientation + " preset." : "")
      : `This layout has no recorded display size (made before size tracking).`;
    els.mismatch.replaceChildren(
      h("span", { textContent: msg }),
      h("button", { textContent: `Mark as made for ${W()}×${H()}`, onclick: () => {
        layout.size = { width: W(), height: H() };
        changed();
      } }),
    );
  }

  function orientationOf(size) {
    return size.height > size.width ? "portrait" : "landscape";
  }

  function changed(opts) {
    opts = opts || {};
    renderMismatch();
    renderOverlay();
    if (opts.props !== false) renderProps();
    else if (els.props) {
      // Typing: don't rebuild the fields (focus would jump), just refresh
      // the names in the widget list.
      els.props.querySelectorAll(".widget-list button.link").forEach((b, i) => {
        if (layout.widgets[i]) b.textContent = widgetTitle(layout.widgets[i]);
      });
    }
    if (!els.json.hidden && document.activeElement !== els.json) els.json.value = JSON.stringify(layout, null, 2);
    sendPreview();
    updateDirty();
  }

  function refreshAll() {
    els.cols.value = layout.grid.cols;
    els.rows.value = layout.grid.rows;
    els.gap.value = layout.grid.gap != null ? layout.grid.gap : 8;
    changed();
  }

  function updateDirty() {
    const d = dirty();
    els.save.disabled = !d;
    els.save.textContent = d ? "Save changes" : "Saved";
    els.revert.disabled = !d;
    if (d) status(els.status, "Unsaved changes", "dirty");
    else if (els.status.classList.contains("dirty")) status(els.status, "");
  }

  async function save() {
    try {
      layout = await api("PUT", `/api/screens/${encodeURIComponent(selectedId)}/layout`, layout);
      savedJSON = JSON.stringify(layout);
      await loadScreens();
      status(els.status, "Saved – the LCD picks it up within 30 s.");
      changed();
    } catch (e) {
      status(els.status, "Not saved: " + e.message, "error");
    }
  }

  function revert() {
    layout = JSON.parse(savedJSON);
    selected = -1;
    refreshAll();
    status(els.status, "Reverted to the saved layout.");
  }

  function applyPreset(id) {
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    layout = { ...clone(p.layout), size: { width: W(), height: H() } };
    selected = -1;
    refreshAll();
    status(els.status, `Applied "${p.title}" – Save to keep it, Revert to undo.`, "dirty");
  }

  function applyJSON() {
    try {
      const next = JSON.parse(els.json.value);
      if (!next.grid || !Array.isArray(next.widgets)) throw new Error("needs \"grid\" and \"widgets\"");
      layout = next;
      selected = -1;
      refreshAll();
      status(els.status, "JSON applied – Save to keep it.", "dirty");
    } catch (e) {
      status(els.status, "Invalid JSON: " + e.message, "error");
    }
  }

  // ------------------------------------------------------------ grid + overlay

  function onGridInput() {
    const cols = clampInt(els.cols.value, 1, 24, layout.grid.cols);
    const rows = clampInt(els.rows.value, 1, 12, layout.grid.rows);
    const gap = clampInt(els.gap.value, 0, 32, 8);
    layout.grid = { ...layout.grid, cols, rows, gap };
    // Keep every widget on the grid: shrink first, then pull back inside.
    layout.widgets.forEach((w) => {
      w.w = Math.min(w.w, cols);
      w.h = Math.min(w.h, rows);
      w.x = Math.min(w.x, cols - w.w);
      w.y = Math.min(w.y, rows - w.h);
    });
    refreshAll();
  }

  function clampInt(v, lo, hi, fallback) {
    const n = parseInt(v, 10);
    return isNaN(n) ? fallback : Math.max(lo, Math.min(hi, n));
  }

  function place(el, w) {
    el.style.gridColumn = `${w.x + 1} / span ${w.w}`;
    el.style.gridRow = `${w.y + 1} / span ${w.h}`;
  }

  function renderOverlay() {
    const { cols, rows } = layout.grid;
    const gap = layout.grid.gap != null ? layout.grid.gap : 8;
    const ov = els.overlay;
    ov.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    ov.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    ov.style.gap = gap + "px";
    ov.textContent = "";
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const cell = h("div", { class: "cell" });
        place(cell, { x: c, y: r, w: 1, h: 1 });
        ov.append(cell);
      }
    }
    layout.widgets.forEach((w, i) => {
      const del = h("button", { class: "del", type: "button", title: "Delete this widget (or press Delete)", textContent: "✕" });
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        removeWidget(i);
      });
      const box = h("div", { class: "box" + (i === selected ? " selected" : "") },
        h("span", { class: "tag", textContent: widgetTitle(w) }),
        h("div", { class: "handle" }),
        del,
      );
      place(box, w);
      box.addEventListener("pointerdown", (e) => {
        if (e.target.closest(".del")) return; // let the ✕ click through, don't start a drag
        startDrag(e, i, box);
      });
      ov.append(box);
    });
  }

  function widgetTitle(w) {
    const t = TYPES[w.type] ? TYPES[w.type].title : w.type;
    const detail = w.label || (w.type === "text" && w.text) || (w.type === "media" && w.src) || (w.type === "skin" && (w.layout ? "theme " + w.layout : w.skin)) || w.metric ||
      (w.metrics && w.metrics.join(", ")) || "";
    return t + (detail ? " · " + String(detail).slice(0, 40) : "");
  }

  function removeWidget(i) {
    if (!layout.widgets[i]) return;
    const gone = widgetTitle(layout.widgets[i]);
    layout.widgets.splice(i, 1);
    selected = -1;
    changed();
    status(els.status, `Removed ${gone} – Save to keep, Revert to undo.`, "dirty");
  }

  // Delete / Backspace removes the selected widget - unless you're typing in a field.
  document.addEventListener("keydown", (e) => {
    if (!layout || selected < 0 || !els.overlay) return;
    if (e.key !== "Delete" && e.key !== "Backspace") return;
    const el = document.activeElement;
    if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
    e.preventDefault();
    removeWidget(selected);
  });

  // After adding a widget: make sure its properties are on screen (they're
  // below the canvas on narrow windows) and put the cursor in the first field.
  function revealProps() {
    if (els.showPtab && els.ptab !== "widget") els.showPtab("widget");
    const panel = els.props && els.props.closest(".props-panel");
    if (!panel) return;
    const r = panel.getBoundingClientRect();
    if (r.top > window.innerHeight - 80 || r.bottom < 0) panel.scrollIntoView({ behavior: "smooth", block: "start" });
    const first = els.props.querySelector("textarea, input:not([type=file]):not([type=checkbox]), select");
    if (first) first.focus({ preventScroll: true });
  }

  function select(i) {
    selected = i;
    if (i >= 0 && els.showPtab && els.ptab !== "widget") els.showPtab("widget");
    els.overlay.querySelectorAll(".box").forEach((b, j) => b.classList.toggle("selected", j === i));
    renderProps();
  }

  // Pointer position in the canvas' own (logical display) coordinates.
  function toDesign(e) {
    const r = els.overlay.getBoundingClientRect();
    const scale = r.width / W();
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
  }

  function startDrag(e, i, box) {
    e.preventDefault();
    e.stopPropagation();
    if (selected !== i) select(i);
    const w = layout.widgets[i];
    const mode = e.target.classList.contains("handle") ? "resize" : "move";
    const start = { x: w.x, y: w.y, w: w.w, h: w.h };
    const p0 = toDesign(e);
    const { cols, rows } = layout.grid;
    const gap = layout.grid.gap != null ? layout.grid.gap : 8;
    const cw = (W() - 16 + gap) / cols;
    const ch = (H() - 16 + gap) / rows;
    box.setPointerCapture(e.pointerId);

    const onMove = (ev) => {
      const p = toDesign(ev);
      const dx = Math.round((p.x - p0.x) / cw);
      const dy = Math.round((p.y - p0.y) / ch);
      const before = JSON.stringify(w);
      if (mode === "move") {
        w.x = Math.max(0, Math.min(cols - w.w, start.x + dx));
        w.y = Math.max(0, Math.min(rows - w.h, start.y + dy));
      } else {
        w.w = Math.max(1, Math.min(cols - w.x, start.w + dx));
        w.h = Math.max(1, Math.min(rows - w.y, start.h + dy));
      }
      if (JSON.stringify(w) !== before) {
        place(box, w);
        sendPreview();
        updateDirty();
      }
    };
    const onUp = () => {
      box.removeEventListener("pointermove", onMove);
      box.removeEventListener("pointerup", onUp);
      box.removeEventListener("pointercancel", onUp);
      changed();
    };
    box.addEventListener("pointermove", onMove);
    box.addEventListener("pointerup", onUp);
    box.addEventListener("pointercancel", onUp);
  }

  function addWidget(choice) {
    // "skin:<package>|<skin>" / "theme:<package>|<layout>" come from the
    // imported-skin entries of the type list.
    let type = choice;
    let extra = {};
    let size = null;
    const m = /^(skin|theme):([^|]+)\|(.+)$/.exec(choice);
    if (m) {
      type = "skin";
      extra = m[1] === "skin" ? { package: m[2], skin: m[3] } : { package: m[2], layout: m[3] };
      if (m[1] === "theme") size = [layout.grid.cols, layout.grid.rows]; // a theme wants the whole screen
    }
    const t = TYPES[type];
    const { cols, rows } = layout.grid;
    let [w, hgt] = size || [Math.min(t.size[0], cols), Math.min(t.size[1], rows)];
    // Full screen: try smaller before giving up.
    let spot = findFree(w, hgt);
    for (const [sw, sh] of [[6, 4], [6, 2], [3, 2], [2, 2], [2, 1], [1, 1]]) {
      if (spot) break;
      if (sw <= w && sh <= hgt && sw <= cols && sh <= rows && (spot = findFree(sw, sh))) [w, hgt] = [sw, sh];
    }
    layout.widgets.push({ type, ...(spot || { x: 0, y: 0 }), w, h: hgt, ...clone(t.defaults), ...extra });
    // A skin gets its cell sized to its real shape once the preview has drawn it.
    if (type === "skin") pendingFit.add(layout.widgets[layout.widgets.length - 1]);
    selected = layout.widgets.length - 1;
    changed();
    revealProps();
    if (spot) status(els.status, `Added ${t.title} – set it up on the right, Save when done.`, "dirty");
    else status(els.status, `No free space on this screen: the new ${t.title} sits on top of the widget in the top-left corner. ` +
      "Drag it, or shrink/delete a widget to make room.", "error");
  }

  // First top-left position where a w×h block overlaps nothing (but `self`).
  function findFree(w, hgt, self) {
    const { cols, rows } = layout.grid;
    const used = (x, y) => layout.widgets.some((o) => o !== self && x >= o.x && x < o.x + o.w && y >= o.y && y < o.y + o.h);
    for (let y = 0; y + hgt <= rows; y++) {
      for (let x = 0; x + w <= cols; x++) {
        let free = true;
        for (let yy = y; yy < y + hgt && free; yy++) {
          for (let xx = x; xx < x + w && free; xx++) free = !used(xx, yy);
        }
        if (free) return { x, y };
      }
    }
    return null;
  }

  // ------------------------------------------------------------ media files

  async function loadMedia() {
    mediaFiles = selectedId ? await api("GET", `/api/screens/${encodeURIComponent(selectedId)}/media`) : [];
  }

  function fmtBytes(n) {
    return n >= 2 ** 20 ? (n / 2 ** 20).toFixed(1) + " MB" : Math.ceil(n / 1024) + " KB";
  }

  // Picker for a media card's `src`: this screen's uploaded files, a URL,
  // an upload button, and delete for files no longer needed.
  function mediaField(w, f, set) {
    const val = w[f.key] || "";
    const isLocal = mediaFiles.some((m) => m.src === val);
    const pick = h("select", { onchange: (e) => { if (e.target.value) set(e.target.value, true); } },
      h("option", { value: "", textContent: mediaFiles.length ? "— choose an uploaded file —" : "— no files uploaded yet —" }),
      ...mediaFiles.map((m) => h("option", {
        value: m.src, selected: m.src === val,
        textContent: `${m.name} (${m.kind}, ${fmtBytes(m.bytes)})`,
      })),
    );
    const url = h("input", {
      value: isLocal ? "" : val, placeholder: "https://… (image, .gif, .mp4 or .webm)",
      onchange: (e) => set(e.target.value.trim(), true),
    });
    const upload = h("input", {
      type: "file", accept: ".png,.jpg,.jpeg,.webp,.gif,.mp4,.m4v,.webm",
      onchange: async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        status(els.status, `Uploading ${file.name}…`);
        const fd = new FormData();
        fd.append("file", file);
        try {
          const m = await api("POST", `/api/screens/${encodeURIComponent(selectedId)}/media`, fd, true);
          await loadMedia();
          set(m.src, true);
          status(els.status, `Uploaded ${m.name} – Save to keep the card.`, "dirty");
        } catch (err) {
          status(els.status, "Upload failed: " + err.message, "error");
        }
      },
    });
    const files = mediaFiles.map((m) => {
      const del = h("button", { class: "danger", textContent: "Delete", title: "Delete this file from the Pi" });
      del.addEventListener("click", () => armOrRun(del, "Sure?", async () => {
        try {
          await api("DELETE", `/api/screens/${encodeURIComponent(selectedId)}/media/${encodeURIComponent(m.name)}?confirm=true`);
          await loadMedia();
          renderProps();
          status(els.status, `Deleted ${m.name}.` + (layout.widgets.some((x) => x.src === m.src) ? " A card still points at it." : ""));
        } catch (err) {
          status(els.status, err.message, "error");
        }
      }));
      return h("div", { class: "row" }, h("a", { href: m.url, target: "_blank", textContent: m.name }), del);
    });
    return h("label", {}, f.label,
      h("div", { class: "multi" },
        pick,
        url,
        h("div", { class: "row" }, "Upload:", upload),
        ...(files.length ? [h("div", { class: "multi" }, ...files)] : []),
      ));
  }

  // ------------------------------------------------------------ properties

  function renderProps() {
    const box = els.props;
    box.textContent = "";
    const w = layout.widgets[selected];
    if (!w) {
      box.append(h("h4", { textContent: "Widget properties" }),
        h("p", { class: "empty", textContent: layout.widgets.length
          ? "Pick a widget below or click it on the canvas. Drag to move, drag its corner to resize."
          : "No widgets yet – choose a type above and press “+ Add widget”." }));
    } else {
      const t = TYPES[w.type];
      box.append(h("h4", { class: "props-head" },
        h("span", { textContent: `${t ? t.title : w.type}` }),
        h("span", { class: "muted", textContent: ` col ${w.x + 1}, row ${w.y + 1}, ${w.w}×${w.h}` }),
        h("button", { class: "danger", type: "button", textContent: "Delete widget", onclick: () => removeWidget(selected) }),
      ));
      if (t) t.fields.forEach((f) => box.append(field(w, f)));
      if (t) {
        // Shared style block - an imported skin brings its own look, so it
        // only gets the box options (background, border, corners, spacing).
        const fields = STYLE_FIELDS.filter((f) => w.type !== "skin" || f.box);
        const reset = h("button", { type: "button", textContent: "Reset style", disabled: !w.style, onclick: () => {
          delete w.style;
          changed();
        } });
        const target = w.style || {};
        box.append(h("h4", { class: "list-head" }, "Style ", reset), ...fields.map((f) => styleField(w, f, target)));
      }
      if (t) box.append(...rulesFields(w));
      if (t) box.append(...touchFields(w));
      else box.append(h("p", { class: "empty", textContent: "Unknown widget type – edit it in the JSON view." }));
    }
    // Every widget on this screen: select or delete from here too - small
    // widgets can be hard to hit on a scaled-down tall canvas.
    if (layout.widgets.length) {
      box.append(h("h4", { class: "list-head", textContent: `Widgets on this screen (${layout.widgets.length})` }),
        h("ul", { class: "widget-list" }, ...layout.widgets.map((x, i) => h("li", { class: i === selected ? "selected" : "" },
          h("button", { type: "button", class: "link", textContent: widgetTitle(x), onclick: () => select(i) }),
          h("button", { type: "button", class: "danger", title: "Delete", textContent: "✕", onclick: () => removeWidget(i) }),
        ))));
    }
  }

  // Rules (docs/DESIGN-platform.md §12b items 3/4): "when <formula>, set
  // colour / background / accent / text / hide". Later rules win; when none
  // applies the widget looks as styled. Formulas: runtime/formula.js.
  function rulesFields(w) {
    const rules = w.rules || [];
    const commit = (rerender) => {
      const kept = rules.filter((r) => r);
      if (kept.length) w.rules = kept;
      else delete w.rules;
      changed({ props: !!rerender });
    };
    const colorPick = (r, key, label) => {
      const on = !!r[key];
      return h("label", { class: "rule-color" },
        h("input", { type: "checkbox", checked: on, onchange: (e) => {
          if (e.target.checked) r[key] = r[key] || "#ff5d73";
          else delete r[key];
          commit(true);
        } }),
        label,
        on ? h("input", { type: "color", value: r[key], oninput: (e) => { r[key] = e.target.value; commit(false); } }) : null);
    };
    const rows = rules.map((r, i) => h("div", { class: "rule" },
      h("label", {}, "When (formula)", h("input", { value: r.if || "", placeholder: "value > 90", class: "mono",
        oninput: (e) => { r.if = e.target.value; commit(false); } })),
      h("div", { class: "chips" }, colorPick(r, "color", "text colour"), colorPick(r, "bg", "background"), colorPick(r, "accent", "accent")),
      h("label", {}, "Show this text instead of the value (optional)", h("input", { value: r.text || "", placeholder: "e.g. HOT {value}",
        oninput: (e) => { if (e.target.value) r.text = e.target.value; else delete r.text; commit(false); } })),
      h("div", { class: "inline" },
        h("label", { class: "check" }, h("input", { type: "checkbox", checked: !!r.hide, onchange: (e) => {
          if (e.target.checked) r.hide = true; else delete r.hide;
          commit(false);
        } }), "hide the widget"),
        h("span", { class: "spacer" }),
        h("button", { type: "button", class: "danger", textContent: "Remove rule", onclick: () => { rules.splice(i, 1); commit(true); } })),
    ));
    return [
      h("h4", { class: "list-head", textContent: "Rules" }),
      h("p", { class: "hint", textContent: "Change the look by value. Formulas can use value (this widget's value), any data point " +
        "(local.cpu), global values (cpu_hot), + - * / and = != < > <= >= && || ?:, e.g. value >= cpu_hot. " +
        "Labels and texts can show values too: {value}, {local.cpu:1} (1 decimal), {site}." }),
      ...rows,
      h("button", { type: "button", textContent: "+ Add rule", onclick: () => {
        rules.push({ if: "value > 90", color: "#ff5d73" });
        w.rules = rules;
        commit(true);
      } }),
    ];
  }

  // Per-widget touch (docs/DESIGN-platform.md §11): what a gesture on this
  // widget does. Empty = nothing here, so the screen-level gesture (System
  // → Touch) applies. Hot zones (corners) always win over widgets.
  function touchFields(w) {
    const own = WIDGET_ACTIONS[w.type] || {};
    const events = ["tap", "long_press", "swipe_left", "swipe_right"];
    const current = w.touch || {};
    const select = (ev) => {
      const val = current[ev] || "";
      const opt = (value, text) => h("option", { value, textContent: text, selected: value === val });
      const s = h("select", {
        onchange: (e) => {
          const t = { ...(w.touch || {}) };
          if (e.target.value) t[ev] = e.target.value;
          else delete t[ev];
          if (Object.keys(t).length) w.touch = t;
          else delete w.touch;
          changed({ props: false });
        },
      },
        opt("", "— not used here —"),
        Object.keys(own).length ? h("optgroup", { label: "This widget" }, ...Object.entries(own).map(([k, v]) => opt(k, v))) : null,
        h("optgroup", { label: "Screen" }, ...Object.entries(SCREEN_ACTIONS).map(([k, v]) => opt(k, v))),
        screens.length ? h("optgroup", { label: "Go to view" }, ...screens.map((s) => opt("view.goto:" + s.id, s.name))) : null,
      );
      return h("label", {}, TOUCH_EVENTS[ev], s);
    };
    return [
      h("h4", { class: "list-head", textContent: "Touch" }),
      h("p", { class: "hint", textContent: "What a gesture on this widget does. “Not used here” lets the screen-level gesture apply (System → Touch). The corner hot zones always win." }),
      ...events.map(select),
    ];
  }

  function setKey(w, key, value) {
    const empty = value == null || value === "" || (Array.isArray(value) && value.length === 0) || (typeof value === "number" && isNaN(value));
    if (empty) delete w[key];
    else w[key] = value;
  }

  // ------------------------------------------------------------ imported skins

  let skinPackages = [];          // summaries from /api/skins
  const skinDetails = {};         // package id -> full package (inputs per skin)

  async function loadSkins() {
    try {
      skinPackages = await api("GET", "/api/skins");
    } catch (e) {
      skinPackages = [];
    }
  }

  function skinDetail(id) {
    if (!skinDetails[id]) {
      skinDetails[id] = api("GET", `/api/skins/${encodeURIComponent(id)}`).catch((e) => {
        delete skinDetails[id];
        throw e;
      });
    }
    return skinDetails[id];
  }

  // Package + skin pickers. Choosing another skin clears the data choices
  // (they're per measure, and measures differ between skins).
  function skinField(w, f) {
    const pkgSel = h("select", {
      onchange: (e) => {
        const p = skinPackages.find((x) => x.id === e.target.value);
        setKey(w, "package", e.target.value || null);
        setKey(w, "skin", p && p.skins.length === 1 ? p.skins[0].id : null);
        delete w.inputs;
        changed({ props: true });
      },
    },
      h("option", { value: "", textContent: skinPackages.length ? "— choose a skin package —" : "— none imported yet (Widgets → Imported skins) —" }),
      ...skinPackages.map((p) => h("option", { value: p.id, textContent: p.name + (p.author ? " – " + p.author : ""), selected: p.id === w.package })));
    const pkg = skinPackages.find((p) => p.id === w.package);
    const opt = (s) => h("option", { value: s.id, selected: !w.layout && s.id === w.skin, textContent: s.name + "  (" + s.config + ")" });
    const usable = pkg ? pkg.skins.filter((s) => !s.error) : [];
    const skinSel = pkg ? h("select", {
      onchange: (e) => {
        const v = e.target.value;
        // "layout:<name>" = a theme's whole saved arrangement in one widget.
        setKey(w, "layout", v.startsWith("layout:") ? v.slice(7) : null);
        setKey(w, "skin", v && !v.startsWith("layout:") ? v : null);
        delete w.inputs;
        pendingFit.add(w); // re-size the cell to the new skin's shape
        changed({ props: true });
      },
    },
      h("option", { value: "", textContent: "— choose a skin —" }),
      (pkg.layouts || []).length ? h("optgroup", { label: "Whole theme (its saved layout)" },
        ...pkg.layouts.map((l) => h("option", { value: "layout:" + l.name, selected: w.layout === l.name, textContent: `${l.name} – ${l.skins} skins together` }))) : null,
      h("optgroup", { label: "Single skins" }, ...usable.filter((s) => !s.settings).map(opt)),
      usable.some((s) => s.settings) ? h("optgroup", { label: "Settings panels (meant for Windows)" }, ...usable.filter((s) => s.settings).map(opt)) : null)
      : null;
    const missing = w.package && !pkg ? h("p", { class: "error-text", textContent: `Package ${w.package} isn't in the library any more.` }) : null;
    const fit = w.skin || w.layout ? h("button", { type: "button", textContent: "Fit to content",
      title: "Size the cell to the skin's own shape (1:1 if it fits)", onclick: () => fitWidget(w) }) : null;
    return h("label", {}, f.label, h("div", { class: "multi" }, pkgSel, skinSel, missing, fit));
  }

  // One row per measure the skin reads: our data point for it. Empty =
  // the suggestion made at import (shown as the placeholder).
  function skinInputsField(w, f) {
    const wrap = h("div", { class: "multi" }, h("span", { class: "hint", textContent: "Loading…" }));
    if (!w.package || (!w.skin && !w.layout)) return h("span", {});
    skinDetail(w.package).then((pkg) => {
      let skin = (pkg.skins || []).find((s) => s.id === w.skin);
      if (w.layout) {
        // A theme: the measures of all its skins, once per name (a name
        // means the same thing across one theme's skins).
        const layout = (pkg.layouts || []).find((l) => l.name === w.layout);
        const members = layout ? layout.items.map((i) => pkg.skins.find((s) => s.id === i.skin)).filter(Boolean) : [];
        const seen = new Set();
        skin = layout && {
          inputs: [].concat(...members.map((s) => s.inputs || [])).filter((i) => !seen.has(i.measure) && seen.add(i.measure)),
          report: Array.from(new Set([].concat(...members.map((s) => s.report || [])))),
          license: members.map((s) => s.license).find(Boolean),
        };
      }
      if (!skin) {
        wrap.replaceChildren(h("span", { class: "error-text", textContent: "This skin isn't in the package." }));
        return;
      }
      const rows = (skin.inputs || []).map((inp) => {
        const suggestion = (inp.series || []).join(" + ") + (inp.scale && inp.scale !== 1 ? " (bytes/s)" : "");
        const cur = (w.inputs || {})[inp.measure];
        return h("div", { class: "skin-input" },
          h("span", { textContent: `${inp.measure} (${inp.type || "?"})`, title: inp.note || "" }),
          h("input", {
            value: cur || "", list: "metric-list",
            placeholder: suggestion || (inp.unsupported ? "not supported – pick a data point" : "– nothing –"),
            oninput: (e) => {
              const next = { ...(w.inputs || {}) };
              const v = e.target.value.trim();
              if (v) next[inp.measure] = v;
              else delete next[inp.measure];
              setKey(w, "inputs", Object.keys(next).length ? next : null);
              changed({ props: false });
            },
          }));
      });
      const report = (skin.report || []).map((r) => h("li", { textContent: r }));
      wrap.replaceChildren(...[
        rows.length ? h("div", { class: "multi" }, ...rows) : h("span", { class: "hint", textContent: "This skin needs no data (clock / static)." }),
        rows.length ? h("span", { class: "hint", textContent: "Leave a box empty to use the suggestion shown in grey." }) : null,
        report.length ? h("ul", { class: "notes" }, ...report) : null,
        skin.license || pkg.author ? h("span", { class: "hint", textContent: [pkg.author && "By " + pkg.author, skin.license && "License: " + skin.license].filter(Boolean).join(" · ") }) : null,
      ].filter(Boolean));
    }).catch((e) => wrap.replaceChildren(h("span", { class: "error-text", textContent: e.message })));
    return h("label", {}, f.label, wrap);
  }

  // A style field writes into w.style (dropped again when emptied). All
  // fields of one render share `target` - one {} each lost all but the
  // last change on a widget without a style yet (caught in Edge).
  function styleField(w, f, target) {
    return field(target, f, () => {
      if (Object.keys(target).length) w.style = target;
      else delete w.style;
    });
  }

  function field(w, f, afterSet) {
    const set = (v, rerender) => {
      setKey(w, f.key, v);
      if (afterSet) afterSet();
      changed({ props: !!rerender });
    };
    const val = w[f.key];
    switch (f.kind) {
      case "hint":
        return h("p", { class: "hint", textContent: f.label });
      case "skin":
        return skinField(w, f);
      case "skin-inputs":
        return skinInputsField(w, f);
      case "media":
        return mediaField(w, f, set);
      case "metric":
        return h("label", {}, f.label, h("input", { value: val || "", list: "metric-list", oninput: (e) => set(e.target.value.trim()) }));
      case "tz":
        return h("label", {}, f.label, h("input", { value: val || "", list: "tz-list", oninput: (e) => set(e.target.value.trim()) }));
      case "text":
        return h("label", {}, f.label, h("input", { value: val != null ? val : "", oninput: (e) => set(e.target.value) }));
      case "textarea":
        return h("label", {}, f.label, h("textarea", { rows: 3, value: val != null ? val : "", oninput: (e) => set(e.target.value) }));
      case "number":
        return h("label", {}, f.label, h("input", { type: "number", step: "any", value: val != null ? val : "", oninput: (e) => set(e.target.value === "" ? null : Number(e.target.value)) }));
      case "color":
        return h("label", {}, f.label, h("div", { class: "inline" },
          h("input", { type: "color", value: val || f.default || "#4cc9f0", oninput: (e) => set(e.target.value) }),
          h("button", { textContent: "default", onclick: () => set(null, true) })));
      case "select":
        return h("label", {}, f.label, h("select", { onchange: (e) => set(e.target.value, true) },
          ...f.options.map((o) => h("option", { value: o, textContent: (f.names && f.names[o]) || o, selected: (val || "") === o }))));
      case "bool": {
        const on = f.default ? val !== false : val === true;
        return h("label", { class: "check" },
          h("input", { type: "checkbox", checked: on, onchange: (e) => set(e.target.checked === f.default ? null : e.target.checked) }),
          f.label);
      }
      case "list":
        return h("label", {}, f.label, h("input", {
          value: (val || []).join(", "),
          onchange: (e) => set(e.target.value.split(",").map((x) => x.trim()).filter(Boolean)),
        }));
      case "ranges": {
        const chosen = val || [];
        return h("label", {}, f.label, h("div", { class: "chips" }, ...RANGES.map((r) => h("label", {},
          h("input", { type: "checkbox", checked: chosen.indexOf(r) >= 0, onchange: (e) => {
            const next = RANGES.filter((x) => (x === r ? e.target.checked : chosen.indexOf(x) >= 0));
            set(next, true);
          } }), r))));
      }
      case "metrics": {
        const list = (val || []).slice();
        const rows = list.map((m, i) => h("div", { class: "row" },
          h("input", { value: m, list: "metric-list", oninput: (e) => {
            list[i] = e.target.value.trim();
            set(list.filter(Boolean).length ? list.slice() : null);
          } }),
          h("button", { textContent: "✕", title: "Remove", onclick: () => {
            list.splice(i, 1);
            set(list, true);
          } })));
        return h("label", {}, f.label, h("div", { class: "multi" }, ...rows,
          h("button", { textContent: "+ series", onclick: () => set(list.concat([""]), true) })));
      }
      default:
        return h("span", {});
    }
  }

  // ------------------------------------------------------------ boot

  window.addEventListener("beforeunload", (e) => {
    if (dirty()) e.preventDefault();
  });

  (async function init() {
    await RD.initPage("screens");
    RD.subTabs(["screens", "editor"], (tab) => {
      if (tab === "editor") requestAnimationFrame(fitCanvas); // the canvas can't size itself while hidden
    });
    try {
      const settings = await api("GET", "/api/settings");
      $("#rotate-seconds").value = settings.rotate_seconds;
      defaultSeconds = settings.rotate_seconds;
      await loadDisplay();
      await Promise.all([loadPresets(), loadMetrics(), loadBackgrounds(), loadSkins()]);
      await loadScreens();
      // ?screen=<id> opens that screen (the URL follows the selection).
      const wanted = new URLSearchParams(location.search).get("screen");
      const first = screens.find((s) => s.id === wanted) || screens[0];
      if (first) selectScreen(first.id);
    } catch (e) {
      status($("#side-status"), "Could not reach the API: " + e.message, "error");
    }
    // New devices/containers appear in the metric picker without a reload.
    setInterval(loadMetrics, 60000);
  })();
})();
