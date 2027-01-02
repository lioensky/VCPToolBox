'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } = require('node:crypto');
const { scanDotenv } = require('./dotenvPatch');
const { isHumanToolToken } = require('./humanToolToken');
const { containsProtectedCredentials } = require('./toolResultPrivacyGuard');
const protectedHumanToolTokens = new WeakMap();

const { VAULT_BASENAME, TCR_ASSET_KEY_BASENAME } = require('./protectedToolArgs');
const DEFAULT_VAULT_DIR = 'VCPSafe';
const CORE_FIELDS = Object.freeze(['API_URL', 'API_Key', 'Key', 'AdminUsername', 'AdminPassword', 'VCP_Key']);
const BY_CASE = new Map(CORE_FIELDS.map(key => [key.toLowerCase(), key]));
const marker = '# Core trust settings are managed in the local vault.';
const fail = code => Object.assign(new Error(`Local trust configuration: ${code}`), { code });

function partitionConfig(input) {
    const { text, entries } = scanDotenv(input);
    const core = Object.create(null);
    let clean = '';
    let cursor = 0;
    let changed = false;
    for (const { key, value, start, end } of entries) {
        const canonical = BY_CASE.get(key.toLowerCase());
        if (!canonical) continue;
        core[canonical] = value;
        clean += text.slice(cursor, start) + '\n';
        cursor = end;
        changed = true;
    }
    clean += text.slice(cursor);
    // Refuse ambiguous reserved assignments the shared scanner could not consume.
    if (/^[^\S\n]*(?:export[^\S\n]+)?(?:API_URL|API_Key|Key|AdminUsername|AdminPassword|VCP_Key)[^\S\n]*[=:]/im.test(clean)) {
        throw fail('AMBIGUOUS_CORE_CONFIG');
    }
    return { core, changed, content: changed ? `${marker}\n${clean.replace(/^\n+/, '')}` : input.toString() };
}

function validAdminPassword(password) {
    return typeof password === 'string' && !!password.trim() && Buffer.byteLength(password) <= 4096;
}

function matchesAdminPassword(expected, provided) {
    // Compare fixed-size digests without changing the exact JS string being compared.
    const digest = value => createHash('sha256').update(value, 'utf16le').digest();
    return timingSafeEqual(digest(expected), digest(provided));
}

function verifyAdmin(vault, username, password) {
    if (typeof username !== 'string' || typeof password !== 'string' || Buffer.byteLength(password) > 4096) return false;
    if (username !== vault.AdminUsername) return false;
    if (typeof vault.AdminPassword === 'string') return matchesAdminPassword(vault.AdminPassword, password);
    const { salt, hash } = vault.adminVerifier;
    return timingSafeEqual(scryptSync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

async function verifyAdminAsync(vault, username, password) {
    if (username !== vault.AdminUsername || typeof password !== 'string' || Buffer.byteLength(password) > 4096) return false;
    if (typeof vault.AdminPassword === 'string') return matchesAdminPassword(vault.AdminPassword, password);
    const { salt, hash } = vault.adminVerifier;
    return new Promise(resolve => {
        scrypt(password, Buffer.from(salt, 'hex'), 32, (error, key) => {
            resolve(!error && timingSafeEqual(key, Buffer.from(hash, 'hex')));
        });
    });
}
function disabledHumanTool() {
    return {
        token: null,
        http: [],
        https: []
    };
}

function ensureTrustReadme(target) {
    const readme = path.join(path.dirname(target), 'README-HumanTool.md');
    const content = [
        '# HumanTool 配置',
        '',
        `在同目录的 ${VAULT_BASENAME} 中编辑 humanTool。不要将保险库提交到仓库或发送给他人。`,
        '',
        '新保险库默认填入：',
        '',
        '```json',
        JSON.stringify({ humanTool: disabledHumanTool() }, null, 2),
        '```',
        '',
        '编辑现有 humanTool 对象中的值，保留保险库的其他顶层字段。',
        '',
        '1. 在私有终端生成独立令牌：',
        '',
        '```sh',
        'node -p "require(\'node:crypto\').randomBytes(32).toString(\'base64url\')"',
        '```',
        '',
        '2. 把生成值粘进 token 的双引号里。客户端使用同一个值作为 Bearer 令牌；不要加 Bearer 前缀到配置值里，也不要把令牌发给他人。',
        '3. 分别填写 http 和 https。下面用同一个工具的不同动作展示两套名单：',
        '',
        '```json',
        '{',
        '  "humanTool": {',
        '    "token": "在这里粘贴刚生成的令牌",',
        '    "http": ["ArtistMatcher"],',
        '    "https": []',
        '  }',
        '}',
        '```',
        '',
        '上面只是保险库的一部分。[] 表示关闭；工具名用双引号，多个名字用逗号隔开。只使用实际监听协议对应的名单。',
        'http 或 https 可填字符串 "all"：该协议只校验 Bearer 令牌与请求格式，不按工具或动作过滤，调用交给插件管理器审查。仅在可信环境使用，优先使用 HTTPS。',
        '按工具名填写数组时，目前审定目录仅有 ArtistMatcher：FindArtist 和 GetRandomArtistString。也可按工具名显式配置动作数组。',
        '旧配置若使用 tokenHash，可继续用它；不要同时填写 token 和 tokenHash。',
        '',
        '查找工具名：查看应用目录 Plugin 下对应插件的 plugin-manifest.json，取 name 字段，不用目录名或 displayName。',
        '查找动作：查看 capabilities.invocationCommands 的调用示例，使用实际传给 command 的值；不带 command 的调用才使用 [null]。',
        '清单只是查找名称的参考，不代表插件已启用或适合授权。只添加实际需要的动作。',
        '',
        '令牌至少 6 字符，可自行填写；随机生成只是建议。HTTP 明文传输令牌，勿暴露到不可信网络。保存后重启 vcp-main。',
        ''
    ].join('\n');
    try {
        fs.writeFileSync(readme, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch (error) {
        if (error.code !== 'EEXIST') console.warn('[Local trust] Could not create HumanTool README.');
    }
}

// Only explicitly reviewed HumanTool actions may enter this catalog.
const REVIEWED_HUMAN_TOOL_ACTIONS = Object.freeze({
    ArtistMatcher: Object.freeze(['FindArtist', 'GetRandomArtistString']),
});

function normalizeHumanTool(h, data) {
    const invalid = () => fail('INVALID_HUMAN_TOOL_CONFIG');
    if (!h || typeof h !== 'object' || Array.isArray(h)) throw invalid();
    const legacy = Object.hasOwn(h, 'allow');
    const hasToken = Object.hasOwn(h, 'token');
    const hasHash = Object.hasOwn(h, 'tokenHash');
    if (hasToken === hasHash ||
        Object.keys(h).filter(key => key !== 'allowExample').length !== (legacy ? 2 : 3) ||
        (!legacy && (!Object.hasOwn(h, 'http') || !Object.hasOwn(h, 'https')))) throw invalid();

    const safeName = /^[A-Za-z][A-Za-z0-9_-]{0,99}$/;
    const normalizePolicy = policy => {
        if (policy === null && !legacy) return null;
        if (!legacy && policy === 'all') return policy;
        if (Array.isArray(policy) && !legacy) {
            if (policy.length === 0) return null;
            if (policy.some(name => typeof name !== 'string' || !Object.hasOwn(REVIEWED_HUMAN_TOOL_ACTIONS, name))) throw invalid();
            return Object.freeze(Object.fromEntries(policy.map(name => [name, REVIEWED_HUMAN_TOOL_ACTIONS[name]])));
        }
        if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw invalid();
        for (const [name, actions] of Object.entries(policy)) {
            if (!safeName.test(name) || !Array.isArray(actions) ||
                actions.some(action => action !== null && (typeof action !== 'string' || !safeName.test(action)))) throw invalid();
            Object.freeze(actions);
        }
        return Object.freeze(policy);
    };
    const http = normalizePolicy(legacy ? h.allow : h.http);
    const https = legacy ? http : normalizePolicy(h.https);
    if (http === null && https === null) return undefined;

    let tokenHash = h.tokenHash;
    if (hasToken) {
        if (!isHumanToolToken(h.token)) throw invalid();
        tokenHash = createHash('sha256').update(h.token).digest('hex');
    }
    if (typeof tokenHash !== 'string' || tokenHash.length !== 64 || /[^a-f\d]/.test(tokenHash)) throw invalid();
    if (['Key', 'VCP_Key', 'API_Key'].some(key =>
        createHash('sha256').update(data[key]).digest('hex') === tokenHash)) throw invalid();
    return Object.freeze(legacy ? { tokenHash, allow: http } : { tokenHash, http, https });
}

function validate(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1 ||
        Object.keys(data).length !== (Object.hasOwn(data, 'humanTool') ? 8 : 7)) throw fail('INVALID_VAULT');
    const hasPassword = Object.hasOwn(data, 'AdminPassword');
    if (hasPassword === Object.hasOwn(data, 'adminVerifier')) throw fail('INVALID_VAULT');
    for (const key of CORE_FIELDS.filter(key => key !== 'AdminPassword')) {
        const value = data[key];
        if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 4096 ||
            Array.from(value).some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) throw fail('INVALID_VAULT');
    }
    if (hasPassword) {
        if (!validAdminPassword(data.AdminPassword)) throw fail('INVALID_VAULT');
    } else {
        const v = data.adminVerifier;
        if (!v || typeof v !== 'object' || Object.keys(v).length !== 2 ||
            typeof v.salt !== 'string' || !/^[a-f\d]{32}$/.test(v.salt) ||
            typeof v.hash !== 'string' || !/^[a-f\d]{64}$/.test(v.hash)) throw fail('INVALID_VAULT');
        Object.freeze(v);
    }
    let url;
    try { url = new URL(data.API_URL); } catch { throw fail('INVALID_VAULT'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw fail('INVALID_VAULT');
    if (Object.hasOwn(data, 'humanTool')) {
        const token = data.humanTool?.token;
        if (typeof token === 'string' && token.length) protectedHumanToolTokens.set(data, token);
        try {
            data.humanTool = normalizeHumanTool(data.humanTool, data);
        } catch (error) {
            if (error.code !== 'INVALID_HUMAN_TOOL_CONFIG') throw error;
            console.warn('[Local trust] INVALID_HUMAN_TOOL_CONFIG: HumanTool disabled.');
            data.humanTool = undefined;
        }
        if (data.humanTool === undefined) delete data.humanTool;
    }
    return Object.freeze(data);
}

function assertPosixOwnerOnly(fileStat) {
    if (process.platform === 'win32') return; // Phase 1: directory ACL is the operator's responsibility.
    if (typeof process.getuid !== 'function') throw fail('PLATFORM_PERMISSIONS_NOT_VERIFIED');
    if (fileStat.uid !== process.getuid() || (fileStat.mode & 0o077)) throw fail('NOT_OWNER_ONLY');
}

function syncDirectory(dir) {
    // Node does not expose Windows directory-handle flushing. File data is still flushed before publication.
    if (process.platform === 'win32') return;
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publish(target, content, { exclusive, mode, expected }) {
    const dir = path.dirname(target);
    const temp = path.join(dir, `.${path.basename(target)}.${randomBytes(16).toString('hex')}.tmp`);
    const fd = fs.openSync(temp, 'wx', mode);
    try {
        try {
            fs.writeFileSync(fd, content);
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        if (exclusive) fs.linkSync(temp, target);
        else {
            if (expected !== undefined && readVaultText(target) !== expected) throw fail('VAULT_CHANGED_DURING_UPGRADE');
            fs.renameSync(temp, target);
        }
        syncDirectory(dir);
    } catch (error) {
        try { fs.unlinkSync(temp); } catch { /* Preserve the first failure; temp is private. */ }
        throw error;
    }
    if (exclusive) {
        fs.unlinkSync(temp);
        syncDirectory(dir);
    }
}

function readVaultText(target) {
    const st = fs.lstatSync(target);
    if (!st.isFile() || st.size > 64 * 1024) throw fail('INVALID_VAULT');
    assertPosixOwnerOnly(st);
    return fs.readFileSync(target, 'utf8');
}

function parseVault(text) {
    try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw fail('UNREADABLE_VAULT'); }
}

function readVault(target) {
    return validate(parseVault(readVaultText(target)));
}

function upgradeHumanToolTemplate(target) {
    const original = readVaultText(target);
    const raw = parseVault(original);
    const validated = validate({ ...raw });
    const defaults = disabledHumanTool();
    if (!Object.hasOwn(raw, 'humanTool')) {
        raw.humanTool = defaults;
    } else {
        const h = raw.humanTool;
        if (!h || typeof h !== 'object' || Array.isArray(h)) return validated;
        if (Object.hasOwn(validated.humanTool ?? {}, 'allow')) {
            const { allow, ...rest } = h;
            raw.humanTool = { ...rest, http: allow, https: allow };
        } else if (!Object.hasOwn(h, 'http') || !Object.hasOwn(h, 'https') || Object.hasOwn(h, 'allow')) {
            // Do not repair malformed policies in a way that could activate them.
            return validated;
        }
        const policy = raw.humanTool;
        if (policy === h && policy.http !== null && policy.https !== null && !Object.hasOwn(policy, 'allowExample')) return validated;
        if (policy.http === null) policy.http = [];
        if (policy.https === null) policy.https = [];
        delete policy.allowExample;
    }

    const content = `${JSON.stringify(raw, null, 2)}\n`;
    if (Buffer.byteLength(content) > 64 * 1024) return validated;
    try {
        publish(target, content, { mode: 0o600, exclusive: false, expected: original });
    } catch (error) {
        if (error.code === 'VAULT_CHANGED_DURING_UPGRADE') return readVault(target);
        console.warn('[Local trust] Could not persist the HumanTool template; existing policy remains in effect.');
    }
    return validated;
}

function readConfig(target) {
    const st = fs.lstatSync(target);
    if (!st.isFile() || st.nlink !== 1 || st.size > 4 * 1024 * 1024) throw fail('INVALID_CONFIG_FILE');
    return fs.readFileSync(target, 'utf8');
}

function resolvePrivateVault(vaultDir) {
    if (typeof vaultDir !== 'string' || !path.isAbsolute(vaultDir)) throw fail('ABSOLUTE_PATHS_REQUIRED');
    const dir = path.resolve(vaultDir);
    const dirStat = fs.lstatSync(dir);
    if (!dirStat.isDirectory()) throw fail('INVALID_VAULT_DIR');
    assertPosixOwnerOnly(dirStat);
    const real = fs.realpathSync(dir);
    if (path.relative(dir, real) !== '') throw fail('INVALID_VAULT_DIR');
    return path.join(real, VAULT_BASENAME);
}

function initializeLocalTrust({ vaultDir, fields, password }) {
    const target = resolvePrivateVault(vaultDir);
    if (!validAdminPassword(password)) throw fail('INVALID_ADMIN_PASSWORD');
    const values = Object.fromEntries(CORE_FIELDS.filter(key => key !== 'AdminPassword').map(key => [key, fields?.[key]]));
    const candidate = validate({ version: 1, ...values, AdminPassword: password });
    publish(target, `${JSON.stringify({ ...candidate, humanTool: disabledHumanTool() }, null, 2)}\n`, { mode: 0o600, exclusive: true });
    const vault = readVault(target);
    ensureTrustReadme(target);
    return vault;
}
function applicationVaultPaths(vaultDir, configPath) {
    if (typeof configPath !== 'string' || !path.isAbsolute(configPath) ||
        (vaultDir !== undefined && (typeof vaultDir !== 'string' || !path.isAbsolute(vaultDir)))) {
        throw fail('ABSOLUTE_PATHS_REQUIRED');
    }
    const appRoot = fs.realpathSync(path.dirname(configPath));
    const defaultDir = path.join(appRoot, DEFAULT_VAULT_DIR);
    return { appRoot, defaultDir, directory: vaultDir === undefined ? defaultDir : path.resolve(vaultDir) };
}

function applicationVaultTarget(vaultDir, configPath, { createDefault = false } = {}) {
    const { appRoot, defaultDir, directory } = applicationVaultPaths(vaultDir, configPath);
    if (vaultDir === undefined && createDefault) {
        fs.mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
    }
    const target = resolvePrivateVault(directory);
    const relative = path.relative(appRoot, path.dirname(target));
    const inside = relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    if (inside && path.relative(defaultDir, path.dirname(target)) !== '') throw fail('VAULT_INSIDE_APPLICATION_TREE');
    return { target, inside };
}

function readLocalTrust({ vaultDir, configPath }) {
    return readVault(applicationVaultTarget(vaultDir, configPath).target);
}

function checkContainerMigration(vaultDir, configPath, cleaning) {
    if (process.platform !== 'linux' ||
        (!fs.existsSync('/.dockerenv') && !fs.existsSync('/run/.containerenv'))) return;
    const { appRoot, directory } = applicationVaultPaths(vaultDir, configPath);
    let mountInfo;
    try { mountInfo = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch {
        throw fail('CONTAINER_MOUNTS_UNVERIFIED');
    }
    assertContainerMounts(mountInfo, directory, path.join(appRoot, path.basename(configPath)), cleaning);
}

function assertContainerMounts(mountInfo, directory, config, cleaning) {
    const mounts = [];
    for (const line of mountInfo.split('\n')) {
        const [header, filesystem] = line.split(' - ');
        if (!filesystem) continue;
        const [, , , , encoded, options] = header.split(' ');
        if (!encoded || !options) continue;
        const mount = encoded.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
        mounts.push({ mount, readOnly: options.split(',').includes('ro'), type: filesystem.split(' ')[0] });
    }
    const covering = target => mounts.reduce((nearest, entry) => {
        const prefix = entry.mount === '/' ? '/' : `${entry.mount}/`;
        return (target === entry.mount || target.startsWith(prefix)) &&
            (!nearest || entry.mount.length >= nearest.mount.length) ? entry : nearest;
    }, undefined);
    const storage = covering(directory);
    const vaultStorage = covering(`${directory}/${VAULT_BASENAME}`);
    if (!storage || storage !== vaultStorage || storage.mount === '/' || ['tmpfs', 'ramfs'].includes(storage.type)) {
        throw fail('CONTAINER_VAULT_MOUNT_REQUIRED');
    }
    if (cleaning) {
        const source = covering(config);
        if (!source || source.mount === config || source.readOnly) {
            throw fail('MIGRATE_TRUST_ON_HOST');
        }
    }
}

function migrateLocalTrust({ vaultDir, configPath, env = process.env }) {
    const original = readConfig(configPath);
    const { core, changed, content } = partitionConfig(original);
    checkContainerMigration(vaultDir, configPath, changed);
    const { target, inside } = applicationVaultTarget(vaultDir, configPath, { createDefault: true });
    let vault;
    try { vault = readVault(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!vault) {
        const missing = CORE_FIELDS.filter(key => typeof core[key] !== 'string' || !core[key].trim());
        if (missing.length) throw fail(`MISSING_CORE_FIELDS: ${missing.join(', ')}`);
        if (!validAdminPassword(core.AdminPassword)) throw fail('INVALID_ADMIN_PASSWORD');
        const candidate = validate({ version: 1, ...core });
        try {
            publish(target, `${JSON.stringify({ ...candidate, humanTool: disabledHumanTool() }, null, 2)}\n`, { mode: 0o600, exclusive: true });
        } catch (error) { if (error.code !== 'EEXIST') throw error; }
        vault = readVault(target);
    }
    // A concurrent initializer might observe a link before its creator fsyncs the directory.
    syncDirectory(path.dirname(target));
    if (changed) {
        const current = readConfig(configPath);
        if (current !== original && current !== content) throw fail('CONFIG_CHANGED_DURING_MIGRATION');
        if (current !== content) publish(configPath, content, { mode: 0o600, exclusive: false });
        if (partitionConfig(readConfig(configPath)).changed) throw fail('LEGACY_CLEANUP_FAILED');
    }
    vault = upgradeHumanToolTemplate(target);
    for (const key of Object.keys(env)) if (BY_CASE.has(key.toLowerCase())) delete env[key];
    ensureTrustReadme(target);
    if (inside) {
        console.warn('[Local trust] VCPSafe is still inside the application directory. Recommended: move it to a private external directory and set VCP_LOCAL_TRUST_DIR.');
    }
    return vault;
}

function containsVaultCredentials(vault, result) {
    if (!vault) return false;
    return containsProtectedCredentials(result, [
        vault.API_Key, vault.AdminPassword, protectedHumanToolTokens.get(vault)
    ]);
}

const TCR_ASSET_KEY_PATTERN = /^[\x21-\x7e]{32,256}$/;

function readValidatedTcrAssetKey(target) {
    const st = fs.lstatSync(target);
    if (!st.isFile() || st.nlink !== 1 || st.size === 0 || st.size > 1024) throw fail('INVALID_TCR_ASSET_KEY');
    assertPosixOwnerOnly(st);
    const key = fs.readFileSync(target, 'ascii').replace(/\r?\n$/, '');
    if (!TCR_ASSET_KEY_PATTERN.test(key)) throw fail('INVALID_TCR_ASSET_KEY');
    return key;
}

function readOrCreateTcrAssetKey(vaultDir) {
    if (typeof vaultDir !== 'string' || !path.isAbsolute(vaultDir)) throw fail('ABSOLUTE_PATHS_REQUIRED');
    const dir = path.resolve(vaultDir);
    const dirStat = fs.lstatSync(dir);
    if (!dirStat.isDirectory()) throw fail('INVALID_VAULT_DIR');
    assertPosixOwnerOnly(dirStat);
    const real = fs.realpathSync(dir);
    if (path.relative(dir, real) !== '') throw fail('INVALID_VAULT_DIR');

    const target = path.join(real, TCR_ASSET_KEY_BASENAME);
    try {
        return readValidatedTcrAssetKey(target);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    const generated = randomBytes(24).toString('base64url'); // 32 ASCII bytes (192-bit entropy)
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
    let fd;
    try {
        fd = fs.openSync(target, flags, 0o600);
    } catch (error) {
        if (error.code === 'EEXIST') return readValidatedTcrAssetKey(target);
        throw error;
    }

    try {
        fs.writeFileSync(fd, generated, 'ascii');
        fs.fsyncSync(fd);
    } catch (error) {
        try { fs.closeSync(fd); } catch { /* preserve primary failure */ }
        try { fs.unlinkSync(target); } catch { /* preserve primary failure */ }
        throw error;
    }
    fs.closeSync(fd);
    syncDirectory(real);
    return readValidatedTcrAssetKey(target);
}

function resolveLocalTrustDirectory({ vaultDir, configPath }) {
    return path.dirname(applicationVaultTarget(vaultDir, configPath).target);
}

module.exports = { CORE_FIELDS, VAULT_BASENAME, TCR_ASSET_KEY_BASENAME, partitionConfig, readConfig, readLocalTrust, initializeLocalTrust, migrateLocalTrust, verifyAdmin, verifyAdminAsync, containsVaultCredentials, resolveLocalTrustDirectory, readOrCreateTcrAssetKey, assertContainerMounts };
