'use strict';
// 共享多模态读取：文本 / 文档提取 / 图片音视频 data URL，
// 输出标准 OpenAI content part（text + image_url），可被任意插件直接返回给 AI。

const fs = require('fs').promises;
const path = require('path');
const { detectEncoding, applyLineRangeToContent, formatFileSize, markdownFence, languageOf, numberLines, splitLines } = require('./text');
const { isBinaryExtension, readBinaryAsContent } = require('./binaryReader');

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a']);
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov']);
const DOC_EXT = new Set(['.pdf', '.docx', '.xlsx', '.xls', '.csv']);

function mediaKind(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (IMAGE_EXT.has(ext)) return 'image';
    if (AUDIO_EXT.has(ext)) return 'audio';
    if (VIDEO_EXT.has(ext)) return 'video';
    if (DOC_EXT.has(ext)) return 'document';
    if (isBinaryExtension(ext)) return 'binary';
    return 'text';
}

function sniffImageMime(buffer, fallbackMime = 'application/octet-stream') {
    if (Buffer.isBuffer(buffer) && buffer.length >= 4) {
        if (buffer.length >= 8 &&
            buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47 &&
            buffer[4] === 0x0D && buffer[5] === 0x0A && buffer[6] === 0x1A && buffer[7] === 0x0A) {
            return 'image/png';
        }
        if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
            return 'image/jpeg';
        }
        if (buffer.length >= 6 &&
            buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38 &&
            (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61) {
            return 'image/gif';
        }
        if (buffer.length >= 12 &&
            buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
            buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
            return 'image/webp';
        }
    }
    return fallbackMime;
}

function mimeOf(filePath, kind, buffer) {
    const ext = path.extname(filePath).toLowerCase().slice(1);
    if (kind === 'image') return sniffImageMime(buffer, `image/${ext === 'jpg' ? 'jpeg' : ext}`);
    if (kind === 'audio') return `audio/${ext === 'mp3' ? 'mpeg' : ext}`;
    return `video/${ext}`;
}

async function extractDocumentText(filePath, buffer) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.pdf') {
        const pdf = require('pdf-parse');
        return (await pdf(buffer)).text;
    }
    if (ext === '.docx') {
        const mammoth = require('mammoth');
        return (await mammoth.extractRawText({ buffer })).value;
    }
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.Workbook();
    if (ext === '.csv') {
        const { Readable } = require('stream');
        await workbook.csv.read(Readable.from([buffer]));
    } else {
        await workbook.xlsx.load(buffer);
    }
    let out = '';
    workbook.eachSheet(sheet => {
        out += `--- Sheet: ${sheet.name} ---\n`;
        sheet.eachRow({ includeEmpty: true }, row => {
            out += row.values.slice(1).join('\t') + '\n';
        });
    });
    return out;
}

/**
 * 读取单个文件为原始结构（不做 markdown 渲染）。
 * @returns {Promise<{kind, fileName, size, lastModified, text?, dataUrl?, encodingInfo?, lines?}>}
 */
async function readFileRaw(filePath, options = {}) {
    const { encoding = 'utf8', lines, maxFileSize = 20 * 1024 * 1024 } = options;
    const stats = await fs.stat(filePath);
    if (stats.isDirectory()) throw new Error(`'${filePath}' is a directory, not a file.`);
    if (stats.size > maxFileSize) {
        throw new Error(`File too large: ${formatFileSize(stats.size)} exceeds limit of ${formatFileSize(maxFileSize)}`);
    }
    const buffer = await fs.readFile(filePath);
    const kind = mediaKind(filePath);
    const base = {
        kind,
        fileName: path.basename(filePath),
        size: stats.size,
        sizeFormatted: formatFileSize(stats.size),
        lastModified: stats.mtime.toISOString(),
    };

    if (kind === 'image' || kind === 'audio' || kind === 'video') {
        return { ...base, dataUrl: `data:${mimeOf(filePath, kind, buffer)};base64,${buffer.toString('base64')}` };
    }

    let text;
    let encodingInfo = null;
    if (kind === 'document') {
        text = await extractDocumentText(filePath, buffer);
    } else {
        encodingInfo = detectEncoding(buffer);
        text = buffer.toString(encoding);
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    }
    const sliced = applyLineRangeToContent(text, lines);
    return { ...base, text: sliced.content, lines: sliced.lines, encodingInfo };
}

/**
 * 读取单个文件为 AI 友好的 content part 数组。
 * 文本以带语言标签的 fence 输出；withLineNumbers=true 时每行带 `N | ` 前缀。
 */
async function readFileAsContent(filePath, options = {}) {
    const kind = mediaKind(filePath);
    if (kind === 'binary') {
        const stats = await fs.stat(filePath);
        if (stats.size > (options.maxFileSize || 20 * 1024 * 1024)) {
            throw new Error(`File too large: ${formatFileSize(stats.size)} exceeds limit of ${formatFileSize(options.maxFileSize || 20 * 1024 * 1024)}`);
        }
        const buffer = await fs.readFile(filePath);
        return await readBinaryAsContent(filePath, buffer, { ...options, fileSizeBytes: stats.size });
    }

    const raw = await readFileRaw(filePath, options);
    const displayPath = options.displayPath || filePath;
    let header = `#### ${displayPath} (${raw.sizeFormatted})`;
    const parts = [];

    if (raw.dataUrl) {
        if (options.lines) header += `\n- 已跳过行范围：${raw.kind} 文件不支持 lines`;
        parts.push({ type: 'text', text: header });
        parts.push({ type: 'image_url', image_url: { url: raw.dataUrl } });
        return { parts, raw };
    }
    let body = raw.text;
    let startLine = 1;
    if (raw.lines) {
        header += `\n- 行范围：${raw.lines.actualStart}-${raw.lines.actualEnd}/${raw.lines.totalLines}`;
        startLine = Math.max(raw.lines.actualStart, 1);
    } else if (raw.kind === 'text') {
        header += `\n- 总行数：${splitLines(raw.text).lines.length}`;
    }
    if (options.withLineNumbers && raw.kind === 'text') {
        body = numberLines(raw.text === '' ? [] : raw.text.split('\n'), startLine);
    }
    parts.push({ type: 'text', text: `${header}\n\n${markdownFence(body, raw.kind === 'text' ? languageOf(filePath) : 'text')}` });
    return { parts, raw };
}

/**
 * 批量读取（多模态）。超出文件数或总字节上限的文件不读取，但列出清单供 AI 分批继续。
 * @param {Array<{absPath:string, displayPath?:string, lines?:string}>} files 每个文件可单独指定行范围
 */
async function readFilesAsContent(files, options = {}) {
    const { maxFiles = 20, maxTotalBytes = 30 * 1024 * 1024 } = options;
    const parts = [];
    const read = [];
    const skipped = [];
    const failed = [];
    let totalBytes = 0;

    for (const file of files) {
        const label = file.displayPath || file.absPath;
        if (read.length >= maxFiles) {
            skipped.push({ path: label, reason: `超出单批文件数上限 ${maxFiles}` });
            continue;
        }
        try {
            const stats = await fs.stat(file.absPath);
            if (totalBytes + stats.size > maxTotalBytes) {
                skipped.push({ path: label, reason: `超出单批总大小上限 ${formatFileSize(maxTotalBytes)}` });
                continue;
            }
            const { parts: fileParts, raw } = await readFileAsContent(file.absPath, {
                ...options,
                displayPath: label,
                lines: file.lines !== undefined && file.lines !== '' ? file.lines : options.lines,
            });
            totalBytes += raw.size;
            parts.push(...fileParts);
            read.push({ path: label, kind: raw.kind, size: raw.size });
        } catch (error) {
            failed.push({ path: label, error: error.message });
        }
    }

    const tail = [];
    if (skipped.length) {
        tail.push(`### 未读取（请分批继续）\n${skipped.map(s => `- ${s.path}：${s.reason}`).join('\n')}`);
    }
    if (failed.length) {
        tail.push(`### 读取失败\n${failed.map(f => `- ${f.path}：${f.error}`).join('\n')}`);
    }
    if (tail.length) parts.push({ type: 'text', text: tail.join('\n\n') });

    return { parts, read, skipped, failed, totalBytes };
}

module.exports = {
    mediaKind,
    mimeOf,
    sniffImageMime,
    readFileRaw,
    readFileAsContent,
    readFilesAsContent,
};