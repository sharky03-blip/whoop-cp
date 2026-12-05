"""
WHOOP MCP server — gives Claude read-only access to your WHOOP data.

Setup (one time):
    python whoop_mcp.py auth      # asks for your Client ID/Secret, opens browser to log in

Then add this script to Claude Desktop (see README.md). Claude runs it automatically.

Your keys and tokens live in ~/.whoop_mcp/ on your own computer, readable only by you.
"""

import json
import os
import secrets
import statistics
import sys
import threading
import time
import webbrowser
from datetime import datetime, timedelta, timezone
from getpass import getpass
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse

import httpx
try:  # mcp SDK 2.x
    from mcp.server.mcpserver import MCPServer as FastMCP
except ImportError:  # mcp SDK 1.x
    from mcp.server.fastmcp import FastMCP

# ---------------------------------------------------------------- config

API_BASE = "https://api.prod.whoop.com/developer"
AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth"
TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token"
REDIRECT_URI = "http://localhost:8080/callback"
SCOPES = "read:recovery read:cycles read:workout read:sleep read:profile read:body_measurement offline"

CONFIG_DIR = Path.home() / ".whoop_mcp"
CONFIG_FILE = CONFIG_DIR / "config.json"   # client id + secret
TOKEN_FILE = CONFIG_DIR / "tokens.json"    # access + refresh tokens


def log(*args):
    # MCP talks over stdout, so anything human-readable goes to stderr.
    print(*args, file=sys.stderr)


def _write_private(path: Path, data: dict):
    CONFIG_DIR.mkdir(mode=0o700, exist_ok=True)
    path.write_text(json.dumps(data, indent=2))
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass  # Windows: permissions work differently, file is still in your user folder


def _read(path: Path) -> dict:
    if not path.exists():
        return {}
    return json.loads(path.read_text())


# ---------------------------------------------------------------- auth

def _save_tokens(tok: dict):
    tok["expires_at"] = time.time() + int(tok.get("expires_in", 3600)) - 60
    _write_private(TOKEN_FILE, tok)


def _token_request(data: dict) -> dict:
    cfg = _read(CONFIG_FILE)
    data = {**data, "client_id": cfg["client_id"], "client_secret": cfg["client_secret"]}
    r = httpx.post(TOKEN_URL, data=data, timeout=30)
    if r.status_code != 200:
        raise RuntimeError(f"WHOOP token request failed ({r.status_code}): {r.text}")
    return r.json()


def get_access_token() -> str:
    tok = _read(TOKEN_FILE)
    if not tok:
        raise RuntimeError("Not logged in. Run:  python whoop_mcp.py auth")
    if time.time() < tok.get("expires_at", 0):
        return tok["access_token"]
    # expired -> refresh
    new = _token_request({
        "grant_type": "refresh_token",
        "refresh_token": tok["refresh_token"],
        "scope": "offline",
    })
    new.setdefault("refresh_token", tok["refresh_token"])
    _save_tokens(new)
    return new["access_token"]


def run_auth():
    print("WHOOP MCP login\n")
    cfg = _read(CONFIG_FILE)
    if cfg:
        reuse = input("Found saved Client ID/Secret. Reuse them? [Y/n] ").strip().lower()
        if reuse == "n":
            cfg = {}
    if not cfg:
        cid = input("Paste your WHOOP Client ID: ").strip()
        csec = getpass("Paste your WHOOP Client Secret (hidden): ").strip()
        cfg = {"client_id": cid, "client_secret": csec}
        _write_private(CONFIG_FILE, cfg)

    state = secrets.token_urlsafe(16)
    result = {}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            q = parse_qs(urlparse(self.path).query)
            if urlparse(self.path).path != "/callback":
                self.send_response(404); self.end_headers(); return
            if q.get("state", [""])[0] != state:
                result["error"] = "State mismatch, try again."
            elif "error" in q:
                result["error"] = q.get("error_description", q["error"])[0]
            else:
                result["code"] = q.get("code", [""])[0]
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            msg = "Done! You can close this tab." if "code" in result else f"Error: {result.get('error')}"
            self.wfile.write(f"<h2>{msg}</h2>".encode())

        def log_message(self, *a):
            pass

    server = HTTPServer(("localhost", 8080), Handler)
    t = threading.Thread(target=server.handle_request, daemon=True)
    t.start()

    url = AUTH_URL + "?" + urlencode({
        "client_id": cfg["client_id"],
        "redirect_uri": REDIRECT_URI,
        "response_type": "code",
        "scope": SCOPES,
        "state": state,
    })
    print("\nOpening your browser to log in to WHOOP...")
    print("If it doesn't open, paste this link into your browser:\n" + url + "\n")
    webbrowser.open(url)
    t.join(timeout=300)
    server.server_close()

    if "code" not in result:
        sys.exit(f"Login failed: {result.get('error', 'timed out')}")

    tok = _token_request({
        "grant_type": "authorization_code",
        "code": result["code"],
        "redirect_uri": REDIRECT_URI,
    })
    _save_tokens(tok)
    print("Logged in. Tokens saved to", TOKEN_FILE)

    # quick sanity check
    try:
        prof = api_get("/v2/user/profile/basic")
        print(f"Connected as {prof.get('first_name', '')} {prof.get('last_name', '')}".strip())
    except Exception as e:
        print("Saved tokens, but test call failed:", e)


# ---------------------------------------------------------------- API helpers

def api_get(path: str, params: dict | None = None) -> dict:
    headers = {"Authorization": f"Bearer {get_access_token()}"}
    for attempt in range(3):
        r = httpx.get(API_BASE + path, headers=headers, params=params, timeout=30)
        if r.status_code == 429:  # rate limited
            time.sleep(2 * (attempt + 1))
            continue
        if r.status_code == 401 and attempt == 0:
            # token may have been revoked/expired early: force refresh once
            tok = _read(TOKEN_FILE)
            tok["expires_at"] = 0
            _write_private(TOKEN_FILE, tok)
            headers = {"Authorization": f"Bearer {get_access_token()}"}
            continue
        r.raise_for_status()
        return r.json()
    r.raise_for_status()
    return r.json()


def fetch_range(path: str, days: int, max_records: int = 500) -> list[dict]:
    """Pull every record in the last `days` days, following pagination."""
    end = datetime.now(timezone.utc)
    start = end - timedelta(days=days)
    params = {
        "start": start.isoformat().replace("+00:00", "Z"),
        "end": end.isoformat().replace("+00:00", "Z"),
        "limit": 25,
    }
    records: list[dict] = []
    while True:
        data = api_get(path, params)
        records.extend(data.get("records", []))
        nxt = data.get("next_token")
        if not nxt or len(records) >= max_records:
            break
        params["nextToken"] = nxt
    return records


def ms_to_h(ms) -> float | None:
    return round(ms / 3_600_000, 2) if isinstance(ms, (int, float)) else None


def day(ts: str | None) -> str | None:
    return ts[:10] if ts else None


def _clean_recovery(r: dict) -> dict:
    s = r.get("score") or {}
    return {
        "date": day(r.get("created_at")),
        "state": r.get("score_state"),
        "recovery_pct": s.get("recovery_score"),
        "hrv_ms": round(s["hrv_rmssd_milli"], 1) if s.get("hrv_rmssd_milli") else None,
        "resting_hr": s.get("resting_heart_rate"),
        "spo2_pct": s.get("spo2_percentage"),
        "skin_temp_c": s.get("skin_temp_celsius"),
        "calibrating": s.get("user_calibrating"),
    }


def _clean_sleep(r: dict) -> dict:
    s = r.get("score") or {}
    st = s.get("stage_summary") or {}
    in_bed = st.get("total_in_bed_time_milli")
    awake = st.get("total_awake_time_milli")
    asleep = (in_bed - awake) if isinstance(in_bed, int) and isinstance(awake, int) else None
    need = s.get("sleep_needed") or {}
    return {
        "date": day(r.get("end")),
        "start": r.get("start"),
        "end": r.get("end"),
        "nap": r.get("nap"),
        "hours_asleep": ms_to_h(asleep),
        "hours_in_bed": ms_to_h(in_bed),
        "light_h": ms_to_h(st.get("total_light_sleep_time_milli")),
        "deep_h": ms_to_h(st.get("total_slow_wave_sleep_time_milli")),
        "rem_h": ms_to_h(st.get("total_rem_sleep_time_milli")),
        "disturbances": st.get("disturbance_count"),
        "performance_pct": s.get("sleep_performance_percentage"),
        "consistency_pct": s.get("sleep_consistency_percentage"),
        "efficiency_pct": round(s["sleep_efficiency_percentage"], 1) if s.get("sleep_efficiency_percentage") else None,
        "respiratory_rate": round(s["respiratory_rate"], 1) if s.get("respiratory_rate") else None,
        "sleep_need_baseline_h": ms_to_h(need.get("baseline_milli")),
        "sleep_debt_h": ms_to_h(need.get("need_from_sleep_debt_milli")),
    }


def _clean_cycle(r: dict) -> dict:
    s = r.get("score") or {}
    return {
        "date": day(r.get("start")),
        "strain": round(s["strain"], 1) if s.get("strain") is not None else None,
        "calories": round(s["kilojoule"] / 4.184) if s.get("kilojoule") else None,
        "avg_hr": s.get("average_heart_rate"),
        "max_hr": s.get("max_heart_rate"),
        "steps": r.get("step_count"),
        "in_progress": r.get("end") is None,
    }


def _clean_workout(r: dict) -> dict:
    s = r.get("score") or {}
    zones = s.get("zone_durations") or {}
    start, end = r.get("start"), r.get("end")
    mins = None
    if start and end:
        try:
            a = datetime.fromisoformat(start.replace("Z", "+00:00"))
            b = datetime.fromisoformat(end.replace("Z", "+00:00"))
            mins = round((b - a).total_seconds() / 60)
        except ValueError:
            pass
    return {
        "date": day(start),
        "sport": r.get("sport_name") or r.get("sport_id"),
        "minutes": mins,
        "strain": round(s["strain"], 1) if s.get("strain") is not None else None,
        "avg_hr": s.get("average_heart_rate"),
        "max_hr": s.get("max_heart_rate"),
        "calories": round(s["kilojoule"] / 4.184) if s.get("kilojoule") else None,
        "distance_km": round(s["distance_meter"] / 1000, 2) if s.get("distance_meter") else None,
        "zone_minutes": {k.replace("_milli", ""): round(v / 60000) for k, v in zones.items() if isinstance(v, (int, float))} or None,
    }


def _stats(values: list) -> dict | None:
    v = [x for x in values if isinstance(x, (int, float))]
    if not v:
        return None
    out = {"avg": round(statistics.mean(v), 1), "min": round(min(v), 1), "max": round(max(v), 1), "n": len(v)}
    if len(v) >= 4:
        half = len(v) // 2
        # records come newest-first: compare recent half vs older half
        recent, older = statistics.mean(v[:half]), statistics.mean(v[half:])
        out["recent_vs_older"] = round(recent - older, 1)
    return out


# ---------------------------------------------------------------- MCP tools

mcp = FastMCP("whoop")


@mcp.tool()
def get_profile() -> dict:
    """Get the WHOOP user's basic profile and body measurements (height, weight, max heart rate)."""
    prof = api_get("/v2/user/profile/basic")
    try:
        body = api_get("/v2/user/measurement/body")
    except Exception:
        body = {}
    return {
        "name": f"{prof.get('first_name', '')} {prof.get('last_name', '')}".strip(),
        "email": prof.get("email"),
        "height_m": body.get("height_meter"),
        "weight_kg": body.get("weight_kilogram"),
        "max_heart_rate": body.get("max_heart_rate"),
    }


@mcp.tool()
def get_recovery(days: int = 7) -> list[dict]:
    """Daily recovery for the last N days: recovery %, HRV (ms), resting heart rate, SpO2, skin temp. Newest first."""
    return [_clean_recovery(r) for r in fetch_range("/v2/recovery", days)]


@mcp.tool()
def get_sleep(days: int = 7, include_naps: bool = False) -> list[dict]:
    """Sleep for the last N days: hours asleep, stages (light/deep/REM), performance, consistency, efficiency, sleep debt. Newest first."""
    out = [_clean_sleep(r) for r in fetch_range("/v2/activity/sleep", days)]
    return out if include_naps else [s for s in out if not s["nap"]]


@mcp.tool()
def get_strain(days: int = 7) -> list[dict]:
    """Daily strain (physiological cycles) for the last N days: day strain, calories, steps, avg/max heart rate. Newest first."""
    return [_clean_cycle(r) for r in fetch_range("/v2/cycle", days)]


@mcp.tool()
def get_workouts(days: int = 14) -> list[dict]:
    """Workouts for the last N days: sport, duration, strain, heart rate, calories, distance, minutes in each HR zone. Newest first."""
    return [_clean_workout(r) for r in fetch_range("/v2/activity/workout", days)]


@mcp.tool()
def get_today() -> dict:
    """Quick snapshot of today: latest recovery, last night's sleep, and today's strain so far."""
    rec = fetch_range("/v2/recovery", 2)
    slp = [s for s in fetch_range("/v2/activity/sleep", 2) if not s.get("nap")]
    cyc = fetch_range("/v2/cycle", 2)
    return {
        "recovery": _clean_recovery(rec[0]) if rec else None,
        "last_sleep": _clean_sleep(slp[0]) if slp else None,
        "strain_today": _clean_cycle(cyc[0]) if cyc else None,
    }


@mcp.tool()
def get_trends(days: int = 30) -> dict:
    """Summary stats over the last N days (default 30) for recovery, HRV, resting HR, sleep, and strain,
    including averages, ranges, how the recent half compares to the older half, and workout counts by sport.
    Use this for questions like 'how am I trending' or 'how was my month'."""
    rec = [_clean_recovery(r) for r in fetch_range("/v2/recovery", days)]
    slp = [s for s in (_clean_sleep(r) for r in fetch_range("/v2/activity/sleep", days)) if not s["nap"]]
    cyc = [_clean_cycle(r) for r in fetch_range("/v2/cycle", days)]
    wko = [_clean_workout(r) for r in fetch_range("/v2/activity/workout", days)]

    by_sport: dict[str, int] = {}
    for w in wko:
        by_sport[str(w["sport"])] = by_sport.get(str(w["sport"]), 0) + 1

    green = sum(1 for r in rec if (r["recovery_pct"] or 0) >= 67)
    red = sum(1 for r in rec if r["recovery_pct"] is not None and r["recovery_pct"] < 34)

    return {
        "period_days": days,
        "recovery_pct": _stats([r["recovery_pct"] for r in rec]),
        "green_days": green,
        "red_days": red,
        "hrv_ms": _stats([r["hrv_ms"] for r in rec]),
        "resting_hr": _stats([r["resting_hr"] for r in rec]),
        "hours_asleep": _stats([s["hours_asleep"] for s in slp]),
        "sleep_performance_pct": _stats([s["performance_pct"] for s in slp]),
        "sleep_consistency_pct": _stats([s["consistency_pct"] for s in slp]),
        "day_strain": _stats([c["strain"] for c in cyc if not c["in_progress"]]),
        "steps": _stats([c["steps"] for c in cyc if not c["in_progress"]]),
        "workouts_total": len(wko),
        "workouts_by_sport": by_sport,
        "note": "recent_vs_older = average of the most recent half of the period minus the older half (positive = going up).",
    }


# ---------------------------------------------------------------- entry point

if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "auth":
        run_auth()
    else:
        mcp.run()
