// World Clock - example custom-HTML screen (see index.html).
// Edit the cities here; names of time zones: https://en.wikipedia.org/wiki/List_of_tz_database_time_zones
const CITIES = [
  { name: "New York", tz: "America/New_York" },
  { name: "London", tz: "Europe/London" },
  { name: "Tokyo", tz: "Asia/Tokyo" },
  { name: "Sydney", tz: "Australia/Sydney" },
];

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");

// ------------------------------------------------------------ analog dial

const SVGNS = "http://www.w3.org/2000/svg";
for (let i = 0; i < 60; i++) {
  const big = i % 5 === 0;
  const a = (i / 60) * Math.PI * 2;
  const r1 = big ? 74 : 79;
  const line = document.createElementNS(SVGNS, "line");
  line.setAttribute("x1", 100 + r1 * Math.sin(a));
  line.setAttribute("y1", 100 - r1 * Math.cos(a));
  line.setAttribute("x2", 100 + 84 * Math.sin(a));
  line.setAttribute("y2", 100 - 84 * Math.cos(a));
  if (big) line.setAttribute("class", "big");
  $("ticks").appendChild(line);
}
const RING = 2 * Math.PI * 93;
$("secring").setAttribute("stroke-dasharray", RING);

// ------------------------------------------------------------ stars

for (let i = 0; i < 36; i++) {
  const s = document.createElement("div");
  s.className = "star";
  s.style.left = Math.random() * 100 + "%";
  s.style.top = Math.random() * 100 + "%";
  s.style.animationDelay = -Math.random() * 4 + "s";
  s.style.animationDuration = 3 + Math.random() * 4 + "s";
  $("stars").appendChild(s);
}

// ------------------------------------------------------------ cities

const SUN = '<svg class="icon sun" viewBox="0 0 40 40"><g stroke="#ffe066" stroke-width="3" stroke-linecap="round">' +
  [0, 45, 90, 135, 180, 225, 270, 315].map((d) => `<line x1="20" y1="3" x2="20" y2="8" transform="rotate(${d} 20 20)"/>`).join("") +
  '</g><circle cx="20" cy="20" r="8" fill="#ffd43b"/></svg>';
const MOON = '<svg class="icon moon" viewBox="0 0 40 40"><path d="M26 6a14 14 0 1 0 8 25A12 12 0 0 1 26 6z" fill="#e8ecff"/>' +
  '<circle cx="15" cy="17" r="1.6" fill="#c5cdef"/><circle cx="20" cy="27" r="1.1" fill="#c5cdef"/></svg>';

function sky(hour) {
  if (hour >= 6 && hour < 8) return "dawn";
  if (hour >= 8 && hour < 18) return "day";
  if (hour >= 18 && hour < 20) return "dusk";
  return "night";
}

// Hours and minutes of `date` in a time zone, plus how far it is from here.
function zoneParts(date, tz) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" });
  const parts = Object.fromEntries(f.formatToParts(date).map((p) => [p.type, p.value]));
  const local = new Date(date.toLocaleString("en-US", { timeZone: tz }));
  const here = new Date(date.toLocaleString("en-US"));
  return { hh: parts.hour, mm: parts.minute, day: parts.weekday, hour: Number(parts.hour), diffH: Math.round((local - here) / 3600000) };
}

const cityEls = CITIES.map((c) => {
  const el = document.createElement("div");
  el.className = "city";
  el.innerHTML = '<div class="name"></div><div class="t"></div><div class="meta"></div><div class="ic"></div>';
  el.querySelector(".name").textContent = c.name;
  $("cities").appendChild(el);
  return el;
});

function drawCities(now) {
  const today = now.toLocaleDateString("en-GB", { weekday: "short" });
  CITIES.forEach((c, i) => {
    const p = zoneParts(now, c.tz);
    const el = cityEls[i];
    const kind = sky(p.hour);
    if (!el.classList.contains(kind)) {
      el.classList.remove("night", "dawn", "day", "dusk");
      el.classList.add(kind);
      el.querySelector(".ic").innerHTML = kind === "night" ? MOON : SUN;
    }
    el.querySelector(".t").textContent = `${p.hh}:${p.mm}`;
    const diff = p.diffH === 0 ? "same time" : (p.diffH > 0 ? "+" : "") + p.diffH + "h";
    el.querySelector(".meta").textContent = diff + (p.day !== today ? " · " + p.day : "");
  });
}

// ------------------------------------------------------------ digital + day

let lastMinute = -1;
function tick() {
  const now = new Date();
  const m = now.getMinutes();
  $("hm").textContent = `${pad(now.getHours())}:${pad(m)}`;
  const sec = $("sec");
  sec.textContent = pad(now.getSeconds());
  sec.classList.remove("flip");
  void sec.offsetWidth;
  sec.classList.add("flip");
  if (m !== lastMinute) {
    const hm = $("hm");
    hm.classList.remove("tick");
    void hm.offsetWidth;
    hm.classList.add("tick");
    hm.style.backgroundPosition = (m % 3) * 50 + "% 0"; // colours move on a step per minute
    lastMinute = m;
  }
  $("date").textContent = now.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });

  const secs = now.getHours() * 3600 + m * 60 + now.getSeconds();
  const pct = (secs / 86400) * 100;
  $("dayfill").style.width = pct + "%";
  $("daypct").textContent = Math.round(pct) + "%";
  const start = new Date(now.getFullYear(), 0, 1);
  const week = Math.ceil(((now - start) / 86400000 + start.getDay() + 1) / 7);
  $("weekinfo").textContent = "week " + week;

  // Hands and ring step once a second - nothing animates in between (a Pi 2
  // repaints the whole dial for every animated frame).
  $("hour").style.transform = `rotate(${(now.getHours() % 12) * 30 + m * 0.5}deg)`;
  $("minute").style.transform = `rotate(${m * 6 + now.getSeconds() * 0.1}deg)`;
  $("second").style.transform = `rotate(${now.getSeconds() * 6}deg)`;
  $("secring").style.strokeDashoffset = RING * (1 - now.getSeconds() / 60);

  drawCities(now);
}

// ------------------------------------------------------------ hub heartbeat
// Same-origin page, so it can read the hub's live values like the widgets
// do. If the API isn't there (e.g. opened as a file), the pill stays hidden.

const ecg = $("ecg");
const ctx = ecg.getContext("2d");
const trace = new Array(90).fill(17);
let cpu = 0;
let phase = 0;

function drawEcg() {
  // A heartbeat whose height follows the hub's CPU load.
  phase = (phase + 1) % 30;
  const amp = 4 + (cpu / 100) * 13;
  const y = phase === 10 ? 17 - amp : phase === 11 ? 17 + amp * 0.6 : phase === 12 ? 17 - amp * 0.3 : 17;
  trace.push(y);
  trace.shift();
  ctx.clearRect(0, 0, ecg.width, ecg.height);
  const g = ctx.createLinearGradient(0, 0, ecg.width, 0);
  g.addColorStop(0, "rgba(0,229,255,0)");
  g.addColorStop(1, "#ff2fd0");
  ctx.strokeStyle = g;
  ctx.lineWidth = 2;
  ctx.beginPath();
  trace.forEach((v, i) => (i ? ctx.lineTo(i * 2, v) : ctx.moveTo(0, v)));
  ctx.stroke();
}

try {
  const live = new EventSource("/api/metrics/live?series=local.cpu&series=local.temp");
  live.onmessage = (e) => {
    const v = JSON.parse(e.data);
    if (v["local.cpu"] == null) return;
    cpu = v["local.cpu"];
    $("pulse").hidden = false;
    $("pulsetext").textContent = `hub CPU ${Math.round(cpu)}%` + (v["local.temp"] != null ? ` · ${v["local.temp"].toFixed(1)}°C` : "");
  };
  setInterval(drawEcg, 66);
} catch (e) {
  /* no API - just the clock */
}

// ------------------------------------------------------------ go

tick();
setTimeout(() => {
  tick();
  setInterval(tick, 1000);
}, 1000 - new Date().getMilliseconds());
