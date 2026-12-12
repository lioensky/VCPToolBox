"use strict";
// FlooDeploy - VCP plugin entry point
// Lets a VCP agent deploy and run apps on Floo through Floo's remote MCP
// server (https://api.getfloo.com/mcp, Streamable HTTP, Bearer FLOO_KEY).
// Plugin type: synchronous / stdio, modeled on Plugin/AICodeWorker.
//
// Floo exposes 40 MCP tools for hosting, Postgres, auth, scheduled jobs,
// storage and sandboxes. This plugin forwards to that MCP endpoint with
// JSON-RPC (tools/list and tools/call) instead of inventing a private API.
// deploy_app and sandbox_exec are thin wrappers over tools/call: set
// FLOO_DEPLOY_TOOL / FLOO_SANDBOX_TOOL in config.env to the exact tool
// names returned by the list_tools command for your Floo account.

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
        flooKey: raw.FLOO_KEY || process.env.FLOO_KEY || "",
        mcpUrl: raw.FLOO_MCP_URL || "https://api.getfloo.com/mcp",
        deployTool: raw.FLOO_DEPLOY_TOOL || "",
        sandboxTool: raw.FLOO_SANDBOX_TOOL || "",
        timeoutMs: parseInt(raw.FLOO_TIMEOUT_MS || "120000", 10),
    };
}

const CFG = loadConfig();
let rpcId = 0;

async function mcpRequest(method, params) {
    if (!CFG.flooKey) {
        throw new Error("FLOO_KEY is not set. Copy config.env.example to config.env and set FLOO_KEY to your Floo API key.");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CFG.timeoutMs);
    try {
        const res = await fetch(CFG.mcpUrl, {
            method: "POST",
            signal: controller.signal,
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                Authorization: `Bearer ${CFG.flooKey}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: params || {} }),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`Floo MCP request failed: HTTP ${res.status} ${text.slice(0, 500)}`);
        // Streamable HTTP may answer as plain JSON or as an SSE stream.
        if (text.includes("data:")) {
            const lines = text.split("\n").filter((l) => l.startsWith("data:"));
            const last = lines[lines.length - 1];
            if (!last) throw new Error("Floo MCP returned an empty SSE stream.");
            const parsed = JSON.parse(last.slice(5).trim());
            if (parsed.error) throw new Error(`Floo MCP error: ${JSON.stringify(parsed.error).slice(0, 500)}`);
            return parsed.result;
        }
        const parsed = JSON.parse(text);
        if (parsed.error) throw new Error(`Floo MCP error: ${JSON.stringify(parsed.error).slice(0, 500)}`);
        return parsed.result;
    } finally {
        clearTimeout(timer);
    }
}

async function callTool(toolName, args) {
    if (!toolName) {
        throw new Error("No Floo MCP tool name configured. Run command=list_tools first, then set the exact tool name in config.env.");
    }
    return mcpRequest("tools/call", { name: toolName, arguments: args || {} });
}

async function cmdCapabilities() {
    return {
        status: "success",
        configured: Boolean(CFG.flooKey),
        mcpUrl: CFG.mcpUrl,
        deployTool: CFG.deployTool || null,
        sandboxTool: CFG.sandboxTool || null,
        commands: ["capabilities", "list_tools", "call_tool", "deploy_app", "sandbox_exec"],
        note: "Floo - build and run production web apps with your agent: hosting, Postgres, auth, scheduled jobs and storage, managed through MCP. Docs: https://getfloo.com/docs/guides/mcp",
    };
}

async function main() {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    let input;
    try {
        input = JSON.parse(raw.replace(/^﻿/, ""));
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
            case "call_tool":
                if (!input.toolName) throw new Error("toolName is required for call_tool.");
                result = { status: "success", result: await callTool(input.toolName, input.arguments) };
                break;
            case "deploy_app":
                result = { status: "success", result: await callTool(CFG.deployTool, input.arguments || input) };
                break;
            case "sandbox_exec":
                result = { status: "success", result: await callTool(CFG.sandboxTool, input.arguments || input) };
                break;
            default:
                result = { status: "error", error: `Unknown command "${cmd}". Supported: capabilities, list_tools, call_tool, deploy_app, sandbox_exec` };
        }
    } catch (err) {
        result = { status: "error", error: `FlooDeploy error: ${err.message}` };
    }
    if (result.status === "error") {
        process.stdout.write(JSON.stringify(result));
    } else {
        const { status, ...payload } = result;
        process.stdout.write(JSON.stringify({ status, result: payload.result !== undefined ? payload.result : payload }));
    }
}

main().catch((err) => {
    process.stdout.write(JSON.stringify({ status: "error", error: `FlooDeploy crashed: ${err.message}` }));
});
