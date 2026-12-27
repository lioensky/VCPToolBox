'use strict';

const http = require('node:http');
const { spawn } = require('node:child_process');
const {
    randomBytes, createHash, timingSafeEqual
} = require('node:crypto');

const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
const RESOURCE = 'https://api.openai.com/v1';
const APP_NAME = 'VCPToolBox';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const CALLBACK_PATH = '/auth/callback';
const HOST_ID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function failure(code) {
    return Object.assign(new Error(code), { code });
}

function randomValue() {
    return randomBytes(32).toString('base64url');
}

function equalState(received, expected) {
    if (typeof received !== 'string' || received.length !== expected.length) {
        return false;
    }
    const a = Buffer.from(received, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
}

function validClientId(value) {
    return typeof value === 'string' &&
        /^[A-Za-z0-9._-]{1,256}$/.test(value) &&
        value !== 'dynamic_agent_client';
}

function reply(res, status, message) {
    res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'",
        'X-Content-Type-Options': 'nosniff',
        Connection: 'close'
    });
    res.end(message);
}

function openSystemBrowser(targetUrl) {
    return new Promise((resolve, reject) => {
        let cmd;
        let args;
        if (process.platform === 'win32') {
            cmd = 'rundll32';
            args = ['url.dll,FileProtocolHandler', targetUrl];
        } else if (process.platform === 'darwin') {
            cmd = 'open';
            args = [targetUrl];
        } else {
            cmd = 'xdg-open';
            args = [targetUrl];
        }
        const child = spawn(cmd, args, {
            detached: true,
            stdio: 'ignore',
            shell: false,
            windowsHide: true
        });
        child.once('error', reject);
        child.once('spawn', () => {
            child.unref();
            resolve(child);
        });
    });
}

async function authorizeInBrowser({
    hostId, clientId = null, requestConsent = false, sendHostId = false, signal,
    openBrowser = openSystemBrowser,
    authorizeUrl = AUTHORIZE_URL
} = {}) {
    if (typeof hostId !== 'string' || !HOST_ID.test(hostId) ||
        (clientId !== null && !validClientId(clientId)) ||
        typeof requestConsent !== 'boolean' ||
        typeof openBrowser !== 'function' ||
        !(signal instanceof AbortSignal)) {
        throw failure('PLAN_LOGIN_CONFIGURATION');
    }
    signal.throwIfAborted();

    const state = randomValue();
    const nonce = randomValue();
    const verifier = randomValue();
    const challenge = createHash('sha256')
        .update(verifier, 'ascii').digest('base64url');

    const lifetime = AbortSignal.any([
        signal, AbortSignal.timeout(10 * 60 * 1000)
    ]);
    const result = Promise.withResolvers();
    let settled = false;
    let expectedHost;
    let redirectUri;

    function complete(error, value) {
        if (settled) return;
        settled = true;
        if (error) result.reject(error);
        else result.resolve(value);
    }

    function cancelled() {
        complete(failure(signal.aborted
            ? 'PLAN_LOGIN_CANCELLED' : 'PLAN_LOGIN_TIMEOUT'));
    }

    const server = http.createServer({
        maxHeaderSize: 16384,
        requestTimeout: 10000,
        headersTimeout: 10000,
        keepAliveTimeout: 1000
    }, (req, res) => {
        try {
            if (settled || lifetime.aborted) {
                reply(res, 410, 'Sign-in attempt has ended.');
                return;
            }
            if (req.method !== 'GET' ||
                req.headers.host !== expectedHost ||
                req.socket.remoteAddress !== '127.0.0.1' ||
                typeof req.url !== 'string' ||
                req.url.length > 16384 ||
                !req.url.startsWith(CALLBACK_PATH + '?')) {
                reply(res, 400, 'Invalid sign-in callback.');
                return;
            }

            const url = new URL(req.url, redirectUri);
            const params = url.searchParams;
            if (url.origin !== 'http://' + expectedHost ||
                url.pathname !== CALLBACK_PATH || url.hash ||
                params.getAll('state').length !== 1 ||
                !equalState(params.get('state'), state)) {
                reply(res, 400, 'Invalid sign-in callback.');
                return;
            }

            if (params.has('error')) {
                const declined = params.get('error') === 'access_denied';
                reply(res, 400, 'Sign-in was not completed. Return to VCPToolBox.');
                complete(failure(declined
                    ? 'PLAN_LOGIN_DECLINED' : 'PLAN_LOGIN_REJECTED'));
                return;
            }

            const code = params.get('code');
            const issued = params.get('client_id');
            if (params.getAll('code').length !== 1 ||
                params.getAll('client_id').length > 1 ||
                !code || code.length > 8192 ||
                /[\s\p{Cc}]/u.test(code) ||
                (clientId === null && !validClientId(issued)) ||
                (clientId !== null && issued !== null && issued !== clientId)) {
                reply(res, 400, 'Incomplete sign-in. Return to VCPToolBox.');
                complete(failure('PLAN_LOGIN_INVALID_CALLBACK'));
                return;
            }

            reply(res, 200, 'Authorization received. You may close this tab and return to VCPToolBox.');
            complete(null, Object.freeze({
                clientId: clientId ?? issued,
                code,
                verifier,
                nonce,
                redirectUri
            }));
        } catch {
            if (!res.headersSent) reply(res, 400, 'Invalid sign-in callback.');
            else res.destroy();
        }
    });

    server.maxConnections = 8;
    server.on('error', () => complete(failure('PLAN_LOGIN_LISTENER_FAILED')));
    server.on('clientError', (_error, socket) => socket.destroy());
    lifetime.addEventListener('abort', cancelled, { once: true });

    try {
        if (lifetime.aborted) cancelled();
        if (!settled) {
            server.listen({
                host: '127.0.0.1', port: 0, exclusive: true, signal: lifetime
            }, async () => {
                try {
                    if (settled || lifetime.aborted) return;
                    const address = server.address();
                    if (!address || typeof address === 'string' ||
                        address.address !== '127.0.0.1') {
                        throw failure('PLAN_LOGIN_LISTENER_FAILED');
                    }

                    expectedHost = '127.0.0.1:' + address.port;
                    redirectUri = 'http://' + expectedHost + CALLBACK_PATH;
                    const url = new URL(authorizeUrl);
                    url.search = new URLSearchParams({
                        client_id: clientId ?? 'dynamic_agent_client',
                        response_type: 'code',
                        redirect_uri: redirectUri,
                        scope: SCOPES,
                        resource: RESOURCE,
                        state,
                        nonce,
                        code_challenge_method: 'S256',
                        code_challenge: challenge
                    }).toString();

                    if (sendHostId === true) {
                        url.searchParams.set('ext_agent_host_id', hostId);
                    }
                    if (clientId === null) {
                        url.searchParams.set('agent_name_hint', APP_NAME);
                    } else if (requestConsent) {
                        url.searchParams.set('prompt', 'consent');
                    }

                    if (settled || lifetime.aborted) return;
                    await openBrowser(url.href);
                } catch {
                    complete(failure('PLAN_LOGIN_BROWSER_FAILED'));
                }
            });
        }
        return await result.promise;
    } finally {
        lifetime.removeEventListener('abort', cancelled);
        if (server.listening) server.close();
        server.closeIdleConnections?.();
        const cleanup = setTimeout(() => server.closeAllConnections?.(), 1000);
        cleanup.unref?.();
    }
}

module.exports = Object.freeze({
    authorizeInBrowser, openSystemBrowser, validClientId, RESOURCE
});
