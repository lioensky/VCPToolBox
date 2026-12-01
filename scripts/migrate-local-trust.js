'use strict';

const path = require('node:path');
const { migrateLocalTrust } = require('../modules/localTrustVault');
const { trustPaths } = require('../modules/trustRuntime');

const [configDir, vaultDir, ...extra] = process.argv.slice(2);
if (!configDir || extra.length || (vaultDir !== undefined && !path.isAbsolute(vaultDir))) {
    console.error('Usage: node scripts/migrate-local-trust.js <directory containing config.env> [absolute host vault directory]');
    process.exitCode = 2;
} else {
    try {
        const paths = trustPaths(path.resolve(configDir));
        if (vaultDir !== undefined) paths.vaultDir = vaultDir;
        migrateLocalTrust(paths);
        console.log('[Local trust] Vault verified and legacy core settings removed.');
    } catch (error) {
        console.error('[Local trust] Migration failed:', error.code || error.name);
        process.exitCode = 1;
    }
}