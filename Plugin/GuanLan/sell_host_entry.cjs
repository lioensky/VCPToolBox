'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHostCommand } = require('./sell_host_command.cjs');
const { createGuanLanRouter, startLocalUiServer } = require('./ui_routes.cjs');

const PYTHON_CONFIG = [
    'TUSHARE_TOKEN', 'BROKER_COMMISSION_STOCK', 'BROKER_COMMISSION_ETF',
    'BROKER_MIN_COMMISSION', 'GUANLAN_AGENT_NAME', 'GUANLAN_MODEL_VERSION',
    'GUANLAN_DIARY_DIR', 'GUANLAN_SELL_PLAN_ENABLED',
    'GUANLAN_EXIT_PLAN_MONITOR_ENABLED', 'GUANLAN_BOOKING_FOLLOWUP_ENABLED',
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
    dispatch = createHostCommand({
        root: __dirname,
        python,
        environment,
        pluginManager: dependencies.pluginManager,
        checkEnabled: config.GUANLAN_SELL_CHECK_ENABLED === '1',
        searchEnabled: config.GUANLAN_SELL_SEARCH_ENABLED === '1',
        followupEnabled: config.GUANLAN_BOOKING_FOLLOWUP_ENABLED === '1',
    });
    if (config.GUANLAN_UI_ENABLED !== '0') {
        const uiPort = Number(config.GUANLAN_UI_PORT) || 6088;
        localUi = startLocalUiServer({
            root: __dirname,
            callTool: (args) => processToolCall(args, {}),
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