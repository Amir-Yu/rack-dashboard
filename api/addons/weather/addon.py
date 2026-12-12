"""Weather (Open-Meteo) - see manifest.json. https://open-meteo.com/en/docs"""
import urllib.parse

# WMO weather codes -> words (Open-Meteo's `weather_code`)
WMO = {
    0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Fog",
    51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 56: "Freezing drizzle", 57: "Freezing drizzle",
    61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain",
    71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains",
    80: "Showers", 81: "Showers", 82: "Heavy showers", 85: "Snow showers", 86: "Snow showers",
    95: "Thunderstorm", 96: "Thunderstorm, hail", 99: "Thunderstorm, hail",
}
COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
_places: dict[str, tuple[float, float, str]] = {}  # name -> (lat, lon, resolved name), per process


def validate(config: dict) -> list[str]:
    has_coords = config.get("latitude") is not None and config.get("longitude") is not None
    if not has_coords and not (config.get("place") or "").strip():
        return ["give a place name, or latitude and longitude"]
    return []


def _locate(ctx) -> tuple[float, float, str]:
    c = ctx.config
    if c.get("latitude") is not None and c.get("longitude") is not None:
        return float(c["latitude"]), float(c["longitude"]), f"{c['latitude']}, {c['longitude']}"
    name = c["place"].strip()
    if name not in _places:
        q = urllib.parse.urlencode({"name": name, "count": 1, "language": "en", "format": "json"})
        doc = ctx.http_get_json("https://geocoding-api.open-meteo.com/v1/search?" + q)
        hits = doc.get("results") or []
        if not hits:
            raise ValueError(f"place {name!r} not found - try 'City, Country' or use latitude/longitude")
        h = hits[0]
        _places[name] = (h["latitude"], h["longitude"], ", ".join(x for x in (h.get("name"), h.get("country")) if x))
    return _places[name]


def poll(ctx) -> None:
    lat, lon, where = _locate(ctx)
    imperial = ctx.config.get("units") == "imperial"
    t_unit, w_unit = ("°F", "mph") if imperial else ("°C", "km/h")
    q = {
        "latitude": lat, "longitude": lon, "timezone": "auto", "forecast_days": 2,
        "current": "temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,wind_direction_10m,"
                   "precipitation,weather_code,is_day",
        "daily": "temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max,sunrise,sunset",
    }
    if imperial:
        q.update(temperature_unit="fahrenheit", wind_speed_unit="mph", precipitation_unit="inch")
    doc = ctx.http_get_json("https://api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(q))
    cur, day = doc["current"], doc["daily"]
    ctx.emit("place", where, label="Weather place")
    ctx.emit("temp", cur["temperature_2m"], t_unit, "Temperature")
    ctx.emit("feels_like", cur["apparent_temperature"], t_unit, "Feels like")
    ctx.emit("humidity", cur["relative_humidity_2m"], "%", "Humidity")
    ctx.emit("wind", cur["wind_speed_10m"], w_unit, "Wind")
    ctx.emit("wind_dir", COMPASS[round((cur["wind_direction_10m"] or 0) / 45) % 8], label="Wind from")
    ctx.emit("rain", cur["precipitation"], "in" if imperial else "mm", "Rain now")
    ctx.emit("condition", WMO.get(cur["weather_code"], "?"), label="Conditions")
    ctx.emit("code", cur["weather_code"], label="WMO weather code")
    ctx.emit("is_day", bool(cur["is_day"]), label="Daylight")
    ctx.emit("today_max", day["temperature_2m_max"][0], t_unit, "Today max")
    ctx.emit("today_min", day["temperature_2m_min"][0], t_unit, "Today min")
    ctx.emit("today_rain_pct", day["precipitation_probability_max"][0], "%", "Chance of rain today")
    ctx.emit("tomorrow_max", day["temperature_2m_max"][1], t_unit, "Tomorrow max")
    ctx.emit("tomorrow_min", day["temperature_2m_min"][1], t_unit, "Tomorrow min")
    ctx.emit("tomorrow_condition", WMO.get(day["weather_code"][1], "?"), label="Tomorrow")
    ctx.emit("sunrise", day["sunrise"][0][-5:], label="Sunrise")
    ctx.emit("sunset", day["sunset"][0][-5:], label="Sunset")
