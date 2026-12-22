# MagicHour - 图片、视频与音频生成

通过 [Magic Hour](https://magichour.ai) 官方远程 MCP 生成和编辑媒体：文生图、图片编辑、文生视频、图生视频、口型同步、视频翻译、视频换脸和语音生成。同步 stdio 插件，无 npm 依赖。

## 配置

1. 在 [magichour.ai/developer](https://magichour.ai/developer) 创建 API Key。
2. 把 `config.env.example` 复制为 `config.env`，填写 `MAGIC_HOUR_API_KEY`。

生成会消耗该 Key 所属账户的积分。

## 命令

| 命令 | 说明 | 参数 |
|---|---|---|
| `list_tools` | 列出工具。填写 `toolName` 时返回该工具的完整参数。不需要 Key。 | `toolName`（可选） |
| `call_tool` | 调用工具。 | `toolName`、`arguments`（JSON） |

生成工具会先返回项目 ID。再用 `wait_for_image_project`、`wait_for_video_project` 或 `wait_for_audio_project` 取回下载链接。

工具说明见 [Magic Hour MCP 文档](https://docs.magichour.ai/integration/model-context-protocol)。
