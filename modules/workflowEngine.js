'use strict';
const humanScope = require('./humanScope');

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resolveRouteContract, normalizeCommandParameters } = require('./manifestContractCompiler');
const { normalizeToolResultEnvelope, unwrapThrownToolError } = require('./toolResultNormalizer');
const { referencesVault } = require('./protectedToolArgs');

let snapshotWriteSeq = 0;

const SAFE_WORKFLOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_RUN_ID_RE = /^wfr-[0-9]+-[A-Za-z0-9_-]{4,64}$/;
const SAFE_STEP_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const VALID_STEP_OPS = new Set(['tool', 'transform', 'map', 'switch', 'llm']);
const VALID_TRANSFORM_KINDS = new Set([
    'pick', 'default', 'jsonParse', 'jsonStringify', 'template',
    'regex', 'filterArray', 'mapField', 'slice', 'unique', 'join'
]);
const VALID_PREDICATE_OPS = new Set([
    '==', 'eq', '!=', 'neq', '>', '>=', '<', '<=',
    'contains', 'notContains', 'startsWith', 'endsWith',
    'matchesRegex', 'in', 'isEmpty', 'isNotEmpty', 'truthy', 'falsy'
]);
const VALID_JOIN_MODES = new Set(['all', 'any']);
const MAX_FALLBACK_DEPTH = 3;
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

const DIRECT_REF_RE = /^\$(inputs|steps|item|index|value)(?:(?:\.[A-Za-z0-9_-]+)|(?:\[\d+\]))*$/;
const WRAPPED_SINGLE_REF_RE = /^\{\{\s*(\$(?:inputs|steps|item|index|value)(?:(?:\.[A-Za-z0-9_-]+)|(?:\[\d+\]))*)\s*\}\}$/;
const TEMPLATE_REF_RE = /\{\{\s*(\$(?:inputs|steps|item|index|value)(?:(?:\.[A-Za-z0-9_-]+)|(?:\[\d+\]))*)\s*\}\}/g;

function sanitizeSnapshotMedia(mediaList) {
    if (!Array.isArray(mediaList) || mediaList.length === 0) return [];
    return mediaList.filter(m => m && typeof m.url === 'string' && !m.url.trim().toLowerCase().startsWith('data:'));
}

function raceWithAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) {
        return Promise.reject(signal.reason || new Error('Workflow aborted'));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            reject(signal.reason || new Error('Workflow aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(promise).then(
            (val) => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            }
        );
    });
}

function createConcurrencyLimiter(maxLimit) {
    const cap = Math.max(1, Number.parseInt(maxLimit, 10) || 8);
    let active = 0;
    const waiters = [];

    const release = () => {
        active = Math.max(0, active - 1);
        while (active < cap && waiters.length > 0) {
            const next = waiters.shift();
            if (next.cancelled) continue;
            active += 1;
            next.grant();
        }
    };

    const run = async (fn, signal = null) => {
        if (signal?.aborted) {
            throw signal.reason || new Error('Workflow aborted');
        }
        if (active < cap) {
            active += 1;
        } else {
            await new Promise((resolve, reject) => {
                const ticket = {
                    cancelled: false,
                    grant: () => {
                        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
                        resolve();
                    }
                };
                let onAbort = null;
                if (signal) {
                    onAbort = () => {
                        ticket.cancelled = true;
                        reject(signal.reason || new Error('Workflow aborted'));
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                }
                waiters.push(ticket);
            });
        }
        try {
            return await raceWithAbort(fn(), signal);
        } finally {
            release();
        }
    };

    return { run, cap };
}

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

function recordEvaluatedRefRoot(refExpr, stepRefs, inputRefs) {
    const m = /^\$(steps|inputs)\.([A-Za-z_][A-Za-z0-9_-]*)/.exec(refExpr.trim());
    if (!m) return;
    if (m[1] === 'steps') stepRefs.add(m[2]);
    else if (m[1] === 'inputs') inputRefs.add(m[2]);
}

function collectValueReferences(node, stepRefs, inputRefs) {
    if (typeof node === 'string') {
        const trimmed = node.trim();
        if (DIRECT_REF_RE.test(trimmed)) {
            recordEvaluatedRefRoot(trimmed, stepRefs, inputRefs);
            return;
        }
        if (node.includes('{{') && node.includes('$')) {
            for (const match of node.matchAll(TEMPLATE_REF_RE)) {
                recordEvaluatedRefRoot(match[1], stepRefs, inputRefs);
            }
        }
        return;
    }
    if (Array.isArray(node)) {
        for (const item of node) collectValueReferences(item, stepRefs, inputRefs);
        return;
    }
    if (isPlainObject(node)) {
        for (const [k, v] of Object.entries(node)) {
            if (FORBIDDEN_PATH_SEGMENTS.has(k)) continue;
            collectValueReferences(v, stepRefs, inputRefs);
        }
    }
}

function collectAndValidateConditionSpec(condSpec, stepRefs, inputRefs, errors = null, label = '') {
    if (condSpec === undefined || condSpec === null || typeof condSpec === 'boolean') return;
    if (typeof condSpec === 'string') {
        collectValueReferences(condSpec, stepRefs, inputRefs);
        return;
    }
    if (!isPlainObject(condSpec)) return;

    if (Array.isArray(condSpec.all)) {
        for (const sub of condSpec.all) collectAndValidateConditionSpec(sub, stepRefs, inputRefs, errors, label);
        return;
    }
    if (Array.isArray(condSpec.any)) {
        for (const sub of condSpec.any) collectAndValidateConditionSpec(sub, stepRefs, inputRefs, errors, label);
        return;
    }
    if (Object.hasOwn(condSpec, 'not')) {
        collectAndValidateConditionSpec(condSpec.not, stepRefs, inputRefs, errors, label);
        return;
    }

    const op = condSpec.op || '==';
    if (errors && !VALID_PREDICATE_OPS.has(op)) {
        errors.push(`Step "${label}" condition uses unsupported predicate op "${op}".`);
    }
    collectValueReferences(condSpec.left, stepRefs, inputRefs);
    collectValueReferences(condSpec.right, stepRefs, inputRefs);
}

const FORBIDDEN_ITERATOR_SCHEDULING_KEYS = Object.freeze([
    'when',
    'joinMode',
    'dependsOn',
    'retry',
    'fallbackStepId',
    'onError',
    'itemErrorPolicy'
]);

function collectAtomicOperatorPayloads(label, spec, stepRefs, inputRefs, errors, verifyPlugins, engine) {
    if (!isPlainObject(spec)) return;

    if (spec.op === 'tool') {
        engine?._validateToolStepSpec(label, spec, errors || [], verifyPlugins);
        if (spec.args !== undefined) {
            collectValueReferences(spec.args, stepRefs, inputRefs);
        }
        return;
    }

    if (spec.op === 'transform') {
        if (Object.hasOwn(spec, 'input')) {
            collectValueReferences(spec.input, stepRefs, inputRefs);
        }
        const hasExplicitPipeline = Array.isArray(spec.pipeline);
        const hasShorthand = Boolean(spec.kind || spec.transformOp);
        if (spec.pipeline !== undefined && !hasExplicitPipeline) {
            errors?.push(`Transform step "${label}" "pipeline" must be an array.`);
            return;
        }
        const pipeline = hasExplicitPipeline
            ? spec.pipeline
            : (hasShorthand ? [{ ...spec, kind: spec.kind || spec.transformOp }] : []);

        for (let idx = 0; idx < pipeline.length; idx++) {
            const opItem = pipeline[idx];
            if (!isPlainObject(opItem) || !VALID_TRANSFORM_KINDS.has(opItem.kind)) {
                errors?.push(`Transform step "${label}" stage[${idx}] has unsupported kind "${opItem?.kind}".`);
                continue;
            }
            if (opItem.kind === 'default' && Object.hasOwn(opItem, 'value')) {
                collectValueReferences(opItem.value, stepRefs, inputRefs);
            } else if (opItem.kind === 'jsonParse' && Object.hasOwn(opItem, 'fallback')) {
                collectValueReferences(opItem.fallback, stepRefs, inputRefs);
            } else if (opItem.kind === 'template' && Object.hasOwn(opItem, 'template')) {
                collectValueReferences(opItem.template, stepRefs, inputRefs);
            } else if (opItem.kind === 'regex' && Object.hasOwn(opItem, 'replacement')) {
                collectValueReferences(opItem.replacement, stepRefs, inputRefs);
            } else if (opItem.kind === 'filterArray') {
                const predOp = opItem.op || 'truthy';
                if (!VALID_PREDICATE_OPS.has(predOp)) {
                    errors?.push(`Transform step "${label}" filterArray uses unsupported predicate op "${predOp}".`);
                }
                if (Object.hasOwn(opItem, 'value')) {
                    collectValueReferences(opItem.value, stepRefs, inputRefs);
                }
            }
        }
        return;
    }

    if (spec.op === 'llm') {
        if (typeof spec.prompt !== 'string' || !spec.prompt.trim()) {
            errors?.push(`LLM step "${label}" requires a non-empty "prompt" string.`);
        } else {
            collectValueReferences(spec.prompt, stepRefs, inputRefs);
        }
        if (spec.systemPrompt !== undefined) {
            collectValueReferences(spec.systemPrompt, stepRefs, inputRefs);
        }
        if (spec.model !== undefined) {
            collectValueReferences(spec.model, stepRefs, inputRefs);
        }
    }
}

function collectStepExpressionPayloads(label, spec, stepRefs, inputRefs, errors, verifyPlugins, engine) {
    if (!isPlainObject(spec)) return;
    if (spec.joinMode !== undefined && !VALID_JOIN_MODES.has(spec.joinMode)) {
        errors?.push(`Step "${label}" specifies unsupported joinMode "${spec.joinMode}". Allowed: all, any.`);
    }
    if (Object.hasOwn(spec, 'when')) {
        collectAndValidateConditionSpec(spec.when, stepRefs, inputRefs, errors, label);
    }

    if (spec.op === 'tool' || spec.op === 'transform' || spec.op === 'llm') {
        collectAtomicOperatorPayloads(label, spec, stepRefs, inputRefs, errors, verifyPlugins, engine);
        return;
    }

    if (spec.op === 'switch') {
        if (spec.value !== undefined) {
            collectValueReferences(spec.value, stepRefs, inputRefs);
        }
        if (Array.isArray(spec.cases)) {
            for (const c of spec.cases) {
                if (!isPlainObject(c)) continue;
                if (
                    isPlainObject(c.match) &&
                    !Object.hasOwn(c.match, 'left') &&
                    !c.match.all &&
                    !c.match.any &&
                    !Object.hasOwn(c.match, 'not')
                ) {
                    for (const [opKey, rightRaw] of Object.entries(c.match)) {
                        if (!VALID_PREDICATE_OPS.has(opKey)) {
                            errors?.push(`Switch step "${label}" case uses unsupported predicate op "${opKey}".`);
                        }
                        collectValueReferences(rightRaw, stepRefs, inputRefs);
                    }
                } else if (c.match !== undefined) {
                    collectAndValidateConditionSpec(c.match, stepRefs, inputRefs, errors, label);
                }
                if (Object.hasOwn(c, 'output')) {
                    collectValueReferences(c.output, stepRefs, inputRefs);
                }
            }
        }
        return;
    }

    if (spec.op === 'map') {
        if (spec.items === undefined) {
            errors?.push(`Map step "${label}" requires an "items" property.`);
        } else {
            collectValueReferences(spec.items, stepRefs, inputRefs);
        }
        if (!isPlainObject(spec.iterator) || !['tool', 'transform', 'llm'].includes(spec.iterator.op)) {
            errors?.push(`Map step "${label}" requires an "iterator" with op in [tool, transform, llm].`);
        } else {
            for (const forbiddenKey of FORBIDDEN_ITERATOR_SCHEDULING_KEYS) {
                if (Object.hasOwn(spec.iterator, forbiddenKey)) {
                    const guidance = forbiddenKey === 'when'
                        ? 'Filter items upstream via a "transform" (filterArray) step'
                        : `Declare "${forbiddenKey === 'onError' ? 'itemErrorPolicy' : forbiddenKey}" on the map step itself`;
                    errors?.push(
                        `Map step "${label}" iterator is a constrained AtomicOperator and cannot declare scheduling policy "${forbiddenKey}". ${guidance}.`
                    );
                }
            }
            collectAtomicOperatorPayloads(
                `${label}.iterator`,
                spec.iterator,
                stepRefs,
                inputRefs,
                errors,
                verifyPlugins,
                engine
            );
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
            collectStepExpressionPayloads(stepId, step, stepRefs, inputRefs, errors, verifyPlugins, this);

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

            dependencies.set(stepId, stepRefs);
        }

        // Validate outputs references (pure value payload: zero metadata key exemptions)
        const outStepRefs = new Set();
        if (def.outputs !== undefined) {
            if (!isPlainObject(def.outputs)) {
                errors.push('Workflow "outputs" must be an object when provided.');
            } else {
                const outInputRefs = new Set();
                collectValueReferences(def.outputs, outStepRefs, outInputRefs);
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

        // Enforce exclusive fallback ownership & forbid direct $steps.<fallback> dual-identity references
        for (const [fbId, owners] of fallbackOwners.entries()) {
            if (owners.size > 1) {
                errors.push(
                    `Fallback step "${fbId}" cannot be shared by multiple steps (${[...owners].join(', ')}); declare dedicated fallback steps to preserve ledger lineage.`
                );
            }
        }
        for (const [sId, deps] of dependencies.entries()) {
            for (const dep of deps) {
                if (fallbackTargets.has(dep)) {
                    errors.push(
                        `Step "${sId}" cannot directly depend on fallback step "$steps.${dep}"; reference its primary step instead.`
                    );
                }
            }
        }
        for (const dep of outStepRefs) {
            if (fallbackTargets.has(dep)) {
                errors.push(
                    `Workflow "outputs" cannot directly reference fallback step "$steps.${dep}"; reference its primary step instead.`
                );
            }
        }

        if (errors.length > 0) {
            return { valid: false, errors };
        }

        // Cycle check across full causality graph:
        // - Data dependency `target` reads `$steps.source` => `source -> target` (source must settle before target)
        // - Fallback rescue `owner` uses `fallbackStepId: fbId` => `fbId -> owner` (fbId & its deps must settle before owner can rescue)
        const fullAdj = new Map();
        for (const sId of stepIds) fullAdj.set(sId, new Set());
        for (const [targetId, deps] of dependencies.entries()) {
            for (const sourceId of deps) {
                if (fullAdj.has(sourceId)) fullAdj.get(sourceId).add(targetId);
            }
        }
        for (const [fbId, owners] of fallbackOwners.entries()) {
            for (const ownerId of owners) {
                if (fullAdj.has(fbId)) fullAdj.get(fbId).add(ownerId);
            }
        }

        const cyclePath = this._findCycle(stepIds, fullAdj);
        if (cyclePath) {
            return {
                valid: false,
                errors: [`Circular dependency detected: ${cyclePath.join(' -> ')}`]
            };
        }

        // Validate maximum fallback chain depth so compile contract matches runtime MAX_FALLBACK_DEPTH
        for (const startId of stepIds) {
            if (fallbackTargets.has(startId)) continue;
            let hops = 0;
            let cur = def.steps[startId]?.fallbackStepId ? String(def.steps[startId].fallbackStepId).trim() : null;
            while (cur && def.steps[cur]) {
                hops += 1;
                if (hops > MAX_FALLBACK_DEPTH) {
                    return {
                        valid: false,
                        errors: [`Fallback chain starting at "${startId}" exceeds maximum depth of ${MAX_FALLBACK_DEPTH} hops.`]
                    };
                }
                cur = def.steps[cur]?.fallbackStepId ? String(def.steps[cur].fallbackStepId).trim() : null;
            }
        }

        const fallbackOnlySteps = new Set(fallbackTargets);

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
        humanScope.checkWorkflow(this, def);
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
                try { humanScope.checkWorkflow(this, parsed); } catch { continue; }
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
        humanScope.checkWorkflow(this, definition);
        // Compile structural DAG topology without rejecting legacy/chaos test plugins already persisted on disk
        const compiled = this.compileTopology(definition, { verifyPlugins: false });
        return {
            definition,
            compiled,
            updatedAt: stat.mtime.toISOString()
        };
    }

    async saveWorkflow(def, { verifyPlugins = true } = {}) {
        humanScope.checkWorkflow(this, def);
        const compiled = this.compileTopology(def, { verifyPlugins });
        if (!compiled.valid) {
            throw new WorkflowValidationError(compiled.errors);
        }
        await fsp.mkdir(this.workflowsDir, { recursive: true });
        if (humanScope.current()?.allow) {
            try { await this.getWorkflow(compiled.id); }
            catch (err) { if (err.code !== 'ENOENT') throw err; }
        }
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
            if (humanScope.current()?.allow) await this.getWorkflow(id);
            await fsp.unlink(filePath);
            return true;
        } catch (err) {
            if (err.code === 'ENOENT') return false;
            throw err;
        }
    }

    // --- Execution Engine ---

    _matchesSchemaType(val, expectedType) {
        switch (expectedType) {
            case 'string':
                return typeof val === 'string';
            case 'integer':
                return typeof val === 'number' && Number.isInteger(val);
            case 'number':
                return typeof val === 'number' && Number.isFinite(val);
            case 'boolean':
                return typeof val === 'boolean';
            case 'array':
                return Array.isArray(val);
            case 'object':
                return isPlainObject(val);
            case 'null':
                return val === null;
            default:
                return true;
        }
    }

    _validateSchemaValue(pathLabel, val, prop, errors) {
        if (!isPlainObject(prop)) return;
        const allowedTypes = Array.isArray(prop.type)
            ? prop.type
            : (typeof prop.type === 'string' && prop.type.trim() ? [prop.type.trim()] : []);

        if (allowedTypes.length > 0) {
            const matched = allowedTypes.some(t => this._matchesSchemaType(val, t));
            if (!matched) {
                const actual = val === null ? 'null' : (Array.isArray(val) ? 'array' : typeof val);
                errors.push(`Workflow input "${pathLabel}" expected type ${allowedTypes.join('|')}, got ${actual}.`);
                return;
            }
        }

        if (Array.isArray(prop.enum) && prop.enum.length > 0) {
            const hit = prop.enum.some(item => Object.is(item, val));
            if (!hit) {
                errors.push(
                    `Workflow input "${pathLabel}" value ${JSON.stringify(val)} is not in allowed enum [${prop.enum.map(e => JSON.stringify(e)).join(', ')}].`
                );
                return;
            }
        }

        if (typeof val === 'number' && Number.isFinite(val)) {
            if (typeof prop.minimum === 'number' && val < prop.minimum) {
                errors.push(`Workflow input "${pathLabel}" (${val}) must be >= ${prop.minimum}.`);
            }
            if (typeof prop.maximum === 'number' && val > prop.maximum) {
                errors.push(`Workflow input "${pathLabel}" (${val}) must be <= ${prop.maximum}.`);
            }
            if (typeof prop.exclusiveMinimum === 'number' && val <= prop.exclusiveMinimum) {
                errors.push(`Workflow input "${pathLabel}" (${val}) must be > ${prop.exclusiveMinimum}.`);
            }
            if (typeof prop.exclusiveMaximum === 'number' && val >= prop.exclusiveMaximum) {
                errors.push(`Workflow input "${pathLabel}" (${val}) must be < ${prop.exclusiveMaximum}.`);
            }
        }

        if (typeof val === 'string') {
            if (typeof prop.minLength === 'number' && val.length < prop.minLength) {
                errors.push(`Workflow input "${pathLabel}" length (${val.length}) must be >= ${prop.minLength}.`);
            }
            if (typeof prop.maxLength === 'number' && val.length > prop.maxLength) {
                errors.push(`Workflow input "${pathLabel}" length (${val.length}) must be <= ${prop.maxLength}.`);
            }
        }

        if (Array.isArray(val)) {
            if (typeof prop.minItems === 'number' && val.length < prop.minItems) {
                errors.push(`Workflow input "${pathLabel}" item count (${val.length}) must be >= ${prop.minItems}.`);
            }
            if (typeof prop.maxItems === 'number' && val.length > prop.maxItems) {
                errors.push(`Workflow input "${pathLabel}" item count (${val.length}) must be <= ${prop.maxItems}.`);
            }
            if (isPlainObject(prop.items)) {
                for (let idx = 0; idx < val.length; idx++) {
                    this._validateSchemaValue(`${pathLabel}[${idx}]`, val[idx], prop.items, errors);
                }
            }
        }

        if (isPlainObject(val) && isPlainObject(prop.properties)) {
            const nestedReq = new Set(Array.isArray(prop.required) ? prop.required : []);
            for (const rKey of nestedReq) {
                if (!Object.hasOwn(val, rKey) || val[rKey] === undefined) {
                    errors.push(`Missing required property "${pathLabel}.${rKey}".`);
                }
            }
            for (const [subKey, subProp] of Object.entries(prop.properties)) {
                if (Object.hasOwn(val, subKey) && val[subKey] !== undefined) {
                    this._validateSchemaValue(`${pathLabel}.${subKey}`, val[subKey], subProp, errors);
                }
            }
        }
    }

    _resolveWorkflowInputs(def, rawInputs = {}) {
        if (rawInputs !== undefined && rawInputs !== null && !isPlainObject(rawInputs)) {
            throw new WorkflowValidationError(['Workflow "inputs" must be a JSON object.']);
        }
        const safeRaw = isPlainObject(rawInputs) ? rawInputs : {};
        const inputs = {};
        const errors = [];
        const schema = def.inputsSchema;

        if (isPlainObject(schema?.properties)) {
            const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);

            for (const [key, prop] of Object.entries(schema.properties)) {
                const allowedTypes = Array.isArray(prop?.type)
                    ? prop.type
                    : (typeof prop?.type === 'string' && prop.type.trim() ? [prop.type.trim()] : []);
                const allowsNull = allowedTypes.includes('null');
                const allowsEmptyString = allowedTypes.includes('string') && prop?.minLength === 0;
                const hasRaw = Object.hasOwn(safeRaw, key);
                const rawVal = hasRaw ? safeRaw[key] : undefined;

                if (hasRaw && rawVal === null) {
                    if (allowsNull) {
                        inputs[key] = null;
                        this._validateSchemaValue(key, null, prop, errors);
                    } else if (requiredSet.has(key)) {
                        errors.push(`Workflow input "${key}" is required and cannot be null.`);
                    } else if (isPlainObject(prop) && prop.default !== undefined) {
                        inputs[key] = prop.default;
                        this._validateSchemaValue(key, prop.default, prop, errors);
                    }
                    continue;
                }

                if (hasRaw && rawVal !== undefined && (rawVal !== '' || allowsEmptyString)) {
                    inputs[key] = rawVal;
                    this._validateSchemaValue(key, rawVal, prop, errors);
                } else if (hasRaw && rawVal === '' && allowedTypes.includes('string') && !requiredSet.has(key) && prop?.default === undefined) {
                    inputs[key] = '';
                    this._validateSchemaValue(key, '', prop, errors);
                } else if (isPlainObject(prop) && prop.default !== undefined) {
                    inputs[key] = prop.default;
                    this._validateSchemaValue(key, prop.default, prop, errors);
                }
            }

            for (const reqKey of requiredSet) {
                const prop = schema.properties[reqKey];
                const allowedTypes = Array.isArray(prop?.type)
                    ? prop.type
                    : (typeof prop?.type === 'string' && prop.type.trim() ? [prop.type.trim()] : []);
                const allowsNull = allowedTypes.includes('null');
                if (
                    !Object.hasOwn(inputs, reqKey) ||
                    inputs[reqKey] === undefined ||
                    (!allowsNull && inputs[reqKey] === null) ||
                    (inputs[reqKey] === '' && prop?.minLength !== 0)
                ) {
                    if (!errors.some(msg => msg.includes(`"${reqKey}"`))) {
                        errors.push(`Missing required workflow input "${reqKey}".`);
                    }
                }
            }
        }

        if (errors.length > 0) {
            throw new WorkflowValidationError(errors);
        }

        for (const [k, v] of Object.entries(safeRaw)) {
            if (!FORBIDDEN_PATH_SEGMENTS.has(k) && !Object.hasOwn(inputs, k) && !isPlainObject(schema?.properties?.[k])) {
                inputs[k] = v;
            }
        }
        return inputs;
    }

    async _dispatchSingleTool(toolName, args, execMeta) {
        const scope = humanScope.current();
        if (scope) {
            humanScope.assertTool(toolName, args);
            return scope.dispatch(toolName, args, execMeta);
        }
        if (this.toolDispatcher) {
            return await this.toolDispatcher(toolName, args, execMeta);
        }
        if (this.pluginManager && typeof this.pluginManager.processToolCall === 'function') {
            return await this.pluginManager.processToolCall(
                toolName,
                args,
                execMeta.requestIp || null,
                `workflow:${execMeta.runId}:${execMeta.stepId}`,
                execMeta.signal ? { signal: execMeta.signal, callerSignal: execMeta.signal } : undefined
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
                const invokeTool = () => this._dispatchSingleTool(stepSpec.tool.trim(), finalArgs, {
                    ...execMeta,
                    stepId
                });
                rawResult = execMeta.leafLimiter
                    ? await execMeta.leafLimiter.run(invokeTool, execMeta.signal)
                    : await raceWithAbort(invokeTool(), execMeta.signal);
            } catch (dispatchErr) {
                if (execMeta.signal?.aborted || execMeta.isTerminated?.()) {
                    throw dispatchErr;
                }
                if (dispatchErr?.statusCode === 403) {
                    throw dispatchErr;
                }
                const unwrapped = unwrapThrownToolError(dispatchErr, { isProtected: referencesVault });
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

            const invokeLlm = () => this.llmClient({
                model,
                systemPrompt,
                prompt,
                temperature,
                signal: execMeta.signal
            });
            const llmText = execMeta.leafLimiter
                ? await execMeta.leafLimiter.run(invokeLlm, execMeta.signal)
                : await raceWithAbort(invokeLlm(), execMeta.signal);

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
            const requestedConcurrency = Math.min(Math.max(1, Number.parseInt(stepSpec.concurrency, 10) || 3), 16);
            const concurrency = execMeta.maxConcurrency
                ? Math.min(requestedConcurrency, execMeta.maxConcurrency)
                : requestedConcurrency;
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
                    } else if (execMeta.signal?.aborted || execMeta.isTerminated?.()) {
                        throw outcome.reason;
                    } else if (itemErrorPolicy === 'continue') {
                        results[globalIdx] = {
                            ok: false,
                            status: 'failed',
                            text: outcome.reason?.message || String(outcome.reason),
                            data: null,
                            media: [],
                            meta: {
                                tcrId: outcome.reason?.envelope?.meta?.tcrId || null,
                                errorMessage: outcome.reason?.message || String(outcome.reason)
                            }
                        };
                    } else {
                        throw outcome.reason;
                    }
                }
            }

            let succeededCount = 0;
            let failedCount = 0;
            const itemDiagnostics = results.map((r, idx) => {
                const ok = Boolean(r && r.ok !== false);
                if (ok) succeededCount += 1;
                else failedCount += 1;
                return {
                    index: idx,
                    ok,
                    status: r?.status || (ok ? 'succeeded' : 'failed'),
                    tcrId: r?.meta?.tcrId || null,
                    ...(ok ? {} : { error: r?.meta?.errorMessage || r?.text || 'Map item failed' })
                };
            });
            const mapStats = {
                totalInput: items.length,
                processed: slicedItems.length,
                maxItems,
                truncated: items.length > slicedItems.length,
                truncatedCount: Math.max(0, items.length - slicedItems.length),
                succeededCount,
                failedCount,
                items: itemDiagnostics
            };

            return {
                ok: true,
                status: 'succeeded',
                text: results.map(r => r.text).filter(Boolean).join('\n\n'),
                data: results.map(r => r.data),
                media: results.flatMap(r => r.media || []),
                meta: {
                    tcrId: null,
                    maid: execMeta.callerMaid,
                    timestamp: new Date().toISOString(),
                    approvalFeedback: null,
                    errorCode: null,
                    errorMessage: null,
                    mapStats
                }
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
                    execMeta.settleStep(stepId, {
                        status: 'retrying',
                        error: err.message,
                        attempt: attempt + 1,
                        maxRetries,
                        waitMs
                    }, { updateStatusMap: false });
                    await sleepWithSignal(waitMs, execMeta.signal);
                }
            }
        }

        // Retries exhausted -> check fallbackStepId (depth capped at MAX_FALLBACK_DEPTH)
        if (stepSpec.fallbackStepId && depth < MAX_FALLBACK_DEPTH) {
            const fbId = String(stepSpec.fallbackStepId).trim();
            if (def.steps[fbId]) {
                const primaryFailedTcrId = lastError?.envelope?.meta?.tcrId || null;
                const primaryFailedMsg = lastError?.originalError || lastError?.message || 'Primary step failed';

                // Ensure all upstream primary dependencies of fallback step `fbId` have settled first!
                if (typeof execMeta.waitForStepDeps === 'function') {
                    await execMeta.waitForStepDeps(fbId);
                }
                if (execMeta.signal?.aborted || execMeta.isTerminated?.()) {
                    throw execMeta.signal?.reason || new Error('Workflow aborted');
                }

                const fbDeps = execMeta.compiledDependencies?.[fbId] || [];
                if (this._shouldPruneStep(fbId, def.steps[fbId], fbDeps, execMeta.stepStatuses, evalCtx)) {
                    execMeta.settleStep(fbId, {
                        status: 'pruned',
                        durationMs: 0,
                        fallbackFor: stepId,
                        error: null
                    });
                } else {
                    execMeta.settleStep(fbId, {
                        status: 'running',
                        fallbackFor: stepId,
                        error: null
                    }, { updateStatusMap: false });
                    const fbStart = Date.now();
                    try {
                        const fbResult = await this._executeStepWithPolicy(fbId, def, evalCtx, execMeta, depth + 1);
                        if (execMeta.signal?.aborted || execMeta.isTerminated?.()) {
                            throw execMeta.signal?.reason || new Error('Workflow aborted');
                        }
                        if (!fbResult || fbResult.ok !== true) {
                            throw new WorkflowStepError(
                                fbResult?.text || `Fallback step "${fbId}" failed`,
                                {
                                    stepId: fbId,
                                    envelope: fbResult || null,
                                    code: fbResult?.meta?.errorCode || 'FALLBACK_FAILED'
                                }
                            );
                        }
                        const fbDuration = Date.now() - fbStart;
                        const fbWasRescued = Boolean(fbResult.meta?.rescuedBy);
                        const fbFinalStatus = fbWasRescued ? 'rescued' : 'succeeded';
                        const fbOwnTcrId = fbResult.meta?.tcrId ?? null;
                        // D01: strictly branch by fbWasRescued so null (no-tcr transform/llm winner) never falls back to a failed secondary tcrId!
                        const winningTcrId = fbWasRescued
                            ? (fbResult.meta?.effectiveTcrId ?? null)
                            : fbOwnTcrId;
                        const subChain = Array.isArray(fbResult.meta?.rescueChain) ? fbResult.meta.rescueChain : [];
                        const rescueChain = [fbId, ...subChain];
                        const fbPreview = String(fbResult.text || '').slice(0, 240);

                        evalCtx.steps[fbId] = fbResult;
                        execMeta.settleStep(fbId, {
                            status: fbFinalStatus,
                            durationMs: fbDuration,
                            tcrId: fbOwnTcrId,
                            rescuedBy: fbWasRescued ? fbResult.meta.rescuedBy : null,
                            effectiveTcrId: fbWasRescued ? winningTcrId : null,
                            rescueChain: fbWasRescued ? subChain : null,
                            originalError: fbWasRescued ? (fbResult.meta.originalError || null) : null,
                            mapStats: fbResult.meta?.mapStats || null,
                            preview: fbPreview,
                            error: null,
                            fallbackFor: stepId
                        }, { liveMedia: fbResult.media || [] });

                        return {
                            ...fbResult,
                            meta: {
                                ...(fbResult.meta || {}),
                                tcrId: primaryFailedTcrId,
                                effectiveTcrId: winningTcrId,
                                primaryFailedTcrId,
                                rescuedBy: fbId,
                                rescueChain,
                                originalError: primaryFailedMsg
                            }
                        };
                    } catch (fbErr) {
                        if (execMeta.signal?.aborted || execMeta.isTerminated?.()) {
                            throw fbErr;
                        }
                        const fbDuration = Date.now() - fbStart;
                        const fbErrTcrId = fbErr?.envelope?.meta?.tcrId || null;
                        execMeta.settleStep(fbId, {
                            status: 'failed',
                            durationMs: fbDuration,
                            tcrId: fbErrTcrId,
                            originalError: fbErr?.originalError || null,
                            error: fbErr.message,
                            fallbackFor: stepId
                        });
                        // Preserve this primary/owner step's OWN failed envelope & tcrId when both primary and fallback fail!
                        const combinedMsg = `${primaryFailedMsg} (fallback "${fbId}" also failed: ${fbErr.message})`;
                        const wrappedErr = new WorkflowStepError(combinedMsg, {
                            stepId,
                            envelope: lastError?.envelope || null,
                            code: lastError?.code || fbErr?.code || 'STEP_AND_FALLBACK_FAILED'
                        });
                        wrappedErr.originalError = primaryFailedMsg;
                        wrappedErr.fallbackError = fbErr.message;
                        lastError = wrappedErr;
                    }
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
        if (pinSpec === '' || pinSpec === null || pinSpec === undefined) {
            return null;
        }
        if (isPlainObject(pinSpec) && Object.hasOwn(pinSpec, 'ok') && Object.hasOwn(pinSpec, 'text')) {
            if (pinSpec.ok !== true) {
                throw new WorkflowStepError(
                    `Pinned inline envelope for step "${stepId}" is a failed result (ok=false) and cannot be replayed as valid cache.`,
                    { stepId, envelope: pinSpec, code: 'INVALID_FAILED_PIN' }
                );
            }
            return pinSpec;
        }
        if (typeof pinSpec === 'string' && pinSpec.trim()) {
            const tcrId = pinSpec.trim();
            if (!this.recordStore || typeof this.recordStore.getRecordById !== 'function') {
                throw new WorkflowStepError(
                    `Cannot resolve pinned tcrId "${tcrId}" for step "${stepId}": recordStore unavailable.`,
                    { stepId, code: 'PIN_STORE_UNAVAILABLE' }
                );
            }
            const record = this.recordStore.getRecordById(tcrId);
            if (!record) {
                throw new WorkflowStepError(
                    `Pinned ToolCallRecord "${tcrId}" for step "${stepId}" was not found.`,
                    { stepId, code: 'PIN_NOT_FOUND' }
                );
            }
            if (record.status === 'running') {
                throw new WorkflowStepError(
                    `Pinned ToolCallRecord "${tcrId}" for step "${stepId}" is still running and has not completed.`,
                    { stepId, code: 'PIN_STILL_RUNNING' }
                );
            }
            if (record.success === false || record.status === 'failure' || record.status === 'failed') {
                throw new WorkflowStepError(
                    `Pinned ToolCallRecord "${tcrId}" for step "${stepId}" is a failed execution record and cannot be replayed as valid cache.`,
                    { stepId, code: 'INVALID_FAILED_PIN' }
                );
            }
            const hasReturn = record.returnContent !== undefined && record.returnContent !== null;
            const hasResult = record.result !== undefined && record.result !== null;
            if (!hasReturn && !hasResult) {
                throw new WorkflowStepError(
                    `Pinned ToolCallRecord "${tcrId}" for step "${stepId}" has no valid return payload.`,
                    { stepId, code: 'PIN_EMPTY_PAYLOAD' }
                );
            }

            let rawOutput = hasReturn ? record.returnContent : record.result;
            // Hydrate return-domain BLOBs on demand only after light-read checks pass.
            if (hasReturn && record.hasMultimodal !== false) {
                const effectiveId = record.id || tcrId;
                let needsReturnHydration = false;
                if (typeof this.recordStore.getAssetsByRecordIds === 'function') {
                    const assetMap = this.recordStore.getAssetsByRecordIds([effectiveId]);
                    const recAssets = assetMap instanceof Map ? (assetMap.get(effectiveId) || []) : [];
                    needsReturnHydration = recAssets.some(a => a && a.field === 'return');
                } else if (record.hasMultimodal === true) {
                    needsReturnHydration = true;
                }

                if (needsReturnHydration) {
                    let hydratedRecord;
                    try {
                        hydratedRecord = this.recordStore.getRecordById(tcrId, {
                            hydrateBlobs: true,
                            hydrateFields: ['return']
                        });
                    } catch (err) {
                        const errCode = (err && typeof err.code === 'string' && err.code)
                            ? err.code
                            : 'PIN_HYDRATE_FAILED';
                        throw new WorkflowStepError(
                            `Failed to hydrate multimodal return payload for pinned ToolCallRecord "${tcrId}" (step "${stepId}") [${errCode}]: ${err?.message || String(err)}`,
                            { stepId, code: errCode }
                        );
                    }
                    if (!hydratedRecord || hydratedRecord.returnContent === undefined || hydratedRecord.returnContent === null) {
                        const isMissing = !hydratedRecord;
                        throw new WorkflowStepError(
                            isMissing
                                ? `Pinned ToolCallRecord "${tcrId}" for step "${stepId}" disappeared before media hydration.`
                                : `Pinned ToolCallRecord "${tcrId}" for step "${stepId}" returned an empty payload after media hydration.`,
                            { stepId, code: isMissing ? 'PIN_NOT_FOUND' : 'PIN_EMPTY_PAYLOAD' }
                        );
                    }
                    rawOutput = hydratedRecord.returnContent;
                }
            }

            const normalized = normalizeToolResultEnvelope(rawOutput);
            if (!normalized.meta.tcrId) normalized.meta.tcrId = record.id || tcrId;
            if (!normalized.ok) {
                throw new WorkflowStepError(
                    `Pinned ToolCallRecord "${tcrId}" for step "${stepId}" normalized to an error envelope (ok=false) and cannot be replayed as valid cache.`,
                    { stepId, envelope: normalized, code: 'INVALID_FAILED_PIN' }
                );
            }
            return normalized;
        }
        throw new WorkflowStepError(
            `Invalid pin specification for step "${stepId}".`,
            { stepId, code: 'INVALID_PIN_SPEC' }
        );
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
        let tmpPath = null;
        try {
            const monthFolder = snapshot.startedAt.slice(0, 7);
            const targetDir = path.join(this.runsDir, monthFolder);
            await fsp.mkdir(targetDir, { recursive: true });
            const filePath = path.join(targetDir, `${snapshot.runId}.json`);
            tmpPath = `${filePath}.${process.pid}.${++snapshotWriteSeq}.tmp`;
            const diskPayload = JSON.stringify({
                ...snapshot,
                persisted: true,
                persistError: null
            }, null, 2);
            await fsp.writeFile(tmpPath, diskPayload, 'utf8');
            await fsp.rename(tmpPath, filePath);
            snapshot.persisted = true;
            snapshot.persistError = null;
            return { persisted: true, filePath, error: null };
        } catch (err) {
            if (tmpPath) {
                await fsp.unlink(tmpPath).catch(() => {});
            }
            snapshot.persisted = false;
            snapshot.persistError = err.message;
            console.warn(`[WorkflowEngine] Failed to persist run snapshot ${snapshot.runId}: ${err.message}`);
            return { persisted: false, filePath: null, error: err.message };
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
        humanScope.checkWorkflow(this, def);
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
        let cancelTriggered = false;
        let runTerminated = false;
        let snapshotPersisted = false;

        let resolveSettled;
        const settledPromise = new Promise(resolve => {
            resolveSettled = resolve;
        });

        const triggerCancel = (reason) => {
            cancelTriggered = true;
            if (!abortController.signal.aborted) {
                abortController.abort(reason instanceof Error ? reason : new Error(String(reason || 'Workflow cancelled')));
            }
        };

        let onParentAbort = null;
        if (options.signal) {
            if (options.signal.aborted) {
                triggerCancel(options.signal.reason || new Error('Parent signal aborted'));
            } else {
                onParentAbort = () => triggerCancel(options.signal.reason || new Error('Parent signal aborted'));
                options.signal.addEventListener('abort', onParentAbort, { once: true });
            }
        }

        const maxTimeoutMs = Number.parseInt(def.config?.timeoutMs, 10) || 600_000;
        const timeoutTimer = setTimeout(() => {
            triggerCancel(new Error(`Workflow timed out after ${maxTimeoutMs}ms`));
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
                rescuedBy: null,
                effectiveTcrId: null,
                rescueChain: null,
                originalError: null,
                fallbackFor: null,
                mapStats: null,
                media: [],
                preview: '',
                error: null
            };
        }

        const snapshot = {
            runId,
            workflowId: compiled.id,
            ...(humanScope.current()?.allow ? { humanPolicyId: humanScope.current().policyId } : {}),
            workflowName: compiled.name,
            status: 'running',
            callerMaid,
            startedAt,
            finishedAt: null,
            durationMs: null,
            persisted: null,
            persistError: null,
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

        const activeRunEntry = {
            abortController,
            triggerCancel,
            commitLocked: false,
            settledPromise,
            snapshot,
            subscribers
        };
        this.activeRuns.set(runId, activeRunEntry);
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
        const leafLimiter = createConcurrencyLimiter(maxConcurrency);

        const fallbackSet = new Set(compiled.fallbackOnlySteps || []);
        const primaryIds = (compiled.layers || []).flat().filter(sId => !fallbackSet.has(sId));
        const stepDoneMap = new Map();
        for (const sId of primaryIds) {
            let resolveDone;
            const promise = new Promise(r => {
                resolveDone = r;
            });
            stepDoneMap.set(sId, { promise, resolve: resolveDone, settled: false });
        }
        const markStepSettled = (sId) => {
            const entry = stepDoneMap.get(sId);
            if (entry && !entry.settled) {
                entry.settled = true;
                entry.resolve();
            }
        };

        const waitForStepDeps = async (targetStepId) => {
            const deps = (compiled.dependencies[targetStepId] || []).filter(d => stepDoneMap.has(d));
            if (deps.length === 0) return;
            await raceWithAbort(
                Promise.all(deps.map(d => stepDoneMap.get(d).promise)),
                abortController.signal
            );
        };

        // Single Step Settlement Primitive (D07): guarantees 1:1 field equivalence between stepRecords snapshot and SSE step.state stream
        const settleStep = (stepId, patch = {}, { updateStatusMap = true, liveMedia = null } = {}) => {
            const prev = stepRecords[stepId] || { stepId, label: stepId, op: def.steps[stepId]?.op || 'tool', media: [] };
            const nextStatus = patch.status || prev.status;
            if (
                updateStatusMap &&
                nextStatus !== 'running' &&
                nextStatus !== 'retrying' &&
                nextStatus !== 'queued' &&
                nextStatus !== 'standby'
            ) {
                stepStatuses.set(stepId, nextStatus);
            }
            const rawMedia = liveMedia !== null
                ? liveMedia
                : (Object.hasOwn(patch, 'media') ? patch.media : prev.media);
            const diskMedia = sanitizeSnapshotMedia(rawMedia);

            const nextRec = {
                ...prev,
                status: nextStatus,
                durationMs: Object.hasOwn(patch, 'durationMs') ? patch.durationMs : prev.durationMs,
                tcrId: Object.hasOwn(patch, 'tcrId') ? patch.tcrId : prev.tcrId,
                rescuedBy: Object.hasOwn(patch, 'rescuedBy') ? patch.rescuedBy : prev.rescuedBy,
                effectiveTcrId: Object.hasOwn(patch, 'effectiveTcrId') ? patch.effectiveTcrId : prev.effectiveTcrId,
                rescueChain: Object.hasOwn(patch, 'rescueChain') ? patch.rescueChain : prev.rescueChain,
                originalError: Object.hasOwn(patch, 'originalError') ? patch.originalError : prev.originalError,
                fallbackFor: Object.hasOwn(patch, 'fallbackFor') ? patch.fallbackFor : prev.fallbackFor,
                mapStats: Object.hasOwn(patch, 'mapStats') ? patch.mapStats : prev.mapStats,
                media: diskMedia,
                preview: Object.hasOwn(patch, 'preview') ? patch.preview : prev.preview,
                error: Object.hasOwn(patch, 'error') ? patch.error : prev.error
            };
            stepRecords[stepId] = nextRec;

            const ssePayload = {
                stepId,
                status: nextRec.status,
                durationMs: nextRec.durationMs,
                tcrId: nextRec.tcrId,
                rescuedBy: nextRec.rescuedBy,
                effectiveTcrId: nextRec.effectiveTcrId,
                rescueChain: nextRec.rescueChain,
                originalError: nextRec.originalError,
                fallbackFor: nextRec.fallbackFor,
                mapStats: nextRec.mapStats,
                media: Array.isArray(rawMedia) ? rawMedia : diskMedia,
                preview: nextRec.preview,
                error: nextRec.error
            };
            if (patch.attempt !== undefined) ssePayload.attempt = patch.attempt;
            if (patch.maxRetries !== undefined) ssePayload.maxRetries = patch.maxRetries;
            if (patch.waitMs !== undefined) ssePayload.waitMs = patch.waitMs;
            emit('step.state', ssePayload);
            return nextRec;
        };

        const execMeta = {
            runId,
            callerMaid,
            requestIp: options.requestIp || null,
            signal: abortController.signal,
            isTerminated: () => runTerminated || cancelTriggered || abortController.signal.aborted,
            maxConcurrency,
            leafLimiter,
            compiledDependencies: compiled.dependencies,
            waitForStepDeps,
            settleStep,
            emit,
            stepRecords,
            stepStatuses
        };

        const executePrimaryStep = async (stepId) => {
            if (execMeta.isTerminated()) return;
            const stepSpec = def.steps[stepId];
            const deps = compiled.dependencies[stepId] || [];

            // 1. Branch pruning check
            if (this._shouldPruneStep(stepId, stepSpec, deps, stepStatuses, evalCtx)) {
                if (execMeta.isTerminated()) return;
                evalCtx.steps[stepId] = {
                    ok: true,
                    status: 'pruned',
                    text: '',
                    data: null,
                    media: [],
                    meta: { tcrId: null, maid: callerMaid, timestamp: new Date().toISOString(), approvalFeedback: null, errorCode: null, errorMessage: null }
                };
                settleStep(stepId, { status: 'pruned', durationMs: 0, error: null });
                return;
            }

            const stepStartMs = Date.now();
            try {
                // 2. Pin-Data (cached tcr-* replay) check
                if (Object.hasOwn(pinnedSteps, stepId) && pinnedSteps[stepId] !== null && pinnedSteps[stepId] !== undefined) {
                    const pinnedEnv = this._resolvePinnedStepEnvelope(stepId, pinnedSteps[stepId]);
                    if (pinnedEnv) {
                        if (execMeta.isTerminated()) return;
                        evalCtx.steps[stepId] = pinnedEnv;
                        settleStep(stepId, {
                            status: 'cached',
                            durationMs: 0,
                            tcrId: pinnedEnv.meta?.tcrId || null,
                            preview: String(pinnedEnv.text || '').slice(0, 240),
                            error: null
                        }, { liveMedia: pinnedEnv.media || [] });
                        return;
                    }
                }

                // 3. Normal live execution with retry/fallback policy
                if (execMeta.isTerminated()) return;
                settleStep(stepId, { status: 'running', error: null }, { updateStatusMap: false });

                const env = await this._executeStepWithPolicy(stepId, def, evalCtx, execMeta, 0);
                if (execMeta.isTerminated()) return;

                const durationMs = Date.now() - stepStartMs;
                evalCtx.steps[stepId] = env;
                const wasRescued = Boolean(env.ok && env.meta?.rescuedBy);
                const finalStatus = env.ok ? (wasRescued ? 'rescued' : 'succeeded') : 'failed';
                settleStep(stepId, {
                    status: finalStatus,
                    durationMs,
                    tcrId: env.meta?.tcrId ?? null,
                    rescuedBy: wasRescued ? env.meta.rescuedBy : null,
                    effectiveTcrId: wasRescued ? (env.meta.effectiveTcrId ?? null) : null,
                    rescueChain: wasRescued ? (env.meta.rescueChain || [env.meta.rescuedBy]) : null,
                    originalError: wasRescued ? (env.meta.originalError || null) : null,
                    mapStats: env.meta?.mapStats || null,
                    preview: String(env.text || '').slice(0, 240),
                    error: env.ok ? null : (env.meta?.errorMessage || env.text || 'Step failed')
                }, { liveMedia: env.media || [] });
            } catch (stepErr) {
                if (execMeta.isTerminated()) {
                    throw stepErr;
                }
                const durationMs = Date.now() - stepStartMs;
                settleStep(stepId, {
                    status: 'failed',
                    durationMs,
                    tcrId: stepErr?.envelope?.meta?.tcrId ?? null,
                    originalError: stepErr?.originalError || null,
                    error: stepErr.message
                });
                throw stepErr;
            }
        };

        try {
            if (primaryIds.length > 0) {
                const remainingDeps = new Map();
                const dependents = new Map();
                for (const sId of primaryIds) {
                    remainingDeps.set(sId, 0);
                    dependents.set(sId, []);
                }
                for (const sId of primaryIds) {
                    for (const depId of compiled.dependencies[sId] || []) {
                        if (dependents.has(depId)) {
                            dependents.get(depId).push(sId);
                            remainingDeps.set(sId, (remainingDeps.get(sId) || 0) + 1);
                        }
                    }
                }

                await new Promise((resolveDag, rejectDag) => {
                    let completedPrimaryCount = 0;
                    let settledDag = false;
                    const launched = new Set();

                    const failDag = (err) => {
                        if (settledDag) return;
                        settledDag = true;
                        runTerminated = true;
                        abortController.signal.removeEventListener('abort', onAbortDuringDag);
                        if (!abortController.signal.aborted) {
                            abortController.abort(err);
                        }
                        for (const sId of primaryIds) markStepSettled(sId);
                        rejectDag(err);
                    };

                    const onAbortDuringDag = () => {
                        failDag(abortController.signal.reason || new Error('Workflow cancelled'));
                    };

                    if (cancelTriggered || abortController.signal.aborted) {
                        onAbortDuringDag();
                        return;
                    }
                    abortController.signal.addEventListener('abort', onAbortDuringDag, { once: true });

                    const launchStep = (stepId) => {
                        if (settledDag || runTerminated || launched.has(stepId)) return;
                        launched.add(stepId);

                        executePrimaryStep(stepId)
                            .then(() => {
                                markStepSettled(stepId);
                                if (settledDag || runTerminated) return;
                                if (cancelTriggered || abortController.signal.aborted) {
                                    onAbortDuringDag();
                                    return;
                                }
                                completedPrimaryCount += 1;
                                if (completedPrimaryCount >= primaryIds.length) {
                                    settledDag = true;
                                    abortController.signal.removeEventListener('abort', onAbortDuringDag);
                                    resolveDag();
                                    return;
                                }
                                for (const nextId of dependents.get(stepId) || []) {
                                    const rem = (remainingDeps.get(nextId) || 0) - 1;
                                    remainingDeps.set(nextId, rem);
                                    if (rem <= 0) {
                                        launchStep(nextId);
                                    }
                                }
                            })
                            .catch((err) => {
                                markStepSettled(stepId);
                                failDag(err);
                            });
                    };

                    const initialReady = primaryIds.filter(sId => (remainingDeps.get(sId) || 0) === 0);
                    if (initialReady.length === 0) {
                        failDag(new Error('No initial ready steps in workflow topology'));
                        return;
                    }
                    for (const sId of initialReady) {
                        launchStep(sId);
                    }
                });
            }

            // Single final commit gate: never commit succeeded if cancelled/aborted at the finish boundary
            if (cancelTriggered || runTerminated || abortController.signal.aborted) {
                throw abortController.signal.reason || new Error('Workflow cancelled');
            }
            runTerminated = true;
            activeRunEntry.commitLocked = true;

            const resolvedOutputs = def.outputs
                ? evaluateTemplateOrValue(def.outputs, evalCtx)
                : this._collectTerminalOutputs(compiled, evalCtx);

            snapshot.status = 'succeeded';
            snapshot.outputs = resolvedOutputs;
            snapshot.finishedAt = new Date().toISOString();
            snapshot.durationMs = Date.now() - startMs;

            const persistRes = await this._persistRunSnapshot(snapshot);
            this._rememberRecentRun(snapshot);
            snapshotPersisted = true;

            emit('run.finished', {
                ok: true,
                status: 'succeeded',
                durationMs: snapshot.durationMs,
                persisted: persistRes.persisted,
                ...(persistRes.error ? { persistError: persistRes.error } : {}),
                outputs: resolvedOutputs
            });

            return snapshot;
        } catch (err) {
            runTerminated = true;
            activeRunEntry.commitLocked = true;
            const isCancelled = Boolean(cancelTriggered || options.signal?.aborted);
            for (const [sId, rec] of Object.entries(stepRecords)) {
                if (rec && (rec.status === 'running' || rec.status === 'retrying')) {
                    settleStep(sId, {
                        status: isCancelled ? 'cancelled' : 'failed',
                        error: rec.error || (isCancelled ? (err?.message || 'Workflow cancelled') : 'Interrupted by workflow failure')
                    });
                }
            }
            snapshot.status = isCancelled ? 'cancelled' : 'failed';
            snapshot.error = err?.message || String(err);
            snapshot.finishedAt = new Date().toISOString();
            snapshot.durationMs = Date.now() - startMs;

            const persistRes = await this._persistRunSnapshot(snapshot);
            this._rememberRecentRun(snapshot);
            snapshotPersisted = true;

            emit('run.finished', {
                ok: false,
                status: snapshot.status,
                durationMs: snapshot.durationMs,
                persisted: persistRes.persisted,
                ...(persistRes.error ? { persistError: persistRes.error } : {}),
                error: snapshot.error
            });

            throw err;
        } finally {
            clearTimeout(timeoutTimer);
            if (options.signal && onParentAbort) {
                options.signal.removeEventListener('abort', onParentAbort);
            }
            this.activeRuns.delete(runId);
            if (!snapshotPersisted) {
                await this._persistRunSnapshot(snapshot);
                this._rememberRecentRun(snapshot);
            }
            resolveSettled();
        }
    }

    _collectTerminalOutputs(compiled, evalCtx) {
        const fallbackSet = new Set(compiled.fallbackOnlySteps || []);
        const primaryIds = (compiled.layers || []).flat().filter(sId => !fallbackSet.has(sId));
        const hasPrimaryConsumer = new Set();
        for (const sId of primaryIds) {
            for (const depId of compiled.dependencies?.[sId] || []) {
                if (!fallbackSet.has(depId)) {
                    hasPrimaryConsumer.add(depId);
                }
            }
        }
        const terminalIds = primaryIds.filter(sId => !hasPrimaryConsumer.has(sId));
        const out = {};
        for (const sId of terminalIds) {
            if (evalCtx.steps[sId] && evalCtx.steps[sId].status !== 'pruned') {
                out[sId] = evalCtx.steps[sId].data ?? evalCtx.steps[sId].text;
            }
        }
        return out;
    }

    cancelRun(runId, reason = 'Cancelled by user') {
        const active = this.activeRuns.get(runId);
        if (!active || active.commitLocked || !humanScope.canReadRun(active.snapshot)) return false;
        active.triggerCancel(new Error(reason));
        return true;
    }

    _summarizeRunSnapshot(snapshot) {
        if (!isPlainObject(snapshot)) return null;
        return {
            runId: snapshot.runId,
            workflowId: snapshot.workflowId,
            ...(snapshot.humanPolicyId ? { humanPolicyId: snapshot.humanPolicyId } : {}),
            workflowName: snapshot.workflowName || snapshot.workflowId,
            status: snapshot.status,
            callerMaid: snapshot.callerMaid || null,
            startedAt: snapshot.startedAt || null,
            finishedAt: snapshot.finishedAt || null,
            durationMs: snapshot.durationMs ?? null,
            persisted: snapshot.persisted ?? true,
            ...(snapshot.persistError ? { persistError: snapshot.persistError } : {}),
            stepCount: isPlainObject(snapshot.steps) ? Object.keys(snapshot.steps).length : 0,
            error: snapshot.error || null
        };
    }

    _ensureRecentRunsHydrated() {
        if (this._diskRunsHydrated) return;
        this._diskRunsHydrated = true;
        if (!this.runsDir || !fs.existsSync(this.runsDir)) return;
        const maxHydrateCount = Math.min(this.maxRecentRuns, 30);
        const maxHydrateFileBytes = 2 * 1024 * 1024;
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
                        if (st.size <= maxHydrateFileBytes) {
                            candidates.push({ fp, mtimeMs: st.mtimeMs });
                        }
                    } catch { /* ignore transient file race */ }
                }
                if (candidates.length >= maxHydrateCount * 2) break;
            }
            candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
            const slice = candidates.slice(0, maxHydrateCount).reverse();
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
        const cached = this.activeRuns.get(runId)?.snapshot || this.recentRuns.get(runId);
        const run = cached && isPlainObject(cached.steps) ? cached : this._readRunFromDisk(runId);
        return humanScope.canReadRun(run) ? run : null;
    }

    listRecentRuns({ workflowId = null, limit = 20 } = {}) {
        this._ensureRecentRunsHydrated();
        const all = Array.from(this.recentRuns.values()).filter(humanScope.canReadRun).reverse();
        const filtered = workflowId ? all.filter(r => r && r.workflowId === workflowId) : all;
        return filtered
            .slice(0, Math.max(1, Math.min(limit, 100)))
            .map(r => (isPlainObject(r.steps) || r.outputs !== undefined) ? this._summarizeRunSnapshot(r) : r)
            .filter(Boolean);
    }

    async shutdown({ timeoutMs = 1500 } = {}) {
        const pending = [];
        for (const [runId, entry] of this.activeRuns.entries()) {
            entry.triggerCancel(new Error(`Server shutting down (run ${runId} interrupted)`));
            if (entry.settledPromise) pending.push(entry.settledPromise);
        }
        if (pending.length > 0 && timeoutMs > 0) {
            await Promise.race([
                Promise.allSettled(pending),
                new Promise(resolve => {
                    const t = setTimeout(resolve, timeoutMs);
                    if (typeof t.unref === 'function') t.unref();
                })
            ]);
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
