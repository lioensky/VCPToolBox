'use strict';

const INCOMPLETE_REASONS = Object.freeze({
  CONTEXT_BUDGET: 'context_budget',
  TOOL_LOOP_LIMIT: 'tool_loop_limit',
  UPSTREAM_HTTP_ERROR: 'upstream_http_error',
  UPSTREAM_IDLE_TIMEOUT: 'upstream_idle_timeout',
  UPSTREAM_PREMATURE_EOF: 'upstream_premature_eof',
  UPSTREAM_STREAM_ERROR: 'upstream_stream_error',
  UPSTREAM_CONNECT_ERROR: 'upstream_connect_error',
  PROTOCOL_VALIDATION_FAILED: 'protocol_validation_failed',
  INVALID_NATIVE_TOOL_CALL_EXHAUSTED: 'invalid_native_tool_call_exhausted',
  PROVIDER_ERROR: 'provider_error',
});

function buildIncompleteFields(reason, extra = {}) {
  const fields = { vcp_incomplete: true };
  if (typeof reason === 'string' && reason.trim()) {
    fields.vcp_incomplete_reason = reason.trim();
  }
  if (extra && typeof extra === 'object') {
    if (Number.isInteger(extra.upstreamStatus) && extra.upstreamStatus > 0) {
      fields.upstream_status = extra.upstreamStatus;
    }
    if (extra.retriesExhausted === true) {
      fields.vcp_host_retries_exhausted = true;
    }
  }
  return fields;
}

module.exports = {
  INCOMPLETE_REASONS,
  buildIncompleteFields,
};
