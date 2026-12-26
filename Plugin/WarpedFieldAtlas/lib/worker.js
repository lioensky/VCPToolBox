'use strict';

// 独立进程持有场图的只读连接，不参与主服 SQLite 的进程级锁。
const { createAtlas } = require('./atlas');
const { replayContext } = require('./replayContext');
const options = JSON.parse(process.argv[2]);
let atlas = null;

let stopped = false;
function shutdownWorker() {
    if (stopped) return;
    stopped = true;
    try { atlas?.close(); } finally { process.exit(0); }
}

process.on('disconnect', shutdownWorker);
process.on('SIGTERM', shutdownWorker);
process.on('SIGINT', shutdownWorker);

process.on('message', ({ id, pathname, search, replay }) => {
    let reply;
    try {
        if (!atlas) atlas = createAtlas(options);
        // replay：检索回放要的底图坐标和片段标题，按结构化对象原样送回（进程间用 advanced 序列化）。
        const body = replay ? replayContext(atlas, replay)
            : JSON.stringify(atlas.handle(pathname, new URLSearchParams(search || '')));
        reply = { id, ok: true, body };
    } catch (error) {
        reply = { id, ok: false, status: Number.isInteger(error.status) ? error.status : 500, message: error.message };
    }
    if (process.connected) process.send(reply, () => {});
});
