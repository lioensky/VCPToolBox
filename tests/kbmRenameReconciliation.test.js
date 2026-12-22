'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const IndexRepository = require('../modules/knowledgeBase/indexRepository');
const DiaryMetadataCache = require('../modules/knowledgeBase/diaryMetadataCache');
const KnowledgeBaseFileWatcher = require('../modules/knowledgeBase/fileWatcher');
const kbm = require('../KnowledgeBaseManager');
const KnowledgeBaseManagerProto = Object.getPrototypeOf(kbm);

test('IndexRepository handles DIARY_EMPTY across restore, load, getOrLoad, loadOrBuild, recoverFromDb', async () => {
    let published = 0;
    let baselinePublished = 0;
    class FakeIndex {
        constructor() { this.saved = false; }
    }
    const repo = new IndexRepository({
        VexusIndex: FakeIndex,
        config: {
            dimension: 2,
            modelSig: 'm',
            storePath: '/tmp',
            persistDefault: false,
            persistTagIndex: false,
            persistFolders: new Set()
        },
        getDbPath: () => '/tmp/test.sqlite',
        getNativeRuntime: () => ({
            restoreDiaryIndex: async () => JSON.stringify({
                restored: false,
                vectorCount: 0,
                generation: 0,
                slot: '',
                replayed: false,
                rebuilt: false,
                skippedInvalidVectors: 0,
                skipped: true,
                reason: 'DIARY_EMPTY'
            })
        }),
        onDiaryIndexPublished: () => { published += 1; },
        onDiaryIndexRemoved: () => true,
        ensureDiaryDateIndex: async () => { throw new Error('must not load date index for empty diary'); },
        publishDiaryBaseline: async () => { baselinePublished += 1; },
        waitForCoordinatorIdle: async () => {}
    });

    assert.equal(await repo.getOrLoad('Gone'), null);
    assert.equal(repo.diaryIndices.has('Gone'), false);
    assert.equal(repo.lastUsed.has('Gone'), false);
    assert.equal(await repo.loadOrBuild('x', 16, 'chunks', 'Gone'), null);
    assert.equal(repo.diaryIndices.has('Gone'), false);
    assert.equal(await repo.recoverFromDb(new FakeIndex(), 'chunks', 'Gone'), 0);
    assert.equal(published, 0);
    assert.equal(baselinePublished, 0);
});

test('IndexRepository.flushAndStop isolates per-diary and global baseline errors', async () => {
    const attempted = [];
    let globalCalled = false;
    const repo = new IndexRepository({
        chunkIndexPersistenceMode: 'global',
        config: {
            dimension: 2,
            modelSig: 'm',
            storePath: '/tmp',
            persistDefault: false,
            persistTagIndex: true,
            persistFolders: new Set(['global_chunks'])
        },
        getDbPath: () => '/tmp/test.sqlite',
        getNativeRuntime: () => ({
            checkpointGlobalChunkIndex: async () => {
                globalCalled = true;
                throw new Error('global baseline transient error');
            }
        })
    });
    repo.diaryIndices.set('Retired', {});
    repo.diaryIndices.set('Missing', {});
    repo.diaryIndices.set('Boom', {});
    repo.diaryIndices.set('Healthy', {});
    repo.saveToDisk = async name => {
        attempted.push(name);
        if (name === 'Retired') throw new Error('KBM_INDEX_NOT_READY: empty');
        if (name === 'Missing') throw new Error('Native diary index is not registered: Missing');
        if (name === 'Boom') throw new Error('disk full');
    };

    await repo.flushAndStop();
    assert.deepEqual(attempted.sort(), ['Boom', 'Healthy', 'Missing', 'Retired']);
    assert.equal(globalCalled, true);
});

test('DiaryMetadataCache prevents stale async date index writeback after invalidation', async () => {
    let resolveBuild;
    const cache = new DiaryMetadataCache({});
    cache.buildDateIndex = () => new Promise(resolve => { resolveBuild = resolve; });

    const pending = cache.ensureDateIndex('Nova');
    cache.invalidateDateIndex('Nova');
    resolveBuild([{ relativePath: 'Nova/old.txt', date: '2026-12-01' }]);
    await pending;

    assert.equal(cache.dateIndexCache.has('Nova'), false);
});

test('KnowledgeBaseFileWatcher routes dir_reconcile and overflow to owner.runReconcile without touching path generations', () => {
    const reasons = [];
    let riverFixNotified = 0;
    const owner = {
        config: { rootPath: '/notes' },
        watcherPathGenerations: new Map(),
        pendingFiles: new Set(),
        pendingDeletes: new Set(),
        riverFixCatalog: { notify: () => { riverFixNotified += 1; } },
        runReconcile: reason => { reasons.push(reason); }
    };
    const watcher = new KnowledgeBaseFileWatcher({ owner });
    watcher._handleRustEvent({ event: 'dir_reconcile', path: '/notes', generation: 5, stable: true });
    assert.equal(riverFixNotified, 0);
    watcher._handleRustEvent({ event: 'overflow', path: '/notes', generation: 6, stable: true });
    assert.equal(riverFixNotified, 1);
    assert.deepEqual(reasons, ['dir_reconcile', 'overflow']);
    assert.equal(owner.watcherPathGenerations.size, 0);
});

test('KnowledgeBaseManager._executeReconcile cleans exact-generation caches and queues modifiedPaths safely', async () => {
    const root = '/tmp/notes-reconcile';
    const oldAbs = path.resolve(root, 'Nova/a.txt');
    const newAbs = path.resolve(root, 'Nova的日常/a.txt');
    const staleDel = path.resolve(root, 'Nova/recreated.txt');
    const modAbs = path.resolve(root, 'Other/edit.md');
    const notifiedDeleted = [];
    const invalidated = [];
    let flushDeletesCalled = 0;
    let flushFilesCalled = 0;
    const fakeTimer = setTimeout(() => {}, 60000);

    const owner = {
        dbPath: '/tmp/test.sqlite',
        config: { rootPath: root, storePath: '/tmp/vec', ignoreFolders: [], ignorePrefixes: [], ignoreSuffixes: [] },
        _shuttingDown: false,
        databaseCorruptionDetected: false,
        isProcessing: false,
        isProcessingDeletes: false,
        externalMutationActive: false,
        indexRecoveryActive: false,
        reconcileActive: false,
        pendingFiles: new Set([newAbs]),
        pendingDeletes: new Set([oldAbs]),
        _vectorRepairFiles: new Set(),
        deleteBatchTimer: null,
        batchTimer: null,
        watcherPathGenerations: new Map([[staleDel, 99]]),
        nativeDiaryIndexGenerations: new Map([['Nova', 7], ['Other', 10]]),
        diaryIndices: new Map([['Nova', {}], ['Other', {}]]),
        diaryIndexLastUsed: new Map([['Nova', 1], ['Other', 1]]),
        saveTimers: new Map([['Nova', fakeTimer]]),
        diaryDateIndexCache: new Map([['Nova', []], ['Nova的日常', []]]),
        invalidateDiaryDateIndex: d => { invalidated.push(d); },
        databaseCoordinator: { notifyDeletedFilePaths: list => { notifiedDeleted.push(...list); } },
        touchActivity: () => {},
        _buildReconcileOptionsJson: KnowledgeBaseManagerProto._buildReconcileOptionsJson,
        _flushDeleteBatch: () => { flushDeletesCalled += 1; },
        _flushBatch: () => { flushFilesCalled += 1; },
        nativeKnowledgeRuntime: {
            reconcileKnowledgeRenames: async () => JSON.stringify({
                renamedFiles: 1,
                renamedDiaries: ['Nova', 'Nova的日常'],
                renamedOldPaths: [oldAbs],
                removedDiaryIndices: [
                    { diaryName: 'Nova', generation: 7 },
                    { diaryName: 'Other', generation: 9 }
                ],
                unpairedAdded: [],
                unpairedDeleted: [staleDel],
                modifiedPaths: [modAbs],
                scanGeneration: 50,
                factsChanged: true
            })
        }
    };

    const result = await KnowledgeBaseManagerProto._executeReconcile.call(owner, 'dir_reconcile');
    assert.equal(result.renamedFiles, 1);
    assert.equal(owner.reconcileActive, false);
    assert.equal(owner.diaryIndices.has('Nova'), false);
    assert.equal(owner.nativeDiaryIndexGenerations.has('Nova'), false);
    assert.equal(owner.saveTimers.has('Nova'), false);
    assert.equal(owner.diaryIndices.has('Other'), true);
    assert.deepEqual(invalidated, ['Nova', 'Nova的日常']);
    assert.equal(owner.pendingDeletes.has(oldAbs), false);
    assert.deepEqual(notifiedDeleted, [oldAbs]);
    assert.equal(owner.pendingDeletes.has(staleDel), false);
    assert.equal(owner.pendingFiles.has(newAbs), true);
    assert.equal(owner.pendingFiles.has(modAbs), true);
    assert.equal(flushDeletesCalled, 0);
    assert.equal(flushFilesCalled, 1);
    clearTimeout(fakeTimer);
});

test('KnowledgeBaseManager.shutdown waits for in-flight reconcile before draining and closing', async () => {
    const order = [];
    let releaseReconcile;
    const inFlight = new Promise(resolve => { releaseReconcile = resolve; });
    const fakeTimer = setTimeout(() => { order.push('stale_timer_fired'); }, 60000);

    const owner = {
        _shutdownPromise: null,
        _shuttingDown: false,
        _reconcileTimer: fakeTimer,
        _reconcileQueued: true,
        _inFlightReconcile: inFlight,
        _stopPendingReconcile: KnowledgeBaseManagerProto._stopPendingReconcile,
        databaseCorruptionDetected: false,
        pendingDeletes: new Set(),
        nativeDiaryIndexGenerations: new Map(),
        ragParamsWatcherPoller: null,
        ragParamsWatcher: null,
        batchTimer: null,
        deleteBatchTimer: null,
        _indexRecoveryTail: null,
        fileWatcher: { stop: async () => { order.push('watcher_stop'); } },
        databaseCoordinator: {
            waitForExternalMutations: async () => { order.push('wait_external'); }
        },
        ingestionPipeline: { drain: async () => { order.push('drain'); } },
        tagConsistencyService: { drain: async () => { order.push('tag_drain'); } },
        indexRepository: { flushAndStop: async () => { order.push('flush_and_stop'); } },
        tagMemoEngine: { shutdown: async () => { order.push('tag_memo_shutdown'); } },
        nativeKnowledgeRuntime: { shutdown: () => { order.push('runtime_shutdown'); } }
    };

    const shutdownPromise = KnowledgeBaseManagerProto.shutdown.call(owner);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(owner._reconcileTimer, null);
    assert.equal(owner._reconcileQueued, false);
    assert.deepEqual(order, ['watcher_stop']);

    order.push('reconcile_done');
    releaseReconcile();
    await shutdownPromise;
    assert.deepEqual(order, [
        'watcher_stop',
        'reconcile_done',
        'wait_external',
        'drain',
        'tag_drain',
        'flush_and_stop',
        'tag_memo_shutdown',
        'runtime_shutdown'
    ]);
});

test('KnowledgeBaseManager._executeReconcile drains _indexRecoveryTail before calling native reconcile', async () => {
    const order = [];
    let releaseTail;
    const tail = new Promise(resolve => { releaseTail = resolve; });
    const owner = {
        dbPath: '/tmp/test.sqlite',
        config: { rootPath: '/tmp/notes', storePath: '/tmp/vec' },
        _shuttingDown: false,
        databaseCorruptionDetected: false,
        isProcessing: false,
        isProcessingDeletes: false,
        externalMutationActive: false,
        indexRecoveryActive: false,
        reconcileActive: false,
        _indexRecoveryTail: tail,
        pendingFiles: new Set(),
        pendingDeletes: new Set(),
        watcherPathGenerations: new Map(),
        nativeDiaryIndexGenerations: new Map(),
        diaryIndices: new Map(),
        diaryIndexLastUsed: new Map(),
        saveTimers: new Map(),
        diaryDateIndexCache: new Map(),
        touchActivity: () => {},
        _buildReconcileOptionsJson: KnowledgeBaseManagerProto._buildReconcileOptionsJson,
        nativeKnowledgeRuntime: {
            reconcileKnowledgeRenames: async () => {
                order.push('native_reconcile');
                assert.equal(owner.reconcileActive, true);
                return JSON.stringify({
                    renamedFiles: 0,
                    renamedDiaries: [],
                    renamedOldPaths: [],
                    removedDiaryIndices: [],
                    unpairedAdded: [],
                    unpairedDeleted: [],
                    modifiedPaths: [],
                    scanGeneration: 1,
                    factsChanged: false
                });
            }
        }
    };

    const reconcilePromise = KnowledgeBaseManagerProto._executeReconcile.call(owner, 'dir_reconcile');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, []);
    order.push('tail_done');
    releaseTail();
    await reconcilePromise;
    assert.deepEqual(order, ['tail_done', 'native_reconcile']);
    assert.equal(owner.reconcileActive, false);
});
