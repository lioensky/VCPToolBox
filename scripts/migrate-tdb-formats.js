'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

function formatOf(file) {
    const fd = fs.openSync(file, 'r');
    try {
        const header = Buffer.alloc(6);
        if (fs.readSync(fd, header, 0, header.length, 0) !== header.length || header.toString('ascii', 0, 4) !== 'TVDB') {
            throw new Error(`Invalid TDB header: ${file}`);
        }
        return header.readUInt16LE(4);
    } finally { fs.closeSync(fd); }
}

function isWithin(base, candidate) {
    const relative = path.relative(base, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function runTool(tool, args, capture = false) {
    const result = spawnSync(tool, args, { encoding: 'utf8', shell: false, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Migration tool failed (${result.signal || result.status}): ${args[0]}`);
    return result.stdout;
}

function main(argv) {
    const { values } = parseArgs({ args: argv, options: {
        store: { type: 'string' }, out: { type: 'string' }, tool: { type: 'string' },
        library: { type: 'string' }, execute: { type: 'boolean' }, help: { type: 'boolean' }
    } });
    if (values.help) {
        console.log('Usage: npm run tdb:migrate -- --store DIR --out NEW_DIR --tool EXE [--library NAME] [--execute]');
        console.log('Stop all source users and synchronization first. Default: check only. --execute: stage converted file sets, never replace production.');
        return;
    }
    if (!values.store || !values.out || !values.tool) throw new Error('--store, --out and --tool are required (see --help)');
    const store = fs.realpathSync(values.store);
    const tool = fs.realpathSync(values.tool);
    const rawOut = path.resolve(values.out);
    const out = path.join(fs.realpathSync(path.dirname(rawOut)), path.basename(rawOut));
    if (isWithin(store, out) || fs.existsSync(out)) throw new Error('--out must be a new directory outside the source store');

    const version = require('triviumdb/package.json').version;
    if (version !== '0.9.3') throw new Error(`No migration contract configured for SDK ${version}`);
    const identity = JSON.parse(runTool(tool, ['--protocol'], true));
    if (identity.protocol !== 1 || identity.tool !== 'tdb-migrate-2' || identity.target_format !== 15 || !Array.isArray(identity.source_formats)) {
        throw new Error('Incompatible migrator; use the one built from TriviumDB v0.9.3');
    }

    const candidates = fs.readdirSync(store, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.tdb') &&
            (values.library === undefined || entry.name === `${values.library}.tdb`))
        .map(entry => entry.name).sort().map(name => ({ name, file: path.join(store, name) }));
    if (candidates.length === 0) throw new Error('No matching regular TDB files');
    const pending = candidates.filter(({ name, file }) => {
        const format = formatOf(file);
        console.log(`${name}: format ${format} → ${identity.target_format}${format === identity.target_format ? ' (skip)' : ''}`);
        if (format > identity.target_format || !identity.source_formats.includes(format)) throw new Error(`Unsupported source format ${format}: ${name}`);
        return format !== identity.target_format;
    });
    if (pending.length === 0) return;

    // The native tool takes an exclusive source lock and recovers only its own copy.
    const parent = path.dirname(out);
    const checkRoot = fs.mkdtempSync(path.join(parent, '.vcp-tdb-check-'));
    try {
        for (const { name, file } of pending) {
            runTool(tool, ['--check', '--source', file, '--destination', path.join(checkRoot, name.slice(0, -4)), '--storage', 'mmap']);
        }
    } finally {
        fs.rmSync(checkRoot, { recursive: true, force: true });
    }
    if (!values.execute) return;

    fs.mkdirSync(out); // exclusive claim; each completed library remains staged if another fails
    for (const { name, file } of pending) {
        runTool(tool, ['--execute', '--source', file, '--destination', path.join(out, name.slice(0, -4)), '--storage', 'mmap']);
    }
    console.log(`Staged in ${out}. Production database groups and SQLite metadata were not replaced.`);
}

try { main(process.argv.slice(2)); }
catch (error) { console.error(`[tdb:migrate] ${error.message}`); process.exitCode = 1; }
