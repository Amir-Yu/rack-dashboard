/*
 * Widget types the layout editor offers and the widget gallery lists:
 * title, default size in grid cells, default options, and the fields
 * shown in the properties panel. Mirrors WIDGETS in runtime/runtime.js -
 * when adding a widget type there, add it here too.
 */
(function () {
  "use strict";

  const RANGES = ["15m", "1h", "6h", "24h", "7d"];

  const TYPES = {
    number: {
      title: "Number",
      size: [2, 2],
      defaults: { metric: "local.cpu", spark: "15m" },
      fields: [
        { key: "metric", label: "Metric", kind: "metric" },
        { key: "label", label: "Label", kind: "text" },
        { key: "spark", label: "Sparkline", kind: "select", options: [""].concat(RANGES), names: { "": "none" } },
        { key: "warn", label: "Warn at ≥", kind: "number" },
        { key: "crit", label: "Critical at ≥", kind: "number" },
        { key: "decimals", label: "Decimals", kind: "number" },
        { key: "unit", label: "Unit override", kind: "text" },
        { key: "color", label: "Sparkline colour", kind: "color" },
      ],
    },
    graph: {
      title: "Graph",
      size: [6, 4],
      defaults: { metrics: ["local.cpu"], range: "1h", ranges: ["15m", "1h", "24h", "7d"] },
      fields: [
        { key: "metrics", label: "Metrics", kind: "metrics" },
        { key: "label", label: "Title", kind: "text" },
        { key: "range", label: "Default range", kind: "select", options: RANGES },
        { key: "ranges", label: "Range buttons on the LCD", kind: "ranges" },
        { key: "min", label: "Y min (left axis)", kind: "number" },
        { key: "max", label: "Y max (left axis)", kind: "number" },
        { key: "colors", label: "Line colours, in series order (comma-separated #rrggbb; blank = automatic)", kind: "list" },
        { key: "lineWidth", label: "Line width (px)", kind: "number" },
        { key: "fill", label: "Fill under the lines", kind: "bool", default: false },
        { key: "grid", label: "Grid lines", kind: "bool", default: true },
      ],
    },
    gauge: {
      title: "Gauge",
      size: [2, 2],
      defaults: { metric: "local.temp", min: 0, max: 100 },
      fields: [
        { key: "metric", label: "Metric", kind: "metric" },
        { key: "label", label: "Label", kind: "text" },
        { key: "min", label: "Min", kind: "number" },
        { key: "max", label: "Max", kind: "number" },
        { key: "warn", label: "Warn at ≥", kind: "number" },
        { key: "crit", label: "Critical at ≥", kind: "number" },
        { key: "decimals", label: "Decimals", kind: "number" },
        { key: "unit", label: "Unit override", kind: "text" },
        { key: "arcWidth", label: "Arc thickness (default 9)", kind: "number" },
      ],
    },
    clock: {
      title: "Clock",
      size: [3, 2],
      defaults: {},
      fields: [
        { key: "tz", label: "Time zone (blank = Pi's local)", kind: "tz" },
        { key: "label", label: "Label", kind: "text" },
        { key: "seconds", label: "Show seconds", kind: "bool", default: true },
        { key: "date", label: "Show date", kind: "bool", default: true },
        { key: "hour12", label: "12-hour", kind: "bool", default: false },
      ],
    },
    devices: {
      title: "Devices",
      size: [3, 4],
      defaults: {},
      fields: [
        { key: "label", label: "Title", kind: "text" },
        { key: "devices", label: "Only these device ids (comma-separated, blank = all)", kind: "list" },
      ],
    },
    text: {
      title: "Text",
      size: [3, 1],
      defaults: { text: "Label", size: 32 },
      fields: [
        { key: "text", label: "Text (Enter for a new line)", kind: "textarea" },
        { key: "size", label: "Font size (px)", kind: "number" },
        { key: "font", label: "Font", kind: "select", options: ["sans", "serif", "mono"],
          names: { sans: "Sans (DejaVu Sans)", serif: "Serif (DejaVu Serif)", mono: "Monospace (DejaVu Sans Mono)" } },
        { key: "bold", label: "Bold", kind: "bool", default: false },
        { key: "color", label: "Colour", kind: "color", default: "#e8eaed" },
        { key: "align", label: "Align", kind: "select", options: ["left", "center", "right"] },
      ],
    },
    media: {
      title: "Image / GIF / video",
      size: [3, 2],
      defaults: { fit: "contain" },
      fields: [
        { key: "src", label: "File or URL", kind: "media" },
        { key: "fit", label: "Fit", kind: "select", options: ["contain", "cover"], names: { contain: "contain (whole picture)", cover: "cover (fill, crop edges)" } },
        { key: "label", label: "Caption", kind: "text" },
        { key: "loop", label: "Loop video", kind: "bool", default: true },
        { key: "refresh", label: "Reload image every N s (URLs that change, e.g. a camera snapshot)", kind: "number" },
      ],
    },
    html: {
      title: "Web page / HTML",
      size: [3, 2],
      defaults: { src: "widget.html" },
      fields: [
        { key: "src", label: "Web address (https://…) or a file in this screen's folder (widget.html)", kind: "text" },
        { key: "zoom", label: "Zoom (%) – e.g. 50 to fit a desktop-width page", kind: "number" },
        { key: "refresh", label: "Reload every N seconds (0 = never)", kind: "number" },
        { key: "hint", kind: "hint", label: "Some sites refuse to be shown inside other pages (they stay blank). External pages run sealed off: they can't reach the hub." },
      ],
    },
    // Imported skins (Widgets → Imported skins): the look comes from the
    // skin, the values from our data points.
    skin: {
      title: "Imported skin",
      size: [3, 2],
      defaults: { fit: "contain" },
      fields: [
        { key: "package", label: "Skin", kind: "skin" },
        { key: "inputs", label: "Data for this skin", kind: "skin-inputs" },
        { key: "fit", label: "Fit", kind: "select", options: ["contain", "stretch"],
          names: { contain: "keep its shape", stretch: "stretch to fill the cell" } },
        { key: "panel", label: "Card background behind it", kind: "bool", default: false },
      ],
    },
  };

  // Touch actions each widget type can do itself (docs/DESIGN-platform.md
  // §11) - implemented as `actions` in runtime.js. Any widget can also be
  // given a screen-level action (SCREEN_ACTIONS).
  const WIDGET_ACTIONS = {
    graph: { "range.next": "Next time range", "range.prev": "Previous time range" },
    number: { "spark.next": "Next sparkline range" },
    media: { "media.next": "Next image / video (playlist)", "video.toggle": "Pause / play video" },
    clock: { "tz.next": "Next time zone" },
  };
  const SCREEN_ACTIONS = {
    "view.next": "Next view", "view.prev": "Previous view", "rotation.toggle": "Pause / resume rotation",
    "dim.toggle": "Dim on / off", "screen.off": "Screen off (black)",
  };
  const TOUCH_EVENTS = {
    tap: "Tap", long_press: "Long press", swipe_left: "Swipe left", swipe_right: "Swipe right",
    swipe_up: "Swipe up", swipe_down: "Swipe down", two_finger_tap: "Two-finger tap",
  };

  TYPES.media.fields.splice(1, 0, { key: "playlist", label: "More files/URLs to switch through (comma-separated; touch action “Next image / video”)", kind: "list" });
  TYPES.clock.fields.splice(1, 0, { key: "zones", label: "More time zones to switch through (comma-separated; touch action “Next time zone”)", kind: "list" });

  // The shared style block (cfg.style) every widget has - runtime.js
  // applyStyle(). `box` = also makes sense for an imported skin.
  const STYLE_FIELDS = [
    { key: "bg", label: "Background colour", kind: "color", default: "#12161c", box: true },
    { key: "bgAlpha", label: "Background opacity (%, 0 = none)", kind: "number", box: true },
    { key: "border", label: "Border colour", kind: "color", default: "#2b323c", box: true },
    { key: "borderWidth", label: "Border width (px)", kind: "number", box: true },
    { key: "radius", label: "Corner radius (px)", kind: "number", box: true },
    { key: "padding", label: "Inner spacing (px)", kind: "number", box: true },
    { key: "font", label: "Font", kind: "select", options: ["", "sans", "serif", "mono"],
      names: { "": "default", sans: "Sans (DejaVu Sans)", serif: "Serif (DejaVu Serif)", mono: "Monospace (DejaVu Sans Mono)" } },
    { key: "color", label: "Text colour", kind: "color", default: "#e8eaed" },
    { key: "accent", label: "Accent colour (graph line, sparkline, gauge)", kind: "color", default: "#80ed99" },
    { key: "valueSize", label: "Value size (%, 100 = normal)", kind: "number" },
    { key: "label", label: "Label position", kind: "select", options: ["", "bottom", "hide"], names: { "": "top", bottom: "bottom", hide: "hidden" } },
    { key: "labelColor", label: "Label colour", kind: "color", default: "#8b95a3" },
  ];

  window.RD_WIDGETS = { RANGES, TYPES, WIDGET_ACTIONS, SCREEN_ACTIONS, TOUCH_EVENTS, STYLE_FIELDS };
})();
