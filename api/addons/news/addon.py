"""News (RSS 2.0 / RSS 1.0 / Atom) - see manifest.json."""
import html
import re
import time
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime
from datetime import datetime

_TAG = re.compile(r"<[^>]+>")


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _child(el, *names):
    for c in el:
        if _local(c.tag) in names:
            return c
    return None


def _text(el) -> str:
    if el is None:
        return ""
    t = "".join(el.itertext())
    return " ".join(html.unescape(_TAG.sub(" ", t)).split())


def _when(s: str) -> float | None:
    s = (s or "").strip()
    if not s:
        return None
    try:
        return parsedate_to_datetime(s).timestamp()          # RSS: RFC 822
    except (TypeError, ValueError):
        pass
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()  # Atom: RFC 3339
    except ValueError:
        return None


def _age(ts: float | None) -> str:
    if ts is None:
        return ""
    s = max(0, time.time() - ts)
    if s < 3600:
        return f"{int(s // 60)} min"
    if s < 86400:
        return f"{int(s // 3600)} h"
    return f"{int(s // 86400)} d"


def parse(text: str) -> tuple[str, list[dict]]:
    head = text[:2000].lower()
    if "<html" in head or "<!doctype html" in head:
        raise ValueError("that address is a web page, not a feed - look on the site for its RSS link (often /feed or /rss.xml)")
    # No DTDs/entities from the network: refuse rather than expand them.
    if "<!DOCTYPE" in text[:2000].upper() or "<!ENTITY" in text.upper():
        raise ValueError("feed declares a DOCTYPE/ENTITY - refused")
    try:
        root = ET.fromstring(text.lstrip("﻿ \r\n\t"))
    except ET.ParseError as exc:
        raise ValueError(f"not a valid RSS/Atom feed ({exc})") from None
    kind = _local(root.tag)
    if kind == "feed":                                   # Atom
        channel, items = root, [e for e in root if _local(e.tag) == "entry"]
    elif kind in ("rss", "rdf"):                          # RSS 2.0 / 1.0
        channel = _child(root, "channel")
        items = [e for e in (channel if kind == "rss" and channel is not None else root) if _local(e.tag) == "item"]
    else:
        raise ValueError(f"not an RSS/Atom feed (root element <{kind}>)")
    title = _text(_child(channel, "title")) if channel is not None else ""
    out = []
    for it in items:
        date = _child(it, "pubdate", "published", "updated", "date")
        out.append({"title": _text(_child(it, "title")), "when": _when(_text(date))})
    return title, [i for i in out if i["title"]]


def poll(ctx) -> None:
    count = int(ctx.config.get("count") or 5)
    cut = int(ctx.config.get("max_length") or 0)
    feed, items = parse(ctx.http_get_text(ctx.config["url"],
                                          accept="application/rss+xml, application/atom+xml, application/xml, text/xml, */*"))
    if any(i["when"] for i in items):
        items.sort(key=lambda i: i["when"] or 0, reverse=True)
    items = items[:count]
    ctx.emit("feed", feed or ctx.name, label="Feed")
    ctx.emit("count", len(items), label="Headlines")
    titles = []
    for n in range(1, count + 1):
        it = items[n - 1] if n <= len(items) else {"title": "", "when": None}
        t = it["title"]
        if cut and len(t) > cut:
            t = t[: cut - 1].rstrip() + "…"
        titles.append(t)
        ctx.emit(f"headline_{n}", t, label=f"Headline {n}")
        ctx.emit(f"age_{n}", _age(it["when"]), label=f"Headline {n} age")
    ctx.emit("headlines", " • ".join(t for t in titles if t), label="All headlines")
