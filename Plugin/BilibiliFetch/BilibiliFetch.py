#!/usr/bin/env python3
# -*- coding: utf-8 -*-

import sys
import json
import os
import time
# --- Bilibili 域定向直连与代理友好协调 ---
# 国内用户挂全局/系统代理（如 Clash 7890 端口）常导致 B站 API 误走海外节点触发 412 风控。
# 通过规范注入 NO_PROXY，让发往 B站 域名的请求在代理环境下优先直连，同时保留海内外用户的自定义代理规则。
bili_target_domains = ("bilibili.com", "bilivideo.com", "hdslb.com", "bvc.bilivideo.com")
current_no_proxy = os.environ.get('NO_PROXY', os.environ.get('no_proxy', ''))
if '*' not in current_no_proxy:
    needed_domains = [d for d in bili_target_domains if d not in current_no_proxy]
    if needed_domains:
        new_no_proxy = f"{current_no_proxy},{','.join(needed_domains)}".strip(',')
        os.environ['NO_PROXY'] = new_no_proxy
        os.environ['no_proxy'] = new_no_proxy
# ----------------------------------------------------
import requests
import asyncio
from contextvars import ContextVar
import logging
import re
import math
import random
import unicodedata
from collections import defaultdict, deque
# Removed FastMCP import
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from PIL import Image
import io
from functools import reduce
from hashlib import md5
import urllib.parse
import subprocess
import shutil
import tempfile
# --- Logging Setup ---
# Log to stderr to avoid interfering with stdout communication
# Use a custom handler to ensure UTF-8 output even on Windows
def get_ffmpeg_path():
    """查找 ffmpeg：项目内置 → 系统 PATH"""
    script_dir = os.path.dirname(os.path.abspath(__file__))
    # BilibiliFetch.py 在 Plugin/BilibiliFetch/ 下，往上3层到项目根
    project_root = os.path.join(script_dir, '..', '..', '..')
    ext = '.exe' if os.name == 'nt' else ''
    candidates = [
        os.path.join(project_root, 'VCPChat', 'bin', f'ffmpeg{ext}'),
        os.path.join(project_root, 'VCPToolBox', 'bin', f'ffmpeg{ext}'),
    ]
    for path in candidates:
        if os.path.isfile(path):
            return os.path.abspath(path)
    return 'ffmpeg'

class UTF8StreamHandler(logging.StreamHandler):
    def emit(self, record):
        try:
            msg = self.format(record)
            stream = self.stream
            if hasattr(stream, 'buffer'):
                stream.buffer.write((msg + self.terminator).encode('utf-8'))
                stream.buffer.flush()
            else:
                stream.write(msg + self.terminator)
                self.flush()
        except Exception:
            self.handleError(record)

handler = UTF8StreamHandler(sys.stderr)
handler.setFormatter(logging.Formatter('%(asctime)s - %(levelname)s - %(message)s'))
logging.getLogger().addHandler(handler)
logging.getLogger().setLevel(logging.INFO)

# --- Constants ---
BILIBILI_VIDEO_BASE_URL = "https://www.bilibili.com/video/"
PAGELIST_API_URL = "https://api.bilibili.com/x/player/pagelist"
PLAYER_WBI_API_URL = "https://api.bilibili.com/x/player/wbi/v2"
SEARCH_WBI_API_URL = "https://api.bilibili.com/x/web-interface/wbi/search/type"
SPACE_ARC_WBI_API_URL = "https://api.bilibili.com/x/space/wbi/arc/search"
NAV_API_URL = "https://api.bilibili.com/x/web-interface/nav"
PBP_API_URL = "https://bvc.bilivideo.com/pbp/data"
VIEW_API_URL = "https://api.bilibili.com/x/web-interface/view"
BANGUMI_SEASON_API_URL = "https://api.bilibili.com/pgc/view/web/season"
SUMMARY_API_URL = "https://api.bilibili.com/x/web-interface/view/conclusion/get"
# --- B 站课堂（cheese / pugv）---
CHEESE_SEASON_API_URL = "https://api.bilibili.com/pugv/view/web/season"
CHEESE_PLAYURL_API_URL = "https://api.bilibili.com/pugv/player/web/playurl"
CHEESE_PLAY_BASE_URL = "https://www.bilibili.com/cheese/play/"

# --- WBI Signing Logic ---

mixinKeyEncTab = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
    61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
    36, 20, 34, 44, 52
]

def getMixinKey(orig: str):
    """对 imgKey 和 subKey 进行字符顺序打乱编码"""
    return reduce(lambda s, i: s + orig[i], mixinKeyEncTab, '')[:32]

def encWbi(params: dict, img_key: str, sub_key: str):
    """为请求参数进行 wbi 签名"""
    mixin_key = getMixinKey(img_key + sub_key)
    curr_time = round(time.time())
    params['wts'] = curr_time                                   # 添加 wts 字段
    params = dict(sorted(params.items()))                       # 按照 key 重排参数
    # 过滤 value 中的 "!'()*" 字符
    params = {
        k : ''.join(filter(lambda chr: chr not in "!'()*", str(v)))
        for k, v
        in params.items()
    }
    query = urllib.parse.urlencode(params)                      # 序列化参数
    wbi_sign = md5((query + mixin_key).encode()).hexdigest()    # 计算 w_rid
    params['w_rid'] = wbi_sign
    return params

def getWbiKeys(headers: dict) -> tuple[str, str]:
    """获取最新的 img_key 和 sub_key"""
    try:
        resp = requests.get(NAV_API_URL, headers=headers, timeout=10)
        resp.raise_for_status()
        json_content = resp.json()
        wbi_img = json_content.get('data', {}).get('wbi_img', {})
        img_url = wbi_img.get('img_url')
        sub_url = wbi_img.get('sub_url')
        if not img_url or not sub_url:
            logging.error("Failed to get WBI keys from nav API.")
            return "", ""
        img_key = img_url.rsplit('/', 1)[1].split('.')[0]
        sub_key = sub_url.rsplit('/', 1)[1].split('.')[0]
        return img_key, sub_key
    except Exception as e:
        logging.error(f"Error getting WBI keys: {e}")
        return "", ""

# --- Cookie Management ---

def _parse_env_value(raw: str) -> str:
    val = raw.strip()
    if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
        val = val[1:-1]
    return val.strip()

def read_config_value(key: str, default: str = '', global_fallback: bool = True) -> str:
    """从 config.env 文件读取指定键的值。支持热重载，并可选回退至全局 config.env。"""
    try:
        script_dir = os.path.dirname(os.path.abspath(__file__))
        # 1. 优先尝试读取插件目录下的 config.env（空值/空引号不屏蔽全局回退）
        config_path = os.path.join(script_dir, 'config.env')
        if os.path.exists(config_path):
            with open(config_path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith('#') or not line:
                        continue
                    if line.startswith(f"{key}="):
                        val = _parse_env_value(line[len(key)+1:])
                        if val:
                            return val
                        break
        
        # 2. 回退尝试读取 VCP 根目录下的 config.env
        if global_fallback:
            global_path = os.path.abspath(os.path.join(script_dir, '..', '..', 'config.env'))
            if os.path.exists(global_path):
                with open(global_path, "r", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if line.startswith('#') or not line:
                            continue
                        if line.startswith(f"{key}="):
                            val = _parse_env_value(line[len(key)+1:])
                            if val:
                                return val
                            break
    except Exception as e:
        logging.warning(f"Failed to read {key} from config.env: {e}")
    return default

def get_config_priority(key: str, env_keys: list = None, default: str = '') -> str:
    """
    按照优先级获取配置项的值：
    1. 插件目录下的本地 config.env 文件（最高优先级）
    2. 系统环境变量（os.environ）
    3. 全局 VCP 根目录下的 config.env 文件（回退）
    4. 默认值
    """
    # 1. 尝试读取本地插件目录内的 config.env (关闭全局回退)
    local_val = read_config_value(key, default='', global_fallback=False)
    if local_val:
        return local_val
    if env_keys:
        for env_key in env_keys:
            local_val = read_config_value(env_key, default='', global_fallback=False)
            if local_val:
                return local_val

    # 2. 尝试读取系统环境变量
    if env_keys:
        for env_key in env_keys:
            env_val = os.environ.get(env_key)
            if env_val:
                return env_val
    else:
        env_val = os.environ.get(key)
        if env_val:
            return env_val

    # 3. 尝试读取全局根目录的 config.env (开启全局回退)
    global_val = read_config_value(key, default='', global_fallback=True)
    if global_val:
        return global_val
    if env_keys:
        for env_key in env_keys:
            global_val = read_config_value(env_key, default='', global_fallback=True)
            if global_val:
                return global_val

    return default

class BilibiliCookieManager:
    """
    内联凭据管理器：协调浏览器热扩展缓存、局部 config.env 与全局回退。
    实现原子读取、重试保护与 SESSDATA 优先动态合并。
    """
    def __init__(self):
        self.script_dir = os.path.dirname(os.path.abspath(__file__))
        self.cache_file = os.path.join(self.script_dir, '.cookies_cache')

    def get_fresh_cookie(self) -> str:
        """从本地隐藏缓存文件或 config.env 中构建最新的 Cookie 字符串。"""
        sessdata_from_cache = ""
        other_cookie = ""

        if os.path.exists(self.cache_file):
            for attempt in range(3):
                try:
                    with open(self.cache_file, "r", encoding="utf-8") as f:
                        cache_data = json.load(f)
                        sessdata_from_cache = cache_data.get("SESSDATA", "").strip()
                        other_cookie = cache_data.get("BILIBILI_COOKIE", "").strip()
                    break  # 读取成功
                except Exception as e:
                    if attempt < 2:
                        time.sleep(0.05)  # 避让可能的写锁冲突
                        continue
                    cache_size = os.path.getsize(self.cache_file) if os.path.exists(self.cache_file) else -1
                    logging.warning(
                        f"Failed to read .cookies_cache after 3 attempts (size={cache_size}B). "
                        f"Falling back to config.env. Error: {e}"
                    )

        # 若无缓存或缓存不全，多级回退到 config.env (优先局部，回退全局)
        if not other_cookie:
            other_cookie = get_config_priority('BILIBILI_COOKIE').strip().strip('"')

        cookie_dict = {}
        if other_cookie:
            for part in other_cookie.split(';'):
                part = part.strip()
                if '=' in part:
                    k, v = part.split('=', 1)
                    cookie_dict[k.strip()] = v.strip()

        # 浏览器扩展更新的 SESSDATA 具备最高优先级覆盖权
        if sessdata_from_cache:
            cookie_dict['SESSDATA'] = sessdata_from_cache

        return "; ".join(f"{k}={v}" for k, v in cookie_dict.items())


def build_bilibili_cookie() -> str:
    """
    构建完整的 B站 Cookie 字符串。
    自闭环调度内联 BilibiliCookieManager，实现无外部依赖的热加载。
    """
    try:
        manager = BilibiliCookieManager()
        full_cookie = manager.get_fresh_cookie()
        if "SESSDATA" in full_cookie:
            logging.info("Cookie contains SESSDATA. Login-required APIs (AI subtitles) should work.")
        else:
            logging.warning("Cookie does NOT contain SESSDATA. Login-required APIs (AI subtitles) will fail with -101. "
                            "Please ensure SESSDATA is included in BILIBILI_COOKIE.")
        return full_cookie
    except Exception as e:
        logging.warning(f"Error building cookie via manager, falling back to static config: {e}")
        other_cookie = get_config_priority('BILIBILI_COOKIE').strip().strip('"')
        cookie_dict = {}
        if other_cookie:
            for part in other_cookie.split(';'):
                part = part.strip()
                if '=' in part:
                    k, v = part.split('=', 1)
                    cookie_dict[k.strip()] = v.strip()
        return "; ".join(f"{k}={v}" for k, v in cookie_dict.items())

# --- Helper Functions ---


def extract_bvid_and_page(video_input: str) -> 'tuple[str | None, int]':
    """Extracts BV ID and page number from URL or direct input."""
    bvid = None
    page = 1
    match = re.search(r'bilibili\.com/video/(BV[a-zA-Z0-9]+)', video_input, re.IGNORECASE)
    if match:
        bvid = match.group(1)
        page_match = re.search(r'[?&]p=(\d+)', video_input)
        if page_match:
            page = int(page_match.group(1))
    else:
        match = re.match(r'^(BV[a-zA-Z0-9]+)$', video_input, re.IGNORECASE)
        if match:
            bvid = match.group(1)
    return bvid, page


def extract_bangumi_ep(text: str) -> str | None:
    """只认官方番剧播放页；裸 ep 仍保留给课堂。"""
    url = str(text or '').strip()
    if not re.match(r'^https?://', url, re.IGNORECASE):
        url = 'https://' + url
    try:
        parsed = urllib.parse.urlsplit(url)
        if (parsed.scheme not in ('http', 'https') or parsed.netloc.lower() not in
                ('bilibili.com', 'www.bilibili.com', 'm.bilibili.com')):
            return None
    except ValueError:
        return None
    match = re.fullmatch(r'/bangumi/play/ep([0-9]+)/?', parsed.path)
    return match.group(1) if match else None


def resolve_bangumi_episode(ep_id: str) -> dict:
    """从公开番剧元数据取目标集的 BV、CID 和时长，不携带登录凭据。"""
    try:
        response = requests.get(
            BANGUMI_SEASON_API_URL, params={'ep_id': ep_id},
            headers={'User-Agent': 'Mozilla/5.0'}, timeout=10, allow_redirects=False,
        )
        response.raise_for_status()
        data = response.json()
    except (requests.RequestException, ValueError) as exc:
        raise VideoInfoError(f'查询番剧 ep{ep_id} 失败：{type(exc).__name__}') from exc

    if not isinstance(data, dict):
        raise VideoInfoError(f'查询番剧 ep{ep_id} 时，B站返回了无效响应')
    if data.get('code') != 0:
        raise VideoInfoError(f'B站无法查询番剧 ep{ep_id}（API 错误码: {data.get("code")}）')
    season = data.get('result')
    if isinstance(season, dict):
        groups = [season]
        sections = season.get('section')
        if isinstance(sections, list):
            groups.extend(section for section in sections if isinstance(section, dict))
        for group in groups:
            episodes = group.get('episodes')
            if not isinstance(episodes, list):
                continue
            for episode in episodes:
                if not isinstance(episode, dict) or str(episode.get('id')) != ep_id:
                    continue
                bvid = episode.get('bvid')
                if isinstance(bvid, str) and re.fullmatch(r'BV[0-9A-Za-z]{10}', bvid):
                    if valid_video_id(episode.get('cid')):
                        return episode
                    raise VideoInfoError(f'番剧 ep{ep_id} 缺少有效 CID，无法定位单集')
    raise VideoInfoError(f'番剧 ep{ep_id} 未找到可用的 BV 号')


def resolve_video_input(video_input: str, headers: dict | None = None) -> tuple[str, int]:
    """Normalize ordinary BV and av inputs to a BV URL and page."""
    bvid, page = extract_bvid_and_page(video_input)
    if bvid:
        suffix = f"?p={page}" if page > 1 else ""
        return f"{BILIBILI_VIDEO_BASE_URL}{bvid}/{suffix}", page

    aid_match = re.search(r'(?:^|[/=])av(\d+)(?=$|[/?&#])', video_input, re.IGNORECASE)
    if not aid_match and re.fullmatch(r'\d+', video_input.strip()):
        aid_match = re.fullmatch(r'(\d+)', video_input.strip())
    if not aid_match:
        raise ValueError(f"无法从输入提取有效的 B站 视频/链接（BV号或av号）: {video_input}")

    aid = aid_match.group(1)
    page_match = re.search(r'[?&]p=(\d+)', video_input)
    page = int(page_match.group(1)) if page_match else 1
    request_headers = headers or {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                      '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://www.bilibili.com/',
        'Accept': 'application/json, text/plain, */*',
    }
    try:
        response = requests.get(VIEW_API_URL, params={'aid': aid}, headers=request_headers, timeout=10)
        response.raise_for_status()
        data = response.json()
    except requests.RequestException as exc:
        raise VideoInfoError(f"根据 av{aid} 查询视频信息失败: {exc}") from exc
    except ValueError as exc:
        raise VideoInfoError(f"根据 av{aid} 查询视频信息时，B站返回了无效响应") from exc

    if not isinstance(data, dict):
        raise VideoInfoError(f"根据 av{aid} 查询视频信息时，B站返回了无效响应")
    metadata = data.get('data')
    bvid = metadata.get('bvid') if isinstance(metadata, dict) else None
    if data.get('code') != 0 or not isinstance(bvid, str) or not re.fullmatch(r'BV[0-9a-z]+', bvid, re.IGNORECASE):
        raise VideoInfoError(
            f"B站无法解析 av{aid}（API错误码: {data.get('code')}, "
            f"信息: {data.get('message', '未知错误')}）"
        )
    logging.info(f"Resolved AID {aid} to BVID {bvid}, page: {page}")
    suffix = f"?p={page}" if page > 1 else ""
    return f"{BILIBILI_VIDEO_BASE_URL}{bvid}/{suffix}", page


class VideoInfoError(RuntimeError):
    """Both metadata endpoints failed to provide a usable CID."""


def request_video_api(url: str, bvid: str, headers: dict) -> dict:
    """Retain actionable API failures without exposing cookies or response bodies."""
    try:
        response = requests.get(url, params={'bvid': bvid}, headers=headers, timeout=10)
    except requests.Timeout as exc:
        raise VideoInfoError("请求超时（10秒）") from exc
    except requests.exceptions.ProxyError as exc:
        raise VideoInfoError("代理连接失败，请检查代理服务") from exc
    except requests.exceptions.SSLError as exc:
        raise VideoInfoError("TLS连接失败，请检查证书与网络") from exc
    except requests.ConnectionError as exc:
        raise VideoInfoError("网络连接失败，请检查网络与域名解析") from exc
    except requests.RequestException as exc:
        raise VideoInfoError(f"请求失败（{type(exc).__name__}）") from exc

    if response.status_code != 200:
        hint = "，请求被拒绝或限流，可稍后重试并检查网络出口" if response.status_code in (403, 412, 429) else ""
        raise VideoInfoError(f"HTTP {response.status_code}{hint}")
    try:
        payload = response.json()
    except ValueError as exc:
        content_type = response.headers.get('Content-Type', '未知')
        raise VideoInfoError(f"HTTP 200，响应为无效JSON（Content-Type: {content_type}）") from exc
    if not isinstance(payload, dict):
        raise VideoInfoError("HTTP 200，JSON响应结构异常（预期为对象）")
    if payload.get('code') != 0:
        message = str(payload.get('message', '未知错误')).replace('\r', ' ').replace('\n', ' ')[:160]
        raise VideoInfoError(f"HTTP 200，B站API code={payload.get('code')}，message={message}")
    return payload


def valid_video_id(value) -> str | None:
    text = str(value)
    return text if text.isascii() and text.isdigit() and text.strip('0') else None


def fetch_video_info(bvid: str, page: int, headers: dict, *, expected_cid: str | None = None) -> dict:
    """Load View metadata; for an EP match by CID, never by episode number."""
    def select_by_cid(pages):
        if isinstance(pages, list):
            for index, part in enumerate(pages, 1):
                if isinstance(part, dict) and valid_video_id(part.get('cid')) == expected_cid:
                    return part, int(valid_video_id(part.get('page')) or index)
        raise VideoInfoError(f'分P列表未找到番剧 CID {expected_cid}')

    info = {'aid': None, 'cid': None, 'title': None, 'author': None,
            'duration': None, 'tname': None, 'desc': None, 'pic': None}
    failures = []
    try:
        payload = request_video_api(VIEW_API_URL, bvid, headers)
        data = payload.get('data')
        if not isinstance(data, dict):
            raise VideoInfoError("响应data缺失或结构异常")
        info['aid'] = valid_video_id(data.get('aid'))
        info['title'] = data.get('title')
        owner = data.get('owner')
        info['author'] = owner.get('name') if isinstance(owner, dict) else None
        info['duration'] = data.get('duration')
        info['tname'] = data.get('tname')
        info['desc'] = data.get('desc')
        info['pic'] = data.get('pic')
        pages = data.get('pages')
        if expected_cid:
            selected, info['page'] = select_by_cid(pages)
            info['cid'] = expected_cid
            info['duration'] = selected.get('duration')
        elif isinstance(pages, list) and pages:
            index = page - 1 if 0 < page <= len(pages) else 0
            selected = pages[index]
            if isinstance(selected, dict):
                info['cid'] = valid_video_id(selected.get('cid'))
                if selected.get('duration') is not None or len(pages) > 1:
                    info['duration'] = selected.get('duration')
        else:
            info['cid'] = valid_video_id(data.get('cid')) if page == 1 else None
        if not info['cid']:
            raise VideoInfoError(f"响应缺少有效CID（P{page}）")
        logging.info(f"Found AID: {info['aid']}, CID: {info['cid']} via View API")
        return info
    except VideoInfoError as exc:
        failures.append(f"view: {exc}")
        logging.warning(f"View API failed: {exc}; attempting pagelist for CID")

    try:
        payload = request_video_api(PAGELIST_API_URL, bvid, headers)
        pages = payload.get('data')
        if not isinstance(pages, list) or not pages:
            raise VideoInfoError("响应分P列表为空或结构异常")
        if expected_cid:
            selected, info['page'] = select_by_cid(pages)
        else:
            index = page - 1 if 0 < page <= len(pages) else 0
            selected = pages[index]
        info['cid'] = valid_video_id(selected.get('cid')) if isinstance(selected, dict) else None
        if isinstance(selected, dict):
            if expected_cid or selected.get('duration') is not None or len(pages) > 1:
                info['duration'] = selected.get('duration')
            info['title'] = info.get('title') or selected.get('part')
        if not info['cid']:
            raise VideoInfoError(f"响应缺少有效CID（P{page}）")
        logging.info(f"Found CID via pagelist fallback: {info['cid']} (page {page})")
        return info
    except VideoInfoError as exc:
        failures.append(f"pagelist: {exc}")

    raise VideoInfoError(f"无法获取视频CID（{bvid}，P{page}）。" + "；".join(failures))


def get_cid_for_page(bvid: str, page: int, headers: dict) -> str | None:
    """Fetches CID for a specific page of a multi-part video via pagelist API."""
    try:
        logging.info(f"Fetching CID for BVID: {bvid}, page: {page}")
        resp = requests.get(PAGELIST_API_URL, params={'bvid': bvid}, headers=headers, timeout=10)
        data = resp.json()
        if data.get('code') == 0 and data.get('data'):
            pl = data['data']
            idx = page - 1
            if 0 <= idx < len(pl):
                logging.info(f"Found CID {pl[idx]['cid']} for page {page}")
                return str(pl[idx]['cid'])
            else:
                logging.warning(f"Page {page} out of range, using page 1")
                return str(pl[0]['cid']) if pl else None
    except Exception as e:
        logging.error(f"Error fetching CID for page {page}: {e}")
    return None


def extract_bvid(video_input: str) -> str | None:
    """Legacy wrapper for backward compatibility."""
    bvid, _ = extract_bvid_and_page(video_input)
    return bvid

# --- ASR 语音转写兜底（四级字幕源：CC → AI字幕 → AI总结 → ASR）---
# 仅当 need_subs 为真、站方三级字幕源全部为空时才会走到这里。
# 凭据只从插件/全局 config.env 或环境变量读取，绝不写入日志、回执或源码。
ASR_DEFAULT_API_URL = 'https://api.moark.com/v1/audio/transcriptions'
ASR_DEFAULT_MODEL = 'SenseVoiceSmall'
ASR_CACHE_DIRNAME = '.asr_cache'
ASR_TOTAL_BUDGET_SEC = 150.0
ASR_DOWNLOAD_TIMEOUT = 60.0
ASR_DASH_PHASE_BUDGET_SEC = 25.0
_ASR_TRACE = ContextVar('asr_trace', default=None)


def _asr_note(**fields):
    trace = _ASR_TRACE.get()
    if trace is not None:
        trace.update(fields)


def _asr_status():
    trace = _ASR_TRACE.get() or {}
    detail = ' · '.join(f'{k} {v}' for k, v in trace.items() if k != 'status')
    return f"\n【ASR状态：{trace.get('status', '转写失败')}】{detail}"
# durl 回退流是音画合一的 MP4（14:18 样本约 26 MB），单连接受 CDN 限速会拖到 30s+；
# 大于阈值时改用 Range 分片并发下载，实测 26 MB 可从 32s 降到 22s。
ASR_PARALLEL_MIN_BYTES = 4 * 1024 * 1024
ASR_PARALLEL_WORKERS = 6
ASR_CONNECT_TIMEOUT = 4.0
ASR_READ_TIMEOUT = 10.0
ASR_FFMPEG_TIMEOUT = 45.0
ASR_API_TIMEOUT = 90.0
ASR_MAX_SEGMENT_CHARS = 80

# --- 课堂（pugv）拉流专项参数 ---
# pugv playurl 只接受 fnval=16（DASH）；fnval=1/0/platform=html5 实测均返回 -400 not dash，
# 所以课堂不跑 durl 回退，只在 DASH 音频候选上做「海外节点 → 国内 UPOS 镜像」的 host 替换。
CHEESE_DASH_PHASE_BUDGET_SEC = 20.0
# 默认国内 UPOS 镜像（优先较稳定的 08c / hw，再回退 cos / ali）
ASR_CDN_DOMESTIC_HOSTS = (
    'upos-sz-mirror08c.bilivideo.com',
    'upos-sz-mirrorhw.bilivideo.com',
    'upos-sz-mirrorcos.bilivideo.com',
    'upos-sz-mirrorali.bilivideo.com',
)
# 默认海外 CDN 镜像（优先 Akamai，再回退 aliov / hwov / cosov）
ASR_CDN_OVERSEAS_HOSTS = (
    'upos-hz-mirrorakam.akamaized.net',
    'upos-sz-mirroraliov.bilivideo.com',
    'upos-sz-mirrorhwov.bilivideo.com',
    'upos-sz-mirrorcosov.bilivideo.com',
)
# 向后兼容旧常量名
CHEESE_CDN_MIRROR_HOSTS = ASR_CDN_DOMESTIC_HOSTS
# 超长课时保护：单次同步调用只有 60s，长音频下载+转码+上传+转写很容易撞线。
# 超过该时长直接跳过单次 ASR 并给出人话提示，避免整单卡死。
CHEESE_ASR_SINGLE_SHOT_MAX_SEC = 2100
# 无 videoshot 雪碧图时，短课时才允许走视频流抽帧；长课时降级为封面+提示。
CHEESE_STREAM_FRAME_MAX_SEC = 600

# SenseVoice 偶发的控制标签（<|HAPPY|> 等）与情绪/事件 emoji（😊 🎼 等）。
_ASR_SPECIAL_TOKEN_RE = re.compile(r'<\|[^|>]*\|>')
_ASR_EMOJI_RE = re.compile(
    '[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F\u200D\u20E3]'
)


_CDN_HOST_RE = re.compile(r'^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$')


def _parse_positive_float(raw, default: float) -> tuple[float, bool]:
    """解析正数秒值；空值或非法值回退默认值，并返回是否命中有效自定义值。"""
    text = str(raw).strip() if raw is not None else ''
    if not text:
        return (default, False)
    try:
        value = float(text)
    except (TypeError, ValueError):
        return (default, False)
    if not math.isfinite(value) or value <= 0:
        return (default, False)
    return (value, True)


def _parse_bool_flag(raw, default: bool = False) -> bool:
    text = str(raw).strip().lower() if raw is not None else ''
    if text in ('true', '1', 'yes', 'on'):
        return True
    if text in ('false', '0', 'no', 'off'):
        return False
    return default


def _parse_cdn_hosts(raw) -> list:
    """解析逗号/分号/空白分隔的自定义 CDN 域名列表（支持带协议前缀，自动去重校验）。"""
    text = str(raw).strip() if raw is not None else ''
    if not text:
        return []
    hosts = []
    for token in re.split(r'[,;\s]+', text):
        item = token.strip()
        if not item:
            continue
        if '://' in item:
            try:
                item = urllib.parse.urlsplit(item).hostname or ''
            except Exception:
                continue
        else:
            item = item.split('/', 1)[0].split(':', 1)[0]
        host = item.strip().lower().rstrip('.')
        if host and _CDN_HOST_RE.match(host) and host not in hosts:
            hosts.append(host)
    return hosts


def _get_asr_timeouts() -> dict:
    """读取可自定义的 ASR 各阶段超时预算（秒）。"""
    dl_raw = get_config_priority('ASR_DOWNLOAD_TIMEOUT', ['ASR_DOWNLOAD_TIMEOUT'], '')
    dash_raw = get_config_priority('ASR_DASH_PHASE_BUDGET_SEC', ['ASR_DASH_PHASE_BUDGET_SEC'], '')
    tc_raw = get_config_priority('ASR_TRANSCODE_TIMEOUT', ['ASR_TRANSCODE_TIMEOUT', 'ASR_FFMPEG_TIMEOUT'], '')
    req_raw = get_config_priority('ASR_REQUEST_TIMEOUT', ['ASR_REQUEST_TIMEOUT', 'ASR_API_TIMEOUT'], '')

    download_t, has_dl = _parse_positive_float(dl_raw, ASR_DOWNLOAD_TIMEOUT)
    dash_t, has_dash = _parse_positive_float(dash_raw, ASR_DASH_PHASE_BUDGET_SEC)
    transcode_t, has_tc = _parse_positive_float(tc_raw, ASR_FFMPEG_TIMEOUT)
    request_t, has_req = _parse_positive_float(req_raw, ASR_API_TIMEOUT)
    return {
        'download': download_t,
        'dash': min(dash_t, download_t),
        'transcode': transcode_t,
        'request': request_t,
        'has_custom_stage': has_dl or has_tc or has_req,
        'has_custom_dash': has_dash,
    }


def _get_asr_cdn_config() -> tuple:
    """读取自定义 CDN 节点与海外节点偏好设置。"""
    custom_raw = get_config_priority('ASR_CDN_HOSTS', ['ASR_CDN_HOSTS'], '')
    overseas_raw = get_config_priority('ASR_CDN_USE_OVERSEAS', ['ASR_CDN_USE_OVERSEAS'], 'false')
    return (_parse_cdn_hosts(custom_raw), _parse_bool_flag(overseas_raw, default=False))


def _get_asr_config() -> tuple:
    """读取 ASR 兜底配置：插件本地 config.env > 环境变量 > 全局 config.env > 默认值。"""
    api_url = (get_config_priority('ASR_API_URL', ['ASR_API_URL'], ASR_DEFAULT_API_URL) or '').strip()
    api_key = (get_config_priority('ASR_API_KEY', ['ASR_API_KEY'], '') or '').strip()
    model = (get_config_priority('ASR_MODEL', ['ASR_MODEL'], ASR_DEFAULT_MODEL) or '').strip()
    return (api_url or ASR_DEFAULT_API_URL, api_key, model or ASR_DEFAULT_MODEL)


def _redact_asr_secret(text, secret: str) -> str:
    """把密钥从任意日志/异常文本里抹掉（双保险：调用方本就不打印密钥）。"""
    value = str(text)
    if secret:
        value = value.replace(secret, '***')
    return value


def _asr_clean_text(text) -> str:
    """清洗 SenseVoice 控制标签与情绪/事件 emoji，保留正文与标点。"""
    if not isinstance(text, str):
        return ''
    cleaned = text.replace('\r\n', '\n').replace('\r', '\n').replace('\u00a0', ' ')
    cleaned = _ASR_SPECIAL_TOKEN_RE.sub(' ', cleaned)
    cleaned = _ASR_EMOJI_RE.sub('', cleaned)
    cleaned = re.sub(r'[ \t]+', ' ', cleaned)
    cleaned = re.sub(r' *\n *', '\n', cleaned)
    cleaned = re.sub(r'\n{2,}', '\n', cleaned)
    return cleaned.strip()


def _asr_join_text(left: str, right: str) -> str:
    if not left:
        return right
    if not right:
        return left
    cjk = '\u4e00-\u9fff\u3400-\u4dbf'
    if re.match(f'[{cjk}]', left[-1]) and re.match(f'[{cjk}]', right[0]):
        return left + right
    return left + ' ' + right


def _split_asr_text_to_segments(text, duration, max_chars: int = ASR_MAX_SEGMENT_CHARS) -> list:
    """把无时间戳的 ASR 全文切成带估算时间戳的分段，兼容现有截断与 sub_range 续读。

    时间戳按字符数在视频时长内等比分配（ASR 接口只回文本时，这是保证续读可用的
    最轻量方案；真实时间戳若由接口给出则不会被本函数使用）。
    """
    cleaned = _asr_clean_text(text)
    if not cleaned:
        return []
    pieces = [p.strip() for p in re.split(r'(?<=[.!?。！？;；])\s*|\n+', cleaned) if p and p.strip()]
    if not pieces:
        pieces = [cleaned]

    chunks = []
    buf = ''
    for piece in pieces:
        if len(piece) > max_chars:
            if buf:
                chunks.append(buf)
                buf = ''
            remainder = piece
            while len(remainder) > max_chars:
                window = remainder[:max_chars]
                cut = max(window.rfind(sep) for sep in (' ', ',', '，', '、', ';', '；'))
                if cut < max_chars // 2:
                    cut = max_chars
                chunks.append(remainder[:cut].strip())
                remainder = remainder[cut:].strip()
            if remainder:
                buf = remainder
            continue
        if buf and len(buf) + 1 + len(piece) > max_chars:
            chunks.append(buf)
            buf = piece
        else:
            buf = _asr_join_text(buf, piece)
    if buf:
        chunks.append(buf)
    chunks = [chunk for chunk in chunks if chunk]
    if not chunks:
        return []

    try:
        total_duration = float(duration)
    except (TypeError, ValueError):
        total_duration = 0.0
    if total_duration <= 0:
        total_duration = max(1.0, len(cleaned) / 5.0)

    total_chars = sum(len(chunk) for chunk in chunks) or 1
    segments = []
    consumed = 0
    for index, chunk in enumerate(chunks):
        start = total_duration * consumed / total_chars
        consumed += len(chunk)
        end = total_duration if index == len(chunks) - 1 else total_duration * consumed / total_chars
        if end < start:
            end = start
        segments.append({
            'from': round(start, 2),
            'to': round(end, 2),
            'content': chunk,
        })
    return segments


def _asr_cache_dir() -> str:
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), ASR_CACHE_DIRNAME)


def _asr_cache_path(bvid: str, cid: str) -> str:
    def _safe(value) -> str:
        return re.sub(r'[^A-Za-z0-9_-]', '_', str(value or 'unknown'))[:80]

    return os.path.join(_asr_cache_dir(), f'{_safe(bvid)}_{_safe(cid)}.json')


def _read_asr_cache(bvid: str, cid: str, model: str) -> dict | None:
    """按 bvid+cid 读取本地转写缓存；模型变更视为未命中，避免回执标注与实际不符。"""
    path = _asr_cache_path(bvid, cid)
    try:
        with open(path, 'r', encoding='utf-8') as fh:
            data = json.load(fh)
    except FileNotFoundError:
        return None
    except Exception as exc:
        logging.warning(f"ASR cache read failed for {bvid}/{cid}: {exc}")
        return None
    if not isinstance(data, dict) or data.get('model') != model:
        return None
    segments = data.get('segments')
    if not isinstance(segments, list) or not segments:
        return None
    return data


def _write_asr_cache(bvid: str, cid: str, model: str, segments: list,
                     text: str, duration) -> None:
    path = _asr_cache_path(bvid, cid)
    tmp_path = f'{path}.tmp.{os.getpid()}'
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        payload = {
            'bvid': bvid,
            'cid': cid,
            'model': model,
            'duration': duration,
            'text': text,
            'segments': segments,
            'created_at': int(time.time()),
        }
        with open(tmp_path, 'w', encoding='utf-8') as fh:
            json.dump(payload, fh, ensure_ascii=False)
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        os.replace(tmp_path, path)
    except Exception as exc:
        logging.warning(f"ASR cache write failed for {bvid}/{cid}: {exc}")
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass


def _asr_playurl_data(bvid: str, cid: str, headers: dict, extra_params: dict) -> dict:
    """带 WBI 签名的 playurl 请求（wbi 端点优先，旧端点回退）。"""
    params = {'bvid': bvid, 'cid': cid}
    params.update(extra_params)
    try:
        img_key, sub_key = getWbiKeys(headers)
        if img_key and sub_key:
            params = encWbi(dict(params), img_key, sub_key)
    except Exception as exc:
        logging.warning(f"ASR playurl WBI signing skipped: {exc}")

    api_host = ''.join(('https', '://', 'api.', 'bilibili.', 'com'))
    for path_part in ('/x/player/wbi/playurl', '/x/player/playurl'):
        endpoint = api_host + path_part
        try:
            resp = requests.get(endpoint, params=params, headers=headers, timeout=12)
            payload = resp.json()
            if payload.get('code') == 0:
                return payload.get('data') or {}
            logging.warning(f"ASR playurl {path_part} code={payload.get('code')} msg={payload.get('message')}")
        except Exception as exc:
            logging.warning(f"ASR playurl {path_part} failed: {exc}")
    return {}


def _asr_stream_urls(item: dict) -> list:
    """取出一个流条目的主地址与全部 backupUrl，保序去重。"""
    urls = []
    if not isinstance(item, dict):
        return urls
    for key in ('baseUrl', 'base_url', 'url'):
        value = item.get(key)
        if isinstance(value, str) and value and value not in urls:
            urls.append(value)
    for key in ('backupUrl', 'backup_url'):
        value = item.get(key)
        if isinstance(value, list):
            for entry in value:
                if isinstance(entry, str) and entry and entry not in urls:
                    urls.append(entry)
    return urls


def _cdn_mirror_urls(url: str) -> list:
    """按自定义节点 / 海外节点开关展开 B 站 CDN 镜像候选列表。

    规则：
    1. 若配置了 ASR_CDN_HOSTS，优先按填写顺序尝试自定义节点，再追加默认节点池与原节点兜底；
    2. 若 ASR_CDN_HOSTS 为空，按 ASR_CDN_USE_OVERSEAS 决定使用国内默认或海外默认节点池：
       - false（默认）：优先国内默认 UPOS 镜像（海外源节点排后兜底，国内源节点优先）；
       - true：优先海外默认节点池，末尾仍附带国内默认镜像兜底；
    3. 非 B 站 CDN 域名原样返回，避免无意义请求。
    """
    if not isinstance(url, str) or '://' not in url:
        return [url]
    try:
        parts = urllib.parse.urlsplit(url)
    except Exception:
        return [url]
    host = (parts.hostname or '').lower()
    if not host:
        return [url]
    if not (host.endswith('.bilivideo.com') or host.endswith('.akamaized.net') or host.startswith('upos-')):
        return [url]
    label = host.split('.')[0]
    # cosov / aliov 这类带 ov 的节点与 akamaized 是海外节点。
    overseas = ('ov' in label) or ('akamaized' in host)
    custom_hosts, use_overseas = _get_asr_cdn_config()

    def _extend_unique(target: list, items):
        for item in items:
            if item and item not in target:
                target.append(item)

    ordered = []
    if custom_hosts:
        _extend_unique(ordered, custom_hosts)
        if use_overseas:
            _extend_unique(ordered, ASR_CDN_OVERSEAS_HOSTS)
            _extend_unique(ordered, [host])
            _extend_unique(ordered, ASR_CDN_DOMESTIC_HOSTS)
        else:
            _extend_unique(ordered, ASR_CDN_DOMESTIC_HOSTS)
            _extend_unique(ordered, [host])
    elif use_overseas:
        _extend_unique(ordered, ASR_CDN_OVERSEAS_HOSTS)
        _extend_unique(ordered, [host])
        _extend_unique(ordered, ASR_CDN_DOMESTIC_HOSTS)
    else:
        if overseas:
            _extend_unique(ordered, ASR_CDN_DOMESTIC_HOSTS)
            _extend_unique(ordered, [host])
        else:
            _extend_unique(ordered, [host])
            _extend_unique(ordered, ASR_CDN_DOMESTIC_HOSTS)

    candidates = []
    for new_host in ordered:
        if host in parts.netloc:
            new_netloc = parts.netloc.replace(host, new_host, 1)
        else:
            new_netloc = new_host
        candidate = urllib.parse.urlunsplit(
            (parts.scheme, new_netloc, parts.path, parts.query, parts.fragment))
        if candidate not in candidates:
            candidates.append(candidate)
    return candidates


def _dash_audio_candidates(data: dict) -> list:
    """DASH 音频候选：最低码率音频优先，带全部 backupUrl 与国内镜像回退。"""
    audios = ((data or {}).get('dash') or {}).get('audio') or []
    if not isinstance(audios, list):
        return []

    def _bandwidth(item):
        try:
            return int(item.get('bandwidth') or 0)
        except (TypeError, ValueError):
            return 0

    ordered = sorted([item for item in audios if isinstance(item, dict)], key=_bandwidth)
    urls = []
    for item in ordered:
        for url in _asr_stream_urls(item):
            for candidate in _cdn_mirror_urls(url):
                if candidate not in urls:
                    urls.append(candidate)
    return urls


def _durl_segments(data: dict) -> list:
    """durl 分段列表：[{'urls': [主地址, backup...], 'size': 字节数}]。"""
    segments = []
    for item in ((data or {}).get('durl') or []):
        urls = []
        for url in _asr_stream_urls(item):
            for candidate in _cdn_mirror_urls(url):
                if candidate not in urls:
                    urls.append(candidate)
        if not urls:
            continue
        try:
            size = int(item.get('size') or 0)
        except (TypeError, ValueError):
            size = 0
        segments.append({'urls': urls, 'size': size})
    return segments


def _asr_cdn_headers(headers: dict) -> dict:
    """CDN 拉流只用干净三头：UA / Referer / Accept，绝不携带 Cookie、Origin。"""
    user_agent = (headers or {}).get('User-Agent') or 'Mozilla/5.0'
    return {
        'User-Agent': user_agent,
        'Referer': 'https://www.bilibili.com/',
        'Accept': '*/*',
    }


def _safe_url_for_log(url) -> str:
    try:
        parsed = urllib.parse.urlsplit(str(url))
        return f'{parsed.scheme}://{parsed.netloc}{parsed.path}'
    except Exception:
        return '<url>'


def _probe_range_size(url: str, headers: dict, deadline: float) -> tuple:
    """探测 CDN 是否支持 Range 并解析总大小（仅拉 1 字节）。

    返回 (status_code, total_size)：
    - 支持 Range 且有总长度时返回 (206, total_size)；
    - 节点直接拒绝（如 403 / 567）时返回 (status_code, 0) 供上层快速失败；
    - 异常或超时返回 (0, 0)。
    """
    remaining = deadline - time.monotonic()
    if remaining <= 1.0:
        return (0, 0)
    timeout = (max(0.5, min(ASR_CONNECT_TIMEOUT, remaining)),
               max(1.0, min(8.0, remaining)))
    try:
        with requests.get(url, headers={**headers, 'Range': 'bytes=0-0'},
                          stream=True, timeout=timeout) as resp:
            status = getattr(resp, 'status_code', 0)
            if status != 206:
                return (status, 0)
            content_range = resp.headers.get('Content-Range') or ''
            match = re.match(r'bytes\s+\d+-\d+/(\d+)', content_range)
            if match:
                return (206, int(match.group(1)))
            return (206, 0)
    except Exception:
        return (0, 0)


def _range_probe(url: str, headers: dict, deadline: float) -> bool:
    """探测 CDN 是否支持 Range（仅拉 1 字节，避免不支持时并发拉回多份整文件）。"""
    status, total_size = _probe_range_size(url, headers, deadline)
    return status == 206 and total_size > 0


def _download_url_ranges(url: str, out_path: str, headers: dict, deadline: float,
                         total_size: int, *, probe_checked: bool = False) -> bool:
    """大文件分片并发下载（每个分片仍只用干净三头 + Range）。"""
    if total_size <= 0 or (not probe_checked and not _range_probe(url, headers, deadline)):
        return False
    workers = min(ASR_PARALLEL_WORKERS, max(2, total_size // (1024 * 1024)), total_size)
    workers = max(1, workers)
    chunk_size = total_size // workers
    ranges = []
    for index in range(workers):
        start = index * chunk_size
        end = total_size - 1 if index == workers - 1 else (index + 1) * chunk_size - 1
        ranges.append((index, start, end))
    try:
        with open(out_path, 'wb') as fh:
            fh.truncate(total_size)
    except Exception as exc:
        logging.warning(f"ASR range download preallocate failed: {exc}")
        return False

    def _fetch_part(part):
        index, start, end = part
        remaining = deadline - time.monotonic()
        if remaining <= 0.5:
            raise TimeoutError('ASR range download exceeded total budget')
        read_timeout = max(1.0, min(ASR_READ_TIMEOUT, remaining))
        connect_timeout = max(0.5, min(ASR_CONNECT_TIMEOUT, read_timeout))
        req_headers = dict(headers)
        req_headers['Range'] = f'bytes={start}-{end}'
        with requests.get(url, headers=req_headers, stream=True,
                          timeout=(connect_timeout, read_timeout)) as resp:
            status = getattr(resp, 'status_code', 0)
            if status != 206:
                raise RuntimeError(f'unexpected range status {status}')
            content_range = resp.headers.get('Content-Range') or ''
            match = re.match(r'bytes (\d+)-(\d+)/(\d+|\*)', content_range)
            if match and int(match.group(1)) != start:
                raise RuntimeError('range start mismatch')
            expected = end - start + 1
            written = 0
            with open(out_path, 'r+b') as fh:
                fh.seek(start)
                for chunk in resp.iter_content(chunk_size=128 * 1024):
                    if not chunk:
                        continue
                    fh.write(chunk)
                    written += len(chunk)
                    if written > expected:
                        raise RuntimeError('range overflow')
                    if time.monotonic() > deadline:
                        raise TimeoutError('ASR range download exceeded total budget')
            if written != expected:
                raise RuntimeError(f'short range {written}/{expected}')
        return index

    try:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(_fetch_part, part) for part in ranges]
            for future in futures:
                future.result()
        logging.info(f"ASR audio downloaded via {workers} range workers: "
                     f"{total_size / 1024 / 1024:.2f} MB from {_safe_url_for_log(url)}")
        return True
    except Exception as exc:
        logging.warning(f"ASR range download failed from {_safe_url_for_log(url)}: {exc}")
        try:
            if os.path.exists(out_path):
                os.remove(out_path)
        except OSError:
            pass
        return False


def _looks_like_error_body(head: bytes) -> bool:
    """CDN 有时 206 也回 JSON/HTML 错误体（Content-Type 还可能是 application/json）。
    只看首个数据块开头，避免把真正的二进制音频误判。"""
    if not head:
        return False
    sample = head[:64].lstrip().lower()
    return sample.startswith((b'{', b'[', b'<', b'<?xml'))


def _download_url_to_file(url: str, out_path: str, headers: dict, deadline: float,
                          total_size: int = 0, *, allow_range_probe: bool = False) -> bool:
    if total_size >= ASR_PARALLEL_MIN_BYTES:
        if _download_url_ranges(url, out_path, headers, deadline, total_size):
            return True
    elif total_size <= 0 and allow_range_probe:
        probe_status, probed_size = _probe_range_size(url, headers, deadline)
        if probe_status >= 400:
            logging.warning(f"ASR audio probe failed ({probe_status}) from {_safe_url_for_log(url)}")
            return False
        if probed_size >= ASR_PARALLEL_MIN_BYTES:
            if _download_url_ranges(url, out_path, headers, deadline, probed_size, probe_checked=True):
                return True
    remaining = deadline - time.monotonic()
    if remaining <= 0.5:
        logging.info('ASR audio download skipped: budget exhausted')
        return False
    read_timeout = max(1.0, min(ASR_READ_TIMEOUT, remaining))
    connect_timeout = max(0.5, min(ASR_CONNECT_TIMEOUT, read_timeout))
    try:
        with requests.get(url, headers=headers, stream=True,
                          timeout=(connect_timeout, read_timeout)) as resp:
            status = getattr(resp, 'status_code', 0)
            if status != 200:
                logging.warning(f"ASR audio download failed ({status}) from {_safe_url_for_log(url)}")
                return False
            content_type = (resp.headers.get('Content-Type') or '').lower()
            if 'text/html' in content_type:
                logging.warning(f"ASR audio download returned HTML from {_safe_url_for_log(url)}")
                return False
            total = 0
            first_chunk = True
            with open(out_path, 'wb') as fh:
                for chunk in resp.iter_content(chunk_size=64 * 1024):
                    if not chunk:
                        continue
                    if first_chunk:
                        first_chunk = False
                        if _looks_like_error_body(chunk):
                            logging.warning(f"ASR audio download returned error body from {_safe_url_for_log(url)}")
                            return False
                    fh.write(chunk)
                    total += len(chunk)
                    if time.monotonic() > deadline:
                        raise TimeoutError('ASR audio download exceeded total budget')
            if total <= 0:
                logging.warning(f"ASR audio download empty from {_safe_url_for_log(url)}")
                return False
            logging.info(f"ASR audio downloaded: {total / 1024 / 1024:.2f} MB from {_safe_url_for_log(url)}")
            return True
    except Exception as exc:
        logging.warning(f"ASR audio download failed from {_safe_url_for_log(url)}: {exc}")
        return False


def _download_first_candidate(urls: list, work_dir: str, prefix: str,
                              headers: dict, deadline: float,
                              total_size: int = 0) -> str | None:
    is_dash = (prefix == 'dash')
    allow_probe = is_dash and total_size <= 0
    for index, url in enumerate(urls):
        now = time.monotonic()
        remaining = deadline - now
        if remaining <= 0.5:
            break
        # 多个候选时为单次尝试设置时间上限，避免首个慢节点吃光整个阶段预算
        if index < len(urls) - 1:
            if is_dash:
                attempt_cap = max(8.0, min(15.0, remaining * 0.5))
            else:
                attempt_cap = max(15.0, min(25.0, remaining * 0.55))
            attempt_deadline = min(deadline, now + attempt_cap)
        else:
            attempt_deadline = deadline
        out_path = os.path.join(work_dir, f'{prefix}_{index}.bin')
        if allow_probe:
            ok = _download_url_to_file(url, out_path, headers, attempt_deadline,
                                       total_size=total_size, allow_range_probe=True)
        else:
            ok = _download_url_to_file(url, out_path, headers, attempt_deadline, total_size=total_size)
        if ok:
            return out_path
        try:
            if os.path.exists(out_path):
                os.remove(out_path)
        except OSError:
            pass
    return None


def _fetch_audio_files(get_playurl_data, headers: dict, work_dir: str, deadline: float,
                       dash_phase_budget: float | None = None,
                       durl_fallback: bool = True) -> list | None:
    """通用拉音：DASH 最低码率音频（含全部 backupUrl + 镜像回退）优先。

    durl_fallback=True 时在 DASH 全失败后回退 fnval=1,qn=16（普通 BV）；
    课堂 pugv 只接受 fnval=16，传 durl_fallback=False 不再发注定 -400 的请求。
    """
    cdn_headers = _asr_cdn_headers(headers)
    if dash_phase_budget is None:
        dash_phase_budget = _get_asr_timeouts()['dash']

    dash_data = get_playurl_data({'fnval': 16, 'fourk': 0, 'qn': 64})
    dash_urls = _dash_audio_candidates(dash_data)
    if dash_urls:
        dash_deadline = min(deadline, time.monotonic() + dash_phase_budget)
        path = _download_first_candidate(dash_urls, work_dir, 'dash', cdn_headers, dash_deadline)
        if path:
            return [path]
        if durl_fallback:
            logging.info('ASR DASH audio candidates all failed; falling back to fnval=1 durl.')
        else:
            logging.warning('ASR DASH audio candidates all failed (durl fallback disabled).')
    else:
        if durl_fallback:
            logging.info('ASR DASH audio unavailable; trying fnval=1 durl.')
        else:
            logging.warning('ASR DASH audio unavailable (durl fallback disabled).')

    if not durl_fallback:
        return None

    durl_data = get_playurl_data({'fnval': 1, 'qn': 16, 'fourk': 0})
    segments = _durl_segments(durl_data)
    if not segments:
        logging.warning('ASR durl fallback returned no audio stream.')
        return None
    files = []
    for index, segment in enumerate(segments):
        path = _download_first_candidate(segment['urls'], work_dir, f'durl{index}',
                                         cdn_headers, deadline, total_size=segment.get('size') or 0)
        if not path:
            logging.warning(f'ASR durl segment {index} download failed.')
            return None
        files.append(path)
    return files


def _fetch_bilibili_audio_files(bvid: str, cid: str, headers: dict,
                                work_dir: str, deadline: float) -> list | None:
    """普通 BV 拉音：DASH 最低码率音频（含全部 backupUrl）优先 → fnval=1,qn=16 durl 自动回退。"""
    return _fetch_audio_files(
        lambda extra: _asr_playurl_data(bvid, cid, headers, extra),
        headers, work_dir, deadline,
    )


def _cheese_playurl_data(aid, cid, ep_id, headers: dict, extra_params: dict) -> dict:
    """课堂 playurl：pugv 接口只接受 fnval=16（DASH），无需 WBI 签名。"""
    params = {'avid': aid, 'cid': cid, 'ep_id': ep_id, 'fnval': 16, 'fourk': 0}
    params.update(extra_params or {})
    try:
        resp = requests.get(CHEESE_PLAYURL_API_URL, params=params, headers=headers, timeout=15)
        payload = resp.json()
        if payload.get('code') == 0:
            return payload.get('data') or {}
        logging.warning(f"Cheese playurl code={payload.get('code')} msg={payload.get('message')}")
    except Exception as exc:
        logging.warning(f"Cheese playurl failed: {type(exc).__name__}")
    return {}


def _fetch_cheese_audio_files(aid, cid, ep_id, headers: dict,
                              work_dir: str, deadline: float) -> list | None:
    """课堂拉音：DASH 最低码率音频 + 国内 UPOS 镜像优先；

    pugv 的 fnval=1/0 均返回 -400 not dash，所以不再发单独的 durl 请求；
    但实测未购试看课时（status=3）在 fnval=16 响应里会直接给 durl，
    因此这里只消费同一响应里的 durl，作为试看课时的兼容分支。
    """
    cdn_headers = _asr_cdn_headers(headers)
    data = _cheese_playurl_data(aid, cid, ep_id, headers, {'fnval': 16, 'fourk': 0, 'qn': 64})
    dash_urls = _dash_audio_candidates(data)
    if dash_urls:
        timeouts = _get_asr_timeouts()
        cheese_dash_budget = timeouts['dash'] if timeouts['has_custom_dash'] else CHEESE_DASH_PHASE_BUDGET_SEC
        dash_deadline = min(deadline, time.monotonic() + cheese_dash_budget)
        path = _download_first_candidate(dash_urls, work_dir, 'dash', cdn_headers, dash_deadline)
        if path:
            return [path]
        logging.info('Cheese DASH audio candidates all failed; trying durl from same playurl response.')
    else:
        logging.info('Cheese DASH audio unavailable; trying durl from same playurl response.')

    segments = _durl_segments(data)
    if not segments:
        logging.warning('Cheese playurl returned neither DASH audio nor durl (pugv may require purchase).')
        return None
    files = []
    for index, segment in enumerate(segments):
        path = _download_first_candidate(segment['urls'], work_dir, f'durl{index}',
                                         cdn_headers, deadline, total_size=segment.get('size') or 0)
        if not path:
            logging.warning(f'Cheese durl segment {index} download failed.')
            return None
        files.append(path)
    return files


def _transcode_audio_to_mp3(files: list, out_path: str, work_dir: str, deadline: float) -> bool:
    """ffmpeg 转 16kHz 单声道 32k MP3，转写完成后由调用方清理临时目录。"""
    ffmpeg = get_ffmpeg_path()
    if ffmpeg == 'ffmpeg' and not shutil.which('ffmpeg'):
        logging.warning('ffmpeg not found; ASR fallback skipped.')
        return False
    remaining = deadline - time.monotonic()
    if remaining <= 1.0:
        logging.warning('ASR ffmpeg transcode skipped: budget exhausted')
        return False

    cmd = [ffmpeg, '-y', '-loglevel', 'error']
    if len(files) > 1:
        concat_path = os.path.join(work_dir, 'concat.txt')
        with open(concat_path, 'w', encoding='utf-8') as fh:
            for path in files:
                safe_path = path.replace("'", "'\\''")
                fh.write(f"file '{safe_path}'\n")
        cmd += ['-f', 'concat', '-safe', '0', '-i', concat_path]
    else:
        cmd += ['-i', files[0]]
    cmd += ['-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', out_path]

    transcode_limit = _get_asr_timeouts()['transcode']
    timeout = max(1.0, min(transcode_limit, remaining))
    try:
        kwargs = {'capture_output': True, 'timeout': timeout}
        if os.name == 'nt':
            kwargs['creationflags'] = 0x08000000
        result = subprocess.run(cmd, **kwargs)
        if result.returncode == 0 and os.path.exists(out_path) and os.path.getsize(out_path) > 0:
            logging.info(f'ASR audio transcoded: {os.path.getsize(out_path) / 1024:.0f} KB (16kHz mono 32kbps MP3)')
            return True
        stderr = (result.stderr or b'').decode('utf-8', errors='ignore')[:300]
        logging.warning(f'ASR ffmpeg transcode failed (rc={result.returncode}): {stderr}')
    except subprocess.TimeoutExpired:
        logging.warning(f'ASR ffmpeg transcode timed out after {timeout:.1f}s')
    except Exception as exc:
        logging.warning(f'ASR ffmpeg transcode error: {exc}')
    return False


def _extract_asr_text(payload) -> str:
    if isinstance(payload, str):
        return payload
    if isinstance(payload, dict):
        for key in ('text', 'transcription', 'result'):
            value = payload.get(key)
            if isinstance(value, str) and value.strip():
                return value
        nested = payload.get('data')
        if isinstance(nested, dict):
            return _extract_asr_text(nested)
    return ''


def _request_asr_transcription(mp3_path: str, api_url: str, api_key: str,
                               model: str, deadline: float) -> str:
    remaining = deadline - time.monotonic()
    if remaining <= 1:
        _asr_note(status='总预算耗尽')
        return ''
    try:
        import httpx
    except ImportError:
        _asr_note(status='缺少 httpx 依赖')
        return ''

    request_limit = _get_asr_timeouts()['request']
    write_timeout = max(10.0, min(45.0, request_limit))

    async def upload():
        timeout = httpx.Timeout(connect=8, write=write_timeout, read=request_limit, pool=5)
        headers = {'Authorization': f'Bearer {api_key}', 'Accept': 'application/json'}
        async with httpx.AsyncClient(timeout=timeout) as client:
            with open(mp3_path, 'rb') as fh:
                return await client.post(api_url, headers=headers, data={'model': model},
                                         files={'file': ('audio.mp3', fh, 'audio/mpeg')})

    try:
        resp = asyncio.run(asyncio.wait_for(upload(), max(0, deadline - time.monotonic())))
        status = resp.status_code
        if status != 200:
            _asr_note(status='HTTP 429 限流' if status == 429 else f'HTTP {status}')
            logging.warning('ASR API failed (HTTP %s); body=***', status)
            return ''
        try:
            payload = resp.json()
        except Exception:
            payload = getattr(resp, 'text', '')
        text = _extract_asr_text(payload)
        if not text.strip():
            _asr_note(status='接口返回空文本')
            logging.warning('ASR API returned empty text.')
            return ''
        return text
    except Exception as exc:
        reason = {httpx.WriteTimeout: '上传写入超时', httpx.ConnectTimeout: '连接超时',
                  httpx.ReadTimeout: '等待响应超时', asyncio.TimeoutError: '总预算耗尽'}.get(type(exc), '请求失败')
        _asr_note(status=reason)
        logging.warning('ASR request failed: %s (%s)', reason, type(exc).__name__)
        return ''


def _transcribe_audio_core(cache_key: str, cid: str, headers: dict, duration,
                           fetch_files, budget_sec: float | None = None,
                           max_duration=None) -> dict | None:
    """ASR 通用核心：缓存 → 时长闸门 → 拉音 → 转码 → ASR → 清洗/分段/落盘。

    缓存键固定为 cache_key + cid：普通 BV 传 bvid，课堂传 ep_<ep_id>。
    任何环节失败都返回 None；超长课时返回 {'skipped': True, 'reason': 'too_long'}。
    """
    api_url, api_key, model = _get_asr_config()
    cached = _read_asr_cache(cache_key, cid, model)
    if cached:
        logging.info(f"ASR cache hit for {cache_key}/{cid} (model={model}, segments={len(cached.get('segments') or [])}).")
        return {
            'segments': cached.get('segments') or [],
            'model': model,
            'text': cached.get('text', ''),
            'cached': True,
        }
    if max_duration and isinstance(duration, (int, float)) and duration > max_duration:
        logging.info(f"ASR skipped for {cache_key}/{cid}: duration {duration}s exceeds single-shot cap {max_duration}s.")
        return {
            'segments': [], 'model': model, 'text': '', 'cached': False,
            'skipped': True, 'reason': 'too_long',
            'duration': duration, 'max_duration': max_duration,
        }
    if not api_key:
        _asr_note(status='未配置 ASR_API_KEY')
        return None

    timeouts = _get_asr_timeouts()
    start = time.monotonic()
    if budget_sec is not None:
        total_deadline = start + budget_sec
        reserve = min(60.0, budget_sec * 0.4)
        download_deadline = total_deadline - reserve - min(30, budget_sec * 0.2)
    else:
        dl_t = timeouts['download']
        tc_t = timeouts['transcode']
        req_t = timeouts['request']
        total_budget = (dl_t + tc_t + req_t) if timeouts['has_custom_stage'] else ASR_TOTAL_BUDGET_SEC
        total_deadline = start + total_budget
        download_deadline = min(start + dl_t, total_deadline)
    work_dir = tempfile.mkdtemp(prefix='bili_asr_')
    try:
        _asr_note(status='音频下载失败')
        files = fetch_files(work_dir, download_deadline)
        downloaded = time.monotonic()
        _asr_note(下载=f'{downloaded-start:.2f}s')
        if not files:
            return None
        mp3_path = os.path.join(work_dir, 'audio.mp3')
        _asr_note(status='转码失败或超时')
        if budget_sec is not None:
            transcode_deadline = total_deadline - min(60.0, budget_sec * 0.4)
        else:
            transcode_deadline = min(downloaded + timeouts['transcode'], total_deadline)
        ok = _transcode_audio_to_mp3(files, mp3_path, work_dir, transcode_deadline)
        encoded = time.monotonic()
        _asr_note(转码=f'{encoded-downloaded:.2f}s')
        if not ok:
            return None
        if budget_sec is not None:
            request_deadline = total_deadline
        else:
            request_deadline = min(encoded + timeouts['request'], total_deadline)
        _asr_note(status='请求失败', 音频=f'{os.path.getsize(mp3_path)/1024:.0f} KiB' if os.path.isfile(mp3_path) else '未知',
                  请求前预算=f'{max(0,request_deadline-encoded):.1f}s')
        raw_text = _request_asr_transcription(mp3_path, api_url, api_key, model, request_deadline)
        _asr_note(请求=f'{time.monotonic()-encoded:.2f}s')
        if not raw_text:
            return None
        cleaned_text = _asr_clean_text(raw_text)
        segments = _split_asr_text_to_segments(cleaned_text, duration)
        if not segments:
            _asr_note(status='清洗后无有效文本')
            return None
        _write_asr_cache(cache_key, cid, model, segments, cleaned_text, duration)
        logging.info(f'ASR fallback succeeded for {cache_key}/{cid}: {len(cleaned_text)} chars, '
                     f'{len(segments)} segments (model={model}).')
        return {'segments': segments, 'model': model, 'text': cleaned_text, 'cached': False}
    except Exception as exc:
        logging.warning(f'ASR fallback failed for {cache_key}/{cid}: {_redact_asr_secret(str(exc), api_key)}')
        return None
    finally:
        logging.info('ASR timings: %s', {k:v for k,v in (_ASR_TRACE.get() or {}).items() if k != 'status'})
        shutil.rmtree(work_dir, ignore_errors=True)


def transcribe_bilibili_audio_asr(bvid: str, cid: str, headers: dict,
                                   duration=None) -> dict | None:
    """普通 BV 的第四级字幕兜底：本地缓存 → 拉音 → 转码 → Moark ASR → 清洗/分段/落盘。

    返回 {'segments', 'model', 'text', 'cached'}；任何环节失败都返回 None，由上层
    优雅降级为「未获取到字幕内容」，绝不抛出到插件主流程。
    """
    return _transcribe_audio_core(
        bvid, cid, headers, duration,
        lambda work_dir, deadline: _fetch_bilibili_audio_files(bvid, cid, headers, work_dir, deadline),
    )


def transcribe_cheese_audio_asr(ep_id, aid, cid, headers: dict, duration=None) -> dict | None:
    """课堂单节课时的 ASR 兜底：缓存按 ep_<ep_id>_<cid> 落盘，超长课时走时长闸门。"""
    cache_key = f'ep_{ep_id}'
    return _transcribe_audio_core(
        cache_key, cid, headers, duration,
        lambda work_dir, deadline: _fetch_cheese_audio_files(aid, cid, ep_id, headers, work_dir, deadline),
        max_duration=CHEESE_ASR_SINGLE_SHOT_MAX_SEC,
    )


def get_subtitle_json_string(bvid: str, user_cookie: str | None, lang_code: str | None = None,
                             target_cid: str | None = None, *, target_duration=None) -> str:
    """
    Fetches subtitle JSON for a given BVID, allowing language selection.
    Tries multiple sources:
    1. View API (data.subtitle.list)
    2. Player WBI API (data.subtitle.subtitles)
    3. AI Summary API (data.model_result.subtitle) - Ultimate fallback
    Returns the subtitle content as a JSON string or '{"body":[]}' if none found or error.
    """
    if user_cookie and 'SESSDATA' not in user_cookie:
        logging.warning("BILIBILI_COOKIE does not contain 'SESSDATA'. AI Summary API (AI字幕) will likely fail with -101 (账号未登录).")

    logging.info(f"Attempting to fetch subtitles for BVID: {bvid}")
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0',
        'Accept': 'application/json, text/plain, */*',
        'Referer': f'{BILIBILI_VIDEO_BASE_URL}{bvid}/',
        'Origin': 'https://www.bilibili.com',
    }
    if user_cookie:
        headers['Cookie'] = user_cookie

    aid, cid = None, None
    duration = None
    sessdata_expired = False
    subtitles_from_apis = [] # List of subtitle objects from various APIs

    wbi_keys_cached = None
    def get_cached_wbi_keys():
        nonlocal wbi_keys_cached
        if wbi_keys_cached is None:
            wbi_keys_cached = getWbiKeys(headers)
        return wbi_keys_cached

    # --- Step 1: Get Video Info & Subtitles from View API ---
    try:
        logging.info(f"Step 1: Fetching video info via View API: {bvid}")
        view_resp = requests.get(VIEW_API_URL, params={'bvid': bvid}, headers=headers, timeout=10)
        view_data = view_resp.json()
        if view_data.get('code') == 0:
            data = view_data.get('data', {})
            aid = str(data.get('aid'))
            cid = str(data.get('cid'))
            duration = data.get('duration')
            view_subs = data.get('subtitle', {}).get('list', [])
            if view_subs:
                subtitles_from_apis.extend(view_subs)
                logging.info(f"Step 1: Found {len(view_subs)} subtitles via View API.")
        else:
            logging.warning(f"Step 1: View API returned error {view_data.get('code')}: {view_data.get('message')}")
    except Exception as e:
        logging.warning(f"Step 1: Error fetching via View API: {e}")

   # --- Step 1.5: Override CID for multi-part video ---
    if target_cid:
        logging.info(f"Overriding CID with target_cid: {target_cid}")
        if cid != target_cid:
            subtitles_from_apis = []
        cid = target_cid
        duration = target_duration

    # --- Step 2: Get CID from Pagelist (if View API failed to provide CID) ---
    if not cid:
        try:
            logging.info(f"Step 2: Fetching CID from pagelist API for {bvid}")
            page_resp = requests.get(PAGELIST_API_URL, params={'bvid': bvid}, headers=headers, timeout=10)
            page_data = page_resp.json()
            if page_data.get('code') == 0 and page_data.get('data'):
                cid = str(page_data['data'][0]['cid'])
                logging.info(f"Step 2: Found CID via pagelist fallback: {cid}")
        except Exception as e:
            logging.error(f"Step 2: Error fetching pagelist: {e}")

    if not cid:
        logging.error("Could not obtain CID, cannot proceed with subtitle fetching.")
        return json.dumps({"body": [], "_source": "none", "_reason": "no_cid"})

    # --- Step 3: Get Subtitles from Player WBI API ---
    try:
        logging.info("Step 3: Fetching subtitle list using WBI Player API...")
        img_key, sub_key = get_cached_wbi_keys()
        # 精简参数，移除 isGaiaAvoided 等硬编码参数，避免触发新版风控
        wbi_params = {'cid': cid, 'bvid': bvid}
        if aid: wbi_params['aid'] = aid
        
        if img_key and sub_key:
            wbi_params = encWbi(wbi_params, img_key, sub_key)
        else:
            wbi_params['wts'] = int(time.time())

        wbi_resp = requests.get(PLAYER_WBI_API_URL, params=wbi_params, headers=headers, timeout=15)
        wbi_data = wbi_resp.json()
        if wbi_data.get('code') == 0:
            wbi_subs = wbi_data.get('data', {}).get('subtitle', {}).get('subtitles', [])
            if wbi_subs:
                subtitles_from_apis.extend(wbi_subs)
                logging.info(f"Step 3: Found {len(wbi_subs)} subtitles via Player WBI API.")
        else:
            logging.warning(f"Step 3: Player WBI API returned error {wbi_data.get('code')}: {wbi_data.get('message')}")
    except Exception as e:
        logging.warning(f"Step 3: Error fetching via Player WBI API: {e}")

    # --- Step 4: Language Selection & Fetch Content ---
    subtitle_url = None
    if subtitles_from_apis:
        subtitle_map = {}
        for sub in subtitles_from_apis:
            lan = sub.get('lan')
            url = sub.get('subtitle_url')
            if lan and url:
                if url.startswith('//'): url = "https:" + url
                subtitle_map[lan] = url

        logging.info(f"Collected subtitle languages: {list(subtitle_map.keys())}")

        selected_lan = None
        # 获取所有 ai 开头的字幕语言标识，增强泛化兼容性
        ai_lans = [l for l in subtitle_map.keys() if str(l).startswith('ai')]

        # 1. 如果用户明确指定了语言且精确匹配
        if lang_code and lang_code in subtitle_map:
            selected_lan = lang_code
        # 2. 如果用户指定了包含 ai 的语言，但没有精确匹配，则兜底给第一个找到的 ai 字幕
        elif lang_code and str(lang_code).startswith('ai') and ai_lans:
            selected_lan = ai_lans[0]
        # 3. 智能回退优先级：ai-zh > 其他任意AI > zh-CN > zh-Hans > 任意第一个
        elif not selected_lan:
            if 'ai-zh' in subtitle_map:
                selected_lan = 'ai-zh'
            elif ai_lans:
                selected_lan = ai_lans[0]
            elif 'zh-CN' in subtitle_map:
                selected_lan = 'zh-CN'
            elif 'zh-Hans' in subtitle_map:
                selected_lan = 'zh-Hans'
            elif subtitle_map:
                selected_lan = list(subtitle_map.keys())[0]

        if selected_lan:
            subtitle_url = subtitle_map[selected_lan]
            logging.info(f"Selected subtitle language: {selected_lan}")

    if subtitle_url:
        try:
            logging.info(f"Fetching subtitle content from: {subtitle_url}")
            # 关键修复：获取静态 json 文件时，剥离 Cookie，避免 CDN 节点报跨域或 403 错误
            static_headers = {
                'User-Agent': headers.get('User-Agent', 'Mozilla/5.0'),
                'Accept': 'application/json, text/plain, */*'
            }
            resp = requests.get(subtitle_url, headers=static_headers, timeout=15)
            if resp.ok:
                source_tag = 'bilibili_ai_subtitle' if str(selected_lan or '').startswith('ai') else 'bilibili_cc'
                try:
                    json_data = resp.json()
                    if isinstance(json_data, dict) and 'body' in json_data:
                        json_data['_source'] = source_tag
                        json_data['_lang'] = selected_lan
                        return json.dumps(json_data, ensure_ascii=False)
                except Exception as json_e:
                    logging.warning(f"Failed to parse subtitle JSON from URL, returning raw text: {json_e}")
                    return resp.text
        except Exception as e:
            logging.error(f"Error fetching subtitle content: {e}")

    # --- Step 5: Ultimate Fallback - AI Summary API ---
    logging.info("Step 5: No CC subtitles found, attempting AI Summary API...")
    try:
        img_key, sub_key = get_cached_wbi_keys()
        sum_params = {'cid': cid, 'bvid': bvid}
        if aid: sum_params['aid'] = aid
        
        if img_key and sub_key:
            sum_params = encWbi(sum_params, img_key, sub_key)
        else:
            sum_params['wts'] = int(time.time())

        sum_resp = requests.get(SUMMARY_API_URL, params=sum_params, headers=headers, timeout=15)
        sum_data = sum_resp.json()
        sum_code = sum_data.get('code')
        if sum_code == 0:
            inner_code = sum_data.get('data', {}).get('code')
            if inner_code == 1:
                logging.warning("Step 5: AI Summary API returned data.code=1 (no speech detected / not yet summarized).")
            elif inner_code == -1:
                logging.warning("Step 5: AI Summary API returned data.code=-1 (unsupported content or API error).")
            else:
                model_result = sum_data.get('data', {}).get('model_result', {})
                ai_subs_list = model_result.get('subtitle', [])
                if ai_subs_list and len(ai_subs_list) > 0:
                    part_subs = ai_subs_list[0].get('part_subtitle', [])
                    if part_subs:
                        logging.info(f"Step 5: Found {len(part_subs)} AI transcript segments.")
                        # Convert to standard CC format
                        standard_body = []
                        for item in part_subs:
                            standard_body.append({
                                'from': item.get('start_timestamp', 0),
                                'to': item.get('end_timestamp', 0),
                                'content': item.get('content', '')
                            })
                        return json.dumps({"body": standard_body, "_source": "bilibili_ai_summary"}, ensure_ascii=False)
                logging.warning("Step 5: AI Summary API returned success but subtitle list is empty.")
        elif sum_code == -101:
            logging.warning("Step 5: AI Summary API returned -101 (account not logged in). SESSDATA credential required for AI transcript.")
            # 不直接返回：继续尝试第四级 ASR 兜底；若 ASR 也不可用，再回原错误。
            sessdata_expired = True
        elif sum_code == -403:
            logging.error("Step 5: AI Summary API returned -403 (访问权限不足). WBI signing may be invalid or cookie is missing/expired.")
        else:
            logging.warning(f"Step 5: AI Summary API returned code={sum_code}: {sum_data.get('message')}")
    except Exception as e:
        logging.warning(f"Step 5: Error fetching via AI Summary API: {e}")

    # --- Step 6: 第四级兜底 —— 无字幕视频的 ASR 语音转写 ---
    _ASR_TRACE.set({})
    try:
        asr_result = transcribe_bilibili_audio_asr(bvid, cid, headers, duration)
    except Exception as asr_exc:
        logging.warning(f"Step 6: ASR fallback raised: {asr_exc}")
        asr_result = None
    if asr_result:
        logging.info("Step 6: ASR fallback supplied transcript.")
        return json.dumps({
            "body": asr_result["segments"],
            "_source": "asr_sensevoice",
            "_model": asr_result["model"],
        }, ensure_ascii=False)
    if sessdata_expired:
        logging.warning("Step 6: ASR fallback unavailable; returning SESSDATA_EXPIRED.")
        return json.dumps({'body': [], '_error': 'SESSDATA_EXPIRED', '_source': 'none', '_asr': _asr_status()})
    return json.dumps({'body': [], '_source': 'none', '_asr': _asr_status()})


# --- 短链通用解析（v2.4.4）---
# B 站短链家族域名标识：旧版 b23（b23.tv / b23.ws 等）与新版 bili2233（bili2233.cn 等），
# 以及 bilibili.com 自身。只有待请求 host 命中其一才允许发起重定向探测（安全闸门，防 SSRF）。
# 判定口径：注册域主干（倒数第二段）以 b23 / bili 开头，覆盖 b23.tv、b23.ws、
# bili2233.cn、bili22.cn、bili33.cn、bilibili.com 等全部家族，且天然排除
# b23.tv.evil.com、notbilibili.com 这类伪造域名。
BILIBILI_URL_HOST_PREFIXES = ('b23', 'bili')
# 短链尾部常见的标点/引号/括号噪声，抠链时统一裁掉。
SHORT_URL_TRAILING_CHARS = '.,;:!?)]}>"\'' + '。，、；：！？）】」》' + '“”‘’…'
# 短链候选：B 站域名家族标识 + 域名后缀 + 可选路径片段（路径只吃 URL 安全字符，
# 这样夹在前后中文文案里也能准确断开）。
SHORT_URL_PATTERN = re.compile(
    r'(?:https?://)?[A-Za-z0-9._-]*(?:b23|bili2233|bilibili)[A-Za-z0-9._-]*\.[A-Za-z]{2,}'
    r'(?:/[A-Za-z0-9\-._~:/?#\[\]@!$&\'()*+,;=%]*)?',
    re.IGNORECASE,
)


def _is_bilibili_family_host(host: str) -> bool:
    """host 是否命中 B 站生态域名特征（b23 / bili2233 / bilibili 等家族）。"""
    host = (host or '').strip().lower().rstrip('.')
    if not host:
        return False
    labels = [label for label in host.split('.') if label]
    if len(labels) < 2:
        return False
    return any(labels[-2].startswith(prefix) for prefix in BILIBILI_URL_HOST_PREFIXES)


CHEESE_SS_PATTERN = re.compile(r'cheese/play/ss(\d+)', re.IGNORECASE)
CHEESE_EP_PATTERN = re.compile(r'cheese/play/ep(\d+)', re.IGNORECASE)
CHEESE_SS_SHORTHAND = re.compile(r'^ss(\d+)$', re.IGNORECASE)
CHEESE_EP_SHORTHAND = re.compile(r'^ep(\d+)$', re.IGNORECASE)


def extract_cheese_ref(text) -> 'tuple[str | None, str | None]':
    """从任意文本中提取 B 站课堂引用，返回 ('season'|'episode'|None, id|None)。

    兼容：
      - 完整/移动端/分享落点链接：.../cheese/play/ss7344、.../cheese/play/ep279605
      - 直接简写：ss7344、ep279605
      - 短链重定向到第三方搜索页时，查询参数里嵌的 m.bilibili.com/cheese/play/ss7344
        （先 unquote 再匹配）
    """
    if not text:
        return (None, None)
    raw = str(text).strip()
    if not raw:
        return (None, None)
    m = CHEESE_SS_SHORTHAND.fullmatch(raw)
    if m:
        return ('season', m.group(1))
    m = CHEESE_EP_SHORTHAND.fullmatch(raw)
    if m:
        return ('episode', m.group(1))
    candidates = [raw]
    try:
        unquoted = urllib.parse.unquote(raw)
        if unquoted != raw:
            candidates.append(unquoted)
    except Exception:
        pass
    for value in candidates:
        m = CHEESE_SS_PATTERN.search(value)
        if m:
            return ('season', m.group(1))
        m = CHEESE_EP_PATTERN.search(value)
        if m:
            return ('episode', m.group(1))
    return (None, None)


def _has_direct_video_id(text: str) -> bool:
    """已有视频、课堂或番剧标识时，无需探测短链重定向。"""
    if extract_bangumi_ep(text) or extract_cheese_ref(text)[0]:
        return True
    if extract_bvid_and_page(text)[0]:
        return True
    if re.search(r'(?:^|[/=])av(\d+)(?=$|[/?&#])', text, re.IGNORECASE):
        return True
    return bool(re.fullmatch(r'\d+', text.strip()))


def extract_short_url_candidate(text: str) -> 'str | None':
    """从可能夹带前后文案的长文本中抠出 B 站短链（不写死单一域名）。"""
    match = SHORT_URL_PATTERN.search(text)
    if not match:
        return None
    candidate = match.group(0).rstrip(SHORT_URL_TRAILING_CHARS)
    return candidate or None


def _looks_like_url_or_short_path(text: str) -> bool:
    """http(s) 链接形态，或裸域名/短链路径形态（无协议头时后续补 https）。"""
    if re.match(r'^https?://\S+$', text, re.IGNORECASE):
        return True
    return bool(re.fullmatch(r'[A-Za-z0-9._-]+\.[A-Za-z]{2,}(?:/\S*)?', text))


def resolve_short_url(url: str) -> str:
    """按重定向落点把 B 站短链（b23 / bili2233 等家族）解析为规范 BV 长链。

    入口判定不再依赖单一域名白名单：
      1. 已能直接提取 BV / av（裸号、含 BV 的长链、av 号）→ 原样返回，零网络开销。
      2. 否则从文本中抠出短链候选（或输入本身即链接 / 裸域名形态），无协议头时补 https。
      3. 安全闸门：仅当待请求 host 命中 B 站域名家族特征才发起请求，第三方链接原样返回。
      4. 跟随重定向后按落点 URL 通用提取 BV 号与 p=N；若落点是课堂
         cheese/play/ss|ep（含第三方搜索页查询参数里嵌的课堂链接）则转规范课堂链接；
         落点无可用标识则原样返回落点。
    """
    text = str(url or '').strip()
    if not text:
        return url

    # 1) 已含 BV / av / 课堂 ss|ep：直接原样返回，不做任何网络请求。
    if _has_direct_video_id(text):
        return url

    # 2) 抠短链候选：优先从夹带文案的文本中提取，否则接受链接 / 裸域名形态。
    target_url = extract_short_url_candidate(text)
    if not target_url:
        if not _looks_like_url_or_short_path(text):
            return url
        target_url = text
    if not re.match(r'^https?://', target_url, re.IGNORECASE):
        target_url = 'https://' + target_url

    # 3) 安全闸门：只请求 B 站生态域名，第三方链接一律原样返回。
    try:
        target_host = urllib.parse.urlsplit(target_url).hostname or ''
    except ValueError:
        target_host = ''
    if not _is_bilibili_family_host(target_host):
        logging.debug(f"Skip short URL resolution for non-bilibili host: {target_host or target_url}")
        return url

    try:
        short_headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        }
        # Use stream=True inside a context manager to follow redirects and close the connection cleanly
        with requests.get(target_url, headers=short_headers, allow_redirects=True, timeout=10, stream=True) as resp:
            resolved = resp.url
        logging.info(f"Resolved short URL {target_url} to {resolved}")

        # 番剧落点保留 EP，交由视频入口查元数据；不消费追踪参数里的其他标识。
        if extract_bangumi_ep(resolved):
            return resolved

        # 课堂落点：b23.tv/TWueDXs → m.bilibili.com/cheese/play/ss7344（也可能落在
        # 第三方搜索页，查询参数里嵌着课堂链接，extract_cheese_ref 会 unquote 后识别）。
        cheese_ref = extract_cheese_ref(resolved)
        if cheese_ref[0]:
            kind, cheese_id = cheese_ref
            prefix = 'ss' if kind == 'season' else 'ep'
            canonical = f"{CHEESE_PLAY_BASE_URL}{prefix}{cheese_id}"
            if canonical != resolved:
                logging.info(f"Converted short URL target to {canonical}")
            return canonical

        bv_match = (
            re.search(r'bilibili\.com/(?:[^/?#]+/)*video/(BV[a-zA-Z0-9]+)', resolved, re.IGNORECASE)
            or re.search(r'[?&]bvid=(BV[a-zA-Z0-9]+)', resolved, re.IGNORECASE)
        )
        if bv_match:
            bvid = bv_match.group(1)
            page_match = re.search(r'[?&]p=(\d+)', resolved)
            page = int(page_match.group(1)) if page_match else 1
            canonical = f"{BILIBILI_VIDEO_BASE_URL}{bvid}" + (f"?p={page}" if page > 1 else "")
            if canonical != resolved:
                logging.info(f"Converted short URL target to {canonical}")
            return canonical
        return resolved
    except Exception as e:
        logging.error(f"Error resolving short URL {target_url}: {e}")
    return url

DANMAKU_VIEW_URL = "https://api.bilibili.com/x/v2/dm/web/view"
DANMAKU_SEGMENT_URL = "https://api.bilibili.com/x/v2/dm/web/seg.so"
DANMAKU_XML_URL = "https://api.bilibili.com/x/v1/dm/list.so"
DANMAKU_MERGE_WINDOW = 30


class DanmakuResult(list):
    """Keep the existing list contract while carrying collection/coverage information."""
    def __init__(self, lines, summary, *, total_segments, completed_segments, warnings,
                 timestamps=None):
        super().__init__(lines)
        self.summary = summary
        self.total_segments = total_segments
        self.completed_segments = completed_segments
        self.coverage_complete = total_segments > 0 and completed_segments == total_segments
        self.warnings = tuple(warnings)
        # v2.4.1：去重合并前的原始弹幕时间戳（保留重复以反映真实爆发密度）。
        self.timestamps = tuple(timestamps or ())


def _protobuf_fields(data):
    position = 0

    def varint():
        nonlocal position
        value = 0
        for shift in range(0, 70, 7):
            if position >= len(data):
                raise ValueError('truncated protobuf varint')
            byte = data[position]
            position += 1
            if shift == 63 and byte > 1:
                raise ValueError('protobuf varint overflow')
            value |= (byte & 127) << shift
            if not byte & 128:
                return value
        raise ValueError('invalid protobuf varint')

    while position < len(data):
        tag = varint()
        number, wire = tag >> 3, tag & 7
        if not number:
            raise ValueError('invalid protobuf field number')
        if wire == 0:
            value = varint()
        elif wire in (1, 2, 5):
            size = varint() if wire == 2 else (8 if wire == 1 else 4)
            end = position + size
            if end > len(data):
                raise ValueError('truncated protobuf field')
            value, position = data[position:end], end
        else:
            raise ValueError('unsupported protobuf wire type')
        yield number, wire, value


def _parse_danmaku_segment(data):
    entries = []
    for number, wire, value in _protobuf_fields(data):
        if number != 1 or wire != 2:
            continue
        fields = {(n, w): v for n, w, v in _protobuf_fields(value)}
        text = fields.get((7, 2), b'').decode('utf-8', errors='replace').strip()
        if not text:
            continue
        progress = fields.get((2, 0), 0)
        # progress 是 int32 毫秒；负值在 varint 中以补码表示。
        position = progress / 1000 if progress < (1 << 31) else None
        dmid = fields.get((12, 2), b'').decode('utf-8', errors='replace')
        dmid = dmid or str(fields.get((1, 0), 0))
        entries.append({'time': position, 'text': text, 'id': dmid if dmid != '0' else ''})
    return entries


def _parse_danmaku_xml(data):
    entries = []
    for item in ET.fromstring(data).findall('d'):
        if not item.text or not item.text.strip():
            continue
        fields = item.get('p', '').split(',')
        try:
            position = float(fields[0])
            if not math.isfinite(position) or position < 0:
                position = None
        except ValueError:
            position = None
        entries.append({'time': position, 'text': item.text.strip(),
                        'id': fields[7] if len(fields) > 7 and fields[7] != '0' else ''})
    return entries


def _normalize_danmaku(text):
    # 参考 pakku：全半角、空格、尾标点归一；保留原文用于输出。
    text = unicodedata.normalize('NFKC', text).casefold()
    text = re.sub(r'\s+', ' ', text).strip()
    text = re.sub(r'([\u3000-\u9fff]) (?=[\u3000-\u9fff])', r'\1', text)
    trimmed = text.rstrip(' .,，。!?！？…~～、') or text
    # 常见刷屏表达；数字组成的其他正文仍按原值比较。
    if re.fullmatch(r'6{3,}', trimmed):
        return '666'
    if re.fullmatch(r'23{2,}', trimmed):
        return '233'
    return trimmed


def _one_edit_apart(left, right):
    """Conservative near-duplicate matching for longer text (at most one edit)."""
    if min(len(left), len(right)) < 10 or abs(len(left) - len(right)) > 1:
        return False
    # 数值和否定词变化可能改变立场，交给独立组保留。
    if re.findall(r'\d+|[不没无未非莫别]|\b(?:not|no|never)\b', left) != re.findall(
            r'\d+|[不没无未非莫别]|\b(?:not|no|never)\b', right):
        return False
    if len(left) > len(right):
        left, right = right, left
    for index, (a, b) in enumerate(zip(left, right)):
        if a != b:
            return (left[index + 1:] == right[index + 1:] if len(left) == len(right)
                    else left[index:] == right[index + 1:])
    return True


def _merge_danmaku(entries):
    groups, active, seen_ids = [], deque(), set()
    exact, fuzzy = defaultdict(set), defaultdict(set)

    def keys(text):
        return {(len(text), 'head', text[:2]), (len(text), 'tail', text[-2:])}

    for entry in sorted(entries, key=lambda e: (e['time'] is None, e['time'] or 0)):
        if entry['id']:
            if entry['id'] in seen_ids:
                continue
            seen_ids.add(entry['id'])
        position, text = entry['time'], _normalize_danmaku(entry['text'])
        # 时间缺失时保留独立项，避免把未知时间的事件合并到一起。
        if position is not None:
            while active and position - groups[active[0]]['start'] > DANMAKU_MERGE_WINDOW:
                old = active.popleft()
                old_text = groups[old]['normalized']
                exact[old_text].discard(old)
                if not exact[old_text]:
                    del exact[old_text]
                for key in keys(old_text):
                    fuzzy[key].discard(old)
                    if not fuzzy[key]:
                        del fuzzy[key]
            candidates = set(exact.get(text, ()))
            if not candidates and 10 <= len(text) <= 80:
                for size in range(len(text) - 1, len(text) + 2):
                    for side, part in [('head', text[:2]), ('tail', text[-2:])]:
                        candidates.update(fuzzy.get((size, side, part), ()))
                candidates = {i for i in candidates if _one_edit_apart(text, groups[i]['normalized'])}
            if candidates:
                group = groups[min(candidates)]
                group['end'] = position
                group['count'] += 1
                continue
        index = len(groups)
        groups.append({'start': position, 'end': position, 'text': entry['text'],
                       'normalized': text, 'count': 1})
        if position is not None:
            active.append(index)
            exact[text].add(index)
            if 9 <= len(text) <= 81:
                for key in keys(text):
                    fuzzy[key].add(index)
    return groups


def _danmaku_timestamp(position):
    if position is None:
        return '时间未知'
    minutes, seconds = divmod(int(position), 60)
    hours, minutes = divmod(minutes, 60)
    return f'{hours:02d}:{minutes:02d}:{seconds:02d}' if hours else f'{minutes:02d}:{seconds:02d}'


def fetch_danmaku(cid: str, num: int, headers: dict, *, duration: int | None = None, bvid: str | None = None) -> list:
    """Fetch all available segments, merge nearby duplicates, then uniformly sample groups."""
    if not cid or num <= 0:
        return []
    entries, warnings, failed = [], [], []
    total = completed = 0
    deadline = time.monotonic() + 40

    def valid_duration(value):
        return type(value) is int and 0 < value <= 10**7

    def get_bytes(url, params):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('danmaku collection time budget exhausted')
        response = requests.get(url, params=params, headers=headers, timeout=(3, min(8, remaining)))
        response.raise_for_status()
        return response.content

    try:
        metadata = get_bytes(DANMAKU_VIEW_URL, {'type': 1, 'oid': cid})
        config = next((v for n, w, v in _protobuf_fields(metadata) if n == 4 and w == 2), None)
        if config is None:
            raise ValueError('missing danmaku segment configuration')
        segment_config = {n: v for n, w, v in _protobuf_fields(config) if w == 0}
        total = segment_config.get(2, 0)
        # 部分视频固定返回 100 段，优先使用已取得的分 P 时长校正。
        if total == 100 and not valid_duration(duration) and bvid:
            try:
                payload = json.loads(get_bytes(PAGELIST_API_URL, {'bvid': bvid}))
                pages = payload.get('data') if payload.get('code') == 0 else None
                if not isinstance(pages, list):
                    raise ValueError('invalid pagelist response')
                duration = next((item.get('duration') for item in pages if isinstance(item, dict)
                                 and str(item.get('cid')) == cid), None)
            except (requests.RequestException, TimeoutError, ValueError, AttributeError) as error:
                logging.warning('Could not refine danmaku segment count for CID %s: %s', cid, error)
        if total == 100 and valid_duration(duration):
            segment_ms = segment_config.get(1, 360000)
            if segment_ms > 0:
                total = math.ceil(duration * 1000 / segment_ms)
        if not 1 <= total <= 1000:
            raise ValueError('invalid danmaku segment count')

        def fetch_segment(index):
            try:
                data = get_bytes(DANMAKU_SEGMENT_URL, {'type': 1, 'oid': cid, 'segment_index': index})
                return _parse_danmaku_segment(data), None
            except Exception as error:
                logging.warning('Danmaku segment %s/%s failed: %s', index, total, error)
                return [], index

        with ThreadPoolExecutor(max_workers=4) as executor:
            for segment_entries, failure in executor.map(fetch_segment, range(1, total + 1)):
                entries.extend(segment_entries)
                if failure is None:
                    completed += 1
                else:
                    failed.append(failure)
        if failed:
            warnings.append(f'分段弹幕仅完成 {completed}/{total} 段，覆盖可能不完整')
    except Exception as error:
        logging.warning('Segmented danmaku unavailable for CID %s: %s', cid, error)
        warnings.append('分段接口不可用，使用旧接口弹幕池，覆盖可能不完整')

    if not total or failed or not completed:
        try:
            # 旧接口只补充缺失数据；同一时间/正文已在分段中出现的内容跳过。
            response = requests.get(DANMAKU_XML_URL, params={'oid': cid}, headers=headers, timeout=8)
            response.raise_for_status()
            existing = {(e['time'], e['text']) for e in entries}
            entries.extend(e for e in _parse_danmaku_xml(response.content)
                           if (e['time'], e['text']) not in existing)
        except Exception as error:
            logging.warning('XML danmaku fallback failed for CID %s: %s', cid, error)
            warnings.append('旧接口补充获取失败')

    groups = _merge_danmaku(entries)
    # v2.4.1：保留去重合并前的原始时间戳（仅有效数值时间），供轨 1 计算弹幕时间密度。
    raw_timestamps = sorted(
        float(entry['time']) for entry in entries
        if isinstance(entry.get('time'), (int, float))
        and math.isfinite(float(entry['time'])) and float(entry['time']) >= 0
    )
    selected = random.sample(groups, num) if len(groups) > num else groups
    selected = sorted(selected, key=lambda g: (g['start'] is None, g['start'] or 0))
    lines = []
    for group in selected:
        stamp = _danmaku_timestamp(group['start'])
        if group['end'] is not None and int(group['end']) != int(group['start']):
            stamp += '~' + _danmaku_timestamp(group['end'])
        count = f" （合并 {group['count']} 条）" if group['count'] > 1 else ''
        lines.append(f"[{stamp}] {group['text']}{count}")
    coverage = f'已读取全部 {total} 段当前可用弹幕' if completed == total and total else '已读取可用弹幕'
    summary = f'{coverage}：获取 {len(entries)} 条，去重合并后 {len(groups)} 组，等概率随机选取 {len(lines)} 组，按视频时间排序。'
    if warnings:
        summary += '\n提示：' + '；'.join(warnings) + '。'
    return DanmakuResult(lines, summary, total_segments=total, completed_segments=completed,
                         warnings=warnings, timestamps=raw_timestamps)

def fetch_comments(aid: str, num: int, headers: dict) -> list:
    """Fetches hot comments for a given aid."""
    if not aid or num <= 0:
        return []
    try:
        logging.info(f"Fetching up to {num} hot comments for AID: {aid}")
        params = {'type': 1, 'oid': aid, 'sort': 2}  # sort=2 fetches hot comments
        resp = requests.get("https://api.bilibili.com/x/v2/reply", params=params, headers=headers, timeout=10)
        data = resp.json()
        comments_list = []
        if data.get('code') == 0 and data.get('data', {}).get('replies'):
            for reply in data['data']['replies']:
                msg = reply.get('content', {}).get('message')
                user = reply.get('member', {}).get('uname', 'Unknown')
                likes = reply.get('like', 0)
                if msg:
                    comments_list.append(f"{user}(👍{likes}): {msg}")
                if len(comments_list) >= num:
                    break
        return comments_list
    except Exception as e:
        logging.error(f"Error fetching comments: {e}")
        return []

def fetch_videoshot(bvid: str, aid: str, cid: str, headers: dict) -> dict:
    """Fetches videoshot (snapshots) metadata for a given video."""
    try:
        logging.info(f"Fetching videoshot for BVID: {bvid}, AID: {aid}, CID: {cid}")
        params = {
            'bvid': bvid,
            'aid': aid,
            'cid': cid,
            'index': 1
        }
        resp = requests.get("https://api.bilibili.com/x/player/videoshot", params=params, headers=headers, timeout=10)
        data = resp.json()
        if data.get('code') == 0:
            return data.get('data', {})
        else:
            logging.warning(f"Videoshot API returned error {data.get('code')}: {data.get('message')}")
    except Exception as e:
        logging.error(f"Error fetching videoshot: {e}")
    return {}
    
def get_dash_streams(bvid: str, cid: str, headers: dict, quality: str = 'scan') -> tuple:
    """一次 playurl 请求同时取视频流与最低码率音频流，绝不硬拉 4K。

    返回 (video_url, width, height, audio_url)。
    """
    params = {'bvid': bvid, 'cid': cid, 'fnval': 16, 'fourk': 0,
              'qn': 80 if quality == 'hd' else 64}
    try:
        img_key, sub_key = getWbiKeys(headers)
        if img_key and sub_key:
            params = encWbi(dict(params), img_key, sub_key)
    except Exception as exc:
        logging.warning(f"WBI signing for playurl skipped: {exc}")

    api_host = ''.join(('https', '://', 'api.', 'bilibili.', 'com'))
    data = None
    for path_part in ('/x/player/wbi/playurl', '/x/player/playurl'):
        endpoint = api_host + path_part
        try:
            resp = requests.get(endpoint, params=params, headers=headers, timeout=12)
            payload = resp.json()
            if payload.get('code') == 0:
                data = payload.get('data') or {}
                break
            logging.warning(f"playurl {endpoint} code={payload.get('code')} msg={payload.get('message')}")
        except Exception as exc:
            logging.warning(f"playurl {endpoint} failed: {exc}")
    if not data:
        return None, 0, 0, None

    dash = data.get('dash') or {}
    videos = dash.get('video') or []
    audios = dash.get('audio') or []
    audio_url = None
    if audios:
        best_a = min(audios, key=lambda a: a.get('bandwidth') or 0)
        audio_url = best_a.get('baseUrl') or best_a.get('base_url')

    if not videos:
        durl = data.get('durl') or []
        if durl and durl[0].get('url'):
            return durl[0]['url'], int(data.get('width') or 0), int(data.get('height') or 0), None
        return None, 0, 0, audio_url

    def _h(v):
        try:
            return int(v.get('height') or 0)
        except (TypeError, ValueError):
            return 0

    if quality == 'hd':
        # 竖屏 1080P 的高度是 1920，按短边选档。
        def short_edge(v):
            return min(_h(v), int(v.get('width') or _h(v)))
        pool = [v for v in videos if 0 < short_edge(v) <= 1080]
        best = (max(pool, key=lambda v: (short_edge(v), v.get('bandwidth') or 0))
                if pool else min(videos, key=short_edge))
    else:
        pool = [v for v in videos if 240 <= _h(v) <= 480]
        if not pool:
            pool = [v for v in videos if _h(v) <= 720]
        if not pool:
            pool = videos
        best = min(pool, key=lambda v: (abs(_h(v) - 360), v.get('bandwidth') or 0))

    url = best.get('baseUrl') or best.get('base_url')
    width = int(best.get('width') or 0)
    height = _h(best)
    logging.info(f"playurl[{quality}] -> {width}x{height} bw={best.get('bandwidth')} audio={bool(audio_url)}")
    return url, width, height, audio_url


def get_video_stream_url(bvid: str, cid: str, headers: dict, quality: str = 'scan') -> tuple:
    """兼容旧签名：返回 (video_url, width, height)。"""
    url, width, height, _ = get_dash_streams(bvid, cid, headers, quality=quality)
    return url, width, height


def extract_stream_frame(stream_url: str, timestamp: float, out_path: str, headers: dict,
                         timeout: int = 30) -> str | None:
    """从指定流地址抽单帧。调用方负责复用 stream_url，避免重复打 playurl。"""
    ffmpeg_cmd = get_ffmpeg_path()
    if ffmpeg_cmd == 'ffmpeg' and not shutil.which('ffmpeg'):
        logging.warning("ffmpeg not found, cannot extract frame")
        return None
    referer = headers.get('Referer', 'https://www.bilibili.com/')
    user_agent = headers.get('User-Agent', 'Mozilla/5.0')
    cmd = [
        ffmpeg_cmd, '-y', '-loglevel', 'error',
        '-headers', f"Referer: {referer}\r\nUser-Agent: {user_agent}\r\n",
        '-ss', str(max(0.0, float(timestamp))),
        '-i', stream_url,
        '-frames:v', '1',
        '-q:v', '2',
        out_path
    ]
    try:
        kwargs = {'capture_output': True, 'timeout': timeout}
        if os.name == 'nt':
            kwargs['creationflags'] = 0x08000000  # CREATE_NO_WINDOW
        result = subprocess.run(cmd, **kwargs)
        if result.returncode == 0 and os.path.exists(out_path) and os.path.getsize(out_path) > 0:
            return out_path
        stderr = (result.stderr or b'').decode('utf-8', errors='ignore')[:300]
        logging.error(f"ffmpeg frame extract failed (rc={result.returncode}): {stderr}")
    except subprocess.TimeoutExpired:
        logging.error(f"ffmpeg frame extract timed out after {timeout}s")
    except Exception as e:
        logging.error(f"Error running ffmpeg frame extract: {e}")
    return None


def fetch_hd_snapshot(bvid: str, cid: str, timestamp: float, img_dir: str, headers: dict,
                      stream_url: str | None = None) -> str | None:
    """兼容旧调用：单帧抽帧。stream_url 可由调用方复用，避免重复打 playurl。"""
    if not stream_url:
        stream_url, _, _ = get_video_stream_url(bvid, cid, headers, quality='hd')
    if not stream_url:
        logging.warning("Failed to get video stream URL")
        return None
    out_path = os.path.join(img_dir, f"hd_snapshot_{bvid}_{int(timestamp)}s.jpg")
    return extract_stream_frame(stream_url, timestamp, out_path, headers, timeout=30)


class PbpResult(str):
    """字符串子类：对外文本回执保持完全兼容，额外携带 pbp 原始热度曲线。

    events 为 events.default 原始序列，step_sec 为采样步长（秒）；
    peaks 为已解析的峰值秒数。轨 1 消费 events/step_sec，普通调用仍按字符串使用。
    """
    def __new__(cls, text, *, events=(), step_sec=1.0, peaks=()):
        obj = super().__new__(cls, text)
        cleaned = []
        for value in events or ():
            try:
                number = float(value)
            except (TypeError, ValueError):
                continue
            if math.isfinite(number):
                cleaned.append(max(0.0, number))
        obj.events = tuple(cleaned)
        try:
            obj.step_sec = float(step_sec)
        except (TypeError, ValueError):
            obj.step_sec = 1.0
        obj.peaks = tuple(float(p) for p in (peaks or ()))
        return obj


def fetch_pbp(cid: str, aid: str = None, bvid: str = None) -> str:
    """获取高能进度条数据并返回弹幕最集中的时间点（v2.4.1 起附带原始曲线）。"""
    try:
        logging.info(f"Fetching PBP data for CID: {cid}")
        params = {'cid': cid}
        if aid: params['aid'] = aid
        if bvid: params['bvid'] = bvid
        
        headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Referer': 'https://www.bilibili.com/'
        }
        
        resp = requests.get(PBP_API_URL, params=params, headers=headers, timeout=10)
        data = resp.json()
        
        # 检查是否为有效数据（排除空壳响应）
        if not data or not data.get('events') or not data.get('events', {}).get('default'):
            logging.info("PBP data is empty or invalid, skipping.")
            return PbpResult("")

        if data.get('events', {}).get('default'):
            events = data['events']['default']
            step = data.get('step_sec', 1) or 1
            
            # 找出局部峰值并排序
            peaks = []
            for i in range(1, len(events) - 1):
                if events[i] > events[i-1] and events[i] > events[i+1] and events[i] > 0:
                    peaks.append((i * step, events[i]))
            
            # 如果没有局部峰值，退而求其次找最高点
            if not peaks:
                indexed_events = list(enumerate(events))
                sorted_events = sorted(indexed_events, key=lambda x: x[1], reverse=True)
                peaks = [(idx * step, val) for idx, val in sorted_events[:5] if val > 0]
            else:
                # 按热度排序并取前 5
                peaks = sorted(peaks, key=lambda x: x[1], reverse=True)[:5]
                # 按时间排序回原序
                peaks = sorted(peaks, key=lambda x: x[0])
            
            text = ""
            if peaks:
                points_str = ", ".join([f"{p[0]}s({int(p[1])})" for p in peaks])
                text = f"\n【高能时刻(秒/热度)】: {points_str}"
            return PbpResult(text, events=events, step_sec=step,
                             peaks=[p[0] for p in peaks])
        return PbpResult("")
    except Exception as e:
        logging.error(f"Error fetching PBP: {e}")
        return PbpResult("")


def sanitize_filename(name: str, max_length: int = 80) -> str:
    """
    将外部文本清洗为安全的 Windows 文件名/目录名。

    除 Windows 禁用字符外，同时移除控制字符、替换所有空白，并规避
    尾随点/空格、保留设备名和过长路径段。截断时附加摘要以降低重名风险。
    """
    import unicodedata
    original = unicodedata.normalize('NFC', str(name or ""))
    # Windows 禁止 ASCII 控制字符及 \ / : * ? " < > |。
    safe_name = re.sub(r'[\x00-\x1f\\/:*?"<>|]', '_', original)
    # 不让标题中的普通空格、制表符或换行进入目录名。
    safe_name = re.sub(r'\s+', '_', safe_name)
    safe_name = re.sub(r'_+', '_', safe_name).strip(' ._')

    # Windows 设备名即使带扩展名也不可作为文件或目录名。
    reserved_names = {
        'CON', 'PRN', 'AUX', 'NUL',
        *(f'COM{i}' for i in range(1, 10)),
        *(f'LPT{i}' for i in range(1, 10)),
    }
    if not safe_name or safe_name in {'.', '..'}:
        safe_name = 'untitled'
    if safe_name.split('.', 1)[0].upper() in reserved_names:
        safe_name = f'_{safe_name}'

    max_length = max(16, min(int(max_length), 120))
    if len(safe_name) > max_length:
        digest = md5(original.encode('utf-8', errors='replace')).hexdigest()[:10]
        safe_name = f"{safe_name[:max_length - len(digest) - 1].rstrip(' ._')}_{digest}"

    return safe_name.rstrip(' .') or 'untitled'

def _snapshot_root() -> str:
    root = get_config_priority('PROJECT_BASE_PATH', ['PROJECT_BASE_PATH'])
    if not root:
        root = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..')
    return os.path.abspath(os.path.join(root, 'image', 'bilibili'))


def get_accessible_url(local_path: str, include_key: bool = False) -> str | None:
    """只给出图床内的快照路径。保留旧参数，回执始终省略凭据和本机路径。"""
    folder = os.path.realpath(_snapshot_root())
    try:
        relative = os.path.relpath(os.path.realpath(local_path), folder).replace('\\', '/')
    except (OSError, ValueError):
        return None
    if relative == '..' or relative.startswith('../'):
        return None
    return '/images/bilibili/' + urllib.parse.quote(relative, safe='/')


# ---------- 视觉取样工具（统一入口：cover / points / range / overview） ----------

_TIME_RE = re.compile(r'^\d+(?:\.\d+)?$')
_HMS_RE = re.compile(r'^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$')
_GRID_FONT_CANDIDATES = (
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    'C:/Windows/Fonts/arialbd.ttf',
    'C:/Windows/Fonts/arial.ttf',
)
GRID_MAX_WIDTH = 1280
GRID_MIN_SPAN_FOR_SHEET = 15.0
SUBTITLE_TEXT_LIMIT = 15000
AUTO_OVERVIEW_MAX_DURATION = 300  # 无雪碧图时默认自动走轨 2 的安全时长上限（秒）


def parse_time_token(token) -> float | None:
    """把 "10" / "1:30" / "01:02:03.5" 解析成秒；失败返回 None。"""
    text = str(token or '').strip()
    if not text:
        return None
    if _TIME_RE.match(text):
        try:
            return float(text)
        except ValueError:
            return None
    m = _HMS_RE.match(text)
    if not m:
        return None
    try:
        return int(m.group(1) or 0) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    except ValueError:
        return None


def format_timecode(seconds) -> str:
    try:
        total = int(max(0.0, float(seconds)))
    except (TypeError, ValueError):
        return '??:??'
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    return f'{h:02d}:{m:02d}:{s:02d}' if h else f'{m:02d}:{s:02d}'


def parse_snapshot_spec(raw) -> dict:
    """解析 snapshots 参数，返回 {mode, points?, start?, end?}。

    mode: cover | overview | range | points | None
    """
    if isinstance(raw, (list, tuple)):
        tokens = [str(x).strip() for x in raw if str(x).strip()]
    else:
        tokens = [s.strip() for s in str(raw or '').split(',') if s.strip()]
    if not tokens:
        return {'mode': None}
    lowered = [t.lower() for t in tokens]
    if any(t in ('none', 'off', 'false', '无') for t in lowered):
        return {'mode': 'none'}
    if any(t in ('cover', '封面') for t in lowered):
        return {'mode': 'cover'}
    if any(t in ('all', 'overview', 'full', '全片') for t in lowered):
        return {'mode': 'overview'}
    for t in tokens:
        if t.startswith('-'):
            continue
        m = re.match(r'^(.+?)\s*[-~]\s*(.+)$', t)
        if not m:
            continue
        a = parse_time_token(m.group(1))
        b = parse_time_token(m.group(2))
        if a is not None and b is not None and b > a:
            return {'mode': 'range', 'start': a, 'end': b}
    points = [p for p in (parse_time_token(t) for t in tokens) if p is not None]
    if points:
        return {'mode': 'points', 'points': points}
    return {'mode': None}


def resolve_image_dir(bvid: str, video_title: str | None = None) -> str:
    """统一解析图片落盘目录，带回退，防止路径逃逸。"""
    bilibili_root = _snapshot_root()
    safe_directory = sanitize_filename(bvid, max_length=64)
    img_dir = os.path.abspath(os.path.join(bilibili_root, safe_directory))
    try:
        if os.path.commonpath([img_dir, bilibili_root]) != bilibili_root:
            raise ValueError('escaped root')
    except Exception:
        logging.error(f'Rejected unsafe snapshot directory for {video_title!r}')
        img_dir = os.path.join(bilibili_root, bvid)
    try:
        os.makedirs(img_dir, exist_ok=True)
    except Exception as exc:
        logging.error(f'Error creating image directory {img_dir}: {exc}')
        img_dir = os.path.join(bilibili_root, bvid)
        os.makedirs(img_dir, exist_ok=True)
    return img_dir


def _load_grid_font(size: int):
    from PIL import ImageFont
    for path in _GRID_FONT_CANDIDATES:
        try:
            if os.path.isfile(path):
                return ImageFont.truetype(path, size)
        except Exception:
            continue
    try:
        return ImageFont.load_default()
    except Exception:
        return None


def compose_timeline_grid(frames, out_path: str, max_width: int = GRID_MAX_WIDTH) -> tuple | None:
    """把 [(秒, 图片路径)] 拼成带 rXcY 与时间码角标的等宽网格图。"""
    from PIL import ImageDraw
    usable = [(t, p) for t, p in frames if p and os.path.isfile(p) and os.path.getsize(p) > 0]
    if not usable:
        return None
    n = len(usable)
    columns = 4 if n >= 9 else 3 if n >= 5 else 2 if n >= 3 else 1
    columns = max(1, min(columns, n))
    rows = math.ceil(n / columns)
    gap = 6
    cell_w = max(120, (max_width - gap * (columns + 1)) // columns)
    try:
        with Image.open(usable[0][1]) as probe:
            pw, ph = probe.size
        ratio = (ph / pw) if pw else 0.5625
    except Exception:
        ratio = 0.5625
    cell_h = max(60, int(cell_w * ratio))
    label_h = max(18, cell_w // 14)
    total_w = gap + columns * (cell_w + gap)
    total_h = gap + rows * (cell_h + label_h + gap)
    canvas = Image.new('RGB', (total_w, total_h), (18, 18, 20))
    draw = ImageDraw.Draw(canvas)
    font = _load_grid_font(max(11, label_h - 5))
    for idx, (ts, frame_path) in enumerate(usable):
        row, col = divmod(idx, columns)
        x = gap + col * (cell_w + gap)
        y = gap + row * (cell_h + label_h + gap)
        try:
            with Image.open(frame_path) as im:
                im = im.convert('RGB')
                im.thumbnail((cell_w, cell_h))
                canvas.paste(im, (x + (cell_w - im.width) // 2, y + (cell_h - im.height) // 2))
        except Exception as exc:
            logging.warning(f'grid cell load failed for {frame_path}: {exc}')
        label = f'r{row + 1}c{col + 1} [{format_timecode(ts)}]'
        try:
            draw.text((x + 2, y + cell_h + 2), label, fill=(236, 236, 242), font=font)
        except Exception:
            pass
    if canvas.width > max_width:
        scale = max_width / canvas.width
        canvas = canvas.resize((max_width, max(1, int(canvas.height * scale))), Image.LANCZOS)
    canvas.save(out_path, 'JPEG', quality=86)
    return canvas.size


def sample_stream_batch(stream_url: str, start: float, end: float, count: int,
                        img_dir: str, bvid: str, headers: dict,
                        tag: str = 'grid', timeout: int = 60) -> list:
    """单次 ffmpeg 调用批量抽帧：一次连接完成全部取样，彻底规避 CDN 逐帧限流。"""
    if not stream_url or count < 1 or end <= start:
        return []
    ffmpeg_cmd = get_ffmpeg_path()
    if ffmpeg_cmd == 'ffmpeg' and not shutil.which('ffmpeg'):
        logging.warning('ffmpeg not found, cannot batch sample')
        return []
    os.makedirs(img_dir, exist_ok=True)

    span = float(end) - float(start)
    fps = max(count / span, 0.01)
    prefix = os.path.join(img_dir, f'{tag}_{bvid}_{int(time.time() * 1000)}')
    referer = headers.get('Referer', 'https://www.bilibili.com/')
    user_agent = headers.get('User-Agent', 'Mozilla/5.0')
    cmd = [
        ffmpeg_cmd, '-y', '-loglevel', 'error',
        '-headers', f"Referer: {referer}\r\nUser-Agent: {user_agent}\r\n",
        '-ss', str(max(0.0, float(start))),
        '-t', str(span),
        '-i', stream_url,
        '-vf', f'fps={fps:.6f}',
        '-frames:v', str(int(count)),
        '-q:v', '2',
        f'{prefix}_%03d.jpg',
    ]
    try:
        kwargs = {'capture_output': True, 'timeout': timeout}
        if os.name == 'nt':
            kwargs['creationflags'] = 0x08000000
        result = subprocess.run(cmd, **kwargs)
        if result.returncode != 0:
            stderr = (result.stderr or b'').decode('utf-8', errors='ignore')[:300]
            logging.warning(f'batch sample rc={result.returncode}: {stderr}')
            return []
    except subprocess.TimeoutExpired:
        logging.warning(f'batch sample timed out after {timeout}s')
        return []
    except Exception as exc:
        logging.warning(f'batch sample error: {exc}')
        return []

    produced = sorted(f for f in os.listdir(img_dir)
                      if f.startswith(os.path.basename(prefix)) and f.endswith('.jpg'))
    frames = []
    for idx, name in enumerate(produced):
        full = os.path.join(img_dir, name)
        if not os.path.isfile(full) or os.path.getsize(full) <= 0:
            continue
        ts = round(float(start) + idx * span / max(1, count), 3)
        frames.append((ts, full))
    if not frames:
        logging.warning('batch sample produced no frames')
    return frames


def sample_stream_frames(stream_url: str, times, img_dir: str, bvid: str, headers: dict,
                         tag: str = 'grid', workers: int = 4, timeout: int = 25) -> list:
    """并发从同一条流里抽多帧，共享 stream_url 避免重复打 playurl。"""
    if not stream_url or not times:
        return []
    os.makedirs(img_dir, exist_ok=True)

    def _one(ts):
        out = os.path.join(img_dir, f'{tag}_{bvid}_{int(round(float(ts) * 1000))}ms.jpg')
        if os.path.isfile(out) and os.path.getsize(out) > 0:
            return float(ts), out
        return float(ts), extract_stream_frame(stream_url, float(ts), out, headers, timeout=timeout)

    collected = []
    missing = []
    try:
        with ThreadPoolExecutor(max_workers=max(1, min(workers, len(times)))) as ex:
            for ts, frame_path in ex.map(_one, list(times)):
                if frame_path:
                    collected.append((ts, frame_path))
                else:
                    missing.append(ts)
    except Exception as exc:
        logging.warning(f'sample_stream_frames failed: {exc}')

    # B 站 CDN 会对同 IP 短时高频 range 请求返回 403，失败项串行退避重试一轮。
    if missing:
        logging.warning(f'frame retry for {len(missing)} item(s) after failure')
        for ts in missing:
            time.sleep(0.35)
            out = os.path.join(img_dir, f'{tag}_{bvid}_{int(round(float(ts) * 1000))}ms.jpg')
            frame_path = extract_stream_frame(stream_url, float(ts), out, headers, timeout=timeout)
            if frame_path:
                collected.append((ts, frame_path))

    collected.sort(key=lambda x: x[0])
    return collected


def slice_videoshot(shot_data: dict, times, img_dir: str, bvid: str, tag: str = 'sheet') -> list:
    """按时间点从 B 站 videoshot 雪碧图裁切，返回实际命中时间与路径。"""
    index_list = (shot_data or {}).get('index') or []
    image_urls = (shot_data or {}).get('image') or []
    if not index_list or not image_urls or not times:
        return []
    x_len = max(1, int(shot_data.get('img_x_len') or 10))
    y_len = max(1, int(shot_data.get('img_y_len') or 10))
    x_size = max(1, int(shot_data.get('img_x_size') or 160))
    y_size = max(1, int(shot_data.get('img_y_size') or 90))
    per_sheet = max(1, x_len * y_len)
    os.makedirs(img_dir, exist_ok=True)
    sheet_cache = {}
    out = []
    used_idx = set()
    for target in times:
        best_i, best_d = 0, float('inf')
        for i, ts in enumerate(index_list):
            if i in used_idx:
                continue  # 雪碧图索引粒度粗，避免多格撞同一张预览帧
            try:
                d = abs(float(ts) - float(target))
            except (TypeError, ValueError):
                continue
            if d < best_d:
                best_d, best_i = d, i
        try:
            actual = float(index_list[best_i])
        except (TypeError, ValueError, IndexError):
            continue
        used_idx.add(best_i)
        sheet_idx, pos = divmod(best_i, per_sheet)
        if sheet_idx >= len(image_urls):
            continue
        row, col = divmod(pos, x_len)
        url = image_urls[sheet_idx]
        if url.startswith('//'):
            url = 'https:' + url
        if sheet_idx not in sheet_cache:
            try:
                resp = requests.get(url, timeout=15)
                resp.raise_for_status()
                sheet_cache[sheet_idx] = Image.open(io.BytesIO(resp.content)).convert('RGB')
            except Exception as exc:
                logging.warning(f'videoshot sheet {sheet_idx} download failed: {exc}')
                continue
        sheet = sheet_cache[sheet_idx]
        box = (col * x_size, row * y_size, (col + 1) * x_size, (row + 1) * y_size)
        if box[2] > sheet.width or box[3] > sheet.height:
            continue
        frame_path = os.path.join(img_dir, f'{tag}_{bvid}_{int(round(actual))}s.jpg')
        try:
            sheet.crop(box).save(frame_path, 'JPEG', quality=88)
        except Exception as exc:
            logging.warning(f'videoshot crop save failed: {exc}')
            continue
        out.append((actual, frame_path))
    out.sort(key=lambda x: x[0])
    return out


_VISION_ENGINE_CACHE = None
_VISION_ENGINE_TRIED = False


def _get_vision_engine():
    global _VISION_ENGINE_CACHE, _VISION_ENGINE_TRIED
    if not _VISION_ENGINE_TRIED:
        _VISION_ENGINE_TRIED = True
        try:
            script_dir = os.path.dirname(os.path.abspath(__file__))
            if script_dir not in sys.path:
                sys.path.insert(0, script_dir)
            import vision_engine as ve
            _VISION_ENGINE_CACHE = ve
        except Exception as exc:
            logging.warning(f"vision_engine unavailable, falling back to uniform grid: {exc}")
            _VISION_ENGINE_CACHE = None
    return _VISION_ENGINE_CACHE


def _parse_pbp_peaks(pbp_text) -> list:
    """从 PbpResult 结构化属性或纯文本回执中解析峰值秒数（保持旧文本兼容）。"""
    structured = getattr(pbp_text, 'peaks', None)
    if structured:
        return [float(p) for p in structured]
    if not pbp_text:
        return []
    return [float(m.group(1)) for m in re.finditer(r'(\d+(?:\.\d+)?)s\(', str(pbp_text))]


def slice_videoshot_smart(shot_data: dict, start: float, end: float, target: int,
                          img_dir: str, bvid: str, pbp_peaks: list | None = None,
                          pbp_curve: list | tuple | None = None, pbp_step: float | None = None,
                          danmaku_times: list | tuple | None = None,
                          tag: str = 'smart_sheet') -> dict | None:
    """全量扫描区间内雪碧图，剔除黑屏/低方差废帧并按视觉差异择优。"""
    ve = _get_vision_engine()
    if ve is None:
        return None
    index_list = (shot_data or {}).get('index') or []
    image_urls = (shot_data or {}).get('image') or []
    if not index_list or not image_urls:
        return None
    x_len = max(1, int(shot_data.get('img_x_len') or 10))
    y_len = max(1, int(shot_data.get('img_y_len') or 10))
    x_size = max(1, int(shot_data.get('img_x_size') or 160))
    y_size = max(1, int(shot_data.get('img_y_size') or 90))
    per_sheet = max(1, x_len * y_len)

    cand_indices = []
    for i, ts in enumerate(index_list):
        try:
            t_val = float(ts)
        except (TypeError, ValueError):
            continue
        if start - 1.0 <= t_val <= end + 1.0:
            cand_indices.append((i, t_val))
    if not cand_indices:
        return None

    sheet_cache = {}
    candidates = []
    for idx, t_val in cand_indices:
        sheet_idx, pos = divmod(idx, per_sheet)
        if sheet_idx >= len(image_urls):
            continue
        if sheet_idx not in sheet_cache:
            url = image_urls[sheet_idx]
            if url.startswith('//'):
                url = ''.join(('https', ':')) + url
            try:
                resp = requests.get(url, timeout=15)
                resp.raise_for_status()
                sheet_cache[sheet_idx] = Image.open(io.BytesIO(resp.content)).convert('RGB')
            except Exception as exc:
                logging.warning(f'videoshot sheet {sheet_idx} download failed: {exc}')
                sheet_cache[sheet_idx] = None
        sheet = sheet_cache.get(sheet_idx)
        if sheet is None:
            continue
        row, col = divmod(pos, x_len)
        box = (col * x_size, row * y_size, (col + 1) * x_size, (row + 1) * y_size)
        if box[2] > sheet.width or box[3] > sheet.height:
            continue
        candidates.append((t_val, sheet.crop(box)))

    if not candidates:
        return None

    res = ve.select_smart_sprites(
        candidates, target=target, pbp_peaks=pbp_peaks, duration=end - start,
        pbp_curve=pbp_curve, pbp_step=pbp_step, danmaku_times=danmaku_times,
    )
    os.makedirs(img_dir, exist_ok=True)
    frames = []
    for t_val, im in res.get('selected') or []:
        frame_path = os.path.join(img_dir, f'{tag}_{bvid}_{int(round(t_val))}s.jpg')
        try:
            im.save(frame_path, 'JPEG', quality=88)
            frames.append((t_val, frame_path))
        except Exception as exc:
            logging.warning(f'smart sprite save failed: {exc}')
    if not frames:
        return None
    frames.sort(key=lambda x: x[0])
    return {
        'frames': frames,
        'dense_spans': res.get('dense_spans') or [],
        'zoom_cells': res.get('zoom_cells') or [],
        'max_gap': res.get('max_gap'),
        'dropped_waste': res.get('dropped_waste', 0),
    }


def fetch_cover_image(pic_url: str, img_dir: str, bvid: str, headers: dict) -> str | None:
    text = str(pic_url or '').strip()
    if not text:
        return None
    if text.startswith('//'):
        text = 'https:' + text
    elif not text.startswith('http'):
        text = 'https://' + text.lstrip('/')
    out = os.path.join(img_dir, f'cover_{bvid}.jpg')
    try:
        resp = requests.get(text, headers={
            'User-Agent': headers.get('User-Agent', 'Mozilla/5.0'),
            'Referer': 'https://www.bilibili.com/',
        }, timeout=15)
        resp.raise_for_status()
        with open(out, 'wb') as fh:
            fh.write(resp.content)
        return out if os.path.getsize(out) > 0 else None
    except Exception as exc:
        logging.warning(f'cover download failed: {exc}')
        return None


def plan_range_times(start: float, end: float, target: int = 9) -> list:
    span = max(0.5, float(end) - float(start))
    if target < 2:
        return [round(float(start), 3)]
    step = span / (target - 1)
    return [round(float(start) + i * step, 3) for i in range(target)]


def build_visual_bundle(spec: dict, *, bvid, aid, cid, headers, shot_data, duration,
                        hd_snapshot: bool | None, video_info: dict, img_dir: str,
                        pbp_text: str = '', danmaku_times: list | tuple | None = None) -> dict:
    """统一视觉取样。返回 {frames, mode, note, resolution}。"""
    mode = spec.get('mode')
    frames = []
    note = ''
    resolution = ''
    if mode == 'cover':
        path = fetch_cover_image(video_info.get('pic'), img_dir, bvid, headers)
        if path:
            frames = [(0.0, path)]
            note = '已获取视频封面原图'
        else:
            note = '封面获取失败'
        return {'frames': frames, 'mode': 'cover', 'note': note, 'resolution': resolution}

    total = float(duration) if isinstance(duration, (int, float)) and duration else 0.0
    if mode == 'points':
        points = spec['points']
        has_sheet = bool(shot_data and shot_data.get('image'))
        if hd_snapshot is False and has_sheet:
            frames = slice_videoshot(shot_data, points, img_dir, bvid)
            if frames:
                return {'frames': frames, 'mode': mode, 'note': 'B站进度条预览帧', 'resolution': ''}

        # 缓存按分 P 和流尺寸隔离，避免登录后仍复用之前的低清帧。
        for attempt in range(2):
            if attempt:
                time.sleep(0.6)
            stream, w, h = get_video_stream_url(bvid, cid, headers, quality='hd')
            if stream:
                frames = sample_stream_frames(stream, points, img_dir, bvid, headers,
                                              tag=f'hd_snapshot_{cid}_{w}x{h}')
                if frames:
                    break
        captured = {ts for ts, _ in frames}
        missing = [ts for ts in points if ts not in captured]
        if missing and has_sheet and hd_snapshot is not False:
            fallback = slice_videoshot(shot_data, missing, img_dir, bvid)
            if fallback:
                times = '、'.join(f'{ts:g}s' for ts, _ in fallback)
                note = f'视频流抽帧失败，以下时间为回退的进度条预览帧：{times}。'
                frames = sorted(frames + fallback, key=lambda item: item[0])
        if len(frames) < len(points):
            note += f'请求 {len(points)} 个时间点，取到 {len(frames)} 帧。'
        return {'frames': frames, 'mode': mode, 'note': note, 'resolution': ''}

    if mode == 'overview':
        start, end = 0.0, total
    elif mode == 'range':
        start, end = float(spec.get('start') or 0.0), float(spec.get('end') or 0.0)
    else:
        return {'frames': [], 'mode': None, 'note': '', 'resolution': ''}

    if end <= start:
        end = max(start + 1.0, total or start + 1.0)
    if total:
        end = min(end, total)
    span = max(0.5, end - start)

    has_sheet = bool(shot_data and shot_data.get('image'))
    is_landscape_sheet = int((shot_data or {}).get('img_x_size') or 160) >= int((shot_data or {}).get('img_y_size') or 90)
    max_grid_cells = 16 if (is_landscape_sheet and span >= 60.0) else 12
    target = max(4, min(max_grid_cells, int(round(span / 1.5)) + 1))
    times = plan_range_times(start, end, target)

    # 双轨路由：
    # - 轨 1（雪碧图智能筛帧）：长视频 (>60s) 总览且非 hd_snapshot，0 视频流带宽秒出
    # - 轨 2（双核智能分镜）：短片 (<=60s)、短区间 (<=90s)、显式 hd_snapshot 或无雪碧图
    use_smart_stream = (not has_sheet) or hd_snapshot or (span <= 60.0) or (mode == 'range' and span <= 90.0)
    ve = _get_vision_engine()

    if not use_smart_stream and has_sheet:
        pbp_peaks = _parse_pbp_peaks(pbp_text)
        pbp_curve = getattr(pbp_text, 'events', None)
        pbp_step = getattr(pbp_text, 'step_sec', None)
        smart_sp = slice_videoshot_smart(
            shot_data, start, end, target, img_dir, bvid, pbp_peaks=pbp_peaks,
            pbp_curve=pbp_curve, pbp_step=pbp_step, danmaku_times=danmaku_times,
        )
        if smart_sp and smart_sp.get('frames'):
            return {
                'frames': smart_sp['frames'],
                'mode': mode,
                'note': '数据源：B站 videoshot 智能筛帧（AKS 递归判定二分 + Max-Gap 兜底，适合看结构，不适合读小字）',
                'resolution': '',
                'precomposed': False,
                'smart_meta': smart_sp,
            }
        frames = slice_videoshot(shot_data, times, img_dir, bvid)
        if frames:
            note = '数据源：B站 videoshot 雪碧图（预览帧，适合看结构，不适合读小字）'
            return {'frames': frames, 'mode': mode, 'note': note, 'resolution': ''}

    # 轨 2：DASH 视频流双核智能分镜
    stream, w, h, audio_url = get_dash_streams(bvid, cid, headers, quality='scan')
    resolution = f'{w}x{h}' if w and h else ''
    if stream and ve is not None:
        max_cells = 16 if (w >= h and span >= 20.0) else 12
        smart_res = None
        try:
            smart_res = ve.build_smart_storyboard_from_stream(
                stream, start, end, img_dir, bvid,
                headers=headers, ffmpeg_cmd=get_ffmpeg_path(),
                audio_url=audio_url, max_cells=max_cells,
                src_width=w, src_height=h or 360,
            )
        except Exception as exc:
            logging.warning(f'smart storyboard failed, retrying or falling back: {exc}')
        if not smart_res:
            time.sleep(0.5)
            stream2, w2, h2, audio2 = get_dash_streams(bvid, cid, headers, quality='scan')
            if stream2:
                stream, w, h, audio_url = stream2, w2, h2, audio2
                resolution = f'{w}x{h}' if w and h else resolution
                try:
                    smart_res = ve.build_smart_storyboard_from_stream(
                        stream, start, end, img_dir, bvid,
                        headers=headers, ffmpeg_cmd=get_ffmpeg_path(),
                        audio_url=audio_url, max_cells=max_cells,
                        src_width=w, src_height=h or 360,
                    )
                except Exception as exc:
                    logging.warning(f'smart storyboard retry failed: {exc}')
        if smart_res and smart_res.get('sheet_path'):
            return {
                'frames': [(start, smart_res['sheet_path'])],
                'mode': mode,
                'note': '数据源：DASH 视频流双核智能分镜（HSV+运动补偿+5类跳变过滤+保序DP装箱）',
                'resolution': resolution,
                'precomposed': True,
                'smart_meta': smart_res,
            }

    # 兜底：单次 ffmpeg 批量等距抽帧 -> 逐帧抽帧 -> 雪碧图
    if not frames and stream:
        frames = sample_stream_batch(stream, start, end, len(times), img_dir, bvid, headers, tag='grid')
        if not frames:
            frames = sample_stream_frames(stream, times, img_dir, bvid, headers, tag='grid_single')
        if frames:
            note = '数据源：DASH 视频流等距抽帧（智能分镜回退）'
    if not frames and has_sheet:
        frames = slice_videoshot(shot_data, times, img_dir, bvid)
        if frames:
            note = '数据源：B站 videoshot 雪碧图（流抽帧失败回退）'
    return {'frames': frames, 'mode': mode, 'note': note, 'resolution': resolution}


MAX_SNAPSHOT_IMAGES = 10
POINT_PREVIEW_EDGE = 960


def _snapshot_attachments(frames, mode, image_offset, *, preview_points=False):
    """只给实际发出的图片编号；批量调用共用图片顺序和上限。"""
    import base64
    images, references, sizes = [], [], []
    has_preview = False
    for ts, frame_path in frames:
        if image_offset + len(images) >= MAX_SNAPSHOT_IMAGES:
            break
        try:
            with open(frame_path, 'rb') as fh:
                raw = fh.read()
            if mode == 'points':
                with Image.open(io.BytesIO(raw)) as image:
                    label = f'{ts:g}s {image.width}x{image.height}'
                    if preview_points and max(image.size) > POINT_PREVIEW_EDGE:
                        image.thumbnail((POINT_PREVIEW_EDGE, POINT_PREVIEW_EDGE), Image.LANCZOS)
                        preview = io.BytesIO()
                        image.save(preview, 'JPEG', quality=90)
                        raw = preview.getvalue()
                        label += f'（内联 {image.width}x{image.height}）'
                        has_preview = True
                    sizes.append(label)
        except Exception as exc:
            logging.error(f'snapshot packaging failed: {type(exc).__name__}')
            continue
        url = 'data:image/jpeg;base64,' + base64.b64encode(raw).decode('ascii')
        images.append({'type': 'image_url', 'image_url': {'url': url}})
        path = get_accessible_url(frame_path)
        if path:
            label = f'{ts:g}s' if mode == 'points' else '封面' if mode == 'cover' else '分镜'
            references.append(f'图 {image_offset + len(images)}（{label}）：{path}')
    if references:
        hint = ('内联图为预览，回复配图优先用以上路径对应的图床原图；缺少图床前缀时用客户端附件。'
                if has_preview else '回复配图时优先用客户端提供的附件引用。')
        references.append(hint + '使用 VCP 图床时，将已有图床地址从 /images/ 开始的部分替换为所选路径，把完整地址填入 img 标签的 src。缺少前缀时请勿猜测地址。')
    if sizes:
        references.insert(0, '；'.join(sizes))
    if len(images) < len(frames):
        references.append(f'本次实际附图 {len(images)}/{len(frames)} 张。')
    return images, '\n'.join(references)


def process_bilibili_enhanced(video_input: str, lang_code: str | None = None, danmaku_num: int = 0,
                              comment_num: int = 0, snapshot_at_times: list | None = None,
                              need_subs: bool | None = None, need_pbp: bool | None = None,
                              hd_snapshot: bool | None = None, sub_range: str | None = None,
                              *, image_offset: int = 0):
    """视频内容获取主入口。

    snapshots 语义（统一视觉取样，零模式爆炸）：
      "cover"            → 高清封面
      "all" / "overview" → 全片分镜网格（1 张图，带时间码）
      "45-49" / "0-300"  → 指定区间分镜网格
      "10,60,120"        → 单点默认高清取帧并内联预览；true 内联原图，false 优先雪碧图

    B 站课堂：url 为 `ss<season_id>` / `ep<ep_id>`、cheese 链接或指向课堂的短链时，
    自动进入课堂模式（课程季目录 / 单节课时拉流与 ASR）。
    """
    spec = parse_snapshot_spec(snapshot_at_times)
    is_secondary_visual = spec.get('mode') in ('points', 'range', 'cover')
    if need_subs is None:
        need_subs = not is_secondary_visual
    if need_pbp is None:
        need_pbp = not is_secondary_visual

    # 课堂入口：直接 ss/ep 或 cheese 链接，或短链重定向后的课堂落点。
    resolved_url = video_input
    cheese_ref = (None, None) if extract_bangumi_ep(video_input) else extract_cheese_ref(video_input)
    if not cheese_ref[0]:
        resolved_url = resolve_short_url(video_input)
        if not extract_bangumi_ep(resolved_url):
            cheese_ref = extract_cheese_ref(resolved_url)
    if cheese_ref[0]:
        return process_cheese_enhanced(
            cheese_ref[0], cheese_ref[1], lang_code=lang_code, danmaku_num=danmaku_num,
            comment_num=comment_num, snapshot_at_times=snapshot_at_times,
            need_subs=need_subs, need_pbp=need_pbp, hd_snapshot=bool(hd_snapshot),
            sub_range=sub_range, image_offset=image_offset,
        )

    ep_id = extract_bangumi_ep(resolved_url)
    episode = resolve_bangumi_episode(ep_id) if ep_id else None
    if episode is not None:
        bvid = episode['bvid']
    else:
        resolved_url, page = resolve_video_input(resolved_url)
        bvid, _ = extract_bvid_and_page(resolved_url)

    user_cookie = build_bilibili_cookie()
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': f'https://www.bilibili.com/video/{bvid}/',
    }
    if user_cookie:
        headers['Cookie'] = user_cookie

    subtitle_target = {}
    if episode is not None:
        cid = valid_video_id(episode['cid'])
        video_info = fetch_video_info(bvid, 1, headers, expected_cid=cid)
        page = video_info['page']
        ep_ms = episode.get('duration')
        if isinstance(ep_ms, int) and not isinstance(ep_ms, bool) and ep_ms > 0:
            video_info['duration'] = max(1, ep_ms // 1000)
        video_info['aid'] = valid_video_id(episode.get('aid')) or video_info['aid']
        subtitle_target = {'target_cid': cid, 'target_duration': video_info['duration']}
        suffix = f'?p={page}' if page > 1 else ''
        resolved_url = f'{BILIBILI_VIDEO_BASE_URL}{bvid}/{suffix}'
    else:
        video_info = fetch_video_info(bvid, page, headers)
    logging.info(f"Extracted BVID: {bvid}, Page: {page}")
    aid, cid = video_info['aid'], video_info['cid']
    video_title = video_info.get('title')
    video_author = video_info.get('author')
    duration = video_info.get('duration')

    results = {}
    with ThreadPoolExecutor(max_workers=4) as executor:
        future_subs = executor.submit(process_bilibili_url, resolved_url, lang_code, sub_range,
                                      **subtitle_target) if need_subs else None
        future_danmaku = executor.submit(fetch_danmaku, cid, danmaku_num, headers, duration=duration, bvid=bvid) if cid and danmaku_num > 0 else None
        future_comments = executor.submit(fetch_comments, aid, comment_num, headers) if aid and comment_num > 0 else None
        future_shot = executor.submit(fetch_videoshot, bvid, aid, cid, headers) if aid and cid else None
        future_pbp = executor.submit(fetch_pbp, cid, aid, bvid) if cid and need_pbp else None

        results['subs'] = future_subs.result() if future_subs else ""
        results['danmaku'] = future_danmaku.result() if future_danmaku else []
        results['comments'] = future_comments.result() if future_comments else []
        results['shot'] = future_shot.result() if future_shot else {}
        results['pbp'] = future_pbp.result() if future_pbp else ""

    subs_text = results.get('subs') or ''
    subs_missing = (not subs_text) or ('（未获取到字幕内容）' in subs_text) or ('【字幕获取失败】' in subs_text)
    has_sheet = bool((results.get('shot') or {}).get('image'))
    auto_overview = False
    if spec.get('mode') is None:
        short_video = isinstance(duration, (int, float)) and 0 < duration <= AUTO_OVERVIEW_MAX_DURATION
        # 默认音画同出：有雪碧图时轨 1 零流带宽秒出，不受时长限制；
        # 仅极少数无雪碧图且超 5 分钟的视频回退纯文本，避免整片拉流撞 60s 同步超时。
        if has_sheet or short_video or (not duration and need_subs and subs_missing):
            spec = {'mode': 'overview'}
            auto_overview = True

    wants_visual = spec.get('mode') not in (None, 'none')
    images_to_add = []
    snapshot_text = ""
    vision_head_lines = []
    if spec.get('mode') == 'points':
        # 在启动 ffmpeg 前应用批量请求的剩余配额。
        remaining = max(0, MAX_SNAPSHOT_IMAGES - image_offset)
        spec['points'] = list(dict.fromkeys(spec['points']))
        if len(spec['points']) > remaining:
            vision_head_lines.append(f'本批次最多附 {MAX_SNAPSHOT_IMAGES} 张图，本次仅取前 {remaining} 个时间点。')
            spec['points'] = spec['points'][:remaining]
        wants_visual = bool(spec['points'])
    if wants_visual:
        img_dir = resolve_image_dir(bvid, video_title)
        bundle = build_visual_bundle(
            spec, bvid=bvid, aid=aid, cid=cid, headers=headers,
            shot_data=results['shot'], duration=duration,
            hd_snapshot=hd_snapshot, video_info=video_info, img_dir=img_dir,
            pbp_text=results.get('pbp') or '',
            danmaku_times=getattr(results.get('danmaku'), 'timestamps', ()),
        )
        raw_frames = bundle.get('frames') or []
        mode = bundle.get('mode')
        note = bundle.get('note') or ''
        resolution = bundle.get('resolution') or ''
        precomposed = bool(bundle.get('precomposed'))
        smart_meta = bundle.get('smart_meta') or {}
        frames = raw_frames

        def _append_smart_lines(base_text: str) -> str:
            if smart_meta.get('waste_frames') is not None:
                # 轨 2（v2.4.2）：抗水印黑屏/白屏废帧，同段前移替换 + 整段剔除
                parts = []
                if smart_meta.get('dropped_waste'):
                    parts.append(f"已跳过 {smart_meta['dropped_waste']} 帧黑屏/水印尾帧")
                if smart_meta.get('waste_replaced'):
                    parts.append(f"同段前移替换 {smart_meta['waste_replaced']} 帧")
                if parts:
                    base_text += "\n废帧剔除：" + "，".join(parts)
            elif smart_meta.get('dropped_waste'):
                base_text += f"\n废帧剔除：已自动跳过 {smart_meta['dropped_waste']} 张黑屏/低方差废帧"
            lay = smart_meta.get('layout') or {}
            if lay.get('last_row_fill') is not None:
                base_text += (f"\n布局：末行填充率 {lay['last_row_fill'] * 100:.0f}%，"
                              f"整图填充率 {lay.get('fill', 0.0) * 100:.0f}%")
            if smart_meta.get('max_gap') is not None:
                base_text += f"\n最长未采样空档：{smart_meta['max_gap']}s"
            if smart_meta.get('text_motion'):
                tm = smart_meta['text_motion']
                base_text += f"\n【PPT/文字运动】0 cuts，检测到 {tm.get('events', 0)} 处局部文字变动"
            if smart_meta.get('audio_note'):
                base_text += f"\n【底部音频包络】{smart_meta['audio_note']}"
            if smart_meta.get('zoom_cells'):
                base_text += f"\n【建议单点精看】{', '.join(smart_meta['zoom_cells'])}（缩放较大且含细小文字/细节）"
            dense = smart_meta.get('dense_spans') or []
            if dense:
                span_strs = [f"{format_timecode(a)}-{format_timecode(b)} (snapshots=\"{int(a)}-{int(b)}\")" for a, b in dense]
                base_text += "\n【视觉变化密集段】" + "；".join(span_strs)
            return base_text

        if raw_frames and precomposed:
            sz = smart_meta.get('size') or (0, 0)
            cells_n = smart_meta.get('cells', 0)
            cuts_n = smart_meta.get('cuts_count', 0)
            snapshot_text = f"\n\n【视频智能分镜】共 {cells_n} 格（切点 {cuts_n} 处），尺寸 {sz[0]}x{sz[1]}，格内标注 #序号 与 [MM:SS]。"
            if note:
                snapshot_text += f"\n{note}"
            if resolution:
                snapshot_text += f"\n扫描流分辨率：{resolution}"
            snapshot_text = _append_smart_lines(snapshot_text)
        elif raw_frames and mode in ('overview', 'range'):
            grid_path = os.path.join(img_dir, f'grid_{bvid}_{int(time.time())}.jpg')
            try:
                size = compose_timeline_grid(raw_frames, grid_path)
            except Exception as exc:
                logging.error(f"grid compose failed: {exc}")
                size = None
            if size:
                frames = [(raw_frames[0][0], grid_path)]
                snapshot_text = f"\n\n【视频分镜网格】共 {len(raw_frames)} 格，尺寸 {size[0]}x{size[1]}，格内标注 r行c列 与 [MM:SS]。"
                if note:
                    snapshot_text += f"\n{note}"
                if resolution:
                    snapshot_text += f"\n抽帧分辨率：{resolution}"
                    try:
                        if int(resolution.split('x')[1]) <= 480:
                            snapshot_text += "（未配置 SESSDATA 时 B 站只给 480P，小字可能糊，可传单点秒数和 hd_snapshot=true 精看）"
                    except (IndexError, ValueError):
                        pass
                snapshot_text = _append_smart_lines(snapshot_text)
        if frames and not snapshot_text:
            snapshot_text = f"\n\n【视频快照】共 {len(frames)} 张。"
            if note:
                snapshot_text += f"\n{note}"
            if resolution:
                snapshot_text += f"\n抽帧分辨率：{resolution}"
        images_to_add, references = _snapshot_attachments(
            frames, mode, image_offset, preview_points=hd_snapshot is None)
        if references:
            snapshot_text += '\n' + references
        if not images_to_add:
            snapshot_text += '\n未能取到画面帧。' + (note if not frames else '')
        # 回执头用的骨架摘要：空档 / 高密段 / 建议 zoom 格
        if smart_meta.get('max_gap') is not None:
            vision_head_lines.append(f"最长未采样空档：{smart_meta['max_gap']}s")
        dense_head = smart_meta.get('dense_spans') or []
        if dense_head:
            spans = [f"{format_timecode(a)}-{format_timecode(b)}" for a, b in dense_head[:2]]
            vision_head_lines.append("视觉变化高密段：" + "、".join(spans))
        zoom_head = smart_meta.get('zoom_cells') or []
        if zoom_head:
            vision_head_lines.append("建议 zoom 格：" + "、".join(zoom_head[:4]))
    else:
        shot = results['shot'] or {}
        index_list = shot.get('index') or []
        if index_list and spec.get('mode') is None:
            try:
                cover_span = float(index_list[-1])
            except (TypeError, ValueError):
                cover_span = 0.0
            snapshot_text = (f"\n\n【视频快照信息】\nB站已提供 {len(index_list)} 张预览帧，覆盖约 {cover_span:.0f}s。"
                             f"需要画面时传 snapshots=\"all\"（全片分镜网格）、\"45-49\"（区间）或 \"10,60\"（单点抽帧）。")

    text_parts = []
    metadata = []
    if bvid:
        metadata.append(f"视频BV号：{bvid}" + (f"（分P：P{page}）" if page > 1 else ""))
    if ep_id:
        episode_title = episode.get('long_title') or episode.get('title')
        metadata.append(f'番剧单集：ep{ep_id}（P{page}）' + (f' · {episode_title}' if episode_title else ''))
        metadata.append(f'单集链接：https://www.bilibili.com/bangumi/play/ep{ep_id}')
    if video_title:
        metadata.append(f"视频标题：{video_title}")
    if video_author:
        metadata.append(f"视频作者：{video_author}")
    if duration:
        metadata.append(f"视频时长：{format_timecode(duration)}（{duration}s）")
    if video_info.get('tname'):
        metadata.append(f"视频分区：{video_info['tname']}")
    if video_info.get('desc'):
        desc_text = str(video_info['desc']).strip().replace('\r', ' ')
        if desc_text:
            metadata.append(f"视频简介：{desc_text[:300]}")
    if metadata:
        text_parts.append("【视频信息】\n" + "\n".join(metadata))
    # 回执头：视觉采样骨架摘要（最长未采样空档 / 视觉高密段 / 建议 zoom 格）
    if vision_head_lines:
        text_parts.append("\n【视觉采样概览】\n" + "\n".join(vision_head_lines))

    if need_subs:
        if results['subs']:
            text_parts.append("\n【字幕内容】\n" + results['subs'])
        else:
            text_parts.append("\n【字幕内容】\n（未获取到字幕；如需画面信息请传 snapshots=\"all\" 或具体时间点）")

    if results['danmaku'] or getattr(results['danmaku'], 'summary', ''):
        summary = getattr(results['danmaku'], 'summary', '')
        text_parts.append("\n\n【弹幕（去重合并后随机采样）】\n"
                          + (summary + '\n' if summary else '') + "\n".join(results['danmaku']))

    if results['comments']:
        text_parts.append("\n\n【热门评论】\n" + "\n".join(results['comments']))

    if results['pbp']:
        text_parts.append(results['pbp'])

    if snapshot_text:
        text_parts.append(snapshot_text)

    full_text = "\n".join(text_parts).strip()

    if not images_to_add:
        return {"content": [{"type": "text", "text": full_text}]}

    full_text += "\n\n【快照使用提示】\n以下快照已作为多模态图片提供，可直接结合画面理解视频；精读小字时，传 snapshots 指定秒数并设 hd_snapshot=true 获取原图。"
    return {"content": [{"type": "text", "text": full_text}, *images_to_add]}


def search_bilibili(keyword: str, search_type: str = "video", page: int = 1) -> dict:
    """
    关键词搜索视频或 UP 主。
    search_type: 'video' 或 'bili_user'
    """
    logging.info(f"Searching Bilibili for '{keyword}' with type '{search_type}', page {page}")
    user_cookie = build_bilibili_cookie()
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://www.bilibili.com/',
    }
    if user_cookie:
        headers['Cookie'] = user_cookie

    img_key, sub_key = getWbiKeys(headers)
    if not img_key or not sub_key:
        return {"error": "Failed to get WBI keys for search"}

    params = {
        'keyword': keyword,
        'search_type': search_type,
        'page': page
    }
    signed_params = encWbi(params, img_key, sub_key)

    try:
        resp = requests.get(SEARCH_WBI_API_URL, params=signed_params, headers=headers, timeout=10)
        resp.raise_for_status()
        data = resp.json()
        
        if data.get('code') != 0:
            raise RuntimeError(f"搜索失败: {data.get('message', '未知错误')}")
        
        results = data.get('data', {}).get('result', [])
        if not results:
            return "未找到相关结果。"
        
        clean_results = []
        if search_type == "video":
            clean_results.append(f"--- 关键词 '{keyword}' 的视频搜索结果 (第 {page} 页) ---")
            for item in results:
                title = item.get('title', '').replace('<em class="keyword">', '').replace('</em>', '')
                author = item.get('author', '未知')
                bvid = item.get('bvid', '未知')
                play = item.get('play', 0)
                pubdate = time.strftime('%Y-%m-%d', time.localtime(item.get('pubdate', 0)))
                desc = item.get('description', '').strip()
                clean_results.append(f"【{title}】\n- UP主: {author} | BV号: {bvid}\n- 播放量: {play} | 发布日期: {pubdate}\n- 简介: {desc[:100]}...")
        
        elif search_type == "bili_user":
            clean_results.append(f"--- 关键词 '{keyword}' 的用户搜索结果 (第 {page} 页) ---")
            for item in results:
                uname = item.get('uname', '未知')
                mid_val = item.get('mid', '未知')
                fans = item.get('fans', 0)
                videos = item.get('videos', 0)
                usign = item.get('usign', '').strip()
                user_info = f"【{uname}】(MID: {mid_val})\n- 粉丝数: {fans} | 投稿数: {videos}\n- 签名: {usign}"
                
                # Extract recent videos if available
                recent_vids = item.get('res', [])
                if recent_vids:
                    vid_list = [f"  * {v.get('title')} ({v.get('bvid')})" for v in recent_vids[:3]]
                    user_info += "\n- 最近投稿:\n" + "\n".join(vid_list)
                
                clean_results.append(user_info)
        
        return "\n\n".join(clean_results)
    except Exception as e:
        logging.error(f"Error during Bilibili search: {e}")
        raise RuntimeError(f"搜索出错: {e}") from e

def get_up_videos(mid: str, pn: int = 1, ps: int = 30) -> dict:
    """获取指定 UP 主的所有投稿视频 BV 号"""
    mid_str = str(mid).strip()
    if not mid_str.isdigit():
        raise ValueError(f"获取 UP 主视频失败: UP主ID(mid) 必须是纯数字字符串，您输入的是: '{mid}'")

    logging.info(f"Fetching videos for UP mid: {mid_str}, page {pn}")
    user_cookie = build_bilibili_cookie()
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': f'https://space.bilibili.com/{mid_str}/video',
    }
    if user_cookie:
        headers['Cookie'] = user_cookie

    img_key, sub_key = getWbiKeys(headers)
    if not img_key or not sub_key:
        return {"error": "Failed to get WBI keys for space search"}

    params = {
        'mid': mid_str,
        'pn': pn,
        'ps': ps,
        'order': 'pubdate'
    }
    signed_params = encWbi(params, img_key, sub_key)

    try:
        resp = requests.get(SPACE_ARC_WBI_API_URL, params=signed_params, headers=headers, timeout=10)
        resp.raise_for_status()
        data = resp.json()
        
        if data.get('code') != 0:
            raise RuntimeError(f"获取 UP 主视频失败: {data.get('message', '未知错误')}")
        
        vlist = data.get('data', {}).get('list', {}).get('vlist', [])
        if not vlist:
            return "该 UP 主暂无投稿视频。"
        
        clean_results = [f"--- UP主 (MID: {mid_str}) 的投稿视频 (第 {pn} 页) ---"]
        for item in vlist:
            title = item.get('title', '无标题')
            bvid = item.get('bvid', '未知')
            play = item.get('play', 0)
            created = time.strftime('%Y-%m-%d', time.localtime(item.get('created', 0)))
            length = item.get('length', '00:00')
            desc = item.get('description', '').strip()
            clean_results.append(f"【{title}】\n- BV号: {bvid} | 时长: {length}\n- 播放量: {play} | 发布日期: {created}\n- 简介: {desc[:100]}...")
            
        return "\n\n".join(clean_results)
    except Exception as e:
        logging.error(f"Error fetching UP videos: {e}")
        raise RuntimeError(f"获取视频列表出错: {e}") from e

# --- Main execution for VCP Synchronous Plugin ---

_SOURCE_LABELS = {
    'bilibili_cc': 'B站CC字幕',
    'bilibili_ai_subtitle': 'B站AI字幕',
    'bilibili_ai_summary': 'B站AI总结转写',
    'asr_sensevoice': 'ASR语音转写',
    'none': '无',
}


def _format_seconds(seconds) -> str:
    try:
        return f"{float(seconds):.2f}"
    except (TypeError, ValueError):
        return '0.00'


def process_bilibili_url(video_input: str, lang_code: str | None = None,
                         sub_range: str | None = None, *, target_cid: str | None = None,
                         target_duration=None) -> str:
    """取字幕正文，带出身标注、区间续读与无状态截断。"""
    user_cookie = build_bilibili_cookie()
    if user_cookie:
        logging.info("Using cookie from BILIBILI_COOKIE environment variable.")
    if lang_code:
        logging.info(f"Subtitle language preference: {lang_code}")

    bvid, page = extract_bvid_and_page(video_input)
    if not bvid:
        logging.error(f"Invalid input: Could not extract BV ID from '{video_input}'.")
        return ""

    if target_cid is None and page > 1:
        _h = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': f'{BILIBILI_VIDEO_BASE_URL}{bvid}/',
        }
        if user_cookie:
            _h['Cookie'] = user_cookie
        target_cid = get_cid_for_page(bvid, page, _h)

    try:
        timing = {'target_duration': target_duration} if target_duration is not None else {}
        raw = get_subtitle_json_string(bvid, user_cookie, lang_code, target_cid=target_cid, **timing)
    except Exception as exc:
        logging.exception(f"Error fetching subtitles for {video_input}: {exc}")
        return ""

    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        logging.error(f"Subtitle payload not JSON for {bvid}")
        return raw[:2000] if raw else ""

    if not isinstance(data, dict):
        return ""
    if data.get('_error') == 'SESSDATA_EXPIRED':
        return ("【字幕获取失败】B站登录凭证未配置或已失效（-101）。"
                '请在 config.env 或环境变量中配置有效的 BILIBILI_COOKIE（需包含 SESSDATA）。') + data.get('_asr', '')

    body = data.get('body') if isinstance(data.get('body'), list) else []
    source = data.get('_source') or 'none'
    label = _SOURCE_LABELS.get(source, source)
    if source == 'asr_sensevoice':
        # 回执明示实际使用的 ASR 模型；模型名来自配置，不含任何凭据。
        label = f"ASR语音转写（{data.get('_model') or ASR_DEFAULT_MODEL}）"

    # 区间过滤（sub_range="90-180" 或 "120-"，单位秒）
    range_start = range_end = None
    if sub_range:
        m = re.match(r'^\s*(\d+(?:\.\d+)?)?\s*[-~]\s*(\d+(?:\.\d+)?)?\s*$', str(sub_range))
        if m:
            range_start = float(m.group(1)) if m.group(1) else None
            range_end = float(m.group(2)) if m.group(2) else None
    if range_start is not None or range_end is not None:
        filtered = []
        for item in body:
            if not isinstance(item, dict):
                continue
            try:
                t_from = float(item.get('from', 0) or 0)
            except (TypeError, ValueError):
                continue
            if range_start is not None and t_from < range_start:
                continue
            if range_end is not None and t_from > range_end:
                continue
            filtered.append(item)
        body = filtered

    if not body:
        hint = ''
        if range_start is not None or range_end is not None:
            hint = f'（区间 {sub_range} 内无台词；可换区间或去掉 sub_range 取全文）'
        return f"【字幕来源：{label}】\n（未获取到字幕内容）{hint}" + data.get('_asr', '')

    lines = [f"[{_format_seconds(it.get('from', 0))}] {it.get('content', '')}"
             for it in body if isinstance(it, dict)]
    text = "\n".join(lines).strip()

    header = f"【字幕来源：{label}｜共 {len(lines)} 句｜末句时间 {_format_seconds(body[-1].get('from', 0))}s】"
    if len(text) > SUBTITLE_TEXT_LIMIT:
        cut_at = text.rfind('\n', 0, SUBTITLE_TEXT_LIMIT)
        if cut_at < SUBTITLE_TEXT_LIMIT // 2:
            cut_at = SUBTITLE_TEXT_LIMIT
        last_line = text[:cut_at].rsplit('\n', 1)[-1]
        tail_ts = last_line[1:last_line.find(']')] if last_line.startswith('[') and ']' in last_line else '?'
        text = text[:cut_at].rstrip()
        header += (f"\n【已截断至 {tail_ts}s，全文超 {SUBTITLE_TEXT_LIMIT} 字；"
                   f"续读请传 sub_range=\"{tail_ts}-{_format_seconds(body[-1].get('from', 0))}\"】")
    return header + "\n" + text


# --- B 站课堂（cheese / pugv）---

class CheeseError(RuntimeError):
    """B 站课堂接口/解析失败（消息不含 Cookie 与密钥）。"""


def _cheese_headers(cookie: str | None = None) -> dict:
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                      '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://www.bilibili.com/cheese/',
        'Accept': 'application/json, text/plain, */*',
    }
    if cookie:
        headers['Cookie'] = cookie
    return headers


def _cheese_get_json(url: str, params: dict, headers: dict, timeout: int = 15) -> dict:
    try:
        resp = requests.get(url, params=params, headers=headers, timeout=timeout)
    except requests.RequestException as exc:
        raise CheeseError(f"请求 B 站课堂接口失败（{type(exc).__name__}）") from exc
    if resp.status_code != 200:
        raise CheeseError(f"B 站课堂接口返回 HTTP {resp.status_code}")
    try:
        payload = resp.json()
    except ValueError as exc:
        raise CheeseError("B 站课堂接口返回了无效 JSON") from exc
    if not isinstance(payload, dict):
        raise CheeseError("B 站课堂接口响应结构异常")
    code = payload.get('code')
    if code != 0:
        msg = str(payload.get('message') or '未知错误').replace('\r', ' ').replace('\n', ' ')[:120]
        raise CheeseError(f"B 站课堂接口错误（code={code}）：{msg}")
    data = payload.get('data')
    if not isinstance(data, dict):
        raise CheeseError("B 站课堂接口响应缺少 data")
    return data


def fetch_cheese_season(season_id=None, ep_id=None, headers: dict | None = None) -> dict:
    """拉取课堂课程季信息：season_id 或 ep_id 二选一。"""
    if headers is None:
        headers = _cheese_headers(build_bilibili_cookie())
    if season_id:
        params = {'season_id': str(season_id)}
        label = f'season_id={season_id}'
    elif ep_id:
        params = {'ep_id': str(ep_id)}
        label = f'ep_id={ep_id}'
    else:
        raise CheeseError("缺少 season_id 或 ep_id")
    logging.info(f"Fetching cheese season via {label}")
    return _cheese_get_json(CHEESE_SEASON_API_URL, params, headers)


def _cheese_user_purchased(user_status) -> bool:
    """是否已购买：现网实测未购时 is_expired=false、user_expiry_content 仍为“长期有效”，
    真正能区分的是 payed；因此只看 payed（并排除已过期）。"""
    if not isinstance(user_status, dict):
        return False
    payed = user_status.get('payed')
    try:
        purchased = int(payed or 0) > 0
    except (TypeError, ValueError):
        purchased = bool(payed)
    return purchased and not bool(user_status.get('is_expired'))


def _cheese_episode_is_trial(ep) -> bool:
    """未购时：status=1 整集试看，status=3 限时试看，status=2 正片需购。"""
    if not isinstance(ep, dict):
        return False
    try:
        status = int(ep.get('status') or 0)
    except (TypeError, ValueError):
        status = 0
    if status in (1, 3):
        return True
    return bool(str(ep.get('preview_toast') or '').strip())


def _cheese_episode_access(ep, user_status) -> tuple:
    """返回 (是否可访问, 状态标签)。试看标记优先保留，便于目录区分试看与正片。"""
    trial = _cheese_episode_is_trial(ep)
    if trial:
        return True, '试看'
    if _cheese_user_purchased(user_status):
        return True, '已购'
    return False, '需购'


def _cheese_progress_text(user_status) -> str:
    progress = user_status.get('progress') if isinstance(user_status, dict) else None
    if not isinstance(progress, dict) or not progress.get('last_ep_id'):
        return '暂无观看记录'
    ep_id = progress.get('last_ep_id')
    title = str(progress.get('last_ep_index') or '').strip()
    try:
        last_time = int(progress.get('last_time') or 0)
    except (TypeError, ValueError):
        last_time = 0
    title_part = f'《{title}》' if title else ''
    return f'ep{ep_id}{title_part} 已看 {format_timecode(last_time)}（{last_time}s）'


def _format_cheese_season(data: dict) -> str:
    episodes = [e for e in (data.get('episodes') or []) if isinstance(e, dict)]
    up_info = data.get('up_info') if isinstance(data.get('up_info'), dict) else {}
    user_status = data.get('user_status') if isinstance(data.get('user_status'), dict) else {}
    purchased = _cheese_user_purchased(user_status)
    title = str(data.get('title') or '未知课程').strip()
    subtitle = str(data.get('subtitle') or '').strip()
    uname = str(up_info.get('uname') or '未知 UP 主').strip()
    mid = up_info.get('mid')

    lines = ['【课程信息】', f'课程标题：{title}']
    if subtitle:
        lines.append(f'副标题：{subtitle}')
    lines.append(f'UP 主：{uname}（MID: {mid if mid is not None else "未知"}）')
    count_note = ''
    ep_count = data.get('ep_count')
    if ep_count and str(ep_count) != str(len(episodes)):
        count_note = f'（课程页标注 {ep_count} 节）'
    lines.append(f'总课时数：{len(episodes)} 节{count_note}')
    status_bits = ['已购买' if purchased else '未购买']
    if user_status.get('is_expired'):
        status_bits.append('已过期')
    expiry = str(user_status.get('user_expiry_content') or '').strip()
    if expiry:
        status_bits.append(f'有效期：{expiry}')
    lines.append('购买状态：' + '，'.join(status_bits))
    lines.append(f'观看进度：{_cheese_progress_text(user_status)}')
    cover = str(data.get('cover') or '').strip()
    if cover:
        lines.append(f'课程封面：{cover}')
    release_status = str(data.get('release_status') or '').strip()
    if release_status:
        lines.append(f'更新状态：{release_status}')

    lines.append('')
    lines.append('【课时目录】')
    lines.append(f'共 {len(episodes)} 节（序号 | ep_id | 时长 | 状态 | 标题）')
    lines.append('状态说明：试看=该课时可试看；需购=未购不可看；已购=已购买可看')
    for idx, ep in enumerate(episodes, 1):
        ep_id = ep.get('id')
        try:
            seq = int(ep.get('index') or idx)
        except (TypeError, ValueError):
            seq = idx
        try:
            dur = int(ep.get('duration') or 0)
        except (TypeError, ValueError):
            dur = 0
        label = _cheese_episode_access(ep, user_status)[1]
        ep_title = str(ep.get('title') or '无标题').replace('\r', ' ').replace('\n', ' ').strip()
        lines.append(f'- {seq:03d} | ep{ep_id} | {format_timecode(dur)} | {label} | {ep_title}')

    lines.append('')
    lines.append('【调用指引】')
    lines.append('- 拉取单节课时：把 `ep<ep_id>`（例如 `ep279596`）作为 url 传入 BilibiliFetch；'
                 '也可传完整链接 https://www.bilibili.com/cheese/play/ep<ep_id>')
    lines.append('- 单节课时默认返回课程上下文 + 站方字幕；站方无字幕时自动走 SenseVoiceSmall ASR 语音转写，'
                 '缓存按 ep_<ep_id>_<cid> 落盘')
    lines.append('- 视觉采样：传 snapshots="all" / "0-300" / "10,60" / "cover"；'
                 '课堂无雪碧图时会自动降级并给出提示')
    lines.append('- 弹幕、评论与高能进度条不适用于课堂，课堂模式会忽略这些参数')
    return '\n'.join(lines)


def _pick_cheese_subtitle(subtitles, lang_code: str | None = None) -> tuple:
    mapping = {}
    for sub in subtitles or []:
        if not isinstance(sub, dict):
            continue
        lan = sub.get('lan')
        url = sub.get('subtitle_url')
        if lan and url:
            if str(url).startswith('//'):
                url = 'https:' + str(url)
            mapping[lan] = url
    if not mapping:
        return (None, None)
    ai_lans = [lan for lan in mapping if str(lan).startswith('ai')]
    if lang_code and lang_code in mapping:
        selected = lang_code
    elif lang_code and str(lang_code).startswith('ai') and ai_lans:
        selected = ai_lans[0]
    elif 'ai-zh' in mapping:
        selected = 'ai-zh'
    elif ai_lans:
        selected = ai_lans[0]
    elif 'zh-CN' in mapping:
        selected = 'zh-CN'
    elif 'zh-Hans' in mapping:
        selected = 'zh-Hans'
    else:
        selected = next(iter(mapping))
    return (selected, mapping[selected])


def _cheese_official_subtitles(aid, cid, headers: dict, lang_code: str | None = None):
    """优先查站方字幕：/x/player/wbi/v2 实测只需 aid+cid，付费课堂通常 0 条。"""
    try:
        params = {'aid': aid, 'cid': cid}
        resp = requests.get(PLAYER_WBI_API_URL, params=params, headers=headers, timeout=12)
        payload = resp.json()
        if not isinstance(payload, dict) or payload.get('code') != 0:
            logging.info('Cheese official subtitle check: no usable response.')
            return None
        subs = (((payload.get('data') or {}).get('subtitle') or {}).get('subtitles') or [])
        if not subs:
            logging.info('Cheese official subtitle check: 0 subtitles.')
            return None
        lan, url = _pick_cheese_subtitle(subs, lang_code)
        if not url:
            return None
        static_headers = {
            'User-Agent': headers.get('User-Agent', 'Mozilla/5.0'),
            'Accept': 'application/json, text/plain, */*',
        }
        sub_resp = requests.get(url, headers=static_headers, timeout=12)
        if not getattr(sub_resp, 'ok', False):
            return None
        sub_payload = sub_resp.json()
        body = sub_payload.get('body') if isinstance(sub_payload, dict) else None
        if not isinstance(body, list) or not body:
            return None
        source = 'bilibili_ai_subtitle' if str(lan).startswith('ai') else 'bilibili_cc'
        return {'body': body, '_source': source, '_lang': lan}
    except Exception as exc:
        logging.warning(f"Cheese official subtitle check failed: {type(exc).__name__}")
        return None


def _format_cheese_subtitle(body, label: str, sub_range: str | None = None) -> str:
    range_start = range_end = None
    if sub_range:
        m = re.match(r'^\s*(\d+(?:\.\d+)?)?\s*[-~]\s*(\d+(?:\.\d+)?)?\s*$', str(sub_range))
        if m:
            range_start = float(m.group(1)) if m.group(1) else None
            range_end = float(m.group(2)) if m.group(2) else None
    filtered = []
    for item in body or []:
        if not isinstance(item, dict):
            continue
        try:
            t_from = float(item.get('from', 0) or 0)
        except (TypeError, ValueError):
            continue
        if range_start is not None and t_from < range_start:
            continue
        if range_end is not None and t_from > range_end:
            continue
        filtered.append(item)
    if not filtered:
        hint = ''
        if range_start is not None or range_end is not None:
            hint = f'（区间 {sub_range} 内无台词；可换区间或去掉 sub_range 取全文）'
        return f'【字幕来源：{label}】\n（未获取到字幕内容）{hint}'

    lines = [f"[{_format_seconds(it.get('from', 0))}] {it.get('content', '')}" for it in filtered]
    text = '\n'.join(lines).strip()
    header = f"【字幕来源：{label}｜共 {len(lines)} 句｜末句时间 {_format_seconds(filtered[-1].get('from', 0))}s】"
    if len(text) > SUBTITLE_TEXT_LIMIT:
        cut_at = text.rfind('\n', 0, SUBTITLE_TEXT_LIMIT)
        if cut_at < SUBTITLE_TEXT_LIMIT // 2:
            cut_at = SUBTITLE_TEXT_LIMIT
        last_line = text[:cut_at].rsplit('\n', 1)[-1]
        tail_ts = last_line[1:last_line.find(']')] if last_line.startswith('[') and ']' in last_line else '?'
        text = text[:cut_at].rstrip()
        header += (f"\n【已截断至 {tail_ts}s，全文超 {SUBTITLE_TEXT_LIMIT} 字；"
                   f"续读请传 sub_range=\"{tail_ts}-{_format_seconds(filtered[-1].get('from', 0))}\"】")
    return header + '\n' + text


def _cheese_video_stream(aid, cid, ep_id, headers: dict, quality: str = 'scan') -> tuple:
    """课堂视频流（供无雪碧图时的流抽帧使用）：不硬拉 4K。"""
    data = _cheese_playurl_data(aid, cid, ep_id, headers, {
        'fnval': 16, 'fourk': 0, 'qn': 80 if quality == 'hd' else 64})
    dash = data.get('dash') or {}
    videos = [v for v in (dash.get('video') or []) if isinstance(v, dict)]
    if not videos:
        durl = data.get('durl') or []
        if durl and isinstance(durl[0], dict):
            url = durl[0].get('url') or (durl[0].get('backup_url') or [None])[0]
            if url:
                return url, int(data.get('width') or 0), int(data.get('height') or 0)
        return None, 0, 0

    def _h(v):
        try:
            return int(v.get('height') or 0)
        except (TypeError, ValueError):
            return 0

    if quality == 'hd':
        pool = [v for v in videos if 0 < _h(v) <= 1080] or videos
        best = max(pool, key=lambda v: (_h(v), v.get('bandwidth') or 0))
    else:
        pool = [v for v in videos if 240 <= _h(v) <= 480]
        if not pool:
            pool = [v for v in videos if _h(v) <= 720]
        if not pool:
            pool = videos
        best = min(pool, key=lambda v: (abs(_h(v) - 360), v.get('bandwidth') or 0))
    url = best.get('baseUrl') or best.get('base_url')
    return url, int(best.get('width') or 0), _h(best)


def _build_cheese_visual_bundle(spec: dict, *, ep_id, aid, cid, headers: dict, shot_data: dict,
                                duration, cover_url: str, img_dir: str,
                                hd_snapshot: bool = False) -> dict:
    """课堂视觉采样：有 videoshot 走既有雪碧图链路；无雪碧图时短课时流抽帧，否则降级封面。"""
    mode = spec.get('mode')
    frames = []
    note = ''
    resolution = ''
    precomposed = False
    if mode == 'cover':
        path = fetch_cover_image(cover_url, img_dir, f'ep_{ep_id}', headers)
        if path:
            frames = [(0.0, path)]
            note = '已获取课程封面原图'
        else:
            note = '封面获取失败'
        return {'frames': frames, 'mode': 'cover', 'note': note, 'resolution': resolution,
                'precomposed': True}
    if mode not in ('overview', 'range', 'points'):
        return {'frames': [], 'mode': None, 'note': '', 'resolution': ''}

    has_sheet = bool(shot_data and shot_data.get('image'))
    if has_sheet:
        # 课堂 videoshot 可用：直接走雪碧图，不再调 /x/player/playurl（课堂 bvid 不存在，
        # 旧链路会白跑两次 400 并拖慢十几秒）。
        total = float(duration) if isinstance(duration, (int, float)) and duration else 0.0
        if mode == 'points':
            times = [float(t) for t in (spec.get('points') or [])]
            frames = slice_videoshot(shot_data, times, img_dir, f'ep_{ep_id}')
            note = '数据源：B站 videoshot 雪碧图（预览帧，适合看结构，不适合读小字）'
            return {'frames': frames, 'mode': mode, 'note': note, 'resolution': ''}
        start = 0.0 if mode == 'overview' else float(spec.get('start') or 0.0)
        end = total if mode == 'overview' else float(spec.get('end') or 0.0)
        if end <= start:
            end = max(start + 1.0, total or start + 1.0)
        if total:
            end = min(end, total)
        span = max(0.5, end - start)
        target = max(4, min(16, int(round(span / 1.5)) + 1))
        if span > 60.0 and not hd_snapshot:
            try:
                smart = slice_videoshot_smart(shot_data, start, end, target, img_dir, f'ep_{ep_id}')
            except Exception as exc:
                logging.warning(f'cheese smart videoshot failed: {type(exc).__name__}')
                smart = None
            if smart and smart.get('frames'):
                return {
                    'frames': smart['frames'], 'mode': mode,
                    'note': '数据源：B站 videoshot 智能筛帧（AKS 递归判定二分 + Max-Gap 兜底，'
                            '适合看结构，不适合读小字）',
                    'smart_meta': smart,
                }
        times = plan_range_times(start, end, target)
        frames = slice_videoshot(shot_data, times, img_dir, f'ep_{ep_id}')
        note = '数据源：B站 videoshot 雪碧图（预览帧，适合看结构，不适合读小字）'
        return {'frames': frames, 'mode': mode, 'note': note, 'resolution': ''}

    total = float(duration) if isinstance(duration, (int, float)) and duration else 0.0
    if mode == 'range':
        try:
            span = float(spec.get('end') or 0.0) - float(spec.get('start') or 0.0)
        except (TypeError, ValueError):
            span = 0.0
        short_enough = 0 < span <= CHEESE_STREAM_FRAME_MAX_SEC
    else:
        short_enough = (not total) or total <= CHEESE_STREAM_FRAME_MAX_SEC

    if short_enough:
        stream, w, h = _cheese_video_stream(aid, cid, ep_id, headers,
                                            quality='hd' if hd_snapshot else 'scan')
        resolution = f'{w}x{h}' if w and h else ''
        if stream:
            if mode == 'points':
                times = [float(t) for t in (spec.get('points') or [])]
                frames = sample_stream_frames(stream, times, img_dir, f'ep_{ep_id}', headers,
                                              tag='cheese_snapshot')
                note = '课堂无 videoshot 雪碧图，已回退 pugv 视频流单点抽帧'
            else:
                start = 0.0 if mode == 'overview' else float(spec.get('start') or 0.0)
                end = total if mode == 'overview' else float(spec.get('end') or 0.0)
                if end <= start:
                    end = max(start + 1.0, total or start + 1.0)
                span = max(0.5, end - start)
                target = max(4, min(16, int(round(span / 1.5)) + 1))
                times = plan_range_times(start, end, target)
                frames = sample_stream_batch(stream, start, end, len(times), img_dir,
                                             f'ep_{ep_id}', headers, tag='cheese_grid')
                if not frames:
                    frames = sample_stream_frames(stream, times, img_dir, f'ep_{ep_id}', headers,
                                                  tag='cheese_grid_single')
                if frames:
                    grid_path = os.path.join(img_dir, f'grid_ep_{ep_id}_{int(time.time())}.jpg')
                    try:
                        size = compose_timeline_grid(frames, grid_path)
                    except Exception as exc:
                        logging.error(f'cheese grid compose failed: {type(exc).__name__}')
                        size = None
                    if size:
                        frames = [(frames[0][0], grid_path)]
                        precomposed = True
                        note = (f'课堂无 videoshot 雪碧图，已回退 pugv 视频流等距抽帧'
                                f'（{size[0]}x{size[1]}）')
                    else:
                        note = '课堂无 videoshot 雪碧图，已回退 pugv 视频流抽帧（网格合成失败，逐帧返回）'
                else:
                    note = '课堂无 videoshot 雪碧图，pugv 视频流抽帧失败'

    if not frames:
        path = fetch_cover_image(cover_url, img_dir, f'ep_{ep_id}', headers)
        if path:
            frames = [(0.0, path)]
            mode = 'cover'
        precomposed = True
        if short_enough:
            note = '课堂未提供 videoshot 雪碧图，pugv 视频流抽帧也未成功，已降级返回封面/提示。'
        else:
            note = (f"课堂未提供 videoshot 雪碧图，且课时时长 {format_timecode(total) if total else '未知'} "
                    f"超过短课时流抽帧安全上限（{format_timecode(CHEESE_STREAM_FRAME_MAX_SEC)}），"
                    '已降级返回封面。可传 snapshots="cover" 或较短区间重试。')
    return {'frames': frames, 'mode': mode, 'note': note, 'resolution': resolution,
            'precomposed': precomposed}


def process_cheese_enhanced(kind: str, identifier: str, lang_code: str | None = None,
                            danmaku_num: int = 0, comment_num: int = 0,
                            snapshot_at_times: list | None = None, need_subs: bool | None = None,
                            need_pbp: bool | None = None, hd_snapshot: bool = False,
                            sub_range: str | None = None, *, image_offset: int = 0):
    """B 站课堂入口：kind='season' → 课程信息+完整目录；kind='episode' → 单节课时。"""
    spec = parse_snapshot_spec(snapshot_at_times)
    is_secondary_visual = spec.get('mode') in ('points', 'range', 'cover')
    if need_subs is None:
        need_subs = not is_secondary_visual
    if need_pbp is None:
        need_pbp = not is_secondary_visual

    cookie = build_bilibili_cookie()
    headers = _cheese_headers(cookie)

    if kind == 'season':
        data = fetch_cheese_season(season_id=identifier, headers=headers)
        return {'content': [{'type': 'text', 'text': _format_cheese_season(data)}]}

    data = fetch_cheese_season(ep_id=identifier, headers=headers)
    episodes = [e for e in (data.get('episodes') or []) if isinstance(e, dict)]
    target = next((ep for ep in episodes if str(ep.get('id')) == str(identifier)), None)
    course_title = str(data.get('title') or '未知课程').strip()
    if target is None:
        return {'content': [{'type': 'text', 'text': (
            '【课堂课时未找到】\n'
            f'课程：{course_title}\n'
            f'未能在该课程的课时列表中定位 ep{identifier}。'
            f'请传 `ss{data.get("season_id") or ""}` 查看完整课时目录，再用目录里的 ep_id 调用。')}]}

    user_status = data.get('user_status') if isinstance(data.get('user_status'), dict) else {}
    purchased = _cheese_user_purchased(user_status)
    trial = _cheese_episode_is_trial(target)
    ep_title = str(target.get('title') or '无标题').replace('\r', ' ').replace('\n', ' ').strip()
    try:
        duration = int(target.get('duration') or 0)
    except (TypeError, ValueError):
        duration = 0
    aid = target.get('aid')
    cid = target.get('cid')
    cover = str(target.get('cover') or data.get('cover') or '').strip()

    if not (purchased or trial):
        season_id = data.get('season_id') or ''
        text = (
            '【课堂课时需购买】\n'
            f'课程：{course_title}\n'
            f'课时：ep{identifier}《{ep_title}》（{format_timecode(duration)}）\n'
            '状态：当前账号未购买该课程，且该课时不是试看课时，无法拉取音视频与字幕。\n'
            f'建议：请在 B 站购买课程后重试；或先传 `ss{season_id}` 查看完整课时目录，'
            '挑选标注「试看」的课时。')
        return {'content': [{'type': 'text', 'text': text}]}

    if not aid or not cid:
        return {'content': [{'type': 'text', 'text': (
            '【课堂课时信息缺失】\n'
            f'课程：{course_title}\n'
            f'课时：ep{identifier} 缺少 aid/cid，无法拉流。')}]}

    # 视觉可用性探测（videoshot 只传 aid+cid 即可；bvid 传空不影响）。
    shot_data = {}
    if spec.get('mode') != 'none':
        try:
            shot_data = fetch_videoshot('', aid, cid, headers) or {}
        except Exception as exc:
            logging.warning(f'Cheese videoshot probe failed: {type(exc).__name__}')
            shot_data = {}
    has_sheet = bool(shot_data.get('image'))

    subs_text = ''
    if need_subs:
        official = _cheese_official_subtitles(aid, cid, headers, lang_code)
        if official:
            label = _SOURCE_LABELS.get(official.get('_source') or 'none',
                                       official.get('_source') or '无')
            subs_text = _format_cheese_subtitle(official.get('body') or [], label, sub_range)
        else:
            _ASR_TRACE.set({})
            asr_result = transcribe_cheese_audio_asr(identifier, aid, cid, headers, duration)
            if asr_result and asr_result.get('skipped'):
                subs_text = (
                    '【字幕来源：无】\n'
                    f'（站方无字幕；本课时时长 {format_timecode(duration)}，超过单次同步转写安全上限 '
                    f'{format_timecode(CHEESE_ASR_SINGLE_SHOT_MAX_SEC)}，本次已跳过 ASR 以防整单超过 60s 同步超时）\n'
                    '降级建议：优先在 B 站客户端查看；或传 snapshots 取画面辅助理解。'
                    '如需分段转写，可在本地切分音频后处理。')
            elif asr_result:
                label = f"ASR语音转写（{asr_result.get('model') or ASR_DEFAULT_MODEL}）"
                subs_text = _format_cheese_subtitle(asr_result.get('segments') or [], label, sub_range)
                if asr_result.get('cached'):
                    subs_text += '\n（命中本地 ASR 缓存，未重复拉音/转写）'
            else:
                subs_text = '【字幕来源：无】\n（站方无字幕，ASR 语音转写未成功）' + _asr_status()

    up_info = data.get('up_info') if isinstance(data.get('up_info'), dict) else {}
    info_lines = [
        '【课程信息】',
        f'课程标题：{course_title}',
        f'UP 主：{str(up_info.get("uname") or "未知 UP 主")}（MID: {str(up_info.get("mid") or "未知")}）',
        f'课时标题：{ep_title}',
        f'课时 ID：ep{identifier}',
        f'AID：{aid}',
        f'CID：{cid}',
        f'课时序号：第 {target.get("index") or "?"} 节 / 共 {len(episodes)} 节',
        f'时长：{format_timecode(duration)}（{duration}s）',
        f'购买状态：{"已购买" if purchased else "未购买"}'
        + ('；当前课时可试看' if (not purchased and trial) else ''),
    ]
    if cover:
        info_lines.append(f'封面：{cover}')
    if spec.get('mode') != 'none':
        if has_sheet:
            try:
                preview_count = len(shot_data.get('index') or [])
            except Exception:
                preview_count = 0
            info_lines.append(f'画面采样：videoshot 雪碧图可用（{preview_count} 帧预览），'
                              '可传 snapshots="all" / "0-300" / "10,60"')
        else:
            info_lines.append('画面采样：videoshot 雪碧图不可用；传 snapshots 时会自动降级'
                              '（短课时走流抽帧，否则返回封面/提示）')

    images_to_add = []
    snapshot_text = ''
    if spec.get('mode') not in (None, 'none'):
        img_dir = resolve_image_dir(f'ep_{identifier}', ep_title)
        bundle = _build_cheese_visual_bundle(
            spec, ep_id=identifier, aid=aid, cid=cid, headers=headers, shot_data=shot_data,
            duration=duration, cover_url=cover, img_dir=img_dir, hd_snapshot=hd_snapshot)
        frames = bundle.get('frames') or []
        note = bundle.get('note') or ''
        resolution = bundle.get('resolution') or ''
        mode = bundle.get('mode')
        precomposed = bool(bundle.get('precomposed'))
        if frames and not precomposed and mode in ('overview', 'range'):
            grid_path = os.path.join(img_dir, f'grid_ep_{identifier}_{int(time.time())}.jpg')
            try:
                size = compose_timeline_grid(frames, grid_path)
            except Exception as exc:
                logging.error(f'cheese grid compose failed: {type(exc).__name__}')
                size = None
            if size:
                frames = [(frames[0][0], grid_path)]
                note = (note + '；' if note else '') + f'已合成分镜网格 {size[0]}x{size[1]}'
        if frames:
            snapshot_text = f'\n\n【课堂画面采样】共 {len(frames)} 张。'
            if note:
                snapshot_text += f'\n{note}'
            if resolution:
                snapshot_text += f'\n抽帧分辨率：{resolution}'
            images_to_add, references = _snapshot_attachments(frames, mode, image_offset)
            if references:
                snapshot_text += '\n' + references
        else:
            snapshot_text = '\n\n【课堂画面采样】未取到画面帧。'
            if note:
                snapshot_text += f'\n{note}'

    text_parts = ['\n'.join(info_lines)]
    if need_subs:
        text_parts.append('\n【字幕内容】\n' + subs_text)
    if snapshot_text:
        text_parts.append(snapshot_text)
    if danmaku_num or comment_num:
        text_parts.append('\n【提示】课堂模式不提供弹幕/评论数据，已忽略对应参数。')
    full_text = '\n'.join(text_parts).strip()

    if not images_to_add:
        return {'content': [{'type': 'text', 'text': full_text}]}
    full_text += ('\n\n【快照使用提示】\n以上课堂画面采样已作为多模态图片提供；'
                  '需要更清晰的小字时，可用 snapshots 传对应秒数重试。')
    return {'content': [{'type': 'text', 'text': full_text}, *images_to_add]}


def handle_single_request(data: dict, *, image_offset: int = 0):
    """Handles a single request dictionary and returns the result data."""
    valid_actions = {'fetch_video', 'search', 'get_up_videos'}
    command = data.get('command')
    action = (command if isinstance(command, str) and command in valid_actions
              else data.get('action', 'fetch_video'))
    if action not in valid_actions:
        raise ValueError(f"不支持的 action 参数: '{action}'。可用的 actions 包含: {sorted(list(valid_actions))}")
    
    if action == 'search':
        keyword = data.get('keyword')
        if not keyword:
            raise ValueError("Missing required argument: keyword for search")
        search_type = data.get('search_type', 'video')
        page = int(data.get('page', 1))
        return search_bilibili(keyword, search_type, page)
    
    elif action == 'get_up_videos':
        mid = data.get('mid')
        if not mid:
            raise ValueError("Missing required argument: mid for get_up_videos")
        pn = int(data.get('pn', 1))
        ps = int(data.get('ps', 30))
        return get_up_videos(str(mid), pn, ps)

    else: # Default: fetch_video
        url = data.get('url')
        lang = data.get('lang')
        if not lang:
            lang = read_config_value('BILIBILI_SUB_LANG') or None
        # Robust integer parsing with default fallbacks and sensible upper/lower bounds
        try:
            danmaku_num = int(data.get('danmaku_num', 0))
            danmaku_num = max(0, min(danmaku_num, 1000))
        except (ValueError, TypeError):
            danmaku_num = 0

        try:
            comment_num = int(data.get('comment_num', 0))
            comment_num = max(0, min(comment_num, 100))
        except (ValueError, TypeError):
            comment_num = 0
        
        # Parse snapshot_at_times if provided (comma separated string or list)
        snapshots_raw = data.get('snapshots')
        snapshot_at_times = []
        if isinstance(snapshots_raw, list):
            snapshot_at_times = snapshots_raw
        elif isinstance(snapshots_raw, str) and snapshots_raw.strip():
            snapshot_at_times = [s.strip() for s in snapshots_raw.split(',') if s.strip()]

        if not url:
            raise ValueError("Missing required argument: url")

        # Robust boolean parsing（未显式传参时传 None，由主入口按 snapshots 粒度决定）
        raw_need_subs = data.get('need_subs')
        if raw_need_subs is None or (isinstance(raw_need_subs, str) and not raw_need_subs.strip()):
            need_subs = None
        elif isinstance(raw_need_subs, str):
            need_subs = raw_need_subs.strip().lower() not in ('false', '0', 'no', 'off')
        else:
            need_subs = bool(raw_need_subs)

        raw_need_pbp = data.get('need_pbp')
        if raw_need_pbp is None or (isinstance(raw_need_pbp, str) and not raw_need_pbp.strip()):
            need_pbp = None
        elif isinstance(raw_need_pbp, str):
            need_pbp = raw_need_pbp.strip().lower() not in ('false', '0', 'no', 'off')
        else:
            need_pbp = bool(raw_need_pbp)
            
        hd_snapshot = data.get('hd_snapshot')
        if isinstance(hd_snapshot, str):
            value = hd_snapshot.strip().lower()
            hd_snapshot = value in ('true', '1', 'yes', 'on') if value else None
        elif hd_snapshot is not None:
            hd_snapshot = bool(hd_snapshot)

        sub_range = data.get('sub_range')
        if sub_range is not None:
            sub_range = str(sub_range).strip() or None

        return process_bilibili_enhanced(
            url, lang_code=lang, danmaku_num=danmaku_num, comment_num=comment_num,
            snapshot_at_times=snapshot_at_times, need_subs=need_subs, need_pbp=need_pbp,
            hd_snapshot=hd_snapshot, sub_range=sub_range, image_offset=image_offset,
        )

if __name__ == "__main__":
    input_data_raw = sys.stdin.read()
    output = {}

    try:
        if not input_data_raw.strip():
            raise ValueError("No input data received from stdin.")

        input_data = json.loads(input_data_raw)
        
        # Check for serial/batch calls (command1, command2, etc.)
        # Note: If single request contains keys with digits like danmaku_num, they shouldn't trigger misdetection.
        is_serial = any(
            (key.startswith('command') and key[len('command'):].isdigit()) or 
            (key.startswith('url') and key[len('url'):].isdigit()) 
            for key in input_data
        )
        
        if is_serial:
            logging.info("Detected serial/batch request.")
            content = []
            # Find all indices
            indices = sorted(list(set([re.findall(r'\d+', k)[0] for k in input_data.keys() if re.findall(r'\d+', k)])))
            if not indices: # Fallback if no digits found but suspected serial
                indices = ['']

            # 批量调用共享图片上限，避免多个任务合并后撑爆多模态请求体。
            remaining_images = MAX_SNAPSHOT_IMAGES
            for idx in indices:
                # Extract parameters for this index
                sub_data = {k.replace(idx, ''): v for k, v in input_data.items() if k.endswith(idx)}
                try:
                    res = handle_single_request(sub_data, image_offset=MAX_SNAPSHOT_IMAGES - remaining_images)
                    content.append({"type": "text", "text": f"--- 任务 {idx} 结果 ---"})
                    if isinstance(res, dict) and isinstance(res.get("content"), list):
                        for part in res["content"]:
                            if part.get("type") == "text":
                                content.append({"type": "text", "text": part["text"]})
                            elif part.get("type") == "image_url" and remaining_images > 0:
                                content.append({"type": "image_url", "image_url": part["image_url"]})
                                remaining_images -= 1
                    else:
                        content.append({"type": "text", "text": res if isinstance(res, str) else json.dumps(res, ensure_ascii=False)})
                except Exception as e:
                    content.append({"type": "text", "text": f"--- 任务 {idx} 失败 ---\n错误: {e}"})

            output = {"status": "success", "result": {"content": content}}
        else:
            result_data = handle_single_request(input_data)
            if not isinstance(result_data, dict) or not isinstance(result_data.get("content"), list):
                result_data = {"content": [{"type": "text", "text": result_data if isinstance(result_data, str) else json.dumps(result_data, ensure_ascii=False)}]}
            output = {"status": "success", "result": result_data}

    except (json.JSONDecodeError, ValueError) as e:
        output = {"status": "error", "error": f"Input Error: {e}"}
    except VideoInfoError as e:
        output = {"status": "error", "error": str(e)}
    except CheeseError as e:
        output = {"status": "error", "error": str(e)}
    except Exception as e:
        logging.exception("An unexpected error occurred during plugin execution.")
        output = {"status": "error", "error": f"An unexpected error occurred: {e}"}

    # Output JSON to stdout
    # Use sys.stdout.buffer to write UTF-8 encoded bytes directly, avoiding Windows console encoding issues
    sys.stdout.buffer.write(json.dumps(output, indent=2, ensure_ascii=False).encode('utf-8'))
    sys.stdout.buffer.write(b'\n')
    sys.stdout.buffer.flush()

# Removed main() function definition as it's replaced by the __main__ block
