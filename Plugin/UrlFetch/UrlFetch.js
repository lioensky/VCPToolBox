#!/usr/bin/env node
const path = require('path');
// Plugin configuration is local to this module; never mutate the server's process.env.
const dotenv = require('dotenv');
const fsSync = require('fs');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const AnonymizeUAPlugin = require('puppeteer-extra-plugin-anonymize-ua');
const stdin = require('process').stdin;
const fs = require('fs/promises');
const { v4: uuidv4 } = require('uuid');
const { Readability } = require('@mozilla/readability');
const { JSDOM } = require('jsdom');
const { PDFParse } = require('pdf-parse');
const https = require('https');
const http = require('http');
const browserRuntimeManager = require('../../modules/browserRuntimeManager.js');
const { extractHtml, preparePage, extractPage } = require('./pageExtraction.js');
const { BrowserPool } = require('./browserPool.js');
const { decompressHttpBuffer, decodeTextBuffer, assertReadableText } = require('./httpResponseDecoder.js');
const { AsyncLocalStorage } = require('node:async_hooks');
const requestScope = new AsyncLocalStorage();
let pagePool = new BrowserPool();
let serviceStopped = false;
const activeRequests = new Set();
function checkCancelled() {
    const signal = requestScope.getStore()?.signal;
    if (signal?.aborted) throw signal.reason || new Error('UrlFetch 请求已取消');
}

// 图片扩展名常量
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.svg', '.ico', '.tiff', '.tif'];
const MIME_MAP = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.bmp': 'image/bmp', '.webp': 'image/webp',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.tiff': 'image/tiff', '.tif': 'image/tiff'
};

// --- Configuration (from environment variables set by Plugin.js) ---
let PROJECT_BASE_PATH, SERVER_PORT, IMAGESERVER_IMAGE_KEY, VAR_HTTP_URL, VAR_HTTPS_URL, USE_PUBLIC_URL, JINA_API_KEY;
let JINA_READER_TIMEOUT_MS, DIRECT_FETCH_TIMEOUT_MS, DIRECT_FETCH_MAX_BYTES, PDF_FETCH_MAX_BYTES;
let KNOWLEDGE_BASE_DIR, URLFETCH_PERSISTENT_PROFILE, URLFETCH_PROFILE_DIR, URLFETCH_PROFILE_MODE;
let URLFETCH_BROWSER_FIRST, URLFETCH_HEADLESS, URLFETCH_BROWSER_BACKEND, URLFETCH_USE_MANAGED_CHROME;
let URLFETCH_MANAGED_CHROME_HIGH_RISK_ONLY, URLFETCH_HIGH_RISK_DOMAINS;
function mergeEnvWithoutEmptyGlobalShadow(baseEnv, overrideEnv) {
    const merged = { ...baseEnv };
    if (!overrideEnv || typeof overrideEnv !== 'object') return merged;
    for (const [key, value] of Object.entries(overrideEnv)) {
        const hasNonEmptyBase =
            Object.prototype.hasOwnProperty.call(merged, key) &&
            merged[key] !== undefined &&
            merged[key] !== null &&
            String(merged[key]).trim() !== '';
        if ((value === undefined || value === null || String(value).trim() === '') && hasNonEmptyBase) {
            continue;
        }
        merged[key] = value;
    }
    return merged;
}

function configure(config = {}) {
    const env = mergeEnvWithoutEmptyGlobalShadow(getCurrentUrlFetchCookieEnv(), config);
    PROJECT_BASE_PATH = env.PROJECT_BASE_PATH || process.cwd();
    SERVER_PORT = env.SERVER_PORT || env.PORT;
    IMAGESERVER_IMAGE_KEY = env.IMAGESERVER_IMAGE_KEY;
    VAR_HTTP_URL = env.VarHttpUrl;
    VAR_HTTPS_URL = env.VarHttpsUrl || env.VAR_HTTPS_URL || '';
    USE_PUBLIC_URL = ['true', '1'].includes(String(env.USE_PUBLIC_URL ?? 'false').trim().toLowerCase());
    JINA_API_KEY = env.JINA_API_KEY;
    JINA_READER_TIMEOUT_MS = Number(env.JINA_READER_TIMEOUT_MS || 20000);
    DIRECT_FETCH_TIMEOUT_MS = Number(env.DIRECT_FETCH_TIMEOUT_MS || 12000);
    DIRECT_FETCH_MAX_BYTES = Number(env.DIRECT_FETCH_MAX_BYTES || 5242880);
    PDF_FETCH_MAX_BYTES = Number(env.PDF_FETCH_MAX_BYTES || 52428800);
    KNOWLEDGE_BASE_DIR = path.resolve(PROJECT_BASE_PATH, 'knowledge');
    URLFETCH_PERSISTENT_PROFILE = String(env.URLFETCH_PERSISTENT_PROFILE || 'true') !== 'false';
    URLFETCH_PROFILE_DIR = env.URLFETCH_PROFILE_DIR || path.resolve(__dirname, 'browser-profiles');
    URLFETCH_PROFILE_MODE = String(env.URLFETCH_PROFILE_MODE || 'domain').toLowerCase();
    URLFETCH_BROWSER_FIRST = String(env.URLFETCH_BROWSER_FIRST || 'false') === 'true';
    URLFETCH_HEADLESS = String(env.URLFETCH_HEADLESS || 'true').toLowerCase();
    URLFETCH_BROWSER_BACKEND = String(env.URLFETCH_BROWSER_BACKEND || 'auto').toLowerCase();
    URLFETCH_USE_MANAGED_CHROME = String(env.URLFETCH_USE_MANAGED_CHROME || 'false') === 'true';
    URLFETCH_MANAGED_CHROME_HIGH_RISK_ONLY = String(env.URLFETCH_MANAGED_CHROME_HIGH_RISK_ONLY || 'true') !== 'false';
    URLFETCH_HIGH_RISK_DOMAINS = String(env.URLFETCH_HIGH_RISK_DOMAINS || 'mp.weixin.qq.com,zhihu.com,x.com,twitter.com,bilibili.com,weibo.com')
        .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
}
configure();

puppeteer.use(StealthPlugin());
puppeteer.use(AnonymizeUAPlugin());

const AD_SELECTORS = [
    'script', 'style', 'iframe', 'ins', '.ads', '[class*="ads"]',
    '[id*="ads"]', '.advertisement', '[class*="advertisement"]',
    '[id*="advertisement"]', '.banner', '[class*="banner"]', '[id*="banner"]',
    '.popup', '[class*="popup"]', '[id*="popup"]', 'nav', 'aside', 'footer',
    '[aria-hidden="true"]'
];

const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DETAILS', 'DIALOG',
    'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3',
    'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE',
    'SECTION', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL'
]);

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

function normalizeInlineText(text) {
    return (text || '')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t\r\f\v]+/g, ' ')
        .replace(/\s*\n\s*/g, '\n')
        .trim();
}

function looksLikeCjk(text) {
    return /[\u3400-\u9fff]/.test(text || '');
}

function protectUrls(text, transform) {
    const urlTokens = [];
    const protectedText = String(text || '').replace(/https?:\/\/[^\s<>"'`，。！？；：、）)\]}]+/g, (url) => {
        const token = `__URLFETCH_URL_TOKEN_${urlTokens.length}__`;
        urlTokens.push(url);
        return token;
    });

    const transformedText = transform(protectedText);
    return urlTokens.reduce((result, url, index) => {
        return result.replaceAll(`__URLFETCH_URL_TOKEN_${index}__`, url);
    }, transformedText);
}

function repairBrokenUrls(text) {
    return String(text || '')
        .replace(/(https?:\/\/[^\s<>"'`，。！？；：、）)\]}]+[?&])\s*\n+\s*([A-Za-z0-9_%.-]+=[^\s<>"'`，。！？；：、）)\]}]*)/g, '$1$2')
        .replace(/(https?:\/\/[^\s<>"'`，。！？；：、）)\]}]+[?&])\s*\n+\s*([A-Za-z0-9_%.-]+)/g, '$1$2');
}

function splitDenseCjkTextIntoParagraphs(text) {
    const normalized = repairBrokenUrls(String(text || '').trim());
    if (!normalized || !looksLikeCjk(normalized)) return normalized;

    // 部分站点（尤其微信公众号）在 DOM 中把整篇正文压成单个文本节点。
    // Readability 的 textContent 也会丢弃这些隐式段落边界，因此这里按中文句末标点、
    // 问答说话人、编号观点等特征恢复可读段落。URL 需先保护，避免 watch?v= 里的 ? 被误判为句末。
    return protectUrls(normalized, protectedText => protectedText
        .replace(/([。！？!?])(?=(?:[A-Z][A-Za-z]+\s+[A-Z][A-Za-z]+|[\u4e00-\u9fff]{2,10})[：:])/g, '$1\n\n')
        .replace(/([。！？!?])(?=(?:\d{1,2}[.．、]\s*)?[\u4e00-\u9fffA-Za-z])/g, '$1\n\n')
        .replace(/([；;])(?=\d{1,2}[.．、]\s*[\u4e00-\u9fffA-Za-z])/g, '$1\n\n')
        .replace(/([：:])(?=\d{1,2}[.．、]\s*[\u4e00-\u9fffA-Za-z])/g, '$1\n\n')
        .replace(/\n{3,}/g, '\n\n'));
}

function normalizeExtractedText(rawText) {
    return repairBrokenUrls(String(rawText || '')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .split('\n')
        .map(line => splitDenseCjkTextIntoParagraphs(line.trimEnd()))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n'))
        .trim();
}

function getListDepth(element) {
    let depth = 0;
    let current = element.parentElement;
    while (current) {
        if (current.tagName === 'UL' || current.tagName === 'OL') {
            depth++;
        }
        current = current.parentElement;
    }
    return Math.max(0, depth - 1);
}

function appendTextWithSpacing(output, text) {
    if (!text) return;

    const lastIndex = output.length - 1;
    const previous = lastIndex >= 0 ? output[lastIndex] : '';
    const needsSpace = previous &&
        !previous.endsWith('\n') &&
        !previous.endsWith(' ') &&
        !/^[,.;:!?，。；：！？、）)]/.test(text) &&
        !/[（(]$/.test(previous);

    output.push(needsSpace ? ` ${text}` : text);
}

function renderNodeAsText(node, output) {
    if (!node) return;

    if (node.nodeType === 3) {
        appendTextWithSpacing(output, normalizeInlineText(node.textContent));
        return;
    }

    if (node.nodeType !== 1) return;

    const tagName = node.tagName;
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'CANVAS'].includes(tagName)) return;

    if (tagName === 'BR') {
        output.push('\n');
        return;
    }

    const isBlock = BLOCK_TAGS.has(tagName);
    const isHeading = HEADING_TAGS.has(tagName);

    if (isBlock) {
        output.push('\n');
        if (isHeading || tagName === 'HR') {
            output.push('\n');
        }
    }

    if (tagName === 'LI') {
        const depth = getListDepth(node);
        output.push(`${'  '.repeat(depth)}- `);
    }

    for (const child of node.childNodes) {
        renderNodeAsText(child, output);
    }

    if (isBlock) {
        output.push('\n');
        if (isHeading || tagName === 'P' || tagName === 'BLOCKQUOTE' || tagName === 'PRE' || tagName === 'TABLE') {
            output.push('\n');
        }
    }
}

function formatExtractedArticleContent(article) {
    if (!article) return '';

    let rawText = '';
    if (article.content) {
        const articleDom = new JSDOM(article.content);
        const output = [];

        for (const selector of AD_SELECTORS) {
            articleDom.window.document.querySelectorAll(selector).forEach(el => el.remove());
        }

        renderNodeAsText(articleDom.window.document.body, output);
        rawText = output.join('');
    }

    if (!rawText && article.textContent) {
        rawText = article.textContent;
    }

    return normalizeExtractedText(rawText);
}

// A more robust auto-scroll function to handle lazy-loading content
async function autoScroll(page, mode = 'text') {
    let lastHeight = await page.evaluate('document.body.scrollHeight');
    // 根据模式设置滚动次数：截图模式3次，文字模式5次
    const maxScrolls = mode === 'snapshot' ? 3 : 5;
    let scrolls = 0;

    while (scrolls < maxScrolls) {
        await page.evaluate('window.scrollTo(0, document.body.scrollHeight)');
        // Wait for content to load
        await new Promise(resolve => setTimeout(resolve, 1000));

        let newHeight = await page.evaluate('document.body.scrollHeight');
        if (newHeight === lastHeight) {
            // If height hasn't changed, wait a little longer to be sure, then break.
            await new Promise(resolve => setTimeout(resolve, 1000));
            newHeight = await page.evaluate('document.body.scrollHeight');
            if (newHeight === lastHeight) {
                break;
            }
        }
        lastHeight = newHeight;
        scrolls++;
    }
}

// --- 本地文件读取 ---
async function handleLocalFile(fileUrl) {
    // 解析 file:/// URL 为本地路径
    let localPath;
    try {
        // 使用 URL API 正确解析 file:// URL
        const fileUrlObj = new URL(fileUrl);
        localPath = decodeURIComponent(fileUrlObj.pathname);
        // Windows 路径修正：移除开头的 / (e.g., /C:/... → C:/...)
        if (/^\/[A-Za-z]:/.test(localPath)) {
            localPath = localPath.substring(1);
        }
    } catch {
        // 回退：手动解析，兼容 file:/// 和 file://
        localPath = decodeURIComponent(fileUrl.replace(/^file:\/\/\/?\/?(\w)/, '$1'));
    }

    // 检查文件是否存在
    try {
        await fs.access(localPath);
    } catch {
        throw new Error(`本地文件不存在或无法访问: ${localPath}`);
    }

    const ext = path.extname(localPath).toLowerCase();

    if (IMAGE_EXTENSIONS.includes(ext)) {
        // 本地图片 → 读取并返回 base64
        const buffer = await fs.readFile(localPath);
        const mime = MIME_MAP[ext] || 'application/octet-stream';
        const base64 = buffer.toString('base64');
        const fileName = path.basename(localPath);

        return {
            content: [
                { type: 'text', text: `已读取本地图片: ${fileName}\n路径: ${localPath}\n类型: ${mime}\n大小: ${(buffer.length / 1024).toFixed(1)} KB` },
                { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } }
            ]
        };
    } else if (ext === '.pdf') {
        const buffer = await fs.readFile(localPath);
        const textContent = await extractPdfText(buffer, fileUrl);
        return { content: [{ type: 'text', text: `路径: ${localPath}\n\n${textContent}` }] };
    } else {
        // 本地文本文件 → 读取并返回内容
        const textContent = await fs.readFile(localPath, 'utf-8');
        const fileName = path.basename(localPath);
        return { content: [{ type: 'text', text: `文件: ${fileName}\n路径: ${localPath}\n\n${textContent}` }] };
    }
}

// --- 判断 URL 是否指向图片 ---
function isImageUrl(url) {
    try {
        const urlObj = new URL(url);
        const pathname = urlObj.pathname.toLowerCase();
        return IMAGE_EXTENSIONS.some(ext => pathname.endsWith(ext));
    } catch {
        return false;
    }
}

function isPdfUrl(url) {
    try {
        return new URL(url).pathname.toLowerCase().endsWith('.pdf');
    } catch {
        return false;
    }
}

function getCurrentUrlFetchCookieEnv() {
    try {
        const configPath = path.resolve(__dirname, 'config.env');
        return mergeEnvWithoutEmptyGlobalShadow(
            process.env,
            dotenv.parse(fsSync.readFileSync(configPath, 'utf8'))
        );
    } catch (error) {
        if (error.code !== 'ENOENT') {
            console.error(`读取 UrlFetch config.env 失败: ${error.message}`);
        }
        return process.env;
    }
}

function hasPdfSignature(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 5) return false;
    // 允许 PDF 文件签名前存在少量 BOM、空白或传输填充。
    return buffer.subarray(0, Math.min(buffer.length, 1024)).includes(Buffer.from('%PDF-'));
}

function isPdfResponse({ url = '', contentType = '', contentDisposition = '', buffer = null }) {
    return isPdfUrl(url) ||
        String(contentType).toLowerCase().includes('application/pdf') ||
        /filename\*?=(?:UTF-8''|["'])?[^;"']*\.pdf\b/i.test(String(contentDisposition)) ||
        hasPdfSignature(buffer);
}

async function extractPdfText(buffer, sourceUrl) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new Error('PDF 解析失败: 文件内容为空');
    }

    const parser = new PDFParse({ data: buffer });
    try {
        const data = await parser.getText();
        const text = normalizeExtractedText(data && data.text);
        if (!text) {
            throw new Error('PDF 中未提取到文本；该文件可能是纯扫描件，需要 OCR 才能识别');
        }

        let fileName = 'document.pdf';
        try {
            fileName = decodeURIComponent(path.basename(new URL(sourceUrl).pathname)) || fileName;
        } catch (_) {
            // ignore
        }

        return `PDF文件: ${fileName}\n来源: ${sourceUrl}\n页数: ${data.total || data.pages?.length || '未知'}\n\n${text}`;
    } finally {
        await parser.destroy();
    }
}

async function extractPdfFromPuppeteerResponse(response, fallbackUrl) {
    if (!response) return null;

    const responseUrl = response.url() || fallbackUrl;
    const headers = response.headers();
    const contentType = String(headers['content-type'] || '').toLowerCase();
    const contentDisposition = String(headers['content-disposition'] || '');

    if (!isPdfResponse({ url: responseUrl, contentType, contentDisposition })) {
        return null;
    }

    const contentLength = Number(headers['content-length'] || 0);
    if (contentLength > PDF_FETCH_MAX_BYTES) {
        throw new Error(`PDF 响应大小超过 ${(PDF_FETCH_MAX_BYTES / 1024 / 1024).toFixed(1)}MB 限制`);
    }

    const buffer = await response.buffer();
    if (buffer.length > PDF_FETCH_MAX_BYTES) {
        throw new Error(`PDF 响应超过 ${(PDF_FETCH_MAX_BYTES / 1024 / 1024).toFixed(1)}MB 限制`);
    }
    if (!hasPdfSignature(buffer)) {
        throw new Error(`服务器声明返回 PDF，但响应内容不是有效 PDF: ${responseUrl}`);
    }

    return await extractPdfText(buffer, responseUrl);
}

function sanitizeProfileSegment(segment) {
    return String(segment || 'default')
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '_')
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 80) || 'default';
}

function isHighRiskDomain(url) {
    try {
        const hostname = new URL(url).hostname.toLowerCase();
        return URLFETCH_HIGH_RISK_DOMAINS.some(domain => hostname === domain || hostname.endsWith(`.${domain}`));
    } catch {
        return false;
    }
}

function shouldUseBrowserFirst(url, mode) {
    return mode === 'text' && (URLFETCH_BROWSER_FIRST || isHighRiskDomain(url));
}

function getPersistentProfilePath(url, proxyPort = null) {
    if (!URLFETCH_PERSISTENT_PROFILE) return null;

    let urlObj;
    try {
        urlObj = new URL(url);
    } catch {
        return path.resolve(URLFETCH_PROFILE_DIR, 'default');
    }

    const hostname = sanitizeProfileSegment(urlObj.hostname);
    const proxySegment = proxyPort ? `proxy_${sanitizeProfileSegment(proxyPort)}` : 'direct';

    if (URLFETCH_PROFILE_MODE === 'default') {
        return path.resolve(URLFETCH_PROFILE_DIR, proxySegment, 'default');
    }

    if (URLFETCH_PROFILE_MODE === 'proxy-aware') {
        return path.resolve(URLFETCH_PROFILE_DIR, proxySegment, hostname);
    }

    return path.resolve(URLFETCH_PROFILE_DIR, hostname, proxySegment);
}

function sanitizeKnowledgeSubfolderName(folderName) {
    const normalized = String(folderName || '').trim();
    if (!normalized) {
        throw new Error("缺少必需的参数: knowledgeFolder（knowledge 根目录下的子文件夹名）");
    }

    if (
        normalized.includes('/') ||
        normalized.includes('\\') ||
        normalized.includes('..') ||
        path.isAbsolute(normalized) ||
        /[\x00-\x1f<>:"|?*]/.test(normalized)
    ) {
        throw new Error("knowledgeFolder 只能是 knowledge 根目录下的单层子文件夹名，不能包含路径分隔符、.. 或非法文件名字符。");
    }

    return normalized;
}

function sanitizeMarkdownFileName(fileName) {
    const normalized = String(fileName || '').trim()
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/[\x00-\x1f]/g, '')
        .replace(/\s+/g, ' ')
        .slice(0, 120)
        .trim();

    if (!normalized) return '';

    return normalized.toLowerCase().endsWith('.md') ? normalized : `${normalized}.md`;
}

function extractTitleFromFetchedMarkdown(content, url) {
    const text = String(content || '');
    const headingMatch = text.match(/^#\s+(.+)$/m);
    if (headingMatch) return headingMatch[1].trim();

    const titleLineMatch = text.match(/^(?:标题|Title):\s*(.+)$/mi);
    if (titleLineMatch) return titleLineMatch[1].trim();

    try {
        const urlObj = new URL(url);
        const lastSegment = decodeURIComponent(urlObj.pathname.split('/').filter(Boolean).pop() || '');
        return lastSegment || urlObj.hostname;
    } catch {
        return 'webpage';
    }
}

function buildSafeMarkdownFileName(content, url, requestedFileName = '') {
    const explicitName = sanitizeMarkdownFileName(requestedFileName);
    if (explicitName) return explicitName;

    const title = extractTitleFromFetchedMarkdown(content, url);
    const slug = String(title || 'webpage')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/[\x00-\x1f]/g, '')
        .replace(/\s+/g, ' ')
        .slice(0, 80)
        .trim() || 'webpage';

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    return `${slug}_${timestamp}.md`;
}

function wrapMarkdownArchiveContent(content, url, sourceMode) {
    const fetchedAt = new Date().toISOString();
    const body = String(content || '').trim();

    return [
        '---',
        `source_url: ${JSON.stringify(url)}`,
        `fetched_at: ${JSON.stringify(fetchedAt)}`,
        `fetch_mode: ${JSON.stringify(sourceMode)}`,
        '---',
        '',
        body
    ].join('\n');
}

async function getAvailableMarkdownPath(targetDir, safeFileName) {
    const parsed = path.parse(safeFileName);
    const baseName = parsed.name || 'webpage';
    const extName = parsed.ext || '.md';

    for (let index = 0; index < 1000; index++) {
        const candidateFileName = index === 0 ? `${baseName}${extName}` : `${baseName}(${index})${extName}`;
        const candidatePath = path.resolve(targetDir, candidateFileName);

        if (!candidatePath.startsWith(targetDir + path.sep)) {
            throw new Error("目标文件路径越界，已拒绝写入。");
        }

        try {
            const handle = await fs.open(candidatePath, 'wx');
            return { handle, filePath: candidatePath, fileName: candidateFileName };
        } catch (error) {
            if (error && error.code === 'EEXIST') {
                continue;
            }
            throw error;
        }
    }

    throw new Error("同名文件过多，已拒绝继续自动生成尾缀。");
}

async function saveMarkdownToKnowledgeFolder({ url, content, knowledgeFolder, fileName, sourceMode }) {
    const safeFolderName = sanitizeKnowledgeSubfolderName(knowledgeFolder);
    const targetDir = path.resolve(KNOWLEDGE_BASE_DIR, safeFolderName);

    if (!targetDir.startsWith(KNOWLEDGE_BASE_DIR + path.sep) && targetDir !== KNOWLEDGE_BASE_DIR) {
        throw new Error("目标目录越界，已拒绝写入。");
    }

    const safeFileName = buildSafeMarkdownFileName(content, url, fileName);
    const markdownContent = wrapMarkdownArchiveContent(content, url, sourceMode);
    await fs.mkdir(targetDir, { recursive: true });

    const { handle, filePath: targetPath, fileName: finalFileName } = await getAvailableMarkdownPath(targetDir, safeFileName);
    try {
        await handle.writeFile(markdownContent, 'utf8');
    } finally {
        await handle.close();
    }

    return {
        content: [{
            type: 'text',
            text: `已成功下载网页并保存为 Markdown。\n- 来源URL: ${url}\n- 提取模式: ${sourceMode}\n- knowledge子文件夹: ${safeFolderName}\n- 文件名: ${finalFileName}\n- 保存路径: ${targetPath}\n- 字符数: ${markdownContent.length}`
        }],
        details: {
            sourceUrl: url,
            sourceMode,
            knowledgeFolder: safeFolderName,
            fileName: finalFileName,
            requestedFileName: safeFileName,
            filePath: targetPath,
            relativePath: path.relative(PROJECT_BASE_PATH || process.cwd(), targetPath).replace(/\\/g, '/')
        }
    };
}

function isUsableJinaApiKey(apiKey) {
    return typeof apiKey === 'string' &&
        apiKey.trim() &&
        !/^YOUR_/i.test(apiKey.trim()) &&
        !/你的API_KEY|your[_-]?api[_-]?key/i.test(apiKey.trim());
}

function requestJinaReader(targetUrl, apiKey = null) {
    return new Promise((resolve, reject) => {
        const jinaUrl = `https://r.jina.ai/${targetUrl}`;
        const headers = {
            'Accept': 'text/markdown, text/plain;q=0.9, */*;q=0.8',
            'Accept-Encoding': 'gzip, deflate, br',
            'User-Agent': 'VCPToolBox-UrlFetch/0.3'
        };

        if (apiKey) {
            headers.Authorization = `Bearer ${apiKey}`;
        }

        checkCancelled();
        const req = https.get(jinaUrl, { headers, timeout: JINA_READER_TIMEOUT_MS, signal: requestScope.getStore()?.signal }, (res) => {
            const chunks = [];
            res.on('error', reject);
            res.on('aborted', () => reject(new Error('Jina Reader 响应中断')));
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const rawBuffer = Buffer.concat(chunks);
                const statusCode = res.statusCode || 0;
                let buffer = rawBuffer;
                try {
                    buffer = decompressHttpBuffer(rawBuffer, res.headers['content-encoding'], {
                        maxBytes: DIRECT_FETCH_MAX_BYTES
                    }).buffer;
                } catch (decompressError) {
                    reject(new Error(`Jina Reader 响应解压失败: ${decompressError.message}`));
                    return;
                }
                const body = decodeTextBuffer(buffer, res.headers['content-type']).text;

                if (statusCode >= 200 && statusCode < 300 && body.trim()) {
                    try {
                        assertReadableText(body);
                    } catch (readabilityError) {
                        reject(new Error(`Jina Reader 响应异常: ${readabilityError.message}`));
                        return;
                    }
                    resolve(body.trim());
                    return;
                }

                const message = body.trim().slice(0, 500) || `HTTP ${statusCode}`;
                reject(new Error(`Jina Reader 请求失败: ${message}`));
            });
        });

        req.on('timeout', () => {
            req.destroy(new Error(`Jina Reader 请求超时: ${JINA_READER_TIMEOUT_MS}ms`));
        });

        req.on('error', reject);
    });
}

async function fetchWithJinaReader(url) {
    const apiKey = isUsableJinaApiKey(JINA_API_KEY) ? JINA_API_KEY.trim() : null;
    const errors = [];

    if (apiKey) {
        try {
            return await requestJinaReader(url, apiKey);
        } catch (error) {
            errors.push(`鉴权模式失败: ${error.message}`);
        }
    }

    try {
        return await requestJinaReader(url);
    } catch (error) {
        errors.push(`免费模式失败: ${error.message}`);
    }

    throw new Error(errors.join('；'));
}

function requestDirectHttp(targetUrl, redirectCount = 0) {
    return new Promise((resolve, reject) => {
        if (redirectCount > 5) {
            reject(new Error('直接读取失败: 重定向次数过多'));
            return;
        }

        let urlObj;
        try {
            urlObj = new URL(targetUrl);
        } catch {
            reject(new Error(`直接读取失败: URL 无效: ${targetUrl}`));
            return;
        }

        checkCancelled();
        const transport = urlObj.protocol === 'https:' ? https : http;
        const req = transport.get(urlObj, {
            timeout: DIRECT_FETCH_TIMEOUT_MS,
            signal: requestScope.getStore()?.signal,
            headers: {
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
                'Accept-Encoding': 'gzip, deflate, br',
                'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }
        }, (res) => {
            res.on('error', reject);
            res.on('aborted', () => reject(new Error('直接读取响应中断')));
            const statusCode = res.statusCode || 0;
            const location = res.headers.location;

            if ([301, 302, 303, 307, 308].includes(statusCode) && location) {
                res.resume();
                const nextUrl = new URL(location, urlObj).toString();
                if (isHighRiskDomain(nextUrl) && !isPdfUrl(nextUrl)) {
                    reject(new Error(`直接读取失败: 重定向目标属于高风险域名 (${new URL(nextUrl).hostname})，需回退浏览器`));
                    return;
                }
                requestDirectHttp(nextUrl, redirectCount + 1).then(resolve, reject);
                return;
            }

            if (statusCode < 200 || statusCode >= 300) {
                res.resume();
                reject(new Error(`直接读取失败: HTTP ${statusCode}`));
                return;
            }

            const contentType = String(res.headers['content-type'] || '').toLowerCase();
            const contentDisposition = String(res.headers['content-disposition'] || '');
            const headerDeclaresPdf = isPdfResponse({
                url: urlObj.toString(),
                contentType,
                contentDisposition
            });
            const isDeclaredText = !contentType ||
                contentType.includes('text/') ||
                contentType.includes('html') ||
                contentType.includes('xml');
            const contentLength = Number(res.headers['content-length'] || 0);
            const initialLimit = headerDeclaresPdf ? PDF_FETCH_MAX_BYTES : DIRECT_FETCH_MAX_BYTES;

            if (contentLength > initialLimit) {
                res.resume();
                reject(new Error(`直接读取失败: 响应大小超过 ${(initialLimit / 1024 / 1024).toFixed(1)}MB 限制`));
                return;
            }

            const chunks = [];
            let totalBytes = 0;
            let detectedPdf = headerDeclaresPdf;

            res.on('data', chunk => {
                totalBytes += chunk.length;
                if (!detectedPdf && chunks.length === 0) {
                    detectedPdf = hasPdfSignature(chunk);
                }

                const activeLimit = detectedPdf ? PDF_FETCH_MAX_BYTES : DIRECT_FETCH_MAX_BYTES;
                if (totalBytes > activeLimit) {
                    req.destroy(new Error(`直接读取失败: 响应超过 ${(activeLimit / 1024 / 1024).toFixed(1)}MB 限制`));
                    return;
                }
                chunks.push(chunk);
            });

            res.on('end', () => {
                const rawBuffer = Buffer.concat(chunks);
                if (!rawBuffer.length) {
                    reject(new Error('直接读取失败: 响应为空'));
                    return;
                }

                const activeLimit = detectedPdf ? PDF_FETCH_MAX_BYTES : DIRECT_FETCH_MAX_BYTES;
                let buffer;
                try {
                    buffer = decompressHttpBuffer(rawBuffer, res.headers['content-encoding'], {
                        maxBytes: activeLimit
                    }).buffer;
                } catch (decompressError) {
                    reject(new Error(`直接读取失败: ${decompressError.message}`));
                    return;
                }

                if (!buffer.length) {
                    reject(new Error('直接读取失败: 响应为空'));
                    return;
                }

                const responseIsPdf = isPdfResponse({
                    url: urlObj.toString(),
                    contentType,
                    contentDisposition,
                    buffer
                });
                if (!responseIsPdf && !isDeclaredText) {
                    reject(new Error(`直接读取失败: 非文本响应 ${contentType || '未知类型'}`));
                    return;
                }

                let body = null;
                if (!responseIsPdf) {
                    body = decodeTextBuffer(buffer, contentType).text;
                    try {
                        assertReadableText(body);
                    } catch (readabilityError) {
                        reject(new Error(`直接读取失败: ${readabilityError.message}`));
                        return;
                    }
                }

                resolve({
                    body,
                    buffer,
                    isPdf: responseIsPdf,
                    contentType,
                    finalUrl: urlObj.toString()
                });
            });
        });

        req.on('timeout', () => {
            req.destroy(new Error(`直接读取超时: ${DIRECT_FETCH_TIMEOUT_MS}ms`));
        });

        req.on('error', reject);
    });
}

async function fetchWithDirectHttp(url) {
    const { body, buffer, isPdf, contentType, finalUrl } = await requestDirectHttp(url);

    if (isPdf) {
        return await extractPdfText(buffer, finalUrl);
    }

    assertReadableText(body);

    if (contentType.includes('text/plain') || !/<html[\s>]/i.test(body)) {
        const text = body.trim();
        if (text.length < 80) {
            throw new Error('直接读取失败: 文本内容过短');
        }
        return text;
    }

    return extractHtml(body, finalUrl).text;
}

function shouldUseManagedChrome(url, mode) {
    if (!URLFETCH_USE_MANAGED_CHROME) return false;
    if (mode !== 'text') return false;
    if (URLFETCH_BROWSER_BACKEND === 'puppeteer' || URLFETCH_BROWSER_BACKEND === 'direct' || URLFETCH_BROWSER_BACKEND === 'jina') return false;
    if (URLFETCH_BROWSER_BACKEND === 'managed') return true;
    return !URLFETCH_MANAGED_CHROME_HIGH_RISK_ONLY || isHighRiskDomain(url) || URLFETCH_BROWSER_FIRST;
}

async function captureAndFormatScreenshot(page, url, options = {}) {
    // 稍等 1 秒让动画、着色器与动态 DOM 稳定
    await new Promise(resolve => setTimeout(resolve, 1200));

    const isFullPage = options.fullPage === true;
    const screenshotOptions = {
        type: 'png'
    };
    if (isFullPage) {
        screenshotOptions.fullPage = true;
    }

    const imageBuffer = await page.screenshot(screenshotOptions);
    const generatedFileName = `${uuidv4()}.png`;
    const urlFetchImageDir = path.join(PROJECT_BASE_PATH, 'image', 'urlfetch');
    const localImageServerPath = path.join(urlFetchImageDir, generatedFileName);

    await fs.mkdir(urlFetchImageDir, { recursive: true });
    await fs.writeFile(localImageServerPath, imageBuffer);

    const relativeServerPathForUrl = path.join('urlfetch', generatedFileName).replace(/\\/g, '/');
    const serverBaseUrl = USE_PUBLIC_URL
        ? String(VAR_HTTPS_URL || VAR_HTTP_URL || '').trim().replace(/\/+$/, '')
        : `${String(VAR_HTTP_URL || '').trim().replace(/\/+$/, '')}:${SERVER_PORT}`;
    const accessibleImageUrl = `${serverBaseUrl}/pw=${IMAGESERVER_IMAGE_KEY}/images/${relativeServerPathForUrl}`;

    const safeBuffer = Buffer.isBuffer(imageBuffer) ? imageBuffer : Buffer.from(imageBuffer);
    const base64Image = safeBuffer.toString('base64');
    const imageMimeType = 'image/png';
    const pageTitle = await page.title().catch(() => '') || url;
    const altText = pageTitle ? pageTitle.substring(0, 80) + (pageTitle.length > 80 ? "..." : "") : (generatedFileName || "网页快照");
    const imageHtml = `<img src="${accessibleImageUrl}" alt="${altText}" width="500">`;

    return {
        content: [
            {
                type: 'text',
                text: `已成功获取网页快照: ${url}\n- 标题: ${pageTitle}\n- 可访问URL: ${accessibleImageUrl}\n\n请使用以下HTML <img> 标签将图片直接展示给用户：\n${imageHtml}`
            },
            {
                type: 'image_url',
                image_url: {
                    url: `data:${imageMimeType};base64,${base64Image}`
                }
            }
        ],
        details: {
            serverPath: `image/urlfetch/${generatedFileName}`,
            fileName: generatedFileName,
            originalUrl: url,
            pageTitle: pageTitle,
            imageUrl: accessibleImageUrl
        }
    };
}

async function fetchWithManagedChrome(url, mode = 'text') {
    if (mode !== 'text' && mode !== 'screenshot') {
        throw new Error(`managed Chrome backend 当前不支持 ${mode} 模式`);
    }

    checkCancelled();
    let browser;
    let page;
    let lease;
    try {
        if (isPdfUrl(url)) {
            return await fetchWithDirectHttp(url);
        }

        lease = await pagePool.lease('managed', async () => {
            await browserRuntimeManager.ensureManagedBrowser();
            const browserWSEndpoint = await browserRuntimeManager.getManagedBrowserWebSocketEndpoint();
            if (!browserWSEndpoint) throw new Error('无法获取 managed Chrome DevTools WebSocket 端点');
            const instance = await puppeteer.connect({ browserWSEndpoint });
            // The managed browser is shared with other plugins. Never own its shutdown.
            return { browser: instance, close: async () => instance.disconnect() };
        }, requestScope.getStore()?.signal);
        browser = lease.browser;
        page = lease.page;
        await page.setViewport({ width: 1280, height: 900 });
        const navigationWaitUntil = (mode === 'snapshot' || mode === 'screenshot') ? 'domcontentloaded' : 'networkidle2';
        const response = await page.goto(url, { waitUntil: navigationWaitUntil, timeout: 20000 });
        const pdfText = await extractPdfFromPuppeteerResponse(response, url);
        if (pdfText) {
            return pdfText;
        }

        if (mode === 'screenshot' || mode === 'snapshot') {
            return await captureAndFormatScreenshot(page, url);
        }

        await preparePage(page);
        return await extractPage(page);
    } finally {
        if (lease) {
            await lease.release();
            lease.throwIfCancelled();
        }
    }
}

async function fetchWithPuppeteer(url, mode = 'text', proxyPort = null) {
    checkCancelled();
    let browser;
    let lease;
    try {
        const userDataDir = getPersistentProfilePath(url, proxyPort);
        const launchOptions = {
            headless: URLFETCH_HEADLESS === 'false' ? false : (URLFETCH_HEADLESS === 'new' ? 'new' : true),
            args: ['--no-sandbox', '--disable-setuid-sandbox']
        };

        if (userDataDir) {
            await fs.mkdir(userDataDir, { recursive: true });
            launchOptions.userDataDir = userDataDir;
        }

        if (proxyPort) {
            launchOptions.args.push(`--proxy-server=http://127.0.0.1:${proxyPort}`);
        }

        const systemBrowser = (typeof browserRuntimeManager?.findChromeExecutable === 'function')
            ? browserRuntimeManager.findChromeExecutable()
            : null;
        if (systemBrowser) {
            launchOptions.executablePath = systemBrowser;
        }

        lease = await pagePool.lease(
            `puppeteer:${userDataDir ? (process.platform === 'win32' ? path.resolve(userDataDir).toLowerCase() : path.resolve(userDataDir)) : 'ephemeral'}:${proxyPort || 'direct'}`,
            async () => {
                const instance = await puppeteer.launch(launchOptions);
                // Chromium starts with an unused about:blank tab; do not keep
                // an extra sixth tab outside the five task-page budget.
                try {
                    for (const initialPage of await instance.pages()) await initialPage.close();
                } catch (error) {
                    await instance.close();
                    throw error;
                }
                return { browser: instance, close: () => instance.close() };
            },
            requestScope.getStore()?.signal
        );
        browser = lease.browser;
        const page = lease.page;

        // We no longer need to set UserAgent manually, AnonymizeUAPlugin handles it.
        await page.setViewport({ width: 1280, height: 800 });

        // 设置 Cookies（支持三种格式）
        const urlObj = new URL(url);
        let cookiesToSet = [];

        // 辅助函数：解析原始 cookie 字符串
        const parseRawCookies = (cookieString, targetUrl) => {
            const cookiePairs = cookieString.split(';').map(pair => pair.trim()).filter(pair => pair);
            return cookiePairs.map(pair => {
                const equalIndex = pair.indexOf('=');
                if (equalIndex === -1) return null;

                const name = pair.substring(0, equalIndex).trim();
                const value = pair.substring(equalIndex + 1).trim();

                return {
                    name,
                    value,
                    domain: `.${targetUrl.hostname}`,
                    url: `${targetUrl.protocol}//${targetUrl.hostname}`
                };
            }).filter(cookie => cookie !== null);
        };

        // 方式1：多站点原始格式 (FETCH_COOKIES_RAW_MULTI) - 优先级最高
        const currentCookieEnv = getCurrentUrlFetchCookieEnv();
        const fetchCookiesRawMulti = currentCookieEnv.FETCH_COOKIES_RAW_MULTI;
        if (fetchCookiesRawMulti && fetchCookiesRawMulti.trim()) {
            try {
                const cookiesMap = JSON.parse(fetchCookiesRawMulti);
                const matchingEntry = Object.entries(cookiesMap)
                    .filter(([domain, cookieString]) => {
                        if (typeof cookieString !== 'string') return false;
                        const normalizedDomain = String(domain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
                        return normalizedDomain &&
                            (urlObj.hostname.toLowerCase() === normalizedDomain ||
                                urlObj.hostname.toLowerCase().endsWith(`.${normalizedDomain}`));
                    })
                    .sort((left, right) => {
                        const leftDomain = String(left[0]).trim().replace(/^\.+|\.+$/g, '');
                        const rightDomain = String(right[0]).trim().replace(/^\.+|\.+$/g, '');
                        return rightDomain.length - leftDomain.length;
                    })[0];
                if (matchingEntry) {
                    cookiesToSet = parseRawCookies(matchingEntry[1], urlObj);
                }
            } catch (multiCookieError) {
                console.error('解析多站点 Cookies 失败:', multiCookieError.message);
            }
        }

        // 方式2：单站点原始格式 (FETCH_COOKIES_RAW)
        if (cookiesToSet.length === 0) {
            const fetchCookiesRaw = currentCookieEnv.FETCH_COOKIES_RAW;
            if (fetchCookiesRaw && fetchCookiesRaw.trim()) {
                try {
                    cookiesToSet = parseRawCookies(fetchCookiesRaw, urlObj);
                } catch (rawCookieError) {
                    console.error('解析原始 Cookies 失败:', rawCookieError.message);
                }
            }
        }

        // 方式3：JSON 数组格式 (FETCH_COOKIES)
        if (cookiesToSet.length === 0) {
            const fetchCookies = currentCookieEnv.FETCH_COOKIES;
            if (fetchCookies && fetchCookies.trim()) {
                try {
                    const cookies = JSON.parse(fetchCookies);
                    if (Array.isArray(cookies) && cookies.length > 0) {
                        // 确保每个 cookie 都有 url 字段（Puppeteer 要求）
                        cookiesToSet = cookies.map(cookie => ({
                            ...cookie,
                            url: cookie.url || `${urlObj.protocol}//${cookie.domain || urlObj.hostname}`
                        }));
                    }
                } catch (cookieError) {
                    console.error('解析 JSON Cookies 失败:', cookieError.message);
                }
            }
        }

        // 应用 cookies
        if (cookiesToSet.length > 0) {
            try {
                await page.setCookie(...cookiesToSet);
            } catch (setCookieError) {
                console.error('设置 Cookies 失败:', setCookieError.message);
            }
        }

        if (mode === 'text' && isPdfUrl(url)) {
            return await fetchWithDirectHttp(url);
        }

        // image 模式：直接下载图片，不需要先导航到页面
        if (mode === 'image') {
            const response = await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
            const buffer = await response.buffer();
            const contentType = response.headers()['content-type'] || 'image/png';
            // 提取纯 MIME 类型（去除 charset 等参数）
            const mime = contentType.split(';')[0].trim();
            const base64 = buffer.toString('base64');

            return {
                content: [
                    { type: 'text', text: `已下载网络图片: ${url}\n类型: ${mime}\n大小: ${(buffer.length / 1024).toFixed(1)} KB` },
                    { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } }
                ]
            };
        }

        const navigationWaitUntil = (mode === 'snapshot' || mode === 'screenshot') ? 'domcontentloaded' : 'networkidle2';
        const navigationResponse = await page.goto(url, { waitUntil: navigationWaitUntil, timeout: 20000 });
        if (mode === 'text') {
            const pdfText = await extractPdfFromPuppeteerResponse(navigationResponse, url);
            if (pdfText) {
                return pdfText;
            }
        }

        if (mode === 'snapshot' || mode === 'screenshot') {
            // Check for essential environment variables for saving image
            const hasServerBase = USE_PUBLIC_URL
                ? Boolean(String(VAR_HTTPS_URL || VAR_HTTP_URL || '').trim())
                : Boolean(SERVER_PORT && VAR_HTTP_URL);
            if (!PROJECT_BASE_PATH || !IMAGESERVER_IMAGE_KEY || !hasServerBase) {
                throw new Error("UrlFetch Plugin Snapshot Error: Required environment variables for saving image are not set (PROJECT_BASE_PATH, SERVER_PORT, IMAGESERVER_IMAGE_KEY, VarHttpUrl/VarHttpsUrl).");
            }

            // 网页快照模式：直接捕获视口，无需 autoScroll 循环拖延
            return await captureAndFormatScreenshot(page, url);
        } else {
            // 默认的文本提取模式
            await preparePage(page);

            // === 特定站点提取增强 ===
            const isGithub = urlObj.hostname.includes('github.com');
            if (isGithub) {
                const githubData = await page.evaluate(() => {
                    let md = '';

                    // 1. 获取 Repository 名称和简述
                    const repoNameEl = document.querySelector('strong[itemprop="name"] a') || document.querySelector('[itemprop="name"]');
                    if (repoNameEl) {
                        md += `# GitHub Repository: ${repoNameEl.textContent.trim()}\n\n`;
                    }
                    const aboutEl = document.querySelector('p.f4') || document.querySelector('.BorderGrid-cell p');
                    if (aboutEl) {
                        md += `> ${aboutEl.textContent.trim()}\n\n`;
                    }

                    // 2. 获取文件和目录列表
                    const fileRows = Array.from(document.querySelectorAll('tr.react-directory-row, div.react-directory-row'));
                    if (fileRows.length > 0) {
                        md += `## 文件列表\n`;
                        fileRows.forEach(row => {
                            const nameEl = row.querySelector('.react-directory-truncate a, a.Link--primary');
                            if (nameEl && nameEl.textContent) {
                                const isDir = row.querySelector('svg.icon-directory') || row.querySelector('[aria-label="Directory"]');
                                const typeIcon = isDir ? '📁' : '📄';
                                md += `- ${typeIcon} [${nameEl.textContent.trim()}](${nameEl.href})\n`;
                            }
                        });
                        md += '\n';
                    } else {
                        const fileLinks = Array.from(document.querySelectorAll('.js-navigation-item .js-navigation-open'));
                        if (fileLinks.length > 0) {
                            md += `## 文件列表\n`;
                            fileLinks.forEach(link => {
                                if (link.textContent && link.textContent.trim() !== '..') {
                                    md += `- [${link.textContent.trim()}](${link.href})\n`;
                                }
                            });
                            md += '\n';
                        }
                    }

                    // 3. 获取 README 内容
                    const readmeArticle = document.querySelector('article.markdown-body');
                    if (readmeArticle) {
                        md += `## README\n\n${readmeArticle.innerText}\n`;
                    }

                    // 4. Issue 或 PR 的内容支持
                    const issueTitle = document.querySelector('.gh-header-title');
                    if (issueTitle) {
                        md += `# ${issueTitle.textContent.trim()}\n\n`;
                        const comments = document.querySelectorAll('.timeline-comment');
                        comments.forEach(comment => {
                            const author = comment.querySelector('.author');
                            const body = comment.querySelector('.comment-body');
                            if (author && body) {
                                md += `**${author.textContent.trim()}**: \n${body.innerText}\n\n---\n`;
                            }
                        });
                    }

                    // 5. Blob 文件（具体代码文件）内容支持
                    const blobTextArea = document.querySelector('textarea#read-only-cursor-text-area');
                    if (blobTextArea && blobTextArea.value) {
                        const fileNameEl = document.querySelector('[data-testid="breadcrumbs-filename"]') || document.querySelector('#blob-path');
                        const fileName = fileNameEl ? fileNameEl.textContent.trim() : 'Code File';
                        md += `## 文件内容: ${fileName}\n\n\`\`\`\n${blobTextArea.value}\n\`\`\`\n`;
                    } else {
                        // 回退尝试获取旧版或不同结构的纯文本
                        const rawContentEl = document.querySelector('[data-testid="raw-button"]');
                        if (rawContentEl && window.location.href.includes('/blob/')) {
                            // Blob 页面但没找到 textarea，可能是其他类型或者渲染不同，尝试抓取内容区
                            const codeArea = document.querySelector('.js-file-line-container') || document.querySelector('table[data-paste-markdown-skip]');
                            if (codeArea) {
                                md += `## 文件代码\n\n\`\`\`\n${codeArea.innerText}\n\`\`\`\n`;
                            }
                        }
                    }

                    return md;
                });

                if (githubData && githubData.length > 50) {
                    return githubData;
                }
            }
            // === 特定站点提取增强结束 ===

            // 优先尝试作为聚合页提取有分类的链接
            const groupedLinks = await page.evaluate(() => {
                // 根据用户反馈，新闻源标题的特征是 'span.text-xl.font-bold'
                const titleElements = Array.from(document.querySelectorAll('span.text-xl.font-bold'));
                const results = [];

                for (const titleEl of titleElements) {
                    const category = titleEl.textContent.trim();
                    // 寻找包裹该分类和其链接的最近的 "卡片" 容器
                    // 这是一个基于典型卡片式布局的推断，对特定网站有效
                    const container = titleEl.closest('div[class*="rounded"]');
                    if (!container) continue;

                    const anchors = Array.from(container.querySelectorAll('a[href]'));
                    const linkData = anchors.map(anchor => ({
                        title: anchor.textContent.trim(),
                        url: anchor.href
                    })).filter(link =>
                        link.title &&
                        link.url &&
                        link.url.startsWith('http') &&
                        !link.url.startsWith('javascript:') &&
                        link.title.length > 5 // 过滤掉短的导航链接
                    );

                    // 对分类内部的链接进行去重
                    const uniqueLinks = [];
                    const seenUrls = new Set();
                    for (const link of linkData) {
                        if (!seenUrls.has(link.url)) {
                            seenUrls.add(link.url);
                            uniqueLinks.push(link);
                        }
                    }

                    if (uniqueLinks.length > 0) {
                        results.push({ category, links: uniqueLinks });
                    }
                }
                return results;
            });

            // 如果找到了带分组的链接，格式化为带标题的Markdown列表
            if (groupedLinks && groupedLinks.length > 0) {
                const pageTitle = await page.title();
                let markdownOutput = `页面标题: ${pageTitle}\n\n`;
                for (const group of groupedLinks) {
                    markdownOutput += `## ${group.category}\n`;
                    markdownOutput += group.links.map(link => `- [${link.title}](${link.url})`).join('\n');
                    markdownOutput += '\n\n';
                }
                return markdownOutput.trim();
            }

            return await extractPage(page);
        }
    } finally {
        if (lease) {
            await lease.release();
            lease.throwIfCancelled();
        }
    }
}

async function runRequest(data) {
        let output = {};
        try {
            checkCancelled();
            const url = data.url;
            let mode = data.mode || 'text'; // 'text', 'snapshot', 'image', 'jina', or 'download'
            if (mode === 'screenshot') {
                mode = 'snapshot';
            }
            const knowledgeFolder = data.knowledgeFolder || data.folder || data.knowledge_subfolder;
            const outputFileName = data.fileName || data.filename || data.outputFileName;
            const downloadSourceMode = data.sourceMode || data.fetchMode || 'jina';

            if (!url) {
                throw new Error("缺少必需的参数: url");
            }

            if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('file://')) {
                throw new Error("无效的 URL 格式。URL 必须以 http:// 、 https:// 或 file:// 开头。");
            }

            let fetchedData;

            // === 本地文件处理 ===
            if (url.startsWith('file://')) {
                fetchedData = await handleLocalFile(url);
                // 根据返回类型设置 output
                if (typeof fetchedData === 'object' && fetchedData.content) {
                    output = { status: "success", result: fetchedData };
                } else {
                    output = { status: "success", result: { content: [{ type: 'text', text: typeof fetchedData === 'string' ? fetchedData : JSON.stringify(fetchedData) }] } };
                }
            } else {
                // === 网络 URL 处理 ===
                // 智能检测：如果 URL 指向图片且未指定模式，自动切换为 image 模式
                if (mode === 'text' && isImageUrl(url)) {
                    mode = 'image';
                }

                try {
                    if (mode === 'download') {
                        const effectiveSourceMode = downloadSourceMode === 'text' ? 'text' : 'jina';
                        if (effectiveSourceMode === 'jina') {
                            try {
                                fetchedData = await fetchWithJinaReader(url);
                            } catch (jinaError) {
                                console.error(`Jina 下载路径失败，回退 text: ${jinaError.message}`);
                                try {
                                    fetchedData = await fetchWithDirectHttp(url);
                                } catch (directError) {
                                    console.error(`直接读取快速路径失败，回退浏览器: ${directError.message}`);
                                    if (shouldUseManagedChrome(url, 'text')) {
                                        try {
                                            fetchedData = await fetchWithManagedChrome(url, 'text');
                                        } catch (managedError) {
                                            console.error(`managed Chrome 路径失败，回退 Puppeteer: ${managedError.message}`);
                                            fetchedData = await fetchWithPuppeteer(url, 'text');
                                        }
                                    } else {
                                        fetchedData = await fetchWithPuppeteer(url, 'text');
                                    }
                                }
                            }
                        } else {
                            try {
                                fetchedData = await fetchWithDirectHttp(url);
                            } catch (directError) {
                                console.error(`直接读取快速路径失败，回退浏览器: ${directError.message}`);
                                if (shouldUseManagedChrome(url, 'text')) {
                                    try {
                                        fetchedData = await fetchWithManagedChrome(url, 'text');
                                    } catch (managedError) {
                                        console.error(`managed Chrome 路径失败，回退 Puppeteer: ${managedError.message}`);
                                        fetchedData = await fetchWithPuppeteer(url, 'text');
                                    }
                                } else {
                                    fetchedData = await fetchWithPuppeteer(url, 'text');
                                }
                            }
                        }

                        if (typeof fetchedData !== 'string' || !fetchedData.trim()) {
                            throw new Error("下载模式未提取到可写入的 Markdown 文本。");
                        }

                        output = {
                            status: "success",
                            result: await saveMarkdownToKnowledgeFolder({
                                url,
                                content: fetchedData,
                                knowledgeFolder,
                                fileName: outputFileName,
                                sourceMode: effectiveSourceMode
                            })
                        };
                        return output;
                    } else if (mode === 'jina') {
                        fetchedData = await fetchWithJinaReader(url);
                    } else if (mode === 'text') {
                        if (shouldUseManagedChrome(url, mode)) {
                            console.error(`检测到 managed Chrome 策略，使用托管浏览器 Profile: ${url}`);
                            try {
                                fetchedData = await fetchWithManagedChrome(url, mode);
                            } catch (managedError) {
                                console.error(`managed Chrome 路径失败，回退 Puppeteer: ${managedError.message}`);
                                fetchedData = await fetchWithPuppeteer(url, mode);
                            }
                        } else if (shouldUseBrowserFirst(url, mode)) {
                            console.error(`检测到浏览器优先策略，使用 Puppeteer 持久化 Profile: ${url}`);
                            fetchedData = await fetchWithPuppeteer(url, mode);
                        } else {
                            try {
                                fetchedData = await fetchWithDirectHttp(url);
                            } catch (directError) {
                                console.error(`直接读取快速路径失败，回退浏览器: ${directError.message}`);
                                if (shouldUseManagedChrome(url, mode)) {
                                    try {
                                        fetchedData = await fetchWithManagedChrome(url, mode);
                                    } catch (managedError) {
                                        console.error(`managed Chrome 路径失败，回退 Puppeteer: ${managedError.message}`);
                                        fetchedData = await fetchWithPuppeteer(url, mode);
                                    }
                                } else {
                                    fetchedData = await fetchWithPuppeteer(url, mode);
                                }
                            }
                        }
                    } else {
                        fetchedData = await fetchWithPuppeteer(url, mode);
                    }
                } catch (e) {
                    checkCancelled();
                    if (/URLFETCH_|already running|服务已关闭/.test(String(e.code || '') + e.message)) throw e;
                    const proxyPort = getCurrentUrlFetchCookieEnv().FETCH_PROXY_PORT;
                    if (proxyPort && mode !== 'download') {
                        try {
                            fetchedData = await fetchWithPuppeteer(url, mode, proxyPort);
                        } catch (proxyError) {
                            throw new Error(`直接访问和通过代理端口 ${proxyPort} 访问均失败。原始错误: ${e.message}, 代理错误: ${proxyError.message}`);
                        }
                    } else {
                        throw e;
                    }
                }

                if (mode === 'snapshot' || mode === 'image') {
                    output = { status: "success", result: fetchedData };
                } else {
                    const isEmptyString = typeof fetchedData === 'string' && !fetchedData.trim();
                    const isEmptyArray = Array.isArray(fetchedData) && fetchedData.length === 0;

                    if (isEmptyString || isEmptyArray) {
                        output = { status: "success", result: { content: [{ type: 'text', text: "成功获取网页，但提取到的内容为空。" }] } };
                    } else {
                        if (typeof fetchedData === 'object' && fetchedData.content) {
                            output = { status: "success", result: fetchedData };
                        } else {
                            output = { status: "success", result: { content: [{ type: 'text', text: typeof fetchedData === 'string' ? fetchedData : JSON.stringify(fetchedData) }] } };
                        }
                    }
                }
            }

        } catch (e) {
            let errorMessage;
            if (e instanceof SyntaxError) {
                errorMessage = "无效的 JSON 输入。";
            } else if (e instanceof Error) {
                errorMessage = e.message;
            } else {
                errorMessage = "发生未知错误。";
            }
            const errorMsgStr = `UrlFetch 错误: ${errorMessage}`;
            output = { status: "error", error: errorMsgStr, result: { content: [{ type: 'text', text: errorMsgStr }] } };
        }

        return output;
}

function numberOption(config, name, fallback, max) {
    const value = Number(config[name] ?? getCurrentUrlFetchCookieEnv()[name] ?? fallback);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${name}`);
    return value;
}

async function initialize(config = {}, dependencies = {}) {
    await pagePool.shutdown();
    const manager = dependencies.pluginManager;
    configure({
        ...config,
        IMAGESERVER_IMAGE_KEY: manager?.getResolvedPluginConfigValue('ImageServer', 'Image_Key') || config.IMAGESERVER_IMAGE_KEY
    });
    pagePool = new BrowserPool({
        maxPages: numberOption(config, 'URLFETCH_MAX_TABS', 5, 32),
        maxQueue: numberOption(config, 'URLFETCH_MAX_QUEUE', 100, 1000),
        queueTimeoutMs: numberOption(config, 'URLFETCH_QUEUE_TIMEOUT_MS', 90000, 90000),
        executionTimeoutMs: 60000,
        idleMs: numberOption(config, 'URLFETCH_BROWSER_IDLE_MS', 30000, 3600000)
    });
    serviceStopped = false;
}

async function processToolCall(data, context = {}) {
    if (serviceStopped) throw new Error('UrlFetch 服务已关闭');
    const controller = new AbortController();
    activeRequests.add(controller);
    const abort = () => controller.abort(context.signal?.reason || new Error('UrlFetch 请求已取消'));
    context.signal?.addEventListener('abort', abort, { once: true });
    if (context.signal?.aborted) abort();
    const timer = setTimeout(() => controller.abort(new Error('UrlFetch 请求总预算超时')), 160000);
    try {
        const output = await requestScope.run({ signal: controller.signal }, () => runRequest(data));
        controller.signal.throwIfAborted();
        if (output.status === 'error') throw new Error(output.error);
        return output.result;
    } finally {
        clearTimeout(timer);
        activeRequests.delete(controller);
        context.signal?.removeEventListener('abort', abort);
    }
}

async function shutdown() {
    serviceStopped = true;
    for (const controller of activeRequests) controller.abort(new Error('UrlFetch 服务已关闭'));
    await pagePool.shutdown();
}

module.exports = {
    initialize,
    processToolCall,
    shutdown,
    _poolStats: () => pagePool.stats(),
    _directHttp: { requestDirectHttp, fetchWithDirectHttp }
};

if (require.main === module) {
    (async () => {
        let input = '';
        for await (const chunk of stdin) input += chunk;
        try {
            await initialize();
            const result = await processToolCall(JSON.parse(input));
            process.stdout.write(JSON.stringify({ status: 'success', result }));
        } catch (error) {
            const text = `UrlFetch 错误: ${error.message}`;
            process.stdout.write(JSON.stringify({ status: 'error', error: text, result: { content: [{ type: 'text', text }] } }));
            process.exitCode = 1;
        } finally {
            await shutdown();
        }
    })().catch(error => { console.error(error); process.exitCode = 1; });
}
