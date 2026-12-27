#!/usr/bin/env python3
"""Price locally used tokens against OpenRouter's public model catalog. Never a guess."""
import json
import os
import re
import sqlite3
import sys
import urllib.request
from datetime import datetime, timezone

URL = "https://openrouter.ai/api/v1/models"

def norm(value):
    """Normalize any model name to its identifying words, version and size."""
    s = value.lower().split("/")[-1]
    s = re.sub(r"\.(gguf|safetensors|bin)$", "", s)
    s = re.sub(r"-\d{5}-of-\d{5}$", "", s)
    # Quantization and file/runtime labels do not identify a model.
    s = re.sub(r"(?:^|[-_.])(?:(?:q|iq)[0-9]+(?:_[0-9a-z]+)*|ud|fp16|fp32|bf16|awq|gptq|exl2|mlx)(?=$|[-_.])", " ", s)
    tokens = re.findall(r"[a-z]+\d+(?:\.\d+)?b?|[a-z]+|\d+(?:\.\d+)?b?", s)
    return tuple(tokens) if tokens else None

def rates(item):
    p = item.get("pricing", {})
    try:
        inp = float(p["prompt"]) * 1_000_000
        out = float(p["completion"]) * 1_000_000
        cache = float(p["input_cache_read"]) * 1_000_000 if "input_cache_read" in p else inp
        return {"input": inp, "cached": cache, "output": out}
    except (KeyError, TypeError, ValueError):
        return None

def rate_for(model, catalog, chosen=None):
    if chosen:
        item = next((x for x in catalog if x.get("id") == chosen), None)
        return (rates(item), chosen, "chosen") if item and rates(item) else (None, None, None)
    target = norm(model)
    if not target:
        return None, None, None
    exact = [(x, rates(x)) for x in catalog if norm(x.get("id", "")) == target and rates(x)]
    if exact:
        paid = [(x, r) for x, r in exact if not x["id"].endswith(":free")]
        x, r = (paid or exact)[0]
        return r, x["id"], "exact"
    harmless = {"a3b", "instruct", "chat", "it"}
    closest = []
    for x in catalog:
        candidate = norm(x.get("id", ""))
        if not candidate or not rates(x):
            continue
        target_set, candidate_set = set(target), set(candidate)
        if target_set < candidate_set and candidate_set - target_set <= harmless:
            closest.append((x, rates(x)))
    if closest:
        x, r = ([(x, r) for x, r in closest if not x["id"].endswith(":free")] or closest)[0]
        return r, x["id"], "closest"
    return None, None, None

def catalog_from_disk(path):
    try:
        with open(path, encoding="utf8") as f:
            saved = json.load(f)
        return saved["data"], saved["at"], "saved"
    except (OSError, ValueError, KeyError, TypeError):
        return [], 0, "unavailable"

def main(argv):
    db = argv[1] if len(argv) > 1 and not argv[1].startswith("--") else os.path.expanduser(os.environ.get("RINFORZO_HOME", "~/.rinforzo") + "/usage.sqlite")
    home = os.path.dirname(os.path.abspath(db))
    cache_path = os.path.join(home, "openrouter-models.json")
    catalog, at, source = catalog_from_disk(cache_path)
    try:
        req = urllib.request.Request(URL, headers={"User-Agent": "Rinforzo/0.7.0"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            fresh = json.load(resp)["data"]
        catalog, at, source = fresh, int(datetime.now(timezone.utc).timestamp()), "openrouter"
        tmp = cache_path + ".tmp"
        with open(tmp, "w", encoding="utf8") as f: json.dump({"data": catalog, "at": at}, f)
        os.replace(tmp, cache_path)
    except Exception:
        pass
    totals = {}
    try:
        with sqlite3.connect(f"file:{db}?mode=ro", uri=True) as con:
            for model, inp, cached, out in con.execute("SELECT model, SUM(input + write_short + write_long), SUM(cached), SUM(output) FROM spent WHERE source='local' GROUP BY model"):
                totals[model] = (inp or 0, cached or 0, out or 0)
    except sqlite3.Error:
        pass
    config_path = os.path.join(home, "config.json")
    chosen = {}
    try:
        with open(config_path, encoding="utf8") as f:
            config = json.load(f)
        chosen = {key: m["openrouter"] for m in config.get("local", {}).get("models", []) if m.get("openrouter") for key in (m.get("model"), m.get("name"), m.get("id")) if key}
    except (OSError, ValueError, TypeError):
        pass
    rows, total = [], 0.0
    for model, (inp, cached, out) in sorted(totals.items()):
        r, matched, kind = rate_for(model, catalog, chosen.get(model))
        usd = round((inp * (r["input"] if r else 0) + cached * (r["cached"] if r else 0) + out * (r["output"] if r else 0)) / 1e6, 6) if r else None
        if usd is not None: total += usd
        rows.append({"model": model, "name": model, "matched": matched, "matchKind": kind, "rates": r, "input": inp, "cached": cached, "output": out, "usd": usd})
    print(json.dumps({"models": rows, "totalUsd": round(total, 6) if any(r["usd"] is not None for r in rows) else None, "source": source, "at": at}))
if __name__ == "__main__": main(sys.argv)
