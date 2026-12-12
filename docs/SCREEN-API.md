# Screen API (version 1)

For **custom-HTML screens**: a screen that is its own web page (HTML, CSS,
JavaScript) instead of a widget layout. With this API such a page can
control the panel, own its touches, read the hub's data and react to what
the panel does.

- Edit a screen's files in the admin page: **Screens → Editor → Code**.
- A working example using every call: the screen **API Example**
  (`screens/api-example/`, shipped switched off - tick it under Screens to
  put it on the panel).

```html
<script src="/runtime/screen-api.js"></script>
<script>
  RackDash.on("show", () => console.log("on screen", RackDash.screen()));
  RackDash.subscribe(["local.cpu"], (v) => {
    document.title = RackDash.format(v["local.cpu"], "%");
  });
</script>
```

The page works in three places:

| Where | `RackDash.onPanel` | Panel controls | Data, events |
|---|---|---|---|
| On the panel | `true` | work | all |
| Editor preview / a normal browser on the LAN | `false` | do nothing, return `false` | data works; panel events never fire (`show` does) |

---

## Panel control

All return `true` when done, `false` when not on the panel (or not
possible, e.g. `go` with an unknown id).

| Call | Does |
|---|---|
| `RackDash.next()` / `RackDash.prev()` | Next / previous screen in the rotation. |
| `RackDash.go(screenId)` | Show that screen (ids: `RackDash.screens()`). |
| `RackDash.pause()` / `RackDash.resume()` | Stop / restart the automatic rotation. `RackDash.paused` tells which. |
| `RackDash.hold()` | Keep this screen up: restart its time on screen. |
| `RackDash.hold(seconds)` | Keep it up for `seconds` from now (then the rotation continues). |
| `RackDash.dim(on)` | Dim on / off (`dim()` alone = on). The level is set under System → Touch. |
| `RackDash.screenOff()` | Black screen; the next touch wakes it. |

The rotation also stays on a screen while someone uses its `data-touch`
controls (see below) - each touch restarts the screen's time.

## Touch

The panel turns touches into gestures (tap, long press, swipes, two-finger
tap) and normally uses them itself: swipe = next screen, the corners = hot
zones, and so on (System → Touch).

**`data-touch` - the page owns the gesture.** Mark any element with the
`data-touch` attribute and *every* gesture that **starts** on it is left
to the page: taps, drags, swipes, long presses, two fingers. The panel
does nothing with them, so a drawing pad, a slider or a spinnable globe
works without flipping screens.

```html
<canvas id="pad" data-touch></canvas>
<script>
  pad.addEventListener("pointermove", (e) => { /* draw */ });
</script>
```

- Use **pointer events** (`pointerdown`, `pointermove`, `pointerup`) -
  they work for touch and mouse alike. `touch-action: none` is already set
  on the panel, so the browser won't scroll instead.
- Elements **without** `data-touch`: taps on buttons, links and form fields
  go to the page; everything else (swipes, long presses, taps on empty
  space) is the panel's.
- **Hot zones always win**, even over `data-touch` - so a screen can never
  trap the user. Keep your controls out of the corners.
- Coordinates: the page gets ordinary `clientX`/`clientY` in its own
  layout, also on a rotated panel.

## Screen info

| Call | Returns |
|---|---|
| `RackDash.onPanel` | `true` when shown by the panel. |
| `RackDash.screen()` | `{id, name, kind, duration_s}` of this screen, or `null` off the panel. |
| `RackDash.display()` | `{width, height, rotation}` - the page's logical size and the panel rotation (0/90/180/270). |
| `RackDash.screens()` | `[{id, name}]` - the screens in the rotation, in order. |
| `RackDash.paused` | Whether the rotation is paused. |

## Events

`RackDash.on(name, fn)` - returns a function that stops listening (as does
`RackDash.off(name, fn)`). `fn` gets an object with the details.

| Event | When | Details |
|---|---|---|
| `show` | The page is on screen (fires once after load; a late listener still gets it). | – |
| `leaving` | 3 s before the rotation moves on - fade out, save state. Not sent when paused. | `{in_ms}` |
| `hide` | Right before the panel replaces this page. Keep it quick. | – |
| `pause` / `resume` | Rotation paused / resumed (by a gesture or a page). | – |
| `dim` | Dim switched. | `{on}` |
| `off` / `wake` | Screen blacked out / woken by a touch. | – |

Each time a screen comes round in the rotation the page is **loaded
afresh**; keep anything that must survive in `localStorage`.

## Data

The keys are the hub's **data points**: `local.cpu`, `local.temp`,
`local.mem_used`, data sources (`<source>.<name>`), devices
(`dev.<id>.load1`), computed global values (`g.<name>`)...
`RackDash.points()` lists them all (Data → Data points shows the same).

| Call | Returns |
|---|---|
| `RackDash.points()` | Promise → `[{key, label, unit, type, value, source}]` - every data point. |
| `RackDash.get(keys)` | Promise → `{key: value}` - current values, once. |
| `RackDash.subscribe(keys, fn)` | Calls `fn({key: value})` about once a second with live values. Returns a function that stops it. One stream per page, shared by all subscriptions. |
| `RackDash.latest(key)` | The last value any subscription received (or `null`). |
| `RackDash.history(keys, range, points)` | Promise → `{ts: [...], series: {key: [...]}, step}` - for graphs. `range`: `15m`, `1h`, `24h`, `7d`...; `points` ≈ the graph's width in px. |
| `RackDash.globals()` | Promise → `{name: value}` - global values (constants as set, computed ones' current result). |
| `RackDash.format(value, unit, decimals)` | Text like the widgets show: `"23%"`, `"4.2 Mb/s"` (unit `bps`), `"1.5 GB"` (unit `B`), `"6d 4h"` (unit `s`), `"48.6°C"`. |

Values are numbers, or text for text data points (`local.ip`, a webhook's
status...). Units come with `points()`.

## Limits and good manners on a Raspberry Pi 2

- Animate **`transform` and `opacity`** - the GPU does those. Avoid
  animating blur/filters, box-shadows and large repaints; avoid many
  `requestAnimationFrame` canvases (draw at 15-30 fps instead of 60).
- Pause heavy work on `leaving`/`hide`; the page is unloaded right after.
- Everything is offline-first: no internet is needed unless your page
  fetches something itself. Fonts installed on the panel: DejaVu Sans,
  Serif, Mono.

## Security

A custom-HTML screen runs **on the panel with the panel's trust**: like the
admin page, it can call the hub's API. Only use screens you wrote or
trust - installing one is like installing a program. The API above adds
no extra powers; it is a convenience over what the page could already do.

## Versions

`RackDash.version` is `1`. New calls may be added in later versions;
existing ones keep working.
