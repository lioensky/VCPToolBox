const express = require('express');
const fs = require('fs').promises;
const path = require('path');
const { Worker } = require('worker_threads');
const { assertSafePath, resolveSafePath } = require('../modules/safeFilePath');

/**
 * 日记/知识库文件管理模块 (安全加固版)
 * @param {string} dailyNoteRootPath 根目录（日记根目录或 knowledge 根目录）
 * @param {boolean} DEBUG_MODE 是否开启调试模式
 * @param {{ allowedExtensions?: string, ignoredFolders?: string, resourceLabel?: string }} options 资源配置
 * @returns {express.Router}
 */
module.exports = function (dailyNoteRootPath, DEBUG_MODE, options = {}) {
    const router = express.Router();
    const resourceLabel = options.resourceLabel || '日记';
    const reserved = (...parts) => resourceLabel === '日记' && parts.every(p=>typeof p==='string') &&
        /^RiverFix[. ]*$/i.test(path.relative(dailyNoteRootPath,path.join(dailyNoteRootPath,...parts)).split(path.sep)[0]);
    const linkOnly = res => res.status(409).json({error:'RiverFix 请使用链接编辑器'});
    const allowedExtensions = (options.allowedExtensions || 'md,txt')
        .split(',')
        .map(ext => ext.trim().replace(/^\./, '').toLowerCase())
        .filter(Boolean);
    const allowedExtensionsParam = allowedExtensions.join(',');
    const ignoredFoldersParam = options.ignoredFolders || 'VectorStore,DebugLog';
    const runExternalFileMutation = typeof options.runExternalFileMutation === 'function'
        ? options.runExternalFileMutation
        : null;

    /**
     * 在知识库协调器可用时，将文件落盘、SQLite 摄取和 Rust 索引更新
     * 纳入主进程的单一 FIFO；普通文件目录仍可独立使用本路由。
     *
     * waitForIndex=false 只影响 HTTP 返回时机：文件提交后即可响应，
     * 协调器的内部尾队列仍会继续等待索引同步完成。
     */
    function executeFileMutation(operationName, operation) {
        if (!runExternalFileMutation) return operation();
        return runExternalFileMutation(
            `${resourceLabel}Admin:${operationName}:${Date.now()}`,
            operation,
            { waitForIndex: false }
        );
    }

    // ══════════════════════════════════════════════════
    //  搜索配置
    // ══════════════════════════════════════════════════
    const SEARCH_CONFIG = {
        MAX_RESULTS: 200,
        MAX_SEARCH_TERM_LENGTH: 100,
        MAX_KEYWORDS: 5,
        TIMEOUT_MS: 30000,
        QUEUE_WAIT_TIMEOUT_MS: 10000,   // 排队等待超时
        PREVIEW_LENGTH: 100,
        MAX_FILE_SIZE: 1024 * 1024,
        MAX_DEPTH: 3,
        YIELD_EVERY_N_FILES: 50,        // 每处理 N 个文件让出事件循环
        MAX_CONCURRENT: 2,
    };

    // ══════════════════════════════════════════════════
    //  工具函数
    // ══════════════════════════════════════════════════

    /** 让出事件循环 —— 防止 CPU 独占 */
    function yieldToEventLoop() {
        return new Promise(resolve => setImmediate(resolve));
    }

    /** 安全路径检查 */
    function isPathSafe(targetPath, rootPath) {
        const resolved = path.resolve(targetPath);
        const root = path.resolve(rootPath);
        return resolved === root || resolved.startsWith(root + path.sep);
    }

    /** 符号链接检查 */
    async function isSymlink(filePath) {
        try {
            await assertSafePath(dailyNoteRootPath, filePath);
            return (await fs.lstat(filePath)).isSymbolicLink();
        } catch (error) {
            if (error.code === 'UNSAFE_PATH') return true;
            if (error.code === 'ENOENT') return false;
            throw error;
        }
    }

    // ══════════════════════════════════════════════════
    //  信号量 —— 替代手写队列，杜绝死锁
    // ══════════════════════════════════════════════════
    class Semaphore {
        constructor(max) {
            this.max = max;
            this.current = 0;
            this.queue = [];      // { resolve, reject, timer, signal }
        }

        /**
         * 获取一个槽位，支持超时和 AbortSignal 立即释放
         * @param {number} timeoutMs
         * @param {AbortSignal} signal
         * @returns {Promise<void>}
         */
        acquire(timeoutMs = 10000, signal = null) {
            if (signal?.aborted) return Promise.reject(new DOMException('Search aborted', 'AbortError'));

            // 有空位，立即获取
            if (this.current < this.max) {
                this.current++;
                return Promise.resolve();
            }

            // 无空位，排队等待
            return new Promise((resolve, reject) => {
                const entry = { resolve, reject, timer: null, signal };

                const cleanup = () => {
                    if (entry.timer) clearTimeout(entry.timer);
                    if (signal) signal.removeEventListener('abort', onAbort);
                    const idx = this.queue.indexOf(entry);
                    if (idx !== -1) this.queue.splice(idx, 1);
                };

                const onAbort = () => {
                    cleanup();
                    reject(new DOMException('Search queue wait aborted', 'AbortError'));
                };

                if (signal) {
                    signal.addEventListener('abort', onAbort, { once: true });
                }

                entry.timer = setTimeout(() => {
                    cleanup();
                    reject(new Error('Search queue wait timeout'));
                }, timeoutMs);

                entry.resolve = () => {
                    if (signal) signal.removeEventListener('abort', onAbort);
                    clearTimeout(entry.timer);
                    resolve();
                };
                
                this.queue.push(entry);
            });
        }

        /** 释放槽位，唤醒下一个等待者 */
        release() {
            if (this.queue.length > 0) {
                const next = this.queue.shift();
                next.resolve();
            } else {
                this.current--;
            }
        }

        get stats() {
            return {
                active: this.current,
                waiting: this.queue.length,
                max: this.max,
            };
        }
    }

    const searchSemaphore = new Semaphore(SEARCH_CONFIG.MAX_CONCURRENT);

    // ══════════════════════════════════════════════════
    //  目录缓存层
    // ══════════════════════════════════════════════════
    class DirectoryCache {
        constructor(ttl = 10000) {
            this.cache = new Map(); // path -> { entries, timestamp }
            this.ttl = ttl;
        }
        async getReaddir(dirPath) {
            const now = Date.now();
            if (this.cache.has(dirPath)) {
                const entry = this.cache.get(dirPath);
                if (now - entry.timestamp < this.ttl) return entry.entries;
            }
            const entries = await fs.readdir(dirPath, { withFileTypes: true });
            this.cache.set(dirPath, { entries, timestamp: now });
            return entries;
        }
        invalidate(dirPath) {
            if (dirPath) {
                this.cache.delete(dirPath);
                // 同时失效父目录可能也是必要的，但这里简单处理
                const parent = path.dirname(dirPath);
                if (parent !== dirPath) this.cache.delete(parent);
            } else {
                this.cache.clear();
            }
        }
    }
    const dirCache = new DirectoryCache(15000); // 15秒缓存

    // ══════════════════════════════════════════════════
    //  请求去重缓存
    // ══════════════════════════════════════════════════
    const inflightSearches = new Map(); // hash → { promise, refCount }

    function hashSearchParams(terms, folder) {
        return `${terms.join('+')}:::${folder || '*'}`;
    }

    // ══════════════════════════════════════════════════
    //  核心搜索（支持 AbortSignal + 周期性让步）
    // ══════════════════════════════════════════════════

    /**
     * @param {string[]} searchTerms
     * @param {string|null} folder
     * @param {AbortSignal} signal
     */
    /**
     * 使用 Rust 搜索器执行高性能搜索，如果失败则回退到 JS Worker 搜索
     */
    async function executeSearch(searchTerms, folder, signal) {
        try {
            return await executeRustSearch(searchTerms, folder, signal);
        } catch (err) {
            if (err.name === 'AbortError' || signal.aborted) {
                throw err;
            }
            console.warn('[Search] Rust search failed, falling back to JS Worker:', err.message);
            return await executeJsFallbackSearch(searchTerms, folder, signal);
        }
    }

    /**
     * 调用 Rust 编写的高性能日记搜索器
     */
    async function executeRustSearch(searchTerms, folder, signal) {
        const { execFile } = require('child_process');
        
        // 🌟 架构自动适配逻辑
        const platform = process.platform; // win32, linux, darwin
        const arch = process.arch;         // x64, arm64
        
        let binaryName = 'DailyNoteSearcher';
        if (platform === 'linux') {
            binaryName += (arch === 'arm64' ? '-aarch64-unknown-linux-musl' : '-x86_64-unknown-linux-musl');
        } else if (platform === 'win32') {
            binaryName += (arch === 'arm64' ? '-aarch64-pc-windows-msvc.exe' : '-x86_64-pc-windows-msvc.exe');
        } else if (platform === 'darwin') {
            binaryName += (arch === 'arm64' ? '-aarch64-apple-darwin' : '-x86_64-apple-darwin');
        }

        let exePath = path.join(__dirname, '../Plugin/DailyNoteSearcher', binaryName);
        const fallbackName = platform === 'win32' ? 'DailyNoteSearcher.exe' : 'DailyNoteSearcher';
        const fallbackPath = path.join(__dirname, '../Plugin/DailyNoteSearcher', fallbackName);

        // 🌟 智能探测：优先尝试架构匹配名，失败后回退至通用名
        try {
            await fs.access(exePath);
        } catch {
            try {
                await fs.access(fallbackPath);
                exePath = fallbackPath; // 找到通用名，使用它
            } catch {
                throw new Error(`Rust DailyNoteSearcher executable not found for ${platform}-${arch} (Tried: ${binaryName} and ${fallbackName})`);
            }
        }

        // 构造 Rust 搜索器所需的参数。
        // Rust regex crate 不支持 look-around，因此多关键词 AND 搜索通过 queries 数组交给 Rust 内部逐项匹配。
        const inputArgs = {
            query: searchTerms[0] || '',
            queries: searchTerms,
            folder: folder || undefined,
            is_regex: false,
            case_sensitive: false,
            whole_word: false,
            context_lines: 2,
            preview_length: SEARCH_CONFIG.PREVIEW_LENGTH,
            root_path: path.resolve(dailyNoteRootPath),
            max_results: SEARCH_CONFIG.MAX_RESULTS,
            ignored_folders: ignoredFoldersParam,
            allowed_extensions: allowedExtensionsParam
        };

        return new Promise((resolve, reject) => {
            let settled = false;
            let killFallbackTimer = null;

            const cleanup = () => {
                signal.removeEventListener('abort', onAbort);
                if (killFallbackTimer) {
                    clearTimeout(killFallbackTimer);
                    killFallbackTimer = null;
                }
            };

            const settleResolve = (value) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            };

            const settleReject = (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            };

            const child = execFile(exePath, [], { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
                if (error && child.killed) {
                    return settleReject(new DOMException('Search aborted', 'AbortError'));
                }

                if (error) {
                    return settleReject(new Error(`Rust search process error: ${error.message}. Stderr: ${stderr}`));
                }

                try {
                    const output = JSON.parse(stdout);
                    if (output.status === 'error') {
                        return settleReject(new Error(output.error || 'Unknown Rust search error'));
                    }

                    const payload = output.result && typeof output.result === 'object'
                        ? output.result
                        : output;

                    const rawNotes = Array.isArray(payload.notes) ? payload.notes : [];
                    const notes = rawNotes.map(note => ({
                        name: note.name ?? note.file_name ?? '',
                        folderName: note.folder_name ?? note.folderName ?? '',
                        lastModified: note.last_modified ?? note.lastModified ?? '',
                        preview: note.preview ?? '',
                        content: note.content ?? undefined
                    }));

                    settleResolve(notes);
                } catch (parseErr) {
                    settleReject(new Error(`Failed to parse Rust search output: ${parseErr.message}. Raw: ${stdout}`));
                }
            });

            const onAbort = () => {
                if (settled) return;

                // Windows 上 child.kill() 会终止子进程；这里额外设置兜底检查，避免 Promise 悬挂。
                if (!child.killed) {
                    child.kill();
                }

                killFallbackTimer = setTimeout(() => {
                    settleReject(new DOMException('Search aborted and process termination timed out', 'AbortError'));
                }, 3000);

                settleReject(new DOMException('Search aborted', 'AbortError'));
            };

            child.once('exit', () => {
                cleanup();
            });

            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener('abort', onAbort, { once: true });
            }

            // 将参数通过 stdin 写入 Rust 进程
            child.stdin.write(JSON.stringify(inputArgs));
            child.stdin.end();
        });
    }

    /**
     * 辅助函数：转义正则特殊字符
     */
    function escapeRegExp(string) {
        return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    /**
     * 传统的 JS Worker 搜索（作为 Fallback）
     */
    async function executeJsFallbackSearch(searchTerms, folder, signal) {
        const checkAbort = () => {
            if (signal.aborted) throw new DOMException('Search aborted', 'AbortError');
        };

        const matchedNotes = [];
        const visitedPaths = new Set();
        let filesToScan = [];

        // 1. 收集所有待扫描文件（利用目录缓存）
        let foldersToSearch = [];
        if (folder) {
            const specificPath = path.join(dailyNoteRootPath, folder);
            if (!isPathSafe(specificPath, dailyNoteRootPath)) throw new Error('Path traversal detected');
            foldersToSearch.push({ name: folder, path: specificPath, depth: 0 });
        } else {
            const entries = await dirCache.getReaddir(dailyNoteRootPath);
            for (const entry of entries) {
                if (entry.isDirectory()) {
                    foldersToSearch.push({ name: entry.name, path: path.join(dailyNoteRootPath, entry.name), depth: 0 });
                }
            }
        }

        for (const dir of foldersToSearch) {
            checkAbort();
            if (dir.depth > SEARCH_CONFIG.MAX_DEPTH) continue;
            
            let realPath;
            try { realPath = await fs.realpath(dir.path); } catch { continue; }
            if (visitedPaths.has(realPath)) continue;
            visitedPaths.add(realPath);

            let entries;
            try { entries = await dirCache.getReaddir(dir.path); } catch { continue; }

            for (const entry of entries) {
                const fullPath = path.join(dir.path, entry.name);
                if (entry.isDirectory() && dir.depth < SEARCH_CONFIG.MAX_DEPTH) {
                    foldersToSearch.push({ name: dir.name, path: fullPath, depth: dir.depth + 1 });
                } else if (entry.isFile()) {
                    const lower = entry.name.toLowerCase();
                    const ext = path.extname(lower).replace('.', '');
                    if (allowedExtensions.length === 0 || allowedExtensions.includes(ext)) {
                        try {
                            const stats = await fs.stat(fullPath);
                            if (stats.size <= SEARCH_CONFIG.MAX_FILE_SIZE) {
                                filesToScan.push({
                                    path: fullPath,
                                    name: entry.name,
                                    folderName: dir.name,
                                    lastModified: stats.mtime.toISOString()
                                });
                            }
                        } catch {}
                    }
                }
            }
        }

        if (filesToScan.length === 0) return [];

        // 2. 使用 Worker Thread 进行并行搜索
        const results = await new Promise((resolve, reject) => {
            const worker = new Worker(path.join(__dirname, 'searchWorker.js'), {
                workerData: {
                    files: filesToScan,
                    searchTerms,
                    previewLength: SEARCH_CONFIG.PREVIEW_LENGTH
                }
            });

            const onAbort = () => {
                worker.terminate();
                reject(new DOMException('Search aborted', 'AbortError'));
            };

            signal.addEventListener('abort', onAbort, { once: true });

            worker.on('message', (data) => {
                signal.removeEventListener('abort', onAbort);
                resolve(data);
            });

            worker.on('error', (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            });

            worker.on('exit', (code) => {
                if (code !== 0) {
                    signal.removeEventListener('abort', onAbort);
                    reject(new Error(`Worker stopped with exit code ${code}`));
                }
            });
        });

        matchedNotes.push(...results);
        matchedNotes.sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));

        if (DEBUG_MODE) {
            console.log(`[Search] Fallback Completed: ${filesToScan.length} files scanned, ${matchedNotes.length} matches`);
        }

        return matchedNotes.slice(0, SEARCH_CONFIG.MAX_RESULTS);
    }

    // ══════════════════════════════════════════════════
    //  带去重、排队、超时、取消的搜索入口
    // ══════════════════════════════════════════════════

    /**
     * @param {string[]} searchTerms
     * @param {string|null} folder
     * @param {AbortSignal} callerSignal - 来自调用方的取消信号（如客户端断开）
     * @returns {Promise<Array>}
     */
    async function queuedSearch(searchTerms, folder, callerSignal) {
        const hash = hashSearchParams(searchTerms, folder);

        // ── 1. 请求去重：如果同样的搜索正在执行，直接复用 ──
        if (inflightSearches.has(hash)) {
            const entry = inflightSearches.get(hash);
            entry.refCount++;
            if (DEBUG_MODE) console.log(`[Search] Reusing inflight: ${hash} (refs: ${entry.refCount})`);

            try {
                return await entry.promise;
            } finally {
                entry.refCount--;
                if (entry.refCount <= 0) {
                    inflightSearches.delete(hash);
                }
            }
        }

        // ── 2. 占位，但用独立的 abort controller ──
        const ac = new AbortController();

        // 如果调用方信号取消，也取消搜索
        const onCallerAbort = () => ac.abort();
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

        // ── 3. 构建搜索 promise（不用 async executor！）──
        const searchPromise = (async () => {
            // 3a. 排队获取槽位（带超时）
            try {
                await searchSemaphore.acquire(SEARCH_CONFIG.QUEUE_WAIT_TIMEOUT_MS, ac.signal);
            } catch (err) {
                throw new Error('Too many concurrent searches, please retry later');
            }

            if (DEBUG_MODE) console.log(`[Search] Acquired slot: ${hash} | ${JSON.stringify(searchSemaphore.stats)}`);

            // 3b. 超时计时器
            const timer = setTimeout(() => ac.abort(), SEARCH_CONFIG.TIMEOUT_MS);

            try {
                return await executeSearch(searchTerms, folder, ac.signal);
            } finally {
                clearTimeout(timer);
                searchSemaphore.release();
                callerSignal?.removeEventListener('abort', onCallerAbort);

                if (DEBUG_MODE) console.log(`[Search] Released slot: ${hash} | ${JSON.stringify(searchSemaphore.stats)}`);
            }
        })();

        // ── 4. 注册去重缓存 ──
        const entry = { promise: searchPromise, refCount: 1 };
        inflightSearches.set(hash, entry);

        try {
            return await searchPromise;
        } finally {
            entry.refCount--;
            if (entry.refCount <= 0) {
                inflightSearches.delete(hash);
            }
        }
    }

    // ══════════════════════════════════════════════════
    //  搜索路由（带客户端断开检测）
    // ══════════════════════════════════════════════════
    router.get('/search', async (req, res) => {
        let { term, folder, limit } = req.query;

        // ── 输入验证 ──
        if (!term || typeof term !== 'string' || term.trim() === '') {
            return res.status(400).json({ error: 'Search term is required.' });
        }

        term = term.trim().substring(0, SEARCH_CONFIG.MAX_SEARCH_TERM_LENGTH);

        let searchTerms = term
            .toLowerCase()
            .split(/\s+/)
            .filter(t => t !== '')
            .slice(0, SEARCH_CONFIG.MAX_KEYWORDS);

        if (searchTerms.length === 0) {
            return res.status(400).json({ error: 'No valid search terms.' });
        }

        if (folder && typeof folder === 'string') {
            folder = folder.trim();
            if (folder.includes('..') || folder.includes('/') || folder.includes('\\')) {
                return res.status(403).json({ error: 'Invalid folder name' });
            }
            if (folder === '') folder = null;
        } else {
            folder = null;
        }

        const maxResults = Math.min(
            parseInt(limit, 10) || SEARCH_CONFIG.MAX_RESULTS,
            SEARCH_CONFIG.MAX_RESULTS
        );

        // ★ 关键：监听客户端断开，自动取消搜索
        const ac = new AbortController();
        const onClose = () => {
            ac.abort();
            if (DEBUG_MODE) console.log('[Search] Client disconnected, aborting search');
        };
        req.on('close', onClose);

        try {
            const notes = await queuedSearch(searchTerms, folder, ac.signal);
            const limited = notes.slice(0, maxResults);

            // 响应前检查连接是否还在
            if (req.destroyed) return;

            res.json({
                notes: limited,
                total: notes.length,
                limited: notes.length > maxResults,
            });
        } catch (err) {
            if (req.destroyed) return; // 客户端已断开，不发响应

            if (err.name === 'AbortError' || ac.signal.aborted) {
                return res.status(499).json({ error: 'Search cancelled' });
            }
            if (err.message.includes('timeout') || err.message.includes('Timeout')) {
                return res.status(504).json({ error: 'Search timed out, try more specific keywords' });
            }
            if (err.message.includes('Too many concurrent')) {
                return res.status(503).json({ error: err.message });
            }
            if (err.code === 'ENOENT') {
                return res.json({ notes: [], total: 0 });
            }

            console.error('[Search] Unexpected error:', err);
            res.status(500).json({ error: 'Search failed', details: err.message });
        } finally {
            req.removeListener('close', onClose);
        }
    });

    // ══════════════════════════════════════════════════
    //  队列状态接口
    // ══════════════════════════════════════════════════
    router.get('/admin/queue-status', (req, res) => {
        res.json({
            ...searchSemaphore.stats,
            inflight: inflightSearches.size,
        });
    });

    // ══════════════════════════════════════════════════
    //  以下为其他路由（folders / folder / note / move / delete 等）
    // ══════════════════════════════════════════════════

    // GET /folders - 获取所有文件夹
    router.get('/folders', async (req, res) => {
        try {
            await fs.access(dailyNoteRootPath);
            const entries = await fs.readdir(dailyNoteRootPath, { withFileTypes: true });

            const folders = [];
            for (const entry of entries) {
                if (entry.isDirectory()) {
                    const folderPath = path.join(dailyNoteRootPath, entry.name);
                    if (!(await isSymlink(folderPath))) {
                        folders.push(entry.name);
                    }
                }
            }
            res.json({ folders });
        } catch (error) {
            if (error.code === 'ENOENT') {
                res.json({ folders: [] });
            } else {
                res.status(500).json({ error: 'Failed to list folders', details: error.message });
            }
        }
    });

    // GET /folder/:folderName - 获取文件夹内的笔记
    router.get('/folder/:folderName', async (req, res) => {
        const folderName = req.params.folderName;
        const specificFolderPath = path.join(dailyNoteRootPath, folderName);

        if (!isPathSafe(specificFolderPath, dailyNoteRootPath)) {
            return res.status(403).json({ error: 'Invalid folder path' });
        }

        try {
            if (await isSymlink(specificFolderPath)) {
                return res.status(403).json({ error: 'Cannot access symbolic link folders' });
            }

            await fs.access(specificFolderPath);
            const files = await fs.readdir(specificFolderPath);
            const noteFiles = files.filter(file => {
                const ext = path.extname(file).replace('.', '').toLowerCase();
                return allowedExtensions.length === 0 || allowedExtensions.includes(ext);
            });

            const notes = await Promise.all(noteFiles.map(async (file) => {
                const filePath = path.join(specificFolderPath, file);
                if (await isSymlink(filePath)) return null;

                const stats = await fs.stat(filePath);
                let preview = '';
                try {
                    if (stats.size <= SEARCH_CONFIG.MAX_FILE_SIZE) {
                        const content = await fs.readFile(filePath, 'utf-8');
                        preview = content.substring(0, SEARCH_CONFIG.PREVIEW_LENGTH)
                            .replace(/\n/g, ' ') +
                            (content.length > SEARCH_CONFIG.PREVIEW_LENGTH ? '...' : '');
                    } else {
                        preview = '[文件过大，无法预览]';
                    }
                } catch {
                    preview = '[无法加载预览]';
                }
                return {
                    name: file,
                    lastModified: stats.mtime.toISOString(),
                    preview: preview
                };
            }));

            const validNotes = notes.filter(n => n !== null);
            validNotes.sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));
            res.json({ notes: validNotes });

        } catch (error) {
            if (error.code === 'ENOENT') {
                res.status(404).json({ error: `Folder '${folderName}' not found.` });
            } else {
                res.status(500).json({ error: `Failed to list notes`, details: error.message });
            }
        }
    });

    // GET /note/:folderName/:fileName - 获取笔记内容
    router.get('/note/:folderName/:fileName', async (req, res) => {
        const { folderName, fileName } = req.params;
        const filePath = path.join(dailyNoteRootPath, folderName, fileName);

        if (!isPathSafe(filePath, dailyNoteRootPath)) {
            return res.status(403).json({ error: 'Invalid file path' });
        }

        try {
            if (await isSymlink(filePath)) {
                return res.status(403).json({ error: 'Cannot read symbolic link files' });
            }
            const content = await fs.readFile(filePath, 'utf-8');
            res.json({ content });
        } catch (error) {
            if (error.code === 'ENOENT') {
                res.status(404).json({ error: 'File not found' });
            } else {
                res.status(500).json({ error: 'Failed to read file', details: error.message });
            }
        }
    });

    // POST /note/:folderName/:fileName - 保存笔记 (支持重命名与内容同时修改)
    router.post('/note/:folderName/:fileName', async (req, res) => {
        const { folderName, fileName } = req.params;
        let { content, newFileName } = req.body;
        if (reserved(folderName)) return linkOnly(res);

        if (typeof content !== 'string') {
            return res.status(400).json({ error: 'Invalid request body' });
        }

        if (folderName.includes('..') || fileName.includes('..') ||
            folderName.includes('/') || fileName.includes('/') ||
            folderName.includes('\\') || fileName.includes('\\')) {
            return res.status(403).json({ error: 'Invalid folder or file name' });
        }

        const targetFolderPath = path.join(dailyNoteRootPath, folderName);
        const oldFilePath = path.join(targetFolderPath, fileName);

        if (!isPathSafe(oldFilePath, dailyNoteRootPath)) {
            return res.status(403).json({ error: 'Invalid file path' });
        }

        // 处理新文件名逻辑
        let actualNewFileName = fileName;
        let isRename = false;

        if (typeof newFileName === 'string' && newFileName.trim()) {
            let cleanNewName = newFileName.trim();

            // 1. 判断新名字是否已经以白名单扩展名（如 .txt / .md）结尾
            const hasValidExt = allowedExtensions.some(ext => cleanNewName.toLowerCase().endsWith(`.${ext}`));
            if (!hasValidExt) {
                // 2. 新名字未带合法扩展名时：优先寻找原文件名中的合法扩展名；若原文件也无合法扩展名，兜底采用 .txt
                const matchedOldExt = allowedExtensions.find(ext => fileName.toLowerCase().endsWith(`.${ext}`));
                const validExtToAppend = matchedOldExt ? `.${matchedOldExt}` : (allowedExtensions[0] ? `.${allowedExtensions[0]}` : '.txt');
                cleanNewName += validExtToAppend;
            }

            if (cleanNewName.includes('..') || cleanNewName.includes('/') || cleanNewName.includes('\\')) {
                return res.status(403).json({ error: 'Invalid new file name' });
            }

            if (cleanNewName !== fileName) {
                actualNewFileName = cleanNewName;
                isRename = true;
            }
        }

        const newFilePath = path.join(targetFolderPath, actualNewFileName);
        if (!isPathSafe(newFilePath, dailyNoteRootPath)) {
            return res.status(403).json({ error: 'Invalid new file path' });
        }

        try {
            const mutationKey = isRename
                ? `rename-save:${folderName}/${fileName}->${actualNewFileName}`
                : `save:${folderName}/${fileName}`;

            const result = await executeFileMutation(
                mutationKey,
                async () => {
                    await assertSafePath(dailyNoteRootPath, oldFilePath);
                    await assertSafePath(dailyNoteRootPath, newFilePath);
                    await fs.mkdir(targetFolderPath, { recursive: true });

                    if (isRename) {
                        // 检查新目标文件是否已存在（防止冲突静默覆盖已有日记）
                        try {
                            await fs.access(newFilePath);
                            const err = new Error(`文件 "${actualNewFileName}" 已存在，请使用其他名称`);
                            err.code = 'EEXIST';
                            throw err;
                        } catch (err) {
                            if (err.code !== 'ENOENT') throw err;
                        }

                        // 1. 写入新文件（内容是最新编辑的 content）
                        await fs.writeFile(newFilePath, content, { encoding: 'utf-8', flag: 'wx' });

                        // 2. 物理删除旧文件
                        try {
                            await fs.unlink(oldFilePath);
                        } catch (unlinkErr) {
                            if (unlinkErr.code !== 'ENOENT') throw unlinkErr;
                        }

                        dirCache.invalidate(targetFolderPath);
                        return {
                            status: 'success',
                            mutationPaths: {
                                upserts: [newFilePath],
                                deletes: [oldFilePath],
                            },
                            response: {
                                message: 'Saved and renamed successfully',
                                savedFileName: actualNewFileName,
                            },
                        };
                    } else {
                        // 未重命名：原位覆写
                        await fs.writeFile(oldFilePath, content, 'utf-8');
                        dirCache.invalidate(targetFolderPath);
                        return {
                            status: 'success',
                            mutationPaths: {
                                upserts: [oldFilePath],
                                deletes: [],
                            },
                            response: {
                                message: 'Saved successfully',
                                savedFileName: fileName,
                            },
                        };
                    }
                }
            );
            res.json(result.response);
        } catch (error) {
            const status = error.status || (error.code === 'EEXIST' || error.message.includes('已存在') ? 409 : 500);
            res.status(status).json({ error: 'Failed to save file', details: error.message });
        }
    });

    // POST /move - 移动笔记
    router.post('/move', async (req, res) => {
        const { sourceNotes, targetFolder } = req.body;

        if (!Array.isArray(sourceNotes) || typeof targetFolder !== 'string') {
            return res.status(400).json({ error: 'Invalid request body' });
        }

        if (targetFolder.includes('..') || targetFolder.includes('/') || targetFolder.includes('\\')) {
            return res.status(403).json({ error: 'Invalid target folder name' });
        }

        if (reserved(targetFolder) || sourceNotes.some(n=>reserved(n?.folder,n?.file) || reserved(n?.folder) || reserved(targetFolder,n?.file))) return linkOnly(res);
        const results = { moved: [], errors: [] };
        const targetFolderPath = path.join(dailyNoteRootPath, targetFolder);

        if (!isPathSafe(targetFolderPath, dailyNoteRootPath)) {
            return res.status(403).json({ error: 'Invalid target folder path' });
        }

        try {
            const result = await executeFileMutation(
                `move:${sourceNotes.length}:${targetFolder}`,
                async () => {
                    const upserts = [];
                    const deletes = [];
                    await assertSafePath(dailyNoteRootPath, targetFolderPath);
                    await fs.mkdir(targetFolderPath, { recursive: true });
                    dirCache.invalidate(targetFolderPath);
                    for (const note of sourceNotes) {
                        if (
                            !note
                            || typeof note.folder !== 'string'
                            || typeof note.file !== 'string'
                            || note.folder.includes('..')
                            || note.file.includes('..')
                        ) {
                            results.errors.push({
                                note: `${note?.folder || ''}/${note?.file || ''}`,
                                error: 'Invalid path'
                            });
                            continue;
                        }

                        const sourceFilePath = path.join(dailyNoteRootPath, note.folder, note.file);
                        const destinationFilePath = path.join(targetFolderPath, note.file);

                        if (!isPathSafe(sourceFilePath, dailyNoteRootPath) || !isPathSafe(destinationFilePath, dailyNoteRootPath)) {
                            results.errors.push({ note: `${note.folder}/${note.file}`, error: 'Invalid path' });
                            continue;
                        }

                        try {
                            resolveSafePath(dailyNoteRootPath, note.folder, { singleSegment: true });
                            resolveSafePath(dailyNoteRootPath, note.file, { singleSegment: true });
                            await assertSafePath(dailyNoteRootPath, sourceFilePath);
                            await assertSafePath(dailyNoteRootPath, destinationFilePath);
                            await fs.access(sourceFilePath);
                            try {
                                await fs.access(destinationFilePath);
                                results.errors.push({
                                    note: `${note.folder}/${note.file}`,
                                    error: `File already exists at destination '${targetFolder}/${note.file}'. Move aborted for this file.`
                                });
                                continue;
                            } catch {
                                // 目标不存在，可以移动
                            }

                            await fs.rename(sourceFilePath, destinationFilePath);
                            dirCache.invalidate(path.dirname(sourceFilePath));
                            upserts.push(destinationFilePath);
                            deletes.push(sourceFilePath);
                            results.moved.push(`${note.folder}/${note.file} to ${targetFolder}/${note.file}`);
                        } catch (error) {
                            if (error.code === 'ENOENT') {
                                results.errors.push({ note: `${note.folder}/${note.file}`, error: 'Source file not found.' });
                            } else {
                                results.errors.push({ note: `${note.folder}/${note.file}`, error: error.message });
                            }
                        }
                    }
                    const message = `Moved ${results.moved.length} note(s). ${results.errors.length > 0 ? `Encountered ${results.errors.length} error(s).` : ''}`;
                    return {
                        status: results.errors.length > 0 ? 'partial' : 'success',
                        mutationPaths: { upserts, deletes },
                        response: {
                            message,
                            moved: results.moved,
                            errors: results.errors,
                        },
                    };
                }
            );
            res.json(result.response);
        } catch (error) {
            res.status(error.status || 500).json({ error: 'Move operation failed', details: error.message });
        }
    });

    // POST /delete-batch - 批量删除
    router.post('/delete-batch', async (req, res) => {
        const { notesToDelete } = req.body;
        if (!Array.isArray(notesToDelete)) {
            return res.status(400).json({ error: 'Invalid request body' });
        }

        if (notesToDelete.some(n=>reserved(n?.folder,n?.file) || reserved(n?.folder))) return linkOnly(res);
        const results = { deleted: [], errors: [] };
        try {
            const result = await executeFileMutation(
                `delete-batch:${notesToDelete.length}`,
                async () => {
                    const deletes = [];
                    for (const note of notesToDelete) {
                        if (
                            !note
                            || typeof note.folder !== 'string'
                            || typeof note.file !== 'string'
                        ) {
                            results.errors.push({
                                note: `${note?.folder || ''}/${note?.file || ''}`,
                                error: 'Invalid path'
                            });
                            continue;
                        }

                        const filePath = path.join(dailyNoteRootPath, note.folder, note.file);
                        if (!isPathSafe(filePath, dailyNoteRootPath)) {
                            results.errors.push({ note: `${note.folder}/${note.file}`, error: 'Invalid path' });
                            continue;
                        }

                        try {
                            resolveSafePath(dailyNoteRootPath, note.folder, { singleSegment: true });
                            resolveSafePath(dailyNoteRootPath, note.file, { singleSegment: true });
                            await assertSafePath(dailyNoteRootPath, filePath);
                            await fs.unlink(filePath);
                            dirCache.invalidate(path.dirname(filePath));
                            deletes.push(filePath);
                            results.deleted.push(`${note.folder}/${note.file}`);
                        } catch (error) {
                            results.errors.push({ note: `${note.folder}/${note.file}`, error: error.message });
                        }
                    }
                    return {
                        status: results.errors.length > 0 ? 'partial' : 'success',
                        mutationPaths: { upserts: [], deletes },
                        response: results,
                    };
                }
            );
            res.json(result.response);
        } catch (error) {
            res.status(500).json({ error: 'Delete operation failed', details: error.message });
        }
    });

    // POST /folder/delete - 删除空文件夹
    router.post('/folder/delete', async (req, res) => {
        const { folderName } = req.body;
        if (typeof folderName !== 'string' || !folderName) return res.status(400).json({ error: 'Folder name required' });
        if (reserved(folderName)) return linkOnly(res);

        const targetFolderPath = path.join(dailyNoteRootPath, folderName);
        if (!isPathSafe(targetFolderPath, dailyNoteRootPath) || targetFolderPath === path.resolve(dailyNoteRootPath)) {
            return res.status(403).json({ error: 'Forbidden' });
        }

        try {
            const result = await executeFileMutation(
                `delete-folder:${folderName}`,
                async () => {
                    await assertSafePath(dailyNoteRootPath, targetFolderPath);
                    await fs.access(targetFolderPath);

                    const files = await fs.readdir(targetFolderPath);
                    if (files.length > 0) {
                        return {
                            status: 'rejected',
                            responseStatus: 400,
                            response: {
                                error: `Folder '${folderName}' is not empty.`,
                                message: '为了安全起见，非空文件夹禁止删除。请先删除或移动其中的所有内容。'
                            },
                        };
                    }

                    await fs.rmdir(targetFolderPath);
                    dirCache.invalidate(dailyNoteRootPath);
                    dirCache.invalidate(targetFolderPath);
                    return {
                        status: 'success',
                        mutationPaths: { upserts: [], deletes: [] },
                        responseStatus: 200,
                        response: {
                            message: `Empty folder '${folderName}' has been deleted successfully.`
                        },
                    };
                }
            );
            res.status(result.responseStatus).json(result.response);
        } catch (error) {
            if (error.code === 'ENOENT') {
                res.status(404).json({ error: `Folder '${folderName}' not found.` });
            } else {
                res.status(error.status || 500).json({ error: `Failed to delete folder ${folderName}`, details: error.message });
            }
        }
    });

    // POST /associative-discovery - 联想追溯
    router.post('/associative-discovery', async (req, res) => {
        const { sourceFilePath, k, range, tagBoost } = req.body;

        if (!sourceFilePath) {
            return res.status(400).json({ error: 'sourceFilePath is required' });
        }

        // 安全检查
        const fullPath = path.join(dailyNoteRootPath, sourceFilePath);
        if (!isPathSafe(fullPath, dailyNoteRootPath)) {
            return res.status(403).json({ error: 'Invalid file path' });
        }

        try {
            const associativeDiscovery = require('../modules/associativeDiscovery');

            // 🌟 Wave v8: tagBoost 支持 "0.6+" 语法，保留字符串透传到底层
            let parsedTagBoost;
            if (typeof tagBoost === 'string' && tagBoost.trim().endsWith('+')) {
                // "0.6+" → 保留原始字符串交给 KBM.search 解析
                parsedTagBoost = tagBoost.trim();
            } else {
                parsedTagBoost = parseFloat(tagBoost) || 0.15;
            }

            const result = await associativeDiscovery.discover({
                sourceFilePath,
                k: parseInt(k) || 10,
                range: Array.isArray(range) ? range : [],
                tagBoost: parsedTagBoost
            });

            res.json(result);
        } catch (error) {
            console.error('[AssociativeDiscovery] Error:', error);
            res.status(500).json({ 
                error: '联想追溯失败', 
                details: error.message 
            });
        }
    });

    return router;
};