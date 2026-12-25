"""Isolated 3-year cross-cycle research history archive (`gl_research_history.py`).

Stores 2024-01-01..2026-12-18 daily bars, daily_basic valuations, moneyflow large+extra-large
net inflow proxy, and HS300 index daily bars in `market_data/research_history_v1.sqlite`.

- Reuses existing local `kline_archive` and `daily_basic_*.json` before hitting Tushare.
- Never modifies existing JSON snapshots or real/paper account ledgers.
- Never prints or logs `TUSHARE_TOKEN`.
- Resumable via `fetch_log` table with polite exponential backoff on HTTP/rate errors.
"""
from __future__ import annotations

import json
import math
import os
import sqlite3
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path

import kline_archive

DB_FILENAME = "research_history_v1.sqlite"
TUSHARE_URL = "https://api.tushare.pro"


def _load_token(plugin_dir: Path) -> str:
    env_tok = os.environ.get("TUSHARE_TOKEN", "").strip()
    if env_tok:
        return env_tok
    env_path = plugin_dir / "config.env"
    if env_path.exists():
        for line in env_path.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            if k.strip() == "TUSHARE_TOKEN":
                tok = v.strip().strip('"').strip("'")
                if tok:
                    return tok
    raise RuntimeError("TUSHARE_TOKEN not found in env or config.env")


def _ts_call(token: str, api_name: str, params: dict, fields: str = "", max_retries: int = 4) -> dict:
    payload = {"api_name": api_name, "token": token, "params": params}
    if fields:
        payload["fields"] = fields
    body = json.dumps(payload).encode("utf-8")
    last_exc = None
    for attempt in range(max_retries):
        try:
            req = urllib.request.Request(
                TUSHARE_URL,
                data=body,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = json.loads(resp.read().decode("utf-8"))
            code = raw.get("code")
            if code == 0:
                return raw.get("data") or {"fields": [], "items": []}
            msg = str(raw.get("msg") or "")
            if code == 40203 or "没有接口访问权限" in msg:
                raise RuntimeError(f"permission_denied:{api_name}")
            # Rate limit or transient server error
            last_exc = RuntimeError(f"tushare_error:{api_name}:code={code}")
            time.sleep(1.5 * (2 ** attempt))
        except Exception as exc:
            if "permission_denied:" in str(exc):
                raise
            last_exc = exc
            time.sleep(1.2 * (2 ** attempt))
    raise RuntimeError(f"fetch_failed:{api_name}:{params}:{type(last_exc).__name__}")


def init_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS daily (
            trade_date TEXT NOT NULL,
            ts_code TEXT NOT NULL,
            open REAL,
            high REAL,
            low REAL,
            close REAL,
            pre_close REAL,
            vol REAL,
            amount REAL,
            PRIMARY KEY (trade_date, ts_code)
        );
        CREATE TABLE IF NOT EXISTS daily_basic (
            trade_date TEXT NOT NULL,
            ts_code TEXT NOT NULL,
            total_mv REAL,
            circ_mv REAL,
            pe_ttm REAL,
            pb REAL,
            PRIMARY KEY (trade_date, ts_code)
        );
        DROP INDEX IF EXISTS idx_daily_basic_ts_date;
        CREATE INDEX IF NOT EXISTS idx_daily_basic_ts_date_cov
            ON daily_basic(ts_code, trade_date, pe_ttm, pb);
        CREATE TABLE IF NOT EXISTS moneyflow (
            trade_date TEXT NOT NULL,
            ts_code TEXT NOT NULL,
            net_mf_amount REAL,
            PRIMARY KEY (trade_date, ts_code)
        );
        CREATE TABLE IF NOT EXISTS hs300_daily (
            trade_date TEXT PRIMARY KEY,
            open REAL,
            high REAL,
            low REAL,
            close REAL,
            pre_close REAL,
            pct_chg REAL
        );
        CREATE TABLE IF NOT EXISTS fetch_log (
            kind TEXT NOT NULL,
            trade_date TEXT NOT NULL,
            rows INTEGER NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            PRIMARY KEY (kind, trade_date)
        );
        """
    )
    conn.commit()
    return conn


def _f(val) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        x = float(val)
        return x if math.isfinite(x) else None
    except (TypeError, ValueError):
        return None


def ingest_local_snapshots(conn: sqlite3.Connection, md: Path) -> dict:
    """Ingest existing local kline_archive daily & daily_basic files (no network)."""
    now_iso = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    done_daily = {
        r[0] for r in conn.execute("SELECT trade_date FROM fetch_log WHERE kind='daily'").fetchall()
    }
    ingested_daily = 0
    for day in kline_archive.days(md):
        if day in done_daily:
            continue
        doc = kline_archive.read(md, day, "daily")
        if not isinstance(doc, dict):
            continue
        fields = doc.get("fields", [])
        if not {"ts_code", "open", "high", "low", "close", "pre_close", "vol", "amount"}.issubset(fields):
            continue
        idxs = [fields.index(k) for k in ("ts_code", "open", "high", "low", "close", "pre_close", "vol", "amount")]
        rows = [
            (day, r[idxs[0]], _f(r[idxs[1]]), _f(r[idxs[2]]), _f(r[idxs[3]]),
             _f(r[idxs[4]]), _f(r[idxs[5]]), _f(r[idxs[6]]), _f(r[idxs[7]]))
            for r in doc.get("items", [])
            if isinstance(r, (list, tuple)) and len(r) == len(fields) and r[idxs[0]]
        ]
        if rows:
            conn.executemany(
                "INSERT OR REPLACE INTO daily VALUES (?,?,?,?,?,?,?,?,?)", rows
            )
            conn.execute(
                "INSERT OR REPLACE INTO fetch_log VALUES ('daily', ?, ?, 'local_kline_archive', ?)",
                (day, len(rows), now_iso),
            )
            ingested_daily += 1

    # Note: local daily_basic_*.json only has `pe` (not `pe_ttm`/`pb`), so we only skip if already fetched from Tushare
    conn.commit()
    return {"ingested_daily_days": ingested_daily}


def _fetch_one(token: str, kind: str, day: str) -> tuple[str, str, list[tuple]]:
    if kind == "daily":
        fields = "ts_code,open,high,low,close,pre_close,vol,amount"
        data = _ts_call(token, "daily", {"trade_date": day}, fields)
        flds = data["fields"]
        idxs = [flds.index(k) for k in fields.split(",")]
        rows = [
            (day, r[idxs[0]], _f(r[idxs[1]]), _f(r[idxs[2]]), _f(r[idxs[3]]),
             _f(r[idxs[4]]), _f(r[idxs[5]]), _f(r[idxs[6]]), _f(r[idxs[7]]))
            for r in data["items"] if r[idxs[0]]
        ]
        return kind, day, rows

    if kind == "daily_basic":
        fields = "ts_code,total_mv,circ_mv,pe_ttm,pb"
        data = _ts_call(token, "daily_basic", {"trade_date": day}, fields)
        flds = data["fields"]
        idxs = [flds.index(k) for k in fields.split(",")]
        rows = [
            (day, r[idxs[0]], _f(r[idxs[1]]), _f(r[idxs[2]]), _f(r[idxs[3]]), _f(r[idxs[4]]))
            for r in data["items"] if r[idxs[0]]
        ]
        return kind, day, rows

    if kind == "moneyflow":
        fields = "ts_code,buy_lg_amount,sell_lg_amount,buy_elg_amount,sell_elg_amount"
        data = _ts_call(token, "moneyflow", {"trade_date": day}, fields)
        flds = data["fields"]
        idxs = [flds.index(k) for k in fields.split(",")]
        rows = []
        for r in data["items"]:
            ts_code = r[idxs[0]]
            if not ts_code:
                continue
            b_lg = _f(r[idxs[1]]) or 0.0
            s_lg = _f(r[idxs[2]]) or 0.0
            b_elg = _f(r[idxs[3]]) or 0.0
            s_elg = _f(r[idxs[4]]) or 0.0
            rows.append((day, ts_code, (b_lg + b_elg) - (s_lg + s_elg)))
        return kind, day, rows

    raise ValueError(f"unknown kind: {kind}")


def build_archive(
    plugin_dir: str | Path,
    *,
    start_date: str = "20240101",
    end_date: str = "20261218",
    workers: int = 8,
    hs300_start: str = "20231001",
) -> dict:
    """Build or resume the 3-year isolated research SQLite archive."""
    plugin = Path(plugin_dir)
    md = plugin / "market_data"
    db_path = md / DB_FILENAME
    conn = init_db(db_path)

    local_info = ingest_local_snapshots(conn, md)
    token = _load_token(plugin)
    now_iso = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")

    # Fetch trading calendar
    cal_data = _ts_call(
        token, "trade_cal",
        {"exchange": "SSE", "start_date": start_date, "end_date": end_date, "is_open": "1"},
        "cal_date",
    )
    cal_i = cal_data["fields"].index("cal_date")
    open_days = sorted({str(r[cal_i]) for r in cal_data["items"] if r[cal_i]})

    # Fetch HS300 index history
    hs_fields = "trade_date,open,high,low,close,pre_close,pct_chg"
    hs_data = _ts_call(
        token, "index_daily",
        {"ts_code": "000300.SH", "start_date": hs300_start, "end_date": end_date},
        hs_fields,
    )
    hf = hs_data["fields"]
    h_idx = [hf.index(k) for k in hs_fields.split(",")]
    hs_rows = [
        (str(r[h_idx[0]]), _f(r[h_idx[1]]), _f(r[h_idx[2]]), _f(r[h_idx[3]]),
         _f(r[h_idx[4]]), _f(r[h_idx[5]]), _f(r[h_idx[6]]))
        for r in hs_data["items"] if r[h_idx[0]]
    ]
    conn.executemany("INSERT OR REPLACE INTO hs300_daily VALUES (?,?,?,?,?,?,?)", hs_rows)
    conn.commit()

    # Build task list of missing (kind, trade_date)
    tasks: list[tuple[str, str]] = []
    for kind in ("daily", "daily_basic", "moneyflow"):
        done = {
            r[0] for r in conn.execute(
                "SELECT trade_date FROM fetch_log WHERE kind=? AND rows > 0", (kind,)
            ).fetchall()
        }
        for d in open_days:
            if d not in done:
                tasks.append((kind, d))

    print(
        f"OPEN_DAYS={len(open_days)} HS300_ROWS={len(hs_rows)} "
        f"LOCAL_DAILY_INGESTED={local_info['ingested_daily_days']} PENDING_API_TASKS={len(tasks)}",
        flush=True,
    )

    fetched_ok = 0
    failed_tasks: list[tuple[str, str, str]] = []
    consecutive_failures = 0
    insert_sql = {
        "daily": "INSERT OR REPLACE INTO daily VALUES (?,?,?,?,?,?,?,?,?)",
        "daily_basic": "INSERT OR REPLACE INTO daily_basic VALUES (?,?,?,?,?,?)",
        "moneyflow": "INSERT OR REPLACE INTO moneyflow VALUES (?,?,?)",
    }

    t0 = time.time()
    if tasks:
        with ThreadPoolExecutor(max_workers=max(1, int(workers))) as ex:
            fut_map = {ex.submit(_fetch_one, token, k, d): (k, d) for k, d in tasks}
            batch_cnt = 0
            for fut in as_completed(fut_map):
                k, d = fut_map[fut]
                try:
                    kind, day, rows = fut.result()
                    if rows:
                        conn.executemany(insert_sql[kind], rows)
                        conn.execute(
                            "INSERT OR REPLACE INTO fetch_log VALUES (?, ?, ?, 'tushare', ?)",
                            (kind, day, len(rows), now_iso),
                        )
                    fetched_ok += 1
                    consecutive_failures = 0
                    batch_cnt += 1
                    if batch_cnt >= 30:
                        conn.commit()
                        batch_cnt = 0
                        elapsed = time.time() - t0
                        print(
                            f"PROGRESS {fetched_ok}/{len(tasks)} fails={len(failed_tasks)} elapsed={elapsed:.1f}s",
                            flush=True,
                        )
                except Exception as exc:
                    failed_tasks.append((k, d, type(exc).__name__ + ":" + str(exc)[:40]))
                    consecutive_failures += 1
                    if consecutive_failures >= 15:
                        print("ABORT_TOO_MANY_CONSECUTIVE_FAILURES", file=sys.stderr, flush=True)
                        conn.commit()
                        break
            conn.commit()

    # Continuity verification on sampled boundary pairs across 2024..2026
    sample_indices = sorted({1, len(open_days) // 4, len(open_days) // 2, (len(open_days) * 3) // 4, len(open_days) - 1})
    continuity_checks = []
    for si in sample_indices:
        if si <= 0 or si >= len(open_days):
            continue
        prev_d, cur_d = open_days[si - 1], open_days[si]
        prev_map = {
            r[0]: r[1] for r in conn.execute("SELECT ts_code, close FROM daily WHERE trade_date=?", (prev_d,))
        }
        cur_rows = conn.execute("SELECT ts_code, pre_close FROM daily WHERE trade_date=?", (cur_d,)).fetchall()
        matched = total = 0
        for code, pc in cur_rows:
            p_close = prev_map.get(code)
            if p_close is None or pc is None:
                continue
            total += 1
            if abs(pc - p_close) <= 0.02:
                matched += 1
        rate = round(matched / total * 100.0, 2) if total else 0.0
        continuity_checks.append({"pair": f"{prev_d}->{cur_d}", "matched": matched, "total": total, "rate_pct": rate})

    counts = {
        tbl: conn.execute(f"SELECT COUNT(DISTINCT trade_date) FROM {tbl}").fetchone()[0]
        for tbl in ("daily", "daily_basic", "moneyflow", "hs300_daily")
    }
    db_size_mb = round(db_path.stat().st_size / (1024 * 1024), 2)
    conn.close()

    summary = {
        "status": "ok" if not failed_tasks else "partial",
        "db_path": str(db_path),
        "db_size_mb": db_size_mb,
        "open_days_expected": len(open_days),
        "table_days": counts,
        "fetched_ok": fetched_ok,
        "failed_count": len(failed_tasks),
        "failed_sample": failed_tasks[:10],
        "continuity_checks": continuity_checks,
        "elapsed_sec": round(time.time() - t0, 2),
    }
    return summary


def load_research_bundle(
    plugin_dir: str | Path,
    *,
    start_date: str = "20240101",
    end_date: str = "20261218",
) -> dict:
    """Load the SQLite archive into compact in-memory dicts for fast multi-experiment replay."""
    md = Path(plugin_dir) / "market_data"
    db_path = md / DB_FILENAME
    if not db_path.exists():
        raise FileNotFoundError(f"missing research db: {db_path}")

    conn = sqlite3.connect(str(db_path))
    days = [
        r[0] for r in conn.execute(
            "SELECT DISTINCT trade_date FROM daily WHERE trade_date BETWEEN ? AND ? ORDER BY trade_date",
            (start_date, end_date),
        ).fetchall()
    ]
    day_index = {d: i for i, d in enumerate(days)}

    bars_by_day: list[dict[str, tuple]] = [{} for _ in days]
    for td, code, o, h, l, c, pc, v, a in conn.execute(
        "SELECT trade_date, ts_code, open, high, low, close, pre_close, vol, amount FROM daily WHERE trade_date BETWEEN ? AND ?",
        (start_date, end_date),
    ):
        if o is None or h is None or l is None or c is None or o <= 0 or c <= 0:
            continue
        i = day_index[td]
        bars_by_day[i][code] = (o, h, l, c, pc if (pc and pc > 0) else c, v or 0.0, a or 0.0)

    basic_by_day: list[dict[str, tuple]] = [{} for _ in days]
    for td, code, tmv, cmv, pe_ttm, pb in conn.execute(
        "SELECT trade_date, ts_code, total_mv, circ_mv, pe_ttm, pb FROM daily_basic WHERE trade_date BETWEEN ? AND ?",
        (start_date, end_date),
    ):
        i = day_index.get(td)
        if i is None:
            continue
        basic_by_day[i][code] = (tmv or 0.0, cmv or 0.0, pe_ttm, pb)

    mf_by_day: list[dict[str, float]] = [{} for _ in days]
    for td, code, net_mf in conn.execute(
        "SELECT trade_date, ts_code, net_mf_amount FROM moneyflow WHERE trade_date BETWEEN ? AND ?",
        (start_date, end_date),
    ):
        i = day_index.get(td)
        if i is None:
            continue
        mf_by_day[i][code] = net_mf or 0.0

    hs300_by_day = {
        r[0]: r[1] for r in conn.execute("SELECT trade_date, close FROM hs300_daily ORDER BY trade_date")
        if r[1] and r[1] > 0
    }
    conn.close()

    stock_to_l1: dict[str, str] = {}
    l1_set: set[str] = set()
    mem_path = md / "sw2021_members_cache.json"
    if mem_path.exists():
        doc = json.loads(mem_path.read_text(encoding="utf-8"))
        fields = doc.get("fields", [])
        l1_i = fields.index("l1_code")
        ts_i = fields.index("ts_code")
        for row in doc.get("items", []):
            l1 = str(row[l1_i] or "").strip()
            ts = str(row[ts_i] or "").strip()
            if l1 and ts:
                stock_to_l1[ts] = l1
                l1_set.add(l1)

    return {
        "days": days,
        "day_index": day_index,
        "bars_by_day": bars_by_day,
        "basic_by_day": basic_by_day,
        "mf_by_day": mf_by_day,
        "hs300_by_day": hs300_by_day,
        "stock_to_l1": stock_to_l1,
        "l1_codes": sorted(l1_set),
    }


if __name__ == "__main__":
    summary = build_archive(Path(__file__).resolve().parent, workers=8)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
