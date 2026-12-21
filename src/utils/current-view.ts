// 打开 Markdown 时按规则自动选择视图模式(current-view 完整版)。
// 规则格式: 每行 "模式 条件",条件支持:
//   /data/归档/            路径子串(不区分大小写)
//   path:/data/归档/       路径子串(显式)
//   re:^/data/日记/        路径正则
//   file:*.daily.md        文件名 glob / file:re:^日记- 文件名正则 / 文件名子串
//   folder:/Templates/     所在目录子串
//   tag:done               frontmatter tags 命中
//   fm:status=archived     frontmatter 字段等于值
// 另外支持:
//   - 文件/文件夹快速锁定(右键式锁定,优先级最高,可递归文件夹)
//   - frontmatter 自定义键(默认 current view)直接写 live/source/reading
//   - 文件树锁图标、frontmatter 变化后的 off/notify/auto 处理策略
// 优先级: 显式锁定 > 自定义 frontmatter 键 > 文件名 > fm 规则 > 路径 > 标签 > 目录;
// 同类型内按书写顺序,第一条命中生效。
import type {Plugin} from "siyuan";
import {dirname} from "./path";

export type CurrentViewMode = "live" | "source" | "reading";
export type ViewRuleKind = "path" | "frontmatter" | "tag" | "folder" | "file";

export interface ViewRule {
    /** 原始条件,例如 "/data/", "file:*.daily.md", "tag:done", "fm:status=archived" */
    pattern: string;
    mode: CurrentViewMode;
}

export interface CurrentViewSettings {
    /** frontmatter 中直接指定视图模式的键名 */
    customFrontmatterKey: string;
    /** frontmatter 变化后: off 不处理 / notify 提示 / auto 自动切换 */
    frontmatterChangeReload: "off" | "notify" | "auto";
    /** 锁定/切换时是否弹出提示 */
    showLockNotifications: boolean;
    /** 文件树显示锁图标 */
    showExplorerIcons: boolean;
    debounceTimeout: number;
    /** 同名笔记已打开时跳过规则应用（current-view 参考设置） */
    ignoreAlreadyOpen: boolean;
    /** 没有规则命中时强制回到默认视图模式 */
    ignoreForceViewAll: boolean;
    /** 文件树锁图标的三种视图自定义图标 */
    iconReading: string;
    iconLive: string;
    iconSource: string;
}

export interface ViewLock {
    path: string;
    mode: CurrentViewMode;
    /** true 表示锁定整个文件夹(含子文件) */
    folder: boolean;
}

const STORAGE_KEY = "current-view.json";
let rules: ViewRule[] = [];
let locks: ViewLock[] = [];
let settings: CurrentViewSettings = defaultSettings();
let lastActivePath = "";

function defaultSettings(): CurrentViewSettings {
    return {
        customFrontmatterKey: "current view",
        frontmatterChangeReload: "notify",
        showLockNotifications: true,
        showExplorerIcons: true,
        debounceTimeout: 300,
        ignoreAlreadyOpen: false,
        ignoreForceViewAll: false,
        iconReading: "📖",
        iconLive: "✎",
        iconSource: "</>",
    };
}

function sanitizeIcon(raw: any, fallback: string): string {
    if (typeof raw !== "string") return fallback;
    const v = raw.trim();
    return v ? v.slice(0, 24) : fallback;
}

const MODE_ALIASES: Record<string, CurrentViewMode> = {
    live: "live",
    wysiwyg: "live",
    "实时": "live",
    "实时预览": "live",
    source: "source",
    "源码": "source",
    reading: "reading",
    "阅读": "reading",
};

export function normalizeCurrentViewMode(raw: string): CurrentViewMode | null {
    return MODE_ALIASES[String(raw || "").trim().toLowerCase()] || MODE_ALIASES[String(raw || "").trim()] || null;
}

// 兼容旧调用名
function normalizeMode(raw: string): CurrentViewMode | null {
    return normalizeCurrentViewMode(raw);
}

export function viewRuleKind(pattern: string): ViewRuleKind {
    const p = String(pattern || "").trim();
    if (/^(file|filename|name):/i.test(p)) return "file";
    if (/^fm:/i.test(p)) return "frontmatter";
    if (/^tag:/i.test(p)) return "tag";
    if (/^folder:/i.test(p)) return "folder";
    return "path";
}

function pathPatternOf(pattern: string): string {
    return String(pattern || "").replace(/^path:/i, "");
}

function pathRegexOf(pattern: string): RegExp | null {
    try {
        return new RegExp(pathPatternOf(pattern).slice(3));
    } catch {
        return null;
    }
}

function fileNamePatternOf(pattern: string): string {
    return String(pattern || "").replace(/^(file|filename|name):/i, "").trim();
}

function globToRegExp(glob: string): RegExp | null {
    try {
        const src = glob
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*")
            .replace(/\?/g, ".");
        return new RegExp(`^${src}$`, "i");
    } catch {
        return null;
    }
}

function matchFileName(raw: string, basenameLower: string): boolean {
    const rawPattern = String(raw || "").trim();
    if (!rawPattern) return false;
    if (rawPattern.startsWith("re:")) {
        try {
            return new RegExp(rawPattern.slice(3), "i").test(basenameLower);
        } catch {
            return false;
        }
    }
    if (rawPattern.length > 2 && rawPattern.startsWith("/") && rawPattern.endsWith("/")) {
        try {
            return new RegExp(rawPattern.slice(1, -1), "i").test(basenameLower);
        } catch {
            return false;
        }
    }
    if (/[*?]/.test(rawPattern)) {
        const re = globToRegExp(rawPattern);
        return !!re && re.test(basenameLower);
    }
    return basenameLower.includes(rawPattern.toLowerCase());
}

export function normalizeCurrentViewPath(path: string): string {
    return String(path || "").replace(/\\/g, "/").trim().replace(/^\/+|\/+$/g, "").toLowerCase();
}

function basenameOf(path: string): string {
    const p = String(path || "").replace(/\\/g, "/");
    const idx = p.lastIndexOf("/");
    return idx >= 0 ? p.slice(idx + 1) : p;
}

function frontmatterOf(text: string): string | null {
    const s = String(text || "").replace(/^\uFEFF/, "");
    const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(s);
    return m ? m[1] : null;
}

function stripYamlValue(raw: string): string {
    let v = String(raw || "").trim();
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
    }
    return v.trim();
}

function splitList(raw: string): string[] {
    const v = stripYamlValue(raw);
    if (!v) return [];
    const body = v.startsWith("[") && v.endsWith("]") ? v.slice(1, -1) : v;
    return body.split(/[,，]/).map(s => s.trim().replace(/^#/, "")).filter(Boolean);
}

/** 解析 frontmatter 里简单的标量字段 + tags 列表;不引 YAML 库。 */
function parseFrontmatter(text: string): {fields: Map<string, string>; tags: Set<string>} {
    const fields = new Map<string, string>();
    const tags = new Set<string>();
    const fm = frontmatterOf(text);
    if (fm === null) return {fields, tags};
    const lines = fm.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = /^([^:#\n][^:\n]*?)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        const key = stripYamlValue(m[1]).toLowerCase();
        const raw = m[2].trim();
        fields.set(key, stripYamlValue(raw));
        if (key !== "tag" && key !== "tags") continue;
        if (raw) {
            for (const t of splitList(raw)) tags.add(t.toLowerCase());
            continue;
        }
        // tags:\n  - a\n  - b
        for (let j = i + 1; j < lines.length; j++) {
            const next = lines[j];
            if (!next.trim()) continue;
            if (!/^\s*-\s+/.test(next)) break;
            const t = stripYamlValue(next.replace(/^\s*-\s+/, "")).replace(/^#/, "");
            if (t) tags.add(t.toLowerCase());
        }
    }
    return {fields, tags};
}

function matchRule(rule: ViewRule, path: string, text: string, parsed?: {fields: Map<string, string>; tags: Set<string>}): boolean {
    const p = String(path || "").replace(/\\/g, "/");
    const pattern = String(rule.pattern || "").trim();
    const kind = viewRuleKind(pattern);
    if (kind === "path") {
        const raw = pathPatternOf(pattern);
        if (raw.startsWith("re:")) {
            const re = pathRegexOf(pattern);
            return !!re && re.test(p);
        }
        return p.toLowerCase().includes(raw.toLowerCase());
    }
    if (kind === "file") {
        return matchFileName(fileNamePatternOf(pattern), basenameOf(p).toLowerCase());
    }
    if (kind === "folder") {
        const dir = dirname(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() + "/";
        let want = pattern.replace(/^folder:/i, "").replace(/\\/g, "/").toLowerCase().replace(/^\/+|\/+$/g, "");
        if (!want) return false;
        want = `/${want}/`;
        return dir.includes(want);
    }
    const fm = parsed || parseFrontmatter(text);
    if (kind === "tag") {
        const want = pattern.replace(/^tag:/i, "").replace(/^#/, "").toLowerCase();
        return !!want && fm.tags.has(want);
    }
    const cond = pattern.replace(/^fm:/i, "");
    const eq = cond.indexOf("=");
    if (eq < 0) {
        return fm.fields.has(cond.trim().toLowerCase());
    }
    const field = cond.slice(0, eq).trim().toLowerCase();
    const want = stripYamlValue(cond.slice(eq + 1)).toLowerCase();
    const got = (fm.fields.get(field) || "").toLowerCase();
    return !!field && got === want;
}

function sanitizeSettings(raw: any): CurrentViewSettings {
    const d = defaultSettings();
    if (!raw || typeof raw !== "object") return d;
    const reload = raw.frontmatterChangeReload === "off" || raw.frontmatterChangeReload === "auto" || raw.frontmatterChangeReload === "notify"
        ? raw.frontmatterChangeReload
        : d.frontmatterChangeReload;
    return {
        customFrontmatterKey: typeof raw.customFrontmatterKey === "string" && raw.customFrontmatterKey.trim()
            ? raw.customFrontmatterKey.trim()
            : d.customFrontmatterKey,
        frontmatterChangeReload: reload,
        showLockNotifications: raw.showLockNotifications !== false,
        showExplorerIcons: raw.showExplorerIcons !== false,
        debounceTimeout: typeof raw.debounceTimeout === "number" && raw.debounceTimeout >= 0
            ? raw.debounceTimeout
            : d.debounceTimeout,
        ignoreAlreadyOpen: raw.ignoreAlreadyOpen === true,
        ignoreForceViewAll: raw.ignoreForceViewAll === true,
        iconReading: sanitizeIcon(raw.iconReading, d.iconReading),
        iconLive: sanitizeIcon(raw.iconLive, d.iconLive),
        iconSource: sanitizeIcon(raw.iconSource, d.iconSource),
    };
}

function sanitizeLocks(raw: any): ViewLock[] {
    const out: ViewLock[] = [];
    if (!Array.isArray(raw)) return out;
    for (const item of raw) {
        const mode = normalizeMode(item?.mode || "");
        const path = normalizeCurrentViewPath(item?.path || "");
        if (!mode || !path) continue;
        out.push({path, mode, folder: item?.folder === true});
    }
    return out;
}

export function getCurrentViewSettings(): CurrentViewSettings {
    return {...settings};
}

export function getCurrentViewLocks(): ViewLock[] {
    return locks.map(l => ({...l}));
}

export function rememberCurrentViewPath(path: string): void {
    if (path) lastActivePath = String(path);
}

export function getLastCurrentViewPath(): string {
    return lastActivePath;
}

export function currentViewLockFor(path: string): ViewLock | undefined {
    const key = normalizeCurrentViewPath(path);
    if (!key) return undefined;
    for (const lock of locks) {
        if (!lock.folder && lock.path === key) return lock;
    }
    let best: ViewLock | undefined;
    for (const lock of locks) {
        if (!lock.folder) continue;
        if (key === lock.path || key.startsWith(`${lock.path}/`)) {
            if (!best || lock.path.length > best.path.length) best = lock;
        }
    }
    return best;
}

function escapeViewIcon(raw: string): string {
    return String(raw || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 文件树锁徽标(无锁或关闭图标时返回空串)。 */
export function currentViewLockBadgeHTML(path: string): string {
    if (!settings.showExplorerIcons) return "";
    const lock = currentViewLockFor(path);
    if (!lock) return "";
    const icon = escapeViewIcon(lock.mode === "reading" ? settings.iconReading : lock.mode === "source" ? settings.iconSource : settings.iconLive);
    const label = lock.mode === "reading" ? "阅读" : lock.mode === "source" ? "源码" : "实时预览";
    return `<span class="syfe-tree__viewlock" data-mode="${lock.mode}" title="已锁定视图：${label}${lock.folder ? "（文件夹）" : ""}">${icon}</span>`;
}

/** 当前规则表(副本) */
export function getCurrentViewRules(): ViewRule[] {
    return rules.map(r => ({pattern: r.pattern, mode: r.mode}));
}

function persist(plugin: Plugin): Promise<void> {
    return plugin.saveData(STORAGE_KEY, {version: 2, rules, settings, locks});
}

function applyLoaded(src: any): void {
    rules = [];
    locks = [];
    settings = sanitizeSettings(src?.settings);
    if (Array.isArray(src?.rules)) {
        for (const item of src.rules) {
            const mode = normalizeMode(item?.mode);
            const pattern = String(item?.pattern || "").trim();
            if (!mode || !pattern) continue;
            if (viewRuleKind(pattern) === "path" && pathPatternOf(pattern).startsWith("re:") && !pathRegexOf(pattern)) continue;
            rules.push({pattern, mode});
        }
    }
    locks = sanitizeLocks(src?.locks);
}

export function initCurrentViewRules(plugin: Plugin): Promise<void> {
    resetCurrentViewState();
    return Promise.resolve(plugin.loadData(STORAGE_KEY)).then((raw: any) => {
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        applyLoaded(src);
    }).catch(() => {
        resetCurrentViewState();
    });
}

/** 仅测试/重载用:清空内存态。 */
export function resetCurrentViewState(): void {
    rules = [];
    locks = [];
    settings = defaultSettings();
    lastActivePath = "";
}

export async function saveCurrentViewRules(plugin: Plugin, next: ViewRule[]): Promise<void> {
    rules = next.map(r => ({pattern: r.pattern, mode: r.mode}));
    await persist(plugin);
}

export async function saveCurrentViewSettings(plugin: Plugin, patch: Partial<CurrentViewSettings>): Promise<CurrentViewSettings> {
    settings = sanitizeSettings({...settings, ...patch});
    await persist(plugin);
    return getCurrentViewSettings();
}

export async function addCurrentViewLock(plugin: Plugin, path: string, mode: CurrentViewMode, folder: boolean): Promise<ViewLock[]> {
    const key = normalizeCurrentViewPath(path);
    if (!key) throw new Error("缺少文件或文件夹路径");
    locks = locks.filter(l => !(l.folder === folder && l.path === key));
    locks.push({path: key, mode, folder});
    await persist(plugin);
    try {
        window.dispatchEvent(new CustomEvent("syfe:current-view-changed"));
    } catch { /* 非浏览器环境忽略 */ }
    if (settings.showLockNotifications) {
        // 由调用方决定是否弹提示;这里不 import siyuan,保持纯逻辑可测
    }
    return getCurrentViewLocks();
}

export async function removeCurrentViewLock(plugin: Plugin, index: number): Promise<ViewLock[]> {
    if (index >= 0 && index < locks.length) locks.splice(index, 1);
    await persist(plugin);
    try {
        window.dispatchEvent(new CustomEvent("syfe:current-view-changed"));
    } catch { /* 非浏览器环境忽略 */ }
    return getCurrentViewLocks();
}

export async function clearCurrentViewLocks(plugin: Plugin): Promise<void> {
    locks = [];
    await persist(plugin);
    try {
        window.dispatchEvent(new CustomEvent("syfe:current-view-changed"));
    } catch { /* 非浏览器环境忽略 */ }
}

export function formatCurrentViewRules(list: ViewRule[]): string {
    return list.map(r => `${r.mode} ${r.pattern}`).join("\n");
}

// 解析文本区;返回可保存的规则与逐行错误。空行与 # 注释跳过。
export function parseCurrentViewRules(text: string): {rules: ViewRule[]; errors: string[]} {
    const out: ViewRule[] = [];
    const errors: string[] = [];
    for (const raw of String(text || "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const m = /^(\S+)\s+(.+)$/.exec(line);
        if (!m) {
            errors.push(`无法解析: ${line}`);
            continue;
        }
        const mode = normalizeMode(m[1]);
        const pattern = m[2].trim();
        if (!mode) {
            errors.push(`未知模式 ${m[1]}: ${line}`);
            continue;
        }
        if (!pattern) {
            errors.push(`缺少条件: ${line}`);
            continue;
        }
        const kind = viewRuleKind(pattern);
        if (kind === "path" && pathPatternOf(pattern).startsWith("re:") && !pathRegexOf(pattern)) {
            errors.push(`正则无效: ${pattern}`);
            continue;
        }
        if (kind === "file") {
            const fp = fileNamePatternOf(pattern);
            if (!fp) {
                errors.push(`文件名条件不能为空: ${line}`);
                continue;
            }
            if (fp.startsWith("re:")) {
                try {
                    new RegExp(fp.slice(3));
                } catch {
                    errors.push(`文件名正则无效: ${pattern}`);
                    continue;
                }
            }
        }
        if (kind === "frontmatter" && !/^fm:[^=\s]+/i.test(pattern)) {
            errors.push(`frontmatter 条件应为 fm:字段 或 fm:字段=值: ${line}`);
            continue;
        }
        out.push({pattern, mode});
    }
    return {rules: out, errors};
}

function noteKeyOf(path: string): string {
    return basenameOf(path).replace(/\.(?:md|markdown)$/i, "").toLowerCase();
}

/** 是否已有另一个 Markdown 页签打开了同名笔记（用于 ignoreAlreadyOpen）。 */
export function isCurrentViewNoteOpenElsewhere(plugin: any, path: string, currentElement?: HTMLElement | null): boolean {
    const key = noteKeyOf(path);
    if (!key) return false;
    const opened = plugin?.getOpenedTab?.() || {};
    for (const list of Object.values(opened)) {
        if (!Array.isArray(list)) continue;
        for (const inst of list as any[]) {
            const el = inst?.element as HTMLElement | undefined;
            if (!el || el === currentElement) continue;
            const p = el.dataset?.syfePath || inst?.data?.path || inst?._path || "";
            if (p && noteKeyOf(String(p)) === key) return true;
        }
    }
    return false;
}

/**
 * 页签打开时解析视图模式：
 * - ignoreAlreadyOpen：同名笔记已有其它页签打开时不再套用规则，返回 undefined；
 * - 无规则命中且 ignoreForceViewAll=false：强制回退到调用方给的默认模式；
 *   开启 ignoreForceViewAll 时返回 undefined，让调用方保持当前模式。
 */
export function resolveCurrentViewOpenMode(
    plugin: any,
    path: string,
    text: string,
    opts: {defaultMode: CurrentViewMode; currentElement?: HTMLElement | null},
): CurrentViewMode | undefined {
    if (settings.ignoreAlreadyOpen && isCurrentViewNoteOpenElsewhere(plugin, path, opts.currentElement)) return undefined;
    const rule = resolveCurrentViewMode(path, text);
    if (rule) return rule;
    return settings.ignoreForceViewAll ? undefined : opts.defaultMode;
}

// 按 显式锁定 > 自定义 frontmatter 键 > 文件名 > fm > 路径 > 标签 > 目录 的优先级命中;
// 没有命中返回 undefined。text 省略时只检查锁定/路径/文件名/目录规则(tag/fm 需要正文才能判断)。
export function resolveCurrentViewMode(path: string, text = ""): CurrentViewMode | undefined {
    const locked = currentViewLockFor(path);
    if (locked) return locked.mode;
    const parsed = parseFrontmatter(text);
    const key = settings.customFrontmatterKey.trim().toLowerCase();
    if (key && parsed.fields.has(key)) {
        const fmMode = normalizeMode(parsed.fields.get(key) || "");
        if (fmMode) return fmMode;
    }
    const order: ViewRuleKind[] = ["file", "frontmatter", "path", "tag", "folder"];
    for (const kind of order) {
        if (kind !== "file" && kind !== "path" && kind !== "folder" && kind !== "frontmatter" && kind !== "tag") continue;
        for (const rule of rules) {
            if (viewRuleKind(rule.pattern) !== kind) continue;
            if (matchRule(rule, path, text, parsed)) return rule.mode;
        }
    }
    return undefined;
}