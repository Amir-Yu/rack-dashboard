// Earth - globe + world map with live day/night. See index.html.
// Cities to show (edit freely): name, latitude, longitude, time zone.
const CITIES = [
  ["New York", 40.7, -74.0, "America/New_York"], ["Los Angeles", 34.1, -118.2, "America/Los_Angeles"],
  ["São Paulo", -23.5, -46.6, "America/Sao_Paulo"], ["London", 51.5, -0.1, "Europe/London"],
  ["Paris", 48.9, 2.4, "Europe/Paris"], ["Cairo", 30.0, 31.2, "Africa/Cairo"], ["Tel Aviv", 32.1, 34.8, "Asia/Jerusalem"],
  ["Moscow", 55.8, 37.6, "Europe/Moscow"], ["Dubai", 25.2, 55.3, "Asia/Dubai"], ["Mumbai", 19.1, 72.9, "Asia/Kolkata"],
  ["Singapore", 1.35, 103.8, "Asia/Singapore"], ["Beijing", 39.9, 116.4, "Asia/Shanghai"], ["Tokyo", 35.7, 139.7, "Asia/Tokyo"],
  ["Sydney", -33.9, 151.2, "Australia/Sydney"], ["Lagos", 6.5, 3.4, "Africa/Lagos"], ["Mexico City", 19.4, -99.1, "America/Mexico_City"],
  ["Johannesburg", -26.2, 28.0, "Africa/Johannesburg"], ["Reykjavík", 64.1, -21.9, "Atlantic/Reykjavik"],
];

const D = Math.PI / 180;
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ the sun
// Where the sun is overhead now (declination, longitude), with the
// equation of time - good to a fraction of a degree, plenty for a map.
function sunPosition(date) {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  const doy = (date - start) / 86400000;
  const dec = -23.44 * Math.cos((2 * Math.PI * (doy + 10)) / 365);
  const B = (2 * Math.PI * (doy - 81)) / 364;
  const eot = 9.87 * Math.sin(2 * B) - 7.53 * Math.cos(B) - 1.5 * Math.sin(B); // minutes
  const utcH = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  let lon = -15 * (utcH + eot / 60 - 12);
  lon = ((lon + 540) % 360) - 180;
  return { dec, lon };
}

// How high the sun is at a place: >0 day, <0 night (cos of the zenith angle).
function sunHeight(latR, lonR, sun) {
  const dec = sun.dec * D;
  return Math.sin(latR) * Math.sin(dec) + Math.cos(latR) * Math.cos(dec) * Math.cos(lonR - sun.lon * D);
}
// 0 = full day, 1 = full night, with a soft twilight band.
const nightness = (h) => Math.max(0, Math.min(1, 0.5 - h * 6));

let sun = sunPosition(new Date());

// ------------------------------------------------------------ globe
const globe = $("globe");
const g = globe.getContext("2d");
let size = 0, R = 0, C = 0;
let lon0 = 20 * D, lat0 = 18 * D;    // view centre
// Pi 2: its WebKit paints on the CPU and one globe frame (every coastline
// point reprojected + the night shading) is expensive - 15 fps all the time
// measured ~112% of a core. So: 5 fps for the slow idle spin, 15 fps only
// while someone drags it or it swings to a tapped city.
const IDLE_MS = 200, BUSY_MS = 66;
const AUTO_SPIN = 0.4 * D;             // per idle frame = 2°/s
let vLon = AUTO_SPIN, vLat = 0;       // spin per frame
let dragging = false, last = null, interacted = false;
let target = null;                    // {lon, lat} to swing to (tapped city)

function sizeGlobe() {
  size = Math.round(globe.clientWidth);
  globe.width = globe.height = size;
  C = size / 2;
  R = size * 0.42;
  shade.width = shade.height = 120;
}
const shade = document.createElement("canvas"); // low-res night layer
const sctx = shade.getContext("2d");

function project(lonR, latR) {
  const cosc = Math.sin(lat0) * Math.sin(latR) + Math.cos(lat0) * Math.cos(latR) * Math.cos(lonR - lon0);
  let x = Math.cos(latR) * Math.sin(lonR - lon0);
  let y = Math.cos(lat0) * Math.sin(latR) - Math.sin(lat0) * Math.cos(latR) * Math.cos(lonR - lon0);
  if (cosc < 0) { // behind: pin to the edge so shapes crossing it still fill sanely
    const l = Math.hypot(x, y) || 1;
    x /= l;
    y /= l;
  }
  return [C + R * x, C - R * y, cosc];
}

function drawGlobe() {
  // Atmosphere glow + ocean
  const glow = g.createRadialGradient(C, C, R * 0.95, C, C, R * 1.18);
  glow.addColorStop(0, "rgba(90,160,255,0.55)");
  glow.addColorStop(1, "rgba(90,160,255,0)");
  g.clearRect(0, 0, size, size);
  g.fillStyle = glow;
  g.beginPath(); g.arc(C, C, R * 1.18, 0, 7); g.fill();
  const sea = g.createRadialGradient(C - R * 0.35, C - R * 0.35, R * 0.1, C, C, R);
  sea.addColorStop(0, "#2f7bd1");
  sea.addColorStop(1, "#0b2a5c");
  g.fillStyle = sea;
  g.beginPath(); g.arc(C, C, R, 0, 7); g.fill();

  g.save();
  g.beginPath(); g.arc(C, C, R, 0, 7); g.clip();
  // Graticule
  g.strokeStyle = "rgba(255,255,255,0.08)";
  g.lineWidth = 1;
  for (let lo = -180; lo < 180; lo += 30) line((t) => [lo, -90 + t * 180], 36);
  for (let la = -60; la <= 60; la += 30) line((t) => [-180 + t * 360, la], 72);
  // Land
  g.fillStyle = "#3f9a63";
  g.strokeStyle = "rgba(200,255,220,0.35)";
  g.lineWidth = 0.8;
  g.beginPath();
  for (const ring of LAND) {
    let anyFront = false;
    const pts = [];
    for (let i = 0; i < ring.length; i += 2) {
      const p = project(ring[i] * D, ring[i + 1] * D);
      if (p[2] > 0) anyFront = true;
      pts.push(p);
    }
    if (!anyFront) continue; // entirely on the far side
    pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.closePath();
  }
  g.fill("evenodd");
  // Night side, sphere shading
  drawShade();
  g.imageSmoothingEnabled = true;
  g.drawImage(shade, C - R, C - R, 2 * R, 2 * R);
  // City lights at night
  for (const [name, la, lo] of CITIES) {
    const p = project(lo * D, la * D);
    if (p[2] <= 0.05) continue;
    const n = nightness(sunHeight(la * D, lo * D, sun));
    const picked = name === pickedCity;
    if (n < 0.3 && !picked) continue;
    g.fillStyle = picked ? "#ffd166" : `rgba(255,214,120,${0.35 + n * 0.6})`;
    g.beginPath(); g.arc(p[0], p[1], picked ? 4.5 : 2 + n, 0, 7); g.fill();
  }
  g.restore();
  // Rim light
  g.strokeStyle = "rgba(150,200,255,0.5)";
  g.lineWidth = 1.5;
  g.beginPath(); g.arc(C, C, R, 0, 7); g.stroke();
}

function line(fn, steps) {
  g.beginPath();
  let pen = false;
  for (let i = 0; i <= steps; i++) {
    const [lo, la] = fn(i / steps);
    const p = project(lo * D, la * D);
    if (p[2] < 0) { pen = false; continue; }
    if (pen) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]);
    pen = true;
  }
  g.stroke();
}

// Per pixel of a 120x120 image: which point of the earth is under it, is it
// night there, plus a little edge darkening so the ball looks round.
function drawShade() {
  const N = shade.width;
  const img = sctx.createImageData(N, N);
  const d = img.data;
  const sl = Math.sin(lat0), cl = Math.cos(lat0);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const x = (px + 0.5) / N * 2 - 1, y = 1 - (py + 0.5) / N * 2;
      const rr = x * x + y * y;
      if (rr > 1) continue;
      const z = Math.sqrt(1 - rr);
      const lat = Math.asin(z * sl + y * cl);
      const lon = lon0 + Math.atan2(x, z * cl - y * sl);
      const n = nightness(sunHeight(lat, lon, sun));
      const a = Math.min(0.92, n * 0.78 + (1 - z) * 0.35);
      const k = (py * N + px) * 4;
      d[k] = 3; d[k + 1] = 6; d[k + 2] = 22; d[k + 3] = a * 255;
    }
  }
  sctx.putImageData(img, 0, 0);
}

// Touch: drag to spin (the canvas is data-touch: the panel leaves these
// gestures to us), flick for momentum.
globe.addEventListener("pointerdown", (e) => {
  globe.setPointerCapture(e.pointerId);
  dragging = true;
  last = { x: e.clientX, y: e.clientY, t: performance.now() };
  vLon = vLat = 0;
  target = null;
  if (!interacted) { interacted = true; $("hint").classList.add("gone"); }
  wake();
});
globe.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  const dx = e.clientX - last.x, dy = e.clientY - last.y;
  const scale = (globe.width / globe.clientWidth) / R;
  lon0 -= dx * scale;
  lat0 = Math.max(-1.2, Math.min(1.2, lat0 + dy * scale));
  vLon = -dx * scale;
  vLat = dy * scale;
  last = { x: e.clientX, y: e.clientY, t: performance.now() };
});
["pointerup", "pointercancel"].forEach((t) => globe.addEventListener(t, () => { dragging = false; }));

// ------------------------------------------------------------ map
const map = $("map");
const m = map.getContext("2d");
const base = document.createElement("canvas"); // ocean + land, drawn once per size
const night = document.createElement("canvas");
night.width = 180; night.height = 90;
const nctx = night.getContext("2d");
let pickedCity = null;

function sizeMap() {
  map.width = Math.round(map.clientWidth);
  map.height = Math.round(map.clientHeight);
  base.width = map.width; base.height = map.height;
  const b = base.getContext("2d");
  const W = base.width, H = base.height;
  const sea = b.createLinearGradient(0, 0, 0, H);
  sea.addColorStop(0, "#123d73"); sea.addColorStop(0.5, "#1b5aa3"); sea.addColorStop(1, "#123d73");
  b.fillStyle = sea; b.fillRect(0, 0, W, H);
  b.strokeStyle = "rgba(255,255,255,0.07)";
  for (let lo = -150; lo < 180; lo += 30) { b.beginPath(); b.moveTo((lo + 180) / 360 * W, 0); b.lineTo((lo + 180) / 360 * W, H); b.stroke(); }
  for (let la = -60; la <= 60; la += 30) { b.beginPath(); b.moveTo(0, (90 - la) / 180 * H); b.lineTo(W, (90 - la) / 180 * H); b.stroke(); }
  b.fillStyle = "#3f9a63"; b.strokeStyle = "rgba(200,255,220,0.4)"; b.lineWidth = 0.7;
  b.beginPath();
  for (const ring of LAND) {
    for (let i = 0; i < ring.length; i += 2) {
      const x = (ring[i] + 180) / 360 * W, y = (90 - ring[i + 1]) / 180 * H;
      if (i === 0) b.moveTo(x, y); else b.lineTo(x, y);
    }
    b.closePath();
  }
  b.fill("evenodd"); b.stroke();
}

function drawNight() {
  const img = nctx.createImageData(180, 90);
  const d = img.data;
  for (let y = 0; y < 90; y++) {
    const lat = (90 - (y + 0.5) * 2) * D;
    for (let x = 0; x < 180; x++) {
      const lon = (-180 + (x + 0.5) * 2) * D;
      const k = (y * 180 + x) * 4;
      d[k] = 2; d[k + 1] = 6; d[k + 2] = 24;
      d[k + 3] = nightness(sunHeight(lat, lon, sun)) * 0.72 * 255;
    }
  }
  nctx.putImageData(img, 0, 0);
}

function drawMap() {
  const W = map.width, H = map.height;
  m.drawImage(base, 0, 0);
  m.imageSmoothingEnabled = true;
  m.drawImage(night, 0, 0, W, H);
  // The sun overhead
  const sx = (sun.lon + 180) / 360 * W, sy = (90 - sun.dec) / 180 * H;
  const halo = m.createRadialGradient(sx, sy, 0, sx, sy, H * 0.12);
  halo.addColorStop(0, "rgba(255,225,120,0.9)"); halo.addColorStop(1, "rgba(255,225,120,0)");
  m.fillStyle = halo; m.beginPath(); m.arc(sx, sy, H * 0.12, 0, 7); m.fill();
  m.fillStyle = "#ffe066"; m.beginPath(); m.arc(sx, sy, H * 0.022, 0, 7); m.fill();
  // Cities with their local (clock) time; a label is skipped if it would
  // overlap one already drawn (Europe is crowded). The tapped city first.
  const now = new Date();
  const fs = Math.max(10, Math.round(H * 0.045));
  m.font = `${fs}px "DejaVu Sans", sans-serif`;
  const boxes = [];
  const order = CITIES.slice().sort((a, b) => (b[0] === pickedCity) - (a[0] === pickedCity));
  for (const [name, la, lo, tz] of order) {
    const x = (lo + 180) / 360 * W, y = (90 - la) / 180 * H;
    const isNight = nightness(sunHeight(la * D, lo * D, sun)) > 0.5;
    const picked = name === pickedCity;
    m.fillStyle = picked ? "#ffd166" : isNight ? "#ffcf6e" : "#ffffff";
    m.beginPath(); m.arc(x, y, picked ? 5 : 3, 0, 7); m.fill();
    const text = picked ? `${name} ${localTime(now, tz)}` : localTime(now, tz);
    const box = { x: x + 6, y: y - 4 - fs, w: m.measureText(text).width, h: fs + 2 };
    if (boxes.some((b) => box.x < b.x + b.w && b.x < box.x + box.w && box.y < b.y + b.h && b.y < box.y + box.h)) continue;
    boxes.push(box);
    m.fillStyle = picked ? "#ffd166" : "rgba(255,255,255,0.78)";
    m.fillText(text, x + 6, y - 4);
  }
}

function localTime(now, tz) {
  return now.toLocaleTimeString("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" });
}

// Tap a city on the map: highlight it and swing the globe there.
map.addEventListener("pointerdown", (e) => {
  const r = map.getBoundingClientRect();
  const lo = (e.clientX - r.left) / r.width * 360 - 180;
  const la = 90 - (e.clientY - r.top) / r.height * 180;
  let best = null, bestD = 1e9;
  for (const c of CITIES) {
    const dd = Math.hypot(c[2] - lo, (c[1] - la) * 2);
    if (dd < bestD) { bestD = dd; best = c; }
  }
  if (best && bestD < 25) {
    pickedCity = best[0];
    $("picked").textContent = `${best[0]} · ${localTime(new Date(), best[3])}`;
    target = { lon: best[2] * D, lat: Math.max(-1.0, Math.min(1.0, best[1] * D)) };
    vLon = vLat = 0;
    drawMap();
    wake();
  }
});

// ------------------------------------------------------------ time + loop
function updateClock() {
  const now = new Date();
  sun = sunPosition(now);
  $("utc").textContent = now.toISOString().slice(11, 16) + " UTC";
  const ns = sun.dec >= 0 ? "N" : "S", ew = sun.lon >= 0 ? "E" : "W";
  $("sun").textContent = `☀ overhead at ${Math.abs(sun.dec).toFixed(1)}°${ns} ${Math.abs(sun.lon).toFixed(1)}°${ew}`;
  drawNight();
  drawMap();
}

let frameTimer = null;
let stopped = false;
function frame() {
  // Full rate while touched, swinging to a city, or coasting after a flick.
  const fast = !!(dragging || target || Math.abs(vLat) > 0.0005 || Math.abs(vLon - AUTO_SPIN) > 0.02 * D);
  if (target) {
    // Ease towards the tapped city (shortest way round).
    let dl = ((target.lon - lon0 + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    lon0 += dl * 0.12;
    lat0 += (target.lat - lat0) * 0.12;
    if (Math.abs(dl) < 0.002 && Math.abs(target.lat - lat0) < 0.002) target = null;
  } else if (!dragging) {
    lon0 += fast ? vLon : AUTO_SPIN;
    lat0 = Math.max(-1.2, Math.min(1.2, lat0 + vLat));
    // Momentum fades back to the slow auto-rotation.
    vLon += (AUTO_SPIN - vLon) * 0.04;
    vLat *= 0.92;
  }
  drawGlobe();
  if (!stopped) frameTimer = setTimeout(frame, fast ? BUSY_MS : IDLE_MS);
}
function wake() { // touch started: go to full frame rate now
  clearTimeout(frameTimer);
  if (!stopped) frameTimer = setTimeout(frame, BUSY_MS);
}

function start() {
  sizeGlobe();
  sizeMap();
  updateClock();
  clearTimeout(frameTimer);
  frame();
}
window.addEventListener("resize", start);
start();
setInterval(updateClock, 30000);

// Screen API: stop drawing when the panel moves on.
if (window.RackDash) RackDash.on("hide", () => { stopped = true; clearTimeout(frameTimer); });
