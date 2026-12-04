'use strict';

const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createHash } = require('node:crypto');

const MODES = ['query:river', 'chunk:river', 'query:warped_ann', 'chunk:warped_ann'];

function loadMemoryThreadConfig(root) {
    const file = resolve(root, 'ToolConfigs/memory_thread.json');
    const { concurrency, archiveDir, localPolicy } = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64) {
        throw new Error('Invalid memory_thread.json: concurrency must be an integer between 1 and 64');
    }
    if (typeof archiveDir !== 'string' || !archiveDir.trim() || archiveDir.includes('\0')) {
        throw new Error('Invalid memory_thread.json: archiveDir must be a non-empty path');
    }
    const policy = Object.create(null);
    for (const mode of MODES) {
        const cut = localPolicy?.[mode];
        if (cut === undefined && mode.endsWith(':warped_ann')) continue;
        if (!Number.isFinite(cut?.weak) || !Number.isFinite(cut?.strong) || cut.weak >= cut.strong) {
            throw new Error(`Invalid memory_thread.json: localPolicy.${mode} requires finite weak < strong`);
        }
        policy[mode] = { default: { weak: cut.weak, strong: cut.strong } };
    }
    const policyHash = createHash('sha256').update(JSON.stringify(policy)).digest('hex');
    return { policy, concurrency, archiveDir: resolve(root, archiveDir), cacheNamespace: `memory-thread-admin-v4.2:${policyHash}` };
}

module.exports = { loadMemoryThreadConfig };
