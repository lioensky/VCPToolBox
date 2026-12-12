'use strict';

const MIB = 1024 * 1024;
const DEFAULT_PAYLOAD_LIMIT_MIB = 300;
const configuredMiB = Number(process.env.VCP_PAYLOAD_LIMIT_MB);
const PAYLOAD_LIMIT_BYTES = Number.isSafeInteger(configuredMiB * MIB)
  && Number.isSafeInteger(configuredMiB) && configuredMiB > 0
  ? configuredMiB * MIB
  : DEFAULT_PAYLOAD_LIMIT_MIB * MIB;

function assertToolArgsWithinLimit(args, limitBytes = PAYLOAD_LIMIT_BYTES) {
  let bytes = 0;
  const ancestors = new Set();

  function add(size) {
    bytes += size;
    if (bytes > limitBytes) {
      const error = new Error(`Tool arguments exceed the ${limitBytes}-byte payload limit.`);
      error.code = 'TOOL_ARGS_TOO_LARGE';
      throw error;
    }
  }

  function addString(value) {
    add(2); // Quotes.
    // Encode in bounded chunks so validating a large string doesn't allocate a second full copy.
    for (let start = 0; start < value.length;) {
      let end = Math.min(start + 8192, value.length);
      const last = value.charCodeAt(end - 1);
      const next = value.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end++;
      add(Buffer.byteLength(JSON.stringify(value.slice(start, end))) - 2);
      start = end;
    }
  }

  function visit(value, key, beforeValue) {
    if (value != null && typeof value.toJSON === 'function') value = value.toJSON(key);
    // Object properties of these types are omitted; array callers count them as null.
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return false;
    beforeValue?.();

    if (typeof value === 'string') {
      addString(value);
    } else if (value === null || typeof value !== 'object' || value instanceof Number
      || value instanceof String || value instanceof Boolean) {
      add(Buffer.byteLength(JSON.stringify(value)));
    } else {
      if (ancestors.has(value)) throw new TypeError('Tool arguments must be JSON-serializable.');
      ancestors.add(value);
      add(2); // Brackets or braces.
      if (Array.isArray(value)) {
        const length = value.length;
        for (let i = 0; i < length; i++) {
          if (i > 0) add(1);
          if (!visit(value[i], String(i))) add(4);
        }
      } else {
        let first = true;
        for (const key of Object.keys(value)) {
          visit(value[key], key, () => {
            if (!first) add(1);
            first = false;
            addString(key);
            add(1); // Colon.
          });
        }
      }
      ancestors.delete(value);
    }
    return true;
  }

  try {
    visit(args ?? {}, '');
  } catch (error) {
    if (error.code === 'TOOL_ARGS_TOO_LARGE') throw error;
    throw new TypeError('Tool arguments must be JSON-serializable.');
  }
}

module.exports = { PAYLOAD_LIMIT_BYTES, assertToolArgsWithinLimit };