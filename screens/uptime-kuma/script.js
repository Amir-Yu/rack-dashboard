// Uptime Kuma screen: one row per monitor, problems first. Only reads data
// points (m.<monitor>.status/.ping/.uptime/.cert_days) - see docs/SCREEN-API.md.
const $ = (id) => document.getElementById(id);
const KEY = /^([^.]+)\.m\.([^.]+)\.(status|ping|uptime|cert_days)$/;
const WORD = { 1: "UP", 0: "DOWN", 2: "PENDING", 3: "MAINT." };
const ORDER = { 0: 0, 2: 1, 3: 2, 1: 3 };            // down, pending, maintenance, up
let mons = [];                                        // [{key, name, src, id}]
let values = {};
let rows = new Map();


async function discover() {
  const pts = await RackDash.points();
  const found = [];
  for (const p of pts) {
    const m = KEY.exec(p.key);
    if (m && m[3] === "status") found.push({ src: m[1], id: m[2], name: p.label || m[2] });
  }
  mons = found;
  $("empty").hidden = found.length > 0;
  $("list").hidden = found.length === 0;
  document.body.classList.toggle("dense", found.length > 12);
  rows = new Map();
  $("list").textContent = "";
  for (const m of mons) {
    const el = document.createElement("div");
    el.className = "mon";
    el.innerHTML = '<span class="dot"></span><span class="name"></span><span class="meta"><b></b><span></span></span>';
    el.querySelector(".name").textContent = m.name;
    rows.set(m, { el, state: el.querySelector("b"), extra: el.querySelector(".meta span") });
  }
  RackDash.get(mons.flatMap(keys)).then(update).catch(() => {});
}

const keys = (m) => ["status", "ping", "uptime", "cert_days"].map((k) => `${m.src}.m.${m.id}.${k}`);
const val = (m, k) => values[`${m.src}.m.${m.id}.${k}`];

function update(v) {
  Object.assign(values, v);
  const counts = { 0: 0, 1: 0, 2: 0, 3: 0 };
  const sorted = mons.filter((m) => val(m, "status") != null);
  sorted.sort((a, b) => ORDER[val(a, "status")] - ORDER[val(b, "status")] || a.name.localeCompare(b.name));
  for (const m of sorted) {
    const st = Number(val(m, "status"));
    counts[st]++;
    const r = rows.get(m);
    r.el.className = "mon s" + st;
    r.state.textContent = WORD[st] || "?";
    const ping = val(m, "ping"), up = val(m, "uptime");
    r.extra.textContent = st === 0 ? "" : ping != null ? `${Math.round(ping)} ms` : up != null ? `${up}% 24 h` : "";
  }
  const list = $("list");
  sorted.forEach((m, i) => { const el = rows.get(m).el; if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null); });
  const badge = $("badge");
  const bad = counts[0], wait = counts[2];
  badge.className = "badge " + (bad ? "bad" : wait ? "wait" : "ok");
  badge.textContent = bad ? `${bad} DOWN` : wait ? `${wait} PENDING` : "ALL UP";
  $("summary").textContent = `${counts[1]} of ${sorted.length} monitors up` + (counts[3] ? ` · ${counts[3]} in maintenance` : "");
}

function tick() {
  $("clock").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

tick(); setInterval(tick, 10000);
(async function start() {
  try { await discover(); } catch (e) { $("empty").hidden = false; return; }
  if (!mons.length) setTimeout(start, 15000);          // source not created yet / first poll pending
  else RackDash.subscribe(mons.flatMap(keys), update);
})();
