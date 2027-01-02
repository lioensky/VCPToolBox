'use strict';

const { foldInlineBase64, isValidQueryRef } = require('../../modules/toolCallRecordQueryRef');
const { buildSignedAssetPath } = require('../../modules/tcrAssetRoutes');

const SERVER_PORT = process.env.SERVER_PORT || process.env.PORT || '';
const VAR_HTTP_URL = process.env.VarHttpUrl || process.env.VAR_HTTP_URL || 'http://127.0.0.1';
const VAR_HTTPS_URL = process.env.VarHttpsUrl || process.env.VAR_HTTPS_URL || '';

const MAX_ASSETS_PER_RECORD = 8;
const MAX_ASSETS_TOTAL = 20;

const DEFAULT_OPTIONS = Object.freeze({
  includeRaw: false,
  maxTextChars: 4000,
  maxJsonChars: 6000,
  maxRecords: 20,
  maxAssetsPerRecord: MAX_ASSETS_PER_RECORD,
  maxAssetsTotal: MAX_ASSETS_TOTAL
});

function normalizeInteger(value, fallback, min = 0, max = Infinity) {
  if (
    value === undefined ||
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function normalizeOptions(options = {}) {
  return {
    hostImageOptions: options.hostImageOptions,
    includeRaw: options.includeRaw === true || options.include_raw === true || String(options.includeRaw || options.include_raw || '').toLowerCase() === 'true',
    maxTextChars: normalizeInteger(options.maxTextChars || options.max_text_chars, DEFAULT_OPTIONS.maxTextChars, 500),
    maxJsonChars: normalizeInteger(options.maxJsonChars || options.max_json_chars, DEFAULT_OPTIONS.maxJsonChars, 1000),
    maxRecords: normalizeInteger(options.maxRecords || options.max_records || options.limit, DEFAULT_OPTIONS.maxRecords, 1),
    maxAssetsPerRecord: normalizeInteger(options.maxAssetsPerRecord ?? options.max_assets_per_record, DEFAULT_OPTIONS.maxAssetsPerRecord, 0, 50),
    maxAssetsTotal: normalizeInteger(options.maxAssetsTotal ?? options.max_assets_total, DEFAULT_OPTIONS.maxAssetsTotal, 0, 100)
  };
}

function truncateText(value, maxChars) {
  const text = String(value ?? '');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n...[已截断 ${text.length - maxChars} 字符，避免上下文膨胀]`;
}

function safeJsonStringify(value, maxChars = DEFAULT_OPTIONS.maxJsonChars) {
  let text;
  try {
    text = JSON.stringify(value, null, 2);
  } catch (error) {
    text = JSON.stringify({ __serialization_error: error.message, preview: String(value).slice(0, 1000) }, null, 2);
  }
  return truncateText(text, maxChars);
}

function tryParseNestedJson(value, depth = 0) {
  if (depth > 3) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^[\[{]/.test(trimmed)) return value;
    try {
      return tryParseNestedJson(JSON.parse(trimmed), depth + 1);
    } catch (_) {
      return value;
    }
  }
  if (Array.isArray(value)) return value.map(item => tryParseNestedJson(item, depth + 1));
  if (value && typeof value === 'object') {
    const next = {};
    for (const [key, child] of Object.entries(value)) {
      next[key] = tryParseNestedJson(child, depth + 1);
    }
    return next;
  }
  return value;
}

function resolveServerBaseUrl(host) {
  const usePublicUrl = ['true', '1'].includes(String(host?.usePublicUrl ?? process.env.USE_PUBLIC_URL ?? 'false').trim().toLowerCase());
  const httpBase = String(process.env.VarHttpUrl ?? process.env.VAR_HTTP_URL ?? VAR_HTTP_URL ?? '').trim().replace(/\/+$/, '');
  const httpsBase = String(process.env.VarHttpsUrl ?? process.env.VAR_HTTPS_URL ?? VAR_HTTPS_URL ?? '').trim().replace(/\/+$/, '');
  const port = process.env.SERVER_PORT || process.env.PORT || SERVER_PORT;
  if (usePublicUrl) {
    return httpsBase || httpBase || '';
  }
  return (port && httpBase) ? `${httpBase}:${port}` : '';
}

function getAssetListFromSource(assetsByRecordId, recordId) {
  if (!assetsByRecordId || !recordId) return [];
  if (assetsByRecordId instanceof Map) {
    const list = assetsByRecordId.get(recordId);
    return Array.isArray(list) ? list : [];
  }
  if (typeof assetsByRecordId === 'object') {
    const list = assetsByRecordId[recordId];
    return Array.isArray(list) ? list : [];
  }
  return [];
}

function projectSingleAsset(asset, recordId, hmacKey, serverBaseUrl) {
  const effectiveRecordId = asset?.recordId || recordId || null;
  const isStored = asset?.status === 'stored' && Boolean(asset?.sha256);
  const adminPath = isStored ? `/admin_api/tool-call-records/assets/${asset.sha256}` : null;
  let url = null;
  let signed = false;

  if (isStored && hmacKey && effectiveRecordId) {
    try {
      const signedPath = buildSignedAssetPath(effectiveRecordId, asset.sha256, hmacKey);
      url = serverBaseUrl ? `${serverBaseUrl}${signedPath}` : signedPath;
      signed = true;
    } catch (_) {
      url = null;
      signed = false;
    }
  }

  return {
    id: asset?.id ?? null,
    recordId: effectiveRecordId,
    field: asset?.field ?? null,
    slotIndex: asset?.slotIndex ?? null,
    jsonPath: asset?.jsonPath ?? null,
    mime: asset?.mime || 'application/octet-stream',
    mediaKind: asset?.mediaKind || null,
    isSafeRaster: Boolean(asset?.isSafeRaster),
    status: asset?.status || 'unknown',
    sha256: asset?.sha256 || null,
    bytes: asset?.bytes ?? null,
    adminPath,
    url,
    signed
  };
}

function projectAssetsForRecords(records = [], assetsByRecordId = null, rawOptions = {}) {
  const options = normalizeOptions(rawOptions);
  const hmacKey = options.hostImageOptions?.getTcrAssetKey?.() || process.env.TCR_ASSET_HMAC_KEY || '';
  const serverBaseUrl = resolveServerBaseUrl(options.hostImageOptions);

  const byRecordId = new Map();
  const flatAssets = [];
  let totalAssets = 0;

  for (const record of records) {
    const recordId = record?.id;
    const rawList = getAssetListFromSource(assetsByRecordId, recordId);
    totalAssets += rawList.length;

    const remainingTotal = Math.max(0, options.maxAssetsTotal - flatAssets.length);
    const takeCount = Math.min(rawList.length, options.maxAssetsPerRecord, remainingTotal);
    const items = [];
    for (let i = 0; i < takeCount; i += 1) {
      const projected = projectSingleAsset(rawList[i], recordId, hmacKey, serverBaseUrl);
      items.push(projected);
      flatAssets.push(projected);
    }

    byRecordId.set(recordId, {
      items,
      total: rawList.length,
      omitted: Math.max(0, rawList.length - items.length)
    });
  }

  return {
    byRecordId,
    flatAssets,
    assetsMeta: {
      total: totalAssets,
      returned: flatAssets.length,
      omitted: Math.max(0, totalAssets - flatAssets.length),
      perRecordCap: options.maxAssetsPerRecord,
      totalCap: options.maxAssetsTotal,
      signedUrlsEnabled: Boolean(hmacKey)
    }
  };
}

function prepareRecordForRead(record, { parseNestedJson = true, assetCount = 0 } = {}) {
  const stats = { folded: false };
  const foldField = (val, shouldParse) => {
    const firstPass = foldInlineBase64(val, new WeakSet(), 0, stats);
    if (!shouldParse) return firstPass;
    const parsed = tryParseNestedJson(firstPass);
    return foldInlineBase64(parsed, new WeakSet(), 0, stats);
  };

  const prepared = {
    ...record,
    callContent: foldField(record?.callContent, parseNestedJson),
    returnContent: foldField(record?.returnContent, parseNestedJson),
    errorText: foldField(record?.errorText, false)
  };
  if (stats.folded || record?.sanitized === true) {
    prepared.sanitized = true;
  }
  if (assetCount > 0) {
    prepared.assetCount = assetCount;
  }
  return prepared;
}

function extractTextParts(value, output = []) {
  if (!value) return output;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) output.push(trimmed);
    return output;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractTextParts(item, output);
    return output;
  }
  if (typeof value === 'object') {
    if (value.type === 'text' && typeof value.text === 'string') {
      output.push(value.text);
      return output;
    }
    if (typeof value.message === 'string') output.push(value.message);
    if (typeof value.error === 'string') output.push(value.error);
    if (typeof value.plugin_error === 'string') output.push(value.plugin_error);
    if (typeof value.plugin_execution_error === 'string') output.push(value.plugin_execution_error);
    for (const child of Object.values(value)) extractTextParts(child, output);
  }
  return output;
}

function formatQueryRefBrief(record) {
  const ref = record?.returnContent?.queryRef;
  if (record?.toolName !== 'ToolCallRecordQuery' || !isValidQueryRef(ref)) return null;
  const idsText = ref.matchedIds.length > 0 ? ref.matchedIds.join(', ') : '无';
  return `[查询指针] mode=${ref.mode}, format=${ref.format || 'markdown'}, total=${ref.total ?? ref.matchedIds.length}, matchedIds=[${idsText}]（仅展开深度 1，如需查看目标记录请单独查询对应 ID）`;
}

function summarizeRecord(record, options) {
  const pointerBrief = formatQueryRefBrief(record);
  if (pointerBrief) return truncateText(pointerBrief, Math.min(options.maxTextChars, 1200));
  const texts = extractTextParts(record.returnContent, []);
  const summary = texts.find(text => text && text.length > 0) || record.errorText || '(无文本摘要)';
  return truncateText(summary, Math.min(options.maxTextChars, 1200));
}

function formatQueryLine(query = {}) {
  const entries = Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`);
  return entries.length > 0 ? entries.join(', ') : '无筛选条件';
}

function formatMediaLabel(mediaKind) {
  if (mediaKind === 'audio') return '音频';
  if (mediaKind === 'video') return '视频';
  return '图片';
}

function formatAssetEntryMarkdown(asset, index) {
  const label = formatMediaLabel(asset.mediaKind);
  const sizeText = asset.bytes != null ? `${asset.bytes} bytes` : '未知';
  const lines = [
    `#### ${label} ${index + 1}`,
    `- 状态: ${asset.status}`,
    `- 类型: ${asset.mime}`,
    `- 大小: ${sizeText}`
  ];
  if (asset.field || asset.jsonPath) {
    lines.push(`- 位置: ${asset.field || 'unknown'}${asset.jsonPath ? ` (${asset.jsonPath})` : ''}`);
  }
  if (asset.status === 'stored') {
    if (asset.url) {
      lines.push(`- URL: ${asset.url}`);
      if (asset.isSafeRaster) {
        lines.push(`- 预览: <img src="${asset.url}" alt="工具调用记录${label} ${index + 1}" width="300">`);
      }
    } else if (asset.adminPath) {
      lines.push(`- 管理端地址: ${asset.adminPath} (需管理端鉴权；未注入签名密钥)`);
    }
  }
  return lines.join('\n');
}

function formatRecordAssetSection(assetSlice) {
  if (!assetSlice || assetSlice.total === 0) return '无';
  if (assetSlice.items.length === 0) {
    return `共 ${assetSlice.total} 个外置资产（已达本次展示上限，全部省略）`;
  }
  const blocks = assetSlice.items.map((asset, index) => formatAssetEntryMarkdown(asset, index));
  if (assetSlice.omitted > 0) {
    blocks.push(`> ...其余 ${assetSlice.omitted} 个资产已省略（共 ${assetSlice.total} 个）`);
  }
  return blocks.join('\n\n');
}

function formatRecordBrief(record, index, options, assetSlice) {
  const summary = summarizeRecord(record, options);
  const assetTotal = assetSlice?.total || 0;
  const lines = [
    `## ${index + 1}. ${record.toolName || 'UnknownTool'} / ${record.status || 'unknown'}`,
    ...(record.outcomeCode ? [`- 结果分类: ${record.outcomeCode}`] : []),
    `- 记录ID: ${record.id}`,
    `- 调用者: ${record.callerSignature || '未知'}${record.callerType ? ` (${record.callerType})` : ''}`,
    `- 开始: ${record.startedAt || '未知'}`,
    `- 结束: ${record.finishedAt || '未知'}`,
    `- 耗时: ${record.durationMs ?? '未知'}ms`,
    `- 成功: ${record.success ? '是' : '否'}`,
    `- 多模态: ${record.hasMultimodal || assetTotal > 0 ? '是' : '否'}`,
    `- 摘要: ${summary}`
  ];

  if (assetTotal > 0) {
    lines.push(`- 外置资产 (${assetTotal}):`);
    assetSlice.items.forEach((asset, assetIndex) => {
      const label = formatMediaLabel(asset.mediaKind);
      const target = asset.url || asset.adminPath || `[${asset.status}]`;
      const suffix = (!asset.url && asset.adminPath) ? ' (需管理端鉴权)' : '';
      lines.push(`  - ${label} ${assetIndex + 1} (${asset.mime}): ${target}${suffix}`);
    });
    if (assetSlice.omitted > 0) {
      lines.push(`  - ...其余 ${assetSlice.omitted} 个资产已省略`);
    }
  }

  return lines.join('\n');
}

function formatRecordDetailBody(record, options, assetSlice, { headingPrefix = '##', includeAssetsWhenEmpty = true, includeGuidance = true } = {}) {
  const summary = summarizeRecord(record, options);
  const assetTotal = assetSlice?.total || 0;
  const lines = [
    `${headingPrefix} 基本信息`,
    `- 记录ID: ${record.id}`,
    `- 工具: ${record.toolName || 'UnknownTool'}`,
    `- 状态: ${record.status || 'unknown'}`,
    ...(record.outcomeCode ? [`- 结果分类: ${record.outcomeCode}`] : []),
    `- 成功: ${record.success ? '是' : '否'}`,
    `- 调用者: ${record.callerSignature || '未知'}${record.callerType ? ` (${record.callerType})` : ''}`,
    `- 来源节点: ${record.sourceNode || '未知'}`,
    `- 请求IP: ${record.requestIp || '未知'}`,
    `- 开始: ${record.startedAt || '未知'}`,
    `- 结束: ${record.finishedAt || '未知'}`,
    `- 耗时: ${record.durationMs ?? '未知'}ms`,
    `- 多模态: ${record.hasMultimodal || assetTotal > 0 ? '是' : '否'}`,
    '',
    `${headingPrefix} 返回摘要`,
    truncateText(summary, options.maxTextChars)
  ];

  if (includeAssetsWhenEmpty || assetTotal > 0) {
    lines.push('', `${headingPrefix} 多模态资源`, formatRecordAssetSection(assetSlice));
  }

  lines.push(
    '',
    `${headingPrefix} 调用参数摘要`,
    '```json',
    safeJsonStringify(record.callContent, options.maxJsonChars),
    '```',
    '',
    `${headingPrefix} 返回结构摘要`,
    '```json',
    safeJsonStringify(record.returnContent, options.maxJsonChars),
    '```'
  );

  if (record.errorText) {
    lines.push('', `${headingPrefix} 错误信息`, truncateText(record.errorText, options.maxTextChars));
  }

  if (options.includeRaw) {
    lines.push('', `${headingPrefix} 原始记录`, '```json', safeJsonStringify(record, options.maxJsonChars), '```');
  }

  if (includeGuidance) {
    lines.push('', '请优先使用上方“返回摘要”和“多模态资源”回答用户；不要复述被截断的原始 JSON。');
  }
  return lines.join('\n');
}

function formatRecordDetail(record, options, assetSlice) {
  return [
    '# 工具调用记录详情',
    '',
    formatRecordDetailBody(record, options, assetSlice, {
      headingPrefix: '##',
      includeAssetsWhenEmpty: true,
      includeGuidance: true
    })
  ].join('\n');
}

function formatQueryReport(result, query = {}, rawOptions = {}, assetsByRecordId = null) {
  const options = normalizeOptions(rawOptions);
  const rawRecords = Array.isArray(result?.records) ? result.records.slice(0, options.maxRecords) : [];
  const projection = projectAssetsForRecords(rawRecords, assetsByRecordId, options);
  const preparedRecords = rawRecords.map(record => {
    const slice = projection.byRecordId.get(record?.id);
    return prepareRecordForRead(record, { parseNestedJson: true, assetCount: slice?.total || 0 });
  });

  const lines = [
    '# 工具调用记录查询报告',
    '',
    `- 总数: ${result?.total ?? preparedRecords.length}`,
    `- 本次返回: ${preparedRecords.length}`,
    `- Limit: ${result?.limit ?? '未知'}`,
    `- Offset: ${result?.offset ?? 0}`,
    `- 查询条件: ${formatQueryLine(query)}`,
    `- 外置多模态资产: ${projection.assetsMeta.returned}/${projection.assetsMeta.total}${projection.assetsMeta.omitted > 0 ? `（已省略 ${projection.assetsMeta.omitted} 个）` : ''}`,
    '',
    '以下为只读摘要；大型 JSON 和内联 base64 已折叠，外置多模态资产来自数据库索引。',
    ''
  ];

  if (preparedRecords.length === 0) {
    lines.push('未找到匹配的工具调用记录。');
  } else {
    preparedRecords.forEach((record, index) => {
      lines.push(formatRecordBrief(record, index, options, projection.byRecordId.get(record?.id)), '');
    });
  }

  if (options.includeRaw) {
    lines.push('## 原始查询结果摘要', '```json', safeJsonStringify({ ...result, records: preparedRecords }, options.maxJsonChars), '```');
  }

  return {
    markdown: lines.join('\n').trim(),
    records: preparedRecords,
    assets: projection.flatAssets,
    assetsMeta: projection.assetsMeta
  };
}

function formatDetailReport(record, rawOptions = {}, assetsByRecordId = null) {
  const options = normalizeOptions(rawOptions);
  if (!record) {
    return {
      markdown: '未找到指定工具调用记录。',
      record: null,
      assets: [],
      assetsMeta: {
        total: 0,
        returned: 0,
        omitted: 0,
        perRecordCap: options.maxAssetsPerRecord,
        totalCap: options.maxAssetsTotal,
        signedUrlsEnabled: Boolean(options.hostImageOptions?.getTcrAssetKey?.() || process.env.TCR_ASSET_HMAC_KEY)
      }
    };
  }

  const projection = projectAssetsForRecords([record], assetsByRecordId, options);
  const assetSlice = projection.byRecordId.get(record?.id);
  const preparedRecord = prepareRecordForRead(record, { parseNestedJson: true, assetCount: assetSlice?.total || 0 });
  return {
    markdown: formatRecordDetail(preparedRecord, options, assetSlice),
    record: preparedRecord,
    assets: projection.flatAssets,
    assetsMeta: projection.assetsMeta
  };
}

function formatBatchDetailReport(records = [], meta = {}, rawOptions = {}, assetsByRecordId = null) {
  const options = normalizeOptions(rawOptions);
  const requestedIds = Array.isArray(meta.requestedIds) ? meta.requestedIds : [];
  const missingIds = Array.isArray(meta.missingIds) ? meta.missingIds : [];
  const safeRecords = Array.isArray(records) ? records : [];
  const projection = projectAssetsForRecords(safeRecords, assetsByRecordId, options);
  const preparedRecords = safeRecords.map(record => {
    const slice = projection.byRecordId.get(record?.id);
    return prepareRecordForRead(record, { parseNestedJson: true, assetCount: slice?.total || 0 });
  });

  const lines = [
    '# 工具调用记录批量详情',
    '',
    `- 请求记录数: ${requestedIds.length || (preparedRecords.length + missingIds.length)}`,
    `- 命中记录: ${preparedRecords.length}`,
    `- 外置多模态资产: ${projection.assetsMeta.returned}/${projection.assetsMeta.total}${projection.assetsMeta.omitted > 0 ? `（已省略 ${projection.assetsMeta.omitted} 个）` : ''}`
  ];

  if (missingIds.length > 0) {
    lines.push(`- 未找到记录ID (${missingIds.length}): ${missingIds.join(', ')}`);
  }

  if (preparedRecords.length === 0) {
    lines.push('', '未找到任何匹配的工具调用记录。');
  } else {
    preparedRecords.forEach((record, index) => {
      const assetSlice = projection.byRecordId.get(record?.id);
      lines.push(
        '',
        `## 记录 ${index + 1}/${preparedRecords.length}: ${record.toolName || 'UnknownTool'} (${record.id})`,
        '',
        formatRecordDetailBody(record, options, assetSlice, {
          headingPrefix: '###',
          includeAssetsWhenEmpty: false,
          includeGuidance: false
        })
      );
    });
    lines.push('', '请优先使用上方各条目的“返回摘要”和“多模态资源”回答用户；不要复述被截断的原始 JSON。');
  }

  return {
    markdown: lines.join('\n').trim(),
    records: preparedRecords,
    missingIds,
    assets: projection.flatAssets,
    assetsMeta: projection.assetsMeta
  };
}

module.exports = {
  MAX_ASSETS_PER_RECORD,
  MAX_ASSETS_TOTAL,
  resolveServerBaseUrl,
  projectAssetsForRecords,
  prepareRecordForRead,
  formatQueryReport,
  formatDetailReport,
  formatBatchDetailReport,
  normalizeOptions
};
