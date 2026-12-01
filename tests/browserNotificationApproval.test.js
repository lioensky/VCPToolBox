'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const WebSocket = require('ws');
const server = require('../WebSocketServer');
const { BROWSER_NOTIFICATION_PATH, issueBrowserNotificationTicket } = require('../modules/browserNotificationTicket');

const wait = (emitter, event) => once(emitter, event, { signal: AbortSignal.timeout(2000) });

test('an administrator ticket permits approval replies and no other upstream messages', async t => {
    const httpServer = http.createServer();
    const clients = [];
    const replies = new EventEmitter();
    const key = 'fixture-notification-ticket-key';

    t.after(async () => {
        for (const client of clients) {
            client.on('error', () => {});
            client.terminate();
        }
        await server.shutdown();
        if (httpServer.listening) await new Promise(resolve => httpServer.close(resolve));
    });

    server.setPluginManager({
        handleApprovalResponse(...args) {
            replies.emit('response', ...args);
            return true;
        }
    });
    server.initialize(httpServer, { vcpKey: key, heartbeatEnabled: false });
    httpServer.listen(0, '127.0.0.1');
    await wait(httpServer, 'listening');

    const connect = async () => {
        const ticket = issueBrowserNotificationTicket(key);
        const client = new WebSocket(`ws://127.0.0.1:${httpServer.address().port}${BROWSER_NOTIFICATION_PATH}?ticket=${ticket}`);
        clients.push(client);
        const [ack] = await wait(client, 'message');
        assert.equal(JSON.parse(ack.toString()).type, 'connection_ack');
        return client;
    };

    const client = await connect();
    for (const approved of [true, false]) {
        const response = wait(replies, 'response');
        client.send(JSON.stringify({
            type: 'tool_approval_response',
            data: { requestId: `fixture-${approved}`, approved, reason: '审核说明' }
        }));
        assert.deepEqual(await response, [`fixture-${approved}`, approved, '审核说明']);
        assert.equal(client.readyState, WebSocket.OPEN);
    }

    const rejected = [];
    replies.on('response', (...args) => rejected.push(args));
    const forbidden = [
        [client, JSON.stringify({ type: 'heartbeat' })],
        [await connect(), '{invalid-json'],
        [await connect(), JSON.stringify({ type: 'tool_approval_response', data: {
            requestId: 'malformed', approved: 'false'
        } })]
    ];
    for (const [socket, frame] of forbidden) {
        const closed = wait(socket, 'close');
        socket.send(frame);
        const [code] = await closed;
        assert.equal(code, 1008);
    }
    assert.deepEqual(rejected, []);
});