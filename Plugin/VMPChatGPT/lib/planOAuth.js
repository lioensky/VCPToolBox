'use strict';

const crypto = require('node:crypto');
const {
    authorizeInBrowser, validClientId, RESOURCE
} = require('./planLogin');
const { vmpFetch } = require('./planProxy');

const ISSUER = 'https://auth.openai.com';
const DISCOVERY = ISSUER + '/.well-known/openid-configuration';
const TOKEN_URL = ISSUER + '/api/accounts/oauth/token';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const MAX_BYTES = 512 * 1024;
const OIDC_CACHE_TTL_MS = 30 * 60 * 1000;
const oidcCache = new Map();
const jwksCache = new Map();

const TERMINAL_REFRESH = new Set([
    'invalid_grant',
    'invalid_refresh_token',
    'token_expired',
    'refresh_token_expired',
    'refresh_token_invalidated',
    'refresh_token_reused'
]);

class PlanOAuthError extends Error {
    constructor(code, status = null) {
        super(code);
        this.name = 'PlanOAuthError';
        this.code = code;
        this.status = status;
    }
}

function fail(code, status) {
    throw new PlanOAuthError(code, status);
}

function validToken(value) {
    return typeof value === 'string' && value.length > 0 &&
        value.length <= 65536 && !/[\s\p{Cc}]/u.test(value);
}

function checkedEndpoint(value, expectedIssuer = ISSUER) {
    if (typeof value !== 'string') fail('PLAN_OIDC_CONFIGURATION');
    let url;
    try {
        url = new URL(value);
    } catch {
        fail('PLAN_OIDC_CONFIGURATION');
    }
    const expectedOrigin = new URL(expectedIssuer).origin;
    if (url.origin !== expectedOrigin || url.username || url.password ||
        url.hash || url.search || url.pathname === '/') {
        fail('PLAN_OIDC_CONFIGURATION');
    }
    return url.href;
}

// Zero-dependency RS256 / ES256 JWT verification using Node.js native crypto.
function verifyJwtWithJwks(idToken, jwks, { issuer, audience, clockTolerance = 5 }) {
    const parts = idToken.split('.');
    if (parts.length !== 3) fail('PLAN_IDENTITY_UNCONFIRMED');
    const [encodedHeader, encodedPayload, encodedSig] = parts;

    let header;
    let payload;
    try {
        header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
        payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    } catch {
        fail('PLAN_IDENTITY_UNCONFIRMED');
    }

    const alg = header?.alg;
    if (alg !== 'RS256' && alg !== 'ES256') fail('PLAN_IDENTITY_UNCONFIRMED');
    const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii');
    const signature = Buffer.from(encodedSig, 'base64url');

    const candidates = jwks.filter(key => {
        if (!key || typeof key !== 'object') return false;
        if (header.kid && key.kid && key.kid !== header.kid) return false;
        if (key.use && key.use !== 'sig') return false;
        if (alg === 'RS256' && key.kty !== 'RSA') return false;
        if (alg === 'ES256' && key.kty !== 'EC') return false;
        return true;
    });

    let verified = false;
    for (const jwk of candidates) {
        try {
            const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
            const ok = alg === 'ES256'
                ? crypto.verify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)
                : crypto.verify('sha256', signingInput, publicKey, signature);
            if (ok) {
                verified = true;
                break;
            }
        } catch {
            // Try next candidate JWK.
        }
    }
    if (!verified) fail('PLAN_IDENTITY_UNCONFIRMED');

    const now = Math.floor(Date.now() / 1000);
    if (!payload || typeof payload !== 'object' ||
        payload.iss !== issuer ||
        typeof payload.sub !== 'string' || !payload.sub ||
        typeof payload.exp !== 'number' ||
        typeof payload.iat !== 'number' ||
        now > payload.exp + clockTolerance ||
        (typeof payload.nbf === 'number' && now < payload.nbf - clockTolerance)) {
        fail('PLAN_IDENTITY_UNCONFIRMED');
    }

    const audOk = Array.isArray(payload.aud)
        ? payload.aud.includes(audience)
        : payload.aud === audience;
    if (!audOk) fail('PLAN_IDENTITY_UNCONFIRMED');

    return payload;
}

async function request(url, signal, fields = null, { fetchImpl = vmpFetch, issuer = ISSUER } = {}) {
    if (!(signal instanceof AbortSignal)) fail('PLAN_INVALID_SIGNAL');
    signal.throwIfAborted();
    const deadline = AbortSignal.timeout(20000);
    const active = AbortSignal.any([signal, deadline]);
    try {
        const response = await fetchImpl(checkedEndpoint(url, issuer), {
            method: fields === null ? 'GET' : 'POST',
            headers: {
                Accept: 'application/json',
                'Cache-Control': 'no-store',
                ...(fields === null ? {} : {
                    'Content-Type': 'application/x-www-form-urlencoded'
                })
            },
            ...(fields === null ? {} : { body: new URLSearchParams(fields) }),
            cache: 'no-store',
            redirect: 'error',
            signal: active
        });

        const chunks = [];
        let length = 0;
        if (response.body) {
            for await (const chunk of response.body) {
                length += chunk.byteLength;
                if (length > MAX_BYTES) fail('PLAN_OAUTH_RESPONSE_TOO_LARGE');
                chunks.push(Buffer.from(chunk));
            }
        }
        active.throwIfAborted();
        let data = null;
        if (length > 0) {
            try {
                data = JSON.parse(new TextDecoder('utf-8', { fatal: true })
                    .decode(Buffer.concat(chunks)));
            } catch {
                if (response.ok) fail('PLAN_OAUTH_INVALID_RESPONSE');
            }
        }
        return { status: response.status, data, empty: length === 0 };
    } catch (error) {
        if (signal.aborted) signal.throwIfAborted();
        if (deadline.aborted) fail('PLAN_OAUTH_TIMEOUT');
        if (error instanceof PlanOAuthError) throw error;
        fail('PLAN_OAUTH_NETWORK');
    }
}

async function discovery(signal, { fetchImpl = vmpFetch, issuer = ISSUER } = {}) {
    const canCache = fetchImpl === vmpFetch;
    if (canCache) {
        const cached = oidcCache.get(issuer);
        if (cached && Date.now() - cached.at < OIDC_CACHE_TTL_MS) {
            return cached.value;
        }
    }
    const discoveryUrl = issuer + '/.well-known/openid-configuration';
    const { status, data } = await request(discoveryUrl, signal, null, { fetchImpl, issuer });
    if (status !== 200 || data?.issuer !== issuer) {
        fail('PLAN_OIDC_DISCOVERY_FAILED', status);
    }
    const value = Object.freeze({
        authorization: checkedEndpoint(data.authorization_endpoint, issuer),
        token: checkedEndpoint(data.token_endpoint, issuer),
        jwks: checkedEndpoint(data.jwks_uri, issuer),
        revocation: data.revocation_endpoint
            ? checkedEndpoint(data.revocation_endpoint, issuer) : null
    });
    if (canCache) {
        oidcCache.set(issuer, { value, at: Date.now() });
    }
    return value;
}

async function fetchJwks(jwksUrl, signal, { fetchImpl = vmpFetch, issuer = ISSUER, bypassCache = false } = {}) {
    const canCache = fetchImpl === vmpFetch;
    if (canCache && !bypassCache) {
        const cached = jwksCache.get(jwksUrl);
        if (cached && Date.now() - cached.at < OIDC_CACHE_TTL_MS) {
            return { keys: cached.keys, fromCache: true };
        }
    }
    const keys = await request(jwksUrl, signal, null, { fetchImpl, issuer });
    if (keys.status !== 200 || !Array.isArray(keys.data?.keys) ||
        !keys.data.keys.length || keys.data.keys.length > 64) {
        fail('PLAN_OIDC_KEYS_UNAVAILABLE');
    }
    if (canCache) {
        jwksCache.set(jwksUrl, { keys: keys.data.keys, at: Date.now() });
    }
    return { keys: keys.data.keys, fromCache: false };
}

async function validateIdentity({
    idToken, clientId, nonce = null, expectedSubject = null, signal,
    fetchImpl = vmpFetch, issuer = ISSUER
}) {
    if (!validToken(idToken) || !validClientId(clientId)) {
        fail('PLAN_IDENTITY_UNCONFIRMED');
    }
    try {
        const metadata = await discovery(signal, { fetchImpl, issuer });
        let { keys, fromCache } = await fetchJwks(metadata.jwks, signal, { fetchImpl, issuer });
        signal.throwIfAborted();

        let identity;
        try {
            identity = verifyJwtWithJwks(idToken, keys, {
                issuer,
                audience: clientId,
                clockTolerance: 5
            });
        } catch (verifyError) {
            if (verifyError?.code === 'PLAN_IDENTITY_UNCONFIRMED' && fromCache) {
                ({ keys } = await fetchJwks(metadata.jwks, signal, {
                    fetchImpl, issuer, bypassCache: true
                }));
                signal.throwIfAborted();
                identity = verifyJwtWithJwks(idToken, keys, {
                    issuer,
                    audience: clientId,
                    clockTolerance: 5
                });
            } else {
                throw verifyError;
            }
        }

        if (typeof identity.sub !== 'string' || !identity.sub ||
            identity.sub.length > 512 ||
            (nonce !== null && identity.nonce !== nonce) ||
            (expectedSubject !== null && identity.sub !== expectedSubject) ||
            (identity.azp !== undefined && identity.azp !== clientId) ||
            (Array.isArray(identity.aud) && identity.aud.length > 1 &&
                identity.azp !== clientId)) {
            fail('PLAN_IDENTITY_UNCONFIRMED');
        }

        return Object.freeze({
            subject: identity.sub,
            email: typeof identity.email === 'string' &&
                identity.email.length <= 320 &&
                !/[\p{Cc}]/u.test(identity.email)
                ? identity.email : null
        });
    } catch (error) {
        if (signal.aborted) signal.throwIfAborted();
        if (error instanceof PlanOAuthError) throw error;
        fail('PLAN_IDENTITY_UNCONFIRMED');
    }
}

function readGrant(data, previous = null) {
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        !validToken(data.access_token) ||
        String(data.token_type || '').toLowerCase() !== 'bearer' ||
        !Number.isSafeInteger(data.expires_in) ||
        data.expires_in <= 0 || data.expires_in > 31536000) {
        fail('PLAN_OAUTH_INVALID_RESPONSE');
    }

    // RFC 6749 §6: authorization server may omit or reuse refresh_token on refresh;
    // still adopt a newly rotated refresh_token when one is returned.
    const refreshToken = previous && (data.refresh_token === undefined || data.refresh_token === null)
        ? previous.refreshToken
        : data.refresh_token;
    if (previous && !validToken(refreshToken)) {
        fail('PLAN_REFRESH_REPLACEMENT_INVALID');
    }
    const idToken = data.id_token === undefined
        ? previous?.idToken : data.id_token;
    if (!validToken(refreshToken) || !validToken(idToken)) {
        fail('PLAN_OAUTH_INVALID_RESPONSE');
    }

    const scopes = data.scope === undefined && previous
        ? previous.scopes
        : typeof data.scope === 'string'
            ? data.scope.trim().split(/\s+/).filter(Boolean) : [];

    if (!Array.isArray(scopes) || scopes.length > 64 ||
        scopes.some(value => typeof value !== 'string' || value.length > 160)) {
        fail('PLAN_OAUTH_INVALID_SCOPE');
    }
function parseEarliestRefreshAt(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (Number.isSafeInteger(raw) && raw >= 0) {
        return raw < 100000000000 ? raw * 1000 : raw;
    }
    if (typeof raw === 'string' && raw.length <= 64) {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        if (/^\d+$/.test(trimmed)) {
            const num = Number(trimmed);
            if (Number.isSafeInteger(num) && num >= 0) {
                return num < 100000000000 ? num * 1000 : num;
            }
        }
        const parsed = Date.parse(trimmed);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
        return trimmed;
    }
    return null;
}

    const savedAt = Date.now();
    return Object.freeze({
        accessToken: data.access_token,
        refreshToken,
        idToken,
        scopes: Object.freeze([...new Set(scopes)]),
        savedAt,
        expiresAt: savedAt + data.expires_in * 1000,
        earliestRefreshAt: parseEarliestRefreshAt(data.earliest_refresh_at)
    });
}

function planAllowed(session) {
    return Array.isArray(session?.scopes) &&
        session.scopes.includes(PLAN_SCOPE) &&
        session.scopes.includes('resource.invoke');
}

async function signIn({
    hostId, registration = null, requestConsent = false, sendHostId = false, signal,
    fetchImpl = vmpFetch, openBrowser, issuer = ISSUER,
    authorizeUrl = null, tokenUrl = null
} = {}) {
    if (registration !== null && (
        !validClientId(registration.clientId) ||
        typeof registration.subject !== 'string' || !registration.subject
    )) fail('PLAN_INVALID_REGISTRATION');

    const metadata = (!authorizeUrl || !tokenUrl)
        ? await discovery(signal, { fetchImpl, issuer })
        : null;
    signal.throwIfAborted();

    const attempt = await authorizeInBrowser({
        hostId,
        clientId: registration?.clientId ?? null,
        requestConsent,
        sendHostId,
        signal,
        ...(openBrowser ? { openBrowser } : {}),
        authorizeUrl: authorizeUrl ?? metadata.authorization
    });
    signal.throwIfAborted();

    const resolvedTokenUrl = tokenUrl ?? metadata.token;
    const { status, data } = await request(resolvedTokenUrl, signal, {
        grant_type: 'authorization_code',
        client_id: attempt.clientId,
        code: attempt.code,
        code_verifier: attempt.verifier,
        redirect_uri: attempt.redirectUri,
        resource: RESOURCE
    }, { fetchImpl, issuer });

    if (status !== 200) {
        if (data?.error === 'invalid_grant') {
            fail('PLAN_LOGIN_GRANT_REJECTED', status);
        }
        if (data?.error === 'invalid_client') {
            fail('PLAN_INVALID_CLIENT', status);
        }
        fail('PLAN_LOGIN_EXCHANGE_FAILED', status);
    }

    const grant = readGrant(data);
    const identity = await validateIdentity({
        idToken: grant.idToken, clientId: attempt.clientId,
        nonce: attempt.nonce,
        expectedSubject: registration?.subject ?? null,
        signal, fetchImpl, issuer
    });
    signal.throwIfAborted();
    return Object.freeze({
        clientId: attempt.clientId,
        subject: identity.subject,
        email: identity.email,
        ...grant
    });
}

async function refreshSession(session, signal, {
    fetchImpl = vmpFetch, issuer = ISSUER, tokenUrl = null
} = {}) {
    if (!validClientId(session?.clientId) ||
        !validToken(session.refreshToken) ||
        typeof session.subject !== 'string' || !session.subject) {
        fail('PLAN_SESSION_UNAVAILABLE');
    }
    const resolvedTokenUrl = tokenUrl ?? (await discovery(signal, { fetchImpl, issuer })).token;
    const { status, data } = await request(resolvedTokenUrl, signal, {
        grant_type: 'refresh_token',
        client_id: session.clientId,
        refresh_token: session.refreshToken,
        resource: RESOURCE
    }, { fetchImpl, issuer });

    if (status !== 200) {
        if (TERMINAL_REFRESH.has(data?.error)) {
            fail('PLAN_REFRESH_TERMINATED', status);
        }
        if (data?.error === 'invalid_client') fail('PLAN_INVALID_CLIENT', status);
        if (status >= 500 || status === 429) {
            fail('PLAN_REFRESH_TEMPORARY', status);
        }
        fail('PLAN_REFRESH_REJECTED', status);
    }

    try {
        const grant = readGrant(data, session);
        let email = session.email;
        if (data.id_token !== undefined) {
            const identity = await validateIdentity({
                idToken: grant.idToken, clientId: session.clientId,
                expectedSubject: session.subject, signal, fetchImpl, issuer
            });
            email = identity.email ?? email;
        }
        signal.throwIfAborted();
        return Object.freeze({
            clientId: session.clientId,
            subject: session.subject, email,
            ...grant
        });
    } catch (error) {
        if (signal.aborted) signal.throwIfAborted();
        if (['PLAN_OAUTH_NETWORK', 'PLAN_OAUTH_TIMEOUT',
            'PLAN_OIDC_DISCOVERY_FAILED', 'PLAN_OIDC_KEYS_UNAVAILABLE'].includes(error?.code)) {
            throw error;
        }
        fail('PLAN_REFRESH_REPLACEMENT_INVALID');
    }
}

async function revokeSession(session, signal, { fetchImpl = vmpFetch, issuer = ISSUER } = {}) {
    if (!validClientId(session?.clientId) || !validToken(session.refreshToken)) {
        fail('PLAN_SESSION_UNAVAILABLE');
    }
    const metadata = await discovery(signal, { fetchImpl, issuer });
    if (!metadata.revocation) fail('PLAN_REVOCATION_UNCONFIRMED');
    const result = await request(metadata.revocation, signal, {
        token: session.refreshToken,
        token_type_hint: 'refresh_token',
        client_id: session.clientId
    }, { fetchImpl, issuer });
    if (result.status !== 200) {
        fail(result.status >= 500 ? 'PLAN_REVOCATION_TEMPORARY' :
            'PLAN_REVOCATION_UNCONFIRMED', result.status);
    }
    return true;
}

module.exports = Object.freeze({
    PlanOAuthError, signIn, refreshSession, revokeSession, planAllowed, verifyJwtWithJwks
});
