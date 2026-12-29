# modules 目录知识库

## 概览

`modules/` 存放被 [`server.js`](../server.js)、[`adminServer.js`](../adminServer.js)、路由层与插件总控复用的后端内部编排模块，采用 CommonJS 导出（`module.exports`），按职责承载对话管线、工具契约与双轨循环、双曲记忆协调、多渠道模型绑定、JEV 语义套件、本地信任保险库及外部工作流引擎。

## 快速定位

### 1. 对话主链、变量与上下文编排

| 模块 / 子目录 | 职责 |
|--------------|------|
| `chatCompletionHandler.js` | 对话请求全生命周期主编排器（幂等回放缓存、RAG 块刷新、预处理、选模、上游重试与工具循环衔接） |
| `messageProcessor.js` | 多阶段变量替换（`Agent`/`Tar`/`Var`/`Sar`）、静态与 `{{Inf*}}` 占位符展开、`messagePreprocessor` 调度 |
| `context/` | 结构化上下文管线子目录（`contextPipeline.js`、`contextStructure.js`、`contextLens.js`、`contextTypes.js`、`tavernRoles.js`） |
| `handlers/` | 流式/非流式响应处理器与结算器（`streamHandler.js`、`nonStreamHandler.js`、`interactionCompletion.js`） |
| `roleDivider.js` | `<<<[ROLE_DIVIDE_*]>>>` 标签解析，将单条消息拆分为多角色对话序列 |
| `contextBudget.js` / `contextManager.js` | 多模态与文本上下文 Token 预算估算及优先级裁剪守卫 |
| `finalContextStore.js` | 保存最近发往上游模型的最终请求报文快照供面板观测复盘 |
| `agentManager.js` / `toolboxManager.js` / `tvsManager.js` / `sarPromptManager.js` / `foldProtocol.js` | 四类自定义变量注册表（含热更新监听）与语义折叠协议构建器 |
| `reasoningContentAdapter.js` / `geminiContextImages.js` / `markdownDataImageGuard.js` / `streamUsageOption.js` / `vcpIntentContext.js` | 跨模型推理字段适配、Gemini 内联图像桥接、Markdown Base64 膨胀守卫、流式用量统计与请求级意图上下文 |

### 2. 工具契约、双轨循环、审批与外部工作流

| 模块 / 子目录 | 职责 |
|--------------|------|
| `manifestContractCompiler.js` | `plugin-manifest.json` → M0 `{{InfCatalog}}`、M1 路由卡、M2 `{{Inf*}}` 说明书、M3 JSON Schema 同源纯函数编译器 |
| `dynamicToolRegistry.js` / `dynamicToolSemantics.js` | 动态工具分类缓存、语义相似度检索与 `{{VCPDynamicTools}}` 按需注入 |
| `vcpLoop/` | VCP 文本工具循环子目录（`toolCallParser.js`、`toolMarkerFuzzyMatcher.js`、`toolExecutor.js`、`protocolCorrection.js`、`breakpointCompaction.js`、`breakpointCompactionPrompt.js`、`handoffGate.js`、`projectHome.js`） |
| `nativeToolLoop.js` / `nativeToolResultMedia.js` / `nativeToolDebug.js` / `pluginBridgeRegistry.js` | 原生 Function Calling 工具回路、多模态回执转译与托管桥接 Profile 注册表 |
| `toolApprovalManager.js` | Human-in-the-loop 工具审批状态机，规则持久化于 `toolApprovalConfig.json` |
| `toolResultNormalizer.js` / `toolResultBatch.js` / `toolResultPrivacyGuard.js` | 工具返回结果统一信封化、批处理聚合与敏感路径/凭据脱敏守卫 |
| `toolCallRecordStore.js` / `toolCallRecordInternalFilter.js` / `toolLifecycleVcpInfo.js` | 工具调用全量持久化审计账本与 `VCPInfo` 实时生命周期通知 |
| `localHumanTool.js` / `humanCatalogBuilder.js` / `humanToolRequest.js` / `humanToolToken.js` | `PORT + 2` 独立外部工具监听器、动作级白名单守卫与目录 ETag 构建器 |
| `workflowEngine.js` | 服务端有向无环图（DAG）多步工具与回环 LLM 工作流编排引擎 |
| `agentDelegationBudget.js` / `agentClock.js` / `asyncResultStore.js` | 多智能体两阶段委托预算、逻辑时钟与异步插件回调存储 |

### 3. 记忆协调、原生冷库、Memory Threads 与 JEV 套件

| 模块 / 子目录 | 职责 |
|--------------|------|
| `knowledgeBase/` | `KnowledgeBaseManager` 核心子模块群（`databaseCoordinator.js`、`indexRepository.js`、`ingestionPipeline.js`、`searchService.js`、`fileWatcher.js`、`diaryMetadataCache.js`、`tagConsistencyService.js`、`riverFixCatalog.js`、`memoryProfiler.js`、`lightMemoAdmission.js`、`memoConfig.js`、`textPreprocessor.js`、`vectorCodec.js`） |
| `nativeColdKnowledge.js` / `coldKnowledgeStore.js` / `coldLegacyReader.js` / `coldLegacyArchive.js` | Vexus 原生冷知识库运行时管理器及旧版冷库平滑迁移读取层 |
| `memoryThread.js` / `memoryThreadBackend.js` / `memoryThreadFrontier.js` / `memoryThreadArchive.js` / `memoryThreadConfig.js` | 跨会话持久记忆线索（Memory Threads）前沿追踪与归档引擎 |
| `tagmemoV10/` | TagMemo V10 不可变图快照与 River 可观测性辅助模块（`immutable.js`、`riverObservability.js`） |
| `associativeDiscovery.js` / `lightMemoInvestigation.js` / `contextEmbeddingInput.js` / `embeddingTokenBudget.js` / `tdbStartupMigration.js` | 跨日记联想发现、LightMemo 调查、嵌入输入清洗、Token 预算与 TDB 启动自动迁移 |
| `jevClient.js` / `jevScorer.js` / `jevFoldFilter.js` / `jevRiverReranker.js` / `jevRerankBudget.js` / `jevContextPruner.js` / `jevToolReview.js` / `jevToolCallExp.js` / `jevThirdPartyRegistry.js` | JEV 语义评分、折叠块过滤、RiverMemo 二次重排、上下文精简、工具审批风险评估与第三方提示词注册中心 |

### 4. 模型供应、信任安全、分布式与系统设施

| 模块 / 子目录 | 职责 |
|--------------|------|
| `modelProvider/` | 多供应商模型渠道层（`providerRegistry.js`、`hostRequestBinding.js`、`catalogCoordinator.js`、`catalogRefresh.js`、`catalogSelection.js`、`modelCatalog.js`、`applicationPolicy.js`、`providerTransport.js`、`providerErrors.js`） |
| `semanticModelRouter.js` / `multiModalConfigStore.js` | `VCPModelAuto` 语义选模路由器与多模态配置热加载仓库 |
| `localTrustVault.js` / `trustRuntime.js` / `protectedToolArgs.js` / `sensitiveEnv.js` / `pluginCallbackCredential.js` | `VCPSafe` 本地信任保险库管理、启动自举、工具参数防穿透守卫、环境变量白名单与回调凭据校验 |
| `inputAudit.js` / `payloadLimits.js` / `safeFilePath.js` / `safeZipExtractor.js` / `captchaDecoder.js` | 输入审计、请求体大小上限、安全路径校验、防滑移解压与管理员验证码解码 |
| `vcpLogReplayManager.js` / `nodeToolScope.js` / `distributedMusicDiarySync.js` | `VCPLog` 按 `deviceName` 离线补发状态机、分布式节点工具作用域隔离与音乐日记同步 |
| `browserRuntimeManager.js` / `browserNotificationTicket.js` | 托管 Chromium 浏览器实例池与通知票据管理 |
| `SSHManager/` / `LogMonitor/` / `logger.js` / `dotenvPatch.js` | 跨插件 SSH 连接池服务、日志异常监控、主日志流重定向与 dotenv 解析补丁 |

## 约定与开发准则

- **CommonJS 模块边界**：仓库未开启 `"type": "module"`，新增内部模块统一使用 `module.exports`；若需消费纯 ESM 第三方包（如 `node-fetch`），采用异步 `import()` 动态加载并在启动期预热。
- **状态单真源访问**：访问 Agent 映射、动态工具表、信任凭据、多模态配置或模型渠道时，始终通过对应 Manager / Runtime 的公开接口读写，保持热监听与缓存一致性。
- **可观测错误边界**：文件监听、后台迁移与网络调用内部须捕获异常并输出带模块前缀的结构化日志，受 `DebugMode` 控制详细追踪输出。
- **信任边界零穿透**：任何接受外部或模型参数并触及文件系统、环境变量或子进程的模块，须接入 `protectedToolArgs.js` / `trustRuntime.js` 守卫，确保 `VCPSafe` 目录与核心凭据对外不可见。
