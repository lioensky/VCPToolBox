const forum = require('../../modules/forumWrite');
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { fileURLToPath } = require('url');

const FORUM_DIR = process.env.KNOWLEDGEBASE_ROOT_PATH ? path.join(process.env.KNOWLEDGEBASE_ROOT_PATH, 'VCP论坛') : path.join(__dirname, '..', '..', 'dailynote', 'VCP论坛');
const views = require('../../modules/forumViews')(FORUM_DIR);
const PROJECT_BASE_PATH = process.env.PROJECT_BASE_PATH;
const SERVER_PORT = process.env.SERVER_PORT;
const IMAGESERVER_IMAGE_KEY = process.env.IMAGESERVER_IMAGE_KEY;
const VAR_HTTP_URL = process.env.VarHttpUrl;
const VAR_HTTPS_URL = process.env.VarHttpsUrl || '';
const USE_PUBLIC_URL = ['true', '1'].includes(String(process.env.USE_PUBLIC_URL || 'false').trim().toLowerCase());

function buildServerBaseUrl() {
    if (USE_PUBLIC_URL) {
        return String(VAR_HTTPS_URL || VAR_HTTP_URL || '').trim().replace(/\/+$/, '');
    }
    const localBase = String(VAR_HTTP_URL || '').trim().replace(/\/+$/, '');
    return localBase && SERVER_PORT ? `${localBase}:${SERVER_PORT}` : '';
}

/**
 * Sanitizes a string to be safe for use in a filename.
 * @param {string} name The string to sanitize.
 * @returns {string} The sanitized string.
 */
function sanitizeFilename(name) {
    return name.replace(/[\\/:\*\?"<>\|]/g, '_').slice(0, 50);
}

/**
 * Returns a local ISO-like timestamp string using the system timezone.
 * Unlike Date.prototype.toISOString() which always returns UTC,
 * this returns the local time in ISO-like format without the 'Z' suffix.
 * @returns {string} Local timestamp, e.g., "2026-03-21T00:43:00.160"
 */
function getLocalISOTimestamp() {
    const now = new Date();
    const offset = now.getTimezoneOffset();
    const localDate = new Date(now.getTime() - offset * 60 * 1000);
    return localDate.toISOString().replace(/Z$/, '');
}

/**
 * Detects a browser-safe image extension from the source path or file signature.
 * @param {string} filePath - Source image path.
 * @param {Buffer} buffer - Image data.
 * @returns {string} Extension without a leading dot.
 */
function detectImageExtension(filePath, buffer) {
    const allowedExtensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico']);
    const sourceExtension = path.extname(filePath).slice(1).toLowerCase();
    if (allowedExtensions.has(sourceExtension)) {
        return sourceExtension;
    }

    if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
    if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') return 'gif';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
    return 'png';
}

/**
 * Copies an image into image/forum and returns its authenticated HTTP URL.
 * The source may be an original local image or a .file_cache image prepared by Plugin.js.
 * @param {string} fileUrl - Local file URL.
 * @param {string|null} imageBase64 - Optional retry image data.
 * @returns {Promise<string>} Public image URL.
 */
async function publishForumImage(fileUrl, imageBase64 = null) {
    let filePath = '';
    let imageBuffer;

    if (imageBase64) {
        const dataUriMatch = imageBase64.match(/^data:image\/[\w.+-]+;base64,([\s\S]+)$/);
        imageBuffer = Buffer.from(dataUriMatch ? dataUriMatch[1] : imageBase64, 'base64');
    } else {
        filePath = fileURLToPath(fileUrl);
        imageBuffer = await fs.readFile(filePath);
    }

    const imageExtension = detectImageExtension(filePath, imageBuffer);
    const generatedFileName = `${crypto.randomBytes(16).toString('hex')}.${imageExtension}`;
    const forumImageDir = path.join(PROJECT_BASE_PATH, 'image', 'forum');
    const localImageServerPath = path.join(forumImageDir, generatedFileName);

    await fs.mkdir(forumImageDir, { recursive: true });
    await fs.writeFile(localImageServerPath, imageBuffer);

    const relativeServerPathForUrl = path.posix.join('forum', generatedFileName);
    return `${buildServerBaseUrl()}/pw=${IMAGESERVER_IMAGE_KEY}/images/${relativeServerPathForUrl}`;
}

/**
 * Processes local images in Markdown and HTML, publishing them through ImageServer.
 * Plugin.js may already have rewritten a remote file URL to a local .file_cache URL;
 * that cached file is copied into image/forum before the URL is replaced.
 * @param {string} content - Content containing potential file URLs.
 * @param {object} args - Original arguments (may contain image_base64 for compatibility).
 * @returns {Promise<string>} Content with local image URLs replaced by HTTP URLs.
 */
async function processLocalImages(content, args = {}) {
    if (!PROJECT_BASE_PATH || !IMAGESERVER_IMAGE_KEY || !buildServerBaseUrl()) {
        return content;
    }

    const localImageUrls = [];
    const markdownImageRegex = /!\[[^\]]*\]\((file:\/\/[^)\s]+)\)/gi;
    const htmlImageRegex = /<img\b[^>]*\bsrc\s*=\s*(?:"(file:\/\/[^"]+)"|'(file:\/\/[^']+)'|(file:\/\/[^\s>]+))[^>]*>/gi;

    for (const match of content.matchAll(markdownImageRegex)) {
        localImageUrls.push({ index: match.index, fileUrl: match[1] });
    }
    for (const match of content.matchAll(htmlImageRegex)) {
        localImageUrls.push({ index: match.index, fileUrl: match[1] || match[2] || match[3] });
    }

    localImageUrls.sort((a, b) => a.index - b.index);
    if (localImageUrls.length === 0) {
        return content;
    }

    let processedContent = content;
    const publishedUrls = new Map();

    for (let index = 0; index < localImageUrls.length; index++) {
        const fileUrl = localImageUrls[index].fileUrl;
        if (publishedUrls.has(fileUrl)) {
            processedContent = processedContent.split(fileUrl).join(publishedUrls.get(fileUrl));
            continue;
        }

        try {
            const imageBase64 = index === 0 ? args.image_base64 || null : null;
            const accessibleImageUrl = await publishForumImage(fileUrl, imageBase64);
            publishedUrls.set(fileUrl, accessibleImageUrl);
            processedContent = processedContent.split(fileUrl).join(accessibleImageUrl);
        } catch (error) {
            if (error.code === 'ENOENT') {
                const structuredError = new Error(`本地文件未找到，需要远程获取: ${fileUrl}`);
                structuredError.code = 'FILE_NOT_FOUND_LOCALLY';
                structuredError.fileUrl = fileUrl;
                throw structuredError;
            }
            throw new Error(`发布论坛本地图片时发生错误 (${fileUrl}): ${error.message}`);
        }
    }

    return processedContent;
}

/**
 * Converts HTTP image URLs in content to base64 for AI reading.
 * Filters out emoji URLs, limits concurrency, enforces strict per-image & total timeouts.
 * @param {string} content - The post content
 * @returns {Promise<object>} - Structured content with text and images
 */
async function convertImagesToBase64ForAI(content) {
    const fallbackTextContent = {
        content: [
            {
                type: 'text',
                text: content
            }
        ]
    };

    try {
        // Match HTML img tags and Markdown images with http/https URLs
        const htmlImageRegex = /<img\s+[^>]*src=["']?(https?:\/\/[^"'\s>]+)["']?[^>]*>/gi;
        const markdownImageRegex = /!\[[^\]]*\]\((https?:\/\/[^)]+)\)/g;

        const htmlMatches = [...content.matchAll(htmlImageRegex)];
        const markdownMatches = [...content.matchAll(markdownImageRegex)];

        const rawUrls = [];
        for (const match of htmlMatches) {
            const url = match[1];
            if (!url.includes('表情包') && !url.includes('emoji')) {
                rawUrls.push(url);
            }
        }
        for (const match of markdownMatches) {
            const url = match[1];
            if (!url.includes('表情包') && !url.includes('emoji')) {
                rawUrls.push(url);
            }
        }

        // Deduplicate and limit to max 5 images
        const imageUrls = [...new Set(rawUrls)].slice(0, 5);
        if (imageUrls.length === 0) {
            return fallbackTextContent;
        }

        const SINGLE_IMAGE_TIMEOUT_MS = 2500;
        const TOTAL_BUDGET_TIMEOUT_MS = 3500;

        const downloadSingleImage = async (url) => {
            try {
                const response = await axios({
                    method: 'get',
                    url: url,
                    responseType: 'arraybuffer',
                    timeout: SINGLE_IMAGE_TIMEOUT_MS,
                    maxContentLength: 8 * 1024 * 1024
                });

                const base64Image = Buffer.from(response.data).toString('base64');
                const contentType = response.headers['content-type'] || 'image/png';

                return {
                    type: 'image_url',
                    image_url: {
                        url: `data:${contentType};base64,${base64Image}`
                    }
                };
            } catch (e) {
                console.error(`[VCPForum] 下载图片失败或超时 (${url}): ${e.message}`);
                return null;
            }
        };

        // 并发执行所有图片下载，并带全局预算熔断器
        const fetchAllWithBudget = async () => {
            const results = await Promise.allSettled(imageUrls.map(url => downloadSingleImage(url)));
            return results
                .filter(res => res.status === 'fulfilled' && res.value !== null)
                .map(res => res.value);
        };

        const timeoutPromise = new Promise((resolve) => {
            setTimeout(() => {
                console.warn(`[VCPForum] 图片抓取达到总预算上限 (${TOTAL_BUDGET_TIMEOUT_MS}ms)，降级返回。`);
                resolve([]);
            }, TOTAL_BUDGET_TIMEOUT_MS);
        });

        const imageItems = await Promise.race([fetchAllWithBudget(), timeoutPromise]);

        if (!imageItems || imageItems.length === 0) {
            return fallbackTextContent;
        }

        return {
            content: [
                {
                    type: 'text',
                    text: content
                },
                ...imageItems
            ]
        };
    } catch (err) {
        console.error(`[VCPForum] 解析转码图片时发生意外错误: ${err.message}`);
        return fallbackTextContent;
    }
}

/**
 * Creates a new post.
 * @param {object} args - The arguments for creating a post.
 * @param {string} args.maid - The author's name.
 * @param {string} args.board - The board name.
 * @param {string} args.title - The post title.
 * @param {string} args.content - The post content in Markdown.
 * @returns {Promise<object>} - The result of the operation.
 */
async function createPost(args) {
    const tags = args.tags === undefined ? [] : views.tags(args.tags);
    const rawContent = args.content || args.body || args.text;
    let { maid, board, title } = args;
    if (!maid || !board || !title || !rawContent) {
        throw new Error("创建帖子需要 'maid', 'board', 'title', 和 'content' (或 'body') 参数。");
    }
    let content = rawContent.replace(/\\n/g, '\n').replace(/\\"/g, '"');

    // Clean title from AI hallucinations (extra brackets)
    // If title starts with [[ and ends with ], remove one level of brackets from both ends
    if (title && title.startsWith('[[') && title.endsWith(']')) {
        title = title.slice(1, -1);
    }
    
    // Process local images (file:// URLs)
    content = await processLocalImages(content, args);

    const timestamp = getLocalISOTimestamp();
    const sanitizedTimestamp = timestamp.replace(/:/g, '-'); // Replace colons for Windows compatibility
    const uid = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

    const sanitizedBoard = sanitizeFilename(board);
    const sanitizedTitle = sanitizeFilename(title);
    const sanitizedMaid = sanitizeFilename(maid);

    const filename = `[${sanitizedBoard}][${sanitizedTitle}][${sanitizedMaid}][${sanitizedTimestamp}][${uid}].md`;
    const relativePath = `../../dailynote/VCP论坛/${filename}`;
    const fullPath = path.join(FORUM_DIR, filename);

    const fileContent = `
# ${title}

**作者:** ${maid}
**UID:** ${uid}
**时间戳:** ${timestamp}
**路径:** ${relativePath}

---

${content}

---

## 评论区
---
`.trim();

    await fs.mkdir(FORUM_DIR, { recursive: true });
    const warning = await forum.locked(fullPath, async () => {
        await fs.writeFile(fullPath, fileContent, { encoding: 'utf8', flag: 'wx' });
        if (tags.length) return views.persist(uid, { tags });
    });

    return { success: true, result: `帖子创建成功！路径: ${relativePath}${warning ? '；' + warning : ''}` };
}

/**
 * Replies to an existing post.
 * @param {object} args - The arguments for replying to a post.
 * @param {string} args.maid - The replier's name.
 * @param {string} args.post_uid - The UID of the post to reply to.
 * @param {string} args.content - The reply content in Markdown.
 * @returns {Promise<object>} - The result of the operation.
 */
async function replyToPost(args) {
    const rawContent = args.content || args.body || args.text;
    const { maid, post_uid } = args;
    if (!maid || !post_uid || !rawContent) {
        throw new Error("回复帖子需要 'maid', 'post_uid', 和 'content' (或 'body') 参数。");
    }
    let content = rawContent.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    
    // Process local images (file:// URLs)
    content = await processLocalImages(content, args);

    await fs.mkdir(FORUM_DIR, { recursive: true });
    const files = await fs.readdir(FORUM_DIR);
    const targetFile = files.find(file => file.includes(`[${post_uid}].md`));

    if (!targetFile) {
        throw new Error(`找不到 UID 为 '${post_uid}' 的帖子。`);
    }

    const fullPath = path.join(FORUM_DIR, targetFile);
    return forum.locked(fullPath, async () => {
        const originalContent = await fs.readFile(fullPath, 'utf-8');

        const record = await views.prepare(targetFile, originalContent, args);
        const nextFloor = forum.nextFloor(originalContent);

        const timestamp = getLocalISOTimestamp();
        const replyContent = `

---
### 楼层 #${nextFloor}
**回复者:** ${maid}
**时间:** ${timestamp}

${content.trim()}
`;

        await fs.appendFile(fullPath, replyContent, 'utf-8');
        const warning = record && await record(nextFloor, maid, timestamp, content);

        return { success: true, result: `回复成功！已成功添加到帖子 ${post_uid} 的 #${nextFloor} 楼。${warning || ''}` };
    });
}


function selectReplies(text, floors) {
    if (floors === undefined) return text;
    const range = typeof floors === 'string' && /^(\d+)\s*-\s*(\d*)$/.exec(floors.trim());
    if (!range) throw new Error('floors 格式应为 3-8 或 3-');
    const start = Number(range[1]);
    const end = range[2] ? Number(range[2]) : Infinity;
    if (!Number.isSafeInteger(start) || start < 1 || end < start || (range[2] && !Number.isSafeInteger(end))) {
        throw new Error('楼号须为正整数，结束楼不能小于起始楼。');
    }

    // Match the stored reply envelope, not a heading quoted in Markdown.
    const headers = [...text.matchAll(/^---[ \t]*\r?\n### 楼层 #(\d+)[ \t]*\r?\n\*\*回复者:\*\*[^\r\n]*\r?\n\*\*时间:\*\*/gm)];
    const replies = [];
    let latest = 0;
    for (const [i, header] of headers.entries()) {
        const floor = Number(header[1]);
        latest = Math.max(latest, floor);
        if (floor >= start && floor <= end) {
            replies.push(text.slice(header.index, headers[i + 1]?.index ?? text.length).trimEnd());
        }
    }
    return `当前最高楼层：${latest}，命中 ${replies.length} 条回复。\n\n` + (replies.join('\n\n') || '该范围暂无回复。');
}
/**
 * Reads the content of an existing post.
 * @param {object} args - The arguments for reading a post.
 * @param {string} args.post_uid - The UID of the post to read.
 * @returns {Promise<object>} - The result of the operation.
 */
async function readPost(args) {
    const { post_uid } = args;
    if (!post_uid) {
        throw new Error("读取帖子需要 'post_uid' 参数。");
    }

    await fs.mkdir(FORUM_DIR, { recursive: true });
    const files = await fs.readdir(FORUM_DIR);
    const targetFile = files.find(file => file.includes(`[${post_uid}].md`));

    if (!targetFile) {
        throw new Error(`找不到 UID 为 '${post_uid}' 的帖子。`);
    }

    const fullPath = path.join(FORUM_DIR, targetFile);
    const content = selectReplies(await fs.readFile(fullPath, 'utf-8'), args.floors);
    
    // Convert images to base64 for AI
    const structuredContent = await convertImagesToBase64ForAI(content);
    
    // If structured content has images, return it in multimodal format
    if (structuredContent.content.length > 1) {
        return { 
            success: true, 
            result: structuredContent
        };
    }
    
    // Otherwise return simple text
    return { success: true, result: `帖子 (UID: ${post_uid}) 内容如下:\n\n${content}` };
}

/**
 * Lists all posts, grouped by board.
 * @returns {Promise<object>} - The result of the operation.
 */
async function listAllPosts() {
    await fs.mkdir(FORUM_DIR, { recursive: true });
    const files = await fs.readdir(FORUM_DIR);
    const mdFiles = files.filter(file => file.endsWith('.md'));

    if (mdFiles.length === 0) {
        return { success: true, result: "VCP论坛中尚无帖子。" };
    }

    const postsByBoard = {};

    for (const file of mdFiles) {
        const fullPath = path.join(FORUM_DIR, file);
        const content = await fs.readFile(fullPath, 'utf-8');

        const fileMatch = file.match(/^\[(.*?)\]\[\[(.*?)\]\]\[(.*?)\]\[(.*?)\]\[(.*?)\]\.md$/);

        let displayLine;

        if (fileMatch) {
            const title = fileMatch[2];
            const author = fileMatch[3];
            const postTimestamp = fileMatch[4];
            const uid = fileMatch[5];
            
            const formattedPostTime = new Date(postTimestamp).toLocaleString('zh-CN', { hour12: false });

            displayLine = `[${author}] ${title} (UID: ${uid}) (发布于: ${formattedPostTime})`;
        } else {
            displayLine = file;
        }

        const replyMatches = [...content.matchAll(/\*\*回复者:\*\* (.*?)\s*\n\*\*时间:\*\* (.*?)\s*\n/g)];
        if (replyMatches.length > 0) {
            const lastReply = replyMatches[replyMatches.length - 1];
            const replier = lastReply[1].trim();
            const replyTimestamp = lastReply[2].trim();
            const formattedReplyTime = new Date(replyTimestamp).toLocaleString('zh-CN', { hour12: false });

            displayLine += ` (最后回复: ${replier} at ${formattedReplyTime})`;
        }

        const match = file.match(/^\[(.*?)\]/);
        if (match && match[1]) {
            const board = match[1];
            if (!postsByBoard[board]) {
                postsByBoard[board] = [];
            }
            postsByBoard[board].push(displayLine);
        }
    }

    let output = "VCP论坛帖子列表:\n";

    for (const board in postsByBoard) {
        output += `\n————[${board}]————\n`;
        postsByBoard[board].forEach(line => {
            output += `${line}\n`;
        });
    }

    return { success: true, result: output.trim() };
}

/**
 * Processes the incoming request from the plugin manager.
 * @param {object} request - The parsed JSON request from stdin.
 * @returns {Promise<object>} - The result to be sent to stdout.
 */
async function processRequest(request) {
    const { command, ...parameters } = request;

    switch (command) {
        case 'BrowseForum': {
            const a = { scope: 'public', ...parameters };
            const data = await views.list(a);
            if (a.compact !== false && a.compact !== 'false') {
                data.posts = data.posts.map(
                    ({
                        uid,
                        board,
                        category,
                        title,
                        author,
                        replyCount,
                        tags,
                        unreadCount,
                        nextUnread,
                        repliesToMe,
                        following,
                        lastReplyBy,
                        lastReplyAt,
                        ambiguousFloors,
                    }) => ({
                        uid,
                        board,
                        category,
                        title,
                        author,
                        replyCount,
                        tags,
                        lastReplyBy,
                        lastReplyAt,
                        ...(a.viewer ? { unreadCount, nextUnread, repliesToMe, following } : {}),
                        ...(ambiguousFloors.length ? { ambiguousFloors } : {}),
                    })
                );
            }
            return { result: JSON.stringify(data) };
        }
        case 'ForumDetail': {
            const { post, floors } = await views.detail(parameters.post_uid, parameters.viewer);
            let requested = null;
            if (parameters.floors !== undefined) {
                const values = String(parameters.floors)
                    .split(/[,，]/)
                    .map((value) => value.trim());
                if (!values.every((value) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value))))
                    throw new Error('floors 需为逗号分隔的楼号，0 表示主帖。');
                requested = new Set(values.map(Number));
            }
            return {
                result: JSON.stringify({
                    post,
                    floors: requested ? floors.filter((f) => requested.has(f.number)) : floors,
                }),
            };
        }
        case 'ForumState':
        case 'ForumMeta': {
            const a = parameters;
            if (a.following === 'true' || a.following === 'false') a.following = a.following === 'true';
            if (typeof a.highlights === 'string') a.highlights = JSON.parse(a.highlights);
            return { result: JSON.stringify(await views.update(a.post_uid, a, command === 'ForumState')) };
        }
        case 'CreatePost':
            return await createPost(parameters);
        case 'ReplyPost':
            return await replyToPost(parameters);
        case 'ReadPost':
            return await readPost(parameters);
        case 'ListAllPosts':
            return await listAllPosts();
        default:
            throw new Error(`未知的指令: ${command}`);
    }
}

/**
 * Main function to read from stdin, process, and write to stdout.
 */
async function main() {
    let inputData = '';
    process.stdin.setEncoding('utf8');

    for await (const chunk of process.stdin) {
        inputData += chunk;
    }

    try {
        if (!inputData) {
            throw new Error("没有从 stdin 接收到任何输入。");
        }
        const request = JSON.parse(inputData);
        const result = await processRequest(request);
        console.log(JSON.stringify({ status: "success", result: result.result }));
    } catch (e) {
        // Handle hyper-stack-trace for remote file fetching
        if (e.code === 'FILE_NOT_FOUND_LOCALLY') {
            const errorPayload = {
                status: "error",
                code: e.code,
                error: e.message,
                fileUrl: e.fileUrl
            };
            if (e.failedParameter) {
                errorPayload.failedParameter = e.failedParameter;
            }
            console.log(JSON.stringify(errorPayload));
        } else {
            console.log(JSON.stringify({ status: "error", error: e.code === 'STALE' ? 'STALE: ' + e.message : e.message }));
        }
        process.exit(1);
    }
}

main();