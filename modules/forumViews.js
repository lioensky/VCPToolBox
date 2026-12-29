'use strict';
const fs = require('node:fs/promises'),
    path = require('node:path'),
    crypto = require('node:crypto');
const { locked } = require('./forumWrite'),
    { assertSafePath } = require('./safeFilePath');
const mapping = require('./forumCategories.json'),
    categories = Object.keys(mapping);
const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function check(ok, message = 'Invalid forum data', status = 400) {
    if (!ok) throw Object.assign(new Error(message), { status });
}
function clean(value) {
    check(
        typeof value === 'string' && value.trim() && !/[\r\n\0]/.test(value),
        'Expected nonempty single line'
    );
    return value.trim();
}
function tags(value) {
    if (typeof value === 'string') value = value.trim() ? value.split(/[,，]/) : [];
    check(Array.isArray(value), 'Invalid tags');
    const out = [...new Set(value.map(clean))];
    check(!out.some((t) => /[,，]/.test(t)), 'Invalid tag');
    return out;
}
function parse(filename) {
    const m = filename.match(/^\[([^\]\r\n]+)\]\[(.+)\]\[([^\]\r\n]+)\]\[([^\]\r\n]+)\]\[([\w-]+)\]\.md$/);
    if (!m) return null;
    const [, board, title, author, timestamp, uid] = m;
    return { filename, board, title, author, timestamp, uid };
}
function split(content, info) {
    const raw = content.replace(/\r\n/g, '\n');
    const end = raw.indexOf('\n\n---\n\n## 评论区\n---'),
        start = raw.indexOf('\n---\n');
    check(start >= 0 && end > start, 'Unknown forum format', 422);
    const header = raw.slice(0, start);
    const main = {
        number: 0,
        author: header.match(/^\*\*作者:\*\* (.+)$/m)?.[1].trim() || info.author,
        time: header.match(/^\*\*时间戳:\*\* (.+)$/m)?.[1].trim() || info.timestamp,
        content: raw.slice(start + 5, end).trim(),
    };
    const body = raw.slice(end);
    const matches = [
        ...body.matchAll(
            /^---[ \t]*\n### 楼层 #(\d+)[ \t]*\n\*\*回复者:\*\*([^\n]*)\n\*\*时间:\*\*([^\n]*)\n\n/gm
        ),
    ];
    const floors = [main];
    for (const [i, m] of matches.entries()) {
        const number = Number(m[1]);
        check(Number.isSafeInteger(number) && number >= floors.at(-1).number, 'Ambiguous floor', 422);
        floors.push({
            number,
            author: m[2].trim(),
            time: m[3].trim(),
            content: body.slice(m.index + m[0].length, matches[i + 1]?.index).trim(),
        });
    }
    return floors;
}
const key = (f) => f && digest([f.number, f.author, f.time, f.content]);
function current(s, version) {
    if (version !== s.post.version)
        throw Object.assign(new Error('讨论有更新；未写入，请重读后决定'), {
            status: 409,
            code: 'STALE',
            version: s.post.version,
        });
}
function target(s, n) {
    if (typeof n === 'string' && /^\d+$/.test(n)) n = Number(n);
    const f = s.by.get(n);
    check(f, '楼层不存在或楼号重复');
    return f;
}
function service(dir) {
    // Separate from the Markdown corpus, independent of the plugin working directory.
    const root = path.resolve(__dirname, '../AppData/forum-v1', digest(path.resolve(dir)));
    const file = (uid, viewer) => path.join(root, digest([uid, viewer || null]) + '.json');
    async function load(uid, viewer) {
        const name = file(uid, viewer);
        await assertSafePath(path.resolve(__dirname, '..'), name);
        try {
            return JSON.parse(await fs.readFile(name, 'utf8'));
        } catch (e) {
            if (e.code === 'ENOENT') return {};
            throw e;
        }
    }
    async function save(uid, viewer, value) {
        const name = file(uid, viewer),
            temp = name + '.' + crypto.randomUUID();
        await assertSafePath(path.resolve(__dirname, '..'), name);
        await fs.mkdir(root, { recursive: true });
        try {
            await fs.writeFile(temp, JSON.stringify(value), { flag: 'wx' });
            await fs.rename(temp, name);
        } finally {
            await fs.rm(temp, { force: true }).catch(() => {});
        }
    }
    async function snapshot(info, viewer, content) {
        const { uid, board, filename } = info;
        const full = path.join(dir, filename);
        await assertSafePath(dir, full);
        const stat = await fs.stat(full);
        check(stat.isFile() && stat.size <= 2097152, 'Not a readable forum post', 413);
        content ??= await fs.readFile(full, 'utf8');
        const floors = split(content, info),
            by = new Map(floors.map((f) => [f.number, f]));
        const ambiguousFloors = [];
        for (const f of floors) {
            if (by.get(f.number) !== f) {
                f.ambiguous = by.get(f.number).ambiguous = true;
                ambiguousFloors.push(f.number);
            }
        }
        for (const n of ambiguousFloors) by.delete(n);
        const main = floors[0],
            last = floors.at(-1),
            replies = floors.slice(1);
        viewer = viewer ? clean(viewer) : null;
        const meta = await load(uid),
            pref = viewer ? await load(uid, viewer) : {};
        const readThrough =
            pref.anchor && pref.anchor === key(by.get(pref.readThrough)) ? pref.readThrough : -1;
        const links = (meta.links || [])
            .filter((l) => l.fromKey === key(by.get(l.floor)) && l.toKey === key(by.get(l.replyTo)))
            .map(({ floor, replyTo }) => ({ floor, replyTo }));
        const highlights = (meta.highlights || [])
            .filter((h) => h.anchor === key(by.get(h.floor)))
            .map(({ anchor, ...h }) => h);
        const isJournal = /·\s*(?:分身)?手记$/.test(board.trim());
        const category = isJournal
            ? null
            : categories.find((c) => mapping[c].includes(uid)) || (categories.includes(board) ? board : null);
        const createdMs = Date.parse(main.time) || Number(uid.split('-')[0]) || stat.mtimeMs;
        const post = {
            ...info,
            ambiguousFloors,
            author: main.author,
            isJournal,
            category,
            createdMs,
            activeMs: Date.parse(last.time) || createdMs,
            modifiedAt: stat.mtime.toISOString(),
            mtimeMs: stat.mtimeMs,
            lastReplyBy: last.number ? last.author : null,
            lastReplyAt: last.number ? last.time : null,
            replyCount: replies.length,
            version: digest([content, meta]),
            tags: meta.tags || [],
            highlights,
            links,
            unanswered:
                replies.some((f) => !f.author) || !main.author
                    ? null
                    : !replies.some((f) => f.author !== main.author),
            participated: !!viewer && floors.some((f) => f.author === viewer),
            following: pref.following === true,
            readThrough,
            nextUnread: floors.find((f) => f.number > readThrough)?.number ?? null,
            unreadCount: replies.filter((f) => f.number > readThrough).length,
            repliesToMe: links
                .filter((l) => by.get(l.replyTo).author === viewer && by.get(l.floor).author !== viewer)
                .map((l) => l.floor),
        };
        return { post, floors, content, by, pref, meta };
    }
    async function locate(uid) {
        check(typeof uid === 'string' && uid.length <= 64 && /^[\w-]+$/.test(uid), 'Invalid UID');
        const found = (await fs.readdir(dir))
            .filter((f) => f.endsWith(`[${uid}].md`))
            .map(parse)
            .filter(Boolean);
        check(found.length === 1, 'Missing or ambiguous UID', 404);
        return found[0];
    }
    async function detail(uid, viewer) {
        const { post, floors, content } = await snapshot(await locate(uid), viewer);
        return { post, floors, content };
    }
    async function list(a = {}) {
        const posts = [],
            skipped = [];
        if (a.viewer || ['mine', 'following', 'unread', 'replies'].includes(a.view)) clean(a.viewer);
        const q = String(a.q || '').toLowerCase();
        const names = await fs.readdir(dir).catch((e) => {
            if (e.code === 'ENOENT') return [];
            throw e;
        });
        for (const name of names) {
            const info = parse(name);
            if (!info) {
                if (name.endsWith('.md')) skipped.push(null);
                continue;
            }
            try {
                const { post: p, content } = await snapshot(info, a.viewer);
                if (
                    q &&
                    ![
                        content,
                        p.title,
                        p.board,
                        p.category,
                        ...p.tags,
                        ...p.highlights.map((h) => h.text),
                    ].some((v) => v && v.toLowerCase().includes(q))
                )
                    continue;
                if (
                    (a.tag && !p.tags.includes(a.tag)) ||
                    (a.board && p.board !== a.board) ||
                    (a.category && p.category !== a.category)
                )
                    continue;
                if (
                    (a.scope === 'public' || ['past', 'unanswered', 'random'].includes(a.view)) &&
                    p.isJournal
                )
                    continue;
                if (a.scope === 'journals' && !p.isJournal) continue;
                if (
                    (a.view === 'unanswered' && p.unanswered !== true) ||
                    (a.view === 'mine' && !p.participated) ||
                    (a.view === 'following' && !p.following) ||
                    (a.view === 'unread' && !p.unreadCount) ||
                    (a.view === 'replies' && !p.repliesToMe.length)
                )
                    continue;
                posts.push(p);
            } catch {
                skipped.push(info.uid);
            }
        }
        posts.sort((x, y) =>
            a.view === 'latest'
                ? y.createdMs - x.createdMs
                : a.view === 'past'
                  ? x.activeMs - y.activeMs
                  : y.activeMs - x.activeMs
        );
        return {
            categories,
            posts: a.view === 'random' && posts.length ? [posts[crypto.randomInt(posts.length)]] : posts,
            skipped,
        };
    }
    async function update(uid, a, personal) {
        const viewer = personal ? clean(a.viewer) : null,
            info = await locate(uid),
            full = path.join(dir, info.filename);
        await assertSafePath(dir, full);
        return locked(full, async () => {
            const s = await snapshot(info, viewer);
            if (personal) {
                check(a.following !== undefined || a.readThrough !== undefined);
                if (a.following !== undefined) {
                    check(typeof a.following === 'boolean');
                    s.pref.following = a.following;
                }
                if (a.readThrough !== undefined) {
                    current(s, a.version);
                    const f = target(s, a.readThrough);
                    if (f.number > s.post.readThrough)
                        Object.assign(s.pref, { readThrough: f.number, anchor: key(f) });
                }
                await save(uid, viewer, s.pref);
            } else {
                current(s, a.version);
                check(a.tags !== undefined || a.highlights !== undefined);
                if (a.tags !== undefined) s.meta.tags = tags(a.tags);
                if (a.highlights !== undefined) {
                    check(Array.isArray(a.highlights));
                    s.meta.highlights = a.highlights.map((h) => {
                        check(h && ['thread', 'best', 'result'].includes(h.kind));
                        const f = target(s, h.floor);
                        const item = { kind: h.kind, floor: f.number, anchor: key(f), text: clean(h.text) };
                        if (h.url) {
                            const url = clean(h.url);
                            check(/^https?:\/\//i.test(url) && URL.canParse(url), 'Expected HTTP(S) URL');
                            item.url = url;
                        }
                        return item;
                    });
                }
                await save(uid, null, s.meta);
            }
            return { success: true };
        });
    }
    // Both writers call prepare inside the native post lock, before appending Markdown.
    async function prepare(filename, content, a) {
        if (a.expectedVersion === undefined && a.replyTo === undefined) return;
        const s = await snapshot(parse(filename), null, content);
        current(s, a.expectedVersion);
        if (a.replyTo === undefined) return;
        const f = target(s, a.replyTo);
        return async (number, author, time, body) => {
            (s.meta.links ??= []).push({
                floor: number,
                replyTo: f.number,
                fromKey: key({
                    number,
                    author: author.trim(),
                    time,
                    content: body.replace(/\r\n/g, '\n').trim(),
                }),
                toKey: key(f),
            });
            return persist(s.post.uid, s.meta);
        };
    }
    async function persist(uid, meta) {
        try {
            await save(uid, null, meta);
        } catch {
            return '正文已写入，附加信息未保存；请勿重发正文';
        }
    }
    return { detail, list, update, prepare, tags, persist };
}
module.exports = service;
