// Gemini Decisions API
// https://generativelanguage.googleapis.com/v1beta/decisions
// Auth: x-goog-api-key

const MODELS = ['gemini-decision-2', 'gemini-decision-1'];

export const meta = {
  apiVersion: 1,
  key: 'gemini-decision',
  name: 'Gemini Decision',
  version: '1.0.4',
  author: { name: 'Community' },
  description: {
    en: 'Google Gemini Decision models via Decisions API (sync)',
    zh: 'Google Gemini 决策模型，同步 Decisions API',
  },
  models: MODELS,
  channelTypes: [24], // 24 = New API 内置 Gemini 渠道
  fetchMode: 'per_task',
  baseUrl: 'https://generativelanguage.googleapis.com',
  auth: 'api_key',
  usageSchema: {
    input_tokens: {
      type: 'number',
      unit: 'token',
      description: { en: 'Input tokens', zh: '输入 Token' },
    },
  },
  usageExamples: [{ label: 'Typical', facts: { input_tokens: 2000 } }],
  routes: [
    {
      method: 'POST',
      path: '/v1/decisions',
      type: 'submit',
      decode: 'decodeDecisions',
      render: 'renderDecisions',
      retainResult: false,
    },
  ],
};

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateRequest(body) {
  if (!isObject(body)) throw new Error('Request body must be a JSON object');
  if (body.input === undefined || body.input === null) {
    throw new Error('input is required');
  }
  if (!isObject(body.questions) || Object.keys(body.questions).length === 0) {
    throw new Error('questions must be a nonempty object');
  }
  return body;
}

export function buildSubmitRequest(ctx) {
  const body = validateRequest(ctx.requestBody || {});
  const model = ctx.upstreamModel || ctx.model || body.model || 'gemini-decision-2';

  const apiKey = (ctx.apiKey || '').trim();
  if (!apiKey) {
    throw new Error('Channel API key is empty');
  }

  let baseUrl = (ctx.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  // 防止有人把 baseUrl 填成带 /v1beta 的
  if (baseUrl.endsWith('/v1beta')) baseUrl = baseUrl.slice(0, -7);

  return {
    url: baseUrl + '/v1beta/decisions',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: {
      model: model,
      input: body.input,
      questions: body.questions,
    },
  };
}

/**
 * 必须返回 taskId + taskData + immediate
 * 官方 typesafe 同步插件就是这个结构
 */
export function parseSubmitResponse(ctx, response) {
  if (response.statusCode < 200 || response.statusCode >= 300) {
    const body = response.body;
    let msg = 'Google Decisions HTTP ' + response.statusCode;
    if (body && body.error) {
      msg =
        (typeof body.error === 'string'
          ? body.error
          : body.error.message || JSON.stringify(body.error)) || msg;
    }
    throw new Error(msg);
  }

  const body = response.body;
  if (!isObject(body) || !isObject(body.answers)) {
    throw new Error('Upstream response missing answers');
  }

  if (!ctx.publicTaskId) {
    throw new Error('Missing gateway request ID');
  }

  return {
    taskId: ctx.publicTaskId,
    taskData: body,
    immediate: {
      status: 'SUCCESS',
      progress: '100%',
    },
  };
}

export function extractUsage(ctx) {
  // 预估占位，真正计费走 extractUsageOnComplete
  return { input_tokens: 1 };
}

export function extractUsageOnComplete(ctx, result, body) {
  const usage = (body && body.usage) || {};
  const tokens =
    usage.total_input_tokens ??
    usage.prompt_token_count ??
    usage.input_tokens ??
    usage.totalTokenCount ??
    0;
  const n = Number(tokens);
  if (!Number.isFinite(n) || n < 0) {
    return { input_tokens: 0 };
  }
  return { input_tokens: Math.floor(n) };
}

// 同步完成，无查询端点
export function buildQueryRequest() {
  throw new Error('Gemini Decisions has no task retrieval endpoint');
}

export function parseTaskResult() {
  return { status: 'UNKNOWN', reason: 'Gemini Decisions completes synchronously' };
}

export const native = {
  decodeDecisions: function (ctx) {
    if (!ctx.body || ctx.body.kind !== 'json') {
      throw new Error('JSON body required');
    }
    const body = validateRequest(ctx.body.value);
    const model = body.model || ctx.model || 'gemini-decision-2';
    return {
      kind: 'submit',
      model: model,
      action: 'decisions',
      requestBody: {
        model: model,
        input: body.input,
        questions: body.questions,
      },
    };
  },

  renderDecisions: function (ctx, task) {
    // 原样返回上游 answers + usage
    return task.data || {};
  },

  error: function (ctx, error) {
    return {
      error: {
        message: error.message || String(error),
        type: 'upstream_error',
      },
    };
  },
};