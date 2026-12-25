"use strict";
// MartLLM - VCP synchronous stdio plugin bridging to MartLLM's remote MCP servers.
// Without a key it uses the public read-only server (https://api.martllm.com/mcp/public):
// list_models, get_model and quote find image, video, music and speech models and price a
// request without making anything or charging anyone. With MARTLLM_API_KEY it uses the
// signed-in server (https://api.martllm.com/mcp), whose tools make images, videos, music and
// speech and spend from the account's prepaid balance. No npm dependency required.

const fs = require("fs");
const path = require("path");

const PUBLIC_URL = "https://api.martllm.com/mcp/public";
const SIGNED_IN_URL = "https://api.martllm.com/mcp";

function loadConfig() {
    const envPath = path.join(__dirname, "config.env");
    const raw = {};
    if (fs.existsSync(envPath)) {
        for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
            const t = line.trim();
            if (!t || t.startsWith("#")) continue;
            const eq = t.indexOf("=");
            if (eq === -1) continue;
            raw[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
        }
    }
    const apiKey = raw.MARTLLM_API_KEY || process.env.MARTLLM_API_KEY || "";
    const timeoutMs = parseInt(raw.MARTLLM_TIMEOUT_MS || process.env.MARTLLM_TIMEOUT_MS || "170000", 10);
    return {
        apiKey,
        mcpUrl: raw.MARTLLM_MCP_URL || process.env.MARTLLM_MCP_URL || (apiKey ? SIGNED_IN_URL : PUBLIC_URL),
        timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647 ? timeoutMs : 170000,
    };
}

const CFG = loadConfig();
let rpcId = 0;

function parseMcpResponse(text) {
    const trimmed = text.trim();
    if (!trimmed) throw new Error("MartLLM MCP returned an empty response.");
    let parsed;
    if (trimmed.startsWith("{")) {
        parsed = JSON.parse(trimmed);
    } else {
        const lines = trimmed.split("\n").filter((l) => l.startsWith("data:"));
        const last = lines[lines.length - 1];
        if (!last) throw new Error("MartLLM MCP returned an empty SSE stream.");
        parsed = JSON.parse(last.slice(5).trim());
    }
    if (parsed.error) throw new Error(`MartLLM MCP error: ${JSON.stringify(parsed.error).slice(0, 500)}`);
    return parsed.result;
}

async function mcpRequest(method, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CFG.timeoutMs);
    const headers = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": "VCPToolBox-MartLLM/0.1.0",
    };
    if (CFG.apiKey) headers.Authorization = `Bearer ${CFG.apiKey}`;
    try {
        const res = await fetch(CFG.mcpUrl, {
            method: "POST",
            signal: controller.signal,
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: params || {} }),
        });
        const text = await res.text();
        if (res.status === 401) {
            throw new Error(CFG.apiKey
                ? "MartLLM refused MARTLLM_API_KEY (HTTP 401). Check the key at https://martllm.com/dashboard/keys."
                : "This tool needs a MartLLM key: set MARTLLM_API_KEY in config.env. Without a key, use list_models, get_model and quote.");
        }
        if (!res.ok) throw new Error(`MartLLM MCP HTTP ${res.status}: ${text.slice(0, 500)}`);
        return parseMcpResponse(text);
    } catch (err) {
        if (err.name === "AbortError") {
            const retry = method === "tools/call" ? " If the call started a video or music job, retry with the same idempotency_key so it is not started twice." : "";
            throw new Error(`MartLLM did not answer within ${CFG.timeoutMs} ms.${retry}`);
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

function cmdCapabilities() {
    return {
        status: "success",
        result: {
            configured: true,
            signedIn: Boolean(CFG.apiKey),
            mcpUrl: CFG.mcpUrl,
            commands: ["capabilities", "list_tools", "call_tool"],
            note: CFG.apiKey
                ? "Signed in: tools that make images, videos, music and speech spend from the prepaid balance. Run quote first and send its max_cost with the request."
                : "Public read-only server: list_models, get_model and quote. Nothing is made or charged. Set MARTLLM_API_KEY to make things.",
            docs: "https://martllm.com/docs/mcp?ref=agent:vcptoolbox",
        },
    };
}

async function main() {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    let input;
    try {
        input = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch {
        process.stdout.write(JSON.stringify({ status: "error", error: "stdin is not valid JSON." }));
        return;
    }
    const cmd = String(input.command || "").trim().toLowerCase();
    let result;
    try {
        switch (cmd) {
            case "capabilities":
                result = cmdCapabilities();
                break;
            case "list_tools":
                result = { status: "success", result: await mcpRequest("tools/list", {}) };
                break;
            case "call_tool": {
                if (!input.toolName) throw new Error("toolName is required for call_tool.");
                const args = typeof input.arguments === "string" ? JSON.parse(input.arguments) : (input.arguments || {});
                result = { status: "success", result: await mcpRequest("tools/call", { name: input.toolName, arguments: args }) };
                break;
            }
            default:
                result = { status: "error", error: `Unknown command "${cmd}". Supported: capabilities, list_tools, call_tool` };
        }
    } catch (err) {
        result = { status: "error", error: `MartLLM error: ${err.message}` };
    }
    process.stdout.write(JSON.stringify(result));
}

main().catch((err) => {
    process.stdout.write(JSON.stringify({ status: "error", error: `MartLLM crashed: ${err.message}` }));
});
