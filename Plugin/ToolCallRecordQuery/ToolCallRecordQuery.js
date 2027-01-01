#!/usr/bin/env node
const toolCallRecordStore = require('../../modules/toolCallRecordStore');
const { buildQueryRef, isValidQueryRef, MAX_RECORD_CHARS } = require('../../modules/toolCallRecordQueryRef');
const {
  formatQueryReport,
  formatDetailReport,
  formatBatchDetailReport
} = require('./toolCallRecordReportFormatter');

const MAX_BATCH_DETAIL_IDS = 20;
const DEFAULT_JSON_DETAIL_MAX_CHARS = 32_000;
const DEFAULT_JSON_BATCH_TOTAL_MAX_CHARS = 64_000;
const SELF_TOOL_NAME = 'ToolCallRecordQuery';
const SELF_TOOL_NAME_LOWER = SELF_TOOL_NAME.toLowerCase();

let hostImageOptions;
exports.initialize = (config = {}, { pluginManager } = {}) => {
  hostImageOptions = {
    getKey: () => pluginManager?.getResolvedPluginConfigValue?.('ImageServer', 'Image_Key'),
    usePublicUrl: config.USE_PUBLIC_URL,
    projectRoot: config.PROJECT_BASE_PATH
  };
};

function parseInput(raw) {
  if (!raw || !raw.trim()) return {};
  return JSON.parse(raw);
}

function normalizeBoolean(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', '成功', '是'].includes(normalized)) return true;
  if (['false', '0', 'no', 'n', '失败', '否'].includes(normalized)) return false;
  return undefined;
}

function pickRawId(args = {}) {
  for (const candidate of [args.id, args.recordId, args.record_id]) {
    if (candidate === undefined || candidate === null) continue;
    if (Array.isArray(candidate)) {
      if (candidate.length > 0) return candidate;
      continue;
    }
    if (String(candidate).trim() !== '') return candidate;
  }
  return undefined;
}

function buildQuery(args, idList = []) {
  return {
    id: idList.length === 1 ? idList[0] : (idList.length > 1 ? idList : undefined),
    toolName: args.targetTool || args.toolName || args.tool_name || args.tool,
    callerSignature: args.callerSignature || args.caller || args.maid || args.valet,
    callerType: args.callerType || args.caller_type,
    status: args.status,
    outcomeCode: args.outcomeCode ?? args.outcome_code,
    success: normalizeBoolean(args.success),
    from: args.from || args.startTime || args.start_time || args.startedAfter,
    to: args.to || args.endTime || args.end_time || args.startedBefore,
    search: args.search || args.keyword || args.q,
    limit: args.limit ?? (idList.length > 1 ? idList.length : undefined),
    offset: args.offset,
    order: args.order,
    detail: args.detail === true || String(args.detail || '').toLowerCase() === 'true'
  };
}

function wantsJsonOutput(args = {}) {
  return String(args.format || args.output || '').trim().toLowerCase() === 'json';
}

function resolveDetailReadMaxChars(args = {}, { outputFormat = 'markdown', batchSize = 1 } = {}) {
  const fallback = outputFormat === 'json'
    ? (batchSize > 1
      ? Math.max(2_000, Math.floor(DEFAULT_JSON_BATCH_TOTAL_MAX_CHARS / batchSize))
      : DEFAULT_JSON_DETAIL_MAX_CHARS)
    : MAX_RECORD_CHARS;
  const raw = args.maxChars ?? args.max_chars;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(MAX_RECORD_CHARS, Math.floor(parsed));
}

function explicitlyTargetsSelfTool(rawToolFilter) {
  return typeof rawToolFilter === 'string' &&
    rawToolFilter.trim().toLowerCase().includes(SELF_TOOL_NAME_LOWER);
}

function matchesSqlLike(text, pattern) {
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '_' || pattern[pi] === text[ti])) {
      ti += 1;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === '%') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '%') pi += 1;
  return pi === pattern.length;
}

function toolFilterCouldMatchSelf(rawToolFilter) {
  if (typeof rawToolFilter !== 'string' || !rawToolFilter.trim()) return true;
  return matchesSqlLike(SELF_TOOL_NAME_LOWER, `%${rawToolFilter.trim().toLowerCase()}%`);
}

function normalizePositiveInt(value, fallback, min = 0) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.floor(parsed));
}

// 默认排除 ToolCallRecordQuery 本身（走 SQL LOWER(tool_name) NOT IN 索引，不拼 status != 'running'）。
// 仅当调用方未传 id、未显式指定查 ToolCallRecordQuery 且未传 includeMetaTools=true 时启用。
function applyDefaultSelfExclusion(query, args = {}, idList = []) {
  const includeMetaTools = normalizeBoolean(args.includeMetaTools ?? args.include_meta_tools) === true;
  if (idList.length > 0 || includeMetaTools || explicitlyTargetsSelfTool(query.toolName)) {
    const filterSelfRunningInJs =
      idList.length === 0 &&
      !query.status &&
      toolFilterCouldMatchSelf(query.toolName);
    return { storeQuery: query, filterSelfRunningInJs };
  }
  return {
    storeQuery: { ...query, excludeToolNames: [SELF_TOOL_NAME] },
    filterSelfRunningInJs: false
  };
}

function isRunningSelfRecord(record) {
  const name = String(record?.toolName || '').trim().toLowerCase();
  return name === SELF_TOOL_NAME_LOWER && record?.status === 'running';
}

// 低频路径（显式查自身 / includeMetaTools 且未传 status）：
// 精确统计并分页跳过顶部/在途 running 的 ToolCallRecordQuery 行，保证 limit/offset/total 全准。
function queryWithoutRunningSelfRecords(query) {
  const cfg = toolCallRecordStore.getConfig() || {};
  const defaultLimit = normalizePositiveInt(cfg.defaultQueryLimit, 20, 1);
  const maxLimit = normalizePositiveInt(cfg.maxQueryLimit, 100, 1);
  const requestedLimit = Math.min(normalizePositiveInt(query.limit, defaultLimit, 1), maxLimit);
  const requestedOffset = normalizePositiveInt(query.offset, 0, 0);

  const runningSelf = toolCallRecordStore.queryRecords({
    ...query,
    toolNames: [SELF_TOOL_NAME],
    status: 'running',
    limit: 1,
    offset: 0,
    detail: false
  });
  const runningCount = Number(runningSelf?.total || 0);
  if (runningCount <= 0) {
    return toolCallRecordStore.queryRecords(query);
  }

  const collected = [];
  let scanOffset = 0;
  let skippedNonRunning = 0;
  let rawTotal = 0;
  let limit = requestedLimit;
  let fetchedAny = false;

  while (collected.length < requestedLimit) {
    const remaining = requestedLimit - collected.length;
    const windowNeed = Math.max(remaining, (requestedOffset - skippedNonRunning) + remaining);
    const batchLimit = Math.min(maxLimit, Math.max(1, windowNeed + runningCount));
    const page = toolCallRecordStore.queryRecords({
      ...query,
      limit: batchLimit,
      offset: scanOffset
    });
    if (!fetchedAny) {
      rawTotal = Number(page?.total || 0);
      limit = page?.limit ?? requestedLimit;
      fetchedAny = true;
    }
    const rows = Array.isArray(page?.records) ? page.records : [];
    if (rows.length === 0) break;

    for (const record of rows) {
      if (isRunningSelfRecord(record)) continue;
      if (skippedNonRunning < requestedOffset) {
        skippedNonRunning += 1;
        continue;
      }
      collected.push(record);
      if (collected.length >= requestedLimit) break;
    }

    scanOffset += rows.length;
    if (rows.length < batchLimit || scanOffset >= rawTotal) break;
  }

  return {
    status: 'success',
    total: Math.max(0, rawTotal - runningCount),
    limit,
    offset: requestedOffset,
    records: collected
  };
}

function buildFormatterOptions(args = {}) {
  return {
    hostImageOptions,
    migrateMultimodal: args.migrateMultimodal !== false && args.migrate_multimodal !== false,
    includeRaw: args.includeRaw === true || args.include_raw === true || String(args.includeRaw || args.include_raw || '').toLowerCase() === 'true',
    maxTextChars: args.maxTextChars || args.max_text_chars,
    maxJsonChars: args.maxJsonChars || args.max_json_chars,
    maxRecords: args.maxRecords || args.max_records || args.limit
  };
}

function runStoreOperationQuietly(operation) {
  const originalLog = console.log;
  console.log = (...args) => {
    console.error(...args);
  };

  try {
    return operation();
  } finally {
    console.log = originalLog;
  }
}

function resolvePointerRefFromRecord(record) {
  if (!record || record.toolName !== SELF_TOOL_NAME) return null;
  if (isValidQueryRef(record.returnContent?.queryRef)) {
    return record.returnContent.queryRef;
  }
  if (
    record.truncated === true &&
    typeof record.returnContent === 'string' &&
    typeof toolCallRecordStore.getQueryRefPointerById === 'function'
  ) {
    const pointer = toolCallRecordStore.getQueryRefPointerById(record.id);
    if (isValidQueryRef(pointer?.queryRef)) {
      return pointer.queryRef;
    }
  }
  return null;
}

// 仅在 AI 单查一条 ToolCallRecordQuery 详情时展开深度 1：
// 严格不递归，子记录若仍是 ToolCallRecordQuery 则仅保留其 queryRef 指针。
function buildDepthOneExpandedResponse(sourceRecord, pointerRef, { args, outputFormat, formatterOptions, queryRef }) {
  const matchedIds = toolCallRecordStore.normalizeIdList(pointerRef.matchedIds);
  const expandIds = matchedIds.slice(0, MAX_BATCH_DETAIL_IDS);
  const unexpandedIds = matchedIds.slice(MAX_BATCH_DETAIL_IDS);

  const childReadMaxChars = expandIds.length > 0
    ? resolveDetailReadMaxChars(args, {
      outputFormat,
      batchSize: outputFormat === 'json' ? expandIds.length : 1
    })
    : MAX_RECORD_CHARS;

  const childRecords = expandIds.length > 0
    ? toolCallRecordStore.getRecordsByIds(expandIds, { maxChars: childReadMaxChars })
    : [];
  const foundChildIds = new Set(childRecords.map(item => item.id));
  const missingChildIds = expandIds.filter(childId => !foundChildIds.has(childId));

  if (outputFormat === 'json') {
    const payload = {
      status: 'success',
      sourceQueryRecordId: sourceRecord.id,
      expandedDepth: 1,
      queryMode: pointerRef.mode,
      queryFormat: pointerRef.format || 'markdown',
      requestedIds: expandIds,
      totalMatched: matchedIds.length,
      found: childRecords.length,
      missingIds: missingChildIds,
      ...(unexpandedIds.length > 0 ? { unexpandedIds } : {}),
      records: childRecords
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      record: sourceRecord,
      records: childRecords,
      requestedIds: expandIds,
      missingIds: missingChildIds,
      ...(unexpandedIds.length > 0 ? { unexpandedIds } : {}),
      queryRef
    };
  }

  const headerLines = [
    '# 工具调用记录详情（指针深度 1 展开）',
    '',
    `- 来源查询记录ID: ${sourceRecord.id}`,
    `- 原查询模式: ${pointerRef.mode} | 原输出格式: ${pointerRef.format || 'markdown'} | 原命中数: ${matchedIds.length} | 本次展开: ${childRecords.length}`
  ];
  if (unexpandedIds.length > 0) {
    headerLines.push(`- 超出单次展开上限 (${MAX_BATCH_DETAIL_IDS}) 未展开 (${unexpandedIds.length}): ${unexpandedIds.join(', ')}`);
  }
  headerLines.push('- 深度说明: 仅展开 1 层；若下方子记录本身也是 ToolCallRecordQuery，则仅返回其 queryRef 指针，不继续递归展开。');

  if (matchedIds.length === 0) {
    headerLines.push('', '该次查询未命中任何记录（0 条），无可展开内容。');
    return {
      content: [{ type: 'text', text: headerLines.join('\n') }],
      record: sourceRecord,
      records: [],
      requestedIds: [],
      missingIds: [],
      assets: [],
      queryRef
    };
  }

  const report = formatBatchDetailReport(
    childRecords,
    { requestedIds: expandIds, missingIds: missingChildIds },
    formatterOptions
  );
  const bodyMarkdown = report.markdown.replace(/^# 工具调用记录批量详情\r?\n\r?\n?/, '');
  headerLines.push('', bodyMarkdown);

  return {
    content: [{ type: 'text', text: headerLines.join('\n').trim() }],
    record: sourceRecord,
    records: report.records,
    requestedIds: expandIds,
    missingIds: report.missingIds,
    ...(unexpandedIds.length > 0 ? { unexpandedIds } : {}),
    assets: report.assets,
    queryRef
  };
}

function query(args = {}) {
  try {
    toolCallRecordStore.initialize();
    const rawId = pickRawId(args);
    const idList = toolCallRecordStore.normalizeIdList(rawId);
    const wantsDetail = args.mode === 'detail' || args.detail === true || String(args.detail || '').toLowerCase() === 'true';
    const outputFormat = wantsJsonOutput(args) ? 'json' : 'markdown';

    if (idList.length > 0 && wantsDetail) {
      const code = args.outcomeCode ?? args.outcome_code;
      const matches = record => !code || record?.outcomeCode === String(code);
      if (idList.length === 1) {
        const id = idList[0];
        const readMaxChars = resolveDetailReadMaxChars(args, { outputFormat, batchSize: 1 });
        const record = toolCallRecordStore.getRecordById(id, { maxChars: readMaxChars });
        const matched = record && matches(record);
        const queryRef = buildQueryRef({
          mode: 'detail',
          format: outputFormat,
          requestedIds: idList,
          matchedIds: matched ? [record.id] : [],
          missingIds: matched ? [] : [id],
          total: matched ? 1 : 0
        });
        if (!matched) {
          return {
            status: 'success',
            result: {
              content: [{ type: 'text', text: `未找到工具调用记录: ${id}` }],
              query: { id },
              record: null,
              queryRef
            }
          };
        }

        const formatterOptions = buildFormatterOptions(args);
        const pointerRef = resolvePointerRefFromRecord(record);
        if (pointerRef) {
          return {
            status: 'success',
            result: buildDepthOneExpandedResponse(record, pointerRef, {
              args,
              outputFormat,
              formatterOptions,
              queryRef
            })
          };
        }

        if (wantsJsonOutput(args)) {
          return {
            status: 'success',
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({ status: 'success', record }, null, 2)
              }],
              record,
              queryRef
            }
          };
        }

        const report = formatDetailReport(record, formatterOptions);
        return {
          status: 'success',
          result: {
            content: [{ type: 'text', text: report.markdown }],
            record: report.record,
            assets: report.assets,
            queryRef
          }
        };
      }

      if (idList.length > MAX_BATCH_DETAIL_IDS) {
        return {
          status: 'error',
          error: `ToolCallRecordQuery Error: 单次 detail 批量查询最多支持 ${MAX_BATCH_DETAIL_IDS} 个记录ID（当前 ${idList.length} 个），请分批展开。`
        };
      }

      const readMaxChars = resolveDetailReadMaxChars(args, { outputFormat, batchSize: idList.length });
      const records = toolCallRecordStore.getRecordsByIds(idList, { maxChars: readMaxChars }).filter(matches);
      const foundIds = new Set(records.map(record => record.id));
      const missingIds = idList.filter(id => !foundIds.has(id));
      const queryRef = buildQueryRef({
        mode: 'batch_detail',
        format: outputFormat,
        requestedIds: idList,
        matchedIds: records.map(record => record.id),
        missingIds,
        total: records.length
      });

      if (wantsJsonOutput(args)) {
        const payload = {
          status: 'success',
          requestedIds: idList,
          totalRequested: idList.length,
          found: records.length,
          missingIds,
          records
        };
        return {
          status: 'success',
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            requestedIds: idList,
            missingIds,
            records,
            queryRef
          }
        };
      }

      const report = formatBatchDetailReport(
        records,
        { requestedIds: idList, missingIds },
        buildFormatterOptions(args)
      );
      return {
        status: 'success',
        result: {
          content: [{ type: 'text', text: report.markdown }],
          requestedIds: idList,
          missingIds: report.missingIds,
          records: report.records,
          assets: report.assets,
          queryRef
        }
      };
    }

    const rawQuery = buildQuery(args, idList);
    const { storeQuery, filterSelfRunningInJs } = applyDefaultSelfExclusion(rawQuery, args, idList);
    const result = filterSelfRunningInJs
      ? queryWithoutRunningSelfRecords(storeQuery)
      : toolCallRecordStore.queryRecords(storeQuery);
    const queryRef = buildQueryRef({
      mode: 'list',
      format: outputFormat,
      requestedIds: idList,
      matchedIds: (result.records || []).map(record => record.id),
      total: result.total,
      limit: result.limit,
      offset: result.offset
    });

    if (wantsJsonOutput(args)) {
      const text = JSON.stringify(result, null, 2);
      return {
        status: 'success',
        result: {
          content: [{ type: 'text', text }],
          query: rawQuery,
          ...result,
          queryRef
        }
      };
    }

    const report = formatQueryReport(result, rawQuery, buildFormatterOptions(args));
    return {
      status: 'success',
      result: {
        content: [{ type: 'text', text: report.markdown }],
        query: rawQuery,
        total: result.total,
        limit: result.limit,
        offset: result.offset,
        records: report.records,
        assets: report.assets,
        queryRef
      }
    };
  } catch (error) {
    return {
      status: 'error',
      error: `ToolCallRecordQuery Error: ${error.message}`
    };
  }
}

// Direct hybrid ABI: the host owns the shared database and its lifetime.
exports.processToolCall = async args => {
  const response = query(args);
  if (response.status === 'error') throw new Error(response.error);
  return response.result;
};

async function main() {
  const chunks = [];
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    const response = runStoreOperationQuietly(() => query(parseInput(chunks.join(''))));
    if (response.status === 'error') process.exitCode = 1;
    console.log(JSON.stringify(response));
  } catch (error) {
    console.log(JSON.stringify({ status: 'error', error: 'ToolCallRecordQuery Error: ' + error.message }));
    process.exitCode = 1;
  } finally {
    toolCallRecordStore.shutdown();
  }
}

if (require.main === module) main();
