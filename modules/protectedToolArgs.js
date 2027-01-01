'use strict';

const VAULT_BASENAME = 'vcp-local-trust-vault--7f3c9a2e61d84b0f.json';

const TCR_ASSET_KEY_BASENAME = 'tcr-asset.key';
const PROTECTED_BASENAMES = Object.freeze([VAULT_BASENAME, TCR_ASSET_KEY_BASENAME]);

function referencesVault(value) {
    const seen = new WeakSet();
    const pending = [value];
    const contains = text => {
        const normalized = text.normalize('NFKC').toLowerCase();
        return PROTECTED_BASENAMES.some(name => normalized.includes(name));
    };
    while (pending.length) {
        const item = pending.pop();
        if (typeof item === 'string' || Buffer.isBuffer(item)) {
            const text = typeof item === 'string' ? item : item.toString('utf8');
            if (contains(text)) return true;
            try { if (contains(decodeURIComponent(text))) return true; } catch { /* Not a URI. */ }
        } else if (item && typeof item === 'object' && !seen.has(item)) {
            seen.add(item);
            if (item instanceof Error) pending.push(item.message, item.stack, item.cause);
            for (const [key, entry] of Object.entries(item)) pending.push(key, entry);
        }
    }
    return false;
}

const SHELL_TOOLS = new Set(['LinuxShellExecutor', 'ServerPowerShellExecutor']);

function referencesVaultDirectory(toolName, input, directory, platform = process.platform) {
    if (!SHELL_TOOLS.has(toolName) || !directory) return false;
    const normalize = platform === 'win32'
        ? text => text.replace(/\\/g, '/').toLowerCase()
        : text => text;
    const target = normalize(directory).replace(/\/+$/, '');
    if (!target) return false;

    // The stdio bridge passes JSON text; inspect decoded arguments.
    if (typeof input === 'string' || Buffer.isBuffer(input)) {
        const text = input.toString();
        try { input = JSON.parse(text); } catch { input = text; }
    }
    const pending = [input];
    const seen = new WeakSet();
    while (pending.length) {
        const value = pending.pop();
        if (typeof value === 'string') {
            if (normalize(value).includes(target)) return true;
        } else if (value && typeof value === 'object' && !seen.has(value)) {
            seen.add(value);
            for (const child of Object.values(value)) pending.push(child);
        }
    }
    return false;
}

module.exports = { VAULT_BASENAME, TCR_ASSET_KEY_BASENAME, referencesVault, referencesVaultDirectory };
