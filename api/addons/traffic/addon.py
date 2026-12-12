"""Traffic / commute (TomTom Routing API) - see manifest.json.
https://developer.tomtom.com/routing-api/documentation/routing/calculate-route"""
import re
import urllib.parse

_COORD = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$")
_places: dict[str, str] = {}  # address -> "lat,lon", per process (saves a request per poll)


def _point(ctx, text: str) -> str:
    m = _COORD.match(text)
    if m:
        return f"{m.group(1)},{m.group(2)}"
    if text not in _places:
        q = urllib.parse.quote(text, safe="")
        doc = ctx.http_get_json(f"https://api.tomtom.com/search/2/geocode/{q}.json?"
                                + urllib.parse.urlencode({"key": ctx.config["api_key"], "limit": 1}))
        hits = doc.get("results") or []
        if not hits:
            raise ValueError(f"address {text!r} not found - try a fuller address or 'latitude,longitude'")
        p = hits[0]["position"]
        _places[text] = f"{p['lat']},{p['lon']}"
    return _places[text]


def poll(ctx) -> None:
    c = ctx.config
    a, b = _point(ctx, c["from"]), _point(ctx, c["to"])
    q = urllib.parse.urlencode({
        "key": c["api_key"], "traffic": "true", "travelMode": c.get("mode") or "car",
        "computeTravelTimeFor": "all", "routeType": "fastest",
    })
    doc = ctx.http_get_json(f"https://api.tomtom.com/routing/1/calculateRoute/{a}:{b}/json?{q}")
    routes = doc.get("routes") or []
    if not routes:
        raise ValueError("TomTom found no route between those points")
    s = routes[0]["summary"]
    now_min = s["travelTimeInSeconds"] / 60
    normal_min = s.get("noTrafficTravelTimeInSeconds", s["travelTimeInSeconds"]) / 60
    delay_min = s.get("trafficDelayInSeconds", 0) / 60
    miles = c.get("units") == "miles"
    dist = s["lengthInMeters"] / (1609.344 if miles else 1000)
    ratio = now_min / normal_min if normal_min else 1
    ctx.emit("minutes", round(now_min), "min", "Travel time now")
    ctx.emit("normal_minutes", round(normal_min), "min", "Travel time, no traffic")
    ctx.emit("delay_minutes", round(delay_min), "min", "Traffic delay")
    ctx.emit("distance", round(dist, 1), "mi" if miles else "km", "Distance")
    ctx.emit("arrive", (s.get("arrivalTime") or "")[11:16], label="Arrive if leaving now")
    ctx.emit("status", "clear" if ratio < 1.15 else "slow" if ratio < 1.5 else "heavy", label="Traffic")
