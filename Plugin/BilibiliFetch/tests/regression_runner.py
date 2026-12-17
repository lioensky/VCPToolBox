#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""BilibiliFetch 真机回归采集器（可复用，v2.4.1 / v2.4.2 同口径对比用）。

对固定的基准视频清单，以「真实插件入口」跑一次 stdio 调用：

    cwd = <plugin-dir>
    stdin = {"url": "https://www.bilibili.com/video/<BV>", "snapshots": "all"}
    argv  = [<python>, "BilibiliFetch.py"]

采集三类证据：
  1) 运行证据：wall time、退出码、stdout(JSON)、stderr(日志)、是否泄露 /pw= 凭据片段。
  2) 回执证据：格数 / 切点 / 画布尺寸 / 最长未采样空档 / 废帧剔除行 / 【视频智能分镜】段落全文。
  3) 图像证据：对产出的分镜网格 jpg 用 numpy 计算近黑死区指标
     （black_frac_total / bottom_black_area_frac / bottom_black_max_row_frac / max_black_run）。

产物：
  <OUTDIR>/report.json   每条 BV 一个 dict（外加 "_meta"）
  <OUTDIR>/report.md     人类可读表格
  <OUTDIR>/<BV>.jpg      本次新生成/修改的分镜网格
  <OUTDIR>/<BV>.stdout.json / <OUTDIR>/<BV>.stderr.log   原始流（便于事后取证）

用法：
  python3 tests/regression_runner.py \
      --plugin-dir <DIR> --out <OUTDIR> --tag <TAG> [--only BV1NRkbz7EjM,...]

设计约束：
  * 单条失败（网络抖动/超时/风控）不影响后续条目；只有「全部失败」才返回非零退出码。
  * 不写插件目录、不改插件源码；除 stdout 表格外不产出其他副作用。
  * 图像指标全部用 np.float32 计算，绝不做 uint8 相减（防下溢）。

近黑判据与音频带排除（两个版本必须同口径）：
  black        = max(R,G,B) < 16
  audio_cut    = 46px（图高 >= 200 时），否则 0
  body         = 去掉最底部 audio_cut 行后的图像
  bottom45     = body 的最底部 45%（按 body 高度计，避免彩色音频带稀释黑区占比）
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import traceback
from datetime import datetime

try:
    import numpy as np
    from PIL import Image
except Exception as exc:  # pragma: no cover - 环境缺依赖时直接报清楚
    print(f"[fatal] numpy/PIL 不可用: {exc}", file=sys.stderr)
    raise SystemExit(2)


# ---------------------------------------------------------------- 基准清单

# BV 号 -> 说明（仅用于报告可读性）
BASELINES = [
    ("BV1NRkbz7EjM", "55s 竖屏"),
    ("BV1pvsx6rEtC", "12s 短片"),
    ("BV14kCgziEbV", "60s"),
    ("BV1bdsG6SEgx", "281s 走轨1"),
]
BV_ORDER = [bv for bv, _ in BASELINES]
BV_NOTES = dict(BASELINES)

DEFAULT_PYTHON = sys.executable or "python3"
DEFAULT_TIMEOUT = 900

# 近黑阈值 / 音频带排除高度 / 死区行判据
BLACK_MAX_CHANNEL = 16.0
AUDIO_BAND_PX = 46
AUDIO_BAND_MIN_H = 200
BOTTOM_BAND_FRAC = 0.45
BLACK_ROW_THRESHOLD = 0.30


# ---------------------------------------------------------------- 小工具

def log(msg: str) -> None:
    """进度信息一律走 stderr，保证 stdout 只留给最终表格。"""
    print(msg, file=sys.stderr, flush=True)


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _grid_name_re(bvid: str) -> re.Pattern:
    """只认 smart_grid_<BV>_*.jpg 与 grid_<BV>_*.jpg。

    刻意排除 grid_single_<BV>_*ms.jpg（sample_stream_frames 的中间帧），
    否则会误把单帧当成最终分镜网格。
    """
    return re.compile(r"^(?:smart_grid|grid)_" + re.escape(bvid) + r"_\d+(?:_\d+)?\.jpg$")


def list_grids(img_dir: str, bvid: str) -> dict:
    """返回 {abs_path: (mtime_ns, size)}，目录不存在时返回空 dict。"""
    out = {}
    if not os.path.isdir(img_dir):
        return out
    rx = _grid_name_re(bvid)
    try:
        entries = list(os.scandir(img_dir))
    except OSError:
        return out
    for ent in entries:
        try:
            if not ent.is_file() or not rx.match(ent.name):
                continue
            st = ent.stat()
            out[ent.path] = (st.st_mtime_ns, st.st_size)
        except OSError:
            continue
    return out


def extract_json_object(text: str):
    """从 stdout 里取出插件输出的 JSON 对象（容忍前后杂讯）。"""
    if not text or not text.strip():
        return None
    try:
        return json.loads(text)
    except Exception:
        pass
    decoder = json.JSONDecoder()
    # 从后往前找，插件把 JSON 写在最后
    for idx in range(len(text) - 1, -1, -1):
        if text[idx] != "{":
            continue
        try:
            obj, _end = decoder.raw_decode(text, idx)
        except Exception:
            continue
        if isinstance(obj, dict):
            return obj
    return None


def collect_receipt(payload) -> str:
    """把 result.content 里所有 type=="text" 的片段拼成回执正文。"""
    if not isinstance(payload, dict):
        return ""
    result = payload.get("result")
    content = None
    if isinstance(result, dict):
        content = result.get("content")
    elif isinstance(result, list):
        content = result
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for part in content:
        if isinstance(part, dict) and part.get("type") == "text":
            txt = part.get("text")
            if isinstance(txt, str) and txt:
                parts.append(txt)
        elif isinstance(part, str):
            parts.append(part)
    return "\n".join(parts)


def _first_match(patterns, text: str):
    for pat in patterns:
        m = re.search(pat, text)
        if m:
            return m
    return None


def parse_receipt(receipt: str) -> dict:
    """抽取回执里的结构化字段。字段缺失一律给 None / ''，不抛异常。"""
    info = {
        "cells": None,
        "cuts": None,
        "size": None,
        "max_gap": None,
        "waste_line": "",
        "smart_section_lines": [],
        "duration_text": "",
        "snapshot_kind": "",
    }
    if not receipt:
        return info

    m = _first_match([
        r"【视频智能分镜】共\s*(\d+)\s*格",
        r"【视频分镜网格】共\s*(\d+)\s*格",
        r"共\s*(\d+)\s*格",
    ], receipt)
    if m:
        info["cells"] = int(m.group(1))

    m = _first_match([
        r"（切点\s*(\d+)\s*处）",
        r"切点\s*(\d+)\s*处",
    ], receipt)
    if m:
        info["cuts"] = int(m.group(1))

    m = _first_match([
        r"尺寸\s*(\d+)\s*[xX×]\s*(\d+)",
    ], receipt)
    if m:
        info["size"] = f"{int(m.group(1))}x{int(m.group(2))}"

    m = _first_match([
        r"最长未采样空档[：:]\s*([0-9]+(?:\.[0-9]+)?)\s*s",
    ], receipt)
    if m:
        info["max_gap"] = float(m.group(1))

    m = _first_match([r"废帧剔除[：:][^\n]*"], receipt)
    if m:
        info["waste_line"] = m.group(0).strip()

    m = _first_match([r"视频时长[：:][^\n]*"], receipt)
    if m:
        info["duration_text"] = m.group(0).strip()

    if "【视频智能分镜】" in receipt:
        info["snapshot_kind"] = "smart"
    elif "【视频分镜网格】" in receipt:
        info["snapshot_kind"] = "grid"

    info["smart_section_lines"] = _extract_section(receipt, "【视频智能分镜】")
    if not info["smart_section_lines"]:
        # 轨 1（长片总览）走的是 compose_timeline_grid，段落头是【视频分镜网格】
        info["smart_section_lines"] = _extract_section(receipt, "【视频分镜网格】")
    return info


# 属于智能分镜同一段落的续行前缀（由 _append_smart_lines 追加）
_SECTION_CONTINUATIONS = (
    "【PPT/文字运动】",
    "【底部音频包络】",
    "【建议单点精看】",
    "【视觉变化密集段】",
)


def _extract_section(receipt: str, header: str) -> list:
    """取 header 起始、到下一个空行/下一个大段落头为止的所有行。"""
    lines = receipt.splitlines()
    start = None
    for i, line in enumerate(lines):
        if header in line:
            start = i
            break
    if start is None:
        return []
    out = []
    for line in lines[start:]:
        stripped = line.strip()
        if not stripped:
            break
        if out and stripped.startswith("【") and not stripped.startswith(_SECTION_CONTINUATIONS):
            break
        out.append(line.rstrip())
    return out


def check_pw_leak(stdout_text: str) -> bool:
    """整份 stdout 是否含 /pw= 或 pw= 凭据片段。"""
    return ("/pw=" in stdout_text) or ("pw=" in stdout_text)


# ---------------------------------------------------------------- 图像指标

def image_metrics(path: str) -> dict:
    """近黑死区指标。全部 np.float32，禁止 uint8 相减。"""
    with Image.open(path) as im:
        rgb = im.convert("RGB")
        arr = np.asarray(rgb, dtype=np.uint8)

    h, w = int(arr.shape[0]), int(arr.shape[1])
    # 显式转 float32 再比较，避免 uint8 下溢 / 截断
    f = arr.astype(np.float32)
    black = f.max(axis=2) < BLACK_MAX_CHANNEL  # (h, w) bool

    audio_cut = AUDIO_BAND_PX if h >= AUDIO_BAND_MIN_H else 0
    body_h = max(1, h - audio_cut)
    body = black[:body_h, :]

    total_px = float(body_h * w)
    black_px = float(np.count_nonzero(body))
    black_frac_total = black_px / total_px if total_px else 0.0

    # 逐行近黑占比（行内黑像素数 / 行宽）
    row_frac = body.sum(axis=1, dtype=np.int64).astype(np.float32) / float(w)

    band_rows = int(round(body_h * BOTTOM_BAND_FRAC))
    band_rows = max(1, min(body_h, band_rows))
    band = black[body_h - band_rows:body_h, :]
    band_px = float(band_rows * w)
    bottom_black_area_frac = float(np.count_nonzero(band)) / band_px if band_px else 0.0
    band_row_frac = row_frac[body_h - band_rows:body_h]
    bottom_black_max_row_frac = float(band_row_frac.max()) if band_row_frac.size else 0.0

    # 整图（排除音频带）中近黑占比 > 0.30 的连续行最大高度
    hot = row_frac > BLACK_ROW_THRESHOLD
    max_run = 0
    run_start = -1
    run_end = -1
    cur_start = -1
    for y in range(body_h):
        if hot[y]:
            if cur_start < 0:
                cur_start = y
            length = y - cur_start + 1
            if length > max_run:
                max_run = length
                run_start = cur_start
                run_end = y
        else:
            cur_start = -1

    # 死区矩形刻画：最大死区行段内，最长的「连续 100% 近黑列」段（= 真实死区宽度）
    # 注意：不能用列集合的极值跨度，否则会把中间夹着亮内容的列也算进面积。
    span = {"x_min": None, "x_max": None, "width_px": 0}
    band_mean_black_px = 0
    if max_run:
        band = body[run_start:run_end + 1, :]
        band_mean_black_px = int(round(float(band.sum(axis=1, dtype=np.int64).mean())))
        col_all_black = band.all(axis=0)
        best_w = 0
        best_s = -1
        cur_s = -1
        for x in range(w):
            if col_all_black[x]:
                if cur_s < 0:
                    cur_s = x
                width = x - cur_s + 1
                if width > best_w:
                    best_w = width
                    best_s = cur_s
            else:
                cur_s = -1
        if best_w:
            span = {"x_min": int(best_s), "x_max": int(best_s + best_w - 1), "width_px": int(best_w)}

    return {
        "path": os.path.abspath(path),
        "width": w,
        "height": h,
        "audio_band_excluded_px": audio_cut,
        "body_height": body_h,
        "bottom_band_rows": band_rows,
        "black_frac_total": round(black_frac_total, 6),
        "bottom_black_area_frac": round(bottom_black_area_frac, 6),
        "bottom_black_max_row_frac": round(bottom_black_max_row_frac, 6),
        "max_black_run": {
            "height_px": int(max_run),
            "start_y": int(run_start) if max_run else None,
            "end_y": int(run_end) if max_run else None,
            "full_black_span": span,
            "band_mean_black_px_per_row": band_mean_black_px,
        },
        "black_rows_over_0_30": int(np.count_nonzero(hot)),
    }


# ---------------------------------------------------------------- 配置继承

def read_env_value(path: str, key: str) -> str:
    """从 config.env 读一个键（不打印、不落盘，仅注入子进程环境）。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith(key + "="):
                    val = line[len(key) + 1:].strip()
                    if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                        val = val[1:-1]
                    return val
    except OSError:
        return ""
    return ""


def resolve_config_env(plugin_dir: str, explicit: str | None) -> str:
    """定位用于继承 BILIBILI_COOKIE 的 config.env。

    生产环境里插件通过 script_dir/../../config.env 拿到凭据；快照目录放在 /tmp 下时
    这个相对路径会落空，因此这里显式回退到仓库根的 config.env，保证基线跑在与生产
    相同的「有 cookie」条件下。找不到就返回空串（无 cookie 跑）。
    """
    candidates = []
    if explicit:
        candidates.append(explicit)
    candidates.append(os.path.abspath(os.path.join(plugin_dir, "..", "..", "config.env")))
    candidates.append(os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "config.env")))
    for cand in candidates:
        if cand and os.path.isfile(cand):
            return cand
    return ""


# ---------------------------------------------------------------- 单条采集

def run_one(bvid: str, args, out_dir: str, python_exe: str, cookie: str) -> dict:
    plugin_dir = os.path.abspath(args.plugin_dir)
    img_dir = os.path.abspath(os.path.join(plugin_dir, "..", "..", "image", "bilibili", bvid))
    entry = os.path.join(plugin_dir, "BilibiliFetch.py")

    rec = {
        "bv": bvid,
        "note": BV_NOTES.get(bvid, ""),
        "tag": args.tag,
        "status": "error",
        "error": "",
        "returncode": None,
        "wall_seconds": None,
        "cells": None,
        "cuts": None,
        "size": None,
        "max_gap": None,
        "waste_line": "",
        "smart_section_lines": [],
        "duration_text": "",
        "snapshot_kind": "",
        "pw_leak": None,
        "image": None,
        "image_metrics": None,
        "grid_source": None,
        "image_dir": img_dir,
        "stdout_bytes": 0,
        "stderr_bytes": 0,
        "stderr_tail": [],
        "plugin_status": None,
        "plugin_error": "",
    }

    if not os.path.isfile(entry):
        rec["error"] = f"entry not found: {entry}"
        return rec

    before = list_grids(img_dir, bvid)
    started = time.time()
    payload = json.dumps({"url": f"https://www.bilibili.com/video/{bvid}", "snapshots": "all"})

    env = os.environ.copy()
    # 快照目录脱离仓库时，用 PYTHONPATH 让插件的本地导入仍然成立
    env["PYTHONPATH"] = plugin_dir + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env["PYTHONIOENCODING"] = "utf-8"
    if cookie:
        env["BILIBILI_COOKIE"] = cookie

    timed_out = False
    try:
        proc = subprocess.run(
            [python_exe, "BilibiliFetch.py"],
            cwd=plugin_dir,
            input=payload.encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            timeout=args.timeout,
        )
        stdout_b = proc.stdout or b""
        stderr_b = proc.stderr or b""
        rec["returncode"] = proc.returncode
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        stdout_b = exc.stdout or b""
        stderr_b = exc.stderr or b""
        if isinstance(stdout_b, str):
            stdout_b = stdout_b.encode("utf-8", "replace")
        if isinstance(stderr_b, str):
            stderr_b = stderr_b.encode("utf-8", "replace")
    except Exception as exc:
        rec["wall_seconds"] = round(time.time() - started, 2)
        rec["error"] = f"spawn failed: {exc}"
        rec["stderr_tail"] = traceback.format_exc().splitlines()[-20:]
        return rec

    rec["wall_seconds"] = round(time.time() - started, 2)
    rec["stdout_bytes"] = len(stdout_b)
    rec["stderr_bytes"] = len(stderr_b)

    stdout_text = stdout_b.decode("utf-8", "replace")
    stderr_text = stderr_b.decode("utf-8", "replace")
    rec["stderr_tail"] = [ln for ln in stderr_text.splitlines() if ln.strip()][-20:]
    rec["pw_leak"] = check_pw_leak(stdout_text)

    # 原始流落盘，便于事后取证（不写插件目录）
    try:
        with open(os.path.join(out_dir, f"{bvid}.stdout.json"), "w", encoding="utf-8") as f:
            f.write(stdout_text)
        with open(os.path.join(out_dir, f"{bvid}.stderr.log"), "w", encoding="utf-8") as f:
            f.write(stderr_text)
    except OSError as exc:
        log(f"  [warn] 原始流写盘失败: {exc}")

    if timed_out:
        rec["error"] = f"timeout after {args.timeout}s"
        return rec

    parsed = extract_json_object(stdout_text)
    if not isinstance(parsed, dict):
        rec["error"] = "stdout 无法解析为 JSON（可能崩溃或输出被污染）"
        return rec

    rec["plugin_status"] = parsed.get("status")
    if parsed.get("status") == "error":
        rec["plugin_error"] = str(parsed.get("error") or "")[:800]
        rec["error"] = f"plugin status=error: {rec['plugin_error'][:300]}"
        return rec

    receipt = collect_receipt(parsed)
    rec.update(parse_receipt(receipt))

    # 图片：运行前后对比，取本次新生成/修改里 mtime 最新的一张
    after = list_grids(img_dir, bvid)
    fresh = []
    for path, (mtime_ns, size) in after.items():
        prev = before.get(path)
        if prev is None or mtime_ns > prev[0]:
            fresh.append((mtime_ns, path))
    if not fresh:
        # 兜底：允许 mtime 精度导致的边界情况
        fresh = [(mtime_ns, p) for p, (mtime_ns, _s) in after.items()]
    if fresh:
        fresh.sort()
        mtime_ns, newest = fresh[-1]
        dest = os.path.join(out_dir, f"{bvid}.jpg")
        try:
            shutil.copy2(newest, dest)
            rec["grid_source"] = newest
            rec["grid_mtime_ns"] = int(mtime_ns)
            rec["image"] = dest
            rec["image_metrics"] = image_metrics(dest)
        except Exception as exc:
            rec["error"] = f"image copy/metrics failed: {exc}"
            return rec
    else:
        rec["error"] = f"未找到本次生成的分镜网格（目录 {img_dir}）"
        return rec

    if rec.get("cells") is None and not rec.get("smart_section_lines"):
        rec["error"] = "回执里未找到【视频智能分镜】段落"
        return rec

    rec["status"] = "ok"
    rec["error"] = ""
    return rec


# ---------------------------------------------------------------- 报告

def _is_wide(ch: str) -> bool:
    """东亚宽字符判定（表格对齐用，够用即可）。"""
    code = ord(ch)
    return (
        0x1100 <= code <= 0x115F
        or 0x2E80 <= code <= 0xA4CF
        or 0xAC00 <= code <= 0xD7A3
        or 0xF900 <= code <= 0xFAFF
        or 0xFE30 <= code <= 0xFE6F
        or 0xFF00 <= code <= 0xFF60
        or 0xFFE0 <= code <= 0xFFE6
        or 0x20000 <= code <= 0x3FFFD
    )


def _fmt(val, nd=4):
    if val is None:
        return "-"
    if isinstance(val, float):
        return f"{val:.{nd}f}"
    return str(val)


def write_reports(results: list, out_dir: str, args, python_exe: str, config_env: str) -> None:
    meta = {
        "tag": args.tag,
        "plugin_dir": os.path.abspath(args.plugin_dir),
        "out_dir": os.path.abspath(out_dir),
        "python": python_exe,
        "generated_at": _now_iso(),
        "timeout_s": args.timeout,
        "cookie_inherited": bool(config_env),
        "cookie_source": config_env or None,
        "black_threshold_max_channel": BLACK_MAX_CHANNEL,
        "audio_band_excluded_px": AUDIO_BAND_PX,
        "bottom_band_frac": BOTTOM_BAND_FRAC,
        "black_row_threshold": BLACK_ROW_THRESHOLD,
    }

    payload = {"_meta": meta}
    for rec in results:
        payload[rec["bv"]] = rec
    with open(os.path.join(out_dir, "report.json"), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    header = [
        "BV", "耗时s", "格数", "切点", "画布", "max_gap",
        "black_frac_total", "bottom_black_area_frac", "bottom_black_max_row_frac",
        "max_black_run", "pw泄露", "废帧剔除行", "status",
    ]
    rows = []
    for rec in results:
        m = rec.get("image_metrics") or {}
        run = m.get("max_black_run") or {}
        run_txt = "-"
        if run:
            if run.get("height_px"):
                run_txt = f"{run['height_px']}px@y{run['start_y']}-{run['end_y']}"
                sp = run.get("full_black_span") or {}
                if sp.get("width_px"):
                    run_txt += f" x{sp['x_min']}-{sp['x_max']}"
            else:
                run_txt = "0px"
        cells = rec.get("cells")
        rows.append([
            rec["bv"],
            _fmt(rec.get("wall_seconds"), 1),
            _fmt(cells),
            _fmt(rec.get("cuts")),
            rec.get("size") or "-",
            (f"{rec['max_gap']}" if rec.get("max_gap") is not None else "-"),
            _fmt(m.get("black_frac_total")),
            _fmt(m.get("bottom_black_area_frac")),
            _fmt(m.get("bottom_black_max_row_frac")),
            run_txt,
            ("YES" if rec.get("pw_leak") else ("no" if rec.get("pw_leak") is False else "-")),
            (rec.get("waste_line") or "-"),
            rec.get("status"),
        ])

    def render(cols, data):
        # 中文按双宽计，保证 markdown 表格在等宽字体下对齐
        def dw(text):
            width = 0
            for ch in str(text):
                width += 2 if _is_wide(ch) else 1
            return width

        def pad(text, width):
            return str(text) + " " * max(0, width - dw(text))

        widths = [dw(c) for c in cols]
        for row in data:
            for i, cell in enumerate(row):
                widths[i] = max(widths[i], dw(cell))
        line = "| " + " | ".join(pad(c, widths[i]) for i, c in enumerate(cols)) + " |"
        sep = "|" + "|".join("-" * (widths[i] + 2) for i in range(len(cols))) + "|"
        out = [line, sep]
        for row in data:
            out.append("| " + " | ".join(pad(cell, widths[i]) for i, cell in enumerate(row)) + " |")
        return out

    table = render(header, rows)

    md = [f"# BilibiliFetch 回归报告 — {args.tag}", ""]
    md.append(f"- 插件目录：`{meta['plugin_dir']}`")
    md.append(f"- 解释器：`{python_exe}`")
    md.append(f"- 生成时间：{meta['generated_at']}")
    md.append(f"- cookie 继承：{'是' if meta['cookie_inherited'] else '否'}"
              + (f"（来源 `{meta['cookie_source']}`）" if meta["cookie_source"] else ""))
    md.append(f"- 口径：近黑 `max(R,G,B) < {int(BLACK_MAX_CHANNEL)}`；排除底部音频带 "
              f"{AUDIO_BAND_PX}px（图高 < {AUDIO_BAND_MIN_H} 时不排除）；"
              f"底部带按 body 高度 {int(BOTTOM_BAND_FRAC * 100)}%；"
              f"死区行判据 行近黑占比 > {BLACK_ROW_THRESHOLD}")
    md.append("")
    md.extend(table)
    md.append("")
    md.append("## 单条明细")
    for rec in results:
        md.append("")
        md.append(f"### {rec['bv']} — {rec['note']} — {rec['status']}")
        md.append("")
        md.append(f"- wall：{rec.get('wall_seconds')}s，returncode={rec.get('returncode')}，"
                  f"plugin_status={rec.get('plugin_status')}，pw_leak={rec.get('pw_leak')}")
        if rec.get("grid_source"):
            md.append(f"- 网格文件：`{rec['grid_source']}` → `{rec.get('image')}`")
        if rec.get("image_metrics"):
            m2 = rec["image_metrics"]
            sp = (m2.get("max_black_run") or {}).get("full_black_span") or {}
            dz = (f"{m2['max_black_run']['height_px']}px @y{m2['max_black_run']['start_y']}-"
                  f"{m2['max_black_run']['end_y']}")
            mean_px = m2["max_black_run"].get("band_mean_black_px_per_row") or 0
            if mean_px:
                dz += f"，带内平均每行黑 {mean_px}px"
            if sp.get("width_px"):
                dz += (f"，保守全黑矩形 x{sp['x_min']}-{sp['x_max']}"
                       f"（{sp['width_px']}x{m2['max_black_run']['height_px']}"
                       f"={sp['width_px'] * m2['max_black_run']['height_px']}px²）")
            md.append(f"- 死区：{dz}")
            md.append(f"- 画布：{m2['width']}x{m2['height']}，排除音频带 {m2['audio_band_excluded_px']}px，"
                      f"bottom45 带 {m2['bottom_band_rows']} 行；行黑峰值 {m2['bottom_black_max_row_frac']}")
        if rec.get("error"):
            md.append(f"- 错误：{rec['error']}")
        if rec.get("smart_section_lines"):
            md.append("")
            md.append("```text")
            md.extend(rec["smart_section_lines"])
            md.append("```")
        if rec.get("stderr_tail") and rec["status"] != "ok":
            md.append("")
            md.append("stderr（末 20 行）：")
            md.append("")
            md.append("```text")
            md.extend(rec["stderr_tail"])
            md.append("```")

    with open(os.path.join(out_dir, "report.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(md) + "\n")

    print("\n".join(table))
    print()
    ok = sum(1 for r in results if r["status"] == "ok")
    print(f"[{args.tag}] {ok}/{len(results)} 条成功；报告：{os.path.join(out_dir, 'report.md')}")
    for rec in results:
        if rec["status"] != "ok":
            print(f"  ! {rec['bv']} FAILED: {rec['error']}", file=sys.stderr)


def recompute_metrics(args, out_dir: str, python_exe: str, config_env: str) -> int:
    """不重跑视频，仅用已落盘的 <OUTDIR>/<BV>.jpg + <BV>.stdout.json 刷新报告。

    用途：调了指标口径 / 回执解析 / 新增字段时，不必再打一遍 B 站就能刷新基线报告。
    """
    rp = os.path.join(out_dir, "report.json")
    if not os.path.isfile(rp):
        log(f"[fatal] 找不到 {rp}")
        return 2
    with open(rp, "r", encoding="utf-8") as f:
        prev = json.load(f)
    results = []
    for bv, rec in prev.items():
        if bv == "_meta" or not isinstance(rec, dict):
            continue
        # 1) 用落盘原始 stdout 重解析回执字段（不联网）
        stdout_path = os.path.join(out_dir, f"{bv}.stdout.json")
        if os.path.isfile(stdout_path):
            try:
                with open(stdout_path, "r", encoding="utf-8") as f:
                    text = f.read()
                parsed = extract_json_object(text)
                if isinstance(parsed, dict):
                    rec["pw_leak"] = check_pw_leak(text)
                    rec["plugin_status"] = parsed.get("status")
                    rec.update(parse_receipt(collect_receipt(parsed)))
            except Exception as exc:
                log(f"[warn] {bv} 回执重解析失败: {exc}")
        # 2) 用落盘 jpg 重算图像指标
        jpg = os.path.join(out_dir, f"{bv}.jpg")
        if os.path.isfile(jpg):
            try:
                rec["image_metrics"] = image_metrics(jpg)
            except Exception as exc:
                log(f"[warn] {bv} 指标重算失败: {exc}")
        results.append(rec)
    order = {bv: i for i, bv in enumerate(BV_ORDER)}
    results.sort(key=lambda r: order.get(r.get("bv"), 99))
    write_reports(results, out_dir, args, python_exe, config_env)
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="BilibiliFetch 真机回归采集器（v2.4.1/v2.4.2 同口径）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("--plugin-dir", required=True, help="插件目录（含 BilibiliFetch.py）")
    ap.add_argument("--out", required=True, help="产物目录")
    ap.add_argument("--tag", required=True, help="版本标签，如 v241 / v242")
    ap.add_argument("--only", default="", help="只跑指定 BV，逗号分隔")
    ap.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT, help="单条超时秒数（默认 900）")
    ap.add_argument("--python", default="", help=f"解释器（默认 {DEFAULT_PYTHON}，不存在则用当前解释器）")
    ap.add_argument("--config-env", default="", help="用于继承 BILIBILI_COOKIE 的 config.env 路径")
    ap.add_argument("--no-inherit-cookie", action="store_true", help="不注入 BILIBILI_COOKIE（无登录态跑）")
    ap.add_argument("--recompute-metrics", action="store_true",
                    help="不跑视频，仅用 <OUT>/<BV>.jpg 重算图像指标并重写报告")
    args = ap.parse_args(argv)

    plugin_dir = os.path.abspath(args.plugin_dir)
    out_dir = os.path.abspath(args.out)
    os.makedirs(out_dir, exist_ok=True)

    python_exe = args.python or (DEFAULT_PYTHON if os.path.isfile(DEFAULT_PYTHON) else sys.executable)
    if not os.path.isfile(python_exe):
        log(f"[fatal] 解释器不存在: {python_exe}")
        return 2

    targets = BV_ORDER
    if args.only.strip():
        wanted = [x.strip() for x in args.only.split(",") if x.strip()]
        unknown = [x for x in wanted if x not in BV_ORDER]
        if unknown:
            log(f"[warn] 未知 BV 将按原样尝试: {unknown}")
        targets = wanted

    config_env = "" if args.no_inherit_cookie else resolve_config_env(plugin_dir, args.config_env or None)
    cookie = read_env_value(config_env, "BILIBILI_COOKIE") if config_env else ""
    if config_env and not cookie:
        log(f"[warn] {config_env} 里没有 BILIBILI_COOKIE，按无 cookie 跑")

    log(f"[{args.tag}] plugin_dir={plugin_dir}")
    log(f"[{args.tag}] python={python_exe}")
    log(f"[{args.tag}] out={out_dir}")
    log(f"[{args.tag}] cookie_inherited={bool(cookie)}"
        + (f" source={config_env}" if config_env else ""))

    if args.recompute_metrics:
        log(f"[{args.tag}] recompute-metrics：不跑视频，仅重算指标")
        return recompute_metrics(args, out_dir, python_exe, config_env)

    results = []
    for i, bvid in enumerate(targets, 1):
        log(f"[{i}/{len(targets)}] {bvid} ({BV_NOTES.get(bvid, '')}) 开始 ...")
        try:
            rec = run_one(bvid, args, out_dir, python_exe, cookie)
        except Exception as exc:  # 任何意外都不能中断整轮
            rec = {
                "bv": bvid, "note": BV_NOTES.get(bvid, ""), "tag": args.tag,
                "status": "error", "error": f"runner exception: {exc}",
                "wall_seconds": None, "cells": None, "cuts": None, "size": None,
                "max_gap": None, "waste_line": "", "smart_section_lines": [],
                "pw_leak": None, "image": None, "image_metrics": None,
                "stderr_tail": traceback.format_exc().splitlines()[-20:],
            }
        results.append(rec)
        m = rec.get("image_metrics") or {}
        if rec["status"] == "ok":
            log(f"    ok  {rec['wall_seconds']}s cells={rec['cells']} cuts={rec['cuts']} "
                f"size={rec['size']} max_gap={rec['max_gap']} "
                f"bottom_area={m.get('bottom_black_area_frac')} "
                f"max_run={(m.get('max_black_run') or {}).get('height_px')}")
        else:
            log(f"    ERR {rec['error']}")

    write_reports(results, out_dir, args, python_exe, config_env)

    failed = [r for r in results if r["status"] != "ok"]
    if results and len(failed) == len(results):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
