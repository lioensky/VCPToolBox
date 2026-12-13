'use strict';

const path = require('node:path');

const LEADING_TIMESTAMP = /^\d{4}-\d{2}-\d{2}(?:[-_]\d{2}[-_]\d{2}(?:[-_]\d{2})?)?[-_]?/;
const PURE_SERIAL = /^[\s([（【#_-]*\d+[\s)\]）】_-]*$/;

function pickBodyLine(content, maxLen = 48) {
    if (typeof content !== 'string') return '';
    const lines = content.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean)
        .filter(line => !/^\[\d{4}-\d{2}-\d{2}\]\s*-/.test(line)
            && !/^(?:日期|作者|文件|目录|Tag)[:：]/i.test(line));
    const body = lines.find(line => /^\[\d{1,2}:\d{2}\]/.test(line))
        ?? lines.find(line => line.length >= 6 && !/^[-*#]\s/.test(line))
        ?? lines[0] ?? '';
    return body.replace(/^\[[^\]]+\]\s*/, '').trim().slice(0, maxLen);
}

function isPureSerial(name) {
    return typeof name === 'string' && PURE_SERIAL.test(name.trim());
}

function chunkTitle(filePath, content, { maxBodyLen = 24 } = {}) {
    const rawBase = filePath ? path.win32.basename(String(filePath)).replace(/\.(txt|md)$/i, '').replace(/\.[^.]+$/, '') : '';
    const stripped = rawBase.replace(LEADING_TIMESTAMP, '').trim();
    const firstSentence = pickBodyLine(content, maxBodyLen + 8).split(/[。！？!?]/)[0].trim().slice(0, maxBodyLen);
    if (stripped) {
        if (isPureSerial(stripped)) {
            return firstSentence ? `${stripped} · ${firstSentence}` : stripped;
        }
        return stripped;
    }
    return firstSentence || null;
}

module.exports = { pickBodyLine, isPureSerial, chunkTitle };