const IPC_ENV_KEYS = [
    'SSH_MANAGER_SOCK',
    'SSH_MANAGER_TOKEN',
    'LOG_MONITOR_SOCK',
    'LOG_MONITOR_TOKEN'
];

function createSanitizedUserCommandEnv(baseEnv = process.env) {
    const env = { ...baseEnv };
    const blocked = new Set([...IPC_ENV_KEYS, 'API_URL', 'API_KEY', 'KEY', 'ADMINUSERNAME', 'ADMINPASSWORD', 'VCP_KEY', 'VCP_PLUGIN_CALLBACK_TOKEN', 'VCP_LOCAL_TRUST_DIR', 'TCR_ASSET_HMAC_KEY']);
    for (const key of Object.keys(env)) {
        if (blocked.has(key.toUpperCase())) delete env[key];
    }
    return env;
}

module.exports = {
    IPC_ENV_KEYS,
    createSanitizedUserCommandEnv
};
