'use strict';
// REST and stdio writers run in different processes. Hold the same lock across
// version check, Markdown append and optional metadata update.
const lock = require('proper-lockfile');
async function locked(file, fn) {
    const release = await lock.lock(file, {
        realpath: false,
        retries: { retries: 35, minTimeout: 20, maxTimeout: 180, randomize: true },
    });
    try {
        return await fn();
    } finally {
        await release().catch(() => console.warn('[forum] lock release failed'));
    }
}
function nextFloor(text) {
    let highest = 0;
    for (const m of text.matchAll(
        /^---[ \t]*\r?\n### 楼层 #(\d+)[ \t]*\r?\n\*\*回复者:\*\*[^\r\n]*\r?\n\*\*时间:\*\*/gm
    ))
        highest = Math.max(highest, Number(m[1]));
    return highest + 1;
}

module.exports = { locked, nextFloor };
