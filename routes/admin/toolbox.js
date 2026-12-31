const express = require('express');
const fs = require('fs').promises;
const path = require('path');
const { resolveSafePath } = require('../../modules/safeFilePath');

module.exports = function(options) {
    const router = express.Router();
    const { tvsDirPath } = options;
    const TOOLBOX_MAP_FILE = path.join(__dirname, '..', '..', 'toolbox_map.json');
    const TVSTXT_DIR_PATH = tvsDirPath;
    const TOOLBOX_ALIAS_REGEX = /^[A-Za-z0-9_]+$/;

    function isPathInsideRoot(targetPath, rootPath) {
        const resolvedTarget = path.resolve(targetPath);
        const resolvedRoot = path.resolve(rootPath);
        return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
    }

    async function safeResolveUnderTVSTxt(relativePath = '') {
        // Toolbox links are local, administrator-managed mounts; validate the logical path.
        return resolveSafePath(TVSTXT_DIR_PATH, relativePath);
    }

    function normalizeToolboxMap(rawMap) {
        if (!rawMap || typeof rawMap !== 'object') return {};
        const normalized = {};
        for (const [alias, rawValue] of Object.entries(rawMap)) {
            if (typeof rawValue === 'string') {
                normalized[alias] = { file: rawValue, description: '', foldEnabled: true };
            } else if (rawValue && typeof rawValue === 'object') {
                normalized[alias] = {
                    file: typeof rawValue.file === 'string' ? rawValue.file : '',
                    foldEnabled: rawValue.foldEnabled !== false,
                    description: typeof rawValue.description === 'string' ? rawValue.description : ''
                };
            }
        }
        return normalized;
    }

    function serializeToolboxMap(normalizedMap) {
        const serialized = {};
        for (const [alias, value] of Object.entries(normalizedMap || {})) {
            if (!value || typeof value !== 'object') continue;
            const file = typeof value.file === 'string' ? value.file.replace(/\\/g, '/') : '';
            const description = typeof value.description === 'string' ? value.description.trim() : '';
            if (!file) continue;
            serialized[alias] = { file, description, foldEnabled: value.foldEnabled !== false };
        }
        return serialized;
    }

    function buildFolderStructureFromFiles(files) {
        const root = {};
        for (const filePath of files) {
            const segments = filePath.split('/').filter(Boolean);
            let current = root;
            for (let i = 0; i < segments.length; i += 1) {
                const segment = segments[i];
                const isLast = i === segments.length - 1;
                if (isLast) {
                    current[segment] = { type: 'file', path: filePath };
                } else {
                    if (!current[segment] || current[segment].type !== 'folder') {
                        current[segment] = { type: 'folder', children: {} };
                    }
                    current = current[segment].children;
                }
            }
        }
        return root;
    }

    async function scanTVSTxtFiles() {
        await fs.mkdir(TVSTXT_DIR_PATH, { recursive: true });
        const results = [];
        async function walk(currentDir, relativePrefix = '', ancestors = new Set()) {
            const realDir = await fs.realpath(currentDir);
            if (ancestors.has(realDir)) return;
            const nextAncestors = new Set(ancestors).add(realDir);
            const entries = await fs.readdir(currentDir, { withFileTypes: true });
            for (const entry of entries) {
                const entryAbsolutePath = path.join(currentDir, entry.name);
                const entryRelativePath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
                let stat = entry;
                if (entry.isSymbolicLink()) {
                    try {
                        stat = await fs.stat(entryAbsolutePath);
                    } catch (error) {
                        if (error.code === 'ENOENT' || error.code === 'ELOOP') continue;
                        throw error;
                    }
                }
                if (stat.isDirectory()) {
                    await walk(entryAbsolutePath, entryRelativePath, nextAncestors);
                    continue;
                }
                if (!stat.isFile()) continue;
                const lower = entry.name.toLowerCase();
                if (lower.endsWith('.txt') || lower.endsWith('.md')) {
                    results.push(entryRelativePath.replace(/\\/g, '/'));
                }
            }
        }
        await walk(TVSTXT_DIR_PATH);
        results.sort((a, b) => a.localeCompare(b));
        return {
            files: results,
            folderStructure: buildFolderStructureFromFiles(results)
        };
    }

    // GET toolbox map
    router.get('/toolbox/map', async (req, res) => {
        try {
            const content = await fs.readFile(TOOLBOX_MAP_FILE, 'utf-8');
            res.json(normalizeToolboxMap(JSON.parse(content)));
        } catch (error) {
            if (error.code === 'ENOENT') res.json({});
            else res.status(error.status || 500).json({ error: 'Failed to read toolbox map file', details: error.message });
        }
    });

    // POST save toolbox map
    router.post('/toolbox/map', async (req, res) => {
        const payload = req.body;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return res.status(400).json({ error: 'Invalid request body.' });
        }
        try {
            const normalized = normalizeToolboxMap(payload);
            const validated = {};
            for (const [alias, value] of Object.entries(normalized)) {
                if (!alias || !TOOLBOX_ALIAS_REGEX.test(alias)) {
                    return res.status(400).json({ error: `Invalid alias '${alias}'.` });
                }
                const { file, description, foldEnabled } = value;
                if (typeof file !== 'string' || !file.trim()) {
                    return res.status(400).json({ error: `Invalid file for alias '${alias}'.` });
                }
                const absolute = await safeResolveUnderTVSTxt(file);
                if (!isPathInsideRoot(absolute, TVSTXT_DIR_PATH)) {
                    return res.status(400).json({ error: `Invalid file path for alias '${alias}'.` });
                }
                validated[alias] = { file: file.replace(/\\/g, '/'), description: description || '', foldEnabled };
            }
            await fs.writeFile(TOOLBOX_MAP_FILE, JSON.stringify(serializeToolboxMap(validated), null, 2), 'utf-8');
            try {
                const toolboxManager = require('../../modules/toolboxManager');
                if (toolboxManager && typeof toolboxManager.loadMap === 'function') await toolboxManager.loadMap();
            } catch (e) {}
            res.json({ message: 'Toolbox map saved successfully.' });
        } catch (error) {
            res.status(error.status || 500).json({ error: 'Failed to write toolbox map file', details: error.message });
        }
    });

    // GET toolbox files
    router.get('/toolbox/files', async (req, res) => {
        try {
            const result = await scanTVSTxtFiles();
            res.json(result);
        } catch (error) {
            res.status(error.status || 500).json({ error: 'Failed to list toolbox files', details: error.message });
        }
    });

    // GET toolbox file content
    router.get('/toolbox/file/:encodedPath', async (req, res) => {
        try {
            const decodedPath = req.params.encodedPath || '';
            const lower = decodedPath.toLowerCase();
            if (!lower.endsWith('.txt') && !lower.endsWith('.md')) {
                return res.status(400).json({ error: 'Invalid file name.' });
            }
            const filePath = await safeResolveUnderTVSTxt(decodedPath);
            const content = await fs.readFile(filePath, 'utf-8');
            res.json({ content });
        } catch (error) {
            if (error.code === 'ENOENT') res.status(404).json({ error: 'Toolbox file not found.' });
            else res.status(error.status || 500).json({ error: 'Failed to read toolbox file', details: error.message });
        }
    });

    // POST save toolbox file content
    router.post('/toolbox/file/:encodedPath', async (req, res) => {
        const { content } = req.body;
        if (typeof content !== 'string') return res.status(400).json({ error: 'Invalid request body.' });
        try {
            const decodedPath = req.params.encodedPath || '';
            const lower = decodedPath.toLowerCase();
            if (!lower.endsWith('.txt') && !lower.endsWith('.md')) {
                return res.status(400).json({ error: 'Invalid file name.' });
            }
            const filePath = await safeResolveUnderTVSTxt(decodedPath);
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(filePath, content, 'utf-8');
            try {
                const toolboxManager = require('../../modules/toolboxManager');
                if (toolboxManager && toolboxManager.contentCache instanceof Map) {
                    const resolvedFilePath = path.resolve(TVSTXT_DIR_PATH, decodedPath);
                    toolboxManager.contentCache.delete(resolvedFilePath);
                }
            } catch (e) {}
            res.json({ message: 'Toolbox file saved successfully.' });
        } catch (error) {
            res.status(error.status || 500).json({ error: 'Failed to save toolbox file', details: error.message });
        }
    });

    // POST create new toolbox file
    router.post('/toolbox/new-file', async (req, res) => {
        const { fileName, folderPath } = req.body;
        if (!fileName || typeof fileName !== 'string' || !fileName.trim()) {
            return res.status(400).json({ error: 'Invalid fileName.' });
        }
        let finalFileName = fileName.trim();
        if (!/\.(txt|md)$/i.test(finalFileName)) finalFileName = `${finalFileName}.txt`;
        try {
            resolveSafePath(TVSTXT_DIR_PATH, finalFileName, { singleSegment: true });
            const targetDir = resolveSafePath(TVSTXT_DIR_PATH, folderPath ?? '', { allowRoot: true });
            const targetRelativePath = path.relative(TVSTXT_DIR_PATH, path.join(targetDir, finalFileName));
            const targetFilePath = await safeResolveUnderTVSTxt(targetRelativePath);
            await fs.mkdir(targetDir, { recursive: true });
            await fs.writeFile(targetFilePath, '', { encoding: 'utf-8', flag: 'wx' });
            res.json({ message: `Toolbox file '${finalFileName}' created successfully.` });
        } catch (error) {
            if (error.code === 'EEXIST') res.status(409).json({ error: `File '${finalFileName}' already exists.` });
            else res.status(error.status || 500).json({ error: 'Failed to create toolbox file', details: error.message });
        }
    });

    // DELETE toolbox file
    router.delete('/toolbox/file/:encodedPath', async (req, res) => {
        const decodedPath = req.params.encodedPath || '';
        const lower = decodedPath.toLowerCase();
        if (!lower.endsWith('.txt') && !lower.endsWith('.md')) {
            return res.status(400).json({ error: 'Invalid file name.' });
        }
        try {
            const filePath = await safeResolveUnderTVSTxt(decodedPath);
            await fs.unlink(filePath);
            try {
                const toolboxManager = require('../../modules/toolboxManager');
                if (toolboxManager && toolboxManager.contentCache instanceof Map) {
                    toolboxManager.contentCache.delete(filePath);
                }
            } catch (e) {}
            res.json({ message: 'Toolbox file deleted successfully.' });
        } catch (error) {
            if (error.code === 'ENOENT') res.status(404).json({ error: 'File not found.' });
            else res.status(error.status || 500).json({ error: 'Failed to delete toolbox file', details: error.message });
        }
    });

    return router;
};
