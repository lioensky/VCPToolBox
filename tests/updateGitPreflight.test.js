'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const preflight = require('../scripts/update_git_preflight');

function git(cwd, args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir, initialFiles = { 'README.md': 'hello\n' }) {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.name', 'Test User']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    for (const [rel, content] of Object.entries(initialFiles)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
    }
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
}

test('classifyRepoTopology distinguishes official clone, fork with upstream, and fork without upstream', () => {
    assert.equal(
        preflight.classifyRepoTopology({
            origin: { fetch: 'https://github.com/lioensky/VCPToolBox.git' }
        }).topology,
        'official-origin'
    );

    const forkWithUp = preflight.classifyRepoTopology({
        origin: { fetch: 'https://github.com/someone/VCPToolBox.git' },
        upstream: { fetch: 'https://github.com/lioensky/VCPToolBox.git' }
    });
    assert.equal(forkWithUp.topology, 'fork-with-upstream');
    assert.equal(forkWithUp.isFork, true);
    assert.equal(forkWithUp.officialRemote, 'upstream');

    const forkNoUp = preflight.classifyRepoTopology({
        origin: { fetch: 'https://github.com/someone/VCPToolBox.git' }
    });
    assert.equal(forkNoUp.topology, 'fork-without-upstream');
    assert.equal(forkNoUp.isFork, true);
    assert.equal(forkNoUp.officialRemote, null);
});

test('non-git runtime directory is blocked and discovers nearby local VCPToolBox fork', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-preflight-nongit-'));
    try {
        const runtimeDir = path.join(sandbox, 'Runtime', 'os-VCPToolBox');
        const forkDir = path.join(sandbox, 'Forks', 'VCPToolBox');
        fs.mkdirSync(runtimeDir, { recursive: true });
        initRepo(forkDir);
        git(forkDir, ['remote', 'add', 'origin', 'https://github.com/example-user/VCPToolBox.git']);
        git(forkDir, ['remote', 'add', 'upstream', 'https://github.com/lioensky/VCPToolBox.git']);

        const report = preflight.inspectRepository(runtimeDir, { fetch: false });
        assert.equal(report.isGitRepo, false);
        assert.equal(report.status, 'blocked');
        assert.equal(report.discoveredRepos.length, 1);
        assert.equal(report.discoveredRepos[0].path, path.resolve(forkDir));
        assert.equal(report.discoveredRepos[0].topology, 'fork-with-upstream');
    } finally {
        fs.rmSync(sandbox, { recursive: true, force: true });
    }
});

test('fork with upstream remote resolves upstream pull target when clean and blocks with rebase guide when ahead', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-preflight-fork-'));
    try {
        const upstreamBare = path.join(sandbox, 'upstream.git');
        fs.mkdirSync(upstreamBare, { recursive: true });
        git(upstreamBare, ['init', '--bare', '-b', 'main']);

        const seed = path.join(sandbox, 'seed');
        initRepo(seed, { 'README.md': 'v1\n', 'AdminPanel-Vue/dist/index.html': 'dist1\n' });
        git(seed, ['remote', 'add', 'origin', upstreamBare]);
        git(seed, ['push', '-u', 'origin', 'main']);

        const forkDir = path.join(sandbox, 'fork');
        git(sandbox, ['clone', upstreamBare, forkDir]);
        git(forkDir, ['config', 'user.name', 'Test User']);
        git(forkDir, ['config', 'user.email', 'test@example.com']);
        // Set remote URLs to simulate personal fork + official upstream
        git(forkDir, ['remote', 'set-url', 'origin', 'https://github.com/example-user/VCPToolBox.git']);
        git(forkDir, ['remote', 'add', 'upstream', upstreamBare]);
        git(forkDir, ['fetch', 'upstream']);
        git(forkDir, ['remote', 'set-url', 'upstream', 'https://github.com/lioensky/VCPToolBox.git']);

        // Tracked change only under AdminPanel-Vue/dist should be ignored by preflight
        fs.writeFileSync(path.join(forkDir, 'AdminPanel-Vue/dist/index.html'), 'dist2\n', 'utf8');
        const cleanReport = preflight.inspectRepository(forkDir, { fetch: false });
        assert.equal(cleanReport.status, 'ok');
        assert.equal(cleanReport.topology, 'fork-with-upstream');
        assert.equal(cleanReport.pullRemote, 'upstream');
        assert.equal(cleanReport.pullBranch, 'main');
        assert.equal(cleanReport.ignoredDirty.length, 1);

        // Dirty tracked source file should block update
        fs.writeFileSync(path.join(forkDir, 'README.md'), 'dirty\n', 'utf8');
        const dirtyReport = preflight.inspectRepository(forkDir, { fetch: false });
        assert.equal(dirtyReport.status, 'blocked');
        assert.equal(dirtyReport.trackedDirty.length, 1);

        // Local custom commit ahead of upstream/main should block fast-forward and guide rebase
        git(forkDir, ['add', 'README.md']);
        git(forkDir, ['commit', '-m', 'local: custom patch']);
        const aheadReport = preflight.inspectRepository(forkDir, { fetch: false });
        assert.equal(aheadReport.status, 'blocked');
        assert.equal(aheadReport.ahead, 1);
        assert.equal(aheadReport.aheadCommits.length, 1);
        assert.match(aheadReport.recommendations.join('\n'), /git rebase upstream\/main/);
    } finally {
        fs.rmSync(sandbox, { recursive: true, force: true });
    }
});

test('linked git worktree (.git as file) is recognized as a valid Git repository', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-preflight-wt-'));
    try {
        const mainRepo = path.join(sandbox, 'main-repo');
        const wtDir = path.join(sandbox, 'wt-runtime');
        initRepo(mainRepo);
        git(mainRepo, ['remote', 'add', 'origin', 'https://github.com/lioensky/VCPToolBox.git']);
        git(mainRepo, ['worktree', 'add', '-b', 'local-wt', wtDir, 'main']);

        const report = preflight.inspectRepository(wtDir, { fetch: false });
        assert.equal(report.isGitRepo, true);
        assert.equal(report.isWorktree, true);
        assert.equal(report.branch, 'local-wt');
    } finally {
        fs.rmSync(sandbox, { recursive: true, force: true });
    }
});
