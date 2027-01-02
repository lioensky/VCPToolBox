// adminServer.js
// 独立后台管理面板进程，监听 PORT+1
// 目的：将 AdminPanel 与聊天主链解耦，避免主进程 SSE stall 时后台面板一起卡顿
const trust = require('./modules/trustRuntime');
trust.bootstrapTrust(__dirname);
const express = require('express');
const { PAYLOAD_LIMIT_BYTES } = require('./modules/payloadLimits');

const path = require("path");
const { promises: fs, existsSync } = require("fs");
const http = require("http");
const basicAuth = require("basic-auth");
const cors = require("cors");
const { isTcrAssetRequestPath } = require("./modules/tcrAssetRoutes");

const MAIN_PORT = parseInt(process.env.PORT) || 3000;
const ADMIN_PORT = MAIN_PORT + 1;
const DEBUG_MODE = (process.env.DebugMode || "False").toLowerCase() === "true";

const VUE_ADMIN_PANEL_ROOT = path.join(__dirname, "AdminPanel-Vue", "dist");
const LEGACY_ADMIN_PANEL_BACKUP_ROOT = path.join(
  __dirname,
  "AdminPanel-backup-20260408-201832"
);
const VUE_ADMIN_PANEL_INDEX = path.join(VUE_ADMIN_PANEL_ROOT, "index.html");

let adminPanelBuildState = {
  status: existsSync(VUE_ADMIN_PANEL_INDEX) ? 'ready' : 'idle',
  error: null,
  startedAt: null
};

function triggerAdminPanelAutoBuild() {
  if (adminPanelBuildState.status === 'building') return;
  adminPanelBuildState.status = 'building';
  adminPanelBuildState.startedAt = Date.now();
  adminPanelBuildState.error = null;
  console.log('[AdminServer] 检测到前端静态资产缺失，正在后台自动执行极速自愈构建...');

  const { spawn } = require('child_process');
  const ensureScript = path.join(__dirname, 'scripts', 'ensure_admin_panel.js');
  const child = spawn(process.execPath, [ensureScript], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  child.on('close', (code) => {
    if (code === 0 && existsSync(VUE_ADMIN_PANEL_INDEX)) {
      adminPanelBuildState.status = 'ready';
      console.log('[AdminServer] AdminPanel-Vue 前端资源自动构建完成并已就绪！');
    } else {
      adminPanelBuildState.status = 'failed';
      adminPanelBuildState.error = stderr.slice(-1000) || `构建进程退出码: ${code}`;
      console.error(
        `[AdminServer] AdminPanel-Vue 前端资源构建失败: ${adminPanelBuildState.error}`
      );
    }
  });
}

function renderAdminPanelPlaceholder(req, res) {
  if (existsSync(VUE_ADMIN_PANEL_INDEX)) {
    adminPanelBuildState.status = 'ready';
    return res.redirect(req.originalUrl || '/AdminPanel/');
  }

  triggerAdminPanelAutoBuild();

  const isBuilding = adminPanelBuildState.status === 'building';
  const errorMsg = adminPanelBuildState.error;
  const elapsedSec = adminPanelBuildState.startedAt
    ? Math.floor((Date.now() - adminPanelBuildState.startedAt) / 1000)
    : 0;

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>VCP 管理面板初始化中</title>
  ${isBuilding ? '<meta http-equiv="refresh" content="3">' : ''}
  <style>
    body { background: #0d1117; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .box { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 32px; max-width: 520px; width: 90%; box-shadow: 0 8px 24px rgba(0,0,0,0.5); text-align: center; }
    h2 { color: #58a6ff; margin-top: 0; }
    p { color: #8b949e; line-height: 1.6; }
    .spinner { display: inline-block; width: 36px; height: 36px; border: 3px solid rgba(88,166,255,0.2); border-top-color: #58a6ff; border-radius: 50%; animation: spin 1s linear infinite; margin: 16px 0; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .error-box { background: #211215; border: 1px solid #f85149; color: #ff7b72; padding: 12px; border-radius: 6px; text-align: left; font-family: Consolas, monospace; font-size: 12px; overflow-x: auto; margin-top: 14px; }
    .cmd { background: #0d1117; border: 1px solid #30363d; color: #7ee787; padding: 6px 10px; border-radius: 4px; font-family: Consolas, monospace; font-size: 13px; display: inline-block; margin: 8px 0; }
    .btn { display: inline-block; background: #238636; color: #fff; padding: 8px 16px; border-radius: 6px; text-decoration: none; font-weight: 500; margin-top: 16px; cursor: pointer; border: none; }
  </style>
</head>
<body>
  <div class="box">
    <h2>🛠️ VCP 管理面板正在准备</h2>
    ${
      isBuilding
        ? `<div class="spinner"></div>
           <p>检测到前端编译资产尚未就绪，后台正在为您自动执行极速自愈构建...<br><small style="color: #6e7681;">已耗时约 ${elapsedSec} 秒 · 页面将每 3 秒自动刷新</small></p>`
        : `<p style="color: #ff7b72;">前端静态资产未找到或构建遇到了问题。</p>
           ${errorMsg ? `<div class="error-box">${errorMsg}</div>` : ''}
           <p>您可以稍后刷新，或在终端手动运行以下命令完成构建：</p>
           <div class="cmd">node scripts/ensure_admin_panel.js</div><br>
           <button class="btn" onclick="location.reload()">重新检查</button>`
    }
  </div>
</body>
</html>`;

  res.status(isBuilding ? 503 : 500).setHeader('Content-Type', 'text/html; charset=utf-8').send(html);
}

if (!existsSync(VUE_ADMIN_PANEL_INDEX)) {
  console.warn(
    `[AdminServer] Vue AdminPanel build not found: ${VUE_ADMIN_PANEL_INDEX}`
  );
  triggerAdminPanelAutoBuild();
}

// ============================================================
// 登录防暴力破解
// ============================================================
const loginAttempts = new Map();
const tempBlocks = new Map();
const noCredentialAccess = new Map(); // 无凭据访问计数（防DDoS探测）
const MAX_LOGIN_ATTEMPTS = 5; // 错误凭据上限
const MAX_NO_CREDENTIAL_REQUESTS = 100; // 无凭据访问上限（防DDoS探测）
const LOGIN_ATTEMPT_WINDOW = 15 * 60 * 1000;
const TEMP_BLOCK_DURATION = 30 * 60 * 1000; // 错误凭据触发封禁时长
const NO_CREDENTIAL_BLOCK_DURATION = 15 * 60 * 1000; // 无凭据DDoS触发封禁时长

// ============================================================
// Express App
// ============================================================
const app = express();
app.set("trust proxy", true);
const globalCors = cors({ origin: "*" });
app.use((req, res, next) => {
  if (isTcrAssetRequestPath(req.path)) return next();
  return globalCors(req, res, next);
});
app.use(express.json({ limit: PAYLOAD_LIMIT_BYTES }));
app.use(express.urlencoded({ limit: PAYLOAD_LIMIT_BYTES, extended: true }));
app.use(express.text({ limit: PAYLOAD_LIMIT_BYTES, type: "text/plain" }));

// ============================================================
// Admin Authentication Middleware (从 server.js 复制并精简)
// ============================================================
const adminAuth = async (req, res, next) => {
  // 登录页和静态资源白名单
  const publicPaths = [
    "/AdminPanel/login.html",
    "/AdminPanel/VCPLogo2.png",
    "/AdminPanel/favicon.ico",
    "/AdminPanel/style.css",
    "/AdminPanel/woff.css",
    "/AdminPanel/font.woff2",
  ];

  const isVerifyEndpoint = req.path === "/admin_api/verify-login";

  const readOnlyDashboardPaths = [
    "/admin_api/system-monitor",
    "/admin_api/newapi-monitor",
    "/admin_api/server-log",
    "/admin_api/user-auth-code",
    "/admin_api/weather",
  ];
  const isReadOnlyPath = readOnlyDashboardPaths.some((p) =>
    req.path.startsWith(p)
  );

  if (publicPaths.includes(req.path)) {
    return next();
  }

  let clientIp = req.ip;
  if (clientIp && clientIp.substr(0, 7) === "::ffff:") {
    clientIp = clientIp.substr(7);
  }

  // 检查 IP 是否被临时封禁
  const blockInfo = tempBlocks.get(clientIp);
  if (blockInfo && Date.now() < blockInfo.expires && !isReadOnlyPath) {
    const timeLeft = Math.ceil((blockInfo.expires - Date.now()) / 1000 / 60);
    res.setHeader(
      "Retry-After",
      Math.ceil((blockInfo.expires - Date.now()) / 1000)
    );
    return res.status(429).json({
      error: "Too Many Requests",
      message: `您的IP已被暂时封禁。请在 ${timeLeft} 分钟后重试。`,
    });
  }

  // 获取凭据（优先 Header，其次 Cookie）
  let credentials = basicAuth(req);
  if (!credentials && req.headers.cookie) {
    const cookies = req.headers.cookie.split(";").reduce((acc, cookie) => {
      const [key, value] = cookie.trim().split("=");
      acc[key] = value;
      return acc;
    }, {});

    if (cookies.admin_auth) {
      try {
        const authValue = decodeURIComponent(cookies.admin_auth);
        if (authValue.startsWith("Basic ")) {
          const base64Credentials = authValue.substring(6);
          const decodedCredentials = Buffer.from(
            base64Credentials,
            "base64"
          ).toString("utf8");
          const separator = decodedCredentials.indexOf(':');
          const name = separator > 0 ? decodedCredentials.slice(0, separator) : '';
          const pass = separator > 0 ? decodedCredentials.slice(separator + 1) : '';
          if (name && pass) credentials = { name, pass };
        }
      } catch (e) {
        // ignore
      }
    }
  }

  // 验证服务繁忙不代表密码错误，不参与封禁计数。
  const adminVerified = credentials ? await trust.checkAdmin(credentials.name, credentials.pass) : false;
  if (adminVerified === null) {
    return res.setHeader("Retry-After", "1").status(503).json({ error: "Admin credential verification unavailable. Retry shortly." });
  }
  if (adminVerified !== true) {
    // 🌟 关键修复：只有当用户主动提供了凭据（但凭据错误）时才计入失败次数
    // 当 credentials 为 null 时（如 cookie 过期、用户登出后面板后台轮询），
    // 不计入失败次数，避免面板挂着时 cookie 过期导致立即封禁 IP
    const isActiveLoginAttempt = !!credentials;
    if (clientIp && !isReadOnlyPath && isActiveLoginAttempt) {
      const now = Date.now();
      let attemptInfo = loginAttempts.get(clientIp) || {
        count: 0,
        firstAttempt: now,
      };
      if (now - attemptInfo.firstAttempt > LOGIN_ATTEMPT_WINDOW) {
        attemptInfo = { count: 0, firstAttempt: now };
      }
      attemptInfo.count++;
      if (attemptInfo.count >= MAX_LOGIN_ATTEMPTS) {
        tempBlocks.set(clientIp, { expires: now + TEMP_BLOCK_DURATION });
        loginAttempts.delete(clientIp);
      } else {
        loginAttempts.set(clientIp, attemptInfo);
      }
    }
    // 🌟 防DDoS：无凭据访问独立计数，阈值更宽松（不影响正常 cookie 过期场景）
    else if (clientIp && !isReadOnlyPath) {
      const now = Date.now();
      let accessInfo = noCredentialAccess.get(clientIp) || {
        count: 0,
        firstAccess: now,
      };

      if (now - accessInfo.firstAccess > LOGIN_ATTEMPT_WINDOW) {
        accessInfo = { count: 0, firstAccess: now };
      }

      accessInfo.count++;

      if (accessInfo.count >= MAX_NO_CREDENTIAL_REQUESTS) {
        console.warn(
          `[AdminServer] IP ${clientIp} blocked for ${
            NO_CREDENTIAL_BLOCK_DURATION / 60000
          } min — excessive unauthenticated requests (${
            accessInfo.count
          }/${MAX_NO_CREDENTIAL_REQUESTS}).`
        );
        tempBlocks.set(clientIp, {
          expires: now + NO_CREDENTIAL_BLOCK_DURATION,
        });
        noCredentialAccess.delete(clientIp);
      } else {
        noCredentialAccess.set(clientIp, accessInfo);
        if (accessInfo.count % 10 === 0) {
          console.log(
            `[AdminServer] Unauthenticated access from IP: ${clientIp}. Count: ${accessInfo.count}/${MAX_NO_CREDENTIAL_REQUESTS}`
          );
        }
      }
    }

    if (
      isVerifyEndpoint ||
      req.path.startsWith("/admin_api") ||
      (req.headers.accept && req.headers.accept.includes("application/json"))
    ) {
      return res.status(401).json({ error: "Unauthorized" });
    } else {
      // 所有未认证的页面请求（包括根路径 /）统一重定向到登录页
      return res.redirect("/AdminPanel/login.html");
    }
  }

  // 认证成功
  if (clientIp) loginAttempts.delete(clientIp);
  return next();
};

app.use(adminAuth);

// 静态文件：默认托管 Vue 构建产物，并保留 legacy 路径兼容旧链接
app.use("/AdminPanel", express.static(VUE_ADMIN_PANEL_ROOT));
// Static serving targets the Vue build by default and keeps the legacy route alive.
app.use("/AdminPanel", express.static(VUE_ADMIN_PANEL_ROOT));
app.use("/AdminPanelLegacy", express.static(VUE_ADMIN_PANEL_ROOT));

function serveVueAdminPanelApp(req, res, next) {
  if (path.extname(req.path)) {
    return next();
  }
  if (!existsSync(VUE_ADMIN_PANEL_INDEX)) {
    return renderAdminPanelPlaceholder(req, res);
  }
  return res.sendFile(VUE_ADMIN_PANEL_INDEX);
}

app.get(/^\/AdminPanel(?:\/.*)?$/, serveVueAdminPanelApp);
app.get(/^\/AdminPanelLegacy(?:\/.*)?$/, serveVueAdminPanelApp);

// 默认路由：访问根路径重定向到 AdminPanel
app.get("/", (req, res) => {
  res.redirect("/AdminPanel/index.html");
});

// ============================================================
// 路由分类：本地处理 vs 代理到主进程
// ============================================================

// --- 本地独立处理的模块 ---
// 这些模块仅依赖文件 I/O 和轻量单例，不需要主进程运行态

const dailyNoteRootPath =
  process.env.KNOWLEDGEBASE_ROOT_PATH || path.join(__dirname, "dailynote");

// Agent 目录
let AGENT_DIR;
const agentConfigPath = process.env.AGENT_DIR_PATH;
if (
  !agentConfigPath ||
  typeof agentConfigPath !== "string" ||
  agentConfigPath.trim() === ""
) {
  AGENT_DIR = path.join(__dirname, "Agent");
} else {
  const normalizedPath = path.normalize(agentConfigPath.trim());
  AGENT_DIR = path.isAbsolute(normalizedPath)
    ? normalizedPath
    : path.resolve(__dirname, normalizedPath);
}

// TVStxt 目录
let TVS_DIR;
const tvsConfigPath = process.env.TVSTXT_DIR_PATH;
if (
  !tvsConfigPath ||
  typeof tvsConfigPath !== "string" ||
  tvsConfigPath.trim() === ""
) {
  TVS_DIR = path.join(__dirname, "TVStxt");
} else {
  const normalizedPath = path.normalize(tvsConfigPath.trim());
  TVS_DIR = path.isAbsolute(normalizedPath)
    ? normalizedPath
    : path.resolve(__dirname, normalizedPath);
}

const localAdminRouter = express.Router();

// 本地可独立运行的模块列表
const localModules = [
  "system", // PM2/系统资源/认证码/天气/热榜
  "logs", // 服务器日志读取
  "server", // 登录/登出/认证状态
  "config", // config.env / toolApprovalConfig 读写
  "rag", // RAG 标签/参数/语义组/思维链（文件读写）
  "toolbox", // Toolbox 映射与文件管理
  "agents", // Agent 映射与文件管理
  "tvs", // TVS 变量文件管理
  "placeholderExplorer", // 占位符索引/定位/预览/安全编辑
  "schedules", // 日程管理
  "newapiMonitor", // NewAPI 监控（外部 HTTP）
  "cache", // 多媒体/图像缓存管理
  "emojis", // 表情包列表与 image 目录画廊
  // dailyNotes 必须由主进程处理：主进程持有唯一的 KnowledgeBaseManager，
  // 可将文件变更、SQLite 摄取与 Rust 索引更新纳入同一协调时序。
  // 独立管理进程通过下方 /admin_api 兜底代理透明转发，不改变前端 API。
  // agentAssistant 同时包含配置 I/O 与依赖插件实例的委托接口，
  // 必须整体走兜底代理，由主进程处理委托状态及配置热重载。
  "aiChat", // 后台 AI 代理（本地转发主服务 /v1/chat/completions，避免前端暴露 Key）
  "semanticRouter", // 语义模型路由器配置（本地 JSON 读写 + 上游模型拉取）
];

// 日志路径获取函数（本地计算，不依赖主进程 logger 实例）
function getCurrentServerLogPath() {
  return path.join(__dirname, "DebugLog", "ServerLog.txt");
}

// 轻量 mock pluginManager — 仅为本地 admin 模块提供安全的 no-op 方法
// 例如 config.js 保存后会调用 pluginManager.loadPlugins()
// 在独立后台进程里，这个调用不应该真正执行插件加载，只记录一条日志
const mockPluginManager = {
  plugins: new Map(),
  loadPlugins: async () => {
    console.log(
      "[AdminServer] pluginManager.loadPlugins() called in admin process — skipped (use reload-notify to trigger main process reload)."
    );
  },
  hotReloadPluginsAndOrder: async () => {
    console.log(
      "[AdminServer] pluginManager.hotReloadPluginsAndOrder() called in admin process — proxying to main process is recommended."
    );
    return [];
  },
  getPreprocessorOrder: () => [],
  getPlugin: () => null,
  getServiceModule: () => null,
  getAllPlaceholderValues: () => new Map(),
  getIndividualPluginDescriptions: () => new Map(),
  getPlaceholderValue: (key) =>
    `[Placeholder ${key} not available in admin process]`,
  getResolvedPluginConfigValue: () => undefined,
};

const localOptions = {
  DEBUG_MODE,
  dailyNoteRootPath,
  pluginManager: mockPluginManager,
  getCurrentServerLogPath,
  vectorDBManager: null, // vectordb-status 会返回 503，由代理路径覆盖
  agentDirPath: AGENT_DIR,
  cachedEmojiLists: new Map(),
  tvsDirPath: TVS_DIR,
  triggerRestart: (code = 1) => {
    console.log(
      `[AdminServer] Restarting admin process (exit code: ${code})...`
    );
    setTimeout(() => process.exit(code), 500);
  },
  ...trust.upstream(),
};

for (const moduleName of localModules) {
  try {
    const modulePath = path.join(
      __dirname,
      "routes",
      "admin",
      `${moduleName}.js`
    );
    const routeHandler = require(modulePath)(localOptions);
    localAdminRouter.use("/", routeHandler);
    if (DEBUG_MODE)
      console.log(`[AdminServer] Mounted local module: ${moduleName}`);
  } catch (error) {
    console.error(
      `[AdminServer] Failed to load local module "${moduleName}":`,
      error.message
    );
  }
}

// ============================================================
// 🧠 关键覆盖：记忆库内存剖面必须代理到主服务
// 独立 adminServer 本地 system 模块没有 KnowledgeBaseManager / TDBKnowledge 运行态，
// 若由本地 routes/admin/system.js 处理会只能返回空 profile；必须在 localAdminRouter 前转发。
// ============================================================
app.get("/admin_api/system-monitor/memory/profile", async (req, res) => {
  if (DEBUG_MODE)
    console.log(
      "[AdminServer] Memory profile request received — forwarding to main process..."
    );

  const profileReq = http.request(
    `http://127.0.0.1:${MAIN_PORT}/admin_api/system-monitor/memory/profile`,
    {
      method: "GET",
      headers: {
        Authorization: req.headers.authorization || "",
        Cookie: req.headers.cookie || "",
      },
      timeout: 10000,
    },
    (profileRes) => {
      let body = "";

      profileRes.on("data", (chunk) => {
        body += chunk;
      });

      profileRes.on("end", () => {
        if (res.headersSent) return;

        const contentType =
          profileRes.headers["content-type"] || "application/json";
        res.status(profileRes.statusCode || 200);
        res.setHeader("Content-Type", contentType);

        try {
          res.json(
            body
              ? JSON.parse(body)
              : {
                  success: false,
                  error: "主服务返回了空的记忆库内存剖面响应。",
                }
          );
        } catch (e) {
          res.send(body || "");
        }
      });
    }
  );

  profileReq.on("error", (err) => {
    console.error(
      `[AdminServer] Failed to forward memory profile request to main process: ${
        err.code || err.message
      }`
    );
    if (!res.headersSent) {
      res.status(502).json({
        success: false,
        error: "无法将记忆库内存剖面请求转发给主服务。",
        details: err.message,
      });
    }
  });

  profileReq.on("timeout", () => {
    profileReq.destroy();
    if (!res.headersSent) {
      res.status(504).json({
        success: false,
        error: "主服务记忆库内存剖面接口响应超时。",
      });
    }
  });

  profileReq.end();
});

// ============================================================
// 🧹 Tag 一致性预检/执行必须代理到持有 KnowledgeBaseManager 的主服务。
// ============================================================
function proxyTagConsistencyRequest(req, res, endpoint, timeoutMs) {
  const targetPath = `/admin_api/${endpoint}`;
  console.log(
    `[AdminServer] Tag consistency request received — forwarding ${targetPath} to main process...`
  );

  const proxyReq = http.request(
    `http://127.0.0.1:${MAIN_PORT}${targetPath}`,
    {
      method: req.method,
      headers: {
        "Content-Type": "application/json",
        Authorization: req.headers.authorization || "",
        Cookie: req.headers.cookie || "",
      },
      timeout: timeoutMs,
    },
    (proxyRes) => {
      let body = "";
      proxyRes.on("data", (chunk) => {
        body += chunk;
      });
      proxyRes.on("end", () => {
        if (res.headersSent) return;
        res.status(proxyRes.statusCode || 200);
        res.setHeader(
          "Content-Type",
          proxyRes.headers["content-type"] || "application/json"
        );
        try {
          res.json(
            body
              ? JSON.parse(body)
              : {
                  success: false,
                  error: "主服务返回了空响应。",
                }
          );
        } catch (_) {
          res.send(body || "");
        }
      });
    }
  );

  proxyReq.on("error", (error) => {
    console.error(
      `[AdminServer] Failed to forward ${targetPath}: ${
        error.code || error.message
      }`
    );
    if (!res.headersSent) {
      res.status(502).json({
        success: false,
        error: "无法将 Tag 一致性请求转发给主服务。",
        details: error.message,
      });
    }
  });
  proxyReq.on("timeout", () => {
    proxyReq.destroy();
    if (!res.headersSent) {
      res.status(504).json({
        success: false,
        error: "主服务 Tag 一致性接口响应超时。",
      });
    }
  });
  if (req.method !== "GET" && req.method !== "HEAD") {
    proxyReq.write(JSON.stringify(req.body || {}));
  }
  proxyReq.end();
}

app.post("/admin_api/rag-tag-consistency/preview", (req, res) => {
  proxyTagConsistencyRequest(
    req,
    res,
    "rag-tag-consistency/preview",
    10 * 60 * 1000
  );
});

app.get("/admin_api/rag-tag-consistency/preview/status", (req, res) => {
  proxyTagConsistencyRequest(
    req,
    res,
    "rag-tag-consistency/preview/status",
    60 * 1000
  );
});

app.post("/admin_api/rag-tag-consistency/apply", (req, res) => {
  proxyTagConsistencyRequest(
    req,
    res,
    "rag-tag-consistency/apply",
    30 * 60 * 1000
  );
});

app.get("/admin_api/rag-active-full-training/status", (req, res) => {
  proxyTagConsistencyRequest(req, res, "rag-active-full-training/status", 10000);
});

// ============================================================
// 🧠 关键覆盖：主动浪潮全量训练必须代理到主服务
// 独立 adminServer 不持有 KnowledgeBaseManager 实例；本地 rag 模块会以 vectorDBManager=null 挂载。
// 因此该运行态端点必须在 localAdminRouter 之前转发到主进程。
// ============================================================
app.post("/admin_api/rag-active-full-training", async (req, res) => {
  console.log(
    "[AdminServer] Active full training request received — forwarding to main process..."
  );

  const trainingReq = http.request(
    `http://127.0.0.1:${MAIN_PORT}/admin_api/rag-active-full-training`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: req.headers.authorization || "",
        Cookie: req.headers.cookie || "",
      },
      timeout: 10000,
    },
    (trainingRes) => {
      let body = "";

      trainingRes.on("data", (chunk) => {
        body += chunk;
      });

      trainingRes.on("end", () => {
        if (res.headersSent) return;

        const contentType =
          trainingRes.headers["content-type"] || "application/json";
        res.status(trainingRes.statusCode || 202);
        res.setHeader("Content-Type", contentType);

        try {
          res.json(
            body
              ? JSON.parse(body)
              : {
                  success: true,
                  message: "主服务已收到浪潮全量自学习请求。",
                }
          );
        } catch (e) {
          res.send(body || "主服务已收到浪潮全量自学习请求。");
        }
      });
    }
  );

  trainingReq.on("error", (err) => {
    console.error(
      `[AdminServer] Failed to forward active full training request to main process: ${
        err.code || err.message
      }`
    );
    if (!res.headersSent) {
      res.status(502).json({
        success: false,
        error: "无法将浪潮全量自学习请求转发给主服务。",
        details: err.message,
      });
    }
  });

  trainingReq.on("timeout", () => {
    trainingReq.destroy();
    if (!res.headersSent) {
      res.status(504).json({
        success: false,
        error: "主服务浪潮全量自学习接口响应超时。",
      });
    }
  });

  trainingReq.write(JSON.stringify(req.body || {}));
  trainingReq.end();
});

// ============================================================
// 🧠 语义模型路由器匹配预览必须代理到主服务
// 本地 semanticRouter 模块仅具备配置读写与上游模型拉取能力，
// 预览依赖主进程中的 semanticModelRouter / RAG 插件运行态。
// 若由本地路由处理会直接返回 503，且不会再进入兜底代理。
// ============================================================
function proxySemanticRouterPreviewRequest(req, res) {
  const targetPath = "/admin_api/semantic-router/preview";
  console.log(
    "[AdminServer] Semantic router preview request received — forwarding to main process..."
  );

  const proxyReq = http.request(
    `http://127.0.0.1:${MAIN_PORT}${targetPath}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: req.headers.authorization || "",
        Cookie: req.headers.cookie || "",
      },
      timeout: 60 * 1000,
    },
    (proxyRes) => {
      let body = "";
      proxyRes.on("data", (chunk) => {
        body += chunk;
      });
      proxyRes.on("end", () => {
        if (res.headersSent) return;
        res.status(proxyRes.statusCode || 200);
        res.setHeader(
          "Content-Type",
          proxyRes.headers["content-type"] || "application/json"
        );
        try {
          res.json(body ? JSON.parse(body) : {});
        } catch (_) {
          res.send(body || "");
        }
      });
    }
  );

  proxyReq.on("error", (error) => {
    console.error(
      `[AdminServer] Failed to forward semantic router preview request to main process: ${
        error.code || error.message
      }`
    );
    if (!res.headersSent) {
      res.status(502).json({
        error: "Bad Gateway",
        message:
          "无法将语义路由预览请求转发给主服务。主服务可能未启动或正在重启中。",
        details: error.message,
      });
    }
  });

  proxyReq.on("timeout", () => {
    proxyReq.destroy();
    if (!res.headersSent) {
      res.status(504).json({
        error: "Gateway Timeout",
        message: "主服务语义路由预览接口响应超时。",
      });
    }
  });

  proxyReq.write(JSON.stringify(req.body || {}));
  proxyReq.end();
}

app.post(
  "/admin_api/semantic-router/preview",
  proxySemanticRouterPreviewRequest
);

// ============================================================
// 🔑 关键覆盖：重启主服务（必须在本地路由之前挂载）
// 本地 routes/admin/server.js 的 /server/restart 会 process.exit(1) 杀死当前进程
// 在独立后台进程里，这个行为需要被重定向为"通知主进程重启"
// ============================================================
app.post("/admin_api/server/restart", async (req, res) => {
  console.log(
    "[AdminServer] Restart request received — forwarding to main process..."
  );

  const restartReq = http.request(
    `http://127.0.0.1:${MAIN_PORT}/admin_api/server/restart`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: req.headers.authorization || "",
        Cookie: req.headers.cookie || "",
      },
      timeout: 10000,
    },
    (restartRes) => {
      let body = "";

      restartRes.on("data", (chunk) => {
        body += chunk;
      });

      restartRes.on("end", () => {
        console.log(
          `[AdminServer] Main process restart response: ${restartRes.statusCode}`
        );

        if (res.headersSent) return;

        const contentType =
          restartRes.headers["content-type"] || "application/json";
        res.status(restartRes.statusCode || 202);
        res.setHeader("Content-Type", contentType);

        try {
          const parsed = body
            ? JSON.parse(body)
            : {
                status: "accepted",
                message: "主服务已收到重启请求。",
              };
          res.json(parsed);
        } catch (e) {
          res.send(body || "主服务已收到重启请求。");
        }
      });
    }
  );

  restartReq.on("error", (err) => {
    console.error(
      `[AdminServer] Failed to forward restart request to main process: ${
        err.code || err.message
      }`
    );
    if (!res.headersSent) {
      res.status(502).json({
        status: "error",
        message: "无法将重启请求转发给主服务。",
        details: err.message,
      });
    }
  });

  restartReq.on("timeout", () => {
    restartReq.destroy();
    if (!res.headersSent) {
      res.status(504).json({
        status: "error",
        message: "主服务重启接口响应超时。",
      });
    }
  });

  restartReq.write("{}");
  restartReq.end();
});

// MemoryThread configuration and counters belong to the main process.
for (const method of ['get','post']) {
  app[method]('/admin_api/memory-thread-params', (req,res) => {
    res.set('Cache-Control','no-store');
    proxyTagConsistencyRequest(req,res,'memory-thread-params',10000);
  });
}
app.use("/admin_api", localAdminRouter);

// ============================================================
// 代理到主进程的模块
// 这些模块强依赖 pluginManager / vectorDBManager 运行态
// 通过 HTTP 反向代理到主进程的 /admin_api/* 接口
// ============================================================

// 🌟 兜底代理：任何本地路由未处理的 /admin_api 请求都转发给主进程
// 这包括插件通过 registerRoutes 注册到 adminApiRouter 的动态路由
// 例如 /admin_api/vcptavern/*, /admin_api/forum/*, 等等
app.use("/admin_api", (req, res, next) => {
  // 如果响应已经被发送（由本地路由处理），则跳过
  if (res.headersSent) return;

  // 构建代理请求
  const fullPath = "/admin_api" + req.path;
  const queryString = require("url").parse(req.url).search || "";
  const targetUrl = `http://127.0.0.1:${MAIN_PORT}${fullPath}`;
  const proxyUrl = targetUrl + queryString;

  if (DEBUG_MODE)
    console.log(`[AdminServer Proxy] ${req.method} ${fullPath} -> ${proxyUrl}`);

  const proxyOptions = {
    method: req.method,
    headers: { ...req.headers },
    timeout: 30000,
  };

  const incomingContentType = String(
    req.headers["content-type"] || ""
  ).toLowerCase();
  const isMultipartBody = incomingContentType.includes("multipart/form-data");

  // 移除可能干扰的 headers
  delete proxyOptions.headers["host"];
  if (!isMultipartBody) {
    delete proxyOptions.headers["content-length"];
  }

  const proxyReq = http.request(proxyUrl, proxyOptions, (proxyRes) => {
    res.status(proxyRes.statusCode);
    // 复制响应头
    for (const [key, value] of Object.entries(proxyRes.headers)) {
      const lowerKey = key.toLowerCase();
      if (
        lowerKey !== "transfer-encoding" &&
        lowerKey !== "connection" &&
        !lowerKey.startsWith("access-control-")
      ) {
        res.setHeader(key, value);
      }
    }
    proxyRes.pipe(res);
  });

  proxyReq.on("error", (err) => {
    console.error(
      `[AdminServer Proxy] Error proxying to main process: ${err.message}`
    );
    if (!res.headersSent) {
      res.status(502).json({
        error: "Bad Gateway",
        message: `无法连接到主服务 (PORT ${MAIN_PORT})。主服务可能未启动或正在重启中。`,
        details: err.message,
      });
    }
  });

  proxyReq.on("timeout", () => {
    proxyReq.destroy();
    if (!res.headersSent) {
      res.status(504).json({
        error: "Gateway Timeout",
        message: "主服务响应超时。主服务可能正在处理重负载。",
      });
    }
  });

  // 转发请求体
  if (req.method !== "GET" && req.method !== "HEAD") {
    // multipart/form-data 需要原样流式透传，否则会破坏 boundary 与文件体
    if (isMultipartBody) {
      req.pipe(proxyReq);
      return;
    }

    let bodyData = "";

    if (incomingContentType.includes("application/x-www-form-urlencoded")) {
      bodyData = new URLSearchParams(req.body || {}).toString();
      proxyReq.setHeader("Content-Type", "application/x-www-form-urlencoded");
    } else if (incomingContentType.includes("text/plain")) {
      bodyData =
        typeof req.body === "string" ? req.body : String(req.body || "");
      proxyReq.setHeader("Content-Type", "text/plain");
    } else {
      bodyData = JSON.stringify(req.body || {});
      proxyReq.setHeader("Content-Type", "application/json");
    }

    proxyReq.setHeader("Content-Length", Buffer.byteLength(bodyData));
    proxyReq.write(bodyData);
  }

  proxyReq.end();
});

// ============================================================
// 特殊处理：config/main 保存后通知主进程重载
// 前端可调用此端点，在本地写完文件后额外通知主进程
// ============================================================
app.post("/admin_api/config/main/reload-notify", async (req, res) => {
  try {
    // 通知主进程重新加载插件（fire-and-forget）
    const notifyReq = http.request(
      `http://127.0.0.1:${MAIN_PORT}/admin_api/config/main`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: req.headers.authorization || "",
          Cookie: req.headers.cookie || "",
        },
        timeout: 10000,
      },
      (notifyRes) => {
        let body = "";
        notifyRes.on("data", (chunk) => (body += chunk));
        notifyRes.on("end", () => {
          res.json({
            success: true,
            message: "配置已保存，主服务已通知重载。",
          });
        });
      }
    );
    notifyReq.on("error", (err) => {
      // 主进程可能不可达，但本地文件已保存
      res.json({
        success: true,
        message: "配置已保存到文件，但主服务通知失败（可能需要手动重启）。",
        warning: err.message,
      });
    });
    notifyReq.write(JSON.stringify(req.body));
    notifyReq.end();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// 启动服务器
// ============================================================
const adminHttpServer = app.listen(ADMIN_PORT, (error) => {
  if (error) {
    console.error('[AdminServer] Listen failed:', error);
    process.exit(error.code === 'EADDRINUSE' ? 78 : 1);
  }
  console.log(`[AdminServer] 管理面板独立进程已启动，监听端口 ${ADMIN_PORT}`);
  console.log(
    `[AdminServer] 管理面板地址: http://localhost:${ADMIN_PORT}/AdminPanel/`
  );
  console.log(`[AdminServer] Vue 面板目录: ${VUE_ADMIN_PANEL_ROOT}`);
  console.log(
    `[AdminServer] Legacy 备份目录: ${LEGACY_ADMIN_PANEL_BACKUP_ROOT}`
  );
  console.log(`[AdminServer] 主服务地址: http://localhost:${MAIN_PORT}`);
  console.log(`[AdminServer] 本地处理模块: ${localModules.join(", ")}`);
  console.log(
    `[AdminServer] 未匹配的 /admin_api 请求将自动代理到主进程 PORT ${MAIN_PORT}`
  );
});

let adminStopping = false;
function stopAdmin() {
  if (adminStopping) return;
  adminStopping = true;
  setTimeout(() => process.exit(1), 4000).unref();
  adminHttpServer.close(() => process.exit(0));
}
process.on('SIGINT', stopAdmin);
process.on('SIGTERM', stopAdmin);
process.on('message', message => {
  if (message === 'shutdown') stopAdmin();
});
