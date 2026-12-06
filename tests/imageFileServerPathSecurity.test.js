const test = require('node:test');
const assert = require('node:assert/strict');

const {
  containsParentDirectorySegment,
  createPathSecurityMiddleware,
  SECURITY_CONFIG,
  stopSecurityManager
} = require('../Plugin/ImageFileServer/image-file-server.js');

test.after(() => {
  stopSecurityManager();
});

test('allows ordinary repeated dots inside media title path segments', () => {
  const reportedPath = '/bilibili/%E5%8F%AF%E6%8E%A7%E8%81%9A%E5%8F%98%E6%98%AF%E7%BB%88%E6%9E%81%E8%83%BD%E6%BA%90......%E5%90%97%EF%BC%9F/hd_snapshot_BV1xNNZ6XEu9_300s.jpg';

  assert.equal(containsParentDirectorySegment(reportedPath), false);
  assert.equal(containsParentDirectorySegment('/bilibili/title...with...dots/image.jpg'), false);
  assert.equal(containsParentDirectorySegment('/bilibili/......../image.jpg'), false);
});

test('rejects literal and URL-encoded parent directory segments', () => {
  const dangerousPaths = [
    '/../secret.jpg',
    '/safe/../secret.jpg',
    '/safe/..',
    '/safe/%2e%2e/secret.jpg',
    '/safe/%2E%2E/secret.jpg',
    '/safe/%2e./secret.jpg',
    '/safe/.%2e/secret.jpg'
  ];

  for (const requestedPath of dangerousPaths) {
    assert.equal(
      containsParentDirectorySegment(requestedPath),
      true,
      `expected parent directory segment to be rejected: ${requestedPath}`
    );
  }
});

test('does not confuse dot-prefixed or dot-containing names with parent traversal', () => {
  const safePaths = [
    '/safe/.../image.jpg',
    '/safe/..title/image.jpg',
    '/safe/title../image.jpg',
    '/safe/a..b/image.jpg',
    '/safe/.hidden/image.jpg'
  ];

  for (const requestedPath of safePaths) {
    assert.equal(
      containsParentDirectorySegment(requestedPath),
      false,
      `expected ordinary path segment to be allowed: ${requestedPath}`
    );
  }
});

test('treats malformed URL encoding as unsafe', () => {
  assert.equal(containsParentDirectorySegment('/safe/%E0%A4%A/image.jpg'), true);
});

function runPathSecurityMiddleware(serviceType, reqPath) {
  const middleware = createPathSecurityMiddleware(serviceType);
  let statusCode = 200;
  let body = null;
  let nextCalled = false;
  const req = { path: reqPath, ip: '127.0.0.1' };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    type() {
      return this;
    },
    send(payload) {
      body = payload;
      return this;
    }
  };
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { statusCode, body, nextCalled };
}

test('allows ComfyUIGen audio and modern media extensions (.flac, .mp3, .wav, .ogg, .opus, .m4a, .aac) on both Image and File routes', () => {
  const mediaPaths = [
    '/comfyuigen/99e7e1b0-c3ad-4a6a-a936-96641055ea2b.flac',
    '/comfyuigen/sonata.MP3',
    '/comfyuigen/sample.wav',
    '/comfyuigen/voice.ogg',
    '/comfyuigen/track.opus',
    '/comfyuigen/clip.m4a',
    '/comfyuigen/stream.aac',
    '/comfyuigen/cover.avif'
  ];

  for (const mediaPath of mediaPaths) {
    const imageRes = runPathSecurityMiddleware('Image', mediaPath);
    assert.equal(imageRes.nextCalled, true, `Image route should allow ${mediaPath}`);
    assert.equal(imageRes.statusCode, 200);
  }

  for (const ext of ['.flac', '.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac']) {
    assert.equal(SECURITY_CONFIG.ALLOWED_FILE_EXTENSIONS.includes(ext), true);
    const fileRes = runPathSecurityMiddleware('File', `/dailynote/audio_sample${ext}`);
    assert.equal(fileRes.nextCalled, true, `File route should allow ${ext}`);
    assert.equal(fileRes.statusCode, 200);
  }
});

test('continues to reject non-whitelisted executable or config extensions with 403', () => {
  for (const forbiddenPath of ['/comfyuigen/shell.js', '/comfyuigen/config.env', '/comfyuigen/payload.exe']) {
    const imageRes = runPathSecurityMiddleware('Image', forbiddenPath);
    assert.equal(imageRes.nextCalled, false);
    assert.equal(imageRes.statusCode, 403);
    assert.match(String(imageRes.body), /File type not allowed/);
  }
});