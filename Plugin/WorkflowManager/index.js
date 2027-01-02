'use strict';

const defaultRecordStore = require('../../modules/toolCallRecordStore');
const { referencesVault } = require('../../modules/protectedToolArgs');
const { resolveRouteContract, normalizeCommandParameters } = require('../../modules/manifestContractCompiler');
const { normalizeToolResultEnvelope } = require('../../modules/toolResultNormalizer');
const { parseJsonPointer } = require('../../modules/toolCallRecordMedia');
const {
    WorkflowValidationError,
    getSharedWorkflowEngine
} = require('../../modules/workflowEngine');

const INTERNAL_EPHEMERAL_ARG_KEYS = new Set([
    'tool_name',
    'toolName',
    'valet',
    'ink',
    'river_context', // 旧审计记录可能包含整段运行时上下文
    '__vcpRequestIp',
    '__vcpSourceNode'
]);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseObjectArg(raw, fieldName, { allowEmpty = false } = {}) {
    if (raw === undefined || raw === null || raw === '') {
        if (allowEmpty) return {};
        throw new Error(`Missing required object parameter "${fieldName}".`);
    }
    if (isPlainObject(raw)) return raw;
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            if (isPlainObject(parsed)) return parsed;
        } catch (err) {
            throw new Error(`Parameter "${fieldName}" is not valid JSON: ${err.message}`);
        }
    }
    throw new Error(`Parameter "${fieldName}" must be a JSON object.`);
}

/**
 * Canonicalize workflow definition: if Agent passes steps as an array [{ id, ... }],
 * deterministically convert to canonical { [stepId]: stepSpec } map (rejecting missing/duplicate ids).
 */
function normalizeWorkflowDefinition(rawDef) {
    const def = parseObjectArg(rawDef, 'definition');
    if (!Array.isArray(def.steps)) return def;
    const stepsMap = {};
    for (let idx = 0; idx < def.steps.length; idx++) {
        const item = def.steps[idx];
        if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id.trim()) {
            throw new WorkflowValidationError([`Step at index ${idx} in steps array is missing a valid string "id".`]);
        }
        const sId = item.id.trim();
        if (Object.hasOwn(stepsMap, sId)) {
            throw new WorkflowValidationError([`Duplicate step id "${sId}" in steps array.`]);
        }
        const rest = { ...item };
        delete rest.id;
        stepsMap[sId] = rest;
    }
    return { ...def, steps: stepsMap };
}

const DEFAULT_EXCLUDED_META_TOOLS = new Set(['workflowmanager', 'toolcallrecordquery']);

function parseStringArrayArg(raw, fieldName, { allowEmpty = false } = {}) {
    if (raw === undefined || raw === null || raw === '') {
        if (allowEmpty) return [];
        throw new Error(`Parameter "${fieldName}" must be a non-empty array of strings.`);
    }
    if (Array.isArray(raw)) {
        const list = raw.map(v => String(v ?? '').trim()).filter(Boolean);
        if (list.length === 0 && !allowEmpty) {
            throw new Error(`Parameter "${fieldName}" must be a non-empty array of strings.`);
        }
        return list;
    }
    if (typeof raw === 'string' && raw.trim()) {
        const trimmed = raw.trim();
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) {
                    const list = parsed.map(v => String(v ?? '').trim()).filter(Boolean);
                    if (list.length === 0 && !allowEmpty) {
                        throw new Error(`Parameter "${fieldName}" must be a non-empty array of strings.`);
                    }
                    return list;
                }
            } catch {
                // fall through to delimiter split
            }
        }
        return trimmed.split(/[,，\s]+/).map(v => v.trim()).filter(Boolean);
    }
    if (allowEmpty) return [];
    throw new Error(`Parameter "${fieldName}" must be a non-empty array of strings.`);
}

function toSnakeIdentifier(raw, fallback = 'step') {
    const cleaned = String(raw || '')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[^A-Za-z0-9_]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toLowerCase();
    if (!cleaned) return fallback;
    return /^[a-z_]/.test(cleaned) ? cleaned.slice(0, 40) : `s_${cleaned.slice(0, 38)}`;
}

function inferJsonSchemaType(val) {
    if (typeof val === 'boolean') return { type: 'boolean', default: val };
    if (typeof val === 'number') {
        return { type: Number.isInteger(val) ? 'integer' : 'number', default: val };
    }
    if (Array.isArray(val)) {
        const firstType = val.length > 0 && typeof val[0] === 'number'
            ? (Number.isInteger(val[0]) ? 'integer' : 'number')
            : (val.length > 0 && typeof val[0] === 'boolean' ? 'boolean' : 'string');
        return { type: 'array', items: { type: firstType }, default: val };
    }
    if (isPlainObject(val)) return { type: 'object', default: val };
    return { type: 'string', default: String(val ?? '') };
}

function coerceRecordedArgBySchema(rawVal, propSpec) {
    if (typeof rawVal !== 'string' || !isPlainObject(propSpec)) return rawVal;
    const trimmed = rawVal.trim();
    const expectedType = propSpec.type;
    if (expectedType === 'array' && trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed;
        } catch { /* keep raw string */ }
    } else if (expectedType === 'object' && trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (isPlainObject(parsed)) return parsed;
        } catch { /* keep raw string */ }
    } else if ((expectedType === 'integer' || expectedType === 'number') && trimmed !== '') {
        const num = Number(trimmed);
        if (Number.isFinite(num)) {
            return expectedType === 'integer' ? Math.trunc(num) : num;
        }
    } else if (expectedType === 'boolean' && /^(true|false)$/i.test(trimmed)) {
        return trimmed.toLowerCase() === 'true';
    }
    return rawVal;
}

/**
 * Extract tool routing command & clean business arguments from a recorded call payload.
 */
function extractStepContractFromRecord(record, pluginManager) {
    const toolName = String(record.toolName || record.tool_name || '').trim();
    if (!toolName) {
        throw new Error(`Record "${record.id}" is missing toolName.`);
    }

    const rawCall = isPlainObject(record.callContent?.arguments)
        ? record.callContent.arguments
        : (isPlainObject(record.callContent)
            ? record.callContent
            : (isPlainObject(record.args) ? record.args : {}));

    const manifest = pluginManager?.plugins?.get?.(toolName) || null;
    const rawCommands = manifest?.capabilities?.invocationCommands;

    let detectedRouteKey = null;
    let detectedCommand = null;
    let explicitMaidAllowed = false;
    let matchedParamProperties = null;

    if (Array.isArray(rawCommands) && rawCommands.length > 0) {
        for (const cmd of rawCommands) {
            if (!isPlainObject(cmd)) continue;
            const route = resolveRouteContract(manifest, cmd);
            if (route.injectCommand && route.routeKey) {
                const candidateVal = rawCall[route.routeKey];
                if (
                    candidateVal !== undefined &&
                    (String(candidateVal) === String(route.routeValue) ||
                        String(candidateVal) === String(route.displayIdentifier))
                ) {
                    detectedRouteKey = route.routeKey;
                    detectedCommand = route.routeValue || String(candidateVal);
                    const norm = normalizeCommandParameters(cmd, {
                        injectCommand: route.injectCommand,
                        routeKey: route.routeKey,
                        routeValue: route.routeValue,
                        preserveExplicitMaid: true
                    });
                    matchedParamProperties = norm.jsonSchema?.properties || cmd.parameters?.properties || null;
                    explicitMaidAllowed = Boolean(isPlainObject(matchedParamProperties) && Object.hasOwn(matchedParamProperties, 'maid'));
                    break;
                }
            } else {
                const norm = normalizeCommandParameters(cmd, {
                    injectCommand: false,
                    preserveExplicitMaid: true
                });
                matchedParamProperties = norm.jsonSchema?.properties || cmd.parameters?.properties || null;
                if (isPlainObject(matchedParamProperties) && Object.hasOwn(matchedParamProperties, 'maid')) {
                    explicitMaidAllowed = true;
                }
            }
        }
    } else if (typeof rawCall.command === 'string' && rawCall.command.trim() && !/Executor$/i.test(toolName)) {
        detectedRouteKey = 'command';
        detectedCommand = rawCall.command.trim();
    } else if (typeof rawCall.action === 'string' && rawCall.action.trim()) {
        detectedRouteKey = 'action';
        detectedCommand = rawCall.action.trim();
    }

    if (!manifest && typeof rawCall.maid === 'string' && rawCall.maid.trim()) {
        // When manifest is absent (unmounted plugin), preserve explicit maid only if it targets a persona distinct from callerSignature
        const callerSig = typeof record?.callerSignature === 'string' ? record.callerSignature.trim() : '';
        if (callerSig && rawCall.maid.trim() !== callerSig) {
            explicitMaidAllowed = true;
        }
    }

    const cleanArgs = {};
    for (const [k, v] of Object.entries(rawCall)) {
        if (v === undefined || v === null) continue;
        if (INTERNAL_EPHEMERAL_ARG_KEYS.has(k)) continue;
        if (detectedRouteKey && k === detectedRouteKey) continue;
        if (k === 'maid' && !explicitMaidAllowed) continue;
        cleanArgs[k] = coerceRecordedArgBySchema(v, matchedParamProperties?.[k]);
    }

    return {
        toolName,
        command: detectedCommand,
        args: cleanArgs
    };
}

function collectRecentCleanRecords(activeStore, {
    callerMaid = null,
    limit = 10,
    toolNames = [],
    includeMetaTools = false,
    maxPages = 6
} = {}) {
    const toolFilterSet = new Set(toolNames.map(t => String(t).trim().toLowerCase()).filter(Boolean));
    const singleToolQuery = toolNames.length === 1 ? toolNames[0] : undefined;
    const excludeTools = (toolFilterSet.size === 0 && !includeMetaTools)
        ? [...DEFAULT_EXCLUDED_META_TOOLS]
        : undefined;
    const pageSize = Math.min(Math.max(limit * 4, 30), 100);
    const seenIds = new Set();
    const matched = [];
    let scannedCount = 0;
    let exhaustedSource = false;

    for (let page = 0; page < maxPages && matched.length < limit; page++) {
        const queried = activeStore.queryRecords({
            callerSignature: callerMaid || undefined,
            toolName: singleToolQuery,
            toolNames: toolNames.length > 0 ? toolNames : undefined,
            excludeToolNames: excludeTools,
            status: 'success',
            success: true,
            limit: pageSize,
            offset: page * pageSize,
            detail: true
        });
        const rawList = Array.isArray(queried?.records) ? queried.records : [];
        if (rawList.length === 0) {
            exhaustedSource = true;
            break;
        }
        let newSeenInPage = 0;
        for (const rec of rawList) {
            if (!rec || !rec.id || seenIds.has(rec.id)) continue;
            seenIds.add(rec.id);
            newSeenInPage += 1;
            scannedCount += 1;
            if (rec.success === false || rec.status === 'failure' || rec.status === 'failed' || rec.status === 'running') {
                continue;
            }
            if (callerMaid && rec.callerSignature && rec.callerSignature !== callerMaid) {
                continue;
            }
            const tLower = String(rec.toolName || '').toLowerCase();
            if (toolFilterSet.size > 0) {
                if (!toolFilterSet.has(tLower)) continue;
            } else if (!includeMetaTools && DEFAULT_EXCLUDED_META_TOOLS.has(tLower)) {
                continue;
            }
            matched.push(rec);
            if (matched.length >= limit) break;
        }
        if (rawList.length < pageSize || newSeenInPage === 0) {
            exhaustedSource = true;
            break;
        }
    }

    return {
        records: matched,
        scannedCount,
        partial: matched.length < limit && !exhaustedSource
    };
}

// Strictly immutable: returns the original `root` reference when the pointer misses
// and clones containers along the path when updated. Callers rely on reference identity.
function setAtPointerValue(root, tokens, newValue) {
    if (tokens.length === 0) return newValue;
    const parents = [];
    let cursor = root;
    for (const token of tokens) {
        if (Array.isArray(cursor)) {
            if (!/^(?:0|[1-9]\d*)$/.test(token)) return root;
            const idx = Number(token);
            if (idx < 0 || idx >= cursor.length) return root;
            parents.push({ container: cursor, key: idx, isArray: true });
            cursor = cursor[idx];
        } else if (isPlainObject(cursor)) {
            if (!Object.prototype.hasOwnProperty.call(cursor, token)) return root;
            parents.push({ container: cursor, key: token, isArray: false });
            cursor = cursor[token];
        } else {
            return root;
        }
    }
    let rebuilt = newValue;
    for (let i = parents.length - 1; i >= 0; i--) {
        const { container, key, isArray } = parents[i];
        if (isArray) {
            const copy = container.slice();
            copy[key] = rebuilt;
            rebuilt = copy;
        } else {
            rebuilt = { ...container, [key]: rebuilt };
        }
    }
    return rebuilt;
}

/**
 * Replace externalized media placeholder slots in a return payload with null
 * before normalization/lineage indexing so human placeholders never create fake edges.
 */
function stripAssetsByPointer(payload, returnAssets) {
    if (!Array.isArray(returnAssets) || returnAssets.length === 0) return payload;
    let current = payload;
    let serializeBack = false;

    if (typeof payload === 'string') {
        const trimmed = payload.trim();
        if (trimmed && (trimmed[0] === '{' || trimmed[0] === '[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed !== null && typeof parsed === 'object') {
                    current = parsed;
                    serializeBack = true;
                }
            } catch {
                // Leave plain text untouched if it is not valid JSON.
            }
        }
    }

    // Relies on setAtPointerValue being strictly immutable so `current === originalRoot`
    // accurately detects whether any pointer actually mutated the parsed JSON tree.
    const originalRoot = current;
    for (const asset of returnAssets) {
        if (!asset || typeof asset.jsonPath !== 'string') continue;
        try {
            const tokens = parseJsonPointer(asset.jsonPath);
            current = setAtPointerValue(current, tokens, null);
        } catch {
            // Skip malformed pointer metadata without breaking distillation.
        }
    }

    if (serializeBack) {
        return current === originalRoot ? payload : JSON.stringify(current);
    }
    return current;
}

function collectCallAssetArgs(record, callAssets) {
    const byArgKey = new Map();
    if (!Array.isArray(callAssets) || callAssets.length === 0) return byArgKey;
    const hasArgumentsWrapper = isPlainObject(record?.callContent?.arguments);

    for (const asset of callAssets) {
        if (!asset || typeof asset.jsonPath !== 'string') continue;
        let tokens;
        try {
            tokens = parseJsonPointer(asset.jsonPath);
        } catch {
            continue;
        }
        if (tokens.length === 0) continue;
        let argKey = null;
        if (hasArgumentsWrapper) {
            if (tokens[0] !== 'arguments' || tokens.length < 2) continue;
            argKey = tokens[1];
        } else {
            argKey = tokens[0];
        }
        if (!argKey) continue;
        let list = byArgKey.get(argKey);
        if (!list) {
            list = [];
            byArgKey.set(argKey, list);
        }
        list.push(asset);
    }
    return byArgKey;
}

function formatAssetSummary(assets) {
    return assets
        .map(a => `${a.mime || a.declaredMime || a.mediaKind || 'media'}:${a.status || 'externalized'}`)
        .join(', ');
}

function allocateInputKey(argKey, stepId, inputProperties) {
    let inputKey = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(argKey)
        ? argKey
        : toSnakeIdentifier(argKey, 'media_input');
    if (Object.hasOwn(inputProperties, inputKey)) {
        inputKey = `${stepId}_${inputKey}`;
    }
    let suffix = 2;
    const baseKey = inputKey;
    while (Object.hasOwn(inputProperties, inputKey)) {
        inputKey = `${baseKey}_${suffix++}`;
    }
    return inputKey;
}

/**
 * Attempt to rewrite a literal argument value into a `$steps.<prevId>.*` reference
 * by matching against previous normalized outputs.
 */
function stitchValueAgainstUpstream(val, priorSteps) {
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed.length < 6) return { value: val, stitched: false };

        // Search from most recent upstream step backwards for exact or embedded lineage
        for (let idx = priorSteps.length - 1; idx >= 0; idx--) {
            const prev = priorSteps[idx];
            const env = prev.envelope;

            if (typeof env.text === 'string' && env.text.trim().length >= 6) {
                if (trimmed === env.text.trim()) {
                    return { value: `$steps.${prev.stepId}.text`, stitched: true };
                }
            }

            if (Array.isArray(env.media) && env.media.length > 0) {
                for (let mIdx = 0; mIdx < env.media.length; mIdx++) {
                    const mediaUrl = env.media[mIdx]?.url;
                    if (typeof mediaUrl === 'string' && mediaUrl.length >= 6 && trimmed === mediaUrl.trim()) {
                        return { value: `$steps.${prev.stepId}.media[${mIdx}].url`, stitched: true };
                    }
                }
            }

            if (isPlainObject(env.data)) {
                for (const [dKey, dVal] of Object.entries(env.data)) {
                    if (!/^[A-Za-z0-9_-]+$/.test(dKey)) continue;
                    if ((typeof dVal === 'string' || typeof dVal === 'number') && String(dVal).trim().length >= 6) {
                        if (trimmed === String(dVal).trim()) {
                            return { value: `$steps.${prev.stepId}.data.${dKey}`, stitched: true };
                        }
                    }
                }
            }

            // Substring interpolation when upstream text (>= 12 chars) is embedded inside a longer prompt/note
            if (typeof env.text === 'string') {
                const prevText = env.text.trim();
                if (prevText.length >= 12 && val.includes(prevText)) {
                    return {
                        value: val.split(prevText).join(`{{$steps.${prev.stepId}.text}}`),
                        stitched: true
                    };
                }
            }
        }
        return { value: val, stitched: false };
    }

    if (Array.isArray(val)) {
        let anyStitched = false;
        const nextArr = val.map((item) => {
            const res = stitchValueAgainstUpstream(item, priorSteps);
            if (res.stitched) anyStitched = true;
            return res.value;
        });
        return { value: nextArr, stitched: anyStitched };
    }

    if (isPlainObject(val)) {
        let anyStitched = false;
        const nextObj = {};
        for (const [k, v] of Object.entries(val)) {
            const res = stitchValueAgainstUpstream(v, priorSteps);
            if (res.stitched) anyStitched = true;
            nextObj[k] = res.value;
        }
        return { value: nextObj, stitched: anyStitched };
    }

    return { value: val, stitched: false };
}

function createWorkflowManagerService({
    workflowEngine = null,
    pluginManager = null,
    recordStore = defaultRecordStore
} = {}) {
    const getEngine = () => workflowEngine || getSharedWorkflowEngine({ pluginManager, recordStore });

    async function processToolCall(rawArgs = {}, context = {}) {
        if (referencesVault(rawArgs)) {
            return {
                status: 'error',
                error: 'Workflow arguments or definition cannot reference protected Vault secrets.'
            };
        }

        const command = String(rawArgs.command || 'ListWorkflows').trim();
        const engine = getEngine();

        try {
            switch (command) {
                case 'ListWorkflows': {
                    const workflows = engine.listWorkflowSummaries();
                    const includeRuns = rawArgs.includeRuns === true || rawArgs.includeRuns === 'true';
                    const limit = Math.min(Math.max(1, Number.parseInt(rawArgs.limit, 10) || 15), 100);
                    return {
                        status: 'success',
                        count: workflows.length,
                        workflows,
                        ...(includeRuns ? { recentRuns: engine.listRecentRuns({ limit }) } : {})
                    };
                }

                case 'GetWorkflow': {
                    const workflowId = String(rawArgs.workflowId || '').trim();
                    if (!workflowId) throw new Error('Missing required parameter "workflowId".');
                    const loaded = await engine.getWorkflow(workflowId);
                    const includeRuns = rawArgs.includeRuns !== false && rawArgs.includeRuns !== 'false';
                    return {
                        status: 'success',
                        ...loaded,
                        ...(includeRuns ? { recentRuns: engine.listRecentRuns({ workflowId, limit: 10 }) } : {})
                    };
                }

                case 'ValidateWorkflow': {
                    const definition = normalizeWorkflowDefinition(rawArgs.definition);
                    if (referencesVault(definition)) {
                        throw new Error('Workflow definition cannot reference protected Vault tokens.');
                    }
                    const verifyPlugins = rawArgs.verifyPlugins !== false && rawArgs.verifyPlugins !== 'false';
                    const report = engine.validateWorkflow(definition, {
                        verifyPlugins: verifyPlugins && Boolean(engine.pluginManager)
                    });
                    return {
                        status: report.valid ? 'success' : 'invalid',
                        valid: report.valid,
                        errors: report.errors,
                        ...(report.valid ? {
                            layers: report.layers,
                            dependencies: report.dependencies,
                            fallbackOnlySteps: report.fallbackOnlySteps
                        } : {})
                    };
                }

                case 'SaveWorkflow': {
                    const definition = normalizeWorkflowDefinition(rawArgs.definition);
                    if (referencesVault(definition)) {
                        throw new Error('Workflow definition cannot reference protected Vault tokens.');
                    }
                    const verifyPlugins = rawArgs.verifyPlugins !== false && rawArgs.verifyPlugins !== 'false';
                    const saved = await engine.saveWorkflow(definition, {
                        verifyPlugins: verifyPlugins && Boolean(engine.pluginManager)
                    });
                    return {
                        status: 'success',
                        message: `Workflow "${definition.id}" validated and saved to disk.`,
                        ...saved
                    };
                }

                case 'DeleteWorkflow': {
                    const workflowId = String(rawArgs.workflowId || '').trim();
                    if (!workflowId) throw new Error('Missing required parameter "workflowId".');
                    const deleted = await engine.deleteWorkflow(workflowId);
                    return {
                        status: deleted ? 'success' : 'not_found',
                        deleted,
                        workflowId
                    };
                }

                case 'RunWorkflow': {
                    const workflowId = String(rawArgs.workflowId || '').trim();
                    if (!workflowId) throw new Error('Missing required parameter "workflowId".');
                    const inputs = parseObjectArg(rawArgs.inputs, 'inputs', { allowEmpty: true });
                    const pinnedSteps = parseObjectArg(rawArgs.pinnedSteps, 'pinnedSteps', { allowEmpty: true });
                    const callerMaid = typeof rawArgs.maid === 'string' && rawArgs.maid.trim()
                        ? rawArgs.maid.trim()
                        : 'WorkflowManager';

                    const snapshot = await engine.runWorkflow(workflowId, inputs, {
                        callerMaid,
                        pinnedSteps,
                        signal: context?.signal || null
                    });
                    return {
                        status: snapshot.status === 'succeeded' ? 'success' : 'error',
                        runId: snapshot.runId,
                        workflowId: snapshot.workflowId,
                        workflowStatus: snapshot.status,
                        durationMs: snapshot.durationMs,
                        layers: snapshot.layers,
                        steps: snapshot.steps,
                        outputs: snapshot.outputs,
                        ...(snapshot.error ? { error: snapshot.error } : {})
                    };
                }

                case 'ListRecentRecords': {
                    const activeStore = engine.recordStore || recordStore;
                    if (!activeStore || typeof activeStore.queryRecords !== 'function') {
                        throw new Error('ToolCallRecordStore.queryRecords is unavailable in current runtime.');
                    }
                    const allCallers = rawArgs.allCallers === true || rawArgs.allCallers === 'true';
                    const callerMaid = allCallers
                        ? null
                        : (typeof (rawArgs.caller || rawArgs.callerMaid || rawArgs.maid) === 'string'
                            ? String(rawArgs.caller || rawArgs.callerMaid || rawArgs.maid).trim() || null
                            : null);
                    const limit = Math.min(Math.max(1, Number.parseInt(rawArgs.limit, 10) || 10), 50);
                    const toolNames = parseStringArrayArg(rawArgs.toolNames, 'toolNames', { allowEmpty: true });
                    const includeMetaTools = rawArgs.includeMetaTools === true || rawArgs.includeMetaTools === 'true';

                    const { records: rawMatched, scannedCount, partial } = collectRecentCleanRecords(activeStore, {
                        callerMaid,
                        limit,
                        toolNames,
                        includeMetaTools
                    });
                    const matched = rawMatched.map((rec) => {
                        const extracted = extractStepContractFromRecord(rec, engine.pluginManager || pluginManager);
                        const rawOutput = rec.returnContent ?? rec.result ?? '';
                        const env = normalizeToolResultEnvelope(rawOutput);
                        return {
                            id: rec.id,
                            toolName: extracted.toolName,
                            command: extracted.command || null,
                            caller: rec.callerSignature || null,
                            sourceNode: rec.sourceNode || null,
                            startedAt: rec.startedAt || null,
                            durationMs: rec.durationMs ?? null,
                            argsPreview: JSON.stringify(extracted.args).slice(0, 200),
                            outputPreview: String(env.text || '').slice(0, 200)
                        };
                    });

                    return {
                        status: 'success',
                        caller: callerMaid || 'all',
                        count: matched.length,
                        scannedCount,
                        partial,
                        records: matched
                    };
                }

                case 'DistillFromRecords': {
                    const workflowId = String(rawArgs.workflowId || '').trim();
                    const name = String(rawArgs.name || '').trim();
                    if (!workflowId) throw new Error('Missing required parameter "workflowId".');
                    if (!name) throw new Error('Missing required parameter "name".');
                    const recordIds = parseStringArrayArg(rawArgs.recordIds, 'recordIds', { allowEmpty: true });

                    const activeStore = engine.recordStore || recordStore;
                    if (!activeStore) {
                        throw new Error('ToolCallRecordStore is unavailable in current runtime.');
                    }

                    let orderedRecords = [];
                    let recentScanDiagnostics = null;
                    if (recordIds.length > 0) {
                        if (typeof activeStore.getRecordsByIds !== 'function') {
                            throw new Error('ToolCallRecordStore.getRecordsByIds is unavailable in current runtime.');
                        }
                        const fetched = activeStore.getRecordsByIds(recordIds);
                        const byId = new Map(fetched.map(r => [r.id, r]));
                        const missingIds = recordIds.filter(id => !byId.has(id));
                        if (missingIds.length > 0) {
                            throw new Error(`ToolCallRecord(s) not found: ${missingIds.join(', ')}`);
                        }
                        orderedRecords = recordIds.map(id => byId.get(id));
                    } else {
                        const rawFilter = rawArgs.recentFilter !== undefined && rawArgs.recentFilter !== null && rawArgs.recentFilter !== ''
                            ? parseObjectArg(rawArgs.recentFilter, 'recentFilter')
                            : (rawArgs.recentCount ? { limit: Number(rawArgs.recentCount) } : null);
                        if (!rawFilter) {
                            throw new Error('Provide either non-empty "recordIds" (["tcr-..."]) or "recentFilter" ({ limit, callerMaid?, toolNames? }) for DistillFromRecords.');
                        }
                        if (typeof activeStore.queryRecords !== 'function') {
                            throw new Error('ToolCallRecordStore.queryRecords is unavailable for recentFilter.');
                        }
                        const allCallers = rawFilter.allCallers === true || rawFilter.allCallers === 'true';
                        const filterCaller = allCallers
                            ? null
                            : (typeof (rawFilter.callerMaid || rawFilter.caller || rawArgs.maid) === 'string'
                                ? String(rawFilter.callerMaid || rawFilter.caller || rawArgs.maid).trim() || null
                                : null);
                        const limit = Math.min(Math.max(1, Number.parseInt(rawFilter.limit, 10) || 5), 25);
                        const toolNames = parseStringArrayArg(rawFilter.toolNames, 'recentFilter.toolNames', { allowEmpty: true });
                        const includeMetaTools = rawFilter.includeMetaTools === true || rawFilter.includeMetaTools === 'true';

                        const collected = collectRecentCleanRecords(activeStore, {
                            callerMaid: filterCaller,
                            limit,
                            toolNames,
                            includeMetaTools
                        });
                        orderedRecords = collected.records;
                        recentScanDiagnostics = {
                            scannedCount: collected.scannedCount,
                            partial: collected.partial
                        };
                        if (orderedRecords.length === 0) {
                            throw new Error('No matching successful tool call records found for recentFilter.');
                        }
                        // queryRecords returns newest-first; reverse prior to timestamp sort for natural chronological order
                        orderedRecords.reverse();
                    }

                    // Sort chronologically if all records carry valid startedAt timestamps
                    if (orderedRecords.every(r => r.startedAt && Number.isFinite(Date.parse(r.startedAt)))) {
                        orderedRecords.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
                    }

                    const failedRecords = orderedRecords.filter(
                        r => r.success === false || r.status === 'failure' || r.status === 'failed'
                    );
                    if (failedRecords.length > 0) {
                        throw new Error(
                            `Cannot distill failed tool call record(s): ${failedRecords.map(r => r.id).join(', ')}`
                        );
                    }

                    let assetsByRecordId = new Map();
                    if (typeof activeStore.getAssetsByRecordIds === 'function') {
                        const queriedAssets = activeStore.getAssetsByRecordIds(orderedRecords.map(r => r.id));
                        if (queriedAssets instanceof Map) {
                            assetsByRecordId = queriedAssets;
                        }
                    }

                    const usedStepIds = new Set();
                    const priorSteps = [];
                    const compiledStepsMap = {};
                    const orderedStepIds = [];
                    const inputProperties = {};
                    const inputRequired = [];
                    const stitchedLinks = [];

                    for (let i = 0; i < orderedRecords.length; i++) {
                        const rec = orderedRecords[i];
                        const recAssets = assetsByRecordId.get(rec.id) || [];
                        const callAssets = recAssets.filter(a => a && a.field === 'call');
                        const returnAssets = recAssets.filter(a => a && a.field === 'return');
                        const callAssetArgMap = collectCallAssetArgs(rec, callAssets);

                        const extracted = extractStepContractFromRecord(rec, engine.pluginManager || pluginManager);
                        let stepId = `step${i + 1}_${toSnakeIdentifier(extracted.toolName, 'tool')}`;
                        let suffix = 2;
                        while (usedStepIds.has(stepId)) {
                            stepId = `${stepId}_${suffix++}`;
                        }
                        usedStepIds.add(stepId);

                        const stepArgs = {};
                        for (const [argKey, argVal] of Object.entries(extracted.args)) {
                            // Never leak externalized call-domain placeholders into defaults, literals, or fake links.
                            if (callAssetArgMap.has(argKey)) {
                                const argAssets = callAssetArgMap.get(argKey);
                                const schemaType = Array.isArray(argVal)
                                    ? 'array'
                                    : (isPlainObject(argVal) ? 'object' : 'string');
                                const inputKey = allocateInputKey(argKey, stepId, inputProperties);
                                inputProperties[inputKey] = {
                                    type: schemaType,
                                    description: `${extracted.toolName} 输入参数 ${argKey}（含已外置多模态资产 [${formatAssetSummary(argAssets)}]，请运行时传入真实数据）`
                                };
                                inputRequired.push(inputKey);
                                stepArgs[argKey] = `$inputs.${inputKey}`;
                                continue;
                            }

                            if (i > 0) {
                                const stitched = stitchValueAgainstUpstream(argVal, priorSteps);
                                if (stitched.stitched) {
                                    stepArgs[argKey] = stitched.value;
                                    stitchedLinks.push({ targetStep: stepId, arg: argKey, expression: stitched.value });
                                    continue;
                                }
                            }

                            // Promote first-step external business parameters to top-level workflow inputsSchema
                            if (
                                i === 0 &&
                                argKey !== 'maid' &&
                                /^[A-Za-z_][A-Za-z0-9_-]*$/.test(argKey) &&
                                (typeof argVal === 'string' || typeof argVal === 'number' || typeof argVal === 'boolean' || Array.isArray(argVal) || isPlainObject(argVal))
                            ) {
                                const inputKey = allocateInputKey(argKey, stepId, inputProperties);
                                inputProperties[inputKey] = {
                                    ...inferJsonSchemaType(argVal),
                                    description: `${extracted.toolName} 输入参数 ${argKey}`
                                };
                                inputRequired.push(inputKey);
                                stepArgs[argKey] = `$inputs.${inputKey}`;
                            } else {
                                stepArgs[argKey] = argVal;
                            }
                        }

                        const stepDef = {
                            label: `${extracted.toolName}${extracted.command ? ` (${extracted.command})` : ''}`,
                            op: 'tool',
                            tool: extracted.toolName,
                            ...(extracted.command ? { command: extracted.command } : {}),
                            args: stepArgs
                        };
                        compiledStepsMap[stepId] = stepDef;
                        orderedStepIds.push(stepId);

                        const rawOutput = rec.returnContent ?? rec.result ?? '';
                        const outputForLineage = returnAssets.length > 0
                            ? stripAssetsByPointer(rawOutput, returnAssets)
                            : rawOutput;
                        priorSteps.push({
                            stepId,
                            recordId: rec.id,
                            envelope: normalizeToolResultEnvelope(outputForLineage)
                        });
                    }

                    const lastStepId = orderedStepIds[orderedStepIds.length - 1];
                    const distilledDefinition = {
                        id: workflowId,
                        name,
                        version: '1.0.0',
                        description: typeof rawArgs.description === 'string' && rawArgs.description.trim()
                            ? rawArgs.description.trim()
                            : `从历史调用记录 (${orderedRecords.map(r => r.id).join(' -> ')}) 自动提炼的工作流`,
                        inputsSchema: {
                            type: 'object',
                            ...(inputRequired.length > 0 ? { required: inputRequired } : {}),
                            properties: inputProperties
                        },
                        steps: compiledStepsMap,
                        outputs: {
                            text: `$steps.${lastStepId}.text`,
                            data: `$steps.${lastStepId}.data`
                        }
                    };

                    const validation = engine.validateWorkflow(distilledDefinition, {
                        verifyPlugins: Boolean(engine.pluginManager)
                    });
                    if (!validation.valid) {
                        throw new WorkflowValidationError(validation.errors);
                    }

                    const shouldSave = rawArgs.save === true || rawArgs.save === 'true';
                    let savedMeta = null;
                    if (shouldSave) {
                        savedMeta = await engine.saveWorkflow(distilledDefinition, {
                            verifyPlugins: Boolean(engine.pluginManager)
                        });
                    }

                    return {
                        status: 'success',
                        saved: shouldSave,
                        ...(savedMeta?.filePath ? { filePath: savedMeta.filePath } : {}),
                        ...(recentScanDiagnostics || {}),
                        distilledRecordIds: orderedRecords.map(r => r.id),
                        stitchedLinks,
                        layers: validation.layers,
                        definition: distilledDefinition
                    };
                }

                default:
                    return {
                        status: 'error',
                        error: `Unknown WorkflowManager command "${command}". Expected one of: ListWorkflows, GetWorkflow, ValidateWorkflow, SaveWorkflow, DeleteWorkflow, RunWorkflow, ListRecentRecords, DistillFromRecords.`
                    };
            }
        } catch (err) {
            if (err instanceof WorkflowValidationError) {
                return {
                    status: 'error',
                    code: 'WORKFLOW_VALIDATION_FAILED',
                    error: err.message,
                    errors: err.errors
                };
            }
            return {
                status: 'error',
                error: err.message || String(err)
            };
        }
    }

    return {
        processToolCall
    };
}

let activeService = createWorkflowManagerService();

exports.initialize = (config, dependencies = {}) => {
    void config;
    const pluginManager = dependencies.pluginManager || null;
    const recordStore = dependencies.recordStore || defaultRecordStore;
    const workflowEngine = dependencies.workflowEngine || getSharedWorkflowEngine({ pluginManager, recordStore });
    activeService = createWorkflowManagerService({
        workflowEngine,
        pluginManager,
        recordStore
    });
};

exports.processToolCall = (args, context) => activeService.processToolCall(args, context);
exports.createWorkflowManagerService = createWorkflowManagerService;
