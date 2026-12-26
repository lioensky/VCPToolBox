'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resolveRouteContract, normalizeCommandParameters } = require('./manifestContractCompiler');
const { normalizeToolResultEnvelope, unwrapThrownToolError } = require('./toolResultNormalizer');

const SAFE_WORKFLOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_RUN_ID_RE = /^wfr-[0-9]+-[A-Za-z0-9_-]{4,64}$/;
const SAFE_STEP_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const VALID_STEP_OPS = new Set(['tool', 'transform', 'map', 'switch', 'llm']);
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

const DIRECT_REF_RE = /^\$(inputs|steps|item|index|value)(?:(?:\.[A-Za-z0-9_-]+)|(?:\[\d+\]))*$/;
const WRAPPED_SINGLE_REF_RE = /^\{\{\s*(\$(?:inputs|steps|item|index|value)(?:(?:\.[A-Za-z0-9_-]+)|(?:\[\d+\]))*)\s*\}\}$/;
const TEMPLATE_REF_RE = /\{\{\s*(\$(?:inputs|steps|item|index|value)(?:(?:\.[A-Za-z0-9_-]+)|(?:\[\d+\]))*)\s*\}\}/g;
const ANY_STEP_REF_SCAN_RE = /\$steps\.([A-Za-z_][A-Za-z0-9_-]*)/g;
const ANY_INPUT_REF_SCAN_RE = /\$inputs\.([A-Za-z_][A-Za-z0-9_-]*)/g;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

class WorkflowValidationError extends Error {
    constructor(errors) {
        const list = Array.isArray(errors) ? errors : [String(errors)];
        super(`Workflow validation failed: ${list.join('; ')}`);
        this.name = 'WorkflowValidationError';
        this.errors = list;
    }
}

class WorkflowStepError extends Error {
    constructor(message, { stepId = null, envelope = null, code = null } = {}) {
        super(message);
        this.name = 'WorkflowStepError';
        this.stepId = stepId;
        this.envelope = envelope;
        this.code = code;
    }
}

function tokenizePath(expr) {
    const tokens = [];
    const segmentRe = /\.([A-Za-z0-9_-]+)|\[(\d+)\]/g;
    let match;
    while ((match = segmentRe.exec(expr)) !== null) {
        if (match[1] !== undefined) {
            if (FORBIDDEN_PATH_SEGMENTS.has(match[1])) return null;
            tokens.push(match[1]);
        } else if (match[2] !== undefined) {
            tokens.push(Number.parseInt(match[2], 10));
        }
    }
    return tokens;
}

function safeGetByTokens(target, tokens) {
    if (!tokens) return undefined;
    let cur = target;
    for (const seg of tokens) {
        if (cur === null || cur === undefined) return undefined;
        if (typeof seg === 'number') {
            if (!Array.isArray(cur) || seg < 0 || seg >= cur.length) return undefined;
            cur = cur[seg];
        } else {
            if (typeof cur !== 'object' || FORBIDDEN_PATH_SEGMENTS.has(seg)) return undefined;
            if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
            cur = cur[seg];
        }
    }
    return cur;
}

function resolveRefExpression(refExpr, evalCtx) {
    const trimmed = refExpr.trim();
    const rootMatch = /^\$(inputs|steps|item|index|value)(.*)$/.exec(trimmed);
    if (!rootMatch) return undefined;
    const rootKind = rootMatch[1];
    const tail = rootMatch[2] || '';

    let rootObj;
    if (rootKind === 'inputs') rootObj = evalCtx.inputs;
    else if (rootKind === 'steps') rootObj = evalCtx.steps;
    else if (rootKind === 'item') rootObj = evalCtx.item;
    else if (rootKind === 'index') rootObj = evalCtx.index;
    else if (rootKind === 'value') rootObj = evalCtx.value;

    if (!tail) return rootObj;
    const tokens = tokenizePath(tail);
    if (!tokens) return undefined;
    return safeGetByTokens(rootObj, tokens);
}

function evaluateTemplateOrValue(rawVal, evalCtx) {
    if (typeof rawVal === 'string') {
        const trimmed = rawVal.trim();
        if (DIRECT_REF_RE.test(trimmed)) {
            return resolveRefExpression(trimmed, evalCtx);
        }
        const wrapped = WRAPPED_SINGLE_REF_RE.exec(trimmed);
        if (wrapped && wrapped[0] === rawVal.trim()) {
            // Check that there isn't a second {{...}} inside rawVal
            const allMatches = [...rawVal.matchAll(TEMPLATE_REF_RE)];
            if (allMatches.length === 1 && allMatches[0][0] === trimmed) {
                return resolveRefExpression(wrapped[1], evalCtx);
            }
        }
        if (rawVal.includes('{{') && rawVal.includes('$')) {
            return rawVal.replace(TEMPLATE_REF_RE, (_full, expr) => {
                const val = resolveRefExpression(expr, evalCtx);
                if (val === undefined || val === null) return '';
                return typeof val === 'object' ? JSON.stringify(val) : String(val);
            });
        }
        return rawVal;
    }

    if (Array.isArray(rawVal)) {
        return rawVal.map(item => evaluateTemplateOrValue(item, evalCtx));
    }

    if (isPlainObject(rawVal)) {
        const out = {};
        for (const [k, v] of Object.entries(rawVal)) {
            if (FORBIDDEN_PATH_SEGMENTS.has(k)) continue;
            out[k] = evaluateTemplateOrValue(v, evalCtx);
        }
        return out;
    }

    return rawVal;
}

function collectReferencesFromNode(node, stepRefs, inputRefs) {
    if (typeof node === 'string') {
        let m;
        ANY_STEP_REF_SCAN_RE.lastIndex = 0;
        while ((m = ANY_STEP_REF_SCAN_RE.exec(node)) !== null) {
            stepRefs.add(m[1]);
        }
        ANY_INPUT_REF_SCAN_RE.lastIndex = 0;
        while ((m = ANY_INPUT_REF_SCAN_RE.exec(node)) !== null) {
            inputRefs.add(m[1]);
        }
        return;
    }
    if (Array.isArray(node)) {
        for (const item of node) collectReferencesFromNode(item, stepRefs, inputRefs);
        return;
    }
    if (isPlainObject(node)) {
        for (const [k, v] of Object.entries(node)) {
            if (k === 'fallbackStepId') continue;
            collectReferencesFromNode(v, stepRefs, inputRefs);
        }
    }
}

function isTruthyConditionValue(val) {
    if (typeof val === 'boolean') return val;
    if (val === null || val === undefined) return false;
    if (typeof val === 'number') return val !== 0 && !Number.isNaN(val);
    if (typeof val === 'string') {
        const lower = val.trim().toLowerCase();
        return lower !== '' && lower !== 'false' && lower !== '0' && lower !== 'null' && lower !== 'undefined';
    }
    if (Array.isArray(val)) return val.length > 0;
    return true;
}

function evaluatePredicate(leftVal, op, rightVal) {
    switch (op) {
        case '==':
        case 'eq':
            return leftVal === rightVal || String(leftVal ?? '') === String(rightVal ?? '');
        case '!=':
        case 'neq':
            return !(leftVal === rightVal || String(leftVal ?? '') === String(rightVal ?? ''));
        case '>':
            return Number(leftVal) > Number(rightVal);
        case '>=':
            return Number(leftVal) >= Number(rightVal);
        case '<':
            return Number(leftVal) < Number(rightVal);
        case '<=':
            return Number(leftVal) <= Number(rightVal);
        case 'contains':
            if (Array.isArray(leftVal)) return leftVal.includes(rightVal);
            return String(leftVal ?? '').includes(String(rightVal ?? ''));
        case 'notContains':
            if (Array.isArray(leftVal)) return !leftVal.includes(rightVal);
            return !String(leftVal ?? '').includes(String(rightVal ?? ''));
        case 'startsWith':
            return String(leftVal ?? '').startsWith(String(rightVal ?? ''));
        case 'endsWith':
            return String(leftVal ?? '').endsWith(String(rightVal ?? ''));
        case 'matchesRegex': {
            try {
                const re = new RegExp(String(rightVal ?? ''));
                return re.test(String(leftVal ?? ''));
            } catch {
                return false;
            }
        }
        case 'in':
            return Array.isArray(rightVal) && rightVal.includes(leftVal);
        case 'isEmpty':
            if (leftVal === null || leftVal === undefined || leftVal === '') return true;
            if (Array.isArray(leftVal)) return leftVal.length === 0;
            if (isPlainObject(leftVal)) return Object.keys(leftVal).length === 0;
            return false;
        case 'isNotEmpty':
            return !evaluatePredicate(leftVal, 'isEmpty');
        case 'truthy':
            return isTruthyConditionValue(leftVal);
        case 'falsy':
            return !isTruthyConditionValue(leftVal);
        default:
            return false;
    }
}

function evaluateConditionSpec(condSpec, evalCtx) {
    if (condSpec === undefined || condSpec === null) return true;
    if (typeof condSpec === 'boolean') return condSpec;
    if (typeof condSpec === 'string') {
        const resolved = evaluateTemplateOrValue(condSpec, evalCtx);
        return isTruthyConditionValue(resolved);
    }
    if (!isPlainObject(condSpec)) return Boolean(condSpec);

    if (Array.isArray(condSpec.all)) {
        return condSpec.all.every(sub => evaluateConditionSpec(sub, evalCtx));
    }
    if (Array.isArray(condSpec.any)) {
        return condSpec.any.some(sub => evaluateConditionSpec(sub, evalCtx));
    }
    if (Object.hasOwn(condSpec, 'not')) {
        return !evaluateConditionSpec(condSpec.not, evalCtx);
    }

    const left = evaluateTemplateOrValue(condSpec.left, evalCtx);
    const right = evaluateTemplateOrValue(condSpec.right, evalCtx);
    const op = condSpec.op || '==';
    return evaluatePredicate(left, op, right);
}

function applyTransformOperation(currentVal, opSpec, baseEvalCtx) {
    const stepCtx = { ...baseEvalCtx, value: currentVal };
    const kind = opSpec?.kind;
    switch (kind) {
        case 'pick': {
            const pathStr = String(opSpec.path || '').trim();
            if (!pathStr) return currentVal;
            const normalizedPath = pathStr.startsWith('.') || pathStr.startsWith('[') ? pathStr : `.${pathStr}`;
            const tokens = tokenizePath(normalizedPath);
            return tokens ? safeGetByTokens(currentVal, tokens) : undefined;
        }
        case 'default': {
            const isBlank = currentVal === undefined || currentVal === null || currentVal === '';
            return isBlank ? evaluateTemplateOrValue(opSpec.value, stepCtx) : currentVal;
        }
        case 'jsonParse': {
            if (typeof currentVal !== 'string') return currentVal;
            try {
                return JSON.parse(currentVal);
            } catch {
                if (Object.hasOwn(opSpec, 'fallback')) {
                    return evaluateTemplateOrValue(opSpec.fallback, stepCtx);
                }
                throw new Error('transform.jsonParse failed: invalid JSON string');
            }
        }
        case 'jsonStringify': {
            return opSpec.pretty ? JSON.stringify(currentVal, null, 2) : JSON.stringify(currentVal);
        }
        case 'template': {
            return evaluateTemplateOrValue(String(opSpec.template ?? ''), stepCtx);
        }
        case 'regex': {
            const text = typeof currentVal === 'string'
                ? currentVal
                : (currentVal === null || currentVal === undefined ? '' : JSON.stringify(currentVal));
            const pattern = String(opSpec.pattern || '');
            const flags = String(opSpec.flags ?? 'g');
            const mode = opSpec.mode || 'matchAll';
            const groupIdx = Number.isInteger(opSpec.group) ? opSpec.group : null;
            const regex = new RegExp(pattern, flags);

            if (mode === 'test') return regex.test(text);
            if (mode === 'replace') {
                const replacement = String(evaluateTemplateOrValue(opSpec.replacement ?? '', stepCtx));
                return text.replace(regex, replacement);
            }
            if (mode === 'split') return text.split(regex);
            if (mode === 'match') {
                const single = text.match(new RegExp(pattern, flags.replace(/g/g, '')));
                if (!single) return null;
                return groupIdx !== null ? (single[groupIdx] ?? null) : single[0];
            }
            // matchAll
            const globalRe = flags.includes('g') ? regex : new RegExp(pattern, `${flags}g`);
            const matches = [];
            let m;
            while ((m = globalRe.exec(text)) !== null) {
                if (groupIdx !== null) {
                    if (m[groupIdx] !== undefined) matches.push(m[groupIdx]);
                } else if (m.length > 1 && m[1] !== undefined) {
                    matches.push(m[1]);
                } else {
                    matches.push(m[0]);
                }
                if (m[0].length === 0) globalRe.lastIndex++;
            }
            return matches;
        }
        case 'filterArray': {
            const arr = Array.isArray(currentVal) ? currentVal : [];
            const field = typeof opSpec.field === 'string' && opSpec.field.trim() ? opSpec.field.trim() : null;
            const op = opSpec.op || 'truthy';
            const right = evaluateTemplateOrValue(opSpec.value, stepCtx);
            return arr.filter(item => {
                const left = field
                    ? safeGetByTokens(item, tokenizePath(field.startsWith('[') ? field : `.${field}`))
                    : item;
                return evaluatePredicate(left, op, right);
            });
        }
        case 'mapField': {
            const arr = Array.isArray(currentVal) ? currentVal : [];
            const field = String(opSpec.path || '').trim();
            if (!field) return arr;
            const tokens = tokenizePath(field.startsWith('[') || field.startsWith('.') ? field : `.${field}`);
            return arr.map(item => safeGetByTokens(item, tokens));
        }
        case 'slice': {
            if (!Array.isArray(currentVal) && typeof currentVal !== 'string') return currentVal;
            const start = Number.isInteger(opSpec.start) ? opSpec.start : 0;
            const end = Number.isInteger(opSpec.end) ? opSpec.end : undefined;
            return currentVal.slice(start, end);
        }
        case 'unique': {
            if (!Array.isArray(currentVal)) return currentVal;
            const seen = new Set();
            const out = [];
            for (const item of currentVal) {
                const key = typeof item === 'object' ? JSON.stringify(item) : item;
                if (!seen.has(key)) {
                    seen.add(key);
                    out.push(item);
                }
            }
            return out;
        }
        case 'join': {
            if (!Array.isArray(currentVal)) return String(currentVal ?? '');
            const sep = typeof opSpec.separator === 'string' ? opSpec.separator : '\n';
            return currentVal.map(v => (typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''))).join(sep);
        }
        default:
            throw new Error(`Unsupported transform operation kind: "${kind}"`);
    }
}

function sleepWithSignal(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason || new Error('Workflow aborted'));
            return;
        }
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason || new Error('Workflow aborted'));
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

async function defaultHostLlmClient({ model, systemPrompt, prompt, temperature = 0.3, signal }) {
    const baseUrl = String(
        process.env.API_URL || process.env.API_Url || process.env.VCP_API_URL || ''
    ).trim().replace(/\/+$/, '');
    const apiKey = String(
        process.env.API_Key || process.env.API_KEY || process.env.VCP_API_KEY || ''
    ).trim();
    if (!baseUrl) {
        throw new Error('Host LLM endpoint (API_URL) is not configured for workflow llm step.');
    }
    const targetModel = (!model || model === 'auto' || model === 'auto-fast')
        ? (process.env.DEFAULT_MODEL || process.env.JEV_MODEL || process.env.TagModel || 'gpt-4o-mini')
        : model;
    const chatUrl = baseUrl.endsWith('/v1')
        ? `${baseUrl}/chat/completions`
        : (/\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/v1/chat/completions`);

    const messages = [];
    if (systemPrompt && String(systemPrompt).trim()) {
        messages.push({ role: 'system', content: String(systemPrompt) });
    }
    messages.push({ role: 'user', content: String(prompt ?? '') });

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetch(chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            model: targetModel,
            messages,
            temperature,
            stream: false
        }),
        signal
    });
    if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }
    const json = await res.json();
    const content = json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text ?? '';
    return String(content);
}

class WorkflowEngine {
    constructor({
        workflowsDir = null,
        runsDir = null,
        pluginManager = null,
        recordStore = null,
        llmClient = null,
        toolDispatcher = null,
        defaultCallerMaid = 'Human'
    } = {}) {
        const rootDir = path.join(__dirname, '..');
        this.workflowsDir = workflowsDir || path.join(rootDir, 'Workflows');
        this.runsDir = runsDir || path.join(rootDir, 'VCPWorkflowRuns');
        this.pluginManager = pluginManager;
        this.recordStore = recordStore;
        this.llmClient = typeof llmClient === 'function' ? llmClient : defaultHostLlmClient;
        this.toolDispatcher = typeof toolDispatcher === 'function' ? toolDispatcher : null;
        this.defaultCallerMaid = defaultCallerMaid;

        this.activeRuns = new Map(); // runId -> { abortController, promise, snapshot, subscribers: Set<fn> }
        this.recentRuns = new Map(); // runId -> snapshot (bounded LRU)
        this.maxRecentRuns = 60;
        this._diskRunsHydrated = false;
    }

    _assertSafeWorkflowId(id) {
        const clean = typeof id === 'string' ? id.trim() : '';
        if (!SAFE_WORKFLOW_ID_RE.test(clean)) {
            throw new WorkflowValidationError([
                `Invalid workflow id "${id}": must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.`
            ]);
        }
        return clean;
    }

    _workflowFilePath(id) {
        const safeId = this._assertSafeWorkflowId(id);
        return path.join(this.workflowsDir, `${safeId}.workflow.json`);
    }

    ensureDirectoriesSync() {
        fs.mkdirSync(this.workflowsDir, { recursive: true });
        fs.mkdirSync(this.runsDir, { recursive: true });
    }

    /**
     * Compile & statically validate a WorkflowDefinition:
     * - Schema & identifier sanity
     * - Automatic single-source DAG topology derivation from $steps.<dep> references
     * - Cycle detection with exact cycle path diagnostics
     * - Plugin & required parameter static verification against manifestContractCompiler
     * - Separation of fallback-only steps from primary execution layers
     */
    compileTopology(def, { verifyPlugins = true } = {}) {
        const errors = [];
        if (!isPlainObject(def)) {
            return { valid: false, errors: ['Workflow definition must be a JSON object.'] };
        }

        const id = typeof def.id === 'string' ? def.id.trim() : '';
        if (!SAFE_WORKFLOW_ID_RE.test(id)) {
            errors.push(`Invalid workflow id "${def.id || ''}": expected 1-64 alphanumeric/hyphen/underscore characters.`);
        }
        const name = typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id;

        if (!isPlainObject(def.steps) || Object.keys(def.steps).length === 0) {
            errors.push('Workflow "steps" must be a non-empty object.');
            return { valid: false, errors };
        }

        const stepIds = Object.keys(def.steps);
        const stepIdSet = new Set(stepIds);
        const declaredInputs = isPlainObject(def.inputsSchema?.properties)
            ? new Set(Object.keys(def.inputsSchema.properties))
            : null;

        const dependencies = new Map(); // stepId -> Set<depStepId>
        const fallbackTargets = new Set(); // stepIds referenced as fallbackStepId
        const fallbackOwners = new Map(); // fallbackStepId -> Set<ownerStepId>

        for (const stepId of stepIds) {
            if (!SAFE_STEP_ID_RE.test(stepId) || FORBIDDEN_PATH_SEGMENTS.has(stepId)) {
                errors.push(`Invalid step id "${stepId}".`);
                continue;
            }
            const step = def.steps[stepId];
            if (!isPlainObject(step)) {
                errors.push(`Step "${stepId}" must be an object.`);
                continue;
            }
            if (!VALID_STEP_OPS.has(step.op)) {
                errors.push(`Step "${stepId}" has unsupported op "${step.op}". Allowed: ${[...VALID_STEP_OPS].join(', ')}.`);
                continue;
            }

            const stepRefs = new Set();
            const inputRefs = new Set();
            collectReferencesFromNode(step, stepRefs, inputRefs);

            if (Array.isArray(step.dependsOn)) {
                for (const dep of step.dependsOn) {
                    if (typeof dep === 'string' && dep.trim()) stepRefs.add(dep.trim());
                }
            }

            for (const depId of stepRefs) {
                if (depId === stepId) {
                    errors.push(`Step "${stepId}" cannot reference itself ($steps.${stepId}).`);
                } else if (!stepIdSet.has(depId)) {
                    errors.push(`Step "${stepId}" references unknown step "$steps.${depId}".`);
                }
            }

            if (declaredInputs) {
                for (const inKey of inputRefs) {
                    if (!declaredInputs.has(inKey)) {
                        errors.push(`Step "${stepId}" references undeclared input "$inputs.${inKey}".`);
                    }
                }
            }

            if (step.fallbackStepId !== undefined && step.fallbackStepId !== null) {
                const fbId = String(step.fallbackStepId).trim();
                if (!stepIdSet.has(fbId)) {
                    errors.push(`Step "${stepId}" specifies unknown fallbackStepId "${fbId}".`);
                } else if (fbId === stepId) {
                    errors.push(`Step "${stepId}" cannot use itself as fallbackStepId.`);
                } else {
                    fallbackTargets.add(fbId);
                    if (!fallbackOwners.has(fbId)) fallbackOwners.set(fbId, new Set());
                    fallbackOwners.get(fbId).add(stepId);
                }
            }

            // Operator-specific static validation
            if (step.op === 'tool') {
                this._validateToolStepSpec(stepId, step, errors, verifyPlugins);
            } else if (step.op === 'map') {
                if (step.items === undefined) {
                    errors.push(`Map step "${stepId}" requires an "items" property.`);
                }
                if (!isPlainObject(step.iterator) || !['tool', 'transform', 'llm'].includes(step.iterator.op)) {
                    errors.push(`Map step "${stepId}" requires an "iterator" with op in [tool, transform, llm].`);
                } else if (step.iterator.op === 'tool') {
                    this._validateToolStepSpec(`${stepId}.iterator`, step.iterator, errors, verifyPlugins);
                }
            } else if (step.op === 'llm') {
                if (typeof step.prompt !== 'string' || !step.prompt.trim()) {
                    errors.push(`LLM step "${stepId}" requires a non-empty "prompt" string.`);
                }
            }

            dependencies.set(stepId, stepRefs);
        }

        // Validate outputs references
        if (def.outputs !== undefined) {
            if (!isPlainObject(def.outputs)) {
                errors.push('Workflow "outputs" must be an object when provided.');
            } else {
                const outStepRefs = new Set();
                const outInputRefs = new Set();
                collectReferencesFromNode(def.outputs, outStepRefs, outInputRefs);
                for (const depId of outStepRefs) {
                    if (!stepIdSet.has(depId)) {
                        errors.push(`Workflow "outputs" references unknown step "$steps.${depId}".`);
                    }
                }
                if (declaredInputs) {
                    for (const inKey of outInputRefs) {
                        if (!declaredInputs.has(inKey)) {
                            errors.push(`Workflow "outputs" references undeclared input "$inputs.${inKey}".`);
                        }
                    }
                }
            }
        }

        if (errors.length > 0) {
            return { valid: false, errors };
        }

        // Cycle check across all edges (including fallback edges to prevent fallback recursion loops)
        const fullAdj = new Map();
        for (const sId of stepIds) fullAdj.set(sId, new Set());
        for (const [targetId, deps] of dependencies.entries()) {
            for (const sourceId of deps) {
                if (fullAdj.has(sourceId)) fullAdj.get(sourceId).add(targetId);
            }
        }
        for (const [fbId, owners] of fallbackOwners.entries()) {
            for (const ownerId of owners) {
                fullAdj.get(ownerId).add(fbId);
            }
        }

        const cyclePath = this._findCycle(stepIds, fullAdj);
        if (cyclePath) {
            return {
                valid: false,
                errors: [`Circular dependency detected: ${cyclePath.join(' -> ')}`]
            };
        }

        // Determine fallback-only nodes: nodes targeted by fallbackStepId that are NOT depended on
        // by any primary non-fallback node or outputs (unless outputs references the primary node).
        const referencedByPrimary = new Set();
        for (const [sId, deps] of dependencies.entries()) {
            if (!fallbackTargets.has(sId)) {
                for (const dep of deps) referencedByPrimary.add(dep);
            }
        }
        if (isPlainObject(def.outputs)) {
            const outStepRefs = new Set();
            collectReferencesFromNode(def.outputs, outStepRefs, new Set());
            for (const dep of outStepRefs) referencedByPrimary.add(dep);
        }

        const fallbackOnlySteps = new Set();
        for (const fbId of fallbackTargets) {
            if (!referencedByPrimary.has(fbId)) {
                fallbackOnlySteps.add(fbId);
            }
        }

        // Kahn layered topological sort on primary DAG nodes
        const primaryIds = stepIds.filter(sId => !fallbackOnlySteps.has(sId));
        const inDegree = new Map();
        const adj = new Map();
        for (const sId of primaryIds) {
            inDegree.set(sId, 0);
            adj.set(sId, []);
        }
        for (const sId of primaryIds) {
            for (const depId of dependencies.get(sId) || []) {
                if (adj.has(depId)) {
                    adj.get(depId).push(sId);
                    inDegree.set(sId, inDegree.get(sId) + 1);
                }
            }
        }

        const layers = [];
        let currentLayer = [];
        for (const [sId, deg] of inDegree.entries()) {
            if (deg === 0) currentLayer.push(sId);
        }

        while (currentLayer.length > 0) {
            layers.push(currentLayer);
            const nextLayer = [];
            for (const u of currentLayer) {
                for (const v of adj.get(u) || []) {
                    const nextDeg = inDegree.get(v) - 1;
                    inDegree.set(v, nextDeg);
                    if (nextDeg === 0) nextLayer.push(v);
                }
            }
            currentLayer = nextLayer;
        }

        const dependenciesPlain = {};
        for (const [sId, deps] of dependencies.entries()) {
            dependenciesPlain[sId] = [...deps];
        }

        return {
            valid: true,
            errors: [],
            id,
            name,
            layers,
            dependencies: dependenciesPlain,
            fallbackOnlySteps: [...fallbackOnlySteps]
        };
    }

    _validateToolStepSpec(label, step, errors, verifyPlugins) {
        const toolName = typeof step.tool === 'string' ? step.tool.trim() : '';
        if (!toolName) {
            errors.push(`Tool step "${label}" requires a non-empty "tool" name.`);
            return;
        }
        if (step.args !== undefined && !isPlainObject(step.args)) {
            errors.push(`Tool step "${label}" "args" must be an object.`);
            return;
        }

        if (!verifyPlugins || !this.pluginManager?.plugins) return;
        const manifest = this.pluginManager.plugins.get(toolName);
        if (!manifest) {
            errors.push(`Tool step "${label}" references unregistered plugin "${toolName}".`);
            return;
        }

        if (manifest.pluginType && !manifest.isDistributed) {
            const pType = String(manifest.pluginType).trim().toLowerCase();
            const proto = manifest.communication?.protocol
                ? String(manifest.communication.protocol).trim().toLowerCase()
                : null;
            const isChromeDirect = manifest.name === 'ChromeControl' && proto === 'direct';
            const isHybridDirect = pType === 'hybridservice' && (!proto || proto === 'direct');
            const isStdioTool = (pType === 'synchronous' || pType === 'asynchronous') && (!proto || proto === 'stdio');

            if (!isChromeDirect && !isHybridDirect && !isStdioTool) {
                const hint = pType === 'static'
                    ? ' Static placeholder plugins expose {{placeholder}} variables for "llm" prompts rather than callable tool commands.'
                    : '';
                errors.push(
                    `Tool step "${label}" references non-executable plugin "${toolName}" (pluginType="${manifest.pluginType}").${hint}`
                );
                return;
            }
        }

        const commands = manifest.capabilities?.invocationCommands;
        if (!Array.isArray(commands) || commands.length === 0) return;

        const matched = this._matchManifestCommand(manifest, step.command);
        if (step.command && !matched) {
            errors.push(`Tool step "${label}" specifies unknown command "${step.command}" for plugin "${toolName}".`);
            return;
        }
        const targetCmd = matched || commands[0];
        const route = resolveRouteContract(manifest, targetCmd);
        const normalized = normalizeCommandParameters(targetCmd, {
            injectCommand: route.injectCommand,
            routeKey: route.routeKey,
            routeValue: route.routeValue,
            fallbackExtractFromDescription: true,
            preserveExplicitMaid: false
        });

        const providedArgs = step.args || {};
        for (const reqKey of normalized.jsonSchema.required || []) {
            const propSpec = normalized.jsonSchema.properties?.[reqKey];
            const hasSchemaDefault = propSpec && propSpec.default !== undefined;
            const hasProvided = Object.hasOwn(providedArgs, reqKey) && providedArgs[reqKey] !== undefined && providedArgs[reqKey] !== '';
            if (!hasProvided && !hasSchemaDefault) {
                errors.push(`Tool step "${label}" (${toolName}) is missing required argument "${reqKey}".`);
            }
        }
    }

    _matchManifestCommand(manifest, requestedCommand) {
        const commands = manifest?.capabilities?.invocationCommands;
        if (!Array.isArray(commands) || commands.length === 0) return null;
        if (!requestedCommand) return commands[0];
        const target = String(requestedCommand).trim();
        for (const cmd of commands) {
            if (!cmd) continue;
            const route = resolveRouteContract(manifest, cmd);
            if (
                route.routeValue === target ||
                route.displayIdentifier === target ||
                cmd.command === target ||
                cmd.commandIdentifier === target ||
                cmd.name === target
            ) {
                return cmd;
            }
        }
        return null;
    }

    _findCycle(nodeIds, adjMap) {
        const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
        const parent = new Map();
        for (const id of nodeIds) state.set(id, 0);

        const dfs = (u) => {
            state.set(u, 1);
            for (const v of adjMap.get(u) || []) {
                const vState = state.get(v);
                if (vState === 1) {
                    const cycle = [v, u];
                    let cur = u;
                    while (cur !== v && parent.has(cur)) {
                        cur = parent.get(cur);
                        cycle.push(cur);
                    }
                    cycle.reverse();
                    return cycle;
                }
                if (vState === 0) {
                    parent.set(v, u);
                    const found = dfs(v);
                    if (found) return found;
                }
            }
            state.set(u, 2);
            return null;
        };

        for (const id of nodeIds) {
            if (state.get(id) === 0) {
                const cycle = dfs(id);
                if (cycle) return cycle;
            }
        }
        return null;
    }

    validateWorkflow(def, options = {}) {
        return this.compileTopology(def, options);
    }

    // --- Disk CRUD ---

    listWorkflows() {
        if (!fs.existsSync(this.workflowsDir)) return [];
        const entries = fs.readdirSync(this.workflowsDir, { withFileTypes: true });
        const out = [];
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.workflow.json')) continue;
            const fullPath = path.join(this.workflowsDir, entry.name);
            try {
                const stat = fs.statSync(fullPath);
                const raw = fs.readFileSync(fullPath, 'utf8');
                const parsed = JSON.parse(raw);
                const compiled = this.compileTopology(parsed, { verifyPlugins: false });
                out.push({
                    definition: parsed,
                    compiled,
                    updatedAt: stat.mtime.toISOString()
                });
            } catch (err) {
                console.warn(`[WorkflowEngine] Skipping malformed workflow file ${entry.name}: ${err.message}`);
            }
        }
        out.sort((a, b) => String(a.definition.id || '').localeCompare(String(b.definition.id || '')));
        return out;
    }

    listWorkflowSummaries() {
        return this.listWorkflows().map(({ definition, compiled, updatedAt }) => ({
            id: definition.id,
            name: definition.name || definition.id,
            description: definition.description || '',
            inputsSchema: definition.inputsSchema || { type: 'object', properties: {} },
            stepCount: isPlainObject(definition.steps) ? Object.keys(definition.steps).length : 0,
            layers: compiled.valid ? compiled.layers : [],
            dependencies: compiled.valid ? compiled.dependencies : {},
            valid: compiled.valid,
            updatedAt
        }));
    }

    async getWorkflow(id) {
        const filePath = this._workflowFilePath(id);
        const raw = await fsp.readFile(filePath, 'utf8');
        const definition = JSON.parse(raw);
        const stat = await fsp.stat(filePath);
        // Compile structural DAG topology without rejecting legacy/chaos test plugins already persisted on disk
        const compiled = this.compileTopology(definition, { verifyPlugins: false });
        return {
            definition,
            compiled,
            updatedAt: stat.mtime.toISOString()
        };
    }

    async saveWorkflow(def, { verifyPlugins = true } = {}) {
        const compiled = this.compileTopology(def, { verifyPlugins });
        if (!compiled.valid) {
            throw new WorkflowValidationError(compiled.errors);
        }
        await fsp.mkdir(this.workflowsDir, { recursive: true });
        const normalizedDef = {
            schemaVersion: '1.0',
            ...def,
            id: compiled.id,
            name: compiled.name
        };
        const filePath = this._workflowFilePath(compiled.id);
        const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
        await fsp.writeFile(tmpPath, JSON.stringify(normalizedDef, null, 2), 'utf8');
        await fsp.rename(tmpPath, filePath);
        return {
            filePath,
            definition: normalizedDef,
            compiled
        };
    }

    async deleteWorkflow(id) {
        const filePath = this._workflowFilePath(id);
        try {
            await fsp.unlink(filePath);
            return true;
        } catch (err) {
            if (err.code === 'ENOENT') return false;
            throw err;
        }
    }

    // --- Execution Engine ---

    _resolveWorkflowInputs(def, rawInputs = {}) {
        const inputs = {};
        const schema = def.inputsSchema;
        if (isPlainObject(schema?.properties)) {
            for (const [key, prop] of Object.entries(schema.properties)) {
                if (Object.hasOwn(rawInputs, key) && rawInputs[key] !== undefined && rawInputs[key] !== '') {
                    inputs[key] = rawInputs[key];
                } else if (isPlainObject(prop) && prop.default !== undefined) {
                    inputs[key] = prop.default;
                }
            }
            for (const reqKey of schema.required || []) {
                if (!Object.hasOwn(inputs, reqKey) || inputs[reqKey] === undefined || inputs[reqKey] === '') {
                    throw new WorkflowValidationError([`Missing required workflow input "${reqKey}".`]);
                }
            }
        }
        for (const [k, v] of Object.entries(rawInputs || {})) {
            if (!FORBIDDEN_PATH_SEGMENTS.has(k) && !Object.hasOwn(inputs, k)) {
                inputs[k] = v;
            }
        }
        return inputs;
    }

    async _dispatchSingleTool(toolName, args, execMeta) {
        if (this.toolDispatcher) {
            return await this.toolDispatcher(toolName, args, execMeta);
        }
        if (this.pluginManager && typeof this.pluginManager.processToolCall === 'function') {
            return await this.pluginManager.processToolCall(
                toolName,
                args,
                execMeta.requestIp || null,
                `workflow:${execMeta.runId}:${execMeta.stepId}`
            );
        }
        throw new Error(`No pluginManager or toolDispatcher configured to execute "${toolName}".`);
    }

    _prepareToolCallArgs(toolName, commandName, resolvedArgs, callerMaid) {
        const finalArgs = { ...(isPlainObject(resolvedArgs) ? resolvedArgs : {}) };
        const manifest = this.pluginManager?.plugins?.get?.(toolName);

        if (manifest) {
            const matchedCmd = this._matchManifestCommand(manifest, commandName);
            if (matchedCmd) {
                const route = resolveRouteContract(manifest, matchedCmd);
                if (route.injectCommand && route.routeKey) {
                    const routeVal = route.routeValue || commandName;
                    if (routeVal && !Object.hasOwn(finalArgs, route.routeKey)) {
                        finalArgs[route.routeKey] = routeVal;
                    }
                }
                const norm = normalizeCommandParameters(matchedCmd, {
                    injectCommand: route.injectCommand,
                    routeKey: route.routeKey,
                    routeValue: route.routeValue,
                    preserveExplicitMaid: true
                });
                const maidProp = norm.jsonSchema.properties?.maid;
                const isOptionalExplicitMaid = Boolean(
                    maidProp && !(norm.jsonSchema.required || []).includes('maid')
                );
                if (!finalArgs.maid && !isOptionalExplicitMaid && callerMaid) {
                    finalArgs.maid = callerMaid;
                }
                return finalArgs;
            }
        }

        if (commandName && !Object.hasOwn(finalArgs, 'command') && !Object.hasOwn(finalArgs, 'action')) {
            finalArgs.command = commandName;
        }
        if (!finalArgs.maid && callerMaid) {
            finalArgs.maid = callerMaid;
        }
        return finalArgs;
    }

    async _executeAtomicOperator(stepId, stepSpec, evalCtx, execMeta) {
        execMeta.signal?.throwIfAborted?.();

        if (stepSpec.op === 'tool') {
            const resolvedArgs = evaluateTemplateOrValue(stepSpec.args || {}, evalCtx);
            const finalArgs = this._prepareToolCallArgs(
                stepSpec.tool.trim(),
                stepSpec.command,
                resolvedArgs,
                execMeta.callerMaid
            );
            let rawResult;
            try {
                rawResult = await this._dispatchSingleTool(stepSpec.tool.trim(), finalArgs, {
                    ...execMeta,
                    stepId
                });
            } catch (dispatchErr) {
                if (dispatchErr?.statusCode === 403) {
                    throw dispatchErr;
                }
                const unwrapped = unwrapThrownToolError(dispatchErr);
                const errEnv = normalizeToolResultEnvelope(unwrapped);
                throw new WorkflowStepError(errEnv.text || dispatchErr?.message || `Tool "${stepSpec.tool}" failed`, {
                    stepId,
                    envelope: errEnv,
                    code: errEnv.meta?.errorCode || null
                });
            }
            const normalized = normalizeToolResultEnvelope(rawResult);
            if (!normalized.ok) {
                throw new WorkflowStepError(normalized.text || `Tool "${stepSpec.tool}" failed`, {
                    stepId,
                    envelope: normalized,
                    code: normalized.meta.errorCode
                });
            }
            return normalized;
        }

        if (stepSpec.op === 'transform') {
            let current = Object.hasOwn(stepSpec, 'input')
                ? evaluateTemplateOrValue(stepSpec.input, evalCtx)
                : evalCtx.inputs;
            const pipeline = Array.isArray(stepSpec.pipeline)
                ? stepSpec.pipeline
                : ((stepSpec.kind || stepSpec.transformOp)
                    ? [{ ...stepSpec, kind: stepSpec.kind || stepSpec.transformOp }]
                    : []);
            for (const opItem of pipeline) {
                current = applyTransformOperation(current, opItem, evalCtx);
            }
            const text = current === null || current === undefined
                ? ''
                : (typeof current === 'string' ? current : JSON.stringify(current, null, 2));
            return {
                ok: true,
                status: 'succeeded',
                text,
                data: current,
                media: [],
                meta: { tcrId: null, maid: execMeta.callerMaid, timestamp: new Date().toISOString(), approvalFeedback: null, errorCode: null, errorMessage: null }
            };
        }

        if (stepSpec.op === 'switch') {
            const subjectVal = evaluateTemplateOrValue(stepSpec.value, evalCtx);
            const cases = Array.isArray(stepSpec.cases) ? stepSpec.cases : [];
            let matchedBranch = null;
            let matchedCase = false;
            let caseOutput = subjectVal;

            for (let idx = 0; idx < cases.length; idx++) {
                const c = cases[idx];
                if (!isPlainObject(c)) continue;
                let hit = false;
                if (isPlainObject(c.match) && !Object.hasOwn(c.match, 'left') && !c.match.all && !c.match.any && !Object.hasOwn(c.match, 'not')) {
                    // Shorthand e.g. { "contains": "foo" } or { "==": "bar" }
                    const entries = Object.entries(c.match);
                    hit = entries.length > 0 && entries.every(([opKey, rightRaw]) => {
                        const rightVal = evaluateTemplateOrValue(rightRaw, evalCtx);
                        return evaluatePredicate(subjectVal, opKey, rightVal);
                    });
                } else {
                    const condWithLeft = isPlainObject(c.match) && !Object.hasOwn(c.match, 'left')
                        ? { ...c.match, left: subjectVal }
                        : c.match;
                    hit = evaluateConditionSpec(condWithLeft, evalCtx);
                }

                if (hit) {
                    matchedCase = true;
                    matchedBranch = c.branch ?? c.target ?? `case_${idx}`;
                    if (Object.hasOwn(c, 'output')) {
                        caseOutput = evaluateTemplateOrValue(c.output, evalCtx);
                    }
                    break;
                }
            }

            if (!matchedCase) {
                matchedBranch = stepSpec.defaultBranch ?? stepSpec.defaultTarget ?? 'default';
            }

            return {
                ok: true,
                status: 'succeeded',
                text: String(matchedBranch ?? ''),
                data: {
                    matched: matchedCase,
                    branch: matchedBranch,
                    value: caseOutput
                },
                media: [],
                meta: { tcrId: null, maid: execMeta.callerMaid, timestamp: new Date().toISOString(), approvalFeedback: null, errorCode: null, errorMessage: null }
            };
        }

        if (stepSpec.op === 'llm') {
            const prompt = String(evaluateTemplateOrValue(stepSpec.prompt, evalCtx) ?? '');
            const systemPrompt = stepSpec.systemPrompt
                ? String(evaluateTemplateOrValue(stepSpec.systemPrompt, evalCtx) ?? '')
                : '';
            const model = stepSpec.model ? String(evaluateTemplateOrValue(stepSpec.model, evalCtx)) : 'auto';
            const temperature = typeof stepSpec.temperature === 'number' ? stepSpec.temperature : 0.3;

            const llmText = await this.llmClient({
                model,
                systemPrompt,
                prompt,
                temperature,
                signal: execMeta.signal
            });

            let parsedData = llmText;
            if (stepSpec.parseJson === true) {
                const stripped = String(llmText).trim()
                    .replace(/^```(?:json)?\s*/i, '')
                    .replace(/\s*```$/i, '')
                    .trim();
                parsedData = JSON.parse(stripped);
            }

            return {
                ok: true,
                status: 'succeeded',
                text: String(llmText),
                data: parsedData,
                media: [],
                meta: { tcrId: null, maid: execMeta.callerMaid, timestamp: new Date().toISOString(), approvalFeedback: null, errorCode: null, errorMessage: null }
            };
        }

        if (stepSpec.op === 'map') {
            const rawItems = evaluateTemplateOrValue(stepSpec.items, evalCtx);
            const items = Array.isArray(rawItems)
                ? rawItems
                : (rawItems === null || rawItems === undefined ? [] : [rawItems]);
            const maxItems = Math.min(Math.max(1, Number.parseInt(stepSpec.maxItems, 10) || 50), 200);
            const slicedItems = items.slice(0, maxItems);
            const concurrency = Math.min(Math.max(1, Number.parseInt(stepSpec.concurrency, 10) || 3), 16);
            const itemErrorPolicy = stepSpec.itemErrorPolicy === 'continue' ? 'continue' : 'stop';

            const results = new Array(slicedItems.length);
            for (let offset = 0; offset < slicedItems.length; offset += concurrency) {
                execMeta.signal?.throwIfAborted?.();
                const batch = slicedItems.slice(offset, offset + concurrency);
                const batchOutcomes = await Promise.allSettled(
                    batch.map(async (item, localIdx) => {
                        const globalIdx = offset + localIdx;
                        const itemCtx = {
                            ...evalCtx,
                            item,
                            index: globalIdx
                        };
                        return await this._executeAtomicOperator(
                            `${stepId}[${globalIdx}]`,
                            stepSpec.iterator,
                            itemCtx,
                            execMeta
                        );
                    })
                );

                for (let localIdx = 0; localIdx < batchOutcomes.length; localIdx++) {
                    const outcome = batchOutcomes[localIdx];
                    const globalIdx = offset + localIdx;
                    if (outcome.status === 'fulfilled') {
                        results[globalIdx] = outcome.value;
                    } else if (itemErrorPolicy === 'continue') {
                        results[globalIdx] = {
                            ok: false,
                            status: 'failed',
                            text: outcome.reason?.message || String(outcome.reason),
                            data: null,
                            media: [],
                            meta: { errorMessage: outcome.reason?.message || String(outcome.reason) }
                        };
                    } else {
                        throw outcome.reason;
                    }
                }
            }

            return {
                ok: true,
                status: 'succeeded',
                text: results.map(r => r.text).filter(Boolean).join('\n\n'),
                data: results.map(r => r.data),
                media: results.flatMap(r => r.media || []),
                meta: { tcrId: null, maid: execMeta.callerMaid, timestamp: new Date().toISOString(), approvalFeedback: null, errorCode: null, errorMessage: null }
            };
        }

        throw new Error(`Unknown operator "${stepSpec.op}" on step "${stepId}".`);
    }

    async _executeStepWithPolicy(stepId, def, evalCtx, execMeta, depth = 0) {
        const stepSpec = def.steps[stepId];
        const retryCfg = isPlainObject(stepSpec.retry) ? stepSpec.retry : null;
        const maxRetries = retryCfg ? Math.min(Math.max(0, Number.parseInt(retryCfg.maxRetries, 10) || 0), 8) : 0;
        const backoffMs = retryCfg ? Math.max(0, Number.parseInt(retryCfg.backoffMs, 10) || 500) : 0;
        const multiplier = retryCfg && typeof retryCfg.multiplier === 'number' && retryCfg.multiplier >= 1 ? retryCfg.multiplier : 2;
        const maxBackoffMs = retryCfg ? Math.max(backoffMs, Number.parseInt(retryCfg.maxBackoffMs, 10) || 15000) : 15000;

        let lastError = null;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            execMeta.signal?.throwIfAborted?.();
            try {
                return await this._executeAtomicOperator(stepId, stepSpec, evalCtx, execMeta);
            } catch (err) {
                if (execMeta.signal?.aborted) throw err;
                lastError = err;
                if (attempt < maxRetries) {
                    const waitMs = Math.min(backoffMs * Math.pow(multiplier, attempt), maxBackoffMs);
                    execMeta.emit('step.state', {
                        stepId,
                        status: 'retrying',
                        attempt: attempt + 1,
                        maxRetries,
                        waitMs,
                        error: err.message
                    });
                    await sleepWithSignal(waitMs, execMeta.signal);
                }
            }
        }

        // Retries exhausted -> check fallbackStepId (depth capped at 3)
        if (stepSpec.fallbackStepId && depth < 3) {
            const fbId = String(stepSpec.fallbackStepId).trim();
            if (def.steps[fbId]) {
                const primaryFailedTcrId = lastError?.envelope?.meta?.tcrId || null;
                const primaryFailedMsg = lastError?.message || 'Primary step failed';
                if (execMeta.stepRecords?.[fbId]) {
                    execMeta.stepRecords[fbId].status = 'running';
                }
                execMeta.emit('step.state', {
                    stepId: fbId,
                    status: 'running',
                    fallbackFor: stepId
                });
                const fbStart = Date.now();
                try {
                    const fbResult = await this._executeStepWithPolicy(fbId, def, evalCtx, execMeta, depth + 1);
                    const fbDuration = Date.now() - fbStart;
                    const fbTcrId = fbResult.meta?.tcrId || null;
                    const fbPreview = String(fbResult.text || '').slice(0, 240);
                    evalCtx.steps[fbId] = fbResult;
                    execMeta.stepStatuses?.set(fbId, 'succeeded');
                    if (execMeta.stepRecords?.[fbId]) {
                        execMeta.stepRecords[fbId] = {
                            ...execMeta.stepRecords[fbId],
                            status: 'succeeded',
                            durationMs: fbDuration,
                            tcrId: fbTcrId,
                            preview: fbPreview,
                            error: null,
                            fallbackFor: stepId
                        };
                    }
                    execMeta.emit('step.state', {
                        stepId: fbId,
                        status: 'succeeded',
                        durationMs: fbDuration,
                        tcrId: fbTcrId,
                        preview: fbPreview,
                        media: fbResult.media || [],
                        fallbackFor: stepId
                    });
                    return {
                        ...fbResult,
                        meta: {
                            ...(fbResult.meta || {}),
                            tcrId: primaryFailedTcrId || fbTcrId,
                            effectiveTcrId: fbTcrId,
                            primaryFailedTcrId,
                            rescuedBy: fbId,
                            originalError: primaryFailedMsg
                        }
                    };
                } catch (fbErr) {
                    const fbDuration = Date.now() - fbStart;
                    const fbErrTcrId = fbErr?.envelope?.meta?.tcrId || null;
                    execMeta.stepStatuses?.set(fbId, 'failed');
                    if (execMeta.stepRecords?.[fbId]) {
                        execMeta.stepRecords[fbId] = {
                            ...execMeta.stepRecords[fbId],
                            status: 'failed',
                            durationMs: fbDuration,
                            tcrId: fbErrTcrId,
                            error: fbErr.message,
                            fallbackFor: stepId
                        };
                    }
                    execMeta.emit('step.state', {
                        stepId: fbId,
                        status: 'failed',
                        durationMs: fbDuration,
                        tcrId: fbErrTcrId,
                        error: fbErr.message,
                        fallbackFor: stepId
                    });
                    lastError = fbErr;
                }
            }
        }

        if (stepSpec.onError === 'continue') {
            return {
                ok: false,
                status: 'failed',
                text: lastError?.message || 'Step failed (continued)',
                data: lastError?.envelope?.data ?? null,
                media: [],
                meta: {
                    tcrId: lastError?.envelope?.meta?.tcrId || null,
                    maid: execMeta.callerMaid,
                    timestamp: new Date().toISOString(),
                    approvalFeedback: null,
                    errorCode: lastError?.code || 'STEP_FAILED_CONTINUED',
                    errorMessage: lastError?.message || 'Step failed'
                }
            };
        }

        throw lastError;
    }

    _resolvePinnedStepEnvelope(stepId, pinSpec) {
        if (isPlainObject(pinSpec) && Object.hasOwn(pinSpec, 'ok') && Object.hasOwn(pinSpec, 'text')) {
            return pinSpec;
        }
        if (typeof pinSpec === 'string' && pinSpec.trim()) {
            const tcrId = pinSpec.trim();
            if (!this.recordStore || typeof this.recordStore.getRecordById !== 'function') {
                throw new Error(`Cannot resolve pinned tcrId "${tcrId}" for step "${stepId}": recordStore unavailable.`);
            }
            const record = this.recordStore.getRecordById(tcrId);
            if (!record) {
                throw new Error(`Pinned ToolCallRecord "${tcrId}" for step "${stepId}" was not found.`);
            }
            const rawOutput = record.returnContent ?? record.result ?? (record.errorText ? { plugin_error: record.errorText } : record.error);
            const normalized = normalizeToolResultEnvelope(rawOutput);
            if (!normalized.meta.tcrId) normalized.meta.tcrId = record.id || tcrId;
            return normalized;
        }
        return null;
    }

    _shouldPruneStep(stepId, stepSpec, deps, stepStatuses, evalCtx) {
        if (deps.length > 0) {
            const joinMode = stepSpec.joinMode === 'any' ? 'any' : 'all';
            const depStates = deps.map(d => stepStatuses.get(d));
            if (joinMode === 'all' && depStates.some(st => st === 'pruned')) {
                return true;
            }
            if (joinMode === 'any' && depStates.every(st => st === 'pruned')) {
                return true;
            }
        }
        if (Object.hasOwn(stepSpec, 'when')) {
            return !evaluateConditionSpec(stepSpec.when, evalCtx);
        }
        return false;
    }

    async _persistRunSnapshot(snapshot) {
        try {
            const monthFolder = snapshot.startedAt.slice(0, 7);
            const targetDir = path.join(this.runsDir, monthFolder);
            await fsp.mkdir(targetDir, { recursive: true });
            const filePath = path.join(targetDir, `${snapshot.runId}.json`);
            const tmpPath = `${filePath}.tmp`;
            await fsp.writeFile(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
            await fsp.rename(tmpPath, filePath);
        } catch (err) {
            console.warn(`[WorkflowEngine] Failed to persist run snapshot ${snapshot.runId}: ${err.message}`);
        }
    }

    _rememberRecentRun(snapshot) {
        if (this.recentRuns.has(snapshot.runId)) {
            this.recentRuns.delete(snapshot.runId);
        }
        this.recentRuns.set(snapshot.runId, snapshot);
        while (this.recentRuns.size > this.maxRecentRuns) {
            const oldestKey = this.recentRuns.keys().next().value;
            this.recentRuns.delete(oldestKey);
        }
    }

    /**
     * Execute a workflow by ID (from disk) or inline WorkflowDefinition object.
     */
    async runWorkflow(idOrDef, rawInputs = {}, options = {}) {
        const loaded = typeof idOrDef === 'string'
            ? await this.getWorkflow(idOrDef)
            : { definition: idOrDef, compiled: this.compileTopology(idOrDef, { verifyPlugins: Boolean(this.pluginManager && !this.toolDispatcher) }) };

        const { definition: def, compiled } = loaded;
        if (!compiled.valid) {
            throw new WorkflowValidationError(compiled.errors);
        }

        const resolvedInputs = this._resolveWorkflowInputs(def, rawInputs);
        const runId = `wfr-${Date.now()}-${randomUUID().slice(0, 8)}`;
        const startedAt = new Date().toISOString();
        const startMs = Date.now();
        const callerMaid = options.callerMaid || this.defaultCallerMaid;
        const pinnedSteps = isPlainObject(options.pinnedSteps) ? options.pinnedSteps : {};

        const abortController = new AbortController();
        if (options.signal) {
            if (options.signal.aborted) abortController.abort(options.signal.reason);
            else options.signal.addEventListener('abort', () => abortController.abort(options.signal.reason), { once: true });
        }

        const maxTimeoutMs = Number.parseInt(def.config?.timeoutMs, 10) || 600_000;
        const timeoutTimer = setTimeout(() => {
            abortController.abort(new Error(`Workflow timed out after ${maxTimeoutMs}ms`));
        }, maxTimeoutMs);
        if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

        const subscribers = new Set();
        if (typeof options.onEvent === 'function') subscribers.add(options.onEvent);

        const stepRecords = {};
        for (const stepId of Object.keys(def.steps)) {
            stepRecords[stepId] = {
                stepId,
                label: def.steps[stepId].label || def.steps[stepId].name || stepId,
                op: def.steps[stepId].op,
                status: compiled.fallbackOnlySteps.includes(stepId) ? 'standby' : 'queued',
                durationMs: null,
                tcrId: null,
                preview: '',
                error: null
            };
        }

        const snapshot = {
            runId,
            workflowId: compiled.id,
            workflowName: compiled.name,
            status: 'running',
            callerMaid,
            startedAt,
            finishedAt: null,
            durationMs: null,
            layers: compiled.layers,
            dependencies: compiled.dependencies,
            inputs: resolvedInputs,
            steps: stepRecords,
            outputs: null,
            error: null
        };

        const emit = (event, payload) => {
            const packet = { event, runId, workflowId: compiled.id, timestamp: new Date().toISOString(), ...payload };
            for (const sub of subscribers) {
                try {
                    sub(packet);
                } catch {
                    // Never allow listener errors to disrupt execution.
                }
            }
        };

        this.activeRuns.set(runId, { abortController, snapshot, subscribers });
        this._rememberRecentRun(snapshot);

        emit('run.started', {
            workflowName: compiled.name,
            layers: compiled.layers,
            dependencies: compiled.dependencies,
            fallbackOnlySteps: compiled.fallbackOnlySteps
        });

        const evalCtx = {
            inputs: resolvedInputs,
            steps: Object.create(null)
        };
        const stepStatuses = new Map();
        const maxConcurrency = Math.max(1, Number.parseInt(def.config?.maxConcurrency, 10) || 8);

        const execMeta = {
            runId,
            callerMaid,
            requestIp: options.requestIp || null,
            signal: abortController.signal,
            emit,
            stepRecords,
            stepStatuses
        };

        try {
            for (const layer of compiled.layers) {
                abortController.signal.throwIfAborted?.();

                for (let offset = 0; offset < layer.length; offset += maxConcurrency) {
                    const chunk = layer.slice(offset, offset + maxConcurrency);
                    const outcomes = await Promise.allSettled(
                        chunk.map(async (stepId) => {
                            const stepSpec = def.steps[stepId];
                            const deps = compiled.dependencies[stepId] || [];

                            // 1. Branch pruning check
                            if (this._shouldPruneStep(stepId, stepSpec, deps, stepStatuses, evalCtx)) {
                                const prunedEnv = {
                                    ok: true,
                                    status: 'pruned',
                                    text: '',
                                    data: null,
                                    media: [],
                                    meta: { tcrId: null, maid: callerMaid, timestamp: new Date().toISOString(), approvalFeedback: null, errorCode: null, errorMessage: null }
                                };
                                evalCtx.steps[stepId] = prunedEnv;
                                stepStatuses.set(stepId, 'pruned');
                                stepRecords[stepId] = {
                                    ...stepRecords[stepId],
                                    status: 'pruned',
                                    durationMs: 0
                                };
                                emit('step.state', { stepId, status: 'pruned', durationMs: 0 });
                                return;
                            }

                            // 2. Pin-Data (cached tcr-* replay) check
                            if (Object.hasOwn(pinnedSteps, stepId) && pinnedSteps[stepId] !== null && pinnedSteps[stepId] !== undefined) {
                                const pinnedEnv = this._resolvePinnedStepEnvelope(stepId, pinnedSteps[stepId]);
                                if (pinnedEnv) {
                                    evalCtx.steps[stepId] = pinnedEnv;
                                    stepStatuses.set(stepId, 'cached');
                                    stepRecords[stepId] = {
                                        ...stepRecords[stepId],
                                        status: 'cached',
                                        durationMs: 0,
                                        tcrId: pinnedEnv.meta?.tcrId || null,
                                        preview: String(pinnedEnv.text || '').slice(0, 240)
                                    };
                                    emit('step.state', {
                                        stepId,
                                        status: 'cached',
                                        durationMs: 0,
                                        tcrId: pinnedEnv.meta?.tcrId || null,
                                        preview: stepRecords[stepId].preview
                                    });
                                    return;
                                }
                            }

                            // 3. Normal live execution with retry/fallback policy
                            const stepStartMs = Date.now();
                            stepRecords[stepId].status = 'running';
                            emit('step.state', { stepId, status: 'running' });

                            try {
                                const env = await this._executeStepWithPolicy(stepId, def, evalCtx, execMeta, 0);
                                const durationMs = Date.now() - stepStartMs;
                                evalCtx.steps[stepId] = env;
                                const wasRescued = Boolean(env.ok && env.meta?.rescuedBy);
                                const finalStatus = env.ok ? (wasRescued ? 'rescued' : 'succeeded') : 'failed';
                                stepStatuses.set(stepId, finalStatus);
                                stepRecords[stepId] = {
                                    ...stepRecords[stepId],
                                    status: finalStatus,
                                    durationMs,
                                    tcrId: env.meta?.tcrId || null,
                                    ...(wasRescued ? {
                                        rescuedBy: env.meta.rescuedBy,
                                        effectiveTcrId: env.meta.effectiveTcrId || null,
                                        originalError: env.meta.originalError || null
                                    } : {}),
                                    preview: String(env.text || '').slice(0, 240),
                                    error: env.ok ? null : env.text
                                };
                                emit('step.state', {
                                    stepId,
                                    status: finalStatus,
                                    durationMs,
                                    tcrId: env.meta?.tcrId || null,
                                    ...(wasRescued ? {
                                        rescuedBy: env.meta.rescuedBy,
                                        effectiveTcrId: env.meta.effectiveTcrId || null,
                                        originalError: env.meta.originalError || null
                                    } : {}),
                                    preview: stepRecords[stepId].preview,
                                    media: env.media || []
                                });
                            } catch (stepErr) {
                                const durationMs = Date.now() - stepStartMs;
                                stepStatuses.set(stepId, 'failed');
                                const errTcrId = stepErr?.envelope?.meta?.tcrId || null;
                                stepRecords[stepId] = {
                                    ...stepRecords[stepId],
                                    status: 'failed',
                                    durationMs,
                                    tcrId: errTcrId,
                                    error: stepErr.message
                                };
                                emit('step.state', {
                                    stepId,
                                    status: 'failed',
                                    durationMs,
                                    tcrId: errTcrId,
                                    error: stepErr.message
                                });
                                throw stepErr;
                            }
                        })
                    );

                    for (const outcome of outcomes) {
                        if (outcome.status === 'rejected') {
                            throw outcome.reason;
                        }
                    }
                }
            }

            const resolvedOutputs = def.outputs
                ? evaluateTemplateOrValue(def.outputs, evalCtx)
                : this._collectTerminalOutputs(compiled, evalCtx);

            snapshot.status = 'succeeded';
            snapshot.outputs = resolvedOutputs;
            snapshot.finishedAt = new Date().toISOString();
            snapshot.durationMs = Date.now() - startMs;

            emit('run.finished', {
                ok: true,
                status: 'succeeded',
                durationMs: snapshot.durationMs,
                outputs: resolvedOutputs
            });

            return snapshot;
        } catch (err) {
            const isCancelled = Boolean(abortController.signal.aborted);
            snapshot.status = isCancelled ? 'cancelled' : 'failed';
            snapshot.error = err?.message || String(err);
            snapshot.finishedAt = new Date().toISOString();
            snapshot.durationMs = Date.now() - startMs;

            emit('run.finished', {
                ok: false,
                status: snapshot.status,
                durationMs: snapshot.durationMs,
                error: snapshot.error
            });

            throw err;
        } finally {
            clearTimeout(timeoutTimer);
            this.activeRuns.delete(runId);
            this._rememberRecentRun(snapshot);
            await this._persistRunSnapshot(snapshot);
        }
    }

    _collectTerminalOutputs(compiled, evalCtx) {
        const lastLayer = compiled.layers[compiled.layers.length - 1] || [];
        const out = {};
        for (const sId of lastLayer) {
            if (evalCtx.steps[sId] && evalCtx.steps[sId].status !== 'pruned') {
                out[sId] = evalCtx.steps[sId].data ?? evalCtx.steps[sId].text;
            }
        }
        return out;
    }

    cancelRun(runId, reason = 'Cancelled by user') {
        const active = this.activeRuns.get(runId);
        if (!active) return false;
        active.abortController.abort(new Error(reason));
        return true;
    }

    _summarizeRunSnapshot(snapshot) {
        if (!isPlainObject(snapshot)) return null;
        return {
            runId: snapshot.runId,
            workflowId: snapshot.workflowId,
            workflowName: snapshot.workflowName || snapshot.workflowId,
            status: snapshot.status,
            callerMaid: snapshot.callerMaid || null,
            startedAt: snapshot.startedAt || null,
            finishedAt: snapshot.finishedAt || null,
            durationMs: snapshot.durationMs ?? null,
            stepCount: isPlainObject(snapshot.steps) ? Object.keys(snapshot.steps).length : 0,
            error: snapshot.error || null
        };
    }

    _ensureRecentRunsHydrated() {
        if (this._diskRunsHydrated) return;
        this._diskRunsHydrated = true;
        if (!this.runsDir || !fs.existsSync(this.runsDir)) return;
        try {
            const monthDirs = fs.readdirSync(this.runsDir, { withFileTypes: true })
                .filter(d => d.isDirectory())
                .map(d => d.name)
                .sort()
                .reverse();
            const candidates = [];
            for (const mDir of monthDirs) {
                const fullDir = path.join(this.runsDir, mDir);
                for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
                    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
                    const fp = path.join(fullDir, entry.name);
                    try {
                        const st = fs.statSync(fp);
                        candidates.push({ fp, mtimeMs: st.mtimeMs });
                    } catch { /* ignore transient file race */ }
                }
                if (candidates.length >= this.maxRecentRuns * 2) break;
            }
            candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
            const slice = candidates.slice(0, this.maxRecentRuns).reverse();
            const hydrated = new Map();
            for (const item of slice) {
                try {
                    const parsed = JSON.parse(fs.readFileSync(item.fp, 'utf8'));
                    if (parsed && typeof parsed.runId === 'string') {
                        hydrated.set(parsed.runId, this._summarizeRunSnapshot(parsed));
                    }
                } catch { /* skip malformed run file */ }
            }
            for (const [k, v] of this.recentRuns.entries()) {
                hydrated.delete(k);
                hydrated.set(k, v);
            }
            this.recentRuns = hydrated;
            while (this.recentRuns.size > this.maxRecentRuns) {
                const oldestKey = this.recentRuns.keys().next().value;
                this.recentRuns.delete(oldestKey);
            }
        } catch {
            // Non-fatal if runs directory is inaccessible
        }
    }

    _readRunFromDisk(runId) {
        if (typeof runId !== 'string' || !SAFE_RUN_ID_RE.test(runId.trim())) return null;
        if (!this.runsDir || !fs.existsSync(this.runsDir)) return null;
        const cleanId = runId.trim();
        try {
            const monthDirs = fs.readdirSync(this.runsDir, { withFileTypes: true })
                .filter(d => d.isDirectory())
                .map(d => d.name)
                .sort()
                .reverse();
            for (const mDir of monthDirs) {
                const fp = path.join(this.runsDir, mDir, `${cleanId}.json`);
                if (fs.existsSync(fp)) {
                    return JSON.parse(fs.readFileSync(fp, 'utf8'));
                }
            }
        } catch {
            return null;
        }
        return null;
    }

    getRun(runId) {
        if (this.activeRuns.has(runId)) return this.activeRuns.get(runId).snapshot;
        const cached = this.recentRuns.get(runId);
        if (cached && isPlainObject(cached.steps)) return cached;
        return this._readRunFromDisk(runId);
    }

    listRecentRuns({ workflowId = null, limit = 20 } = {}) {
        this._ensureRecentRunsHydrated();
        const all = Array.from(this.recentRuns.values()).reverse();
        const filtered = workflowId ? all.filter(r => r && r.workflowId === workflowId) : all;
        return filtered
            .slice(0, Math.max(1, Math.min(limit, 100)))
            .map(r => (isPlainObject(r.steps) || r.outputs !== undefined) ? this._summarizeRunSnapshot(r) : r)
            .filter(Boolean);
    }

    async shutdown() {
        for (const [runId, entry] of this.activeRuns.entries()) {
            entry.abortController.abort(new Error(`Server shutting down (run ${runId} interrupted)`));
        }
    }
}

let sharedWorkflowEngine = null;

function getSharedWorkflowEngine(initOptions = null) {
    if (!sharedWorkflowEngine) {
        sharedWorkflowEngine = new WorkflowEngine(initOptions || {});
    } else if (initOptions && typeof initOptions === 'object') {
        if (initOptions.pluginManager && !sharedWorkflowEngine.pluginManager) {
            sharedWorkflowEngine.pluginManager = initOptions.pluginManager;
        }
        if (initOptions.recordStore && !sharedWorkflowEngine.recordStore) {
            sharedWorkflowEngine.recordStore = initOptions.recordStore;
        }
        if (typeof initOptions.llmClient === 'function') {
            sharedWorkflowEngine.llmClient = initOptions.llmClient;
        }
        if (initOptions.workflowsDir) sharedWorkflowEngine.workflowsDir = initOptions.workflowsDir;
        if (initOptions.runsDir) sharedWorkflowEngine.runsDir = initOptions.runsDir;
    }
    return sharedWorkflowEngine;
}

module.exports = {
    WorkflowEngine,
    WorkflowValidationError,
    WorkflowStepError,
    getSharedWorkflowEngine,
    evaluateTemplateOrValue,
    evaluateConditionSpec,
    applyTransformOperation
};
