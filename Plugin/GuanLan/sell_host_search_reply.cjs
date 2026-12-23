'use strict';

const MAX_TEXT_CHARS = 64000;

// PluginManager removes the stdio envelope before returning to the caller.
// Normalize only the known shapes; do not interpret report text as evidence.
function adaptHostSearchReply(provider, reply) {
    if (provider !== 'YouSearch' && provider !== 'VSearch' && provider !== 'TavilySearch') {
        return { status: 'unavailable', reason: 'provider_not_allowed' };
    }
    if (reply == null) {
        return { status: 'unavailable', reason: 'no_host_reply' };
    }
    if (typeof reply !== 'object' || Array.isArray(reply)
        || reply.status === 'error' || reply.status === 'rejected'
        || reply.plugin_error || reply.plugin_execution_error) {
        return { status: 'error', reason: 'invalid_or_failed_host_reply' };
    }

    let text;
    if (provider === 'YouSearch' || provider === 'VSearch') {
        const blocks = reply.content;
        if (Array.isArray(blocks) && blocks.length === 1 && blocks[0]?.type === 'text') {
            text = blocks[0].text;
        }
    } else {
        // A plain Markdown string from local-stdio is preserved in this field.
        text = reply.original_plugin_output;
    }

    if (typeof text !== 'string' || text.length > MAX_TEXT_CHARS || !text.trim()) {
        return { status: 'error', reason: 'invalid_search_text' };
    }
    const result = (provider === 'YouSearch' || provider === 'VSearch')
        ? { content: [{ type: 'text', text }] }
        : text;
    return { status: 'ok', reply: { status: 'success', result } };
}

module.exports = { adaptHostSearchReply };