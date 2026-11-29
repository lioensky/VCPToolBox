'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { defaultTool, sdkVersion } = require('../modules/tdbStartupMigration');

const commit = '9ff59031dfc4cd71e7ba5d4b56df05e2bbbc90c4';
function build() {
    if (require('triviumdb/package.json').version !== sdkVersion) throw new Error(`Expected TriviumDB ${sdkVersion}`);
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tdb-build-'));
    try {
        const call = (bin, args) => execFileSync(bin, args, { cwd: temp, stdio: 'inherit', windowsHide: true });
        call('git', ['init', '-q']);
        call('git', ['fetch', '--depth', '1', 'https://github.com/Astrmira/TriviumDB.git', commit]);
        call('git', ['checkout', '--detach', commit]);
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: temp, encoding: 'utf8' }).trim();
        if (head !== commit) throw new Error('Unexpected upstream revision');
        call('cargo', ['build', '--release', '--locked', '--manifest-path', 'crates/triviumdb-migrate/Cargo.toml', '--target-dir', 'target']);
        const bin = path.join(temp, 'target', 'release', path.basename(defaultTool));
        const id = JSON.parse(execFileSync(bin, ['--protocol'], { encoding: 'utf8', timeout: 10000 }));
        if (id.protocol !== 1 || id.tool !== 'tdb-migrate-2' || id.target_format !== 15) throw new Error('Unexpected migrator protocol');
        fs.mkdirSync(path.dirname(defaultTool), { recursive: true });
        const pending = `${defaultTool}.${process.pid}.tmp`;
        try { fs.copyFileSync(bin, pending, fs.constants.COPYFILE_EXCL); fs.renameSync(pending, defaultTool); }
        finally { fs.rmSync(pending, { force: true }); }
        console.log(`Installed TDB migrator: ${defaultTool}`);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
try { build(); } catch (error) { console.error(`[tdb:migrator] ${error.message}`); process.exitCode = 1; }
