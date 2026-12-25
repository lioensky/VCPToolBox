'use strict';

/**
 * Manifest Contract Compiler (SSOT -> Inf Four-State Projection)
 *
 * Pure, deterministic, zero-I/O compiler that projects `plugin-manifest.json`
 * into:
 *   - M0: Compact domain catalog lines (`{{InfCatalog}}` / `ToolQuery(mode:'list')`)
 *   - M1: Compact TypeScript-style `Inf` contracts (`{{Inf<Plugin>}}` / `ToolQuery(mode:'inf')`)
 *   - M2: State-machine entry bootstrap command directories
 *   - M3: Normalized parameter schemas for FC, SnowBridge, VCPHumanToolBox, and WorkflowEditor
 */

const SYSTEM_ENVELOPE_KEYS = new Set([
    'tool_name', 'maid', 'valet', 'archery', 'ink', 'river', 'vref',
    'timely_contact', '_target_device'
]);

// Shell-command direct-call plugins whose primary business parameter is literally named `command`.
const SHELL_COMMAND_PARAM_PLUGINS = new Set([
    'ServerPowerShellExecutor',
    'OldPowerShellExecutor',
    'LinuxShellExecutor'
]);

const JSON_SCHEMA_META_KEYS = new Set([
    '$schema', '$id', 'title', 'description', 'type', 'properties',
    'required', 'additionalProperties', 'items', 'allOf', 'anyOf', 'oneOf'
]);

const VALID_ROUTE_KEYS = new Set([
    'command', 'action', 'mode', 'op', 'operation', 'type'
]);

const CLEAN_ROUTE_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Extract well-formed <<<[TOOL_REQUEST]>>> blocks and key-value pairs.
 */
function parseToolRequestBlocks(text) {
    if (typeof text !== 'string' || !text.includes('<<<[TOOL_REQUEST]>>>')) {
        return { blocks: [], kvs: [], strippedText: typeof text === 'string' ? text : '' };
    }
    const tokenRe = /<<<\[(TOOL_REQUEST|END_TOOL_REQUEST)\]>>>/g;
    const ranges = [];
    let start = null;
    let bodyStart = null;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
        if (match[1] === 'TOOL_REQUEST') {
            if (start !== null) {
                return { blocks: [], kvs: [], strippedText: text };
            }
            start = match.index;
            bodyStart = tokenRe.lastIndex;
        } else if (start !== null) {
            ranges.push({
                outerStart: start,
                outerEnd: tokenRe.lastIndex,
                inner: text.slice(bodyStart, match.index)
            });
            start = null;
            bodyStart = null;
        }
    }
    if (start !== null || ranges.length === 0) {
        return { blocks: [], kvs: [], strippedText: text };
    }

    let stripped = '';
    let cursor = 0;
    const blocks = [];
    const kvs = [];
    for (const r of ranges) {
        stripped += text.slice(cursor, r.outerStart);
        cursor = r.outerEnd;
        blocks.push(text.slice(r.outerStart, r.outerEnd));
        const pairs = [];
        for (const pm of r.inner.matchAll(/([A-Za-z0-9_.-]+)\s*[:：]\s*「始(?:ESCAPE)?」([\s\S]*?)「末(?:ESCAPE)?」/g)) {
            pairs.push({ key: pm[1].trim(), value: pm[2].trim() });
        }
        kvs.push(pairs);
    }
    stripped += text.slice(cursor);
    return { blocks, kvs, strippedText: stripped };
}

/**
 * Remove VCP text-protocol boilerplate and trailing empty example headers
 * so fallback summaries stay protocol-neutral and high signal.
 */
function stripProtocolBoilerplate(text) {
    if (typeof text !== 'string' || !text) return '';
    const { strippedText } = parseToolRequestBlocks(text);
    return strippedText
        .replace(/```(?:Tool|text)?[\s\r\n]*```/gi, '')
        .replace(/\n*(?:AI\s*)?调用格式(?:（[^）]*）)?[:：][\s\S]*$/i, '')
        .replace(/\n*(?:完整)?调用示例[:：]?\s*$/i, '')
        .replace(/\n*示例[:：]?\s*$/i, '')
        .replace(/^功能[:：]\s*/i, '')
        .trim();
}

/**
 * Defang runtime-reactive placeholders inside Inf contract text while preserving
 * plugin-owned template syntax (e.g. MediaRenderer {{SOURCE_IMAGE}}, Loom {{question}}).
 */
function sanitizeReactivePlaceholders(text) {
    if (typeof text !== 'string' || !text.includes('{{')) return text || '';
    return text.replace(/\{\{\s*(Port|Image_Key|Date|Time|Today|Festival|AllCharacterDiariesData|TransBase64\+[^}\r\n]*|(?:Var|Tar|Sar|VCP|Inf)[A-Za-z0-9_.:-]+|[^}\r\n]*日记本[^}\r\n]*)\s*\}\}/g, (_raw, inner) => {
        return `\`${String(inner).trim()}\``;
    });
}

/**
 * Extract the first semantic sentence without splitting on English technical dots
 * (e.g. `Node.js`, `v1.4.0`, `messageProcessor.js`, `1.25`, `1. Item`) and clamp cleanly
 * at natural boundaries without leaving dangling open brackets.
 */
function extractCleanFirstSentence(rawText, maxLen = 100) {
    if (typeof rawText !== 'string' || !rawText.trim()) return '';
    const singleLine = rawText.replace(/\s+/g, ' ').trim();
    // Match true sentence terminators: Chinese `。！？；` or English `.!?` followed by whitespace
    // when NOT preceded by digits, `v\d+`, common tech tokens, or single-letter abbreviations.
    let cutIdx = -1;
    for (let i = 0; i < singleLine.length; i++) {
        const ch = singleLine[i];
        if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
            cutIdx = i;
            break;
        }
        if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 === singleLine.length || /\s/.test(singleLine[i + 1]))) {
            if (ch === '.') {
                const prevSlice = singleLine.slice(Math.max(0, i - 24), i);
                const nextSlice = singleLine.slice(i + 1, i + 12);
                if (/\d$/.test(prevSlice)) continue; // `1.`, `v2.`, `3.14`
                if (/\b(?:Node|Vue|React|Next|Nuxt|Vite|Express|Pixi|Three|Anime|Chart|vs|etc|eg|ie|Dr|Mr|Ms|St|No|ext|ver|cfg|env|msg)$/i.test(prevSlice)) continue;
                if (/^[a-z]{1,5}\b/i.test(nextSlice) && !/^\s/.test(singleLine[i + 1])) continue;
                if (/\b[A-Za-z_][A-Za-z0-9_-]*$/.test(prevSlice) && /^[a-z0-9]/i.test(nextSlice.trimStart()) && !/^[A-Z]/.test(nextSlice.trimStart())) {
                    // e.g. `messageProcessor. js` or identifier followed by lowercase continuation
                    continue;
                }
            }
            cutIdx = i;
            break;
        }
    }

    let sentence = (cutIdx >= 0 ? singleLine.slice(0, singleLine[cutIdx] === '；' ? cutIdx : cutIdx + 1) : singleLine).trim();
    sentence = sanitizeReactivePlaceholders(sentence);
    if (sentence.length <= maxLen) return sentence;

    // Clamp at natural clause/word boundary within maxLen - 1
    let slice = sentence.slice(0, maxLen - 1);
    const boundaryIdx = Math.max(
        slice.lastIndexOf('，'),
        slice.lastIndexOf('、'),
        slice.lastIndexOf('；'),
        slice.lastIndexOf(', '),
        slice.lastIndexOf(' ')
    );
    if (boundaryIdx >= Math.floor(maxLen * 0.55)) {
        slice = slice.slice(0, boundaryIdx);
    }
    // Avoid leaving unclosed opening parenthesis or backtick
    const openCnParen = slice.lastIndexOf('（');
    const closeCnParen = slice.lastIndexOf('）');
    if (openCnParen > closeCnParen) {
        slice = openCnParen >= Math.floor(maxLen * 0.35) ? slice.slice(0, openCnParen) : `${slice}）`;
    }
    const openEnParen = slice.lastIndexOf('(');
    const closeEnParen = slice.lastIndexOf(')');
    if (openEnParen > closeEnParen) {
        slice = openEnParen >= Math.floor(maxLen * 0.35) ? slice.slice(0, openEnParen) : `${slice})`;
    }
    const backtickCount = (slice.match(/`/g) || []).length;
    if (backtickCount % 2 === 1) {
        const lastBt = slice.lastIndexOf('`');
        if (lastBt >= Math.floor(maxLen * 0.45)) {
            slice = slice.slice(0, lastBt);
        } else {
            slice += '`';
        }
    }
    return `${slice.replace(/[,，、；;\s]+$/, '')}…`;
}

/**
 * Detect which of the 5 parameter dialects a command entry uses.
 */
function detectParameterDialect(cmd) {
    if (!isPlainObject(cmd)) return 'none';
    const p = cmd.parameters;
    if (Array.isArray(p)) return 'parameter_array';
    if (isPlainObject(p)) {
        if (isPlainObject(p.properties)) return 'json_schema_object';
        const keys = Object.keys(p);
        if (keys.length === 0) return 'none';
        if (p.type === 'object' && keys.every(k => JSON_SCHEMA_META_KEYS.has(k))) {
            return 'json_schema_empty_object';
        }
        if (!keys.every(k => JSON_SCHEMA_META_KEYS.has(k))) {
            return 'flat_param_map';
        }
        return 'json_schema_empty_object';
    }
    if (Array.isArray(cmd.args)) {
        if (cmd.args.length === 0) return 'cmd_args_object_array';
        return cmd.args.some(item => typeof item === 'string')
            ? 'cmd_args_string_array'
            : 'cmd_args_object_array';
    }
    if (isPlainObject(cmd.args) && Object.keys(cmd.args).length > 0) {
        return 'flat_param_map';
    }
    return 'none';
}

function normalizeJsonType(rawType) {
    const primary = Array.isArray(rawType) ? String(rawType[0] || 'string') : String(rawType || 'string');
    const lower = primary.trim().toLowerCase();
    if (lower === 'int' || lower === 'integer') return 'integer';
    if (lower === 'float' || lower === 'double' || lower === 'number') return 'number';
    if (lower === 'bool' || lower === 'boolean') return 'boolean';
    if (lower === 'array' || lower === 'list') return 'array';
    if (lower === 'object' || lower === 'dict' || lower === 'json') return 'object';
    return 'string';
}

function buildTsType(spec = {}) {
    const enumVals = Array.isArray(spec.enum) ? spec.enum : (Array.isArray(spec.options) ? spec.options : null);
    if (enumVals && enumVals.length > 0) {
        if (enumVals.length <= 32) {
            return enumVals
                .map(v => (typeof v === 'string' ? `'${v}'` : String(v)))
                .join('|');
        }
        const preview = enumVals
            .slice(0, 20)
            .map(v => (typeof v === 'string' ? `'${v}'` : String(v)))
            .join('|');
        return `${preview}|string`;
    }

    const formatSingleType = (t) => {
        const lower = String(t || 'string').trim().toLowerCase();
        if (lower === 'array' || lower === 'list') {
            const itemType = spec.items?.type;
            if (Array.isArray(itemType) && itemType.length > 0) {
                return `Array<${itemType.join('|')}>`;
            }
            if (typeof itemType === 'string' && itemType.trim()) {
                return `${itemType.trim()}[]`;
            }
            return 'array';
        }
        if (lower === 'object' || lower === 'dict' || lower === 'json') {
            if (isPlainObject(spec.properties)) {
                const keys = Object.keys(spec.properties);
                if (keys.length > 0 && keys.length <= 8) {
                    return `{${keys.join(', ')}}`;
                }
            }
            return 'object';
        }
        if (lower === 'int') return 'integer';
        if (lower === 'bool') return 'boolean';
        return lower || 'string';
    };

    if (Array.isArray(spec.type) && spec.type.length > 0) {
        return spec.type.map(formatSingleType).join('|');
    }
    return formatSingleType(spec.type);
}

/**
 * Fallback deterministic extraction from unstructured description prose + example blocks
 * so unmigrated third-party manifests still project accurate parameters.
 */
function extractFallbackParamsFromProse(cmd) {
    const description = typeof cmd?.description === 'string' ? cmd.description : '';
    const example = typeof cmd?.example === 'string' ? cmd.example : '';
    const results = [];
    const seen = new Set();

    const pushParam = (rawName, typeHint = '', descText = '', forcedReq = null) => {
        const cleanName = String(rawName || '').trim().replace(/^`|`$/g, '');
        if (!cleanName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanName)) return;
        if (/^(?:command|param|key|arg)\d+$/i.test(cleanName) && /\.\.|N/i.test(descText)) return;
        if (seen.has(cleanName)) return;
        if (/固定为|fixed\s+as/i.test(descText)) return;
        seen.add(cleanName);

        const combined = `${typeHint} ${descText}`;
        const required = forcedReq !== null
            ? forcedReq
            : (/(?:必需|必填|必选|\brequired\b)/i.test(combined) && !/(?:条件必需|可选|\boptional\b)/i.test(typeHint));

        let jsonType = 'string';
        if (/\b(?:bool|boolean)\b|布尔/i.test(typeHint)) jsonType = 'boolean';
        else if (/\b(?:int|integer)\b|整数|正整数/i.test(typeHint)) jsonType = 'integer';
        else if (/\b(?:number|float)\b|数字|数值/i.test(typeHint)) jsonType = 'number';
        else if (/\b(?:array|list)\b|数组/i.test(typeHint)) jsonType = 'array';
        else if (/\b(?:object|dict)\b|JSON\s*对象/i.test(typeHint)) jsonType = 'object';

        let defaultVal;
        const defMatch = combined.match(/默认(?:为|值)?\s*[:：=]?\s*['"`]?([A-Za-z0-9_./:-]+|true|false)['"`]?/i);
        if (defMatch) {
            const rawDef = defMatch[1];
            if (jsonType === 'boolean' && /^(true|false)$/i.test(rawDef)) {
                defaultVal = rawDef.toLowerCase() === 'true';
            } else if ((jsonType === 'integer' || jsonType === 'number') && /^-?\d+(?:\.\d+)?$/.test(rawDef)) {
                defaultVal = Number(rawDef);
            } else if (rawDef.length <= 24 && !/^(?:空|无|null|none|省略)$/i.test(rawDef)) {
                defaultVal = rawDef;
            }
        }

        results.push({
            name: cleanName,
            tsType: jsonType,
            jsonType,
            required,
            ...(defaultVal !== undefined ? { default: defaultVal } : {}),
            description: descText.trim().slice(0, 160)
        });
    };

    if (description) {
        const lineRe = /^[\t ]*[-*]\s*`?([A-Za-z_][A-Za-z0-9_]*(?:\/[A-Za-z_][A-Za-z0-9_]*)*)`?\s*(?:\(([^)\n]+)\))?\s*[:：]\s*(.+)$/gm;
        let m;
        while ((m = lineRe.exec(description)) !== null) {
            const primary = m[1].split('/')[0].trim();
            pushParam(primary, m[2] || '', m[3] || '');
        }
        if (results.length === 0) {
            const a2Re = /^[\t ]*[-*]\s*`?([A-Za-z_][A-Za-z0-9_]*)`?\s*[:：]\s*\(([^)\n]+)\)\s*[,，]?\s*(.+)$/gm;
            while ((m = a2Re.exec(description)) !== null) {
                pushParam(m[1], m[2] || '', m[3] || '');
            }
        }
        if (results.length === 0) {
            const inlineHeader = description.match(/(?:参数|參數|Parameters)\s*[:：]\s*([^\n]+)/i);
            if (inlineHeader) {
                for (const mp of inlineHeader[1].matchAll(/`?([A-Za-z_][A-Za-z0-9_]*)`?\s*\(([^)]+)\)/g)) {
                    pushParam(mp[1], mp[2], '');
                }
            }
        }
        if (results.length === 0) {
            for (const em of description.matchAll(/(Required|Optional)\s*(?:fields?|params?)?\s*[:：]\s*([^.\n]+)/gi)) {
                const isReq = /^Required/i.test(em[1]);
                for (const bp of em[2].matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)) {
                    pushParam(bp[1], '', '', isReq);
                }
            }
        }
    }

    if (results.length === 0 && (example || description)) {
        const { kvs } = parseToolRequestBlocks(`${example}\n${description}`);
        for (const blockPairs of kvs) {
            for (const { key } of blockPairs) {
                if (/^(?:command|target|text|keys|url|filePath|op|start|end|content|replace|waitMs|key|paste|queryVisible)\d+$/.test(key)) {
                    continue;
                }
                pushParam(key, '', '', false);
            }
            if (results.length > 0) break;
        }
    }

    return results;
}

/**
 * Resolve deterministic route contract for a command entry.
 */
function resolveRouteContract(pluginManifest, cmd) {
    const pluginName = String(pluginManifest?.name || 'Plugin').trim();
    const allCmds = Array.isArray(pluginManifest?.capabilities?.invocationCommands)
        ? pluginManifest.capabilities.invocationCommands
        : [];
    const inv = isPlainObject(cmd?.invocation) ? cmd.invocation : {};

    const rawCmdField = typeof cmd?.command === 'string' && cmd.command.trim() ? cmd.command.trim() : null;
    const rawIdField = typeof cmd?.commandIdentifier === 'string' && cmd.commandIdentifier.trim() ? cmd.commandIdentifier.trim() : null;
    const rawNameField = typeof cmd?.name === 'string' && cmd.name.trim() ? cmd.name.trim() : null;
    const invCmdField = typeof inv.command === 'string' && inv.command.trim() ? inv.command.trim() : null;

    const displayIdentifier = rawIdField || rawCmdField || rawNameField || pluginName;
    const numberedBatch = inv.numberedBatch === true
        ? 'command1..N'
        : (typeof inv.numberedBatch === 'string' && inv.numberedBatch.trim() ? inv.numberedBatch.trim() : false);

    if (inv.tutorialOnly === true) {
        return {
            routeType: 'tutorial_only',
            routeKey: null,
            routeValue: null,
            displayIdentifier,
            injectCommand: false,
            numberedBatch: numberedBatch || 'command1..N',
            legacyHeaderLabel: `批量指引: ${displayIdentifier}`
        };
    }

    if (inv.injectCommand === false || SHELL_COMMAND_PARAM_PLUGINS.has(pluginName) && !inv.routeKey && !invCmdField && !rawCmdField) {
        return {
            routeType: 'direct_no_command',
            routeKey: null,
            routeValue: null,
            displayIdentifier,
            injectCommand: false,
            numberedBatch,
            legacyHeaderLabel: '直调（免 command）'
        };
    }

    if (typeof inv.routeKey === 'string' && VALID_ROUTE_KEYS.has(inv.routeKey.trim()) && inv.routeKey.trim() !== 'command') {
        const rk = inv.routeKey.trim();
        const rv = invCmdField || rawCmdField || rawIdField || pluginName;
        return {
            routeType: 'subcommand_custom_key',
            routeKey: rk,
            routeValue: rv,
            displayIdentifier,
            injectCommand: true,
            numberedBatch,
            legacyHeaderLabel: `${rk}: ${rv}`
        };
    }

    if (invCmdField || rawCmdField) {
        const rv = invCmdField || rawCmdField;
        return {
            routeType: 'subcommand_std',
            routeKey: 'command',
            routeValue: rv,
            displayIdentifier,
            injectCommand: true,
            numberedBatch,
            legacyHeaderLabel: `命令: ${rv}`
        };
    }

    // Legacy unmigrated manifest fallback: inspect TOOL_REQUEST example blocks deterministically
    const { kvs } = parseToolRequestBlocks(`${cmd?.example || ''}\n${cmd?.description || ''}`);
    if (kvs.length > 0) {
        const firstPairs = kvs[0];
        const exCmd = firstPairs.find(p => p.key === 'command')?.value || null;
        const exAct = firstPairs.find(p => p.key === 'action')?.value || null;

        if (!exCmd && exAct && CLEAN_ROUTE_TOKEN_RE.test(exAct)) {
            return {
                routeType: 'subcommand_custom_key',
                routeKey: 'action',
                routeValue: exAct,
                displayIdentifier,
                injectCommand: true,
                numberedBatch,
                legacyHeaderLabel: `action: ${exAct}`
            };
        }

        if (exCmd && CLEAN_ROUTE_TOKEN_RE.test(exCmd) && !SHELL_COMMAND_PARAM_PLUGINS.has(pluginName)) {
            return {
                routeType: 'subcommand_std',
                routeKey: 'command',
                routeValue: exCmd,
                displayIdentifier,
                injectCommand: true,
                numberedBatch,
                legacyHeaderLabel: `命令: ${exCmd}`
            };
        }

        const anySerial = firstPairs.some(p => /^command\d+$/.test(p.key));
        if (!exCmd && !exAct && !anySerial && allCmds.length === 1) {
            return {
                routeType: 'direct_no_command',
                routeKey: null,
                routeValue: null,
                displayIdentifier,
                injectCommand: false,
                numberedBatch,
                legacyHeaderLabel: '直调（免 command）'
            };
        }
    }

    return {
        routeType: 'subcommand_std',
        routeKey: 'command',
        routeValue: displayIdentifier,
        displayIdentifier,
        injectCommand: true,
        numberedBatch,
        legacyHeaderLabel: `标识: ${displayIdentifier}`
    };
}

/**
 * Normalize all 5 parameter dialects (+ optional fallback prose extraction)
 * into a single canonical NormalizedParam[] and JSON Schema object.
 */
function normalizeCommandParameters(cmd, options = {}) {
    const injectCommand = options.injectCommand !== undefined ? Boolean(options.injectCommand) : true;
    const routeKey = options.routeKey !== undefined ? options.routeKey : (injectCommand ? 'command' : null);
    const routeValue = options.routeValue || null;
    const fallbackExtract = options.fallbackExtractFromDescription === true;
    const preserveExplicitMaid = options.preserveExplicitMaid === true;

    const dialect = detectParameterDialect(cmd);
    const rawList = [];

    if (dialect === 'json_schema_object') {
        const reqSet = new Set(Array.isArray(cmd.parameters.required) ? cmd.parameters.required : []);
        for (const [name, prop] of Object.entries(cmd.parameters.properties || {})) {
            if (!isPlainObject(prop)) continue;
            rawList.push({
                name,
                jsonType: normalizeJsonType(prop.type),
                tsType: buildTsType(prop),
                required: reqSet.has(name) || prop.required === true,
                ...(prop.default !== undefined ? { default: prop.default } : {}),
                ...(Array.isArray(prop.enum) ? { enum: prop.enum } : {}),
                ...(typeof prop.minimum === 'number' ? { minimum: prop.minimum } : {}),
                ...(typeof prop.maximum === 'number' ? { maximum: prop.maximum } : {}),
                ...(typeof prop.pattern === 'string' ? { pattern: prop.pattern } : {}),
                description: typeof prop.description === 'string' ? prop.description.trim() : ''
            });
        }
    } else if (dialect === 'parameter_array' || dialect === 'cmd_args_object_array' || dialect === 'cmd_args_string_array') {
        const arr = dialect === 'parameter_array' ? cmd.parameters : cmd.args;
        for (const item of arr) {
            if (typeof item === 'string' && item.trim()) {
                rawList.push({
                    name: item.trim(),
                    jsonType: 'string',
                    tsType: 'string',
                    required: false,
                    description: ''
                });
                continue;
            }
            if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
            const enumArr = Array.isArray(item.enum) ? item.enum : (Array.isArray(item.options) ? item.options : undefined);
            rawList.push({
                name: item.name.trim(),
                jsonType: normalizeJsonType(item.type),
                tsType: buildTsType({ ...item, enum: enumArr }),
                required: Boolean(item.required),
                ...(item.default !== undefined ? { default: item.default } : {}),
                ...(enumArr ? { enum: enumArr } : {}),
                ...(typeof item.minimum === 'number' ? { minimum: item.minimum } : {}),
                ...(typeof item.maximum === 'number' ? { maximum: item.maximum } : {}),
                description: typeof item.description === 'string' ? item.description.trim() : ''
            });
        }
    } else if (dialect === 'flat_param_map') {
        const sourceMap = isPlainObject(cmd.parameters) ? cmd.parameters : cmd.args;
        for (const [name, prop] of Object.entries(sourceMap)) {
            if (!isPlainObject(prop)) continue;
            const enumArr = Array.isArray(prop.enum) ? prop.enum : (Array.isArray(prop.options) ? prop.options : undefined);
            rawList.push({
                name,
                jsonType: normalizeJsonType(prop.type),
                tsType: buildTsType({ ...prop, enum: enumArr }),
                required: Boolean(prop.required),
                ...(prop.default !== undefined ? { default: prop.default } : {}),
                ...(enumArr ? { enum: enumArr } : {}),
                description: typeof prop.description === 'string' ? prop.description.trim() : ''
            });
        }
    } else if (dialect === 'none' && fallbackExtract) {
        rawList.push(...extractFallbackParamsFromProse(cmd));
    }

    // Filter envelope keys and fixed route keys while protecting `command` on direct-call shell tools!
    const params = rawList.filter(p => {
        const lower = p.name.toLowerCase();
        if (lower === 'maid' && preserveExplicitMaid && dialect !== 'none') return true;
        if (SYSTEM_ENVELOPE_KEYS.has(lower)) return false;
        if (injectCommand && routeKey && lower === routeKey.toLowerCase()) {
            // If routeKey is a fixed dispatch literal for this command, omit it from business parameters
            if (routeKey === 'command' || routeValue) return false;
        }
        return true;
    });

    const properties = {};
    const required = [];
    for (const p of params) {
        const prop = { type: p.jsonType };
        if (p.description) prop.description = p.description;
        if (p.enum) prop.enum = p.enum;
        if (p.default !== undefined) prop.default = p.default;
        if (p.minimum !== undefined) prop.minimum = p.minimum;
        if (p.maximum !== undefined) prop.maximum = p.maximum;
        if (p.pattern !== undefined) prop.pattern = p.pattern;
        properties[p.name] = prop;
        if (p.required) required.push(p.name);
    }

    const jsonSchema = {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {})
    };

    return { dialect, params, jsonSchema };
}

function deriveShortDescription(cmd, maxShortDescLength = 100) {
    if (typeof cmd?.shortDescription === 'string' && cmd.shortDescription.trim()) {
        return extractCleanFirstSentence(cmd.shortDescription, maxShortDescLength);
    }
    const cleaned = stripProtocolBoilerplate(cmd?.description || '');
    if (!cleaned) return '';
    const firstLine = cleaned
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(line => line && !/^(?:参数|參數|主要参数|Parameters)\s*[:：(（]/i.test(line)) || '';
    return extractCleanFirstSentence(firstLine, maxShortDescLength);
}

function formatParamToken(p) {
    const opt = p.required ? '' : '?';
    let defStr = '';
    if (p.default !== undefined && p.default !== '' && p.default !== null && typeof p.default !== 'object') {
        defStr = typeof p.default === 'string' ? `='${p.default}'` : `=${String(p.default)}`;
    }
    return `${p.name}${opt}:${p.tsType}${defStr}`;
}

/**
 * Compile a single invocationCommand entry into its compact Inf TS signature.
 */
function compileInfCommand(pluginManifest, cmd, options = {}) {
    if (!isPlainObject(cmd)) return null;
    const route = resolveRouteContract(pluginManifest, cmd);
    if (route.routeType === 'tutorial_only') {
        return {
            identifier: route.displayIdentifier,
            route,
            parameters: [],
            dialect: detectParameterDialect(cmd),
            signatureLine: ''
        };
    }

    const fallbackExtract = options.fallbackExtractFromDescription !== false;
    const norm = normalizeCommandParameters(cmd, {
        injectCommand: route.injectCommand,
        routeKey: route.routeKey,
        routeValue: route.routeValue,
        fallbackExtractFromDescription: fallbackExtract
    });

    // Stable-partition required parameters ahead of optional parameters for idiomatic TypeScript (TS1016)
    const signatureParams = [
        ...norm.params.filter(p => p.required),
        ...norm.params.filter(p => !p.required)
    ];
    const paramListText = signatureParams.map(formatParamToken).join(', ');
    const shortDesc = deriveShortDescription(cmd, options.maxShortDescLength || 100);
    const suffix = shortDesc ? ` — ${shortDesc}` : '';
    const pluginName = String(pluginManifest?.name || 'Plugin').trim();
    const disambiguateOverload = options.disambiguateSharedRoute === true
        && route.routeValue
        && route.displayIdentifier
        && route.displayIdentifier !== route.routeValue;

    let signatureLine;
    if (route.routeType === 'direct_no_command') {
        signatureLine = `- ${pluginName}(${paramListText})${suffix}`;
    } else if (route.routeType === 'subcommand_custom_key' || disambiguateOverload) {
        signatureLine = `- [${route.routeKey}='${route.routeValue}'] ${route.displayIdentifier}(${paramListText})${suffix}`;
    } else {
        const fnName = route.routeValue || route.displayIdentifier;
        signatureLine = `- ${fnName}(${paramListText})${suffix}`;
    }

    return {
        identifier: route.displayIdentifier,
        route,
        parameters: norm.params,
        dialect: norm.dialect,
        signatureLine
    };
}

/**
 * Compile an entire plugin manifest into M0 catalog line and M1 Inf compact contract.
 */
function compileInfPlugin(pluginManifest, options = {}) {
    if (!isPlainObject(pluginManifest) || !pluginManifest.name) return null;
    if (pluginManifest.agentCallable === false) return null;

    const rawCommands = pluginManifest.capabilities?.invocationCommands;
    if (!Array.isArray(rawCommands) || rawCommands.length === 0) return null;

    const pluginName = String(pluginManifest.name).trim();
    const displayName = String(pluginManifest.displayName || pluginName).trim();
    const compiledCommands = [];
    const batchPatterns = new Set();

    if (pluginManifest.invocation?.numberedBatch) {
        batchPatterns.add(
            typeof pluginManifest.invocation.numberedBatch === 'string'
                ? pluginManifest.invocation.numberedBatch
                : 'command1..N'
        );
    }

    // Pre-count route labels so overloaded cards sharing the same runtime command (e.g. MimoDubbing submit / submitSequence / submitSovits)
    // automatically disambiguate their card identifier while deduplicating M0 catalog labels.
    const routeFrequency = new Map();
    for (const cmd of rawCommands) {
        if (!isPlainObject(cmd)) continue;
        const r = resolveRouteContract(pluginManifest, cmd);
        if (r.routeType === 'tutorial_only' || r.routeType === 'direct_no_command') continue;
        const key = `${r.routeKey}:${r.routeValue}`;
        routeFrequency.set(key, (routeFrequency.get(key) || 0) + 1);
    }

    for (const cmd of rawCommands) {
        if (!isPlainObject(cmd)) continue;
        const r = resolveRouteContract(pluginManifest, cmd);
        const sharedRoute = routeFrequency.get(`${r.routeKey}:${r.routeValue}`) > 1;
        const compiled = compileInfCommand(pluginManifest, cmd, {
            ...options,
            disambiguateSharedRoute: sharedRoute
        });
        if (!compiled) continue;
        if (compiled.route.numberedBatch) {
            batchPatterns.add(compiled.route.numberedBatch);
        }
        compiledCommands.push(compiled);
    }

    const activeCommands = compiledCommands.filter(c => c.signatureLine);
    if (activeCommands.length === 0) return null;

    const headerTitle = displayName && displayName !== pluginName
        ? `### ${pluginName} (${displayName})`
        : `### ${pluginName}`;

    const lines = [
        headerTitle,
        ...activeCommands.map(c => c.signatureLine)
    ];

    if (batchPatterns.size > 0) {
        lines.push(`> 串行批处理: 支持 ${[...batchPatterns].join(' / ')} 递增后缀按序执行，顶层公共参数自动继承。`);
    }

    if (options.includeInvariants !== false && typeof pluginManifest.infDescription === 'string' && pluginManifest.infDescription.trim()) {
        const cleanInvariant = sanitizeReactivePlaceholders(stripProtocolBoilerplate(pluginManifest.infDescription));
        if (cleanInvariant) {
            const invariantLines = cleanInvariant
                .split(/\r?\n/)
                .map(line => line.trim())
                .filter(Boolean)
                .map(line => (line.startsWith('>') ? line : `> ${line}`));
            lines.push(...invariantLines);
        }
    }

    // Build M0 single-line catalog entry
    const rawPluginSummary = typeof pluginManifest.shortDescription === 'string' && pluginManifest.shortDescription.trim()
        ? pluginManifest.shortDescription.trim()
        : (typeof pluginManifest.description === 'string' && pluginManifest.description.trim()
            ? pluginManifest.description.trim().split(/\r?\n/)[0]
            : deriveShortDescription(rawCommands[0], 72));
    const compactSummary = extractCleanFirstSentence(rawPluginSummary, 96);

    const cmdLabels = [...new Set(activeCommands.map(c =>
        c.route.routeType === 'direct_no_command'
            ? pluginName
            : (c.route.routeValue || c.identifier)
    ))];
    let cmdTag;
    if (activeCommands.length === 1 && activeCommands[0].route.routeType === 'direct_no_command') {
        const selectorParam = activeCommands[0].parameters.find(
            p => ['action', 'command', 'mode', 'op'].includes(p.name.toLowerCase()) && Array.isArray(p.enum) && p.enum.length > 0
        );
        if (selectorParam) {
            cmdTag = selectorParam.enum.length <= 5
                ? `[${selectorParam.name}: ${selectorParam.enum.join(', ')}]`
                : `[${selectorParam.name} 共${selectorParam.enum.length}项: ${selectorParam.enum.slice(0, 4).join(', ')}, ...]`;
        } else {
            cmdTag = '[直调]';
        }
    } else {
        cmdTag = cmdLabels.length <= 5
            ? `[${cmdLabels.join(', ')}]`
            : `[共${cmdLabels.length}指令: ${cmdLabels.slice(0, 4).join(', ')}, ...]`;
    }

    const labelPart = displayName && displayName !== pluginName ? `${pluginName} (${displayName})` : pluginName;
    const catalogLine = `- ${labelPart}: ${compactSummary || '工具插件'} ${cmdTag}`;

    return {
        pluginName,
        displayName,
        agentCallable: true,
        catalogLine,
        infText: lines.join('\n'),
        commands: compiledCommands
    };
}

/**
 * Compile M0 full catalog across an iterable of plugin manifests.
 */
function compileInfCatalog(plugins, options = {}) {
    if (!plugins) return '当前无可用工具目录。';
    const keyword = typeof options.keyword === 'string' ? options.keyword.trim().toLowerCase() : '';
    const originFilter = typeof options.origin === 'string' ? options.origin.trim().toLowerCase() : '';

    const localLines = [];
    const cloudLines = [];

    const sorted = [...plugins].filter(isPlainObject).sort((a, b) =>
        String(a.name || '').localeCompare(String(b.name || ''))
    );

    for (const manifest of sorted) {
        const isCloud = Boolean(manifest.isDistributed);
        if (originFilter === 'local' && isCloud) continue;
        if ((originFilter === 'cloud' || originFilter === 'distributed') && !isCloud) continue;

        const compiled = compileInfPlugin(manifest, { includeInvariants: false });
        if (!compiled) continue;

        if (keyword) {
            const haystack = [
                manifest.name,
                manifest.displayName,
                manifest.description,
                compiled.catalogLine,
                ...compiled.commands.map(c => `${c.identifier} ${c.route.routeValue || ''}`)
            ].filter(Boolean).join(' ').toLowerCase();
            if (!haystack.includes(keyword)) continue;
        }

        if (isCloud) cloudLines.push(compiled.catalogLine);
        else localLines.push(compiled.catalogLine);
    }

    if (localLines.length === 0 && cloudLines.length === 0) {
        return keyword ? `未找到匹配 "${options.keyword}" 的可调用工具。` : '当前无可用工具目录。';
    }

    const sections = [
        `# VCP 可用工具速查目录（共 ${localLines.length + cloudLines.length} 个工具）`,
        '> 按需调用 ToolQuery(targetTools:["工具名A","工具名B"], mode:"inf") 可一次获取紧凑参数签名与领域规则。'
    ];
    if (localLines.length > 0) {
        sections.push(`## 本地工具 (${localLines.length})`, localLines.join('\n'));
    }
    if (cloudLines.length > 0) {
        sections.push(`## 云端分布式工具 (${cloudLines.length})`, cloudLines.join('\n'));
    }
    return sections.join('\n\n');
}

module.exports = {
    SYSTEM_ENVELOPE_KEYS,
    SHELL_COMMAND_PARAM_PLUGINS,
    detectParameterDialect,
    normalizeCommandParameters,
    resolveRouteContract,
    stripProtocolBoilerplate,
    sanitizeReactivePlaceholders,
    compileInfCommand,
    compileInfPlugin,
    compileInfCatalog
};
