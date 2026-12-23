'use strict';

// Schedule an existing follow-up runner. No ledger or network access here.
// Committed ledger events remain authoritative; timers are recovery hints.
const IDLE_STEPS_MS = Object.freeze([30000, 60000, 120000, 240000, 300000]);
const ERROR_STEPS_MS = Object.freeze([30000, 60000, 120000, 300000]);
const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;

function nextCloseDelay(nowMs) {
    const local = new Date(nowMs + CHINA_OFFSET_MS);
    const close = new Date(local.getTime());
    close.setUTCHours(15, 0, 0, 0);
    if (close.getTime() <= local.getTime()) {
        close.setUTCDate(close.getUTCDate() + 1);
    }
    while (close.getUTCDay() === 0 || close.getUTCDay() === 6) {
        close.setUTCDate(close.getUTCDate() + 1);
    }
    // This is only a wake-up hint. The runner verifies the trading calendar.
    return close.getTime() - local.getTime();
}

function createFollowupScheduler({
    drain,
    stopRunner = () => {},
    now = Date.now,
    schedule = setTimeout,
    cancel = clearTimeout,
    onError = () => {},
} = {}) {
    if ([drain, stopRunner, now, schedule, cancel, onError]
        .some(fn => typeof fn !== 'function')) {
        throw new TypeError('Invalid follow-up scheduler dependencies.');
    }

    let started = false;
    let stopped = false;
    let running = false;
    let requested = false;
    let timer = null;
    let timerGeneration = 0;
    let idleStep = 0;
    let errorStep = 0;

    function clearTimer() {
        timerGeneration += 1;
        if (timer !== null) cancel(timer);
        timer = null;
    }

    function arm(delay) {
        if (stopped || !started) return;
        clearTimer();
        const generation = timerGeneration;
        const actual = Math.max(0, Math.min(delay, nextCloseDelay(now())));
        timer = schedule(() => {
            if (stopped || generation !== timerGeneration) return;
            timer = null;
            void run();
        }, actual);
        timer?.unref?.();
    }

    function errorDelay() {
        idleStep = 0;
        const delay = ERROR_STEPS_MS[errorStep];
        errorStep = Math.min(errorStep + 1, ERROR_STEPS_MS.length - 1);
        return delay;
    }

    function chooseDelay(reply) {
        if (!reply || reply.status !== 'ok' || !Array.isArray(reply.results)) {
            return errorDelay();
        }
        const failed = reply.results.some(row =>
            !row || !['completed', 'evidence_ready', 'needs_review',
                'not_applicable'].includes(row.status));
        if (failed || (reply.closing_seed &&
            !['ok', 'not_applicable'].includes(reply.closing_seed.status))) {
            return errorDelay();
        }
        errorStep = 0;
        if (reply.has_more && reply.results.length) {
            idleStep = 0;
            return 1000;
        }
        if (reply.results.length) {
            idleStep = 0;
            return 30000;
        }
        const delay = IDLE_STEPS_MS[idleStep];
        idleStep = Math.min(idleStep + 1, IDLE_STEPS_MS.length - 1);
        return delay;
    }

    async function run() {
        if (stopped || !started) return;
        if (running) {
            requested = true;
            return;
        }
        running = true;
        requested = false;
        const startedAt = now();
        const closeAt = startedAt + nextCloseDelay(startedAt);
        let delay = 30000;
        try {
            const reply = await drain();
            delay = chooseDelay(reply);
        } catch (err) {
            delay = errorDelay();
            try { onError(err); } catch { /* diagnostics cannot stop scheduling */ }
        } finally {
            running = false;
            if (!stopped) {
                const crossedClose = now() >= closeAt;
                if (requested || crossedClose) {
                    idleStep = 0;
                    errorStep = 0;
                    arm(0);
                } else {
                    arm(delay);
                }
            }
        }
    }

    function start() {
        if (started || stopped) return;
        started = true;
        arm(0);
    }

    function kick() {
        if (stopped) return;
        if (!started) {
            start();
            return;
        }
        idleStep = 0;
        errorStep = 0;
        if (running) {
            requested = true;
            return;
        }
        arm(0);
    }

    function stop() {
        if (stopped) return;
        stopped = true;
        requested = false;
        clearTimer();
        stopRunner();
    }

    return { start, kick, stop };
}

module.exports = { createFollowupScheduler, nextCloseDelay };