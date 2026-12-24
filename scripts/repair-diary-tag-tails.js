#!/usr/bin/env node
'use strict';

// node scripts/repair-diary-tag-tails.js [--root PATH] [--apply]
// Preview by default; applying saves original bytes outside the diary tree first.
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { repairDiaryTagTail } = require('../modules/diaryTagRepair');

function isWithin(root, target) {
    const relative = path.relative(root, target);
    return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

async function scanDiaryTagRepairs(directory) {
    const root = await fs.realpath(directory);
    const changes = [];
    let scanned = 0;
    async function walk(dir) {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            const filename = path.join(dir, entry.name);
            if (entry.isDirectory()) await walk(filename);
            else if (entry.isFile() && /\.(txt|md)$/i.test(entry.name)) {
                scanned++;
                const before = await fs.readFile(filename);
                const content = before.toString('utf8');
                const after = repairDiaryTagTail(content);
                if (after === content) continue;
                if (!Buffer.from(content, 'utf8').equals(before)) {
                    throw new Error(`Expected UTF-8 diary: ${filename}`);
                }
                changes.push({ relativePath: path.relative(root, filename), before, after });
            }
        }
    }
    await walk(root);
    return { root, scanned, changes };
}

async function applyDiaryTagRepairs(plan, backupDirectory) {
    const root = await fs.realpath(plan.root);
    const backup = path.resolve(backupDirectory);
    if (isWithin(root, backup)) throw new Error('Backup directory must be outside the diary tree.');
    for (const change of plan.changes) {
        if (!isWithin(root, path.resolve(root, change.relativePath)) || path.isAbsolute(change.relativePath)) {
            throw new Error(`Invalid diary path: ${change.relativePath}`);
        }
    }
    await fs.mkdir(backup); // Refuse to overwrite a previous repair backup.
    const manifest = {
        root, createdAt: new Date().toISOString(),
        files: plan.changes.map(change => ({ path: change.relativePath, status: 'pending', reason: change.reason || 'trailing-tag-protocol' }))
    };
    const saveManifest = () => fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    // Back up the whole plan before changing any diary.
    for (const change of plan.changes) {
        const filename = path.join(backup, 'files', change.relativePath);
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, change.before, { flag: 'wx' });
    }
    await saveManifest();
    try {
        for (const [index, change] of plan.changes.entries()) {
            const filename = path.resolve(root, change.relativePath);
            const assertUnchanged = async () => {
                const real = await fs.realpath(filename);
                const stat = await fs.lstat(filename);
                if (!isWithin(root, real) || !stat.isFile() || !(await fs.readFile(filename)).equals(change.before)) {
                    throw new Error(`Diary changed since scan; original left intact: ${filename}`);
                }
                return stat;
            };
            const stat = await assertUnchanged();
            const temporary = filename + '.' + randomUUID() + '.tmp';
            try {
                await fs.writeFile(temporary, change.after, { encoding: 'utf8', flag: 'wx', mode: stat.mode });
                await assertUnchanged();
                await fs.rename(temporary, filename);
                manifest.files[index].status = 'repaired';
            } finally {
                await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
            }
        }
    } finally {
        await saveManifest();
    }
    return { repaired: manifest.files.filter(file => file.status === 'repaired').length, backupDirectory: backup };
}

async function main() {
    const args = process.argv.slice(2);
    let root = path.resolve(__dirname, '..', 'dailynote');
    let apply = false;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--apply') apply = true;
        else if (args[i] === '--root' && args[i + 1]) root = path.resolve(args[++i]);
        else throw new Error(`Unknown argument: ${args[i]}`);
    }
    const plan = await scanDiaryTagRepairs(root);
    console.log(`Scanned ${plan.scanned} diaries; ${plan.changes.length} trailing-tag repairs.`);
    for (const change of plan.changes) console.log(change.relativePath);
    if (!apply || plan.changes.length === 0) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.resolve(__dirname, '..', `backup_diary-tag-repair-${stamp}`);
    console.log(JSON.stringify(await applyDiaryTagRepairs(plan, backup), null, 2));
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { scanDiaryTagRepairs, applyDiaryTagRepairs };
