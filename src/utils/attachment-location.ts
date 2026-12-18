// 自定义附件定位(custom-attachment-location 的核心能力并入):
// - 兼容旧版 assetsDirPath(本插件上传资源时使用的 data 下相对目录)
// - 路径模板 {{noteFileName}} / {{date:YYYY-MM}} / {{attachmentFileName}} 等变量
// - 按笔记文件夹匹配的文件夹规则(最长前缀优先)
// - 收集附件模板、整理时文件命名模板、相同内容附件合并
// 只作用在本插件发起的上传与「整理 Markdown 附件」操作;不改变思源原生粘贴/拖入行为。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "attachment-location.json";

export interface AttachmentFolderRule {
    /** 笔记所在文件夹(data 下相对路径,或外部笔记的绝对路径);在该文件夹及其子文件夹生效 */
    folderPath: string;
    /** 该文件夹使用的路径模板,语法同全局模板 */
    template: string;
}

export interface AttachmentLocationSettings {
    version: 2;
    /** 兼容旧版:模板为空时的基础保存目录;空值表示 assets/ */
    assetsDirPath: string;
    /** 全局路径模板;相对路径以 ./ 开头时相对于笔记所在目录,否则相对于 data 根 */
    template: string;
    /** 「收集附件」专用模板;留空沿用全局模板 */
    collectedTemplate: string;
    /** 整理附件时重命名模板;留空保持原名 */
    collectedNameTemplate: string;
    /** 目标位置已有字节完全相同的附件时合并而不是加序号 */
    deduplicateIdentical: boolean;
    /** 模板变量中特殊字符的替换文本(默认 -) */
    specialCharsReplacement: string;
    folderRules: AttachmentFolderRule[];
    /** sequenceNumber 变量计数(持久化) */
    sequence: number;
}

export interface AttachmentTemplateContext {
    /** 笔记路径(优先 data 下相对路径,如 notes/demo.md;未知时可为空) */
    notePath?: string;
    noteFileName?: string;
    noteFolderPath?: string;
    noteFolderName?: string;
    heading?: string;
    frontmatter?: Record<string, unknown>;
    /** 当前附件文件名(含扩展名) */
    fileName?: string;
    /** 当前附件在笔记里的原始链接路径(用于查原始文件名) */
    attachmentPath?: string;
    originalFileName?: string;
    attachmentSize?: number;
    attachmentCreated?: number;
    attachmentModified?: number;
    noteCreated?: number;
    noteModified?: number;
    now?: number;
    prompt?: string;
    /** 已生成的默认文件名(用于 generatedAttachmentFileName 变量) */
    generatedName?: string;
    /** 显式指定 sequenceNumber(预览时避免消耗计数);不传则自动递增 */
    sequenceNumber?: number;
}

export interface ResolvedAttachmentFolder {
    /** 最终使用的模板(未配置模板时为空串) */
    template: string;
    /** 渲染后的文件夹路径(相对于笔记目录或 data 根,无首尾斜杠) */
    folder: string;
    /** true: folder 相对于笔记所在目录; false: 相对于 data 根 */
    relativeToNote: boolean;
    /** 用于 /api/asset/upload 的 assetsDirPath(含首尾斜杠;旧版默认目录为空串) */
    assetsDirPath: string;
    /** data 下相对目录(用于展示/统计) */
    dataFolder: string;
    /** 命中的文件夹规则 */
    matchedRule?: AttachmentFolderRule;
    /** 是否回退到旧版 assetsDirPath */
    legacyBase: boolean;
}

export const DEFAULT_ATTACHMENT_LOCATION: AttachmentLocationSettings = {
    version: 2,
    assetsDirPath: "",
    template: "",
    collectedTemplate: "",
    collectedNameTemplate: "",
    deduplicateIdentical: false,
    specialCharsReplacement: "-",
    folderRules: [],
    sequence: 0,
};

let locationSettings: AttachmentLocationSettings = cloneSettings(DEFAULT_ATTACHMENT_LOCATION);
let sequenceCounter = 0;

function cloneSettings(s: AttachmentLocationSettings): AttachmentLocationSettings {
    return {
        ...s,
        folderRules: (s.folderRules || []).map(r => ({folderPath: r.folderPath, template: r.template})),
    };
}

export function getAttachmentLocationSettings(): AttachmentLocationSettings {
    return cloneSettings(locationSettings);
}

/** 旧接口:显式配置的基础附件目录(data 下相对目录,带首尾斜杠;默认空串) */
export function getAttachmentAssetsDirPath(): string {
    return locationSettings.assetsDirPath;
}

export function normalizeFolderRulePath(raw: string): string {
    const s = String(raw || "").trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
    return s === "." ? "" : s;
}

export function normalizeAttachmentDir(raw: string): {path: string; error?: string} {
    const value = String(raw || "").trim();
    if (!value) return {path: ""};
    let s = value.replace(/\\/g, "/");
    if (/^[A-Za-z]:/.test(s) || s.startsWith("//")) {
        return {path: "", error: "请填写 data 下的相对目录，不要使用盘符或网络路径"};
    }
    s = s.replace(/^\/+|\/+$/g, "");
    const parts = s.split("/").filter(Boolean);
    if (!parts.length) return {path: ""};
    for (const part of parts) {
        if (part === "." || part === "..") {
            return {path: "", error: "目录不能包含 . 或 .."};
        }
        if (/[<>:"|?*\x00-\x1f]/.test(part)) {
            return {path: "", error: `目录名包含非法字符: ${part}`};
        }
    }
    return {path: "/" + parts.join("/") + "/"};
}

export function normalizeAttachmentTemplate(raw: string): {template: string; error?: string} {
    let s = String(raw || "").trim().replace(/\\/g, "/");
    if (!s) return {template: ""};
    if (/^[A-Za-z]:/.test(s) || s.startsWith("//")) {
        return {template: "", error: "路径模板不能使用盘符或网络路径"};
    }
    s = s.replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
    if (!s) return {template: ""};
    for (const seg of s.split("/")) {
        if (seg === "..") return {template: "", error: "路径模板不能包含 .."};
    }
    // token 之外的控制字符直接拒绝
    if (/[\x00-\x1f]/.test(s)) return {template: "", error: "路径模板包含控制字符"};
    return {template: s};
}

export function normalizeAttachmentLocationSettings(raw: any): AttachmentLocationSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const legacyDir = normalizeAttachmentDir(String(src.assetsDirPath || "")).path;
    const rules: AttachmentFolderRule[] = [];
    if (Array.isArray(src.folderRules)) {
        for (const item of src.folderRules) {
            if (!item || typeof item !== "object") continue;
            const folderPath = normalizeFolderRulePath(String((item as any).folderPath || ""));
            const tpl = normalizeAttachmentTemplate(String((item as any).template || ""));
            if (!folderPath || tpl.error || !tpl.template) continue;
            // 同文件夹保留第一条
            if (rules.some(r => r.folderPath.toLowerCase() === folderPath.toLowerCase())) continue;
            rules.push({folderPath, template: tpl.template});
        }
    }
    const tpl = normalizeAttachmentTemplate(String(src.template || ""));
    const collected = normalizeAttachmentTemplate(String(src.collectedTemplate || ""));
    const name = normalizeAttachmentTemplate(String(src.collectedNameTemplate || ""));
    // 命名模板只允许单行且不应包含 ..; normalizeAttachmentTemplate 已处理
    const seq = Number(src.sequence);
    return {
        version: 2,
        assetsDirPath: legacyDir,
        template: tpl.error ? "" : tpl.template,
        collectedTemplate: collected.error ? "" : collected.template,
        collectedNameTemplate: name.error ? "" : name.template,
        deduplicateIdentical: !!src.deduplicateIdentical,
        specialCharsReplacement: (String(src.specialCharsReplacement || "-").slice(0, 12) || "-").replace(/[\\/:*?"<>|]/g, "-"),
        folderRules: rules,
        sequence: Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 0,
    };
}

export async function initAttachmentLocation(plugin: Plugin): Promise<void> {
    locationSettings = cloneSettings(DEFAULT_ATTACHMENT_LOCATION);
    sequenceCounter = 0;
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        locationSettings = normalizeAttachmentLocationSettings(src);
        sequenceCounter = locationSettings.sequence;
    } catch {
        locationSettings = cloneSettings(DEFAULT_ATTACHMENT_LOCATION);
    }
}

/** 保存完整附件定位配置;模板非法时抛错(不写盘) */
export async function saveAttachmentLocationSettings(
    plugin: Plugin,
    patch: Partial<AttachmentLocationSettings>,
): Promise<AttachmentLocationSettings> {
    const merged = {...getAttachmentLocationSettings(), ...patch};
    const tpl = normalizeAttachmentTemplate(String(merged.template || ""));
    if (tpl.error) throw new Error(tpl.error);
    const col = normalizeAttachmentTemplate(String(merged.collectedTemplate || ""));
    if (col.error) throw new Error(col.error);
    const name = normalizeAttachmentTemplate(String(merged.collectedNameTemplate || ""));
    if (name.error) throw new Error(name.error);
    const dir = normalizeAttachmentDir(String(merged.assetsDirPath || ""));
    if (dir.error) throw new Error(dir.error);
    const next = normalizeAttachmentLocationSettings({
        ...merged,
        assetsDirPath: dir.path,
        template: tpl.template,
        collectedTemplate: col.template,
        collectedNameTemplate: name.template,
        sequence: Math.max(sequenceCounter, Number(merged.sequence) || 0),
    });
    await plugin.saveData(STORAGE_KEY, next);
    locationSettings = cloneSettings(next);
    sequenceCounter = next.sequence;
    return cloneSettings(next);
}

/** 旧接口:只修改基础附件保存目录(保留路径模板等其它配置) */
export async function setAttachmentDir(plugin: Plugin, raw: string): Promise<string> {
    const normalized = normalizeAttachmentDir(raw);
    if (normalized.error) throw new Error(normalized.error);
    await saveAttachmentLocationSettings(plugin, {assetsDirPath: normalized.path});
    return normalized.path;
}

function pad(n: number, width = 2): string {
    return String(Math.max(0, Math.floor(n))).padStart(width, "0");
}

/** 格式化日期(支持 YYYY/YY/MM/M/DD/D/HH/H/mm/m/ss/s/SSS) */
export function formatAttachmentDate(date: Date, pattern = "YYYY-MM-DD"): string {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    return String(pattern || "YYYY-MM-DD").replace(/YYYY|YY|SSS|MM|M|DD|D|HH|H|mm|m|ss|s/g, token => {
        switch (token) {
            case "YYYY": return String(d.getFullYear());
            case "YY": return String(d.getFullYear()).slice(-2);
            case "MM": return pad(d.getMonth() + 1);
            case "M": return String(d.getMonth() + 1);
            case "DD": return pad(d.getDate());
            case "D": return String(d.getDate());
            case "HH": return pad(d.getHours());
            case "H": return String(d.getHours());
            case "mm": return pad(d.getMinutes());
            case "m": return String(d.getMinutes());
            case "ss": return pad(d.getSeconds());
            case "s": return String(d.getSeconds());
            case "SSS": return pad(d.getMilliseconds(), 3);
            default: return token;
        }
    });
}

function toDate(value?: number): Date | null {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
    // 兼容秒级时间戳
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
}

function splitName(name: string): {base: string; ext: string} {
    const b = String(name || "").replace(/\\/g, "/");
    const leaf = b.slice(b.lastIndexOf("/") + 1);
    const idx = leaf.lastIndexOf(".");
    if (idx <= 0) return {base: leaf, ext: ""};
    return {base: leaf.slice(0, idx), ext: leaf.slice(idx)};
}

function posixLeaf(path: string): string {
    const clean = String(path || "").replace(/\\/g, "/").replace(/\/+$/, "");
    return clean.slice(clean.lastIndexOf("/") + 1);
}

function posixDir(path: string): string {
    const clean = String(path || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const idx = clean.lastIndexOf("/");
    if (idx < 0) return "";
    if (idx === 0) return "/";
    return clean.slice(0, idx);
}

function joinPosix(...parts: string[]): string {
    const out: string[] = [];
    for (const part of parts) {
        for (const seg of String(part || "").replace(/\\/g, "/").split("/")) {
            if (!seg || seg === ".") continue;
            if (seg === "..") {
                if (out.length) out.pop();
                continue;
            }
            out.push(seg);
        }
    }
    return out.join("/");
}

function sanitizeTokenValue(value: unknown, replacement = "-"): string {
    const rep = replacement || "-";
    let s = value === undefined || value === null ? "" : String(value);
    s = s.replace(/[#^\[\]|*\\<>:?/\x00-\x1f]/g, rep);
    s = s.replace(/[. ]+$/g, "");
    return s.trim();
}

function stringifyFrontmatter(value: unknown): string {
    if (value === undefined || value === null) return "";
    if (Array.isArray(value)) return value.map(v => stringifyFrontmatter(v)).filter(Boolean).join(",");
    if (typeof value === "object") {
        try {
            return JSON.stringify(value);
        } catch {
            return "";
        }
    }
    return String(value);
}

function makeUuid(): string {
    try {
        const c = (globalThis as any).crypto;
        if (c && typeof c.randomUUID === "function") return c.randomUUID();
    } catch {
        // ignore
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, ch => {
        const r = Math.floor(Math.random() * 16);
        const v = ch === "x" ? r : (r & 0x3) | 0x8;
        return v.toString(16);
    });
}

function nextSequence(): number {
    sequenceCounter = Math.max(sequenceCounter, locationSettings.sequence) + 1;
    return sequenceCounter;
}

function normalizeNoteCtx(ctx: AttachmentTemplateContext): {
    notePath: string;
    noteFileName: string;
    noteFolderPath: string;
    noteFolderName: string;
    fileName: string;
    ext: string;
    base: string;
    generatedName: string;
} {
    let notePath = String(ctx.notePath || "").replace(/\\/g, "/").trim();
    notePath = notePath.replace(/^\/data\//, "").replace(/^\/+/, "");
    const noteLeaf = posixLeaf(notePath);
    const noteBase = splitName(noteLeaf).base;
    const noteDir = posixDir(notePath);
    const noteFileName = ctx.noteFileName !== undefined ? String(ctx.noteFileName) : (noteBase || "attachments");
    const noteFolderPath = ctx.noteFolderPath !== undefined ? String(ctx.noteFolderPath).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : noteDir;
    const noteFolderName = ctx.noteFolderName !== undefined ? String(ctx.noteFolderName) : posixLeaf(noteFolderPath);
    const fileName = String(ctx.fileName || "").replace(/\\/g, "/").split("/").pop() || "";
    const split = splitName(fileName);
    const ext = split.ext;
    const base = split.base || fileName;
    const generatedName = ctx.generatedName || (base ? `${base}` : `file-${formatAttachmentDate(new Date(ctx.now || Date.now()), "YYYYMMDDHHmmssSSS")}`);
    return {notePath, noteFileName, noteFolderPath, noteFolderName, fileName, ext, base, generatedName};
}

/** 渲染路径模板中的 {{token}} / {{token:format}} 变量 */
export function renderAttachmentTemplate(template: string, ctx: AttachmentTemplateContext = {}): string {
    const tpl = String(template || "");
    if (!tpl) return "";
    const n = normalizeNoteCtx(ctx);
    const now = toDate(ctx.now) || new Date();
    const replacement = locationSettings.specialCharsReplacement || "-";
    const generated = ctx.generatedName || n.generatedName;
    const valueFor = (rawName: string, format: string | undefined, original: string): string => {
        const name = rawName.trim().toLowerCase();
        const fmt = format === undefined ? undefined : format.trim();
        switch (name) {
            case "notefilename": return sanitizeTokenValue(n.noteFileName, replacement);
            case "notefoldername": return sanitizeTokenValue(n.noteFolderName, replacement);
            case "notefilepath": return sanitizeTokenValue(n.notePath, replacement);
            case "notefolderpath": return sanitizeTokenValue(n.noteFolderPath, replacement);
            case "notefilecreationdate": {
                const d = toDate(ctx.noteCreated);
                return d ? formatAttachmentDate(d, fmt || "YYYY-MM-DD") : "";
            }
            case "notefilemodificationdate": {
                const d = toDate(ctx.noteModified);
                return d ? formatAttachmentDate(d, fmt || "YYYY-MM-DD") : "";
            }
            case "attachmentfilename": return sanitizeTokenValue(n.base, replacement);
            case "attachmentfileextension": return n.ext;
            case "attachmentfilesize": return ctx.attachmentSize !== undefined ? String(ctx.attachmentSize) : "";
            case "attachmentfilecreationdate": {
                const d = toDate(ctx.attachmentCreated);
                return d ? formatAttachmentDate(d, fmt || "YYYY-MM-DD") : "";
            }
            case "attachmentfilemodificationdate": {
                const d = toDate(ctx.attachmentModified);
                return d ? formatAttachmentDate(d, fmt || "YYYY-MM-DD") : "";
            }
            case "originalattachmentfilename": {
                const orig = ctx.originalFileName || (ctx.fileName || "");
                return sanitizeTokenValue(splitName(orig).base || orig, replacement);
            }
            case "originalattachmentfileextension": {
                const orig = ctx.originalFileName || (ctx.fileName || "");
                return splitName(orig).ext;
            }
            case "generatedattachmentfilename": return sanitizeTokenValue(generated, replacement);
            case "date": return formatAttachmentDate(now, fmt || "YYYY-MM-DD");
            case "time": return formatAttachmentDate(now, fmt || "HH:mm:ss");
            case "datetime": return formatAttachmentDate(now, fmt || "YYYY-MM-DD HH:mm:ss");
            case "random": return Math.random().toString(36).slice(2, 8);
            case "uuid": return makeUuid();
            case "sequencenumber": return String(ctx.sequenceNumber !== undefined ? ctx.sequenceNumber : nextSequence()).padStart(4, "0");
            case "heading": return sanitizeTokenValue(ctx.heading || "", replacement);
            case "prompt": return sanitizeTokenValue(ctx.prompt || "", replacement);
            default:
                return original;
        }
    };
    // {{frontmatter:key}} 的 key 在冒号后
    return tpl.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, inner: string) => {
        const text = String(inner || "");
        const colon = text.indexOf(":");
        const name = colon >= 0 ? text.slice(0, colon) : text;
        const format = colon >= 0 ? text.slice(colon + 1) : undefined;
        const lname = name.trim().toLowerCase();
        if (lname === "frontmatter") {
            if (format !== undefined && ctx.frontmatter && Object.prototype.hasOwnProperty.call(ctx.frontmatter, format.trim())) {
                return sanitizeTokenValue(stringifyFrontmatter((ctx.frontmatter as any)[format.trim()]), replacement);
            }
            if (ctx.frontmatter && typeof ctx.frontmatter === "object") {
                return sanitizeTokenValue(stringifyFrontmatter(ctx.frontmatter), replacement);
            }
            return "";
        }
        return valueFor(name, format, whole);
    });
}

/** 按笔记文件夹路径查找最长匹配的文件夹规则(支持外部绝对路径的目录段边界匹配) */
export function findAttachmentFolderRule(
    rules: readonly AttachmentFolderRule[],
    noteFolderPath: string,
): AttachmentFolderRule | undefined {
    const norm = normalizeFolderRulePath(noteFolderPath);
    const lower = norm.toLowerCase();
    let best: AttachmentFolderRule | undefined;
    let bestLen = -1;
    for (const rule of rules || []) {
        const folder = normalizeFolderRulePath(rule?.folderPath || "").toLowerCase();
        if (!folder || !String(rule?.template || "").trim()) continue;
        const exactOrPrefix = lower === folder || lower.startsWith(folder + "/");
        // 外部绝对路径(如 e/home/work/notes/sub):按目录段边界匹配,避免误匹配 xxxnotes
        const segmentMatch = lower.includes("/") && (`/${lower}/`.includes(`/${folder}/`) || lower.endsWith(`/${folder}`));
        if (!exactOrPrefix && !segmentMatch) continue;
        if (folder.length > bestLen) {
            best = rule;
            bestLen = folder.length;
        }
    }
    return best;
}

function normalizeFolderOutput(raw: string): string {
    const segs: string[] = [];
    for (const seg of String(raw || "").replace(/\\/g, "/").split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") { segs.pop(); continue; }
        const clean = seg.replace(/[<>:"|?*\x00-\x1f]/g, "-").trim();
        if (clean) segs.push(clean);
    }
    return segs.join("/");
}

/**
 * 计算附件目标目录。
 * opts.collected=true 时优先读取 collectedTemplate(仅当没有命中文件夹规则时)。
 */
export function resolveAttachmentFolder(
    ctx: AttachmentTemplateContext = {},
    opts: {collected?: boolean; settings?: AttachmentLocationSettings} = {},
): ResolvedAttachmentFolder {
    const settings = opts.settings || locationSettings;
    const n = normalizeNoteCtx(ctx);
    const matched = findAttachmentFolderRule(settings.folderRules || [], ctx.noteFolderPath !== undefined ? ctx.noteFolderPath : n.noteFolderPath);
    let template = "";
    if (matched) template = matched.template;
    else if (opts.collected && settings.collectedTemplate) template = settings.collectedTemplate;
    else if (settings.template) template = settings.template;

    if (template) {
        const rawRendered = renderAttachmentTemplate(template, ctx).trim().replace(/\\/g, "/");
        const relativeToNote = rawRendered.startsWith("./");
        let body = rawRendered;
        if (relativeToNote) body = rawRendered.slice(2);
        else if (body.startsWith("/")) body = body.replace(/^\/+/, "");
        // 模板里 token 已被 sanitize;这里再清理路径段并去掉 ..,保证不逃出根目录
        body = normalizeFolderOutput(body);
        if (!body) body = "assets";
        const dataFolder = relativeToNote ? joinPosix(n.noteFolderPath, body) : body;
        const assetsDirPath = "/" + (relativeToNote ? dataFolder : body).replace(/^\/+|\/+$/g, "") + "/";
        return {
            template,
            folder: body,
            relativeToNote,
            assetsDirPath,
            dataFolder: relativeToNote ? dataFolder : body,
            matchedRule: matched,
            legacyBase: false,
        };
    }
    // 旧版:基础保存目录(空表示思源默认 assets/)
    const legacy = String(settings.assetsDirPath || "");
    const folder = normalizeFolderOutput(legacy) || "assets";
    return {
        template: "",
        folder,
        relativeToNote: false,
        assetsDirPath: legacy ? "/" + folder + "/" : "",
        dataFolder: folder,
        matchedRule: undefined,
        legacyBase: true,
    };
}

/** 上传资源时确定目录(模板/文件夹规则未配置时沿用旧版 assetsDirPath) */
export function getAttachmentUploadDir(fileName: string, notePath = "", ctx: Partial<AttachmentTemplateContext> = {}): string {
    const s = getAttachmentLocationSettings();
    const hasRules = s.folderRules.length > 0 || !!s.template;
    if (!hasRules) return s.assetsDirPath;
    const resolved = resolveAttachmentFolder({notePath: notePath || "attachments.md", fileName, ...ctx}, {settings: s});
    return resolved.assetsDirPath;
}

/** 供界面展示的简短说明 */
export function describeAttachmentLocation(): string {
    const s = getAttachmentLocationSettings();
    if (s.template) return `模板：${s.template}${s.folderRules.length ? ` · ${s.folderRules.length} 条文件夹规则` : ""}`;
    if (s.folderRules.length) return `${s.folderRules.length} 条文件夹规则 + 基础目录 /data/${s.assetsDirPath ? s.assetsDirPath.replace(/^\/+|\/+$/g, "") : "assets"}`;
    return "/data/" + (s.assetsDirPath ? s.assetsDirPath.replace(/^\/+|\/+$/g, "") : "assets");
}