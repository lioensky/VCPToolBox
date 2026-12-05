'use strict';
// 工具循环断点压缩：上下文过了压缩线，就用同一个模型、同一份请求在旁边写一份存档（命中缓存）；
// 存档回来后，在下一个工具调用间隙或下一句进来时，把存档之前的消息换成存档，回复不中断。
// 和 Chat 的中途压缩（/v1/interrupt prepare_handoff → 独立模型压缩 → 接力）并存：默认关闭，交接闸门忙时让路。

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { estimateBodyTokens, isRealUserMessage, promptTokensFromUsage } = require('../contextBudget');
const { CHECKPOINT_PROMPT, validateCheckpoint, continuationMessage } = require('./breakpointCompactionPrompt');

const CHAT_CHECKPOINT = '[系统提示:][VCHAT上下文智能压缩块]';
const CHECKPOINT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const warned = new Set();

// 跨回复接着用：压缩过的回复正常结束时，把最后实际发出的上下文和这条回复的结尾写进 loop-compaction/carry/，
// 文件名是这一句 Chat 发来的历史（非 system 消息）指纹的哈希。下一句进来时去掉最后两条（上一条回复和新的一句）算同样的哈希，
// 找到记录、上一条回复的结尾也对得上，就用记下的那份代替 Chat 的完整历史。
// 按内容找：不需要话题 ID，后台重启也接得上，Chat 不用改；历史被编辑、删除、换分支时哈希变了，
// 找不到记录，就照 Chat 的完整历史发，到线了重新压缩。重新生成时去掉最后两条正好是上上句的历史，接上那条记录。
const CARRY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CARRY_REPLY_TAIL_CHARS = 200;
// 回复结束时还在路上的存档，按记录键记下，下一句进来可以接着等；只在内存里，后台重启就丢（下一句重新压缩）。
const carryJobs = new Map();

function carryKey(fingerprints) {
    return createHash('sha256').update(fingerprints.join('\n')).digest('hex').slice(0, 32);
}

function carryFile(env, key) {
    return path.join(logDir(env), 'carry', key + '.json');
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

function carryRemove(env, key) {
    try {
        fs.unlinkSync(carryFile(env, key));
    } catch { /* 已经没有了 */ }
}

// 回复结尾：Chat 把整条多轮回复存成一条消息，最后一轮的文字在它末尾附近；只比结尾一段，用来认出回复被改过。
function replyTail(text) {
    return Array.from(collapseWhitespace(typeof text === 'string' ? text : '')).slice(-CARRY_REPLY_TAIL_CHARS).join('');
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

// Chat 设置面板随请求带来的选择（vcpchatExtensions.loopCompaction）：
// { mode: 'on' | 'off', hardLine?: 整数, waitLine?: 整数 }。不认的值整体忽略，照 config.env 走。
function chatOverride(source) {
    if (!source || typeof source !== 'object') return null;
    const mode = source.mode === 'on' || source.mode === 'off' ? source.mode : null;
    const tokens = value => (Number.isSafeInteger(value) && value >= 10000 ? value : null);
    const hardLine = tokens(source.hardLine);
    const waitLine = tokens(source.waitLine);
    return mode || hardLine || waitLine ? { mode, hardLine, waitLine } : null;
}

function parseConfig(env = process.env, override = null) {
    let mode = String(env.LoopCompaction ?? '').trim() || 'off';
    if (!['off', 'observe', 'request', 'on'].includes(mode)) {
        mode = 'off';
        warnConfig('LoopCompaction', mode);
    }
    const chat = chatOverride(override);
    if (chat?.mode) mode = chat.mode;
    // 两条线：压缩线，过了就在旁边发存档、回来后在下一个断点拼接；等待线，过了而存档还没回来才等。
    const H = chat?.hardLine ?? integer(env, 'LoopCompactionHardLine', 150000, 5000, Number.MAX_SAFE_INTEGER);
    // 存档没准备好就不插入，过了压缩线照常发；只有超过等待线才等存档回来。默认取 40 万和压缩线 1.5 倍里较大的：
    // 实测一次读文件能涨 30k，存档要 20–25 秒，留出余量。请求里带了等待线时用请求的，且不低于压缩线。
    const envW = integer(env, 'LoopCompactionWaitLine', Math.max(400000, Math.floor(H * 1.5)), 10000, Number.MAX_SAFE_INTEGER);
    const W = Math.max(H, chat?.waitLine ?? envW);
    const maxPerReply = integer(env, 'LoopCompactionMaxPerReply', 3, 1, 20);
    const maxOutputTokens = integer(env, 'LoopCompactionMaxOutputTokens', 16000, 1, Number.MAX_SAFE_INTEGER);
    const timeoutMs = integer(env, 'LoopCompactionTimeoutMs', 300000, 1, 2_147_483_647);
    const config = { mode, H, W, maxPerReply, maxOutputTokens, timeoutMs };
    if (chat) config.fromChat = { ...(chat.mode ? { mode: chat.mode } : {}), ...(chat.hardLine ? { H: chat.hardLine } : {}),
        ...(chat.waitLine ? { W: chat.waitLine } : {}) };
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

async function readCheckpointStream(body) {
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
            if (typeof delta?.content === 'string') text.push(delta.content);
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
        buffer += decoder.decode(chunk, { stream: true });
        if (readLines()) return { content: text.join(''), toolCalls, usage, finishReason };
    }
    buffer += decoder.decode();
    if (!readLines(true) && !consumeLine(buffer)) consumeLine('');
    return { content: text.join(''), toolCalls, usage, finishReason };
}

function checkpointResult({ content, toolCalls, finishReason }) {
    if (toolCalls.length || finishReason === 'tool_calls') return 'tool_calls';
    if (!content.trim()) return 'empty';
    try {
        validateCheckpoint(content);
    } catch {
        return 'no_checkpoint';
    }
    const checkpoint = content.match(/<context_checkpoint>([\s\S]*?)<\/context_checkpoint>/);
    return checkpoint?.[1].trim() ? 'success' : 'no_checkpoint';
}

async function sendCheckpoint(upstream, body, timeoutMs, fetchCheckpoint) {
    const timeout = new AbortController();
    const signals = upstream.signal ? [upstream.signal, timeout.signal] : [timeout.signal];
    const signal = AbortSignal.any(signals);
    const timer = setTimeout(() => timeout.abort(), timeoutMs);

    try {
        signal.throwIfAborted();
        const response = await fetchCheckpoint(upstream.apiUrl + '/v1/chat/completions', {
            method: 'POST',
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
            return { result: 'http_' + response.status };
        }

        const output = await readCheckpointStream(response.body);
        signal.throwIfAborted();
        return { ...output, result: checkpointResult(output) };
    } catch {
        return { result: upstream.signal?.aborted ? 'aborted' : timeout.signal.aborted ? 'timeout' : 'network' };
    } finally {
        clearTimeout(timer);
    }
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

// 返回 { prefix } 或 { reason }。prefix 取代 messages[0, B)。blocks 是这一句的伪系统块指纹，留在存档之后、引用的那句之前。
function buildSplice(messages, { B, headFingerprints, content }, blocks = new Set()) {
    if (!Number.isInteger(B) || B <= 0 || messages.length < B) return { reason: 'short' };
    const before = messages.slice(0, B);
    const heads = leadingSystems(before);
    if (heads.length !== headFingerprints.length || heads.some((m, i) => fingerprint(m) !== headFingerprints[i])) {
        return { reason: 'system_changed' };
    }
    const quote = before.slice(heads.length).findLast(isRealUserMessage);
    const kept = before.slice(heads.length).filter(message => blocks.has(fingerprint(message)));
    const prefix = [...heads, continuationMessage(content), ...kept, ...(quote ? [quote] : [])];
    if (!pairsIntact([...prefix, ...messages.slice(B)])) return { reason: 'unpaired' };
    return { prefix, quoteKept: Boolean(quote) };
}

function createLoopCompaction({ env = process.env, model = null, requestId, chat = null,
    write = line => writeLine(line, env), now = Date.now, fetch: fetchCheckpoint = globalThis.fetch } = {}) {
    const config = parseConfig(env, chat);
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
    let checkpointFailed = false;
    let userQuote = '';
    let ready = null; // 回来了、还没拼接的存档
    let inflight = null; // 在路上的存档的切点；中途发生拼接时跟着平移
    let headAtStart = null;
    let afterSplice = false;
    // 跨回复接着用
    let incoming = null; // Chat 发来的非 system 消息指纹
    let carryMatch = null; // 记录对得上：这一句可以接着用
    let carriedKey = null; // 接上的那条记录的键，存新记录时用来清掉更早的
    let carried = false;
    let carryUsed = null;
    let blocks = new Set(); // 这一句的伪系统块指纹（isRequestBlock）
    let spliceCount = 0;
    let finalNoted = false;

    function emit(type, fields) {
        try {
            write({ type, time: new Date(now()).toISOString(), requestId: id, model, ...fields });
        } catch (error) {
            console.warn('[BreakpointCompaction] 写入记录失败:', error.message);
        }
    }

    async function startCheckpoint({ k, B, sent, upstream: target, observedModel, headFingerprints, job }) {
        const startedAt = now();
        const body = sent.serializedBody === undefined ? sent.body : JSON.parse(sent.serializedBody);
        const serialized = JSON.stringify({
            ...body,
            messages: [...body.messages, { role: 'user', content: CHECKPOINT_PROMPT }],
            stream: true,
            max_tokens: config.maxOutputTokens,
        });

        let output = { result: 'aborted' };
        const attemptResults = [];
        for (let index = 0; index < 2 && !target.signal?.aborted; index++) {
            output = await sendCheckpoint(target, serialized, config.timeoutMs, fetchCheckpoint);
            attemptResults.push(output.result);
            if (output.result === 'success' || output.result === 'aborted') break;
        }
        const elapsedMs = now() - startedAt;
        const { result, content, usage } = output;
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
                ready = { k, B: job.B, sentB: B, content, headFingerprints };
            }
            if (job) {
                job.result = { k, sentB: B, content }; // 回复结束后才回来的存档，由下一句接着用
                for (const listener of job.listeners ?? []) {
                    try {
                        listener(job.result);
                    } catch (error) {
                        console.warn('[BreakpointCompaction] 补写接续记录失败:', error.message);
                    }
                }
            }
        }
        if (job) job.done = true;

        if (!success) checkpointFailed = true;
        emit('checkpoint', {
            k, B, model: observedModel, upstreamModel: body.model ?? null, elapsedMs, result, attemptResults, saved,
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

    function launch(k, B, sent, jobB) {
        const job = { B: jobB };
        inflight = job;
        pending = startCheckpoint({ k, B, sent, upstream, observedModel: model, headFingerprints: headAtStart, job })
            .catch(error => {
                checkpointFailed = true;
                console.warn('[BreakpointCompaction] 存档处理失败:', error.message);
            })
            .finally(() => { pending = null; if (inflight === job) inflight = null; });
        job.promise = pending;
    }

    function applySplice(messages, k, used) {
        if (!ready) return null;
        const checkpoint = ready;
        ready = null;
        const result = buildSplice(messages, checkpoint, blocks);
        if (result.reason) {
            emit('splice_skipped', { k, checkpointK: checkpoint.k, B: checkpoint.B, count: messages.length, reason: result.reason });
            return null;
        }
        const tokensBefore = estimateBodyTokens({ messages });
        const tokensAfter = estimateBodyTokens({ messages: [...result.prefix, ...messages.slice(checkpoint.B)] });
        if (tokensAfter >= tokensBefore) { // 存档比换掉的部分还长：拼了反而更大（压缩线太低时出现）
            emit('splice_skipped', { k, checkpointK: checkpoint.k, B: checkpoint.B, count: messages.length,
                reason: 'no_gain', tokensBefore, tokensAfter });
            return null;
        }
        const countBefore = messages.length;
        messages.splice(0, checkpoint.B, ...result.prefix);
        // 同一断点上新发起的存档按拼接前的下标记了切点，拼接后跟着平移，否则会换错消息。
        if (inflight) inflight.B -= checkpoint.B - result.prefix.length;
        afterSplice = true;
        spliceCount++;
        const summary = { round: k, replaced: checkpoint.B, kept: messages.length - result.prefix.length, tokensBefore, tokensAfter };
        emit('splice', { k, checkpointK: checkpoint.k, B: checkpoint.B, sentB: checkpoint.sentB, countBefore,
            countAfter: messages.length, usedBefore: used, tokensBefore, tokensAfter, quoteKept: result.quoteKept });
        return summary;
    }

    return {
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
            if (shouldRequest && checkpointFailed) {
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
                launch(k, candidate.B, lastSent, lastSent.loopCount);
            }
            if (kind === 'reply_end') endDecision = decision;
            return decision;
        },
        // 新的一句进来、首轮发出之前，在处理器展开完以后调用：对得上就把 Chat 的完整历史换成上次记下的那份（原地改）。
        carryInto(messages) {
            if (!Array.isArray(messages)) return false;
            if (incoming) {
                const chat = new Set(incoming);
                blocks = new Set(messages.filter(message => isRequestBlock(message, chat)).map(fingerprint));
            }
            if (!carryMatch) return false;
            const record = carryMatch;
            carryMatch = null;
            const last = messages.at(-1);
            if (last?.role !== 'user') {
                emit('carry_skipped', { reason: 'last_not_user', count: messages.length });
                return false;
            }
            const heads = leadingSystems(messages);
            // 记录里上一句的伪系统块去掉，这一句的按它到末尾隔着几条消息放回去（托盘按深度插，同样的位置）。
            const oldBlocks = new Set(record.blocks ?? []);
            const removedAt = [];
            const base = [...heads];
            record.messages.forEach((message, index) => {
                if (index < record.heads) return;
                if (oldBlocks.has(fingerprint(message))) removedAt.push(index);
                else base.push(message);
            });
            base.push(last);
            const inserts = [];
            messages.forEach((message, index) => {
                if (!blocks.has(fingerprint(message))) return;
                const after = messages.slice(index + 1).filter(other => !blocks.has(fingerprint(other))).length;
                let at = Math.max(heads.length, base.length - after);
                while (at > heads.length && base[at]?.role === 'tool') at--;
                inserts.push({ at, message });
            });
            const next = [];
            base.forEach((message, index) => {
                for (const insert of inserts) if (insert.at === index) next.push(insert.message);
                next.push(message);
            });
            // 记录里的切点 B 换算到 next 里：前面去掉的旧块减掉，插在切点及之前的新块加上（新块随前段一起留在存档后面）。
            const mapIndex = B => {
                const at = B - record.heads + heads.length - removedAt.filter(index => index < B).length;
                return at + inserts.filter(insert => insert.at <= at).length;
            };
            if (!pairsIntact(next)) {
                emit('carry_skipped', { reason: 'unpaired', count: messages.length });
                return false;
            }
            const countBefore = messages.length;
            const tokensBefore = estimateBodyTokens({ messages });
            messages.splice(0, messages.length, ...next);
            carried = true;
            carriedKey = record.key;
            const added = estimateBodyTokens({ messages: [last, ...inserts.map(insert => insert.message)] })
                - (removedAt.length ? estimateBodyTokens({ messages: removedAt.map(index => record.messages[index]) }) : 0);
            carryUsed = record.used === null ? null : record.used + added;
            const headFingerprints = heads.map(fingerprint);
            // 上一条回复结束时还在路上的存档：回来了就已补写进记录（record.ready）；还没回来就接过来接着等。
            const waiting = carryJobs.get(record.key);
            const done = record.ready ?? (waiting?.job.result ? { ...waiting.job.result, B: waiting.B } : null);
            if (done) {
                ready = { k: done.k, B: mapIndex(done.B), sentB: done.sentB, content: done.content, headFingerprints };
            } else if (waiting?.job.promise) {
                const source = waiting.job;
                const adopted = { B: mapIndex(waiting.B), source };
                inflight = adopted;
                state = { ...state, pendingSince: 0 };
                pending = source.promise.then(() => {
                    const result = source.result;
                    if (result) ready = { k: result.k, B: adopted.B, sentB: result.sentB, content: result.content, headFingerprints };
                }).finally(() => { pending = null; if (inflight === adopted) inflight = null; });
                adopted.promise = pending;
            }
            emit('carry', { countBefore, countAfter: messages.length, tokensBefore, tokensAfter: estimateBodyTokens({ messages }),
                used: carryUsed, ready: ready !== null, pending: pending !== null });
            return true;
        },
        // 新的一句也是断点：发首轮之前按用量判断。过压缩线就和首轮一起发存档（同一份请求加一句指令，命中缓存）；
        // 过等待线就先等存档回来、拼好再发。有现成的存档直接拼，不用等。返回 true 表示 messages 改了，调用方要重建首轮请求。
        async atRequestStart({ body, messages, upstream: target = null }) {
            if (!splices || !Array.isArray(messages) || !body) return false;
            if (target) upstream = target;
            const heads = leadingSystems(messages).map(fingerprint);
            headAtStart = heads;
            const { H, W, maxPerReply } = config;
            let used = carried && carryUsed !== null ? carryUsed : estimateBodyTokens(body);
            let changed = false;
            if (pending && used >= W) {
                const startedAt = now();
                await pending;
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
            if (candidate.decision === 'would_start' && checkpointFailed) decision = { decision: 'skipped_checkpoint_failure' };
            else if (candidate.decision === 'would_start' && !upstream) decision = { decision: 'skipped_upstream' };
            else state = nextState;
            emit('breakpoint', { kind: 'request_in', k: 0, used, H, W, maxPerReply, completed: state.completed, gateBusy: false,
                carried, ...decision });
            if (decision !== candidate || candidate.decision !== 'would_start') return changed;
            launch(0, messages.length, { body, loopCount: messages.length }, messages.length);
            if (used >= W) {
                const startedAt = now();
                await pending;
                emit('wait', { k: 0, used, H, W, waitedMs: now() - startedAt, ready: ready !== null });
                if (ready && applySplice(messages, 0, used)) changed = true;
            }
            return changed;
        },
        // 回复正常结束（最后一轮没有工具调用）时调用：压缩过的链记下来给下一句接着用。
        noteFinal(messages, content) {
            if (!splices || !Array.isArray(messages) || !incoming) return;
            finalNoted = true;
            finishRound();
            // 接续过、拼接过，或者有存档已回来 / 还在路上（回复可能比存档先结束，不记的话存档白发）才记。
            if (!carried && spliceCount === 0 && !ready && !inflight?.promise) return;
            const text = typeof content === 'string' ? content.replace(/^\n/, '') : '';
            // 处理器在判断有没有工具调用之前就把这轮的助手消息追加了，这里不再重复。
            const tail = messages.at(-1);
            const final = tail?.role === 'assistant' && !tail.tool_calls ? messages.slice(0, -1) : messages;
            const key = carryKey(incoming);
            const used = lastRound ? lastRound.prompt + lastRound.completion : null;
            const record = {
                time: now(), requestId: id, count: incoming.length,
                messages: [...final, { role: 'assistant', content: text }],
                heads: leadingSystems(messages).length,
                used,
                ready: ready ? { k: ready.k, B: ready.B, sentB: ready.sentB, content: ready.content } : null,
                replyTail: replyTail(text),
                blocks: [...blocks],
                parent: carriedKey,
            };
            try {
                carryWrite(env, key, record, now());
            } catch (error) {
                console.warn('[BreakpointCompaction] 写入接续记录失败:', error.message);
                return;
            }
            // 每条链留最新两份（这一句和上一句的，重新生成用得上），更早的删掉。
            const parent = carriedKey ? carryRead(env, carriedKey, now()) : null;
            if (parent?.parent && parent.parent !== key) carryRemove(env, parent.parent);
            const waiting = !ready && inflight?.promise ? inflight : null;
            if (waiting) {
                // 存档还在路上：回来后补写进这份记录；下一句来得早，就从 carryJobs 接过去接着等。
                const source = waiting.source ?? waiting;
                const B = waiting.B;
                carryJobs.set(key, { job: source, B });
                (source.listeners ??= []).push(result => {
                    const current = carryRead(env, key, now());
                    if (current && !current.ready) {
                        carryWrite(env, key, { ...current, ready: { k: result.k, B, sentB: result.sentB, content: result.content } }, now());
                    }
                });
                source.promise.finally(() => {
                    if (carryJobs.get(key)?.job === source) carryJobs.delete(key);
                });
            }
            emit('carry_saved', { key, count: final.length + 1, used, ready: ready !== null, pending: Boolean(waiting) });
        },
        // 工具断点上，用量越过硬线且存档在路上就等它；有回来的存档就把 B 之前的消息换成存档（原地改 messages）。
        // 返回给 Chat 的拼接摘要，或 null。只在 on 模式下做事。
        async spliceAt(messages) {
            if (!splices || !Array.isArray(messages)) return null;
            const k = lastRound?.k ?? 0;
            const used = lastRound ? lastRound.prompt + lastRound.completion : null;
            if (pending && used !== null && used >= config.W) {
                const startedAt = now();
                await pending;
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
            emit('request_in', { ...summarize(input), chatCheckpointAt,
                mode: config.mode, H: config.H, ...(config.fromChat ? { fromChat: config.fromChat } : {}) });
            if (!splices) return;
            const others = input.filter(message => message?.role !== 'system');
            incoming = others.map(fingerprint);
            // 只有“上一条回复 + 新的一句”结尾的请求才可能接上；去掉这两条，剩下的就是记录生成时 Chat 发来的历史。
            if (others.length < 2 || others.at(-2)?.role !== 'assistant' || others.at(-1)?.role !== 'user') return;
            const key = carryKey(incoming.slice(0, -2));
            const record = carryRead(env, key, now());
            if (!record) return;
            let reason = null;
            if (chatCheckpointAt.length) reason = 'chat_checkpoint';
            else if (record.replyTail
                && !collapseWhitespace(normalizedContent(others.at(-2).content)).includes(record.replyTail)) reason = 'reply_changed';
            if (reason) {
                emit('carry_skipped', { reason, key, recorded: record.count, count: incoming.length });
                return;
            }
            carryMatch = { ...record, key };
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

module.exports = { createLoopCompaction, parseConfig, decideBreakpoint, fingerprint, gateBusyAt, logDir, localDate,
    buildSplice, pairsIntact, carryKey };
