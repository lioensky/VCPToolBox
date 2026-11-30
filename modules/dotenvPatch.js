// modules/dotenvPatch.js
const dotenv = require('dotenv');

// 自定义支持 @ 和 #%&^+-_ 符号的 LINE 正则
const CUSTOM_LINE = /(?:^|^)\s*(?:export\s+)?([\w.@#%&^+_\-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/mg;

function scanDotenv(src) {

  // Convert buffer to string
  let lines = src.toString();

  // Convert line breaks to same format
  lines = lines.replace(/\r\n?/mg, '\n');

  let match;
  const entries = [];
  const pattern = new RegExp(CUSTOM_LINE);
  while ((match = pattern.exec(lines)) != null) {
    const key = match[1];

    // Default undefined or null to empty string
    let value = (match[2] || '');

    // Remove whitespace
    value = value.trim();

    // Check if double quoted
    const maybeQuote = value[0];

    // Remove surrounding quotes
    value = value.replace(/^(['"`])([\s\S]*)\1$/mg, '$2');

    // Expand newlines if double quoted
    if (maybeQuote === '"') {
      value = value.replace(/\\n/g, '\n');
      value = value.replace(/\\r/g, '\r');
    }

    entries.push({ key, value, start: match.index, end: pattern.lastIndex });
  }
  return { text: lines, entries };
}

dotenv.parse = src => Object.fromEntries(scanDotenv(src).entries.map(({ key, value }) => [key, value]));
module.exports = { scanDotenv };

console.log('[dotenvPatch] Successfully patched dotenv.parse to support @ and #%&^+-_ in keys.');