'use strict';

// Keep the local-stdio bridge's return boundary. The host still runs its
// common result processing after this value leaves the direct adapter.
function unpackPythonReply(reply) {
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)
        || (reply.status !== 'success' && reply.status !== 'error')) {
        throw new Error('GuanLan Python worker returned an invalid stdio reply.');
    }

    if (reply.status === 'error') {
        const failure = {};
        if (reply.result) failure.result = reply.result;
        failure.plugin_error = reply.error
            || 'Plugin "GuanLan" reported an unspecified error.';
        throw new Error(JSON.stringify(failure));
    }

    if (typeof reply.result !== 'string') return reply.result;
    try {
        return JSON.parse(reply.result);
    } catch {
        return { original_plugin_output: reply.result };
    }
}

module.exports = { unpackPythonReply };