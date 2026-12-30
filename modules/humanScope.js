'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { referencesVault } = require('./protectedToolArgs');

// Host-only capability. Never reconstruct it from plugin arguments, signatures or source labels.
const context = new AsyncLocalStorage();
const current = () => context.getStore();
const proxies = new Set(['ToolCallRecordQuery', 'WorkflowManager']);
function denied() {
    return Object.assign(new Error('Tool or action not allowed'), { statusCode: 403 });
}

function assertTool(name, args) {
    const scope = current();
    if (!scope) return;
    if (scope.allow ? !scope.allow(name, args) : referencesVault(args)) throw denied();
}

function checkWorkflow(engine, def) {
    const scope = current();
    if (!scope) return;
    if (referencesVault(def)) throw denied();
    if (!scope.allow) return;
    for (const step of Object.values(def?.steps || {})) {
        let spec = step;
        while (spec?.op === 'map') spec = spec.iterator;
        if (spec?.op !== 'tool') continue;
        const name = typeof spec.tool === 'string' ? spec.tool.trim() : '';
        // Reject unresolved route selectors. Ordinary argument templates remain legal.
        assertTool(name, engine._prepareToolCallArgs(name, spec.command, spec.args));
    }
}

function canReadRecord(name, raw) {
    const scope = current();
    if (!scope?.allow) return false;
    // A historical proxy response can embed arbitrary other tools' results.
    if (proxies.has(name) || !scope.names.has(name)) return false;
    try {
        const call = JSON.parse(raw);
        const args = call?.arguments;
        return call?.tool_name === name && !!args && typeof args === 'object' &&
            !Array.isArray(args) && scope.allow(name, args);
    } catch { return false; }
}

const canReadRun = run => !current()?.allow || run?.humanPolicyId === current().policyId;
module.exports = { run: (scope, fn) => context.run(scope, fn), current, denied, assertTool,
    checkWorkflow, canReadRecord, canReadRun, isProxy: name => proxies.has(name) };
