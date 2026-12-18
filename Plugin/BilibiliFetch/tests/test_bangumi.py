import unittest
from unittest.mock import Mock, patch

import requests

if __package__:
    from .test_short_url import FakeResponse, SHORT_B23, bf
else:
    from test_short_url import FakeResponse, SHORT_B23, bf


EP_URL = 'https://www.bilibili.com/bangumi/play/ep29262'
BV = 'BV1yM4y1A7p6'
CANONICAL = f'{bf.BILIBILI_VIDEO_BASE_URL}{BV}/'


def response_for(result, code=0):
    return Mock(**{'json.return_value': {'code': code, 'result': result}})


class TestBangumi(unittest.TestCase):
    def test_exact_episode_from_season_or_section(self):
        distractor = {'id': 29261, 'bvid': 'BV1J5yAziEPh'}
        target = {'id': 29262, 'bvid': BV}
        for result in ({'episodes': [distractor, target]},
                       {'episodes': [distractor], 'section': [{'episodes': [target]}]}):
            with self.subTest(result=result), patch.object(bf.requests, 'get', return_value=response_for(result)) as get:
                url = EP_URL + '?p=3&bvid=BV1J5yAziEPh'
                self.assertEqual(bf.resolve_short_url(url), url)
                get.assert_not_called()
                self.assertEqual(bf.resolve_video_input(url), (CANONICAL, 1))
                get.assert_called_once_with(bf.BANGUMI_SEASON_API_URL, params={'ep_id': '29262'},
                                            headers={'User-Agent': 'Mozilla/5.0'}, timeout=10,
                                            allow_redirects=False)

    def test_direct_and_short_link_reach_existing_video_pipeline(self):
        # 只跑到普通视频元数据入口，不取音视频；跟踪参数不能抢走番剧目标。
        landing = EP_URL + '?target=cheese/play/ep279605&bvid=BV1J5yAziEPh'
        for url in (landing, SHORT_B23):
            api = response_for({'episodes': [{'id': '29262', 'bvid': BV}]})
            responses = [api] if url == landing else [FakeResponse(landing), api]
            with (self.subTest(url=url),
                  patch.object(bf.requests, 'get', side_effect=responses) as get,
                  patch.object(bf, 'build_bilibili_cookie', return_value=''),
                  patch.object(bf, 'fetch_video_info', side_effect=bf.VideoInfoError('pipeline reached')) as fetch):
                with self.assertRaisesRegex(bf.VideoInfoError, 'pipeline reached'):
                    bf.handle_single_request({'url': url})
                self.assertEqual([call.args[0] for call in get.call_args_list],
                                 ([SHORT_B23] if url == SHORT_B23 else []) + [bf.BANGUMI_SEASON_API_URL])
                self.assertEqual(fetch.call_args.args[:2], (BV, 1))

    def test_errors_never_pick_another_episode(self):
        cases = (
            (response_for({'episodes': [{'id': 29261, 'bvid': BV}]}), '未找到可用的 BV'),
            (response_for({'episodes': [{'id': 29262, 'bvid': 'invalid'}]}), '未找到可用的 BV'),
            (response_for(None, -404), 'API 错误码: -404'),
            (Mock(**{'json.side_effect': ValueError('bad JSON')}), '查询番剧 ep29262 失败'),
            (Mock(**{'raise_for_status.side_effect': requests.Timeout()}), '查询番剧 ep29262 失败'),
        )
        for response, message in cases:
            with self.subTest(message=message), patch.object(bf.requests, 'get', return_value=response):
                with self.assertRaisesRegex(bf.VideoInfoError, message):
                    bf.resolve_video_input(EP_URL)

    def test_only_official_episode_paths(self):
        self.assertEqual(bf.extract_bangumi_ep('m.bilibili.com/bangumi/play/ep29262/'), '29262')
        for url in ('ep29262', 'https://www.bilibili.com/bangumi/play/ss29262',
                    'https://bilibili.com.example.org/bangumi/play/ep29262',
                    'https://example.org/?url=' + EP_URL, EP_URL + 'extra'):
            with self.subTest(url=url):
                self.assertIsNone(bf.extract_bangumi_ep(url))
        with patch.object(bf, 'process_cheese_enhanced') as cheese:
            bf.handle_single_request({'url': 'ep29262'})
            self.assertEqual(cheese.call_args.args, ('episode', '29262'))
