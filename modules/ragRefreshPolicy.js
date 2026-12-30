'use strict';

// Legacy installations only have the master switch. Explicit blank denies all.
function parseRagRefreshToolList(value = 'all') {
  const list = value.trim();
  if (list.toLowerCase() === 'all') return null;
  return new Set(list.split(/[,，\s]+/u).filter(Boolean));
}

function serializeRefreshParts(parts) {
  return JSON.stringify(parts, (key, value) =>
    (key === 'url' || key === 'image_url') && typeof value === 'string' && value.startsWith('data:')
      ? '[Omitted]' : value);
}

module.exports = { parseRagRefreshToolList, serializeRefreshParts };
