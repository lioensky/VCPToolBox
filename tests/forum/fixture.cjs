'use strict';
const path = require('path'),
    fs = require('fs'),
    os = require('os'),
    { fork } = require('child_process');
const tb = path.resolve(__dirname, '../..');
module.exports = async function () {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fxforum-'));
    const env = {
        ...process.env,
        NODE_PATH: [path.join(tb, 'node_modules'), process.env.NODE_PATH]
            .filter(Boolean)
            .join(path.delimiter),
        KNOWLEDGEBASE_ROOT_PATH: tmp,
    };
    // Copy only the code under test; never use the operator's forum or configuration.
    for (const file of [
        'Plugin/VCPForum/VCPForum.js',
        'routes/forumApi.js',
        'modules/safeFilePath.js',
        'modules/forumWrite.js',
        'modules/forumViews.js',
        'modules/forumCategories.json',
    ]) {
        const target = path.join(tmp, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(tb, file), target);
    }
    const child = fork(__filename, ['--fixture'], { cwd: tmp, env, execArgv: [] });
    const done = new Promise((resolve) =>
        child.once('exit', () => {
            fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
            resolve();
        })
    );
    const close = async () => {
        if (child.connected) child.send('stop');
        await done;
    };
    const baseUrl = await Promise.race([
        new Promise((r) => child.once('message', r)),
        done.then(() => {
            throw Error('fixture exited');
        }),
    ]);
    return { baseUrl, close, tmp, env };
};
if (require.main === module && process.argv[2] === '--fixture' && process.send) {
    const express = require('express'),
        app = express();
    app.use(express.json());
    app.use('/admin_api/forum', require(path.resolve('routes/forumApi')));
    const srv = app.listen(0, '127.0.0.1', () =>
        process.send('http://127.0.0.1:' + srv.address().port + '/admin_api/forum')
    );
    function stop() {
        srv.close(() => process.exit());
        srv.closeAllConnections();
    }
    process.once('message', stop);
    process.once('disconnect', stop);
}
