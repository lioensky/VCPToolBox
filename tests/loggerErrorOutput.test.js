const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LOGGER_PATH = path.resolve(__dirname, '..', 'modules', 'logger.js');

// logger.js 把日志写到自身上级目录的 DebugLog，因此复制到临时目录并在子进程中运行。
function readLogAfter(t, script) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-logger-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'modules'));
    fs.copyFileSync(LOGGER_PATH, path.join(root, 'modules', 'logger.js'));
    const setup = "const logger = require('./modules/logger.js'); logger.initializeServerLogger(); logger.overrideConsole();";
    const result = spawnSync(process.execPath, ['-e', setup + script], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(path.join(root, 'DebugLog', 'ServerLog.txt'), 'utf8');
}

test('errors are written to the log file with message, stack and cause', t => {
    const log = readLogAfter(t, "console.error('Scan failed:', new TypeError('boom', { cause: new Error('disk gone') }));");
    assert.match(log, /\[ERROR\] Scan failed: TypeError: boom\n\s+at /);
    assert.match(log, /\[cause\]: Error: disk gone/);
});

test('plain objects and errors with their own toJSON are still written as JSON', t => {
    const log = readLogAfter(t, `
        const loop = { name: 'loop' };
        loop.self = loop;
        console.log('value:', loop, null, 7);
        console.error(Object.assign(new Error('boom'), { toJSON: () => ({ status: 401 }) }));
    `);
    assert.ok(log.includes('value: {\n  "name": "loop",\n  "self": "[Circular]"\n} null 7'));
    assert.ok(log.includes('[ERROR] {\n  "status": 401\n}'));
});
