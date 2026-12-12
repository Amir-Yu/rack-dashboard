/*
 * Shared by every admin page (/admin/screens/, /data/, /widgets/,
 * /system/) and the login page: DOM helper, API wrapper, top navigation.
 * Exposed as window.RD.
 *
 * api() always sends `X-Requested-With: rackdash` - the server refuses
 * writes without it (CSRF guard, see api/main.py AuthGate) - and sends
 * the browser back to /login/ when the session has expired.
 */
(function () {
  "use strict";

  const $ = (sel, root) => (root || document).querySelector(sel);

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v == null || v === false) return;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k in el && k !== "list") el[k] = v;
      else el.setAttribute(k, v === true ? "" : v);
    });
    children.flat().forEach((c) => {
      if (c != null) el.append(c);
    });
    return el;
  }

  function toLogin() {
    location.href = "/login/?next=" + encodeURIComponent(location.pathname + location.search);
  }

  async function api(method, url, body, isForm) {
    const opts = { method, headers: { "X-Requested-With": "rackdash" } };
    if (body !== undefined) {
      if (isForm) opts.body = body;
      else {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
    }
    const res = await fetch(url, opts);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (e) {
      data = { detail: text.slice(0, 200) };
    }
    if (res.status === 401 && !url.startsWith("/api/auth/")) {
      toLogin();
      throw new Error("login required");
    }
    if (!res.ok) {
      let detail = data && data.detail;
      if (Array.isArray(detail)) detail = detail.map((d) => d.msg).join("; ");
      throw new Error(detail || res.status + " " + res.statusText);
    }
    return data;
  }

  function status(el, msg, cls) {
    if (!el) return;
    el.textContent = msg || "";
    el.className = "status" + (cls ? " " + cls : "");
  }

  // Destructive buttons take two clicks: the first arms them for 4 s.
  function armOrRun(btn, armedText, run) {
    if (btn.classList.contains("armed")) {
      btn.classList.remove("armed");
      run();
      return;
    }
    const original = btn.textContent;
    btn.classList.add("armed");
    btn.textContent = armedText;
    setTimeout(() => {
      btn.classList.remove("armed");
      btn.textContent = original;
    }, 4000);
  }

  function fmtUptime(s) {
    if (s == null) return "";
    if (s < 60) return s + " s";
    if (s < 3600) return Math.floor(s / 60) + " min";
    if (s < 86400) return Math.floor(s / 3600) + " h " + Math.floor((s % 3600) / 60) + " min";
    return Math.floor(s / 86400) + " d " + Math.floor((s % 86400) / 3600) + " h";
  }

  const SECTIONS = [
    ["screens", "Screens", "Design what the panel shows"],
    ["data", "Data", "Data sources and live values"],
    ["widgets", "Widgets", "Every widget type and its options"],
    ["system", "System", "Display, services, account"],
  ];

  // Renders the shared top bar into <header id="topbar"> and returns the
  // login status ({authenticated, username, local, ...}).
  async function initPage(active) {
    const bar = $("#topbar");
    const nav = h("nav", { class: "sections" }, ...SECTIONS.map(([id, label, title]) =>
      h("a", { href: `/admin/${id}/`, class: id === active ? "active" : "", title, textContent: label })));
    const who = h("div", { class: "who" });
    bar.replaceChildren(h("a", { class: "brand", href: "/admin/screens/", textContent: "Rack Dashboard" }), nav, who);
    let st = { authenticated: false, local: false };
    try {
      st = await api("GET", "/api/auth/status");
    } catch (e) { /* offline - keep the page usable */ }
    if (st.authenticated) {
      who.append(
        h("span", { class: "muted", textContent: st.username }),
        h("button", { type: "button", textContent: "Log out", onclick: async () => {
          await api("POST", "/api/auth/logout");
          location.href = "/login/";
        } }),
      );
    } else if (st.local) {
      who.append(h("span", { class: "muted", title: "Opened on the device itself - no login needed", textContent: "local" }));
    }
    return st;
  }

  // In-page tabs (System, Widgets): <nav id="subtabs"> links with
  // data-tab, panels with data-panel. The tab lives in the URL hash
  // (#name or #name/detail) so it can be linked and survives a reload.
  // onShow(tab, detail) runs after every switch.
  function subTabs(tabs, onShow) {
    const show = () => {
      const [first, ...rest] = location.hash.slice(1).split("/");
      const tab = tabs.includes(first) ? first : tabs[0];
      document.querySelectorAll("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== tab));
      document.querySelectorAll("#subtabs a").forEach((a) => a.classList.toggle("active", a.dataset.tab === tab));
      if (onShow) onShow(tab, decodeURIComponent(rest.join("/")));
    };
    window.addEventListener("hashchange", show);
    show();
  }

  window.RD = { $, h, api, status, armOrRun, fmtUptime, initPage, toLogin, subTabs };
})();
