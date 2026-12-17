#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
vision_engine 单元测试（纯 stdlib unittest，零新增依赖）。

覆盖六大核心算法：
1. HSV 环形色差（H 归 0-255 环形最短距 + 低饱和度降权）
2. 向量化邻域块匹配运动补偿（mcRatioScore）
3. vision 12×7 五类跳变分类（cut / partial / overlay / light / noise）
4. 无切点 PPT/录屏文字运动切分
5. pack.js 严格保序行级 DP 装箱 + toRects 消缝
6. vision/detail.js 5×5 积分图 inkFraction

外加回归护栏：uint8 相减不溢出、亮度归一/黑边补偿、密度档位滞回、
单图容量封顶（ONE_SHEET_CAP）、雪碧图废帧剔除。

运行：
    python3 -m unittest discover -s tests -v
"""
import os
import sys
import unittest

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
_PLUGIN_DIR = os.path.dirname(_HERE)
if _PLUGIN_DIR not in sys.path:
    sys.path.insert(0, _PLUGIN_DIR)

import vision_engine as ve  # noqa: E402


def _hsv_frame(hue_deg, sat=255, val=200, h=36, w=64):
    """构造单色帧的 HSV（0-255）数组，用于环形色差测试。"""
    arr = np.zeros((h, w, 3), dtype=np.float32)
    arr[..., 0] = (hue_deg % 360.0) * (255.0 / 360.0)
    arr[..., 1] = sat
    arr[..., 2] = val
    return arr


def _rgb_of_hue(hue_deg, sat=1.0, val=200):
    """HSV(度) -> 单像素 RGB，便于走真实 RGB->HSV 路径。"""
    import colorsys
    r, g, b = colorsys.hsv_to_rgb((hue_deg % 360.0) / 360.0, sat, val / 255.0)
    return int(round(r * 255)), int(round(g * 255)), int(round(b * 255))


def _smooth_gradient_sprite(shift=0, h=90, w=160):
    """平滑渐变过渡帧：单一色相扫过，空间结构极低。"""
    from PIL import Image
    x = np.linspace(0.0, 1.0, w, dtype=np.float32)
    if shift == 0:
        row = np.stack([255.0 * (1.0 - x), 255.0 * x, np.full(w, 30.0)], axis=-1)
    else:
        row = np.stack([255.0 * x, 255.0 * (1.0 - x), np.full(w, 210.0)], axis=-1)
    arr = np.tile(row, (h, 1, 1)).astype(np.uint8)
    return Image.fromarray(arr)


def _textured_sprite(seed=1, h=90, w=160):
    """多主体/高纹理实景替身：随机色块拼贴，空间结构丰富。"""
    from PIL import Image
    palette = [(220, 30, 30), (30, 220, 30), (30, 30, 220), (220, 220, 30),
               (30, 220, 220), (220, 30, 220), (240, 240, 240), (10, 10, 10)]
    rng = np.random.default_rng(seed)
    arr = np.zeros((h, w, 3), dtype=np.uint8)
    for y in range(0, h, 18):
        for x in range(0, w, 20):
            arr[y:y + 18, x:x + 20] = palette[int(rng.integers(len(palette)))]
    return Image.fromarray(arr)


def _gradient_phase_sprite(phase=0.0, h=90, w=160):
    """连续色相平滑渐变帧（全片仅过渡帧场景用），每帧结构能量均极低。"""
    from PIL import Image
    x = np.linspace(0.0, 1.0, w, dtype=np.float32)
    phase = float(phase)
    r = 127.5 + 127.5 * np.sin(2.0 * np.pi * (0.5 * x + phase))
    g = 127.5 + 127.5 * np.sin(2.0 * np.pi * (0.5 * x + phase) + 2.1)
    b = 127.5 + 127.5 * np.sin(2.0 * np.pi * (0.5 * x + phase) + 4.2)
    row = np.stack([r, g, b], axis=-1)
    return Image.fromarray(np.tile(row, (h, 1, 1)).astype(np.uint8))


class TestHsvRingDistance(unittest.TestCase):
    """1. HSV 环形色差 + 低饱和度降权。"""

    def test_hue_wraps_across_zero(self):
        red = _hsv_frame(0.0)
        near_red = _hsv_frame(350.0)
        far = _hsv_frame(120.0)
        ring = float(ve.score_pairs_hsv(red[None], near_red[None])[0])
        wide = float(ve.score_pairs_hsv(red[None], far[None])[0])
        # 0° 与 350° 在环形上只差 10°（≈7/255），远小于 120° 的 85/255
        self.assertLess(ring, 5.0, f"环形短距失效: ring={ring}")
        self.assertGreater(wide, 20.0, f"远距色差被压平: wide={wide}")
        self.assertGreater(wide, ring * 3.0)

    def test_ring_is_symmetric_and_bounded(self):
        a, b = _hsv_frame(10.0), _hsv_frame(245.0)
        ab = float(ve.score_pairs_hsv(a[None], b[None])[0])
        ba = float(ve.score_pairs_hsv(b[None], a[None])[0])
        self.assertAlmostEqual(ab, ba, places=6)
        # 最短距 <= 127.5，三通道等权 => 单帧最大分不超过 255
        self.assertLessEqual(ab, 255.0)

    def test_low_saturation_hue_downweighted(self):
        # 两个几乎无饱和度的灰阶像素，色相无意义，必须被 min(S) 压掉
        a = np.array([[[250.0, 4.0, 128.0]]], dtype=np.float32)
        b = np.array([[[10.0, 4.0, 128.0]]], dtype=np.float32)
        score = float(ve.score_pairs_hsv(a, b)[0])
        self.assertLess(score, 1.5, f"低饱和度未降权: {score}")
        # 同色相差但高饱和度时分数必须显著抬升
        a2 = a.copy(); a2[..., 1] = 255.0
        b2 = b.copy(); b2[..., 1] = 255.0
        self.assertGreater(float(ve.score_pairs_hsv(a2, b2)[0]), score * 10.0)

    def test_uint8_input_never_overflows(self):
        """硬约束：严禁 uint8 直接相减溢出（200-10 必须等于 190）。"""
        # 只让 V 通道有差：H/S 同为 0
        a = np.zeros((1, 4, 4, 3), dtype=np.uint8)
        b = np.zeros((1, 4, 4, 3), dtype=np.uint8)
        a[..., 2] = 10
        b[..., 2] = 200
        score = float(ve.score_pairs_hsv(a, b)[0])
        expected = (200.0 - 10.0) / 3.0  # 仅 V 通道差，三通道等权
        self.assertAlmostEqual(score, expected, places=3,
                               msg="uint8 相减发生回绕（应为 190/3≈63.3，而非 56/3）")

    def test_rgb_to_hsv_matches_reference(self):
        rgb = np.zeros((1, 4, 4, 3), dtype=np.uint8)
        rgb[..., 0], rgb[..., 1], rgb[..., 2] = _rgb_of_hue(30.0)
        hsv = ve.frames_to_hsv(rgb)
        self.assertEqual(hsv.dtype, np.float32)
        self.assertAlmostEqual(float(hsv[0, 0, 0, 0]), 30.0 * 255.0 / 360.0, delta=2.0)
        self.assertAlmostEqual(float(hsv[0, 0, 0, 1]), 255.0, delta=2.0)
        self.assertAlmostEqual(float(hsv[0, 0, 0, 2]), 200.0, delta=2.0)


class TestMotionCompensation(unittest.TestCase):
    """2. 向量化邻域块匹配运动补偿 mcRatioScore。"""

    def _pan_frames(self):
        rng = np.random.default_rng(20241209)
        base = rng.integers(0, 256, size=(36, 64, 3), dtype=np.uint8)
        shifted = np.roll(base, shift=(1, 2), axis=(0, 1))
        return ve.frames_to_hsv(base[None])[0], ve.frames_to_hsv(shifted[None])[0]

    def test_pan_is_compensated(self):
        prev, cur = self._pan_frames()
        naive = float(ve.score_pairs_hsv(prev[None], cur[None])[0])
        mc = ve.mc_ratio_score(prev, cur, tau=15.0, radius=2)
        self.assertGreater(naive, 20.0, "构造的位移帧应有明显绝对差")
        self.assertLess(mc, 0.15, f"运动补偿未能吸收平移: mc={mc}")

    def test_unrelated_frame_is_unmatched(self):
        prev, _ = self._pan_frames()
        rng = np.random.default_rng(7)
        other = rng.integers(0, 256, size=(36, 64, 3), dtype=np.uint8)
        cur = ve.frames_to_hsv(other[None])[0]
        mc = ve.mc_ratio_score(prev, cur, tau=15.0, radius=2)
        pan = ve.mc_ratio_score(prev, np.roll(prev, shift=(1, 2), axis=(0, 1)), tau=15.0, radius=2)
        # 随机不同调色板：大量像素在 2 格邻域内找不到对应；至少要比平移高一个量级
        self.assertGreater(mc, 0.4, f"随机无关帧应判定为大量未匹配: mc={mc}")
        self.assertGreater(mc, pan * 5.0, f"与平移不可区隔: mc={mc} pan={pan}")

    def test_identical_frames_zero(self):
        prev, _ = self._pan_frames()
        self.assertEqual(ve.mc_ratio_score(prev, prev.copy()), 0.0)

    def test_tau_monotonic(self):
        prev, _ = self._pan_frames()
        rng = np.random.default_rng(3)
        cur = np.clip(prev + rng.normal(0, 8, prev.shape), 0, 255).astype(np.float32)
        tight = ve.mc_ratio_score(prev, cur, tau=4.0, radius=2)
        loose = ve.mc_ratio_score(prev, cur, tau=40.0, radius=2)
        self.assertLessEqual(loose, tight, "tau 越大匹配越宽松，未匹配比例不应上升")


class TestFiveClassJump(unittest.TestCase):
    """3. 12×7 亮度+色度块 5 类跳变分类。"""

    N = 84  # 12*7

    def _frames(self, n=3):
        yb = np.full((n, self.N), 100.0, dtype=np.float32)
        chroma = np.zeros((n, self.N, 2), dtype=np.float32)
        chroma[..., 0] = 128.0
        chroma[..., 1] = 128.0
        return yb, chroma

    def test_cut(self):
        yb, chroma = self._frames()
        yb[2, :70] += 70.0
        chroma[2, :70, 0] += 45.0
        chroma[2, :70, 1] -= 45.0
        verdict = ve.classify_jump(yb, chroma, 1)
        self.assertEqual(verdict['kind'], 'cut')
        self.assertGreater(verdict['stat']['changedFrac'], 0.8)

    def test_overlay_subtitle(self):
        yb, chroma = self._frames()
        yb[2, 40:44] += 80.0  # 底部 4 块字幕条
        verdict = ve.classify_jump(yb, chroma, 1)
        self.assertEqual(verdict['kind'], 'overlay')
        self.assertGreaterEqual(verdict['stat']['sameFrac'], 0.85)

    def test_noise_micro_change(self):
        yb, chroma = self._frames()
        yb[2, 0:8] += 60.0          # 超过 block_delta 的强变动 8 块
        yb[2, 8:14] += 9.0          # 介于 same_dist 与 block_delta 之间的弱变动 6 块
        verdict = ve.classify_jump(yb, chroma, 1)
        stat = verdict['stat']
        self.assertEqual(verdict['kind'], 'noise')
        self.assertLess(stat['changedFrac'], ve.VISION_DEFAULTS['event_min_frac'])
        self.assertLess(stat['sameFrac'], ve.VISION_DEFAULTS['same_frac'])

    def test_partial(self):
        yb, chroma = self._frames()
        yb[2, 0:20] += 60.0
        verdict = ve.classify_jump(yb, chroma, 1)
        stat = verdict['stat']
        self.assertEqual(verdict['kind'], 'partial')
        self.assertGreaterEqual(stat['changedFrac'], ve.VISION_DEFAULTS['event_min_frac'])
        self.assertLess(stat['changedFrac'], ve.VISION_DEFAULTS['cut_min_frac'])

    def test_light_global_flicker(self):
        yb, chroma = self._frames()
        yb[2, :] += 22.0  # 全局亮度抬升，色度完全不动
        verdict = ve.classify_jump(yb, chroma, 1)
        self.assertEqual(verdict['kind'], 'light')
        self.assertGreaterEqual(verdict['stat']['chromaSameFrac'], 0.88)
        self.assertLessEqual(verdict['stat']['dyStd'] / max(1e-6, verdict['stat']['dyMean']), 0.45)

    def test_dark_active_guard(self):
        # 全黑帧（active=0）不参与 overlay 过滤，按 cut 处理以免漏刀
        yb = np.zeros((3, self.N), dtype=np.float32)
        chroma = np.full((3, self.N, 2), 128.0, dtype=np.float32)
        self.assertEqual(ve.classify_jump(yb, chroma, 1)['kind'], 'cut')

    def test_vision_blocks_shape_and_ycbcr(self):
        rgb = np.zeros((2, 54, 96, 3), dtype=np.uint8)
        rgb[..., 0] = 255  # 纯红
        yb, chroma = ve.compute_vision_blocks(rgb)
        self.assertEqual(yb.shape, (2, 84))
        self.assertEqual(chroma.shape, (2, 84, 2))
        # 上游 scan.js: y=(r*77+g*150+b*29)>>8，色度存 r-y / b-y 原值
        y = 255.0 * 77.0 / 256.0
        self.assertAlmostEqual(float(yb[0, 0]), y, delta=1.0)
        self.assertAlmostEqual(float(chroma[0, 0, 0]), 255.0 - y, delta=1.0)
        self.assertAlmostEqual(float(chroma[0, 0, 1]), 0.0 - y, delta=1.0)


class TestPptTextMotion(unittest.TestCase):
    """4. 无切点 PPT/录屏低幅度文字运动切分。"""

    def _slideshow(self, frames=400, block=5, events=8, step=40):
        yb = np.full((frames, 84), 100.0, dtype=np.float32)
        for e in range(events):
            start = 10 + e * step
            yb[start:start + 4, block] = 160.0  # 单块文字块刷新
        return yb

    def test_text_motion_detected_without_cuts(self):
        yb = self._slideshow()
        micro = ve.micro_motion_stats(yb)
        self.assertGreaterEqual(micro['events'], 8)  # 每次文字刷新产生「进/出」两个变动对
        self.assertGreaterEqual(micro['topShare'], 0.75)
        info, marks = ve.detect_text_motion(micro, cuts=[], duration=40.0, eff_fps=10.0)
        self.assertIsNotNone(info)
        # layout.js markShots：间隔 >=1.5s 且 2 <= marks <= 24
        self.assertGreaterEqual(len(marks), 2)
        self.assertLessEqual(len(marks), 24)
        self.assertEqual(marks, sorted(marks))
        self.assertTrue(all(0.0 <= t <= 40.0 for t in marks))
        self.assertTrue(all(marks[i + 1] - marks[i] >= 1.5 for i in range(len(marks) - 1)))
        self.assertGreaterEqual(marks[0], 1.5)

    def test_suppressed_when_cuts_exist(self):
        yb = self._slideshow()
        micro = ve.micro_motion_stats(yb)
        info, marks = ve.detect_text_motion(micro, cuts=[5.0], duration=40.0, eff_fps=10.0)
        self.assertIsNone(info)
        self.assertEqual(marks, [])

    def test_too_many_marks_rejected(self):
        # 一次刷新两个变动对 => 40 个候选 > markMaxMarks(24)，上游直接放弃整段
        yb = self._slideshow(events=20, step=10)
        micro = ve.micro_motion_stats(yb)
        info, marks = ve.detect_text_motion(micro, cuts=[], duration=40.0, eff_fps=10.0)
        self.assertIsNone(info)
        self.assertEqual(marks, [])

    def test_global_motion_rejected(self):
        # 全屏滚动（每帧 60% 块都动）属于镜头运动而非文字刷新，必须拒绝
        rng = np.random.default_rng(11)
        yb = np.cumsum(rng.normal(0, 6, size=(200, 84)), axis=0).astype(np.float32) + 100.0
        micro = ve.micro_motion_stats(yb)
        info, _ = ve.detect_text_motion(micro, cuts=[], duration=30.0, eff_fps=6.0)
        self.assertIsNone(info)

    def test_short_clip_rejected(self):
        yb = self._slideshow(frames=60, events=4, step=8)
        micro = ve.micro_motion_stats(yb)
        info, _ = ve.detect_text_motion(micro, cuts=[], duration=10.0, eff_fps=10.0)
        self.assertIsNone(info)


class TestOrderPreservingPack(unittest.TestCase):
    """5. pack.js 严格保序行级 DP 装箱 + toRects 消缝。"""

    TIERS = [1, 2, 1, 3, 1, 1, 2, 4, 1, 2, 1, 1]

    def test_all_cells_kept_and_ordered(self):
        plan = ve.pack_solve(self.TIERS)
        cells = plan['cells']
        self.assertEqual(len(cells), len(self.TIERS))
        self.assertEqual([c['seq'] for c in cells], list(range(len(self.TIERS))))
        self.assertEqual([c['t'] for c in cells], self.TIERS, "档位必须严格保序，不允许重排")
        self.assertGreaterEqual(plan['bins'], 1)
        self.assertGreater(plan['fill'], 0.0)
        self.assertLessEqual(plan['fill'], 1.0 + 1e-9)

    def test_geometry_order_preserved(self):
        plan = ve.pack_solve(self.TIERS)
        cells = plan['cells']
        ordered = sorted(cells, key=lambda c: (c['bin'], c['y'], c['x']))
        self.assertEqual([c['seq'] for c in ordered], list(range(len(self.TIERS))))
        for c in cells:
            self.assertGreaterEqual(c['x'], -1e-9)
            self.assertLessEqual(c['x'] + c['w'], 1.0 + 1e-6)
            self.assertLessEqual(c['y'] + c['h'], 1.0 + 1e-6)

    def test_unit_and_bin_cost_effect(self):
        cheap = ve.pack_solve(self.TIERS, bin_cost=0.1)
        dear = ve.pack_solve(self.TIERS, bin_cost=50.0)
        self.assertLessEqual(dear['bins'], cheap['bins'], "高 binCost 应更倾向压进同一箱")
        self.assertEqual(ve.UNIT, 840)
        self.assertAlmostEqual(ve.DEFAULT_STRETCH, 0.3)

    def test_all_max_tier_fills_single_row(self):
        # 1/8 档边长 105，允许升档到 120（UNIT/(k-1)），所以一行 7 格
        plan = ve.pack_solve([8] * 12, bin_cost=1.02)
        self.assertEqual(plan['bins'], 1)
        self.assertEqual(len(plan['cells']), 12)
        self.assertGreater(plan['fill'], 0.2)
        for c in plan['cells']:
            self.assertGreaterEqual(c['w'], 105.0 / 840.0 - 1e-9)

    def test_many_mid_tier_forces_multiple_bins(self):
        # 1/2 档每格 420 单位 = 一行两格，每行高 0.5 => 20 格需要 5 箱
        plan = ve.pack_solve([2] * 20, bin_cost=1.02)
        self.assertGreater(plan['bins'], 1)
        self.assertEqual(len(plan['cells']), 20)
        self.assertEqual([c['bin'] for c in plan['cells']], sorted(c['bin'] for c in plan['cells']))

    def test_to_rects_no_seam_and_width_cap(self):
        plan = ve.pack_solve(self.TIERS)
        width, height = 1280, 900
        rects = ve.to_rects(plan['cells'], width, height, bin_idx=0)
        self.assertTrue(rects)
        self.assertEqual([r['index'] for r in rects], sorted(r['index'] for r in rects))
        rows = {}
        for r in rects:
            self.assertGreaterEqual(r['pw'], 1)
            self.assertGreaterEqual(r['ph'], 1)
            self.assertGreaterEqual(r['px'], 0)
            self.assertGreaterEqual(r['py'], 0)
            self.assertLessEqual(r['px'] + r['pw'], width)
            self.assertLessEqual(r['py'] + r['ph'], height)
            rows.setdefault(r['py'], []).append(r)
        for row in rows.values():
            row.sort(key=lambda x: x['px'])
            for i in range(1, len(row)):
                # 行内必须严丝合缝：前格右边界 == 后格左边界（消除 1-2px 裂缝）
                self.assertEqual(row[i]['px'], row[i - 1]['px'] + row[i - 1]['pw'])

    def test_empty_input(self):
        self.assertEqual(ve.pack_solve([])['bins'], 0)
        self.assertEqual(ve.to_rects([], 1280, 900), [])


class TestInkFraction(unittest.TestCase):
    """6. vision/detail.js 5×5 积分图 inkFraction。"""

    def test_flat_image_zero(self):
        rgb = np.full((54, 96, 3), 128, dtype=np.uint8)
        self.assertEqual(ve.ink_fraction(rgb), 0.0)

    def test_text_like_pattern_high(self):
        rgb = np.full((54, 96, 3), 20, dtype=np.uint8)
        rgb[::3, ::3] = 235  # 密集点阵模拟小字/代码
        ink = ve.ink_fraction(rgb)
        self.assertGreater(ink, 0.1, f"细文字未被识别: {ink}")
        self.assertLessEqual(ink, 1.0)

    def test_single_patch_is_localized(self):
        rgb = np.zeros((54, 96, 3), dtype=np.uint8)
        rgb[24:31, 45:52] = 255  # 7×7 亮块（相当于小字笔画）
        ink = ve.ink_fraction(rgb)
        self.assertGreater(ink, 0.0)
        self.assertLess(ink, 0.2, "5×5 窗口应只覆盖笔画周围，不能全屏污染")

    def test_threshold_monotonic(self):
        rng = np.random.default_rng(5)
        rgb = rng.integers(90, 130, size=(54, 96, 3), dtype=np.uint8)
        low = ve.ink_fraction(rgb, threshold=4.0)
        high = ve.ink_fraction(rgb, threshold=60.0)
        self.assertGreaterEqual(low, high)

    def test_zoom_gate_constants(self):
        self.assertAlmostEqual(ve.ZOOM_MIN_SCALE, 3.4)
        self.assertGreater(ve.ZOOM_MIN_INK, 0.0)
        self.assertLess(ve.ZOOM_MIN_INK, 0.01)


class TestRefineBursts(unittest.TestCase):
    """额外：cuts.js 阶段 2 爆点细扫（refineCutsByWindow）。"""

    def test_refine_adopts_burst_window(self):
        fps = 25.0
        n = 200  # 8s
        stats = []
        for i in range(n):
            t = i / fps
            sc = 1.0
            if 2.0 <= t < 4.0 and i % 4 == 0:
                sc = 40.0
            stats.append({'t': round(t, 3), 'score': sc})
        coarse = [{'t': 2.5, 'score': 40.0}]
        res = ve.refine_cuts_by_window(stats, fps, coarse, win_sec=2.0)
        self.assertGreater(len(res['cuts']), len(coarse), "爆点窗口未被细扫采纳")
        self.assertTrue(res['refined'])
        self.assertEqual([c['t'] for c in res['cuts']], sorted(c['t'] for c in res['cuts']))
        self.assertTrue(all('from' in r and 'fine' in r for r in res['refined']))

    def test_refine_keeps_coarse_when_static(self):
        stats = [{'t': round(i * 0.1, 3), 'score': 1.0} for i in range(100)]
        coarse = [{'t': 2.0, 'score': 30.0}]
        res = ve.refine_cuts_by_window(stats, 10.0, coarse)
        self.assertEqual([c['t'] for c in res['cuts']], [2.0])
        self.assertEqual(res['refined'], [])

    def test_refine_handles_short_input(self):
        self.assertEqual(ve.refine_cuts_by_window([], 12.0, []), {'cuts': [], 'refined': []})
        res = ve.refine_cuts_by_window([{'t': 0.0, 'score': 5.0}], 12.0, [{'t': 0.0, 'score': 5.0}])
        self.assertEqual(len(res['cuts']), 1)


    def test_refine_skips_motion_degraded(self):
        # 刀密 + 高分帧多 + 分数变异系数低 => 判为运镜退化
        fps = 5.0
        stats = [{'t': round(i / fps, 3), 'score': 32.0 if i % 2 == 0 else 31.0} for i in range(40)]
        dec = ve.decide_cuts(stats, duration=8.0, threshold=31.5, min_gap=0.05)
        self.assertEqual(dec['degraded'], 'motion')
        self.assertLess(dec['score_cv'], 0.4)
        self.assertGreater(len(dec['cuts']), 8)
        # 每帧一剪：高变异系数 + 高均值 => 豁免，不得判 motion
        burst = [{'t': round(i / fps, 3), 'score': 60.0 if i % 2 == 0 else 1.0} for i in range(40)]
        dec2 = ve.decide_cuts(burst, duration=8.0, threshold=25.0, min_gap=0.05)
        self.assertGreaterEqual(dec2['score_cv'], 0.4)
        self.assertIsNone(dec2['degraded'])


class TestSupportingGuards(unittest.TestCase):
    """护栏：亮度归一 / 黑边补偿 / 密度滞回 / 单图封顶 / 雪碧图筛帧。"""

    def test_normalize_gain_and_raw_kept(self):
        stats = [{'t': 1.0, 'score': 10.0, 'idx': 0}]
        out = ve.normalize_scores(stats, means=[80.0, 80.0], bar_frac=0.0)
        self.assertAlmostEqual(out[0]['raw'], 10.0)
        # REF_V/80 = 2.0 倍增益
        self.assertAlmostEqual(out[0]['score'], 20.0, places=3)
        # 增益上限 GAIN_MAX
        dark = ve.normalize_scores(stats, means=[10.0, 10.0])
        self.assertLessEqual(dark[0]['score'], 10.0 * ve.GAIN_MAX + 1e-6)

    def test_bar_fraction_letterbox(self):
        v = np.full((3, 36, 64), 120.0, dtype=np.float32)
        v[:, :4, :] = 8.0   # 上下黑边各 4 行
        v[:, -4:, :] = 8.0
        self.assertAlmostEqual(ve.bar_fraction(v), 8 / 36, places=3)
        # 全黑场（黑边占比 >= BAR_CAP）按无黑边处理
        self.assertEqual(ve.bar_fraction(np.zeros((3, 36, 64), dtype=np.float32)), 0.0)

    def test_level_curve_hysteresis_range(self):
        curve = ve.level_curve(30.0, 6.0, [i * 1.0 for i in range(29)])
        levels = curve['levels']
        self.assertEqual(len(levels), int(np.ceil(30.0 * 6.0)))
        self.assertTrue(all(ve.TIER_MIN <= int(v) <= ve.TIER_MAX for v in levels))
        # 高密度必须比稀疏密度档位高
        sparse = ve.level_curve(30.0, 6.0, [1.0])
        self.assertGreater(int(levels.max()), int(sparse['levels'].max()))

    def test_cap_to_one_sheet(self):
        cuts = [{'t': i * 0.5, 'score': 20.0} for i in range(1, 200)]
        capped = ve.cap_to_one_sheet(cuts, strategy='brief')  # 只有丐中丐档触发装一屏
        self.assertLessEqual(len(capped), ve.ONE_SHEET_CAP)
        self.assertEqual([c['t'] for c in capped], sorted(c['t'] for c in capped))
        # 其他档位不合并（比例表与上游 STRATEGIES 一致）
        self.assertEqual(len(ve.cap_to_one_sheet(cuts, strategy='compact')), len(cuts))

    def test_sprite_waste_filter(self):
        from PIL import Image
        cands = []
        for i in range(24):
            t = i * 1.0
            if i in (0, 1, 2):          # 纯黑淡入
                arr = np.zeros((90, 160, 3), dtype=np.uint8)
            elif i in (20, 21):          # 低方差单色（淡出）
                arr = np.full((90, 160, 3), 40, dtype=np.uint8)
            else:
                arr = np.full((90, 160, 3), 60 + i * 5, dtype=np.uint8)
                arr[:, : 40 + i * 4] = (30 + i * 7, 90, 200 - i * 4)
            cands.append((t, Image.fromarray(arr)))
        res = ve.select_smart_sprites(cands, target=8)
        sel_t = [t for t, _ in res['selected']]
        self.assertLessEqual(len(sel_t), 8)
        self.assertGreaterEqual(res['dropped_waste'], 5)
        self.assertFalse(any(t in (0.0, 1.0, 2.0) for t in sel_t), "纯黑废帧未被剔除")
        self.assertGreaterEqual(res['max_gap'], 0.0)
        self.assertEqual(sel_t, sorted(sel_t))
        self.assertTrue(all(isinstance(span, tuple) and len(span) == 2 for span in res['dense_spans']))

    def test_sprite_target_exceeds_candidates(self):
        from PIL import Image
        cands = [(float(i), Image.new('RGB', (160, 90), (30 + i * 20, 60, 90))) for i in range(3)]
        res = ve.select_smart_sprites(cands, target=12)
        self.assertEqual(len(res['selected']), 3)


class TestAKSSelection(unittest.TestCase):
    """v2.4.0 改动 1：无模型 AKS 递归判定二分（Judge-and-Split）选帧。"""

    def test_spike_segment_collapses(self):
        """尖峰段：depth>=min_depth 且 mean_dif>=t1 时收口取 top-m。"""
        times = [float(i) for i in range(24)]
        scores = np.full(24, 0.1, dtype=np.float32)
        scores[14:22] = 1.0  # 集中在中段的高能尖峰
        vm = np.ones(24, dtype=bool)
        picked = ve.aks_select_indices(times, scores, vm, 6, 24.0, min_depth=0)
        # 收口后至少 3 帧落在尖峰段
        self.assertGreaterEqual(sum(1 for i in picked if 14 <= i <= 21), 3,
                               f"尖峰段未收口: {picked}")
        self.assertEqual(len(picked), 6)

    def test_flat_segment_autosplits(self):
        """平坦段：mean_dif 不足，按时间二分均匀铺开。"""
        times = [float(i) for i in range(32)]
        scores = np.full(32, 0.5, dtype=np.float32)
        vm = np.ones(32, dtype=bool)
        picked = ve.aks_select_indices(times, scores, vm, 8, 32.0, min_depth=1)
        self.assertEqual(len(picked), 8)
        # 平坦场景应覆盖首尾 2/3 以上跨度
        self.assertGreaterEqual(times[picked[-1]] - times[picked[0]], 20.0)
        # 不应把 8 帧全堆在一半里
        self.assertGreater(sum(1 for i in picked if i < 16), 1)

    def test_waste_frames_excluded(self):
        """废帧（valid_mask=False）不得被选中。"""
        times = [float(i) for i in range(12)]
        scores = np.linspace(0.0, 1.0, 12, dtype=np.float32)
        vm = np.ones(12, dtype=bool)
        vm[[0, 1, 10, 11]] = False
        picked = ve.aks_select_indices(times, scores, vm, 5, 12.0)
        self.assertTrue(all(vm[i] for i in picked))
        self.assertEqual(len(picked), 5)

    def test_min_gap_dedup(self):
        """最高分相邻时强制最小间距，防止密簇重复帧。"""
        times = [float(i) for i in range(10)]
        scores = np.zeros(10, dtype=np.float32)
        scores[4:7] = 1.0  # 三帧并列最高，位置相邻
        vm = np.ones(10, dtype=bool)
        picked = ve.aks_select_indices(times, scores, vm, 3, 20.0, max_depth=0)
        gaps = [times[picked[i + 1]] - times[picked[i]] for i in range(len(picked) - 1)]
        self.assertTrue(all(g >= 2.0 for g in gaps), f"密簇未去重: {picked} gaps={gaps}")

    def test_budget_transfer(self):
        """某半区有效帧不足时预算转移给另一半区。"""
        times = [float(i) for i in range(10)]
        scores = np.linspace(0.0, 1.0, 10, dtype=np.float32)
        vm = np.ones(10, dtype=bool)
        vm[5:] = False  # 右半区全部废帧
        picked = ve.aks_select_indices(times, scores, vm, 4, 10.0)
        self.assertEqual(len(picked), 4)
        self.assertTrue(all(i < 5 for i in picked))

    def test_dense_spans_from_scores(self):
        """视觉变化高密段滑窗输出格式与轨 2 对齐。"""
        times = [float(i) for i in range(60)]
        scores = np.full(60, 0.1, dtype=np.float32)
        scores[20:35] = 0.9
        spans = ve._find_dense_spans_from_scores(times, scores, 0.0, 59.0, 59.0)
        self.assertTrue(all(isinstance(s, tuple) and len(s) == 2 for s in spans))
        self.assertGreaterEqual(len(spans), 1)
        self.assertTrue(any(a <= 25 <= b for a, b in spans), f"高密段未覆盖热区: {spans}")

    def test_max_gap_repair(self):
        """Post-AKS 安全兜底：大盲区补帧。"""
        times = [0.0, 10.0, 20.0, 30.0, 40.0, 50.0, 60.0]
        scores = np.array([0.1, 0.1, 0.9, 0.1, 0.1, 0.1, 0.1], dtype=np.float32)
        vm = np.ones(7, dtype=bool)
        picked = ve._aks_max_gap_repair([0, 3, 6], times, scores, vm, 0.0, 60.0, 15.0)
        gaps = [times[picked[i + 1]] - times[picked[i]] for i in range(len(picked) - 1)]
        self.assertLessEqual(max(gaps), 15.0, f"兜底后仍有大盲区: {picked} gaps={gaps}")
        self.assertIn(2, picked, "应在盲区中点补入最高分帧")

    def test_rebalance_gaps_fixed_budget(self):
        """固定预算下时间再平衡：把盲区最大间隔压到 cap 以内。"""
        times = [float(i) for i in range(21)]
        scores = np.zeros(21, dtype=np.float32)
        vm = np.ones(21, dtype=bool)
        picked = ve._aks_rebalance_gaps([0, 3, 6, 9, 12, 15, 18, 20], times, scores, vm, 0.0, 20.0, 4.0)
        gaps = [times[picked[i + 1]] - times[picked[i]] for i in range(len(picked) - 1)]
        self.assertLessEqual(max(gaps), 4.0)
        self.assertEqual(len(picked), 8)

    def test_landscape_portrait_cell_cap(self):
        """横屏 16 格 / 竖屏 12 格上限由调用方 target 控制，AKS 不超额。"""
        from PIL import Image
        # 横屏 16 格上限
        cands = [(float(i) * 10.0, Image.new('RGB', (160, 90), (30 + i * 10, 60, 90)))
                 for i in range(30)]
        res = ve.select_smart_sprites(cands, target=16, duration=290.0, max_gap_repair=False)
        self.assertLessEqual(len(res['selected']), 16)
        # 竖屏 12 格上限
        res2 = ve.select_smart_sprites(cands, target=12, duration=290.0, max_gap_repair=False)
        self.assertLessEqual(len(res2['selected']), 12)

    def test_track1_ink_disabled(self):
        """轨 1（160×90 雪碧图）彻底禁用 inkFraction 放大建议。"""
        from PIL import Image
        # 构造高 ink 的雪碧图（模拟 JPEG 振铃误报）
        arr = np.full((90, 160, 3), 20, dtype=np.uint8)
        arr[::3, ::3] = 235
        cands = [(float(i) * 10.0, Image.fromarray(arr)) for i in range(20)]
        res = ve.select_smart_sprites(cands, target=8, duration=190.0)
        self.assertEqual(res['zoom_cells'], [], f"轨 1 仍输出 ink 建议: {res['zoom_cells']}")

    def test_track2_ink_still_active(self):
        """轨 2（DASH 清晰解码帧）inkFraction 仍正常生效（常量与函数未被破坏）。"""
        rgb = np.full((360, 640, 3), 20, dtype=np.uint8)
        rgb[::3, ::3] = 235
        self.assertGreater(ve.ink_fraction(rgb), ve.ZOOM_MIN_INK)
        self.assertIsNotNone(ve._ink_on_upscaled(rgb))


class TestTrack2DynamicSpan(unittest.TestCase):
    """v2.4.0 改动 3：轨 2 动态 max_static_span + FREE 补帧。"""

    def test_dynamic_span_formula(self):
        self.assertAlmostEqual(ve.dynamic_max_static_span(12.0), 4.0)
        self.assertAlmostEqual(ve.dynamic_max_static_span(55.0), 55.0 / 6.0)
        self.assertAlmostEqual(ve.dynamic_max_static_span(60.0), 10.0)
        self.assertAlmostEqual(ve.dynamic_max_static_span(281.0), 12.0)

    def test_needs_time_floor_uses_dynamic_span(self):
        # 55s 视频：跨度 15s 应触发拆分（旧阈值 30s 不会）
        segs = [
            {'from': 0.0, 'to': 15.0, 't': 7.5, 'cut': False, 'via': 'start'},
            {'from': 15.0, 'to': 25.0, 't': 20.0, 'cut': False, 'via': 'cut'},
            {'from': 25.0, 'to': 55.0, 't': 40.0, 'cut': False, 'via': 'cut'},
        ]
        self.assertTrue(ve.needs_time_floor(segs, 55.0))
        # 300s 视频：动态跨度封顶 12s，15s 段仍超阈值
        self.assertTrue(ve.needs_time_floor(segs, 300.0))
        # 全短于动态跨度时不触发
        short = [
            {'from': 0.0, 'to': 10.0, 't': 5.0, 'cut': False, 'via': 'start'},
            {'from': 10.0, 'to': 20.0, 't': 15.0, 'cut': False, 'via': 'cut'},
        ]
        # 12s 时动态跨度 4s，10s 段超阈值（0 cut 全局路径）应触发
        self.assertTrue(ve.needs_time_floor(short, 12.0))
        # 55s 时动态跨度 9.17s，10s 段仍超阈值（两段均 > 9.17s），应触发
        self.assertTrue(ve.needs_time_floor(short, 55.0))

    def test_free_fill_segments(self):
        segs = [
            {'from': 0.0, 'to': 5.0, 't': 2.5, 'cut': True, 'via': 'cut'},
            {'from': 5.0, 'to': 55.0, 't': 30.0, 'cut': False, 'via': 'start'},
        ]
        stats = [{'t': float(i), 'score': 10.0 if i == 30 else 1.0} for i in range(56)]
        filled = ve._free_fill_segments(segs, 55.0, 3, 4.0, stats, 0.0)
        self.assertGreater(len(filled), len(segs))
        self.assertLessEqual(len(filled), 3)
        # 补帧点应优先落在高变化分位置（30s 处应成为新段边界）
        self.assertTrue(any(abs(s['from'] - 30.0) < 6.0 or abs(s['to'] - 30.0) < 6.0 for s in filled))
        # 区间连续无重叠
        for i in range(len(filled) - 1):
            self.assertAlmostEqual(filled[i]['to'], filled[i + 1]['from'])


class TestAttentionFusion(unittest.TestCase):
    """v2.4.1 改动 2a：pbp 曲线 + 弹幕时间密度按 ±3s 核对齐后融合进 AKS 得分。"""

    @staticmethod
    def _static_candidates(n=60, step=1.0):
        from PIL import Image
        frame = _textured_sprite(seed=7)
        return [(float(i) * step, frame.copy()) for i in range(n)]

    def test_pbp_peak_frame_boosted_and_selected(self):
        """pbp 高能峰值附近帧得分抬升，并在选帧中优先入选。"""
        cands = self._static_candidates()
        curve = [0.0] * 60
        for i in range(38, 43):
            curve[i] = 1.0
        scored = ve.score_sprite_candidates(cands, pbp_curve=curve, pbp_step=1.0)
        self.assertEqual(scored['score'].dtype, np.float32)
        self.assertGreater(float(scored['pbp_norm'][40]), float(scored['pbp_norm'][10]))
        self.assertGreater(float(scored['score'][40]), float(scored['score'][10]))
        res = ve.select_smart_sprites(
            cands, target=6, pbp_curve=curve, pbp_step=1.0, duration=59.0, max_gap_repair=False)
        picked = [t for t, _ in res['selected']]
        self.assertTrue(any(38.0 <= t <= 42.0 for t in picked), f"pbp 峰值帧未入选: {picked}")

    def test_attention_weights_bounded_and_float32(self):
        """pbp + 弹幕同时可用时总权重落在 0.25~0.35，且不压垮视觉主信号。"""
        zeros = np.zeros(8, dtype=np.float32)
        ones = np.ones(8, dtype=np.float32)
        fused = ve.fuse_attention_scores(zeros, pbp_norm=ones, danmaku_norm=ones)
        self.assertEqual(fused.dtype, np.float32)
        self.assertGreaterEqual(float(fused.max()), 0.25)
        self.assertLessEqual(float(fused.max()), 0.35)
        # 视觉主信号占大头：全 1 视觉分 + 全 1 注意力仍应明显高于 0.9
        strong = ve.fuse_attention_scores(ones, pbp_norm=ones, danmaku_norm=ones)
        self.assertGreater(float(strong.min()), 0.95)

    def test_danmaku_burst_frames_selected(self):
        """弹幕爆发区间帧优先入选，且密度曲线与得分同步抬升。"""
        cands = self._static_candidates()
        stamps = [40.0] * 200 + [41.0] * 150
        scored = ve.score_sprite_candidates(cands, danmaku_times=stamps)
        self.assertGreater(float(scored['danmaku_norm'][40]), float(scored['danmaku_norm'][5]))
        self.assertGreater(float(scored['score'][40]), float(scored['score'][5]))
        res = ve.select_smart_sprites(
            cands, target=6, danmaku_times=stamps, duration=59.0, max_gap_repair=False)
        picked = [t for t, _ in res['selected']]
        self.assertTrue(any(38.0 <= t <= 46.0 for t in picked), f"弹幕爆发帧未入选: {picked}")

    def test_no_danmaku_smooth_degradation(self):
        """无弹幕输入时平滑退化：不报错、不产生 NaN、不影响既有选帧数量。"""
        cands = self._static_candidates()
        for empty in (None, [], ()):
            scored = ve.score_sprite_candidates(cands, danmaku_times=empty)
            self.assertIsNone(scored['danmaku_norm'])
            self.assertFalse(np.any(np.isnan(scored['score'])))
            res = ve.select_smart_sprites(cands, target=6, danmaku_times=empty,
                                          duration=59.0, max_gap_repair=False)
            self.assertEqual(len(res['selected']), 6)

    def test_attention_alignment_ignores_invalid_values(self):
        """pbp / 弹幕入参含 None/NaN/负数时只保留有效数值，不抛异常。"""
        curve = ve.align_pbp_curve([0.0, 10.0, 20.0], [None, 'bad', float('nan'), 5.0, -3.0], 1.0)
        self.assertEqual(curve.dtype, np.float32)
        self.assertTrue(np.all(np.isfinite(curve)))
        density = ve.danmaku_density_curve([0.0, 10.0], [None, 'bad', -1.0, float('nan')])
        self.assertEqual(float(density.max()), 0.0)


class TestTransitionDownweight(unittest.TestCase):
    """v2.4.1 改动 2b：平滑渐变/大面积单色过渡帧温和降权，不硬删。"""

    @staticmethod
    def _stats(image):
        from PIL import Image
        return ve.sprite_frame_stats(np.asarray(image.resize((64, 36), Image.BILINEAR)))

    def test_equal_change_textured_beats_gradient(self):
        """同等高 HSV 帧差下，多主体/高纹理结构帧得分高于平滑渐变过渡帧。"""
        from PIL import Image
        grad_pair = [_smooth_gradient_sprite(0), _smooth_gradient_sprite(1)]
        tex_pair = [_textured_sprite(1), _textured_sprite(2)]
        stats = [self._stats(im) for im in grad_pair + tex_pair]
        change = np.ones(4, dtype=np.float32)  # 完全相同的帧差输入
        factors = ve.transition_downweight_factors(change, stats)
        self.assertEqual(factors.dtype, np.float32)
        self.assertGreaterEqual(float(factors[0]), ve.TRANSITION_FACTOR_MIN - 1e-6)
        self.assertLessEqual(float(factors[0]), ve.TRANSITION_FACTOR_BASE + 1e-6)
        self.assertAlmostEqual(float(factors[2]), 1.0, places=6)
        # 同等帧差 × 降权因子：纹理帧得分严格高于平滑渐变帧
        self.assertGreater(float(change[2] * factors[2]), float(change[0] * factors[0]))

        cands = [(0.0, grad_pair[0]), (1.0, grad_pair[1]), (2.0, tex_pair[0]), (3.0, tex_pair[1])]
        scored = ve.score_sprite_candidates(cands)
        self.assertLessEqual(float(scored['change_score'][0]), float(scored['change_score'][2]) * 1.1)
        self.assertGreater(float(scored['score'][2]), float(scored['score'][0]))

    def test_all_transition_frames_keep_max_gap_guard(self):
        """全片仅过渡帧时仍受 Post-AKS Max-Gap 保护，不出现空白。"""
        cands = [(float(i * 2), _gradient_phase_sprite(i * 0.05)) for i in range(141)]
        res = ve.select_smart_sprites(cands, target=16, duration=281.0, max_gap_repair=True)
        picked = [t for t, _ in res['selected']]
        self.assertLessEqual(len(picked), 16)
        self.assertGreaterEqual(len(picked), 12)
        self.assertEqual(picked, sorted(picked))
        self.assertLessEqual(res['max_gap'], 30.0, f"全过渡帧出现大盲区: {res['max_gap']}")
        self.assertGreaterEqual(res['max_gap'], 0.0)

    def test_transition_factor_is_mild_and_never_deletes(self):
        """降权因子限定在 0.55~0.75，且不把得分归零（不硬删除）。"""
        stats = [self._stats(_smooth_gradient_sprite(0))]
        factors = ve.transition_downweight_factors(np.ones(1, dtype=np.float32), stats)
        self.assertGreaterEqual(float(factors[0]), 0.55 - 1e-6)
        self.assertLessEqual(float(factors[0]), 0.75 + 1e-6)
        self.assertGreater(float(factors[0]), 0.0)

    def test_uint8_extremes_no_underflow(self):
        """0/255 极端像素统计不出现 uint8 下溢或 NaN。"""
        from PIL import Image
        arr = np.zeros((90, 160, 3), dtype=np.uint8)
        arr[:, 80:, :] = 255
        stats = ve.sprite_frame_stats(arr)
        for key in ('grad', 'hf', 'sat', 'hue_conc', 'v_std', 'v_mean'):
            self.assertTrue(np.isfinite(stats[key]), key)
            self.assertGreaterEqual(stats[key], 0.0, key)
        self.assertIsInstance(stats['grad'], float)


class TestTrack2WasteFilter(unittest.TestCase):
    """7. v2.4.2 轨 2 抗水印黑屏/白屏废帧判据 + 段级前移/剔除。"""

    @staticmethod
    def _black_with_watermark(w=96, h=54, base=0):
        """纯黑底 + 四角白色 UP 主水印/bilibili 角标（全部落在 13% 裁边带内）。"""
        arr = np.full((h, w, 3), int(base), dtype=np.uint8)
        y0, y1 = max(1, int(h * 0.02)), max(2, int(h * 0.07))
        x0, x1 = max(1, int(w * 0.02)), max(3, int(w * 0.45))
        arr[y0:y1, x0:x1] = 255
        arr[y0:y1, max(x0, w - int(w * 0.18)):w - 2] = 240
        return arr

    def test_watermarked_black_frame_flagged(self):
        """角落带白色高对比度水印的纯黑画面必须准确判废（不被角落亮像素绕过）。"""
        for (w, h) in ((96, 54), (480, 852), (1080, 1920)):
            frame = self._black_with_watermark(w, h)
            self.assertTrue(ve.is_border_tolerant_waste_frame(frame), f'{w}x{h} 带水印纯黑帧应判废')
            st = ve.border_tolerant_center_stats(frame)
            # 整帧方差确实被角落水印拉高（这正是 v2.4.1 漏判的根因），中心区必须干净
            self.assertGreater(float(np.std(frame.astype(np.float32))), 0.5)
            self.assertLess(st['p95'], 5.0)
            self.assertLess(st['nonblack'], 0.01)

    def test_dark_night_scene_not_flagged(self):
        """正常暗场/低照度夜景（中心区有真实内容）绝不被误判为废帧。"""
        h, w = 96, 54
        rng = np.random.default_rng(7)
        base = np.linspace(4.0, 26.0, w, dtype=np.float32)[None, :].repeat(h, axis=0)
        arr = np.stack([base * np.float32(0.9), base, base * np.float32(1.15)], axis=-1)
        arr = arr + rng.normal(0.0, 2.0, arr.shape).astype(np.float32)
        arr[30:52, 10:40] = np.array([120.0, 100.0, 60.0], dtype=np.float32)   # 窗灯
        arr[60:80, 6:48] = arr[60:80, 6:48] + np.float32(18.0)                 # 路面反光
        frame = np.clip(arr, 0.0, 255.0).astype(np.uint8)
        self.assertLess(float(frame.mean()), 45.0, '构造的应该是低照度画面')
        self.assertFalse(ve.is_border_tolerant_waste_frame(frame))

    def test_sparse_starfield_not_flagged(self):
        """稀疏星点夜景：非黑像素占比极低但亮点结构明显，不得误杀。"""
        h, w = 96, 54
        rng = np.random.default_rng(11)
        arr = np.zeros((h, w, 3), dtype=np.uint8)
        mask = rng.random((h, w)) < 0.012
        arr[mask] = 255
        self.assertLess(ve.border_tolerant_center_stats(arr)['nonblack'], 0.04)
        self.assertFalse(ve.is_border_tolerant_waste_frame(arr))

    def test_white_screen_flagged(self):
        """对应的高亮纯白屏同样判废。"""
        h, w = 96, 54
        arr = np.full((h, w, 3), 250, dtype=np.uint8)
        arr[2:5, 2:20] = 20   # 角落深色角标
        self.assertTrue(ve.is_border_tolerant_waste_frame(arr))
        self.assertFalse(ve.is_border_tolerant_waste_frame(self._dark_textured_frame()))

    def _dark_textured_frame(self):
        h, w = 96, 54
        arr = np.zeros((h, w, 3), dtype=np.uint8)
        arr[10:80, 8:44] = np.array([40, 90, 150], dtype=np.uint8)
        arr[20:40, 10:20] = 220
        return arr

    def test_stats_float32_no_underflow(self):
        """0/255 极端像素统计不出现 uint8 下溢/NaN，分位数单调。"""
        arr = np.zeros((60, 80, 3), dtype=np.uint8)
        arr[:, 40:, :] = 255
        st = ve.border_tolerant_center_stats(arr)
        for key in ('nonblack', 'nonwhite', 'p95', 'p5', 'max_std', 'y_mean', 'y_std'):
            self.assertTrue(np.isfinite(st[key]), key)
            self.assertGreaterEqual(st[key], 0.0, key)
        self.assertGreaterEqual(st['p95'], st['p5'])
        self.assertAlmostEqual(st['p95'], 255.0, places=3)
        self.assertAlmostEqual(st['p5'], 0.0, places=3)

    def test_segment_replacement_and_drop(self):
        """片尾黑屏段被剔除，段内首帧黑屏则前移取有效帧。"""
        fps, n = 4.0, 40
        segs = [{'from': 0.0, 'to': 2.5, 't': 1.25},
                {'from': 2.5, 'to': 5.0, 't': 3.75},
                {'from': 5.0, 'to': 10.0, 't': 7.5}]
        waste = np.zeros(n, dtype=bool)
        waste[0] = True        # 段 0 首帧黑屏（带水印）
        waste[10:21] = True    # 段 1 整段黑屏（片尾淡黑尾幕）
        sel = ve.select_track2_segment_frames(segs, n, fps, 0.0, waste)
        self.assertEqual(sel['kept'], [0, 2])
        self.assertEqual(sel['dropped'], [1])
        self.assertEqual(sel['dropped_waste'], 1)
        self.assertEqual(sel['waste_frames'], 12)
        self.assertNotEqual(sel['picks'][0]['frame'], 0, '段内黑屏帧必须被替换')
        self.assertFalse(sel['picks'][0]['moved'])

    def test_gap_guard_forces_replacement(self):
        """剔除会造成 >12s 盲区时，回退为向前取最近有效帧（保 max_gap 验收线）。"""
        fps, n = 4.0, 60
        segs = [{'from': 0.0, 'to': 2.0, 't': 1.0},
                {'from': 2.0, 'to': 12.0, 't': 7.0},
                {'from': 12.0, 'to': 14.0, 't': 13.0}]
        waste = np.zeros(n, dtype=bool)
        waste[8:48] = True
        sel = ve.select_track2_segment_frames(segs, n, fps, 0.0, waste, gap_guard_sec=6.0)
        self.assertEqual(sel['dropped'], [])
        self.assertEqual(sel['kept'], [0, 1, 2])
        self.assertTrue(sel['picks'][1]['moved'])
        self.assertEqual(sel['waste_replaced'], 1)

    def test_all_black_keeps_one_frame(self):
        """极端素材全片皆黑：安全底线至少保留 1 帧，绝不返回空图/抛异常。"""
        fps, n = 4.0, 20
        segs = [{'from': 0.0, 'to': 2.0, 't': 1.0},
                {'from': 2.0, 'to': 5.0, 't': 3.5}]
        waste = np.ones(n, dtype=bool)
        means = [float(i) for i in range(n)]
        sel = ve.select_track2_segment_frames(segs, n, fps, 0.0, waste, means=means)
        self.assertEqual(len(sel['kept']), 1)
        self.assertEqual(sel['dropped_waste'], 1)
        keep = sel['kept'][0]
        pick = [p for p in sel['picks'] if p['seg'] == keep][0]
        self.assertIsNotNone(pick['frame'])
        self.assertGreaterEqual(int(pick['frame']), 0)


class TestPortraitLastRowFill(unittest.TestCase):
    """8. v2.4.2 竖屏混合档位末行 DP 装箱死区治理。"""

    # BV1NRkbz7EjM（9:16，960x1693）紧阶重解后的真实档位序列
    PORTRAIT_TIERS = [3, 3, 3, 3, 3, 4, 4, 3, 3, 6]
    # BV14kCgziEbV（横屏 16:9 高密 MV）真实档位序列，必须与 v2.4.1 完全一致
    LANDSCAPE_TIERS = [4, 4, 4, 3, 6, 3, 3, 4, 5, 5, 4, 5, 5, 3, 3, 6]

    @staticmethod
    def _rows(cells, bin_idx=0):
        rows = {}
        for c in cells:
            if c['bin'] != bin_idx:
                continue
            rows.setdefault(round(c['y'], 6), []).append(c)
        return [(y, rows[y]) for y in sorted(rows)]

    def test_portrait_last_row_no_dead_zone(self):
        """竖屏混合档位末行不得出现大块垂直死区，且严格保序。"""
        plan = ve.pack_solve(self.PORTRAIT_TIERS)
        self.assertEqual(plan['bins'], 1)
        self.assertEqual(len(plan['cells']), len(self.PORTRAIT_TIERS))
        self.assertEqual([c['seq'] for c in plan['cells']], list(range(len(self.PORTRAIT_TIERS))))
        rows = self._rows(plan['cells'])
        y, last = rows[-1]
        row_h = max(c['h'] for c in last)
        fill = sum(c['w'] * c['h'] for c in last) / row_h
        self.assertGreaterEqual(fill, 0.99, f'末行填充率过低: {fill:.3f}')
        self.assertLessEqual(y + row_h, 1.0 + 1e-9)
        for c in last:
            self.assertAlmostEqual(c['y'] + c['h'], y + row_h, places=6, msg='末行存在垂直死区')
            self.assertAlmostEqual(c['w'], c['h'], places=6, msg='格子应保持源画幅比例')
        # 无重叠/无裂缝
        for _, row in rows:
            row = sorted(row, key=lambda c: c['x'])
            for i in range(1, len(row)):
                self.assertAlmostEqual(row[i]['x'], row[i - 1]['x'] + row[i - 1]['w'], places=9)

    def test_landscape_high_density_layout_preserved(self):
        """横屏高密分镜（BV14kCgziEbV）既有保序 DP 缩放节奏不得退化。"""
        plan = ve.pack_solve(self.LANDSCAPE_TIERS, bin_cost=1.02)
        self.assertEqual(plan['bins'], 1)
        self.assertEqual(len(plan['cells']), 16)
        got = [(round(y, 3), round(max(c['h'] for c in row), 3), [round(c['w'], 3) for c in row])
               for y, row in self._rows(plan['cells'])]
        want = [(0.0, 0.25, [0.25, 0.25, 0.25]),
                (0.25, 0.267, [0.267, 0.2, 0.267, 0.267]),
                (0.517, 0.2, [0.2, 0.2, 0.2, 0.2, 0.2]),
                (0.717, 0.275, [0.25, 0.275, 0.275, 0.2])]
        self.assertEqual(got, want, '横屏高密分镜的缩放节奏发生了漂移')

    def test_to_rects_seam_width_cap_and_canvas_trim(self):
        """to_rects 无 1~2px 裂缝、总宽 <= 1280、画布高度紧贴最大 py+ph。"""
        plan = ve.pack_solve(self.PORTRAIT_TIERS)
        rects = ve.to_rects(plan['cells'], 960, 1700, bin_idx=0)
        self.assertTrue(rects)
        rows = {}
        for r in rects:
            rows.setdefault(r['py'], []).append(r)
        for row in rows.values():
            row.sort(key=lambda x: x['px'])
            for i in range(1, len(row)):
                self.assertEqual(row[i]['px'], row[i - 1]['px'] + row[i - 1]['pw'])
        self.assertLessEqual(max(r['px'] + r['pw'] for r in rects), 1280)
        used_h = max(r['py'] + r['ph'] for r in rects)
        self.assertLessEqual(used_h, 1700)
        lay = ve.layout_stats(rects, 960, used_h)
        self.assertEqual(lay['canvas'], [960, used_h])
        self.assertGreaterEqual(lay['last_row_fill'], 0.99)
        self.assertGreaterEqual(lay['fill'], 0.95)
        self.assertLessEqual(lay['dead'], 0.05)


if __name__ == '__main__':
    unittest.main(verbosity=2)
