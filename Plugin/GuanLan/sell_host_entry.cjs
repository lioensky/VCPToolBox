'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHostCommand } = require('./sell_host_command.cjs');
const { createGuanLanRouter, startLocalUiServer } = require('./ui_routes.cjs');
const { readStudioConfig } = require('./studio_store.cjs');

const PYTHON_CONFIG = [
    'TUSHARE_TOKEN', 'BROKER_COMMISSION_STOCK', 'BROKER_COMMISSION_ETF',
    'BROKER_MIN_COMMISSION', 'GUANLAN_AGENT_NAME', 'GUANLAN_MODEL_VERSION',
    'GUANLAN_SELL_PLAN_ENABLED',
    'GUANLAN_EXIT_PLAN_MONITOR_ENABLED', 'GUANLAN_BOOKING_FOLLOWUP_ENABLED',
    'GUANLAN_CATALYST_WAKEUP_ENABLED', 'GUANLAN_CATALYST_CHECK_TIME',
    'GUANLAN_PULSE_ENABLED', 'GUANLAN_PULSE_CALM_SECONDS', 'GUANLAN_PULSE_FAST_SECONDS',
    'GUANLAN_PULSE_BUFFER_PCT', 'GUANLAN_PULSE_FAST_ENTER_PCT', 'GUANLAN_PULSE_HARD_STOP_PUSH_ENABLED',
    'GUANLAN_ROUTINES_ENABLED', 'GUANLAN_WECOM_USER_ID',
];
const RUNTIME_ENV = [
    'SystemRoot', 'WINDIR', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR', 'PATH',
];

let dispatch;

function initialize(config, dependencies) {
    shutdown();
    const override = config.GUANLAN_PYTHON_EXECUTABLE;
    const python = override || execFileSync('python', [
        '-I', '-B', '-c', 'import sys; print(sys.executable)',
    ], {
        cwd: __dirname, encoding: 'utf8', timeout: 5000,
        windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (typeof python !== 'string' || !path.isAbsolute(python)) {
        throw new Error('GuanLan could not resolve an absolute Python executable path.');
    }
    const environment = {};
    for (const name of RUNTIME_ENV) {
        if (typeof process.env[name] === 'string') environment[name] = process.env[name];
    }
    for (const name of PYTHON_CONFIG) {
        if (typeof config[name] === 'string') environment[name] = config[name];
    }
    const studioCfg = readStudioConfig(__dirname, config);
    dispatch = createHostCommand({
        root: __dirname,
        python,
        environment,
        pluginManager: dependencies.pluginManager,
        checkEnabled: config.GUANLAN_SELL_CHECK_ENABLED === '1',
        searchEnabled: config.GUANLAN_SELL_SEARCH_ENABLED === '1',
        followupEnabled: config.GUANLAN_BOOKING_FOLLOWUP_ENABLED === '1',
        catalystWakeupEnabled: studioCfg.catalyst_wakeup_enabled,
        catalystCheckTime: studioCfg.catalyst_check_time,
        agentName: studioCfg.agent_name,
        pulseEnabled: studioCfg.pulse_enabled,
        studioConfig: studioCfg,
        pulseOptions: {
            calmSeconds: studioCfg.pulse_calm_seconds,
            fastSeconds: studioCfg.pulse_fast_seconds,
            bufferPct: studioCfg.pulse_buffer_pct,
            fastEnterPct: studioCfg.pulse_fast_enter_pct,
            hardStopPushEnabled: studioCfg.pulse_hard_stop_push_enabled,
            promptTemplate: studioCfg.pulse_prompt_template,
        },
    });
    if (config.GUANLAN_UI_ENABLED !== '0') {
        const uiPort = Number(config.GUANLAN_UI_PORT) || 6088;
        localUi = startLocalUiServer({
            root: __dirname,
            callTool: (args) => processToolCall(args, {}),
            getPulseStatus: () => dispatch?.getPulseStatus?.() || { enabled: false, mode: 'disabled' },
            getPulseQuotes: (syms) => dispatch?.getPulseQuotes?.(syms) || null,
            applyStudioConfig: (cfg) => dispatch?.applyStudioConfig?.(cfg),
            invalidatePulseTargets: () => dispatch?.invalidatePulseTargets?.(),
            getRoutineStatus: () => dispatch?.getRoutineStatus?.() || null,
            runRoutineNow: (jobId, opts) => dispatch?.runRoutineNow?.(jobId, opts)
                || Promise.resolve({ status: 'unavailable', reason: 'routine_scheduler_not_initialized' }),
            port: uiPort,
            host: '127.0.0.1',
        });
    }
}

async function processToolCall(args, context) {
    if (!dispatch) {
        return { status: 'unavailable', reason: 'guanlan_host_not_initialized' };
    }
    return dispatch(args, context);
}

let uiRouter;
let localUi;

function ensureUiRouter() {
    if (!uiRouter) {
        uiRouter = createGuanLanRouter({
            root: __dirname,
            callTool: (args) => processToolCall(args, {}),
            getPulseStatus: () => dispatch?.getPulseStatus?.() || { enabled: false, mode: 'disabled' },
            getPulseQuotes: (syms) => dispatch?.getPulseQuotes?.(syms) || null,
            applyStudioConfig: (cfg) => dispatch?.applyStudioConfig?.(cfg),
            invalidatePulseTargets: () => dispatch?.invalidatePulseTargets?.(),
            getRoutineStatus: () => dispatch?.getRoutineStatus?.() || null,
            runRoutineNow: (jobId, opts) => dispatch?.runRoutineNow?.(jobId, opts)
                || Promise.resolve({ status: 'unavailable', reason: 'routine_scheduler_not_initialized' }),
        });
    }
    return uiRouter;
}

function registerApiRoutes(pluginRouter, config, projectBasePath) {
    void config;
    void projectBasePath;
    if (pluginRouter && typeof pluginRouter.all === 'function') {
        ensureUiRouter().mountApi(pluginRouter);
    }
}

function registerRoutes(app, adminApiRouter, config, projectBasePath) {
    // 必须保留 4 个形参：Plugin.js 依赖 registerRoutes.length >= 4 传入受官方 adminAuth 保护的 adminApiRouter
    // 安全收口：仅挂载受 adminAuth 保护的 adminApiRouter，不再挂到未鉴权的顶层 app
    void app;
    void config;
    void projectBasePath;
    if (adminApiRouter && typeof adminApiRouter.get === 'function') {
        ensureUiRouter().mount(adminApiRouter);
    }
}

function shutdown() {
    dispatch?.stop?.();
    dispatch = undefined;
    uiRouter?.cache?.clear?.();
    uiRouter = undefined;
    localUi?.close?.();
    localUi = undefined;
}

module.exports = { initialize, processToolCall, registerApiRoutes, registerRoutes, shutdown };