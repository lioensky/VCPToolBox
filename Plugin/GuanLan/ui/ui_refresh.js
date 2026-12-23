'use strict';

(function expose(root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.GuanLanRefresh = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildRefresh() {
    function createRefreshController({
        refresh,
        visible,
        now = Date.now,
        schedule = setTimeout,
        cancel = clearTimeout,
        intervalMs = 30000,
        onError = () => {},
    } = {}) {
        if ([refresh, visible, now, schedule, cancel, onError]
            .some(fn => typeof fn !== 'function')
            || !Number.isSafeInteger(intervalMs) || intervalMs < 1000) {
            throw new TypeError('Invalid refresh controller dependencies.');
        }
        let enabled = false;
        let stopped = false;
        let running = false;
        let pendingManual = false;
        let timer = null;
        let generation = 0;
        let lastComplete = null;

        function clearTimer() {
            generation++;
            if (timer !== null) cancel(timer);
            timer = null;
        }

        function remaining() {
            if (lastComplete === null) return intervalMs;
            const age = now() - lastComplete;
            return age < 0 ? 0 : Math.max(0, intervalMs - age);
        }

        function arm(delay = remaining()) {
            clearTimer();
            if (stopped || running || !enabled || !visible()) return;
            const stamp = generation;
            timer = schedule(() => {
                if (stopped || generation !== stamp) return;
                timer = null;
                void invoke(false);
            }, delay);
        }

        async function invoke(forceRefresh) {
            if (stopped || !visible() || (!enabled && !forceRefresh)) return;
            if (running) {
                if (forceRefresh) pendingManual = true;
                return;
            }
            clearTimer();
            running = true;
            try {
                await refresh(forceRefresh);
            } catch (err) {
                try { onError(err); } catch { /* preserve later refreshes */ }
            } finally {
                lastComplete = now();
                running = false;
                if (!stopped && visible() && pendingManual) {
                    pendingManual = false;
                    void invoke(true);
                } else {
                    pendingManual = false;
                    arm(intervalMs);
                }
            }
        }

        function setEnabled(value) {
            if (stopped) return;
            enabled = Boolean(value);
            if (!enabled) {
                clearTimer();
                return;
            }
            arm();
        }

        function visibilityChanged() {
            if (stopped) return;
            if (!visible()) {
                pendingManual = false;
                clearTimer();
                return;
            }
            if (enabled && !running) {
                arm(lastComplete === null ? 0 : remaining());
            }
        }

        function markLoaded() {
            if (stopped || running) return;
            lastComplete = now();
            arm(intervalMs);
        }

        function stop() {
            stopped = true;
            enabled = false;
            pendingManual = false;
            clearTimer();
        }

        return {
            setEnabled,
            visibilityChanged,
            markLoaded,
            manual: () => invoke(true),
            stop,
        };
    }

    return { createRefreshController };
});