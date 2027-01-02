'use strict';

const { deflateRawSync } = require('node:zlib');
const ToolCallParser = require('../../../modules/vcpLoop/toolCallParser');

// A model sometimes keeps generating blanks or one short string over and over
// after a complete VCP tool block. Nothing it adds is usable, and the tool call
// waits until the response ends.
const WINDOW_CHARS = 600;
const STEP_CHARS = 200;

// Compressed size of the window relative to its UTF-8 size. Repetition of any
// period compresses to a few percent; tables, indented code and lists do not.
const MAX_COMPRESSED_RATIO = 0.13;

function isDegenerate(window) {
    if (!/[^\s\p{Cf}]/u.test(window)) return true;
    const bytes = Buffer.from(window, 'utf8');
    return deflateRawSync(bytes).length < bytes.length * MAX_COMPRESSED_RATIO;
}

// One guard per response. Pass the whole text received so far; the result is the
// end offset of the last complete tool block when the output after it has
// degenerated, otherwise -1.
function createToolTailGuard() {
    let next = WINDOW_CHARS;
    return function check(text) {
        if (text.length < next) return -1;
        next = text.length + STEP_CHARS;
        if (!isDegenerate(text.slice(-WINDOW_CHARS))) return -1;

        const end = ToolCallParser.findLastValidToolBlockEnd(text);
        if (end < 0 || text.length - end < WINDOW_CHARS) return -1;
        // Another block is being written; its arguments may repeat legitimately.
        if (text.slice(end).includes('TOOL_REQUEST')) return -1;
        return end;
    };
}

module.exports = Object.freeze({ createToolTailGuard });
