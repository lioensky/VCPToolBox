'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const oauth = require('./planOAuth');
const { getModelCatalog } = require('./planHttp');
const { streamPlanText } = require('./planInference');

const USAGE_URL = 'https://chatgpt.com/settings/usage';

function failure(code) {
    return Object.assign(new Error(code), { code });
}

function maskEmail(email) {
    if (!email || typeof email !== 'string') return null;
    const at = email.lastIndexOf('@');
    if (at < 1 || at === email.length - 1) return null;
    const first = Array.from(email.slice(0, at))[0];
    return first + '***@' + email.slice(at + 1);
}

function selected(state) {
    return state.profiles.find(profile => profile.id === state.activeId) ?? null;
}

function viewOf(state) {
    const active = selected(state);
    const profiles = state.profiles.map((profile, index) => Object.freeze({
        id: profile.id,
        label: `ChatGPT ${index + 1}`,
        email: maskEmail(profile.email),
        active: active?.id === profile.id,
        signedIn: profile.session !== null
    }));
    return Object.freeze({
        profiles: Object.freeze(profiles),
        activeId: active?.id ?? null,
        signedIn: Boolean(active?.session),
        planEnabled: oauth.planAllowed(active?.session),
        welcomePending: Boolean(active?.session && oauth.planAllowed(active.session) &&
            active.planWelcomeAcknowledged !== true)
    });
}

// Only this owner and its private store see credential records.
// An active connection is replaced on account changes, not on normal renewal.
function createPlanAccounts({ store, onChange = () => {} } = {}) {
    if (typeof store?.transaction !== 'function' ||
        typeof store?.close !== 'function' || typeof onChange !== 'function') {
        throw failure('PLAN_ACCOUNT_CONFIGURATION');
    }

    let closed = false;
    let initialized = false;
    let generation = 0;
    let active = null;
    let publishedActivation = null;
    let busy = null;
    let loginController = null;
    let shutdownPromise = null;
    let paused = false;
    let lastError = null;
    let view = Object.freeze({
        profiles: Object.freeze([]), activeId: null,
        signedIn: false, planEnabled: false
    });

    function status() {
        return Object.freeze({
            phase: closed ? 'closed' : lastError === 'PLAN_ACCOUNT_CHANGED' ? 'account-changed' :
                !initialized ? 'initializing' :
                loginController ? 'signing-in' :
                paused ? 'usage-paused' :
                active && view.planEnabled ? 'connected' :
                view.signedIn ? 'plan-disabled' :
                lastError === 'PLAN_REAUTH_REQUIRED' ? 'reauth-required' : 'disconnected',
            generation,
            ready: Boolean(!closed && initialized && active &&
                view.planEnabled && !paused && !active.controller.signal.aborted),
            accounts: view.profiles,
            activeId: view.activeId,
            signedIn: view.signedIn,
            planEnabled: view.planEnabled,
            welcomePending: !closed && initialized && view.welcomePending === true,
            usageUrl: USAGE_URL,
            lastError
        });
    }

    function notify() {
        try {
            const pending = onChange(status());
            if (pending && typeof pending.then === 'function') {
                Promise.resolve(pending).catch(() => {});
            }
        } catch { /* A UI callback must not own the account lifecycle. */ }
    }

    function retire() {
        const previous = active;
        active = null;
        paused = false;
        generation++;
        previous?.controller.abort();
    }

    function publish(snapshot) {
        if (closed) return;
        retire();
        view = snapshot.view;
        publishedActivation = snapshot.activationId;
        lastError = null;
        if (snapshot.activationId && view.signedIn && view.planEnabled) {
            active = {
                profileId: view.activeId,
                activationId: snapshot.activationId,
                controller: new AbortController()
            };
        }
        initialized = true;
        notify();
    }

    function snapshotOf(state) {
        return Object.freeze({
            view: viewOf(state),
            activationId: selected(state)?.session?.activationId ?? null
        });
    }

    function exclusive(work) {
        if (closed) return Promise.reject(failure('PLAN_ACCOUNT_CLOSED'));
        if (busy) return Promise.reject(failure('PLAN_ACCOUNT_BUSY'));
        const promise = Promise.resolve().then(async () => {
            if (closed) throw failure('PLAN_ACCOUNT_CLOSED');
            return work();
        });
        busy = promise;
        return promise.finally(() => {
            if (busy === promise) busy = null;
        });
    }

    function initialize() {
        return exclusive(async () => {
            if (initialized) return status();
            const snapshot = await store.transaction(snapshotOf);
            if (closed) throw failure('PLAN_ACCOUNT_CLOSED');
            publish(snapshot);
            return status();
        });
    }

    // An explicit administrator action opens the browser. No database write
    // lock is held while the user reviews the sign-in and consent screen.
    function connect({ profileId = null, requestConsent = false } = {}) {
        return exclusive(async () => {
            if (!initialized || typeof requestConsent !== 'boolean' ||
                (profileId !== null && typeof profileId !== 'string')) {
                throw failure('PLAN_LOGIN_CONFIGURATION');
            }
            const controller = new AbortController();
            loginController = controller;
            const signal = controller.signal;
            try {
                const start = await store.transaction(state => {
                    const previous = selected(state);
                    if (previous && previous.id !== profileId) {
                        throw failure('PLAN_DISCONNECT_BEFORE_SWITCH');
                    }
                    const registration = profileId === null ? null :
                        state.profiles.find(profile => profile.id === profileId);
                    if (profileId !== null && !registration) {
                        throw failure('PLAN_INVALID_REGISTRATION');
                    }
                    if (!registration && state.profiles.length >= 32) {
                        throw failure('PLAN_REGISTRATION_LIMIT');
                    }
                    return {
                        hostId: state.hostId,
                        activeId: state.activeId,
                        previousActivation: previous?.session?.activationId ?? null,
                        registration: registration ? {
                            clientId: registration.clientId,
                            subject: registration.subject
                        } : null
                    };
                }, signal);

                signal.throwIfAborted();
                const grant = await oauth.signIn({
                    hostId: start.hostId,
                    registration: start.registration,
                    requestConsent,
                    signal
                });
                signal.throwIfAborted();

                const snapshot = await store.transaction(state => {
                    signal.throwIfAborted();
                    if (state.hostId !== start.hostId ||
                        state.activeId !== start.activeId ||
                        (selected(state)?.session?.activationId ?? null) !== start.previousActivation) {
                        throw failure('PLAN_ACCOUNT_CHANGED');
                    }
                    let profile = state.profiles.find(item =>
                        item.clientId === grant.clientId
                    );
                    if (profile && profile.subject !== grant.subject) {
                        throw failure('PLAN_IDENTITY_UNCONFIRMED');
                    }
                    if (profileId !== null && profile?.id !== profileId) {
                        throw failure('PLAN_IDENTITY_UNCONFIRMED');
                    }
                    if (!profile) {
                        profile = {
                            id: randomUUID(), clientId: grant.clientId,
                            subject: grant.subject, email: grant.email, session: null
                        };
                        state.profiles.push(profile);
                    }
                    profile.email = grant.email ?? profile.email;
                    profile.session = { ...grant, activationId: randomUUID() };
                    state.activeId = profile.id;
                    return snapshotOf(state);
                }, signal);

                if (closed) throw failure('PLAN_ACCOUNT_CLOSED');
                if (loginController === controller) loginController = null;
                publish(snapshot);
                return status();
            } finally {
                if (loginController === controller) loginController = null;
                notify();
            }
        });
    }

    function cancelSignIn() {
        if (!loginController || loginController.signal.aborted) return false;
        loginController.abort();
        return true;
    }

    function current(record) {
        return !closed && initialized && active === record &&
            !record.controller.signal.aborted && !paused;
    }

    // The selected profile and its activation are checked again under the
    // database lock. A session replacement can never be silently adopted by
    // an existing request or its continuation.
    async function acquire(record, signal) {
        signal.throwIfAborted();
        if (!current(record)) throw failure('PLAN_SESSION_UNAVAILABLE');
        const result = await store.transaction(async state => {
            if (!current(record)) throw failure('PLAN_SESSION_UNAVAILABLE');
            const profile = selected(state);
            if (!profile || profile.id !== record.profileId ||
                profile.session?.activationId !== record.activationId) {
                return { replaced: true };
            }

            let session = profile.session;
            if (!oauth.planAllowed(session)) {
                return { changed: true, snapshot: snapshotOf(state) };
            }

            const now = Date.now();
            // Respect the server-provided earliest time when its representation
            // is known. Do not infer an undocumented time from a string.
            const earliest = session.earliestRefreshAt;
            const refreshAt = Number.isSafeInteger(earliest) && earliest >= 0 &&
                earliest < 100000000000 ? earliest * 1000 : null;
            const due = session.expiresAt - now <= 60000;
            const permitted = earliest == null ||
                (refreshAt !== null && now >= refreshAt);
            if (due && !permitted && now >= session.expiresAt) {
                throw failure('PLAN_REFRESH_TIME_UNCONFIRMED');
            }
            if (due && permitted) {
                try {
                    // Once renewal begins it owns its bounded lifetime. A
                    // cancelled chat must not discard a successful rotation.
                    const renewed = await oauth.refreshSession(
                        session, AbortSignal.timeout(65000)
                    );
                    session = { ...renewed, activationId: record.activationId };
                    profile.session = session;
                    profile.email = session.email ?? profile.email;
                } catch (error) {
                    if (error?.code === 'PLAN_REFRESH_TERMINATED' ||
                        error?.code === 'PLAN_REFRESH_REPLACEMENT_INVALID') {
                        profile.session = null;
                        state.activeId = null;
                        return { terminated: true, snapshot: snapshotOf(state) };
                    }
                    throw error;
                }
            }
            if (!oauth.planAllowed(session)) {
                return { changed: true, snapshot: snapshotOf(state) };
            }
            return { accessToken: session.accessToken };
        }, signal);

        if (result.replaced) {
            if (active === record && !closed) {
                retire();
                initialized = false;
                lastError = 'PLAN_ACCOUNT_CHANGED';
                notify();
            }
            throw failure('PLAN_ACCOUNT_CHANGED');
        }
        if (result.changed || result.terminated) {
            if (active === record && !closed) {
                publish(result.snapshot);
                if (result.terminated) {
                    lastError = 'PLAN_REAUTH_REQUIRED';
                    notify();
                }
            }
            throw failure(result.terminated ? 'PLAN_REAUTH_REQUIRED' :
                'PLAN_SESSION_UNAVAILABLE');
        }
        signal.throwIfAborted();
        if (!current(record)) throw failure('PLAN_SESSION_UNAVAILABLE');
        return result.accessToken;
    }

    function observeFailure(record, error) {
        if (active !== record || closed) return;
        if (error?.code === 'PLAN_USAGE_LIMIT') {
            paused = true;
            lastError = 'PLAN_USAGE_LIMIT';
            notify();
        } else if (error?.code === 'PLAN_REAUTH_REQUIRED') {
            lastError = 'PLAN_REAUTH_REQUIRED';
            notify();
        }
    }

    function connection() {
        const record = active;
        if (!record || !current(record)) return null;
        const lifetime = record.controller.signal;
        return Object.freeze({
            signal: lifetime,
            isReady: () => current(record),
            async getCatalog(signal) {
                const combined = AbortSignal.any([lifetime, signal]);
                try {
                    const token = await acquire(record, combined);
                    combined.throwIfAborted();
                    return await getModelCatalog(token, combined);
                } catch (error) {
                    observeFailure(record, error);
                    throw error;
                }
            },
            async *openText(request, signal, options) {
                const combined = AbortSignal.any([lifetime, signal]);
                try {
                    const token = await acquire(record, combined);
                    combined.throwIfAborted();
                    for await (const event of streamPlanText(token, request, combined, options)) {
                        combined.throwIfAborted();
                        yield event;
                    }
                } catch (error) {
                    observeFailure(record, error);
                    throw error;
                }
            }
        });
    }

    async function revoke(session) {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                await oauth.revokeSession(session, AbortSignal.timeout(25000));
                return true;
            } catch (error) {
                const temporary = [
                    'PLAN_REVOCATION_TEMPORARY',
                    'PLAN_OAUTH_NETWORK',
                    'PLAN_OAUTH_TIMEOUT'
                ].includes(error?.code);
                if (!temporary || attempt === 2) return false;
                await delay(500 * (2 ** attempt));
            }
        }
        return false;
    }

    function disconnect() {
        return exclusive(async () => {
            if (!initialized) throw failure('PLAN_ACCOUNT_NOT_READY');
            retire();
            notify();

            const result = await store.transaction(async state => {
                const profile = selected(state);
                if (state.activeId !== view.activeId ||
                    (profile?.session?.activationId ?? null) !== publishedActivation) {
                    throw failure('PLAN_ACCOUNT_CHANGED');
                }
                const confirmed = profile?.session
                    ? await revoke(profile.session) : true;
                if (profile) profile.session = null;
                state.activeId = null;
                return {
                    confirmed,
                    snapshot: snapshotOf(state)
                };
            });

            publish(result.snapshot);
            return Object.freeze({
                ...status(),
                remoteRevocationConfirmed: result.confirmed
            });
        });
    }

    function acknowledgePlanUse({ profileId } = {}) {
        return exclusive(async () => {
            const activation = publishedActivation;
            if (!initialized || !activation || typeof profileId !== 'string' ||
                profileId !== view.activeId || !view.planEnabled) {
                throw failure('PLAN_ACCOUNT_CHANGED');
            }
            const updated = await store.transaction(state => {
                const profile = selected(state);
                if (!profile || profile.id !== profileId ||
                    profile.session?.activationId !== activation ||
                    !oauth.planAllowed(profile.session)) throw failure('PLAN_ACCOUNT_CHANGED');
                profile.planWelcomeAcknowledged = true;
                return viewOf(state);
            });
            if (closed || activation !== publishedActivation || profileId !== view.activeId) {
                throw failure('PLAN_ACCOUNT_CHANGED');
            }
            view = updated;
            return status();
        });
    }

    function resumeAfterUsageReview() {
        if (closed || !active || !paused) return false;
        paused = false;
        lastError = null;
        notify();
        return true;
    }

    function close() {
        if (shutdownPromise) return shutdownPromise;
        closed = true;
        cancelSignIn();
        retire();
        shutdownPromise = Promise.resolve(busy).catch(() => {})
            .then(() => store.close());
        notify();
        return shutdownPromise;
    }

    return Object.freeze({
        initialize, status, connect, cancelSignIn, disconnect,
        acknowledgePlanUse, resumeAfterUsageReview, connection, close
    });
}

module.exports = Object.freeze({ createPlanAccounts });