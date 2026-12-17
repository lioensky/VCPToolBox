#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
vision_engine.py — BilibiliFetch 智能视觉分镜核（Python + NumPy + Pillow）。

融合两大无模型算法体系：
1. dsh-video-storyboard：HSV 环形色差 + r=2 运动补偿 + 亮度/黑边归一 + 0.4s 叠化 +
   五阶段 cuts 编排 + flash 打标不删刀 + 30fps 归一化密度卷积与 5% 施密特滞回 +
   绝对阈值变化量积分 + 静态长镜头兜底 + UNIT=840 保序行级 DP 装箱 + ebur128 音频包络。
2. dsh-video-vision：12×7 亮度/色度 5 类跳变分类（过滤 overlay/light/noise）+
   无切点 PPT「文字运动」检测 + 5×5 积分图 inkFraction 可读性缩放提示。
3. B 站雪碧图智能筛帧：零视频流带宽下剔除黑屏/低方差废帧、分段保底 + 最大视觉差异选帧，
   并输出视觉高密段与最长未采样空档。
"""

from __future__ import annotations

import logging
import math
import os
import re
import shutil
import subprocess
from functools import lru_cache
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

# ============================================================================
# 一、常量表（与上游源码 1:1 对齐）
# ============================================================================

# --- storyboard/scan.js ---
SCAN_W = 64
SCAN_H = 36
FP_W = 16
FP_H = 9
DEFAULT_THRESHOLD = 15.0
MIN_CUT_SCORE = 12.0
HUE_WEIGHT = 1.0
SAT_WEIGHT = 1.0
VAL_WEIGHT = 1.0
REF_V = 160.0
GAIN_MAX = 3.0
V_FLOOR = 40.0
BAR_MEAN = 16.0
BAR_MAX = 24.0
BAR_CAP = 0.35
LONG_SEC = 0.4

# --- storyboard/cuts.js ---
STILL_PER_SEC = 0.1
STILL_MIN_ABS = {'abs': 4.0, 'mc': 25.0}
ONE_SHEET_CAP = 56
# --- storyboard/scan.js refineCutsByWindow（爆点细扫） ---
MIN_REFINE_SCORE = 25.0
PER_FRAME_MEAN = 30.0

# --- storyboard/flash.js ---
PULSE_MIN = 20.0
NV_MAX = 8.0
CORR_MIN = 0.85
DELTA_SEC = 0.24
DX_RANGE = 8

# --- storyboard/tiers.js ---
LEVEL_THRESHOLDS = (0.0085, 0.02, 0.03, 0.04, 0.06, 0.08, 0.1)
PERCEPTUAL_THRESHOLDS = (0.0111, 0.0163, 0.0239, 0.0351, 0.0516, 0.0757, 0.1111)
TIER_CURVES = {'docx': LEVEL_THRESHOLDS, 'perceptual': PERCEPTUAL_THRESHOLDS}
HYSTERESIS = 0.05
INTEGRAL_FRAMES = 100
SMOOTH_FRAMES = 50
BASE_FPS = 30.0
TIER_MIN = 1
TIER_MAX = 8
INTEGRAL_REF_SCORE = 4.0
INTEGRAL_BASE_FPS = BASE_FPS
STATIC_SHOT_MAX_SEC = 30.0
STATIC_SHOT_MAX_FRAMES = 8
STATIC_SHOT_MIN_SEC = 60.0
MARK_BOOST = 3

STRATEGIES = {
    'full':     {'bump': -1, 'floor': 1},
    'standard': {'bump': 0,  'floor': 2},
    'compact':  {'bump': 1},
    'native':   {'bump': 0},
    'skim':     {'fixed': 8, 'no_integral': True, 'default_scan_gap': 0.35},
    'brief':    {'fixed': 8, 'no_integral': True, 'fit_one_sheet': True},
}
BIN_COST = {
    'full': 0.55,
    'standard': 1.02,
    'compact': 1.5,
    'native': 1.02,
    'skim': 2.5,
    'brief': 2.5,
}
DEFAULT_STRATEGY = 'compact'
DEFAULT_BIN_COST = BIN_COST['standard']

# --- storyboard/pack.js ---
UNIT = 840
DEFAULT_GROW = (3, 4, 5, 6, 7, 8)
DEFAULT_STRETCH = 0.3
FREE = 0
DEFAULT_CROP = {'cropX': 0.0, 'cropY': 0.0}

# --- vision/scan.js ---
VISION_W = 96
VISION_H = 54
BLOCK_COLS = 12
BLOCK_ROWS = 7
VISION_DEFAULTS = {
    'block_delta': 14.0,
    'same_dist': 6.0,
    'same_frac': 0.85,
    'active_luma': 12.0,
    'light_chroma_same': 0.88,
    'light_uniform': 0.45,
    'light_min_delta': 9.0,
    'event_min_frac': 0.10,
    'cut_min_frac': 0.35,
    'cut_escape': 4.0,
    'cut_escape_frac': 0.20,
    'micro_min_frac': 0.005,
    'micro_max_frac': 0.15,
    'micro_min_events': 3,
    'micro_max_density': 0.15,
    'micro_top_share': 0.75,
    'micro_min_duration': 20.0,
    # layout.js LAYOUT_DEFAULTS: markMinSeconds=1.5, markMaxMarks=24
    'micro_min_mark_gap': 1.5,
    'micro_max_marks': 24,
}

# --- vision/detail.js ---
ZOOM_MIN_SCALE = 3.4
ZOOM_MIN_INK = 0.004

# --- v2.4.0 AKS (Adaptive Keyframe Selection) 无模型版常量 ---
AKS_MAX_DEPTH = 4
AKS_T1 = 0.45                # mean_dif 收口阈值（HSV 归一化得分）
AKS_MIN_GAP_BASE = 2.0       # 最小间距下限（秒）
AKS_MAX_GAP_CAP_HIGH = 30.0  # max_gap_cap 上限（秒，满足 <=30s 验收线）
AKS_MAX_GAP_CAP_FLOOR = 24.0 # max_gap_cap 下限（秒）

# --- v2.4.1 轨1 AKS 注意力融合 + 过渡帧降权常量 ---
ATTENTION_SIGMA_SEC = 3.0          # pbp / 弹幕密度对齐核宽（秒，±3σ 截断）
ATTENTION_WEIGHT_PBP = 0.16        # pbp 高能曲线权重（单独可用时）
ATTENTION_WEIGHT_DANMAKU = 0.16    # 弹幕时间密度权重（单独可用时）
# 两者同时可用时总权重 0.32（落在验收要求的 0.25~0.35 区间），HSV 视觉变化分仍占 68%。
TRANSITION_STRUCTURE_FLOOR = 0.040  # 空间梯度能量下限（Y 归一化 0~1）
TRANSITION_HF_FLOOR = 0.030         # 高频（拉普拉斯）能量下限
TRANSITION_SAT_FLOOR = 0.35         # 高饱和判定
TRANSITION_HUE_CONC_FLOOR = 0.60    # 单一色相集中度判定
TRANSITION_HUE_GRAD_CAP = 0.070     # 单一色相主导时允许的空间梯度上限（避免误伤多彩实景）
TRANSITION_FACTOR_BASE = 0.75       # 温和降权上限
TRANSITION_FACTOR_MIN = 0.55        # 温和降权下限（绝不硬删除）

# --- v2.4.2 轨 2 抗水印黑屏/白屏废帧判据（裁边 + 中心区有效亮度分布）---
WASTE_BORDER_CROP = 0.13        # 四边各裁 13%（落在 12%~15% 验收区间内）
WASTE_NONBLACK_LUMA = 20.0      # 中心区「非黑」亮度阈值（0~255）
WASTE_NONBLACK_RATIO = 0.04     # 中心区非黑像素占比低于 4% 视为纯黑底（3%~5% 区间）
WASTE_DARK_P95 = 22.0           # 中心区 95 分位亮度低于 22 视为整体压黑
WASTE_FLAT_STD = 6.0            # 中心区最大通道标准差低于 6.0 视为无结构
WASTE_FLAT_STD_LOOSE = 8.0      # 稀疏亮点（星点/烛光）宽松判据，避免误杀夜景
WASTE_BRIGHT_P5 = 238.0         # 中心区 5 分位亮度高于 238 视为纯白屏
WASTE_BRIGHT_P5_LOOSE = 225.0   # 稀疏暗点纯白屏宽松判据
WASTE_SEARCH_SEC = 8.0          # 废帧外搜最近有效帧的最大回溯窗口（秒）

# --- v2.4.2 轨 2 行级装箱死区治理 ---
PACK_ROW_RATIO_CAP = 1.45       # 同行最大/最小格高落差上限（超出即视为低填充行）
PACK_ROW_FILL_TRIGGER = 0.85    # 行有效填充率低于此值才启用「紧凑等高行」候选/等档对齐
PACK_DEAD_WEIGHT = 0.30         # 行内死区（黑区）面积惩罚权重（DP 评分）
PACK_LAST_ROW_DEAD_WEIGHT = 0.30  # 末行垂直死区额外惩罚权重（> PACK_DEAD_WEIGHT 才生效）
PACK_LAST_ROW_FILL_MIN = 0.97   # 行填充率已达此值则不再做等档对齐（避免无意义扰动）
PACK_LAST_ROW_EQUALIZE = True   # 低填充行（含末行）允许对齐为等宽等高行

# --- storyboard/audio.js ---
LUFS_FLOOR = -70.0
SILENCE_DB = -40.0
SILENCE_MIN = 0.6

_FONT_CANDIDATES = (
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    'C:/Windows/Fonts/arialbd.ttf',
    'C:/Windows/Fonts/arial.ttf',
)


# ============================================================================
# 二、工具函数与单遍流解码
# ============================================================================

def _format_tc(seconds: float) -> str:
    total = int(max(0.0, float(seconds)))
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    return f'{h:02d}:{m:02d}:{s:02d}' if h else f'{m:02d}:{s:02d}'


def _load_font(size: int):
    for p in _FONT_CANDIDATES:
        try:
            if os.path.isfile(p):
                return ImageFont.truetype(p, size)
        except Exception:
            continue
    try:
        return ImageFont.load_default()
    except Exception:
        return None


def _downsample_96x54_to_64x36(rgb96: np.ndarray) -> np.ndarray:
    """精确 3:2 面积重采样：(N, 54, 96, 3) -> (N, 36, 64, 3) float32。"""
    f = rgb96.astype(np.float32)
    n = f.shape[0]
    # 高度 54 -> 36 (每 3 行压成 2 行)
    fh = f.reshape(n, 18, 3, 96, 3)
    h0 = (2.0 * fh[:, :, 0] + fh[:, :, 1]) / 3.0
    h1 = (fh[:, :, 1] + 2.0 * fh[:, :, 2]) / 3.0
    mid = np.stack((h0, h1), axis=2).reshape(n, 36, 96, 3)
    # 宽度 96 -> 64 (每 3 列压成 2 列)
    fw = mid.reshape(n, 36, 32, 3, 3)
    w0 = (2.0 * fw[:, :, :, 0] + fw[:, :, :, 1]) / 3.0
    w1 = (fw[:, :, :, 1] + 2.0 * fw[:, :, :, 2]) / 3.0
    return np.stack((w0, w1), axis=3).reshape(n, 36, 64, 3)


def decode_scan_stream(
    stream_url: str,
    start: float,
    end: float,
    headers: dict | None = None,
    ffmpeg_cmd: str = 'ffmpeg',
    scan_fps: float = 4.0,
    timeout: int = 45,
) -> tuple[np.ndarray, float]:
    """单次 ffmpeg 连接拉取 96×54 rawvideo rgb24，零临时帧落盘。"""
    if ffmpeg_cmd == 'ffmpeg' and not shutil.which('ffmpeg'):
        return np.empty((0, VISION_H, VISION_W, 3), dtype=np.uint8), scan_fps
    span = max(0.2, float(end) - float(start))
    hdrs = headers or {}
    referer = hdrs.get('Referer', ''.join(('https', '://', 'www', '.bilibili.', 'com/')))
    ua = hdrs.get('User-Agent', 'Mozilla/5.0')
    cmd = [ffmpeg_cmd, '-hide_banner', '-nostdin', '-loglevel', 'error']
    if str(stream_url).startswith('http'):
        cmd += ['-headers', f'Referer: {referer}\r\nUser-Agent: {ua}\r\n']
    cmd += [
        '-ss', f'{max(0.0, float(start)):.3f}',
        '-t', f'{span:.3f}',
        '-i', stream_url,
        '-vf', f'fps={scan_fps:.4f},scale={VISION_W}:{VISION_H}:flags=fast_bilinear',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ]
    try:
        kwargs: dict[str, Any] = {'capture_output': True, 'timeout': timeout}
        if os.name == 'nt':
            kwargs['creationflags'] = 0x08000000
        res = subprocess.run(cmd, **kwargs)
    except Exception as exc:
        logging.warning(f'decode_scan_stream failed: {exc}')
        return np.empty((0, VISION_H, VISION_W, 3), dtype=np.uint8), scan_fps
    if res.returncode != 0 or not res.stdout:
        stderr = (res.stderr or b'').decode('utf-8', errors='ignore')[:240]
        logging.warning(f'decode_scan_stream rc={res.returncode}: {stderr}')
        return np.empty((0, VISION_H, VISION_W, 3), dtype=np.uint8), scan_fps
    frame_bytes = VISION_W * VISION_H * 3
    n_frames = len(res.stdout) // frame_bytes
    if n_frames <= 0:
        return np.empty((0, VISION_H, VISION_W, 3), dtype=np.uint8), scan_fps
    arr = np.frombuffer(res.stdout[:n_frames * frame_bytes], dtype=np.uint8)
    return arr.reshape(n_frames, VISION_H, VISION_W, 3).copy(), float(scan_fps)


# ============================================================================
# 三、HSV 特征、运动补偿、黑边/亮度归一（storyboard/scan.js）
# ============================================================================

def frames_to_hsv(rgb: np.ndarray) -> np.ndarray:
    """向量化 RGB(0-255) -> HSV(0-255)，输出 float32，形状同输入 (..., 3)。"""
    f = rgb.astype(np.float32) * (1.0 / 255.0)
    r, g, b = f[..., 0], f[..., 1], f[..., 2]
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    d = mx - mn

    h = np.zeros_like(mx)
    nz = d > 1e-7
    inv_d = np.where(nz, 1.0 / np.where(nz, d, 1.0), 0.0)
    m_r = nz & (mx == r)
    m_g = nz & (~m_r) & (mx == g)
    m_b = nz & (~m_r) & (~m_g)
    h = np.where(m_r, (g - b) * inv_d, h)
    h = np.where(m_g, (b - r) * inv_d + 2.0, h)
    h = np.where(m_b, (r - g) * inv_d + 4.0, h)
    h = h * 60.0
    h = np.where(h < 0.0, h + 360.0, h) * (255.0 / 360.0)

    s = np.where(mx > 1e-7, (d / np.where(mx > 1e-7, mx, 1.0)) * 255.0, 0.0)
    v = mx * 255.0
    return np.stack((h, s, v), axis=-1).astype(np.float32)


def score_pairs_hsv(hsv_a: np.ndarray, hsv_b: np.ndarray) -> np.ndarray:
    """批量算两批 HSV 帧的环形色相+低饱和降权绝对差均值 (0-255)。"""
    dh = np.abs(hsv_b[..., 0] - hsv_a[..., 0])
    hue_diff = np.minimum(dh, 255.0 - dh)
    min_s = np.minimum(hsv_a[..., 1], hsv_b[..., 1]) / 255.0
    ds = np.abs(hsv_b[..., 1] - hsv_a[..., 1])
    dv = np.abs(hsv_b[..., 2] - hsv_a[..., 2])
    total_w = HUE_WEIGHT + SAT_WEIGHT + VAL_WEIGHT
    per_px = (hue_diff * min_s * HUE_WEIGHT + ds * SAT_WEIGHT + dv * VAL_WEIGHT) / total_w
    axes = tuple(range(1, per_px.ndim))
    return per_px.mean(axis=axes).astype(np.float64)


@lru_cache(maxsize=8)
def _spiral_offsets(radius: int) -> tuple[tuple[int, int], ...]:
    out = []
    for r in range(radius + 1):
        for oy in range(-r, r + 1):
            for ox in range(-r, r + 1):
                if max(abs(ox), abs(oy)) == r:
                    out.append((ox, oy))
    return tuple(out)


def mc_ratio_score(
    prev_hsv: np.ndarray,
    cur_hsv: np.ndarray,
    tau: float = 15.0,
    radius: int = 2,
) -> float:
    """中心优先螺旋块匹配运动补偿差异占比 (0..1)，含提前收工。"""
    h, w, _ = prev_hsv.shape
    padded = np.pad(cur_hsv, ((radius, radius), (radius, radius), (0, 0)), mode='edge')
    p0, p1, p2 = prev_hsv[:, :, 0], prev_hsv[:, :, 1], prev_hsv[:, :, 2]
    unmatched = np.ones((h, w), dtype=bool)
    third = 1.0 / 3.0
    inv255 = 1.0 / 255.0

    for ox, oy in _spiral_offsets(radius):
        y0 = radius + oy
        x0 = radius + ox
        c = padded[y0:y0 + h, x0:x0 + w]
        dh = np.abs(c[:, :, 0] - p0)
        hue_d = np.minimum(dh, 255.0 - dh) * (np.minimum(c[:, :, 1], p1) * inv255)
        dist = (hue_d + np.abs(c[:, :, 1] - p1) + np.abs(c[:, :, 2] - p2)) * third
        unmatched &= (dist > tau)
        if not unmatched.any():
            return 0.0
    return float(unmatched.mean())


def bar_fraction(v_frames: np.ndarray, cap: float = BAR_CAP) -> float:
    """整窗持续为黑的上下黑边占比；全黑场返回 0。"""
    if v_frames.size == 0:
        return 0.0
    row_mean_per_frame = v_frames.mean(axis=2)          # (N, H)
    row_v_avg = row_mean_per_frame.mean(axis=0)         # (H,)
    row_v_max = row_mean_per_frame.max(axis=0)          # (H,)
    h = row_v_avg.shape[0]
    dark = (row_v_avg < BAR_MEAN) & (row_v_max < BAR_MAX)
    top = 0
    while top < h and dark[top]:
        top += 1
    bottom = 0
    while bottom < h - top and dark[h - 1 - bottom]:
        bottom += 1
    frac = (top + bottom) / max(1, h)
    return 0.0 if (frac >= cap or frac >= 0.999) else round(float(frac), 3)


def normalize_scores(
    stats: list[dict],
    means: list[float],
    bar_frac: float = 0.0,
    ref_v: float = REF_V,
    gain_max: float = GAIN_MAX,
    v_floor: float = V_FLOOR,
    offset: int = 1,
) -> list[dict]:
    """亮度归一 + 黑边补偿；保留 raw 供 autoThreshold 使用。"""
    if not stats:
        return []
    content = max(0.05, 1.0 - float(bar_frac or 0.0))
    out = []
    n_means = len(means)
    for i, s in enumerate(stats):
        idx = i + offset if (i + offset) < n_means else min(i, n_means - 1)
        v = means[idx] if n_means > 0 else float('nan')
        gain = min(gain_max, max(1.0, ref_v / max(v_floor, v))) if math.isfinite(v) else 1.0
        if gain == 1.0 and content == 1.0:
            out.append(dict(s))
        else:
            ns = dict(s)
            ns['raw'] = s['score']
            ns['score'] = (s['score'] * gain) / content
            ns['gain'] = round(gain, 2)
            out.append(ns)
    return out


# ============================================================================
# 四、5 类跳变空间分类器 + PPT 文字运动（vision/scan.js）
# ============================================================================

def compute_vision_blocks(rgb96: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """(N, 54, 96, 3) -> 12×7 网格亮度 blocks (N, 84) 与色度 chroma (N, 84, 2)。

    色度严格按上游 scan.js 存 `r-y` / `b-y` 原值（±128 量级），不做 BT.601 归一化 ——
    归一化会把 `du+dv` 缩小约 1.5 倍，连带抬高 chromaSameFrac、放宽 light 判据。
    """
    n = rgb96.shape[0]
    f = rgb96[:, :49, :96, :].astype(np.float32)  # 49 = 7*7, 96 = 12*8
    r, g, b = f[..., 0], f[..., 1], f[..., 2]
    y = (r * 77.0 + g * 150.0 + b * 29.0) * (1.0 / 256.0)  # scan.js: (r*77+g*150+b*29)>>8
    cu = r - y   # 上游 curC[p*2]     = r - y
    cv = b - y   # 上游 curC[p*2 + 1] = b - y
    yb = y.reshape(n, BLOCK_ROWS, 7, BLOCK_COLS, 8).mean(axis=(2, 4)).reshape(n, BLOCK_ROWS * BLOCK_COLS)
    cub = cu.reshape(n, BLOCK_ROWS, 7, BLOCK_COLS, 8).mean(axis=(2, 4)).reshape(n, BLOCK_ROWS * BLOCK_COLS)
    cvb = cv.reshape(n, BLOCK_ROWS, 7, BLOCK_COLS, 8).mean(axis=(2, 4)).reshape(n, BLOCK_ROWS * BLOCK_COLS)
    chroma = np.stack((cub, cvb), axis=-1)
    return yb, chroma


def classify_jump(yb: np.ndarray, chroma: np.ndarray, i: int) -> dict:
    """5 类跳变判定：cut / partial / overlay / light / noise。"""
    n = yb.shape[0]
    a = max(0, i - 1)
    b = min(n - 1, i + 1)
    ya, yc = yb[a], yb[b]
    dy = np.abs(ya - yc)
    du = np.abs(chroma[a, :, 0] - chroma[b, :, 0])
    dv = np.abs(chroma[a, :, 1] - chroma[b, :, 1])
    dist = dy + 0.6 * (du + dv)

    d = VISION_DEFAULTS
    total = float(yb.shape[1])
    changed_frac = float((dist > d['block_delta']).sum()) / total
    active_mask = (ya > d['active_luma']) | (yc > d['active_luma'])
    active = int(active_mask.sum())
    if active > 0:
        same_frac = float((dist[active_mask] <= d['same_dist']).sum()) / active
        chroma_same_frac = float(((du[active_mask] + dv[active_mask]) <= 5.0).sum()) / active
        dy_act = dy[active_mask]
        dy_mean = float(dy_act.mean())
        dy_std = float(dy_act.std())
    else:
        same_frac, chroma_same_frac, dy_mean, dy_std = 0.0, 1.0, 0.0, 0.0

    stat = {
        'active': active,
        'sameFrac': same_frac,
        'changedFrac': changed_frac,
        'chromaSameFrac': chroma_same_frac,
        'dyMean': dy_mean,
        'dyStd': dy_std,
    }
    if active < 8:
        return {'kind': 'cut', 'stat': stat}
    if same_frac >= d['same_frac']:
        return {'kind': 'overlay', 'stat': stat}
    if changed_frac < d['event_min_frac']:
        return {'kind': 'noise', 'stat': stat}
    if changed_frac < d['cut_min_frac']:
        return {'kind': 'partial', 'stat': stat}
    even = (dy_std / dy_mean) if dy_mean > 0 else 1.0
    if (chroma_same_frac >= d['light_chroma_same']
            and even <= d['light_uniform']
            and dy_mean >= d['light_min_delta']):
        return {'kind': 'light', 'stat': stat}
    return {'kind': 'cut', 'stat': stat}


def micro_motion_stats(yb: np.ndarray, delta: float = VISION_DEFAULTS['block_delta']) -> dict:
    """检测无切点 PPT/录屏中的局部微小文字变动。"""
    n, total = yb.shape
    pairs = max(0, n - 1)
    if pairs == 0:
        return {'frac': np.zeros(0), 'pairs': 0, 'events': 0, 'density': 0.0, 'medFrac': 0.0, 'topShare': 0.0}
    moved_mask = np.abs(yb[1:] - yb[:-1]) > delta
    frac = moved_mask.sum(axis=1).astype(np.float32) / float(total)
    d = VISION_DEFAULTS
    ev_mask = (frac >= d['micro_min_frac']) & (frac < d['micro_max_frac'])
    ev_idx = np.flatnonzero(ev_mask)
    per_block = moved_mask[ev_idx].sum(axis=0).astype(np.float32) if ev_idx.size else np.zeros(total, dtype=np.float32)
    lit = float(per_block.sum())
    if lit > 0:
        keep = max(1, round(total / 4))
        top_share = float(np.sort(per_block)[::-1][:keep].sum() / lit)
    else:
        top_share = 0.0
    med_frac = float(np.median(frac[ev_idx])) if ev_idx.size else 0.0
    return {
        'frac': frac,
        'pairs': pairs,
        'events': int(ev_idx.size),
        'density': float(ev_idx.size) / pairs,
        'medFrac': med_frac,
        'topShare': top_share,
    }


def detect_text_motion(micro: dict, cuts: list, duration: float, eff_fps: float, start: float = 0.0) -> tuple[dict | None, list[float]]:
    d = VISION_DEFAULTS
    if not micro or not micro.get('pairs'):
        return None, []
    if duration < d['micro_min_duration'] or len(cuts) > 0:
        return None, []
    if (micro['events'] < d['micro_min_events']
            or micro['density'] >= d['micro_max_density']
            or micro['topShare'] < d['micro_top_share']
            or micro['medFrac'] > d['micro_max_frac']):
        return None, []
    frac = micro['frac']
    times = [
        round(start + (int(i) + 1) / eff_fps, 3)
        for i in np.flatnonzero((frac >= d['micro_min_frac']) & (frac < d['micro_max_frac']))
    ]
    # layout.js markShots：至少 2 个且不超过 markMaxMarks，卡间隔 >= markMinSeconds
    # （少于 1.5s 的变动属于同一张卡片的“2/6”淡入，不是新卡片）
    times = [t for t in times if 0.0 < t < duration]
    if len(times) < 2 or len(times) > int(d['micro_max_marks']):
        return None, []
    gap_min = float(d['micro_min_mark_gap'])
    bounds = [0.0]
    for t in times:
        if t - bounds[-1] < gap_min:
            continue
        if duration - t < gap_min:
            continue
        bounds.append(t)
    if len(bounds) < 3:
        return None, []
    times = bounds[1:]
    info = {
        'events': micro['events'],
        'density': round(micro['density'], 3),
        'medFrac': round(micro['medFrac'], 3),
        'topShare': round(micro['topShare'], 3),
    }
    return info, times


# ============================================================================
# 五、切点裁决、渐变转场、五阶段编排与闪光打标（scan.js / cuts.js / flash.js）
# ============================================================================

def _quantile(vals: list[float], q: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, int(len(s) * q)))
    return float(s[idx])


def cut_budget(scores: list[float], duration: float = 0.0, min_gap: float | None = None) -> dict:
    n = len(scores)
    total = duration if duration > 0 else (n / 25.0)
    gap = float(min_gap) if min_gap is not None else min(1.5, max(0.5, total / 60.0))
    target = max(1.0, min(n * 0.25, total / max(1e-6, gap)))
    return {'target': target, 'gap': gap, 'total': total}


def auto_threshold(scores: list[float], duration: float = 0.0, min_gap: float | None = None, floor: float = MIN_CUT_SCORE) -> float:
    if not scores:
        return floor
    s = sorted(scores)
    n = len(s)
    target = cut_budget(scores, duration, min_gap)['target']
    idx = max(0, min(n - 1, int(math.floor(n - target))))
    v = float(math.floor(s[idx]))
    # 并列段退一步，防止严格大于挡掉整批刀
    import bisect
    ub = bisect.bisect_right(s, v)
    if n - ub == 0 and idx > 0:
        j = ub - 1
        while j > 0 and s[j - 1] == s[j]:
            j -= 1
        v = float(s[max(0, j - 1)])
    return max(floor, v)


def suppress_close(cuts: list[dict], min_gap: float = 0.35) -> list[dict]:
    if not cuts:
        return []
    ordered = sorted(cuts, key=lambda c: c['t'])
    kept: list[dict] = []
    for c in ordered:
        if kept and (c['t'] - kept[-1]['t']) < min_gap:
            if c.get('score', 0.0) > kept[-1].get('score', 0.0):
                kept[-1] = c
        else:
            kept.append(c)
    return kept


def cuts_from_events(above: list[dict], step: float, min_gap: float = 0.35, adaptive: bool = True) -> list[dict]:
    if not above:
        return []
    dt = step if step > 0 else 0.04
    events: list[dict] = []
    last_t = -1e18
    for s in above:
        if s['t'] - last_t > dt * 1.5:
            events.append(dict(s))
        elif s['score'] > events[-1]['score']:
            events[-1] = dict(s)
        last_t = s['t']
    if len(events) < 6 or min_gap <= 0 or not adaptive:
        return suppress_close(events, min_gap)
    gaps = sorted(events[i + 1]['t'] - events[i]['t'] for i in range(len(events) - 1))
    typical = gaps[int(len(gaps) * 0.25)]
    eff_gap = max(dt * 1.2, typical * 0.8) if (0 < typical < min_gap) else min_gap
    return suppress_close(events, eff_gap)


def spike_cuts(stats: list[dict], k: float = 3.0, min_abs: float = 6.0, half_window: int = 15) -> list[dict]:
    if len(stats) < 3:
        return []
    scores = [s['score'] for s in stats]
    g_med = _quantile(scores, 0.5)
    out = []
    n = len(stats)
    for i in range(n):
        lo = max(0, i - half_window)
        hi = min(n, i + half_window + 1)
        around = scores[lo:i] + scores[i + 1:hi]
        local = sorted(around)[len(around) // 2] if around else g_med
        base = max(0.2, min(local, g_med))
        need = max(min_abs, base * k)
        if scores[i] > need:
            item = dict(stats[i])
            item['ratio'] = round(scores[i] / base, 1)
            out.append(item)
    return out


def apply_spike_gate(cuts: list[dict], stats: list[dict], step: float, k: float = 2.5, floor: float = 2.0) -> list[dict]:
    if not cuts or not stats or step <= 0:
        return cuts
    t0 = stats[0]['t']
    n = len(stats)
    def at(idx: int) -> float:
        return stats[idx]['score'] if 0 <= idx < n else 0.0
    kept = []
    for c in cuts:
        idx = int(round((c['t'] - t0) / step))
        if at(idx) > k * max(floor, at(idx - 1), at(idx + 1)):
            kept.append(c)
    return kept


def decide_cuts(
    stats: list[dict],
    duration: float = 0.0,
    threshold: float | str = 'auto',
    min_gap: float = 0.35,
    adaptive_gap: bool = True,
    floor: float = MIN_CUT_SCORE,
    spike_k: float = 0.0,
    spike_max_per_sec: float = 0.5,
    spike_floor: float = 2.0,
) -> dict:
    if not stats:
        return {'cuts': [], 'threshold': floor, 'degraded': None}
    scores = [s['score'] for s in stats]
    if threshold == 'auto':
        raw_scores = [s.get('raw', s['score']) for s in stats]
        used = auto_threshold(raw_scores, duration=duration, floor=floor)
    elif threshold == 'auto-low':
        used = max(4.0, _quantile(scores, 0.10))
    else:
        used = float(threshold)

    above = [s for s in stats if s['score'] > used + 1e-6]
    cap = cut_budget(scores, duration=duration)['target'] if threshold == 'auto' else float('inf')
    if math.isfinite(cap) and cap > 0 and len(above) > cap * 2:
        picked = sorted(sorted(above, key=lambda x: x['score'], reverse=True)[:int(cap)], key=lambda x: x['t'])
    else:
        picked = above

    step = (stats[1]['t'] - stats[0]['t']) if len(stats) > 1 else 0.25
    events = cuts_from_events(picked, step, min_gap=min_gap, adaptive=adaptive_gap)

    # 甩镜护栏（二分定位窗口）
    times = [s['t'] for s in stats]
    import bisect
    def neighborhood_quiet(lo_t: float, hi_t: float, self_score: float) -> bool:
        bar = max(1.5, self_score * 0.5)
        idx = bisect.bisect_left(times, lo_t)
        loud = total = 0
        while idx < len(stats) and times[idx] <= hi_t:
            total += 1
            if stats[idx]['score'] >= bar:
                loud += 1
            idx += 1
        return True if total == 0 else (loud / total) < 0.6

    kept = []
    for i, c in enumerate(events):
        near_d = float('inf')
        if i > 0:
            near_d = min(near_d, c['t'] - events[i - 1]['t'])
        if i + 1 < len(events):
            near_d = min(near_d, events[i + 1]['t'] - c['t'])
        if near_d < 0.15 or (
            neighborhood_quiet(c['t'] - 0.18, c['t'] - 0.06, c['score'])
            and neighborhood_quiet(c['t'] + 0.06, c['t'] + 0.18, c['score'])
        ):
            kept.append(c)

    cuts = kept
    if spike_k > 0 and duration > 0 and (len(kept) / duration) <= spike_max_per_sec:
        cuts = apply_spike_gate(kept, stats, step, k=spike_k, floor=spike_floor)

    hot_ratio = len(above) / max(1, len(stats))
    # assessDegraded（scan.js:715-726）：刀密（medianShot<0.5s）+ 高分帧多 才怀疑“运镜退化”；
    # “每帧一剪”同样刀密且高分，但它分数变异系数高、均值高，必须豁免，否则爆点细扫会被拒采。
    mean_sc = (sum(scores) / len(scores)) if scores else 0.0
    score_cv = (
        math.sqrt(sum((x - mean_sc) ** 2 for x in scores) / len(scores)) / mean_sc
    ) if mean_sc > 0 else 0.0
    degraded = None
    if duration > 0 and cuts:
        median_shot = duration / len(cuts)
        if median_shot < 0.5 and hot_ratio > 0.3:
            if not (score_cv >= 0.4 and mean_sc >= 30.0):
                degraded = 'motion'
    return {'cuts': cuts, 'threshold': used, 'degraded': degraded, 'score_cv': round(score_cv, 3)}


def refine_cuts_by_window(
    stats: list[dict],
    fps: float,
    coarse_cuts: list[dict],
    win_sec: float = 2.0,
    min_score: float = MIN_REFINE_SCORE,
    coarse_threshold: float = 0.0,
) -> dict:
    """cuts.js 阶段 2：爆点细扫（粗扫看不见 0.35s 以下的刀）。

    移植 storyboard/src/storyboard/scan.js::refineCutsByWindow：整段按 2s 切窗，每窗用
    auto-low（本窗 10% 分位）重判一次，间隔按窗口内容分流（每帧一剪才压到一帧以下）。
    采纳需同时成立：细刀数 > 粗刀数、非运动退化、间隔不过密、细刀均分 >= min_score(25)。
    收尾用「所有窗口用过的最小间隔」再并一次，否则每帧一剪的成果会被并回去。

    返回 {'cuts': [...], 'refined': [{'from','to','coarse','fine'}]}。
    """
    if not stats:
        return {'cuts': [], 'refined': []}
    rate = float(fps) if fps > 0 else 12.0
    per_win = max(4, int(round(win_sec * rate)))
    final_gap = max(1.02 / rate, 0.04)
    out: list[dict] = []
    refined: list[dict] = []
    open_span: dict | None = None

    def raw_of(x: dict) -> float:
        return float(x.get('raw', x.get('score', 0.0)))

    for i0 in range(0, len(stats), per_win):
        window = stats[i0:i0 + per_win]
        if len(window) < 4:
            out.extend([c for c in coarse_cuts if window[0]['t'] <= c['t'] < window[-1]['t'] + 1.0 / rate])
            continue
        w_from = float(window[0]['t'])
        w_to = float(window[-1]['t']) + 1.0 / rate
        coarse = [c for c in coarse_cuts if w_from <= c['t'] < w_to]
        # 两道闸都用原始分数（与粗扫同刻度），避免暗场归一化抬高“整窗是否每帧大改”
        mean_all = sum(raw_of(s) for s in window) / len(window)
        per_frame = mean_all >= PER_FRAME_MEAN
        gap = max(0.9 / rate, 0.03) if per_frame else max(1.02 / rate, 0.04)
        if per_frame:
            final_gap = min(final_gap, gap)
        fine_raw = decide_cuts(window, duration=max(0.1, w_to - w_from), threshold='auto-low', min_gap=gap)
        # 细扫门槛可能低到 4，刀本身还得过全局下限，且够得着粗阈值的 3/4
        fine_floor = max(MIN_CUT_SCORE, coarse_threshold * 0.75)
        fine = [c for c in fine_raw['cuts'] if raw_of(c) >= fine_floor]
        mean_fine = (sum(raw_of(c) for c in fine) / len(fine)) if fine else 0.0
        gaps = sorted(fine[i + 1]['t'] - fine[i]['t'] for i in range(len(fine) - 1))
        median_gap = gaps[len(gaps) // 2] if gaps else None
        min_shot = max(0.13, 3.5 / rate)   # 非每帧一剪时要求至少隔 3.5 帧，防一拍二/一拍三误判
        too_tight = (not per_frame) and median_gap is not None and median_gap < min_shot
        admit = (len(fine) > len(coarse)
                 and fine_raw.get('degraded') != 'motion'
                 and not too_tight
                 and mean_fine >= min_score)
        if admit:
            out.extend(fine)
            if open_span is not None and abs(open_span['to'] - w_from) < 1e-6:
                open_span['to'] = w_to
                open_span['fine'] += len(fine)
            else:
                if open_span is not None:
                    refined.append(dict(open_span))
                open_span = {'from': w_from, 'to': w_to, 'coarse': len(coarse), 'fine': len(fine)}
        else:
            out.extend(coarse)
            if open_span is not None:
                refined.append(dict(open_span))
                open_span = None
    if open_span is not None:
        refined.append(dict(open_span))
    return {
        # 收尾再并一次：跨窗口边界可能留下贴得很近的两刀
        'cuts': suppress_close(sorted(out, key=lambda c: c['t']), final_gap),
        'refined': [{'from': round(r['from'], 2), 'to': round(r['to'], 2),
                     'coarse': r['coarse'], 'fine': r['fine']} for r in refined],
    }


def detect_gradual(
    long_stats: list[dict],
    frame_stats: list[dict],
    threshold: float = 12.0,
    lag_sec: float = LONG_SEC,
    ratio: float = 2.0,
    margin: float = 0.25,
    dedupe: float = 0.6,
    existing_cuts: list[float] | None = None,
) -> list[dict]:
    if len(long_stats) < 4 or not frame_stats:
        return []
    base_long = _quantile([s['score'] for s in long_stats], 0.5)
    long_thr = max(8.0, threshold, base_long * 1.5)
    quiet_max = max(3.0, threshold * 0.55)
    step = (long_stats[1]['t'] - long_stats[0]['t']) if len(long_stats) > 1 else 0.25
    t0 = frame_stats[0]['t']

    def med_range(lo_t: float, hi_t: float) -> float | None:
        vals = []
        t = lo_t
        while t <= hi_t + 1e-9:
            idx = int(round((t - t0) / step))
            if 0 <= idx < len(frame_stats):
                vals.append(frame_stats[idx]['score'])
            t += step
        if not vals:
            return None
        vals.sort()
        return vals[len(vals) // 2]

    out = []
    run = None

    def flush():
        nonlocal run
        if not run:
            return
        r_from, r_to, peak = run['from'], run['to'], run['peak']
        run = None
        width = r_to - r_from + step
        if width < step * 1.5 or width > max(2.5, lag_sec * 4.0):
            return
        before = med_range(r_from - margin - step, r_from - step)
        after = med_range(r_to + step, r_to + margin + step)
        here = med_range(r_from, r_to)
        if before is None or after is None or here is None:
            return
        if before > quiet_max or after > quiet_max:
            return
        if here > max(3.0, threshold * 0.45):
            return
        if peak < ratio * max(1.5, here):
            return
        center = (r_from + r_to) / 2.0 - lag_sec / 2.0
        if existing_cuts and any(abs(center - c) < dedupe for c in existing_cuts):
            return
        out.append({
            't': round(max(0.0, center), 3),
            'score': round(peak, 1),
            'kind': 'gradual' if width > lag_sec * 1.6 else 'cut',
            'width': round(width, 2),
        })

    for s in long_stats:
        if s['score'] >= long_thr:
            if run and (s['t'] - run['to']) <= step * 1.5:
                run['to'] = s['t']
                if s['score'] > run['peak']:
                    run['peak'] = s['score']
            else:
                flush()
                run = {'from': s['t'], 'to': s['t'], 'peak': s['score']}
        else:
            flush()
    flush()
    return out


def should_take_spikes(coarse: int, spikes: int, win_dur: float, spike_times: list[float], coarse_times: list[float]) -> bool:
    if not (spikes > coarse):
        return False
    if spikes / max(1e-6, win_dur) > 0.3:
        return False
    if len(spike_times) >= 4 and coarse_times:
        novel = sum(1 for t in spike_times if all(abs(t - c) > 2.0 for c in coarse_times))
        if novel / len(spike_times) < 0.4:
            return False
    return True


def cap_to_one_sheet(cuts: list[dict], strategy: str = DEFAULT_STRATEGY, cap_gap: float = 0.0) -> list[dict]:
    if not STRATEGIES.get(strategy, {}).get('fit_one_sheet') or len(cuts) + 1 <= ONE_SHEET_CAP:
        return cuts
    gap = cap_gap if cap_gap > 0 else 0.2
    fitted = suppress_close(cuts, gap)
    rounds = 0
    while len(fitted) + 1 > ONE_SHEET_CAP and gap < 120.0 and rounds < 60:
        gap *= 1.3
        fitted = suppress_close(cuts, gap)
        rounds += 1
    return fitted


def _struct_corr(a: np.ndarray, b: np.ndarray) -> float:
    fa = a.astype(np.float64) - float(a.mean())
    fb = b.astype(np.float64) - float(b.mean())
    den = math.sqrt(float((fa * fa).sum()) * float((fb * fb).sum()))
    return 0.0 if den < 1e-9 else float((fa * fb).sum() / den)


def tag_cuts(
    cuts: list[dict],
    prints: np.ndarray | None,
    means: list[float] | None,
    fps: float,
    scores: list[float] | None = None,
    start: float = 0.0,
) -> list[dict]:
    """flash.js：给每个切点打类型标签（不删刀）。"""
    if not cuts:
        return []
    if prints is None or len(prints) == 0 or not means:
        return [{**c, 'type': None, 'evidence': None} for c in cuts]
    n_frames = len(prints)
    delta = max(1, int(round(DELTA_SEC * fps)))
    out = []
    for c in cuts:
        center = int(round((c['t'] - start) * fps))
        lo = max(0, center - delta)
        hi = min(n_frames - 1, center + delta)
        if hi <= lo:
            out.append({**c, 'type': 'unknown', 'evidence': None})
            continue
        base = (means[lo] + means[hi]) / 2.0
        win_m = means[lo:hi + 1]
        pulse = max(m - base for m in win_m)
        min_v, max_v = min(win_m), max(win_m)

        # 全局水平平移补偿（16×9 指纹）
        best_nv = float('inf')
        best_shifted = prints[lo]
        p_lo_2d = prints[lo].reshape(FP_H, FP_W)
        p_hi = prints[hi].astype(np.float32)
        for k in range(-DX_RANGE, DX_RANGE + 1):
            shifted = np.roll(p_lo_2d, k, axis=1).reshape(-1)
            nv = float(np.abs(shifted.astype(np.float32) - p_hi).mean())
            if nv < best_nv:
                best_nv = nv
                best_shifted = shifted
        corr = _struct_corr(best_shifted, prints[hi])

        conc = 0.0
        if scores:
            seg = [scores[i - 1] for i in range(lo, hi + 1) if 0 <= i - 1 < len(scores)]
            if len(seg) >= 2:
                s_seg = sorted(seg)
                med = s_seg[len(s_seg) // 2]
                den = sum(s_seg) - med * len(s_seg)
                conc = (s_seg[-1] - med) / den if den > 0.5 else 0.0

        is_flash = (pulse > PULSE_MIN) and (best_nv < NV_MAX) and (corr > CORR_MIN)
        if is_flash:
            ctype = 'flash'
        elif min_v < 12.0:
            ctype = 'black'
        elif max_v > 245.0 and best_nv > 10.0:
            ctype = 'white'
        elif best_nv >= NV_MAX:
            ctype = 'hardcut' if conc >= 0.45 else 'dissolve'
        else:
            ctype = 'motion'
        ev = {
            'pulse': round(pulse, 1), 'nv': round(best_nv, 1),
            'corr': round(corr, 3), 'minV': round(min_v), 'maxV': round(max_v),
            'conc': round(conc, 2), 'isFlash': is_flash,
        }
        out.append({**c, 'type': ctype, 'evidence': ev})
    return out


# ============================================================================
# 六、密度曲线、绝对阈值积分、静态兜底（storyboard/tiers.js）
# ============================================================================

def level_curve(
    duration: float,
    fps: float,
    cuts: list[float],
    curve: str = 'docx',
    hysteresis: float = HYSTERESIS,
    integral_frames: int = INTEGRAL_FRAMES,
    smooth_frames: int = SMOOTH_FRAMES,
    time_normalize: bool = True,
) -> dict:
    rate = float(fps) if fps > 0 else BASE_FPS
    n = max(1, int(math.ceil(duration * rate)))
    bins = np.zeros(n, dtype=np.float64)
    for c in cuts:
        if math.isfinite(c) and 0.0 <= c < duration:
            bins[min(n - 1, max(0, int(round(c * rate))))] += 1.0
    cum = np.concatenate(([0.0], np.cumsum(bins)))

    k_norm = (rate / BASE_FPS) if time_normalize else 1.0
    thresholds = TIER_CURVES.get(curve, LEVEL_THRESHOLDS)
    th = [v / k_norm for v in thresholds] if time_normalize else list(thresholds)

    w = max(1, min(n, max(1, int(round(integral_frames * k_norm)))))
    idx = np.arange(n)
    hi = np.minimum(n, idx + math.ceil(w / 2))
    lo = np.maximum(0, hi - w)
    density = (cum[hi] - cum[lo]) / float(w)

    s_win = max(1, min(n, max(1, int(round(smooth_frames * k_norm)))))
    pre = np.concatenate(([0.0], np.cumsum(density)))
    s_lo = np.maximum(0, idx - (s_win // 2))
    s_hi = np.minimum(n, s_lo + s_win)
    smoothed = (pre[s_hi] - pre[s_lo]) / np.maximum(1, s_hi - s_lo)

    up = [v * (1.0 + hysteresis) for v in th]
    down = [v * (1.0 - hysteresis) for v in th]

    def count_ge(val: float, arr: list[float]) -> int:
        return sum(1 for v in arr if val >= v)

    levels = np.empty(n, dtype=np.uint8)
    cur = 1 + count_ge(float(smoothed[0]), up)
    levels[0] = max(TIER_MIN, min(TIER_MAX, cur))
    for i in range(1, n):
        val = float(smoothed[i])
        if cur < TIER_MAX and val > up[cur - 1]:
            cur = 1 + count_ge(val, up)
        elif cur > TIER_MIN and val < down[cur - 2]:
            cur = 1 + count_ge(val, down)
        levels[i] = max(TIER_MIN, min(TIER_MAX, cur))
    return {'fps': rate, 'frames': n, 'levels': levels}


def level_at(curve: dict, rel_t: float) -> int:
    levels = curve['levels']
    if len(levels) == 0:
        return 3
    idx = min(len(levels) - 1, max(0, int(round(rel_t * curve['fps']))))
    return int(levels[idx])


def integral_marks(
    duration: float,
    series: list[dict],
    cuts: list[float],
    start: float = 0.0,
    equiv_seconds: float = 6.0,
    min_gap: float = 0.8,
    skip_near_cut: float = 0.35,
    fps: float | None = None,
    time_normalize: bool = True,
) -> list[float]:
    if duration <= 0 or not series:
        return []
    pts = sorted(
        (s for s in series if start <= s['t'] < start + duration),
        key=lambda x: x['t'],
    )
    clean = [s for s in pts if all(abs(c - s['t']) >= skip_near_cut for c in cuts)]
    rate = float(fps) if (fps and fps > 0) else (
        (len(pts) - 1) / (pts[-1]['t'] - pts[0]['t']) if len(pts) > 1 and pts[-1]['t'] > pts[0]['t'] else 12.0
    )
    t_thr = INTEGRAL_REF_SCORE * (INTEGRAL_BASE_FPS if time_normalize else rate) * equiv_seconds
    if t_thr <= 0:
        return []
    marks: list[float] = []
    acc = 0.0
    last = -1e18
    for p in clean:
        acc += max(0.0, float(p['score']))
        if acc < t_thr:
            continue
        acc = 0.0
        if (p['t'] - last) < min_gap:
            continue
        if any(abs(c - p['t']) < skip_near_cut for c in cuts):
            continue
        marks.append(round(p['t'], 3))
        last = p['t']
    return marks


def frames_from_bounds(
    duration: float,
    cuts: list[float],
    marks: list[float],
    max_frames: int = 0,
    min_len: float = 0.08,
    start: float = 0.0,
) -> list[dict]:
    cap = max(1, int(round(max_frames))) if max_frames > 0 else 10**9
    cut_set = {round(float(c), 3) for c in cuts}
    mark_set = {round(float(m), 3) for m in marks}
    all_b = sorted(t for t in (list(cuts) + list(marks)) if start < t < start + duration)

    bounds = [start]
    for t in all_b:
        if t - bounds[-1] >= min_len:
            bounds.append(t)
    bounds.append(start + duration)

    segs = []
    for i in range(len(bounds) - 1):
        f0, f1 = bounds[i], bounds[i + 1]
        if f1 <= f0:
            continue
        key = round(f0, 3)
        is_cut = key in cut_set
        via = 'cut' if is_cut else ('mark' if key in mark_set else 'start')
        segs.append({'from': f0, 'to': f1, 't': (f0 + f1) / 2.0, 'cut': is_cut, 'via': via})
    if not segs:
        return [{'from': start, 'to': start + duration, 't': start + duration / 2.0, 'cut': False, 'via': 'start'}]

    while len(segs) > cap:
        k = min(range(len(segs)), key=lambda i: segs[i]['to'] - segs[i]['from'])
        left = segs[k - 1] if k > 0 else None
        right = segs[k + 1] if k + 1 < len(segs) else None
        pick_left = left is not None and (right is None or (left['to'] - left['from']) <= (right['to'] - right['from']))
        if pick_left:
            merged = {
                'from': left['from'], 'to': segs[k]['to'],
                't': (left['from'] + segs[k]['to']) / 2.0,
                'cut': left['cut'], 'via': left['via'],
            }
            segs[k - 1:k + 1] = [merged]
        elif right is not None:
            merged = {
                'from': segs[k]['from'], 'to': right['to'],
                't': (segs[k]['from'] + right['to']) / 2.0,
                'cut': segs[k]['cut'], 'via': segs[k]['via'],
            }
            segs[k:k + 2] = [merged]
        else:
            break
    return segs


def dynamic_max_static_span(duration: float) -> float:
    """v2.4.0：轨 2 静止镜头最大跨度动态计算，防止慢镜/连续运镜出现 >20s 盲区。"""
    d = max(0.5, float(duration))
    return min(12.0, max(4.0, d / 6.0))


def _free_fill_segments(
    segs: list[dict],
    duration: float,
    target: int,
    fps: float,
    stats: list[dict],
    start: float,
) -> list[dict]:
    """FREE 预算补帧：从最长空隙区间按视觉变化分插入新段，直到达到合理目标下限。"""
    out = [dict(s) for s in segs]
    if not out:
        return [{'from': start, 'to': start + duration, 't': start + duration / 2.0,
                 'cut': False, 'via': 'free'}]
    # 预提取每个统计帧的变化分
    score_by_t = [(float(s['t']), max(0.0, float(s['score']))) for s in stats]
    guard = 0
    while len(out) < target and guard < 64:
        guard += 1
        # 找最长的未跳过区间（连续时间段内的最大盲区）
        cand = [(s['to'] - s['from'], i) for i, s in enumerate(out) if not s.get('_skip')]
        if not cand:
            break
        ln, gi = max(cand)
        if ln < 4.0:
            break
        s = out[gi]
        a, b = s['from'], s['to']
        lo = a + max(0.5, ln * 0.1)
        hi = b - max(0.5, ln * 0.1)
        best_t = (a + b) / 2.0
        best_sc = -1.0
        for t, sc in score_by_t:
            if lo <= t <= hi and sc > best_sc:
                best_t, best_sc = t, sc
        out[gi] = {**s, 'to': best_t, 't': (a + best_t) / 2.0}
        out.insert(gi + 1, {
            'from': best_t, 'to': b, 't': (best_t + b) / 2.0,
            'cut': False, 'via': 'free',
        })
    return [dict((k, v) for k, v in s.items() if k != '_skip') for s in out]


def needs_time_floor(segs: list[dict], duration: float) -> bool:
    max_sec = dynamic_max_static_span(duration)
    cuts = sum(1 for s in segs if s.get('cut'))
    if cuts > 1:
        return False
    # 只有一个 cut 时，仅当切点后存在长尾空档（> max_sec 且 >= duration*0.3）才拆分，
    # 避免正常两镜头视频被误判为慢镜。
    if cuts == 1:
        return any((s['to'] - s['from']) > max(2.0 * max_sec, duration * 0.3) for s in segs if not s.get('cut'))
    return any((s['to'] - s['from']) > max_sec for s in segs)


def split_static_shots(
    segs: list[dict],
    max_sec: float = STATIC_SHOT_MAX_SEC,
    cap: int = STATIC_SHOT_MAX_FRAMES,
) -> list[dict]:
    if not segs:
        return segs
    limit = max(1, min(int(cap), 64))
    out = [dict(s) for s in segs]
    guard = 0
    while len(out) < limit and guard < 64:
        guard += 1
        k = -1
        for i, s in enumerate(out):
            ln = s['to'] - s['from']
            if ln > max_sec and (k == -1 or ln > (out[k]['to'] - out[k]['from'])):
                k = i
        if k == -1:
            break
        s = out[k]
        ln = s['to'] - s['from']
        if ln <= 0:
            break
        want = max(2, min(int(math.ceil(ln / max_sec - 1e-9)), limit - len(out) + 1))
        step = ln / want
        pieces = []
        for j in range(want):
            p0 = s['from'] + j * step
            p1 = s['to'] if j == want - 1 else (s['from'] + (j + 1) * step)
            pieces.append({
                'from': p0, 'to': p1, 't': (p0 + p1) / 2.0,
                'cut': s['cut'] if j == 0 else False,
                'via': s['via'] if j == 0 else 'time',
            })
        out[k:k + 1] = pieces
    return out


def apply_strategy(tiers: list[int], strategy: str = DEFAULT_STRATEGY) -> list[int]:
    st = STRATEGIES.get(strategy, STRATEGIES[DEFAULT_STRATEGY])
    if 'fixed' in st:
        return [int(st['fixed'])] * len(tiers)
    bump = int(st.get('bump', 0))
    fl = int(st.get('floor', TIER_MIN))
    return [max(fl, min(TIER_MAX, int(t) + bump)) for t in tiers]


def apply_mark_boost(tiers: list[int], segs: list[dict], boost: int = MARK_BOOST) -> list[int]:
    out = list(tiers)
    for i, seg in enumerate(segs):
        if seg.get('via') == 'mark':
            out[i] = min(TIER_MAX, out[i] + boost)
    return out


# ============================================================================
# 七、保序行级 DP 装箱（storyboard/pack.js）
# ============================================================================

def pack_bounds(k: int, grow: tuple[int, ...] = DEFAULT_GROW) -> tuple[float, float]:
    if k == FREE:
        return UNIT / 24.0, UNIT / 2.0
    lo = UNIT / float(k + 1)
    up = UNIT / float(k - 1) if (k >= 3 and k in grow) else (UNIT / float(k))
    return lo, up


def _effective_stretch(stretch: float, crop: dict | None = None) -> float:
    cr = crop or DEFAULT_CROP
    c = max(0.0, min(0.9, max(float(cr.get('cropX', 0.0)), float(cr.get('cropY', 0.0)))))
    lim = c / (1.0 - c) if c > 0 else 0.0
    return max(0.0, min(float(stretch), lim))


def row_options(
    tiers: tuple[int, ...],
    grow: tuple[int, ...] = DEFAULT_GROW,
    stretch: float = 0.0,
    fill_rows: bool = True,
    allow_equal_rows: bool = True,
) -> list[dict]:
    cs = [UNIT / 4.0 if k == FREE else UNIT / float(k) for k in tiers]
    bnds = [pack_bounds(k, grow) for k in tiers]
    los = [b[0] for b in bnds]
    his = [b[1] for b in bnds]
    if sum(los) > UNIT + 1e-9:
        return []

    def _mk(s_list: list[float], flat: bool, area_sq: float, row_h: float | None = None) -> dict:
        """构造行候选，并附带 v2.4.2 新增的死区/填充率/落差指标。

        dead：行包围盒（整行宽 × 行高）内未被格子覆盖的面积，水平空档与
        同行格高落差造成的垂直黑洞均计入，单位与 A 一致（UNIT²）。
        """
        rh = float(row_h) if row_h is not None else float(max(s_list))
        real = 0.0
        for sv in s_list:
            hh = rh if flat else min(rh, sv * (1.0 + stretch))
            real += hh * sv
        bbox = rh * UNIT
        dead = max(0.0, bbox - real)
        fill = (real / bbox) if bbox > 0 else 0.0
        mn = min(s_list) if s_list else 0.0
        ratio = (rh / mn) if mn > 0 else 1.0
        return {'c': rh, 'A': area_sq, 's': list(s_list), 'flat': flat,
                'area': real, 'dead': dead, 'fill': fill, 'ratio': ratio}

    out = []
    if sum(cs) <= UNIT:
        out.append(_mk(cs, False, sum(x * x for x in cs)))
    if not fill_rows:
        return out

    if sum(his) < UNIT - 1e-9:
        s = list(his)
    else:
        a, b = 0.0, max(his)
        for _ in range(50):
            m = (a + b) / 2.0
            tot = sum(min(max(m, los[j]), his[j]) for j in range(len(tiers)))
            if tot < UNIT:
                a = m
            else:
                b = m
        s = [min(max(b, los[j]), his[j]) for j in range(len(tiers))]
        tot = sum(s)
        if tot > UNIT:
            s = [v * UNIT / tot for v in s]
    c = max(s)
    area = sum(v * v for v in s)
    if not out or abs(out[0]['c'] - c) > 1e-9 or abs(out[0]['A'] - area) > 1e-9:
        out.append(_mk(s, False, area))

    # v2.4.2：紧凑等高行（档位对齐）候选——k 格等宽等高，行内零死区。
    # 归一化等宽 = 源画幅比例（画布宽高比即源宽高比），不会引入拉伸畸变。
    # 仅在现有候选都填不满行包围盒（有效填充率 < PACK_ROW_FILL_TRIGGER）时才加入，
    # 因此只救「同行格高落差过大」的病态行，不会把正常横屏分镜压成均匀网格。
    k = len(tiers)
    if (allow_equal_rows and k >= 2
            and (not out or max(o['fill'] for o in out) < PACK_ROW_FILL_TRIGGER)):
        side = UNIT / float(k)
        eq = _mk([side] * k, False, side * side * k, row_h=side)
        eq['equal'] = True
        if not any(abs(o['c'] - eq['c']) < 1e-9 and abs(o['A'] - eq['A']) < 1e-9 for o in out):
            out.append(eq)

    if stretch > 0 and len(s) > 1:
        wmax, wmin = max(s), min(s)
        lim = (1.0 + stretch) ** 2
        if wmax <= wmin * lim + 1e-9:
            c2 = wmax / (1.0 + stretch)
            a2 = c2 * sum(s)
            if not any(abs(o['c'] - c2) < 1e-9 and abs(o['A'] - a2) < 1e-9 for o in out):
                out.append(_mk(s, True, a2, row_h=c2))
    return out


def rebalance_low_fill_rows(cells: list[dict], fill_min: float = PACK_ROW_FILL_TRIGGER,
                            ratio_cap: float = PACK_ROW_RATIO_CAP,
                            fill_cap: float = PACK_LAST_ROW_FILL_MIN) -> list[dict]:
    """行级死区治理后处理：把同行格高落差过大 / 填充率过低的整行对齐为等宽等高。

    竖屏 9:16 素材下等宽等高的格子恰好等于源画幅比例（画布宽高比 = 源宽高比），
    不会引入拉伸畸变；末行垂直黑洞直接消失，画布高度也随之缩短。
    触发条件：行内最大/最小格高落差 > ratio_cap，或有效填充率 < fill_min；
    且当前填充率仍 < fill_cap（已接近填满的行不动）。
    安全约束：只处理 bin0；仅当 1/k <= 当前行高（不会撑高画布）时生效，
    保证总高不增、不溢出；行填充率已达标的行（如正常横屏高密分镜）一律不动。
    """
    if not cells:
        return cells
    rows: list[list[dict]] = []
    for c in cells:
        if c['bin'] != 0:
            continue
        if not rows or abs(rows[-1][0]['y'] - c['y']) > 1e-9:
            rows.append([c])
        else:
            rows[-1].append(c)
    for row in rows:
        k = len(row)
        if k < 2:
            continue
        row_h = max(c['h'] for c in row)
        min_h = min(c['h'] for c in row)
        if row_h <= 0 or min_h <= 0:
            continue
        area = sum(c['w'] * c['h'] for c in row)
        fill = area / row_h
        ratio = row_h / min_h
        if fill >= fill_cap:
            continue
        if fill >= fill_min and ratio <= ratio_cap + 1e-9:
            continue
        side = 1.0 / float(k)
        if side > row_h + 1e-9:
            continue
        delta = row_h - side
        top = row[0]['y']
        for idx, c in enumerate(row):
            c['x'] = idx * side
            c['w'] = side
            c['h'] = side
        if delta > 1e-9:
            for other in cells:
                if other['bin'] == 0 and other['y'] > top + 1e-9:
                    other['y'] = max(0.0, other['y'] - delta)
    return cells


def pack_solve(
    tiers: list[int],
    grow: tuple[int, ...] = DEFAULT_GROW,
    mu: float = 1.0,
    stretch: float = DEFAULT_STRETCH,
    bin_cost: float = DEFAULT_BIN_COST,
    fill_rows: bool = True,
    crop: dict | None = None,
    dead_weight: float = PACK_DEAD_WEIGHT,
    last_row_dead_weight: float = PACK_LAST_ROW_DEAD_WEIGHT,
    row_ratio_cap: float = PACK_ROW_RATIO_CAP,
    equalize_rows: bool = PACK_LAST_ROW_EQUALIZE,
    equal_rows: bool = False,
) -> dict:
    n = len(tiers)
    if n == 0:
        return {'bins': 0, 'fill': 0.0, 'cells': [], 'area': 0.0, 'rows': []}
    st = _effective_stretch(stretch, crop)
    cache: dict[tuple[int, ...], list[dict]] = {}
    ropt: list[list[list[dict]]] = [[] for _ in range(n)]
    for i in range(n):
        for ln in range(1, min(8, n - i) + 1):
            key = tuple(tiers[i:i + ln])
            opts = cache.get(key)
            if opts is None:
                opts = row_options(key, grow=grow, stretch=st, fill_rows=fill_rows,
                                   allow_equal_rows=equal_rows)
                cache[key] = opts
            if not opts:
                break
            # v2.4.2：同行格高落差过大的候选降为备选（有更均衡的候选时不参与 DP）
            balanced = [o for o in opts if o.get('ratio', 1.0) <= row_ratio_cap + 1e-9]
            ropt[i].append(balanced or opts)

    cap = UNIT
    close_cost = (UNIT * UNIT) * bin_cost
    dp: list[dict[int, tuple[float, float, dict | None]]] = [{} for _ in range(n + 1)]
    dp[0][0] = (0.0, 0.0, None)

    for i in range(n):
        cur = dp[i]
        if not cur:
            continue
        bc, best_a, b_c = -1e30, 0.0, None
        for c_h, (v, a, _) in cur.items():
            v2 = v - close_cost
            if v2 > bc:
                bc, best_a, b_c = v2, a, c_h
        if b_c is not None and 0 not in cur:
            cur[0] = (bc, best_a, {'close': b_c})

        for c_h, (v, a, _) in list(cur.items()):
            for ln_idx, opts in enumerate(ropt[i]):
                j = i + ln_idx + 1
                tgt = dp[j]
                for opt in opts:
                    ci = int(round(opt['c']))
                    nc = c_h + ci
                    # v2.4.2：行面积奖励 - 行内死区惩罚（水平空档 + 同行格高落差垂直黑洞）
                    nv = v + mu * opt['A'] - dead_weight * opt.get('dead', 0.0)
                    na = a + opt['A']
                    if nc > cap:
                        nv -= close_cost
                        nc = ci
                    old = tgt.get(nc)
                    if old is None or nv > old[0]:
                        tgt[nc] = (nv, na, {'i': i, 'C': c_h, 's': opt['s'], 'flat': opt['flat'],
                                             'c': opt['c'], 'dead': opt.get('dead', 0.0),
                                             'fill': opt.get('fill', 1.0)})

    # 末行显式枚举：对所有可能的末行起点/选项额外施加垂直死区惩罚，
    # 等价于把「画布底部黑洞」当成硬伤，而不是与内部行一视同仁。
    extra_last = max(0.0, float(last_row_dead_weight) - float(dead_weight))
    best: tuple[float, int, int, dict] | None = None
    for i in range(n):
        if not dp[i]:
            continue
        for ln_idx, opts in enumerate(ropt[i]):
            if i + ln_idx + 1 != n:
                continue
            for opt in opts:
                ci = int(round(opt['c']))
                row_val = mu * opt['A'] - dead_weight * opt.get('dead', 0.0) \
                    - extra_last * opt.get('dead', 0.0)
                for c_h, (v, _a, _b) in dp[i].items():
                    nc = c_h + ci
                    nv = v + row_val
                    if nc > cap:
                        nv -= close_cost
                    nv -= close_cost
                    if best is None or nv > best[0]:
                        best = (nv, i, c_h, opt)

    rows = []
    if best is None:
        return {'bins': 0, 'fill': 0.0, 'cells': [], 'area': 0.0, 'rows': []}
    tail_i, tail_c, tail_opt = best[1], best[2], best[3]
    i, c_h = tail_i, tail_c
    while i > 0:
        rec = dp[i].get(c_h)
        if not rec or rec[2] is None:
            break
        back = rec[2]
        if 'close' in back:
            c_h = back['close']
            continue
        rows.append(back)
        i, c_h = back['i'], back['C']
    rows.reverse()
    rows.append({'i': tail_i, 'C': tail_c, 's': tail_opt['s'], 'flat': tail_opt['flat'],
                 'c': tail_opt['c'], 'dead': tail_opt.get('dead', 0.0),
                 'fill': tail_opt.get('fill', 1.0)})

    cells = []
    bin_h = 0.0
    bin_idx = 0
    for row in rows:
        s_list = row['s']
        row_h = row['c'] if row['flat'] else max(s_list)
        cn = row_h / UNIT
        if bin_h + cn > 1.0 + 1e-9:
            bin_h = 0.0
            bin_idx += 1
        x = 0.0
        for k, sv in enumerate(s_list):
            hh = row_h if row['flat'] else min(row_h, sv * (1.0 + st))
            cells.append({
                'x': x / UNIT, 'y': bin_h, 'w': sv / UNIT, 'h': hh / UNIT,
                't': tiers[row['i'] + k], 'bin': bin_idx, 'seq': len(cells),
            })
            x += sv
        bin_h += cn

    bins_real = (max(c['bin'] for c in cells) + 1) if cells else 0
    if equalize_rows:
        cells = rebalance_low_fill_rows(cells)
    area_real = sum(c['w'] * c['h'] for c in cells)
    return {'bins': bins_real, 'fill': (area_real / bins_real) if bins_real else 0.0,
            'cells': cells, 'area': area_real,
            'rows': [{'i': r['i'], 'len': len(r['s']), 'h': r['c'] / UNIT,
                      'fill': r.get('fill', 1.0), 'dead': r.get('dead', 0.0)} for r in rows]}


def to_rects(cells: list[dict], width: int, height: int, bin_idx: int | None = None) -> list[dict]:
    subset = cells if bin_idx is None else [c for c in cells if c['bin'] == bin_idx]
    out = []
    for idx, c in enumerate(subset):
        out.append({
            **c,
            'index': int(c['seq']) + 1 if 'seq' in c else idx + 1,
            'px': int(round(c['x'] * width)),
            'py': int(round(c['y'] * height)),
            'pw': max(1, int(round(c['w'] * width))),
            'ph': max(1, int(round(c['h'] * height))),
        })
    # 水平 1~2px 接缝修正
    rows_map: dict[int, list[dict]] = {}
    for c in out:
        rows_map.setdefault(c['py'], []).append(c)
    for row in rows_map.values():
        row.sort(key=lambda x: x['px'])
        for i in range(1, len(row)):
            edge = row[i - 1]['px'] + row[i - 1]['pw']
            if abs(row[i]['px'] - edge) <= 2:
                row[i]['pw'] = max(1, row[i]['pw'] + row[i]['px'] - edge)
                row[i]['px'] = edge
    # 垂直 1~2px 重叠修正
    prev_bottom = None
    for top in sorted({c['py'] for c in out}):
        line = [c for c in out if c['py'] == top]
        if prev_bottom is not None and top < prev_bottom and (prev_bottom - top) <= 2:
            shift = prev_bottom - top
            for c in line:
                c['py'] += shift
                c['ph'] = max(1, c['ph'] - shift)
        prev_bottom = max(c['py'] + c['ph'] for c in line)
    for c in out:
        c['px'] = max(0, min(width - 1, c['px']))
        c['py'] = max(0, min(height - 1, c['py']))
        c['pw'] = max(1, min(c['pw'], width - c['px']))
        c['ph'] = max(1, min(c['ph'], height - c['py']))
    return out


# ============================================================================
# 八、细节可读性（vision/detail.js）与音频包络（storyboard/audio.js）
# ============================================================================

def border_tolerant_center_stats(rgb: np.ndarray, border: float = WASTE_BORDER_CROP) -> dict:
    """裁去四边水印/角标带后，统计中心主体区域的有效亮度分布（纯 NumPy + np.float32）。

    所有像素运算先转 np.float32，绝不出现 uint8 相减（防下溢）。
    返回 nonblack（Y>20 占比）、nonwhite（Y<235 占比）、p95/p5 亮度分位、
    max_std（三通道标准差最大值）与 y_mean/y_std，供废帧判据与单测使用。
    """
    empty = {'nonblack': 0.0, 'nonwhite': 0.0, 'p95': 0.0, 'p5': 0.0,
             'max_std': 0.0, 'y_mean': 0.0, 'y_std': 0.0, 'size': (0, 0)}
    arr = np.asarray(rgb, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] < 3 or arr.shape[0] < 4 or arr.shape[1] < 4:
        return empty
    arr = arr[..., :3]
    h, w = int(arr.shape[0]), int(arr.shape[1])
    bh = max(1, int(round(h * float(border))))
    bw = max(1, int(round(w * float(border))))
    # 极端长条素材裁完不足 4px 时退回整帧，保证仍可判定
    if h - 2 * bh < 4 or w - 2 * bw < 4:
        bh = bw = 0
    center = arr[bh:h - bh, bw:w - bw]
    f = center.astype(np.float32)
    y = (np.float32(0.299) * f[..., 0] + np.float32(0.587) * f[..., 1]
         + np.float32(0.114) * f[..., 2])
    nonblack = float(np.mean(y > np.float32(WASTE_NONBLACK_LUMA), dtype=np.float32))
    nonwhite = float(np.mean(y < np.float32(235.0), dtype=np.float32))
    p95 = float(np.percentile(y, 95))
    p5 = float(np.percentile(y, 5))
    max_std = max(float(np.std(f[..., k], dtype=np.float32)) for k in range(3))
    return {
        'nonblack': round(nonblack, 6),
        'nonwhite': round(nonwhite, 6),
        'p95': round(p95, 4),
        'p5': round(p5, 4),
        'max_std': round(max_std, 4),
        'y_mean': round(float(np.mean(y, dtype=np.float32)), 4),
        'y_std': round(float(np.std(y, dtype=np.float32)), 4),
        'size': (int(center.shape[1]), int(center.shape[0])),
    }


def is_border_tolerant_waste_frame(
    rgb: np.ndarray,
    border: float = WASTE_BORDER_CROP,
    nonblack_ratio: float = WASTE_NONBLACK_RATIO,
    dark_p95: float = WASTE_DARK_P95,
    flat_std: float = WASTE_FLAT_STD,
    bright_p5: float = WASTE_BRIGHT_P5,
) -> bool:
    """抗水印黑屏/白屏废帧判据（轨 2 专用，纯 NumPy + np.float32）。

    只看裁边后的中心主体区，四边 13% 的水印/UP 主角标/bilibili logo 带全部不计入：
      * 黑屏：中心区 95 分位亮度 < 22 且最大通道标准差 < 6.0（整体压黑、无结构）；
              或中心区非黑像素占比 < 4% 且同样无结构（纯黑底 + 稀疏噪点）。
      * 白屏：中心区 5 分位亮度 > 238 且最大通道标准差 < 6.0（纯白闪屏）；
              或中心区非白像素占比 < 4% 且同样无结构。
    正常暗场/夜景只要中心区有真实内容（窗口灯光、星空纹理、主体轮廓），
    其 p95 或通道标准差必然抬高，不会被判废。
    """
    st = border_tolerant_center_stats(rgb, border=border)
    if st['size'][0] <= 0 or st['size'][1] <= 0:
        return False
    flat = st['max_std'] < float(flat_std)
    flat_loose = st['max_std'] < float(WASTE_FLAT_STD_LOOSE)
    # 黑屏：整体压黑无结构，或中心区几乎全是黑底
    if st['p95'] < float(dark_p95) and flat:
        return True
    if st['nonblack'] < float(nonblack_ratio) and st['p95'] < float(dark_p95) and flat_loose:
        return True
    # 白屏：整体过曝无结构，或中心区几乎全是白底
    if st['p5'] > float(bright_p5) and flat:
        return True
    if st['nonwhite'] < float(nonblack_ratio) and st['p5'] > float(WASTE_BRIGHT_P5_LOOSE) and flat_loose:
        return True
    return False


def _ink_on_upscaled(rgb: np.ndarray, scale: int = 2) -> float:
    """在 2× 尺寸的帧上测 inkFraction（detail.js/frames.js 口径）。

    上游在 oversample=2 的解码图上测 ink，阈值 0.004 是在该尺度标定的；
    直接在 96×54 扫描帧上测会把小字细节抹平，zoom 提示系统性漏标。
    """
    try:
        im = Image.fromarray(np.ascontiguousarray(rgb, dtype=np.uint8), mode='RGB')
        im = im.resize((im.width * scale, im.height * scale), Image.BILINEAR)
        return ink_fraction(np.asarray(im, dtype=np.uint8))
    except Exception:
        return ink_fraction(rgb)


def ink_fraction(rgb: np.ndarray, threshold: float = 16.0, stride: int = 2) -> float:
    """5×5 积分图高对比度像素占比，判断格子是否含细文字/代码。"""
    f = rgb.astype(np.float64)
    y = 0.299 * f[:, :, 0] + 0.587 * f[:, :, 1] + 0.114 * f[:, :, 2]
    h, w = y.shape
    if h < 5 or w < 5:
        return 0.0
    integ = np.pad(y, ((1, 0), (1, 0)), mode='constant').cumsum(axis=0).cumsum(axis=1)
    js = np.arange(0, h, stride)
    is_ = np.arange(0, w, stride)
    y0 = np.maximum(0, js - 2)[:, None]
    y1 = np.minimum(h, js + 3)[:, None]
    x0 = np.maximum(0, is_ - 2)[None, :]
    x1 = np.minimum(w, is_ + 3)[None, :]
    box_sum = integ[y1, x1] - integ[y0, x1] - integ[y1, x0] + integ[y0, x0]
    area = (y1 - y0) * (x1 - x0)
    mean = box_sum / area
    diff = np.abs(y[js[:, None], is_[None, :]] - mean)
    return round(float((diff > threshold).mean()), 4)


def analyze_audio_envelope(
    stream_url: str,
    start: float,
    end: float,
    headers: dict | None = None,
    ffmpeg_cmd: str = 'ffmpeg',
    timeout: int = 25,
) -> dict | None:
    """单次 ffmpeg 同时测 ebur128 瞬时响度与 silencedetect 静音段。"""
    if not stream_url or (ffmpeg_cmd == 'ffmpeg' and not shutil.which('ffmpeg')):
        return None
    span = max(0.2, float(end) - float(start))
    hdrs = headers or {}
    referer = hdrs.get('Referer', ''.join(('https', '://', 'www', '.bilibili.', 'com/')))
    ua = hdrs.get('User-Agent', 'Mozilla/5.0')
    af = f'ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.M,silencedetect=noise={SILENCE_DB}dB:d={SILENCE_MIN}'
    cmd = [ffmpeg_cmd, '-hide_banner', '-nostdin', '-v', 'info']
    if str(stream_url).startswith('http'):
        cmd += ['-headers', f'Referer: {referer}\r\nUser-Agent: {ua}\r\n']
    cmd += [
        '-ss', f'{max(0.0, float(start)):.3f}',
        '-t', f'{span:.3f}',
        '-i', stream_url, '-vn', '-sn', '-dn', '-af', af, '-f', 'null', '-',
    ]
    try:
        kwargs: dict[str, Any] = {'capture_output': True, 'timeout': timeout}
        if os.name == 'nt':
            kwargs['creationflags'] = 0x08000000
        res = subprocess.run(cmd, **kwargs)
    except Exception as exc:
        logging.debug(f'analyze_audio_envelope skipped: {exc}')
        return None
    stderr = (res.stderr or b'').decode('utf-8', errors='ignore')
    series = [float(m.group(1)) for m in re.finditer(r'lavfi\.r128\.M=(-?[0-9.]+)', stderr)]
    s_starts = [float(m.group(1)) for m in re.finditer(r'silence_start:\s*(-?[0-9.]+)', stderr)]
    s_ends = [float(m.group(1)) for m in re.finditer(r'silence_end:\s*(-?[0-9.]+)', stderr)]
    silences = []
    for i, st_t in enumerate(s_starts):
        en_t = s_ends[i] if i < len(s_ends) else span
        if en_t > st_t:
            silences.append({'from': round(start + st_t, 2), 'to': round(start + en_t, 2)})
    audible = [v for v in series if v > LUFS_FLOOR]
    if not audible:
        return None
    mean_v = sum(audible) / len(audible)
    peak_v = max(audible)
    return {
        'series': series,
        'step': 0.1,
        'start': start,
        'end': end,
        'mean': round(mean_v, 1),
        'peak': round(peak_v, 1),
        'dynamic': round(peak_v - min(audible), 1),
        'silences': silences,
    }


def _draw_audio_band(canvas: Image.Image, audio: dict, cut_times: list[float], band_h: int = 44) -> Image.Image:
    """在画布底部追加同时间轴音频包络带（青色响度柱 + 深灰静音块 + 黄色切点线）。"""
    w, h = canvas.size
    out = Image.new('RGB', (w, h + band_h), (16, 18, 22))
    out.paste(canvas, (0, 0))
    draw = ImageDraw.Draw(out)
    t0, t1 = float(audio['start']), float(audio['end'])
    span = max(0.1, t1 - t0)
    # 静音段
    for sil in audio.get('silences') or []:
        x0 = int(max(0.0, (sil['from'] - t0) / span) * w)
        x1 = int(min(1.0, (sil['to'] - t0) / span) * w)
        if x1 > x0:
            draw.rectangle((x0, h + 4, x1, h + band_h - 4), fill=(36, 38, 44))
    # 响度柱
    series = audio.get('series') or []
    n = len(series)
    if n > 0:
        for px in range(w):
            idx = min(n - 1, int(px * n / w))
            db = max(LUFS_FLOOR, min(0.0, series[idx]))
            norm = (db - LUFS_FLOOR) / (0.0 - LUFS_FLOOR)
            bar_h = int(norm * (band_h - 8))
            if bar_h > 0:
                draw.line((px, h + band_h - 4, px, h + band_h - 4 - bar_h), fill=(56, 189, 214))
    # 切点刻度
    for ct in cut_times:
        if t0 <= ct <= t1:
            cx = int(((ct - t0) / span) * w)
            draw.line((cx, h + 2, cx, h + band_h - 2), fill=(250, 204, 21), width=1)
    return out


# ============================================================================
# 九、对外两大主入口：1) 视频流智能分镜  2) B 站雪碧图智能筛帧
# ============================================================================

def _find_dense_spans(times: list[float], scores: list[float], start: float, end: float) -> list[tuple[float, float]]:
    """找出视觉变化显著高于全片中位数的密集时间段。"""
    if len(times) < 6 or not scores:
        return []
    med = _quantile(scores, 0.5)
    thr = max(12.0, med * 1.8)
    hot = [t for t, sc in zip(times, scores) if sc >= thr]
    if len(hot) < 3:
        return []
    spans: list[tuple[float, float]] = []
    s0 = s1 = hot[0]
    cnt = 1
    for t in hot[1:]:
        if t - s1 <= 15.0:
            s1 = t
            cnt += 1
        else:
            if cnt >= 3 and (s1 - s0) >= 6.0:
                spans.append((round(max(start, s0), 1), round(min(end, s1), 1)))
            s0 = s1 = t
            cnt = 1
    if cnt >= 3 and (s1 - s0) >= 6.0:
        spans.append((round(max(start, s0), 1), round(min(end, s1), 1)))
    return spans[:3]


def _extract_selected_frames(
    stream_url: str,
    start: float,
    end: float,
    eff_fps: float,
    indices: list[int],
    img_dir: str,
    bvid: str,
    headers: dict | None = None,
    ffmpeg_cmd: str = 'ffmpeg',
    timeout: int = 45,
) -> dict[int, Image.Image]:
    """单次 ffmpeg 连接按帧序号一次性抽取选中帧（<=640px 宽），避免放大 96x54 糊图。"""
    if not indices or (ffmpeg_cmd == 'ffmpeg' and not shutil.which('ffmpeg')):
        return {}
    uniq = sorted({int(i) for i in indices if int(i) >= 0})
    if not uniq:
        return {}
    span = max(0.2, float(end) - float(start))
    hdrs = headers or {}
    referer = hdrs.get('Referer', ''.join(('https', '://', 'www', '.bilibili.', 'com/')))
    ua = hdrs.get('User-Agent', 'Mozilla/5.0')
    expr = '+'.join(rf'eq(n\,{i})' for i in uniq)
    os.makedirs(img_dir, exist_ok=True)
    prefix = os.path.join(img_dir, f'_sel_{bvid}_{os.getpid()}')
    cmd = [ffmpeg_cmd, '-hide_banner', '-nostdin', '-loglevel', 'error']
    if str(stream_url).startswith('http'):
        cmd += ['-headers', f'Referer: {referer}\r\nUser-Agent: {ua}\r\n']
    cmd += [
        '-ss', f'{max(0.0, float(start)):.3f}',
        '-t', f'{span:.3f}',
        '-i', stream_url,
        '-vf', f"fps={eff_fps:.4f},select='{expr}',scale='min(640,iw)':-2",
        '-fps_mode', 'vfr',
        '-frames:v', str(len(uniq)),
        '-q:v', '3',
        f'{prefix}_%03d.jpg',
    ]
    out: dict[int, Image.Image] = {}
    try:
        kwargs: dict[str, Any] = {'capture_output': True, 'timeout': timeout}
        if os.name == 'nt':
            kwargs['creationflags'] = 0x08000000
        res = subprocess.run(cmd, **kwargs)
        if res.returncode == 0:
            for seq_i, frame_idx in enumerate(uniq, 1):
                fp = f'{prefix}_{seq_i:03d}.jpg'
                if os.path.isfile(fp) and os.path.getsize(fp) > 0:
                    with Image.open(fp) as im:
                        out[frame_idx] = im.convert('RGB').copy()
    except Exception as exc:
        logging.warning(f'_extract_selected_frames failed: {exc}')
    finally:
        for seq_i in range(1, len(uniq) + 2):
            fp = f'{prefix}_{seq_i:03d}.jpg'
            if os.path.exists(fp):
                try:
                    os.remove(fp)
                except OSError:
                    pass
    return out


def select_track2_segment_frames(
    segs: list[dict],
    n_frames: int,
    eff_fps: float,
    start: float,
    waste_flags,
    means=None,
    ink_fn=None,
    search_sec: float = WASTE_SEARCH_SEC,
    gap_guard_sec: float | None = None,
) -> dict:
    """轨 2 选帧：为每个分镜段选代表帧，并做抗水印黑屏/白屏废帧替换与整段剔除。

    waste_flags：长度 = n_frames 的布尔序列（True = 命中抗水印黑屏/白屏废帧）。
    ink_fn(i) -> float：可选，返回第 i 帧的 ink 可读性分（不传则取中位帧）。
    gap_guard_sec：可选，最大未采样空档护栏（一般传动态最大跨度）。
    策略（严格保序，只换帧不换段序）：
      1) 段内候选（避开转场首尾 15%）里优先取非废帧中 ink 最高者；
      2) 段内仍全废时，放宽到整段再找一次（向前/向内取最近有效帧）；
      3) 整段皆废（如片尾淡黑尾幕）→ 直接剔除该段，计入 dropped_waste；
      4) 仅当剔除会造成超过 gap_guard_sec 的盲区时，才在 search_sec 窗口内回退取最近有效帧；
      5) 安全底线：若全部段都被剔除（极端全黑素材），强制保留 1 段 1 帧。
    返回 {'picks','kept','dropped','waste_frames','waste_replaced','dropped_waste'}。
    """
    n = max(0, int(n_frames))
    if n <= 0:
        return {'picks': [], 'kept': [], 'dropped': [], 'waste_frames': 0,
                'waste_replaced': 0, 'dropped_waste': 0}
    wf = np.asarray(waste_flags, dtype=bool) if waste_flags is not None else np.zeros(n, dtype=bool)
    if wf.size != n:
        wf = np.resize(wf, n) if wf.size else np.zeros(n, dtype=bool)
    valid = ~wf
    waste_total = int(wf.sum())

    def _ink(i: int) -> float:
        if ink_fn is None:
            return 0.0
        try:
            return float(ink_fn(i))
        except Exception:
            return 0.0

    def _best(cands: list[int]) -> int:
        if not cands:
            return 0
        if ink_fn is None:
            return cands[len(cands) // 2]
        best_i, best_v = cands[len(cands) // 2], -1.0
        for ci in cands:
            v = _ink(ci)
            if v > best_v:
                best_v, best_i = v, ci
        return best_i

    picks: list[dict] = []
    dropped: list[int] = []
    replaced = 0
    win = max(1, int(round(max(0.5, float(search_sec)) * max(0.1, float(eff_fps)))))
    for si, seg in enumerate(segs or []):
        i0 = int(round((float(seg.get('from', start)) - start) * eff_fps))
        i1 = int(round((float(seg.get('to', start)) - start) * eff_fps))
        i0 = max(0, min(n - 1, i0))
        i1 = max(i0, min(n - 1, i1))
        margin = max(0, int((i1 - i0) * 0.15))
        lo = i0 + margin
        hi = max(lo + 1, i1 - margin + 1)
        cand = list(range(lo, min(n, hi)))
        if len(cand) > 5:
            step_c = max(1, len(cand) // 5)
            cand = cand[::step_c]
        good = [i for i in cand if bool(valid[i])]
        if good:
            picks.append({'seg': si, 'frame': _best(good), 'moved': False})
            continue
        wide = [i for i in range(i0, i1 + 1) if bool(valid[i])]
        if wide:
            picks.append({'seg': si, 'frame': _best(wide), 'moved': True})
            replaced += 1
            continue
        # 整段皆废（如片尾淡黑尾幕）：先记剔除，盲区护栏在后处理里统一判定
        picks.append({'seg': si, 'frame': None, 'moved': False, 'i0': i0, 'i1': i1})
        dropped.append(si)

    # 盲区护栏：剔除后若前后采样点距离超过 gap_guard_sec，则回退到窗口内最近有效帧
    if dropped and gap_guard_sec is not None and float(gap_guard_sec) > 0:
        guard = float(gap_guard_sec)
        kept_times = {}
        for p in picks:
            if p.get('frame') is not None:
                kept_times[p['seg']] = start + float(p['frame']) / eff_fps
        for p in picks:
            if p.get('frame') is not None:
                continue
            si = p['seg']
            prev_t, next_t = start, start + max(0.0, (n - 1)) / max(0.1, eff_fps)
            for k, tv in kept_times.items():
                if k < si and tv >= prev_t:
                    prev_t = tv
                if k > si and tv <= next_t:
                    next_t = tv
            if next_t - prev_t <= guard + 1e-6:
                continue
            i0, i1 = int(p.get('i0', 0)), int(p.get('i1', n - 1))
            found = None
            for d in range(1, win + 1):
                a = i0 - d
                if a >= 0 and bool(valid[a]):
                    found = a
                    break
                b = i1 + d
                if b < n and bool(valid[b]):
                    found = b
                    break
            if found is not None:
                p['frame'] = found
                p['moved'] = True
                kept_times[si] = start + float(found) / eff_fps
                replaced += 1
        dropped = [p['seg'] for p in picks if p.get('frame') is None]

    # 安全底线：极端素材全片皆黑时，至少保留 1 段 1 帧，绝不返回空图
    if segs and len(dropped) >= len(segs):
        best_seg, best_val = 0, -1.0
        for si, seg in enumerate(segs):
            i0 = max(0, min(n - 1, int(round((float(seg.get('from', start)) - start) * eff_fps))))
            i1 = max(i0, min(n - 1, int(round((float(seg.get('to', start)) - start) * eff_fps))))
            seg_mean = 0.0
            if means is not None and n > 0:
                seg_mean = float(np.mean(np.asarray(means[i0:i1 + 1], dtype=np.float32)))
            if seg_mean > best_val:
                best_val, best_seg = seg_mean, si
        i0 = max(0, min(n - 1, int(round((float(segs[best_seg].get('from', start)) - start) * eff_fps))))
        i1 = max(i0, min(n - 1, int(round((float(segs[best_seg].get('to', start)) - start) * eff_fps))))
        mid = (i0 + i1) // 2
        for p in picks:
            if p['seg'] == best_seg:
                p['frame'] = mid
                p['moved'] = False
                break
        dropped = [d for d in dropped if d != best_seg]

    kept = [i for i in range(len(segs or [])) if i not in set(dropped)]
    return {
        'picks': picks,
        'kept': kept,
        'dropped': dropped,
        'waste_frames': waste_total,
        'waste_replaced': replaced,
        'dropped_waste': len(dropped),
    }


def layout_stats(rects: list[dict], canvas_w: int, used_h: int) -> dict:
    """统计分镜画布的行填充率/死区占比（像素口径，供回执与验收打印）。

    fill：格子总面积 / 画布有效面积（不含底部音频带）；last_row_fill：末行格子面积 /
    末行包围盒面积（1 - 垂直黑洞占比）。
    """
    if not rects:
        return {'rows': [], 'last_row': None, 'last_row_fill': 0.0, 'fill': 0.0,
                'dead': 1.0, 'canvas': [int(canvas_w), int(used_h)]}
    rows: dict[int, list[dict]] = {}
    for r in rects:
        rows.setdefault(int(r['py']), []).append(r)
    infos = []
    for py in sorted(rows):
        rr = sorted(rows[py], key=lambda x: x['px'])
        top = py
        bottom = max(r['py'] + r['ph'] for r in rr)
        left = min(r['px'] for r in rr)
        right = max(r['px'] + r['pw'] for r in rr)
        area = sum(r['pw'] * r['ph'] for r in rr)
        bbox = max(1, (right - left) * (bottom - top))
        infos.append({
            'y': int(top), 'h': int(bottom - top), 'x0': int(left), 'x1': int(right),
            'fill': round(float(area) / float(bbox), 4),
            'cells': [{'index': int(r['index']), 'px': int(r['px']), 'py': int(r['py']),
                       'pw': int(r['pw']), 'ph': int(r['ph'])} for r in rr],
        })
    total = sum(r['pw'] * r['ph'] for r in rects)
    denom = max(1, int(canvas_w) * int(used_h))
    fill = float(total) / float(denom)
    last = infos[-1] if infos else None
    return {'rows': infos, 'last_row': last,
            'last_row_fill': (last['fill'] if last else 0.0),
            'fill': round(fill, 4), 'dead': round(max(0.0, 1.0 - fill), 4),
            'canvas': [int(canvas_w), int(used_h)]}


def build_smart_storyboard_from_stream(
    stream_url: str,
    start: float,
    end: float,
    img_dir: str,
    bvid: str,
    headers: dict | None = None,
    ffmpeg_cmd: str = 'ffmpeg',
    audio_url: str | None = None,
    strategy: str = DEFAULT_STRATEGY,
    max_width: int = 1280,
    max_cells: int = 16,
    src_width: int = 0,
    src_height: int = 360,
) -> dict | None:
    """
    从 DASH 视频流跑完整双核智能分镜：
    单遍解码 → HSV+运动补偿+5类分类+PPT文字运动 → cuts 五阶段 → 密度分档+积分 → DP 装箱 → Pillow 拼图+音频包络。
    返回 {'sheet_path', 'size', 'cells', 'cuts_count', 'text_motion', 'dense_spans', 'max_gap', 'zoom_cells', 'audio_note'}。
    """
    duration = max(0.5, float(end) - float(start))
    # 按时长动态设扫描帧率，控在 45s 同步安全线内
    scan_fps = 6.0 if duration <= 20.0 else (4.0 if duration <= 90.0 else 2.0)
    rgb96, eff_fps = decode_scan_stream(stream_url, start, end, headers=headers, ffmpeg_cmd=ffmpeg_cmd, scan_fps=scan_fps)
    n = rgb96.shape[0]
    if n < 3:
        return None

    rgb64 = _downsample_96x54_to_64x36(rgb96)
    hsv64 = frames_to_hsv(rgb64)
    v_frames = hsv64[:, :, :, 2]
    means = v_frames.mean(axis=(1, 2)).tolist()
    b_frac = bar_fraction(v_frames)

    # 16×9 亮度指纹供 flash.js 打标
    prints = v_frames.reshape(n, FP_H, 4, FP_W, 4).mean(axis=(2, 4)).reshape(n, FP_H * FP_W).astype(np.uint8)
    # 12×7 空间块供 vision 5 类跳变与 PPT 文字运动
    yb, chroma = compute_vision_blocks(rgb96)

    # 逐帧分数：先算 HSV 绝对差，再对候选（>8 分）跑运动补偿
    abs_scores = score_pairs_hsv(hsv64[:-1], hsv64[1:])
    raw_stats = []
    for i in range(n - 1):
        sc = float(abs_scores[i])
        if sc > 8.0:
            mc = mc_ratio_score(hsv64[i], hsv64[i + 1], tau=15.0, radius=2) * 255.0
            # 口径说明（与上游的差异，有意为之）：上游是 scoreMode 二选一，mc 模式整替分数
            # 并把阈值抬到 80；这里保留 abs 刻度（阈值 12）只把 mc 当作上限。
            # 方向保守（只会降分、不会造刀）；若要严格对齐上游，可改成模式开关。
            # mc=0 表示邻域里能找到对应像素（运镜/平移），必须无条件压到 0。
            sc = min(sc, mc)
        raw_stats.append({'t': round(start + (i + 1) / eff_fps, 3), 'score': sc, 'idx': i})
    stats = normalize_scores(raw_stats, means, bar_frac=b_frac)

    # 0.4s 跨帧长时差（抓叠化/渐变）
    lag_frames = max(1, int(round(LONG_SEC * eff_fps)))
    long_stats = []
    if n > lag_frames:
        l_scores = score_pairs_hsv(hsv64[:-lag_frames], hsv64[lag_frames:])
        for i in range(len(l_scores)):
            long_stats.append({'t': round(start + (i + lag_frames) / eff_fps, 3), 'score': float(l_scores[i])})
        long_stats = normalize_scores(long_stats, means, bar_frac=b_frac, offset=lag_frames)

    # ---- cuts.js 五阶段编排（顺序不可变）+ vision 5 类跳变过滤 ----
    # 阶段 0：粗扫（scan.js decideCuts，含自适应阈值/预算/甩镜护栏/尖峰门）
    dec = decide_cuts(stats, duration=duration, threshold='auto', min_gap=0.35, spike_k=2.5)
    raw_cuts = dec['cuts']
    used_thr = dec['threshold']

    # vision 5 类过滤：剔除纯字幕/角标 overlay、纯灯光 light、noise
    cuts = []
    for c in raw_cuts:
        idx = c.get('idx', int(round((c['t'] - start) * eff_fps)) - 1)
        idx = max(0, min(n - 2, idx))
        verdict = classify_jump(yb, chroma, idx)
        kind = verdict['kind']
        if kind in ('overlay', 'light', 'noise'):
            continue
        if kind == 'partial':
            st_v = verdict['stat']
            if not (c['score'] >= used_thr * VISION_DEFAULTS['cut_escape']
                    and st_v['changedFrac'] >= VISION_DEFAULTS['cut_escape_frac']):
                continue
        cuts.append(c)

    # 叠化/渐变转场在 scan 阶段并入（scan.js 内部完成），先于补刀链
    graduals = detect_gradual(long_stats, stats, threshold=max(12.0, used_thr), existing_cuts=[c['t'] for c in cuts])
    if graduals:
        cuts = suppress_close(cuts + graduals, 0.35)

    # 阶段 1：极静素材补刀（密度 < STILL_PER_SEC 才进，会替换整批）
    if len(stats) > 20 and (len(cuts) / max(1.0, duration)) < STILL_PER_SEC:
        # cuts.js 用 capGap 并刀，生产链路 capGap=0（不并）；硬编码 0.35 会让补刀数偏少
        spikes = suppress_close(spike_cuts(stats, k=4.0, min_abs=STILL_MIN_ABS['abs'], half_window=12), 0.0)
        if should_take_spikes(len(cuts), len(spikes), duration, [x['t'] for x in spikes], [x['t'] for x in cuts]):
            cuts = spikes

    # 阶段 2：爆点细扫（2s 窗内自适应间隔重判，细刀多于粗刀才整窗采纳）
    refined = refine_cuts_by_window(
        stats, eff_fps, cuts, win_sec=2.0,
        min_score=MIN_REFINE_SCORE, coarse_threshold=used_thr,
    )
    cuts = refined['cuts']

    # 阶段 3：丐中丐合并（cuts+1 > ONE_SHEET_CAP 才触发）
    cuts = cap_to_one_sheet(cuts, strategy=strategy)
    # 阶段 4：flash.js 打标（只加 type/evidence，不增不删）
    cuts = tag_cuts(cuts, prints=prints, means=means, fps=eff_fps, scores=[s['score'] for s in stats], start=start)

    cut_times = [c['t'] for c in cuts]
    # 无切点 PPT 文字运动检测
    micro = micro_motion_stats(yb)
    text_motion, text_marks = detect_text_motion(micro, cuts, duration, eff_fps, start=start)

    # 密度曲线 + 绝对阈值变化量积分
    curve = level_curve(duration, eff_fps, [t - start for t in cut_times])
    if text_marks:
        marks = text_marks
    elif STRATEGIES.get(strategy, {}).get('no_integral'):
        marks = []
    else:
        marks = integral_marks(duration, stats, cut_times, start=start, equiv_seconds=6.0, fps=eff_fps)

    segs = frames_from_bounds(duration, cut_times, marks, max_frames=max_cells, start=start)
    dyn_span = dynamic_max_static_span(duration)
    if needs_time_floor(segs, duration):
        segs = split_static_shots(segs, max_sec=dyn_span, cap=max_cells)
    # FREE 预算补帧：慢镜/连续运镜拆分后帧数低于时长合理目标下限时，加回空档采样点
    target_floor = max(4, min(max_cells, int(round(duration / 8.0)) + 1))
    if len(segs) < target_floor:
        segs = _free_fill_segments(segs, duration, target_floor, eff_fps, stats, start)
    # 确保任意区间不超过动态最大跨度（cut 密集段允许更细）
    segs = split_static_shots(segs, max_sec=dyn_span, cap=max_cells)

    # ---- v2.4.2 抗水印黑屏/白屏废帧过滤（先于档位与装箱，保证格数/布局不再为废帧占位）----
    # 逐帧裁边判废（只看中心主体区，四边 13% 水印/角标带不计入）；再按段做
    # 「同段前移取有效帧 → 段内全废则向外搜最近有效帧 → 仍无则整段剔除」。
    waste_flags = np.zeros(n, dtype=bool)
    for fi in range(n):
        waste_flags[fi] = is_border_tolerant_waste_frame(rgb96[fi])
    sel = select_track2_segment_frames(
        segs, n, eff_fps, start, waste_flags, means=means,
        ink_fn=lambda _i: _ink_on_upscaled(rgb96[_i]),
        gap_guard_sec=dyn_span,
    )
    if sel['dropped']:
        keep_idx = sel['kept']
        remap = {old: new for new, old in enumerate(keep_idx)}
        segs = [segs[i] for i in keep_idx]
        seg_picks = [{'seg': remap[p['seg']], 'frame': p['frame'], 'moved': p['moved']}
                     for p in sel['picks'] if p['seg'] in remap]
    else:
        seg_picks = sel['picks']
    if not segs:
        return None

    # 每段查档位 + 策略调整 + 假切点降一档
    raw_tiers = [level_at(curve, seg['t'] - start) for seg in segs]
    adj_tiers = apply_strategy(raw_tiers, strategy=strategy)
    adj_tiers = apply_mark_boost(adj_tiers, segs, boost=MARK_BOOST)

    # DP 装箱（若超过 1 张图则顺阶缩紧至单张图）
    plan = pack_solve(adj_tiers, bin_cost=BIN_COST.get(strategy, DEFAULT_BIN_COST))
    if plan['bins'] > 1:
        tight = [min(TIER_MAX, t + 1) for t in adj_tiers]
        plan2 = pack_solve(tight, bin_cost=2.5)
        if plan2['bins'] <= plan['bins']:
            plan = plan2

    # 只渲染第 0 张主画布（若仍有余格记入截断提示）
    cells_bin0 = [c for c in plan['cells'] if c['bin'] == 0]
    if not cells_bin0:
        return None

    # 取已判废/已前移的代表帧（废帧已在上面替换或剔除，这里不再重复判废）
    chosen_frames: list[tuple[dict, int, np.ndarray, float, float]] = []
    for cell in cells_bin0:
        seq = int(cell['seq'])
        seg = segs[seq]
        pick = seg_picks[seq] if seq < len(seg_picks) else None
        if pick is not None and pick.get('frame') is not None:
            best_i = int(pick['frame'])
        else:
            i0 = max(0, min(n - 1, int(round((seg['from'] - start) * eff_fps))))
            i1 = max(i0, min(n - 1, int(round((seg['to'] - start) * eff_fps))))
            best_i = (i0 + i1) // 2
        best_i = max(0, min(n - 1, best_i))
        chosen_t = round(start + best_i / eff_fps, 2)
        ink_val = _ink_on_upscaled(rgb96[best_i])
        chosen_frames.append((cell, best_i, rgb96[best_i], chosen_t, ink_val))

    # 单次连接批量拉取选中帧清图，失败项平滑回退 rgb96
    crisp_map = _extract_selected_frames(
        stream_url, start, end, eff_fps, [x[1] for x in chosen_frames],
        img_dir, bvid, headers=headers, ffmpeg_cmd=ffmpeg_cmd,
    )
    if crisp_map:
        sample_im = next(iter(crisp_map.values()))
        eff_w, eff_h = sample_im.size
    else:
        eff_w = src_width if src_width > 0 else VISION_W
        eff_h = src_height if src_height > 0 else VISION_H

    # 计算画布像素尺寸（锁宽 <= max_width，保持源视频真实宽高比）
    aspect = float(eff_w) / float(max(1, eff_h))
    canvas_w = min(max_width, 960 if aspect < 0.8 else 1280)
    full_h = max(240, int(round(canvas_w / aspect)))
    rects = to_rects(cells_bin0, canvas_w, full_h, bin_idx=0)
    used_h = min(full_h, max(r['py'] + r['ph'] for r in rects))

    canvas = Image.new('RGB', (canvas_w, used_h), (18, 18, 20))
    draw = ImageDraw.Draw(canvas)
    font = _load_font(13)

    zoom_cells = []
    sampled_times = []
    for rect, (_, best_i, frame_rgb, chosen_t, ink_val) in zip(rects, chosen_frames):
        sampled_times.append(chosen_t)
        src_im = crisp_map.get(best_i) or Image.fromarray(frame_rgb, mode='RGB')
        im = src_im.resize((rect['pw'], rect['ph']), Image.LANCZOS)
        canvas.paste(im, (rect['px'], rect['py']))
        # detail.js/frames.js 口径：在 2× 格尺寸的解码图上测 ink（96×54 上测会系统性漏标）
        try:
            ink_im = src_im.convert('RGB').resize(
                (max(8, rect['pw'] * 2), max(8, rect['ph'] * 2)), Image.BILINEAR)
            ink_val = ink_fraction(np.asarray(ink_im, dtype=np.uint8))
        except Exception:
            ink_val = 0.0
        # 1px 细缝边框
        draw.rectangle((rect['px'], rect['py'], rect['px'] + rect['pw'] - 1, rect['py'] + rect['ph'] - 1), outline=(28, 30, 36))
        # 左上角深底白字角标：#序号 [MM:SS]
        badge = f"#{rect['index']} [{_format_tc(chosen_t)}]"
        bw_px = min(rect['pw'] - 2, max(64, len(badge) * 7 + 8))
        bh_px = min(rect['ph'] - 2, 18)
        draw.rectangle((rect['px'] + 1, rect['py'] + 1, rect['px'] + bw_px, rect['py'] + bh_px), fill=(12, 14, 18))
        draw.text((rect['px'] + 4, rect['py'] + 2), badge, fill=(242, 244, 248), font=font)
        # detail.js 可读性缩放检测：cellScale = srcH / cellH（与上游 detail.js:97-100 同式）
        scale = max(1.0, float(eff_h) / max(1.0, float(rect['ph'])))
        if ink_val >= ZOOM_MIN_INK and scale >= ZOOM_MIN_SCALE:
            zoom_cells.append(f"#{rect['index']}({_format_tc(chosen_t)})")

    # 同轴音频包络带（仅在有声时绘制）
    audio_note = ''
    audio_src = audio_url or stream_url
    audio = analyze_audio_envelope(audio_src, start, end, headers=headers, ffmpeg_cmd=ffmpeg_cmd)
    if audio:
        canvas = _draw_audio_band(canvas, audio, cut_times, band_h=42)
        audio_note = f"均值 {audio['mean']} LUFS / 峰值 {audio['peak']} LUFS / 静音段 {len(audio['silences'])} 处"

    os.makedirs(img_dir, exist_ok=True)
    sheet_path = os.path.join(img_dir, f'smart_grid_{bvid}_{int(start)}_{int(end)}.jpg')
    canvas.save(sheet_path, 'JPEG', quality=88)

    # 统计最长未采样空档与视觉高密段
    sampled_times.sort()
    gaps = [sampled_times[0] - start] + [sampled_times[i + 1] - sampled_times[i] for i in range(len(sampled_times) - 1)] + [end - sampled_times[-1]]
    max_gap = round(max(gaps) if gaps else duration, 1)
    dense_spans = _find_dense_spans([s['t'] for s in stats], [s['score'] for s in stats], start, end)

    # 画布最终高度紧贴所有格子实际最大 py + ph（不留画布级多余黑边），
    # 音频包络条再无缝续在其下（_draw_audio_band 内 paste 到 (0,0)）。
    lay = layout_stats(rects, canvas_w, used_h)
    return {
        'sheet_path': sheet_path,
        'size': canvas.size,
        'cells': len(rects),
        'total_planned': len(segs),
        'cuts_count': len(cuts),
        'refined_spans': refined['refined'],
        'text_motion': text_motion,
        'dense_spans': dense_spans,
        'max_gap': max_gap,
        'zoom_cells': zoom_cells[:8],
        'audio_note': audio_note,
        'bar_frac': b_frac,
        'dropped_waste': int(sel.get('dropped_waste', 0)),
        'waste_frames': int(sel.get('waste_frames', 0)),
        'waste_replaced': int(sel.get('waste_replaced', 0)),
        'layout': lay,
    }


def _find_dense_spans_from_scores(
    times: list[float],
    scores: np.ndarray,
    start: float,
    end: float,
    duration: float,
) -> list[tuple[float, float]]:
    """基于归一化 [0,1] 的视觉变化分滑窗定位高密变化区间（轨 1 输出）。

    滑窗长度自适应：约 8% 时长（最小 6s，最大 30s），窗口内均值 >= 全局均值 * 1.3
    且高于 0.25 的连续窗口合并为一段，最多输出 3 段，与轨 2 dense_spans 格式对齐。
    """
    if len(times) < 4 or len(scores) != len(times):
        return []
    s = np.asarray(scores, dtype=np.float32)
    global_mean = float(np.mean(s.astype(np.float32)))
    win = max(3, min(len(times), int(round(len(times) * 0.08))))
    thr = max(0.18, global_mean * 1.3)
    prefix = np.concatenate(([0.0], np.cumsum(s, dtype=np.float64)))
    window_mean = (prefix[win:] - prefix[:-win]) / float(win)
    hot = np.flatnonzero(window_mean >= thr)
    if hot.size == 0:
        return []
    spans: list[tuple[float, float]] = []
    lo = int(hot[0]); hi = int(hot[0]) + win - 1
    for idx in hot[1:]:
        idx = int(idx)
        if idx <= hi + max(1, win // 2):
            hi = max(hi, idx + win - 1)
        else:
            t0 = max(start, times[lo]); t1 = min(end, times[hi])
            if t1 - t0 >= max(3.0, duration * 0.02):
                spans.append((round(float(t0), 1), round(float(t1), 1)))
            lo, hi = idx, idx + win - 1
    t0 = max(start, times[lo]); t1 = min(end, times[hi])
    if t1 - t0 >= max(3.0, duration * 0.02):
        spans.append((round(float(t0), 1), round(float(t1), 1)))
    return spans[:3]


def _aks_rebalance_gaps(
    chosen: list[int],
    times: list[float],
    scores: np.ndarray,
    valid_mask: np.ndarray,
    start_t: float,
    end_t: float,
    max_gap_cap: float,
) -> list[int]:
    """最终时间再平衡：在最密簇与最大盲区之间搬移帧，保证固定预算下最大间隔最小。"""
    s = np.asarray(scores, dtype=np.float32)
    cur = sorted(chosen)
    if len(cur) < 3:
        return cur
    for _ in range(32):
        ts = [times[i] for i in cur]
        gaps = ([ts[0] - start_t] + [ts[i + 1] - ts[i] for i in range(len(ts) - 1)] + [end_t - ts[-1]])
        worst = max(gaps)
        if worst <= max_gap_cap + 1e-6:
            break
        wi = max(range(len(gaps)), key=lambda j: gaps[j])
        # 盲区范围
        if wi == 0:
            lo, hi = start_t, ts[0]
        elif wi == len(gaps) - 1:
            lo, hi = ts[-1], end_t
        else:
            lo, hi = ts[wi - 1], ts[wi]
        cand = [i for i in range(len(times)) if valid_mask[i] and i not in cur and lo < times[i] < hi]
        if not cand:
            break
        fill = min(cand, key=lambda i: (abs(times[i] - (lo + hi) / 2.0), -float(s[i])))
        # 找最密簇（含首尾间隔）中的冗余帧
        inner = list(range(1, len(cur) - 1))
        if not inner:
            break
        densest = min(inner, key=lambda j: ts[j] - ts[j - 1])
        remove = cur[densest]
        trial = sorted([i for i in cur if i != remove] + [fill])
        t_trial = [times[i] for i in trial]
        g_trial = ([t_trial[0] - start_t] + [t_trial[i + 1] - t_trial[i] for i in range(len(t_trial) - 1)] + [end_t - t_trial[-1]])
        if max(g_trial) >= worst - 1e-6:
            # 尝试其他内部帧
            improved = False
            for rm in cur[1:-1]:
                t2 = sorted([i for i in cur if i != rm] + [fill])
                tt = [times[i] for i in t2]
                gg = ([tt[0] - start_t] + [tt[i + 1] - tt[i] for i in range(len(tt) - 1)] + [end_t - tt[-1]])
                if max(gg) < worst - 1e-6:
                    cur, improved = t2, True
                    break
            if not improved:
                break
        else:
            cur = trial
    return cur


def _aks_max_gap_repair(
    chosen: list[int],
    times: list[float],
    scores: np.ndarray,
    valid_mask: np.ndarray,
    start_t: float,
    end_t: float,
    max_gap_cap: float,
    budget: int | None = None,
    allow_replace: bool = True,
) -> list[int]:
    """Post-AKS 安全兜底：把超过 max_gap_cap 的盲区补帧；预算有限时替换最密簇中冗余度最高的帧。

    budget 为总格数硬上限；达上限时只替换不新增，确保横 16 / 竖 12 格上限不被破坏。
    """
    s = np.asarray(scores, dtype=np.float32)
    vm = np.asarray(valid_mask, dtype=bool)
    cur = sorted(chosen)
    if len(cur) < 2:
        return cur
    hard_budget = int(budget) if budget is not None else int(vm.sum())
    hard_budget = min(hard_budget, int(vm.sum()))
    # 找出所有超 cap 的相邻间隔，按跨度降序处理
    guard = 0
    while guard < 16:
        guard += 1
        sel_t = [times[i] for i in cur]
        gaps = [(sel_t[i + 1] - sel_t[i], i) for i in range(len(sel_t) - 1)]
        gaps += [(sel_t[0] - start_t, -1), (end_t - sel_t[-1], -2)]  # 首尾盲区
        worst_gap, wi = max(gaps, default=(0.0, -1))
        if worst_gap <= max_gap_cap:
            break
        if wi == -1:
            l_t, r_t = start_t, sel_t[0]
        elif wi == -2:
            l_t, r_t = sel_t[-1], end_t
        else:
            l_t, r_t = sel_t[wi], sel_t[wi + 1]
        mid_t = (l_t + r_t) / 2.0
        # 盲区中点附近最高分有效帧（未选中）
        cand = [i for i in range(len(times)) if vm[i] and i not in cur and l_t < times[i] < r_t]
        if not cand:
            break
        fill = min(cand, key=lambda i: (abs(times[i] - mid_t), -float(s[i])))
        if len(cur) < hard_budget:
            cur = cur + [fill]
        elif not allow_replace:
            break
        else:
            # 预算已满：用盲区最高分帧替换最密簇中冗余度最高的帧（避开首尾）
            cur_sorted_t = [times[i] for i in cur]
            inner = list(range(1, len(cur) - 1))
            if not inner:
                break
            densest = min(inner, key=lambda j: cur_sorted_t[j] - cur_sorted_t[j - 1])
            pair = (cur[densest - 1], cur[densest])
            redundant = min(pair, key=lambda i: float(s[i]))
            if redundant == fill:
                break
            # 允许移除任意内部冗余帧（不破坏首尾），寻找全局最优替换
            remove_cands = [i for i in cur[1:-1] if i != fill]
            best_new = None
            best_max = worst_gap
            for rm in remove_cands:
                trial = [i for i in cur if i != rm] + [fill]
                t_trial = [times[i] for i in trial]
                m = max([t_trial[0] - start_t] + [t_trial[j + 1] - t_trial[j] for j in range(len(t_trial) - 1)] + [end_t - t_trial[-1]], default=0.0)
                if m < best_max - 1e-6:
                    best_max, best_new = m, trial
            if best_new is None:
                if budget is not None and len(cur) < int(budget):
                    cur = sorted(cur + [fill])
                    continue
                break
            cur = best_new
        cur = sorted(cur)
    return cur


def _minmax_unit(values: np.ndarray) -> np.ndarray:
    """np.float32 安全 min-max 归一化到 [0, 1]；常量输入返回全零。"""
    arr = np.asarray(values, dtype=np.float32)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    arr = np.clip(arr, 0.0, None)
    if arr.size == 0:
        return np.zeros(0, dtype=np.float32)
    lo = float(arr.min())
    hi = float(arr.max())
    if hi - lo > 1e-6:
        return ((arr - np.float32(lo)) / np.float32(hi - lo)).astype(np.float32)
    return np.zeros(arr.shape, dtype=np.float32)


def align_pbp_curve(
    times: list[float],
    events: list[float] | tuple[float, ...] | None,
    step_sec: float = 1.0,
    sigma: float = ATTENTION_SIGMA_SEC,
) -> np.ndarray:
    """把 pbp 原始 events.default 热度序列按候选帧时间戳做 ±3s 高斯核加权采样。

    返回 np.float32 曲线并归一化到 [0, 1]。无有效曲线时返回全零（调用方据此退化）。
    """
    ts = np.asarray(times, dtype=np.float32)
    if ts.size == 0:
        return np.zeros(0, dtype=np.float32)
    try:
        step = float(step_sec)
    except (TypeError, ValueError):
        step = 1.0
    vals: list[float] = []
    for value in events or ():
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if math.isfinite(number):
            vals.append(max(0.0, number))
    if not vals or not math.isfinite(step) or step <= 0.0:
        return np.zeros(ts.shape, dtype=np.float32)
    heat = np.asarray(vals, dtype=np.float32)
    if float(heat.max()) <= 0.0:
        return np.zeros(ts.shape, dtype=np.float32)
    centers = (np.arange(heat.size, dtype=np.float32) * np.float32(step)).astype(np.float32)
    radius = np.float32(3.0 * float(sigma))
    out = np.zeros(ts.shape, dtype=np.float32)
    # 分块向量化：每块 128 帧，避免长视频 x 长 pbp 序列一次性铺开大矩阵。
    for begin in range(0, ts.size, 128):
        block = ts[begin:begin + 128]
        diff = block[:, None] - centers[None, :]
        weight = np.exp(-((diff / np.float32(sigma)) ** 2), dtype=np.float32)
        weight[np.abs(diff) > radius] = 0.0
        denom = np.sum(weight, axis=1, dtype=np.float32)
        numer = np.sum(weight * heat[None, :], axis=1, dtype=np.float32)
        out[begin:begin + 128] = np.divide(
            numer, denom, out=np.zeros_like(numer), where=denom > np.float32(1e-6))
    return _minmax_unit(out)


def peaks_attention_curve(
    times: list[float],
    peaks: list[float] | tuple[float, ...] | None,
    sigma: float = ATTENTION_SIGMA_SEC,
) -> np.ndarray:
    """兼容旧的 pbp_peaks 入参：把峰值时刻转成 ±3s 高斯注意力曲线（[0,1] np.float32）。"""
    ts = np.asarray(times, dtype=np.float32)
    if ts.size == 0:
        return np.zeros(0, dtype=np.float32)
    out = np.zeros(ts.shape, dtype=np.float32)
    for peak in peaks or ():
        try:
            value = float(peak)
        except (TypeError, ValueError):
            continue
        if math.isfinite(value):
            out += np.exp(-(((ts - np.float32(value)) / np.float32(sigma)) ** 2), dtype=np.float32)
    return _minmax_unit(out)


def danmaku_density_curve(
    times: list[float],
    danmaku_times: list[float] | tuple[float, ...] | None,
    sigma: float = ATTENTION_SIGMA_SEC,
) -> np.ndarray:
    """把原始弹幕时间戳按候选帧时间戳做 ±3s 高斯核密度估计，返回 [0,1] np.float32。"""
    ts = np.asarray(times, dtype=np.float32)
    if ts.size == 0:
        return np.zeros(0, dtype=np.float32)
    stamps: list[float] = []
    for value in danmaku_times or ():
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if math.isfinite(number) and number >= 0.0:
            stamps.append(number)
    if not stamps:
        return np.zeros(ts.shape, dtype=np.float32)
    stamp_arr = np.asarray(stamps, dtype=np.float32)
    radius = np.float32(3.0 * float(sigma))
    density = np.zeros(ts.shape, dtype=np.float32)
    for begin in range(0, ts.size, 128):
        block = ts[begin:begin + 128]
        diff = block[:, None] - stamp_arr[None, :]
        weight = np.exp(-((diff / np.float32(sigma)) ** 2), dtype=np.float32)
        weight[np.abs(diff) > radius] = 0.0
        density[begin:begin + 128] = np.sum(weight, axis=1, dtype=np.float32)
    return _minmax_unit(density)


def fuse_attention_scores(
    visual_scores: np.ndarray,
    pbp_norm: np.ndarray | None = None,
    danmaku_norm: np.ndarray | None = None,
) -> np.ndarray:
    """受控权重融合：HSV 视觉变化分为主信号，pbp + 弹幕密度作为注意力加成。

    visual 保留 1 - 总权重；pbp/弹幕同时可用时总权重 0.32（0.16 + 0.16）。
    全程 np.float32，返回 [0, 1] 融合得分。
    """
    base = np.clip(np.nan_to_num(np.asarray(visual_scores, dtype=np.float32),
                                 nan=0.0, posinf=0.0, neginf=0.0), 0.0, 1.0)
    attention = np.zeros(base.shape, dtype=np.float32)
    weight = 0.0
    if pbp_norm is not None:
        pbp = np.clip(np.nan_to_num(np.asarray(pbp_norm, dtype=np.float32),
                                    nan=0.0, posinf=0.0, neginf=0.0), 0.0, 1.0)
        if pbp.shape == base.shape and float(np.max(pbp, initial=0.0)) > 0.0:
            attention += np.float32(ATTENTION_WEIGHT_PBP) * pbp
            weight += ATTENTION_WEIGHT_PBP
    if danmaku_norm is not None:
        danmaku = np.clip(np.nan_to_num(np.asarray(danmaku_norm, dtype=np.float32),
                                        nan=0.0, posinf=0.0, neginf=0.0), 0.0, 1.0)
        if danmaku.shape == base.shape and float(np.max(danmaku, initial=0.0)) > 0.0:
            attention += np.float32(ATTENTION_WEIGHT_DANMAKU) * danmaku
            weight += ATTENTION_WEIGHT_DANMAKU
    if weight <= 0.0:
        return base.astype(np.float32)
    fused = base * np.float32(1.0 - weight) + attention
    return np.clip(fused, 0.0, 1.0).astype(np.float32)


def sprite_frame_stats(rgb: np.ndarray) -> dict:
    """单帧空间结构 / 色彩集中度统计（纯 NumPy，np.float32）。

    grad：Y 通道平均梯度能量（归一化 0~1）；hf：拉普拉斯高频能量；
    sat：平均饱和度；hue_conc：饱和度加权的主色相分箱占比；
    v_std / v_mean：亮度标准差与均值（归一化 0~1）。
    """
    arr = np.asarray(rgb, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] < 3 or arr.shape[0] < 4 or arr.shape[1] < 4:
        return {'grad': 0.0, 'hf': 0.0, 'sat': 0.0, 'hue_conc': 0.0,
                'v_std': 0.0, 'v_mean': 0.0}
    arr = arr[..., :3]
    y = (np.float32(0.299) * arr[..., 0].astype(np.float32)
         + np.float32(0.587) * arr[..., 1].astype(np.float32)
         + np.float32(0.114) * arr[..., 2].astype(np.float32)) * np.float32(1.0 / 255.0)
    gx = np.abs(np.diff(y, axis=1))
    gy = np.abs(np.diff(y, axis=0))
    grad = np.float32(0.5) * (np.mean(gx, dtype=np.float32) + np.mean(gy, dtype=np.float32))
    lap = np.abs(np.float32(4.0) * y[1:-1, 1:-1]
                 - y[:-2, 1:-1] - y[2:, 1:-1] - y[1:-1, :-2] - y[1:-1, 2:])
    hf = np.mean(lap, dtype=np.float32) if lap.size else np.float32(0.0)
    hsv = frames_to_hsv(arr[None, ...])[0]
    sat = hsv[..., 1] * np.float32(1.0 / 255.0)
    val = hsv[..., 2] * np.float32(1.0 / 255.0)
    hue_bins = np.minimum((hsv[..., 0] * np.float32(12.0 / 255.0)).astype(np.int32), 11)
    weight_map = np.where(sat > np.float32(0.05), sat, np.float32(0.0))
    total_weight = float(np.sum(weight_map, dtype=np.float32))
    if total_weight > 1e-6:
        hist = np.bincount(hue_bins.ravel(), weights=weight_map.ravel().astype(np.float64),
                           minlength=12).astype(np.float32)
        hue_conc = float(np.max(hist) / np.float32(total_weight))
    else:
        hue_conc = 0.0
    return {
        'grad': float(grad),
        'hf': float(hf),
        'sat': float(np.mean(sat, dtype=np.float32)),
        'hue_conc': hue_conc,
        'v_std': float(np.std(val, dtype=np.float32)),
        'v_mean': float(np.mean(val, dtype=np.float32)),
    }


def transition_downweight_factors(
    change_score: np.ndarray,
    stats: list[dict],
    valid_mask: np.ndarray | None = None,
) -> np.ndarray:
    """过渡帧/平滑渐变降权因子（np.float32，[0.55, 0.75] 或 1.0）。

    命中条件：高 HSV 帧差 + 低空间结构 + （单一高饱和色相主导 或 平滑渐变/纯色闪白闪黑）。
    只做温和乘法降权，绝不硬删除；未命中帧因子为 1.0。
    """
    scores = np.asarray(change_score, dtype=np.float32)
    n = scores.size
    factors = np.ones(n, dtype=np.float32)
    if n == 0 or not stats or len(stats) != n:
        return factors
    vm = np.ones(n, dtype=bool) if valid_mask is None else np.asarray(valid_mask, dtype=bool)
    pool = scores[vm] if bool(np.any(vm)) else scores
    if pool.size == 0 or float(np.max(pool)) <= 1e-6:
        return factors
    high_change = max(0.45 * float(np.max(pool)), 1.0)
    for i, st in enumerate(stats):
        if st is None or not vm[i] or float(scores[i]) < high_change:
            continue
        grad = float(st.get('grad', 1.0))
        hf = float(st.get('hf', 1.0))
        sat = float(st.get('sat', 0.0))
        conc = float(st.get('hue_conc', 0.0))
        v_std = float(st.get('v_std', 1.0))
        v_mean = float(st.get('v_mean', 0.5))
        low_structure = grad <= TRANSITION_STRUCTURE_FLOOR and hf <= TRANSITION_HF_FLOOR
        hue_dominated = sat >= TRANSITION_SAT_FLOOR and conc >= TRANSITION_HUE_CONC_FLOOR
        flat_light = v_std <= 0.10 and (v_mean >= 0.78 or v_mean <= 0.18)
        smooth_gradient = low_structure and (sat >= 0.18 or flat_light)
        if not (smooth_gradient or (hue_dominated and grad <= TRANSITION_HUE_GRAD_CAP) or flat_light):
            continue
        structure_sev = float(np.clip((TRANSITION_STRUCTURE_FLOOR - grad) / TRANSITION_STRUCTURE_FLOOR,
                                      0.0, 1.0))
        if sat >= TRANSITION_SAT_FLOOR:
            color_sev = float(np.clip((conc - 0.50) / 0.50, 0.0, 1.0))
        else:
            color_sev = float(np.clip((0.10 - v_std) / 0.10, 0.0, 1.0))
        severity = float(np.clip(0.55 * structure_sev + 0.45 * color_sev, 0.0, 1.0))
        factors[i] = np.float32(TRANSITION_FACTOR_BASE
                                - (TRANSITION_FACTOR_BASE - TRANSITION_FACTOR_MIN) * severity)
    return factors


def score_sprite_candidates(
    candidates: list[tuple[float, Image.Image]],
    *,
    pbp_peaks: list[float] | None = None,
    pbp_curve: list[float] | tuple[float, ...] | None = None,
    pbp_step: float | None = None,
    danmaku_times: list[float] | tuple[float, ...] | None = None,
) -> dict:
    """轨1 雪碧图候选帧统一评分（v2.4.1）。

    视觉主信号 = 相邻 HSV 帧差 × 过渡帧降权因子；
    注意力加成 = ±3s 核对齐后的 pbp 曲线（0.16） + 弹幕时间密度（0.16），
    两者都可用时总权重 0.32。返回逐帧分数、注意力曲线与降权因子供单测/调试消费。
    """
    if not candidates:
        return {}
    ordered = sorted(candidates, key=lambda item: float(item[0]))
    times = [float(t) for t, _ in ordered]
    thumbs = np.stack([
        np.asarray(im.convert('RGB').resize((32, 18), Image.BILINEAR), dtype=np.uint8)
        for _, im in ordered
    ], axis=0)
    hsv = frames_to_hsv(thumbs)
    v_ch = hsv[:, :, :, 2]
    v_mean = v_ch.mean(axis=(1, 2))
    rgb_std = thumbs.astype(np.float32).std(axis=(1, 2)).max(axis=1)
    valid_idx = [
        i for i in range(len(ordered))
        if not (v_mean[i] < 12.0 or (v_mean[i] > 245.0 and rgb_std[i] < 10.0) or rgb_std[i] < 5.0)
    ]
    dropped = len(ordered) - len(valid_idx)
    if not valid_idx:
        valid_idx = list(range(len(ordered)))
        dropped = 0
    valid_mask = np.zeros(len(ordered), dtype=bool)
    valid_mask[valid_idx] = True
    adj_diff = (score_pairs_hsv(hsv[:-1], hsv[1:]) if len(ordered) > 1
                else np.zeros(0, dtype=np.float64))
    change_score = np.zeros(len(ordered), dtype=np.float32)
    for i in range(len(ordered)):
        left = float(adj_diff[i - 1]) if i > 0 else 0.0
        right = float(adj_diff[i]) if i < len(adj_diff) else 0.0
        change_score[i] = max(left, right)
    # 过渡帧结构统计复用 32×18 HSV 缩略图（零额外重采样开销）：
    # 梯度能量/拉普拉斯/色相集中度足以区分平滑渐变与多主体实景；
    # 只为高变化候选帧计算，低变化帧因子恒为 1.0，避免默认调用额外开销。
    pool = change_score[valid_mask] if bool(np.any(valid_mask)) else change_score
    high_change = max(0.45 * float(np.max(pool)), 1.0) if pool.size else float('inf')
    stats: list[dict | None] = [None] * len(ordered)
    for i in range(len(ordered)):
        if not valid_mask[i] or float(change_score[i]) < high_change:
            continue
        stats[i] = sprite_frame_stats(thumbs[i])
    factors = transition_downweight_factors(change_score, stats, valid_mask)
    visual_score = _minmax_unit(change_score * factors)
    pbp_norm = None
    if pbp_curve is not None and len(pbp_curve) > 0:
        pbp_norm = align_pbp_curve(times, pbp_curve, float(pbp_step or 1.0))
    elif pbp_peaks:
        pbp_norm = peaks_attention_curve(times, pbp_peaks)
    if pbp_norm is not None and float(np.max(pbp_norm, initial=0.0)) <= 0.0:
        pbp_norm = None
    danmaku_norm = danmaku_density_curve(times, danmaku_times)
    if float(np.max(danmaku_norm, initial=0.0)) <= 0.0:
        danmaku_norm = None
    fused = fuse_attention_scores(visual_score, pbp_norm, danmaku_norm)
    return {
        'ordered': ordered,
        'times': times,
        'change_score': change_score,
        'transition_factor': factors,
        'visual_score': visual_score,
        'pbp_norm': pbp_norm,
        'danmaku_norm': danmaku_norm,
        'score': fused,
        'valid_mask': valid_mask,
        'valid_idx': valid_idx,
        'dropped': dropped,
    }


def aks_select_indices(
    times: list[float],
    scores: np.ndarray,
    valid_mask: np.ndarray,
    target_k: int,
    duration: float,
    max_depth: int = AKS_MAX_DEPTH,
    min_depth: int | None = None,
    t1: float = AKS_T1,
) -> list[int]:
    """v2.4.0 无模型版 AKS 递归判定二分（Judge-and-Split）选帧。

    参数均为闭区间 [l, r] 上的候选序号；scores 已归一化到 [0, 1]（np.float32）；
    valid_mask 标记该帧是否通过废帧过滤。返回按时间升序的选中序号列表。
    """
    n = len(times)
    if n == 0 or target_k <= 0:
        return []
    s = np.asarray(scores, dtype=np.float32)
    vm = np.asarray(valid_mask, dtype=bool)
    if s.shape[0] != n or vm.shape[0] != n:
        return []
    if min_depth is None:
        min_depth = 2 if (duration >= 60.0 and target_k >= 8) else 1
    min_gap = max(AKS_MIN_GAP_BASE, float(duration) / max(1, target_k * 4))

    def valid_in(l: int, r: int) -> list[int]:
        return [i for i in range(l, r + 1) if vm[i]]

    def top_by_score(cands: list[int], m: int, tie_center: bool = False) -> list[int]:
        """按分数降序取 m 个；tie_center=True 时分数接近偏向区间中点。"""
        if m <= 0 or not cands:
            return []
        mid = (cands[0] + cands[-1]) / 2.0
        key = lambda i: (float(s[i]), -abs(i - mid) if tie_center else -i)
        return sorted(sorted(cands, key=key, reverse=True)[:m])

    def min_gap_filter(cands: list[int], m: int, l: int, r: int) -> list[int]:
        """带最小时间间距的 top-m：按分数贪心，跳过与已选帧间隔 < min_gap 的候选；
        若不足 m 个则补入未选的最高分帧（极端密簇情况下仍保证数量）。"""
        picked: list[int] = []
        remaining = sorted(cands, key=lambda i: float(s[i]), reverse=True)
        while remaining and len(picked) < m:
            i = remaining.pop(0)
            if all(abs(times[i] - times[j]) >= min_gap - 1e-9 for j in picked):
                picked.append(i)
        if len(picked) < m:
            for i in sorted(cands, key=lambda i: float(s[i]), reverse=True):
                if len(picked) >= m:
                    break
                if i not in picked:
                    picked.append(i)
        return sorted(picked)

    def recurse(l: int, r: int, m: int, depth: int) -> list[int]:
        if m <= 0 or l > r:
            return []
        cands = valid_in(l, r)
        if not cands:
            return []
        if len(cands) <= m:
            return cands
        if m == 1:
            return top_by_score(cands, 1, tie_center=True)
        if depth >= max_depth:
            # 轻量时间最小间距 top-m；若得分全平（极差 < 1e-4）则近似均匀取
            spread = float(s[cands].max()) - float(s[cands].min())
            if spread < 1e-4:
                step = len(cands) / float(m)
                return sorted(cands[min(len(cands) - 1, int((j + 0.5) * step))] for j in range(m))
            return min_gap_filter(cands, m, l, r)

        # Judge-and-Split：集中高能尖峰直接收口取 top-m（带最小间距）
        top_m = sorted(cands, key=lambda i: float(s[i]), reverse=True)[:m]
        mean_top = float(np.mean(s[top_m].astype(np.float32)))
        mean_all = float(np.mean(s[cands].astype(np.float32)))
        mean_dif = mean_top - mean_all
        if depth >= min_depth and mean_dif >= t1:
            return min_gap_filter(cands, m, l, r)

        # 按时间戳中点二分；中点按候选序号取最接近时间中点者
        t_mid = (times[cands[0]] + times[cands[-1]]) / 2.0
        split = min(cands, key=lambda i: abs(times[i] - t_mid))
        left = [i for i in cands if i <= split]
        right = [i for i in cands if i > split]
        if not left or not right:
            return min_gap_filter(cands, m, l, r)
        m_left = m // 2
        m_right = m - m_left
        # 预算转移：某半区有效帧不足时把剩余预算转给另一半
        if len(left) <= m_left:
            m_right += m_left - len(left)
            m_left = len(left)
        if len(right) <= m_right:
            m_left += m_right - len(right)
            m_right = len(right)
        return sorted(recurse(cands[0], split, m_left, depth + 1) + recurse(split + 1, cands[-1], m_right, depth + 1))

    want = min(int(target_k), int(vm.sum()))
    picked = recurse(0, n - 1, want, 0)
    # 理论上不会发生；保底：若有效帧不足则全取
    if len(picked) < want:
        extra = [i for i in range(n) if vm[i] and i not in picked]
        picked += sorted(extra, key=lambda i: float(s[i]), reverse=True)[:want - len(picked)]
    return sorted(set(picked))


def select_smart_sprites(
    candidates: list[tuple[float, Image.Image]],
    target: int = 12,
    pbp_peaks: list[float] | None = None,
    duration: float | None = None,
    max_gap_repair: bool = True,
    *,
    pbp_curve: list[float] | tuple[float, ...] | None = None,
    pbp_step: float | None = None,
    danmaku_times: list[float] | tuple[float, ...] | None = None,
) -> dict:
    """
    B 站雪碧图全量智能筛帧（v2.4.1 AKS 递归判定二分）：
    1. 剔除纯黑/纯白/极低方差淡入淡出废帧；
    2. 全量算 32×18 HSV 帧差 + 过渡帧降权，识别视觉变化高密段；
    3. pbp 高能曲线与弹幕时间密度按 ±3s 核对齐后以受控权重加成；
    4. 无模型 AKS Judge-and-Split 递归选帧 + Post-AKS Max-Gap 安全兜底；
    返回 {'selected': [(ts, PIL.Image)], 'dense_spans': [(t0, t1)], 'max_gap': float, 'dropped_waste': int}。
    """
    if not candidates:
        return {'selected': [], 'dense_spans': [], 'zoom_cells': [], 'max_gap': 0.0, 'dropped_waste': 0}

    scored = score_sprite_candidates(
        candidates, pbp_peaks=pbp_peaks, pbp_curve=pbp_curve,
        pbp_step=pbp_step, danmaku_times=danmaku_times,
    )
    if not scored:
        return {'selected': [], 'dense_spans': [], 'zoom_cells': [], 'max_gap': 0.0, 'dropped_waste': 0}
    ordered = scored['ordered']
    start_t, end_t = ordered[0][0], ordered[-1][0]
    norm_score = scored['score']
    valid_mask = scored['valid_mask']
    dropped = scored['dropped']

    span_t = float(end_t - start_t)
    target_k = max(1, int(target))

    dense_spans = _find_dense_spans_from_scores(
        [t for t, _ in ordered], norm_score, start_t, end_t, span_t,
    )

    # Post-AKS Max-Gap 安全兜底阈值（target_k >= 12 时启用）
    max_gap_cap = (
        max(AKS_MAX_GAP_CAP_FLOOR, min(AKS_MAX_GAP_CAP_HIGH, span_t / 9.0))
        if target_k >= 12 else float('inf')
    )
    # AKS 递归判定二分选帧（替换全局 MMR + 4 段保底）
    # AKS 递归判定二分选帧（替换全局 MMR + 4 段保底）
    # 预留 1 帧给 Max-Gap 兜底补帧，满载时仍以时间覆盖优先。
    aks_k = target_k - 2 if (max_gap_repair and math.isfinite(max_gap_cap) and target_k >= 6) else target_k
    chosen = aks_select_indices(
        [t for t, _ in ordered], norm_score, valid_mask, aks_k, span_t,
    )
    # 首尾覆盖护栏：AKS 为尖峰让路时可能丢掉首帧/尾帧，补入最接近两端的有效帧
    if chosen and len(chosen) < target_k:
        first = next((i for i in range(len(ordered)) if valid_mask[i]), None)
        last = next((i for i in range(len(ordered) - 1, -1, -1) if valid_mask[i]), None)
        if first is not None and min(chosen) - first > 3.0 and len(chosen) < target_k:
            chosen.append(first)
        if last is not None and last - max(chosen) > 3.0 and len(chosen) < target_k:
            chosen.append(last)
        chosen = sorted(set(chosen))
    if max_gap_repair and math.isfinite(max_gap_cap) and len(chosen) >= 2:
        chosen = _aks_max_gap_repair(
            chosen, [t for t, _ in ordered], norm_score, valid_mask,
            start_t, end_t, max_gap_cap, budget=target_k, allow_replace=True,
        )
        # 最终时间再平衡：把最密簇的冗余帧移到最大盲区，直到 gap <= cap 或无法改善
        chosen = _aks_rebalance_gaps(
            chosen, [t for t, _ in ordered], norm_score, valid_mask,
            start_t, end_t, max_gap_cap,
        )

    selected = [ordered[i] for i in chosen]
    sel_t = [t for t, _ in selected]
    gaps = ([sel_t[0] - start_t] if sel_t else []) + [sel_t[i + 1] - sel_t[i] for i in range(len(sel_t) - 1)] + ([end_t - sel_t[-1]] if sel_t else [])
    max_gap = round(max(gaps) if gaps else span_t, 1)

    # v2.4.0：轨 1（160×90 压缩雪碧图）彻底禁用 inkFraction 细字/放大建议，
    # 消除 JPEG 振铃误报；inkFraction 仅在轨 2（DASH 清晰解码帧）生效。
    zoom_cells: list[str] = []
    return {
        'selected': selected,
        'dense_spans': dense_spans,
        'zoom_cells': zoom_cells,
        'max_gap': max_gap,
        'dropped_waste': dropped,
    }