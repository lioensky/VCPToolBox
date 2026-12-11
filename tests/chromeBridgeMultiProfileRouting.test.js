'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadRoutingHarness() {
    const source = fs.readFileSync(
        path.join(__dirname, '../Plugin/ChromeBridge/ChromeBridge.js'),
        'utf8'
    );

    const normKindStart = source.indexOf('function normalizeClientKind(');
    const parseBoolEnd = source.indexOf('function getMaxTabsLimit(');
    const selectStart = source.indexOf('async function selectChromeClient(');
    const controlsStart = source.indexOf('function controlsManagedRuntime(');
    assert.ok(normKindStart >= 0 && parseBoolEnd > normKindStart);
    assert.ok(selectStart >= 0 && controlsStart > selectStart);

    const openClients = [];
    let ensureCount = 0;

    const context = vm.createContext({
        process: { env: {} },
        pluginConfig: {},
        getOpenClients: () => openClients,
        getClientPriority: () => ['managed', 'agent', 'user', 'distributed'],
        isTrustedManagedClient: (entry) => entry?.clientKind === 'managed' && (entry.managedTokenValid === true || entry.manualManagedSelection === true),
        waitForManagedClient: async () => openClients.find(e => e.clientKind === 'managed') || null,
        getManagedConnectionDiagnostics: () => ({ clients: openClients }),
        browserRuntimeManager: {
            ensureManagedBrowser: async () => { ensureCount += 1; }
        }
    });

    const snippet = source.slice(normKindStart, parseBoolEnd) + '\n' +
        source.slice(selectStart, controlsStart) + '\n' +
        'module.exports = { normalizeProfileId, selectChromeClient };';
    const mod = { exports: {} };
    context.module = mod;
    vm.runInContext(snippet, context);
    return { ...mod.exports, openClients, getEnsureCount: () => ensureCount };
}

test('normalizeProfileId standardizes numeric and profile_N inputs', () => {
    const { normalizeProfileId } = loadRoutingHarness();
    assert.equal(normalizeProfileId(15), 'profile_15');
    assert.equal(normalizeProfileId('15'), 'profile_15');
    assert.equal(normalizeProfileId('profile_15'), 'profile_15');
    assert.equal(normalizeProfileId('PROFILE-27'), 'profile_27');
    assert.equal(normalizeProfileId(''), null);
    assert.equal(normalizeProfileId(null), null);
});

test('selectChromeClient preserves FIFO default when profile/clientId omitted, and routes precisely when specified', async () => {
    const h = loadRoutingHarness();
    const p10 = { clientId: 'c-10', profileId: 'profile_10', clientKind: 'managed', manualManagedSelection: true };
    const p22 = { clientId: 'c-22', profileId: 'profile_22', clientKind: 'managed', manualManagedSelection: true };
    h.openClients.push(p10, p22);

    const def = await h.selectChromeClient({});
    assert.equal(def.clientId, 'c-10');

    const byNum = await h.selectChromeClient({ profile: '22' });
    assert.equal(byNum.clientId, 'c-22');

    const byFull = await h.selectChromeClient({ profile: 'profile_10' });
    assert.equal(byFull.clientId, 'c-10');

    const byClient = await h.selectChromeClient({ clientId: 'c-22' });
    assert.equal(byClient.clientId, 'c-22');

    await assert.rejects(
        () => h.selectChromeClient({ profile: '99' }),
        /未找到指定的 Chrome Profile 连接: profile_99/
    );
});

test('ChromeBridge pageInfoUpdate verifies pendingCmd.clientId === clientId', () => {
    const source = fs.readFileSync(
        path.join(__dirname, '../Plugin/ChromeBridge/ChromeBridge.js'),
        'utf8'
    );
    assert.match(source, /pendingCmd\.clientId === clientId/);
    assert.match(source, /clientId:\s*entry\.clientId/);
});