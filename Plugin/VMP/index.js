'use strict';

const { createVmpRuntime } = require('./lib/runtime');
const { createAdminService, mountAdminRoutes } = require('./lib/admin');

const mounted = new WeakSet();
let active = null;
let draining = null;

function unavailable() {
    return Object.assign(new Error('VMP_UNAVAILABLE'), { code: 'VMP_UNAVAILABLE' });
}

function initialize(_config, dependencies = {}) {
    if (active || draining) throw unavailable();
    const manager = dependencies.pluginManager;
    if (!manager || typeof manager.getServiceModule !== 'function') throw unavailable();

    // Uses local-personal application policy by default when vmpApplication is
    // not explicitly supplied; callers may pass vmpApplication: false to disable.
    const runtimeOptions = { pluginManager: manager };
    if (dependencies.vmpApplication !== undefined) {
        runtimeOptions.application = dependencies.vmpApplication;
    }
    if (dependencies.vmpStateFile !== undefined) {
        runtimeOptions.stateFile = dependencies.vmpStateFile;
    }

    const runtime = createVmpRuntime(runtimeOptions);
    const record = { runtime, manager, admin: null, reconcile: null };
    try {
        record.admin = createAdminService(runtime.management);
        record.reconcile = () => {
            if (active !== record) return;
            void runtime.management.reconcile()
                .then(() => {
                    if (active === record) return runtime.management.restore();
                })
                .catch(() => {
                    if (active === record) runtime.management.invalidate();
                });
        };
        active = record;
        if (typeof manager.on === 'function' && typeof manager.off === 'function') {
            manager.on('tools_changed', record.reconcile);
        }
        // Automatically restore previously enabled providers across restarts.
        void runtime.management.restore().catch(() => {});
    } catch {
        active = null;
        record.admin?.close();
        void runtime.close().catch(() => {});
        throw unavailable();
    }
}

// PluginManager selects its admin-aware registration path by function arity.
function registerRoutes(app, adminApiRouter, config, projectBasePath) {
    if (!active || !adminApiRouter || adminApiRouter === app ||
        typeof adminApiRouter.get !== 'function' ||
        typeof adminApiRouter.post !== 'function' ||
        typeof projectBasePath !== 'string' || !projectBasePath ||
        (config != null && typeof config !== 'object')) throw unavailable();
    if (mounted.has(adminApiRouter)) return;
    mountAdminRoutes(adminApiRouter, () => active?.admin ?? null);
    mounted.add(adminApiRouter);
    // Ensure providers enabled in previous sessions restore once all plugins are ready.
    void active.runtime.management.restore().catch(() => {});
}

// Optional host extension entry point. Never wraps New API.
function getModelExtension() {
    return active?.runtime.host ?? null;
}

function shutdown() {
    if (draining) return draining;
    const record = active;
    if (!record) return Promise.resolve();
    active = null;
    record.admin.close();
    try {
        record.manager.off?.('tools_changed', record.reconcile);
    } catch { /* The listener also checks record identity. */ }
    draining = Promise.resolve().then(() => record.runtime.close())
        .finally(() => { draining = null; });
    return draining;
}

module.exports = Object.freeze({
    initialize, registerRoutes, getModelExtension, shutdown
});
