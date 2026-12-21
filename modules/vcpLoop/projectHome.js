'use strict';
// 长任务的工程首页：话题有主工作时，VCPChat 把它的首页和未完成待办随请求带来（vcpchatExtensions.projectHome，
// 由 ProjectForge 的 UpdateHome 写入）。这里只用请求里带来的内容，不读任何本机文件，后端和 VCPChat 可以不在同一台机器上。
//   方向卡：每次发给模型前，在出站副本最后一条用户消息末尾附一张约 1 千字的方向卡（目标、已定要求、已否定、当前工作、未完成项）。
//     原消息和历史不动，只影响这一次发出的内容。
//   存档附页：断点压缩的存档写好后，原样附上首页各节和未完成待办，压缩后不会丢掉原定的目标和欠着的事。
// 开关 ProjectHomeCard / ProjectHomeCheckpoint（true/false，默认 true）；请求里没有首页时两者都不生效。

const CARD_CHARS = 1200;
const CHECKPOINT_CHARS = 6000;
const MAX_HOME_CHARS = 20000;
const MAX_TODOS = 200;
const CARD_HEAD = '[系统附加：工程首页方向卡，不是用户的话]';
const CHECKPOINT_HEAD = '### 工程首页（后端原样附上，以它为准）';

function enabled(env, key) {
    const value = String(env[key] ?? 'true').trim().toLowerCase();
    return !['false', 'off', '0', 'no'].includes(value);
}

/** 只接受形状正确的首页；字段缺失或超长时截断或丢弃，不影响请求。 */
function normalizeHome(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const content = typeof raw.content === 'string' ? raw.content.slice(0, MAX_HOME_CHARS) : '';
    if (!content.trim()) return null;
    const text = value => (typeof value === 'string' ? value : value == null ? '' : String(value)).slice(0, 300);
    const todos = (Array.isArray(raw.todos) ? raw.todos : []).slice(0, MAX_TODOS)
        .filter(todo => todo && typeof todo === 'object' && text(todo.title).trim())
        .map(todo => ({ seq: text(todo.seq), title: text(todo.title), status: text(todo.status), note: text(todo.note) }));
    return { projectId: text(raw.projectId), name: text(raw.name), content, todos };
}

/** 按二级标题切节（三级标题留在节里），返回 [{ title, body }]。 */
function sections(doc) {
    const out = [];
    let current = null;
    for (const line of String(doc || '').split(/\r?\n/)) {
        const heading = /^##\s+(.+?)\s*$/.exec(line);
        if (heading) {
            current = { title: heading[1], body: [] };
            out.push(current);
        } else if (current) current.body.push(line);
    }
    return out.map(section => ({ title: section.title, body: section.body.join('\n').trim() }));
}

function pick(doc, pattern) {
    return sections(doc).filter(section => pattern.test(section.title));
}

function todoLine(todo) {
    const note = todo.note ? `（${todo.note.replace(/\s+/g, ' ').slice(0, 80)}）` : '';
    return `${todo.seq}. [${todo.status}] ${todo.title}${note}`;
}

function clip(text, limit) {
    const chars = Array.from(text);
    return chars.length <= limit ? text : chars.slice(0, limit).join('') + '…（全文见首页）';
}

function projectLabel(home) {
    return `${home.projectId}${home.name ? `「${home.name}」` : ''}`;
}

/** 方向卡：每节限长，已否定和未完成项排在前面，免得被长目标挤掉。 */
function directionCard(home) {
    if (!home) return '';
    const flat = (text, limit) => clip(String(text || '').replace(/\n{2,}/g, '\n').trim(), limit);
    const body = pattern => pick(home.content, pattern).map(section => section.body).filter(Boolean).join('\n');
    const goal = body(/目标/);
    const decided = body(/已定要求|要求/);
    const current = body(/当前工作|当前阶段|当前/);
    const pending = pick(home.content, /尚未处理|待办|暂缓/).map(section => `【${section.title}】${section.body}`).join('\n');
    const asked = body(/待用户回应|待回应/);
    const rejected = body(/否定/);
    const parts = [
        `${CARD_HEAD} 本话题的主工作 ${projectLabel(home)}（ProjectForge GetProject 可看全文，UpdateHome 可改）`,
        goal && `目标：${flat(goal, 150)}`,
        decided && `已定要求（用户明确改口前一直有效）：${flat(decided, 220)}`,
        rejected && `已否定（不要再用）：${flat(rejected, 150)}`,
        current && `当前工作：${flat(current, 180)}`,
        pending && flat(pending, 200),
        home.todos.length ? `未完成 todo：\n${flat(home.todos.map(todoLine).join('\n'), 260)}` : '',
        asked && `还在等用户回应（这轮仍没答就接着问）：${flat(asked, 150)}`,
        '用户新的话：先想清楚它改了什么、没改什么，没提到的仍然有效；放弃、暂缓、缩小范围都要明说。',
    ].filter(Boolean);
    return clip(parts.join('\n'), CARD_CHARS);
}

/** 存档附页：首页各节原样附上，加未完成待办。 */
function checkpointBlock(home) {
    if (!home) return '';
    const kept = pick(home.content, /目标|要求|当前|路线|阶段|尚未|待办|暂缓|回应|否定/)
        .map(section => `#### ${section.title}\n${section.body}`).join('\n\n');
    const parts = [
        CHECKPOINT_HEAD,
        `本话题的主工作 ${projectLabel(home)}（ProjectForge GetProject 可看全文，有实质变化时 UpdateHome 更新）`,
        kept,
        home.todos.length ? `#### 未完成 todo\n${home.todos.map(todoLine).join('\n')}` : '',
    ].filter(Boolean);
    return clip(parts.join('\n\n'), CHECKPOINT_CHARS);
}

function appendToLastUser(messages, card) {
    const index = messages.findLastIndex(message => message?.role === 'user');
    if (index < 0) return null;
    const message = messages[index];
    const tail = `\n\n${card}`;
    let content;
    if (typeof message.content === 'string') content = message.content + tail;
    else if (Array.isArray(message.content)) content = [...message.content, { type: 'text', text: tail }];
    else return null;
    const copy = messages.slice();
    copy[index] = { ...message, content };
    return copy;
}

/**
 * 一次请求一份；请求里没有首页时返回 null（调用处用 ?. 跳过）。
 * wrapFetch 包住上游请求函数，把方向卡附在每次出站的副本上；checkpointAppendix 交给断点压缩，附在存档后面。
 */
function createProjectHome(raw, env = process.env) {
    const home = normalizeHome(raw);
    if (!home) return null;
    const card = enabled(env, 'ProjectHomeCard') ? directionCard(home) : '';
    const checkpointAppendix = enabled(env, 'ProjectHomeCheckpoint') ? checkpointBlock(home) : '';
    function decorate(serialized) {
        if (!card || typeof serialized !== 'string') return serialized;
        try {
            const body = JSON.parse(serialized);
            const messages = Array.isArray(body?.messages) ? appendToLastUser(body.messages, card) : null;
            return messages ? JSON.stringify({ ...body, messages }) : serialized;
        } catch {
            return serialized;
        }
    }
    function wrapFetch(fetchUpstream) {
        if (!card) return fetchUpstream;
        return (url, options, retryOptions) => {
            if (!/\/chat\/completions\b/.test(String(url)) || !options?.body) return fetchUpstream(url, options, retryOptions);
            return fetchUpstream(url, { ...options, body: decorate(options.body) }, retryOptions);
        };
    }
    return { home, card, checkpointAppendix, decorate, wrapFetch };
}

module.exports = {
    createProjectHome, normalizeHome, directionCard, checkpointBlock, appendToLastUser, sections,
    CARD_HEAD, CHECKPOINT_HEAD,
};
