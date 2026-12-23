// 属性画廊 / Vault Explorer（vault-explorer 的按功能整合版）：
// - 四种视图：卡片 / 列表 / 表格 / 动态
// - 搜索、属性值过滤、高级筛选规则（文件名/目录/摘要/标签/属性 + and/or）
// - 排序（更新时间/创建时间/标题/路径/随机 + 升降序）、分页、仅含属性
// - 筛选组保存/加载（localStorage）、来源封面（frontmatter 属性/正文首图）
// - 封面来源顺序与开关、外部图片缓存、Feed 内容展示设置、文件图标、属性映射、
//   筛选组固定/排序/折行、规则复制与缺失匹配、标签/属性点击搜索。
// - 卡片右键菜单（新标签页/右侧分栏打开、封面适配写回 frontmatter、移入回收站删除并可按设置确认）、
//   相对时间与每分钟刷新、搜索/排序/自定义筛选开关、视图启用与排序。
// 除用户主动右键删除/写回封面适配属性外不改文件，点击条目用插件自己的页签打开文件。
import {confirm, Dialog, Menu, showMessage} from "siyuan";
import {readTextFile, writeFile} from "../api/file";
import {deleteToTrash} from "../utils/trash";
import {openRawMarkdownWindow} from "../utils/raw-markdown-window";
import {
    formatPropertyValue,
    propertyFieldEntries,
    propertyFileName,
    propertySubtitle,
    scanPropertyNotesCached,
    invalidatePropertyScan,
    type PropertyNote,
} from "../utils/property-browser";
import {coverHrefFromBody, coverHrefFromFrontmatter, coverHrefFromValue, setFrontmatterProperty} from "../utils/property-parse";
import {promptDialog} from "./file-tree";

type ViewMode = "grid" | "list" | "table" | "feed";
type RuleType = "file" | "folder" | "content" | "tag" | "property";
type RuleOp = "contains" | "equals" | "not-contains" | "exists" | "missing";
type CoverSourceType = "image-property" | "url-property" | "frontmatter" | "body";

interface FilterRule {
    id: string;
    enabled: boolean;
    type: RuleType;
    op: RuleOp;
    key: string;
    value: string;
    matchMissing?: boolean;
    sourceGroupId?: string;
}

interface CoverSource {
    type: CoverSourceType;
    isEnabled: boolean;
}

interface PbsPrefs {
    view: ViewMode;
    sort: "updated" | "created" | "title" | "path" | "random";
    dir: "asc" | "desc";
    titleWrapping: "normal" | "break-word";
    pageSize: number;
    logic: "and" | "or";
    rules: FilterRule[];
    onlyProps: boolean;
    bodyTags: boolean;
    fileIcons: boolean;
    listShowTags: boolean;
    coverSources: CoverSource[];
    coverImageFit: "cover" | "contain";
    loadSocialMediaImage: boolean;
    feedRemoveH1: boolean;
    feedRemoveMarkdown: boolean;
    feedCollapse: "no-new-lines" | "no-extra-new-lines";
    feedClampSmall: number;
    feedClampMedium: number;
    feedClampLarge: number;
    filterGroupsWrap: boolean;
    stickyToolbar: boolean;
    collapseFilters: boolean;
    confirmBeforeDelete: boolean;
    enableClockUpdates: boolean;
    showSearchFilter: boolean;
    showSortFilter: boolean;
    showCustomFilter: boolean;
    viewOrder: ViewMode[];
    disabledViews: ViewMode[];
    coverFitOverrides: Record<string, "cover" | "contain">;
    urlProp: string;
    imageProp: string;
    coverFitProp: string;
    createdProp: string;
    modifiedProp: string;
    custom1: string;
    custom2: string;
    custom3: string;
    activeGroupId: string;
}

interface FilterGroup {
    id: string;
    name: string;
    logic: "and" | "or";
    rules: FilterRule[];
    sticky?: boolean;
}

const PREFS_KEY = "syfe-pbrowser-prefs-v1";
const GROUPS_KEY = "syfe-pbrowser-groups-v1";
const SMI_CACHE_KEY = "syfe-pbrowser-smi-cache-v1";
const PAGE_SIZES = [24, 48, 96, 200];
const DEFAULT_COVER_SOURCES: CoverSource[] = [
    {type: "image-property", isEnabled: true},
    {type: "url-property", isEnabled: true},
    {type: "frontmatter", isEnabled: true},
    {type: "body", isEnabled: true},
];
const COVER_SOURCE_LABELS: Record<CoverSourceType, string> = {
    "image-property": "图片属性",
    "url-property": "链接属性",
    frontmatter: "frontmatter 链接",
    body: "正文首图",
};
const DEFAULT_PREFS: PbsPrefs = {
    view: "grid",
    sort: "updated",
    dir: "desc",
    titleWrapping: "normal",
    pageSize: 24,
    logic: "and",
    rules: [],
    onlyProps: false,
    bodyTags: true,
    fileIcons: false,
    listShowTags: true,
    coverSources: DEFAULT_COVER_SOURCES.map(s => ({...s})),
    coverImageFit: "cover",
    loadSocialMediaImage: true,
    feedRemoveH1: true,
    feedRemoveMarkdown: true,
    feedCollapse: "no-new-lines",
    feedClampSmall: 2,
    feedClampMedium: 3,
    feedClampLarge: 5,
    filterGroupsWrap: true,
    stickyToolbar: true,
    collapseFilters: false,
    confirmBeforeDelete: true,
    enableClockUpdates: true,
    showSearchFilter: true,
    showSortFilter: true,
    showCustomFilter: true,
    viewOrder: ["grid", "list", "table", "feed"],
    disabledViews: [],
    coverFitOverrides: {},
    urlProp: "url",
    imageProp: "image",
    coverFitProp: "image-fit",
    createdProp: "",
    modifiedProp: "",
    custom1: "",
    custom2: "",
    custom3: "",
    activeGroupId: "",
};

function esc(value: unknown): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function uid(): string {
    return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function safeLoad<T>(key: string, fallback: T): T {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return fallback;
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}

function safeSave(key: string, value: unknown): void {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // 本地偏好写失败不阻断搜索
    }
}

function normalizeCoverSources(raw: unknown): CoverSource[] {
    const out: CoverSource[] = [];
    if (Array.isArray(raw)) {
        for (const item of raw) {
            const type = item && typeof item === "object" ? (item as any).type : "";
            if (!Object.prototype.hasOwnProperty.call(COVER_SOURCE_LABELS, type)) continue;
            if (out.some(s => s.type === type)) continue;
            out.push({type: type as CoverSourceType, isEnabled: (item as any).isEnabled !== false});
        }
    }
    for (const def of DEFAULT_COVER_SOURCES) {
        if (!out.some(s => s.type === def.type)) out.push({...def});
    }
    return out;
}

const VIEW_ORDER_DEFAULT: ViewMode[] = ["grid", "list", "table", "feed"];
const VIEW_KEYS: ViewMode[] = ["grid", "list", "table", "feed"];

function normalizeViewOrder(raw: unknown): ViewMode[] {
    const out: ViewMode[] = [];
    if (Array.isArray(raw)) {
        for (const item of raw) {
            const v = String(item || "") as ViewMode;
            if (VIEW_KEYS.includes(v) && !out.includes(v)) out.push(v);
        }
    }
    for (const v of VIEW_ORDER_DEFAULT) {
        if (!out.includes(v)) out.push(v);
    }
    return out;
}

function normalizeDisabledViews(raw: unknown): ViewMode[] {
    if (!Array.isArray(raw)) return [];
    const out: ViewMode[] = [];
    for (const item of raw) {
        const v = String(item || "") as ViewMode;
        if (VIEW_KEYS.includes(v) && !out.includes(v)) out.push(v);
    }
    return out.length >= VIEW_KEYS.length ? [] : out;
}

function normalizeCoverFitOverrides(raw: unknown): Record<string, "cover" | "contain"> {
    const out: Record<string, "cover" | "contain"> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!key) continue;
        if (value === "cover" || value === "contain") out[key] = value;
    }
    return out;
}

export function normalizePropertyBrowserPrefs(raw: any): PbsPrefs {
    const base: PbsPrefs = {
        ...DEFAULT_PREFS,
        rules: [],
        coverSources: DEFAULT_COVER_SOURCES.map(s => ({...s})),
        viewOrder: [...VIEW_ORDER_DEFAULT],
        disabledViews: [],
        coverFitOverrides: {},
    };
    if (!raw || typeof raw !== "object") return base;
    const rules = Array.isArray(raw.rules) ? raw.rules.filter((r: any) => r && typeof r === "object").map((r: any) => ({
        id: String(r.id || uid()),
        enabled: r.enabled !== false,
        type: (["file", "folder", "content", "tag", "property"].includes(r.type) ? r.type : "file") as RuleType,
        op: (["contains", "equals", "not-contains", "exists", "missing"].includes(r.op) ? r.op : "contains") as RuleOp,
        key: String(r.key || ""),
        value: String(r.value || ""),
        matchMissing: r.matchMissing === true,
        sourceGroupId: typeof r.sourceGroupId === "string" ? r.sourceGroupId : undefined,
    })) : [];
    const clampNum = (v: any, fallback: number) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= 1 ? Math.min(30, Math.round(n)) : fallback;
    };
    const str = (v: any, fallback: string) => typeof v === "string" ? v : fallback;
    const disabledViews = normalizeDisabledViews(raw.disabledViews);
    const viewOrder = normalizeViewOrder(raw.viewOrder);
    return {
        view: (VIEW_KEYS.includes(raw.view) ? raw.view : "grid") as ViewMode,
        sort: (["updated", "created", "title", "path", "random"].includes(raw.sort) ? raw.sort : "updated") as PbsPrefs["sort"],
        dir: raw.dir === "asc" ? "asc" : "desc",
        titleWrapping: raw.titleWrapping === "break-word" ? "break-word" : "normal",
        pageSize: PAGE_SIZES.includes(Number(raw.pageSize)) ? Number(raw.pageSize) : 24,
        logic: raw.logic === "or" ? "or" : "and",
        rules,
        onlyProps: raw.onlyProps === true,
        bodyTags: raw.bodyTags !== false,
        fileIcons: raw.fileIcons === true,
        listShowTags: raw.listShowTags !== false,
        coverSources: normalizeCoverSources(raw.coverSources),
        coverImageFit: raw.coverImageFit === "contain" ? "contain" : "cover",
        loadSocialMediaImage: raw.loadSocialMediaImage !== false,
        feedRemoveH1: raw.feedRemoveH1 !== false,
        feedRemoveMarkdown: raw.feedRemoveMarkdown !== false,
        feedCollapse: raw.feedCollapse === "no-extra-new-lines" ? "no-extra-new-lines" : "no-new-lines",
        feedClampSmall: clampNum(raw.feedClampSmall, 2),
        feedClampMedium: clampNum(raw.feedClampMedium, 3),
        feedClampLarge: clampNum(raw.feedClampLarge, 5),
        filterGroupsWrap: raw.filterGroupsWrap !== false,
        stickyToolbar: raw.stickyToolbar !== false,
        collapseFilters: raw.collapseFilters === true,
        confirmBeforeDelete: raw.confirmBeforeDelete !== false,
        enableClockUpdates: raw.enableClockUpdates !== false,
        showSearchFilter: raw.showSearchFilter !== false,
        showSortFilter: raw.showSortFilter !== false,
        showCustomFilter: raw.showCustomFilter !== false,
        viewOrder,
        disabledViews,
        coverFitOverrides: normalizeCoverFitOverrides(raw.coverFitOverrides),
        urlProp: str(raw.urlProp, "url"),
        imageProp: str(raw.imageProp, "image"),
        coverFitProp: str(raw.coverFitProp, "image-fit"),
        createdProp: str(raw.createdProp, ""),
        modifiedProp: str(raw.modifiedProp, ""),
        custom1: str(raw.custom1, ""),
        custom2: str(raw.custom2, ""),
        custom3: str(raw.custom3, ""),
        activeGroupId: str(raw.activeGroupId, ""),
    };
}

function loadPrefs(): PbsPrefs {
    return normalizePropertyBrowserPrefs(safeLoad<any>(PREFS_KEY, null));
}

export function getPropertyBrowserPrefs(): PbsPrefs {
    return loadPrefs();
}

export function savePropertyBrowserPrefs(patch: Partial<PbsPrefs>): PbsPrefs {
    const next = normalizePropertyBrowserPrefs({...loadPrefs(), ...patch});
    safeSave(PREFS_KEY, next);
    return next;
}

export function resetPropertyBrowserPrefs(): void {
    try { localStorage.removeItem(PREFS_KEY); } catch { /* ignore */ }
}

export function formatRelativeTime(ms: number, now = Date.now()): string {
    if (!ms) return "";
    const diffMs = Math.max(0, now - ms);
    const diffSec = Math.floor(diffMs / 1000);
    if (diffSec < 60) return "刚刚";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour} 小时前`;
    const d = new Date(ms);
    const n = new Date(now);
    const pad = (x: number) => String(x).padStart(2, "0");
    const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
    const yesterday = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1);
    const isYesterday = d.getFullYear() === yesterday.getFullYear() && d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate();
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (sameDay) return `今天 ${hm}`;
    if (isYesterday) return `昨天 ${hm}`;
    if (d.getFullYear() === n.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

function normalizeGroups(raw: unknown): FilterGroup[] {
    if (!Array.isArray(raw)) return [];
    const out: FilterGroup[] = [];
    const seen = new Set<string>();
    for (const g of raw) {
        if (!g || typeof g !== "object") continue;
        const src = g as any;
        let id = String(src.id || uid());
        if (seen.has(id)) id = uid();
        seen.add(id);
        const rules = Array.isArray(src.rules) ? src.rules.filter((r: any) => r && typeof r === "object").map((r: any) => ({
            id: String(r.id || uid()),
            enabled: r.enabled !== false,
            type: (["file", "folder", "content", "tag", "property"].includes(r.type) ? r.type : "file") as RuleType,
            op: (["contains", "equals", "not-contains", "exists", "missing"].includes(r.op) ? r.op : "contains") as RuleOp,
            key: String(r.key || ""),
            value: String(r.value || ""),
            matchMissing: r.matchMissing === true,
        })) : [];
        out.push({
            id,
            name: String(src.name || "未命名筛选组"),
            logic: src.logic === "or" ? "or" : "and",
            rules,
            sticky: src.sticky === true,
        });
    }
    return out;
}

function formatUpdated(ms: number): string {
    if (!ms) return "";
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseDateMs(value: string): number {
    const s = String(value || "").trim();
    if (!s) return 0;
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(s);
    if (m) {
        const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0));
        if (!Number.isNaN(d.getTime())) return d.getTime();
    }
    const t = Date.parse(s);
    return Number.isNaN(t) ? 0 : t;
}

function createdMs(note: PropertyNote, prefs: PbsPrefs): number {
    const keys = prefs.createdProp ? [prefs.createdProp] : ["created", "ctime", "date", "datetime", "创建时间", "创建日期"];
    for (const key of keys) {
        const t = parseDateMs(note.fields[key] || "");
        if (t) return t;
    }
    return note.updatedMs;
}

function modifiedMs(note: PropertyNote, prefs: PbsPrefs): number {
    if (prefs.modifiedProp) {
        const t = parseDateMs(note.fields[prefs.modifiedProp] || "");
        if (t) return t;
    }
    return note.updatedMs;
}

function hashString(s: string, seed: number): number {
    let h = (seed | 0) ^ 2166136261;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function coverLetter(note: PropertyNote): string {
    return esc((note.title || "?").slice(0, 1).toUpperCase());
}

function tagsOf(note: PropertyNote, prefs: PbsPrefs): string[] {
    return prefs.bodyTags ? note.tags : (note.frontmatterTags || []);
}

function customTexts(note: PropertyNote, prefs: PbsPrefs): Array<{key: string; value: string}> {
    const out: Array<{key: string; value: string}> = [];
    for (const key of [prefs.custom1, prefs.custom2, prefs.custom3]) {
        if (!key) continue;
        const value = String(note.fields[key] || "").trim();
        if (value) out.push({key, value});
    }
    return out;
}

function coverFitOf(note: PropertyNote, prefs: PbsPrefs): "cover" | "contain" {
    // 与参考 vault-explorer 一致：frontmatter 属性优先于全局默认；旧版本地覆盖仅作兼容回退。
    const raw = String(note.fields[prefs.coverFitProp || "image-fit"] || "").trim().toLowerCase();
    if (raw === "contain" || raw === "cover") return raw;
    const local = prefs.coverFitOverrides[note.path];
    if (local === "cover" || local === "contain") return local;
    return prefs.coverImageFit;
}

/** 按偏好里的封面来源顺序解析笔记封面（第一个命中的启用来源生效）。 */
function resolveCover(note: PropertyNote, prefs: PbsPrefs): string {
    for (const source of prefs.coverSources) {
        if (!source.isEnabled) continue;
        let href = "";
        if (source.type === "image-property") {
            const raw = String(note.fields[prefs.imageProp || "image"] || "").trim();
            if (raw) href = coverHrefFromValue(note.path, raw);
        } else if (source.type === "url-property") {
            const raw = String(note.fields[prefs.urlProp || "url"] || "").trim();
            if (raw && (/^(?:https?:\/\/|data:image\/)/i.test(raw) || /^!?\[\[[^\]]+\]\]$/.test(raw))) {
                href = coverHrefFromValue(note.path, raw);
            }
        } else if (source.type === "frontmatter") {
            href = coverHrefFromFrontmatter(note.path, note.fields);
        } else if (source.type === "body") {
            href = coverHrefFromBody(note.path, note.bodyText || "");
        }
        if (!href) continue;
        if (/^(?:https?:\/\/)/i.test(href) && !prefs.loadSocialMediaImage) continue;
        return href;
    }
    return "";
}

function stripMarkdownForFeed(text: string): string {
    return String(text || "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/~~~[\s\S]*?~~~/g, " ")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/!\[\[[^\]]+\]\]/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target, alias) => alias || target)
        .replace(/^\s*\|.*\|\s*$/gm, " ")
        .replace(/^\s*[-:| ]{3,}\s*$/gm, " ")
        .replace(/==([^=]+)==/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\*([^*]+)\*/g, "$1")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/^>\s?/gm, "");
}

function feedTextOf(note: PropertyNote, prefs: PbsPrefs): string {
    let content = String(note.bodyText || "");
    if (!content) return note.excerpt || "";
    if (prefs.feedRemoveH1) content = content.replace(/^#\s.*$/gm, "");
    if (prefs.feedRemoveMarkdown) content = stripMarkdownForFeed(content);
    if (prefs.feedCollapse === "no-new-lines") {
        content = content.replace(/\s*\n\s*/g, " ");
    } else {
        content = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join("\n");
    }
    content = content.replace(/[ \t]{2,}/g, " ").trim();
    return content;
}

function ruleNeedsValue(op: RuleOp): boolean {
    return op === "contains" || op === "equals" || op === "not-contains";
}

function ruleValue(note: PropertyNote, rule: FilterRule, prefs: PbsPrefs): string {
    switch (rule.type) {
        case "file": return propertyFileName(note);
        case "folder": return propertySubtitle(note);
        case "content": return `${note.title}\n${note.excerpt}\n${note.bodyText || ""}`;
        case "tag": return tagsOf(note, prefs).map(t => `#${t}`).join(" ");
        case "property": return rule.key ? formatPropertyValue(note, rule.key) : Object.values(note.fields).join("\n");
        default: return "";
    }
}

function matchOneRule(note: PropertyNote, rule: FilterRule, prefs: PbsPrefs): boolean {
    if (!rule.enabled) return true;
    if (rule.type === "property" && rule.matchMissing) {
        const exists = rule.key
            ? Object.prototype.hasOwnProperty.call(note.fields, rule.key) && !!String(note.fields[rule.key] || "").trim()
            : Object.values(note.fields).some(v => !!String(v || "").trim());
        if (!exists) return true;
    }
    if (rule.type === "property" && (rule.op === "exists" || rule.op === "missing")) {
        const has = rule.key
            ? !!String(note.fields[rule.key] || "").trim()
            : Object.keys(note.fields).some(k => String(note.fields[k] || "").trim());
        return rule.op === "exists" ? has : !has;
    }
    if (ruleNeedsValue(rule.op) && !rule.value.trim()) return true;
    const hay = ruleValue(note, rule, prefs).toLowerCase();
    const needle = rule.value.trim().toLowerCase();
    if (rule.op === "contains") return hay.includes(needle);
    if (rule.op === "not-contains") return !hay.includes(needle);
    if (rule.op === "equals") return hay.trim() === needle;
    if (rule.op === "exists") return hay.trim().length > 0;
    if (rule.op === "missing") return hay.trim().length === 0;
    return true;
}

function matchRules(note: PropertyNote, rules: FilterRule[], logic: "and" | "or", prefs: PbsPrefs): boolean {
    const active = rules.filter(r => r.enabled && !(ruleNeedsValue(r.op) && !r.value.trim() && !(r.type === "property" && r.matchMissing)));
    if (!active.length) return true;
    return logic === "or"
        ? active.some(r => matchOneRule(note, r, prefs))
        : active.every(r => matchOneRule(note, r, prefs));
}

const RULE_TYPE_LABELS: Record<RuleType, string> = {
    file: "文件名", folder: "所在目录", content: "标题/摘要", tag: "标签", property: "属性",
};
const RULE_OP_LABELS: Record<RuleOp, string> = {
    contains: "包含", equals: "等于", "not-contains": "不包含", exists: "存在", missing: "缺失",
};
const VIEW_LABELS: Record<ViewMode, string> = {
    grid: "卡片", list: "列表", table: "表格", feed: "动态",
};

function settingsPanelHtml(prefs: PbsPrefs): string {
    return `<div class="syfe-pbrowser__settings-head">
            <b>属性画廊设置</b>
            <span class="syfe-pbrowser__settings-tip">修改立即保存到本地偏好</span>
        </div>
        <div class="syfe-pbrowser__settings-grid">
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="bodyTags" ${prefs.bodyTags ? "checked" : ""}> 加载正文标签</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="fileIcons" ${prefs.fileIcons ? "checked" : ""}> 显示文件图标</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="listShowTags" ${prefs.listShowTags ? "checked" : ""}> 列表视图显示标签</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="loadSocialMediaImage" ${prefs.loadSocialMediaImage ? "checked" : ""}> 加载外部/社交媒体图片</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="feedRemoveH1" ${prefs.feedRemoveH1 ? "checked" : ""}> Feed 移除一级标题</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="feedRemoveMarkdown" ${prefs.feedRemoveMarkdown ? "checked" : ""}> Feed 移除 Markdown 标记</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="filterGroupsWrap" ${prefs.filterGroupsWrap ? "checked" : ""}> 筛选组折行显示</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="stickyToolbar" ${prefs.stickyToolbar ? "checked" : ""}> 固定顶部筛选工具区</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="confirmBeforeDelete" ${prefs.confirmBeforeDelete ? "checked" : ""}> 删除前确认</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="enableClockUpdates" ${prefs.enableClockUpdates ? "checked" : ""}> 相对时间每分钟刷新</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="showSearchFilter" ${prefs.showSearchFilter ? "checked" : ""}> 显示搜索框</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="showSortFilter" ${prefs.showSortFilter ? "checked" : ""}> 显示排序栏</label>
            <label class="syfe-pbrowser__setcheck"><input type="checkbox" data-setting="showCustomFilter" ${prefs.showCustomFilter ? "checked" : ""}> 显示自定义筛选</label>
            <label>标题换行
                <select class="b3-select" data-setting="titleWrapping" id="syfe-pbrowser-titlewrapping" title="超长标题在卡片/列表/表格/动态视图中的断词方式">
                    <option value="normal" ${prefs.titleWrapping === "normal" ? "selected" : ""}>正常换行 (normal)</option>
                    <option value="break-word" ${prefs.titleWrapping === "break-word" ? "selected" : ""}>长词断行 (break-word)</option>
                </select>
            </label>
            <label>Feed 折叠方式
                <select class="b3-select" data-setting="feedCollapse">
                    <option value="no-new-lines" ${prefs.feedCollapse === "no-new-lines" ? "selected" : ""}>折叠为单行</option>
                    <option value="no-extra-new-lines" ${prefs.feedCollapse === "no-extra-new-lines" ? "selected" : ""}>仅移除多余空行</option>
                </select>
            </label>
            <label>封面适配
                <select class="b3-select" data-setting="coverImageFit">
                    <option value="cover" ${prefs.coverImageFit === "cover" ? "selected" : ""}>裁剪填满 (cover)</option>
                    <option value="contain" ${prefs.coverImageFit === "contain" ? "selected" : ""}>完整显示 (contain)</option>
                </select>
            </label>
            <label>Feed 行数-小屏<input class="b3-text-field" type="number" min="1" max="30" data-setting="feedClampSmall" value="${prefs.feedClampSmall}"></label>
            <label>Feed 行数-中屏<input class="b3-text-field" type="number" min="1" max="30" data-setting="feedClampMedium" value="${prefs.feedClampMedium}"></label>
            <label>Feed 行数-大屏<input class="b3-text-field" type="number" min="1" max="30" data-setting="feedClampLarge" value="${prefs.feedClampLarge}"></label>
        </div>
        <div class="syfe-pbrowser__settings-sub">属性映射（frontmatter 字段名）</div>
        <div class="syfe-pbrowser__settings-grid syfe-pbrowser__settings-grid--3">
            <label>链接属性<input class="b3-text-field" data-setting="urlProp" value="${esc(prefs.urlProp)}" placeholder="url"></label>
            <label>图片属性<input class="b3-text-field" data-setting="imageProp" value="${esc(prefs.imageProp)}" placeholder="image"></label>
            <label>封面适配属性<input class="b3-text-field" data-setting="coverFitProp" value="${esc(prefs.coverFitProp)}" placeholder="image-fit"></label>
            <label>创建日期属性<input class="b3-text-field" data-setting="createdProp" value="${esc(prefs.createdProp)}" placeholder="留空自动识别"></label>
            <label>修改日期属性<input class="b3-text-field" data-setting="modifiedProp" value="${esc(prefs.modifiedProp)}" placeholder="留空用文件时间"></label>
            <label>自定义文本 1<input class="b3-text-field" data-setting="custom1" value="${esc(prefs.custom1)}" placeholder="属性名"></label>
            <label>自定义文本 2<input class="b3-text-field" data-setting="custom2" value="${esc(prefs.custom2)}" placeholder="属性名"></label>
            <label>自定义文本 3<input class="b3-text-field" data-setting="custom3" value="${esc(prefs.custom3)}" placeholder="属性名"></label>
        </div>
        <div class="syfe-pbrowser__settings-sub">视图启用与顺序（从上到下，至少保留一个视图）</div>
        <div class="syfe-pbrowser__vieworder" id="syfe-pbrowser-vieworder"></div>
        <div class="syfe-pbrowser__settings-sub">封面图片来源与优先级（从上到下）</div>
        <div class="syfe-pbrowser__coversrc" id="syfe-pbrowser-coversrc"></div>
        <div class="syfe-pbrowser__settings-actions">
            <span class="syfe-pbrowser__cacheinfo" id="syfe-pbrowser-cacheinfo"></span>
            <button class="b3-button b3-button--outline" id="syfe-pbrowser-clear-cache">清除图片缓存</button>
        </div>`;
}

export function openPropertyBrowserDialog(plugin: any): void {
    let allNotes: PropertyNote[] = [];
    let properties: {key: string; count: number}[] = [];
    let scanned = 0;
    let skipped = 0;
    let truncated = false;
    let loading = false;
    let propertyKey = "";
    let page = 0;
    let randomSeed = Date.now();
    let prefs: PbsPrefs = loadPrefs();
    let groups: FilterGroup[] = normalizeGroups(safeLoad<any>(GROUPS_KEY, []));
    let smiCache: Record<string, string> = safeLoad<Record<string, string>>(SMI_CACHE_KEY, {});
    if (!smiCache || typeof smiCache !== "object") smiCache = {};
    let smiFailed = new Set<string>();
    let rerenderTimer: number | undefined;
    let clockTimer: number | undefined;
    const smiPending = new Map<string, Promise<void>>();

    const saveSmiCache = () => {
        const keys = Object.keys(smiCache);
        if (keys.length > 48) {
            for (const k of keys.slice(0, keys.length - 48)) delete smiCache[k];
        }
        safeSave(SMI_CACHE_KEY, smiCache);
    };

    const dialog = new Dialog({
        title: "属性画廊 · Vault Explorer",
        width: "1160px",
        height: "800px",
        content: `<div class="b3-dialog__content syfe-pbrowser${prefs.collapseFilters ? " is-collapsed" : ""}">
            <div class="syfe-pbrowser__top${prefs.stickyToolbar ? " is-sticky" : ""}">
                <div class="syfe-pbrowser__bar">
                    <input class="b3-text-field syfe-pbrowser__search" id="syfe-pbrowser-search" placeholder="搜索标题、路径、属性、标签、摘要…">
                    <div class="syfe-pbrowser__views" id="syfe-pbrowser-views">${(Object.keys(VIEW_LABELS) as ViewMode[]).map(v =>
                        `<button class="b3-button b3-button--outline syfe-pbrowser__viewbtn" data-view="${v}" title="${VIEW_LABELS[v]}视图">${VIEW_LABELS[v]}</button>`).join("")}</div>
                    <select class="b3-select syfe-pbrowser__sort" id="syfe-pbrowser-sort">
                        <option value="updated">按更新时间</option>
                        <option value="created">按创建时间</option>
                        <option value="title">按标题</option>
                        <option value="path">按路径</option>
                        <option value="random">随机</option>
                    </select>
                    <button class="b3-button b3-button--outline syfe-pbrowser__dir" id="syfe-pbrowser-dir" title="切换升序/降序">↓</button>
                    <select class="b3-select syfe-pbrowser__pagesize" id="syfe-pbrowser-pagesize">${PAGE_SIZES.map(n => `<option value="${n}">每页 ${n}</option>`).join("")}</select>
                    <label class="syfe-pbrowser__check"><input type="checkbox" id="syfe-pbrowser-onlyprops"> 仅含属性</label>
                    <button class="b3-button b3-button--outline" id="syfe-pbrowser-filter-toggle" title="收起/展开筛选规则">收起筛选</button>
                    <button class="b3-button b3-button--outline" id="syfe-pbrowser-settings-btn">设置</button>
                    <button class="b3-button b3-button--outline" id="syfe-pbrowser-reload">重新扫描</button>
                </div>
                <div class="syfe-pbrowser__filters">
                    <div class="syfe-pbrowser__bar syfe-pbrowser__bar--filters">
                        <select class="b3-select syfe-pbrowser__prop" id="syfe-pbrowser-prop"><option value="">全部属性</option></select>
                        <input class="b3-text-field syfe-pbrowser__value" id="syfe-pbrowser-value" placeholder="任意属性值包含…">
                        <span class="fn__flex-1"></span>
                        <select class="b3-select syfe-pbrowser__group" id="syfe-pbrowser-group" title="加载已保存的筛选组"><option value="">筛选组…</option></select>
                        <button class="b3-button b3-button--outline" id="syfe-pbrowser-save-group" title="把当前高级筛选规则保存为筛选组">保存筛选组</button>
                        <button class="b3-button b3-button--outline" id="syfe-pbrowser-del-group">删除组</button>
                        <button class="b3-button" id="syfe-pbrowser-add-rule">+ 筛选规则</button>
                    </div>
                    <div class="syfe-pbrowser__groupbar" id="syfe-pbrowser-groupbar"></div>
                    <div class="syfe-pbrowser__rules" id="syfe-pbrowser-rules"></div>
                </div>
                <div class="syfe-pbrowser__settings" id="syfe-pbrowser-settings" hidden>${settingsPanelHtml(prefs)}</div>
            </div>
            <div class="syfe-pbrowser__stats" id="syfe-pbrowser-stats">正在扫描 Markdown 属性…</div>
            <div class="syfe-pbrowser__content syfe-pbrowser__content--grid" id="syfe-pbrowser-content"></div>
            <div class="syfe-pbrowser__pager" id="syfe-pbrowser-pager"></div>
        </div>`,
    });
    const rootEl = dialog.element.querySelector(".syfe-pbrowser") as HTMLElement;
    const q = <T extends HTMLElement>(sel: string): T => dialog.element.querySelector(sel) as T;
    const topEl = q<HTMLElement>(".syfe-pbrowser__top");
    const searchEl = q<HTMLInputElement>("#syfe-pbrowser-search");
    const viewsEl = q<HTMLElement>("#syfe-pbrowser-views");
    const sortEl = q<HTMLSelectElement>("#syfe-pbrowser-sort");
    const dirEl = q<HTMLButtonElement>("#syfe-pbrowser-dir");
    const pageSizeEl = q<HTMLSelectElement>("#syfe-pbrowser-pagesize");
    const onlyPropsEl = q<HTMLInputElement>("#syfe-pbrowser-onlyprops");
    const reloadBtn = q<HTMLButtonElement>("#syfe-pbrowser-reload");
    const settingsBtn = q<HTMLButtonElement>("#syfe-pbrowser-settings-btn");
    const filterToggleBtn = q<HTMLButtonElement>("#syfe-pbrowser-filter-toggle");
    const settingsEl = q<HTMLElement>("#syfe-pbrowser-settings");
    const viewOrderEl = q<HTMLElement>("#syfe-pbrowser-vieworder");
    const coverSrcEl = q<HTMLElement>("#syfe-pbrowser-coversrc");
    const cacheInfoEl = q<HTMLElement>("#syfe-pbrowser-cacheinfo");
    const propEl = q<HTMLSelectElement>("#syfe-pbrowser-prop");
    const valueEl = q<HTMLInputElement>("#syfe-pbrowser-value");
    const groupEl = q<HTMLSelectElement>("#syfe-pbrowser-group");
    const groupBarEl = q<HTMLElement>("#syfe-pbrowser-groupbar");
    const saveGroupBtn = q<HTMLButtonElement>("#syfe-pbrowser-save-group");
    const delGroupBtn = q<HTMLButtonElement>("#syfe-pbrowser-del-group");
    const addRuleBtn = q<HTMLButtonElement>("#syfe-pbrowser-add-rule");
    const rulesEl = q<HTMLElement>("#syfe-pbrowser-rules");
    const filtersEl = q<HTMLElement>(".syfe-pbrowser__filters");
    const statsEl = q<HTMLElement>("#syfe-pbrowser-stats");
    const contentEl = q<HTMLElement>("#syfe-pbrowser-content");
    const pagerEl = q<HTMLElement>("#syfe-pbrowser-pager");

    // 从旧版控件值同步初始状态
    searchEl.value = "";
    sortEl.value = prefs.sort;
    dirEl.textContent = prefs.dir === "asc" ? "↑" : "↓";
    pageSizeEl.value = String(prefs.pageSize);
    onlyPropsEl.checked = prefs.onlyProps;
    const persist = () => safeSave(PREFS_KEY, prefs);
    const saveGroups = () => safeSave(GROUPS_KEY, groups);

    const enabledViews = (): ViewMode[] => prefs.viewOrder.filter(v => !prefs.disabledViews.includes(v));
    if (!enabledViews().includes(prefs.view)) {
        prefs.view = enabledViews()[0] || "grid";
        persist();
    }
    const renderViewButtons = () => {
        const enabled = enabledViews();
        viewsEl.innerHTML = enabled.map(v =>
            `<button class="b3-button b3-button--outline syfe-pbrowser__viewbtn" data-view="${v}" title="${VIEW_LABELS[v]}视图">${VIEW_LABELS[v]}</button>`
        ).join("");
        viewsEl.querySelectorAll<HTMLButtonElement>("[data-view]").forEach(btn => {
            btn.classList.toggle("is-active", btn.dataset.view === prefs.view);
        });
    };
    const renderViewOrder = () => {
        viewOrderEl.innerHTML = prefs.viewOrder.map((v, idx) => `<div class="syfe-pbrowser__vieworder-row" data-view-index="${idx}" data-view-row="${v}">
            <span class="syfe-pbrowser__viewdrag" draggable="true" data-view-drag="${v}" title="拖拽排序">⠿</span>
            <label><input type="checkbox" data-view-enabled="${v}" ${prefs.disabledViews.includes(v) ? "" : "checked"}> ${VIEW_LABELS[v]}视图</label>
            <button type="button" class="b3-button b3-button--outline" data-view-move="up" data-view-key="${v}" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
            <button type="button" class="b3-button b3-button--outline" data-view-move="down" data-view-key="${v}" ${idx === prefs.viewOrder.length - 1 ? "disabled" : ""} title="下移">↓</button>
        </div>`).join("");
    };
    const applyLayoutClasses = () => {
        topEl.classList.toggle("is-sticky", prefs.stickyToolbar);
        rootEl.classList.toggle("is-collapsed", prefs.collapseFilters);
        filterToggleBtn.textContent = prefs.collapseFilters ? "展开筛选" : "收起筛选";
        filterToggleBtn.hidden = !prefs.showCustomFilter;
        filtersEl.hidden = !prefs.showCustomFilter;
        searchEl.hidden = !prefs.showSearchFilter;
        sortEl.hidden = !prefs.showSortFilter;
        dirEl.hidden = !prefs.showSortFilter;
        groupBarEl.style.flexWrap = prefs.filterGroupsWrap ? "wrap" : "nowrap";
    };
    const syncClockTimer = () => {
        if (clockTimer !== undefined) {
            window.clearInterval(clockTimer);
            clockTimer = undefined;
        }
        if (!prefs.enableClockUpdates) return;
        clockTimer = window.setInterval(() => {
            if (!document.body.contains(dialog.element)) {
                if (clockTimer !== undefined) window.clearInterval(clockTimer);
                clockTimer = undefined;
                return;
            }
            renderResults();
        }, 60000);
    };
    const updateCacheInfo = () => {
        const n = Object.keys(smiCache).length;
        cacheInfoEl.textContent = n ? `已缓存 ${n} 张外部图片` : "尚未缓存外部图片";
    };

    const scheduleRerender = () => {
        if (rerenderTimer !== undefined) window.clearTimeout(rerenderTimer);
        rerenderTimer = window.setTimeout(() => {
            rerenderTimer = undefined;
            if (document.body.contains(dialog.element)) renderResults();
        }, 100);
    };

    const prefetchSmi = (url: string): void => {
        if (!prefs.loadSocialMediaImage || smiCache[url] || smiPending.has(url) || smiFailed.has(url)) return;
        const task = (async () => {
            try {
                const resp = await fetch(url, {mode: "cors", credentials: "omit"});
                if (!resp.ok) return;
                const blob = await resp.blob();
                if (!blob.type.startsWith("image/") || blob.size > 2 * 1024 * 1024) return;
                const data = await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result || ""));
                    reader.onerror = () => reject(reader.error);
                    reader.readAsDataURL(blob);
                });
                if (data.startsWith("data:image/")) {
                    smiCache[url] = data;
                    saveSmiCache();
                    updateCacheInfo();
                    scheduleRerender();
                }
            } catch {
                smiFailed.add(url);
            }
        })();
        smiPending.set(url, task);
        void task.finally(() => smiPending.delete(url));
    };

    const coverDisplaySrc = (note: PropertyNote): string => {
        const raw = resolveCover(note, prefs);
        if (!raw) return "";
        if (/^(?:https?:\/\/)/i.test(raw)) {
            if (!prefs.loadSocialMediaImage) return "";
            if (smiCache[raw]) return smiCache[raw];
            prefetchSmi(raw);
            return raw;
        }
        return raw;
    };

    const renderCover = (note: PropertyNote, kind: "grid" | "list" | "feed"): string => {
        const cover = coverDisplaySrc(note);
        if (!cover) return `<span class="syfe-pbrowser__letter">${coverLetter(note)}</span>`;
        const fit = coverFitOf(note, prefs);
        return `<img class="syfe-pbrowser__coverimg${fit === "contain" ? " is-contain" : ""}" src="${esc(cover)}" alt="" data-letter="${coverLetter(note)}" data-cover-kind="${kind}">`;
    };

    const fileIconHtml = (note: PropertyNote): string => {
        if (!prefs.fileIcons) return "";
        const ext = (/\.([a-z0-9]+)$/i.exec(note.path || "")?.[1] || "md").toLowerCase();
        const icon = ext === "md" ? "📄" : ext === "canvas" ? "🗂" : ext === "pdf" ? "📕" : ext === "docx" || ext === "doc" ? "📘" : ext === "xlsx" || ext === "xls" ? "📗" : ext === "pptx" || ext === "ppt" ? "📙" : "📄";
        return `<span class="syfe-pbrowser__fileicon" data-ext="${esc(ext)}" title=".${esc(ext)}">${icon}</span>`;
    };

    const tagsHtml = (note: PropertyNote, limit: number): string => tagsOf(note, prefs).slice(0, limit)
        .map(t => `<button type="button" class="syfe-pbrowser__tag" data-filter-tag="${esc(t)}" title="按标签搜索">#${esc(t)}</button>`).join("");

    const renderCoverSources = () => {
        coverSrcEl.innerHTML = prefs.coverSources.map((src, idx) => `<div class="syfe-pbrowser__coversrc-row" data-cover-index="${idx}">
            <label><input type="checkbox" data-cover-toggle="${src.type}" ${src.isEnabled ? "checked" : ""}> ${esc(COVER_SOURCE_LABELS[src.type])}</label>
            <button type="button" class="b3-button b3-button--outline" data-cover-move="up" data-cover-index="${idx}" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
            <button type="button" class="b3-button b3-button--outline" data-cover-move="down" data-cover-index="${idx}" ${idx === prefs.coverSources.length - 1 ? "disabled" : ""} title="下移">↓</button>
        </div>`).join("");
        updateCacheInfo();
    };
    renderCoverSources();
    renderViewButtons();
    renderViewOrder();
    applyLayoutClasses();
    syncClockTimer();

    const renderGroupSelect = () => {
        const keep = prefs.activeGroupId || groupEl.value;
        groupEl.innerHTML = `<option value="">筛选组…</option>` + groups.map(g =>
            `<option value="${esc(g.id)}">${g.sticky ? "📌 " : ""}${esc(g.name)} (${g.rules.length})</option>`).join("");
        if (keep && groups.some(g => g.id === keep)) groupEl.value = keep;
        else groupEl.value = "";
    };

    const renderGroupBar = () => {
        if (!groups.length) {
            groupBarEl.innerHTML = "";
            return;
        }
        groupBarEl.innerHTML = groups.map(g => {
            const active = prefs.activeGroupId === g.id;
            return `<div class="syfe-pbrowser__groupchip${active ? " is-active" : ""}${g.sticky ? " is-sticky" : ""}" draggable="true" data-group-id="${esc(g.id)}" title="拖拽排序；点击应用筛选组；📌 固定后切换其他组仍保持生效">
                <button type="button" class="syfe-pbrowser__groupname" data-group-load="${esc(g.id)}">${esc(g.name)} <small>${g.rules.length}</small></button>
                <button type="button" class="syfe-pbrowser__grouppin" data-group-pin="${esc(g.id)}" title="固定筛选组">📌</button>
                <button type="button" class="syfe-pbrowser__groupmove" data-group-up="${esc(g.id)}" title="上移">↑</button>
                <button type="button" class="syfe-pbrowser__groupmove" data-group-down="${esc(g.id)}" title="下移">↓</button>
            </div>`;
        }).join("");
    };

    const rulesOfGroupForSave = (activeId: string): FilterRule[] => {
        const stickyOtherIds = new Set(groups.filter(g => g.sticky && g.id !== activeId).map(g => g.id));
        return prefs.rules
            .filter(r => !(r.sourceGroupId && stickyOtherIds.has(r.sourceGroupId)))
            .map(r => ({...r, id: uid(), sourceGroupId: undefined}));
    };

    /** 按 activeGroup + 所有 sticky 组重算当前生效规则。 */
    const recomputeRulesFromGroups = () => {
        const active = groups.find(g => g.id === prefs.activeGroupId) || null;
        if (!active && !groups.some(g => g.sticky)) {
            prefs.rules = [];
            prefs.activeGroupId = "";
            return;
        }
        const combined: FilterRule[] = [];
        for (const g of groups) {
            if (g.sticky && g.id !== active?.id) {
                for (const r of g.rules) combined.push({...r, id: uid(), sourceGroupId: g.id});
            }
        }
        if (active) {
            for (const r of active.rules) combined.push({...r, id: uid(), sourceGroupId: active.id});
            prefs.logic = active.logic;
        }
        prefs.rules = combined;
        if (!active) prefs.activeGroupId = "";
    };

    const renderRules = () => {
        const rows = prefs.rules.map((rule, idx) => {
            const keyInput = `<input class="b3-text-field syfe-pbrowser__rkey" data-rule-field="key" value="${esc(rule.key)}" placeholder="属性名（留空=任意）" ${rule.type === "property" ? "" : "disabled"} />`;
            const valueInput = `<input class="b3-text-field syfe-pbrowser__rval" data-rule-field="value" value="${esc(rule.value)}" placeholder="${ruleNeedsValue(rule.op) ? "筛选值…" : "（存在/缺失无需值）"}" ${ruleNeedsValue(rule.op) ? "" : "disabled"} />`;
            const missing = rule.type === "property"
                ? `<label class="syfe-pbrowser__rmiss" title="属性不存在或为空时也视为匹配该规则"><input type="checkbox" data-rule-field="matchMissing" ${rule.matchMissing ? "checked" : ""}> 缺失也匹配</label>`
                : "";
            return `<div class="syfe-pbrowser__rule${rule.enabled ? "" : " is-off"}" data-rule-id="${rule.id}">
                <input type="checkbox" data-rule-field="enabled" ${rule.enabled ? "checked" : ""} title="启用/停用规则" />
                <select class="b3-select" data-rule-field="type">${(Object.keys(RULE_TYPE_LABELS) as RuleType[]).map(t => `<option value="${t}" ${rule.type === t ? "selected" : ""}>${RULE_TYPE_LABELS[t]}</option>`).join("")}</select>
                <select class="b3-select" data-rule-field="op">${(Object.keys(RULE_OP_LABELS) as RuleOp[]).map(o => `<option value="${o}" ${rule.op === o ? "selected" : ""}>${RULE_OP_LABELS[o]}</option>`).join("")}</select>
                ${keyInput}${valueInput}${missing}
                <button type="button" class="b3-button b3-button--text syfe-pbrowser__rdup" data-rule-dup="1" title="复制规则">⧉</button>
                <button type="button" class="b3-button b3-button--text syfe-pbrowser__rdel" data-rule-del="1" title="删除规则">×</button>
            </div>`;
        }).join("");
        const stickyCount = groups.filter(g => g.sticky && g.id !== prefs.activeGroupId).length;
        rulesEl.innerHTML = `<div class="syfe-pbrowser__ruleshead">
            <span>高级筛选${stickyCount ? ` · 含 ${stickyCount} 个固定组` : ""}</span>
            <select class="b3-select" id="syfe-pbrowser-logic" title="多条规则的组合逻辑">
                <option value="and" ${prefs.logic === "and" ? "selected" : ""}>全部满足 (AND)</option>
                <option value="or" ${prefs.logic === "or" ? "selected" : ""}>任一满足 (OR)</option>
            </select>
            <span class="syfe-pbrowser__ruleshint">${prefs.rules.length ? `${prefs.rules.length} 条规则 · 按文件名/目录/摘要/标签/属性过滤` : "可添加按文件名、目录、摘要、标签或 frontmatter 属性的筛选规则，支持保存为筛选组。"}</span>
        </div>${rows ? `<div class="syfe-pbrowser__ruleslist">${rows}</div>` : ""}`;
        const logicEl = rulesEl.querySelector("#syfe-pbrowser-logic") as HTMLSelectElement | null;
        if (logicEl) logicEl.value = prefs.logic;
    };

    const renderGrid = (list: PropertyNote[]): string => {
        return `<div class="syfe-pbrowser__grid">${list.map(note => {
            const cover = coverDisplaySrc(note);
            const tags = tagsHtml(note, 4);
            const fields = propertyFieldEntries(note, 3).map(f =>
                `<div class="syfe-pbrowser__field"><button type="button" class="syfe-pbrowser__key" data-filter-prop="${esc(f.key)}" title="按属性搜索">${esc(f.key)}</button><span class="syfe-pbrowser__val" title="${esc(f.value)}">${esc(f.value)}</span></div>`
            ).join("");
            const customs = customTexts(note, prefs).map(c => `<span class="syfe-pbrowser__custom">${esc(c.value)}</span>`).join("");
            const updatedMs = modifiedMs(note, prefs);
            const updated = formatRelativeTime(updatedMs);
            const updatedAbs = formatUpdated(updatedMs);
            return `<div class="syfe-pbrowser__card" role="button" tabindex="0" data-path="${esc(note.path)}" title="${esc(note.path)}">
                <div class="syfe-pbrowser__cover${cover ? "" : " is-empty"}">${renderCover(note, "grid")}</div>
                <div class="syfe-pbrowser__body">
                    <div class="syfe-pbrowser__title">${fileIconHtml(note)}${esc(note.title)}</div>
                    <div class="syfe-pbrowser__path">${esc(propertyFileName(note))}</div>
                    ${note.excerpt ? `<div class="syfe-pbrowser__excerpt">${esc(note.excerpt)}</div>` : ""}
                    ${customs ? `<div class="syfe-pbrowser__customs">${customs}</div>` : ""}
                    <div class="syfe-pbrowser__tags">${tags}</div>
                    <div class="syfe-pbrowser__fields">${fields}</div>
                    <div class="syfe-pbrowser__meta">${esc(propertySubtitle(note))}${updated ? ` · <span class="syfe-pbrowser__time" title="${esc(updatedAbs)}">${esc(updated)}</span>` : ""}</div>
                </div>
            </div>`;
        }).join("")}</div>`;
    };

    const renderList = (list: PropertyNote[]): string => {
        return `<div class="syfe-pbrowser__list">${list.map(note => {
            const updatedMs = modifiedMs(note, prefs);
            const updated = formatRelativeTime(updatedMs);
            const updatedAbs = formatUpdated(updatedMs);
            const tags = prefs.listShowTags ? tagsHtml(note, 6) : "";
            const fields = propertyFieldEntries(note, 4).map(f =>
                `<span class="syfe-pbrowser__kv"><button type="button" class="syfe-pbrowser__key" data-filter-prop="${esc(f.key)}" title="按属性搜索">${esc(f.key)}</button> ${esc(f.value)}</span>`
            ).join("");
            return `<div class="syfe-pbrowser__row" role="button" tabindex="0" data-path="${esc(note.path)}" title="${esc(note.path)}">
                <span class="syfe-pbrowser__rowthumb${coverDisplaySrc(note) ? "" : " is-empty"}">${renderCover(note, "list")}</span>
                <span class="syfe-pbrowser__rowmain">
                    <span class="syfe-pbrowser__rowtitle">${fileIconHtml(note)}${esc(note.title)} <small>${esc(propertyFileName(note))}</small></span>
                    <span class="syfe-pbrowser__rowexcerpt">${esc(note.excerpt || propertySubtitle(note))}</span>
                    <span class="syfe-pbrowser__rowmeta">${tags}${fields}</span>
                </span>
                <span class="syfe-pbrowser__rowdate" title="${esc(updatedAbs)}">${esc(updated)}</span>
            </div>`;
        }).join("")}</div>`;
    };

    const tableColumns = (): string[] => {
        const keys: string[] = [];
        for (const p of properties) {
            if (keys.length >= 6) break;
            if (["title", "tags", "created", "updated", "date"].includes(p.key.toLowerCase())) continue;
            keys.push(p.key);
        }
        return keys;
    };

    const renderTable = (list: PropertyNote[]): string => {
        const cols = tableColumns();
        const customCols = [prefs.custom1, prefs.custom2, prefs.custom3].filter(Boolean);
        const head = `<tr><th>标题</th><th>路径</th><th>标签</th>${cols.map(k => `<th>${esc(k)}</th>`).join("")}${customCols.map(k => `<th>${esc(k)}</th>`).join("")}<th>更新时间</th></tr>`;
        const rows = list.map(note => {
            const tMs = modifiedMs(note, prefs);
            return `<tr data-path="${esc(note.path)}" title="${esc(note.path)}">
            <td class="syfe-pbrowser__ttl">${fileIconHtml(note)}${esc(note.title)}</td>
            <td class="syfe-pbrowser__tpath">${esc(note.path)}</td>
            <td>${tagsOf(note, prefs).slice(0, 5).map(t => `<button type="button" class="syfe-pbrowser__tag" data-filter-tag="${esc(t)}">#${esc(t)}</button>`).join(" ")}</td>
            ${cols.map(k => `<td>${esc(formatPropertyValue(note, k))}</td>`).join("")}
            ${customCols.map(k => `<td>${esc(note.fields[k] || "")}</td>`).join("")}
            <td class="syfe-pbrowser__tdate" title="${esc(formatUpdated(tMs))}">${esc(formatRelativeTime(tMs))}</td>
        </tr>`;
        }).join("");
        return `<div class="syfe-pbrowser__tablewrap"><table class="syfe-pbrowser__table"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
    };

    const currentFeedClamp = (): number => {
        const w = contentEl.clientWidth || 760;
        if (w < 520) return prefs.feedClampSmall;
        if (w < 820) return prefs.feedClampMedium;
        return prefs.feedClampLarge;
    };

    const renderFeed = (list: PropertyNote[]): string => {
        const clamp = currentFeedClamp();
        const collapseClass = prefs.feedCollapse === "no-new-lines" ? "is-single" : "is-compact";
        return `<div class="syfe-pbrowser__feed">${list.map(note => {
            const updatedMs = modifiedMs(note, prefs);
            const updated = formatRelativeTime(updatedMs);
            const updatedAbs = formatUpdated(updatedMs);
            const tags = tagsHtml(note, 12);
            const fields = propertyFieldEntries(note, 6).map(f =>
                `<div class="syfe-pbrowser__field"><button type="button" class="syfe-pbrowser__key" data-filter-prop="${esc(f.key)}" title="按属性搜索">${esc(f.key)}</button><span class="syfe-pbrowser__val" title="${esc(f.value)}">${esc(f.value)}</span></div>`
            ).join("");
            const feedContent = feedTextOf(note, prefs);
            return `<article class="syfe-pbrowser__feedcard" data-path="${esc(note.path)}">
                ${coverDisplaySrc(note) ? `<div class="syfe-pbrowser__feedcover"><img class="syfe-pbrowser__coverimg${coverFitOf(note, prefs) === "contain" ? " is-contain" : ""}" src="${esc(coverDisplaySrc(note))}" alt="" data-letter="${coverLetter(note)}" data-cover-kind="feed"></div>` : ""}
                <div class="syfe-pbrowser__feedbody">
                    <button type="button" class="syfe-pbrowser__feedopen" data-path="${esc(note.path)}">${fileIconHtml(note)}${esc(note.title)}</button>
                    <div class="syfe-pbrowser__feedmeta">${esc(propertySubtitle(note))} · ${esc(propertyFileName(note))}${updated ? ` · <span class="syfe-pbrowser__time" title="${esc(updatedAbs)}">${esc(updated)}</span>` : ""}</div>
                    <div class="syfe-pbrowser__feedexcerpt ${collapseClass}" style="-webkit-line-clamp:${clamp};--syfe-feed-clamp:${clamp}">${esc(feedContent || "（无正文）")}</div>
                    <div class="syfe-pbrowser__tags">${tags}</div>
                    ${fields ? `<div class="syfe-pbrowser__fields syfe-pbrowser__fields--feed">${fields}</div>` : ""}
                </div>
            </article>`;
        }).join("")}</div>`;
    };

    const renderResults = () => {
        const needle = searchEl.value.trim().toLowerCase();
        const valueNeedle = valueEl.value.trim().toLowerCase();
        let list = allNotes.filter(note => {
            if (prefs.onlyProps && !Object.keys(note.fields).length) return false;
            if (needle) {
                const hay = [note.title, note.path, note.excerpt, note.bodyText || "", ...tagsOf(note, prefs), ...Object.keys(note.fields), ...Object.values(note.fields)].join("\n").toLowerCase();
                if (!hay.includes(needle)) return false;
            }
            if (valueNeedle) {
                if (propertyKey) {
                    if (!formatPropertyValue(note, propertyKey).toLowerCase().includes(valueNeedle)) return false;
                } else {
                    const hay = Object.values(note.fields).join("\n").toLowerCase();
                    if (!hay.includes(valueNeedle)) return false;
                }
            }
            return matchRules(note, prefs.rules, prefs.logic, prefs);
        });
        const dir = prefs.dir === "asc" ? 1 : -1;
        list = [...list].sort((a, b) => {
            let cmp = 0;
            if (prefs.sort === "title") cmp = a.title.localeCompare(b.title, "zh-CN");
            else if (prefs.sort === "path") cmp = a.path.localeCompare(b.path, "zh-CN");
            else if (prefs.sort === "created") cmp = createdMs(a, prefs) - createdMs(b, prefs);
            else if (prefs.sort === "random") cmp = hashString(a.path, randomSeed) - hashString(b.path, randomSeed);
            else cmp = modifiedMs(a, prefs) - modifiedMs(b, prefs);
            if (cmp === 0) cmp = a.path.localeCompare(b.path, "zh-CN");
            return prefs.sort === "random" ? cmp : cmp * dir;
        });
        const total = list.length;
        const pages = Math.max(1, Math.ceil(total / prefs.pageSize));
        if (page >= pages) page = pages - 1;
        if (page < 0) page = 0;
        const start = page * prefs.pageSize;
        const shown = list.slice(start, start + prefs.pageSize);
        contentEl.className = `syfe-pbrowser__content syfe-pbrowser__content--${prefs.view}`;
        contentEl.dataset.titleWrapping = prefs.titleWrapping;
        if (!total) {
            contentEl.innerHTML = `<div class="syfe-pbrowser__empty">没有匹配的笔记。可以调整搜索/筛选规则，或为 Markdown 添加 YAML frontmatter，例如 <code>status: reading</code>。</div>`;
        } else if (prefs.view === "list") {
            contentEl.innerHTML = renderList(shown);
        } else if (prefs.view === "table") {
            contentEl.innerHTML = renderTable(shown);
        } else if (prefs.view === "feed") {
            contentEl.innerHTML = renderFeed(shown);
        } else {
            contentEl.innerHTML = renderGrid(shown);
        }
        pagerEl.innerHTML = total > prefs.pageSize
            ? `<button class="b3-button b3-button--outline" id="syfe-pbrowser-prev" ${page <= 0 ? "disabled" : ""}>上一页</button>
               <span>第 ${page + 1} / ${pages} 页 · 共 ${total} 条（每页 ${prefs.pageSize}）</span>
               <button class="b3-button b3-button--outline" id="syfe-pbrowser-next" ${page >= pages - 1 ? "disabled" : ""}>下一页</button>`
            : (total ? `<span>共 ${total} 条</span>` : "");
        const bits = [`匹配 ${total} 篇`, `扫描 ${scanned} 个 Markdown`];
        if (properties.length) bits.push(`属性 ${properties.length} 个`);
        if (skipped) bits.push(`跳过 ${skipped} 篇`);
        if (truncated) bits.push(`已达 ${scanned} 文件上限`);
        statsEl.textContent = bits.join(" · ");
        bindPager();
    };

    const bindPager = () => {
        pagerEl.querySelector("#syfe-pbrowser-prev")?.addEventListener("click", () => {
            page = Math.max(0, page - 1);
            renderResults();
        });
        pagerEl.querySelector("#syfe-pbrowser-next")?.addEventListener("click", () => {
            page += 1;
            renderResults();
        });
    };

    const reload = async (force = false) => {
        if (force) invalidatePropertyScan();
        if (loading) return;
        loading = true;
        reloadBtn.disabled = true;
        statsEl.textContent = "正在扫描 Markdown 属性…";
        contentEl.innerHTML = `<div class="syfe-pbrowser__empty">读取 Markdown 与 frontmatter 中…</div>`;
        pagerEl.innerHTML = "";
        try {
            const result = await scanPropertyNotesCached((done, total) => {
                if (total > 0) statsEl.textContent = `正在读取 ${done}/${total}…`;
            });
            allNotes = result.notes;
            properties = result.properties;
            scanned = result.scanned;
            skipped = result.skipped;
            truncated = result.truncated;
            const keep = propertyKey;
            propertyKey = properties.some(p => p.key === keep) ? keep : "";
            propEl.innerHTML = `<option value="">全部属性</option>` + properties.map(p =>
                `<option value="${esc(p.key)}">${esc(p.key)} (${p.count})</option>`
            ).join("");
            propEl.value = propertyKey;
            page = 0;
            renderGroupSelect();
            renderGroupBar();
            renderResults();
        } catch (e) {
            statsEl.textContent = `扫描失败：${(e as Error)?.message || String(e)}`;
            contentEl.innerHTML = `<div class="syfe-pbrowser__empty">无法读取属性。请确认工作空间里有 Markdown 文件。</div>`;
        } finally {
            loading = false;
            reloadBtn.disabled = false;
        }
    };

    // 顶部动作
    searchEl.addEventListener("input", () => { page = 0; renderResults(); });
    valueEl.addEventListener("input", () => { page = 0; renderResults(); });
    viewsEl.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement).closest("[data-view]") as HTMLElement | null;
        if (!btn) return;
        const next = btn.dataset.view as ViewMode;
        if (!next || !VIEW_LABELS[next]) return;
        prefs.view = next;
        persist();
        viewsEl.querySelectorAll<HTMLElement>("[data-view]").forEach(el => el.classList.toggle("is-active", el.dataset.view === next));
        page = 0;
        renderResults();
    });
    sortEl.addEventListener("change", () => {
        prefs.sort = sortEl.value as PbsPrefs["sort"];
        if (prefs.sort === "random") randomSeed = Date.now();
        persist();
        page = 0;
        renderResults();
    });
    dirEl.addEventListener("click", () => {
        prefs.dir = prefs.dir === "asc" ? "desc" : "asc";
        dirEl.textContent = prefs.dir === "asc" ? "↑" : "↓";
        persist();
        page = 0;
        renderResults();
    });
    pageSizeEl.addEventListener("change", () => {
        const n = Number(pageSizeEl.value) || 24;
        prefs.pageSize = PAGE_SIZES.includes(n) ? n : 24;
        persist();
        page = 0;
        renderResults();
    });
    onlyPropsEl.addEventListener("change", () => {
        prefs.onlyProps = onlyPropsEl.checked;
        persist();
        page = 0;
        renderResults();
    });
    propEl.addEventListener("change", () => {
        propertyKey = propEl.value;
        valueEl.placeholder = propertyKey ? `${propertyKey} 包含…` : "任意属性值包含…";
        page = 0;
        renderResults();
    });
    reloadBtn.addEventListener("click", () => void reload(true));

    // 设置面板
    settingsBtn.addEventListener("click", () => {
        settingsEl.hidden = !settingsEl.hidden;
        settingsBtn.classList.toggle("is-active", !settingsEl.hidden);
        if (!settingsEl.hidden) renderCoverSources();
    });
    filterToggleBtn.addEventListener("click", () => {
        prefs.collapseFilters = !prefs.collapseFilters;
        persist();
        applyLayoutClasses();
    });
    settingsEl.addEventListener("change", (e) => {
        const target = e.target as HTMLInputElement | HTMLSelectElement;
        if (target.dataset.coverToggle !== undefined) {
            const src = prefs.coverSources.find(s => s.type === target.dataset.coverToggle);
            if (src) {
                src.isEnabled = (target as HTMLInputElement).checked;
                persist();
                page = 0;
                renderResults();
            }
            return;
        }
        const key = target.dataset.setting as keyof PbsPrefs | undefined;
        if (!key) return;
        if (target instanceof HTMLInputElement && target.type === "checkbox") {
            (prefs as any)[key] = target.checked;
        } else if (["feedClampSmall", "feedClampMedium", "feedClampLarge"].includes(String(key))) {
            const n = Math.max(1, Math.min(30, Math.round(Number(target.value) || 1)));
            (prefs as any)[key] = n;
            target.value = String(n);
        } else {
            (prefs as any)[key] = target.value;
        }
        persist();
        applyLayoutClasses();
        if (key === "enableClockUpdates") syncClockTimer();
        if (key === "filterGroupsWrap") renderGroupBar();
        if (key === "showSearchFilter" && !prefs.showSearchFilter) searchEl.value = "";
        if (key === "showSortFilter") { sortEl.value = prefs.sort; }
        page = 0;
        renderResults();
    });
    viewOrderEl.addEventListener("change", (e) => {
        const target = e.target as HTMLInputElement;
        const view = target.dataset.viewEnabled as ViewMode | undefined;
        if (!view || !VIEW_KEYS.includes(view)) return;
        if (target.checked) {
            prefs.disabledViews = prefs.disabledViews.filter(v => v !== view);
        } else {
            const enabled = enabledViews();
            if (enabled.length <= 1 && enabled.includes(view)) {
                target.checked = true;
                statusText("至少保留一个视图");
                return;
            }
            if (!prefs.disabledViews.includes(view)) prefs.disabledViews.push(view);
            if (prefs.view === view) prefs.view = enabledViews()[0] || "grid";
        }
        persist();
        renderViewButtons();
        renderViewOrder();
        page = 0;
        renderResults();
    });
    viewOrderEl.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement).closest("[data-view-move]") as HTMLElement | null;
        if (!btn) return;
        const key = btn.dataset.viewKey as ViewMode | undefined;
        const idx = key ? prefs.viewOrder.indexOf(key) : -1;
        if (!key || idx < 0) return;
        const to = btn.dataset.viewMove === "up" ? idx - 1 : idx + 1;
        if (to < 0 || to >= prefs.viewOrder.length) return;
        const arr = prefs.viewOrder;
        [arr[idx], arr[to]] = [arr[to], arr[idx]];
        persist();
        renderViewOrder();
        renderViewButtons();
        page = 0;
        renderResults();
    });
    // 视图顺序拖拽排序（参考 vault-explorer 设置页拖拽手柄；↑/↓ 按钮保留可用）
    let dragViewKey: ViewMode | null = null;
    const clearViewDragMarks = () => {
        viewOrderEl.querySelectorAll(".is-dragging, .is-drag-over").forEach(el => el.classList.remove("is-dragging", "is-drag-over"));
    };
    viewOrderEl.addEventListener("dragstart", (e) => {
        const handle = (e.target as HTMLElement).closest("[data-view-drag]") as HTMLElement | null;
        if (!handle) return;
        const key = handle.dataset.viewDrag as ViewMode | undefined;
        if (!key || !VIEW_KEYS.includes(key)) return;
        dragViewKey = key;
        const row = handle.closest("[data-view-row]") as HTMLElement | null;
        row?.classList.add("is-dragging");
        if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", key);
        }
    });
    viewOrderEl.addEventListener("dragover", (e) => {
        if (!dragViewKey) return;
        const row = (e.target as HTMLElement).closest("[data-view-row]") as HTMLElement | null;
        if (!row) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        viewOrderEl.querySelectorAll(".is-drag-over").forEach(el => { if (el !== row) el.classList.remove("is-drag-over"); });
        row.classList.add("is-drag-over");
    });
    viewOrderEl.addEventListener("dragleave", (e) => {
        const row = (e.target as HTMLElement).closest("[data-view-row]") as HTMLElement | null;
        if (row && !row.contains(e.relatedTarget as Node | null)) row.classList.remove("is-drag-over");
    });
    viewOrderEl.addEventListener("drop", (e) => {
        const row = (e.target as HTMLElement).closest("[data-view-row]") as HTMLElement | null;
        if (!row || !dragViewKey) return;
        e.preventDefault();
        const from = dragViewKey;
        const to = row.dataset.viewRow as ViewMode | undefined;
        dragViewKey = null;
        clearViewDragMarks();
        if (!to || from === to) return;
        const arr = prefs.viewOrder;
        const fromIdx = arr.indexOf(from);
        const toIdx = arr.indexOf(to);
        if (fromIdx < 0 || toIdx < 0) return;
        const [moved] = arr.splice(fromIdx, 1);
        arr.splice(toIdx, 0, moved);
        persist();
        renderViewOrder();
        renderViewButtons();
        page = 0;
        renderResults();
        statusText(`已调整视图顺序：${VIEW_LABELS[from]} → ${VIEW_LABELS[to]} 位置`);
    });
    viewOrderEl.addEventListener("dragend", () => {
        dragViewKey = null;
        clearViewDragMarks();
    });
    coverSrcEl.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement).closest("[data-cover-move]") as HTMLElement | null;
        if (!btn) return;
        const idx = Number(btn.dataset.coverIndex);
        if (!Number.isFinite(idx) || !prefs.coverSources[idx]) return;
        const to = btn.dataset.coverMove === "up" ? idx - 1 : idx + 1;
        if (to < 0 || to >= prefs.coverSources.length) return;
        const arr = prefs.coverSources;
        [arr[idx], arr[to]] = [arr[to], arr[idx]];
        persist();
        renderCoverSources();
        page = 0;
        renderResults();
    });
    (settingsEl.querySelector("#syfe-pbrowser-clear-cache") as HTMLElement | null)?.addEventListener("click", () => {
        smiCache = {};
        smiFailed.clear();
        try { localStorage.removeItem(SMI_CACHE_KEY); } catch { /* ignore */ }
        updateCacheInfo();
        statusText("已清除外部图片缓存");
        renderResults();
    });

    // 高级筛选规则
    addRuleBtn.addEventListener("click", () => {
        prefs.rules.push({id: uid(), enabled: true, type: "property", op: "contains", key: "", value: "", matchMissing: false, sourceGroupId: prefs.activeGroupId || undefined});
        persist();
        renderRules();
        renderResults();
    });
    rulesEl.addEventListener("input", (e) => {
        const target = e.target as HTMLInputElement;
        if (target.id === "syfe-pbrowser-logic") return;
        const row = target.closest("[data-rule-id]") as HTMLElement | null;
        const rule = prefs.rules.find(r => r.id === row?.dataset.ruleId);
        if (!rule) return;
        const field = target.dataset.ruleField;
        if (field === "value") rule.value = target.value;
        else if (field === "key") rule.key = target.value;
        persist();
        page = 0;
        renderResults();
    });
    rulesEl.addEventListener("change", (e) => {
        const target = e.target as HTMLInputElement | HTMLSelectElement;
        if (target.id === "syfe-pbrowser-logic") {
            prefs.logic = (target as HTMLSelectElement).value === "or" ? "or" : "and";
            persist();
            page = 0;
            renderResults();
            return;
        }
        const row = target.closest("[data-rule-id]") as HTMLElement | null;
        const rule = prefs.rules.find(r => r.id === row?.dataset.ruleId);
        if (!rule) return;
        const field = target.dataset.ruleField;
        if (field === "enabled") rule.enabled = (target as HTMLInputElement).checked;
        else if (field === "matchMissing") rule.matchMissing = (target as HTMLInputElement).checked;
        else if (field === "type") {
            rule.type = (target as HTMLSelectElement).value as RuleType;
            if (rule.type !== "property") {
                rule.key = "";
                rule.matchMissing = false;
            }
            persist();
            renderRules();
        } else if (field === "op") {
            rule.op = (target as HTMLSelectElement).value as RuleOp;
            persist();
            renderRules();
        } else if (field === "key") {
            rule.key = (target as HTMLInputElement).value;
        } else if (field === "value") {
            rule.value = (target as HTMLInputElement).value;
        }
        persist();
        page = 0;
        renderResults();
    });
    rulesEl.addEventListener("click", (e) => {
        const dup = (e.target as HTMLElement).closest("[data-rule-dup]") as HTMLElement | null;
        if (dup) {
            const row = dup.closest("[data-rule-id]") as HTMLElement | null;
            const idx = prefs.rules.findIndex(r => r.id === row?.dataset.ruleId);
            if (idx >= 0) {
                const copy = {...prefs.rules[idx], id: uid()};
                prefs.rules.splice(idx + 1, 0, copy);
                persist();
                renderRules();
                page = 0;
                renderResults();
                statusText("已复制筛选规则");
            }
            return;
        }
        const del = (e.target as HTMLElement).closest("[data-rule-del]") as HTMLElement | null;
        if (!del) return;
        const row = del.closest("[data-rule-id]") as HTMLElement | null;
        prefs.rules = prefs.rules.filter(r => r.id !== row?.dataset.ruleId);
        persist();
        renderRules();
        page = 0;
        renderResults();
    });

    // 筛选组
    groupEl.addEventListener("change", () => {
        prefs.activeGroupId = groupEl.value;
        recomputeRulesFromGroups();
        persist();
        renderRules();
        renderGroupBar();
        renderGroupSelect();
        page = 0;
        renderResults();
    });
    groupBarEl.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        const pin = target.closest("[data-group-pin]") as HTMLElement | null;
        if (pin) {
            const g = groups.find(x => x.id === pin.dataset.groupPin);
            if (g) {
                g.sticky = !g.sticky;
                saveGroups();
                recomputeRulesFromGroups();
                persist();
                renderRules();
                renderGroupBar();
                renderGroupSelect();
                page = 0;
                renderResults();
                statusText(g.sticky ? `已固定筛选组「${g.name}」，切换其他组时仍保持生效` : `已取消固定「${g.name}」`);
            }
            return;
        }
        const up = target.closest("[data-group-up]") as HTMLElement | null;
        const down = target.closest("[data-group-down]") as HTMLElement | null;
        const moveId = up?.dataset.groupUp || down?.dataset.groupDown;
        if (moveId) {
            const idx = groups.findIndex(g => g.id === moveId);
            const to = up ? idx - 1 : idx + 1;
            if (idx >= 0 && to >= 0 && to < groups.length) {
                [groups[idx], groups[to]] = [groups[to], groups[idx]];
                saveGroups();
                renderGroupBar();
                renderGroupSelect();
            }
            return;
        }
        const load = target.closest("[data-group-load]") as HTMLElement | null;
        if (load) {
            const id = load.dataset.groupLoad || "";
            prefs.activeGroupId = prefs.activeGroupId === id ? "" : id;
            recomputeRulesFromGroups();
            persist();
            renderRules();
            renderGroupBar();
            renderGroupSelect();
            page = 0;
            renderResults();
        }
    });
    let dragGroupId = "";
    groupBarEl.addEventListener("dragstart", (e) => {
        const chip = (e.target as HTMLElement).closest("[data-group-id]") as HTMLElement | null;
        if (!chip) return;
        dragGroupId = chip.dataset.groupId || "";
        try { e.dataTransfer?.setData("text/plain", dragGroupId); } catch { /* ignore */ }
    });
    groupBarEl.addEventListener("dragover", (e) => {
        if (!dragGroupId) return;
        e.preventDefault();
    });
    groupBarEl.addEventListener("drop", (e) => {
        e.preventDefault();
        const target = (e.target as HTMLElement).closest("[data-group-id]") as HTMLElement | null;
        const targetId = target?.dataset.groupId || "";
        if (!dragGroupId || !targetId || dragGroupId === targetId) {
            dragGroupId = "";
            return;
        }
        const from = groups.findIndex(g => g.id === dragGroupId);
        const to = groups.findIndex(g => g.id === targetId);
        if (from >= 0 && to >= 0) {
            const [moved] = groups.splice(from, 1);
            groups.splice(to, 0, moved);
            saveGroups();
            renderGroupBar();
            renderGroupSelect();
        }
        dragGroupId = "";
    });
    saveGroupBtn.addEventListener("click", async () => {
        const name = await promptDialog("保存筛选组名称", "");
        const clean = name?.trim();
        if (!clean) return;
        const activeId = prefs.activeGroupId;
        const existing = (activeId ? groups.find(g => g.id === activeId) : null) || groups.find(g => g.name === clean);
        const group: FilterGroup = existing || {
            id: uid(),
            name: clean,
            logic: prefs.logic,
            rules: [],
            sticky: false,
        };
        group.name = clean;
        group.logic = prefs.logic;
        group.rules = rulesOfGroupForSave(group.id);
        if (!existing) groups.push(group);
        prefs.activeGroupId = group.id;
        saveGroups();
        renderGroupSelect();
        renderGroupBar();
        renderRules();
        groupEl.value = group.id;
        statusText(`已保存筛选组：${clean}`);
    });
    delGroupBtn.addEventListener("click", () => {
        const id = groupEl.value;
        if (!id) return;
        const idx = groups.findIndex(g => g.id === id);
        const g = groups[idx];
        if (!g || !window.confirm(`删除筛选组「${g.name}」？`)) return;
        groups.splice(idx, 1);
        if (prefs.activeGroupId === id) prefs.activeGroupId = "";
        recomputeRulesFromGroups();
        persist();
        saveGroups();
        renderGroupSelect();
        renderGroupBar();
        renderRules();
        groupEl.value = "";
        page = 0;
        renderResults();
    });

    // 内容点击打开 / 标签与属性点击搜索 / 卡片右键菜单 / 图片加载失败回退字母
    const coverFitWrites = new Set<string>();
    const setCoverFitFrontmatter = async (path: string, fit: "cover" | "contain") => {
        if (!/\.md$/i.test(path) || coverFitWrites.has(path)) return;
        coverFitWrites.add(path);
        const propertyName = (prefs.coverFitProp || "image-fit").trim() || "image-fit";
        const label = fit === "contain" ? "完整显示 (contain)" : "裁剪填满 (cover)";
        try {
            const oldText = await readTextFile(path);
            const nextText = setFrontmatterProperty(oldText, propertyName, fit);
            await writeFile(path, nextText);
            const note = allNotes.find(n => n.path === path);
            if (note) note.fields[propertyName] = fit;
            let removedOverride = false;
            if (Object.prototype.hasOwnProperty.call(prefs.coverFitOverrides, path)) {
                delete prefs.coverFitOverrides[path];
                removedOverride = true;
                persist();
            }
            invalidatePropertyScan();
            renderResults();
            statusText(`已写入 frontmatter「${propertyName}」：${label}${removedOverride ? "（已移除旧的本地覆盖）" : ""}`);
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            statusText(`写入封面适配失败：${msg}`);
            showMessage(`写入封面适配失败：${msg}`, 4000, "error");
        } finally {
            coverFitWrites.delete(path);
        }
    };
    const deleteNoteByPath = async (path: string, title: string) => {
        try {
            await deleteToTrash(path, false);
            statusText(`已移入回收站：${title}`);
            await reload(true);
        } catch (e) {
            showMessage(`删除失败：${(e as Error)?.message || String(e)}`, 4000, "error");
        }
    };
    const openCardContextMenu = (x: number, y: number, path: string) => {
        const note = allNotes.find(n => n.path === path);
        const title = note?.title || propertyFileName({path} as PropertyNote) || path;
        const menu = new Menu();
        menu.addItem({
            icon: "iconOpen",
            label: "在新标签页打开",
            click: () => {
                if (typeof plugin?.openFileNewTab === "function") plugin.openFileNewTab(path);
                else if (typeof plugin?.openFile === "function") plugin.openFile(path);
                statusText(`已在新标签页打开：${title}`);
            },
        });
        menu.addItem({
            icon: "iconOpen",
            label: "在右侧分栏打开",
            click: () => {
                if (typeof plugin?.openFileSplit === "function") plugin.openFileSplit(path, "right");
                else if (typeof plugin?.openFile === "function") plugin.openFile(path);
                statusText(`已在右侧分栏打开：${title}`);
            },
        });
        if (/\.md$/i.test(path)) {
            menu.addItem({
                icon: "iconOpen",
                label: "在新窗口打开原始 Markdown",
                click: () => {
                    void (async () => {
                        const res = await openRawMarkdownWindow(path, title);
                        if (!res.ok) {
                            showMessage(`新窗口打开失败：${res.error || "未知错误"}，已改为新标签页打开`, 3200, "info");
                            if (typeof plugin?.openFileNewTab === "function") plugin.openFileNewTab(path);
                            else if (typeof plugin?.openFile === "function") plugin.openFile(path);
                            statusText(`已在新标签页打开：${title}`);
                            return;
                        }
                        statusText(res.reused ? `已聚焦原始 Markdown 窗口：${title}` : `已在新窗口打开原始 Markdown：${title}`);
                    })();
                },
            });
            menu.addSeparator();
            const currentFit = note ? coverFitOf(note, prefs) : (prefs.coverFitOverrides[path] || prefs.coverImageFit);
            menu.addItem({
                icon: "iconImage",
                label: `${currentFit === "cover" ? "✓ " : ""}封面：裁剪填满 (cover)`,
                click: () => void setCoverFitFrontmatter(path, "cover"),
            });
            menu.addItem({
                icon: "iconFullscreen",
                label: `${currentFit === "contain" ? "✓ " : ""}封面：完整显示 (contain)`,
                click: () => void setCoverFitFrontmatter(path, "contain"),
            });
        }
        menu.addSeparator();
        menu.addItem({
            icon: "iconTrashcan",
            label: "删除文件（移入回收站）",
            click: () => {
                const run = () => void deleteNoteByPath(path, title);
                if (prefs.confirmBeforeDelete) {
                    confirm("⚠️ 删除文件", `确定把「${title}」移入回收站吗？`, run, () => {});
                } else {
                    run();
                }
            },
        });
        menu.open({x, y});
    };
    contentEl.addEventListener("contextmenu", (e) => {
        const el = (e.target as HTMLElement).closest("[data-path]") as HTMLElement | null;
        const path = el?.dataset.path;
        if (!path) return;
        e.preventDefault();
        e.stopPropagation();
        openCardContextMenu(e.clientX, e.clientY, path);
    });
    contentEl.addEventListener("click", (e) => {
        const filterTag = (e.target as HTMLElement).closest("[data-filter-tag]") as HTMLElement | null;
        if (filterTag) {
            e.preventDefault();
            e.stopPropagation();
            const tag = filterTag.dataset.filterTag || "";
            searchEl.value = tag;
            page = 0;
            renderResults();
            searchEl.focus();
            statusText(`已按标签「#${tag}」搜索`);
            return;
        }
        const filterProp = (e.target as HTMLElement).closest("[data-filter-prop]") as HTMLElement | null;
        if (filterProp) {
            e.preventDefault();
            e.stopPropagation();
            const key = filterProp.dataset.filterProp || "";
            searchEl.value = key;
            page = 0;
            renderResults();
            searchEl.focus();
            statusText(`已按属性「${key}」搜索`);
            return;
        }
        const el = (e.target as HTMLElement).closest("[data-path]") as HTMLElement | null;
        const path = el?.dataset.path;
        if (path && plugin?.openFile) {
            plugin.openFile(path);
            dialog.destroy();
        }
    });
    dialog.element.addEventListener("error", (e) => {
        const img = e.target as HTMLImageElement | null;
        if (!img || !img.classList?.contains("syfe-pbrowser__coverimg")) return;
        const parent = img.parentElement;
        const letterText = img.dataset.letter || "?";
        img.remove();
        if (parent) {
            parent.classList.add("is-empty");
            if (!parent.querySelector(".syfe-pbrowser__letter")) {
                const span = document.createElement("span");
                span.className = "syfe-pbrowser__letter";
                span.textContent = letterText;
                parent.appendChild(span);
            }
        }
    }, true);
    contentEl.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !contentEl.contains(active)) return;
        const focusables = Array.from(contentEl.querySelectorAll<HTMLElement>("[data-path]"));
        const i = focusables.indexOf(active);
        if (i < 0) return;
        const next = focusables[i + (e.key === "ArrowRight" ? 1 : -1)];
        if (next) {
            e.preventDefault();
            next.focus();
        }
    });

    // 状态提示（底部统计临时覆盖）
    const statusText = (text: string) => {
        statsEl.textContent = text;
        showMessage(text, 1800, "info");
    };

    renderRules();
    renderGroupSelect();
    renderGroupBar();
    void reload();
}