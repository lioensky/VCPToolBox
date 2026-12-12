# FlooDeploy - Floo Deploy

Lets a VCP agent deploy and run apps on [Floo](https://getfloo.com): Floo - build and run production web apps with your agent: hosting, Postgres, auth, scheduled jobs and storage, managed through MCP.

The plugin is a synchronous stdio plugin modeled on `Plugin/AICodeWorker`. It forwards calls to Floo's remote MCP server (`https://api.getfloo.com/mcp`, Streamable HTTP) with your Floo API key as a Bearer token, using plain JSON-RPC `tools/list` and `tools/call`. It has no npm dependencies.

## Setup

1. Copy `config.env.example` to `config.env` in this directory.
2. Set `FLOO_KEY` to your Floo API key.
3. Call the plugin once with `command: list_tools` and note the exact deploy and sandbox tool names for your account.
4. Set `FLOO_DEPLOY_TOOL` and `FLOO_SANDBOX_TOOL` in `config.env` to those names.

## Commands

| Command | Description | Key parameters |
|---|---|---|
| `capabilities` | Show configuration state. No network call, never prints the key. | none |
| `list_tools` | List the Floo MCP tools available to your key. | none |
| `call_tool` | Call any Floo MCP tool directly. | `toolName`, `arguments` |
| `deploy_app` | Deploy an app to Floo hosting via the configured deploy tool. | `arguments` |
| `sandbox_exec` | Run code in a Floo sandbox via the configured sandbox tool. | `arguments` |

Example:

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」FlooDeploy「末」,
command:「始」list_tools「末」
<<<[END_TOOL_REQUEST]>>>
```

## Notes

- Exact MCP tool names vary by account and plan, so this plugin does not hardcode the deploy or sandbox tool name. `deploy_app` and `sandbox_exec` return a clear error until you set them from a live `list_tools` result. Verifying them end to end needs a live Floo key.
- Full Floo MCP documentation: https://getfloo.com/docs/guides/mcp
- Requires Node.js >= 18 (global `fetch`).
