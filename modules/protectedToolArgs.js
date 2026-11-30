'use strict';

const VAULT_BASENAME = 'vcp-local-trust-vault--7f3c9a2e61d84b0f.json';

function referencesVault(value) {
    const seen = new WeakSet();
    const pending = [value];
    const contains = text => text.normalize('NFKC').toLowerCase().includes(VAULT_BASENAME);
    while (pending.length) {
        const item = pending.pop();
        if (typeof item === 'string') {
            if (contains(item)) return true;
            try { if (contains(decodeURIComponent(item))) return true; } catch { /* Not a URI. */ }
        } else if (item && typeof item === 'object' && !seen.has(item)) {
            seen.add(item);
            for (const [key, entry] of Object.entries(item)) pending.push(key, entry);
        }
    }
    return false;
}

module.exports = { VAULT_BASENAME, referencesVault };
