#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""BilibiliFetch 无字幕 ASR 语音转写兜底单元测试（纯 stdlib unittest，零真实网络）。

覆盖验收点：
1. 触发边界：CC / AI字幕 / AI总结有内容时绝不触发 ASR；三级全空才触发；
   need_subs=False 时连字幕管线都不进入。
2. DASH→durl 回退：最低码率音频优先且带全部 backupUrl；DASH 全失败时自动改用
   fnval=1, qn=16 的 durl；CDN 下载只带 UA / Referer / Accept 干净三头。
3. emoji 清洗：SenseVoice 情绪/事件 emoji（😊 🎼）与控制标签（<|HAPPY|>）被清除。
4. 缓存命中：按 bvid+cid 落盘；二次调用不再拉音/转写；无 Key 也能命中缓存。
5. 异常降级：下载 / 转码 / ASR 任一步失败都返回 None，上层回「未获取到字幕内容」。
6. 密钥防泄露：日志、异常文本、缓存文件与回执中都不出现 ASR_API_KEY。
7. 文本格式：来源标注为 ASR语音转写（SenseVoiceSmall），超长截断与续读坐标仍可用。

运行：
    python3 -m unittest tests.test_asr_fallback -v
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

_HERE = os.path.dirname(os.path.abspath(__file__))
_PLUGIN_DIR = os.path.dirname(_HERE)
if _PLUGIN_DIR not in sys.path:
    sys.path.insert(0, _PLUGIN_DIR)
import BilibiliFetch as bf  # noqa: E402

TEST_KEY = 'sk-test-SECRET-KEY-DO-NOT-LEAK-0123456789'
ASR_URL = 'https://api.moark.com/v1/audio/transcriptions'
MODEL = 'SenseVoiceSmall'


class FakeResponse:
    """最小假响应：支持 JSON、上下文管理器与分块迭代。"""

    def __init__(self, status_code=200, payload=None, text='', headers=None, chunks=None):
        self.status_code = status_code
        self._payload = payload
        self.text = text
        self.headers = headers or {}
        self._chunks = chunks or []
        self.ok = 200 <= status_code < 300

    def json(self):
        if self._payload is None:
            raise ValueError('no json payload')
        return self._payload

    def iter_content(self, chunk_size=65536):
        for chunk in self._chunks:
            yield chunk

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _router(routes):
    """按 URL 片段路由 requests.get；未命中直接让测试失败。"""
    def fake_get(url, **kwargs):
        for needle, response in routes:
            if needle in url:
                return response() if callable(response) else response
        raise AssertionError(f'unexpected GET: {url}')
    return fake_get


def _asr_config(url=ASR_URL, key=TEST_KEY, model=MODEL):
    return (url, key, model)


def _segments(count=3):
    return [{'from': float(i), 'to': float(i + 1), 'content': f'line {i}'} for i in range(count)]


class TestTriggerBoundary(unittest.TestCase):
    """触发边界：官方三级字幕源任一非空 → 不触发 ASR。"""

    def test_cc_subtitle_skips_asr(self):
        view = {'code': 0, 'data': {
            'aid': 1, 'cid': 2, 'duration': 100,
            'subtitle': {'list': [{'lan': 'zh-CN', 'subtitle_url': 'https://sub.example/cc.json'}]},
        }}
        player = {'code': 0, 'data': {'subtitle': {'subtitles': []}}}
        cc = {'body': [{'from': 0, 'to': 1, 'content': 'official cc'}]}
        fake_get = _router([
            ('conclusion/get', FakeResponse(payload={'code': 0, 'data': {'code': 1}})),
            ('x/web-interface/view', FakeResponse(payload=view)),
            ('x/player/wbi/v2', FakeResponse(payload=player)),
            ('sub.example', FakeResponse(payload=cc)),
        ])
        with patch.object(bf, 'getWbiKeys', return_value=('', '')), \
             patch.object(bf.requests, 'get', side_effect=fake_get), \
             patch.object(bf, 'transcribe_bilibili_audio_asr') as asr:
            raw = bf.get_subtitle_json_string('BVtest', 'SESSDATA=x')
            self.assertEqual(json.loads(raw)['_source'], 'bilibili_cc')
            asr.assert_not_called()

    def test_ai_summary_skips_asr(self):
        view = {'code': 0, 'data': {'aid': 1, 'cid': 2, 'duration': 100,
                                    'subtitle': {'list': []}}}
        player = {'code': 0, 'data': {'subtitle': {'subtitles': []}}}
        summary = {'code': 0, 'data': {'code': 0, 'model_result': {
            'subtitle': [{'part_subtitle': [
                {'start_timestamp': 0, 'end_timestamp': 1, 'content': 'ai summary'}]}],
        }}}
        fake_get = _router([
            ('conclusion/get', FakeResponse(payload=summary)),
            ('x/web-interface/view', FakeResponse(payload=view)),
            ('x/player/wbi/v2', FakeResponse(payload=player)),
        ])
        with patch.object(bf, 'getWbiKeys', return_value=('', '')), \
             patch.object(bf.requests, 'get', side_effect=fake_get), \
             patch.object(bf, 'transcribe_bilibili_audio_asr') as asr:
            raw = bf.get_subtitle_json_string('BVtest', 'SESSDATA=x')
            self.assertEqual(json.loads(raw)['_source'], 'bilibili_ai_summary')
            asr.assert_not_called()

    def test_all_official_sources_empty_triggers_asr(self):
        view = {'code': 0, 'data': {'aid': 1, 'cid': 2, 'duration': 858,
                                    'subtitle': {'list': []}}}
        player = {'code': 0, 'data': {'subtitle': {'subtitles': []}}}
        summary = {'code': 0, 'data': {'code': 1}}
        fake_get = _router([
            ('conclusion/get', FakeResponse(payload=summary)),
            ('x/web-interface/view', FakeResponse(payload=view)),
            ('x/player/wbi/v2', FakeResponse(payload=player)),
        ])
        asr_payload = {'segments': _segments(), 'model': MODEL, 'text': 'x', 'cached': False}
        with patch.object(bf, 'getWbiKeys', return_value=('', '')), \
             patch.object(bf.requests, 'get', side_effect=fake_get), \
             patch.object(bf, 'transcribe_bilibili_audio_asr', return_value=asr_payload) as asr:
            raw = bf.get_subtitle_json_string('BVtest', 'SESSDATA=x')
            data = json.loads(raw)
            self.assertEqual(data['_source'], 'asr_sensevoice')
            self.assertEqual(data['_model'], MODEL)
            self.assertEqual(data['body'], asr_payload['segments'])
            asr.assert_called_once()
            self.assertEqual(asr.call_args.args[0], 'BVtest')
            self.assertEqual(asr.call_args.args[1], '2')
            self.assertEqual(asr.call_args.args[3], 858)

    def test_sessdata_expired_still_tries_asr_and_keeps_original_error_on_failure(self):
        view = {'code': 0, 'data': {'aid': 1, 'cid': 2, 'duration': 100,
                                    'subtitle': {'list': []}}}
        player = {'code': 0, 'data': {'subtitle': {'subtitles': []}}}
        summary = {'code': -101, 'message': 'account not logged in'}
        fake_get = _router([
            ('conclusion/get', FakeResponse(payload=summary)),
            ('x/web-interface/view', FakeResponse(payload=view)),
            ('x/player/wbi/v2', FakeResponse(payload=player)),
        ])
        asr_payload = {'segments': _segments(), 'model': MODEL, 'text': 'x', 'cached': False}
        with patch.object(bf, 'getWbiKeys', return_value=('', '')), \
             patch.object(bf.requests, 'get', side_effect=fake_get):
            with patch.object(bf, 'transcribe_bilibili_audio_asr', return_value=asr_payload):
                raw = bf.get_subtitle_json_string('BVtest', 'SESSDATA=x')
                self.assertEqual(json.loads(raw)['_source'], 'asr_sensevoice')
            with patch.object(bf, 'transcribe_bilibili_audio_asr', return_value=None):
                raw = bf.get_subtitle_json_string('BVtest', 'SESSDATA=x')
                self.assertEqual(json.loads(raw).get('_error'), 'SESSDATA_EXPIRED')

    def test_need_subs_false_skips_subtitle_pipeline(self):
        info = {'aid': '1', 'cid': '2', 'title': 't', 'author': 'a', 'duration': 100}
        with patch.object(bf, 'resolve_short_url', side_effect=lambda x: x), \
             patch.object(bf, 'resolve_video_input', side_effect=lambda x: (x, 1)), \
             patch.object(bf, 'extract_bvid_and_page', return_value=('BVtest', 1)), \
             patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_video_info', return_value=info), \
             patch.object(bf, 'fetch_videoshot', return_value={}), \
             patch.object(bf, 'process_bilibili_url', return_value='') as subs:
            bf.process_bilibili_enhanced('BVtest', need_subs=False, need_pbp=False,
                                         snapshot_at_times=['none'])
            subs.assert_not_called()

    def test_need_subs_true_enters_subtitle_pipeline(self):
        info = {'aid': '1', 'cid': '2', 'title': 't', 'author': 'a', 'duration': 100}
        with patch.object(bf, 'resolve_short_url', side_effect=lambda x: x), \
             patch.object(bf, 'resolve_video_input', side_effect=lambda x: (x, 1)), \
             patch.object(bf, 'extract_bvid_and_page', return_value=('BVtest', 1)), \
             patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'fetch_video_info', return_value=info), \
             patch.object(bf, 'fetch_videoshot', return_value={}), \
             patch.object(bf, 'process_bilibili_url', return_value='') as subs:
            bf.process_bilibili_enhanced('BVtest', need_subs=True, need_pbp=False,
                                         snapshot_at_times=['none'])
            subs.assert_called_once()


class TestAudioFallback(unittest.TestCase):
    """DASH 最低码率优先 → fnval=1,qn=16 durl 回退；CDN 干净三头。"""

    def test_dash_candidates_lowest_bitrate_with_all_backups(self):
        data = {'dash': {'audio': [
            {'bandwidth': 300, 'baseUrl': 'c', 'backupUrl': ['c2']},
            {'bandwidth': 100, 'baseUrl': 'a', 'backupUrl': ['a2', 'a3']},
            {'bandwidth': 200, 'baseUrl': 'b'},
        ]}}
        self.assertEqual(bf._dash_audio_candidates(data), ['a', 'a2', 'a3', 'b', 'c', 'c2'])

    def test_dash_failure_falls_back_to_durl(self):
        dash = {'dash': {'audio': [{'bandwidth': 100, 'baseUrl': 'https://dash-low'}]}}
        durl = {'durl': [{'url': 'https://durl', 'backup_url': ['https://durl-backup'],
                          'size': 123}]}
        calls = []
        downloads = []

        def fake_playurl(bvid, cid, headers, extra):
            calls.append(dict(extra))
            return dash if extra.get('fnval') == 16 else durl

        def fake_download_first(urls, work_dir, prefix, headers, deadline, total_size=0):
            downloads.append((prefix, list(urls), total_size))
            if prefix == 'dash':
                return None
            return os.path.join(work_dir, 'durl0.bin')

        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_playurl_data', side_effect=fake_playurl), \
             patch.object(bf, '_download_first_candidate', side_effect=fake_download_first):
            files = bf._fetch_bilibili_audio_files('BVx', '2', {'User-Agent': 'UA'}, td,
                                                   time.monotonic() + 30)
        self.assertEqual(files, [os.path.join(td, 'durl0.bin')])
        self.assertEqual(calls[0]['fnval'], 16)
        self.assertEqual(calls[1], {'fnval': 1, 'qn': 16, 'fourk': 0})
        self.assertEqual(downloads[1][0], 'durl0')
        self.assertEqual(downloads[1][1], ['https://durl', 'https://durl-backup'])
        self.assertEqual(downloads[1][2], 123)

    def test_dash_success_does_not_request_durl(self):
        dash = {'dash': {'audio': [{'bandwidth': 100, 'baseUrl': 'https://dash-low'}]}}
        calls = []

        def fake_playurl(bvid, cid, headers, extra):
            calls.append(dict(extra))
            return dash

        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_playurl_data', side_effect=fake_playurl), \
             patch.object(bf, '_download_first_candidate', return_value='/tmp/dash.bin'):
            files = bf._fetch_bilibili_audio_files('BVx', '2', {'User-Agent': 'UA'}, td,
                                                   time.monotonic() + 30)
        self.assertEqual(files, ['/tmp/dash.bin'])
        self.assertEqual(len(calls), 1)

    def test_cdn_headers_are_clean(self):
        headers = bf._asr_cdn_headers({
            'User-Agent': 'UA', 'Cookie': 'SESSDATA=secret', 'Origin': 'https://evil.example',
            'Referer': 'https://www.bilibili.com/video/BVx/',
        })
        self.assertEqual(headers, {
            'User-Agent': 'UA',
            'Referer': 'https://www.bilibili.com/',
            'Accept': '*/*',
        })
        self.assertNotIn('Cookie', headers)
        self.assertNotIn('Origin', headers)

    def test_download_passes_only_clean_headers(self):
        captured = {}
        resp = FakeResponse(status_code=200, headers={'Content-Type': 'audio/mpeg'},
                            chunks=[b'abc', b'def'])

        def fake_get(url, **kwargs):
            captured.update(kwargs)
            return resp

        with tempfile.TemporaryDirectory() as td:
            out = os.path.join(td, 'a.bin')
            with patch.object(bf.requests, 'get', side_effect=fake_get):
                ok = bf._download_url_to_file('https://cdn.example/a.m4s', out,
                                              bf._asr_cdn_headers({'User-Agent': 'UA',
                                                                   'Cookie': 'SESSDATA=secret'}),
                                              time.monotonic() + 10)
            self.assertTrue(ok)
            with open(out, 'rb') as fh:
                self.assertEqual(fh.read(), b'abcdef')
        self.assertEqual(captured['headers'], {
            'User-Agent': 'UA', 'Referer': 'https://www.bilibili.com/', 'Accept': '*/*',
        })

    def test_large_durl_uses_range_workers(self):
        with tempfile.TemporaryDirectory() as td:
            out = os.path.join(td, 'big.bin')
            with patch.object(bf, '_download_url_ranges', return_value=True) as ranges, \
                 patch.object(bf.requests, 'get') as get:
                ok = bf._download_url_to_file('https://cdn.example/big.mp4', out,
                                              {'User-Agent': 'UA'},
                                              time.monotonic() + 10,
                                              total_size=bf.ASR_PARALLEL_MIN_BYTES)
            self.assertTrue(ok)
            ranges.assert_called_once()
            get.assert_not_called()


class TestTextCleaning(unittest.TestCase):
    def test_removes_emoji_and_sensevoice_tags(self):
        cleaned = bf._asr_clean_text('😊 Hello 🎼 world <|HAPPY|><|Speech|> 你好！')
        self.assertNotIn('😊', cleaned)
        self.assertNotIn('🎼', cleaned)
        self.assertNotIn('<|', cleaned)
        self.assertIn('Hello world', cleaned)
        self.assertIn('你好！', cleaned)

    def test_segments_have_monotonic_timestamps(self):
        text = '😊 First sentence. 🎼 Second sentence. Third sentence! 第四句话。'
        segs = bf._split_asr_text_to_segments(text, 30, max_chars=20)
        self.assertGreater(len(segs), 1)
        self.assertEqual(segs[0]['from'], 0.0)
        self.assertEqual(segs[-1]['to'], 30.0)
        for seg in segs:
            self.assertNotIn('😊', seg['content'])
            self.assertNotIn('🎼', seg['content'])
            self.assertGreaterEqual(seg['to'], seg['from'])

    def test_empty_text_returns_no_segments(self):
        self.assertEqual(bf._split_asr_text_to_segments('   ', 10), [])
        self.assertEqual(bf._asr_clean_text(None), '')


class TestCacheAndDegrade(unittest.TestCase):
    def test_cache_hit_skips_audio_and_asr_even_without_key(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=(ASR_URL, '', MODEL)), \
             patch.object(bf, '_fetch_bilibili_audio_files') as fetch, \
             patch.object(bf, '_request_asr_transcription') as asr:
            bf._write_asr_cache('BVx', '2', MODEL, _segments(), 'text', 60)
            self.assertTrue(os.path.exists(os.path.join(td, 'BVx_2.json')))
            result = bf.transcribe_bilibili_audio_asr('BVx', '2', {}, 60)
        self.assertIsNotNone(result)
        self.assertTrue(result['cached'])
        self.assertEqual(result['segments'], _segments())
        fetch.assert_not_called()
        asr.assert_not_called()

    def test_cache_is_keyed_by_bvid_and_cid(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td):
            bf._write_asr_cache('BVx', '2', MODEL, _segments(), 'text', 60)
            self.assertIsNotNone(bf._read_asr_cache('BVx', '2', MODEL))
            self.assertIsNone(bf._read_asr_cache('BVx', '3', MODEL))

    def test_model_change_invalidates_cache(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td):
            bf._write_asr_cache('BVx', '2', 'OldModel', _segments(), 'text', 60)
            self.assertIsNone(bf._read_asr_cache('BVx', '2', MODEL))

    def test_missing_key_skips_asr_silently(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=(ASR_URL, '', MODEL)), \
             patch.object(bf, '_fetch_bilibili_audio_files') as fetch:
            result = bf.transcribe_bilibili_audio_asr('BVx', '2', {}, 60)
        self.assertIsNone(result)
        fetch.assert_not_called()

    def test_download_failure_returns_none(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=_asr_config()), \
             patch.object(bf, '_fetch_bilibili_audio_files', return_value=None):
            self.assertIsNone(bf.transcribe_bilibili_audio_asr('BVx', '2', {}, 60))

    def test_asr_failure_returns_none(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=_asr_config()), \
             patch.object(bf, '_fetch_bilibili_audio_files', return_value=['/tmp/a.bin']), \
             patch.object(bf, '_transcode_audio_to_mp3', return_value=True), \
             patch.object(bf, '_request_asr_transcription', return_value=''):
            self.assertIsNone(bf.transcribe_bilibili_audio_asr('BVx', '2', {}, 60))

    def test_exception_is_swallowed_and_redacted(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=_asr_config()), \
             patch.object(bf, '_fetch_bilibili_audio_files',
                          side_effect=RuntimeError(f'boom {TEST_KEY}')):
            with self.assertLogs(bf.logging.getLogger(), level='WARNING') as logs:
                result = bf.transcribe_bilibili_audio_asr('BVx', '2', {}, 60)
        self.assertIsNone(result)
        self.assertNotIn(TEST_KEY, '\n'.join(logs.output))

    def test_process_url_degrades_to_no_subtitle(self):
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'extract_bvid_and_page', return_value=('BVx', 1)), \
             patch.object(bf, 'get_subtitle_json_string',
                          return_value=json.dumps({'body': [], '_source': 'none'})):
            out = bf.process_bilibili_url('BVx')
        self.assertIn('【字幕来源：无】', out)
        self.assertIn('（未获取到字幕内容）', out)


class TestSecretProtection(unittest.TestCase):
    def test_upload_diagnostics(self):
        import httpx
        for failure, label in [(httpx.WriteTimeout('write'), '上传写入超时'), (httpx.ReadTimeout('read'), '等待响应超时'),
                               (httpx.ConnectTimeout('connect'), '连接超时'), (None, 'HTTP 429')]:
            with self.subTest(label=label), patch('httpx.AsyncClient.post', side_effect=failure,
                                                  return_value=httpx.Response(429)) as post:
                token = bf._ASR_TRACE.set({})
                try:
                    bf._request_asr_transcription(__file__, ASR_URL, TEST_KEY, MODEL, time.monotonic()+10)
                    self.assertIn(label, bf._asr_status())
                    post.assert_awaited_once()
                finally:
                    bf._ASR_TRACE.reset(token)
    def test_api_error_body_is_redacted(self):
        resp = FakeResponse(status_code=401, text=f'invalid key {TEST_KEY}')
        # Windows 兼容：NamedTemporaryFile 打开态持有独占文件锁，须在二次 open 前关闭句柄
        with tempfile.TemporaryDirectory() as td:
            mp3_path = os.path.join(td, 'sample.mp3')
            with open(mp3_path, 'wb') as fh:
                fh.write(b'ID3')
            with patch('httpx.AsyncClient.post', return_value=resp):
                with self.assertLogs(bf.logging.getLogger(), level='WARNING') as logs:
                    out = bf._request_asr_transcription(mp3_path, ASR_URL, TEST_KEY, MODEL,
                                                        time.monotonic() + 10)
        self.assertEqual(out, '')
        self.assertNotIn(TEST_KEY, '\n'.join(logs.output))
        self.assertIn('***', '\n'.join(logs.output))

    def test_request_exception_is_redacted(self):
        with tempfile.TemporaryDirectory() as td:
            mp3_path = os.path.join(td, 'sample.mp3')
            with open(mp3_path, 'wb') as fh:
                fh.write(b'ID3')
            with patch('httpx.AsyncClient.post',
                              side_effect=RuntimeError(f'connection failed token={TEST_KEY}')):
                with self.assertLogs(bf.logging.getLogger(), level='WARNING') as logs:
                    out = bf._request_asr_transcription(mp3_path, ASR_URL, TEST_KEY, MODEL,
                                                        time.monotonic() + 10)
        self.assertEqual(out, '')
        self.assertNotIn(TEST_KEY, '\n'.join(logs.output))

    def test_cache_file_never_contains_key(self):
        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=_asr_config()), \
             patch.object(bf, '_fetch_bilibili_audio_files', return_value=['/tmp/a.bin']), \
             patch.object(bf, '_transcode_audio_to_mp3', return_value=True), \
             patch.object(bf, '_request_asr_transcription', return_value='hello world'):
            result = bf.transcribe_bilibili_audio_asr('BVx', '2', {}, 60)
            self.assertIsNotNone(result)
            with open(os.path.join(td, 'BVx_2.json'), 'r', encoding='utf-8') as fh:
                raw = fh.read()
        self.assertNotIn(TEST_KEY, raw)


class TestReceiptAndTranscode(unittest.TestCase):
    def test_asr_receipt_label_and_truncation(self):
        body = [{'from': float(i), 'to': float(i + 1), 'content': 'x' * 100}
                for i in range(200)]
        payload = {'body': body, '_source': 'asr_sensevoice', '_model': MODEL}
        with patch.object(bf, 'build_bilibili_cookie', return_value=''), \
             patch.object(bf, 'extract_bvid_and_page', return_value=('BVx', 1)), \
             patch.object(bf, 'get_subtitle_json_string',
                          return_value=json.dumps(payload, ensure_ascii=False)):
            out = bf.process_bilibili_url('BVx')
        self.assertIn('【字幕来源：ASR语音转写（SenseVoiceSmall）', out)
        self.assertIn('【已截断至', out)
        self.assertIn('续读请传 sub_range=', out)
        self.assertNotIn(TEST_KEY, out)

    def test_ffmpeg_command_is_16k_mono_32k(self):
        captured = {}

        def fake_run(cmd, **kwargs):
            captured['cmd'] = cmd
            with open(cmd[-1], 'wb') as fh:
                fh.write(b'mp3')
            return SimpleNamespace(returncode=0, stderr=b'')

        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, 'src.bin')
            out = os.path.join(td, 'audio.mp3')
            with open(src, 'wb') as fh:
                fh.write(b'input')
            with patch.object(bf, 'get_ffmpeg_path', return_value='ffmpeg'), \
                 patch.object(bf.shutil, 'which', return_value='/usr/bin/ffmpeg'), \
                 patch.object(bf.subprocess, 'run', side_effect=fake_run):
                ok = bf._transcode_audio_to_mp3([src], out, td, time.monotonic() + 30)
        self.assertTrue(ok)
        cmd = captured['cmd']
        self.assertIn('-vn', cmd)
        self.assertEqual(cmd[cmd.index('-ac') + 1], '1')
        self.assertEqual(cmd[cmd.index('-ar') + 1], '16000')
        self.assertEqual(cmd[cmd.index('-b:a') + 1], '32k')


class TestCustomTimeoutsAndCdnSelection(unittest.TestCase):
    """自定义下载/转码/请求超时、海外节点开关、自定义节点与 DASH Range 并发。"""

    def test_cdn_empty_custom_uses_domestic_default_when_overseas_false(self):
        cfg = {'ASR_CDN_HOSTS': '', 'ASR_CDN_USE_OVERSEAS': 'false'}
        url = 'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/1/2/a.m4s?upsig=1'
        with patch.object(bf, 'get_config_priority', side_effect=lambda k, env_keys=None, default='': cfg.get(k, default)):
            hosts = [bf.urllib.parse.urlsplit(u).hostname for u in bf._cdn_mirror_urls(url)]
        self.assertEqual(hosts[:4], list(bf.ASR_CDN_DOMESTIC_HOSTS))
        self.assertEqual(hosts[-1], 'upos-sz-mirrorcosov.bilivideo.com')

    def test_cdn_empty_custom_uses_overseas_default_when_overseas_true(self):
        cfg = {'ASR_CDN_HOSTS': '', 'ASR_CDN_USE_OVERSEAS': 'true'}
        url = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/1/2/a.m4s?upsig=1'
        with patch.object(bf, 'get_config_priority', side_effect=lambda k, env_keys=None, default='': cfg.get(k, default)):
            hosts = [bf.urllib.parse.urlsplit(u).hostname for u in bf._cdn_mirror_urls(url)]
        self.assertEqual(hosts[:4], list(bf.ASR_CDN_OVERSEAS_HOSTS))
        self.assertIn('upos-sz-mirrorcos.bilivideo.com', hosts)
        for domestic in bf.ASR_CDN_DOMESTIC_HOSTS:
            self.assertIn(domestic, hosts)

    def test_cdn_custom_hosts_override_default_and_normalize_entries(self):
        cfg = {
            'ASR_CDN_HOSTS': 'https://upos-sz-mirrorhw.bilivideo.com/path, upos-sz-mirror08c.bilivideo.com, invalid host, upos-sz-mirrorhw.bilivideo.com',
            'ASR_CDN_USE_OVERSEAS': 'true',
        }
        url = 'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/1/2/a.m4s?upsig=1'
        with patch.object(bf, 'get_config_priority', side_effect=lambda k, env_keys=None, default='': cfg.get(k, default)):
            hosts = [bf.urllib.parse.urlsplit(u).hostname for u in bf._cdn_mirror_urls(url)]
        self.assertEqual(hosts[:2], ['upos-sz-mirrorhw.bilivideo.com', 'upos-sz-mirror08c.bilivideo.com'])
        self.assertEqual(len(hosts), len(set(hosts)))
        self.assertIn('upos-hz-mirrorakam.akamaized.net', hosts)
        self.assertIn('upos-sz-mirrorcosov.bilivideo.com', hosts)

    def test_custom_timeouts_parsing_and_invalid_fallback(self):
        cfg = {
            'ASR_DOWNLOAD_TIMEOUT': '85',
            'ASR_DASH_PHASE_BUDGET_SEC': '30',
            'ASR_TRANSCODE_TIMEOUT': '60',
            'ASR_REQUEST_TIMEOUT': '110',
        }
        with patch.object(bf, 'get_config_priority', side_effect=lambda k, env_keys=None, default='': cfg.get(k, default)):
            t = bf._get_asr_timeouts()
        self.assertEqual(t['download'], 85.0)
        self.assertEqual(t['dash'], 30.0)
        self.assertEqual(t['transcode'], 60.0)
        self.assertEqual(t['request'], 110.0)
        self.assertTrue(t['has_custom_stage'])
        self.assertTrue(t['has_custom_dash'])

        # 非法值回退默认值，且 dash 预算不超过 download 超时
        bad_cfg = {
            'ASR_DOWNLOAD_TIMEOUT': '15',
            'ASR_DASH_PHASE_BUDGET_SEC': '99',
            'ASR_TRANSCODE_TIMEOUT': '-5',
            'ASR_REQUEST_TIMEOUT': 'abc',
        }
        with patch.object(bf, 'get_config_priority', side_effect=lambda k, env_keys=None, default='': bad_cfg.get(k, default)):
            t2 = bf._get_asr_timeouts()
        self.assertEqual(t2['download'], 15.0)
        self.assertEqual(t2['dash'], 15.0)
        self.assertEqual(t2['transcode'], bf.ASR_FFMPEG_TIMEOUT)
        self.assertEqual(t2['request'], bf.ASR_API_TIMEOUT)

    def test_transcribe_core_respects_custom_stage_timeouts(self):
        cfg = {
            'ASR_DOWNLOAD_TIMEOUT': '80',
            'ASR_TRANSCODE_TIMEOUT': '55',
            'ASR_REQUEST_TIMEOUT': '120',
        }
        captured = {}

        def fake_fetch(work_dir, deadline):
            captured['dl_budget'] = deadline - time.monotonic()
            return [os.path.join(work_dir, 'a.bin')]

        def fake_transcode(files, out_path, work_dir, deadline):
            captured['tc_budget'] = deadline - time.monotonic()
            with open(out_path, 'wb') as fh:
                fh.write(b'ID3')
            return True

        def fake_request(mp3_path, api_url, api_key, model, deadline):
            captured['req_budget'] = deadline - time.monotonic()
            return 'hello world'

        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_asr_cache_dir', return_value=td), \
             patch.object(bf, '_get_asr_config', return_value=_asr_config()), \
             patch.object(bf, 'get_config_priority', side_effect=lambda k, env_keys=None, default='': cfg.get(k, default)), \
             patch.object(bf, '_transcode_audio_to_mp3', side_effect=fake_transcode), \
             patch.object(bf, '_request_asr_transcription', side_effect=fake_request):
            result = bf._transcribe_audio_core('BVcustom', '9', {}, 60, fake_fetch)
        self.assertIsNotNone(result)
        self.assertGreater(captured['dl_budget'], 75.0)
        self.assertGreater(captured['tc_budget'], 50.0)
        self.assertGreater(captured['req_budget'], 115.0)

    def test_dash_large_audio_probes_and_uses_range_workers(self):
        probed_size = bf.ASR_PARALLEL_MIN_BYTES + 1024
        with tempfile.TemporaryDirectory() as td:
            out = os.path.join(td, 'dash.bin')
            with patch.object(bf, '_probe_range_size', return_value=(206, probed_size)) as probe, \
                 patch.object(bf, '_download_url_ranges', return_value=True) as ranges, \
                 patch.object(bf.requests, 'get') as get:
                ok = bf._download_url_to_file('https://cdn.example/a.m4s', out,
                                              {'User-Agent': 'UA'}, time.monotonic() + 20,
                                              total_size=0, allow_range_probe=True)
        self.assertTrue(ok)
        probe.assert_called_once()
        ranges.assert_called_once()
        self.assertTrue(ranges.call_args.kwargs.get('probe_checked'))
        self.assertEqual(ranges.call_args.args[4], probed_size)
        get.assert_not_called()

    def test_dash_probe_http_error_fails_fast_without_second_get(self):
        with tempfile.TemporaryDirectory() as td:
            out = os.path.join(td, 'dash.bin')
            with patch.object(bf, '_probe_range_size', return_value=(567, 0)) as probe, \
                 patch.object(bf.requests, 'get') as get:
                ok = bf._download_url_to_file('https://cdn.example/a.m4s', out,
                                              {'User-Agent': 'UA'}, time.monotonic() + 20,
                                              total_size=0, allow_range_probe=True)
        self.assertFalse(ok)
        probe.assert_called_once()
        get.assert_not_called()

    def test_download_first_candidate_caps_single_attempt_and_enables_dash_probe(self):
        seen = []

        def fake_download(url, out_path, headers, deadline, total_size=0, **kwargs):
            seen.append((url, deadline - time.monotonic(), kwargs.get('allow_range_probe')))
            return url.endswith('/fast.m4s')

        with tempfile.TemporaryDirectory() as td, \
             patch.object(bf, '_download_url_to_file', side_effect=fake_download):
            res = bf._download_first_candidate(
                ['https://cdn.example/slow.m4s', 'https://cdn.example/fast.m4s'],
                td, 'dash', {'User-Agent': 'UA'}, time.monotonic() + 25.0,
            )
        self.assertIsNotNone(res)
        self.assertEqual(len(seen), 2)
        # 首个候选受单次上限约束（<= 15s），不会把整段 25s 一次吃光
        self.assertLessEqual(seen[0][1], 15.5)
        self.assertTrue(seen[0][2])
        # 末位候选拿到剩余全部时间
        self.assertGreater(seen[1][1], 20.0)
        self.assertTrue(seen[1][2])


if __name__ == '__main__':
    unittest.main(verbosity=2)
