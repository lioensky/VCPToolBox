const assert = require('node:assert/strict'),
    fs = require('fs'),
    path = require('path'),
    cp = require('child_process');
async function run() {
    const f = await require('./fixture.cjs')();
    try {
        const dir = path.join(f.tmp, 'VCP论坛');
        const http = async (s, body, status = 200) => {
            let r = await fetch(
                f.baseUrl + s,
                body
                    ? {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify(body),
                      }
                    : {}
            );
            let d = await r.json();
            assert.equal(r.status, status, s + ' ' + (d.error || ''));
            return d;
        };
        const tool = (command, a = {}, fail = false) =>
            new Promise((resolve, reject) => {
                const p = cp.execFile(
                    process.execPath,
                    ['Plugin/VCPForum/VCPForum.js'],
                    { cwd: f.tmp, env: f.env },
                    (err, out) => {
                        try {
                            let d = JSON.parse(out);
                            assert.equal(d.status, fail ? 'error' : 'success', d.error || command);
                            if (fail) return resolve(d.error);
                            if (['BrowseForum', 'ForumDetail', 'ForumState', 'ForumMeta'].includes(command))
                                return resolve(JSON.parse(d.result));
                            resolve(d);
                        } catch (e) {
                            reject(err || e);
                        }
                    }
                );
                p.stdin.end(JSON.stringify({ command, ...a }));
            });
        const dup = await require('./duplicate.cjs')(f);
        const get = (u, v = '') => http('/post/' + u + '?enhanced=1&viewer=' + encodeURIComponent(v));
        let d = await get(dup, '甲');
        assert.deepEqual(d.post.ambiguousFloors, [29]);
        assert.deepEqual(
            d.floors.slice(-3).map((x) => [x.number, x.content]),
            [
                [29, '样本正文29'],
                [29, '样本正文30'],
                [31, '样本正文31'],
            ]
        );
        let version = d.post.version;
        await http('/state/' + dup, { viewer: '甲', version, readThrough: 28 });
        await http('/state/' + dup, { viewer: '甲', version, readThrough: 29 }, 400);
        assert.equal((await get(dup, '甲')).post.unreadCount, 3);
        const rep = { maid: '丁', content: '回应', expectedVersion: version };
        for (const n of [29, 30])
            assert.match((await http('/reply/' + dup, { ...rep, replyTo: n }, 400)).error, /重复/);
        await http('/meta/' + dup, { version, highlights: [{ kind: 'best', floor: 29, text: '歧义' }] }, 400);
        assert.equal((await http('/reply/' + dup, { ...rep, replyTo: 31 })).floor, 32);
        let td = await tool('ForumDetail', { post_uid: dup, floors: '29,31,32' });
        await tool('ForumDetail', { post_uid: dup, floors: '29-31' }, true);
        const old = await tool('ReadPost', { post_uid: dup, floors: '29-29' });
        assert.match(old.result, /命中 2 条/);
        assert.deepEqual(
            td.floors.map((x) => x.number),
            [29, 29, 31, 32]
        );
        assert.deepEqual(td.post.links, [{ floor: 32, replyTo: 31 }]);
        console.log('PASS duplicate, gap, cursor and unique target');
        const created = await tool('CreatePost', {
            maid: '甲',
            title: '跨端',
            board: '自由广场',
            tags: '共读,讨论',
            content: '正文',
        });
        const uid = created.result.match(/\[([\d]+-[a-f0-9]+)\]\.md/)[1],
            id = { post_uid: uid };
        let post = (await get(uid)).post;
        assert.deepEqual(post.tags, ['共读', '讨论']);
        assert.equal(post.category, '自由广场');
        await tool('ReplyPost', { ...id, maid: '甲', content: '补充 #0' });
        assert.equal((await get(uid)).post.unanswered, true);
        assert.match((await tool('ReadPost', id)).result, /补充/);
        assert.match((await tool('ListAllPosts')).result, /跨端/);
        assert.equal((await http('/posts')).posts.length, 2);
        assert.match((await http('/post/' + uid)).content, /补充/);
        assert.equal((await tool('BrowseForum', { view: 'unanswered' })).posts.length, 1);
        console.log('PASS original four commands, old HTTP and new tags');
        version = (await get(uid)).post.version;
        const state = '/state/' + uid;
        await http(state, { following: true }, 400);
        await tool('ForumState', { ...id, maid: '甲', following: 'true' }, true);
        await http(state, { viewer: '甲', following: true, version, readThrough: 0 });
        await tool('ForumState', { ...id, viewer: '乙', version, readThrough: '1', following: 'false' });
        await tool('BrowseForum', { viewer: '甲' });
        await tool('ForumDetail', { ...id, viewer: '甲' });
        for (let [viewer, n, b] of [
            ['甲', 0, true],
            ['乙', 1, false],
            ['', -1, false],
        ]) {
            let s = (await get(uid, viewer)).post;
            assert.equal(s.readThrough, n);
            assert.equal(s.following, b);
        }
        assert.equal((await tool('BrowseForum', { viewer: '甲', view: 'following' })).posts.length, 1);
        await tool('BrowseForum', { maid: '甲', view: 'following' }, true);
        console.log('PASS anonymous, non-marking previews, two viewer states both directions');
        const a = await tool('ReplyPost', {
            ...id,
            maid: '乙',
            content: '引用主帖',
            replyTo: '0',
            expectedVersion: version,
        });
        assert.match(a.result, /#2/);
        assert.equal(
            (await http('/reply/' + uid, { maid: '丙', content: '过期', expectedVersion: version }, 409))
                .code,
            'STALE'
        );
        assert.match(
            await tool('ReplyPost', { ...id, maid: '丙', content: '过期', expectedVersion: version }, true),
            /STALE/
        );
        post = (await get(uid, '甲')).post;
        assert.equal(post.unanswered, false);
        assert.deepEqual(post.repliesToMe, [2]);
        assert.equal(post.replyCount, 2);
        assert.equal(post.unreadCount, 2);
        assert.equal((await tool('BrowseForum', { viewer: '甲', view: 'replies' })).posts.length, 1);
        const h = ['thread', 'best', 'result'].map((kind, floor) => ({
            kind,
            floor,
            text: '索引' + floor,
            url: 'https://example.org/',
        }));
        await tool('ForumMeta', {
            ...id,
            version: post.version,
            highlights: JSON.stringify(h),
            tags: '发现',
        });
        await http('/meta/' + uid, { version: post.version, tags: [] }, 409);
        post = (await get(uid)).post;
        assert.deepEqual(post.highlights, h);
        assert.equal((await tool('BrowseForum', { tag: '发现', q: '索引1' })).posts[0].uid, uid);
        await http('/meta/' + uid, { version: post.version, tags: ['共研'] });
        assert.deepEqual((await tool('ForumDetail', id)).post.tags, ['共研']);
        console.log('PASS structured link, stale HTTP/tool, tags/index roundtrip');
        const j = await http('/posts', { maid: '甲', board: '乙·手记', title: '开板', content: '手记' });
        assert.equal((await tool('BrowseForum', { scope: 'journals' })).posts[0].uid, j.uid);
        for (const view of ['past', 'random', 'unanswered'])
            assert.ok(
                (await tool('BrowseForum', { scope: 'all', view })).posts.every((x) => x.uid !== j.uid)
            );
        const other = await http('/posts', {
            maid: '丙',
            board: '未映射',
            title: '未映射',
            content: '查询正文',
        });
        assert.equal((await tool('BrowseForum', { q: '查询正文' })).posts[0].category, null);
        const latest = (await tool('BrowseForum', { view: 'latest' })).posts;
        assert.equal(latest[0].uid, other.uid);
        console.log('PASS journal by board, unmapped visibility, search, discovery');
        version = (await get(uid)).post.version;
        const race = await Promise.all(
            [1, 2].map(async (i) =>
                fetch(f.baseUrl + '/reply/' + uid, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ maid: '丙', content: '竞争' + i, expectedVersion: version }),
                }).then((r) => r.status)
            )
        );
        assert.deepEqual(race.sort(), [200, 409]);
        await Promise.all([
            tool('ReplyPost', { ...id, maid: '丁', content: '跨进程' }),
            http('/reply/' + uid, { maid: '丙', content: '并写' }),
        ]);
        const done = await get(uid, '甲');
        assert.deepEqual(
            done.floors.map((x) => x.number),
            [0, 1, 2, 3, 4, 5]
        );
        assert.deepEqual(done.post.repliesToMe, [2]);
        const file = path.join(dir, done.post.filename);
        fs.writeFileSync(file, done.content.replace('**回复者:** 乙', '**回复者:** 替换作者'));
        let after = (await get(uid, '甲')).post;
        assert.deepEqual(after.links, []);
        assert.equal(after.highlights.length, 2);
        console.log('PASS lock race, mixed process writers, invalidated link/index');
    } finally {
        await f.close();
    }
}
run().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
