"use strict";
// HealthVietnam - VCP synchronous stdio plugin bridging to the public
// zero-auth Health Vietnam Remote MCP Server (https://healthvietnam.com/mcp).
// No API key or external npm dependency required. Educational lookup only;
// never send personal health information (PHI).

const fs = require("fs");
const path = require("path");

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
    return {
        mcpUrl: raw.HV_MCP_URL || process.env.HV_MCP_URL || "https://healthvietnam.com/mcp",
        timeoutMs: parseInt(raw.HV_TIMEOUT_MS || process.env.HV_TIMEOUT_MS || "30000", 10),
    };
}

const CFG = loadConfig();
let rpcId = 0;

function parseMcpResponse(text) {
    const trimmed = text.trim();
    if (!trimmed) throw new Error("HealthVietnam MCP returned an empty response.");
    if (trimmed.includes("data:")) {
        const lines = trimmed.split("\n").filter((l) => l.startsWith("data:"));
        const last = lines[lines.length - 1];
        if (!last) throw new Error("HealthVietnam MCP returned an empty SSE stream.");
        const parsed = JSON.parse(last.slice(5).trim());
        if (parsed.error) throw new Error(`HealthVietnam MCP error: ${JSON.stringify(parsed.error).slice(0, 500)}`);
        return parsed.result;
    }
    const parsed = JSON.parse(trimmed);
    if (parsed.error) throw new Error(`HealthVietnam MCP error: ${JSON.stringify(parsed.error).slice(0, 500)}`);
    return parsed.result;
}

async function mcpRequest(method, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CFG.timeoutMs);
    try {
        const res = await fetch(CFG.mcpUrl, {
            method: "POST",
            signal: controller.signal,
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                "User-Agent": "VCPToolBox-HealthVietnam/0.1.0",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: params || {} }),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`HealthVietnam MCP HTTP ${res.status}: ${text.slice(0, 500)}`);
        return parseMcpResponse(text);
    } finally {
        clearTimeout(timer);
    }
}

async function cmdCapabilities() {
    return {
        status: "success",
        configured: true,
        authRequired: false,
        mcpUrl: CFG.mcpUrl,
        commands: ["capabilities", "list_tools", "call_tool"],
        zeroPhiNotice: "Educational and public health reference only; never send identifiable personal health information (PHI).",
        source: "https://github.com/healthvietnam/healthvietnam.com",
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
    const cmd = (input.command || "").trim().toLowerCase();
    let result;
    try {
        switch (cmd) {
            case "capabilities":
                result = await cmdCapabilities();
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
        result = { status: "error", error: `HealthVietnam error: ${err.message}` };
    }
    if (result.status === "error") {
        process.stdout.write(JSON.stringify(result));
    } else {
        const { status, ...payload } = result;
        process.stdout.write(JSON.stringify({ status, result: payload.result !== undefined ? payload.result : payload }));
    }
}

main().catch((err) => {
    process.stdout.write(JSON.stringify({ status: "error", error: `HealthVietnam crashed: ${err.message}` }));
});
