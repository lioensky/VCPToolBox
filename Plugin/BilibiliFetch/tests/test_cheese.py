#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""BilibiliFetch 课堂（cheese / pugv）专项单元测试（纯 stdlib unittest，零真实网络）。

覆盖验收点：
1. 链接与短链路由：ss/ep 简写、cheese 长链（www / m）、b23 / bili2233 短链落点、
   第三方搜索页查询参数里内嵌的课堂链接；原有 BV 路由不受影响；直传 ss/ep 零网络。
2. ss<season_id> 课程季：课程信息、购买/有效期、观看进度、完整 67 节目录、
   试看/需购/已购状态、ep 调用指引。
3. ep<ep_id> 单节课时：未购买且非试看课时给出人话提示；试看/已购继续；
   站方字幕优先；无字幕自动 ASR 兜底；超长课时走时长闸门。
4. pugv 拉音：DASH 最低码率音频 + 全部 backupUrl + 海外节点国内 UPOS 镜像替换；
   不发送注定 -400 的 fnval=1 请求；试看课时消费同一 fnval=16 响应内的 durl；
   CDN 下载只用干净三头。
5. ASR 缓存：按 ep_<ep_id>_<cid> 落盘；二次调用命中缓存；超长课时跳过。
6. 视觉降级：videoshot 可用走雪碧图；无雪碧图长课时降级封面、短课时流抽帧，绝不崩溃。
7. 凭据防线：日志、异常、回执、缓存中不出现 ASR_API_KEY / BILIBILI_COOKIE / /pw=。

运行：
    python3 -m unittest tests.test_cheese -v
    python3 -m unittest discover -s tests -t . -v
"""
import os
import sys
import tempfile
import time
import unittest
import urllib.parse
from unittest.mock import patch

import requests

_HERE = os.path.dirname(os.path.abspath(__file__))
_PLUGIN_DIR = os.path.dirname(_HERE)
if _PLUGIN_DIR not in sys.path:
    sys.path.insert(0, _PLUGIN_DIR)
import BilibiliFetch as bf  # noqa: E402

TEST_KEY = 'sk-test-SECRET-KEY-DO-NOT-LEAK-0123456789'
SECRET_COOKIE = 'SESSDATA=SECRET-COOKIE-VALUE; bili_jct=abc'
ASR_URL = 'https://api.moark.com/v1/audio/transcriptions'
MODEL = 'SenseVoiceSmall'
AID = 113084375107128
CID = '25754077329'
EP_ID = 279605
SEASON_ID = 7344
_UNSET = object()


class FakeResponse:
    """最小假响应：支持上下文管理器、json、status_code 与 .url。"""

    def __init__(self, url='', status_code=200, payload=None, text=''):
        self.url = url
        self.status_code = status_code
        self._payload = payload
        self.text = text
        self.ok = 200 <= status_code < 300

    def json(self):
        if self._payload is None:
            raise ValueError('no json payload')
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def close(self):
        pass


def _episode(ep_id, index, status=2, duration=600, title=None, aid=None, cid=None):
    return {
        'id': ep_id,
        'index': index,
        'aid': aid if aid is not None else 100000 + index,
        'cid': cid if cid is not None else str(200000 + index),
        'title': title or f'课时 {index}',
        'duration': duration,
        'status': status,
        'playable': status != 2,
        'episode_can_view': True,
        'preview_toast': '试看中，购买即可观看完整内容' if status in (1, 3) else '',
        'cover': 'https://example.com/cover.jpg',
    }


def _season(episodes, payed=1, progress=_UNSET, **overrides):
    data = {
        'season_id': SEASON_ID,
        'title': '打造AI时代的终身学习力',
        'subtitle': '一套融合多学科、消除术语冲突后的终身学习框架。',
        'ep_count': 64,
        'episodes': episodes,
        'cover': 'https://example.com/course.jpg',
        'release_status': '已完结',
        'up_info': {'uname': 'YJango', 'mid': 344849038},
        'user_status': {
            'payed': payed,
            'is_expired': False,
            'user_expiry_content': '长期有效',
            'progress': progress if progress is not _UNSET else {
                'last_ep_id': EP_ID,
                'last_ep_index': '缺席挑战：语言指代什么？',
                'last_time': 17,
            },
        },
    }
    data.update(overrides)
    return data


def _episode_fixture(**kw):
    ep = _episode(EP_ID, 25, status=kw.pop('status', 2), duration=kw.pop('duration', 1325),
                  title='缺席挑战：语言指代什么？', aid=AID, cid=CID)
    ep.update(kw)
    return _season([ep])


def _segments(count=2):
    return [{'from': float(i), 'to': float(i + 1), 'content': f'第{i}句转写'} for i in range(count)]


def _asr_result(cached=False, model=MODEL):
    return {'segments': _segments(), 'model': model, 'text': '转写文本', 'cached': cached}


class TestCheeseRefAndRouting(unittest.TestCase):
    def test_short_forms(self):
        self.assertEqual(bf.extract_cheese_ref('ss7344'), ('season', '7344'))
        self.assertEqual(bf.extract_cheese_ref('ep279605'), ('episode', '279605'))
        self.assertEqual(bf.extract_cheese_ref('  EP279605  '), ('episode', '279605'))

    def test_url_forms(self):
        for text, expected in (
            ('https://www.bilibili.com/cheese/play/ss7344', ('season', '7344')),
            ('https://m.bilibili.com/cheese/play/ep279605?share_source=COPY', ('episode', '279605')),
            ('www.bilibili.com/cheese/play/ss7344', ('season', '7344')),
            ('https://www.bilibili.com/cheese/play/ep279605#x', ('episode', '279605')),
        ):
            self.assertEqual(bf.extract_cheese_ref(text), expected)

    def test_google_query_embedded_link(self):
        text = 'https://www.google.com/search?q=m.bilibili.com%2Fcheese%2Fplay%2Fss7344'
        self.assertEqual(bf.extract_cheese_ref(text), ('season', '7344'))

    def test_no_false_positive(self):
        self.assertEqual(bf.extract_cheese_ref('class ss123'), (None, None))
        self.assertEqual(bf.extract_cheese_ref('https://example.com/video/BV1xx411c7mD'), (None, None))
        self.assertEqual(bf.extract_cheese_ref(''), (None, None))
        self.assertEqual(bf.extract_cheese_ref(None), (None, None))

    def test_direct_ref_has_no_network(self):
        self.assertTrue(bf._has_direct_video_id('ss7344'))
        self.assertTrue(bf._has_direct_video_id('ep279605'))
        with patch.object(bf.requests, 'get', side_effect=AssertionError('must not request')):
            self.assertEqual(bf.resolve_short_url('ss7344'), 'ss7344')
            self.assertEqual(bf.resolve_short_url('ep279605'), 'ep279605')

    def test_short_link_landing_ss(self):
        landing = 'https://m.bilibili.com/cheese/play/ss7344?share_source=COPY&unique_k=TWueDXs'
        with patch.object(bf.requests, 'get', return_value=FakeResponse(url=landing)):
            resolved = bf.resolve_short_url('https://b23.tv/TWueDXs')
        self.assertEqual(resolved, 'https://www.bilibili.com/cheese/play/ss7344')

    def test_short_link_landing_ep_bili2233(self):
        landing = 'https://www.bilibili.com/cheese/play/ep279605?spm_id_from=333.999'
        with patch.object(bf.requests, 'get', return_value=FakeResponse(url=landing)):
            resolved = bf.resolve_short_url('https://bili2233.cn/abc123')
        self.assertEqual(resolved, 'https://www.bilibili.com/cheese/play/ep279605')

    def test_short_link_google_landing(self):
        landing = 'https://www.google.com/search?q=m.bilibili.com%2Fcheese%2Fplay%2Fss7344'
        with patch.object(bf.requests, 'get', return_value=FakeResponse(url=landing)):
            resolved = bf.resolve_short_url('https://b23.tv/TWueDXs')
        self.assertEqual(resolved, 'https://www.bilibili.com/cheese/play/ss7344')

    def test_bv_routing_unchanged(self):
        landing = 'https://www.bilibili.com/video/BV1YFk9zcEZ7?p=1&vd_source=abc'
        with patch.object(bf.requests, 'get', return_value=FakeResponse(url=landing)):
            resolved = bf.resolve_short_url('https://b23.tv/geT0qY3')
        self.assertEqual(resolved, 'https://www.bilibili.com/video/BV1YFk9zcEZ7')

    def test_direct_ss_skips_short_link_resolution(self):
        with patch.object(bf, 'resolve_short_url', side_effect=AssertionError('must not resolve')), \
             patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=_episode_fixture()):
            result = bf.process_bilibili_enhanced('ss7344', need_subs=False)
        self.assertIn('【课程信息】', result['content'][0]['text'])

    def test_short_link_routes_to_cheese(self):
        with patch.object(bf, 'resolve_short_url', return_value='https://www.bilibili.com/cheese/play/ss7344'), \
             patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=_episode_fixture()):
            result = bf.process_bilibili_enhanced('b23.tv/TWueDXs', need_subs=False)
        self.assertIn('【课程信息】', result['content'][0]['text'])


class TestCheeseSeasonOutput(unittest.TestCase):
    def _run_ss(self, season, **kwargs):
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=season):
            return bf.process_bilibili_enhanced('ss7344', need_subs=False, **kwargs)

    def test_season_catalog_67(self):
        episodes = [_episode(279500 + i, i, status=(1 if i % 5 == 0 else 2), duration=600 + i)
                    for i in range(1, 68)]
        text = self._run_ss(_season(episodes))['content'][0]['text']
        self.assertIn('【课程信息】', text)
        self.assertIn('课程标题：打造AI时代的终身学习力', text)
        self.assertIn('副标题：一套融合多学科', text)
        self.assertIn('UP 主：YJango（MID: 344849038）', text)
        self.assertIn('总课时数：67 节（课程页标注 64 节）', text)
        self.assertIn('购买状态：已购买，有效期：长期有效', text)
        self.assertIn('观看进度：ep279605《缺席挑战：语言指代什么？》 已看 00:17（17s）', text)
        self.assertIn('【课时目录】', text)
        catalog = [line for line in text.splitlines() if line.startswith('- ') and ' | ep' in line]
        self.assertEqual(len(catalog), 67)
        self.assertIn('ep279501', catalog[0])
        self.assertIn('ep279567', catalog[-1])

    def test_unpurchased_labels_trial_and_paid(self):
        episodes = [
            _episode(1, 1, status=1, title='整集试看'),
            _episode(2, 2, status=2, title='正片需购'),
            _episode(3, 3, status=3, title='限时试看'),
        ]
        text = self._run_ss(_season(episodes, payed=0, progress=None))['content'][0]['text']
        self.assertIn('购买状态：未购买', text)
        self.assertIn('| 试看 | 整集试看', text)
        self.assertIn('| 需购 | 正片需购', text)
        self.assertIn('| 试看 | 限时试看', text)
        self.assertIn('观看进度：暂无观看记录', text)

    def test_guidance_mentions_ep_usage(self):
        text = self._run_ss(_episode_fixture())['content'][0]['text']
        self.assertIn('【调用指引】', text)
        self.assertIn('ep<ep_id>', text)
        self.assertIn('https://www.bilibili.com/cheese/play/ep<ep_id>', text)

    def test_ep_count_uses_actual_episodes(self):
        episodes = [_episode(100 + i, i) for i in range(1, 4)]
        text = self._run_ss(_season(episodes, ep_count=64))['content'][0]['text']
        self.assertIn('总课时数：3 节（课程页标注 64 节）', text)


class TestCheeseEpisode(unittest.TestCase):
    def _run_ep(self, season, need_subs=True, snapshots=None, **kwargs):
        patch_kwargs = {
            'build_bilibili_cookie': patch.object(bf, 'build_bilibili_cookie', return_value=''),
            'fetch_cheese_season': patch.object(bf, 'fetch_cheese_season', return_value=season),
            'fetch_videoshot': patch.object(bf, 'fetch_videoshot', return_value={}),
        }
        with patch_kwargs['build_bilibili_cookie'], patch_kwargs['fetch_cheese_season'], \
             patch_kwargs['fetch_videoshot']:
            return bf.process_bilibili_enhanced(
                f'ep{EP_ID}', need_subs=need_subs,
                snapshot_at_times=snapshots, **kwargs)

    def test_unpurchased_paid_episode_human_message(self):
        season = _episode_fixture(payed=0)
        season['user_status']['payed'] = 0
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=season), \
             patch.object(bf, 'fetch_videoshot', side_effect=AssertionError('should not probe')), \
             patch.object(bf, 'transcribe_cheese_audio_asr', side_effect=AssertionError('should not ASR')):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}')
        text = result['content'][0]['text']
        self.assertIn('【课堂课时需购买】', text)
        self.assertIn('未购买', text)
        self.assertIn('无法拉取音视频与字幕', text)
        self.assertIn('ss7344', text)

    def test_unpurchased_trial_episode_proceeds(self):
        season = _episode_fixture(status=1)
        season['user_status']['payed'] = 0
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=season), \
             patch.object(bf, 'fetch_videoshot', return_value={}), \
             patch.object(bf, '_cheese_official_subtitles', return_value=None), \
             patch.object(bf, 'transcribe_cheese_audio_asr', return_value=_asr_result()):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}')
        text = result['content'][0]['text']
        self.assertIn('购买状态：未购买；当前课时可试看', text)
        self.assertIn('ASR语音转写（SenseVoiceSmall）', text)

    def test_official_subtitle_preferred_over_asr(self):
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=_episode_fixture()), \
             patch.object(bf, 'fetch_videoshot', return_value={}), \
             patch.object(bf, '_cheese_official_subtitles',
                          return_value={'body': [{'from': 0, 'to': 1, 'content': '官方字幕'}],
                                        '_source': 'bilibili_cc'}), \
             patch.object(bf, 'transcribe_cheese_audio_asr', side_effect=AssertionError('should not ASR')):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}')
        text = result['content'][0]['text']
        self.assertIn('【字幕来源：B站CC字幕', text)
        self.assertIn('官方字幕', text)

    def test_asr_fallback_in_episode(self):
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=_episode_fixture()), \
             patch.object(bf, 'fetch_videoshot', return_value={}), \
             patch.object(bf, '_cheese_official_subtitles', return_value=None), \
             patch.object(bf, 'transcribe_cheese_audio_asr', return_value=_asr_result()):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}')
        text = result['content'][0]['text']
        self.assertIn('【字幕来源：ASR语音转写（SenseVoiceSmall）', text)
        self.assertIn('[0.00] 第0句转写', text)

    def test_long_episode_skips_asr_with_clear_message(self):
        season = _episode_fixture(duration=3600)
        skipped = {'segments': [], 'model': MODEL, 'text': '', 'cached': False,
                   'skipped': True, 'reason': 'too_long', 'duration': 3600,
                   'max_duration': bf.CHEESE_ASR_SINGLE_SHOT_MAX_SEC}
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=season), \
             patch.object(bf, 'fetch_videoshot', return_value={}), \
             patch.object(bf, '_cheese_official_subtitles', return_value=None), \
             patch.object(bf, 'transcribe_cheese_audio_asr', return_value=skipped):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}')
        text = result['content'][0]['text']
        self.assertIn('超过单次同步转写安全上限', text)
        self.assertIn('已跳过 ASR', text)
        self.assertIn('降级建议', text)

    def test_missing_episode_returns_hint(self):
        season = _season([_episode(1, 1)])
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=season):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}')
        text = result['content'][0]['text']
        self.assertIn('【课堂课时未找到】', text)
        self.assertIn('ss7344', text)

    def test_course_context_and_episode_metadata(self):
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=_episode_fixture()), \
             patch.object(bf, 'fetch_videoshot', return_value={}), \
             patch.object(bf, '_cheese_official_subtitles', return_value=None), \
             patch.object(bf, 'transcribe_cheese_audio_asr', return_value=_asr_result()):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}')
        text = result['content'][0]['text']
        self.assertIn('课时 ID：ep279605', text)
        self.assertIn(f'AID：{AID}', text)
        self.assertIn(f'CID：{CID}', text)
        self.assertIn('时长：22:05（1325s）', text)
        self.assertIn('封面：https://example.com/cover.jpg', text)
        self.assertIn('课时序号：第 25 节 / 共 1 节', text)


class TestCheeseAudioFetch(unittest.TestCase):
    def test_cdn_mirror_candidates_for_overseas(self):
        url = ('https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/29/73/x.m4s'
               '?e=1&upsig=abc&deadline=2')
        candidates = bf._cdn_mirror_urls(url)
        hosts = [urllib.parse.urlsplit(c).hostname for c in candidates]
        self.assertEqual(hosts[0], 'upos-sz-mirrorcos.bilivideo.com')
        self.assertIn('upos-sz-mirrorali.bilivideo.com', hosts)
        self.assertIn('upos-sz-mirrorhw.bilivideo.com', hosts)
        self.assertIn('upos-sz-mirror08c.bilivideo.com', hosts)
        self.assertIn('upos-sz-mirrorcosov.bilivideo.com', hosts)
        for candidate in candidates:
            self.assertIn('upsig=abc', candidate)
            self.assertIn('/upgcxcode/29/73/x.m4s', candidate)

    def test_cdn_mirror_candidates_for_akam_and_domestic(self):
        akam = 'https://upos-hz-mirrorakam.akamaized.net/a/b.m4s?upsig=1'
        hosts = [urllib.parse.urlsplit(c).hostname for c in bf._cdn_mirror_urls(akam)]
        self.assertEqual(hosts[0], 'upos-sz-mirrorcos.bilivideo.com')
        self.assertIn('upos-hz-mirrorakam.akamaized.net', hosts)

        domestic = 'https://upos-sz-mirrorcos.bilivideo.com/a/b.m4s?upsig=1'
        hosts = [urllib.parse.urlsplit(c).hostname for c in bf._cdn_mirror_urls(domestic)]
        self.assertEqual(hosts[0], 'upos-sz-mirrorcos.bilivideo.com')
        self.assertIn('upos-sz-mirrorali.bilivideo.com', hosts)

    def test_cdn_mirror_leaves_third_party_unchanged(self):
        url = 'https://cdn.example.com/a.m4s?x=1'
        self.assertEqual(bf._cdn_mirror_urls(url), [url])

    def test_dash_candidates_lowest_with_all_backups_and_mirrors(self):
        data = {'dash': {'audio': [
            {'bandwidth': 130242, 'baseUrl': 'https://upos-sz-mirrorcosov.bilivideo.com/hi.m4s',
             'backupUrl': ['https://upos-hz-mirrorakam.akamaized.net/hi2.m4s']},
            {'bandwidth': 40042, 'baseUrl': 'https://upos-sz-mirrorcosov.bilivideo.com/lo.m4s',
             'backupUrl': ['https://upos-hz-mirrorakam.akamaized.net/lo2.m4s']},
        ]}}
        candidates = bf._dash_audio_candidates(data)
        first_host = urllib.parse.urlsplit(candidates[0]).hostname
        self.assertEqual(first_host, 'upos-sz-mirrorcos.bilivideo.com')
        self.assertTrue(candidates[0].endswith('/lo.m4s'))
        self.assertTrue(any(c.endswith('/lo2.m4s') for c in candidates))
        self.assertTrue(any(c.endswith('/hi.m4s') for c in candidates))
        self.assertTrue(any(c.endswith('/hi2.m4s') for c in candidates))

    def test_fetch_cheese_audio_dash_no_durl_request(self):
        dash = {'dash': {'audio': [
            {'bandwidth': 40042, 'baseUrl': 'https://upos-sz-mirrorcosov.bilivideo.com/lo.m4s',
             'backupUrl': ['https://upos-hz-mirrorakam.akamaized.net/lo2.m4s']},
        ]}}
        calls = []
        downloads = []

        def fake_playurl(aid, cid, ep_id, headers, extra):
            calls.append(dict(extra))
            return dash

        def fake_download(urls, work_dir, prefix, headers, deadline, total_size=0):
            downloads.append((prefix, list(urls), dict(headers)))
            return os.path.join(work_dir, 'dash.bin')

        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_cheese_playurl_data', side_effect=fake_playurl), \
             patch.object(bf, '_download_first_candidate', side_effect=fake_download):
            files = bf._fetch_cheese_audio_files(AID, CID, EP_ID, {'User-Agent': 'UA'},
                                                 td, time.monotonic() + 30)
        self.assertEqual(files, [os.path.join(td, 'dash.bin')])
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]['fnval'], 16)
        self.assertEqual(downloads[0][0], 'dash')
        self.assertTrue(any('upos-sz-mirrorcos.bilivideo.com' in u for u in downloads[0][1]))
        self.assertNotIn('Cookie', downloads[0][2])
        self.assertNotIn('Origin', downloads[0][2])

    def test_fetch_cheese_audio_uses_durl_from_same_response(self):
        data = {'durl': [{'url': 'https://upos-sz-mirrorcosov.bilivideo.com/preview.mp4',
                          'size': 123}]}
        calls = []

        def fake_playurl(aid, cid, ep_id, headers, extra):
            calls.append(dict(extra))
            return data

        def fake_download(urls, work_dir, prefix, headers, deadline, total_size=0):
            self.assertEqual(prefix, 'durl0')
            self.assertEqual(total_size, 123)
            return os.path.join(work_dir, 'durl0.bin')

        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_cheese_playurl_data', side_effect=fake_playurl), \
             patch.object(bf, '_download_first_candidate', side_effect=fake_download):
            files = bf._fetch_cheese_audio_files(AID, CID, EP_ID, {'User-Agent': 'UA'},
                                                 td, time.monotonic() + 30)
        self.assertEqual(files, [os.path.join(td, 'durl0.bin')])
        self.assertEqual(len(calls), 1)

    def test_fetch_cheese_audio_none(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_cheese_playurl_data', return_value={}), \
             patch.object(bf, '_download_first_candidate') as download:
            files = bf._fetch_cheese_audio_files(AID, CID, EP_ID, {'User-Agent': 'UA'},
                                                 td, time.monotonic() + 30)
        self.assertIsNone(files)
        download.assert_not_called()

    def test_error_body_detection(self):
        self.assertTrue(bf._looks_like_error_body(b'{"code":-403}'))
        self.assertTrue(bf._looks_like_error_body(b'  <html>denied</html>'))
        self.assertFalse(bf._looks_like_error_body(b'\x00\x00\x00\x24ftypisom'))
        self.assertFalse(bf._looks_like_error_body(b''))


class TestCheeseASRFallback(unittest.TestCase):
    def test_cache_key_and_second_call_hit(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=(ASR_URL, TEST_KEY, MODEL)), \
             patch.object(bf, '_fetch_cheese_audio_files', return_value=['/tmp/a.bin']) as fetch, \
             patch.object(bf, '_transcode_audio_to_mp3', return_value=True), \
             patch.object(bf, '_request_asr_transcription', return_value='转写文本'):
            result = bf.transcribe_cheese_audio_asr(EP_ID, AID, CID, {}, 1325)
            self.assertIsNotNone(result)
            self.assertFalse(result['cached'])
            self.assertTrue(os.path.exists(os.path.join(td, f'ep_{EP_ID}_{CID}.json')))
            second = bf.transcribe_cheese_audio_asr(EP_ID, AID, CID, {}, 1325)
        self.assertTrue(second['cached'])
        self.assertEqual(fetch.call_count, 1)

    def test_cache_file_never_contains_key(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=(ASR_URL, TEST_KEY, MODEL)), \
             patch.object(bf, '_fetch_cheese_audio_files', return_value=['/tmp/a.bin']), \
             patch.object(bf, '_transcode_audio_to_mp3', return_value=True), \
             patch.object(bf, '_request_asr_transcription', return_value='转写文本'):
            bf.transcribe_cheese_audio_asr(EP_ID, AID, CID, {}, 1325)
            with open(os.path.join(td, f'ep_{EP_ID}_{CID}.json'), 'r', encoding='utf-8') as fh:
                raw = fh.read()
        self.assertNotIn(TEST_KEY, raw)
        self.assertNotIn(SECRET_COOKIE, raw)

    def test_long_episode_guard_skips_fetch(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=(ASR_URL, TEST_KEY, MODEL)), \
             patch.object(bf, '_fetch_cheese_audio_files') as fetch:
            result = bf.transcribe_cheese_audio_asr(EP_ID, AID, CID, {}, 3600)
        self.assertTrue(result['skipped'])
        self.assertEqual(result['reason'], 'too_long')
        self.assertEqual(result['max_duration'], bf.CHEESE_ASR_SINGLE_SHOT_MAX_SEC)
        fetch.assert_not_called()

    def test_cache_hit_beats_long_guard(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=(ASR_URL, TEST_KEY, MODEL)), \
             patch.object(bf, '_fetch_cheese_audio_files') as fetch:
            bf._write_asr_cache(f'ep_{EP_ID}', CID, MODEL, _segments(), '转写文本', 3600)
            result = bf.transcribe_cheese_audio_asr(EP_ID, AID, CID, {}, 3600)
        self.assertTrue(result['cached'])
        self.assertFalse(result.get('skipped'))
        fetch.assert_not_called()

    def test_missing_key_returns_none(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=(ASR_URL, '', MODEL)), \
             patch.object(bf, '_fetch_cheese_audio_files') as fetch:
            result = bf.transcribe_cheese_audio_asr(EP_ID, AID, CID, {}, 1325)
        self.assertIsNone(result)
        fetch.assert_not_called()

    def test_failure_redacts_key(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=(ASR_URL, TEST_KEY, MODEL)), \
             patch.object(bf, '_fetch_cheese_audio_files',
                          side_effect=RuntimeError(f'boom {TEST_KEY}')):
            with self.assertLogs(bf.logging.getLogger(), level='WARNING') as logs:
                result = bf.transcribe_cheese_audio_asr(EP_ID, AID, CID, {}, 1325)
        self.assertIsNone(result)
        self.assertNotIn(TEST_KEY, '\n'.join(logs.output))


class TestCheeseVisualDegrade(unittest.TestCase):
    def test_videoshot_available_uses_sheet(self):
        shot = {'image': ['//example.com/sheet.jpg'], 'img_x_len': 10, 'img_y_len': 10,
                'img_x_size': 480, 'img_y_size': 270, 'index': [0, 6, 12]}
        spec = bf.parse_snapshot_spec(['all'])
        with patch.object(bf, 'slice_videoshot_smart', return_value=None), \
             patch.object(bf, 'slice_videoshot', return_value=[(0.0, '/tmp/a.jpg')]):
            bundle = bf._build_cheese_visual_bundle(
                spec, ep_id=EP_ID, aid=AID, cid=CID, headers={}, shot_data=shot,
                duration=405, cover_url='https://example.com/cover.jpg',
                img_dir='/tmp', hd_snapshot=False)
        self.assertTrue(bundle['frames'])
        self.assertIn('videoshot 雪碧图', bundle['note'])

    def test_no_sheet_long_episode_degrades_to_cover(self):
        spec = bf.parse_snapshot_spec(['all'])
        with patch.object(bf, 'fetch_cover_image', return_value='/tmp/cover.jpg'):
            bundle = bf._build_cheese_visual_bundle(
                spec, ep_id=EP_ID, aid=AID, cid=CID, headers={}, shot_data={},
                duration=1325, cover_url='https://example.com/cover.jpg',
                img_dir='/tmp', hd_snapshot=False)
        self.assertEqual(bundle['frames'], [(0.0, '/tmp/cover.jpg')])
        self.assertTrue(bundle.get('precomposed'))
        self.assertIn('超过短课时流抽帧安全上限', bundle['note'])

    def test_no_sheet_short_episode_stream_fallback(self):
        spec = bf.parse_snapshot_spec(['all'])
        with patch.object(bf, '_cheese_video_stream', return_value=(None, 0, 0)), \
             patch.object(bf, 'fetch_cover_image', return_value=None):
            bundle = bf._build_cheese_visual_bundle(
                spec, ep_id=EP_ID, aid=AID, cid=CID, headers={}, shot_data={},
                duration=405, cover_url='https://example.com/cover.jpg',
                img_dir='/tmp', hd_snapshot=False)
        self.assertFalse(bundle['frames'])
        self.assertIn('pugv 视频流抽帧也未成功', bundle['note'])

    def test_process_no_sheet_does_not_crash(self):
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=_episode_fixture()), \
             patch.object(bf, 'fetch_videoshot', return_value={}), \
             patch.object(bf, 'fetch_cover_image', return_value=None), \
             patch.object(bf, '_cheese_official_subtitles', return_value=None), \
             patch.object(bf, 'transcribe_cheese_audio_asr', return_value=None):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}', snapshot_at_times=['all'])
        text = result['content'][0]['text']
        self.assertIn('videoshot 雪碧图不可用', text)
        self.assertIn('【课堂画面采样】未取到画面帧', text)

    def test_probe_line_reports_availability(self):
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=_episode_fixture()), \
             patch.object(bf, 'fetch_videoshot', return_value={'image': ['x'], 'index': [0, 1]}), \
             patch.object(bf, '_cheese_official_subtitles', return_value=None), \
             patch.object(bf, 'transcribe_cheese_audio_asr', return_value=_asr_result()):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}')
        text = result['content'][0]['text']
        self.assertIn('videoshot 雪碧图可用（2 帧预览）', text)

    def test_process_snapshot_none_skips_probe(self):
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_cheese_season', return_value=_episode_fixture()), \
             patch.object(bf, 'fetch_videoshot', side_effect=AssertionError('should not probe')), \
             patch.object(bf, '_cheese_official_subtitles', return_value=None), \
             patch.object(bf, 'transcribe_cheese_audio_asr', return_value=_asr_result()):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}', snapshot_at_times=['none'])
        self.assertNotIn('画面采样：', result['content'][0]['text'])


class TestCheeseSecretProtection(unittest.TestCase):
    def test_cheese_get_json_error_redacts_exception_text(self):
        with patch.object(bf.requests, 'get', side_effect=requests.ConnectionError(f'boom {SECRET_COOKIE}')):
            with self.assertRaises(bf.CheeseError) as ctx:
                bf._cheese_get_json('https://api.bilibili.com/pugv/view/web/season', {}, {})
        self.assertNotIn(SECRET_COOKIE, str(ctx.exception))

    def test_cheese_get_json_http_error_does_not_echo_body(self):
        resp = FakeResponse(status_code=500, text=SECRET_COOKIE)
        with patch.object(bf.requests, 'get', return_value=resp):
            with self.assertRaises(bf.CheeseError) as ctx:
                bf._cheese_get_json('https://api.bilibili.com/pugv/view/web/season', {}, {})
        self.assertNotIn(SECRET_COOKIE, str(ctx.exception))
        self.assertIn('HTTP 500', str(ctx.exception))

    def test_cheese_headers_cookie_but_cdn_headers_clean(self):
        headers = bf._cheese_headers(SECRET_COOKIE)
        self.assertEqual(headers['Cookie'], SECRET_COOKIE)
        clean = bf._asr_cdn_headers(headers)
        self.assertNotIn('Cookie', clean)
        self.assertNotIn('Origin', clean)
        self.assertNotIn('SECRET-COOKIE', str(clean))

    def test_safe_url_for_log_strips_query(self):
        logged = bf._safe_url_for_log(
            'https://upos-sz-mirrorcos.bilivideo.com/a/b.m4s?upsig=1&pw=SECRET')
        self.assertNotIn('pw=', logged)
        self.assertNotIn('upsig', logged)

    def test_process_output_has_no_cookie_or_key(self):
        with patch.object(bf, 'build_bilibili_cookie', return_value=SECRET_COOKIE), \
             patch.object(bf, 'fetch_cheese_season', return_value=_episode_fixture()), \
             patch.object(bf, 'fetch_videoshot', return_value={}), \
             patch.object(bf, '_cheese_official_subtitles', return_value=None), \
             patch.object(bf, 'transcribe_cheese_audio_asr', return_value=_asr_result()):
            result = bf.process_bilibili_enhanced(f'ep{EP_ID}')
        text = result['content'][0]['text']
        self.assertNotIn(SECRET_COOKIE, text)
        self.assertNotIn(TEST_KEY, text)
        self.assertNotIn('/pw=', text)


if __name__ == '__main__':
    unittest.main(verbosity=2)
