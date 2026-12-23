# Bilibili 内容获取插件 (VCP)

本插件是针对强大的 AI 工具箱项目 [VCPToolBox](https://github.com/lioensky/VCPToolBox) 中原有的 B 站字幕插件进行的加强版。

**核心定位**：直接替换原有的 B 站插件即可获得更丰富的功能，无需额外配置改动。

**v2.6.2**：番剧单集按 PGC 的 CID 匹配合集分 P，不再默认 P1；时长优先使用 PGC 单集时长，字幕与视觉取样使用目标 CID。回执保留原始单集链接，便于续读。
**v2.6.1**：支持官方番剧单集链接 `https://www.bilibili.com/bangumi/play/ep29262` 及同类短链落点。通过 PGC 元数据精确查找目标集的 BV，之后走原有视频获取流程；有 BV 不代表一定能获取受限媒体。裸 `ep<id>` 仍指课堂。


**v2.6.0 核心变化**：正式接入 B 站课堂（`cheese` / `pugv`）。① 链接路由：新增 `cheese/play/ss<id>`、`cheese/play/ep<id>` 识别，兼容 `www` / `m` / `b23.tv` / `bili2233.cn` 短链家族落点与第三方搜索页内嵌链接，也支持直接传 `ss<id>` / `ep<id>` 简写；原有 BV / av / `?p=N` 逻辑不变。② `ss<season_id>` 课程季：返回课程标题、副标题、UP 主与 MID、总课时数、购买/有效期、观看进度（ep_id/标题/进度秒数）与完整课时目录（序号/ep_id/时长/试看或需购/标题），并给出 `ep<ep_id>` 调用指引。③ `ep<ep_id>` 单节课时：通过 `/pugv/view/web/season?ep_id=` 取课程上下文与目标课时 aid/cid/标题/时长/封面；未购买且非试看课时返回人话提示；站方 `/x/player/wbi/v2` 无字幕时自动复用 SenseVoiceSmall ASR，缓存按 `ep_<ep_id>_<cid>` 落盘。④ 拉音：`/pugv/player/web/playurl` 强制仅支持 `fnval=16`（DASH），DASH 最低码率音频优先并遍历全部 `backupUrl`；实测海外 `cosov` / `akam` 节点会 567/403，自动把 host 替换为国内 UPOS 镜像 `upos-sz-mirrorcos` / `ali` / `hw` / `08c`（保持路径与签名 query 不变）；试看课时若 fnval=16 响应内给 `durl` 则自动消费。⑤ 安全边界：超 35 分钟课时跳过单次 ASR 防 60s 超时；无 videoshot 雪碧图时短课时走 pugv 视频流抽帧、长课时降级封面，绝不崩溃；CDN 下载仍只用干净三头。

**v2.5.0 核心变化**：无字幕视频新增**四级字幕源最后兜底 ASR 语音转写**。① 触发边界严格：仅 `need_subs` 为真且站方 CC 字幕、AI 字幕、AI 总结转写全部为空时触发，有字幕视频零额外开销；② 默认模力方舟 OpenAI 兼容接口 `SenseVoiceSmall`（14:18 / 3.27 MB 音频单次直传，免切片，稳落 60s 同步超时内），`ASR_API_URL` / `ASR_API_KEY` / `ASR_MODEL` 走现有 `get_config_priority` 读取，无 Key 静默跳过；③ 拉音暗坑已绕开：DASH 最低码率音频（含全部 `backupUrl`）优先，全部失败自动回退 `fnval=1, qn=16` 的 `durl` 低清流，CDN 下载只用 `User-Agent` / `Referer` / `Accept` 干净三头（不带 Cookie / Origin），ffmpeg 转 16kHz 单声道 32k MP3 后上传，转写完成即清理临时文件；④ 文本清洗 SenseVoice 偶发的情绪/事件 emoji（😊 🎼 等），回执标注 `【字幕来源：ASR语音转写（SenseVoiceSmall）】`，兼容现有超长截断与 `sub_range` 续读；⑤ 按 `bvid+cid` 落盘轻量本地缓存（`.asr_cache/`，已忽略），二次调用或续读不重复拉流转写；任意环节异常优雅降级为「未获取到字幕内容」。

**v2.4.4 核心变化**：短链解析从「写死 `b23.tv` 单域名白名单」升级为「按重定向落点判定」的通用能力。① 入口不再依赖单一域名：自动识别 B 站全部短链家族（旧版 `b23.tv`/`b23.ws`、新版 `bili2233.cn`/`bili22.cn` 等），无协议头时自动补 `https://`；② 跟随 302 落点后通用提取 `/video/BVxxx` 或 `?bvid=BVxxx` 与 `?p=N`，拼回规范长链（落点无 BV 则原样返回落点）；③ 裸 BV / 含 BV 长链 / av 号走早退分支，实测 **1.89 µs/次、`requests.get` 调用次数 0**，端到端比短链少 0.38–0.45s（正好一次重定向往返）；④ 安全闸门：仅当待请求 host 的注册域主干以 `b23`/`bili` 开头才发起探测，`b23.tv.evil.com`、`notbilibili.com`、`127.0.0.1`、`169.254.169.254` 等一律不发请求（防 SSRF 与无谓延迟）；⑤ 夹带前后中文文案的短链仍能准确抠出并裁剪尾部标点。真机实测 `https://bili2233.cn/jJwa2wE` → `BV1J5yAziEPh`、`https://b23.tv/geT0qY3` → `BV1YFk9zcEZ7`，均插件自主解析并正常出分镜网格。

**v2.4.2 核心变化**：轨 2（DASH 双核智能分镜）修复两个实测缺陷。① **抗水印黑屏/白屏废帧过滤**：新增 `is_border_tolerant_waste_frame()`，裁去四边各 13% 的水印/角标边带后只看中心主体区（非黑像素占比 < 4%，或中心区 95 分位亮度 < 22 且最大通道标准差 < 6.0，并对称覆盖纯白屏），纯 NumPy + `np.float32`，角落白字水印再也撑不破阈值；命中后先在同段内前移取最近有效帧，整段皆黑（如片尾淡黑尾幕）则直接剔除并在回执记「已跳过 N 帧黑屏/水印尾帧」，全片皆黑的极端素材保底仍输出 1 帧。② **竖屏末行 DP 装箱死区治理**：行候选新增「死区面积 / 填充率 / 同行格高落差」度量与紧凑等高行（档位对齐）候选，DP 评分对低填充行与末行垂直死区施加惩罚，最终对仍不达标的低填充行做等宽等高对齐并上移后续行；画布高度紧贴所有格子实际最大 `py+ph`，底部音频包络条无缝衔接。实测 BV1NRkbz7EjM（55s 竖屏 3D 动画）：末行填充率 79% → 100%、整图填充率 100%、片尾 00:54 水印黑屏格消失（11 格 → 10 格），横屏高密分镜（BV14kCgziEbV）逐行布局与 v2.4.1 完全一致。

**v2.4.1 核心变化**：轨 1（videoshot 雪碧图）AKS 选帧新增注意力融合——无额外网络开销透传 pbp 原始 `events.default` 热度曲线与去重合并前的弹幕时间戳，按候选帧 ±3s 高斯核对齐并各自归一化到 [0,1] 后，以 pbp 0.16 + 弹幕密度 0.16（合计 0.32）的受控权重叠加到 HSV 视觉变化分上；新增平滑渐变/大面积高饱和单色过渡帧温和降权（0.55~0.75，绝不硬删），使人物登场、多人合影等多主体高结构画面在局部竞争中优先胜出。`danmaku_num=0` 时不发起任何额外弹幕分段抓取，平滑退化为 pbp + HSV；16/12 格上限与 Post-AKS Max-Gap 兜底保持不变。

**v2.4.0 核心变化**：轨 1（videoshot 雪碧图）换装无模型版 AKS 递归判定二分（Judge-and-Split）选帧 + Post-AKS Max-Gap 安全兜底，输出视觉变化高密段；轨 1 彻底禁用 160×90 压缩图的 inkFraction 放大建议（消除 JPEG 振铃误报）；轨 2（DASH 双核）静止镜头最大跨度改为动态计算并引入 FREE 预算补帧，慢镜/连续运镜不再出现 >20s 盲区。

**v2.3.0 核心变化**：新增纯 Python 视觉分镜引擎 `vision_engine.py`（NumPy + Pillow 实现，逆向并融合 dsh-video-storyboard 与 dsh-video-vision 两套无模型算法）——
HSV 环形色差 + 运动补偿 + 5 类跳变过滤 + 保序 DP 装箱 + 音频包络 + 雪碧图智能筛帧。
视觉入口仍是统一的 `snapshots`（零模式爆炸）：
`cover`（封面）/ `all`（全片分镜网格）/ `45-49`（区间网格）/ `10,60`（单点高清帧）。
字幕带来源标注与区间续读，长字幕不再静默截断。
**默认音画同出**：不传 `snapshots` 时，默认同时返回字幕与 1 张全片分镜网格（有雪碧图的长视频走轨 1 零流带宽秒出，不受时长限制；仅无雪碧图且 >5 分钟的视频回退纯文本防超时）。如需纯文本请显式传 `snapshots="none"`。

## 功能与相比原版的加强点
- **B 站课堂（cheese/pugv，v2.6.0）**：支持 `ss<season_id>` 课程季目录与 `ep<ep_id>` 单节课时；短链自动识别课堂落点；单节拉 DASH 音频 + ASR 兜底；未购提示与视觉降级。
- **视频标识兼容**：支持 BV 号、旧式 `av` 号、B 站完整链接与 B 站短链家族（`b23.tv` / `b23.ws` / `bili2233.cn` 等，按重定向落点自动解析为规范 BV 号，兼容夹带文案与尾部标点）；旧式 `av` 号会先通过 B 站接口解析为当前 BV 号。
- **多P分P支持**：URL 中的 `?p=N` 参数自动识别，获取对应分P的 CID，必要时回退到 pagelist API，字幕/弹幕/快照均为指定P的内容。
- **视频元数据**：获取视频的标题和作者信息。
- **字幕提取**：多源降级策略（CC字幕 > WBI Player API > AI Summary API > ASR 语音转写兜底），支持指定语言代码，未指定时按优先级自动选择：ai-zh > zh-CN > zh-Hans > 第一个可用语言。ASR 兜底仅在 `need_subs` 为真且前三源全空时触发，详见下方「ASR 语音转写兜底」。
- **带时间戳的弹幕与热门评论**：弹幕先读取当前分P全部可用分段，去重合并后按指定上限等概率随机采样，按视频时间排序返回。每条附带播放时间 `[MM:SS]`，超过一小时使用 `[HH:MM:SS]`；合并项附带时间范围与条数，时间字段无效时显示 `[时间未知]`。热门评论按点赞排序。
- **高能进度条**：自动获取视频中弹幕最集中的时间点及热度值，帮助 AI 快速定位精彩内容。
- **统一视觉取样（v2.3.0）**：一个 `snapshots` 参数覆盖全部看图需求，由传入值自动路由粒度：
  - `"cover"` → 高清封面原图。
  - `"all"` / `"overview"` → **全片分镜网格**：1 张图内含全部取样格，每格烧入格号与 `[MM:SS]` 角标。
  - `"45-49"` / `"0-300"` → **区间分镜网格**：指定时间段按切点取样拼成 1 张图。
  - `"10,60,120"` → **单点抽帧**：普通视频和番剧默认从视频流取帧（最高 1080P），在图床保留原图，给模型的 JPEG 预览等比缩至长边 960 像素以内。`hd_snapshot=true` 直接附原图，`false` 优先取进度条预览帧。视频流抽帧失败时尝试回退到预览帧，回执标明实际时间和尺寸。课堂沿用独立的取样策略。
  - `"none"` → 显式禁用画面，仅返回文本。
- **回执头视觉概览**：附带「最长未采样空档」「视觉变化高密段」「建议 zoom 格」，可直接照 `snapshots="a-b"` 续看，或按建议秒数传 `hd_snapshot=true` 精看。
- **双轨视觉后端（v2.3.0）**：
  - **短片 / 短区间 / 无雪碧图 → DASH 深核分镜**：单次 ffmpeg 管道解出 96×54 扫描流，同帧派生 64×36（HSV/运动补偿）与 96×54（12×7 空间分块）特征；切点链按 粗扫 → 极静补刀 → 爆点细扫 → 装一屏合并 → 闪光打标 五阶段编排，再经亮度归一/黑边补偿、0.4s 叠化检测、5% 施密特滞回档位、`UNIT=840` 保序行级 DP 装箱；v2.4.0 新增动态静止镜头最大跨度（`min(12, max(4, duration/6))`）与 FREE 预算补帧，慢镜视频也能稳定覆盖全片；v2.4.2 新增裁边 13% 的抗水印黑屏/白屏废帧判据（段内前移替换 / 整段剔除）与竖屏末行死区治理（行死区惩罚 + 末行等档对齐），末行填充率与整图填充率写入回执；底部叠加同轴音频包络条（全静音时跳过）。
  - **长片总览 → 雪碧图智能筛帧（v2.4.1 AKS）**：零视频流带宽，剔除黑屏/低方差废帧，按逐帧 HSV 视觉变化分（融合 pbp 高能曲线 + 弹幕时间密度注意力，并对平滑渐变/大面积单色过渡帧温和降权）做递归 Judge-and-Split 选帧 + Max-Gap 兜底，消灭重复格与黑尾屏；输出视觉变化高密段（与轨 2 格式对齐）。
- **单次 ffmpeg 批量抽帧**：区间取样用一次连接完成全部帧，规避 B 站 CDN 对同 IP 高频 range 请求的 403 限流，实测提速 8.7 倍。
- **绝不硬拉 4K**：扫描档取 240~480P，精看档上限 1080P，按用途分流。
- **图片直送模型**：快照以 Base64 内联进多模态 `image_url`，不依赖图床外链，规避下游网关 SSRF 拦截。
- **零新增外部依赖**：分镜引擎只用 `numpy` + `Pillow`；未装 `numpy` 时自动平滑回退到等距网格（不报错），不引入 yt-dlp / Node 子进程。
- **分类存储**：截图按 BV 号建立子目录存放。
- **搜索功能**：支持关键词搜索视频或 UP 主（基于 WBI 签名认证）。
- **UP 主视频列表**：支持获取指定 UP 主的所有投稿视频（按发布时间倒序）。

## 安装与替换

1. 将本目录下的所有文件复制到你的 VCP 项目的 `Plugin` 目录下。
2. 确保安装了依赖项：`pip install requests Pillow numpy`（`numpy` 可选：缺失时自动回退等距网格，不会报错）。
3. 在 `config.env` 中配置你的 `BILIBILI_COOKIE`。

### ASR 语音转写兜底（v2.5.0）

无字幕视频（站方 CC / AI 字幕 / AI 总结转写全空）在 `need_subs` 为真时会自动调用 ASR。配置项（写入插件目录 `config.env`，权限建议 `600`，该文件已被 `.gitignore` 忽略，**严禁入库**）：

| 配置项 | 说明 | 默认 |
|--------|------|------|
| `ASR_API_URL` | OpenAI 兼容 `/v1/audio/transcriptions` 地址 | `https://api.moark.com/v1/audio/transcriptions` |
| `ASR_API_KEY` | Bearer 密钥；未配置时静默跳过 ASR 兜底 | 无 |
| `ASR_MODEL` | 转写模型 | `SenseVoiceSmall` |
| `ASR_DOWNLOAD_TIMEOUT` | 音频下载阶段总超时预算（秒） | `60` |
| `ASR_DASH_PHASE_BUDGET_SEC` | DASH 纯音频下载阶段预算（秒） | `25` |
| `ASR_TRANSCODE_TIMEOUT` | FFmpeg 转码超时（秒，兼容 `ASR_FFMPEG_TIMEOUT`） | `45` |
| `ASR_REQUEST_TIMEOUT` | ASR 接口请求/响应超时（秒，兼容 `ASR_API_TIMEOUT`） | `90` |
| `ASR_CDN_USE_OVERSEAS` | `ASR_CDN_HOSTS` 为空时是否优先使用海外默认 CDN 节点（`true`/`false`） | `false`（国内默认） |
| `ASR_CDN_HOSTS` | 自定义 B 站 CDN 节点域名（逗号分隔）；为空时按 `ASR_CDN_USE_OVERSEAS` 选择国内/海外默认，非空时优先按顺序尝试并在失败时回退默认节点 | 空 |

实现要点：
- **拉音链路**：DASH 最低码率音频（含全部 `backupUrl` + 镜像回退）优先，支持通过 1 字节 Range 探测获取大小并在 `>= 4MB` 时开启 Range 分片并发下载，同时对单候选设置超时上限避免单个慢节点耗尽预算；全部失败自动回退 `fnval=1, qn=16` 的 `durl` 低清流。CDN 下载仅带 `User-Agent`、`Referer: https://www.bilibili.com/`、`Accept: */*`，不带 Cookie / Origin。
- **v2.7.0 转码与超时**：安装 `httpx>=0.27,<1`。宿主 180s，单次 ASR 预算 150s，下载截止于第 60s，转码截止于第 90s（FFmpeg 最多 45s，16kHz 单声道 32kbps MP3）。连接/写入/读取分别为 8/45/90s，另按剩余时间取消请求。失败回执附阶段和耗时，不自动重发；临时音频用后清理。
- **文本与格式**：清洗 SenseVoice 控制标签与情绪/事件 emoji；回执来源标注 `【字幕来源：ASR语音转写（SenseVoiceSmall）】`；按字符数在视频时长内分配估算时间戳，兼容现有超长截断与 `sub_range` 续读。
- **本地缓存**：按 `bvid+cid` 落盘到 `.asr_cache/<bvid>_<cid>.json`（目录已忽略），同一无字幕视频二次调用或续读直接命中，不重复拉流转写。

### B 站课堂（cheese / pugv，v2.6.0）

| 输入 | 行为 |
|------|------|
| `ss7344` / `https://www.bilibili.com/cheese/play/ss7344` / 指向课堂的 `b23.tv` 短链 | 返回【课程信息】+ 完整【课时目录】+ `ep<ep_id>` 调用指引 |
| `ep279605` / `https://m.bilibili.com/cheese/play/ep279605` | 返回课程上下文 + 单节标题/时长/封面 + 字幕（站方无则 ASR 转写） |

要点：
- **链接路由**：`cheese/play/ss<id>`、`cheese/play/ep<id>` 兼容 `www.bilibili.com`、`m.bilibili.com`、`b23.tv`、`bili2233.cn` 等短链家族落点；短链落到第三方搜索页时也会从查询参数里 unquote 出课堂链接；直接传 `ss<id>` / `ep<id>` 简写同样生效。原有 BV / av / `?p=N` 逻辑不受影响。
- **课程季目录**：包含课程标题、副标题、UP 主与 MID、总课时数（以实际 `episodes` 数量为准，并标注课程页 `ep_count` 差异）、购买/有效期状态、当前观看进度（`ep_id` / 标题 / 进度秒数）；目录每行给出序号、`ep_id`、时长、试看/需购/已购状态与标题。
- **单节课时**：`/pugv/view/web/season?ep_id=<id>` 获取课程上下文与目标课时 `aid`/`cid`；未购买且非试看课时直接返回清晰的购买提示（不再裸报错）。
- **拉音**：`/pugv/player/web/playurl` 实测只支持 `fnval=16`（DASH），`fnval=1/0`、`platform=html5` 均返回 `-400 not dash`，因此课堂不做单独的 durl 回退请求。DASH 音频按最低码率优先并遍历全部 `backupUrl`；对 `upos-sz-mirrorcosov` / `upos-hz-mirrorakam.akamaized.net` 等海外节点，保持路径与签名 query 不变，仅替换 host 为 `upos-sz-mirrorcos` / `ali` / `hw` / `08c` 国内镜像。试看课时若 `fnval=16` 响应内直接给 `durl`，会消费同一响应里的 `durl`。CDN 下载仍只用 `User-Agent` / `Referer` / `Accept` 干净三头，不带 Cookie / Origin。
- **字幕与缓存**：优先查 `/x/player/wbi/v2`（实测付费课堂通常 0 条字幕），无字幕自动触发 SenseVoiceSmall ASR；缓存键为 `ep_<ep_id>_<cid>`，二次调用直接命中。
- **超长课时保护**：单次同步调用上限 60s，超过 35 分钟的课时跳过单次 ASR，回执说明原因并给出降级/分段建议，避免整单卡死。
- **视觉采样**：探测 `x/player/videoshot`（课堂只需 `aid`+`cid`，`bvid` 传空即可）。有雪碧图走既有雪碧图链路；无雪碧图时短课时（≤10 分钟）走 pugv 视频流抽帧，长课时降级返回封面并明确提示，绝不崩溃。
- **凭据防线**：密钥仅从 `config.env` / 环境变量读取；日志、报错、回执与 `.asr_cache` 均不写入 `BILIBILI_COOKIE`、`ASR_API_KEY` 或 `/pw=`，异常文本会二次脱敏，CDN 下载不带 Cookie。

- **`PROJECT_BASE_PATH`**: 插件运行的基础路径，自动定位 `image` 目录。如在 VCP 中调用，视频快照保存在后端根目录下的 `image\bilibili\视频名称` 文件夹；手动运行则保存在本插件的 `image\bilibili\视频名称` 文件夹下。

### ffmpeg 依赖（HD 高清截图功能）

HD 截图功能需要 ffmpeg 环境，插件按以下优先级自动查找：
1. **项目内置**：`VCPChat/bin/bin/ffmpeg.exe` 或 `VCPToolBox/bin/ffmpeg.exe`（相对路径自动定位，不依赖项目安装位置）
2. **系统 PATH**：宿主机全局安装的 ffmpeg
3. **Docker 容器内**：通过 `apk add ffmpeg` 安装

未找到 ffmpeg 时 HD 功能自动降级到雪碧图裁切，不影响其他功能。

## AI 调用工具说明

### 1.1 BilibiliFetch
**说明**: 调用此工具获取 Bilibili 视频信息（标题、作者）、字幕、热门弹幕、热门评论、高能进度条（弹幕集中的时间点）以及视频特定时间点的快照截图。支持长链接、BV 号、av 号与 B 站短链（`b23.tv` / `bili2233.cn` 等家族，插件自主跟随重定向解析）；v2.6.0 起也支持 B 站课堂 `ss<season_id>` / `ep<ep_id>` 与 cheese 链接。

**调用格式**:
```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」BilibiliFetch「末」,
url:「始」(必需) Bilibili 视频的 URL、BV 号或旧式 av 号（支持 b23.tv / bili2233.cn 等 B 站短链家族）；也支持课堂 `ss<season_id>` / `ep<ep_id>` 简写与 cheese 链接。「末」,
lang:「始」(可选) 字幕语言代码, 例如 'ai-zh' 或 'ai-en'。如果未提供，将默认尝试获取中文字幕。「末」,
danmaku_num:「始」(可选) 弹幕输出组数上限，默认 0，最多 1000。先读取全部可用分段，去重合并后等概率随机采样，最后按视频时间排序。「末」,
comment_num:「始」(可选) 获取热门评论的数量，默认为 0。「末」,
snapshots:「始」(可选) 统一视觉取样入口：'cover' 封面 / 'all' 全片分镜网格 / '45-49' 区间网格 / '10,60' 单点抽帧 / 'none' 仅文本。不传则默认音画同出（字幕 + 1 张全片分镜网格，显式传 'none' 才仅回文本）。「末」,
sub_range:「始」(可选) 字幕续读区间，单位秒，如 '90-180'。字幕超长被截断时回执会给出续读坐标。「末」,
hd_snapshot:「始」(可选) 普通视频和番剧按时间点默认取高清原图（最高 1080P），内联图长边最多 960 像素。精读小字或需要原图附件时传 true；省流量传 false 优先取进度条预览。分镜默认自动选源，true 强制走视频扫描流。「末」,
need_subs:「始」(可选) 是否获取字幕。单点/区间/封面取样时默认 false，'all' 与不传时默认 true；可显式覆盖。「末」,
need_pbp:「始」(可选) 是否获取弹幕热度最高的几个时间点。默认策略同 need_subs。「末」
<<<[END_TOOL_REQUEST]>>>
```

**课堂调用示例**:
```text
# 课程季：返回课程信息 + 完整课时目录（不拉音）
<<<[TOOL_REQUEST]>>>
tool_name:「始」BilibiliFetch「末」,
url:「始」ss7344「末」
<<<[END_TOOL_REQUEST]>>>

# 单节课时：拉 DASH 音频，站方无字幕则 ASR 转写
<<<[TOOL_REQUEST]>>>
tool_name:「始」BilibiliFetch「末」,
url:「始」ep279605「末」
<<<[END_TOOL_REQUEST]>>>
```

**重要提示**：
1. 模型通过 `image_url` 直接看图。展示高清截图时优先用图床原图。仅支持附件引用的客户端可传 `hd_snapshot=true` 获取原图附件。回执也会按实际发送顺序列出图床路径，例如 `图 2（31s）：/images/bilibili/BV…/snapshot_…_31s.jpg`。已配置图床的角色可沿用现有地址中 `/images/` 之前的前缀，拼出完整的 `<img src="…">`。相对路径本身无法直接访问受保护的图床。
2. 字幕会标注来源（B站CC字幕 / B站AI字幕 / B站AI总结转写 / ASR语音转写（模型名）/ 无），超过 15000 字会在完整时间戳行边界截断并给出 `sub_range` 续读坐标。
3. 抽帧分辨率会明示；实际清晰度取决于视频源及可用的播放档位。
4. 看代码/PPT 小字的正确姿势：先用 `snapshots="all"` 或区间网格定位，再指定目标秒数并传 `hd_snapshot=true` 精看。

### 弹幕收集与采样

- `danmaku_num > 0` 时，读取当前分P的弹幕分段信息，分段数为固定上限时用当前分 P 时长校正，再以最多 4 个并发请求遍历分段。抓取范围为接口当前提供的弹幕池，历史存档弹幕需要单独的历史接口。
- 参考 pakku 的时间窗口与文本规范化思路：同一条弹幕 ID 去重；播放时间相距 30 秒内的同文、全半角/大小写/空格/尾标点差异合并，常见 `666`、`233` 刷屏归一。长度 10～80 的文本可合并一处字符差异，数值和否定词变化分别保留；更远时间点的同文单独保留。
- 每组保留首条正文、起止播放时间和合并条数。例如：`[05:18~05:23] 这段太精彩了 （合并 6 条）`。
- 合并后的组数超过 `danmaku_num` 时，对所有组做等概率无放回随机采样，合并次数仅作为随附信息。抽样后按时间排序，方便与字幕对照。数量较少时全部返回；重复调用可能得到不同样本。
- `danmaku_num` 控制最终输出量，采样前的抓取和合并覆盖全部可用分段。返回摘要包含抓取条数、合并组数和输出组数。
- 分段获取预留约 40 秒时间预算。分段失败时保留成功结果，并尝试旧 XML 接口补充；结果会提示覆盖可能不完整。此时可稍后重试。

### 1.2 BilibiliSearch
**说明**: 关键词搜索 Bilibili 视频或 UP 主。支持分页获取结果。

**调用格式**:
```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」BilibiliFetch「末」,
action:「始」search「末」,
keyword:「始」搜索关键词，如 Python「末」,
search_type:「始」'video' (搜索视频) 或 'bili_user' (搜索用户)。默认为 'video'「末」,
page:「始」(可选): 页码，默认为 1「末」
<<<[END_TOOL_REQUEST]>>>
```

### 1.3 GetUpVideos
**说明**: 获取指定 UP 主（通过 mid）的所有投稿视频 BV 号。常用于在搜索到用户后，进一步获取其视频列表。B 站短链接的固定格式为 `https://b23.tv/BV号`，长链接的固定格式为 `https://www.bilibili.com/video/BV号`。

**调用格式**:
```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」BilibiliFetch「末」,
action:「始」get_up_videos「末」,
mid:「始」目标用户的 ID (mid)「末」,
pn:「始」页码，默认为 1「末」,
ps:「始」(可选): 每页项数，最大 50，默认为 30「末」
<<<[END_TOOL_REQUEST]>>>
```

### 视频信息获取失败

- View API 遇到超时、HTTP 错误或无效响应时，会继续尝试 Pagelist API。
- 两个接口都失败时，错误会列出 BV 号、分 P 和各接口的失败原因，可据此检查链接、网络或服务限流。

## 自检（单元测试）

视觉引擎、短链、ASR 与课堂有配套单测（标准库 `unittest`，共 194 条，零新增依赖）：

```bash
cd Plugin/BilibiliFetch
../.venv/bin/python3 -m unittest discover -s tests -t . -v
```

- `tests/test_vision_engine.py`（77 条）覆盖：HSV 环形色差与低饱和降权、运动补偿、12×7 五类跳变、PPT 文字运动、
爆点细扫、保序 DP 装箱与消缝、5×5 积分图 inkFraction、亮度归一/黑边补偿、
档位滞回、单图封顶、雪碧图废帧剔除，以及 v2.4.0 新增：AKS 尖峰收口/平坦二分/
废帧排除/最小间距去重/Max-Gap 兜底/固定预算时间再平衡/横竖屏格数上限/轨 1 高密段输出/
轨 1 ink 禁用 vs 轨 2 ink 生效/动态 max_static_span 与 FREE 补帧；
v2.4.2 新增：带角落白字水印的纯黑帧判废、暗场夜景/稀疏星点不误判、纯白屏判废、
段内前移替换与片尾黑屏段剔除、全黑素材保底 1 帧、竖屏末行填充率与死区占比、
横屏高密分镜布局逐行回归护栏、to_rects 无裂缝与画布高度紧贴。
- `tests/test_short_url.py`（42 条，v2.4.4 新增）覆盖：b23 与 bili2233 双家族短链解析（含 `b23.ws`/`bili22.cn` 家族扩展）、落点形态兼容（追踪参数收敛 / `?bvid=` / `?p=N` / 落点无 BV）、裸 BV 与长链与 av 号零网络直返（断言 `requests.get` 未被调用）、文案夹带与尾部标点裁剪、非 B 站域名与伪造域名安全闸门、请求异常/超时兜底、退化输入；全程 `requests.get` 打桩，不发真实公网请求。
- `tests/test_asr_fallback.py`（28 条，v2.5.0 新增）覆盖：ASR 触发边界（有字幕不触发、need_subs=False 不进入）、DASH→durl 回退与干净三头、emoji/控制标签清洗、缓存命中与模型变更失效、下载/转码/ASR 失败降级、密钥防泄露、超长截断与续读坐标。
- `tests/test_cheese.py`（47 条，v2.6.0 新增）覆盖：`ss`/`ep` 与短链落点解析（含第三方搜索页内嵌链接）、67 节完整课程目录与试看/需购/已购状态、未购课时人话提示、单节 pugv 拉流 + 海外节点国内镜像替换 + 试看 durl、ASR 兜底与 `ep_<ep_id>_<cid>` 缓存、超 35 分钟课时闸门、无 videoshot 雪碧图降级、密钥与 Cookie 防泄露；全程 mock，零真实网络。
