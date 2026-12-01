'use strict';

function nativeToolFields(description) {
    return {
        tools: [{
            type: 'function',
            function: {
                name: 'vcptools',
                description: description || 'VCP tools support native function calling in addition to the text protocol. For independent requests, you can issue multiple vcptools calls in the same response using standard parallel tool calling. Submit one server-managed VCP tool request per call. For a direct call, pass tool_name, optional command, and tool parameters as top-level keys. For semantic routing, pass JEV as a string. Do not repeat the same request as a text tool block.',
                strict: false,
                parameters: { type: 'object', additionalProperties: true }
            }
        }],
        tool_choice: 'auto'
    };
}

function withNativeToolDebug(body, enabled = process.env.VCP_FC_DEBUG) {
    if (enabled !== 'true' || !body || ['tools', 'tool_choice', 'functions', 'function_call']
        .some(key => Object.hasOwn(body, key))) return body;
    return { ...body, ...nativeToolFields() };
}

function hostedNativeToolFields(description) {
    return { ...nativeToolFields(description), vcpchatExtensions: { hostedNativeFc: 'vcptools-v1' } };
}

function hasHostedNativeDeclaration(body) {
    if (!Array.isArray(body?.tools) || body.tools.length !== 1 || body.tool_choice !== 'auto' ||
        Object.hasOwn(body, 'functions') || Object.hasOwn(body, 'function_call')) return false;
    const [tool] = body.tools;
    const fn = tool?.function;
    const params = fn?.parameters;
    return tool?.type === 'function' && fn?.name === 'vcptools' && fn.strict === false &&
        params?.type === 'object' && params.additionalProperties === true && Object.keys(params).length === 2;
}

// Call only from the authenticated VCP chat handler. The extension expresses intent, not authority.
function resolveNativeVcpTools(body, extension, forbidden, debugEnabled) {
    if (extension?.hostedNativeFc === 'vcptools-v1') {
        if (!hasHostedNativeDeclaration(body)) return { body, owned: false, explicitlyHosted: false };
        if (!forbidden) return { body, owned: true, explicitlyHosted: true };
        const textBody = { ...body };
        for (const key of ['tools', 'tool_choice', 'parallel_tool_calls']) delete textBody[key];
        return { body: textBody, owned: false, explicitlyHosted: false };
    }
    const outbound = forbidden ? body : withNativeToolDebug(body, debugEnabled);
    return { body: outbound, owned: outbound !== body, explicitlyHosted: false };
}

module.exports = { withNativeToolDebug, resolveNativeVcpTools, hostedNativeToolFields };