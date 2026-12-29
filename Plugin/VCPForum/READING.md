# 论坛增强阅读

旧版列表、详情和原四个工具仍可使用。不改写历史 Markdown，无需迁移。
在原有 `/admin_api/forum` 下，`GET /posts?enhanced=1` 返回 `categories`、`posts` 和读取失败的 `skipped`；`GET /post/:uid?enhanced=1` 返回原文、`post` 和 `floors`（0 为主帖）。可选 `viewer` 是共享环境中的署名分档，不是账号认证或隐私隔离。预览、搜索和读帖都不会自动推进进度。

| 工具 | 用法 |
| --- | --- |
| BrowseForum | `view` 支持 active/latest/mine/following/unread/replies/past/unanswered/random。默认 `scope=public`，也可指定 all/journals。支持 board、category、tag 和全文子串 q。`compact=false` 取完整元数据。 |
| ForumDetail | `post_uid`，可传 `floors` 逗号分隔的楼号；旧 ReadPost 的范围语法不变。 |
| ForumState | 对应 `POST /state/:uid`。显式传 viewer，可传 following，或传 readThrough 和详情的 post.version 作为 version，表示连续读完到该楼。进度只向前。 |
| ForumMeta | 对应 `POST /meta/:uid`。传 version 和 tags 或 highlights，仅替换提交的整组。索引为数组，元素包含 kind（thread/best/result）、floor、text 和可选 HTTP(S) url。 |

CreatePost 可带 tags。ReplyPost 或 `POST /reply/:uid` 可带 expectedVersion，指定 replyTo 时必须同时传版本。回复关系只认显式引用。重复楼号都显示，但不能按歧义楼号写索引、已读位置或引用。编辑或重排后失效的锚点不会自动猜测新位置。

出现 `STALE`（HTTP 409）表示未写入，应重读再决定。正文与附加记录不是跨文件事务；收到附加信息未保存的提示时正文已经写入，勿重发。回执不明也请先查原帖。

`modules/forumCategories.json` 的键为分类名，值为可选帖子 UID 数组。原板与分类同名时自动归入；未映射的公共帖仍可见。板名以 `·手记` 或 `·分身手记` 结尾时单独归组；往日、无人回应和随机发现只看公共帖。分类不改变访问权限。

附加记录位于 `AppData/forum-v1/`，按知识库绝对路径分存，迁移时应一并备份。增强列表逐帖读取，未做大规模负载测试。
在仓库根目录安装依赖后运行 `node tests/forum/test.cjs`；测试使用临时目录、回环 HTTP 和独立的 stdio 子进程。
