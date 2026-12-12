// Neon Motion - the only script: feeds numbers into CSS and handles two
// buttons. Every animation is in style.css. Screen API: docs/SCREEN-API.md.
const $ = (id) => document.getElementById(id);
const body = document.body;

// Live data -> CSS. Setting --cpu is all it takes: the ring sweeps, the
// equaliser grows (both via the @property transition in style.css).
RackDash.subscribe(["local.cpu", "local.mem", "local.temp"], (v) => {
  const cpu = v["local.cpu"];
  if (cpu != null) {
    body.style.setProperty("--cpu", Math.round(cpu));
    $("r-cpu").textContent = $("c-cpu").textContent = RackDash.format(cpu, "%");
    document.querySelector(".ring").toggleAttribute("data-hot", cpu >= 80);
  }
  if (v["local.mem"] != null) $("c-mem").textContent = RackDash.format(v["local.mem"], "%");
  if (v["local.temp"] != null) $("c-temp").textContent = RackDash.format(v["local.temp"], "°C");
});

function clock() {
  $("c-time").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
clock();
setInterval(clock, 5000);

// Ticker text (the hub's own name/address); written twice for a seamless loop.
RackDash.get(["local.hostname", "local.ip", "local.os", "local.uptime"]).then((v) => {
  const parts = [
    ["hub", v["local.hostname"]], ["ip", v["local.ip"]], ["os", v["local.os"]],
    ["up", v["local.uptime"] != null ? RackDash.format(v["local.uptime"], "s") : null],
    ["made with", "@keyframes · transform-style: preserve-3d · mask-image · conic-gradient · @property · color-mix()"],
  ].filter(([, x]) => x);
  const html = parts.map(([k, x]) => `<span><b>${k}</b> ${String(x).replace(/</g, "&lt;")}</span>`).join("");
  $("track").innerHTML = html + html;
}).catch(() => ($("track").innerHTML = "<span>Neon Motion</span><span>Neon Motion</span>"));

// Buttons: taps on <button> belong to the page, not the panel's gestures.
$("pause").onclick = () => {
  const p = body.classList.toggle("paused");
  $("pause").textContent = p ? "▶ Play" : "❚❚ Pause";
};
const THEMES = ["synthwave", "ocean", "matrix", "sunset"];
$("theme").onclick = () => {
  body.dataset.theme = THEMES[(THEMES.indexOf(body.dataset.theme) + 1) % THEMES.length];
};

// Off screen, or panel switched off: stop all animations (saves the Pi's CPU).
RackDash.on("hide", () => body.classList.add("offstage"));
RackDash.on("off", () => body.classList.add("offstage"));
RackDash.on("show", () => body.classList.remove("offstage"));
RackDash.on("wake", () => body.classList.remove("offstage"));
