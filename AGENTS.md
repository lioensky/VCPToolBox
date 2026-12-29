# 项目知识库

## 📚 完整文档体系

VCPToolBox 拥有完整的全景文档体系，从 **[docs/DOCUMENTATION_INDEX.md](./docs/DOCUMENTATION_INDEX.md)** 开始浏览。

---

## 概览

VCPToolBox 是一个以 Node.js（CommonJS）为核心的 AI 运行时中间层，包含大型多语言插件运行时（`Plugin/`，87 启用 + 25 默认禁用）、独立进程托管的 Vue 3 管理控制台（`AdminPanel-Vue/` + `adminServer.js`）、独立外部工具与工作流监听器（`modules/localHumanTool.js`），以及单写者双曲几何与向量存储底座（`rust-vexus-lite/`）。项目采用根目录扁平化运行结构（无顶层 `src/` 分层），定位代码时按职责找文件。

## 目录结构

```text
VCPToolBox/
|- server.js               # 主 HTTP/SSE/WebSocket 入口（监听 PORT）并拉起 localHumanTool（PORT+2）
|- adminServer.js          # 独立后台管理面板进程（监听 PORT+1，托管 AdminPanel-Vue/dist）
|- Plugin.js               # 插件生命周期、Inf M0-M3 契约编译与执行总控
|- KnowledgeBaseManager.js # 热日记向量库、ContextBridge 与记忆管线总控
|- RiverMemoEngine.js      # RiverMemo V5/V6.1 双曲浪潮与动态虫洞主召回引擎
|- TagMemoEngine.js        # TagMemo V9 全上下文降噪与标签浪潮引擎
|- WebSocketServer.js      # 分布式节点、VCPLog 离线补发、VCPInfo 与面板实时总线
|- FileFetcherServer.js    # 工具执行前的跨节点文件透明预处理与拉取
|- modules/                # 复用后端内部模块（见 modules/AGENTS.md）
|- routes/                 # Express 路由层与 33 个管理子路由（见 routes/AGENTS.md）
|- Plugin/                 # 活跃插件 + 禁用插件（见 Plugin/AGENTS.md）
|- AdminPanel-Vue/         # Vue 3 + Vite + Pinia 管理控制台前端工程
|- rust-vexus-lite/        # Rust N-API 单写者 SQLite WAL、TDB QuIVer 与双曲场引擎（见其 AGENTS.md）
|- scripts/                # 自愈构建、VCPSafe 初始化、冷库迁移与几何探针脚本
|- dailynote/              # 运行期日记与记忆数据（非核心源码）
`- image/                  # 运行期媒体资源（非核心源码）
```

## 快速定位

| 任务 | 位置 | 说明 |
|------|------|------|
| 双进程三端口启动 | `server.js`, `adminServer.js`, `modules/localHumanTool.js` | 主服务 `PORT`、独立管理面 `PORT+1`、外部工具与工作流 `PORT+2` |
| 本地信任保险库 | `modules/localTrustVault.js`, `modules/trustRuntime.js` | `VCPSafe/` 核心凭据自举与工具参数防穿透守卫 |
| 插件执行与契约 | `Plugin.js`, `modules/manifestContractCompiler.js` | manifest 解析、Inf M0–M3 同源四态契约编译、同步/异步/服务执行 |
| 工具循环与原生 FC | `modules/vcpLoop/`, `modules/nativeToolLoop.js` | VCP 文本工具循环、断点压缩与原生 Function Calling 回路 |
| 分布式工具与通知 | `WebSocketServer.js`, `FileFetcherServer.js`, `modules/vcpLogReplayManager.js` | 节点注册、远程执行、跨节点文件拉取、VCPLog 按 `deviceName` 离线补发 |
| 变量与上下文管线 | `modules/messageProcessor.js`, `modules/context/` | Agent/Tar/Var/Sar 展开、结构化上下文编排与 Token 预算裁剪 |
| 多协议与渠道路由 | `routes/protocolBridge.js`, `modules/modelProvider/`, `modules/semanticModelRouter.js` | OpenAI/Responses/Anthropic/Gemini 统一桥接、VMP 多渠道绑定与语义选模 |
| 双曲记忆与冷库 | `KnowledgeBaseManager.js`, `RiverMemoEngine.js`, `modules/nativeColdKnowledge.js` | RiverMemo V5/V6.1 双曲召回、Memory Threads 与 Vexus 原生冷知识库 |
| 管理面板前后端 | `adminServer.js`, `AdminPanel-Vue/`, `routes/adminPanelRoutes.js`, `routes/admin/` | Vue 3 面板自愈构建与 33 个域级管理 API 路由 |
| 容器与进程编排 | `ecosystem.config.js`, `Dockerfile`, `docker-compose.yml` | PM2 双进程（`vcp-main` + `vcp-admin`）与容器化挂载策略 |

## 代码映射

| 符号/文件 | 类型 | 位置 | 作用 |
|-----------|------|------|------|
| `startServer` | 函数 | `server.js` | 主进程生命周期启动编排与端口门控 |
| `bootstrapTrust` | 函数 | `modules/trustRuntime.js` | 启动期自举加载 `VCPSafe` 本地信任保险库与 `config.env` |
| `createLocalHumanTool` | 函数 | `modules/localHumanTool.js` | 构建 `PORT + 2` 独立外部工具与 `WorkflowEngine` 监听器 |
| `PluginManager` | 类/单例 | `Plugin.js` | 六类插件注册、审批拦截、远程转发与生命周期分发 |
| `manifestContractCompiler` | 模块 | `modules/manifestContractCompiler.js` | `plugin-manifest.json` → `{{Inf*}}` / `{{InfCatalog}}` / JSON Schema 纯函数编译器 |
| `ChatCompletionHandler` | 类 | `modules/chatCompletionHandler.js` | 对话请求全生命周期主编排器 |
| `KnowledgeBaseManager` | 类/单例 | `KnowledgeBaseManager.js` | 热向量库、`ContextBridge` 与 Rust Vexus 单写者协调总控 |
| `RiverMemoEngine` | 类 | `RiverMemoEngine.js` | 双曲几何浪潮传播、场投影预算与动态虫洞召回引擎 |
| `NativeColdKnowledge` | 类/单例 | `modules/nativeColdKnowledge.js` | 基于 `rust-vexus-lite` 的大规模原生冷知识库管理器 |
| `initialize` | 函数 | `WebSocketServer.js` | 四通道 WebSocket 实时与分布式桥初始化 |
| `fetchFile` | 函数 | `FileFetcherServer.js` | 工具执行前的跨节点文件透明解析与拉取 |
| `AgentManager` | 类/单例 | `modules/agentManager.js` | `Agent/` 别名映射、缓存与 `agent_map.json` 热监听 |
| `DynamicToolRegistry` | 类/单例 | `modules/dynamicToolRegistry.js` | 动态工具注册、语义匹配与 `{{VCPDynamicTools}}` 按需注入 |

## 约定

- **扁平根目录**：运行时目录保持根层扁平，按模块职责直接定位根文件或 `modules/`、`routes/`。
- **信任与配置分层**：6 项核心安全凭据托管于 `VCPSafe/` 本地信任保险库（首次部署由 `scripts/init-local-trust.js` 初始化）；常规运行参数来自 `config.env`（模板 `config.env.example`），插件可在各自目录覆盖私有配置。
- **插件契约单真源**：插件契约文件固定为 `plugin-manifest.json`（禁用态为 `.json.block` 后缀），由 `manifestContractCompiler.js` 同源派生提示词说明书与原生 JSON Schema。
- **六种插件类型**：`static`、`messagePreprocessor`、`synchronous`、`asynchronous`、`service`、`hybridservice`。
- **双轨工具协议**：原生支持使用中文分隔符 `「始」「末」` 的 `<<<[TOOL_REQUEST]>>>` 文本协议，同时经 `modules/nativeToolLoop.js` 原生支持标准 Function Calling。
- **变量系统**：支持 `{{Agent*}}`、`{{Tar*}}`、`{{Var*}}`、`{{Sar*}}` 四类自定义变量以及 `{{VCP*}}`、`{{Inf*}}` 动态契约占位符。
- **多运行时协同**：Node.js + Python + Rust 混合架构，`rust-vexus-lite` 提供核心双曲与向量算子。
- **回归测试与现场验证**：`tests/` 目录承载 `node --test` 核心回归单测集，涉及插件与上游联动的功能须结合真实运行时日志闭环验证。

## 开发规范与关键守则

- 核心凭据交由 `VCPSafe` 本地信任保险库管理，业务密钥写入未纳入版本控制的 `config.env` 或插件级 `config.env`。
- 运行期产生的数据目录（`dailynote/`、`image/`、`VectorStore/`、`VCPSafe/`、插件 `state/`）均按运行时 I/O 边界对待，修改前确保具备备份或幂等回退路径。
- 扩展 `plugin-manifest.json` 字段前先核对 `Plugin.js` 与 `modules/manifestContractCompiler.js` 的消费契约，保持四态投影兼容。
- 启用 `.json.block` 插件前先核验其目录内的 `config.env.example` 与外部依赖就绪状态。
- 涉及命令或脚本执行的路径须遵循 `PowerShellExecutor` / `protectedToolArgs.js` 的参数约束、保险库防穿透与审批门禁规范。

## 常用命令

```bash
# 依赖安装
npm install
pip install -r requirements.txt

# 构建 Rust N-API 向量引擎与 Vue 管理控制台
cd rust-vexus-lite && npm run build && cd ..
node scripts/ensure_admin_panel.js

# 初始化配置与本地信任保险库
cp config.env.example config.env
node scripts/init-local-trust.js

# 启动运行
node server.js                   # 启动主进程（PORT 与 PORT+2）
node adminServer.js              # 启动独立管理面板进程（PORT+1）
pm2 start ecosystem.config.js    # PM2 生产双进程模式（vcp-main + vcp-admin）

# 核心回归测试
node --test tests/*.test.js
```

## 📖 深度学习资源

**首次接触 VCPToolBox：**
1. [docs/DOCUMENTATION_INDEX.md](./docs/DOCUMENTATION_INDEX.md) — 全景文档总索引
2. [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — 双进程三端口架构与启动序列
3. [docs/PLUGIN_ECOSYSTEM.md](./docs/PLUGIN_ECOSYSTEM.md) — 六类插件生态完整规范

**开发新功能：**
1. [docs/VCP同步异步插件开发手册.md](./docs/VCP同步异步插件开发手册.md) — 插件开发全流程教程
2. [docs/INF_MANIFEST_CONTRACT_SSOT.md](./docs/INF_MANIFEST_CONTRACT_SSOT.md) — Inf 同源四态工具契约与正向提示词规范
3. [docs/FEATURE_MATRIX.md](./docs/FEATURE_MATRIX.md) — 核心功能入口与配置对照矩阵
4. [docs/FILE_INVENTORY.md](./docs/FILE_INVENTORY.md) — 全仓文件职责总账

**记忆与双曲向量系统：**
1. [docs/VCP记忆管理系统.md](./docs/VCP记忆管理系统.md) — 记忆系统上手与日常运维指南
2. [docs/MEMORY_SYSTEM.md](./docs/MEMORY_SYSTEM.md) — RiverMemo / TagMemo / Memory Threads 源码架构
3. [docs/RUST_VECTOR_ENGINE.md](./docs/RUST_VECTOR_ENGINE.md) — `rust-vexus-lite` 单写者与双曲几何引擎
4. [docs/TDB_COLD_KNOWLEDGE_BASE.md](./docs/TDB_COLD_KNOWLEDGE_BASE.md) — Vexus 原生冷知识库指南

**运维、路由与分布式：**
- [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) — `VCPSafe` 信任保险库与配置参数详解
- [docs/OPERATIONS.md](./docs/OPERATIONS.md) — 双进程部署、托管浏览器与故障排查
- [docs/API_ROUTES.md](./docs/API_ROUTES.md) — 三端口 HTTP/SSE 端点与 33 域管理路由
- [docs/ADMINPANEL_DEVELOPMENT.md](./docs/ADMINPANEL_DEVELOPMENT.md) — `AdminPanel-Vue` 开发与自愈构建指南
- [docs/DISTRIBUTED_ARCHITECTURE.md](./docs/DISTRIBUTED_ARCHITECTURE.md) — 分布式节点协议与跨节点文件拉取
