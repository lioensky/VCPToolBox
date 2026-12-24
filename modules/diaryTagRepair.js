// Repair protocol delimiters swallowed into a diary's trailing Tag metadata.
'use strict';

const START_MARKER = /^[「«{]始[」»}][ \t]*/;
const END_MARKER = /[「«{]末[」»}][ \t]*[,，]?[ \t]*$/;

function stripTagProtocolMarkers(value) {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!START_MARKER.test(trimmed)) return value;
    return trimmed.replace(START_MARKER, '').replace(END_MARKER, '').trim();
}

function isLiteralContext(prefix) {
    let fence = null;
    for (const line of prefix.split(/\r?\n/)) {
        const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
        if (!match) continue;
        if (!fence) {
            fence = match[1];
        } else if (match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) {
            fence = null;
        }
    }
    // An unfinished example/tool block belongs to the body, not diary metadata.
    return fence !== null || prefix.lastIndexOf('<<<[TOOL_REQUEST]>>>') >
        prefix.lastIndexOf('<<<[END_TOOL_REQUEST]>>>');
}

function findTagTail(content) {
    if (typeof content !== 'string') return null;
    const match = content.match(/(^|\r?\n)([ \t]*Tag[ \t]*[:：][ \t]*)([^\r\n]+)((?:\r?\n[ \t]*)*)$/i);
    if (!match || !match[3].trim() || isLiteralContext(content.slice(0, match.index))) return null;
    return match;
}

function detectTagLine(content) {
    const match = findTagTail(content);
    return {
        hasTag: !!match,
        lastLine: match ? (match[2] + match[3]).trim() : '',
        contentWithoutLastLine: match ? content.slice(0, match.index) : content
    };
}

function repairDiaryTagTail(content) {
    const match = findTagTail(content);
    if (!match) return content;
    const value = stripTagProtocolMarkers(match[3]);
    if (!value.trim()) return content;

    const wrapped = START_MARKER.test(match[3].trim());
    let body = content.slice(0, match.index);
    // Only remove a delimiter immediately before trailing metadata. Keep examples
    // elsewhere intact, along with the original BOM, line endings and whitespace.
    const bodyEnd = wrapped
        ? /[「«{]末[」»}][ \t]*[,，]?[ \t]*(?=[\r\n \t]*$)/
        : /(?:«末[」»]|{末[」}])[ \t]*[,，]?[ \t]*(?=[\r\n \t]*$)/;
    body = body.replace(bodyEnd, '');
    return body + match[1] + match[2] + value + match[4];
}

module.exports = { detectTagLine, stripTagProtocolMarkers, repairDiaryTagTail };
