// OnlyOffice 接入配置。
//
// 存放在插件数据目录独立的 onlyoffice.json 里，不塞进 EditorConfig：
// - 只有 Office 页签用得到，避免每次保存普通设置都重建整份 config；
// - 服务器地址/JWT 属于连接凭据，和界面设置分开更好排查。
//
// 本模块只做“配置与路径规则”，不碰 DOM、不启动服务器。

import type {Plugin} from "siyuan";
import {basename} from "../../utils/path";

/** .docx 的默认打开方式：OnlyOffice（未启用时回退插件编辑器）或 docx-preview 只读排版预览 */
export type DocxOpenMode = "onlyoffice" | "docx-preview";

export interface OnlyOfficeSettings {
    /** 总开关；关闭时仍走插件自带的 docx/pptx/xlsx/pdf 预览引擎 */
    enabled: boolean;
    /** .docx 双击时的默认打开方式；显式「打开方式」菜单不受影响 */
    docxOpenMode: DocxOpenMode;
    /** OnlyOffice Document Server 地址，如 http://127.0.0.1:8080 */
    serverUrl: string;
    /** Document Server 的 JWT 密钥；必须与容器 JWT_SECRET 一致，留空仅适用于 JWT_ENABLED=false */
    jwtSecret: string;
    /** OnlyOffice 容器访问本机回调/文件服务时使用的主机名 */
    localAddress: string;
    /** 打开文档时启用拼写检查；关闭可去掉满屏红色波浪线 */
    spellcheck: boolean;
    /** 允许批注/标注；关闭则隐藏批注入口 */
    comments: boolean;
    /** Office 标注文档建在哪个笔记本；空 = 「新建思源文档」目标笔记本，再回退第一个打开的本 */
    annotationNotebook: string;
    /** Office 标注文档的父路径；默认 /Office标注 */
    annotationParentPath: string;
    /** 只读目录（每行一个，相对路径；空行忽略） */
    readOnlyFolders: string;
    /** 只读正则白名单（每行一个，命中即只读） */
    readOnlyWhitelist: string;
    /** 可编辑正则黑名单（每行一个，优先级最高） */
    readOnlyBlacklist: string;
    /** 调试日志 */
    debugLogging: boolean;
    /** 新建文档时询问文件名与类型；关闭后使用默认「未命名文档」 */
    promptNameOnCreate: boolean;
    /** 仅绑定 127.0.0.1（关闭时绑定 0.0.0.0，供 Docker/局域网容器访问回调） */
    restrictToLocalhost: boolean;
}

export const DEFAULT_ONLYOFFICE_SETTINGS: OnlyOfficeSettings = {
    enabled: false,
    docxOpenMode: "onlyoffice",
    serverUrl: "http://127.0.0.1:8080",
    jwtSecret: "",
    localAddress: "host.docker.internal",
    spellcheck: false,
    comments: true,
    annotationNotebook: "",
    annotationParentPath: "/Office标注",
    readOnlyFolders: "",
    readOnlyWhitelist: "",
    readOnlyBlacklist: "",
    debugLogging: false,
    promptNameOnCreate: true,
    restrictToLocalhost: false,
};

const STORAGE_KEY = "onlyoffice.json";
const SUPPORTED_EXTS = new Set(["docx", "xlsx", "pptx", "pdf"]);

let cache: OnlyOfficeSettings = {...DEFAULT_ONLYOFFICE_SETTINGS};

export function getOnlyOfficeSettings(): OnlyOfficeSettings {
    return cache;
}

export async function initOnlyOfficeSettings(plugin: Plugin): Promise<void> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        if (raw) {
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            cache = {...DEFAULT_ONLYOFFICE_SETTINGS, ...(parsed || {})};
            // 旧配置没有这两个字段：保持参考实现的默认行为（新建时询问、绑定全部网卡供容器回调）
            cache.promptNameOnCreate = cache.promptNameOnCreate !== false;
            cache.restrictToLocalhost = cache.restrictToLocalhost === true;
        }
    } catch (e) {
        console.warn("[syfe-onlyoffice] 读取配置失败，使用默认值:", e);
        cache = {...DEFAULT_ONLYOFFICE_SETTINGS};
    }
}

export async function saveOnlyOfficeSettings(plugin: Plugin, next: OnlyOfficeSettings): Promise<void> {
    cache = {...DEFAULT_ONLYOFFICE_SETTINGS, ...next};
    await plugin.saveData(STORAGE_KEY, JSON.stringify(cache));
}

export function normalizeOnlyOfficeServerUrl(raw: string): string {
    return (raw || "").trim().replace(/\/+$/, "");
}

/** 规范化标注父路径:统一斜杠、去掉空段；空值回退默认 /Office标注，"/" 表示根。 */
export function normalizeAnnotationParentPath(raw: string): string {
    const trimmed = String(raw || "").trim().replace(/\\/g, "/");
    if (!trimmed) return DEFAULT_ONLYOFFICE_SETTINGS.annotationParentPath;
    const segments = trimmed.split("/").map(s => s.trim()).filter(Boolean);
    return segments.length ? "/" + segments.join("/") : "/";
}

/** 文件扩展名是否由 OnlyOffice 接管 */
export function isOnlyOfficeExtension(path: string): boolean {
    const ext = (path.split(/[\\/]/).pop() || "").split(".").pop()?.toLowerCase() || "";
    return SUPPORTED_EXTS.has(ext);
}

/** 当前配置下这个文件是否应该走 OnlyOffice */
export function shouldUseOnlyOffice(path: string): boolean {
    return cache.enabled === true && normalizeOnlyOfficeServerUrl(cache.serverUrl) !== "" && isOnlyOfficeExtension(path);
}

/** 当前配置下 .docx 是否应默认用 docx-preview 只读打开（移动端由调用方回退到内置 Office 查看器） */
export function shouldUseDocxPreview(path: string): boolean {
    return cache.docxOpenMode === "docx-preview" && /\.docx$/i.test(path || "");
}

function normalizeRulePath(raw: string): string {
    return (raw || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
}

function ruleLines(raw: string): string[] {
    return (raw || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

/** 与 Obsidian 模块一致：黑名单最高优先，其次只读目录/白名单；空规则 = 可编辑 */
export function isOnlyOfficeReadOnly(path: string): boolean {
    const normalized = normalizeRulePath(path);
    const compile = (raw: string): RegExp[] => {
        const out: RegExp[] = [];
        for (const line of ruleLines(raw)) {
            try {
                out.push(new RegExp(line, "i"));
            } catch {
                // 无效正则忽略，避免一个笔误让整份配置失效
            }
        }
        return out;
    };
    const blacklist = compile(cache.readOnlyBlacklist);
    if (blacklist.some(r => r.test(normalized))) return false;

    const folders = ruleLines(cache.readOnlyFolders).map(normalizeRulePath);
    const inFolder = folders.some(folder => folder === "" || normalized === folder || normalized.startsWith(folder + "/"));
    if (inFolder) return true;
    return compile(cache.readOnlyWhitelist).some(r => r.test(normalized));
}

export function onlyOfficeTitle(path: string): string {
    return basename(path) || "Document";
}
