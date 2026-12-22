"use strict";
// MagicHour - VCP 同步 stdio 插件，桥接 Magic Hour 官方远程 MCP（https://mcp.magichour.ai）。
// 无 npm 依赖。查看工具列表不需要 Key，调用工具需要 MAGIC_HOUR_API_KEY。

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
    const get = (name, fallback) => raw[name] || process.env[name] || fallback;
    return {
        apiKey: get("MAGIC_HOUR_API_KEY", ""),
        mcpUrl: get("MAGIC_HOUR_MCP_URL", "https://mcp.magichour.ai/?profile=core"),
        timeoutMs: parseInt(get("MAGIC_HOUR_TIMEOUT_MS", "100000"), 10),
    };
}

const CFG = loadConfig();
const INVALID_KEY = "API Key 无效。请在 https://magichour.ai/developer 创建 Key，并写入 Plugin/MagicHour/config.env 的 MAGIC_HOUR_API_KEY。";

function parseMcpResponse(text) {
    const data = text.split("\n").filter((l) => l.startsWith("data:"));
    const parsed = JSON.parse(data.length ? data[data.length - 1].slice(5) : text);
    if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));
    return parsed.result;
}

async function mcpRequest(method, params) {
    const res = await fetch(CFG.mcpUrl, {
        method: "POST",
        signal: AbortSignal.timeout(CFG.timeoutMs),
        headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...(CFG.apiKey ? { Authorization: `Bearer ${CFG.apiKey}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    if (res.status === 401) throw new Error(INVALID_KEY);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
    return parseMcpResponse(text);
}

async function run(input) {
    switch ((input.command || "").trim().toLowerCase()) {
        case "list_tools": {
            const { tools } = await mcpRequest("tools/list", {});
            const wanted = (input.toolName || "").trim();
            if (!wanted) return tools.map((t) => ({ name: t.name, description: t.description }));
            const tool = tools.find((t) => t.name === wanted);
            if (!tool) throw new Error(`没有名为 "${wanted}" 的工具。`);
            return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
        }
        case "call_tool": {
            if (!input.toolName) throw new Error("call_tool 需要 toolName。");
            if (!CFG.apiKey) {
                throw new Error("未配置 MAGIC_HOUR_API_KEY。请在 https://magichour.ai/developer 创建 Key，并写入 Plugin/MagicHour/config.env。");
            }
            const args = typeof input.arguments === "string" ? JSON.parse(input.arguments) : input.arguments || {};
            const result = await mcpRequest("tools/call", { name: input.toolName.trim(), arguments: args });
            if (result.isError) {
                const detail = (result.content || []).map((c) => c.text).filter(Boolean).join("\n");
                throw new Error(detail.includes("HTTP 401") ? INVALID_KEY : detail || "工具执行失败。");
            }
            return { content: result.content };
        }
        default:
            throw new Error(`未知命令 "${input.command || ""}"。支持：list_tools、call_tool。`);
    }
}

async function main() {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    try {
        const result = await run(JSON.parse(raw.replace(/^﻿/, "")));
        process.stdout.write(JSON.stringify({ status: "success", result }));
    } catch (err) {
        const message = err.name === "TimeoutError"
            ? `请求超过 ${CFG.timeoutMs} 毫秒未返回。生成任务可能仍在进行，请先用 wait_for_* 工具查询，不要直接重新生成。`
            : err.message;
        process.stdout.write(JSON.stringify({ status: "error", error: `MagicHour: ${message}` }));
    }
}

main();
