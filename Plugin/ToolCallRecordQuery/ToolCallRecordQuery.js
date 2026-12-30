#!/usr/bin/env node
const toolCallRecordStore = require('../../modules/toolCallRecordStore');
const {
  formatQueryReport,
  formatDetailReport,
  formatBatchDetailReport
} = require('./toolCallRecordReportFormatter');

const MAX_BATCH_DETAIL_IDS = 20;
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

function query(args = {}) {
  try {
    toolCallRecordStore.initialize();
    const rawId = pickRawId(args);
    const idList = toolCallRecordStore.normalizeIdList(rawId);
    const wantsDetail = args.mode === 'detail' || args.detail === true || String(args.detail || '').toLowerCase() === 'true';

    if (idList.length > 0 && wantsDetail) {
      const code = args.outcomeCode ?? args.outcome_code;
      const matches = record => !code || record?.outcomeCode === String(code);
      if (idList.length === 1) {
        const id = idList[0];
        const record = toolCallRecordStore.getRecordById(id);
        if (!record || !matches(record)) {
          return {
            status: 'success',
            result: {
              content: [{ type: 'text', text: `未找到工具调用记录: ${id}` }],
              query: { id },
              record: null
            }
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
              record
            }
          };
        }

        const report = formatDetailReport(record, buildFormatterOptions(args));
        return {
          status: 'success',
          result: {
            content: [{ type: 'text', text: report.markdown }],
            record: report.record,
            assets: report.assets
          }
        };
      }

      if (idList.length > MAX_BATCH_DETAIL_IDS) {
        return {
          status: 'error',
          error: `ToolCallRecordQuery Error: 单次 detail 批量查询最多支持 ${MAX_BATCH_DETAIL_IDS} 个记录ID（当前 ${idList.length} 个），请分批展开。`
        };
      }

      const records = toolCallRecordStore.getRecordsByIds(idList).filter(matches);
      const foundIds = new Set(records.map(record => record.id));
      const missingIds = idList.filter(id => !foundIds.has(id));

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
            records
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
          assets: report.assets
        }
      };
    }

    const query = buildQuery(args, idList);
    const result = toolCallRecordStore.queryRecords(query);

    if (wantsJsonOutput(args)) {
      const text = JSON.stringify(result, null, 2);
      return {
        status: 'success',
        result: {
          content: [{ type: 'text', text }],
          query,
          ...result
        }
      };
    }

    const report = formatQueryReport(result, query, buildFormatterOptions(args));
    return {
      status: 'success',
      result: {
        content: [{ type: 'text', text: report.markdown }],
        query,
        total: result.total,
        limit: result.limit,
        offset: result.offset,
        records: report.records,
        assets: report.assets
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
