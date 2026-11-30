'use strict';
const readline = require('node:readline/promises');
const { Writable } = require('node:stream');
const { initializeLocalTrust, CORE_FIELDS } = require('../modules/localTrustVault');

async function main() {
    const { stdin, stdout } = process;
    const vaultDir = process.argv[2];
    if (process.argv.length !== 3 || !stdin.isTTY || !stdout.isTTY) throw new Error('Use an interactive terminal: node scripts/init-local-trust.js <absolute-private-dir>');
    const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const rl = readline.createInterface({ input: stdin, output: muted, terminal: true, historySize: 0 });
    const abort = new AbortController();
    rl.once('SIGINT', () => abort.abort());
    async function ask(label) {
        stdout.write(`${label}: `);
        try { return await rl.question('', { signal: abort.signal }); }
        finally { stdout.write('\n'); }
    }
    try {
        const fields = {};
        for (const key of CORE_FIELDS) {
            if (key !== 'AdminPassword') fields[key] = await ask(key);
        }
        const password = await ask('AdminPassword');
        if (password !== await ask('Confirm AdminPassword')) throw new Error('Passwords do not match');
        initializeLocalTrust({ vaultDir, fields, password });
        stdout.write('Local trust vault initialized.\n');
    } finally { rl.close(); }
}
main().catch(error => {
    // Never print filesystem or parser details that might contain input.
    process.stderr.write(error.code === 'EEXIST' ? 'Vault already exists; no overwrite.\n' :
        /^Local trust configuration: [A-Z_]+$/.test(error.message) ? `${error.message}\n` :
        'Initialization failed or cancelled. Use an interactive terminal and an existing, private absolute directory.\n');
    process.exitCode = 1;
});
