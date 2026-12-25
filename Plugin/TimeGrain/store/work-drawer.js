'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ALLOWED_WORK_EXTENSIONS = Object.freeze(new Set([
  '.md', '.txt', '.html', '.svg', '.json', '.csv', '.css', '.mid', '.midi'
]));
const MAX_WORK_FILE_BYTES = 256 * 1024;
const MAX_WORK_FILES_PER_AGENT = 50;
const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\..*)?$/i;

function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) < 0x20) return true;
  }
  return false;
}

function isWindowsReservedName(name) {
  const raw = String(name || '').trim();
  if (!raw) return true;
  const base = path.win32.basename(raw).replace(/[. ]+$/, '');
  return !base || WIN_RESERVED_DEVICE_RE.test(base);
}

function isSafeAgentName(agentId) {
  const clean = String(agentId || '').trim();
  if (
    !clean ||
    clean === '.' ||
    clean === '..' ||
    clean.endsWith('.') ||
    clean.includes('..') ||
    /[<>:"/\\|?*]/.test(clean) ||
    hasControlChars(clean) ||
    clean.length > 80 ||
    WIN_RESERVED_DEVICE_RE.test(clean)
  ) {
    return false;
  }
  return true;
}

function sanitizeAgentDirName(agentId) {
  const clean = String(agentId || '').trim();
  if (!isSafeAgentName(clean)) {
    throw new Error(`成员目录名不合法：${agentId}`);
  }
  return clean;
}

function sanitizeWorkFileName(fileName) {
  const raw = String(fileName || '').trim();
  if (
    !raw ||
    raw.startsWith('.') ||
    raw.endsWith('.') ||
    raw.includes('..') ||
    raw.includes('/') ||
    raw.includes('\\') ||
    /[<>:"|?*]/.test(raw) ||
    hasControlChars(raw) ||
    raw.length > 120 ||
    isWindowsReservedName(raw)
  ) {
    throw new Error(`文件名不合法：${fileName}`);
  }
  if (path.basename(raw) !== raw) {
    throw new Error(`文件名不能包含路径：${fileName}`);
  }
  const ext = path.extname(raw).toLowerCase();
  if (!ext) {
    return `${raw}.md`;
  }
  if (!ALLOWED_WORK_EXTENSIONS.has(ext)) {
    throw new Error(`不支持的作品文件类型：${ext}（仅允许 ${Array.from(ALLOWED_WORK_EXTENSIONS).join(', ')}）`);
  }
  return raw;
}

function writeWorkDrawerFile({ worksRoot, agentId, fileName, content = '' }) {
  if (!worksRoot) {
    throw new Error('当前未配置个人作品目录');
  }
  const safeAgent = sanitizeAgentDirName(agentId);
  const safeFile = sanitizeWorkFileName(fileName);
  const text = String(content ?? '');
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength > MAX_WORK_FILE_BYTES) {
    throw new Error(`作品文件过大（${byteLength} 字节，上限 ${MAX_WORK_FILE_BYTES} 字节）`);
  }

  const agentDir = path.resolve(worksRoot, safeAgent);
  const fullPath = path.resolve(agentDir, safeFile);
  if (!fullPath.startsWith(agentDir + path.sep)) {
    throw new Error('文件路径越界，已拒绝写入');
  }

  fs.mkdirSync(agentDir, { recursive: true });
  if (!fs.existsSync(fullPath)) {
    const existingCount = fs.readdirSync(agentDir).filter((name) => !name.startsWith('.')).length;
    if (existingCount >= MAX_WORK_FILES_PER_AGENT) {
      throw new Error(`个人作品目录文件数已达上限（${MAX_WORK_FILES_PER_AGENT} 份）`);
    }
  }

  fs.writeFileSync(fullPath, text, 'utf8');
  return { fullPath, fileName: safeFile, byteLength };
}

function readWorkDrawerFile({ worksRoot, agentId, targetPath }) {
  if (!worksRoot || !targetPath) return null;
  try {
    const safeAgent = sanitizeAgentDirName(agentId);
    const agentDir = path.resolve(worksRoot, safeAgent);
    const candidate = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(agentDir, path.basename(String(targetPath)));
    if (!candidate.startsWith(agentDir + path.sep)) return null;
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;
    return {
      fullPath: candidate,
      fileName: path.basename(candidate),
      content: fs.readFileSync(candidate, 'utf8')
    };
  } catch {
    return null;
  }
}

module.exports = {
  ALLOWED_WORK_EXTENSIONS,
  MAX_WORK_FILE_BYTES,
  MAX_WORK_FILES_PER_AGENT,
  isWindowsReservedName,
  isSafeAgentName,
  sanitizeAgentDirName,
  sanitizeWorkFileName,
  writeWorkDrawerFile,
  readWorkDrawerFile
};
