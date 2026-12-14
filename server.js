const http = require("http");

const fs = require("fs");

const fsp = require("fs/promises");

const path = require("path");

const os = require("os");

const crypto = require("crypto");

const zlib = require("zlib");

const {URL: URL} = require("url");

const ROOT = __dirname;

const DATA_DIR = path.join(ROOT, "data");

const REPLAY_VIDEO_DIR = path.join(DATA_DIR, "replays");

const STORE_PATH = path.join(DATA_DIR, "store.json");

const BLOG_VIEWS_DIR = process.env.WEBX_BLOG_VIEWS_DIR || path.join(os.homedir(), ".webxds");
const BLOG_VIEWS_PATH = path.join(BLOG_VIEWS_DIR, "blog-views.json");

const ADMIN_MEDIA_DIR = path.join(ROOT, "assets", "images", "admin-content");

const PORT = Number(process.env.PORT || 3e3);

const BASE_PATH = normalizeBasePath(process.env.BASE_PATH || "");

const LIVE_WINDOW_MS = 45e3;

const SESSION_RETENTION_MS = 1e3 * 60 * 60 * 24 * 7;

const EVENT_RETENTION = 500;

const REPLAY_RETENTION = 120;

const REPLAY_EVENT_LIMIT = 3e4;

const ADMIN_SESSION_TTL_MS = 1e3 * 60 * 60 * 24 * 7;

const BLOG_VIEW_DEDUPLICATION_MS = 1e3 * 60 * 60 * 24;

const MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".mp4": "video/mp4",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8"
};

const COMPRESSIBLE_EXTENSIONS = new Set([ ".html", ".css", ".js", ".json", ".svg", ".xml", ".txt" ]);

const LONG_CACHE_EXTENSIONS = new Set([ ".css", ".js", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2" ]);

function createStaticEtag(stats) {
    return `W/"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;
}

function getStaticCacheControl(ext) {
    if (ext === ".html") return "no-cache, must-revalidate";
    if (LONG_CACHE_EXTENSIONS.has(ext)) return "public, max-age=2592000, stale-while-revalidate=86400";
    return "public, max-age=300";
}

function getStaticExpires(ext) {
    if (ext === ".html") return "0";
    const seconds = LONG_CACHE_EXTENSIONS.has(ext) ? 2592e3 : 300;
    return new Date(Date.now() + seconds * 1e3).toUTCString();
}

function acceptsEncoding(req, encoding) {
    return new RegExp(`(?:^|,|\\s)${encoding}(?:,|;|\\s|$)`).test(String(req.headers["accept-encoding"] || ""));
}

function getContentEncoding(req, ext) {
    if (!COMPRESSIBLE_EXTENSIONS.has(ext)) return "";
    if (acceptsEncoding(req, "br") && typeof zlib.brotliCompress === "function") return "br";
    if (acceptsEncoding(req, "gzip")) return "gzip";
    return "";
}

function compressPayload(payload, encoding, callback) {
    if (encoding === "br") {
        zlib.brotliCompress(payload, {
            params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: 5
            }
        }, callback);
        return;
    }
    if (encoding === "gzip") {
        zlib.gzip(payload, {
            level: 6
        }, callback);
        return;
    }
    callback(null, payload);
}

function sendStaticBody(req, res, headers, payload, ext) {
    const encoding = getContentEncoding(req, ext);
    if (COMPRESSIBLE_EXTENSIONS.has(ext)) headers.Vary = "Accept-Encoding";
    if (!encoding) {
        headers["Content-Length"] = payload.length;
        res.writeHead(200, headers);
        if (req.method === "HEAD") {
            res.end();
            return;
        }
        res.end(payload);
        return;
    }
    compressPayload(payload, encoding, (error, compressed) => {
        if (error) {
            headers["Content-Length"] = payload.length;
            res.writeHead(200, headers);
            if (req.method === "HEAD") {
                res.end();
                return;
            }
            res.end(payload);
            return;
        }
        headers["Content-Encoding"] = encoding;
        headers["Content-Length"] = compressed.length;
        res.writeHead(200, headers);
        if (req.method === "HEAD") {
            res.end();
            return;
        }
        res.end(compressed);
    });
}

function normalizeBasePath(value) {
    const cleaned = String(value || "").trim().replace(/\/+$/g, "");
    if (!cleaned || cleaned === "/") return "";
    return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

function stripBasePath(pathname) {
    if (!BASE_PATH) return pathname;
    if (pathname === BASE_PATH) return "/";
    if (pathname.startsWith(`${BASE_PATH}/`)) return pathname.slice(BASE_PATH.length) || "/";
    return null;
}

function rewriteHtmlForBasePath(html) {
    if (!BASE_PATH) return html;
    const prefixScript = `<script>(function(base){window.WEBX_BASE_PATH=base;function p(u){return typeof u==="string"&&u.charAt(0)==="/"&&u.slice(0,2)!=="//"?base+u:u}var f=window.fetch;if(f){window.fetch=function(input,init){if(typeof input==="string"){input=p(input)}return f.call(this,input,init)}}var b=navigator.sendBeacon;if(b){navigator.sendBeacon=function(url,data){return b.call(this,p(url),data)}}var X=window.XMLHttpRequest;if(X){var o=X.prototype.open;X.prototype.open=function(method,url){arguments[1]=p(url);return o.apply(this,arguments)}}var E=window.EventSource;if(E){window.EventSource=function(url,config){return new E(p(url),config)}}})(${JSON.stringify(BASE_PATH)});<\/script>`;
    let output = html.replace(/\b(href|src|action)=("|')\/(?!\/|#)/g, `$1=$2${BASE_PATH}/`).replace(/\bcontent=("|')\/(?!\/|#)/g, `content=$1${BASE_PATH}/`).replace(/url\((['"]?)\/(?!\/)/g, `url($1${BASE_PATH}/`);
    if (!output.includes("window.WEBX_BASE_PATH")) {
        output = output.replace("</head>", `${prefixScript}\n</head>`);
    }
    return output;
}

const sseClients = new Set;

const adminSessions = new Map;

fs.mkdirSync(REPLAY_VIDEO_DIR, {
    recursive: true
});

fs.mkdirSync(ADMIN_MEDIA_DIR, {
    recursive: true
});

function nowIso() {
    return (new Date).toISOString();
}

function readJsonFile(filePath) {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
}

function readStore() {
    try {
        return readJsonFile(STORE_PATH);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        console.error("Error reading store:", error.message);
        return {
            settings: {},
            pages: {},
            services: [],
            leads: [],
            tracking: {}
        };
    }
}

function writeStore(store) {
    const tempPath = STORE_PATH + ".tmp";
    const payload = JSON.stringify(store, null, 2);
    try {
        fs.writeFileSync(tempPath, payload, "utf8");
        fs.renameSync(tempPath, STORE_PATH);
    } catch (error) {
        if (error && (error.code === "EACCES" || error.code === "EPERM")) {
            fs.writeFileSync(STORE_PATH, payload, "utf8");
            return;
        }
        throw error;
    }
}

function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
    });
    res.end(JSON.stringify(payload));
}

function sendPublicBlogJson(res, statusCode, payload) {
    res.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
    });
    res.end(JSON.stringify(payload));
}

function parseBody(req) {
    return new Promise((resolve, reject) => {
        let body = "";
        req.on("data", chunk => {
            body += chunk;
            if (body.length > 15e6) {
                reject(new Error("Payload too large"));
                req.destroy();
            }
        });
        req.on("end", () => {
            if (!body) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(body));
            } catch (error) {
                reject(error);
            }
        });
        req.on("error", reject);
    });
}

function parseBinaryBody(req, maxBytes = 25e6) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on("data", chunk => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error("Payload too large"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}

function sanitizeText(value, fallback = "") {
    return String(value == null ? fallback : value).trim();
}

function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function escapeAttr(value) {
    return escapeHtml(value).replace(/`/g, "&#96;");
}

function escapeUrl(value, fallback = "#") {
    const text = sanitizeText(value, fallback);
    if (!text) return fallback;
    if (/^(https?:|mailto:|tel:|\/|#)/i.test(text)) return text;
    return fallback;
}

function formatBlogDateLabel(value) {
    const date = value ? new Date(value) : new Date;
    if (Number.isNaN(date.getTime())) return formatBlogDateLabel(nowIso());
    return `Date: ${date.toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "2-digit"
    }).replace(/ /g, " ")}`;
}

function normalizeBlogTags(value) {
    return (Array.isArray(value) ? value : String(value || "").split(",")).map(entry => sanitizeText(entry)).filter(Boolean).slice(0, 8);
}

function saveAdminImageUpload(fileName, dataUrl) {
    const match = String(dataUrl || "").match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
    if (!match) throw new Error("Unsupported image format");
    const extension = match[1].toLowerCase() === "jpeg" ? "jpg" : match[1].toLowerCase();
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length) throw new Error("Empty image payload");
    if (buffer.length > 8 * 1024 * 1024) throw new Error("Image too large. Please keep it under 8 MB.");
    const baseName = sanitizeText(path.parse(String(fileName || "image")).name, "image").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "image";
    const outputName = `${Date.now()}-${baseName}.${extension}`;
    const absolutePath = path.join(ADMIN_MEDIA_DIR, outputName);
    return fsp.writeFile(absolutePath, buffer).then(() => `/assets/images/admin-content/${outputName}`);
}

function cloneData(value) {
    return JSON.parse(JSON.stringify(value));
}

function safeNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function slugify(value) {
    return sanitizeText(value, "item").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

function normalizeUsername(value) {
    return sanitizeText(value).toLowerCase();
}

function hashPassword(value) {
    return crypto.createHash("sha256").update(`webx-admin:${sanitizeText(value)}`).digest("hex");
}

function createId(prefix) {
    return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

function createServiceId() {
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    return `WX-${date}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

function createSectionId(type) {
    return createId(`home-${sanitizeText(type, "section").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`);
}

function parseCookies(req) {
    const raw = String(req.headers.cookie || "");
    return raw.split(";").reduce((acc, entry) => {
        const [key, ...rest] = entry.trim().split("=");
        if (!key) return acc;
        acc[key] = decodeURIComponent(rest.join("=") || "");
        return acc;
    }, {});
}

function serializeAdminUser(user) {
    return {
        id: user.id,
        name: user.name,
        username: user.username,
        role: user.role,
        status: user.status
    };
}

function ensureAdminUsers(store) {
    if (Array.isArray(store.settings.adminUsers) && store.settings.adminUsers.length) return;
    store.settings.adminUsers = [ {
        id: "admin-piyush",
        name: "Piyush Gohil",
        username: "piyush.gohil",
        role: "Owner Admin",
        passwordHash: hashPassword("PG@Webx2026!"),
        status: "active"
    }, {
        id: "admin-harsh",
        name: "Harsh Hariyani",
        username: "harsh.hariyani",
        role: "Developer Admin",
        passwordHash: hashPassword("HH@Webx2026!"),
        status: "active"
    } ];
}

function getPageKey(pathname) {
    if (pathname === "/") return "home";
    if (pathname.includes("/services")) return "services";
    if (pathname.includes("/about")) return "about";
    if (pathname.includes("/contact")) return "contact";
    if (pathname.includes("/faq")) return "faq";
    if (pathname.includes("/blog")) return "blogs";
    return "home";
}

const GENERIC_PAGE_INCLUDE_PATHS = new Set([ "/pages/main/about.html", "/pages/main/contact-page.html", "/pages/main/faq.html", "/pages/main/services.html", "/pages/blogs/blogs.html", "/pages/blogs/ai-driven-personalization-ux-design-2026.html", "/pages/blogs/blog-apple.html", "/pages/blogs/high-converting-landing-page-2026.html", "/pages/blogs/website-redesign-checklist-2026.html", "/pages/legal/privacy-policy.html", "/pages/legal/term-condition.html", "/pages/system/service-form.html", "/pages/system/thank-you-page.html" ]);

const GENERIC_PAGE_EXCLUDE_PATHS = new Set([ "/pages/main/work.html", "/pages/system/admin-dashboard.html" ]);

function isAdminTrackingPath(urlPath) {
    const normalized = normalizeUrlPath(urlPath).toLowerCase();
    return normalized === "/pages/system/admin-dashboard.html" || normalized.startsWith("/admin") || normalized.includes("admin-dashboard") || normalized.startsWith("/api/admin");
}

function isPublicWebsitePath(urlPath) {
    const normalized = normalizeUrlPath(urlPath).toLowerCase();
    if (!normalized.endsWith(".html") && normalized !== "/") return false;
    return !isAdminTrackingPath(normalized);
}

const EDITABLE_BODY_TAGS = new Set([ "header", "footer", "section", "nav", "article", "aside" ]);

const VOID_TAGS = new Set([ "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr" ]);

function normalizeUrlPath(filePath) {
    return `/${String(filePath || "").replace(/\\/g, "/").replace(/^\/+/, "")}`;
}

function isGenericPagePath(urlPath) {
    const normalized = normalizeUrlPath(urlPath);
    if (!normalized.endsWith(".html")) return false;
    if (!GENERIC_PAGE_INCLUDE_PATHS.has(normalized)) return false;
    if (GENERIC_PAGE_EXCLUDE_PATHS.has(normalized)) return false;
    return true;
}

function getGenericPageKey(urlPath) {
    const normalized = normalizeUrlPath(urlPath);
    if (normalized === "/pages/main/about.html") return "about";
    if (normalized === "/pages/main/services.html") return "services";
    if (normalized === "/pages/main/contact-page.html") return "contact";
    if (normalized === "/pages/main/faq.html") return "faq";
    if (normalized === "/pages/blogs/blogs.html") return "blogs";
    return sanitizeText(path.posix.basename(normalized, ".html"), "page");
}

function getGenericPageName(urlPath) {
    const baseName = sanitizeText(path.posix.basename(normalizeUrlPath(urlPath), ".html"), "page");
    return baseName.replace(/[-_]+/g, " ").replace(/\b\w/g, match => match.toUpperCase());
}

function getGenericPageSummary(urlPath, sections = []) {
    const folder = sanitizeText(path.posix.dirname(normalizeUrlPath(urlPath)).split("/").pop(), "website");
    const sectionCount = sections.length;
    return `${folder} page • ${sectionCount} editable section${sectionCount === 1 ? "" : "s"}`;
}

function listGenericPagePaths() {
    return Array.from(GENERIC_PAGE_INCLUDE_PATHS).sort();
}

function readTagAt(html, startIndex) {
    if (html[startIndex] !== "<" || html.startsWith("\x3c!--", startIndex) || html.startsWith("</", startIndex)) return null;
    let cursor = startIndex + 1;
    while (cursor < html.length && /\s/.test(html[cursor])) cursor += 1;
    const match = html.slice(cursor).match(/^([a-zA-Z0-9-]+)/);
    if (!match) return null;
    const tagName = match[1].toLowerCase();
    let index = cursor + match[1].length;
    let quote = "";
    while (index < html.length) {
        const character = html[index];
        if (quote) {
            if (character === quote) quote = "";
        } else if (character === '"' || character === "'") {
            quote = character;
        } else if (character === ">") {
            const raw = html.slice(startIndex, index + 1);
            return {
                tagName: tagName,
                raw: raw,
                endIndex: index + 1,
                selfClosing: /\/\s*>$/.test(raw) || VOID_TAGS.has(tagName)
            };
        }
        index += 1;
    }
    return null;
}

function findElementEnd(html, startIndex) {
    const openTag = readTagAt(html, startIndex);
    if (!openTag) return null;
    if (openTag.selfClosing) return {
        ...openTag,
        closeStart: openTag.endIndex,
        endIndex: openTag.endIndex
    };
    const tagName = openTag.tagName;
    let depth = 1;
    let cursor = openTag.endIndex;
    const lower = html.toLowerCase();
    while (cursor < html.length) {
        const nextOpen = lower.indexOf(`<${tagName}`, cursor);
        const nextClose = lower.indexOf(`</${tagName}`, cursor);
        if (nextClose === -1) break;
        if (nextOpen !== -1 && nextOpen < nextClose) {
            const nestedOpen = readTagAt(html, nextOpen);
            if (!nestedOpen) {
                cursor = nextOpen + 1;
                continue;
            }
            cursor = nestedOpen.endIndex;
            if (!nestedOpen.selfClosing) depth += 1;
            continue;
        }
        const closeEnd = html.indexOf(">", nextClose);
        if (closeEnd === -1) break;
        depth -= 1;
        cursor = closeEnd + 1;
        if (depth === 0) {
            return {
                ...openTag,
                closeStart: nextClose,
                endIndex: closeEnd + 1
            };
        }
    }
    return {
        ...openTag,
        closeStart: html.length,
        endIndex: html.length
    };
}

function splitTopLevelBlocks(html) {
    const blocks = [];
    let cursor = 0;
    while (cursor < html.length) {
        if (html.startsWith("\x3c!--", cursor)) {
            const commentEnd = html.indexOf("--\x3e", cursor);
            const endIndex = commentEnd === -1 ? html.length : commentEnd + 3;
            blocks.push({
                type: "static",
                html: html.slice(cursor, endIndex)
            });
            cursor = endIndex;
            continue;
        }
        if (html[cursor] !== "<") {
            const nextTag = html.indexOf("<", cursor);
            const endIndex = nextTag === -1 ? html.length : nextTag;
            blocks.push({
                type: "static",
                html: html.slice(cursor, endIndex)
            });
            cursor = endIndex;
            continue;
        }
        const element = findElementEnd(html, cursor);
        if (!element) {
            blocks.push({
                type: "static",
                html: html.slice(cursor, cursor + 1)
            });
            cursor += 1;
            continue;
        }
        blocks.push({
            type: "element",
            tagName: element.tagName,
            html: html.slice(cursor, element.endIndex),
            openTag: element.raw,
            closeTag: element.selfClosing ? "" : html.slice(element.closeStart, element.endIndex),
            innerHtml: element.selfClosing ? "" : html.slice(cursor + element.raw.length, element.closeStart)
        });
        cursor = element.endIndex;
    }
    return blocks;
}

function deriveSectionLabel(rawHtml, fallbackLabel) {
    const ariaLabel = rawHtml.match(/\saria-label=["']([^"']+)["']/i);
    if (ariaLabel && ariaLabel[1]) return sanitizeText(ariaLabel[1], fallbackLabel);
    const heading = rawHtml.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i);
    if (heading && heading[1]) {
        const text = sanitizeText(heading[1].replace(/<[^>]+>/g, " "), fallbackLabel);
        if (text) return text;
    }
    const className = rawHtml.match(/\sclass=["']([^"']+)["']/i);
    if (className && className[1]) {
        const firstClass = sanitizeText(className[1].split(/\s+/)[0], "");
        if (firstClass) {
            return firstClass.replace(/[-_]+/g, " ").replace(/\b\w/g, match => match.toUpperCase());
        }
    }
    return fallbackLabel;
}

function normalizeGenericSection(section, index = 0) {
    return {
        id: sanitizeText(section?.id, createId("page-section")),
        label: sanitizeText(section?.label, `Section ${index + 1}`),
        enabled: section?.enabled !== false,
        html: String(section?.html || "").trim()
    };
}

function parseGenericPageTemplate(html, pageKey) {
    const bodyMatch = html.match(/<body\b[^>]*>/i);
    const bodyCloseIndex = html.search(/<\/body>/i);
    if (!bodyMatch || bodyCloseIndex === -1) {
        return {
            templateStart: html,
            templateEnd: "",
            bodyLayout: [],
            sections: []
        };
    }
    const bodyStartIndex = bodyMatch.index + bodyMatch[0].length;
    const bodyInner = html.slice(bodyStartIndex, bodyCloseIndex);
    const topLevelBlocks = splitTopLevelBlocks(bodyInner);
    const bodyLayout = [];
    const sections = [];
    const pushEditableSection = (block, fallbackLabel) => {
        const section = normalizeGenericSection({
            id: createId(`${pageKey}-section`),
            label: deriveSectionLabel(block.html, fallbackLabel),
            enabled: true,
            html: block.html
        }, sections.length);
        sections.push(section);
        bodyLayout.push({
            type: "section",
            sectionId: section.id
        });
    };
    topLevelBlocks.forEach((block, blockIndex) => {
        if (block.type !== "element") {
            bodyLayout.push({
                type: "static",
                html: block.html
            });
            return;
        }
        if (block.tagName === "main") {
            bodyLayout.push({
                type: "static",
                html: block.openTag
            });
            const innerBlocks = splitTopLevelBlocks(block.innerHtml || "");
            innerBlocks.forEach((innerBlock, innerIndex) => {
                if (innerBlock.type === "element" && EDITABLE_BODY_TAGS.has(innerBlock.tagName)) {
                    pushEditableSection(innerBlock, `Section ${sections.length + 1}`);
                    return;
                }
                bodyLayout.push({
                    type: "static",
                    html: innerBlock.html
                });
            });
            bodyLayout.push({
                type: "static",
                html: block.closeTag || "</main>"
            });
            return;
        }
        if (EDITABLE_BODY_TAGS.has(block.tagName)) {
            pushEditableSection(block, `${block.tagName.charAt(0).toUpperCase()}${block.tagName.slice(1)} ${blockIndex + 1}`);
            return;
        }
        bodyLayout.push({
            type: "static",
            html: block.html
        });
    });
    return {
        templateStart: html.slice(0, bodyStartIndex),
        templateEnd: html.slice(bodyCloseIndex),
        bodyLayout: bodyLayout,
        sections: sections
    };
}

function extractTitle(html, fallback = "") {
    const match = String(html || "").match(/<title>([\s\S]*?)<\/title>/i);
    return sanitizeText(match ? match[1].replace(/<[^>]+>/g, " ") : "", fallback);
}

function extractMetaDescription(html, fallback = "") {
    const match = String(html || "").match(/<meta\s+name=["']description["'][^>]*content=["']([\s\S]*?)["'][^>]*>/i);
    return sanitizeText(match ? match[1] : "", fallback);
}

function replaceTitleAndMeta(html, title, meta) {
    let output = String(html || "");
    output = output.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`);
    if (/<meta\s+name=["']description["'][^>]*>/i.test(output)) {
        output = output.replace(/<meta\s+name=["']description["'][^>]*>/i, `<meta name="description" content="${escapeAttr(meta)}" />`);
    }
    return output;
}

function createGenericPageRecord(urlPath, existingPage = null) {
    const normalizedPath = normalizeUrlPath(urlPath);
    const absolutePath = resolveProjectFilePath(normalizedPath);
    const sourceHtml = fs.readFileSync(absolutePath, "utf8");
    const pageKey = getGenericPageKey(normalizedPath);
    const parsed = parseGenericPageTemplate(sourceHtml, pageKey);
    const title = sanitizeText(existingPage?.title, extractTitle(sourceHtml, getGenericPageName(normalizedPath)));
    const meta = sanitizeText(existingPage?.meta, extractMetaDescription(sourceHtml, ""));
    const sections = Array.isArray(existingPage?.sections) && existingPage.sections.length ? existingPage.sections.map((section, index) => normalizeGenericSection(section, index)) : parsed.sections.map((section, index) => normalizeGenericSection(section, index));
    return {
        editorType: "generic",
        path: normalizedPath,
        title: title,
        meta: meta,
        displayName: sanitizeText(existingPage?.displayName, getGenericPageName(normalizedPath)),
        summary: sanitizeText(existingPage?.summary, getGenericPageSummary(normalizedPath, sections)),
        templateStart: String(existingPage?.templateStart || parsed.templateStart || ""),
        templateEnd: String(existingPage?.templateEnd || parsed.templateEnd || ""),
        bodyLayout: Array.isArray(existingPage?.bodyLayout) && existingPage.bodyLayout.length ? existingPage.bodyLayout : parsed.bodyLayout,
        sections: sections,
        updatedAt: nowIso()
    };
}

function ensureGenericPagesStructure(store) {
    if (!store.pages) store.pages = {};
    for (const pagePath of listGenericPagePaths()) {
        const pageKey = getGenericPageKey(pagePath);
        if (pageKey === "home" || pageKey === "work") continue;
        try {
            store.pages[pageKey] = createGenericPageRecord(pagePath, store.pages[pageKey]);
        } catch (e) {}
    }
    for (const post of store.blogs || []) {
        if (!post || !post.url) continue;
        const normalizedBlogPath = normalizeUrlPath(post.url);
        const blogPageKey = getGenericPageKey(normalizedBlogPath);
        if (!blogPageKey || blogPageKey === "home" || blogPageKey === "work" || blogPageKey === "blogs") continue;
        let blogFileExists = false;
        try {
            const blogAbsPath = resolveProjectFilePath(normalizedBlogPath);
            fs.accessSync(blogAbsPath);
            blogFileExists = true;
        } catch (e) {
            blogFileExists = false;
        }
        if (!blogFileExists) continue;
        try {
            const existingPage = store.pages[blogPageKey];
            if (!existingPage || existingPage.editorType !== "generic") {
                store.pages[blogPageKey] = createGenericPageRecord(normalizedBlogPath, existingPage);
            }
            store.pages[blogPageKey].displayName = sanitizeText(post.title, store.pages[blogPageKey].displayName);
            store.pages[blogPageKey].summary = `blog post • ${post.status || "published"}`;
            store.pages[blogPageKey].path = normalizedBlogPath;
        } catch (e) {}
    }
}

function renderGenericPage(page) {
    const sectionsById = new Map((page.sections || []).map(section => [ section.id, section ]));
    const bodyHtml = (page.bodyLayout || []).map(part => {
        if (part.type === "section") {
            const section = sectionsById.get(part.sectionId);
            if (!section || section.enabled === false) return "";
            return section.html || "";
        }
        return String(part.html || "");
    }).join("");
    return replaceTitleAndMeta(`${page.templateStart || ""}${bodyHtml}${page.templateEnd || ""}`, page.title, page.meta);
}

async function writeGenericPageFile(page) {
    const outputPath = resolveProjectFilePath(page.path);
    await fsp.mkdir(path.dirname(outputPath), {
        recursive: true
    });
    await fsp.writeFile(outputPath, renderGenericPage(page), "utf8");
}

function serializeAdminPage(page, pageKey) {
    if (!page || typeof page !== "object") return page;
    if (pageKey === "home") return page;
    if (pageKey === "work") return page;
    if (page.editorType === "generic") {
        return {
            editorType: "generic",
            path: page.path,
            title: page.title,
            meta: page.meta,
            displayName: page.displayName,
            summary: page.summary,
            updatedAt: page.updatedAt,
            sections: (page.sections || []).map((section, index) => normalizeGenericSection(section, index))
        };
    }
    return page;
}

function getDefaultHomeSections(store) {
    return [ {
        id: createSectionId("hero"),
        type: "hero",
        enabled: true,
        title: store.pages?.home?.heroTitle || "DESIGN THAT MOVES PEOPLE",
        subtitle: store.pages?.home?.heroSubtitle || "A UI/UX Design Studio Creating Thoughtful Digital Experiences for Brands and Products",
        backgroundVideo: "/videos/home-background.mp4",
        previewVideo: "/videos/logo-intro-wds.mp4",
        thumbnailImage: "/assets/images/hero/hero-mockup.webp",
        thumbnailAlt: "Webx Design Studio - UI/UX design showreel thumbnail",
        badgeText: "SHOWREEL • SHOWREEL • SHOWREEL • SHOWREEL • SHOWREEL •"
    }, {
        id: createSectionId("stats"),
        type: "stats",
        enabled: true,
        items: [ {
            id: createId("stat"),
            value: "5",
            label: "Years of Studio Excellence"
        }, {
            id: createId("stat"),
            value: "11",
            label: "Products & Platforms Designed"
        }, {
            id: createId("stat"),
            value: "101",
            label: "Creative Deliverables Crafted"
        }, {
            id: createId("stat"),
            value: "10",
            label: "Industries Served Globally"
        } ]
    }, {
        id: createSectionId("services"),
        type: "services",
        enabled: true,
        label: "Core Services",
        title: "Where Creativity Meets User Experience",
        ctaText: "EXPLORE ALL EXPERTISE",
        ctaUrl: "/pages/main/services.html",
        items: (store.services || []).map(service => ({
            id: service.id || createId("service"),
            title: service.name,
            description: service.shortDescription,
            icon: service.icon,
            iconAlt: `${service.name} service icon`,
            ctaText: "GET INQUIRY",
            ctaUrl: "/pages/system/service-form.html"
        }))
    }, {
        id: createSectionId("work"),
        type: "work",
        enabled: true,
        label: "Work",
        title: "Creative Projects That Define Us",
        ctaText: "VIEW ALL",
        ctaUrl: "/pages/main/work.html",
        items: [ {
            id: createId("work"),
            title: "Morphico Wallpapers & Murals",
            description: "Transformed luxury interiors by designing an immersive digital gallery that brings wallpaper artistry to life.",
            image: "/assets/images/work-card-mockup/morphico-mockup.webp",
            imageAlt: "Morphico Wallpapers and Murals project mockup",
            url: "/pages/details/morphico-pdp.html"
        }, {
            id: createId("work"),
            title: "Arogya Bharat",
            description: "Architected a clinical UI/UX system that resolved navigation friction in the healthcare procurement journey.",
            image: "/assets/images/work-card-mockup/ab-mockup.webp",
            imageAlt: "Arogya Bharat project mockup",
            url: "/pages/details/ab-pdp.html"
        }, {
            id: createId("work"),
            title: "Tictax",
            description: "Engineered frictionless fintech interfaces that turned complex tax saving into a premium digital experience.",
            image: "/assets/images/work-card-mockup/tictax-mockup.webp",
            imageAlt: "Tictax project mockup",
            url: "/pages/details/tictax-pdp.html"
        }, {
            id: createId("work"),
            title: "Dharmesh Enterprise",
            description: "Developed a responsive management experience that simplified inventory and billing workflows.",
            image: "/assets/images/work-card-mockup/de-mockup.webp",
            imageAlt: "Dharmesh Enterprise project mockup",
            url: "/pages/details/de-pdp.html"
        }, {
            id: createId("work"),
            title: "Mecon",
            description: "Created a global industrial narrative that bridged raw manufacturing heritage with modern precision-engineered excellence.",
            image: "/assets/images/work-card-mockup/mecon-logo.webp",
            imageAlt: "Mecon project identity",
            url: "/pages/details/mecon-pdp.html"
        }, {
            id: createId("work"),
            title: "Gurukrupa",
            description: "Forged a precision-led brand framework that unified a diverse industrial catalog.",
            image: "/assets/images/work-card-mockup/gurukrupa-mockup.webp",
            imageAlt: "Gurukrupa project mockup",
            url: "/pages/details/gurukrupa-pdp.html"
        }, {
            id: createId("work"),
            title: "Manglam",
            description: "Modernized financial consultancy through a strategic identity built for stability and growth.",
            image: "/assets/images/work-card-mockup/mangalam-mockup.webp",
            imageAlt: "Manglam project mockup",
            url: "/pages/details/manglam-pdp.html"
        } ]
    }, {
        id: createSectionId("clients"),
        type: "clients",
        enabled: true,
        label: "Clients",
        title: "We've Worked With Amazing People",
        items: [ {
            id: createId("client"),
            image: "/assets/images/clients/bajaj-logo.webp",
            alt: "Bajaj"
        }, {
            id: createId("client"),
            image: "/assets/images/logos/ab-logo.webp",
            alt: "Arogya Bharat"
        }, {
            id: createId("client"),
            image: "/assets/images/clients/manglam-logo.webp",
            alt: "Manglam"
        }, {
            id: createId("client"),
            image: "/assets/images/clients/de-logo.webp",
            alt: "Dharmesh Enterprise"
        }, {
            id: createId("client"),
            image: "/assets/images/clients/morphico-logo.webp",
            alt: "Morphico"
        }, {
            id: createId("client"),
            image: "/assets/images/clients/mecon-logo.webp",
            alt: "Mecon"
        }, {
            id: createId("client"),
            image: "/assets/images/clients/tictax-logo.webp",
            alt: "Tictax"
        }, {
            id: createId("client"),
            image: "/assets/images/clients/gurukrupa-logo.webp",
            alt: "Gurukrupa"
        } ]
    }, {
        id: createSectionId("testimonials"),
        type: "testimonials",
        enabled: true,
        label: "The Impact",
        title: "From vision to real results, a team that delivers consistently",
        items: [ {
            id: createId("testimonial"),
            quote: "Webx Design Studio stands out for its ability to combine healthcare expertise with creative thinking. Their collaborative mindset, strong workflow, and professional approach resulted in solutions that exceeded expectations. A truly dependable team.",
            authorName: "Irfan N. Shaikh",
            authorTitle: "Founder, Arogya Bharat",
            authorImage: "/assets/images/blogs/auther-imag-ab.webp",
            authorImageAlt: "Irfan N. Shaikh",
            brandLogo: "/assets/images/logos/ab-logo-1.webp",
            brandLogoAlt: "Arogya Bharat Logo"
        }, {
            id: createId("testimonial"),
            quote: "Working with the team transformed our digital presence completely. Their strategic approach and attention to detail resulted in a product our users truly appreciate. The collaboration was smooth, timely, and exceeded expectations.",
            authorName: "Archit Sankhe",
            authorTitle: "Founder, Morphico",
            authorImage: "/assets/images/blogs/auther-imag-ab.webp",
            authorImageAlt: "Archit Sankhe",
            brandLogo: "/assets/images/clients/morphico-logo.webp",
            brandLogoAlt: "Morphico Logo"
        }, {
            id: createId("testimonial"),
            quote: "Exceptional creativity paired with technical excellence. The team delivered a seamless product flow that helped boost our conversion rates by over 200%. Their professionalism made this project a success.",
            authorName: "Ashay Khandhar",
            authorTitle: "Founder, Tictax",
            authorImage: "/assets/images/blogs/auther-imag-ab.webp",
            authorImageAlt: "Ashay Khandhar",
            brandLogo: "/assets/images/clients/tictax-logo.webp",
            brandLogoAlt: "Tictax Logo"
        }, {
            id: createId("testimonial"),
            quote: "The clarity they brought to our platform made a real difference. Everything feels structured, modern, and easy to navigate.",
            authorName: "Ajay Kanjariya",
            authorTitle: "Founder, Mecon",
            authorImage: "/assets/images/blogs/auther-imag-ab.webp",
            authorImageAlt: "Ajay Kanjariya",
            brandLogo: "/assets/images/clients/mecon-logo.webp",
            brandLogoAlt: "Mecon Logo"
        }, {
            id: createId("testimonial"),
            quote: "Our brand visuals and online presence improved significantly after working with Webx Design Studio.",
            authorName: "Punit Bhatti",
            authorTitle: "Founder, Gurukrupa",
            authorImage: "/assets/images/blogs/auther-imag-ab.webp",
            authorImageAlt: "Punit Bhatti",
            brandLogo: "/assets/images/clients/gurukrupa-logo.webp",
            brandLogoAlt: "Gurukrupa Logo"
        }, {
            id: createId("testimonial"),
            quote: "The team understood our goals quickly and delivered exactly what we needed, on time and with great quality.",
            authorName: "Dhaval Vora",
            authorTitle: "Founder, Manglam",
            authorImage: "/assets/images/blogs/auther-imag-ab.webp",
            authorImageAlt: "Dhaval Vora",
            brandLogo: "/assets/images/clients/manglam-logo.webp",
            brandLogoAlt: "Manglam Logo"
        }, {
            id: createId("testimonial"),
            quote: "Exceptional design paired with technical excellence. The team delivered a seamless user experience that boosted our conversion rates by 200%. Their professionalism and dedication made this project a huge success.",
            authorName: "Dharmesh Enterprise",
            authorTitle: "Founder",
            authorImage: "/assets/images/blogs/auther-imag-ab.webp",
            authorImageAlt: "Dharmesh Enterprise founder",
            brandLogo: "/assets/images/clients/de-logo-1.webp",
            brandLogoAlt: "Dharmesh Enterprise Logo"
        } ]
    }, {
        id: createSectionId("blogs"),
        type: "blogs",
        enabled: true,
        label: "Today's Blogs",
        title: "Check out our blog for the latest tips, tricks, and happenings in business and design.",
        items: [ {
            id: createId("blog"),
            title: "AI-Driven Personalization: The UX/UI Design Trend Your Business Cannot Ignore in 2026",
            image: "/assets/images/blogs/blog-img-1.webp",
            imageAlt: "AI-Driven Personalization blog image",
            dateLabel: "Date: 16 Apr 25",
            dateValue: "2025-04-16",
            excerpt: "Interfaces can now adapt content, layout, and navigation in real time based on behavior and intent.",
            url: "/pages/blogs/blog.html",
            tags: [ "ai powered user interfaces", "does ux affect seo", "2026 ux ui design trends" ]
        }, {
            id: createId("blog"),
            title: "Apple Design Study: 10 UX Lessons You Can Apply to Your Products in 2026",
            image: "/assets/images/blogs/blog-img-2.webp",
            imageAlt: "Apple Design Study blog image",
            dateLabel: "Date: 16 Apr 25",
            dateValue: "2025-04-16",
            excerpt: "Apple continues to set the bar for how digital products should look, feel, and behave.",
            url: "/pages/blogs/blog-apple.html",
            tags: [ "apple design study", "apple ux case study", "ios design principles" ]
        }, {
            id: createId("blog"),
            title: "How to Design a High-Converting Landing Page in 2026: UX & CRO Complete Guide",
            image: "/assets/images/blogs/blog-img-3.webp",
            imageAlt: "Landing page design blog image",
            dateLabel: "Date: 18 Feb 26",
            dateValue: "2026-02-18",
            excerpt: "Your landing page is often the final gateway between user interest and real business action.",
            url: "/pages/blogs/blog-3.html",
            tags: [ "high converting landing page", "landing page ux design", "conversion rate optimization" ]
        }, {
            id: createId("blog"),
            title: "10 Signs It's Time to Redesign Your Website in 2026: Full Redesign Checklist",
            image: "/assets/images/blogs/blog-img-4.webp",
            imageAlt: "Website redesign blog image",
            dateLabel: "Date: 18 Feb 26",
            dateValue: "2026-02-18",
            excerpt: "Most businesses redesign too late after losing traffic, leads, and revenue quietly over time.",
            url: "/pages/blogs/blog-4.html",
            tags: [ "website redesign 2026", "when to redesign website", "website redesign checklist" ]
        } ]
    }, {
        id: createSectionId("faq"),
        type: "faq",
        enabled: true,
        label: "Frequently Asked Questions",
        title: "Find answers to common questions about our services",
        items: [ {
            id: createId("faq"),
            question: "What does a UI/UX design agency actually do?",
            answer: "We handle user research, wireframes, UX strategy, and final visual design for websites and apps.",
            open: true
        }, {
            id: createId("faq"),
            question: "How does better UI/UX design help my business?",
            answer: "It improves how users feel and connect with your brand while lifting engagement and conversions."
        }, {
            id: createId("faq"),
            question: "Do you work with early-stage startups?",
            answer: "Yes. We help early ideas turn into refined design systems built for growth."
        }, {
            id: createId("faq"),
            question: "What industries do you specialize in?",
            answer: "We have served healthcare, fintech, e-commerce, and corporate platforms across multiple industries."
        }, {
            id: createId("faq"),
            question: "Can you help with custom tools like SaaS dashboards?",
            answer: "Absolutely. We design dashboards and internal tools built for usability and scale."
        }, {
            id: createId("faq"),
            question: "What tools and methods do you use?",
            answer: "We blend modern design thinking with emerging technology like AI and human-centered workflows."
        } ]
    }, {
        id: createSectionId("cta"),
        type: "cta",
        enabled: true,
        title: store.pages?.home?.ctaTitle || "Ready to build something meaningful?",
        buttonText: "START YOUR PROJECT",
        buttonUrl: "/pages/main/contact-page.html"
    } ];
}

function getDefaultSectionTemplate(type) {
    const section = getDefaultHomeSections({
        pages: {
            home: {}
        },
        services: []
    }).find(item => item.type === sanitizeText(type).toLowerCase());
    return section ? cloneData(section) : null;
}

function getHomeServiceItemsFromStore(store) {
    return (store.services || []).map((service, index) => normalizeHomeItem("services", {
        id: service.id || createId("service"),
        title: service.name,
        description: service.shortDescription,
        icon: service.icon,
        iconAlt: service.iconAlt,
        ctaText: service.ctaText || "GET INQUIRY",
        ctaUrl: service.ctaUrl || "/pages/system/service-form.html"
    }, index));
}

function normalizeHomeItem(type, item, index = 0) {
    const fallbackId = createId(`${type}-item`);
    if (type === "stats") return {
        id: sanitizeText(item.id, fallbackId),
        value: sanitizeText(item.value || item.number, "0"),
        label: sanitizeText(item.label, `Stat ${index + 1}`)
    };
    if (type === "services") return {
        id: sanitizeText(item.id, fallbackId),
        title: sanitizeText(item.title || item.name, `Service ${index + 1}`),
        description: sanitizeText(item.description || item.shortDescription, ""),
        icon: escapeUrl(item.icon, "/assets/images/icons/webx-icon.svg"),
        iconAlt: sanitizeText(item.iconAlt, "Service icon"),
        ctaText: sanitizeText(item.ctaText, "GET INQUIRY"),
        ctaUrl: escapeUrl(item.ctaUrl, "/pages/system/service-form.html")
    };
    if (type === "work") return {
        id: sanitizeText(item.id, fallbackId),
        title: sanitizeText(item.title, `Project ${index + 1}`),
        description: sanitizeText(item.description, ""),
        image: escapeUrl(item.image, "/assets/images/others/work.webp"),
        imageAlt: sanitizeText(item.imageAlt, sanitizeText(item.title, "Project")),
        url: escapeUrl(item.url, "#")
    };
    if (type === "clients") return {
        id: sanitizeText(item.id, fallbackId),
        image: escapeUrl(item.image, "/assets/images/logos/webx-logo.svg"),
        alt: sanitizeText(item.alt, `Client ${index + 1}`)
    };
    if (type === "testimonials") return {
        id: sanitizeText(item.id, fallbackId),
        quote: sanitizeText(item.quote, ""),
        authorName: sanitizeText(item.authorName, `Client ${index + 1}`),
        authorTitle: sanitizeText(item.authorTitle, ""),
        authorImage: escapeUrl(item.authorImage, "/assets/images/blogs/auther-imag-ab.webp"),
        authorImageAlt: sanitizeText(item.authorImageAlt, sanitizeText(item.authorName, "Client")),
        brandLogo: escapeUrl(item.brandLogo, "/assets/images/logos/webx-logo.svg"),
        brandLogoAlt: sanitizeText(item.brandLogoAlt, "Brand logo")
    };
    if (type === "blogs") {
        const tags = Array.isArray(item.tags) ? item.tags : String(item.tags || "").split(",").map(entry => entry.trim()).filter(Boolean);
        return {
            id: sanitizeText(item.id, fallbackId),
            title: sanitizeText(item.title, `Blog ${index + 1}`),
            image: escapeUrl(item.image, "/assets/images/others/home.webp"),
            imageAlt: sanitizeText(item.imageAlt, sanitizeText(item.title, "Blog")),
            dateLabel: sanitizeText(item.dateLabel, ""),
            dateValue: sanitizeText(item.dateValue, ""),
            excerpt: sanitizeText(item.excerpt, ""),
            url: escapeUrl(item.url, "#"),
            tags: tags
        };
    }
    if (type === "faq") return {
        id: sanitizeText(item.id, fallbackId),
        question: sanitizeText(item.question, `Question ${index + 1}`),
        answer: sanitizeText(item.answer, ""),
        open: !!item.open
    };
    return {
        id: sanitizeText(item.id, fallbackId)
    };
}

function normalizeHomeSection(section) {
    const type = sanitizeText(section?.type, "hero").toLowerCase();
    const normalized = {
        id: sanitizeText(section?.id, createSectionId(type)),
        type: type,
        enabled: section?.enabled !== false
    };
    if (type === "hero") {
        normalized.title = sanitizeText(section.title, "DESIGN THAT MOVES PEOPLE");
        normalized.subtitle = sanitizeText(section.subtitle, "");
        normalized.backgroundVideo = escapeUrl(section.backgroundVideo, "/videos/home-background.mp4");
        normalized.previewVideo = escapeUrl(section.previewVideo, "/videos/logo-intro-wds.mp4");
        normalized.thumbnailImage = escapeUrl(section.thumbnailImage, "/assets/images/hero/hero-mockup.webp");
        normalized.thumbnailAlt = sanitizeText(section.thumbnailAlt, "Webx Design Studio - UI/UX design showreel thumbnail");
        normalized.badgeText = sanitizeText(section.badgeText, "SHOWREEL • SHOWREEL • SHOWREEL •");
        return normalized;
    }
    if (type === "cta") {
        normalized.title = sanitizeText(section.title, "Ready to build something meaningful?");
        normalized.buttonText = sanitizeText(section.buttonText, "START YOUR PROJECT");
        normalized.buttonUrl = escapeUrl(section.buttonUrl, "/pages/main/contact-page.html");
        return normalized;
    }
    normalized.label = sanitizeText(section.label, "");
    normalized.title = sanitizeText(section.title, "");
    normalized.subtitle = sanitizeText(section.subtitle, "");
    normalized.ctaText = sanitizeText(section.ctaText, "");
    normalized.ctaUrl = escapeUrl(section.ctaUrl, "#");
    normalized.items = (Array.isArray(section.items) ? section.items : []).map((item, index) => normalizeHomeItem(type, item, index));
    return normalized;
}

function ensureHomePageStructure(store) {
    if (!store.pages) store.pages = {};
    if (!store.pages.home) store.pages.home = {};
    const home = store.pages.home;
    home.sections = Array.isArray(home.sections) && home.sections.length ? home.sections.map(section => normalizeHomeSection(section)) : getDefaultHomeSections(store);
    const servicesSection = home.sections.find(section => section.type === "services");
    if (servicesSection && (!Array.isArray(servicesSection.items) || servicesSection.items.length === 0)) {
        servicesSection.items = getHomeServiceItemsFromStore(store);
    }
    if (!Array.isArray(home.undoStack)) home.undoStack = [];
}

function pushHomeUndoSnapshot(home) {
    const snapshot = {
        title: home.title,
        meta: home.meta,
        heroTitle: home.heroTitle,
        heroSubtitle: home.heroSubtitle,
        ctaTitle: home.ctaTitle,
        ctaSubtitle: home.ctaSubtitle,
        sections: cloneData(home.sections || []),
        createdAt: nowIso()
    };
    home.undoStack = [ snapshot, ...home.undoStack || [] ].slice(0, 20);
}

function getDefaultWorkProjectSections(projectTitle = "New Project") {
    return [ {
        id: createId("work-section"),
        type: "hero",
        enabled: true,
        title: projectTitle,
        subtitle: "Describe the product, transformation, and business outcome for this project.",
        heroImage: "/assets/images/others/work.webp",
        heroImageAlt: `${projectTitle} hero image`
    }, {
        id: createId("work-section"),
        type: "about",
        enabled: true,
        title: `About ${projectTitle}`,
        description: "Add project overview, challenge, and design approach here.",
        industry: "Industry",
        year: "2026",
        services: "UI UX Design"
    }, {
        id: createId("work-section"),
        type: "challenge-solution",
        enabled: true,
        challengeTitle: "The Challenge",
        solutionTitle: "The Solution",
        challengeItems: [ {
            id: createId("work-challenge"),
            title: "Challenge one",
            description: "Add the first challenge point here."
        }, {
            id: createId("work-challenge"),
            title: "Challenge two",
            description: "Add the second challenge point here."
        } ],
        solutionItems: [ {
            id: createId("work-solution"),
            title: "Solution one",
            description: "Add the first solution point here."
        }, {
            id: createId("work-solution"),
            title: "Solution two",
            description: "Add the second solution point here."
        } ]
    }, {
        id: createId("work-section"),
        type: "comparison",
        enabled: true,
        beforeLabel: "UX",
        afterLabel: "UI",
        beforeImage: "/assets/images/others/work.webp",
        beforeImageAlt: `${projectTitle} before image`,
        afterImage: "/assets/images/others/work.webp",
        afterImageAlt: `${projectTitle} after image`,
        background: "#1f1f1f"
    }, {
        id: createId("work-section"),
        type: "visual-identity",
        enabled: true,
        label: "Visual Identity",
        title: "Build a consistent visual language for the brand",
        items: [ {
            id: createId("work-vi"),
            image: "/assets/images/others/work.webp",
            alt: `${projectTitle} visual identity`,
            title: "Colour Style",
            description: "Add description here."
        }, {
            id: createId("work-vi"),
            image: "/assets/images/others/work.webp",
            alt: `${projectTitle} visual identity`,
            title: "Typography",
            description: "Add description here."
        } ]
    }, {
        id: createId("work-section"),
        type: "design-system",
        enabled: true,
        label: "Design System",
        title: "Document the interface system and components",
        image: "/assets/images/others/work.webp",
        imageAlt: `${projectTitle} design system`
    }, {
        id: createId("work-section"),
        type: "web-ui",
        enabled: true,
        label: "Web UI",
        title: "Showcase the web experience",
        items: [ {
            id: createId("work-webui"),
            image: "/assets/images/others/work.webp",
            alt: `${projectTitle} web ui`
        } ]
    }, {
        id: createId("work-section"),
        type: "mobile-ui",
        enabled: true,
        label: "Mobile UI",
        title: "Showcase the mobile experience",
        items: [ {
            id: createId("work-mobileui"),
            image: "/assets/images/others/work.webp",
            alt: `${projectTitle} mobile ui`
        } ]
    }, {
        id: createId("work-section"),
        type: "impact",
        enabled: true,
        label: "Impact & Achievements",
        title: "From vision to impact - a team that delivers consistently",
        quote: "Add testimonial or project impact statement here.",
        author: "Client Name",
        role: "Role / Company",
        authorImage: "/assets/images/others/work.webp",
        authorImageAlt: `${projectTitle} author`,
        brandLogo: "/assets/images/others/work.webp",
        brandLogoAlt: `${projectTitle} logo`
    }, {
        id: createId("work-section"),
        type: "stats",
        enabled: true,
        title: "Key Outcomes",
        items: [ {
            id: createId("work-stat"),
            value: "01",
            label: "Outcome one"
        }, {
            id: createId("work-stat"),
            value: "02",
            label: "Outcome two"
        }, {
            id: createId("work-stat"),
            value: "03",
            label: "Outcome three"
        } ]
    }, {
        id: createId("work-section"),
        type: "gallery",
        enabled: true,
        title: "Project Gallery",
        items: [ {
            id: createId("work-gallery"),
            image: "/assets/images/others/work.webp",
            alt: `${projectTitle} gallery image`,
            caption: "Add caption"
        } ]
    }, {
        id: createId("work-section"),
        type: "cta",
        enabled: true,
        title: "Want a case study page like this?",
        buttonText: "Start Your Project",
        buttonUrl: "/pages/main/contact-page.html"
    } ];
}

function normalizeWorkSection(section) {
    const type = sanitizeText(section?.type, "about").toLowerCase();
    const normalized = {
        id: sanitizeText(section?.id, createId("work-section")),
        type: type,
        enabled: section?.enabled !== false
    };
    if (type === "hero") {
        normalized.title = sanitizeText(section.title, "Project Hero Title");
        normalized.subtitle = sanitizeText(section.subtitle, "Project hero subtitle");
        normalized.heroImage = escapeUrl(section.heroImage, "/assets/images/others/work.webp");
        normalized.heroImageAlt = sanitizeText(section.heroImageAlt, normalized.title);
        return normalized;
    }
    if (type === "about" || type === "story") {
        normalized.type = "about";
        normalized.title = sanitizeText(section.title, "About Project");
        normalized.description = sanitizeText(section.description || section.content, "");
        normalized.industry = sanitizeText(section.industry, "Industry");
        normalized.year = sanitizeText(section.year, "2026");
        normalized.services = sanitizeText(section.services, "UI UX Design");
        return normalized;
    }
    if (type === "challenge-solution") {
        normalized.challengeTitle = sanitizeText(section.challengeTitle, "The Challenge");
        normalized.solutionTitle = sanitizeText(section.solutionTitle, "The Solution");
        normalized.challengeItems = (Array.isArray(section.challengeItems) ? section.challengeItems : []).map((item, index) => ({
            id: sanitizeText(item.id, createId("work-challenge")),
            title: sanitizeText(item.title, `Challenge ${index + 1}`),
            description: sanitizeText(item.description, "")
        }));
        normalized.solutionItems = (Array.isArray(section.solutionItems) ? section.solutionItems : []).map((item, index) => ({
            id: sanitizeText(item.id, createId("work-solution")),
            title: sanitizeText(item.title, `Solution ${index + 1}`),
            description: sanitizeText(item.description, "")
        }));
        return normalized;
    }
    if (type === "comparison") {
        normalized.beforeLabel = sanitizeText(section.beforeLabel, "UX");
        normalized.afterLabel = sanitizeText(section.afterLabel, "UI");
        normalized.beforeImage = escapeUrl(section.beforeImage, "/assets/images/others/work.webp");
        normalized.beforeImageAlt = sanitizeText(section.beforeImageAlt, "Before image");
        normalized.afterImage = escapeUrl(section.afterImage, "/assets/images/others/work.webp");
        normalized.afterImageAlt = sanitizeText(section.afterImageAlt, "After image");
        normalized.background = sanitizeText(section.background, "#1f1f1f");
        return normalized;
    }
    if (type === "visual-identity") {
        normalized.label = sanitizeText(section.label, "Visual Identity");
        normalized.title = sanitizeText(section.title, "Visual Identity");
        normalized.items = (Array.isArray(section.items) ? section.items : []).map((item, index) => ({
            id: sanitizeText(item.id, createId("work-vi")),
            image: escapeUrl(item.image, "/assets/images/others/work.webp"),
            alt: sanitizeText(item.alt, `Visual identity image ${index + 1}`),
            title: sanitizeText(item.title, `Card ${index + 1}`),
            description: sanitizeText(item.description, "")
        }));
        return normalized;
    }
    if (type === "design-system") {
        normalized.label = sanitizeText(section.label, "Design System");
        normalized.title = sanitizeText(section.title, "Design System");
        normalized.image = escapeUrl(section.image, "/assets/images/others/work.webp");
        normalized.imageAlt = sanitizeText(section.imageAlt, normalized.title);
        return normalized;
    }
    if (type === "web-ui" || type === "mobile-ui") {
        normalized.label = sanitizeText(section.label, type === "web-ui" ? "Web UI" : "Mobile UI");
        normalized.title = sanitizeText(section.title, normalized.label);
        normalized.items = (Array.isArray(section.items) ? section.items : []).map((item, index) => ({
            id: sanitizeText(item.id, createId("work-ui")),
            image: escapeUrl(item.image, "/assets/images/others/work.webp"),
            alt: sanitizeText(item.alt, `${normalized.label} image ${index + 1}`)
        }));
        return normalized;
    }
    if (type === "impact") {
        normalized.label = sanitizeText(section.label, "Impact & Achievements");
        normalized.title = sanitizeText(section.title, "From vision to impact");
        normalized.quote = sanitizeText(section.quote, "");
        normalized.author = sanitizeText(section.author, "");
        normalized.role = sanitizeText(section.role, "");
        normalized.authorImage = escapeUrl(section.authorImage, "/assets/images/others/work.webp");
        normalized.authorImageAlt = sanitizeText(section.authorImageAlt, normalized.author || "Author");
        normalized.brandLogo = escapeUrl(section.brandLogo, "/assets/images/others/work.webp");
        normalized.brandLogoAlt = sanitizeText(section.brandLogoAlt, "Brand logo");
        return normalized;
    }
    if (type === "stats") {
        normalized.title = sanitizeText(section.title, "Project Outcomes");
        normalized.items = (Array.isArray(section.items) ? section.items : []).map((item, index) => ({
            id: sanitizeText(item.id, createId("work-stat")),
            value: sanitizeText(item.value, `${index + 1}`),
            label: sanitizeText(item.label, `Outcome ${index + 1}`)
        }));
        return normalized;
    }
    if (type === "gallery") {
        normalized.title = sanitizeText(section.title, "Project Gallery");
        normalized.items = (Array.isArray(section.items) ? section.items : []).map((item, index) => ({
            id: sanitizeText(item.id, createId("work-gallery")),
            image: escapeUrl(item.image, "/assets/images/others/work.webp"),
            alt: sanitizeText(item.alt, `Gallery image ${index + 1}`),
            caption: sanitizeText(item.caption, "")
        }));
        return normalized;
    }
    if (type === "quote") {
        normalized.quote = sanitizeText(section.quote, "");
        normalized.author = sanitizeText(section.author, "");
        normalized.role = sanitizeText(section.role, "");
        return normalized;
    }
    if (type === "cta") {
        normalized.title = sanitizeText(section.title, "Ready to start your project?");
        normalized.buttonText = sanitizeText(section.buttonText, "Contact Us");
        normalized.buttonUrl = escapeUrl(section.buttonUrl, "/pages/main/contact-page.html");
        return normalized;
    }
    normalized.title = sanitizeText(section.title, "Custom HTML Section");
    normalized.html = String(section.html || "").trim();
    return normalized;
}

function readStaticPdpHtml(urlPath) {
    try {
        const relativePath = String(urlPath || "").replace(/^\/+/, "").replace(/\//g, path.sep);
        return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
    } catch {
        return "";
    }
}

function getDefaultWorkProjects(store) {
    const workSection = getDefaultHomeSections(store).find(section => section.type === "work");
    const items = workSection && Array.isArray(workSection.items) ? workSection.items : [];
    return items.map((item, index) => {
        const fileName = path.basename(item.url || `project-${index + 1}.html`, ".html");
        const rawHtml = readStaticPdpHtml(item.url);
        return {
            id: createId("work-project"),
            slug: sanitizeText(fileName, `project-${index + 1}`),
            path: sanitizeText(item.url, `/pages/details/${fileName}.html`),
            status: "live",
            mode: rawHtml ? "raw" : "builder",
            cardTitle: sanitizeText(item.title, `Project ${index + 1}`),
            category: "Case Study",
            summary: sanitizeText(item.description, ""),
            thumbnailImage: escapeUrl(item.image, "/assets/images/others/work.webp"),
            thumbnailAlt: sanitizeText(item.imageAlt, item.title || `Project ${index + 1}`),
            metaTitle: sanitizeText(`${item.title} | Webx Design Studio`, `Project ${index + 1} | Webx Design Studio`),
            metaDescription: sanitizeText(item.description, ""),
            rawHtml: rawHtml,
            sections: getDefaultWorkProjectSections(item.title || `Project ${index + 1}`),
            createdAt: nowIso(),
            updatedAt: nowIso()
        };
    });
}

function normalizeWorkProject(project, index = 0) {
    const safeTitle = sanitizeText(project.cardTitle || project.title, `Project ${index + 1}`);
    const safeSlug = sanitizeText(project.slug, slugify(safeTitle)).toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || `project-${index + 1}`;
    const normalized = {
        id: sanitizeText(project.id, createId("work-project")),
        slug: safeSlug,
        path: `/pages/details/${safeSlug}.html`,
        status: sanitizeText(project.status, "live"),
        mode: sanitizeText(project.mode, project.rawHtml ? "raw" : "builder") === "raw" ? "raw" : "builder",
        cardTitle: safeTitle,
        category: sanitizeText(project.category, "Case Study"),
        summary: sanitizeText(project.summary, ""),
        thumbnailImage: escapeUrl(project.thumbnailImage, "/assets/images/others/work.webp"),
        thumbnailAlt: sanitizeText(project.thumbnailAlt, safeTitle),
        metaTitle: sanitizeText(project.metaTitle, `${safeTitle} | Webx Design Studio`),
        metaDescription: sanitizeText(project.metaDescription, project.summary || ""),
        rawHtml: String(project.rawHtml || "").trim(),
        sections: (Array.isArray(project.sections) ? project.sections : []).map(section => normalizeWorkSection(section)),
        createdAt: sanitizeText(project.createdAt, nowIso()),
        updatedAt: nowIso()
    };
    if (!normalized.sections.length) normalized.sections = getDefaultWorkProjectSections(safeTitle).map(section => normalizeWorkSection(section));
    return normalized;
}

function ensureWorkPageStructure(store) {
    if (!store.pages) store.pages = {};
    if (!store.pages.work) store.pages.work = {};
    const work = store.pages.work;
    work.title = sanitizeText(work.title, "Work - Webx Design Studio");
    work.meta = sanitizeText(work.meta, "Portfolio of creative projects - Morphico, Arogya Bharat, Tictax and more.");
    work.heroTitle = sanitizeText(work.heroTitle, "Creative Projects That Define Us");
    work.heroDescription = sanitizeText(work.heroDescription, "We are a UI UX design studio that turns technology into transformation. Our team of designers and strategists uses human insight to build digital products that are simple, scalable, and meaningful.");
    work.projects = Array.isArray(work.projects) && work.projects.length ? work.projects.map((project, index) => normalizeWorkProject(project, index)) : getDefaultWorkProjects(store).map((project, index) => normalizeWorkProject(project, index));
}

function injectDynamicSnippet(content, store, urlPath = "/") {
    const snippet = isPublicWebsitePath(urlPath) ? buildClaritySnippet(store) : "";
    if (snippet && !content.includes("https://www.clarity.ms/tag/")) {
        return content.replace("</head>", `${snippet}\n</head>`);
    }
    return content;
}

function renderWorkProjectSections(project) {
    return (project.sections || []).filter(section => section.enabled !== false).map(section => {
        if (section.type === "hero") {
            return `<section class="work-pdp-hero"><div class="work-pdp-hero-media"><img src="${escapeAttr(section.heroImage)}" alt="${escapeAttr(section.heroImageAlt)}" /></div><div class="work-pdp-shell"><div class="work-pdp-hero-copy"><p class="work-pdp-kicker">Project Detail</p><h1>${escapeHtml(section.title)}</h1><p>${escapeHtml(section.subtitle)}</p></div></div></section>`;
        }
        if (section.type === "about") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell work-pdp-block"><h2>${escapeHtml(section.title)}</h2><p>${escapeHtml(section.description).replace(/\n/g, "<br />")}</p><div class="work-pdp-meta-grid"><div class="work-pdp-meta-card"><strong>Industries</strong><span>${escapeHtml(section.industry)}</span></div><div class="work-pdp-meta-card"><strong>Year</strong><span>${escapeHtml(section.year)}</span></div><div class="work-pdp-meta-card"><strong>Services</strong><span>${escapeHtml(section.services)}</span></div></div></div></section>`;
        }
        if (section.type === "challenge-solution") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell work-pdp-columns"><div class="work-pdp-block"><h2>${escapeHtml(section.challengeTitle)}</h2><div class="work-pdp-list">${(section.challengeItems || []).map(item => `<div class="work-pdp-list-item"><strong>${escapeHtml(item.title)}</strong><p>${escapeHtml(item.description)}</p></div>`).join("")}</div></div><div class="work-pdp-block"><h2>${escapeHtml(section.solutionTitle)}</h2><div class="work-pdp-list">${(section.solutionItems || []).map(item => `<div class="work-pdp-list-item"><strong>${escapeHtml(item.title)}</strong><p>${escapeHtml(item.description)}</p></div>`).join("")}</div></div></div></section>`;
        }
        if (section.type === "comparison") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell"><div class="work-pdp-compare-head"><span>${escapeHtml(section.beforeLabel)}</span><span>${escapeHtml(section.afterLabel)}</span></div><div class="work-pdp-compare" style="background:${escapeAttr(section.background)}"><figure><img src="${escapeAttr(section.beforeImage)}" alt="${escapeAttr(section.beforeImageAlt)}" /></figure><figure><img src="${escapeAttr(section.afterImage)}" alt="${escapeAttr(section.afterImageAlt)}" /></figure></div></div></section>`;
        }
        if (section.type === "visual-identity") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell"><p class="work-pdp-kicker">${escapeHtml(section.label)}</p><h2>${escapeHtml(section.title)}</h2><div class="work-pdp-cards">${(section.items || []).map(item => `<article class="work-pdp-card"><img src="${escapeAttr(item.image)}" alt="${escapeAttr(item.alt)}" /><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.description)}</p></article>`).join("")}</div></div></section>`;
        }
        if (section.type === "design-system") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell"><p class="work-pdp-kicker">${escapeHtml(section.label)}</p><h2>${escapeHtml(section.title)}</h2><div class="work-pdp-block"><img src="${escapeAttr(section.image)}" alt="${escapeAttr(section.imageAlt)}" /></div></div></section>`;
        }
        if (section.type === "web-ui" || section.type === "mobile-ui") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell"><p class="work-pdp-kicker">${escapeHtml(section.label)}</p><h2>${escapeHtml(section.title)}</h2><div class="work-pdp-gallery">${(section.items || []).map(item => `<figure class="work-pdp-gallery-item"><img src="${escapeAttr(item.image)}" alt="${escapeAttr(item.alt)}" /></figure>`).join("")}</div></div></section>`;
        }
        if (section.type === "impact") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell"><p class="work-pdp-kicker">${escapeHtml(section.label)}</p><h2>${escapeHtml(section.title)}</h2><div class="work-pdp-impact"><div class="work-pdp-quote"><p>${escapeHtml(section.quote)}</p><footer>${escapeHtml(section.author)}${section.role ? `<span>${escapeHtml(section.role)}</span>` : ""}</footer></div><div class="work-pdp-impact-meta"><img src="${escapeAttr(section.authorImage)}" alt="${escapeAttr(section.authorImageAlt)}" class="work-pdp-impact-author" /><img src="${escapeAttr(section.brandLogo)}" alt="${escapeAttr(section.brandLogoAlt)}" class="work-pdp-impact-logo" /></div></div></div></section>`;
        }
        if (section.type === "stats") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell"><h2>${escapeHtml(section.title)}</h2><div class="work-pdp-stats">${(section.items || []).map(item => `<div class="work-pdp-stat"><strong>${escapeHtml(item.value)}</strong><span>${escapeHtml(item.label)}</span></div>`).join("")}</div></div></section>`;
        }
        if (section.type === "gallery") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell"><h2>${escapeHtml(section.title)}</h2><div class="work-pdp-gallery">${(section.items || []).map(item => `<figure class="work-pdp-gallery-item"><img src="${escapeAttr(item.image)}" alt="${escapeAttr(item.alt)}" />${item.caption ? `<figcaption>${escapeHtml(item.caption)}</figcaption>` : ""}</figure>`).join("")}</div></div></section>`;
        }
        if (section.type === "quote") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell"><blockquote class="work-pdp-quote"><p>${escapeHtml(section.quote)}</p><footer>${escapeHtml(section.author)}${section.role ? `<span>${escapeHtml(section.role)}</span>` : ""}</footer></blockquote></div></section>`;
        }
        if (section.type === "cta") {
            return `<section class="work-pdp-section"><div class="work-pdp-shell"><div class="work-pdp-cta"><h2>${escapeHtml(section.title)}</h2><a href="${escapeAttr(section.buttonUrl)}">${escapeHtml(section.buttonText)}</a></div></div></section>`;
        }
        return `<section class="work-pdp-section"><div class="work-pdp-shell">${section.html || ""}</div></section>`;
    }).join("\n");
}

function renderWorkProjectPage(project, store) {
    if (project.mode === "raw" && project.rawHtml) {
        return injectDynamicSnippet(project.rawHtml, store, project.path);
    }
    const sections = Array.isArray(project.sections) ? project.sections : [];
    const pick = type => sections.find(section => section.type === type && section.enabled !== false) || null;
    const hasSection = type => sections.some(section => section.type === type && section.enabled !== false);
    const hero = pick("hero") || {};
    const about = pick("about") || {};
    const comparison = pick("comparison") || {};
    const visualIdentity = pick("visual-identity") || {};
    const designSystem = pick("design-system") || {};
    const webUi = pick("web-ui") || {};
    const mobileUi = pick("mobile-ui") || {};
    const impact = pick("impact") || {};
    const stats = pick("stats") || {};
    const gallery = pick("gallery") || {};
    const cta = pick("cta") || {};
    const challenge = pick("challenge-solution") || {};
    const nextProjects = (store.pages?.work?.projects || []).filter(item => item.slug !== project.slug && item.status !== "archived").slice(0, 6);
    const heroTitle = sanitizeText(hero.title, project.cardTitle);
    const heroSubtitle = sanitizeText(hero.subtitle, project.summary || "Describe the product, transformation, and business outcome for this project.");
    const heroImage = escapeUrl(hero.heroImage || project.thumbnailImage, project.thumbnailImage || "/assets/images/others/work.webp");
    const heroImageAlt = sanitizeText(hero.heroImageAlt, `${project.cardTitle} hero image`);
    const viItems = Array.isArray(visualIdentity.items) ? visualIdentity.items : [];
    const webUiItems = Array.isArray(webUi.items) ? webUi.items : [];
    const mobileUiItems = Array.isArray(mobileUi.items) ? mobileUi.items : [];
    const statItems = Array.isArray(stats.items) ? stats.items : [];
    const galleryItems = Array.isArray(gallery.items) ? gallery.items : [];
    const challengeItems = Array.isArray(challenge.challengeItems) ? challenge.challengeItems : [];
    const solutionItems = Array.isArray(challenge.solutionItems) ? challenge.solutionItems : [];
    let html = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8" />\n<meta name="viewport" content="width=device-width, initial-scale=1.0" />\n\n<title>${escapeHtml(project.metaTitle)}</title>\n<meta name="description" content="${escapeAttr(project.metaDescription)}" />\n<meta name="robots" content="index, follow" />\n<meta name="author" content="Webx Design Studio" />\n<meta name="theme-color" content="#ff6b00" />\n\n<link rel="canonical" href="https://webxds.com${escapeAttr(project.path)}" />\n\n<meta property="og:type" content="article" />\n<meta property="og:title" content="${escapeAttr(project.metaTitle)}" />\n<meta property="og:description" content="${escapeAttr(project.metaDescription)}" />\n<meta property="og:url" content="https://webxds.com${escapeAttr(project.path)}" />\n<meta property="og:image" content="https://webxds.com${escapeAttr(heroImage)}" />\n<meta property="og:site_name" content="Webx Design Studio" />\n<meta property="og:locale" content="en_IN" />\n\n<meta name="twitter:card" content="summary_large_image" />\n<meta name="twitter:title" content="${escapeAttr(project.metaTitle)}" />\n<meta name="twitter:description" content="${escapeAttr(project.metaDescription)}" />\n<meta name="twitter:image" content="https://webxds.com${escapeAttr(heroImage)}" />\n\n<link rel="icon" href="/assets/images/icons/favicon.webp" type="image/webp" sizes="32x32" />\n<link rel="apple-touch-icon" href="/assets/images/icons/favicon-180.webp" sizes="180x180" />\n<link rel="manifest" href="/manifest.json" />\n<link rel="preconnect" href="https://fonts.googleapis.com" />\n<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />\n<link href="https://fonts.googleapis.com/css2?family=Inter:wght@100;200;300;400;500;600;700;800;900&display=swap" rel="stylesheet" />\n<link rel="stylesheet" href="/css/style.css" />\n<link rel="preload" href="${escapeAttr(heroImage)}" as="image" />\n\n<script type="application/ld+json">\n{\n  "@context": "https://schema.org",\n  "@type": "CreativeWork",\n  "name": ${JSON.stringify(project.metaTitle)},\n  "description": ${JSON.stringify(project.metaDescription)},\n  "url": ${JSON.stringify(`https://webxds.com${project.path}`)},\n  "image": ${JSON.stringify(`https://webxds.com${heroImage}`)},\n  "author": {\n    "@type": "Organization",\n    "name": "Webx Design Studio",\n    "url": "https://webxds.com"\n  }\n}\n<\/script>\n\n<script type="application/ld+json">\n{\n  "@context": "https://schema.org",\n  "@type": "BreadcrumbList",\n  "itemListElement": [\n    { "@type": "ListItem", "position": 1, "name": "Home", "item": "https://webxds.com/" },\n    { "@type": "ListItem", "position": 2, "name": "Work", "item": "https://webxds.com/pages/main/work.html" },\n    { "@type": "ListItem", "position": 3, "name": ${JSON.stringify(project.cardTitle)}, "item": ${JSON.stringify(`https://webxds.com${project.path}`)} }\n  ]\n}\n<\/script>\n\n${isPublicWebsitePath(project.path) ? buildClaritySnippet(store) : ""}\n</head>\n<body>\n\n<noscript>\n  <div style="padding: 20px; background: #111; color: #fff; text-align: center; font-family: sans-serif;">\n    This website requires JavaScript to function correctly. Please enable JavaScript in your browser settings.\n  </div>\n</noscript>\n\n<header>\n  <section class="pdp-hero-section" aria-label="${escapeAttr(project.cardTitle)} case study hero">\n    <div class="hero-bg-morphico" aria-hidden="true">\n      <img src="${escapeAttr(heroImage)}" alt="" class="hero-bg-image-morphico" width="1440" height="800" loading="eager" />\n    </div>\n    <nav class="home-navbar" aria-label="Main navigation">\n      <div class="home-nav-container">\n        <div class="home-logo">\n          <a href="/" class="logo-link" aria-label="Webx Design Studio - Go to homepage">\n            <img src="/assets/images/logos/webx-logo.svg" alt="Webx Design Studio" width="140" height="40" />\n          </a>\n        </div>\n        <a href="/pages/main/contact-page.html" class="home-contact-btn">\n          <span>CONTACT US</span>\n          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">\n            <path d="M3 13L13 3M13 3H5M13 3V11" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />\n          </svg>\n        </a>\n      </div>\n    </nav>\n    <div class="page-wrapper">\n      <div class="container">\n        <div class="content">\n          <nav class="breadcrumb-nav" aria-label="Breadcrumb">\n            <a href="/" class="breadcrumb-link">Home</a>\n            <span class="breadcrumb-separator" aria-hidden="true">&#8250;</span>\n            <a href="/pages/main/work.html" class="breadcrumb-link">Work</a>\n            <span class="breadcrumb-separator" aria-hidden="true">&#8250;</span>\n            <span class="breadcrumb-current" aria-current="page">${escapeHtml(project.cardTitle)}</span>\n          </nav>\n          <h1>${escapeHtml(heroTitle)}</h1>\n        </div>\n        <div class="mockup-container">\n          <img src="${escapeAttr(project.thumbnailImage || heroImage)}" alt="${escapeAttr(project.thumbnailAlt || project.cardTitle)}" class="original-mockup" width="700" height="500" loading="eager" />\n        </div>\n      </div>\n    </div>\n  </section>\n</header>\n\n<main>\n<section class="about-section" aria-label="About ${escapeAttr(project.cardTitle)}">\n  <div class="about-content">\n    <h2>${escapeHtml(sanitizeText(about.title, `About ${project.cardTitle}`))}</h2>\n    <p class="about-description">${escapeHtml(sanitizeText(about.description, heroSubtitle)).replace(/\n/g, "<br />")}</p>\n    <div class="info-grid">\n      <div class="info-item"><h3>Industries</h3><p>${escapeHtml(sanitizeText(about.industry, project.category || "Industry"))}</p></div>\n      <div class="info-item"><h3>Year</h3><p>${escapeHtml(sanitizeText(about.year, "2026"))}</p></div>\n      <div class="info-item full-width"><h3>Services</h3><p>${escapeHtml(sanitizeText(about.services, "UI UX Design"))}</p></div>\n    </div>\n  </div>\n</section>\n\n<section class="challenge-solution-section" aria-label="Challenge and solution">\n  <div class="cs-container">\n    <div class="cs-column">\n      <h2>${escapeHtml(sanitizeText(challenge.challengeTitle, "The Challenge"))}</h2>\n      <ul class="cs-list">\n        ${(challengeItems.length ? challengeItems : [ {
        title: "Challenge one",
        description: "Add the first challenge point here."
    } ]).map(item => `<li><div class="cs-list-content"><span><strong>${escapeHtml(sanitizeText(item.title, "Challenge"))}:</strong> ${escapeHtml(sanitizeText(item.description, ""))}</span></div></li>`).join("")}\n      </ul>\n    </div>\n    <div class="cs-column">\n      <h2>${escapeHtml(sanitizeText(challenge.solutionTitle, "The Solution"))}</h2>\n      <ul class="cs-list">\n        ${(solutionItems.length ? solutionItems : [ {
        title: "Solution one",
        description: "Add the first solution point here."
    } ]).map(item => `<li><div class="cs-list-content"><span><strong>${escapeHtml(sanitizeText(item.title, "Solution"))}:</strong> ${escapeHtml(sanitizeText(item.description, ""))}</span></div></li>`).join("")}\n      </ul>\n    </div>\n  </div>\n</section>\n\n<section class="comparison-section" aria-label="UX/UI before and after comparison">\n  <div class="comparison-header" aria-hidden="true">\n    <div class="comparison-label">${escapeHtml(sanitizeText(comparison.beforeLabel, "UX"))}</div>\n    <div class="comparison-label">${escapeHtml(sanitizeText(comparison.afterLabel, "UI"))}</div>\n  </div>\n  <div class="comparison-wrapper">\n    <div class="before-after-container" style="background:${escapeAttr(sanitizeText(comparison.background, "#1f1f1f"))};">\n      <div class="before-after-slider" role="group" aria-label="Before and after design comparison slider">\n        <figure class="before-image"><img src="${escapeAttr(escapeUrl(comparison.beforeImage, heroImage))}" alt="${escapeAttr(sanitizeText(comparison.beforeImageAlt, `${project.cardTitle} before image`))}" width="800" height="600" loading="lazy" /></figure>\n        <figure class="after-image"><img src="${escapeAttr(escapeUrl(comparison.afterImage, project.thumbnailImage || heroImage))}" alt="${escapeAttr(sanitizeText(comparison.afterImageAlt, `${project.cardTitle} after image`))}" width="800" height="600" loading="lazy" /></figure>\n        <div class="slider-handle" aria-hidden="true"><div class="handle-circle"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M15 19L8 12L15 5" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg><svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 5L16 12L9 19" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg></div><div class="handle-line"></div></div>\n        <input type="range" min="0" max="100" value="50" class="slider-input" id="comparison-slider" aria-label="Drag to compare UX and UI designs" />\n      </div>\n    </div>\n  </div>\n</section>\n\n<section class="visual-identity-section" aria-label="Visual identity design">\n  <div class="vi-container">\n    <div class="section-header animate-fade-in">\n      <p class="section-label">${escapeHtml(sanitizeText(visualIdentity.label, "Visual Identity"))}</p>\n      <h2 class="section-title">${escapeHtml(sanitizeText(visualIdentity.title, "Design framework built for clarity and consistency"))}</h2>\n    </div>\n    <div class="vi-scroll-wrapper">\n      <div class="vi-grid" id="viGrid">\n        ${(viItems.length ? viItems : [ {
        image: heroImage,
        alt: `${project.cardTitle} visual identity`,
        title: "Colour Style",
        description: "Add description here."
    } ]).map(item => `<div class="vi-card"><div class="vi-card-image"><img src="${escapeAttr(escapeUrl(item.image, heroImage))}" alt="${escapeAttr(sanitizeText(item.alt, `${project.cardTitle} visual identity`))}" width="400" height="300" loading="lazy" /></div><h3 class="vi-card-title">${escapeHtml(sanitizeText(item.title, "New card"))}</h3><p class="vi-card-description">${escapeHtml(sanitizeText(item.description, "Add description here."))}</p></div>`).join("")}\n      </div>\n    </div>\n  </div>\n</section>\n\n<section class="design-system-section" aria-label="Design system">\n  <div class="ds-container">\n    <div class="section-header animate-fade-in">\n      <p class="section-label">${escapeHtml(sanitizeText(designSystem.label, "Design System"))}</p>\n      <h2 class="section-title">${escapeHtml(sanitizeText(designSystem.title, "Document the interface system and components"))}</h2>\n    </div>\n    <div class="ds-image-wrapper">\n      <img src="${escapeAttr(escapeUrl(designSystem.image, heroImage))}" alt="${escapeAttr(sanitizeText(designSystem.imageAlt, `${project.cardTitle} design system`))}" class="ds-image" width="1200" height="700" loading="lazy" />\n    </div>\n  </div>\n</section>\n\n<section class="web-ui-section" aria-label="Web UI designs">\n  <div class="web-ui-container">\n    <div class="section-header animate-fade-in">\n      <p class="section-label">${escapeHtml(sanitizeText(webUi.label, "Web UI"))}</p>\n      <h2 class="section-title">${escapeHtml(sanitizeText(webUi.title, "Showcase the web experience"))}</h2>\n    </div>\n    <div class="web-ui-slider-wrapper"><div class="web-ui-slider-container" id="webUiSliderContainer"><div class="web-ui-slider" id="webUiSlider">${(webUiItems.length ? webUiItems : [ {
        image: heroImage,
        alt: `${project.cardTitle} web ui`
    } ]).map(item => `<div class="web-ui-slide"><img src="${escapeAttr(escapeUrl(item.image, heroImage))}" alt="${escapeAttr(sanitizeText(item.alt, `${project.cardTitle} web ui`))}" class="web-ui-image" width="900" height="600" loading="lazy" /></div>`).join("")}</div></div></div>\n  </div>\n</section>\n\n<section class="web-ui-section" aria-label="Mobile UI designs">\n  <div class="web-ui-container">\n    <div class="section-header animate-fade-in">\n      <p class="section-label">${escapeHtml(sanitizeText(mobileUi.label, "Mobile UI"))}</p>\n      <h2 class="section-title">${escapeHtml(sanitizeText(mobileUi.title, "Showcase the mobile experience"))}</h2>\n    </div>\n    <div class="web-ui-slider-wrapper"><div class="web-ui-slider-container" id="mobileUiSliderContainer"><div class="web-ui-slider" id="mobileUiSlider">${(mobileUiItems.length ? mobileUiItems : [ {
        image: heroImage,
        alt: `${project.cardTitle} mobile ui`
    } ]).map(item => `<div class="web-ui-slide"><img src="${escapeAttr(escapeUrl(item.image, heroImage))}" alt="${escapeAttr(sanitizeText(item.alt, `${project.cardTitle} mobile ui`))}" class="web-ui-image" width="400" height="700" loading="lazy" /></div>`).join("")}</div></div></div>\n  </div>\n</section>\n\n<section class="impact-section animate-section" aria-label="Impact and client testimonial">\n  <div class="impact-container">\n    <div class="section-header animate-fade-in">\n      <div class="section-label">Impact &amp; Achievements</div>\n      <h2 class="section-title">${escapeHtml(sanitizeText(impact.title, "From vision to impact - a team that delivers consistently"))}</h2>\n    </div>\n    <div class="impact-slider-wrapper animate-slider">\n      <div class="impact-slider" id="impactSlider">\n        <div class="impact-slide active">\n          <div class="impact-quote-block">\n            <img src="/assets/images/icons/quote-icon.svg" alt="" class="quote-icon" aria-hidden="true" width="32" height="32" loading="lazy" />\n            <p class="quote-text">"${escapeHtml(sanitizeText(impact.quote, "Add testimonial or project impact statement here."))}"</p>\n          </div>\n          <div class="impact-footer">\n            <div class="author-card">\n              <img src="${escapeAttr(escapeUrl(impact.authorImage, "/assets/images/blogs/auther-imag-ab.webp"))}" alt="${escapeAttr(sanitizeText(impact.authorImageAlt, impact.author || "Client"))}" class="author-photo" width="56" height="56" loading="lazy" />\n              <div class="author-info"><div class="author-name">${escapeHtml(sanitizeText(impact.author, "Client Name"))}</div><div class="author-title">${escapeHtml(sanitizeText(impact.role, "Role / Company"))}</div></div>\n            </div>\n            <div class="brand-logo"><img src="${escapeAttr(escapeUrl(impact.brandLogo, project.thumbnailImage || heroImage))}" alt="${escapeAttr(sanitizeText(impact.brandLogoAlt, `${project.cardTitle} logo`))}" width="100" height="50" loading="lazy" /></div>\n          </div>\n        </div>\n      </div>\n    </div>\n  </div>\n</section>\n\n<section class="about-section" aria-label="Project outcomes">\n  <div class="about-content">\n    <h2>${escapeHtml(sanitizeText(stats.title, "Key Outcomes"))}</h2>\n    <div class="info-grid">\n      ${(statItems.length ? statItems : [ {
        value: "01",
        label: "Outcome one"
    }, {
        value: "02",
        label: "Outcome two"
    }, {
        value: "03",
        label: "Outcome three"
    } ]).map(item => `<div class="info-item"><h3>${escapeHtml(sanitizeText(item.value, "01"))}</h3><p>${escapeHtml(sanitizeText(item.label, "Outcome"))}</p></div>`).join("")}\n    </div>\n  </div>\n</section>\n\n<section class="web-ui-section" aria-label="Project gallery">\n  <div class="web-ui-container">\n    <div class="section-header animate-fade-in">\n      <p class="section-label">Gallery</p>\n      <h2 class="section-title">${escapeHtml(sanitizeText(gallery.title, "Project Gallery"))}</h2>\n    </div>\n    <div class="web-ui-slider-wrapper"><div class="web-ui-slider-container"><div class="web-ui-slider">${(galleryItems.length ? galleryItems : [ {
        image: heroImage,
        alt: `${project.cardTitle} gallery image`
    } ]).map(item => `<div class="web-ui-slide"><img src="${escapeAttr(escapeUrl(item.image, heroImage))}" alt="${escapeAttr(sanitizeText(item.alt, `${project.cardTitle} gallery image`))}" class="web-ui-image" width="900" height="600" loading="lazy" /></div>`).join("")}</div></div></div>\n  </div>\n</section>\n\n${nextProjects.length ? `<section class="next-work-section" aria-label="Explore more case studies"><div class="next-work-container"><h2 class="next-work-heading">EXPLORE MORE WORK</h2><div class="next-work-scroll-wrapper"><div class="next-work-grid" id="nextWorkGrid">${nextProjects.map(item => `<a href="${escapeAttr(item.path)}" class="next-work-card" style="background-image: url('${escapeAttr(item.thumbnailImage || "/assets/images/others/work.webp")}');"><div class="card-content"><h3 class="card-title">${escapeHtml(item.cardTitle)}</h3><p class="card-description">${escapeHtml(item.summary)}</p><div class="card-tags"><span class="card-tag">${escapeHtml(item.category || "Case Study")}</span></div></div><div class="card-mockup"><img src="${escapeAttr(item.thumbnailImage || "/assets/images/others/work.webp")}" alt="${escapeAttr(item.thumbnailAlt || item.cardTitle)}" class="mockup-image" width="200" height="120" loading="lazy" /></div></a>`).join("")}</div></div></div></section>` : ""}\n\n<section class="cta-banner-section" aria-label="Start your project">\n  <div class="cta-banner-content">\n    <h2 class="cta-banner-title">${escapeHtml(sanitizeText(cta.title, "Ready to build something meaningful?"))}</h2>\n    <a href="${escapeAttr(escapeUrl(cta.buttonUrl, "/pages/main/contact-page.html"))}" class="cta-banner-button">\n      <span>${escapeHtml(sanitizeText(cta.buttonText, "START YOUR PROJECT"))}</span>\n      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7M17 7H7M17 7V17" /></svg>\n    </a>\n  </div>\n</section>\n</main>\n\n<footer class="footer-section" aria-label="Site footer">\n  <div class="footer-container">\n    <div class="footer-top"><div class="footer-logo"><img src="/assets/images/logos/webx-logo.svg" alt="Webx Design Studio" class="footer-logo-img" width="140" height="40" loading="lazy" /></div></div>\n    <div class="footer-section-block"><h3 class="footer-heading">Services</h3><div class="footer-links"><a href="/pages/main/services.html">UI/UX Design</a><a href="/pages/main/services.html">Web Design</a><a href="/pages/main/services.html">App Design</a><a href="/pages/main/services.html">Marketing Emailer</a></div></div>\n    <div class="footer-section-block"><h3 class="footer-heading">Company</h3><div class="footer-links"><a href="/pages/main/about.html">About Us</a><a href="/pages/blogs/blogs.html">Blog</a><a href="/pages/main/contact-page.html">Contact</a></div></div>\n    <div class="footer-bottom"><p class="footer-copyright">&copy; 2026 Webx Design Studio. All rights reserved</p></div>\n  </div>\n  <div class="footer-bg-text" aria-hidden="true"><img src="/assets/images/logos/webx-footer-logo-large.svg" alt="" class="footer-bg-image" loading="lazy" /></div>\n</footer>\n\n<div class="more-menu-overlay" id="moreMenu" role="dialog" aria-modal="true" aria-label="Full navigation menu"></div>\n<button class="scroll-to-top" id="scrollToTop" aria-label="Scroll to top of page"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http:/www.w3.org/2000/svg" aria-hidden="true"><path d="M10 15V5M10 5L5 10M10 5L15 10" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>\n<nav class="bottom-navbar" aria-label="Bottom navigation"><div class="bottom-nav-logo"><a href="/" class="logo-link" aria-label="Webx Design Studio - Go to homepage"><img src="/assets/images/logos/webx-logo.svg" alt="Webx Design Studio" class="logo-full" width="100" height="30" loading="lazy" /><img src="/assets/images/icons/webx-icon.svg" alt="Webx" class="logo-icon" width="32" height="32" loading="lazy" /></a></div><div class="bottom-nav-container"><a href="/" class="nav-item"><img src="/assets/images/others/home.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" /><span class="nav-label">Home</span></a><a href="/pages/main/work.html" class="nav-item active" aria-current="page"><img src="/assets/images/others/work.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" /><span class="nav-label">Work</span></a><a href="/pages/main/services.html" class="nav-item"><img src="/assets/images/others/services.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" /><span class="nav-label">Services</span></a><a href="/pages/main/about.html" class="nav-item"><img src="/assets/images/others/about.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" /><span class="nav-label">About</span></a><a href="/pages/main/contact-page.html" class="nav-item"><img src="/assets/images/others/contact.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" /><span class="nav-label">Contact</span></a></div></nav>\n<script src="/js/script.js?v=20260311-2"><\/script>\n<script>if ('serviceWorker' in navigator) { window.addEventListener('load', function() { navigator.serviceWorker.register('/sw.js').catch(function(err) { console.warn('Service worker registration failed:', err); }); }); }<\/script>\n</body>\n</html>`;
    const removeRenderedSection = (shouldKeep, pattern) => {
        if (!shouldKeep) html = html.replace(pattern, "");
    };
    removeRenderedSection(hasSection("about"), /<section class="about-section" aria-label="About [\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("challenge-solution"), /<section class="challenge-solution-section" aria-label="Challenge and solution">[\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("comparison"), /<section class="comparison-section" aria-label="UX\/UI before and after comparison">[\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("visual-identity"), /<section class="visual-identity-section" aria-label="Visual identity design">[\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("design-system"), /<section class="design-system-section" aria-label="Design system">[\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("web-ui"), /<section class="web-ui-section" aria-label="Web UI designs">[\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("mobile-ui"), /<section class="web-ui-section" aria-label="Mobile UI designs">[\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("impact"), /<section class="impact-section animate-section" aria-label="Impact and client testimonial">[\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("stats"), /<section class="about-section" aria-label="Project outcomes">[\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("gallery"), /<section class="web-ui-section" aria-label="Project gallery">[\s\S]*?<\/section>\s*/);
    removeRenderedSection(hasSection("cta"), /<section class="cta-banner-section" aria-label="Start your project">[\s\S]*?<\/section>\s*/);
    return html;
}

function renderWorkCardsMarkup(projects) {
    return projects.map(project => `<div class="work-card">\n                    <div class="work-image"> <a href="${escapeAttr(project.path)}" class="work-image-link"\n                            aria-label="View ${escapeAttr(project.cardTitle)} case study"> <img\n                                src="${escapeAttr(project.thumbnailImage || "/assets/images/others/work.webp")}"\n                                alt="${escapeAttr(project.thumbnailAlt || project.cardTitle)}"\n                                width="600" height="400" loading="lazy" /> </a> </div>\n                    <div class="work-content">\n                        <h2 class="blog-card-title">${escapeHtml(project.cardTitle)}</h2>\n                        <p class="work-excerpt">${escapeHtml(project.summary)}</p> <a\n                            href="${escapeAttr(project.path)}" class="blog-read-more"\n                            aria-label="Visit ${escapeAttr(project.cardTitle)} case study"> <span>VISIT</span> <svg\n                                width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">\n                                <path d="M3 13L13 3M13 3H5M13 3V11" stroke="currentColor" stroke-width="2"\n                                    stroke-linecap="round" stroke-linejoin="round" />\n                            </svg> </a>\n                    </div>\n                </div>`).join("\n                ");
}

async function writeWorkIndexPage(store) {
    ensureWorkPageStructure(store);
    const work = store.pages.work;
    const filePath = resolveProjectFilePath("/pages/main/work.html");
    const fallback = await fsp.readFile(filePath, "utf8").catch(() => "");
    const projects = (work.projects || []).filter(project => project.status !== "archived");
    const nextCards = renderWorkCardsMarkup(projects);
    let html = fallback;
    if (!html.includes("work-cards-container")) return;
    html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(sanitizeText(work.title, "Our Work | UI/UX Design Portfolio | Webx Design Studio"))}</title>`);
    html = html.replace(/<meta name="description"[\s\S]*?\/>/i, `<meta name="description"\n        content="${escapeAttr(sanitizeText(work.meta, "Explore Webx Design Studio's portfolio - UI/UX case studies across healthcare, fintech, manufacturing, and business management. Real results, real design."))}" />`);
    html = html.replace(/<h1 class="work-page-title[^"]*">[\s\S]*?<\/h1>/i, `<h1 class="work-page-title animate-fade-in">${escapeHtml(sanitizeText(work.heroTitle, "Creative Projects That Define Us"))}</h1>`);
    html = html.replace(/<p class="services-description[^"]*">[\s\S]*?<\/p>/i, `<p class="services-description animate-slide-up">${escapeHtml(sanitizeText(work.heroDescription, "We are a UI UX design studio that turns technology into transformation. Our team of designers and strategists uses human insight to build digital products that are simple, scalable, and meaningful."))}</p>`);
    html = html.replace(/<div class="work-cards-container animate-cards">[\s\S]*?<\/div>\s*<\/section>/i, `<div class="work-cards-container animate-cards">\n                ${nextCards}\n            </div>\n        </section>`);
    await fsp.writeFile(filePath, html, "utf8");
}

function renderWorkIndexPage(store) {
    ensureWorkPageStructure(store);
    const work = store.pages.work;
    const projects = (work.projects || []).filter(project => project.status !== "archived");
    return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8" />\n<meta name="viewport" content="width=device-width, initial-scale=1.0" />\n<title>${escapeHtml(work.title)}</title>\n<meta name="description" content="${escapeAttr(work.meta)}" />\n<link rel="canonical" href="https://webxds.com/pages/main/work.html" />\n${buildClaritySnippet(store)}\n<style>\nbody{margin:0;background:#050505;color:#fff;font-family:Segoe UI,Arial,sans-serif}.work-index-shell{width:min(1180px,calc(100% - 32px));margin:0 auto;padding:42px 0 64px}.work-index-head{max-width:760px;margin-bottom:28px}.work-index-kicker{color:#fea800;font-size:12px;letter-spacing:.22em;text-transform:uppercase}.work-index-head h1{font-size:clamp(34px,6vw,64px);line-height:1.02;margin:10px 0 12px;letter-spacing:-.03em}.work-index-head p{color:#c9c9c9;line-height:1.7}.work-index-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px}.work-index-card{border:1px solid rgba(255,255,255,.08);background:#0d0d0d;overflow:hidden}.work-index-card img{width:100%;aspect-ratio:1.1/1;object-fit:cover;display:block}.work-index-card-body{padding:18px}.work-index-card h2{margin:0 0 8px;font-size:22px}.work-index-card p{margin:0;color:#c9c9c9;line-height:1.65}.work-index-card span{display:inline-flex;margin-top:16px;color:#fea800;font-weight:700}@media(max-width:960px){.work-index-grid{grid-template-columns:1fr}}</style>\n</head>\n<body>\n<div class="work-index-shell"><div class="work-index-head"><div class="work-index-kicker">Selected Work</div><h1>${escapeHtml(work.title.replace(/\s*-\s*Webx Design Studio/i, ""))}</h1><p>${escapeHtml(work.meta)}</p></div><div class="work-index-grid">${projects.map(project => `<a class="work-index-card" href="${escapeAttr(project.path)}"><img src="${escapeAttr(project.thumbnailImage)}" alt="${escapeAttr(project.thumbnailAlt)}" /><div class="work-index-card-body"><h2>${escapeHtml(project.cardTitle)}</h2><p>${escapeHtml(project.summary)}</p><span>Open Case Study</span></div></a>`).join("")}</div></div>\n</body>\n</html>`;
}

function syncHomeWorkSectionFromProjects(store) {
    ensureHomePageStructure(store);
    ensureWorkPageStructure(store);
    const homeSections = store.pages.home.sections || [];
    const workSection = homeSections.find(section => section.type === "work");
    if (!workSection) return;
    workSection.items = (store.pages.work.projects || []).filter(project => project.status !== "archived").map((project, index) => normalizeHomeItem("work", {
        id: project.id || createId("work"),
        title: project.cardTitle || `Project ${index + 1}`,
        description: project.summary || "",
        image: project.thumbnailImage || "/assets/images/others/work.webp",
        imageAlt: project.thumbnailAlt || project.cardTitle || `Project ${index + 1}`,
        url: project.path || `/pages/details/${project.slug || `project-${index + 1}`}.html`
    }, index));
}

function resolveProjectFilePath(urlPath) {
    const relativePath = String(urlPath || "").replace(/^\/+/, "").replace(/\//g, path.sep);
    return path.join(ROOT, relativePath);
}

async function writeWorkProjectFiles(store) {
    ensureWorkPageStructure(store);
    syncHomeWorkSectionFromProjects(store);
    await writeWorkIndexPage(store);
    for (const project of store.pages.work.projects || []) {
        const projectFilePath = resolveProjectFilePath(project.path);
        await fsp.mkdir(path.dirname(projectFilePath), {
            recursive: true
        });
        await fsp.writeFile(projectFilePath, renderWorkProjectPage(project, store), "utf8");
    }
}

function normalizeBlogPost(post, index = 0) {
    const title = sanitizeText(post.title, `Blog Post ${index + 1}`);
    const slug = slugify(post.slug || title);
    const dateValue = sanitizeText(post.dateValue || post.date || nowIso().slice(0, 10)).slice(0, 10);
    const tags = normalizeBlogTags(post.tags);
    const keywords = (Array.isArray(post.keywords) ? post.keywords : String(post.keywords || "").split(",")).map(item => sanitizeText(item.trim())).filter(Boolean);
    const sections = (Array.isArray(post.sections) ? post.sections : []).map((section, sectionIndex) => ({
        id: sanitizeText(section.id, createId("blog-section")),
        heading: sanitizeText(section.heading, `Section ${sectionIndex + 1}`),
        details: sanitizeText(section.details || section.body || ""),
        bullets: (Array.isArray(section.bullets) ? section.bullets : String(section.bullets || "").split("\n")).map(entry => sanitizeText(entry)).filter(Boolean)
    })).filter(section => section.heading || section.details || section.bullets.length);
    return {
        id: sanitizeText(post.id, createId("blog")),
        title: title,
        slug: slug,
        articleSection: sanitizeText(post.articleSection, ""),
        metaTitle: sanitizeText(post.metaTitle, `${title} | Webx Design Studio`),
        metaDescription: sanitizeText(post.metaDescription || post.excerpt, ""),
        image: escapeUrl(post.image, "/assets/images/blogs/blog-img-1.webp"),
        imageAlt: sanitizeText(post.imageAlt, `${title} featured image`),
        dateValue: dateValue,
        dateLabel: sanitizeText(post.dateLabel, formatBlogDateLabel(dateValue)),
        excerpt: sanitizeText(post.excerpt, ""),
        intro: sanitizeText(post.intro, ""),
        author: sanitizeText(post.author, "Webx Design Studio"),
        tags: tags,
        keywords: keywords,
        status: sanitizeText(post.status, "published").toLowerCase() === "draft" ? "draft" : "published",
        url: escapeUrl(post.url, `/pages/blogs/${slug}.html`),
        sections: sections
    };
}

function normalizeBlogViewPath(value) {
    const candidate = sanitizeText(value, "");
    if (!candidate || !candidate.startsWith("/pages/blogs/") || candidate === "/pages/blogs/blogs.html" || !candidate.endsWith(".html")) return "";
    if (candidate.includes("..") || candidate.includes("\\")) return "";
    return candidate;
}

function validateBlogViews(records, filePath) {
    if (!records || typeof records !== "object" || Array.isArray(records)) {
        throw new Error(`Invalid blog view data in ${filePath}`);
    }
    return records;
}

function readBlogViews() {
    return validateBlogViews(readJsonFile(BLOG_VIEWS_PATH), BLOG_VIEWS_PATH);
}

function writeBlogViews(records) {
    const tempPath = BLOG_VIEWS_PATH + ".tmp";
    fs.writeFileSync(tempPath, JSON.stringify(records), { mode: 0o600 });
    fs.renameSync(tempPath, BLOG_VIEWS_PATH);
}

function initializeBlogViews() {
    fs.mkdirSync(BLOG_VIEWS_DIR, { recursive: true, mode: 0o700 });
    try {
        readBlogViews();
        return;
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    const records = validateBlogViews(readStore().blogViews ?? {}, STORE_PATH);
    pruneBlogViewers(records);
    writeBlogViews(records);
}

function pruneBlogViewers(records) {
    const cutoff = Date.now() - BLOG_VIEW_DEDUPLICATION_MS;
    for (const [blogPath, record] of Object.entries(records)) {
        if (!normalizeBlogViewPath(blogPath) || !record || typeof record !== "object" || Array.isArray(record)) {
            delete records[blogPath];
            continue;
        }
        record.count = Math.max(0, Math.floor(Number(record.count) || 0));
        if (!record.viewers || typeof record.viewers !== "object" || Array.isArray(record.viewers)) record.viewers = {};
        for (const [viewerHash, timestamp] of Object.entries(record.viewers)) {
            if (!Number.isFinite(Number(timestamp)) || Number(timestamp) < cutoff) delete record.viewers[viewerHash];
        }
    }
}

function getBlogMeta(post, records) {
    return {
        author: sanitizeText(post.author, "Webx Design Studio"),
        views: records[post.url]?.count || 0
    };
}

function extractMetaContent(html, metaKey) {
    const regex = new RegExp(`<meta\\s+(?:property|name)=["']${metaKey}["'][^>]*content=["']([^"']*)["'][^>]*>`, "i");
    const match = String(html || "").match(regex);
    return match ? match[1].trim() : "";
}

function extractPublishedDateValue(html) {
    let dateValue = extractMetaContent(html, "article:published_time");
    if (dateValue) {
        const parsed = new Date(dateValue.trim());
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
    }
    const timeMatch = String(html || "").match(/<time[^>]*datetime=["']([^"']+)["'][^>]*>/i);
    if (timeMatch) {
        const parsed = new Date(timeMatch[1].trim());
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
    }
    return "";
}

function extractBlogTags(html) {
    const tags = [];
    const tagRegex = /<meta\\s+(?:property|name)=["']article:tag["'][^>]*content=["']([^"']+)["'][^>]*>/gi;
    let match;
    while (match = tagRegex.exec(String(html || ""))) {
        const tag = sanitizeText(match[1], "").trim();
        if (tag) tags.push(tag);
    }
    if (!tags.length) {
        const keywordString = extractMetaContent(html, "keywords");
        if (keywordString) {
            tags.push(...keywordString.split(",").map(tag => sanitizeText(tag, "").trim()).filter(Boolean));
        }
    }
    return tags;
}

function extractFirstParagraph(html) {
    const match = String(html || "").match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    if (!match) return "";
    return sanitizeText(match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), "");
}

async function parseStaticBlogPage(urlPath) {
    try {
        const normalizedUrl = normalizeUrlPath(urlPath);
        const html = await fsp.readFile(resolveProjectFilePath(normalizedUrl), "utf8");
        const title = sanitizeText(extractTitle(html, path.posix.basename(normalizedUrl, ".html")));
        const dateValue = extractPublishedDateValue(html) || nowIso().slice(0, 10);
        let extractedImage = extractMetaContent(html, "og:image");
        if (extractedImage) {
            extractedImage = extractedImage.replace(/^https?:\/\/[^\/]+/, "").replace(/^\/\/[^\/]+/, "");
        }
        const image = escapeUrl(extractedImage, "/assets/images/blogs/blog-img-1.webp");
        const imageAlt = sanitizeText(extractMetaContent(html, "og:image:alt"), `${title} featured image`);
        const excerpt = sanitizeText(extractMetaContent(html, "description") || extractFirstParagraph(html), "");
        return {
            id: `blog-${slugify(title || path.posix.basename(normalizedUrl, ".html"))}`,
            title: title,
            slug: sanitizeText(path.posix.basename(normalizedUrl, ".html"), "blog-post"),
            metaTitle: title ? `${title} | Webx Design Studio` : "Webx Design Studio Blog",
            metaDescription: excerpt,
            image: image,
            imageAlt: imageAlt,
            dateValue: dateValue,
            dateLabel: formatBlogDateLabel(dateValue),
            excerpt: excerpt,
            intro: "",
            author: sanitizeText(extractMetaContent(html, "author") || extractMetaContent(html, "article:author"), "Webx Design Studio"),
            tags: extractBlogTags(html),
            keywords: [],
            status: "published",
            url: normalizedUrl,
            sections: []
        };
    } catch (error) {
        return null;
    }
}

async function collectPublishedStaticBlogs() {
    const blogFolder = resolveProjectFilePath("/pages/blogs");
    const entries = await fsp.readdir(blogFolder, {
        withFileTypes: true
    }).catch(() => []);
    const posts = [];
    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".html") || entry.name === "blogs.html") continue;
        const post = await parseStaticBlogPage(`/pages/blogs/${entry.name}`);
        if (post) posts.push(post);
    }
    return posts;
}

async function syncStoreBlogsWithFileSystem(store) {
    const staticBlogs = await collectPublishedStaticBlogs();
    store.blogs = staticBlogs;
    const blogSection = (store.pages?.home?.sections || []).find(s => s.type === "blogs");
    if (blogSection) {
        blogSection.items = staticBlogs.map((blog, idx) => normalizeHomeItem("blogs", {
            id: blog.id,
            title: blog.title,
            image: blog.image,
            imageAlt: blog.imageAlt,
            dateLabel: blog.dateLabel,
            dateValue: blog.dateValue,
            excerpt: blog.excerpt || blog.intro,
            url: blog.url,
            tags: blog.tags
        }, idx));
    }
    return store;
}

function getHomeBlogSection(store) {
    ensureHomePageStructure(store);
    let section = (store.pages.home.sections || []).find(item => item.type === "blogs");
    if (!section) {
        section = getDefaultSectionTemplate("blogs");
        store.pages.home.sections.push(section);
    }
    if (!Array.isArray(section.items)) section.items = [];
    return section;
}

function syncBlogPostToHome(store, post) {
    const section = getHomeBlogSection(store);
    if (post.status !== "published") {
        section.items = (section.items || []).filter(existing => existing.id !== post.id);
        return;
    }
    const item = normalizeHomeItem("blogs", {
        id: post.id,
        title: post.title,
        image: post.image,
        imageAlt: post.imageAlt,
        dateLabel: post.dateLabel,
        dateValue: post.dateValue,
        excerpt: post.excerpt || post.intro,
        url: post.url,
        tags: post.tags
    });
    section.items = [ item, ...(section.items || []).filter(existing => existing.id !== item.id && existing.url !== item.url) ];
}

function renderBlogArticlePage(post, store, allPublishedBlogs = null) {
    const sectionMarkup = post.sections.map((section, index) => `\n      <section class="blog-page-section" aria-labelledby="section-heading-${index + 1}">\n        <h2 class="section-heading" id="section-heading-${index + 1}">${escapeHtml(section.heading)}</h2>\n        ${section.details ? `<p class="section-text">${escapeHtml(section.details).replace(/\n\n+/g, '</p><p class="section-text">').replace(/\n/g, "<br>")}</p>` : ""}\n        ${section.bullets.length ? `<ul class="section-list">${section.bullets.map(point => `<li>${escapeHtml(point)}</li>`).join("")}</ul>` : ""}\n      </section>`).join("\n");
    const metaKeywords = post.keywords.length ? post.keywords.join(", ") : post.tags.join(", ");
    const tags = [ ...post.articleSection ? [ post.articleSection ] : [], ...post.tags ];
    const tagMarkup = tags.map(tag => `<span class="blog-tag">${escapeHtml(tag)}</span>`).join("\n          ");
    const recommendedPostsSource = Array.isArray(allPublishedBlogs) ? allPublishedBlogs : (store.blogs || []).map((item, index) => normalizeBlogPost(item, index));
    const recommendedPosts = recommendedPostsSource.filter(item => item && item.url !== post.url).sort((a, b) => (b.dateValue || "").localeCompare(a.dateValue || "")).slice(0, 3);
    const recommendedPostsHtml = recommendedPosts.length ? renderBlogSliderCards(recommendedPosts) : "";
    return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8" />\n<meta name="viewport" content="width=device-width, initial-scale=1.0" />\n<title>${escapeHtml(post.metaTitle)}</title>\n<meta name="description" content="${escapeAttr(post.metaDescription || post.excerpt || post.intro)}" />\n<meta name="robots" content="${post.status === "published" ? "index, follow" : "noindex, nofollow"}" />\n<meta name="author" content="${escapeAttr(post.author)}" />\n<meta name="theme-color" content="#ff6b00" />\n<meta name="keywords" content="${escapeAttr(metaKeywords)}" />\n<link rel="canonical" href="https://webxds.com${escapeAttr(post.url)}" />\n<meta property="og:type" content="article" />\n<meta property="og:title" content="${escapeAttr(post.title)}" />\n<meta property="og:description" content="${escapeAttr(post.metaDescription || post.excerpt || post.intro)}" />\n<meta property="og:url" content="https://webxds.com${escapeAttr(post.url)}" />\n<meta property="og:image" content="${escapeAttr(post.image)}" />\n<meta property="og:image:alt" content="${escapeAttr(post.imageAlt)}" />\n<meta property="og:site_name" content="Webx Design Studio" />\n<meta property="og:locale" content="en_IN" />\n<meta property="article:published_time" content="${escapeAttr(post.dateValue)}" />\n<meta property="article:author" content="${escapeAttr(post.author)}" />\n${post.tags.map(tag => `<meta property="article:tag" content="${escapeAttr(tag)}" />`).join("\n")}\n<meta name="twitter:card" content="summary_large_image" />\n<meta name="twitter:title" content="${escapeAttr(post.title)}" />\n<meta name="twitter:description" content="${escapeAttr(post.metaDescription || post.excerpt || post.intro)}" />\n<meta name="twitter:image" content="${escapeAttr(post.image)}" />\n<link rel="icon" href="/assets/images/icons/favicon.webp" type="image/webp" sizes="32x32" />\n<link rel="apple-touch-icon" href="/assets/images/icons/favicon-180.webp" sizes="180x180" />\n<link rel="manifest" href="/manifest.json" />\n<link rel="preconnect" href="https://fonts.googleapis.com" />\n<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />\n<link href="https://fonts.googleapis.com/css2?family=Inter:wght@100;200;300;400;500;600;700;800;900&display=swap" rel="stylesheet" />\n<link rel="stylesheet" href="/css/style.css" />\n${buildClaritySnippet(store)}\n</head>\n<body>\n<noscript><div style="padding:20px;background:#111;color:#fff;text-align:center;font-family:sans-serif;">This website requires JavaScript to function correctly. Please enable JavaScript in your browser settings.</div></noscript>\n<header>\n  <section class="blog-hero-section" aria-label="Blog page header">\n    <nav class="home-navbar" aria-label="Main navigation">\n      <div class="home-nav-container">\n        <div class="home-logo"><a href="/" class="logo-link" aria-label="Webx Design Studio - Go to homepage"><img src="/assets/images/logos/webx-logo.svg" alt="Webx Design Studio" width="140" height="40" loading="eager" /></a></div>\n        <a href="/pages/main/contact-page.html" class="home-contact-btn"><span>CONTACT US</span><svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 13L13 3M13 3H5M13 3V11" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></a>\n      </div>\n    </nav>\n  </section>\n</header>\n<main>\n<section class="breadcrumb-section" aria-label="Breadcrumb">\n  <div class="breadcrumb-container"><nav class="breadcrumb-nav" aria-label="Breadcrumb"><a href="/" class="breadcrumb-link">Home</a><span class="breadcrumb-separator" aria-hidden="true">&#8250;</span><a href="/pages/blogs/blogs.html" class="breadcrumb-link">Blog</a><span class="breadcrumb-separator" aria-hidden="true">&#8250;</span><span class="breadcrumb-current" aria-current="page">${escapeHtml(post.title)}</span></nav></div>\n</section>\n<section class="blog-detail-hero" aria-label="Blog article featured image">\n  <div class="blog-hero-image-container"><img src="${escapeAttr(post.image)}" alt="${escapeAttr(post.imageAlt)}" class="blog-hero-image" width="1200" height="630" loading="eager" /><div class="squiggle squiggle-1" aria-hidden="true"></div><div class="squiggle squiggle-2" aria-hidden="true"></div><div class="squiggle squiggle-3" aria-hidden="true"></div></div>\n</section>\n<section class="blog-detail-content" aria-label="Blog article content">\n  <div class="blog-content-container">\n    <header class="blog-header">\n      <h1 class="blog-title">${escapeHtml(post.title)}</h1>\n      ${post.articleSection ? `<p class="blog-category-label" style="margin:0 0 0.75rem;color:#ff6b00;font-weight:600;letter-spacing:.03em;text-transform:uppercase">${escapeHtml(post.articleSection)}</p>` : ""}\n      <div class="blog-tags-date-row"><div class="blog-tags" aria-label="Article tags">${tagMarkup}</div><time class="blog-date" datetime="${escapeAttr(post.dateValue)}">${escapeHtml(post.dateLabel)}</time></div>\n      ${post.keywords.length ? `<p class="blog-keywords" style="margin:0.75rem 0 0;color:#6d7280;font-size:0.95rem">Keywords: ${escapeHtml(post.keywords.join(", "))}</p>` : ""}\n    </header>\n    <article class="blog-article" itemscope itemtype="https://schema.org/BlogPosting">\n      <meta itemprop="headline" content="${escapeAttr(post.title)}" />\n      <meta itemprop="datePublished" content="${escapeAttr(post.dateValue)}" />\n      ${post.intro ? `<p class="blog-intro">${escapeHtml(post.intro).replace(/\n\n+/g, '</p><p class="blog-intro">').replace(/\n/g, "<br>")}</p>` : ""}\n      ${sectionMarkup}\n    </article>\n  </div>\n</section>\n${recommendedPostsHtml ? `\n<section class="blog-section animate-section" aria-label="More blog posts">\n  <div class="blog-container">\n    <div class="section-header animate-fade-in">\n      <p class="section-label">Today's Blogs</p>\n      <h2 class="section-title">Read more posts from Webx Design Studio</h2>\n    </div>\n    <div class="blog-slider-wrapper">\n      <div class="blog-slider animate-cards" role="list">\n        ${recommendedPostsHtml}\n      </div>\n    </div>\n    <div class="blog-slider-controls">\n      <div class="blog-progress-bar" role="progressbar" aria-label="Blog slider progress">\n        <div class="blog-progress-bg"></div>\n        <div class="blog-progress-fill"></div>\n      </div>\n      <div class="blog-navigation">\n        <button class="blog-arrow blog-prev" aria-label="Previous blog post">←</button>\n        <button class="blog-arrow blog-next" aria-label="Next blog post">→</button>\n      </div>\n    </div>\n  </div>\n</section>\n` : ""}\n</main>\n<footer class="footer-section" aria-label="Site footer">\n  <div class="footer-container">\n    <div class="footer-top">\n      <div class="footer-logo">\n        <img src="/assets/images/logos/webx-logo.svg" alt="Webx Design Studio" class="footer-logo-img" width="140" height="40" loading="lazy" />\n      </div>\n      <div class="footer-social">\n        <a href="https://www.linkedin.com/in/piyushgohil8889/" target="_blank" rel="noopener noreferrer" class="social-icon" aria-label="Webx Design Studio on LinkedIn">\n          <img src="/assets/images/icons/linkedin-icon.webp" alt="LinkedIn" class="social-icon-img" width="24" height="24" loading="lazy" />\n        </a>\n        <a href="https://dribbble.com/desinger8889" target="_blank" rel="noopener noreferrer" class="social-icon" aria-label="Webx Design Studio on Dribbble">\n          <img src="/assets/images/icons/dribbble-icon.webp" alt="Dribbble" class="social-icon-img" width="24" height="24" loading="lazy" />\n        </a>\n        <a href="https://www.behance.net/Piyushgohil8889" target="_blank" rel="noopener noreferrer" class="social-icon" aria-label="Webx Design Studio on Behance">\n          <img src="/assets/images/icons/behance-icon.webp" alt="Behance" class="social-icon-img" width="24" height="24" loading="lazy" />\n        </a>\n      </div>\n    </div>\n    <div class="footer-section-block">\n      <h3 class="footer-heading">\n        Services\n        <button class="footer-toggle" aria-label="Toggle Services menu" aria-expanded="false">\n          <span class="accordion-arrow-circle">\n            <svg class="arrow-svg" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">\n              <path d="M5 12H19M19 12L12 5M19 12L12 19" stroke="black" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />\n            </svg>\n          </span>\n        </button>\n      </h3>\n      <div class="footer-links">\n        <a href="/pages/main/services.html">UI/UX Design</a>\n        <a href="/pages/main/services.html">Web Design</a>\n        <a href="/pages/main/services.html">App Design</a>\n        <a href="/pages/main/services.html">Marketing Emailer</a>\n        <a href="/pages/main/services.html">Social Media</a>\n        <a href="/pages/main/services.html">Logo Design</a>\n        <a href="/pages/main/services.html">Graphics Design</a>\n        <a href="/pages/main/services.html">Tool Design</a>\n        <a href="/pages/main/services.html">Document Design</a>\n        <a href="/pages/main/services.html">ETC Design</a>\n      </div>\n    </div>\n    <div class="footer-section-block">\n      <h3 class="footer-heading">\n        Company\n        <button class="footer-toggle" aria-label="Toggle Company menu" aria-expanded="false">\n          <span class="accordion-arrow-circle">\n            <svg class="arrow-svg" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">\n              <path d="M5 12H19M19 12L12 5M19 12L12 19" stroke="black" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />\n            </svg>\n          </span>\n        </button>\n      </h3>\n      <div class="footer-links">\n        <a href="/pages/main/about.html">About Us</a>\n        <a href="/pages/blogs/blogs.html">Blog</a>\n        <a href="/pages/main/contact-page.html">Contact</a>\n        <a href="/pages/legal/privacy-policy.html">Privacy Policy</a>\n        <a href="/pages/legal/term-condition.html">Terms of Service</a>\n      </div>\n    </div>\n    <div class="footer-bottom">\n      <p class="footer-copyright">&copy; 2026 Webx Design Studio. All rights reserved</p>\n    </div>\n  </div>\n  <div class="footer-bg-text" aria-hidden="true">\n    <img src="/assets/images/logos/webx-footer-logo-large.svg" alt="" class="footer-bg-image" width="600" height="200" loading="lazy" />\n  </div>\n</footer>\n\n<div class="more-menu-overlay" id="moreMenu" role="dialog" aria-modal="true" aria-label="Full navigation menu">\n  <div class="more-menu-inner">\n    <div class="more-menu-left">\n      <div class="more-menu-column">\n        <a href="/" class="more-link"><span class="more-link-label">Home</span></a>\n        <a href="/pages/main/work.html" class="more-link"><span class="more-link-label">Work</span></a>\n        <a href="/pages/main/services.html" class="more-link"><span class="more-link-label">Services</span></a>\n        <a href="/pages/main/faq.html" class="more-link"><span class="more-link-label">FAQ</span></a>\n      </div>\n      <div class="more-menu-column">\n        <a href="/pages/main/about.html" class="more-link"><span class="more-link-label">About</span></a>\n        <a href="/pages/blogs/blogs.html" class="more-link" aria-current="page"><span class="more-link-label">Blog</span></a>\n        <a href="/pages/main/contact-page.html" class="more-link"><span class="more-link-label">Contact</span></a>\n        <a href="/pages/legal/term-condition.html" class="more-link"><span class="more-link-label">Term &amp; Conditions</span></a>\n        <a href="/pages/legal/privacy-policy.html" class="more-link"><span class="more-link-label">Privacy Policy</span></a>\n      </div>\n    </div>\n    <aside class="more-menu-right">\n      <div class="more-cta-content">\n        <h2 class="more-cta-title">Let's create<br>experiences<br>together.</h2>\n        <p class="more-cta-sub">We value our connection and want to create lasting memories.</p>\n        <a href="/pages/main/contact-page.html" class="more-cta-button">\n          <span>CONTACT US</span>\n          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">\n            <path d="M3 13L13 3M13 3H5M13 3V11" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />\n          </svg>\n        </a>\n      </div>\n    </aside>\n  </div>\n</div>\n\n<button class="scroll-to-top" id="scrollToTop" aria-label="Scroll to top of page">\n  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">\n    <path d="M10 15V5M10 5L5 10M10 5L15 10" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>\n  </svg>\n</button>\n\n<nav class="bottom-navbar" aria-label="Bottom navigation">\n  <div class="bottom-nav-logo">\n    <a href="/" class="logo-link" aria-label="Webx Design Studio - Go to homepage">\n      <img src="/assets/images/logos/webx-logo.svg" alt="Webx Design Studio" class="logo-full" width="100" height="30" loading="lazy" />\n      <img src="/assets/images/icons/webx-icon.svg" alt="Webx" class="logo-icon" width="32" height="32" loading="lazy" />\n    </a>\n  </div>\n  <div class="bottom-nav-container">\n    <a href="/" class="nav-item">\n      <img src="/assets/images/others/home.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" />\n      <span class="nav-label">Home</span>\n    </a>\n    <a href="/pages/main/work.html" class="nav-item">\n      <img src="/assets/images/others/work.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" />\n      <span class="nav-label">Work</span>\n    </a>\n    <a href="/pages/main/services.html" class="nav-item">\n      <img src="/assets/images/others/services.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" />\n      <span class="nav-label">Services</span>\n    </a>\n    <a href="/pages/main/about.html" class="nav-item">\n      <img src="/assets/images/others/about.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" />\n      <span class="nav-label">About</span>\n    </a>\n    <a href="/pages/main/contact-page.html" class="nav-item">\n      <img src="/assets/images/others/contact.webp" alt="" class="nav-icon" aria-hidden="true" width="24" height="24" loading="lazy" />\n      <span class="nav-label">Contact</span>\n    </a>\n    <button class="nav-item more-toggle" type="button" aria-label="Open full navigation menu" aria-expanded="false" aria-controls="moreMenu">\n      <svg class="more-icon" viewBox="0 0 24 24" aria-hidden="true">\n        <path d="M12 7a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm0 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm0 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z" fill="currentColor"/>\n      </svg>\n      <span class="nav-label">Menu</span>\n    </button>\n  </div>\n</nav>\n<script src="/js/script.js?v=20260311-2"><\/script>\n</body>\n</html>\n`;
}

function renderBlogCard(post) {
    return `<article class="blog-card">\n            <div class="blog-image">\n              <img src="${escapeAttr(post.image)}" alt="${escapeAttr(post.imageAlt)}" width="400" height="240" loading="lazy" />\n            </div>\n            <div class="blog-content">\n              <h2 class="blog-card-title">${escapeHtml(post.title)}</h2>\n              <div class="blog-meta">\n                <div class="blog-tags">\n                  ${post.tags.slice(0, 3).map(tag => `<span class="blog-tag">${escapeHtml(tag)}</span>`).join("\n                  ")}\n                </div>\n                <span class="blog-date"><time datetime="${escapeAttr(post.dateValue)}">${escapeHtml(post.dateLabel)}</time></span>\n              </div>\n              <p class="blog-excerpt">${escapeHtml(post.excerpt || post.intro)}</p>\n              <a href="${escapeAttr(post.url)}" class="blog-read-more" aria-label="Read ${escapeAttr(post.title)}">\n                <span>READ MORE</span>\n                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">\n                  <path d="M3 13L13 3M13 3H5M13 3V11" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />\n                </svg>\n              </a>\n            </div>\n          </article>`;
}

function renderBlogSliderCards(allPublishedBlogs) {
    return allPublishedBlogs.slice(0, 4).map((blogItem, idx) => `\n            \x3c!-- Blog Card ${idx + 1} --\x3e\n            <div class="blog-card">\n              <div class="blog-image">\n                <img src="${escapeAttr(blogItem.image)}" alt="${escapeAttr(blogItem.imageAlt)}" width="400" height="240" loading="lazy" />\n              </div>\n              <div class="blog-content">\n                <h3 class="blog-card-title">${escapeHtml(blogItem.title)}</h3>\n                <div class="blog-meta">\n                  <div class="blog-tags">\n                    ${blogItem.tags.slice(0, 3).map(tag => `<span class="blog-tag">${escapeHtml(tag)}</span>`).join("\n                    ")}\n                  </div>\n                  <span class="blog-date"><time datetime="${escapeAttr(blogItem.dateValue)}">${escapeHtml(blogItem.dateLabel)}</time></span>\n                </div>\n                <p class="blog-excerpt">${escapeHtml(blogItem.excerpt || blogItem.intro)}</p>\n                <a href="${escapeAttr(blogItem.url)}" class="blog-read-more" aria-label="Read more about ${escapeAttr(blogItem.title)}">\n                  <span>READ MORE</span>\n                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">\n                    <path d="M3 13L13 3M13 3H5M13 3V11" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />\n                  </svg>\n                </a>\n              </div>\n            </div>`).join("\n");
}

async function collectHtmlFiles(dirPath) {
    const entries = await fsp.readdir(dirPath, {
        withFileTypes: true
    });
    let files = [];
    for (const entry of entries) {
        if (entry.isDirectory()) {
            if (entry.name === "node_modules" || entry.name === ".git") continue;
            files = files.concat(await collectHtmlFiles(path.join(dirPath, entry.name)));
        } else if (entry.isFile() && entry.name.endsWith(".html")) {
            files.push(path.join(dirPath, entry.name));
        }
    }
    return files;
}

async function updateAllBlogSliderPages(allPublishedBlogs) {
    const sliderHtml = renderBlogSliderCards(allPublishedBlogs);
    const htmlFiles = await collectHtmlFiles(ROOT);
    await Promise.all(htmlFiles.map(async filePath => {
        const html = await fsp.readFile(filePath, "utf8").catch(() => "");
        if (!html || !html.includes("blog-slider animate-cards")) return;
        const nextHtml = html.replace(/<div class="blog-slider animate-cards">[\s\S]*?<\/div>\s*<\/div>\s*<\/div>\s*<\/div>\s*<div class="blog-slider-controls">/gi, `<div class="blog-slider animate-cards">${sliderHtml}\n          </div>\n        </div>\n      </div>\n    </div>\n\n    <div class="blog-slider-controls">`);
        if (nextHtml !== html) await fsp.writeFile(filePath, nextHtml, "utf8");
    }));
}

async function rebuildBlogIndexFiles(store) {
    const allPublishedBlogs = await collectPublishedStaticBlogs();
    allPublishedBlogs.sort((a, b) => (b.dateValue || "").localeCompare(a.dateValue || ""));
    const blogsIndexPath = resolveProjectFilePath("/pages/blogs/blogs.html");
    const blogsIndexHtml = await fsp.readFile(blogsIndexPath, "utf8").catch(() => "");
    if (blogsIndexHtml.includes("blogs-grid")) {
        const blogsCards = allPublishedBlogs.map(renderBlogCard).join("\n\n          ");
        const nextBlogsHtml = blogsIndexHtml.replace(/<div class="blogs-grid">[\s\S]*?<\/div>\s*<\/div>\s*<\/section>/i, `<div class="blogs-grid">\n          ${blogsCards}\n        </div>\n      </div>\n    </section>`);
        await fsp.writeFile(blogsIndexPath, nextBlogsHtml, "utf8");
    }
    const homePath = resolveProjectFilePath("/index.html");
    const homeHtml = await fsp.readFile(homePath, "utf8").catch(() => "");
    if (homeHtml.includes("blog-slider animate-cards")) {
        const homeCards = allPublishedBlogs.slice(0, 4).map((blogItem, idx) => `\n            \x3c!-- Blog Card ${idx + 1} --\x3e\n            <div class="blog-card">\n              <div class="blog-image">\n                <img src="${escapeAttr(blogItem.image)}" alt="${escapeAttr(blogItem.imageAlt)}" width="400" height="240" loading="lazy" />\n              </div>\n              <div class="blog-content">\n                <h3 class="blog-card-title">${escapeHtml(blogItem.title)}</h3>\n                <div class="blog-meta">\n                  <div class="blog-tags">\n                    ${blogItem.tags.slice(0, 3).map(tag => `<span class="blog-tag">${escapeHtml(tag)}</span>`).join("\n                    ")}\n                  </div>\n                  <span class="blog-date"><time datetime="${escapeAttr(blogItem.dateValue)}">${escapeHtml(blogItem.dateLabel)}</time></span>\n                </div>\n                <p class="blog-excerpt">${escapeHtml(blogItem.excerpt || blogItem.intro)}</p>\n                <a href="${escapeAttr(blogItem.url)}" class="blog-read-more" aria-label="Read more about ${escapeAttr(blogItem.title)}">\n                  <span>READ MORE</span>\n                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">\n                    <path d="M3 13L13 3M13 3H5M13 3V11" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />\n                  </svg>\n                </a>\n              </div>\n            </div>`).join("\n");
        const nextHomeHtml = homeHtml.replace(/<div class="blog-slider animate-cards">[\s\S]*?<\/div>\s*<\/div>\s*<\/div>\s*<\/div>\s*<div class="blog-slider-controls">/i, `<div class="blog-slider animate-cards">${homeCards}\n          </div>\n        </div>\n      </div>\n    </div>\n\n    <div class="blog-slider-controls">`);
        await fsp.writeFile(homePath, nextHomeHtml, "utf8");
    }
    await updateAllBlogSliderPages(allPublishedBlogs);
}

async function writeBlogFiles(store, post) {
    const filePath = resolveProjectFilePath(post.url);
    await fsp.mkdir(path.dirname(filePath), {
        recursive: true
    });
    const allPublishedBlogs = await collectPublishedStaticBlogs();
    await fsp.writeFile(filePath, renderBlogArticlePage(post, store, allPublishedBlogs), "utf8");
    await rebuildBlogIndexFiles(store);
}

function getPublicBootstrap(store, pathname) {
    ensureHomePageStructure(store);
    ensureWorkPageStructure(store);
    ensureGenericPagesStructure(store);
    const pageKey = getPageKey(pathname);
    const page = store.pages[pageKey] || store.pages.home;
    return {
        settings: {
            siteName: store.settings.siteName,
            contactEmail: store.settings.contactEmail,
            contactPhone: store.settings.contactPhone,
            contactWhatsapp: store.settings.contactWhatsapp,
            headOffice: store.settings.headOffice,
            branchOffice: store.settings.branchOffice,
            maintenanceMode: !!store.settings.maintenanceMode,
            acceptLeads: store.settings.acceptLeads !== false,
            clarityEnabled: !!store.settings.clarityEnabled,
            clarityProjectId: sanitizeText(store.settings.clarityProjectId),
            clarityDashboardUrl: sanitizeText(store.settings.clarityDashboardUrl, "https://clarity.microsoft.com/"),
            clarityProjectLabel: sanitizeText(store.settings.clarityProjectLabel, "Webx Website")
        },
        page: page && page.editorType === "generic" ? serializeAdminPage(page, pageKey) : page,
        pageKey: pageKey,
        services: (store.services || []).filter(service => service.status !== "disabled")
    };
}

function buildClaritySnippet(store) {
    const enabled = !!(store?.settings?.clarityEnabled && sanitizeText(store?.settings?.clarityProjectId));
    if (!enabled) return "";
    const projectId = JSON.stringify(sanitizeText(store.settings.clarityProjectId));
    return `\n<script type="text/javascript">\n    (function(c,l,a,r,i,t,y){\n        c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};\n        t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;\n        y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);\n    })(window, document, "clarity", "script", ${projectId});\n<\/script>`;
}

function ensureTrackingStore(store) {
    if (!store.tracking || typeof store.tracking !== "object") store.tracking = {};
    if (!Array.isArray(store.tracking.sessions)) store.tracking.sessions = [];
    if (!Array.isArray(store.tracking.events)) store.tracking.events = [];
    if (!Array.isArray(store.tracking.replays)) store.tracking.replays = [];
}

function getTruncatedIp(req) {
    const raw = sanitizeText(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || req.connection?.remoteAddress, "unknown").split(",")[0].trim();
    if (!raw || raw === "unknown") return "unknown";
    if (raw.includes(":")) {
        const cleaned = raw.replace("::ffff:", "");
        if (cleaned.includes(".")) {
            const parts = cleaned.split(".");
            return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.x` : "masked";
        }
        const parts = cleaned.split(":").filter(Boolean);
        return parts.length ? `${parts.slice(0, 4).join(":")}::*` : "masked";
    }
    const ipv4 = raw.split(".");
    return ipv4.length === 4 ? `${ipv4[0]}.${ipv4[1]}.${ipv4[2]}.x` : "masked";
}

function pruneTracking(store) {
    ensureTrackingStore(store);
    const cutoff = Date.now() - SESSION_RETENTION_MS;
    store.tracking.sessions = (store.tracking.sessions || []).filter(session => new Date(session.lastSeenAt || session.createdAt || 0).getTime() >= cutoff);
    store.tracking.events = (store.tracking.events || []).slice(-EVENT_RETENTION);
    store.tracking.replays = (store.tracking.replays || []).filter(replay => new Date(replay.updatedAt || replay.createdAt || 0).getTime() >= cutoff).slice(0, REPLAY_RETENTION);
}

function sanitizeFilePart(value, fallback = "part") {
    const text = sanitizeText(value, fallback).replace(/[^a-zA-Z0-9._-]/g, "-");
    return text || fallback;
}

async function removeReplayFiles(replay) {
    const parts = Array.isArray(replay?.parts) ? replay.parts : [];
    await Promise.all(parts.map(async part => {
        const relativePath = sanitizeText(part.file, "");
        if (!relativePath) return;
        const absolutePath = path.resolve(ROOT, relativePath);
        if (!absolutePath.startsWith(path.resolve(REPLAY_VIDEO_DIR))) return;
        try {
            await fsp.unlink(absolutePath);
        } catch {}
    }));
}

function addActivity(store, message, type = "info") {
    const item = {
        id: createId("act"),
        type: type,
        message: message,
        createdAt: nowIso()
    };
    store.activity = [ item, ...store.activity || [] ].slice(0, 60);
}

function getAnalytics(store) {
    ensureHomePageStructure(store);
    ensureWorkPageStructure(store);
    ensureGenericPagesStructure(store);
    ensureTrackingStore(store);
    const sessions = store.tracking.sessions || [];
    const leads = store.leads || [];
    const replays = store.tracking.replays || [];
    const now = Date.now();
    const liveSessions = sessions.filter(session => now - new Date(session.lastSeenAt || 0).getTime() <= LIVE_WINDOW_MS);
    const todayStart = new Date;
    todayStart.setHours(0, 0, 0, 0);
    const todayMs = todayStart.getTime();
    const todaySessions = sessions.filter(session => new Date(session.createdAt || 0).getTime() >= todayMs);
    const todayLeads = leads.filter(lead => new Date(lead.createdAt || 0).getTime() >= todayMs);
    return {
        totals: {
            liveUsers: liveSessions.length,
            totalSessions: sessions.length,
            totalLeads: leads.length,
            todayLeads: todayLeads.length,
            todayVisitors: todaySessions.length,
            conversionRate: sessions.length ? Math.round(leads.length / sessions.length * 100) : 0
        },
        liveSessions: liveSessions.sort((a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt)).slice(0, 25),
        recentEvents: (store.tracking.events || []).slice(-40).reverse(),
        recentActivity: (store.activity || []).slice(0, 20),
        replaySessions: replays.slice().sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt)).slice(0, 25).map(replay => ({
            id: replay.id,
            sessionId: replay.sessionId,
            visitorId: replay.visitorId,
            path: replay.path,
            page: replay.page,
            ip: replay.ip,
            userAgent: replay.userAgent,
            format: replay.format || "legacy",
            durationMs: safeNumber(replay.durationMs),
            eventsCount: safeNumber(replay.eventsCount),
            partCount: Array.isArray(replay.parts) ? replay.parts.length : 0,
            batchCount: Array.isArray(replay.batches) ? replay.batches.length : 0,
            createdAt: replay.createdAt,
            updatedAt: replay.updatedAt
        })),
        leads: leads.slice(0, 100),
        blogs: store.blogs || [],
        services: store.services || [],
        pages: Object.entries(store.pages || {}).reduce((acc, [pageKey, page]) => {
            acc[pageKey] = serializeAdminPage(page, pageKey);
            return acc;
        }, {}),
        settings: {
            ...store.settings,
            adminKey: undefined,
            adminUsers: undefined
        }
    };
}

// Every persistent mutation goes through this queue.  Without it, two requests
// can both read the same JSON snapshot and the later write can put data that was
// removed by the earlier request back into store.json.
let storeMutationTail = Promise.resolve();

function withStore(mutator) {
    const operation = storeMutationTail.then(async () => {
        const store = readStore();
        ensureHomePageStructure(store);
        ensureWorkPageStructure(store);
        ensureGenericPagesStructure(store);
        pruneTracking(store);
        const result = await mutator(store);
        writeStore(store);
        broadcast(store);
        return result;
    });

    // Keep the queue usable after a failed operation while returning the error
    // to the request that caused it.
    storeMutationTail = operation.catch(() => {});
    return operation;
}

function pruneAdminSessions() {
    const cutoff = Date.now() - ADMIN_SESSION_TTL_MS;
    for (const [token, session] of adminSessions.entries()) {
        if ((session.lastSeenAt || 0) < cutoff) adminSessions.delete(token);
    }
}

function getAuthorizedSession(req, store) {
    ensureAdminUsers(store);
    pruneAdminSessions();
    const requestUrl = new URL(req.url, `http://${req.headers.host}`);
    const cookies = parseCookies(req);
    const providedToken = sanitizeText(req.headers["x-admin-token"] || requestUrl.searchParams.get("token") || cookies.webx_admin_session);
    if (!providedToken) return null;
    const session = adminSessions.get(providedToken);
    if (!session) return null;
    const user = (store.settings.adminUsers || []).find(item => normalizeUsername(item.username) === normalizeUsername(session.username) && item.status !== "disabled");
    if (!user) {
        adminSessions.delete(providedToken);
        return null;
    }
    session.lastSeenAt = Date.now();
    return {
        token: providedToken,
        session: session,
        user: serializeAdminUser(user)
    };
}

function broadcast(store) {
    if (!sseClients.size) return;
    const data = JSON.stringify({
        type: "snapshot",
        payload: getAnalytics(store)
    });
    for (const client of sseClients) {
        client.write(`data: ${data}\n\n`);
    }
}

function serveNotFoundPage(res, req) {
    const notFoundPath = path.join(ROOT, "404.html");
    fs.readFile(notFoundPath, "utf8", (readError, content) => {
        if (readError) {
            sendJson(res, 404, {
                error: "Not found"
            });
            return;
        }
        const output = Buffer.from(rewriteHtmlForBasePath(content), "utf8");
        res.writeHead(404, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache, must-revalidate",
            Expires: "0",
            "Content-Length": output.length
        });
        if (req.method === "HEAD") {
            res.end();
            return;
        }
        res.end(output);
    });
}

const CLEAN_PAGE_PATHS = {
    "/about": "/pages/main/about.html",
    "/contact": "/pages/main/contact-page.html",
    "/faq": "/pages/main/faq.html",
    "/services": "/pages/main/services.html",
    "/work": "/pages/main/work.html",
    "/blogs": "/pages/blogs/blogs.html",
    "/privacy-policy": "/pages/legal/privacy-policy.html",
    "/terms-and-conditions": "/pages/legal/term-condition.html",
    "/thank-you": "/pages/system/thank-you-page.html"
};

// Case-study files retain their legacy filenames on disk, while visitors and
// search engines use short, stable public URLs.
const WORK_DETAIL_PATHS = {
    "/work/morphico": "/pages/details/morphico-pdp.html",
    "/work/arogya-bharat": "/pages/details/ab-pdp.html",
    "/work/tictax": "/pages/details/tictax-pdp.html",
    "/work/dharmesh-enterprise": "/pages/details/de-pdp.html",
    "/work/mecon": "/pages/details/mecon-pdp.html",
    "/work/gurukrupa": "/pages/details/gurukrupa-pdp.html",
    "/work/manglam": "/pages/details/manglam-pdp.html"
};

const LEGACY_WORK_DETAIL_PATHS = Object.fromEntries(Object.entries(WORK_DETAIL_PATHS).flatMap(([cleanPath, filePath]) => [
    [ filePath, cleanPath ],
    [ `/${path.posix.basename(filePath)}`, cleanPath ]
]));

function getCleanPath(requestPath) {
    const decoded = decodeURIComponent(String(requestPath || "/").split("?")[0]);
    if (CLEAN_PAGE_PATHS[decoded]) return CLEAN_PAGE_PATHS[decoded];
    if (WORK_DETAIL_PATHS[decoded]) return WORK_DETAIL_PATHS[decoded];
    const workDetail = decoded.match(/^\/work\/([a-z0-9-]+)\/?$/i);
    if (workDetail) return `/pages/details/${workDetail[1]}.html`;
    const legacyBlogPaths = {
        "/blogs/blog": "/pages/blogs/ai-driven-personalization-ux-design-2026.html",
        "/blogs/blog-3": "/pages/blogs/high-converting-landing-page-2026.html",
        "/blogs/blog-4": "/pages/blogs/website-redesign-checklist-2026.html"
    };
    if (legacyBlogPaths[decoded]) return legacyBlogPaths[decoded];
    const blog = decoded.match(/^\/blogs\/([a-z0-9-]+)\/?$/i);
    return blog ? `/pages/blogs/${blog[1]}.html` : null;
}

function getCanonicalPath(filePath) {
    for (const [clean, file] of Object.entries(CLEAN_PAGE_PATHS)) {
        if (file === filePath) return clean;
    }
    if (LEGACY_WORK_DETAIL_PATHS[filePath]) return LEGACY_WORK_DETAIL_PATHS[filePath];
    const workDetail = filePath.match(/^\/pages\/details\/([a-z0-9-]+)\.html$/i);
    if (workDetail) return `/work/${workDetail[1]}`;
    const blog = filePath.match(/^\/pages\/blogs\/([a-z0-9-]+)\.html$/i);
    return blog ? `/blogs/${blog[1]}` : null;
}

function redirectToCleanUrl(req, res, cleanPath) {
    const query = new URL(req.url, "http://localhost").search;
    res.writeHead(301, {
        Location: `${BASE_PATH}${cleanPath}${query}`,
        "Cache-Control": "public, max-age=86400"
    });
    res.end();
}

function rewriteCleanUrls(html) {
    let output = html;
    for (const [clean, file] of Object.entries(CLEAN_PAGE_PATHS)) {
        output = output.split(file).join(clean).split(`https://webxds.com${file}`).join(`https://webxds.com${clean}`);
    }
    for (const [clean, file] of Object.entries(WORK_DETAIL_PATHS)) {
        output = output.split(`https://webxds.com${file}`).join(`https://webxds.com${clean}`).split(file).join(clean);
    }
    return output.replace(/\/pages\/details\/([a-z0-9-]+)\.html/gi, "/work/$1").replace(/\/pages\/blogs\/blog\.html/gi, "/blogs/ai-driven-personalization-ux-design-2026").replace(/\/pages\/blogs\/blog-3\.html/gi, "/blogs/high-converting-landing-page-2026").replace(/\/pages\/blogs\/blog-4\.html/gi, "/blogs/website-redesign-checklist-2026").replace(/\/pages\/blogs\/([a-z0-9-]+)\.html/gi, "/blogs/$1");
}

function serveFile(reqPath, res, req) {
    const cleanTarget = getCleanPath(reqPath);
    if (cleanTarget) {
        reqPath = cleanTarget;
    }
    const canonicalPath = cleanTarget ? null : getCanonicalPath(reqPath);
    if (canonicalPath) {
        redirectToCleanUrl(req, res, canonicalPath);
        return;
    }
    let normalizedPath = reqPath === "/" ? "/index.html" : reqPath;
    normalizedPath = decodeURIComponent(normalizedPath.split("?")[0]);
    const filePath = path.join(ROOT, normalizedPath);
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(path.resolve(ROOT))) {
        sendJson(res, 403, {
            error: "Forbidden"
        });
        return;
    }
    fs.stat(resolved, (error, stats) => {
        if (error || !stats.isFile()) {
            serveNotFoundPage(res, req);
            return;
        }
        const ext = path.extname(resolved).toLowerCase();
        const contentType = MIME_TYPES[ext] || "application/octet-stream";
        const headers = {
            "Content-Type": contentType,
            "Cache-Control": getStaticCacheControl(ext),
            Expires: getStaticExpires(ext)
        };
        if (normalizedPath === "/sw.js") {
            headers["Cache-Control"] = "no-cache, must-revalidate";
            headers.Expires = "0";
        }
        if (ext !== ".html") {
            const etag = createStaticEtag(stats);
            headers.ETag = etag;
            headers["Last-Modified"] = stats.mtime.toUTCString();
            if (req.headers["if-none-match"] === etag || !req.headers["if-none-match"] && req.headers["if-modified-since"] && new Date(req.headers["if-modified-since"]).getTime() >= Math.floor(stats.mtimeMs)) {
                res.writeHead(304, headers);
                res.end();
                return;
            }
        }
        if (ext === ".html") {
            fs.readFile(resolved, "utf8", (readError, content) => {
                if (readError) {
                    sendJson(res, 500, {
                        error: "Failed to read file"
                    });
                    return;
                }
                const store = readStore();
                ensureAdminUsers(store);
                const snippet = isPublicWebsitePath(normalizedPath) ? buildClaritySnippet(store) : "";
                const html = snippet && !content.includes("https://www.clarity.ms/tag/") ? content.replace("</head>", `${snippet}\n</head>`) : content;
                const output = Buffer.from(rewriteHtmlForBasePath(rewriteCleanUrls(html)), "utf8");
                sendStaticBody(req, res, headers, output, ext);
            });
            return;
        }
        if (COMPRESSIBLE_EXTENSIONS.has(ext)) {
            fs.readFile(resolved, (readError, content) => {
                if (readError) {
                    sendJson(res, 500, {
                        error: "Failed to read file"
                    });
                    return;
                }
                sendStaticBody(req, res, headers, content, ext);
            });
            return;
        }
        headers["Content-Length"] = stats.size;
        res.writeHead(200, headers);
        if (req.method === "HEAD") {
            res.end();
            return;
        }
        fs.createReadStream(resolved).pipe(res);
    });
}

async function handleApi(req, res, url) {
    console.log("Handling API:", url.pathname, req.method);
    const pathname = url.pathname;
    if (pathname.startsWith("/api/blogs/") && req.method === "OPTIONS") {
        res.writeHead(204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "86400"
        });
        res.end();
        return;
    }
    if (pathname === "/api/blogs/meta" && req.method === "GET") {
        const blogs = await collectPublishedStaticBlogs();
        const records = readBlogViews();
        const metadata = {};
        for (const blog of blogs) metadata[blog.url] = getBlogMeta(blog, records);
        sendPublicBlogJson(res, 200, {
            blogs: metadata
        });
        return;
    }
    if (pathname === "/api/blogs/views" && req.method === "POST") {
        const body = await parseBody(req);
        const blogPath = normalizeBlogViewPath(body.path);
        const visitorId = sanitizeText(body.visitorId, "").slice(0, 180);
        if (!blogPath || !visitorId) {
            sendPublicBlogJson(res, 400, {
                error: "A valid blog path and visitor ID are required"
            });
            return;
        }
        const blogs = await collectPublishedStaticBlogs();
        const blog = blogs.find(item => item.url === blogPath);
        if (!blog) {
            sendPublicBlogJson(res, 404, {
                error: "Blog not found"
            });
            return;
        }
        const viewerHash = crypto.createHash("sha256").update(`${blogPath}:${visitorId}`).digest("hex");
        const now = Date.now();
        // Keep the read, increment and atomic replacement synchronous in this server process.
        const records = readBlogViews();
        pruneBlogViewers(records);
        const record = records[blogPath] || { count: 0, viewers: {} };
        if (!record.viewers[viewerHash] || now - Number(record.viewers[viewerHash]) >= BLOG_VIEW_DEDUPLICATION_MS) {
            record.count++;
            record.viewers[viewerHash] = now;
            records[blogPath] = record;
            writeBlogViews(records);
        }
        sendPublicBlogJson(res, 200, {
            ok: true,
            blog: {
                path: blogPath,
                ...getBlogMeta(blog, records)
            }
        });
        return;
    }
    const store = readStore();
    ensureAdminUsers(store);
    ensureHomePageStructure(store);
    ensureWorkPageStructure(store);
    ensureGenericPagesStructure(store);
    pruneTracking(store);
    if (pathname === "/api/public/bootstrap" && req.method === "GET") {
        try {
            sendJson(res, 200, getPublicBootstrap(store, url.searchParams.get("pathname") || "/"));
        } catch (error) {
            console.error("Error in bootstrap:", error.message, error.stack);
            sendJson(res, 500, {
                error: "Bootstrap failed"
            });
        }
        return;
    }
    if (pathname === "/api/track/session" && req.method === "POST") {
        const body = await parseBody(req);
        if (isAdminTrackingPath(body.path || body.page || "/")) {
            sendJson(res, 200, {
                ok: true,
                ignored: true
            });
            return;
        }
        const sessionId = sanitizeText(body.sessionId) || createId("sess");
        const visitorId = sanitizeText(body.visitorId) || `visitor-${crypto.randomBytes(6).toString("hex")}`;
        const now = nowIso();
        await withStore(async current => {
            ensureTrackingStore(current);
            const existing = (current.tracking.sessions || []).find(session => session.id === sessionId);
            const nextSession = {
                id: sessionId,
                visitorId: visitorId,
                createdAt: existing?.createdAt || now,
                lastSeenAt: now,
                currentPage: sanitizeText(body.page, "/"),
                path: sanitizeText(body.path, "/"),
                referrer: sanitizeText(body.referrer, "Direct"),
                viewport: sanitizeText(body.viewport, "unknown"),
                device: sanitizeText(body.device, "desktop"),
                timezone: sanitizeText(body.timezone, existing?.timezone || ""),
                language: sanitizeText(body.language, existing?.language || ""),
                locationLabel: sanitizeText(body.locationLabel, existing?.locationLabel || ""),
                activeSeconds: Number(body.activeSeconds || existing?.activeSeconds || 0),
                scrollDepth: Number(body.scrollDepth || existing?.scrollDepth || 0),
                eventCount: Number(existing?.eventCount || 0),
                pageViews: Number(existing?.pageViews || 0) + 1,
                userAgent: sanitizeText(req.headers["user-agent"], "unknown"),
                ip: existing?.ip || getTruncatedIp(req)
            };
            const sessions = current.tracking.sessions || [];
            const index = sessions.findIndex(session => session.id === sessionId);
            if (index >= 0) {
                sessions[index] = {
                    ...sessions[index],
                    ...nextSession
                };
            } else {
                sessions.unshift(nextSession);
            }
            current.tracking.sessions = sessions.slice(0, 300);
            addActivity(current, `Visitor opened ${nextSession.currentPage}`, "visitor");
        });
        sendJson(res, 200, {
            ok: true,
            sessionId: sessionId
        });
        return;
    }
    if (pathname === "/api/track/heartbeat" && req.method === "POST") {
        const body = await parseBody(req);
        if (isAdminTrackingPath(body.path || body.page || "/")) {
            sendJson(res, 200, {
                ok: true,
                ignored: true
            });
            return;
        }
        await withStore(async current => {
            const session = (current.tracking.sessions || []).find(item => item.id === sanitizeText(body.sessionId));
            if (!session) return;
            session.lastSeenAt = nowIso();
            session.currentPage = sanitizeText(body.page, session.currentPage);
            session.path = sanitizeText(body.path, session.path);
            session.timezone = sanitizeText(body.timezone, session.timezone || "");
            session.language = sanitizeText(body.language, session.language || "");
            session.locationLabel = sanitizeText(body.locationLabel, session.locationLabel || "");
            session.activeSeconds = Number(body.activeSeconds || session.activeSeconds || 0);
            session.scrollDepth = Math.max(Number(body.scrollDepth || 0), Number(session.scrollDepth || 0));
        });
        sendJson(res, 200, {
            ok: true
        });
        return;
    }
    if (pathname === "/api/track/event" && req.method === "POST") {
        const body = await parseBody(req);
        if (isAdminTrackingPath(body.path || body.page || "/")) {
            sendJson(res, 200, {
                ok: true,
                ignored: true
            });
            return;
        }
        await withStore(async current => {
            const session = (current.tracking.sessions || []).find(item => item.id === sanitizeText(body.sessionId));
            const event = {
                id: createId("evt"),
                sessionId: sanitizeText(body.sessionId),
                page: sanitizeText(body.page, session?.currentPage || "/"),
                type: sanitizeText(body.type, "interaction"),
                target: sanitizeText(body.target, "unknown"),
                text: sanitizeText(body.text, ""),
                createdAt: nowIso()
            };
            current.tracking.events = [ event, ...current.tracking.events || [] ].slice(0, EVENT_RETENTION);
            if (session) {
                session.lastSeenAt = event.createdAt;
                session.eventCount = Number(session.eventCount || 0) + 1;
            }
        });
        sendJson(res, 200, {
            ok: true
        });
        return;
    }
    if ((pathname === "/api/session" || pathname === "/api/track/replay") && req.method === "POST") {
        const body = await parseBody(req);
        if (isAdminTrackingPath(body.path || body.page || "/")) {
            sendJson(res, 200, {
                ok: true,
                ignored: true
            });
            return;
        }
        const sessionId = sanitizeText(body.session_id || body.sessionId);
        if (!sessionId) {
            sendJson(res, 400, {
                error: "Missing session id"
            });
            return;
        }
        await withStore(async current => {
            ensureTrackingStore(current);
            const visitorId = sanitizeText(body.visitor_id || body.visitorId);
            const format = sanitizeText(body.format, "custom");
            const incomingEvents = Array.isArray(body.events) ? body.events.slice(0, 1200) : [];
            const sanitizedEvents = format === "rrweb" ? incomingEvents.map(event => ({
                type: safeNumber(event.type, 0),
                timestamp: safeNumber(event.timestamp || Date.now()),
                data: event && typeof event.data === "object" ? event.data : {}
            })) : incomingEvents.map(event => ({
                type: sanitizeText(event.type, "unknown"),
                timestamp: safeNumber(event.timestamp || Date.now()),
                x: safeNumber(event.x, null),
                y: safeNumber(event.y, null),
                scrollX: safeNumber(event.scrollX, null),
                scrollY: safeNumber(event.scrollY, null),
                href: sanitizeText(event.href),
                path: sanitizeText(event.path),
                text: sanitizeText(event.text).slice(0, 120),
                target: sanitizeText(event.target).slice(0, 160),
                value: sanitizeText(event.value).slice(0, 120),
                headHtml: sanitizeText(event.headHtml).slice(0, 12e4),
                html: sanitizeText(event.html).slice(0, 25e4),
                width: safeNumber(event.width, null),
                height: safeNumber(event.height, null),
                docHeight: safeNumber(event.docHeight, null)
            }));
            const durationMs = safeNumber(body.duration_ms || body.durationMs);
            const eventsCount = safeNumber(body.events_count || body.eventsCount, sanitizedEvents.length);
            const ip = getTruncatedIp(req);
            const userAgent = sanitizeText(body.user_agent || req.headers["user-agent"], "unknown");
            const page = sanitizeText(body.page, "/");
            const pathValue = sanitizeText(body.path, "/");
            const now = nowIso();
            let replay = (current.tracking.replays || []).find(item => item.sessionId === sessionId);
            if (!replay) {
                replay = {
                    id: createId("replay"),
                    sessionId: sessionId,
                    visitorId: visitorId,
                    createdAt: now,
                    updatedAt: now,
                    page: page,
                    path: pathValue,
                    ip: ip,
                    userAgent: userAgent,
                    format: format,
                    durationMs: durationMs,
                    eventsCount: eventsCount,
                    batches: []
                };
                current.tracking.replays.unshift(replay);
            }
            replay.visitorId = visitorId || replay.visitorId;
            replay.updatedAt = now;
            replay.page = page || replay.page;
            replay.path = pathValue || replay.path;
            replay.ip = replay.ip || ip;
            replay.userAgent = userAgent || replay.userAgent;
            replay.format = format || replay.format || "custom";
            replay.durationMs = Math.max(durationMs, safeNumber(replay.durationMs));
            replay.eventsCount = Math.min(REPLAY_EVENT_LIMIT, safeNumber(replay.eventsCount) + eventsCount);
            replay.batches = [ ...replay.batches || [], {
                id: createId("batch"),
                createdAt: now,
                events: sanitizedEvents
            } ];
            let flattenedCount = 0;
            replay.batches = (replay.batches || []).reverse().filter(batch => {
                const count = Array.isArray(batch.events) ? batch.events.length : 0;
                if (flattenedCount >= REPLAY_EVENT_LIMIT) return false;
                flattenedCount += count;
                return true;
            }).reverse();
            const session = (current.tracking.sessions || []).find(item => item.id === sessionId);
            if (session) {
                session.visitorId = visitorId || session.visitorId;
                session.userAgent = userAgent || session.userAgent;
                session.ip = session.ip || ip;
                session.lastSeenAt = now;
                session.currentPage = page || session.currentPage;
                session.path = pathValue || session.path;
                session.activeSeconds = Math.max(safeNumber(session.activeSeconds), Math.round(replay.durationMs / 1e3));
                session.eventCount = Math.max(safeNumber(session.eventCount), replay.eventsCount);
            }
            current.tracking.replays = (current.tracking.replays || []).slice(0, REPLAY_RETENTION);
        });
        sendJson(res, 200, {
            ok: true
        });
        return;
    }
    if (pathname === "/api/session/video" && req.method === "POST") {
        const sessionId = sanitizeText(url.searchParams.get("sessionId"));
        if (!sessionId) {
            sendJson(res, 400, {
                error: "Missing session id"
            });
            return;
        }
        const buffer = await parseBinaryBody(req);
        if (!buffer.length) {
            sendJson(res, 400, {
                error: "Missing video payload"
            });
            return;
        }
        const visitorId = sanitizeText(url.searchParams.get("visitorId"));
        const page = sanitizeText(url.searchParams.get("page"), "/");
        const pathValue = sanitizeText(url.searchParams.get("path"), "/");
        if (isAdminTrackingPath(pathValue || page || "/")) {
            sendJson(res, 200, {
                ok: true,
                ignored: true
            });
            return;
        }
        const durationMs = safeNumber(url.searchParams.get("durationMs"));
        const partIndex = safeNumber(url.searchParams.get("part"), 1);
        const mimeType = sanitizeText(req.headers["content-type"], "video/webm");
        const extension = mimeType.includes("mp4") ? ".mp4" : ".webm";
        const now = nowIso();
        const fileName = `${sanitizeFilePart(sessionId, "session")}__part-${String(partIndex).padStart(3, "0")}${extension}`;
        const relativeFile = path.posix.join("data", "replays", fileName);
        const absoluteFile = path.join(REPLAY_VIDEO_DIR, fileName);
        await fsp.writeFile(absoluteFile, buffer);
        await withStore(async current => {
            ensureTrackingStore(current);
            const ip = getTruncatedIp(req);
            const userAgent = sanitizeText(req.headers["user-agent"], "unknown");
            let replay = (current.tracking.replays || []).find(item => item.sessionId === sessionId);
            if (!replay) {
                replay = {
                    id: createId("replay"),
                    sessionId: sessionId,
                    visitorId: visitorId,
                    createdAt: now,
                    updatedAt: now,
                    page: page,
                    path: pathValue,
                    ip: ip,
                    userAgent: userAgent,
                    format: "video",
                    durationMs: durationMs,
                    eventsCount: 0,
                    parts: []
                };
                current.tracking.replays.unshift(replay);
            }
            replay.format = "video";
            replay.visitorId = visitorId || replay.visitorId;
            replay.updatedAt = now;
            replay.page = page || replay.page;
            replay.path = pathValue || replay.path;
            replay.ip = replay.ip || ip;
            replay.userAgent = userAgent || replay.userAgent;
            replay.durationMs = Math.max(durationMs, safeNumber(replay.durationMs));
            replay.parts = (replay.parts || []).filter(part => safeNumber(part.index) !== partIndex);
            replay.parts.push({
                id: createId("clip"),
                index: partIndex,
                createdAt: now,
                durationMs: durationMs,
                mimeType: mimeType,
                bytes: buffer.length,
                file: relativeFile,
                url: `/${relativeFile.replace(/\\/g, "/")}`
            });
            replay.parts.sort((a, b) => safeNumber(a.index) - safeNumber(b.index));
            const session = (current.tracking.sessions || []).find(item => item.id === sessionId);
            if (session) {
                session.visitorId = visitorId || session.visitorId;
                session.userAgent = userAgent || session.userAgent;
                session.ip = session.ip || ip;
                session.lastSeenAt = now;
                session.currentPage = page || session.currentPage;
                session.path = pathValue || session.path;
                session.activeSeconds = Math.max(safeNumber(session.activeSeconds), Math.round(replay.durationMs / 1e3));
            }
            addActivity(current, `Video replay captured for ${page}`, "visitor");
        });
        sendJson(res, 200, {
            ok: true
        });
        return;
    }
    if (pathname === "/api/leads" && req.method === "POST") {
        const body = await parseBody(req);
        const name = sanitizeText(body.name);
        const email = sanitizeText(body.email);
        const phone = sanitizeText(body.phone);
        const services = Array.isArray(body.services) ? body.services.map(item => sanitizeText(item)).filter(Boolean) : sanitizeText(body.services).split(",").map(item => item.trim()).filter(Boolean);
        const message = sanitizeText(body.message);
        const budget = sanitizeText(body.budget, "Not specified");
        if (store.settings.maintenanceMode) {
            sendJson(res, 503, {
                error: "Website is in maintenance mode."
            });
            return;
        }
        if (store.settings.acceptLeads === false) {
            sendJson(res, 403, {
                error: "Lead collection is disabled."
            });
            return;
        }
        if (!name || !email || !phone || !message || !services.length) {
            sendJson(res, 400, {
                error: "Missing required lead fields."
            });
            return;
        }
        let serviceId = "";
        await withStore(async current => {
            const lead = {
                id: createId("lead"),
                serviceId: createServiceId(),
                name: name,
                email: email,
                phone: phone,
                budget: budget,
                services: services,
                message: message,
                status: "new",
                source: sanitizeText(body.source, "website-form"),
                sessionId: sanitizeText(body.sessionId),
                createdAt: nowIso(),
                updatedAt: nowIso()
            };
            serviceId = lead.serviceId;
            current.leads = [ lead, ...current.leads || [] ].slice(0, 500);
            addActivity(current, `New lead received from ${lead.name}`, "lead");
        });
        sendJson(res, 201, {
            ok: true,
            serviceId: serviceId
        });
        return;
    }
    if (pathname === "/api/admin/login" && req.method === "POST") {
        const body = await parseBody(req);
        const username = normalizeUsername(body.username);
        const passwordHash = hashPassword(body.password);
        const user = (store.settings.adminUsers || []).find(item => normalizeUsername(item.username) === username && item.passwordHash === passwordHash && item.status !== "disabled");
        if (!user) {
            sendJson(res, 401, {
                error: "Invalid username or password"
            });
            return;
        }
        const token = crypto.randomBytes(24).toString("hex");
        adminSessions.set(token, {
            username: user.username,
            createdAt: Date.now(),
            lastSeenAt: Date.now()
        });
        res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Set-Cookie": `webx_admin_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1e3)}`
        });
        res.end(JSON.stringify({
            ok: true,
            token: token,
            user: serializeAdminUser(user)
        }));
        return;
    }
    if (pathname === "/api/admin/logout" && req.method === "POST") {
        const auth = getAuthorizedSession(req, store);
        if (auth) adminSessions.delete(auth.token);
        res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Set-Cookie": "webx_admin_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"
        });
        res.end(JSON.stringify({
            ok: true
        }));
        return;
    }
    if (pathname === "/api/admin/stream" && req.method === "GET") {
        if (!getAuthorizedSession(req, store)) {
            sendJson(res, 401, {
                error: "Unauthorized"
            });
            return;
        }
        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive"
        });
        res.write(`data: ${JSON.stringify({
            type: "snapshot",
            payload: getAnalytics(store)
        })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
    }
    if (pathname.startsWith("/api/admin/")) {
        const auth = getAuthorizedSession(req, store);
        if (!auth) {
            sendJson(res, 401, {
                error: "Unauthorized"
            });
            return;
        }
        if (pathname === "/api/admin/bootstrap" && req.method === "GET") {
            sendJson(res, 200, {
                ...getAnalytics(store),
                currentUser: auth.user
            });
            return;
        }
        if (pathname === "/api/admin/media/upload-image" && req.method === "POST") {
            const body = await parseBody(req);
            try {
                const url = await saveAdminImageUpload(body.fileName, body.dataUrl);
                sendJson(res, 200, {
                    ok: true,
                    url: url
                });
            } catch (error) {
                sendJson(res, 400, {
                    error: error.message || "Image upload failed"
                });
            }
            return;
        }
        if (pathname === "/api/admin/sessions" && req.method === "GET") {
            sendJson(res, 200, {
                sessions: (store.tracking.sessions || []).slice().sort((a, b) => new Date(b.lastSeenAt || b.createdAt) - new Date(a.lastSeenAt || a.createdAt)).slice(0, 50)
            });
            return;
        }
        if (pathname.startsWith("/api/admin/sessions/") && pathname.endsWith("/replay") && req.method === "GET") {
            const parts = pathname.split("/");
            const sessionId = decodeURIComponent(parts[parts.length - 2] || "");
            const replay = (store.tracking.replays || []).find(item => item.sessionId === sessionId);
            if (!replay) {
                sendJson(res, 404, {
                    error: "Replay not found"
                });
                return;
            }
            sendJson(res, 200, {
                replay: replay
            });
            return;
        }
        if (pathname.startsWith("/api/admin/sessions/") && req.method === "DELETE") {
            const sessionId = decodeURIComponent(pathname.split("/").pop() || "");
            await withStore(async current => {
                ensureTrackingStore(current);
                current.tracking.sessions = (current.tracking.sessions || []).filter(item => item.id !== sessionId);
                current.tracking.events = (current.tracking.events || []).filter(item => item.sessionId !== sessionId);
                const replayToDelete = (current.tracking.replays || []).find(item => item.sessionId === sessionId);
                await removeReplayFiles(replayToDelete);
                current.tracking.replays = (current.tracking.replays || []).filter(item => item.sessionId !== sessionId);
                addActivity(current, `Replay session ${sessionId} deleted`, "visitor");
            });
            sendJson(res, 200, {
                ok: true
            });
            return;
        }
        if (pathname === "/api/admin/settings" && req.method === "PUT") {
            const body = await parseBody(req);
            await withStore(async current => {
                current.settings.siteName = sanitizeText(body.siteName, current.settings.siteName);
                current.settings.contactEmail = sanitizeText(body.contactEmail, current.settings.contactEmail);
                current.settings.contactPhone = sanitizeText(body.contactPhone, current.settings.contactPhone);
                current.settings.contactWhatsapp = sanitizeText(body.contactWhatsapp, current.settings.contactWhatsapp);
                current.settings.headOffice = sanitizeText(body.headOffice, current.settings.headOffice);
                current.settings.branchOffice = sanitizeText(body.branchOffice, current.settings.branchOffice);
                current.settings.maintenanceMode = !!body.maintenanceMode;
                current.settings.acceptLeads = !!body.acceptLeads;
                current.settings.clarityEnabled = !!body.clarityEnabled;
                current.settings.clarityProjectId = sanitizeText(body.clarityProjectId, current.settings.clarityProjectId);
                current.settings.clarityDashboardUrl = sanitizeText(body.clarityDashboardUrl, current.settings.clarityDashboardUrl || "https://clarity.microsoft.com/");
                current.settings.clarityProjectLabel = sanitizeText(body.clarityProjectLabel, current.settings.clarityProjectLabel || "Webx Website");
                addActivity(current, "Settings updated from dashboard", "settings");
            });
            sendJson(res, 200, {
                ok: true
            });
            return;
        }
        if (pathname === "/api/admin/blogs" && req.method === "GET") {
            const staticBlogs = await collectPublishedStaticBlogs();
            const blogs = staticBlogs.map((item, index) => normalizeBlogPost(item, index));
            sendJson(res, 200, {
                blogs: blogs
            });
            return;
        }
        if (pathname.startsWith("/api/admin/blogs/") && req.method === "PUT") {
            const id = pathname.split("/").pop();
            const body = await parseBody(req);
            let updatedPost = null;
            try {
                await withStore(async current => {
                    const staticBlogs = await collectPublishedStaticBlogs();
                    const existingPost = staticBlogs.find(item => item.id === id);
                    if (!existingPost) throw new Error("Blog not found");
                    const normalized = normalizeBlogPost(body, 0);
                    normalized.id = existingPost.id;
                    if (staticBlogs.some(item => item.id !== id && item.url === normalized.url)) {
                        throw new Error("A blog with this slug already exists");
                    }
                    syncBlogPostToHome(current, normalized);
                    await writeBlogFiles(current, normalized);
                    await syncStoreBlogsWithFileSystem(current);
                    addActivity(current, `Blog post updated: ${normalized.title}`, "blog");
                    updatedPost = normalized;
                });
                sendJson(res, 200, {
                    ok: true,
                    post: updatedPost
                });
            } catch (error) {
                sendJson(res, 400, {
                    error: error.message || "Blog update failed"
                });
            }
            return;
        }
        if (pathname === "/api/admin/blogs" && req.method === "POST") {
            const body = await parseBody(req);
            let savedPost = null;
            try {
                await withStore(async current => {
                    const staticBlogs = await collectPublishedStaticBlogs();
                    const post = normalizeBlogPost(body, staticBlogs.length);
                    if (!post.title) throw new Error("Blog title is required");
                    if (!post.intro && !post.sections.length) throw new Error("Add intro or at least one content section");
                    const existing = staticBlogs.find(item => item.url === post.url || item.slug === post.slug);
                    if (existing) throw new Error("A blog with this slug already exists");
                    if (fs.existsSync(resolveProjectFilePath(post.url))) throw new Error("A blog file with this slug already exists");
                    if (post.status === "published") syncBlogPostToHome(current, post);
                    await writeBlogFiles(current, post);
                    await syncStoreBlogsWithFileSystem(current);
                    addActivity(current, `Blog post created: ${post.title}`, "blog");
                    savedPost = post;
                });
                sendJson(res, 201, {
                    ok: true,
                    post: savedPost
                });
            } catch (error) {
                sendJson(res, 400, {
                    error: error.message || "Blog creation failed"
                });
            }
            return;
        }
        if (pathname.startsWith("/api/admin/blogs/") && req.method === "DELETE") {
            const id = pathname.split("/").pop();
            try {
                await withStore(async current => {
                    const staticBlogs = await collectPublishedStaticBlogs();
                    const post = staticBlogs.find(item => item.id === id);
                    if (!post) throw new Error("Blog not found");
                    const homeBlogSection = (current.pages?.home?.sections || []).find(s => s.type === "blogs");
                    if (homeBlogSection && Array.isArray(homeBlogSection.items)) {
                        homeBlogSection.items = homeBlogSection.items.filter(item => item.id !== id && item.url !== post.url);
                    }
                    const blogPageKey = getGenericPageKey(normalizeUrlPath(post.url));
                    if (blogPageKey && current.pages && current.pages[blogPageKey]) {
                        delete current.pages[blogPageKey];
                    }
                    try {
                        const blogFilePath = resolveProjectFilePath(post.url);
                        await fsp.unlink(blogFilePath);
                    } catch (e) {}
                    await syncStoreBlogsWithFileSystem(current);
                    await rebuildBlogIndexFiles(current);
                    addActivity(current, `Blog post deleted: ${post.title}`, "blog");
                });
                sendJson(res, 200, {
                    ok: true
                });
            } catch (error) {
                sendJson(res, 400, {
                    error: error.message || "Blog delete failed"
                });
            }
            return;
        }
        if (pathname.startsWith("/api/admin/pages/") && req.method === "PUT") {
            const slug = pathname.split("/").pop();
            const body = await parseBody(req);
            await withStore(async current => {
                if (!current.pages[slug]) current.pages[slug] = {};
                if (slug === "home") pushHomeUndoSnapshot(current.pages.home);
                current.pages[slug].title = sanitizeText(body.title, current.pages[slug].title);
                current.pages[slug].meta = sanitizeText(body.meta, current.pages[slug].meta);
                current.pages[slug].heroTitle = sanitizeText(body.heroTitle, current.pages[slug].heroTitle);
                current.pages[slug].heroSubtitle = sanitizeText(body.heroSubtitle, current.pages[slug].heroSubtitle);
                if (slug === "home") {
                    current.pages[slug].ctaTitle = sanitizeText(body.ctaTitle, current.pages[slug].ctaTitle);
                    current.pages[slug].ctaSubtitle = sanitizeText(body.ctaSubtitle, current.pages[slug].ctaSubtitle);
                    if (Array.isArray(body.sections)) {
                        current.pages[slug].sections = body.sections.map(section => normalizeHomeSection(section));
                    }
                } else if (slug === "work") {
                    ensureWorkPageStructure(current);
                    current.pages.work.heroTitle = sanitizeText(body.heroTitle, current.pages.work.heroTitle);
                    current.pages.work.heroDescription = sanitizeText(body.heroDescription, current.pages.work.heroDescription);
                    if (Array.isArray(body.projects)) {
                        current.pages.work.projects = body.projects.map((project, index) => normalizeWorkProject(project, index));
                    }
                    await writeWorkProjectFiles(current);
                } else {
                    ensureGenericPagesStructure(current);
                    const existingPage = current.pages[slug];
                    if (!existingPage || existingPage.editorType !== "generic") {
                        throw new Error("Unsupported page editor");
                    }
                    existingPage.title = sanitizeText(body.title, existingPage.title);
                    existingPage.meta = sanitizeText(body.meta, existingPage.meta);
                    if (Array.isArray(body.sections)) {
                        existingPage.sections = body.sections.map((section, index) => normalizeGenericSection(section, index));
                        existingPage.summary = getGenericPageSummary(existingPage.path, existingPage.sections);
                    }
                    existingPage.updatedAt = nowIso();
                    await writeGenericPageFile(existingPage);
                }
                addActivity(current, `${slug} page content updated`, "page");
            });
            sendJson(res, 200, {
                ok: true
            });
            return;
        }
        if (pathname === "/api/admin/pages/home/undo" && req.method === "POST") {
            await withStore(async current => {
                ensureHomePageStructure(current);
                const home = current.pages.home;
                const snapshot = (home.undoStack || []).shift();
                if (!snapshot) throw new Error("No undo snapshot available");
                home.title = sanitizeText(snapshot.title, home.title);
                home.meta = sanitizeText(snapshot.meta, home.meta);
                home.heroTitle = sanitizeText(snapshot.heroTitle, home.heroTitle);
                home.heroSubtitle = sanitizeText(snapshot.heroSubtitle, home.heroSubtitle);
                home.ctaTitle = sanitizeText(snapshot.ctaTitle, home.ctaTitle);
                home.ctaSubtitle = sanitizeText(snapshot.ctaSubtitle, home.ctaSubtitle);
                home.sections = (snapshot.sections || []).map(section => normalizeHomeSection(section));
                addActivity(current, "Home page changes undone from dashboard", "page");
            }).catch(error => {
                sendJson(res, 400, {
                    error: error.message || "Undo failed"
                });
            });
            if (!res.writableEnded) sendJson(res, 200, {
                ok: true
            });
            return;
        }
        if (pathname === "/api/admin/services" && req.method === "POST") {
            const body = await parseBody(req);
            await withStore(async current => {
                current.services.unshift({
                    id: createId("svc"),
                    name: sanitizeText(body.name, "New Service"),
                    shortDescription: sanitizeText(body.shortDescription, ""),
                    details: sanitizeText(body.details, ""),
                    icon: sanitizeText(body.icon, "/assets/images/icons/webx-icon.svg"),
                    status: sanitizeText(body.status, "active")
                });
                addActivity(current, "Service added from dashboard", "service");
            });
            sendJson(res, 201, {
                ok: true
            });
            return;
        }
        if (pathname.startsWith("/api/admin/services/") && req.method === "PUT") {
            const serviceId = pathname.split("/").pop();
            const body = await parseBody(req);
            await withStore(async current => {
                const service = (current.services || []).find(item => item.id === serviceId);
                if (!service) return;
                service.name = sanitizeText(body.name, service.name);
                service.shortDescription = sanitizeText(body.shortDescription, service.shortDescription);
                service.details = sanitizeText(body.details, service.details);
                service.icon = sanitizeText(body.icon, service.icon);
                service.status = sanitizeText(body.status, service.status);
                addActivity(current, `${service.name} service updated`, "service");
            });
            sendJson(res, 200, {
                ok: true
            });
            return;
        }
        if (pathname.startsWith("/api/admin/services/") && req.method === "DELETE") {
            const serviceId = pathname.split("/").pop();
            await withStore(async current => {
                current.services = (current.services || []).filter(item => item.id !== serviceId);
                addActivity(current, "Service deleted from dashboard", "service");
            });
            sendJson(res, 200, {
                ok: true
            });
            return;
        }
        if (pathname.startsWith("/api/admin/leads/") && req.method === "PATCH") {
            const leadId = pathname.split("/").pop();
            const body = await parseBody(req);
            await withStore(async current => {
                const lead = (current.leads || []).find(item => item.id === leadId);
                if (!lead) return;
                lead.status = sanitizeText(body.status, lead.status);
                lead.updatedAt = nowIso();
                addActivity(current, `Lead ${lead.name} marked as ${lead.status}`, "lead");
            });
            sendJson(res, 200, {
                ok: true
            });
            return;
        }
        if (pathname.startsWith("/api/admin/leads/") && req.method === "DELETE") {
            const leadId = pathname.split("/").pop();
            await withStore(async current => {
                current.leads = (current.leads || []).filter(item => item.id !== leadId);
                addActivity(current, "Lead deleted from dashboard", "lead");
            });
            sendJson(res, 200, {
                ok: true
            });
            return;
        }
    }
    sendJson(res, 404, {
        error: "API route not found"
    });
}

function createServer() {
    return http.createServer(async (req, res) => {
        try {
            const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
            const appPath = stripBasePath(url.pathname);
            if (BASE_PATH && appPath === null) {
                sendJson(res, 404, {
                    error: "Not found"
                });
                return;
            }
            url.pathname = appPath || url.pathname;
            if (url.pathname.startsWith("/api/")) {
                await handleApi(req, res, url);
                return;
            }
            serveFile(url.pathname, res, req);
        } catch (error) {
            console.error("Internal server error:", error.message, error.stack);
            sendJson(res, 500, {
                error: "Internal server error"
            });
        }
    });
}

function listenOn(port, maxRetries = 10) {
    const server = createServer();
    server.on("error", error => {
        if (error.code === "EADDRINUSE") {
            if (port >= 3e3 + maxRetries) {
                console.error(`Port ${port} is in use and maximum retry limit reached.`);
                process.exit(1);
                return;
            }
            console.warn(`Port ${port} is already in use. Trying port ${port + 1}...`);
            listenOn(port + 1, maxRetries);
            return;
        }
        console.error("Server error:", error);
        process.exit(1);
    });
    server.listen(port, () => {
        console.log(`Webx server running on http://localhost:${port}`);
    });
}

async function startServer() {
    initializeBlogViews();
    try {
        const store = readStore();
        await syncStoreBlogsWithFileSystem(store);
        writeStore(store);
        await rebuildBlogIndexFiles(store);
    } catch (error) {
        console.error("Blog initialization failed on startup:", error);
    }
    listenOn(PORT);
}

startServer().catch(error => {
    console.error("Server startup failed:", error);
    process.exitCode = 1;
});
