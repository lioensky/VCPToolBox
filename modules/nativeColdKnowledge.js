'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const store = require('./coldKnowledgeStore');
const { canonicalRelative } = require('./coldLegacyReader');

class NativeColdKnowledge {
    constructor(config = {}, dependencies = {}) {
        this.settings = config;
        this.binding = dependencies.binding;
        this.embed = dependencies.embed || store.embed;
        this.libraries = new Map();
        this.pending = new Map();
        this.initialized = false;
        this.reconcileNeeded = false;
        this.accepting = false;
    }

    rootIdentity() {
        const stat = fs.lstatSync(this.config.root, { bigint: true });
        if (!stat.isDirectory()) throw new Error('Cold source root is not a real directory');
        fs.readdirSync(this.config.root);
        return `${fs.realpathSync(this.config.root)}:${stat.dev}:${stat.ino}`;
    }

    checkRoot() {
        if (this.rootIdentity() !== this.sourceIdentity) throw new Error('Cold source root changed; restart after verifying the mount');
    }

    async initialize() {
        if (this.initialized) return;
        this.enabled = this.settings.enabled ?? ((process.env.TDB_KNOWLEDGE_ENABLED || '').trim().toLowerCase() === 'true');
        if (!this.enabled || this.migrationTask) return;
        this.config = store.configuration(this.settings);
        this.sourceIdentity = this.rootIdentity();
        this.binding ||= store.nativeBinding();
        this.generation = store.active(this.config);
        if (!this.generation) {
            if (store.hasLegacy(this.config)) {
                this.startMigration();
                return;
            }
            this.generation = store.createGeneration(this.config);
            store.publish(this.config, this.generation);
        }
        this.startWatcher();
    }

    startMigration() {
        const options = {
            legacyModelSig: process.env.TDB_KNOWLEDGE_LEGACY_MODEL_SIG,
            retry: process.env.TDB_KNOWLEDGE_MIGRATION_RETRY,
            aliasesJson: process.env.TDB_KNOWLEDGE_MIGRATION_ALIASES,
        };
        const child = fork(path.join(__dirname, '../scripts/migrate-vexus-cold.js'), ['--startup-worker'], {
            serialization: 'advanced', execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
        });
        this.migrationProcess = child;
        this.migrationStatus = { status: 'checking' };
        this.migrationTask = new Promise((resolve, reject) => {
            let result;
            child.once('message', message => { result = message; });
            child.once('error', reject);
            child.once('exit', (code, signal) => {
                if (code === 0 && result) resolve(result);
                else reject(new Error(`Migration process exited: ${signal || code}`));
            });
            child.send({ config: this.config, options }, error => {
                if (error) {
                    child.kill();
                    reject(error);
                }
            });
        }).then(result => {
            this.migrationStatus = result;
            if (!this.enabled) return;
            if (result.status === 'ready') {
                this.checkRoot();
                this.generation = store.active(this.config);
                if (!this.generation) throw new Error('Migration did not publish an active generation');
                this.startWatcher();
                console.log('[VexusCold] Native cold migration is ready.');
                if (result.report) {
                    console.warn('[VexusCold] Migration exclusions:', JSON.stringify(result.report));
                }
            } else if (result.status === 'busy') {
                this.migrationRetryTimer = setTimeout(() => {
                    this.migrationRetryTimer = null;
                    if (this.enabled && !this.initialized && !this.migrationTask) this.startMigration();
                }, 15000);
                this.migrationRetryTimer.unref?.();
            } else {
                console.warn('[VexusCold] Startup migration:', JSON.stringify(result));
            }
        }).catch(error => {
            if (!this.enabled) return;
            this.migrationStatus = { status: 'error', reason: error.message };
            console.warn('[VexusCold] Startup migration failed:', error.message);
        }).finally(() => {
            this.migrationProcess = null;
            this.migrationTask = null;
        });
    }

    startWatcher() {
        this.deferred = new Set(this.generation.deferred || []);
        this.watcher = new this.binding.VexusWatcher();
        this.watcher.startWatch({
            rootPath: this.config.root, ignoreFolders: [...this.config.exclude],
            ignorePrefixes: this.config.prefixes, ignoreSuffixes: this.config.suffixes,
            extensions: [...this.config.extensions], initialScan: false,
        });
        this.initialized = this.accepting = true;
        this.reconcileNeeded = true;
        this.lastReconcile = 0;
        this.timer = setInterval(() => this.tick(), 250);
        this.timer.unref?.();
    }

    listLibraries() {
        return this.generation ? store.listLibraries(this.generation).filter(x => !this.deferred?.has(x)) : [];
    }

    db(library) {
        if (!this.libraries.has(library)) {
            this.libraries.set(library, store.openLibrary(this.config, this.generation, library, this.binding));
        }
        return this.libraries.get(library);
    }

    sourceKey(absolute) {
        if (typeof absolute !== 'string' || !path.isAbsolute(absolute)) return null;
        const relative = path.relative(this.config.root, absolute);
        if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return null;
        return canonicalRelative(relative);
    }

    enqueue(key, action) {
        const target = store.identify(this.config, key);
        if (!target || this.deferred.has(target.library)) return;
        this.pending.set(key, action);
    }

    tick() {
        if (!this.accepting) return;
        try {
            for (const event of this.watcher.drainEvents(512)) {
                if (event.event === 'overflow') { this.reconcileNeeded = true; continue; }
                if (!['add', 'change', 'unlink'].includes(event.event)) continue;
                const key = this.sourceKey(event.path);
                if (key) this.enqueue(key, event.event);
            }
        } catch (error) {
            this.reconcileNeeded = true;
            console.warn('[VexusCold] watcher:', error.message);
        }
        if (this.worker) return;
        const elapsed = Date.now() - this.lastReconcile;
        const scan = (this.reconcileNeeded && elapsed >= 5000) || elapsed >= 5 * 60 * 1000;
        if (scan) {
            this.reconcileNeeded = false;
            this.lastReconcile = Date.now();
        }
        if (!scan && !this.pending.size) return;
        this.worker = this.work(scan).catch(error => {
            this.reconcileNeeded = true;
            console.warn('[VexusCold] ingestion:', error.message);
        }).finally(() => { this.worker = null; });
    }

    async work(scan) {
        if (scan) await this.reconcile();
        for (let i = 0; this.accepting && this.pending.size && i < 32; i++) {
            const [key, action] = this.pending.entries().next().value;
            this.pending.delete(key);
            try { await this.updateFile(key, action); }
            catch (error) {
                this.reconcileNeeded = true;
                console.warn('[VexusCold] file update:', error.message);
            }
        }
    }

    async reconcile() {
        this.checkRoot();
        const known = new Set();
        const walk = async (directory, segments) => {
            for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
                if (!this.accepting) return;
                const key = [...segments, entry.name].join('/');
                if (entry.isDirectory()) {
                    if (!entry.name.startsWith('.') && entry.name !== 'node_modules' && !this.config.exclude.has(entry.name)
                        && !(segments.length === 0 && this.deferred.has(entry.name))) {
                        await walk(path.join(directory, entry.name), [...segments, entry.name]);
                    }
                } else if (entry.isFile()) {
                    known.add(key);
                    this.enqueue(key, 'scan');
                }
            }
        };
        await walk(this.config.root, []);
        if (!this.accepting) return;
        this.checkRoot();
        // Reconciliation only schedules candidates. Each deletion still requires
        // a fresh ENOENT under the same readable source root.
        for (const library of this.listLibraries()) {
            for (const key of await this.db(library).listPaths()) {
                if (!known.has(key)) this.enqueue(key, 'unlink');
            }
        }
    }

    async updateFile(key, action) {
        const target = store.identify(this.config, key);
        if (!target || this.deferred.has(target.library)) return;
        this.checkRoot();
        let before;
        try { before = store.fileText(this.config.root, key); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            if (action === 'unlink' && this.listLibraries().includes(target.library)) {
                this.checkRoot();
                await this.db(target.library).removeFile(key);
            }
            return;
        }
        const db = this.db(target.library);
        if (await db.fileChecksum(key) === before.checksum) return;
        const texts = store.splitText(before.text);
        const vectors = await this.embed(texts, this.config);
        if (!this.accepting) return;
        this.checkRoot();
        if (store.fileText(this.config.root, key).checksum !== before.checksum) {
            this.enqueue(key, 'change');
            return;
        }
        await db.replaceFile(key, before.checksum, texts.map((text, i) => ({ text, vector: vectors[i] })));
    }

    async search(queryText, options = {}) {
        if (!this.initialized || typeof queryText !== 'string' || !queryText.trim()) return [];
        const [vector] = await this.embed([queryText], this.config);
        return this.searchBytes(vector, options);
    }

    async searchWithVector(vector, queryText, options = {}) {
        if (!this.initialized) return [];
        const hotModel = process.env.WhitelistEmbeddingModel || 'google/gemini-embedding-001';
        const hotSig = options.modelSig || process.env.EmbeddingModelSig || hotModel;
        if (hotSig !== this.config.modelSig || !vector || vector.length !== this.config.dimension) {
            return this.search(options.originalQuery || queryText, options);
        }
        return this.searchBytes(store.encodeVector(vector, this.config.dimension), options);
    }

    async searchBytes(bytes, options) {
        if (!this.initialized) return [];
        const available = this.listLibraries();
        const libraries = Array.isArray(options.libraries) && options.libraries.length
            ? available.filter(name => options.libraries.includes(name)) : available;
        const topK = Math.min(2000, Math.max(1, Math.floor(Number(options.topK) || 10)));
        const all = [];
        // Keep fan-out bounded; libraries have independent fitted geometry.
        for (const library of libraries) {
            for (const hit of await this.db(library).search(bytes, topK)) {
                const score = 1 / (1 + Math.max(0, hit.distance));
                if (score < (options.minScore || 0)) continue;
                all.push({ ...hit, library, score, sourceFile: hit.path,
                    payload: { source_path: hit.path, text_preview: hit.text, chunk_index: hit.chunkIndex } });
            }
        }
        all.sort((a, b) => b.score - a.score || a.library.localeCompare(b.library) || a.id - b.id);
        const hits = all.slice(0, topK);
        if (!options.expand) return hits;
        const seen = new Set();
        return hits.filter(hit => {
            if (seen.has(hit.path)) return false;
            seen.add(hit.path);
            try { hit.text = store.fileText(this.config.root, hit.path).text; hit._expanded = true; }
            catch { /* A source that vanished during a query does not erase SQL text. */ }
            return true;
        });
    }

    getMemoryProfile() {
        return {
            module: 'VexusColdKnowledge', enabled: Boolean(this.enabled), initialized: this.initialized,
            migration: this.migrationStatus || null,
            estimatedBytes: 0, libraries: { openedCount: this.libraries.size, deferred: [...(this.deferred || [])] },
        };
    }

    async shutdown() {
        this.enabled = this.accepting = this.initialized = false;
        clearTimeout(this.migrationRetryTimer);
        this.migrationProcess?.kill();
        await this.migrationTask;
        clearInterval(this.timer);
        try { this.watcher?.stopWatch(); }
        catch (error) { console.warn('[VexusCold] failed to stop watcher:', error.message); }
        finally {
            await this.worker;
            this.pending.clear();
            this.libraries.clear();
            this.watcher = null;
        }
    }
}

module.exports = new NativeColdKnowledge();
module.exports.NativeColdKnowledge = NativeColdKnowledge;