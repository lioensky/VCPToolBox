# LooplingVideoGen

用 [loopling](https://loopling.ai/developers?lang=zh) 的视频 API 做文生视频和图生视频，可选 Seedance、Kling、PixVerse、HappyWan、Wan、MAGI、Muse 和 Gemini Omni。模型、价格和时长实时读取自公开的[模型列表](https://loopling.ai/v1/models)。

插件默认禁用。启用方法：

1. 把 `plugin-manifest.json.block` 改名为 `plugin-manifest.json`。
2. 把 `config.env.example` 复制为 `config.env`，填写 `LOOPLING_API_KEY`。密钥在[这里](https://loopling.ai/developers/keys?lang=zh)创建，账户需要先充值一次。

访问 loopling.ai 需要代理时，在主 `config.env` 里加上 `NODE_USE_ENV_PROXY=1` 和 `HTTPS_PROXY=http://127.0.0.1:7890`（Node 22.21 起支持，对其他 Node 插件同样生效）。

## 命令

| 命令 | 作用 | 参数 |
| --- | --- | --- |
| `models` | 列出模型、每秒价格、时长范围，不需要密钥 | 无 |
| `submit` | 不带 `max_cost` 时只报价；带上后，价格不高于它才下单，返回 `task_id` | `prompt`（必需）、`image`、`model`、`duration`、`resolution`、`aspect_ratio`、`max_cost`、`idempotency_key` |
| `query` | 查询进度；完成后把视频存到 `file/looplingvideogen/`，返回播放链接和实际收费 | `task_id`（必需） |

`image` 是唯一的首帧图片。其他图片、视频或声音参数会在下单前被拒绝。

## 费用

- 按秒计费，从密钥所属的账户扣除，生成失败不收费。
- AI 先拿到价格，再带着 `max_cost` 下单。想让每次下单都经过人工审核，在 `toolApprovalConfig.json` 的 `approvalList` 里加一条 `"LooplingVideoGen:max_cost:[*]"`，报价和查询不受影响。
- 下单没有收到明确回答时，用同一个 `Idempotency-Key` 重发一次，不会重复下单。仍不确定时会返回这个键，带着它再次 `submit` 就能找回那一单。

## 发送给 loopling 的内容

提示词、首帧图片、上述参数，以及 `metadata: {"client": "vcptoolbox"}`。图片在本机读取后上传，图床链接和其中的访问密钥不会发出。

## 测试

```bash
node --test Plugin/LooplingVideoGen/LooplingVideoGen.test.js
echo '{"command":"submit","prompt":"一只橘猫"}' | node Plugin/LooplingVideoGen/LooplingVideoGen.js
```

第二条只报价，不需要密钥。

English: text-to-video and image-to-video through the loopling video API, shipped disabled. `submit` tells the price first and orders only with `max_cost`. No npm dependencies. Docs: https://loopling.ai/developers/docs/quickstart
