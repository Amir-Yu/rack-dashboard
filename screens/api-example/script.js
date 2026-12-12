// API Example - every part of the screen API, see docs/SCREEN-API.md.
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ events log
function log(text) {
  const li = document.createElement("li");
  li.textContent = new Date().toLocaleTimeString() + "  " + text;
  $("log").prepend(li);
  while ($("log").children.length > 9) $("log").lastChild.remove();
}
["show", "leaving", "hide", "pause", "resume", "dim", "off", "wake"].forEach((name) =>
  RackDash.on(name, (d) => log(name + (Object.keys(d).length ? " " + JSON.stringify(d) : ""))));

// ------------------------------------------------------------ 1. panel control
$("prev").onclick = () => RackDash.prev() || log("prev: only on the panel");
$("next").onclick = () => RackDash.next() || log("next: only on the panel");
$("pause").onclick = () => {
  const ok = RackDash.paused ? RackDash.resume() : RackDash.pause();
  if (!ok) log("pause: only on the panel");
};
RackDash.on("pause", () => ($("pause").textContent = "resume"));
RackDash.on("resume", () => ($("pause").textContent = "pause"));
$("hold").onclick = () => log(RackDash.hold(60) ? "held for 60 s" : "hold: only on the panel");
let dimmed = false;
$("dim").onclick = () => { dimmed = !dimmed; RackDash.dim(dimmed) || log("dim: only on the panel"); };
$("blank").onclick = () => RackDash.screenOff() || log("screen off: only on the panel");

RackDash.on("show", () => {
  const s = RackDash.screen();
  const d = RackDash.display();
  $("where").textContent = RackDash.onPanel
    ? `On the panel: "${s.name}", ${d.width}×${d.height}, rotation ${d.rotation}°, ${RackDash.screens().length} screens`
    : `Not on the panel (preview/browser): ${d.width}×${d.height}. Panel buttons do nothing here.`;
});

// ------------------------------------------------------------ 2. touch: draw + slider
const pad = $("pad");
const ctx = pad.getContext("2d");
let hue = 190;
function sizePad() {
  pad.width = pad.clientWidth;
  pad.height = pad.clientHeight;
}
sizePad();
window.addEventListener("resize", sizePad);
const strokes = new Map(); // pointerId -> last point (several fingers draw at once)
pad.addEventListener("pointerdown", (e) => {
  pad.setPointerCapture(e.pointerId);
  strokes.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
});
pad.addEventListener("pointermove", (e) => {
  const last = strokes.get(e.pointerId);
  if (!last) return;
  ctx.strokeStyle = `hsl(${hue}, 100%, 60%)`;
  ctx.lineWidth = 6;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(last.x, last.y);
  ctx.lineTo(e.offsetX, e.offsetY);
  ctx.stroke();
  strokes.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
});
["pointerup", "pointercancel"].forEach((t) => pad.addEventListener(t, (e) => strokes.delete(e.pointerId)));
// Drawings fade slowly - a cheap trail effect.
setInterval(() => {
  ctx.fillStyle = "rgba(7, 10, 24, 0.06)";
  ctx.fillRect(0, 0, pad.width, pad.height);
}, 100);

const slider = $("slider");
function setHue(e) {
  const r = slider.getBoundingClientRect();
  const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  $("knob").style.left = f * 100 + "%";
  hue = Math.round(f * 360);
}
slider.addEventListener("pointerdown", (e) => { slider.setPointerCapture(e.pointerId); setHue(e); });
slider.addEventListener("pointermove", (e) => { if (e.buttons || e.pointerType === "touch") setHue(e); });

// ------------------------------------------------------------ 3. data
const KEYS = { "local.cpu": "v-cpu", "local.temp": "v-temp", "local.mem": "v-mem", "local.net_down": "v-net" };
const UNITS = { "local.cpu": "%", "local.temp": "°C", "local.mem": "%", "local.net_down": "bps" };
RackDash.subscribe(Object.keys(KEYS), (v) => {
  Object.entries(KEYS).forEach(([k, id]) => ($(id).textContent = RackDash.format(v[k], UNITS[k])));
});

const spark = $("spark");
function drawHistory() {
  spark.width = spark.clientWidth;
  spark.height = spark.clientHeight;
  RackDash.history(["local.cpu"], "15m", spark.width).then((d) => {
    const ys = d.series["local.cpu"].filter((v) => v != null);
    if (!ys.length) return;
    const c = spark.getContext("2d");
    const max = Math.max(10, ...ys);
    const g = c.createLinearGradient(0, 0, spark.width, 0);
    g.addColorStop(0, "#4cc9f0");
    g.addColorStop(1, "#f72585");
    c.strokeStyle = g;
    c.lineWidth = 2;
    c.beginPath();
    ys.forEach((y, i) => {
      const x = (i / (ys.length - 1 || 1)) * spark.width;
      const yy = spark.height - (y / max) * (spark.height - 4) - 2;
      i ? c.lineTo(x, yy) : c.moveTo(x, yy);
    });
    c.stroke();
  }).catch(() => {});
}
drawHistory();
setInterval(drawHistory, 15000);

RackDash.points().then((list) => {
  $("points").textContent = `${list.length} data points available, e.g. ` + list.slice(0, 3).map((p) => p.key).join(", ");
}).catch(() => ($("points").textContent = "data points: API not reachable"));

// ------------------------------------------------------------ 4. globals
RackDash.globals().then((g) => {
  const names = Object.keys(g);
  $("globals").textContent = names.length
    ? "Global values: " + names.map((n) => `${n} = ${g[n]}`).join(", ")
    : "No global values yet (Data → Global values).";
}).catch(() => {});

// Fade out a little before the panel moves on.
RackDash.on("leaving", () => (document.body.style.transition = "opacity 2.5s", document.body.style.opacity = "0.3"));
