/*
 * /admin/system/ - hardware profiles, display (rotation, size, brightness), touch, services
 * (restart kiosk / API) and the admin account.
 */
(function () {
  "use strict";

  const { $, h, api, status, armOrRun, fmtUptime } = window.RD;

  // ------------------------------------------------------------ sub-tabs
  // In the URL hash, so a tab can be linked to and survives a reload.

  RD.subTabs(["screen", "touch", "device", "account"]);

  // ------------------------------------------------------------ display

  let display = null;

  async function loadDisplay() {
    display = await api("GET", "/api/display");
    const p = display.panel || {};
    $("#display-info").textContent =
      `Panel ${p.width}×${p.height}` + (p.name ? ` (${p.name})` : "") + ` from ${p.source}` +
      ` → dashboard ${display.width}×${display.height}, ${display.orientation}`;
    renderBrightness(display.brightness);
  }

  $("#display-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const wv = $("#display-width").value;
    const hv = $("#display-height").value;
    if (!!wv !== !!hv) {
      status($("#display-status"), "Enter both width and height, or leave both empty for auto.", "error");
      return;
    }
    const rot = $("#display-rotation").value;
    try {
      await api("PATCH", "/api/settings", {
        display_rotation: rot === "" ? null : Number(rot),
        display_width: wv ? Number(wv) : null,
        display_height: hv ? Number(hv) : null,
      });
      await loadDisplay();
      status($("#display-status"), "Saved – the panel follows within a few seconds.");
    } catch (err) {
      status($("#display-status"), err.message, "error");
    }
  });

  // ------------------------------------------------------------ hardware profiles
  // profiles/{displays,boards}/*.json - see docs/DESIGN-platform.md §11a.

  function profileOptions(sel, list, pin, active) {
    sel.replaceChildren(
      h("option", { value: "auto", textContent: `automatic (now: ${active.name})`, selected: pin === "auto" }),
      ...list.map((p) => h("option", { value: p.id, selected: pin === p.id,
        textContent: p.name + (p.verified || p.id === "generic" ? "" : " – not tested") })));
  }

  function profileInfo(p, infoEl, notesEl) {
    infoEl.textContent = `${p.name}: ${p.reason}.` + (p.verified ? ` Tested ${p.verified}.` : p.unverified_note ? ` ${p.unverified_note}` : "");
    notesEl.replaceChildren(...(p.notes || []).map((n) => h("li", { textContent: n })));
  }

  async function loadProfiles() {
    const o = await api("GET", "/api/display/profiles");
    profileOptions($("#hw-display"), o.available.displays, o.pins.display, o.display);
    profileOptions($("#hw-board"), o.available.boards, o.pins.board, o.board);
    profileInfo(o.display, $("#hw-display-info"), $("#hw-display-notes"));
    profileInfo(o.board, $("#hw-board-info"), $("#hw-board-notes"));
    const rot = (o.display.display || {}).default_rotation || 0;
    $("#rotation-default").textContent = `screen's default (${rot}°)`;
    const n = o.boot_notice;
    $("#boot-notice").hidden = !n;
    if (n) $("#boot-notice-text").textContent = `${n.what}: ${n.why}. ${n.action}`;
  }

  async function pinProfile(key, value, out) {
    try {
      await api("PATCH", "/api/settings", { [key]: value });
      await loadProfiles();
      await loadDisplay();
      status(out, "Saved – the panel follows within a few seconds.");
    } catch (err) {
      status(out, err.message, "error");
    }
  }
  $("#hw-display").addEventListener("change", (e) => pinProfile("display_profile", e.target.value, $("#hw-display-status")));
  $("#hw-board").addEventListener("change", (e) => pinProfile("board_profile", e.target.value, $("#hw-board-status")));
  $("#boot-notice-reboot").addEventListener("click", (e) => armOrRun(e.target, "Restart the device?", () => power("reboot")));

  // ------------------------------------------------------------ brightness
  // Applied live while the slider moves.

  function renderBrightness(b) {
    if (!b) return;
    $("#brightness-value").textContent = b.level + "%";
    const info = b.method === "hardware"
      ? "Using the panel's backlight (DDC/CI)."
      : "Software dimming – the backlight stays at full." +
        (b.mode !== "software" && b.hardware_error ? ` Hardware not available: ${b.hardware_error}.` : "");
    status($("#brightness-info"), info + (b.mode === "hardware" && b.method !== "hardware" ? " Falling back to software." : ""));
  }

  let brightnessTimer = null;
  async function saveBrightness(body) {
    try {
      await api("PATCH", "/api/settings", body);
      display = await api("GET", "/api/display");
      renderBrightness(display.brightness);
    } catch (err) {
      status($("#brightness-info"), err.message, "error");
    }
  }
  $("#display-brightness").addEventListener("input", (e) => {
    $("#brightness-value").textContent = e.target.value + "%";
    clearTimeout(brightnessTimer);
    brightnessTimer = setTimeout(() => saveBrightness({ display_brightness: Number(e.target.value) }), 300);
  });
  $("#brightness-mode").addEventListener("change", (e) => saveBrightness({ display_brightness_mode: e.target.value }));

  // ------------------------------------------------------------ services

  async function loadServices() {
    let services;
    try {
      services = await api("GET", "/api/system/services");
    } catch (e) {
      return; // API briefly down (e.g. restarting) - keep the last view
    }
    $("#service-list").replaceChildren(...services.map((s) => {
      const btn = h("button", { textContent: "Restart", disabled: !s.available,
        title: s.available ? `systemctl restart ${s.unit}` : "Only available on the device" });
      btn.addEventListener("click", () => armOrRun(btn, "Restart?", () => restartService(s)));
      const state = !s.available ? "n/a" :
        s.active === "active" ? `up ${fmtUptime(s.uptime_s)}` + (s.restarts ? ` · ${s.restarts} auto-restarts` : "") :
        `${s.active} (${s.sub_state})`;
      return h("li", {},
        h("span", { class: "dot " + (s.active || "") }),
        h("span", { class: "svc-name", textContent: s.label }),
        h("span", { class: "svc-state", textContent: state }),
        btn);
    }));
  }

  async function restartService(s) {
    const out = $("#system-status");
    try {
      await api("POST", `/api/system/services/${s.name}/restart`);
    } catch (e) {
      status(out, `${s.label}: ${e.message}`, "error");
      return;
    }
    if (s.name !== "api") {
      status(out, `${s.label} is restarting – the panel goes dark for a few seconds.`);
      setTimeout(loadServices, 4000);
      return;
    }
    // The API restarts itself: wait until it answers again, then refresh.
    // The kiosk unit Requires= the API, so systemd restarts the screen too.
    status(out, "API server is restarting (the screen restarts with it)…");
    const started = Date.now();
    await new Promise((r) => setTimeout(r, 3000));
    while (Date.now() - started < 90000) {
      try {
        const res = await fetch("/api/health/live", { cache: "no-store" });
        if (res.ok) {
          status(out, `API server is back (${Math.round((Date.now() - started) / 1000)} s).`);
          loadServices();
          return;
        }
      } catch (e) { /* still down */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
    status(out, "API server hasn't come back after 90 s – check `journalctl -u api-server` on the device.", "error");
  }

  // ------------------------------------------------------------ touch
  // Screen-level gestures + hot zones (docs/DESIGN-platform.md §11).

  const { SCREEN_ACTIONS, TOUCH_EVENTS } = window.RD_WIDGETS;
  const ANCHORS = { "top-left": "Top-left corner", "top-right": "Top-right corner", "bottom-left": "Bottom-left corner",
    "bottom-right": "Bottom-right corner", left: "Left edge", right: "Right edge", top: "Top edge", bottom: "Bottom edge" };
  let touch = null;
  let screenList = [];

  function actionSelect(value, onchange) {
    const opt = (v, t) => h("option", { value: v, textContent: t, selected: v === (value || "") });
    return h("select", { onchange: (e) => onchange(e.target.value) },
      opt("", "— nothing —"),
      ...Object.entries(SCREEN_ACTIONS).map(([k, v]) => opt(k, v)),
      screenList.length ? h("optgroup", { label: "Go to view" }, ...screenList.map((s) => opt("view.goto:" + s.id, s.name))) : null);
  }

  function renderTouch() {
    $("#t-long").value = touch.long_press_ms;
    $("#t-dim").value = touch.dim_level;
    $("#t-gestures").replaceChildren(...["tap", "long_press", "swipe_left", "swipe_right", "swipe_up", "swipe_down", "two_finger_tap"].map((ev) =>
      h("label", {}, h("span", { textContent: TOUCH_EVENTS[ev] }), actionSelect(touch.gestures[ev], (v) => {
        if (v) touch.gestures[ev] = v;
        else delete touch.gestures[ev];
      }))));
    $("#t-zones").replaceChildren(...touch.zones.map((z, i) => h("tr", {},
      h("td", {}, h("select", { onchange: (e) => (z.anchor = e.target.value) },
        ...Object.entries(ANCHORS).map(([k, v]) => h("option", { value: k, textContent: v, selected: k === z.anchor })))),
      h("td", {}, h("input", { type: "number", min: 3, max: 50, value: z.w_pct, class: "narrow", onchange: (e) => (z.w_pct = Number(e.target.value)) })),
      h("td", {}, h("input", { type: "number", min: 3, max: 100, value: z.h_pct, class: "narrow", onchange: (e) => (z.h_pct = Number(e.target.value)) })),
      ...["tap", "long_press"].map((ev) => h("td", {}, actionSelect(z.actions[ev], (v) => {
        if (v) z.actions[ev] = v;
        else delete z.actions[ev];
      }))),
      h("td", {}, h("button", { type: "button", class: "danger", textContent: "✕", onclick: () => {
        touch.zones.splice(i, 1);
        renderTouch();
      } })),
    )));
  }

  async function saveTouch(body, msg) {
    try {
      const s = await api("PATCH", "/api/settings", { touch: body });
      touch = s.touch;
      renderTouch();
      status($("#t-status"), msg + " The panel picks it up within 30 s.");
    } catch (err) {
      status($("#t-status"), err.message, "error");
    }
  }

  $("#t-add-zone").addEventListener("click", () => {
    touch.zones.push({ anchor: "top-left", w_pct: 12, h_pct: 30, actions: {} });
    renderTouch();
  });
  $("#t-save").addEventListener("click", () => saveTouch({
    ...touch, long_press_ms: Number($("#t-long").value), dim_level: Number($("#t-dim").value),
  }, "Saved."));
  $("#t-reset").addEventListener("click", (e) => armOrRun(e.target, "Reset touch to defaults?", () => saveTouch(null, "Back to the defaults.")));

  // ------------------------------------------------------------ device power

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function alive() {
    try {
      return (await fetch("/api/health/live", { cache: "no-store" })).ok;
    } catch (e) {
      return false;
    }
  }

  async function power(action) {
    const out = $("#power-status");
    try {
      await api("POST", `/api/system/power/${action}?confirm=true`);
    } catch (err) {
      status(out, err.message, "error");
      return;
    }
    $("#btn-reboot").disabled = $("#btn-shutdown").disabled = true;
    status(out, action === "shutdown" ? "Shutting down…" : "Restarting…");
    // Wait until it stops answering (it saves its data first).
    const t0 = Date.now();
    while (Date.now() - t0 < 60000 && (await alive())) await sleep(2000);
    if (action === "shutdown") {
      status(out, "The device is shutting down. When its green light has stopped blinking (about 10–20 s) it's " +
        "safe to unplug. To start it again, unplug the power and plug it back in.");
      return;
    }
    status(out, "Restarting – waiting for it to come back (1–3 minutes on a Pi 2)…");
    const t1 = Date.now();
    while (Date.now() - t1 < 300000) {
      await sleep(5000);
      if (await alive()) {
        status(out, `Back after ${Math.round((Date.now() - t0) / 1000)} s.`);
        $("#btn-reboot").disabled = $("#btn-shutdown").disabled = false;
        loadServices();
        return;
      }
    }
    status(out, "It hasn't come back after 5 minutes – check the device's power and screen.", "error");
  }

  $("#btn-reboot").addEventListener("click", (e) => armOrRun(e.target, "Restart the device?", () => power("reboot")));
  $("#btn-shutdown").addEventListener("click", (e) => armOrRun(e.target, "Really shut down? (unplug + replug to start)", () => power("shutdown")));

  async function loadPower() {
    try {
      const p = await api("GET", "/api/system/power");
      $("#btn-reboot").disabled = !p.reboot.available;
      $("#btn-shutdown").disabled = !p.shutdown.available;
      if (!p.shutdown.available) status($("#power-status"), p.shutdown.reason, "error");
    } catch (e) { /* keep enabled; the POST will explain */ }
  }

  // ------------------------------------------------------------ account

  $("#password-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const out = $("#password-status");
    if ($("#pw-new").value !== $("#pw-new2").value) {
      status(out, "The two new passwords don't match.", "error");
      return;
    }
    try {
      const r = await api("POST", "/api/auth/password", {
        current_password: $("#pw-current").value,
        new_password: $("#pw-new").value,
      });
      e.target.reset();
      status(out, "Password changed – " + r.note + ".");
    } catch (err) {
      status(out, err.message, "error");
    }
  });

  // ------------------------------------------------------------ boot

  (async function init() {
    const st = await RD.initPage("system");
    $("#account-info").textContent = st.authenticated
      ? `Logged in as ${st.username}.`
      : st.local ? "Opened on the device itself – no login needed here." : "";
    $("#password-form").hidden = !st.authenticated;
    try {
      const settings = await api("GET", "/api/settings");
      $("#display-rotation").value = settings.display_rotation == null ? "" : String(settings.display_rotation);
      $("#display-width").value = settings.display_width || "";
      $("#display-height").value = settings.display_height || "";
      $("#display-brightness").value = settings.display_brightness;
      $("#brightness-mode").value = settings.display_brightness_mode;
      touch = settings.touch;
      screenList = await api("GET", "/api/screens");
      renderTouch();
      await loadDisplay();
      await loadProfiles();
    } catch (e) {
      status($("#display-status"), "Could not reach the API: " + e.message, "error");
    }
    loadServices();
    loadPower();
    setInterval(loadServices, 15000);
  })();
})();
