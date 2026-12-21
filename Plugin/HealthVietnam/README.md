# HealthVietnam - Health Vietnam MCP

Zero-auth synchronous stdio plugin connecting VCP agents to [Health Vietnam](https://github.com/healthvietnam/healthvietnam.com) (`https://healthvietnam.com/mcp`, CC-BY-4.0) over Streamable HTTP with no API keys or npm dependencies.

> **Educational Reference Only (Zero-PHI):** Do not pass patient names, national IDs, phone numbers, or identifiable medical records.

## Commands

| Command | Description | Parameters |
|---|---|---|
| `capabilities` | Show local endpoint settings (no network call). | none |
| `list_tools` | Discover the 12 read-only MCP tools (`tools/list`). | none |
| `call_tool` | Run any tool (`calculate_health_metric`, `search_medical_guides`, `list_health_topics`, etc.). | `toolName`, `arguments` |

## Optional Configuration

No setup is required by default. To override the endpoint or timeout, copy `config.env.example` to `config.env`.
