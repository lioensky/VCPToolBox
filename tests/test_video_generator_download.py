"""VideoGenerator 的视频下载：失败要重试，不留半截文件；run with unittest discovery."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

PLUGIN = Path(__file__).resolve().parents[1] / 'Plugin' / 'VideoGenerator' / 'video_handler.py'
spec = importlib.util.spec_from_file_location('video_generator_download', PLUGIN)
video = importlib.util.module_from_spec(spec)
spec.loader.exec_module(video)
FILM = bytes(range(256)) * 400


class VideoDownloadTests(unittest.TestCase):
    def download(self, *answers):
        """依次用 answers 回应每次请求（状态码、'cut' 或 'whole'，最后一项重复），返回 file/video 里留下的文件。"""
        asked = []

        class Vendor(BaseHTTPRequestHandler):
            def do_GET(self):
                answer = answers[min(len(asked), len(answers) - 1)]
                asked.append(answer)
                body = b'' if isinstance(answer, int) else FILM
                self.send_response(answer if isinstance(answer, int) else 200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body[:len(body) // 2] if answer == 'cut' else body)

            def log_message(self, *args):
                pass

        server = HTTPServer(('127.0.0.1', 0), Vendor)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as directory, \
                    patch.object(video, '__file__', str(Path(directory) / 'Plugin' / 'VideoGenerator' / 'video_handler.py')), \
                    patch.object(video, 'log_event'), patch.object(video.time, 'sleep'):
                video.download_video(f'http://127.0.0.1:{server.server_port}/film.mp4', 'req-1')
                files = {file.name: 'whole' if file.read_bytes() == FILM else 'half'
                         for file in (Path(directory) / 'file' / 'video').iterdir()}
        finally:
            server.shutdown()
            server.server_close()
        return files

    def test_busy_server_is_asked_again(self):
        self.assertEqual(self.download(503, 'whole'), {'req-1.mp4': 'whole'})

    def test_broken_download_starts_over(self):
        self.assertEqual(self.download('cut', 'cut', 'whole'), {'req-1.mp4': 'whole'})

    def test_nothing_half_is_left_when_every_try_breaks(self):
        self.assertEqual(self.download('cut'), {})


if __name__ == '__main__':
    unittest.main()
