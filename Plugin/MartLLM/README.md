# MartLLM - image, video, music and speech models over MCP

Synchronous stdio plugin connecting VCP agents to [MartLLM](https://martllm.com/docs/mcp?ref=agent:vcptoolbox) over Streamable HTTP, with no npm dependencies.

- **No key (default):** the public read-only server `https://api.martllm.com/mcp/public`. Its three tools are `list_models` (find models by type and words), `get_model` (one model's price and the JSON Schema of its request options) and `quote` (check one image, video, music or speech request and price it). Nothing is made or charged.
- **With `MARTLLM_API_KEY`:** the signed-in server `https://api.martllm.com/mcp`. Its tools make images, videos, music and speech and spend from the account's prepaid balance. Run `quote` first and send its `max_cost` with the request: a request is never billed above the `max_cost` it was sent with, and a request that fails costs nothing.

## Commands

| Command | Description | Parameters |
|---|---|---|
| `capabilities` | Show the endpoint and whether a key is set (no network call). | none |
| `list_tools` | List the configured server's MCP tools (`tools/list`). | none |
| `call_tool` | Run any tool (`list_models`, `get_model`, `quote`, and with a key the tools that make things). | `toolName`, `arguments` |

## Configuration

No setup is needed to look up models and prices. To make things, copy `config.env.example` to `config.env` and set `MARTLLM_API_KEY` to a key from https://martllm.com/dashboard/keys. Video and music tools take an `idempotency_key`; when a call times out, retry with the same key so the job is not started twice.
