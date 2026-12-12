/*
 * /login/ - log in, or create the first admin account with the setup code
 * shown on the panel. After success, go back to ?next= (only local paths).
 */
(function () {
  "use strict";

  const { $, api, status } = window.RD;
  const out = $("#login-status");

  function nextUrl() {
    const next = new URLSearchParams(location.search).get("next") || "";
    // Only same-site paths - never redirect to another host.
    return /^\/(?!\/)/.test(next) ? next : "/admin/screens/";
  }

  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    status(out, "Checking…");
    try {
      await api("POST", "/api/auth/login", { username: $("#login-user").value.trim(), password: $("#login-pass").value });
      location.href = nextUrl();
    } catch (err) {
      $("#login-pass").value = "";
      status(out, err.message, "error");
    }
  });

  $("#setup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if ($("#setup-pass").value !== $("#setup-pass2").value) {
      status(out, "The two passwords don't match.", "error");
      return;
    }
    status(out, "Creating…");
    try {
      await api("POST", "/api/auth/setup", {
        setup_code: $("#setup-code").value.trim(),
        username: $("#setup-user").value.trim(),
        password: $("#setup-pass").value,
      });
      location.href = nextUrl();
    } catch (err) {
      status(out, err.message, "error");
    }
  });

  (async function init() {
    try {
      const st = await api("GET", "/api/auth/status");
      if (st.authenticated) {
        location.href = nextUrl();
        return;
      }
      $(st.setup_required ? "#setup-form" : "#login-form").hidden = false;
      (st.setup_required ? $("#setup-code") : $("#login-user")).focus();
    } catch (err) {
      status(out, "Can't reach the dashboard: " + err.message, "error");
    }
  })();
})();
