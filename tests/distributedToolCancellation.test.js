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
    webSocketServer.__testing.resetDistributedRuntimeState();
}

test.beforeEach(() => {
    resetState();
    webSocketServer.setPluginManager({
        getPlugin() {
            return { communication: { timeout: 20 } };
        },
        registerDistributedTools() {},
        unregisterAllDistributedTools() {}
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

test('external AbortSignal immediately sends cancel_tool and settles with AbortError', async () => {
    const { server, messages } = createFakeServer({ cancelTool: true });
    distributedServers.set('server-abort', server);

    const controller = new AbortController();
    const execution = webSocketServer.executeDistributedTool(
        'server-abort',
        'demo-tool',
        { script: 'sleep 999' },
        60_000,
        undefined,
        undefined,
        { signal: controller.signal }
    );

    assert.equal(pendingToolRequests.size, 1);
    controller.abort(new Error('user clicked stop'));

    await assert.rejects(execution, err => err.name === 'AbortError' && /user clicked stop/.test(err.message));
    assert.equal(messages.filter(m => m.type === 'cancel_tool').length, 1);
    assert.equal(pendingToolRequests.size, 0);
});

test('Scheme B: transient WS disconnect with nodeInstanceId survives and rebinds across reconnect', async () => {
    const http = require('node:http');
    const WebSocket = require('ws');
    const { once } = require('node:events');

    webSocketServer.__testing.configureToolWatchdog({ reconnectGraceMs: 500 });
    const httpServer = http.createServer();
    webSocketServer.initialize(httpServer, { vcpKey: 'secret-k', debugMode: false });
    httpServer.listen(0, '127.0.0.1');
    await once(httpServer, 'listening');
    const port = httpServer.address().port;

    try {
        const instanceId = 'node-instance-uuid-1234567890abcdef';
        const ws1 = new WebSocket(`ws://127.0.0.1:${port}/vcp-distributed-server/VCP_Key=secret-k`);
        const ack1Promise = new Promise(resolve => ws1.on('message', raw => {
            const msg = JSON.parse(raw);
            if (msg.type === 'connection_ack') resolve(msg.data.serverId);
        }));
        await once(ws1, 'open');
        const serverId1 = await ack1Promise;
        assert.match(serverId1, /^dist-/);

        const ws1ExecPromise = new Promise(resolve => ws1.on('message', raw => {
            const msg = JSON.parse(raw);
            if (msg.type === 'execute_tool') resolve(msg.data);
        }));

        ws1.send(JSON.stringify({
            type: 'register_tools',
            data: {
                serverName: 'lean-worker',
                nodeInstanceId: instanceId,
                capabilities: { cancelTool: true },
                tools: [{ name: 'ProjectForge', pluginType: 'hybridservice', entryPoint: { script: 's.js' }, communication: { timeout: 1860000 } }]
            }
        }));
        await new Promise(r => setTimeout(r, 25));

        const callPromise = webSocketServer.executeDistributedTool('lean-worker', 'ProjectForge', { command: 'Bash' }, 5_000);
        callPromise.catch(() => {});
        const execReq = await ws1ExecPromise;

        // Simulate abrupt network drop (non-1000 close via terminate)
        ws1.terminate();
        await once(ws1, 'close');
        await new Promise(r => setTimeout(r, 30));

        // Pending request must stay alive in the reconnect grace pool
        assert.equal(pendingToolRequests.has(execReq.requestId), true);

        // Reconnect with same nodeInstanceId and flush buffered tool_result
        const ws2 = new WebSocket(`ws://127.0.0.1:${port}/vcp-distributed-server/VCP_Key=secret-k`);
        await once(ws2, 'open');
        ws2.send(JSON.stringify({
            type: 'register_tools',
            data: {
                serverName: 'lean-worker',
                nodeInstanceId: instanceId,
                capabilities: { cancelTool: true },
                inFlightRequestIds: [],
                tools: [{ name: 'ProjectForge', pluginType: 'hybridservice', entryPoint: { script: 's.js' }, communication: { timeout: 1860000 } }]
            }
        }));
        ws2.send(JSON.stringify({
            type: 'tool_result',
            data: { requestId: execReq.requestId, status: 'success', result: 'dual-kernel-ok' }
        }));

        assert.equal(await callPromise, 'dual-kernel-ok');
        assert.equal(pendingToolRequests.size, 0);
        ws2.close(1000);
        await once(ws2, 'close');

        // Also verify NAT half-open preemption: new socket registers same nodeInstanceId BEFORE old socket closes
        const halfOpenInstance = 'node-instance-half-open-preempt-99';
        const wsOld = new WebSocket(`ws://127.0.0.1:${port}/vcp-distributed-server/VCP_Key=secret-k`);
        await once(wsOld, 'open');
        const oldExecPromise = new Promise(resolve => wsOld.on('message', raw => {
            const msg = JSON.parse(raw);
            if (msg.type === 'execute_tool') resolve(msg.data);
        }));
        wsOld.send(JSON.stringify({
            type: 'register_tools',
            data: {
                serverName: 'nat-worker',
                nodeInstanceId: halfOpenInstance,
                capabilities: { cancelTool: true },
                tools: [{ name: 'ProjectForge', pluginType: 'hybridservice', entryPoint: { script: 's.js' } }]
            }
        }));
        await new Promise(r => setTimeout(r, 25));
        const halfOpenCall = webSocketServer.executeDistributedTool('nat-worker', 'ProjectForge', { command: 'ReadCode' }, 5_000);
        halfOpenCall.catch(() => {});
        const halfOpenReq = await oldExecPromise;

        // Open wsNew BEFORE wsOld closes!
        const wsNew = new WebSocket(`ws://127.0.0.1:${port}/vcp-distributed-server/VCP_Key=secret-k`);
        await once(wsNew, 'open');
        wsNew.send(JSON.stringify({
            type: 'register_tools',
            data: {
                serverName: 'nat-worker',
                nodeInstanceId: halfOpenInstance,
                capabilities: { cancelTool: true },
                inFlightRequestIds: [halfOpenReq.requestId],
                tools: [{ name: 'ProjectForge', pluginType: 'hybridservice', entryPoint: { script: 's.js' } }]
            }
        }));
        await once(wsOld, 'close'); // Main server automatically terminates replaced half-open socket without rejecting halfOpenCall!
        wsNew.send(JSON.stringify({
            type: 'tool_result',
            data: { requestId: halfOpenReq.requestId, status: 'success', result: 'migrated-from-half-open' }
        }));
        assert.equal(await halfOpenCall, 'migrated-from-half-open');
        wsNew.close(1000);
        await once(wsNew, 'close');
    } finally {
        await webSocketServer.shutdown();
        httpServer.closeAllConnections?.();
        await new Promise(resolve => httpServer.close(resolve));
    }
});

test('Scheme B: cancel during offline grace reconciles cancel_tool upon reconnect, and grace expiry rejects cleanly', async () => {
    const http = require('node:http');
    const WebSocket = require('ws');
    const { once } = require('node:events');

    webSocketServer.__testing.configureToolWatchdog({ reconnectGraceMs: 120 });
    const httpServer = http.createServer();
    webSocketServer.initialize(httpServer, { vcpKey: 'secret-k2', debugMode: false });
    httpServer.listen(0, '127.0.0.1');
    await once(httpServer, 'listening');
    const port = httpServer.address().port;

    try {
        // Part 1: Abort while offline -> reconnect receives cancel_tool
        const instanceA = 'node-instance-cancel-offline-0001';
        const wsA1 = new WebSocket(`ws://127.0.0.1:${port}/vcp-distributed-server/VCP_Key=secret-k2`);
        await once(wsA1, 'open');
        const execA = new Promise(resolve => wsA1.on('message', raw => {
            const msg = JSON.parse(raw);
            if (msg.type === 'execute_tool') resolve(msg.data);
        }));
        wsA1.send(JSON.stringify({
            type: 'register_tools',
            data: {
                serverName: 'node-a',
                nodeInstanceId: instanceA,
                capabilities: { cancelTool: true },
                tools: [{ name: 'ProjectForge', pluginType: 'hybridservice', entryPoint: { script: 's.js' } }]
            }
        }));
        await new Promise(r => setTimeout(r, 20));

        const ctrl = new AbortController();
        const callA = webSocketServer.executeDistributedTool('node-a', 'ProjectForge', {}, 60_000, undefined, undefined, { signal: ctrl.signal });
        const reqA = await execA;

        wsA1.terminate();
        await once(wsA1, 'close');
        await new Promise(r => setTimeout(r, 20));

        ctrl.abort(new Error('abort-while-offline'));
        await assert.rejects(callA, /abort-while-offline/);

        const wsA2 = new WebSocket(`ws://127.0.0.1:${port}/vcp-distributed-server/VCP_Key=secret-k2`);
        const cancelReceived = new Promise(resolve => wsA2.on('message', raw => {
            const msg = JSON.parse(raw);
            if (msg.type === 'cancel_tool') resolve(msg.data.requestId);
        }));
        await once(wsA2, 'open');
        wsA2.send(JSON.stringify({
            type: 'register_tools',
            data: {
                serverName: 'node-a',
                nodeInstanceId: instanceA,
                capabilities: { cancelTool: true },
                inFlightRequestIds: [reqA.requestId],
                tools: [{ name: 'ProjectForge', pluginType: 'hybridservice', entryPoint: { script: 's.js' } }]
            }
        }));
        assert.equal(await cancelReceived, reqA.requestId);
        wsA2.close(1000);

        // Part 2: Grace expiry when node never comes back
        webSocketServer.__testing.configureToolWatchdog({ reconnectGraceMs: 60 });
        const instanceB = 'node-instance-expire-offline-0002';
        const wsB = new WebSocket(`ws://127.0.0.1:${port}/vcp-distributed-server/VCP_Key=secret-k2`);
        await once(wsB, 'open');
        const execB = new Promise(resolve => wsB.on('message', raw => {
            const msg = JSON.parse(raw);
            if (msg.type === 'execute_tool') resolve(msg.data);
        }));
        wsB.send(JSON.stringify({
            type: 'register_tools',
            data: {
                serverName: 'node-b',
                nodeInstanceId: instanceB,
                capabilities: { cancelTool: true },
                tools: [{ name: 'ProjectForge', pluginType: 'hybridservice', entryPoint: { script: 's.js' } }]
            }
        }));
        await new Promise(r => setTimeout(r, 20));
        const callB = webSocketServer.executeDistributedTool('node-b', 'ProjectForge', {}, 60_000);
        await execB;
        wsB.terminate();
        await assert.rejects(callB, /reconnect grace expired/);
        assert.equal(pendingToolRequests.size, 0);
    } finally {
        await webSocketServer.shutdown();
        httpServer.closeAllConnections?.();
        await new Promise(resolve => httpServer.close(resolve));
    }
});

test('10k-node scale: on-demand native ping touches only active servers and VCPLog broadcast skips distributedServers', async () => {
    const { activeToolServers, runToolWatchdogSweep, configureToolWatchdog } = webSocketServer.__testing;
    configureToolWatchdog({ sweepIntervalMs: 20, pingIntervalMs: 10, leaseTimeoutMs: 50 });

    let idlePings = 0;
    let idleSends = 0;
    for (let i = 0; i < 10_000; i++) {
        const id = `dist-scale-${i}`;
        distributedServers.set(id, {
            serverId: id,
            serverName: `worker-${i}`,
            ws: {
                readyState: 1,
                clientType: 'DistributedServer',
                ping() { idlePings++; },
                send() { idleSends++; }
            },
            capabilities: { cancelTool: true },
            pendingRequestIds: new Set(),
            lastHeardAt: Date.now() - 100_000,
            activeSince: 0,
            lastPingAt: 0
        });
    }

    // 1. VCPLog broadcast must never copy or touch any of the 10,000 DistributedServer entries
    const t0 = performance.now();
    webSocketServer.broadcast({ type: 'tool_log', data: 'ok' }, 'VCPLog');
    const broadcastElapsed = performance.now() - t0;
    assert.equal(idleSends, 0);
    assert.ok(broadcastElapsed < 50, `VCPLog broadcast over 10k nodes took ${broadcastElapsed}ms`);

    // 2. Active-only native ping: dispatch on 1 active server; 10,000 idle servers receive 0 pings
    let activePings = 0;
    let activeTerminated = false;
    const activeEntry = {
        serverId: 'dist-active-1',
        serverName: 'active-worker',
        ws: {
            readyState: 1,
            clientType: 'DistributedServer',
            ping() { activePings++; },
            terminate() { activeTerminated = true; this.readyState = 3; },
            send() {}
        },
        capabilities: { cancelTool: true },
        pendingRequestIds: new Set(),
        lastHeardAt: Date.now() - 30,
        activeSince: Date.now() - 30,
        lastPingAt: 0
    };
    distributedServers.set('dist-active-1', activeEntry);

    const exec = webSocketServer.executeDistributedTool('dist-active-1', 'demo-tool', {}, 60_000);
    assert.equal(activeToolServers.size, 1);
    activeEntry.activeSince = Date.now() - 25;
    activeEntry.lastHeardAt = Date.now() - 25;

    runToolWatchdogSweep();
    assert.equal(idlePings, 0, 'idle 10k nodes must receive zero pings');
    assert.equal(activePings, 1, 'active node receives native 2-byte ws.ping');
    assert.equal(activeTerminated, false);

    // Simulate dead half-open active socket exceeding leaseTimeoutMs after ping
    activeEntry.activeSince = Date.now() - 100;
    activeEntry.lastHeardAt = Date.now() - 100;
    activeEntry.lastPingAt = Date.now() - 60;
    runToolWatchdogSweep();

    assert.equal(activeTerminated, true);
    await assert.rejects(exec, /stopped responding/);
    assert.equal(pendingToolRequests.size, 0);
});