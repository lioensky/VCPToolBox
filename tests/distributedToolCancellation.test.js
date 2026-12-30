const test = require('node:test');
const assert = require('node:assert/strict');
const webSocketServer = require('../WebSocketServer');
const { createDefaultExecutionBridgeRegistry } = require('../modules/pluginBridgeRegistry');

const {
    distributedServers,
    pendingToolRequests,
    rejectPendingToolRequestsForServer
} = webSocketServer.__testing;

function createFakeServer({ cancelTool = true } = {}) {
    const messages = [];
    const ws = {
        readyState: 1,
        send(payload) {
            messages.push(JSON.parse(payload));
        }
    };
    return {
        server: { ws, capabilities: { cancelTool }, tools: [] },
        messages
    };
}

function resetState() {
    for (const pending of pendingToolRequests.values()) {
        clearTimeout(pending.timeout);
    }
    pendingToolRequests.clear();
    distributedServers.clear();
}

test.beforeEach(() => {
    resetState();
    webSocketServer.setPluginManager({
        getPlugin() {
            return { communication: { timeout: 20 } };
        },
        registerDistributedTools() {}
    });
});

test.afterEach(resetState);

test('timeout sends one cancel_tool only when the target declares support', async () => {
    const { server, messages } = createFakeServer({ cancelTool: true });
    distributedServers.set('server-a', server);

    await assert.rejects(
        webSocketServer.executeDistributedTool('server-a', 'demo-tool', {}, 10),
        /timed out/
    );

    assert.equal(messages.filter(message => message.type === 'execute_tool').length, 1);
    assert.equal(messages.filter(message => message.type === 'cancel_tool').length, 1);
    assert.equal(pendingToolRequests.size, 0);
});

test('disconnect rejects target pending requests without sending to a closed socket', async () => {
    const { server, messages } = createFakeServer({ cancelTool: true });
    distributedServers.set('server-a', server);

    const execution = webSocketServer.executeDistributedTool(
        'server-a',
        'demo-tool',
        {},
        5_000
    );
    rejectPendingToolRequestsForServer('server-a');

    await assert.rejects(execution, /disconnected/);
    assert.equal(messages.filter(message => message.type === 'cancel_tool').length, 0);
    assert.equal(pendingToolRequests.size, 0);
});

test('tool_result from a non-target server cannot complete another node request', async () => {
    const target = createFakeServer({ cancelTool: true });
    const other = createFakeServer({ cancelTool: true });
    distributedServers.set('server-a', target.server);
    distributedServers.set('server-b', other.server);

    const execution = webSocketServer.executeDistributedTool(
        'server-a',
        'demo-tool',
        {},
        5_000
    );
    const requestId = target.messages[0].data.requestId;

    await webSocketServer.handleDistributedServerMessage('server-b', {
        type: 'tool_result',
        data: { requestId, status: 'success', result: 'wrong-node' }
    });
    assert.equal(pendingToolRequests.has(requestId), true);

    await webSocketServer.handleDistributedServerMessage('server-a', {
        type: 'tool_result',
        data: { requestId, status: 'success', result: 'target-node' }
    });
    await assert.doesNotReject(execution);
    assert.equal(await execution, 'target-node');
});

test('distributed dispatch records the selected connection and keeps build fields out of the tool exchange', async () => {
    const development = createFakeServer();
    const release = createFakeServer();
    const register = (id, node, nodeMetadata) => {
        distributedServers.set(id, node.server);
        return webSocketServer.handleDistributedServerMessage(id, {
            type: 'register_tools',
            data: { serverName: 'same-name', tools: [{ name: 'demo-tool' }], nodeMetadata }
        });
    };
    await register('dev-node', development, { appVersion: '0.8.0-alpha.1', appMode: 'development' });
    await register('release-node', release, { appVersion: '0.7.1-build.test', appMode: 'release', extra: 'ignored' });

    const targets = [];
    const execution = createDefaultExecutionBridgeRegistry().execute(
        { isDistributed: true, serverId: 'release-node' },
        { value: 1 },
        { webSocketServer, toolName: 'demo-tool', onDistributedDispatch: target => targets.push(target), debugLog() {} }
    );
    await Promise.resolve();
    const requestId = release.messages[0].data.requestId;
    assert.deepEqual(release.messages[0], {
        type: 'execute_tool', data: { requestId, toolName: 'demo-tool', toolArgs: { value: 1 } }
    });
    assert.deepEqual(development.messages, []);
    assert.deepEqual(targets, [{
        serverId: 'release-node', serverName: 'same-name', requestId,
        appVersion: '0.7.1-build.test', appMode: 'release'
    }]);
    assert.doesNotMatch(webSocketServer.formatDistributedServerListForPrompt(), /0\.8\.0-alpha\.1|0\.7\.1-build\.test/);

    await webSocketServer.handleDistributedServerMessage('release-node', {
        type: 'tool_result', data: { requestId, status: 'success', result: 'done' }
    });
    assert.deepEqual(await execution, { result: 'done' });
});

test('terminal outcomes stay outside the result; ignore incompatible or unknown codes', async () => {
    const target = createFakeServer();
    distributedServers.set('server-a', target.server);
    for (const [status, outcomeCode, expected] of [
        ['success', 'backgrounded_on_sync_timeout', 'backgrounded_on_sync_timeout'],
        ['success', 'backgrounded_explicit', 'backgrounded_explicit'],
        ['error', 'terminal_blocked', 'terminal_blocked'],
        ['success', 'approval_timeout', undefined], ['success', undefined, undefined]
    ]) {
        let observed;
        const promise = webSocketServer.executeDistributedTool('server-a', 'PowerShellExecutor', {}, 2000, undefined, code => { observed = code; });
        const requestId = target.messages.at(-1).data.requestId;
        await webSocketServer.handleDistributedServerMessage('server-a', { type: 'tool_result', data: { requestId, status, outcomeCode, result: 'plain', error: 'busy' } });
        if (status === 'error') await assert.rejects(promise, /busy/);
        else assert.equal(await promise, 'plain');
        assert.equal(observed, expected);
    }
});