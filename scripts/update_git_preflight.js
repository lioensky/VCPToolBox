'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const OFFICIAL_REPO_URL = 'https://github.com/lioensky/VCPToolBox.git';
const OFFICIAL_REPO_PATTERN = /(?:^|[:/])lioensky\/vcptoolbox(?:\.git)?$/i;
const VCP_REPO_NAME_PATTERN = /(?:^|[:/])[^/:]+\/vcptoolbox(?:\.git)?$/i;
const IGNORED_DIRTY_PREFIXES = ['AdminPanel-Vue/dist/', 'AdminPanel-Vue/dist'];
const COMMON_FORK_CONTAINERS = ['Forks', 'forks', 'repos', 'Repos', 'projects', 'Projects'];

function runGit(cwd, args, options = {}) {
    try {
        const stdout = execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: options.timeoutMs || 15000
        });
        const text = String(stdout || '');
        return {
            ok: true,
            stdout: options.trim === false ? text.replace(/\r?\n$/, '') : text.trim(),
            stderr: ''
        };
    } catch (error) {
        return {
            ok: false,
            stdout: String(error.stdout || '').trim(),
            stderr: String(error.stderr || error.message || '').trim(),
            code: typeof error.status === 'number' ? error.status : 1
        };
    }
}

function normalizeRepoUrl(url) {
    return String(url || '').trim().replace(/\/+$/, '');
}

function isOfficialRepoUrl(url) {
    return OFFICIAL_REPO_PATTERN.test(normalizeRepoUrl(url));
}

function isVcpRepoUrl(url) {
    return VCP_REPO_NAME_PATTERN.test(normalizeRepoUrl(url));
}

function parseRemotes(remoteVerboseOutput) {
    const remotes = {};
    for (const rawLine of String(remoteVerboseOutput || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const match = /^(\S+)\s+(.+?)\s+\((fetch|push)\)$/.exec(line);
        if (!match) continue;
        const [, name, url, direction] = match;
        if (!remotes[name]) remotes[name] = {};
        remotes[name][direction] = normalizeRepoUrl(url);
    }
    return remotes;
}

function classifyRepoTopology(remotes) {
    const names = Object.keys(remotes || {});
    const originFetch = remotes?.origin?.fetch || '';
    const upstreamFetch = remotes?.upstream?.fetch || '';

    const officialRemoteName = names.find(name => isOfficialRepoUrl(remotes[name]?.fetch));
    if (originFetch && isOfficialRepoUrl(originFetch)) {
        return {
            topology: 'official-origin',
            isFork: false,
            officialRemote: 'origin',
            forkRemote: null
        };
    }

    if (upstreamFetch && isOfficialRepoUrl(upstreamFetch)) {
        return {
            topology: 'fork-with-upstream',
            isFork: true,
            officialRemote: 'upstream',
            forkRemote: originFetch ? 'origin' : null
        };
    }

    if (officialRemoteName) {
        return {
            topology: 'fork-with-official-remote',
            isFork: officialRemoteName !== 'origin',
            officialRemote: officialRemoteName,
            forkRemote: originFetch && officialRemoteName !== 'origin' ? 'origin' : null
        };
    }

    if (originFetch && isVcpRepoUrl(originFetch)) {
        return {
            topology: 'fork-without-upstream',
            isFork: true,
            officialRemote: null,
            forkRemote: 'origin'
        };
    }

    return {
        topology: names.length > 0 ? 'custom-remote' : 'local-only',
        isFork: false,
        officialRemote: null,
        forkRemote: originFetch ? 'origin' : null
    };
}

function isIgnoredDirtyPath(filePath) {
    const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^"|"$/g, '');
    return IGNORED_DIRTY_PREFIXES.some(prefix =>
        normalized === prefix || normalized.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
    );
}

function parsePorcelainStatus(porcelainOutput) {
    const trackedDirty = [];
    const ignoredDirty = [];
    const untracked = [];

    for (const rawLine of String(porcelainOutput || '').split(/\r?\n/)) {
        if (!rawLine) continue;
        const status = rawLine.slice(0, 2);
        const filePath = rawLine.slice(3).trim();
        if (!filePath) continue;

        if (status === '??') {
            untracked.push(filePath);
            continue;
        }
        if (isIgnoredDirtyPath(filePath)) {
            ignoredDirty.push(filePath);
            continue;
        }
        trackedDirty.push({ status: status.trim() || status, path: filePath });
    }

    return { trackedDirty, ignoredDirty, untracked };
}

function inspectGitCandidate(candidateDir) {
    const gitMarker = path.join(candidateDir, '.git');
    if (!fs.existsSync(gitMarker)) return null;

    const inside = runGit(candidateDir, ['rev-parse', '--is-inside-work-tree']);
    if (!inside.ok || inside.stdout !== 'true') return null;

    const remoteOut = runGit(candidateDir, ['remote', '-v']);
    const remotes = parseRemotes(remoteOut.ok ? remoteOut.stdout : '');
    const hasVcpRemote = Object.values(remotes).some(r => isVcpRepoUrl(r.fetch) || isVcpRepoUrl(r.push));
    if (!hasVcpRemote) return null;

    const branchOut = runGit(candidateDir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branch = branchOut.ok ? branchOut.stdout : 'HEAD(detached)';
    const topo = classifyRepoTopology(remotes);

    return {
        path: path.resolve(candidateDir),
        branch,
        topology: topo.topology,
        isFork: topo.isFork,
        remotes
    };
}

function discoverNearbyVcpRepos(repoDir, options = {}) {
    const currentResolved = path.resolve(repoDir);
    const maxCandidates = Number.isFinite(options.maxCandidates) ? options.maxCandidates : 60;
    const roots = [];

    if (options.searchRoot) {
        roots.push(path.resolve(options.searchRoot));
    } else {
        const parent = path.dirname(currentResolved);
        const grandParent = path.dirname(parent);
        if (parent && parent !== currentResolved) roots.push(parent);
        if (grandParent && grandParent !== parent) roots.push(grandParent);
    }

    const candidates = new Set();
    const discovered = [];
    const seenPaths = new Set([currentResolved.toLowerCase()]);

    const tryAddCandidate = (dir) => {
        if (candidates.size >= maxCandidates) return;
        const resolved = path.resolve(dir);
        const key = resolved.toLowerCase();
        if (seenPaths.has(key)) return;
        seenPaths.add(key);
        candidates.add(resolved);
    };

    for (const root of roots) {
        let entries = [];
        try {
            entries = fs.readdirSync(root, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const child = path.join(root, entry.name);
            tryAddCandidate(child);
            if (COMMON_FORK_CONTAINERS.includes(entry.name)) {
                let subEntries = [];
                try {
                    subEntries = fs.readdirSync(child, { withFileTypes: true });
                } catch {
                    continue;
                }
                for (const sub of subEntries) {
                    if (!sub.isDirectory() || sub.name.startsWith('.') || sub.name === 'node_modules') continue;
                    tryAddCandidate(path.join(child, sub.name));
                }
            }
        }
    }

    for (const candidate of candidates) {
        const info = inspectGitCandidate(candidate);
        if (info) discovered.push(info);
    }

    return discovered.sort((a, b) => a.path.localeCompare(b.path));
}

function getAheadBehind(repoDir, targetRef) {
    const revList = runGit(repoDir, ['rev-list', '--left-right', '--count', `${targetRef}...HEAD`]);
    if (!revList.ok) return null;
    const parts = revList.stdout.split(/\s+/).map(Number);
    if (parts.length !== 2 || parts.some(n => !Number.isFinite(n))) return null;
    return { behind: parts[0], ahead: parts[1] };
}

function getAheadCommits(repoDir, targetRef, limit = 10) {
    const logOut = runGit(repoDir, ['log', '--oneline', `-n`, String(limit), `${targetRef}..HEAD`]);
    if (!logOut.ok || !logOut.stdout) return [];
    return logOut.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function resolveDefaultBranchForRemote(repoDir, remoteName, fallbackBranch) {
    const headRef = runGit(repoDir, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remoteName}/HEAD`]);
    if (headRef.ok && headRef.stdout.startsWith(`${remoteName}/`)) {
        return headRef.stdout.slice(remoteName.length + 1);
    }
    for (const candidate of [fallbackBranch, 'main', 'master']) {
        if (!candidate) continue;
        const verify = runGit(repoDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remoteName}/${candidate}`]);
        if (verify.ok) return candidate;
    }
    return fallbackBranch || 'main';
}

function inspectRepository(repoDir, options = {}) {
    const resolvedDir = path.resolve(repoDir || process.cwd());
    const report = {
        repoDir: resolvedDir,
        isGitRepo: false,
        isWorktree: false,
        branch: null,
        detachedHead: false,
        topology: 'not-git-repo',
        isFork: false,
        officialRemote: null,
        forkRemote: null,
        remotes: {},
        trackingRef: null,
        compareRef: null,
        pullRemote: null,
        pullBranch: null,
        ahead: 0,
        behind: 0,
        aheadCommits: [],
        trackedDirty: [],
        ignoredDirty: [],
        untrackedCount: 0,
        fetchPerformed: false,
        fetchWarnings: [],
        discoveredRepos: [],
        canFastForwardUpdate: false,
        status: 'blocked',
        reason: '',
        recommendations: []
    };

    const inside = runGit(resolvedDir, ['rev-parse', '--is-inside-work-tree']);
    if (!inside.ok || inside.stdout !== 'true') {
        report.reason = 'Current directory is not inside a Git work tree (e.g. extracted ZIP or copied runtime directory).';
        report.discoveredRepos = discoverNearbyVcpRepos(resolvedDir, options);
        report.recommendations.push('Manage source updates via a Git clone or linked git worktree so fast-forward/rebase updates work without rebuilding your deployment.');
        if (report.discoveredRepos.length > 0) {
            report.recommendations.push(`Detected nearby VCPToolBox Git repository/fork: ${report.discoveredRepos[0].path}`);
        }
        return report;
    }

    report.isGitRepo = true;
    const gitMarker = path.join(resolvedDir, '.git');
    try {
        report.isWorktree = fs.existsSync(gitMarker) && fs.statSync(gitMarker).isFile();
    } catch {
        report.isWorktree = false;
    }

    const remoteOut = runGit(resolvedDir, ['remote', '-v']);
    report.remotes = parseRemotes(remoteOut.ok ? remoteOut.stdout : '');
    const topo = classifyRepoTopology(report.remotes);
    report.topology = topo.topology;
    report.isFork = topo.isFork;
    report.officialRemote = topo.officialRemote;
    report.forkRemote = topo.forkRemote;

    const branchOut = runGit(resolvedDir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (!branchOut.ok || !branchOut.stdout) {
        report.detachedHead = true;
        report.reason = 'Repository is in detached HEAD state.';
        report.recommendations.push('Checkout a local branch (e.g. `git checkout main`) before running the updater.');
        return report;
    }
    report.branch = branchOut.stdout;

    const statusOut = runGit(resolvedDir, ['status', '--porcelain=v1'], { trim: false });
    const parsedStatus = parsePorcelainStatus(statusOut.ok ? statusOut.stdout : '');
    report.trackedDirty = parsedStatus.trackedDirty;
    report.ignoredDirty = parsedStatus.ignoredDirty;
    report.untrackedCount = parsedStatus.untracked.length;

    const trackingOut = runGit(resolvedDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (trackingOut.ok && trackingOut.stdout) {
        report.trackingRef = trackingOut.stdout;
    }

    if (options.fetch !== false) {
        const remotesToFetch = [];
        if (report.officialRemote && report.remotes[report.officialRemote]) {
            remotesToFetch.push(report.officialRemote);
        }
        if (report.trackingRef) {
            const trackRemote = report.trackingRef.split('/')[0];
            if (trackRemote && !remotesToFetch.includes(trackRemote) && report.remotes[trackRemote]) {
                remotesToFetch.push(trackRemote);
            }
        }
        for (const r of remotesToFetch) {
            const fetched = runGit(resolvedDir, ['fetch', '--quiet', r], { timeoutMs: options.fetchTimeoutMs || 30000 });
            if (fetched.ok) {
                report.fetchPerformed = true;
            } else {
                report.fetchWarnings.push(`git fetch ${r} failed: ${fetched.stderr || 'network/remote error'}`);
            }
        }
    }

    // Decide comparison & pull target.
    if (report.officialRemote) {
        const officialBranch = resolveDefaultBranchForRemote(resolvedDir, report.officialRemote, report.branch);
        const officialRef = `${report.officialRemote}/${officialBranch}`;
        const hasOfficialRef = runGit(resolvedDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/${officialRef}`]).ok;
        if (hasOfficialRef) {
            report.compareRef = officialRef;
            report.pullRemote = report.officialRemote;
            report.pullBranch = officialBranch;
        }
    }

    if (!report.compareRef && report.trackingRef) {
        report.compareRef = report.trackingRef;
        const slashIdx = report.trackingRef.indexOf('/');
        if (slashIdx > 0) {
            report.pullRemote = report.trackingRef.slice(0, slashIdx);
            report.pullBranch = report.trackingRef.slice(slashIdx + 1);
        }
    }

    if (report.compareRef) {
        const counts = getAheadBehind(resolvedDir, report.compareRef);
        if (counts) {
            report.ahead = counts.ahead;
            report.behind = counts.behind;
        }
        if (report.ahead > 0) {
            report.aheadCommits = getAheadCommits(resolvedDir, report.compareRef, 10);
        }
    }

    if (report.topology === 'fork-without-upstream') {
        report.recommendations.push(
            `Personal fork detected without an upstream remote. Add official upstream with: git remote add upstream ${OFFICIAL_REPO_URL}`
        );
    }

    if (report.trackedDirty.length > 0) {
        report.status = 'blocked';
        report.reason = `Found ${report.trackedDirty.length} tracked local modification(s) outside AdminPanel-Vue/dist.`;
        report.recommendations.push('Commit your local changes to a fork branch (or stash them with `git stash`) before updating.');
        return report;
    }

    if (report.ahead > 0) {
        report.status = 'blocked';
        report.reason = `Branch "${report.branch}" has ${report.ahead} local commit(s) ahead of ${report.compareRef}; fast-forward pull would fail.`;
        report.recommendations.push(
            `Rebase your local fork commits onto upstream: git fetch ${report.pullRemote || 'upstream'} && git rebase ${report.compareRef}`
        );
        report.recommendations.push(
            'Or switch to a clean tracking branch (`git checkout main`) to fast-forward official updates.'
        );
        return report;
    }

    if (!report.compareRef && Object.keys(report.remotes).length === 0) {
        report.status = 'blocked';
        report.reason = 'No Git remote is configured for this repository.';
        report.recommendations.push(`Add the official remote with: git remote add upstream ${OFFICIAL_REPO_URL}`);
        return report;
    }

    report.status = 'ok';
    report.canFastForwardUpdate = true;
    report.reason = report.behind > 0
        ? `Ready to fast-forward ${report.behind} commit(s) from ${report.compareRef}.`
        : `Working tree is clean and up to date with ${report.compareRef || 'remote'}.`;

    if (report.isFork && report.officialRemote && report.officialRemote !== 'origin') {
        report.recommendations.push(
            `Fork with official remote "${report.officialRemote}" detected; updater will fast-forward from ${report.pullRemote}/${report.pullBranch}.`
        );
    }

    return report;
}

function formatReport(report) {
    const lines = [];
    lines.push('--- Pre-Update Git & Fork Preflight ---');
    lines.push(`Repository : ${report.repoDir}`);

    if (!report.isGitRepo) {
        lines.push('Git Status : NOT a Git work tree');
        lines.push(`[ERROR] ${report.reason}`);
        if (report.discoveredRepos.length > 0) {
            lines.push('[DISCOVERED] Nearby local VCPToolBox Git repository / fork(s):');
            for (const item of report.discoveredRepos) {
                const originUrl = item.remotes?.origin?.fetch || '(none)';
                const upstreamUrl = item.remotes?.upstream?.fetch || '(none)';
                lines.push(`  - ${item.path} [${item.topology}, branch=${item.branch}]`);
                lines.push(`      origin=${originUrl} | upstream=${upstreamUrl}`);
            }
        }
        for (const rec of report.recommendations) {
            lines.push(`[TIP] ${rec}`);
        }
        return lines.join('\n');
    }

    lines.push(`Git Mode   : ${report.topology}${report.isWorktree ? ' (linked git worktree)' : ''}`);
    lines.push(`Branch     : ${report.branch || 'HEAD (detached)'}`);
    if (report.remotes.origin?.fetch) {
        lines.push(`origin     : ${report.remotes.origin.fetch}`);
    }
    if (report.remotes.upstream?.fetch) {
        lines.push(`upstream   : ${report.remotes.upstream.fetch}`);
    }
    if (report.compareRef) {
        lines.push(`Target Ref : ${report.compareRef} (ahead=${report.ahead}, behind=${report.behind})`);
    }
    if (report.ignoredDirty.length > 0) {
        lines.push(`Auto-Reset : ${report.ignoredDirty.length} tracked file(s) under AdminPanel-Vue/dist`);
    }
    for (const warn of report.fetchWarnings) {
        lines.push(`[WARN] ${warn}`);
    }

    if (report.trackedDirty.length > 0) {
        lines.push('[ERROR] Local tracked modifications detected:');
        for (const item of report.trackedDirty.slice(0, 15)) {
            lines.push(`  ${item.status.padEnd(2)} ${item.path}`);
        }
        if (report.trackedDirty.length > 15) {
            lines.push(`  ... and ${report.trackedDirty.length - 15} more file(s)`);
        }
    }

    if (report.aheadCommits.length > 0) {
        lines.push(`[INFO] Local commits ahead of ${report.compareRef}:`);
        for (const commit of report.aheadCommits) {
            lines.push(`  * ${commit}`);
        }
    }

    const prefix = report.status === 'ok' ? '[OK]' : '[BLOCKED]';
    lines.push(`${prefix} ${report.reason}`);
    for (const rec of report.recommendations) {
        lines.push(`[TIP] ${rec}`);
    }
    return lines.join('\n');
}

function parseCliArgs(argv) {
    const options = {
        repoDir: process.cwd(),
        checkOnly: false,
        fetch: true,
        json: false,
        printPullTarget: false,
        searchRoot: null
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--check-only') options.checkOnly = true;
        else if (arg === '--no-fetch') options.fetch = false;
        else if (arg === '--json') options.json = true;
        else if (arg === '--print-pull-target') options.printPullTarget = true;
        else if (arg === '--repo' && argv[i + 1]) options.repoDir = argv[++i];
        else if (arg === '--search-root' && argv[i + 1]) options.searchRoot = argv[++i];
    }
    return options;
}

function main() {
    const options = parseCliArgs(process.argv.slice(2));
    const report = inspectRepository(options.repoDir, options);

    if (options.printPullTarget) {
        if (report.status === 'ok' && report.pullRemote && report.pullBranch) {
            process.stdout.write(`${report.pullRemote} ${report.pullBranch}\n`);
            process.exit(0);
        }
        process.exit(1);
    }

    if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
        process.stdout.write(`${formatReport(report)}\n`);
    }

    process.exit(report.status === 'ok' ? 0 : 1);
}

if (require.main === module) {
    main();
}

module.exports = {
    OFFICIAL_REPO_URL,
    isOfficialRepoUrl,
    isVcpRepoUrl,
    parseRemotes,
    classifyRepoTopology,
    parsePorcelainStatus,
    discoverNearbyVcpRepos,
    inspectRepository,
    formatReport
};
