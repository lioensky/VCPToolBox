#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
BilibiliFetch 短链通用解析单元测试（纯 stdlib unittest，零新增依赖，零真实网络）。

被测对象：BilibiliFetch.resolve_short_url()（v2.4.4 起由「写死 b23.tv 单域名白名单」
重写为「按重定向落点判定」的通用短链解析），以及三个可测辅助函数：
    extract_short_url_candidate() / _is_bilibili_family_host() / _has_direct_video_id()

覆盖点：
1. 旧版 b23 家族短链解析（含无协议头自动补 https）
2. 新版 bili2233 家族短链解析
3. 落点形态兼容：追踪参数收敛、?bvid= 查询形态、?p=N 分P、落点无 BV 时原样返回
4. 零网络直返：裸 BV / 含 BV 长链 / av 号 / 含 av 长链一律不调用 requests.get
5. 文案夹带 + 尾部标点裁剪：传给 requests.get 的必须是干净短链
6. 安全闸门：非 B 站域名（含伪造域名、内网地址）一律原样返回、不发请求
7. 异常兜底：Timeout / ConnectionError / 任意异常 → 返回原始输入、不抛出
8. 空输入 / None 输入不崩
9. 请求契约：allow_redirects=True / timeout=10 / stream=True / 带 UA 头

所有 requests.get 调用点都用 unittest.mock.patch.object(bf.requests, 'get', ...) 打桩；
「不应发请求」的用例用 side_effect=AssertionError 硬性证明零网络。
运行：
    python3 -m unittest tests.test_short_url -v
    python3 -m unittest discover -s tests -t . -v
"""
import os
import re
import sys
import unittest
from unittest.mock import patch

import requests

_HERE = os.path.dirname(os.path.abspath(__file__))
_PLUGIN_DIR = os.path.dirname(_HERE)
if _PLUGIN_DIR not in sys.path:
    sys.path.insert(0, _PLUGIN_DIR)
import BilibiliFetch as bf  # noqa: E402

# 夹具常量：与真实线上短链形态一致
SHORT_B23 = 'https://b23.tv/geT0qY3'
SHORT_B23_BARE = 'b23.tv/geT0qY3'
SHORT_BILI2233 = 'https://bili2233.cn/jJwa2wE'
BV_OLD = 'BV1YFk9zcEZ7'
BV_NEW = 'BV1J5yAziEPh'
LANDING_OLD = f'https://www.bilibili.com/video/{BV_OLD}'
LANDING_NEW = f'https://www.bilibili.com/video/{BV_NEW}'
CANONICAL_OLD = f'https://www.bilibili.com/video/{BV_OLD}'
CANONICAL_NEW = f'https://www.bilibili.com/video/{BV_NEW}'

_CJK_RE = re.compile(r'[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]')


class FakeResponse:
    """最小假响应：支持上下文管理器协议并暴露重定向落点 .url。"""

    def __init__(self, url):
        self.url = url
        self.entered = False
        self.exited = False

    def __enter__(self):
        self.entered = True
        return self

    def __exit__(self, exc_type, exc, tb):
        self.exited = True
        return False

    def close(self):
        self.exited = True


def _fake_get_factory(landing_url, sink=None):
    """构造 requests.get 替身：记录调用参数并返回指向 landing_url 的假响应。"""
    def fake_get(*args, **kwargs):
        if sink is not None:
            sink.append((args, kwargs))
        return FakeResponse(landing_url)
    return fake_get


def _raise_factory(exc):
    """构造 requests.get 替身：每次调用都抛指定异常。"""
    def fake_get(*args, **kwargs):
        raise exc
    return fake_get


class ShortUrlTestBase(unittest.TestCase):
    """公共断言工具。"""

    def assert_no_network(self, raw_input, expected=None):
        """断言调用期间绝不发起 requests.get，且返回原值。"""
        with patch.object(bf.requests, 'get', side_effect=AssertionError(
                f'不应发起网络请求，输入={raw_input!r}')) as mock_get:
            result = bf.resolve_short_url(raw_input)
        self.assertEqual(mock_get.call_count, 0, f'输入 {raw_input!r} 不应调用 requests.get')
        self.assertEqual(result, raw_input if expected is None else expected)
        return result

    def assert_resolved(self, raw_input, landing_url, expected,
                        expected_request_url, expect_calls=1):
        """断言一次打桩解析的结果、调用次数与传给 requests.get 的 URL。"""
        sink = []
        with patch.object(bf.requests, 'get',
                          side_effect=_fake_get_factory(landing_url, sink)) as mock_get:
            result = bf.resolve_short_url(raw_input)
        self.assertEqual(result, expected)
        self.assertEqual(mock_get.call_count, expect_calls,
                         f'requests.get 应被调用 {expect_calls} 次，实际 {mock_get.call_count} 次')
        self.assertEqual(len(sink), expect_calls)
        self.assertEqual(mock_get.call_args[0][0], expected_request_url)
        return result


class TestLegacyB23Family(ShortUrlTestBase):
    """1. 旧版 b23 家族短链。"""

    def test_b23_with_scheme(self):
        self.assert_resolved(SHORT_B23, LANDING_OLD, CANONICAL_OLD, SHORT_B23)

    def test_b23_without_scheme_gets_https_prefixed(self):
        # 无协议头时实际请求 URL 必须补全为 https://b23.tv/geT0qY3
        self.assert_resolved(SHORT_B23_BARE, LANDING_OLD, CANONICAL_OLD,
                             'https://b23.tv/geT0qY3')

    def test_other_b23_family_hosts_are_supported(self):
        # 通用解析不再写死单域名：b23.ws / bili22.cn / bili33.cn 同属家族
        for host_url in ('https://b23.ws/geT0qY3', 'https://bili22.cn/geT0qY3',
                         'https://bili33.cn/geT0qY3'):
            with self.subTest(url=host_url):
                self.assert_resolved(host_url, LANDING_OLD, CANONICAL_OLD, host_url)

    def test_request_contract_headers_and_flags(self):
        sink = []
        with patch.object(bf.requests, 'get',
                          side_effect=_fake_get_factory(LANDING_OLD, sink)) as mock_get:
            bf.resolve_short_url(SHORT_B23)
        self.assertEqual(mock_get.call_count, 1)
        _args, kwargs = sink[0]
        self.assertTrue(kwargs.get('allow_redirects'), '必须跟随重定向')
        self.assertEqual(kwargs.get('timeout'), 10)
        self.assertTrue(kwargs.get('stream'), '必须以 stream=True 配合上下文管理器')
        self.assertIn('User-Agent', kwargs.get('headers', {}))

    def test_fake_response_context_manager_is_used(self):
        # 实现必须以 with ... as resp 使用响应，保证连接被关闭
        resp = FakeResponse(LANDING_OLD)
        with patch.object(bf.requests, 'get', return_value=resp):
            bf.resolve_short_url(SHORT_B23)
        self.assertTrue(resp.entered, '响应必须被上下文管理器进入')
        self.assertTrue(resp.exited, '响应必须被上下文管理器退出（连接关闭）')


class TestBili2233Family(ShortUrlTestBase):
    """2. 新版 bili2233 家族短链。"""

    def test_bili2233_with_scheme(self):
        self.assert_resolved(SHORT_BILI2233, LANDING_NEW, CANONICAL_NEW, SHORT_BILI2233)

    def test_bili2233_calls_get_exactly_once(self):
        with patch.object(bf.requests, 'get',
                          side_effect=_fake_get_factory(LANDING_NEW)) as mock_get:
            result = bf.resolve_short_url(SHORT_BILI2233)
        self.assertEqual(mock_get.call_count, 1, '只允许一次重定向探测请求')
        self.assertEqual(result, CANONICAL_NEW)


class TestLandingShapeCompatibility(ShortUrlTestBase):
    """3. 落点 URL 形态兼容。"""

    def test_landing_with_tracking_params_is_normalized(self):
        landing = f'{LANDING_NEW}?spm_id_from=333.999&vd_source=abc'
        self.assert_resolved(SHORT_BILI2233, landing, CANONICAL_NEW, SHORT_BILI2233)

    def test_landing_with_bvid_query_form(self):
        landing = f'https://www.bilibili.com/video?bvid={BV_NEW}&spm_id_from=333.999'
        self.assert_resolved(SHORT_BILI2233, landing, CANONICAL_NEW, SHORT_BILI2233)

    def test_landing_with_page_param_kept(self):
        landing = f'{LANDING_NEW}?p=3'
        self.assert_resolved(SHORT_B23, landing,
                             f'https://www.bilibili.com/video/{BV_NEW}?p=3', SHORT_B23)

    def test_landing_with_page_one_drops_param(self):
        # p=1 是默认分P，规范短链不应带 ?p=1
        landing = f'{LANDING_NEW}?p=1&vd_source=abc'
        self.assert_resolved(SHORT_B23, landing, CANONICAL_NEW, SHORT_B23)

    def test_landing_without_bv_returns_landing_as_is(self):
        landing = 'https://www.bilibili.com/'
        self.assert_resolved(SHORT_B23, landing, landing, SHORT_B23)

    def test_landing_other_bilibili_page_without_bv_returns_landing(self):
        landing = 'https://space.bilibili.com/123456'
        self.assert_resolved(SHORT_B23, landing, landing, SHORT_B23)


class TestZeroNetworkDirectIds(ShortUrlTestBase):
    """4. 已含 BV / av 的输入零网络直返。"""

    def test_bare_bv(self):
        self.assert_no_network(BV_NEW)

    def test_bv_long_url_with_page(self):
        self.assert_no_network(f'{CANONICAL_NEW}?p=2')

    def test_bare_av(self):
        self.assert_no_network('av170001')

    def test_av_long_url(self):
        self.assert_no_network('https://www.bilibili.com/video/av170001')

    def test_bare_numeric_aid(self):
        self.assert_no_network('170001')

    def test_bv_url_with_tracking_params(self):
        self.assert_no_network(f'{LANDING_NEW}?spm_id_from=333.999&vd_source=abc')

    def test_lowercase_bv_long_url(self):
        self.assert_no_network(f'https://www.bilibili.com/video/{BV_NEW.lower()}')


class TestTextEmbeddedCandidate(ShortUrlTestBase):
    """5. 文案夹带 + 尾部标点裁剪。"""

    def _assert_clean_request_url(self, request_url):
        self.assertIsNone(_CJK_RE.search(request_url),
                          f'传给 requests.get 的 URL 不得含中文/全角标点：{request_url!r}')
        self.assertFalse(request_url.endswith((')', '）', ',', '，', '.', '。', ';', '；')),
                         f'传给 requests.get 的 URL 不得带尾随标点：{request_url!r}')
        self.assertTrue(request_url.startswith('https://'), request_url)

    def test_chinese_prefix_and_fullwidth_paren_suffix(self):
        text = f'看这个短链 {SHORT_B23}）真的不错'
        sink = []
        with patch.object(bf.requests, 'get',
                          side_effect=_fake_get_factory(LANDING_OLD, sink)) as mock_get:
            result = bf.resolve_short_url(text)
        self.assertEqual(result, CANONICAL_OLD)
        self.assertEqual(mock_get.call_count, 1)
        self.assertEqual(mock_get.call_args[0][0], SHORT_B23)
        self._assert_clean_request_url(mock_get.call_args[0][0])

    def test_bili2233_without_scheme_inside_text(self):
        text = '分享：bili2233.cn/jJwa2wE，快看'
        with patch.object(bf.requests, 'get',
                          side_effect=_fake_get_factory(LANDING_NEW)) as mock_get:
            result = bf.resolve_short_url(text)
        self.assertEqual(result, CANONICAL_NEW)
        self.assertEqual(mock_get.call_count, 1)
        self.assertEqual(mock_get.call_args[0][0], SHORT_BILI2233)
        self._assert_clean_request_url(mock_get.call_args[0][0])

    def test_trailing_paren_and_comma_then_more_text(self):
        text = f'{SHORT_B23}), 还有后续'
        with patch.object(bf.requests, 'get',
                          side_effect=_fake_get_factory(LANDING_OLD)) as mock_get:
            result = bf.resolve_short_url(text)
        self.assertEqual(result, CANONICAL_OLD)
        self.assertEqual(mock_get.call_count, 1)
        self.assertEqual(mock_get.call_args[0][0], SHORT_B23)
        self._assert_clean_request_url(mock_get.call_args[0][0])

    def test_candidate_extraction_helper(self):
        cases = {
            f'看这个短链 {SHORT_B23}）真的不错': SHORT_B23,
            '分享：bili2233.cn/jJwa2wE，快看': 'bili2233.cn/jJwa2wE',
            f'{SHORT_B23}), 还有后续': SHORT_B23,
            f'【{SHORT_BILI2233}】': SHORT_BILI2233,
            '没有链接的一段话': None,
            '': None,
        }
        for text, expected in cases.items():
            with self.subTest(text=text):
                self.assertEqual(bf.extract_short_url_candidate(text), expected)


class TestSecurityGate(ShortUrlTestBase):
    """6. 安全闸门：非 B 站生态域名一律不发请求。"""

    def test_plain_third_party_url(self):
        self.assert_no_network('https://example.com/watch?v=123')

    def test_fake_b23_subdomain_suffix(self):
        self.assert_no_network('https://b23.tv.evil.com/x')

    def test_lookalike_domain(self):
        self.assert_no_network('https://notbilibili.com/x')

    def test_loopback_address(self):
        self.assert_no_network('http://127.0.0.1:8080/b23')

    def test_metadata_ip_address(self):
        self.assert_no_network('http://169.254.169.254/latest/meta-data/b23')

    def test_third_party_url_embedded_in_text(self):
        self.assert_no_network('看看这个 https://example.com/watch?v=123 吧')

    def test_host_family_helper(self):
        positive = ('b23.tv', 'b23.ws', 'bili2233.cn', 'bili22.cn', 'bili33.cn',
                    'www.bilibili.com', 'space.bilibili.com', 'B23.TV.', 'm.bili2233.cn')
        negative = ('b23.tv.evil.com', 'notbilibili.com', 'evil-b23.tv', 'example.com',
                    '127.0.0.1', '', '   ', 'b23', 'bilibili', 'evilbilibili.com.cn.evil.net')
        for host in positive:
            with self.subTest(host=host):
                self.assertTrue(bf._is_bilibili_family_host(host))
        for host in negative:
            with self.subTest(host=host):
                self.assertFalse(bf._is_bilibili_family_host(host))

    def test_direct_video_id_helper(self):
        for text in (BV_NEW, BV_OLD.lower(), f'{CANONICAL_NEW}?p=2', 'av170001',
                     'https://www.bilibili.com/video/av170001', '170001'):
            with self.subTest(text=text):
                self.assertTrue(bf._has_direct_video_id(text))
        for text in (SHORT_B23, SHORT_BILI2233, 'https://example.com/watch?v=123',
                     '随便一段话', 'bvid=BV1J5yAziEPh'):
            with self.subTest(text=text):
                self.assertFalse(bf._has_direct_video_id(text))


class TestExceptionFallback(ShortUrlTestBase):
    """7. 请求异常兜底：返回原始输入，不抛异常。"""

    def _assert_fallback(self, exc, raw_input=SHORT_B23):
        with patch.object(bf.requests, 'get', side_effect=_raise_factory(exc)) as mock_get:
            try:
                result = bf.resolve_short_url(raw_input)
            except BaseException as err:  # noqa: BLE001 - 兜底不允许任何异常逃逸
                self.fail(f'{type(exc).__name__} 不应向上抛出，却抛出 {type(err).__name__}: {err}')
        self.assertEqual(result, raw_input, '异常时必须返回原始输入')
        self.assertEqual(mock_get.call_count, 1)

    def test_timeout(self):
        self._assert_fallback(requests.exceptions.Timeout('read timeout'))

    def test_connection_error(self):
        self._assert_fallback(requests.exceptions.ConnectionError('dns failure'))

    def test_generic_runtime_error(self):
        self._assert_fallback(RuntimeError('unexpected boom'))

    def test_bili2233_timeout_returns_raw_text(self):
        text = f'看这个短链 {SHORT_BILI2233}）真的不错'
        with patch.object(bf.requests, 'get',
                          side_effect=_raise_factory(requests.exceptions.Timeout('t'))) as mock_get:
            result = bf.resolve_short_url(text)
        self.assertEqual(result, text)
        self.assertEqual(mock_get.call_count, 1)


class TestDegenerateInput(ShortUrlTestBase):
    """8. 空输入 / None / 无链接文本不崩。"""

    def test_empty_string(self):
        self.assert_no_network('')

    def test_none_input(self):
        self.assert_no_network(None)

    def test_whitespace_only(self):
        self.assert_no_network('   ')

    def test_text_without_any_url(self):
        self.assert_no_network('随便一段话，没有任何链接')

    def test_non_url_garbage(self):
        self.assert_no_network('b23')

    def test_empty_returns_input_value_not_stringified(self):
        # None 必须原样返回 None，而不是 'None'
        with patch.object(bf.requests, 'get',
                          side_effect=AssertionError('不应发起网络请求')) as mock_get:
            self.assertIsNone(bf.resolve_short_url(None))
        self.assertEqual(mock_get.call_count, 0)


if __name__ == '__main__':
    unittest.main(verbosity=2)
