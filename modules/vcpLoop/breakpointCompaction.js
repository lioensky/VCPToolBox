'use strict';
// 工具循环断点压缩：上下文过了压缩线，就用同一个模型、同一份请求在旁边写一份存档（命中缓存）；
// 存档回来后，在下一个工具调用间隙或下一句进来时，把存档之前的消息换成存档，回复不中断。
// 和 Chat 的中途压缩（/v1/interrupt prepare_handoff → 独立模型压缩 → 接力）并存：默认关闭，交接闸门忙时让路。

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { estimateBodyTokens, isRealUserMessage, promptTokensFromUsage } = require('../contextBudget');
const { CHECKPOINT_PROMPT, FALLBACK_PROMPT, validateCheckpoint, continuationMessage } = require('./breakpointCompactionPrompt');

const { Agent } = require('undici');

// 仅供断点压缩复用，不修改全局 Dispatcher。
// 响应头等待和 SSE 读取共用 sendCheckpoint 的单次总时限，避免默认 300 秒提前截断。
const checkpointDispatcher = new Agent({
    headersTimeout: 0,
    bodyTimeout: 0,
    connect: { timeout: 15_000 },
});

// 只保留异常类型和机器错误码，不记录原始异常消息、请求正文、URL 或凭据。
function checkpointErrorTag(value) {
    return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value)
        ? value : null;
}

const CHAT_CHECKPOINT = '[系统提示:][VCHAT上下文智能压缩块]';
const CHECKPOINT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const warned = new Set();

// 跨回复接着用，以工具批次为契约点：工具结果发给 Chat 时带着批次边界 <<<[VCP_TOOL_BATCH_END:时间戳]>>>
// （modules/toolResultBatch.js，服务端生成，Chat 原样存进历史）。存档发出时记下它覆盖到哪一批，回来后按这个时间戳
// 写进 loop-compaction/carry/，连同这一批之前 Chat 历史（非 system 消息）指纹的哈希。
// 下一句进来时从后往前找历史里的批次结束标记：第一个有记录、它之前的历史也没改过的，就把它和它之前的消息换成存档，
// 之后的消息照 Chat 发来的保留。不需要会话 ID，后台重启也接得上；在契约点之后编辑、删除、重新生成都不影响它，
// 在它之前改过就往前找更早的契约点，都找不到就照 Chat 的完整历史发，到线了重新压缩。
const CARRY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const BATCH_END_PATTERN = /<<<\[VCP_TOOL_BATCH_END:([^\]\r\n]+)\]>>>/g;
// 还在路上的存档，按契约点记下，下一句进来可以接着等；只在内存里，后台重启就丢（下一句重新压缩）。
const carryJobs = new Map();
// 同一份存档可能通过批次和原生调用两种契约接续。只去重通知，不跳过拼接。
const notified = new Set();
const MAX_NOTICES = 4096;

function carryKey(anchor) {
    return createHash('sha256').update(String(anchor)).digest('hex').slice(0, 32);
}

function prefixKey(fingerprints) {
    return createHash('sha256').update(fingerprints.join('\n')).digest('hex').slice(0, 32);
}

function batchEndMarker(anchor) {
    return `<<<[VCP_TOOL_BATCH_END:${anchor}]>>>`;
}

/** 文本里的批次结束时间戳，按出现先后。 */
function batchAnchors(text) {
    return Array.from(String(text ?? '').matchAll(BATCH_END_PATTERN), match => match[1]);
}

// 原生函数调用（tool_calls）里每个调用有模型给的 id，前后端一致，存在结构化字段里，比正文里的批次标记更不容易被改掉。
// 两种契约点并存：批次时间戳原样作键；调用 id 加前缀作键，免得和时间戳混。VCP 文本协议没有调用 id，只有批次。
const CALL_ANCHOR = 'call:';

function toolCallIds(message) {
    return Array.isArray(message?.tool_calls)
        ? message.tool_calls.map(call => call?.id).filter(id => typeof id === 'string' && id) : [];
}

/** 一条消息里的契约点，按出现先后：先调用 id，再正文里的批次。 */
function messageAnchors(message) {
    return [...toolCallIds(message).map(id => CALL_ANCHOR + id), ...batchAnchors(normalizedContent(message?.content))];
}

function anchorIndex(messages, anchor) {
    if (anchor.startsWith(CALL_ANCHOR)) {
        const id = anchor.slice(CALL_ANCHOR.length);
        return messages.findLastIndex(message => toolCallIds(message).includes(id));
    }
    const marker = batchEndMarker(anchor);
    return messages.findLastIndex(message => normalizedContent(message?.content).includes(marker));
}

function carryFile(env, key) {
    return path.join(logDir(env), 'carry', key + '.json');
}

function carryKeys(env) {
    try {
        return new Set(fs.readdirSync(path.join(logDir(env), 'carry'))
            .filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)));
    } catch {
        return new Set();
    }
}

function carryRead(env, key, now) {
    try {
        const file = carryFile(env, key);
        if (fs.statSync(file).mtimeMs < now - CARRY_RETENTION_MS) return null;
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

function carryWrite(env, key, record, now) {
    const file = carryFile(env, key);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(record), 'utf8');
    fs.renameSync(file + '.tmp', file);
    for (const name of fs.readdirSync(dir)) {
        if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
        const old = path.join(dir, name);
        try {
            if (fs.statSync(old).mtimeMs < now - CARRY_RETENTION_MS) fs.unlinkSync(old);
        } catch { /* 别的请求刚删掉 */ }
    }
}


function warnConfig(key, fallback) {
    if (warned.has(key)) return;
    warned.add(key);
    console.warn('[BreakpointCompaction] 配置 ' + key + ' 无效，使用 ' + fallback + '。');
}

function integer(env, key, fallback, min, max, allowEmpty = false) {
    const raw = String(env[key] ?? '').trim();
    if (env[key] == null || (!raw && allowEmpty)) return fallback;
    const value = Number(raw);
    if (/^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= min && value <= max) return value;
    warnConfig(key, fallback);
    return fallback;
}

function overrideTokens(value) {
    return Number.isSafeInteger(value) && value >= 10000 ? value : null;
}

// Chat 设置面板随请求带来的选择（vcpchatExtensions.loopCompaction）：
// { mode: 'on' | 'off', hardLine?: 整数, waitLine?: 整数 }。无效字段回退到 config.env。
function chatOverride(source) {
    if (!source || typeof source !== 'object') return null;
    const mode = source.mode === 'on' || source.mode === 'off' ? source.mode : null;
    const hardLine = overrideTokens(source.hardLine);
    const waitLine = overrideTokens(source.waitLine);
    return mode || hardLine || waitLine ? { mode, hardLine, waitLine } : null;
}

function parsePromptFields(fields) {
    if (fields === undefined) return null;
    const [mode, ...lines] = fields.split(':');
    if (!['observe', 'request', 'on'].includes(mode)) return null;
    const override = { mode };
    for (const line of lines) {
        const match = /^(HL|WL)([0-9]+)$/.exec(line);
        if (!match) return null;
        const key = match[1] === 'HL' ? 'hardLine' : 'waitLine';
        const value = overrideTokens(Number(match[2]));
        if (value === null || override[key] !== undefined) return null;
        override[key] = value;
    }
    return override;
}

// 仅从原始请求第一条 system 消息消费独占一行的控制标记。即使无效或重复，也不把控制行发给模型。
function consumeLoopCompactionPrompt(messages) {
    const top = Array.isArray(messages) ? messages[0] : null;
    if (top?.role !== 'system') return null;
    let count = 0;
    let override = null;
    const strip = text => text.replace(
        /^[ \t]*\{\{VCP_LOOP_COMPACTION(?::([^{}\r\n\u2028\u2029]*))?\}\}[ \t]*(?:\r\n|[\r\n\u2028\u2029]|$)/gm,
        (_, fields) => {
            if (++count === 1) override = parsePromptFields(fields);
            return '';
        },
    );
    const { content } = top;
    const cleaned = typeof content === 'string' ? strip(content) : Array.isArray(content)
        ? content.map(part => {
            if (part?.type !== 'text' || typeof part.text !== 'string') return part;
            const text = strip(part.text);
            return text === part.text ? part : { ...part, text };
        }) : content;
    if (count) messages[0] = { ...top, content: cleaned };
    return count === 1 ? override : null;
}

function parseConfig(env = process.env, override = null, prompt = null) {
    let mode = String(env.LoopCompaction ?? '').trim() || 'off';
    if (!['off', 'observe', 'request', 'on'].includes(mode)) {
        mode = 'off';
        warnConfig('LoopCompaction', mode);
    }
    const chat = chatOverride(override);
    mode = prompt?.mode ?? chat?.mode ?? mode;
    // 两条线：压缩线，过了就在旁边发存档、回来后在下一个断点拼接；等待线，过了而存档还没回来才等。
    const H = prompt?.hardLine ?? chat?.hardLine ?? integer(env, 'LoopCompactionHardLine', 150000, 5000, Number.MAX_SAFE_INTEGER);
    // 实测一次读文件能涨 30k，存档要 20–25 秒，留出余量。等待线默认取 40 万和压缩线 1.5 倍里较大的，
    // 按最终压缩线计算，限制在安全整数范围内。实际等待线不低于压缩线。
    const defaultW = Math.min(Number.MAX_SAFE_INTEGER, Math.max(400000, Math.floor(H * 1.5)));
    const envW = integer(env, 'LoopCompactionWaitLine', defaultW, 10000, Number.MAX_SAFE_INTEGER);
    const W = Math.max(H, prompt?.waitLine ?? chat?.waitLine ?? envW);
    const maxPerReply = integer(env, 'LoopCompactionMaxPerReply', 3, 1, 20);
    const maxOutputTokens = integer(env, 'LoopCompactionMaxOutputTokens', 16000, 1, Number.MAX_SAFE_INTEGER);
    // 存档要写一万多 token，实测成功的中位 167 秒、最长 278 秒，300 秒总时限会把还在写的截掉。
    // 改成“多久没收到数据”判断卡住，总时限只兜底。
    const timeoutMs = integer(env, 'LoopCompactionTimeoutMs', 900000, 1, 2_147_483_647);
    const idleMs = integer(env, 'LoopCompactionIdleMs', 120000, 1, 2_147_483_647);
    const hasExplicitFirstByte = env.LoopCompactionFirstByteMs !== undefined && String(env.LoopCompactionFirstByteMs).trim() !== '';
    const firstByteMs = hasExplicitFirstByte
        ? integer(env, 'LoopCompactionFirstByteMs', idleMs, 1, 2_147_483_647)
        : null;
    const maxFailures = integer(env, 'LoopCompactionMaxFailures', 2, 1, 20);
    const config = { mode, H, W, maxPerReply, maxOutputTokens, timeoutMs, idleMs, maxFailures };
    if (firstByteMs !== null) config.firstByteMs = firstByteMs;
    if (chat) config.fromChat = { ...(chat.mode ? { mode: chat.mode } : {}), ...(chat.hardLine ? { H: chat.hardLine } : {}),
        ...(chat.waitLine ? { W: chat.waitLine } : {}) };
    if (prompt) config.fromPrompt = { mode: prompt.mode, ...(prompt.hardLine ? { H: prompt.hardLine } : {}),
        ...(prompt.waitLine ? { W: prompt.waitLine } : {}) };
    return config;
}

function decideBreakpoint({ used, k, sentCount, gateBusy, H, W = H, maxPerReply, state, holdPending = false }) {
    let { completed, pendingSince } = state;
    if (!holdPending && pendingSince !== null && k >= pendingSince + 2) {
        completed++;
        pendingSince = null;
    }

    let decision;
    const boundary = {};
    if (gateBusy === true) {
        decision = 'skipped_gate';
    } else if (completed >= maxPerReply) {
        decision = 'skipped_max';
    } else if (pendingSince !== null) {
        decision = used >= W ? 'would_wait' : 'pending';
    } else if (used === null || used < H) {
        decision = 'below';
    } else {
        decision = 'would_start';
        pendingSince = k;
        boundary.B = sentCount;
        if (used >= W) boundary.overHard = true;
    }
    return { decision, ...boundary, state: { completed, pendingSince } };
}

function normalizedContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(part => part?.type === 'text' ? part.text ?? '' : '[' + (part?.type ?? 'unknown') + ']').join('');
}

function collapseWhitespace(text) {
    return text.replace(/\s+/g, ' ').trim();
}

function fingerprint(message) {
    const parts = [normalizedContent(message?.content)];
    if (Array.isArray(message?.tool_calls)) {
        for (const call of message.tool_calls) {
            const fn = call?.function ?? call;
            const args = fn?.arguments;
            parts.push(JSON.stringify([fn?.name ?? '', typeof args === 'string' ? collapseWhitespace(args) : args ?? '']));
        }
    }
    if (message?.tool_call_id != null) parts.push(JSON.stringify(message.tool_call_id));
    return createHash('sha256').update((message?.role ?? '') + '\n' + collapseWhitespace(parts.join('\n')))
        .digest('hex').slice(0, 12);
}

function summarize(messages) {
    return {
        count: messages.length,
        roles: messages.map(message => typeof message?.role === 'string' ? message.role : null),
        fingerprints: messages.map(fingerprint),
    };
}

// 交接闸门（Chat 的中途压缩）准备好了就让路：这个断点不发存档。没有闸门时返回 null。
function gateBusyAt(context) {
    const handoff = context.handoffGate?.isReady?.();
    return typeof handoff === 'boolean' ? handoff : null;
}

function logDir(env = process.env) {
    const custom = String(env.LoopCompactionDir ?? '').trim();
    return custom ? path.resolve(custom) : path.join(__dirname, '..', '..', 'DebugLog', 'loop-compaction');
}

function localDate(date) {
    const pad = value => String(value).padStart(2, '0');
    return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
}

function writeLine(line, env) {
    const dir = logDir(env);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, localDate(new Date(line.time)) + '.jsonl'), JSON.stringify(line) + '\n', 'utf8');
}

function tokens(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && !value.trim()) return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
}

function usageFields(usage) {
    return {
        prompt: promptTokensFromUsage(usage),
        completion: tokens(usage?.completion_tokens) ?? tokens(usage?.output_tokens),
        cached: tokens(usage?.prompt_cache_hit_tokens) ?? tokens(usage?.prompt_tokens_details?.cached_tokens)
            ?? tokens(usage?.cache_read_input_tokens),
    };
}

async function readCheckpointStream(body, progress = {}) {
    const decoder = new TextDecoder();
    const text = [];
    const toolCalls = [];
    let usage = null;
    let finishReason = null;
    let buffer = '';
    let data = [];

    function consumeLine(line) {
        if (line.startsWith('data:')) {
            data.push(line.slice(5).replace(/^ /, ''));
        }
        if (line || !data.length) return false;
        const payload = data.join('\n');
        data = [];
        if (payload === '[DONE]') return true;

        const chunk = JSON.parse(payload);
        if (chunk.error) throw new Error('存档流返回上游错误');
        if (chunk.usage) usage = chunk.usage;
        for (const choice of chunk.choices ?? []) {
            const { delta, finish_reason } = choice;
            if (typeof delta?.content === 'string') {
                text.push(delta.content);
                progress.chars = (progress.chars ?? 0) + delta.content.length;
            }
            if (Array.isArray(delta?.tool_calls)) toolCalls.push(...delta.tool_calls);
            if (finish_reason) finishReason = finish_reason;
        }
        return false;
    }

    function readLines(final = false) {
        // 保留块尾的 CR，等待下一块确认它是否属于 CRLF。
        const splitAt = !final && buffer.endsWith('\r') ? buffer.length - 1 : buffer.length;
        const lines = buffer.slice(0, splitAt).split(/\r\n|\n|\r/);
        buffer = lines.pop() + buffer.slice(splitAt);
        return lines.some(consumeLine);
    }

    for await (const chunk of body ?? []) {
        progress.onData?.();
        buffer += decoder.decode(chunk, { stream: true });
        if (readLines()) return { content: text.join(''), toolCalls, usage, finishReason };
    }
    buffer += decoder.decode();
    if (!readLines(true) && !consumeLine(buffer)) consumeLine('');
    return { content: text.join(''), toolCalls, usage, finishReason };
}

function salvageUnclosedCheckpoint(content) {
    if (typeof content !== 'string') return null;
    const trimmed = content.trim();
    if (trimmed.length < 400) return null;
    const openIdx = trimmed.indexOf('<context_checkpoint>');
    const body = openIdx >= 0 ? trimmed.slice(openIdx + '<context_checkpoint>'.length).trim() : trimmed;
    if (body.includes('</context_checkpoint>')) return null;
    const hasSection1 = /^###\s*1\./m.test(body);
    const sec4Match = body.match(/^###\s*4\.[^\r\n]*\r?\n([\s\S]+)$/m);
    if (!hasSection1 || !sec4Match || sec4Match[1].trim().length < 40) return null;
    const prefix = openIdx > 0 ? trimmed.slice(0, openIdx) : '';
    return `${prefix}<context_checkpoint>\n${body}\n</context_checkpoint>`;
}

function checkpointResult(output) {
    const { content, toolCalls, finishReason } = output;
    if (toolCalls.length || finishReason === 'tool_calls') return 'tool_calls';
    if (!content.trim()) return 'empty';
    try {
        validateCheckpoint(content);
    } catch {
        return 'no_checkpoint';
    }
    const checkpoint = content.match(/<context_checkpoint>([\s\S]*?)<\/context_checkpoint>/);
    if (checkpoint?.[1].trim()) return 'success';
    const salvaged = salvageUnclosedCheckpoint(content);
    if (salvaged) {
        output.content = salvaged;
        output.salvaged = true;
        return 'success';
    }
    return 'no_checkpoint';
}

// 卡住按“多久没收到数据”判断（首字节前用 firstByteMs，首字节后用 idleMs），总时限（timeoutMs）只兜底。
// 失败时记下收到了多少字，分得清是卡住还是写得慢。
// 存档是旁路的异步请求，不跟这条回复的“停止”或打断一起取消：写完了下一句照样接着用。
async function sendCheckpoint(upstream, body, { timeoutMs, idleMs = timeoutMs, firstByteMs = idleMs }, fetchCheckpoint, now = Date.now) {
    const timeout = new AbortController();
    const signal = timeout.signal;
    const startedAt = now();
    const progress = { chars: 0, firstByteMs: null, stalled: false };
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    let idle = null;
    const armIdle = (windowMs) => {
        clearTimeout(idle);
        idle = setTimeout(() => { progress.stalled = true; timeout.abort(); }, windowMs);
    };
    progress.onData = () => {
        if (progress.firstByteMs === null) progress.firstByteMs = now() - startedAt;
        armIdle(idleMs);
    };
    armIdle(firstByteMs);
    let phase = 'await_headers';
    const fail = result => ({ result, phase, chars: progress.chars, firstByteMs: progress.firstByteMs });

    try {
        signal.throwIfAborted();
        const response = await fetchCheckpoint(upstream.apiUrl + '/v1/chat/completions', {
            method: 'POST',
            dispatcher: checkpointDispatcher,
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + upstream.apiKey,
                Accept: 'text/event-stream',
            },
            body, signal, redirect: 'manual',
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            signal.throwIfAborted();
            phase = 'http_status';
            return fail('http_' + response.status);
        }

        phase = 'read_stream';
        const output = await readCheckpointStream(response.body, progress);
        signal.throwIfAborted();
        const validatedResult = checkpointResult(output);
        return { ...output, phase: 'validate', result: validatedResult, chars: progress.chars, firstByteMs: progress.firstByteMs };
    } catch (error) {
        return {
            ...fail(!timeout.signal.aborted ? 'network' : progress.stalled ? 'stalled' : 'timeout'),
            errorName: checkpointErrorTag(error?.name),
            errorCode: checkpointErrorTag(error?.cause?.code ?? error?.code),
            causeName: checkpointErrorTag(error?.cause?.name),
        };
    } finally {
        clearTimeout(timer);
        clearTimeout(idle);
    }
}

// 哪些失败值得马上用同一份请求再试一次：卡住、超时、断网、限流、服务端错误，以及模型这次没写出存档（随机，重试常能成）。
// 其他 4xx（如 400 请求太大）原样再发还是一样，不重试。
function retryable(result) {
    return ['stalled', 'timeout', 'network', 'empty', 'no_checkpoint', 'tool_calls', 'http_429'].includes(result)
        || /^http_5\d\d$/.test(result);
}

async function writeCheckpoint(content, id, k, env, now) {
    const dir = path.join(logDir(env), 'checkpoints');
    await fs.promises.mkdir(dir, { recursive: true });
    const safeId = typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id) ? id
        : createHash('sha256').update(String(id)).digest('hex');
    await fs.promises.writeFile(path.join(dir, safeId + '-' + k + '.md'), content, 'utf8');
    for (const file of await fs.promises.readdir(dir, { withFileTypes: true })) {
        if (!file.isFile() || !/^[A-Za-z0-9_-]+-\d+\.md$/.test(file.name)) continue;
        const filePath = path.join(dir, file.name);
        try {
            const stat = await fs.promises.stat(filePath);
            if (stat.mtimeMs < now - CHECKPOINT_RETENTION_MS) await fs.promises.unlink(filePath);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
}

function leadingSystems(messages) {
    let end = 0;
    while (end < messages.length && messages[end]?.role === 'system') end++;
    return messages.slice(0, end);
}

// 拼接后不许有找不到结果的 tool_calls，也不许有找不到调用的 tool 消息。
function pairsIntact(messages) {
    const open = new Set();
    for (const message of messages) {
        if (message?.role === 'tool') {
            if (!open.delete(message.tool_call_id)) return false;
            continue;
        }
        if (open.size) return false;
        if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
            for (const call of message.tool_calls) open.add(call?.id);
        }
    }
    return open.size === 0;
}

// 每次请求由处理器插进来的伪系统块（记忆思维托盘、按深度注入的提示）：以 [系统提示:] 开头、不在 Chat 发来的历史里。
// 它们每句按最新的记忆和时间重新生成。拼接时留在存档后面、不压进存档；接续时换成这一句的那份，不带上一句的旧块。
function isRequestBlock(message, chatFingerprints) {
    if (message?.role !== 'user') return false;
    const text = collapseWhitespace(normalizedContent(message.content));
    return text.startsWith('[系统提示:]') && !text.startsWith(CHAT_CHECKPOINT) && !chatFingerprints.has(fingerprint(message));
}

function extractSessionDiaryLedger(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return '';
    const entries = new Set();
    const diaryPathPattern = /(?:dailynote[\\/]+|新日记已保存[:：]\s*|日记已(?:保存|创建|更新)[:：]?\s*)([^\s"'`<>|,*?]+?\.(?:md|txt))/gi;
    for (const msg of messages) {
        const text = normalizedContent(msg?.content);
        if (text && (text.includes('DailyNote') || text.includes('dailynote') || text.includes('日记已'))) {
            for (const match of text.matchAll(diaryPathPattern)) {
                const cleaned = match[1].replace(/\\/g, '/').replace(/^.*dailynote\//i, '').trim();
                if (cleaned && entries.size < 20) entries.add(cleaned);
            }
        }
        if (Array.isArray(msg?.tool_calls)) {
            for (const call of msg.tool_calls) {
                const fn = call?.function ?? call;
                if (!/DailyNote/i.test(String(fn?.name ?? ''))) continue;
                try {
                    const args = typeof fn?.arguments === 'string' ? JSON.parse(fn.arguments) : fn?.arguments;
                    const folder = String(args?.folder || args?.maid || '').trim();
                    const label = String(args?.fileName || args?.target || args?.Date || '').trim();
                    if ((folder || label) && entries.size < 20) {
                        entries.add([folder, label].filter(Boolean).join('/'));
                    }
                } catch (_) {}
            }
        }
    }
    if (entries.size === 0) return '';
    return '[宿主保留的本会话已落盘日记索引清单（如需全文请按需读取）]\n' +
        [...entries].map(item => `- ${item}`).join('\n');
}

function measureAnchorRetention(sourceMessages, checkpointText) {
    if (!Array.isArray(sourceMessages) || typeof checkpointText !== 'string' || !checkpointText) return null;
    const anchors = new Set();
    const recentSlice = sourceMessages.slice(-20);
    const pattern = /\b(?:[0-9a-f]{7,12}|https?:\/\/[^\s"'`<>)]{6,80}|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,5}\.(?:js|ts|py|rs|vue|json|md))\b/g;
    for (const msg of recentSlice) {
        const text = normalizedContent(msg?.content);
        if (!text) continue;
        for (const m of text.matchAll(pattern)) {
            if (anchors.size >= 24) break;
            anchors.add(m[0]);
        }
    }
    if (anchors.size === 0) return null;
    let kept = 0;
    for (const a of anchors) {
        if (checkpointText.includes(a)) kept++;
    }
    return { total: anchors.size, kept, rate: Number((kept / anchors.size).toFixed(3)) };
}

// 返回 { prefix } 或 { reason }。prefix 取代 messages[0, B)。blocks 是这一句的伪系统块指纹，留在存档之后、引用的那句之前。
function buildSplice(messages, { B, headFingerprints, content }, blocks = new Set()) {
    if (!Number.isInteger(B) || B <= 0 || messages.length < B) return { reason: 'short' };
    const before = messages.slice(0, B);
    const heads = leadingSystems(before);
    if (heads.length !== headFingerprints.length || heads.some((m, i) => fingerprint(m) !== headFingerprints[i])) {
        return { reason: 'system_changed' };
    }
    // 角色拆分后单独成条的工具批次不是用户的话
    const quote = before.slice(heads.length)
        .findLast(message => isRealUserMessage(message) && !batchAnchors(normalizedContent(message.content)).length);
    const kept = before.slice(heads.length).filter(message => blocks.has(fingerprint(message)));
    const diaryLedger = extractSessionDiaryLedger(before.slice(heads.length));
    const prefix = [...heads, continuationMessage(content, diaryLedger), ...kept, ...(quote ? [quote] : [])];
    if (!pairsIntact([...prefix, ...messages.slice(B)])) return { reason: 'unpaired' };
    return { prefix, quoteKept: Boolean(quote), diaryEntriesKept: diaryLedger ? diaryLedger.split('\n').length - 1 : 0 };
}

// 契约点在这份消息里的切点：契约点所在那条及之前都换成存档。关了角色拆分时批次嵌在消息中间，
// 从标记后面切开，后半段留在存档之后。多段内容切不开，批次之后又还有文字，就不接（免得压掉没进存档的文字）。
// 调用 id 契约点：切在这批调用的工具结果之后；紧跟着的回执（带批次标记的那条）也属于这一批，按批次切。
function cutAtAnchor(messages, anchor) {
    if (anchor.startsWith(CALL_ANCHOR)) {
        const at = anchorIndex(messages, anchor);
        if (at < 0) return { reason: 'anchor_missing' };
        const ids = toolCallIds(messages[at]);
        let end = at + 1;
        while (messages[end]?.role === 'tool' && ids.includes(messages[end].tool_call_id)) end++;
        const receipt = batchAnchors(normalizedContent(messages[end]?.content)).at(-1);
        if (receipt && anchorIndex(messages, receipt) === end) return cutAtAnchor(messages, receipt);
        return { work: [...messages], B: end };
    }
    const marker = batchEndMarker(anchor);
    const at = messages.findLastIndex(message => normalizedContent(message?.content).includes(marker));
    if (at < 0) return { reason: 'anchor_missing' };
    const work = [...messages];
    const content = work[at].content;
    if (typeof content === 'string') {
        const cut = content.lastIndexOf(marker) + marker.length;
        const rest = content.slice(cut).replace(/^[ \t]*\r?\n/, '');
        if (rest.trim()) work.splice(at, 1, { ...work[at], content: content.slice(0, cut) }, { ...work[at], content: rest });
        return { work, B: at + 1 };
    }
    const parts = Array.isArray(content) ? content : [];
    const last = parts.findLastIndex(part => String(part?.text ?? '').includes(marker));
    const textAfter = parts.slice(last + 1).some(part => part?.type === 'text' && String(part.text ?? '').trim())
        || String(parts[last]?.text ?? '').slice(String(parts[last]?.text ?? '').lastIndexOf(marker) + marker.length).trim();
    return textAfter ? { reason: 'anchor_inline' } : { work, B: at + 1 };
}

// checkpointAppendix：附在每份成功存档后面的原文（例如话题主工作的首页，见 projectHome.js），压缩后不丢。
function createLoopCompaction({ env = process.env, model = null, requestId, chat = null, prompt = null, checkpointAppendix = '',
    write = line => writeLine(line, env), now = Date.now, fetch: fetchCheckpoint = globalThis.fetch } = {}) {
    const config = parseConfig(env, chat, prompt);
    if (config.mode === 'off') return null;

    const id = requestId ?? randomUUID();
    const perRound = new Map();
    const requestsCheckpoints = config.mode === 'request' || config.mode === 'on';
    const splices = config.mode === 'on'; // 存档回来后在下一个工具断点拼接
    let state = { completed: 0, pendingSince: null };
    let attempt = null;
    let lastRound = null;
    let ragRefresh = false;
    let endDecision = null;
    let ended = false;
    let upstream;
    let lastSent;
    let pending = null;
    let failures = 0; // 这条回复里失败了几次存档：到上限前，下一个过线的断点再发一次
    let userQuote = '';
    let ready = null; // 回来了、还没拼接的存档
    let inflight = null; // 在路上的存档的切点；中途发生拼接时跟着平移
    let headAtStart = null;
    let afterSplice = false;
    // 跨回复接着用
    let incoming = null; // Chat 发来的非 system 消息指纹
    let incomingMessages = null; // 同上，消息本身：找契约点在 Chat 历史里的位置
    let pendingNotice = null;
    let carryMatch = null; // 对得上的契约点：这一句可以接着用
    let lastBatch = null; // 这条回复最近一次发给 Chat 的工具批次 { anchor, k }
    let blocks = new Set(); // 这一句的伪系统块指纹（isRequestBlock）

    function emit(type, fields) {
        try {
            write({ type, time: new Date(now()).toISOString(), requestId: id, model, ...fields });
        } catch (error) {
            console.warn('[BreakpointCompaction] 写入记录失败:', error.message);
        }
    }

    async function startCheckpoint({ k, B, sent, upstream: target, observedModel, headFingerprints, job }) {
        const startedAt = now();
        const budgetStart = performance.now();
        const body = sent.serializedBody === undefined ? sent.body : JSON.parse(sent.serializedBody);
        // Only the checkpoint may change models. Never drop media to force a text route.
        const requested = String(env.LoopCompactionModel ?? '').trim();
        const textOnly = !body.audio &&
            body.messages.every(m => !m.audio && (typeof m.content === 'string' ||
                (Array.isArray(m.content) && m.content.every(p => p?.type === 'text' && typeof p.text === 'string'))));
        const primary = textOnly && requested ? requested : body.model;
        const backup = String(env.LoopCompactionFallbackModel ?? '').trim();
        const canSwitch = Boolean(textOnly && requested && backup && primary !== backup);
        // 非纯文本保留主模型和同一份快照，只借用两段时限，不切模型或提示词。
        const limits = canSwitch || (!textOnly && requested) ? [
            integer(env, 'LoopCompactionSwitchMs', 120000, 1, 2147483647),
            integer(env, 'LoopCompactionFallbackTimeoutMs', 60000, 1, 2147483647),
        ] : null;
        const deadline = textOnly || !limits ? Infinity : budgetStart + limits[0] + limits[1];
        let checkpointModel = primary;
        const serialized = JSON.stringify({
            ...body,
            model: checkpointModel,
            messages: [...body.messages, { role: 'user', content: CHECKPOINT_PROMPT }],
            stream: true,
            max_tokens: config.maxOutputTokens,
        });

        let output = { result: 'aborted' };
        const attemptResults = [];
        const attemptChars = [];
        const attemptDetails = [];
        for (let index = 0; index < 2; index++) {
            const attemptStartedAt = now();
            const fallback = canSwitch && index === 1;
            checkpointModel = fallback ? backup : primary;
            let payload = serialized;
            if (fallback) {
                // 只用首次出站快照，避免等待期间新增的工具结果混入旧锚点。
                const retry = JSON.parse(serialized);
                retry.model = backup;
                retry.messages.at(-1).content = FALLBACK_PROMPT;
                retry.max_tokens = Math.min(retry.max_tokens, 4096);
                payload = JSON.stringify(retry);
            }
            const remaining = Math.floor(deadline - performance.now());
            if (remaining <= 0) {
                output = { result: 'timeout' };
                break;
            }
            const timeoutMs = Math.min(config.timeoutMs, limits?.[index] ?? Infinity, remaining);
            output = await sendCheckpoint(target, payload, { ...config, timeoutMs }, fetchCheckpoint, now);
            if (performance.now() >= deadline) output.result = 'timeout';
            if (fallback && output.finishReason === 'length') output.result = 'length';
            attemptResults.push(output.result);
            attemptChars.push(output.chars ?? 0);
            attemptDetails.push({
                attempt: index + 1,
                result: output.result,
                phase: output.phase,
                elapsedMs: now() - attemptStartedAt,
                timeoutMs,
                ...(limits ? { model: checkpointModel, fallback, textOnly } : {}),
                idleMs: config.idleMs,
                ...(output.errorName ? { errorName: output.errorName } : {}),
                ...(output.errorCode ? { errorCode: output.errorCode } : {}),
                ...(output.causeName ? { causeName: output.causeName } : {}),
            });
            if (output.result === 'success' || !retryable(output.result)) break;
        }
        const elapsedMs = now() - startedAt;
        const { result, usage } = output;
        const content = result === 'success' && checkpointAppendix && typeof output.content === 'string'
            ? `${output.content.trimEnd()}\n\n${checkpointAppendix}` : output.content;
        const { prompt, cached, completion } = usageFields(usage);
        const success = result === 'success';
        let saved = false;
        if (success) {
            try {
                await writeCheckpoint(content, id, k, env, now());
                saved = true;
            } catch (error) {
                console.warn('[BreakpointCompaction] 写入存档或清理过期文件失败:', error.message);
            }
            if (splices && headFingerprints && Number.isInteger(sent.loopCount)) {
                ready = { noticeId: job.noticeId, k, B: job.B, sentB: B, content, headFingerprints };
            }
            if (job) {
                job.result = { noticeId: job.noticeId, k, sentB: B, content }; // 回复结束后才回来的存档，由下一句接着用
                for (const { anchor, prefix, prefixLen } of job.contracts ?? []) {
                    try {
                        carryWrite(env, carryKey(anchor), {
                            anchor, prefix, prefixLen, k, content, noticeId: job.noticeId, time: now(), requestId: id,
                        }, now());
                    } catch (error) {
                        console.warn('[BreakpointCompaction] 写入接续记录失败:', error.message);
                    }
                }
            }
        }
        if (job) job.done = true;

        if (!success) failures++;
        const anchorAudit = success ? measureAnchorRetention(body?.messages, content) : null;
        emit('checkpoint', {
            k, B, model: observedModel, upstreamModel: checkpointModel ?? null, elapsedMs, result, attemptResults, attemptChars, attemptDetails,
            firstByteMs: output.firstByteMs ?? null, saved,
            ...(output.salvaged ? { salvaged: true } : {}),
            ...(anchorAudit ? { anchorRetention: anchorAudit } : {}),
            prompt, cached, completion,
            reasoning: tokens(usage?.completion_tokens_details?.reasoning_tokens)
                ?? tokens(usage?.output_tokens_details?.reasoning_tokens) ?? tokens(usage?.reasoning_tokens),
            cacheHitRate: cached !== null && prompt > 0 ? cached / prompt : null,
            checkpointChars: content === undefined ? null : Array.from(content).length,
            userQuoteKept: success && userQuote ? content.includes(userQuote) : null,
        });
    }

    function finishRound() {
        if (!attempt) return;
        const { bodyEstimate, usage, ...metadata } = attempt;
        const { prompt: actualPrompt, completion, cached } = usageFields(usage);
        lastRound = {
            ...metadata,
            prompt: actualPrompt ?? bodyEstimate,
            completion: completion ?? 0,
            cached,
            cacheWrite: tokens(usage?.cache_creation_input_tokens),
            source: actualPrompt === null ? 'estimate' : 'usage',
        };
        emit('round', lastRound);
        attempt = null;
    }

    function noteSent({ round, sentCount, loopCount, retry = false, body, model: sentModel = model }) {
        finishRound();
        model = sentModel;
        if (requestsCheckpoints) lastSent = { body, loopCount };
        attempt = {
            k: round, sentCount, loopCount, retry,
            ...(ragRefresh ? { ragRefresh: true } : {}),
            ...(afterSplice ? { afterSplice: true } : {}),
            bodyEstimate: estimateBodyTokens(body), usage: null,
        };
        ragRefresh = false;
        afterSplice = false;

        // 传输层可能在同一次 handler 发送内重试，包括去掉 stream_options 后重发。
        let dispatched = false;
        return (attemptModel, serializedBody) => {
            if (dispatched) noteSent({ round, sentCount, loopCount, retry: true, body, model: sentModel });
            model = typeof attemptModel === 'string' && attemptModel ? attemptModel : sentModel;
            if (requestsCheckpoints) lastSent.serializedBody = serializedBody;
            dispatched = true;
        };
    }

    // 存档覆盖到的契约点（可以有两个：批次时间戳、这批的调用 id，指同一个切点）。
    // 工具断点上是这一轮刚发给 Chat 的批次和这一轮的调用；新的一句进来时是切点之前最后一批。
    // prefix 是契约点所在回复之前（新的一句时是契约点那条之前）的历史指纹哈希，prefixLen 是它覆盖的条数，
    // 下一句用它确认前面没改过。同一条回复里的前几段由 Chat 怎么拆（角色拆分、原生调用展开）决定，不计入。
    function anchorAt(k, messages, B) {
        if (!incoming) return [];
        if (k > 0) {
            const prefix = prefixKey(incoming);
            const anchors = [];
            if (lastBatch?.k === k) anchors.push(lastBatch.anchor);
            const call = Array.isArray(messages) ? messages.findLast(message => toolCallIds(message).length) : null;
            if (call && lastBatch?.k === k) anchors.push(CALL_ANCHOR + toolCallIds(call).at(-1));
            return anchors.map(anchor => ({ anchor, prefix, prefixLen: incoming.length }));
        }
        const window = messages.slice(0, Math.min(B, messages.length));
        let batch = null;
        let call = null;
        for (let i = window.length - 1; i >= 0 && !(batch && call); i--) {
            batch ??= batchAnchors(normalizedContent(window[i]?.content)).at(-1) ?? null;
            call ??= toolCallIds(window[i]).length ? CALL_ANCHOR + toolCallIds(window[i]).at(-1) : null;
        }
        // 两个都找到时只留切得最靠后的（同一批）；更早那批的调用 id 不当契约点。
        const cuts = [batch, call].filter(Boolean).map(anchor => ({ anchor, B: cutAtAnchor(window, anchor).B ?? -1 }));
        const furthest = Math.max(-1, ...cuts.map(cut => cut.B));
        return cuts.filter(cut => cut.B === furthest && cut.B >= 0).flatMap(({ anchor }) => {
            const at = anchorIndex(incomingMessages, anchor);
            return at < 0 ? [] : [{ anchor, prefix: prefixKey(incoming.slice(0, at)), prefixLen: at }];
        });
    }

    // 主回复等存档时，按“停止”就不等了（存档本身照样写完，留给下一句）。
    function untilStopped(promise) {
        const signal = upstream?.signal;
        if (!signal) return promise;
        if (signal.aborted) return Promise.resolve();
        return Promise.race([promise, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
    }

    function launch(k, B, sent, jobB, contracts = []) {
        const job = { B: jobB, contracts, noticeId: randomUUID() };
        inflight = job;
        for (const { anchor } of contracts) carryJobs.set(anchor, job);
        pending = startCheckpoint({ k, B, sent, upstream, observedModel: model, headFingerprints: headAtStart, job })
            .catch(error => {
                failures++;
                console.warn('[BreakpointCompaction] 存档处理失败:', error.message);
            })
            .finally(() => {
                pending = null;
                if (inflight === job) inflight = null;
                for (const { anchor } of job.contracts) if (carryJobs.get(anchor) === job) carryJobs.delete(anchor);
                // 失败了不算“在路上”，也不占这条回复的次数：下一个过线的断点拿新的消息重发
                if (!job.result) state = { ...state, pendingSince: null };
            });
        job.promise = pending;
    }

    function applySplice(messages, k, used) {
        if (!ready) return null;
        let checkpoint = ready;
        ready = null;
        // 跨回复接上的存档按契约点切（这时才找，存档在路上期间消息可能变过）
        let target = messages;
        if (checkpoint.anchor) {
            const cut = cutAtAnchor(messages, checkpoint.anchor);
            if (cut.reason) {
                emit('splice_skipped', { k, checkpointK: checkpoint.k, anchor: checkpoint.anchor, count: messages.length, reason: cut.reason });
                return null;
            }
            target = cut.work;
            checkpoint = { ...checkpoint, B: cut.B };
        }
        const result = buildSplice(target, checkpoint, blocks);
        if (result.reason) {
            emit('splice_skipped', { k, checkpointK: checkpoint.k, B: checkpoint.B, count: messages.length, reason: result.reason });
            return null;
        }
        const tokensBefore = estimateBodyTokens({ messages });
        const tokensAfter = estimateBodyTokens({ messages: [...result.prefix, ...target.slice(checkpoint.B)] });
        if (tokensAfter >= tokensBefore) { // 存档比换掉的部分还长：拼了反而更大（压缩线太低时出现）
            emit('splice_skipped', { k, checkpointK: checkpoint.k, B: checkpoint.B, count: messages.length,
                reason: 'no_gain', tokensBefore, tokensAfter });
            return null;
        }
        const countBefore = messages.length;
        target.splice(0, checkpoint.B, ...result.prefix);
        if (target !== messages) messages.splice(0, messages.length, ...target);
        // 同一断点上新发起的存档按拼接前的下标记了切点，拼接后跟着平移，否则会换错消息。
        if (inflight) inflight.B -= countBefore - messages.length;
        afterSplice = true;
        const kept = messages.length - result.prefix.length;
        const summary = { round: k, replaced: countBefore - kept, kept, tokensBefore, tokensAfter };
        emit('splice', { k, checkpointK: checkpoint.k, B: checkpoint.B, sentB: checkpoint.sentB, countBefore,
            countAfter: messages.length, usedBefore: used, tokensBefore, tokensAfter, quoteKept: result.quoteKept });
        const n = checkpoint.headFingerprints.length;
        const estimate = messages => estimateBodyTokens({ messages });
        pendingNotice = {
            key: checkpoint.noticeId ?? createHash('sha256').update(checkpoint.content).digest('hex'),
            payload: {
                tokensBefore, tokensAfter, triggerTokens: config.H, waitTokens: config.W,
                tokenParts: {
                    system: estimate(result.prefix.slice(0, n)),
                    archive: estimate(result.prefix.slice(n, n + 1)),
                    retained: estimate(result.prefix.slice(n + 1)),
                    tail: tokensAfter - estimate(result.prefix),
                },
            },
        };
        return summary;
    }

    return {
        sendNoticeOnce(writeNotice) {
            if (!pendingNotice) return;
            const { key, payload } = pendingNotice;
            if (!notified.has(key)) {
                writeNotice(payload);
                notified.add(key);
                if (notified.size > MAX_NOTICES) notified.delete(notified.values().next().value);
            }
            pendingNotice = null;
        },
        bindUpstream(target) {
            if (requestsCheckpoints) upstream = target;
        },
        noteSent,
        noteUsage(usage) {
            if (attempt && usage && typeof usage === 'object') attempt.usage = usage;
        },
        finishRound,
        noteRagRefresh() {
            ragRefresh = true;
        },
        atBreakpoint({ kind, gateBusy = null, messages = null }) {
            if (kind === 'reply_end' && endDecision) return endDecision;
            finishRound();
            const { k = 0, sentCount = null } = lastRound ?? {};
            const used = lastRound ? lastRound.prompt + lastRound.completion : null;
            const { H, W, maxPerReply } = config;
            const { state: nextState, ...candidate } = decideBreakpoint({
                used, k, sentCount, gateBusy, H, W, maxPerReply, state, holdPending: pending !== null,
            });
            let decision = candidate;
            const shouldRequest = requestsCheckpoints && candidate.decision === 'would_start';
            if (shouldRequest && failures >= config.maxFailures) {
                decision = { decision: 'skipped_checkpoint_failure' };
            } else if (shouldRequest && splices && ready) {
                // 这个断点马上要拼接回来的存档，此时再发存档会把拼接前的整段又压一遍，拼完几乎没收益。
                decision = { decision: 'skipped_ready' };
            } else if (shouldRequest && (!upstream || !Array.isArray(lastSent?.body?.messages))) {
                decision = { decision: 'skipped_upstream' };
            } else {
                state = nextState;
            }
            emit('breakpoint', { kind, k, used, H, W, maxPerReply, completed: state.completed, gateBusy, ...decision });
            // 回复结束不发存档（用户可能不再说话）；下一句进来时再按线判断。
            if (shouldRequest && decision === candidate && kind !== 'reply_end') {
                headAtStart = Array.isArray(messages) ? leadingSystems(messages).map(fingerprint) : null;
                launch(k, candidate.B, lastSent, lastSent.loopCount, anchorAt(k, messages));
            }
            if (kind === 'reply_end') endDecision = decision;
            return decision;
        },
        // 新的一句进来、首轮发出之前，在处理器展开完以后调用：对得上契约点就把它和它之前的消息换成存档（原地改）。
        carryInto(messages) {
            if (!Array.isArray(messages)) return false;
            if (incoming) {
                const chat = new Set(incoming);
                blocks = new Set(messages.filter(message => isRequestBlock(message, chat)).map(fingerprint));
            }
            if (!carryMatch) return false;
            const { anchor, record, waiting, fallback } = carryMatch;
            carryMatch = null;
            const check = cutAtAnchor(messages, anchor);
            if (check.reason) {
                emit('carry_skipped', { reason: check.reason, anchor, count: messages.length });
                return false;
            }
            const headFingerprints = leadingSystems(messages).map(fingerprint);
            const countBefore = messages.length;
            const tokensBefore = estimateBodyTokens({ messages });
            const done = record ?? waiting?.result;
            if (done) {
                ready = { noticeId: done.noticeId, k: done.k ?? 0, anchor, sentB: null, content: done.content, headFingerprints };
                if (!applySplice(messages, 0, null)) return false;
                emit('carry', { anchor, countBefore, countAfter: messages.length, tokensBefore,
                    tokensAfter: estimateBodyTokens({ messages }) });
                return true;
            }
            // 存档还在路上（上一条回复先结束了）：接过来接着等，回来后在首轮或下一个断点按契约点拼上。
            // 有更早的现成记录就先拼上它，在路上那份失败了也不会发完整历史。
            let fellBack = false;
            if (fallback && !cutAtAnchor(messages, fallback.anchor).reason) {
                const old = fallback.record;
                ready = { noticeId: old.noticeId, k: old.k ?? 0, anchor: fallback.anchor, sentB: null, content: old.content, headFingerprints };
                if (applySplice(messages, 0, null)) {
                    fellBack = true;
                    emit('carry', { anchor: fallback.anchor, countBefore, countAfter: messages.length, tokensBefore,
                        tokensAfter: estimateBodyTokens({ messages }), fallbackFor: anchor });
                }
            }
            const source = waiting;
            const adopted = { anchor, source };
            inflight = adopted;
            state = { ...state, pendingSince: 0 };
            pending = source.promise.then(() => {
                const result = source.result;
                if (result) ready = { noticeId: result.noticeId, k: result.k, anchor, sentB: result.sentB, content: result.content, headFingerprints };
            }).finally(() => {
                pending = null;
                if (inflight === adopted) inflight = null;
                // 接过来的存档失败了：这一句自己重新发，不停在“等待”
                if (!source.result) { failures++; state = { ...state, pendingSince: null }; }
            });
            adopted.promise = pending;
            emit('carry', { anchor, countBefore, countAfter: messages.length, tokensBefore,
                tokensAfter: fellBack ? estimateBodyTokens({ messages }) : tokensBefore, pending: true });
            return fellBack;
        },
        // 新的一句也是断点：发首轮之前按用量判断。过压缩线就和首轮一起发存档（同一份请求加一句指令，命中缓存）；
        // 过等待线就先等存档回来、拼好再发。有现成的存档直接拼，不用等。返回 true 表示 messages 改了，调用方要重建首轮请求。
        async atRequestStart({ body, messages, upstream: target = null, onWait }) {
            if (!splices || !Array.isArray(messages) || !body) return false;
            if (target) upstream = target;
            const heads = leadingSystems(messages).map(fingerprint);
            headAtStart = heads;
            const { H, W, maxPerReply } = config;
            let used = estimateBodyTokens(body);
            let changed = false;
            if (pending && used >= W) {
                const startedAt = now();
                onWait?.();
                await untilStopped(pending);
                emit('wait', { k: 0, used, H, W, waitedMs: now() - startedAt, ready: ready !== null });
            }
            if (ready) {
                ready.headFingerprints = heads;
                if (applySplice(messages, 0, used)) return true;
            }
            if (pending) return changed;
            const { state: nextState, ...candidate } = decideBreakpoint({
                used, k: 0, sentCount: messages.length, gateBusy: false, H, W, maxPerReply, state,
            });
            let decision = candidate;
            if (candidate.decision === 'would_start' && failures >= config.maxFailures) decision = { decision: 'skipped_checkpoint_failure' };
            else if (candidate.decision === 'would_start' && !upstream) decision = { decision: 'skipped_upstream' };
            else state = nextState;
            emit('breakpoint', { kind: 'request_in', k: 0, used, H, W, maxPerReply, completed: state.completed, gateBusy: false,
                ...decision });
            if (decision !== candidate || candidate.decision !== 'would_start') return changed;
            launch(0, messages.length, { body, loopCount: messages.length }, messages.length, anchorAt(0, messages, messages.length));
            if (used >= W) {
                const startedAt = now();
                onWait?.();
                await untilStopped(pending);
                emit('wait', { k: 0, used, H, W, waitedMs: now() - startedAt, ready: ready !== null });
                if (ready && applySplice(messages, 0, used)) changed = true;
            }
            return changed;
        },
        // 处理器把一批工具结果发给 Chat 时调用：记下批次时间戳，这一轮的存档以它为契约点。
        noteBatch(content) {
            const anchor = batchAnchors(content).at(-1);
            if (anchor) lastBatch = { anchor, k: attempt?.k ?? lastRound?.k ?? 0 };
        },
        // 工具断点上，用量越过硬线且存档在路上就等它；有回来的存档就把 B 之前的消息换成存档（原地改 messages）。
        // 返回给 Chat 的拼接摘要，或 null。只在 on 模式下做事。
        async spliceAt(messages, { onWait } = {}) {
            if (!splices || !Array.isArray(messages)) return null;
            const k = lastRound?.k ?? 0;
            const used = lastRound ? lastRound.prompt + lastRound.completion : null;
            if (pending && used !== null && used >= config.W) {
                const startedAt = now();
                onWait?.();
                await untilStopped(pending);
                emit('wait', { k, used, H: config.H, W: config.W, waitedMs: now() - startedAt, ready: ready !== null });
            }
            return applySplice(messages, k, used);
        },
        noteRequestIn(messages) {
            const input = Array.isArray(messages) ? messages : [];
            const chatCheckpointAt = input.flatMap((message, index) =>
                collapseWhitespace(normalizedContent(message?.content)).startsWith(CHAT_CHECKPOINT) ? [index] : []);
            if (requestsCheckpoints) {
                const lastUser = input.findLast(isRealUserMessage);
                const content = collapseWhitespace(normalizedContent(lastUser?.content));
                userQuote = Array.from(content).slice(0, 200).join('');
            }
            emit('request_in', { ...summarize(input), chatCheckpointAt, mode: config.mode, H: config.H,
                ...(config.fromChat ? { fromChat: config.fromChat } : {}),
                ...(config.fromPrompt ? { fromPrompt: config.fromPrompt } : {}) });
            if (!splices) return;
            const others = input.filter(message => message?.role !== 'system');
            incoming = others.map(fingerprint);
            incomingMessages = others;
            // 从后往前找契约点（批次结束标记、原生调用 id）：第一个有记录（或存档还在路上）、它之前的历史也没改过的就是。
            // 往前看到底：一条回复可有几十轮工具，几条回复都没过压缩线时，最近的记录可能在上百个契约点之前。
            // 先列出记录目录，没有记录的契约点不读文件。
            const stored = carryKeys(env);
            for (let i = others.length - 1; i >= 0; i--) {
                const anchors = messageAnchors(others[i]);
                for (let j = anchors.length - 1; j >= 0; j--) {
                    const anchor = anchors[j];
                    const key = carryKey(anchor);
                    if (!stored.has(key) && !carryJobs.has(anchor)) continue;
                    const record = carryRead(env, key, now());
                    const waiting = record ? null : carryJobs.get(anchor);
                    if (!record && !waiting) continue;
                    let reason = null;
                    if (chatCheckpointAt.length) reason = 'chat_checkpoint';
                    else {
                        const contract = record ?? waiting.contracts.find(entry => entry.anchor === anchor);
                        const length = Number.isInteger(contract?.prefixLen) ? contract.prefixLen : i;
                        if (length > i || contract?.prefix !== prefixKey(incoming.slice(0, length))) reason = 'history_changed';
                    }
                    if (reason) {
                        emit('carry_skipped', { reason, anchor, count: incoming.length });
                        if (reason === 'chat_checkpoint') return;
                        continue;
                    }
                    if (carryMatch) {
                        // 已有一个还在路上的存档：这里只找更早的现成记录当退路
                        if (record) { carryMatch.fallback = { anchor, record }; return; }
                        continue;
                    }
                    carryMatch = { anchor, record, waiting };
                    // 最新的存档还在路上时，接着往前找一条现成记录先拼上：
                    // 只等在路上的那份，它失败了就只能按完整历史发，长话题会超出模型窗口。
                    if (record) return;
                }
            }
        },
        noteRoundAppended(messages) {
            const k = lastRound?.k ?? attempt?.k;
            if (!k || !messages.length) return;
            const added = summarize(messages);
            const summary = perRound.get(k);
            if (summary) {
                summary.count += added.count;
                summary.roles.push(...added.roles);
                summary.fingerprints.push(...added.fingerprints);
            } else {
                perRound.set(k, { k, ...added });
            }
        },
        noteReplyEnd() {
            if (ended) return;
            ended = true;
            finishRound();
            // 没有正常结束（中止、出错、轮数上限）就不存新记录：下一句的历史对应不到任何记录，照 Chat 的完整历史发。
            emit('reply_out', { rounds: lastRound?.k ?? 0, perRound: [...perRound.values()],
                ...(ready ? { unusedCheckpointK: ready.k } : {}) }); // 回复结束时回来的存档只记日志
        },
    };
}

module.exports = { createLoopCompaction, consumeLoopCompactionPrompt, parseConfig, decideBreakpoint, fingerprint,
    gateBusyAt, logDir, localDate, buildSplice, pairsIntact, carryKey };
