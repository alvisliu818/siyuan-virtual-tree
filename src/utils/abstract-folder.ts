// 虚拟文件夹（Abstract Folder 的思源完整移植）数据层。
//
// 与 Obsidian 版的根本差别：思源没有 YAML frontmatter 作为文档属性，文档属性
// 存在 blocks.ial 的 custom-* 里（例如 custom-parent="[...](siyuan://blocks/id)"）。
// 这里直接查询 blocks 表，解析文档属性，构建支持多父级、循环检测、未解析引用、
// 隐藏节点、分组、排序指标与关系写回的图。
//
// 文档始终留在原位置；树只是属性关系的投影，不做物理移动（转换工具除外）。
import {
    createDocWithMd,
    flushTransaction,
    getBlockAttrs,
    lsNotebooks,
    moveDocsByID,
    querySQL,
    removeDocByID,
    renameDocByID,
    setBlockAttrs,
} from "../api/file";
import {formatLink, parsePropValue} from "../doc-properties/link";
import {saveConfig} from "./config";

export type VirtualSortKey = "name" | "updated" | "created" | "thermal" | "rot" | "gravity";
export type VirtualSortOrder = "asc" | "desc";
export type VirtualViewStyle = "tree" | "column";

export interface VirtualFolderGroup {
    id: string;
    name: string;
    roots: string[];
    sortKey?: VirtualSortKey;
    sortOrder?: VirtualSortOrder;
    viewStyle?: VirtualViewStyle;
}

export interface VirtualFolderSettings {
    parentProps: string[];
    childProps: string[];
    /** 父文档用于提供父级标识值的属性名（默认 tags）：子文档 parent 值可匹配父文档这些属性的值 */
    parentKeyProps: string[];
    showAliases: boolean;
    relatedOnly: boolean;
    viewStyle: VirtualViewStyle;
    sortKey: VirtualSortKey;
    sortOrder: VirtualSortOrder;
    foldersFirst: boolean;
    rainbowIndents: boolean;
    showIcons: boolean;
    showHidden: boolean;
    conflictStyle: "parent" | "path";
    excludedPaths: string[];
    maxDocs: number;
    /** 工具栏收起后，指针在顶部停留多久展开（毫秒）；0 = 立即 */
    barHoverDelayMs: number;
    /** 工具栏是否自动隐藏（默认隐藏，指针在顶部停留才展开）；false = 常显 */
    barAutoHide: boolean;
    groups: VirtualFolderGroup[];
    /** 切换文档时自动展开祖先并定位高亮当前文档 */
    autoRevealActive: boolean;
    /** 记住并恢复展开/折叠状态；关闭后每次打开按默认展开兄弟 */
    rememberExpanded: boolean;
    /** 彩虹缩进调色板：classic / pastel / neon */
    rainbowPalette: "classic" | "pastel" | "neon";
    /** 同级条目按顺序轮换缩进颜色，而不是只按深度着色 */
    perItemColors: boolean;
    /** 启动时自动打开虚拟文件夹侧栏 */
    startupOpen: boolean;
    /** 侧栏停靠位置：left / right（改变后需重载插件） */
    openSide: "left" | "right";
    /** 诊断导出时匿名化路径/标题/别名（默认开启） */
    anonymizeDebugExport: boolean;
    /** 打开文档时自动展开它的直接子级 */
    autoExpandChildren: boolean;
    /** 定位当前文档时自动滚动到可见 */
    autoScrollToActiveFile: boolean;
    /** 拖放到目标文档后自动展开目标 */
    expandTargetFolderOnDrop: boolean;
    /** 显示循环引用提示区 */
    showCycleWarning: boolean;
    /** 从这些 custom 属性读取创建/更新时间（逗号分隔） */
    customCreatedDateProperties: string[];
    customModifiedDateProperties: string[];
    /** 显示名优先级：aliases / title / basename / 任意属性名 */
    displayNameOrder: string[];
    /** 搜索命中时附带其子级 / 父级 */
    searchShowChildren: boolean;
    searchShowParents: boolean;
    /** 工具栏按钮显隐与搜索框显隐 */
    showViewStyleToggle: boolean;
    showFocusActiveFileButton: boolean;
    showConversionButton: boolean;
    showCollapseAllButton: boolean;
    showExpandAllButton: boolean;
    showSortButton: boolean;
    showFilterButton: boolean;
    showGroupButton: boolean;
    showCreateNoteButton: boolean;
    showSearchHeader: boolean;
    /** 菜单/下拉中名称最大长度，0 = 不截断 */
    maxMenuNameLength: number;
    /** 重名时追加父级/最高祖先名称的形式 */
    namingConflictStrategy: "parent" | "ancestor" | "none";
    namingConflictSeparator: "-" | "brackets";
    namingConflictOrder: "parent-first" | "name-first";
    /** 新建根文档时的默认路径前缀（如 notes/new） */
    defaultNewNotePath: string;
}

export interface VirtualFolderNode {
    id: string;
    title: string;
    rawTitle: string;
    alias: string[];
    name: string;
    hpath: string;
    path: string;
    box: string;
    notebook: string;
    parentIdPhysical: string;
    icon: string;
    createdMs: number;
    updatedMs: number;
    attrs: Record<string, string>;
    tags: string[];
    hidden: boolean;
    parents: string[];
    children: string[];
}

export interface VirtualFolderEdge {
    parentId: string;
    childId: string;
    source: "parent" | "child" | "both";
}

export interface VirtualUnresolvedRef {
    from: string;
    fromTitle: string;
    field: string;
    raw: string;
}

export interface VirtualFolderGraph {
    nodes: Map<string, VirtualFolderNode>;
    roots: string[];
    hiddenRoots: string[];
    edges: VirtualFolderEdge[];
    cycles: string[][];
    unresolved: VirtualUnresolvedRef[];
    notebooks: Map<string, string>;
    scanned: number;
    truncated: boolean;
    settings: VirtualFolderSettings;
}

export interface VirtualFolderPatch {
    parentProps?: string[];
    childProps?: string[];
    parentKeyProps?: string[];
    showAliases?: boolean;
    relatedOnly?: boolean;
    viewStyle?: VirtualViewStyle;
    sortKey?: VirtualSortKey;
    sortOrder?: VirtualSortOrder;
    foldersFirst?: boolean;
    rainbowIndents?: boolean;
    showIcons?: boolean;
    showHidden?: boolean;
    conflictStyle?: "parent" | "path";
    excludedPaths?: string[];
    maxDocs?: number;
    barHoverDelayMs?: number;
    barAutoHide?: boolean;
    groups?: VirtualFolderGroup[];
    autoRevealActive?: boolean;
    rememberExpanded?: boolean;
    rainbowPalette?: "classic" | "pastel" | "neon";
    perItemColors?: boolean;
    startupOpen?: boolean;
    openSide?: "left" | "right";
    anonymizeDebugExport?: boolean;
    autoExpandChildren?: boolean;
    autoScrollToActiveFile?: boolean;
    expandTargetFolderOnDrop?: boolean;
    showCycleWarning?: boolean;
    customCreatedDateProperties?: string[];
    customModifiedDateProperties?: string[];
    displayNameOrder?: string[];
    searchShowChildren?: boolean;
    searchShowParents?: boolean;
    showViewStyleToggle?: boolean;
    showFocusActiveFileButton?: boolean;
    showConversionButton?: boolean;
    showCollapseAllButton?: boolean;
    showExpandAllButton?: boolean;
    showSortButton?: boolean;
    showFilterButton?: boolean;
    showGroupButton?: boolean;
    showCreateNoteButton?: boolean;
    showSearchHeader?: boolean;
    maxMenuNameLength?: number;
    namingConflictStrategy?: "parent" | "ancestor" | "none";
    namingConflictSeparator?: "-" | "brackets";
    namingConflictOrder?: "parent-first" | "name-first";
    defaultNewNotePath?: string;
}

const DEFAULT_PARENT_PROPS = ["parent", "parents", "up", "父级"];
const DEFAULT_CHILD_PROPS = ["children", "child", "子级"];
const DEFAULT_PARENT_KEY_PROPS = ["tags"];
const DEFAULT_MAX_DOCS = 5000;
const DEFAULT_BAR_HOVER_DELAY_MS = 500;

// 工具栏收起后，指针在顶部停留多久才展开（毫秒）；0 表示立即展开
function normalizeBarHoverDelay(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return DEFAULT_BAR_HOVER_DELAY_MS;
    return Math.max(0, Math.min(5000, Math.floor(n)));
}
const BLOCK_ID_RE = /^[0-9]{14}-[a-z0-9]{7}$/i;
const BLOCK_ID_ANY_RE = /\b[0-9]{14}-[a-z0-9]{7}\b/gi;
const SIYUAN_BLOCK_PREFIX = "siyuan://blocks/";
const collator = new Intl.Collator("zh-CN", {numeric: true, sensitivity: "base"});

function asString(value: unknown): string {
    return String(value ?? "");
}

function splitList(value: unknown, fallback: string[]): string[] {
    if (Array.isArray(value)) {
        return value.map(v => asString(v).trim()).filter(Boolean);
    }
    const out = asString(value).split(/[,，;；\n]+/).map(v => v.trim()).filter(Boolean);
    return out.length ? out : fallback.slice();
}

/** 与 splitList 相同，但允许显式留空表示不启用（仅 undefined/null 使用默认值）。 */
function splitOptionalList(value: unknown, fallback: string[]): string[] {
    if (value === undefined || value === null) return fallback.slice();
    if (Array.isArray(value)) {
        return value.map(v => asString(v).trim()).filter(Boolean);
    }
    return asString(value).split(/[,，;；\n]+/).map(v => v.trim()).filter(Boolean);
}

function sqlStr(value: string): string {
    return String(value || "").replace(/'/g, "''");
}

function nowMs(): number {
    return Date.now();
}

function timeMs(value: unknown): number {
    const text = asString(value).trim();
    if (!text) return 0;
    if (/^\d{14}$/.test(text)) {
        // 思源 created/updated 是 14 位本地时间：YYYYMMDDHHmmss
        return Date.UTC(
            Number(text.slice(0, 4)), Number(text.slice(4, 6)) - 1, Number(text.slice(6, 8)),
            Number(text.slice(8, 10)), Number(text.slice(10, 12)), Number(text.slice(12, 14)),
        );
    }
    const numeric = Number(text);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : 0;
}

function decodeIalValue(value: string): string {
    return asString(value)
        .replace(/\\"/g, "\"")
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/&quot;/g, "\"")
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
}

/** 解析思源 blocks.ial：`{: id="..." custom-parent="..."}`。 */
export function parseIal(raw: unknown): Record<string, string> {
    let text = asString(raw).trim();
    if (text.startsWith("{:")) text = text.slice(2);
    if (text.endsWith("}")) text = text.slice(0, -1);
    const attrs: Record<string, string> = {};
    const re = /([A-Za-z0-9_\-\u3400-\u9fff]+)="((?:\\.|[^"\\])*)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
        attrs[m[1]] = decodeIalValue(m[2]);
    }
    return attrs;
}

/** 兼容 custom-parent / parent / custom-父级 等写法。 */
export function attrValue(attrs: Record<string, string>, name: string): string {
    const key = asString(name).trim();
    if (!key) return "";
    const candidates = key.startsWith("custom-") ? [key] : [`custom-${key}`, key];
    for (const candidate of candidates) {
        if (Object.prototype.hasOwnProperty.call(attrs, candidate)) return asString(attrs[candidate]);
    }
    return "";
}

export function attrKey(name: string): string {
    const key = asString(name).trim() || "parent";
    return key.startsWith("custom-") ? key : `custom-${key}`;
}

function pickDateMs(attrs: Record<string, string>, props: string[]): number {
    for (const prop of props || []) {
        const raw = attrValue(attrs, prop).trim().replace(/^["']|["']$/g, "");
        if (!raw) continue;
        const ms = timeMs(raw);
        if (ms) return ms;
    }
    return 0;
}

function isBlockId(value: string): boolean {
    return BLOCK_ID_RE.test(asString(value).trim());
}

interface RawRef {
    target: string;
    label: string;
    id?: string;
}

/** 从属性值提取链接引用：Markdown 链接、[[wiki]]、((块))、裸 id、逗号/换行列表。 */
export function extractTargetRefs(value: unknown): RawRef[] {
    const text = asString(value).trim();
    if (!text) return [];
    const out: RawRef[] = [];
    const seen = new Set<string>();
    const push = (target: string, label = "", id?: string) => {
        const clean = asString(target).trim().replace(/^<|>$/g, "");
        if (!clean) return;
        const key = `${id || ""}|${clean}|${label}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({target: clean, label: asString(label).trim(), id});
    };

    // [标题](siyuan://blocks/<id>) / [标题](<id>) / [标题](/path)
    let m: RegExpExecArray | null;
    const mdRe = /\[([^\]\n]*)\]\((siyuan:\/\/blocks\/[^)\s]+|[^)\s]+)\)/gi;
    while ((m = mdRe.exec(text))) {
        const target = m[2].replace(/^<|>$/g, "");
        const id = target.startsWith(SIYUAN_BLOCK_PREFIX) ? target.slice(SIYUAN_BLOCK_PREFIX.length) : "";
        if (id && isBlockId(id)) push(id, m[1], id);
        else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) push(target, m[1]);
    }

    // [[目标|显示名]] / [[目标#标题]]
    const wikiRe = /\[\[([^\[\]\n]+)\]\]/g;
    while ((m = wikiRe.exec(text))) {
        const body = m[1];
        const bar = body.lastIndexOf("|");
        const target = (bar >= 0 ? body.slice(0, bar) : body).split("#")[0].trim();
        const label = (bar >= 0 ? body.slice(bar + 1) : "").trim();
        if (!target) continue;
        const id = target.startsWith(SIYUAN_BLOCK_PREFIX) ? target.slice(SIYUAN_BLOCK_PREFIX.length) : "";
        if (id && isBlockId(id)) push(id, label, id);
        else push(target, label);
    }

    // ((<id> "名称")) / ((块内容))
    const blockRe = /\(\(([^()\n]+)\)\)/g;
    while ((m = blockRe.exec(text))) {
        const body = m[1].trim();
        const idMatch = body.match(/^([0-9]{14}-[a-z0-9]{7})\b/i);
        if (idMatch && isBlockId(idMatch[1])) {
            const label = body.match(/"([^"]*)"/)?.[1] || "";
            push(idMatch[1], label, idMatch[1]);
        } else {
            push(body);
        }
    }

    // 裸 siyuan://blocks/<id>
    const protocolRe = /siyuan:\/\/blocks\/([0-9]{14}-[a-z0-9]{7})/gi;
    while ((m = protocolRe.exec(text))) push(m[1], "", m[1]);

    // 裸块 id
    const idRe = /\b([0-9]{14}-[a-z0-9]{7})\b/gi;
    while ((m = idRe.exec(text))) push(m[1], "", m[1]);

    // 没有结构化链接时，按逗号/换行拆普通名称列表；JSON 数组的括号与引号会被清掉。
    if (!out.length) {
        const plain = text.replace(/^\[|\]$/g, "").replace(/^["']|["']$/g, "").trim();
        for (const part of plain.split(/[,，;；\n]+/)) {
            const target = part.trim().replace(/^["'[\]]+|["'[\]]+$/g, "").trim();
            if (target) push(target);
        }
    }
    return out;
}

export function splitAliases(value: unknown): string[] {
    return asString(value).split(/[,，;；\n]+/).map(v => v.trim()).filter(Boolean);
}

function normalizePathKey(value: string): string {
    return asString(value)
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "")
        .replace(/\.sy$/i, "")
        .toLowerCase();
}

function pathTail(value: string): string {
    const parts = asString(value).replace(/\\/g, "/").split("/").filter(Boolean);
    return parts[parts.length - 1] || "";
}

function hpathParent(value: string): string {
    const text = asString(value).replace(/\\/g, "/");
    const idx = text.lastIndexOf("/");
    if (idx <= 0) return "/";
    return text.slice(0, idx) || "/";
}

function parseGroups(value: unknown): VirtualFolderGroup[] {
    let raw = value;
    if (typeof raw === "string") {
        if (!raw.trim()) return [];
        try {
            raw = JSON.parse(raw);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(raw)) return [];
    const out: VirtualFolderGroup[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const name = asString(record.name).trim();
        if (!name) continue;
        let id = asString(record.id).trim();
        if (!id || seen.has(id)) id = `g${Date.now().toString(36)}${out.length}`;
        seen.add(id);
        const roots = Array.isArray(record.roots)
            ? record.roots.map(v => asString(v).trim()).filter(Boolean)
            : extractTargetRefs(record.roots).map(v => v.id || v.target);
        const sortKey = ["name", "updated", "created", "thermal", "rot", "gravity"].includes(asString(record.sortKey))
            ? asString(record.sortKey) as VirtualSortKey : undefined;
        const sortOrder = record.sortOrder === "asc" || record.sortOrder === "desc"
            ? record.sortOrder : undefined;
        const viewStyle = record.viewStyle === "tree" || record.viewStyle === "column"
            ? record.viewStyle : undefined;
        out.push({id, name, roots, sortKey, sortOrder, viewStyle});
    }
    return out;
}

function configValue(plugin: any, key: string): unknown {
    return plugin?.config?.[key];
}

export function readVirtualFolderSettings(plugin?: any): VirtualFolderSettings {
    const config = plugin?.config || {};
    const viewStyle = configValue(plugin, "abstractFolderViewStyle") === "column" ? "column" : "tree";
    const sortKeyRaw = asString(configValue(plugin, "abstractFolderSortKey"));
    const sortKey: VirtualSortKey = ["name", "updated", "created", "thermal", "rot", "gravity"].includes(sortKeyRaw)
        ? sortKeyRaw as VirtualSortKey : "name";
    const sortOrderRaw = asString(configValue(plugin, "abstractFolderSortOrder"));
    const sortOrder: VirtualSortOrder = sortOrderRaw === "desc" ? "desc" : "asc";
    const excluded = asString(configValue(plugin, "abstractFolderExcludedPaths"));
    const maxDocs = Number(configValue(plugin, "abstractFolderMaxDocs"));
    return {
        parentProps: splitList(configValue(plugin, "abstractFolderParentProps"), DEFAULT_PARENT_PROPS),
        childProps: splitList(configValue(plugin, "abstractFolderChildProps"), DEFAULT_CHILD_PROPS),
        parentKeyProps: splitOptionalList(configValue(plugin, "abstractFolderParentKeyProps"), DEFAULT_PARENT_KEY_PROPS),
        showAliases: configValue(plugin, "abstractFolderShowAliases") !== false,
        relatedOnly: configValue(plugin, "abstractFolderRelatedOnly") !== false,
        viewStyle,
        sortKey,
        sortOrder,
        foldersFirst: configValue(plugin, "abstractFolderFoldersFirst") !== false,
        rainbowIndents: configValue(plugin, "abstractFolderRainbowIndents") !== false,
        showIcons: configValue(plugin, "abstractFolderShowIcons") !== false,
        showHidden: configValue(plugin, "abstractFolderShowHidden") !== false,
        conflictStyle: configValue(plugin, "abstractFolderConflictStyle") === "path" ? "path" : "parent",
        excludedPaths: splitList(excluded, []),
        maxDocs: Number.isFinite(maxDocs) && maxDocs > 0 ? Math.min(50000, Math.floor(maxDocs)) : DEFAULT_MAX_DOCS,
        barHoverDelayMs: normalizeBarHoverDelay(configValue(plugin, "abstractFolderBarHoverDelayMs")),
        barAutoHide: configValue(plugin, "abstractFolderBarAutoHide") !== false,
        groups: parseGroups(configValue(plugin, "abstractFolderGroups")),
        autoRevealActive: configValue(plugin, "abstractFolderAutoReveal") !== false,
        rememberExpanded: configValue(plugin, "abstractFolderRememberExpanded") !== false,
        rainbowPalette: (() => {
            const v = asString(configValue(plugin, "abstractFolderRainbowPalette"));
            return v === "pastel" || v === "neon" ? v : "classic";
        })(),
        perItemColors: configValue(plugin, "abstractFolderPerItemColors") === true,
        startupOpen: configValue(plugin, "abstractFolderStartupOpen") === true,
        openSide: configValue(plugin, "abstractFolderOpenSide") === "right" ? "right" : "left",
        anonymizeDebugExport: configValue(plugin, "abstractFolderAnonymizeDebugExport") !== false,
        autoExpandChildren: configValue(plugin, "abstractFolderAutoExpandChildren") === true,
        autoScrollToActiveFile: configValue(plugin, "abstractFolderAutoScrollToActive") !== false,
        expandTargetFolderOnDrop: configValue(plugin, "abstractFolderExpandTargetOnDrop") !== false,
        showCycleWarning: configValue(plugin, "abstractFolderShowCycleWarning") !== false,
        customCreatedDateProperties: splitList(configValue(plugin, "abstractFolderCreatedDateProps"), []),
        customModifiedDateProperties: splitList(configValue(plugin, "abstractFolderModifiedDateProps"), []),
        displayNameOrder: splitList(configValue(plugin, "abstractFolderDisplayNameOrder"), ["aliases", "title", "basename"]),
        searchShowChildren: configValue(plugin, "abstractFolderSearchShowChildren") === true,
        searchShowParents: configValue(plugin, "abstractFolderSearchShowParents") === true,
        showViewStyleToggle: configValue(plugin, "abstractFolderShowViewStyleToggle") !== false,
        showFocusActiveFileButton: configValue(plugin, "abstractFolderShowFocusActiveButton") !== false,
        showConversionButton: configValue(plugin, "abstractFolderShowConversionButton") !== false,
        showCollapseAllButton: configValue(plugin, "abstractFolderShowCollapseAllButton") !== false,
        showExpandAllButton: configValue(plugin, "abstractFolderShowExpandAllButton") !== false,
        showSortButton: configValue(plugin, "abstractFolderShowSortButton") !== false,
        showFilterButton: configValue(plugin, "abstractFolderShowFilterButton") !== false,
        showGroupButton: configValue(plugin, "abstractFolderShowGroupButton") !== false,
        showCreateNoteButton: configValue(plugin, "abstractFolderShowCreateNoteButton") !== false,
        showSearchHeader: configValue(plugin, "abstractFolderShowSearchHeader") !== false,
        maxMenuNameLength: (() => {
            const n = Number(configValue(plugin, "abstractFolderMaxMenuNameLength"));
            return Number.isFinite(n) && n >= 0 ? Math.max(0, Math.round(n)) : 0;
        })(),
        namingConflictStrategy: (() => {
            const v = asString(configValue(plugin, "abstractFolderNamingConflictStrategy"));
            return v === "ancestor" || v === "none" ? v : "parent";
        })(),
        namingConflictSeparator: configValue(plugin, "abstractFolderNamingConflictSeparator") === "brackets" ? "brackets" : "-",
        namingConflictOrder: configValue(plugin, "abstractFolderNamingConflictOrder") === "name-first" ? "name-first" : "parent-first",
        defaultNewNotePath: asString(configValue(plugin, "abstractFolderDefaultNewNotePath")).replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""),
    };
}

export async function saveVirtualFolderSettings(plugin: any, patch: VirtualFolderPatch): Promise<VirtualFolderSettings> {
    const next: Record<string, unknown> = {...(plugin?.config || {})};
    if (patch.parentProps) next.abstractFolderParentProps = patch.parentProps.join(",");
    if (patch.childProps) next.abstractFolderChildProps = patch.childProps.join(",");
    if (patch.parentKeyProps !== undefined) next.abstractFolderParentKeyProps = patch.parentKeyProps.join(",");
    if (patch.showAliases !== undefined) next.abstractFolderShowAliases = patch.showAliases;
    if (patch.relatedOnly !== undefined) next.abstractFolderRelatedOnly = patch.relatedOnly;
    if (patch.viewStyle !== undefined) next.abstractFolderViewStyle = patch.viewStyle;
    if (patch.sortKey !== undefined) next.abstractFolderSortKey = patch.sortKey;
    if (patch.sortOrder !== undefined) next.abstractFolderSortOrder = patch.sortOrder;
    if (patch.foldersFirst !== undefined) next.abstractFolderFoldersFirst = patch.foldersFirst;
    if (patch.rainbowIndents !== undefined) next.abstractFolderRainbowIndents = patch.rainbowIndents;
    if (patch.showIcons !== undefined) next.abstractFolderShowIcons = patch.showIcons;
    if (patch.showHidden !== undefined) next.abstractFolderShowHidden = patch.showHidden;
    if (patch.conflictStyle !== undefined) next.abstractFolderConflictStyle = patch.conflictStyle;
    if (patch.excludedPaths !== undefined) next.abstractFolderExcludedPaths = patch.excludedPaths.join("\n");
    if (patch.maxDocs !== undefined) next.abstractFolderMaxDocs = patch.maxDocs;
    if (patch.barHoverDelayMs !== undefined) next.abstractFolderBarHoverDelayMs = patch.barHoverDelayMs;
    if (patch.barAutoHide !== undefined) next.abstractFolderBarAutoHide = patch.barAutoHide;
    if (patch.groups !== undefined) next.abstractFolderGroups = JSON.stringify(patch.groups);
    if (patch.autoRevealActive !== undefined) next.abstractFolderAutoReveal = patch.autoRevealActive;
    if (patch.rememberExpanded !== undefined) next.abstractFolderRememberExpanded = patch.rememberExpanded;
    if (patch.rainbowPalette !== undefined) next.abstractFolderRainbowPalette = patch.rainbowPalette;
    if (patch.perItemColors !== undefined) next.abstractFolderPerItemColors = patch.perItemColors;
    if (patch.startupOpen !== undefined) next.abstractFolderStartupOpen = patch.startupOpen;
    if (patch.openSide !== undefined) next.abstractFolderOpenSide = patch.openSide;
    if (patch.anonymizeDebugExport !== undefined) next.abstractFolderAnonymizeDebugExport = patch.anonymizeDebugExport;
    if (patch.autoExpandChildren !== undefined) next.abstractFolderAutoExpandChildren = patch.autoExpandChildren;
    if (patch.autoScrollToActiveFile !== undefined) next.abstractFolderAutoScrollToActive = patch.autoScrollToActiveFile;
    if (patch.expandTargetFolderOnDrop !== undefined) next.abstractFolderExpandTargetOnDrop = patch.expandTargetFolderOnDrop;
    if (patch.showCycleWarning !== undefined) next.abstractFolderShowCycleWarning = patch.showCycleWarning;
    if (patch.customCreatedDateProperties !== undefined) next.abstractFolderCreatedDateProps = patch.customCreatedDateProperties.join(",");
    if (patch.customModifiedDateProperties !== undefined) next.abstractFolderModifiedDateProps = patch.customModifiedDateProperties.join(",");
    if (patch.displayNameOrder !== undefined) next.abstractFolderDisplayNameOrder = patch.displayNameOrder.join(",");
    if (patch.searchShowChildren !== undefined) next.abstractFolderSearchShowChildren = patch.searchShowChildren;
    if (patch.searchShowParents !== undefined) next.abstractFolderSearchShowParents = patch.searchShowParents;
    if (patch.showViewStyleToggle !== undefined) next.abstractFolderShowViewStyleToggle = patch.showViewStyleToggle;
    if (patch.showFocusActiveFileButton !== undefined) next.abstractFolderShowFocusActiveButton = patch.showFocusActiveFileButton;
    if (patch.showConversionButton !== undefined) next.abstractFolderShowConversionButton = patch.showConversionButton;
    if (patch.showCollapseAllButton !== undefined) next.abstractFolderShowCollapseAllButton = patch.showCollapseAllButton;
    if (patch.showExpandAllButton !== undefined) next.abstractFolderShowExpandAllButton = patch.showExpandAllButton;
    if (patch.showSortButton !== undefined) next.abstractFolderShowSortButton = patch.showSortButton;
    if (patch.showFilterButton !== undefined) next.abstractFolderShowFilterButton = patch.showFilterButton;
    if (patch.showGroupButton !== undefined) next.abstractFolderShowGroupButton = patch.showGroupButton;
    if (patch.showCreateNoteButton !== undefined) next.abstractFolderShowCreateNoteButton = patch.showCreateNoteButton;
    if (patch.showSearchHeader !== undefined) next.abstractFolderShowSearchHeader = patch.showSearchHeader;
    if (patch.maxMenuNameLength !== undefined) next.abstractFolderMaxMenuNameLength = Math.max(0, Math.round(Number(patch.maxMenuNameLength) || 0));
    if (patch.namingConflictStrategy !== undefined) next.abstractFolderNamingConflictStrategy = patch.namingConflictStrategy;
    if (patch.namingConflictSeparator !== undefined) next.abstractFolderNamingConflictSeparator = patch.namingConflictSeparator;
    if (patch.namingConflictOrder !== undefined) next.abstractFolderNamingConflictOrder = patch.namingConflictOrder;
    if (patch.defaultNewNotePath !== undefined) next.abstractFolderDefaultNewNotePath = asString(patch.defaultNewNotePath).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    plugin.config = next;
    await saveConfig(plugin, next as any);
    return readVirtualFolderSettings(plugin);
}

export const VIRTUAL_FOLDER_PALETTES: Record<"classic" | "pastel" | "neon", string[]> = {
    classic: ["#6b8afd", "#21b6a8", "#d49a2a", "#d2669b", "#8a73d8", "#4f9d5d", "#b47450"],
    pastel: ["#8fb0f5", "#7fd6cf", "#e8c77e", "#e6a3c7", "#b8a8ec", "#9bd2a8", "#d9ae98"],
    neon: ["#4f7cff", "#00e5c3", "#ffb000", "#ff4fad", "#b388ff", "#32e85f", "#ff7a45"],
};

export function virtualFolderPaletteColor(palette: VirtualFolderSettings["rainbowPalette"], index: number): string {
    const colors = VIRTUAL_FOLDER_PALETTES[palette] || VIRTUAL_FOLDER_PALETTES.classic;
    const i = ((index % colors.length) + colors.length) % colors.length;
    return colors[i];
}

const VIRTUAL_FOLDER_CONFIG_DEFAULTS: Record<string, unknown> = {
    abstractFolderParentProps: "parent,parents,up,父级",
    abstractFolderChildProps: "children,child,子级",
    abstractFolderParentKeyProps: "tags",
    abstractFolderShowAliases: true,
    abstractFolderRelatedOnly: true,
    abstractFolderViewStyle: "tree",
    abstractFolderSortKey: "name",
    abstractFolderSortOrder: "asc",
    abstractFolderFoldersFirst: true,
    abstractFolderRainbowIndents: true,
    abstractFolderRainbowPalette: "classic",
    abstractFolderPerItemColors: false,
    abstractFolderShowIcons: true,
    abstractFolderShowHidden: true,
    abstractFolderConflictStyle: "parent",
    abstractFolderExcludedPaths: "",
    abstractFolderMaxDocs: 5000,
    abstractFolderGroups: "",
    abstractFolderBarHoverDelayMs: 500,
    abstractFolderBarAutoHide: true,
    abstractFolderAutoReveal: true,
    abstractFolderRememberExpanded: true,
    abstractFolderStartupOpen: false,
    abstractFolderOpenSide: "left",
    abstractFolderAnonymizeDebugExport: true,
    abstractFolderAutoExpandChildren: false,
    abstractFolderAutoScrollToActive: true,
    abstractFolderExpandTargetOnDrop: true,
    abstractFolderShowCycleWarning: true,
    abstractFolderCreatedDateProps: "",
    abstractFolderModifiedDateProps: "",
    abstractFolderDisplayNameOrder: "aliases,title,basename",
    abstractFolderSearchShowChildren: false,
    abstractFolderSearchShowParents: false,
    abstractFolderShowViewStyleToggle: true,
    abstractFolderShowFocusActiveButton: true,
    abstractFolderShowConversionButton: true,
    abstractFolderShowCollapseAllButton: true,
    abstractFolderShowExpandAllButton: true,
    abstractFolderShowSortButton: true,
    abstractFolderShowFilterButton: true,
    abstractFolderShowGroupButton: true,
    abstractFolderShowCreateNoteButton: true,
    abstractFolderShowSearchHeader: true,
    abstractFolderMaxMenuNameLength: 0,
    abstractFolderNamingConflictStrategy: "parent",
    abstractFolderNamingConflictSeparator: "-",
    abstractFolderNamingConflictOrder: "parent-first",
    abstractFolderDefaultNewNotePath: "",
};

/** 恢复虚拟文件夹的全部配置默认值（只影响本功能设置，不修改文档/属性）。 */
export async function resetVirtualFolderSettings(plugin: any): Promise<VirtualFolderSettings> {
    const next: Record<string, unknown> = {...(plugin?.config || {})};
    for (const key of Object.keys(next)) {
        if (key.startsWith("abstractFolder")) delete next[key];
    }
    Object.assign(next, VIRTUAL_FOLDER_CONFIG_DEFAULTS);
    plugin.config = next;
    await saveConfig(plugin, next as any);
    return readVirtualFolderSettings(plugin);
}

/** 生成虚拟文件夹诊断 JSON；默认匿名化标题、路径与别名，仅保留数量和结构信息。 */
export function buildVirtualFolderDiagnostics(
    plugin: any,
    graph: VirtualFolderGraph | null,
    settings: VirtualFolderSettings = readVirtualFolderSettings(plugin),
): Record<string, unknown> {
    const anonymize = settings.anonymizeDebugExport !== false;
    const nodes = graph ? [...graph.nodes.values()] : [];
    const parentDepthCounts: Record<string, number> = {};
    for (const node of nodes) {
        const key = String(node.parents.length);
        parentDepthCounts[key] = (parentDepthCounts[key] || 0) + 1;
    }
    const safePath = (raw: string, idx: number) => anonymize ? `<path#${idx + 1}>` : raw;
    return {
        schema: "syfe-abstract-folder-diagnostics/v1",
        generatedAt: new Date().toISOString(),
        pluginVersion: String(plugin?.manifest?.version || plugin?.version || ""),
        anonymized: anonymize,
        settings: {
            parentProps: settings.parentProps,
            childProps: settings.childProps,
            parentKeyProps: settings.parentKeyProps,
            showAliases: settings.showAliases,
            relatedOnly: settings.relatedOnly,
            viewStyle: settings.viewStyle,
            sortKey: settings.sortKey,
            sortOrder: settings.sortOrder,
            foldersFirst: settings.foldersFirst,
            rainbowIndents: settings.rainbowIndents,
            rainbowPalette: settings.rainbowPalette,
            perItemColors: settings.perItemColors,
            showIcons: settings.showIcons,
            showHidden: settings.showHidden,
            conflictStyle: settings.conflictStyle,
            maxDocs: settings.maxDocs,
            barHoverDelayMs: settings.barHoverDelayMs,
            barAutoHide: settings.barAutoHide,
            autoRevealActive: settings.autoRevealActive,
            rememberExpanded: settings.rememberExpanded,
            autoExpandChildren: settings.autoExpandChildren,
            autoScrollToActiveFile: settings.autoScrollToActiveFile,
            expandTargetFolderOnDrop: settings.expandTargetFolderOnDrop,
            showCycleWarning: settings.showCycleWarning,
            customCreatedDateProperties: settings.customCreatedDateProperties,
            customModifiedDateProperties: settings.customModifiedDateProperties,
            displayNameOrder: settings.displayNameOrder,
            searchShowChildren: settings.searchShowChildren,
            searchShowParents: settings.searchShowParents,
            showViewStyleToggle: settings.showViewStyleToggle,
            showFocusActiveFileButton: settings.showFocusActiveFileButton,
            showConversionButton: settings.showConversionButton,
            showCollapseAllButton: settings.showCollapseAllButton,
            showExpandAllButton: settings.showExpandAllButton,
            showSortButton: settings.showSortButton,
            showFilterButton: settings.showFilterButton,
            showGroupButton: settings.showGroupButton,
            showCreateNoteButton: settings.showCreateNoteButton,
            showSearchHeader: settings.showSearchHeader,
            maxMenuNameLength: settings.maxMenuNameLength,
            namingConflictStrategy: settings.namingConflictStrategy,
            namingConflictSeparator: settings.namingConflictSeparator,
            namingConflictOrder: settings.namingConflictOrder,
            defaultNewNotePath: anonymize && settings.defaultNewNotePath ? "<new-note-path>" : settings.defaultNewNotePath,
            startupOpen: settings.startupOpen,
            openSide: settings.openSide,
            anonymizeDebugExport: settings.anonymizeDebugExport,
            excludedPaths: anonymize
                ? settings.excludedPaths.map((_, i) => `<excluded#${i + 1}>`)
                : settings.excludedPaths,
            groupCount: settings.groups.length,
            groups: settings.groups.map((group, index) => ({
                name: anonymize ? `<group#${index + 1}>` : group.name,
                rootCount: group.roots.length,
                viewStyle: group.viewStyle,
                sortKey: group.sortKey,
                sortOrder: group.sortOrder,
            })),
        },
        graph: graph ? {
            scanned: graph.scanned,
            truncated: graph.truncated,
            nodeCount: nodes.length,
            rootCount: graph.roots.length,
            hiddenRootCount: graph.hiddenRoots.length,
            edgeCount: graph.edges.length,
            notebookCount: graph.notebooks.size,
            unresolvedCount: graph.unresolved.length,
            cycleCount: graph.cycles.length,
            cycleLengths: graph.cycles.map(c => c.length),
            parentCountDistribution: parentDepthCounts,
            sampleRoots: graph.roots.slice(0, 5).map((id, index) => {
                const node = graph.nodes.get(id);
                return {
                    key: anonymize ? `<doc#${index + 1}>` : id,
                    title: anonymize ? `<title#${index + 1}>` : (node?.title || ""),
                    hpath: safePath(node?.hpath || "", index),
                    childCount: node?.children.length || 0,
                    parentCount: node?.parents.length || 0,
                };
            }),
            unresolvedFields: (() => {
                const fields: Record<string, number> = {};
                for (const item of graph.unresolved) {
                    const key = anonymize ? `<field#${Object.keys(fields).length + 1}>` : item.field;
                    fields[key] = (fields[key] || 0) + 1;
                }
                return fields;
            })(),
        } : null,
    };
}

interface RawDoc {
    id: string;
    title: string;
    alias: string[];
    name: string;
    hpath: string;
    path: string;
    box: string;
    parentIdPhysical: string;
    createdMs: number;
    updatedMs: number;
    attrs: Record<string, string>;
    tags: string[];
    hidden: boolean;
    icon: string;
}

function tagsOf(attrs: Record<string, string>): string[] {
    const raw = attrValue(attrs, "tags") || attrValue(attrs, "tag") || "";
    return splitAliases(raw).flatMap(v => v.split(/[\s]+/))
        .map(v => v.replace(/^#+/, "").trim()).filter(Boolean);
}

function iconOf(attrs: Record<string, string>): string {
    return asString(attrs["custom-icon"] || attrs.icon || attrs["custom-emoji"] || "").trim();
}

function isHiddenDoc(attrs: Record<string, string>): boolean {
    const raw = attrValue(attrs, "hidden") || attrs["custom-af-hidden"] || "";
    return /^(true|1|yes|是)$/i.test(asString(raw).trim());
}

function docTitle(row: Record<string, any>): string {
    return asString(row.content || row.name || pathTail(row.hpath) || row.id).trim() || asString(row.id);
}

/** 标签匹配键：去掉首尾 #、引号/括号与空白并忽略大小写，兼容 #标签# / ["标签"] 等写法。 */
function normalizeTagKey(value: unknown): string {
    return asString(value)
        .trim()
        .replace(/^[\[\]{}"'\s]+|[\[\]{}"'\s]+$/g, "")
        .replace(/^#+|#+$/g, "")
        .trim()
        .toLowerCase();
}

function nodeParentKeys(node: VirtualFolderNode, parentKeyProps: string[]): string[] {
    const out = new Set<string>();
    const add = (raw: unknown) => {
        const key = normalizeTagKey(raw);
        if (key) out.add(key);
    };
    for (const field of parentKeyProps || []) {
        const fieldName = asString(field).trim();
        if (!fieldName) continue;
        const bare = fieldName.startsWith("custom-") ? fieldName.slice(7) : fieldName;
        const lower = bare.toLowerCase();
        if (lower === "title") add(node.title);
        if (lower === "name") add(node.name);
        if (lower === "alias" || lower === "aliases") {
            for (const alias of node.alias || []) add(alias);
        }
        if (lower === "tags" || lower === "tag") {
            for (const tag of node.tags || []) add(tag);
        }
        // 兼容 built-in 属性（tags/alias 等）与 custom-* 自定义属性
        const candidates = fieldName.startsWith("custom-")
            ? [fieldName]
            : [fieldName, `custom-${fieldName}`];
        for (const key of candidates) {
            const raw = node.attrs[key];
            if (!raw) continue;
            for (const ref of extractTargetRefs(raw)) {
                add(ref.target);
                if (ref.label) add(ref.label);
            }
            for (const part of splitAliases(raw)) {
                add(part);
                // #标签A# #标签B# 这种空格分隔的标签串进一步拆开
                const hashes = part.match(/#[^#]+#/g);
                if (hashes && hashes.length > 1) {
                    for (const h of hashes) add(h);
                }
            }
        }
    }
    return [...out];
}

function buildIndexes(
    nodes: Map<string, VirtualFolderNode>,
    parentKeyProps: string[],
): {
    byPath: Map<string, string>;
    byTitle: Map<string, string[]>;
    byAlias: Map<string, string[]>;
    byName: Map<string, string[]>;
    byParentKey: Map<string, string[]>;
} {
    const byPath = new Map<string, string>();
    const byTitle = new Map<string, string[]>();
    const byAlias = new Map<string, string[]>();
    const byName = new Map<string, string[]>();
    const byParentKey = new Map<string, string[]>();
    const add = (map: Map<string, string[]>, key: string, id: string) => {
        const k = asString(key).trim().toLowerCase();
        if (!k) return;
        const list = map.get(k) || [];
        if (!list.includes(id)) list.push(id);
        map.set(k, list);
    };
    for (const node of nodes.values()) {
        for (const key of [node.hpath, node.path, node.hpath.replace(/^\//, ""), node.path.replace(/^\//, "")]) {
            const k = normalizePathKey(key);
            if (k) byPath.set(k, node.id);
        }
        add(byTitle, node.title, node.id);
        add(byTitle, node.rawTitle, node.id);
        for (const alias of node.alias) add(byAlias, alias, node.id);
        add(byName, node.name, node.id);
        const stem = node.name.replace(/\.sy$/i, "");
        if (stem !== node.name) add(byName, stem, node.id);
        for (const key of nodeParentKeys(node, parentKeyProps)) add(byParentKey, key, node.id);
    }
    return {byPath, byTitle, byAlias, byName, byParentKey};
}

function resolveRef(
    ref: RawRef,
    fromId: string,
    nodes: Map<string, VirtualFolderNode>,
    indexes: ReturnType<typeof buildIndexes>,
): string | null {
    if (ref.id && nodes.has(ref.id)) return ref.id;
    if (isBlockId(ref.target) && nodes.has(ref.target)) return ref.target;
    const target = asString(ref.target).replace(/\\/g, "/").trim();
    if (!target) return null;
    if (target.startsWith(SIYUAN_BLOCK_PREFIX)) {
        const id = target.slice(SIYUAN_BLOCK_PREFIX.length);
        return nodes.has(id) ? id : null;
    }
    const key = normalizePathKey(target);
    const direct = indexes.byPath.get(key);
    if (direct && direct !== fromId) return direct;
    const titleHits = indexes.byTitle.get(target.toLowerCase()) || [];
    if (titleHits.length === 1) return titleHits[0];
    const aliasHits = indexes.byAlias.get(target.toLowerCase()) || [];
    if (aliasHits.length === 1) return aliasHits[0];
    const nameHits = indexes.byName.get(target.toLowerCase()) || [];
    if (nameHits.length === 1) return nameHits[0];
    // 父文档指定属性的值可作为父级标识（默认 tags）：子文档父级属性值匹配父文档这些属性的值时挂到该父文档下；
    // 多个父文档匹配同一值时无法唯一确定，不猜测。
    const parentKey = normalizeTagKey(target);
    if (parentKey) {
        const keyHits = (indexes.byParentKey.get(parentKey) || []).filter(id => id !== fromId);
        if (keyHits.length === 1) return keyHits[0];
    }
    // 多候选时按标题精确匹配，仍不唯一就不猜。
    return null;
}

function addEdge(
    edges: Map<string, VirtualFolderEdge>,
    parentId: string,
    childId: string,
    source: "parent" | "child",
): void {
    if (!parentId || !childId || parentId === childId) return;
    const key = `${parentId}\u0000${childId}`;
    const old = edges.get(key);
    if (!old) {
        edges.set(key, {parentId, childId, source});
    } else if (old.source !== source && old.source !== "both") {
        old.source = "both";
    }
}

function detectCycles(nodes: Map<string, VirtualFolderNode>): string[][] {
    const state = new Map<string, 1 | 2>();
    const stack: string[] = [];
    const cycles: string[][] = [];
    const seenCycle = new Set<string>();
    const visit = (id: string) => {
        if (state.get(id) === 2) return;
        if (state.get(id) === 1) {
            const start = stack.indexOf(id);
            if (start >= 0) {
                const cycle = stack.slice(start).concat(id);
                const key = cycle.slice(0, -1).slice().sort().join("|");
                if (!seenCycle.has(key)) {
                    seenCycle.add(key);
                    cycles.push(cycle);
                }
            }
            return;
        }
        state.set(id, 1);
        stack.push(id);
        for (const child of nodes.get(id)?.children || []) visit(child);
        stack.pop();
        state.set(id, 2);
    };
    for (const id of nodes.keys()) visit(id);
    return cycles;
}

/** 扫描思源文档属性，构建虚拟文件夹图。 */
export async function scanSiYuanVirtualFolderGraph(plugin?: any): Promise<VirtualFolderGraph> {
    const settings = readVirtualFolderSettings(plugin);
    const limit = Math.max(1, Math.min(50000, settings.maxDocs || DEFAULT_MAX_DOCS));
    let rows: any[] = [];
    try {
        rows = await querySQL(
            `SELECT id, box, path, hpath, name, alias, memo, content, created, updated, parent_id, ial
             FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT ${limit}`,
        );
    } catch (error) {
        // 极老内核可能没有 parent_id：退回不查 parent_id 的列集。
        rows = await querySQL(
            `SELECT id, box, path, hpath, name, alias, memo, content, created, updated, ial
             FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT ${limit}`,
        );
    }
    const notebooks = new Map<string, string>();
    try {
        const list = await lsNotebooks();
        for (const item of list) {
            const id = asString(item?.id);
            if (id) notebooks.set(id, asString(item?.name || id));
        }
    } catch {
        // 笔记本名只是装饰，失败不影响树
    }

    const excluded = settings.excludedPaths
        .map(v => asString(v).trim().replace(/\\/g, "/"))
        .filter(Boolean);
    const isExcluded = (node: RawDoc): boolean => excluded.some(rule => {
        const clean = rule.replace(/^\/+|\/+$/g, "").toLowerCase();
        if (!clean) return false;
        const hpath = node.hpath.replace(/^\/+/, "").toLowerCase();
        const path = node.path.replace(/^\/+/, "").toLowerCase();
        return hpath === clean || hpath.startsWith(clean + "/")
            || path === clean || path.startsWith(clean + "/")
            || hpath.includes("/" + clean + "/");
    });

    const rawDocs: RawDoc[] = [];
    for (const row of rows) {
        const attrs = parseIal(row.ial);
        const doc: RawDoc = {
            id: asString(row.id),
            title: docTitle(row),
            alias: splitAliases(row.alias),
            name: asString(row.name || pathTail(row.hpath) || row.id),
            hpath: asString(row.hpath || ""),
            path: asString(row.path || ""),
            box: asString(row.box || ""),
            parentIdPhysical: asString(row.parent_id || ""),
            createdMs: pickDateMs(attrs, settings.customCreatedDateProperties) || timeMs(row.created),
            updatedMs: pickDateMs(attrs, settings.customModifiedDateProperties) || timeMs(row.updated) || nowMs(),
            attrs,
            tags: tagsOf(attrs),
            hidden: isHiddenDoc(attrs),
            icon: iconOf(attrs),
        };
        if (!doc.id || isExcluded(doc)) continue;
        rawDocs.push(doc);
    }

    const nodes = new Map<string, VirtualFolderNode>();
    for (const doc of rawDocs) {
        nodes.set(doc.id, {
            id: doc.id,
            title: doc.title,
            rawTitle: doc.title,
            alias: doc.alias,
            name: doc.name,
            hpath: doc.hpath,
            path: doc.path,
            box: doc.box,
            notebook: notebooks.get(doc.box) || doc.box,
            parentIdPhysical: doc.parentIdPhysical,
            icon: doc.icon,
            createdMs: doc.createdMs,
            updatedMs: doc.updatedMs,
            attrs: doc.attrs,
            tags: doc.tags,
            hidden: doc.hidden,
            parents: [],
            children: [],
        });
    }
    const indexes = buildIndexes(nodes, settings.parentKeyProps);
    const edgeMap = new Map<string, VirtualFolderEdge>();
    const unresolved: VirtualUnresolvedRef[] = [];

    const processField = (
        from: VirtualFolderNode,
        fieldName: string,
        kind: "parent" | "child",
    ) => {
        const raw = attrValue(from.attrs, fieldName);
        if (!raw.trim()) return;
        for (const ref of extractTargetRefs(raw)) {
            const targetId = resolveRef(ref, from.id, nodes, indexes);
            if (!targetId || targetId === from.id) {
                if (!ref.id && ref.target) {
                    unresolved.push({
                        from: from.id,
                        fromTitle: from.title,
                        field: fieldName,
                        raw: ref.label || ref.target,
                    });
                }
                continue;
            }
            if (kind === "parent") addEdge(edgeMap, targetId, from.id, "parent");
            else addEdge(edgeMap, from.id, targetId, "child");
        }
    };

    for (const node of nodes.values()) {
        for (const fieldName of settings.parentProps) processField(node, fieldName, "parent");
        for (const fieldName of settings.childProps) processField(node, fieldName, "child");
    }

    for (const edge of edgeMap.values()) {
        const parent = nodes.get(edge.parentId);
        const child = nodes.get(edge.childId);
        if (!parent || !child) continue;
        if (!parent.children.includes(child.id)) parent.children.push(child.id);
        if (!child.parents.includes(parent.id)) child.parents.push(parent.id);
    }
    for (const node of nodes.values()) {
        node.children.sort((a, b) => collator.compare(nodes.get(a)?.title || a, nodes.get(b)?.title || b));
        node.parents.sort((a, b) => collator.compare(nodes.get(a)?.title || a, nodes.get(b)?.title || b));
    }

    const roots = [...nodes.values()]
        .filter(node => node.parents.length === 0)
        .map(node => node.id)
        .sort((a, b) => collator.compare(nodes.get(a)?.title || a, nodes.get(b)?.title || b));
    const hiddenRoots = roots.filter(id => nodes.get(id)?.hidden);

    return {
        nodes,
        roots,
        hiddenRoots,
        edges: [...edgeMap.values()],
        cycles: detectCycles(nodes),
        unresolved,
        notebooks,
        scanned: rows.length,
        truncated: rows.length >= limit,
        settings,
    };
}

/** 兼容旧调用名；旧实现扫 frontmatter，新实现扫思源文档属性。 */
export async function scanVirtualFolderGraph(plugin?: any): Promise<VirtualFolderGraph> {
    return await scanSiYuanVirtualFolderGraph(plugin);
}

// ===== 排序 =====

const metricsCache = new WeakMap<VirtualFolderGraph, Map<string, {gravity: number; rot: number; thermal: number}>>();

function computeMetrics(graph: VirtualFolderGraph): Map<string, {gravity: number; rot: number; thermal: number}> {
    const cached = metricsCache.get(graph);
    if (cached) return cached;
    const counts = new Map<string, number>();
    const count = (id: string, seen: Set<string>): number => {
        const known = counts.get(id);
        if (known !== undefined) return known;
        if (seen.has(id)) return 0;
        seen.add(id);
        let total = 0;
        for (const child of graph.nodes.get(id)?.children || []) {
            total += 1 + count(child, seen);
        }
        counts.set(id, total);
        seen.delete(id);
        return total;
    };
    const now = Date.now();
    const out = new Map<string, {gravity: number; rot: number; thermal: number}>();
    for (const node of graph.nodes.values()) {
        const gravity = count(node.id, new Set());
        const days = Math.max(0, (now - node.updatedMs) / 86400000);
        const degree = node.parents.length + node.children.length;
        out.set(node.id, {
            gravity,
            rot: days * (1 + Math.log1p(gravity) + Math.log1p(degree)),
            thermal: Math.exp(-days / 30) * 100 + degree * 8 + Math.log1p(gravity) * 6,
        });
    }
    metricsCache.set(graph, out);
    return out;
}

export function sortVirtualIds(
    ids: string[],
    graph: VirtualFolderGraph,
    key: VirtualSortKey = graph.settings.sortKey,
    order: VirtualSortOrder = graph.settings.sortOrder,
    foldersFirst = graph.settings.foldersFirst,
): string[] {
    const metrics = computeMetrics(graph);
    const sign = order === "asc" ? 1 : -1;
    const titleOf = (id: string) => graph.nodes.get(id)?.title || id;
    return ids.slice().sort((a, b) => {
        const na = graph.nodes.get(a);
        const nb = graph.nodes.get(b);
        if (!na || !nb) return collator.compare(titleOf(a), titleOf(b)) * sign;
        if (foldersFirst) {
            const fa = na.children.length ? 0 : 1;
            const fb = nb.children.length ? 0 : 1;
            if (fa !== fb) return fa - fb;
        }
        let diff = 0;
        if (key === "name") diff = collator.compare(na.title, nb.title);
        else if (key === "updated") diff = na.updatedMs - nb.updatedMs;
        else if (key === "created") diff = na.createdMs - nb.createdMs;
        else if (key === "thermal") diff = (metrics.get(a)?.thermal || 0) - (metrics.get(b)?.thermal || 0);
        else if (key === "rot") diff = (metrics.get(a)?.rot || 0) - (metrics.get(b)?.rot || 0);
        else if (key === "gravity") diff = (metrics.get(a)?.gravity || 0) - (metrics.get(b)?.gravity || 0);
        if (diff === 0) diff = collator.compare(na.title, nb.title);
        return diff * sign;
    });
}

export function sortOrderFor(key: VirtualSortKey): VirtualSortOrder {
    return key === "name" ? "asc" : "desc";
}

// ===== 关系写回 =====

function parentAttrKey(settings: VirtualFolderSettings): string {
    return attrKey(settings.parentProps[0] || "parent");
}

function childAttrKeys(settings: VirtualFolderSettings): string[] {
    return (settings.childProps.length ? settings.childProps : ["children"]).map(attrKey);
}

export function parentPropertyKey(settings: VirtualFolderSettings): string {
    return parentAttrKey(settings);
}

function linkTextFor(id: string, graph: VirtualFolderGraph): string {
    const node = graph.nodes.get(id);
    return formatLink({id, label: node?.title || id});
}

function refMatchesId(raw: string, id: string, title?: string): boolean {
    const text = asString(raw).trim();
    if (!text) return false;
    if (text.includes(`siyuan://blocks/${id}`)) return true;
    if (text === id) return true;
    if (title && (text === title || text === `[[${title}]]`)) return true;
    return false;
}

async function removeChildRef(
    parentId: string,
    childId: string,
    settings: VirtualFolderSettings,
    childTitle = "",
): Promise<void> {
    let attrs: Record<string, string>;
    try {
        attrs = await getBlockAttrs(parentId);
    } catch {
        return;
    }
    const patch: Record<string, string> = {};
    for (const key of childAttrKeys(settings)) {
        const value = asString(attrs[key]);
        if (!value.trim()) continue;
        const parsed = parsePropValue(value);
        const kept: string[] = [];
        let removed = false;
        for (const segment of parsed.segments) {
            if (segment.link && segment.id === childId) {
                removed = true;
                continue;
            }
            if (!segment.link && refMatchesId(segment.text, childId, childTitle)) {
                removed = true;
                continue;
            }
            kept.push(segment.link && segment.id
                ? formatLink({id: segment.id, label: segment.label || segment.text})
                : segment.text);
        }
        if (removed) patch[key] = kept.join("").trim();
    }
    if (Object.keys(patch).length) {
        try {
            await setBlockAttrs(parentId, patch);
        } catch {
            // 单个父级清理失败不阻断整体移动
        }
    }
}

/**
 * 设置某文档的父级。replace = 移动（旧父级移除），add = 增加父级（Ctrl 拖拽）。
 * 写子文档的 parent 属性；同时清理旧父级 children 属性里的反向引用，避免幽灵关系。
 */
export async function setNodeParents(
    id: string,
    parentIds: string[],
    graph: VirtualFolderGraph,
    mode: "replace" | "add" = "replace",
): Promise<void> {
    const node = graph.nodes.get(id);
    if (!node) throw new Error("文档不在当前图中");
    const settings = graph.settings;
    const current = node.parents.slice();
    const next: string[] = [];
    for (const pid of mode === "add" ? current.concat(parentIds) : parentIds) {
        if (pid && pid !== id && graph.nodes.has(pid) && !next.includes(pid)) next.push(pid);
    }
    const key = parentAttrKey(settings);
    const value = next.map(pid => linkTextFor(pid, graph)).join("\n");
    await setBlockAttrs(id, {[key]: value});
    const removed = current.filter(pid => !next.includes(pid));
    for (const pid of removed) await removeChildRef(pid, id, settings, node.title);
    try {
        await flushTransaction();
    } catch {
        // 让 blocks.ial 尽快刷入 SQL，失败时下一次重扫会兜底
    }
}

/** 从某个父级移除（右键菜单用）。 */
export async function removeNodeFromParent(
    id: string,
    parentId: string,
    graph: VirtualFolderGraph,
): Promise<void> {
    const node = graph.nodes.get(id);
    if (!node) return;
    await setNodeParents(id, node.parents.filter(pid => pid !== parentId), graph, "replace");
}

/** 把文档设为根：清空 parent 属性，并清理所有旧父级的 children 反向引用。 */
export async function makeNodeRoot(id: string, graph: VirtualFolderGraph): Promise<void> {
    await setNodeParents(id, [], graph, "replace");
}

export async function renameVirtualNode(id: string, title: string): Promise<void> {
    const clean = asString(title).trim();
    if (!clean) throw new Error("标题不能为空");
    await renameDocByID(id, clean);
    try {
        await flushTransaction();
    } catch {
        // 忽略刷新失败，下一次扫描会兜底
    }
}

export interface CreateChildResult {
    id: string;
}

export async function createVirtualChild(
    parentId: string,
    title: string,
    graph: VirtualFolderGraph,
): Promise<CreateChildResult> {
    const clean = asString(title).trim();
    if (!clean) throw new Error("标题不能为空");
    const parent = parentId ? graph.nodes.get(parentId) : null;
    let notebook = parent?.box || "";
    if (!notebook) {
        const notebooks = await lsNotebooks();
        notebook = asString(notebooks.find((n: any) => !n?.closed)?.id || notebooks[0]?.id);
    }
    if (!notebook) throw new Error("没有可用笔记本");
    const pathTitle = clean.replace(/[\\/]+/g, "-");
    const basePath = !parent && graph.settings.defaultNewNotePath
        ? `/${graph.settings.defaultNewNotePath.split("/").filter(Boolean).map(seg => seg.replace(/[\\/]+/g, "-")).join("/")}`
        : "";
    const id = await createDocWithMd(notebook, `${basePath}/${pathTitle}`, "", parent?.id || undefined);
    await flushTransaction();
    if (parent) {
        await setBlockAttrs(id, {[parentAttrKey(graph.settings)]: linkTextFor(parent.id, graph)});
    }
    return {id};
}

export async function createVirtualRoot(title: string, graph: VirtualFolderGraph): Promise<CreateChildResult> {
    return await createVirtualChild("", title, graph);
}

export async function deleteVirtualNode(id: string, graph: VirtualFolderGraph): Promise<void> {
    const node = graph.nodes.get(id);
    if (!node) return;
    for (const parentId of node.parents) await removeChildRef(parentId, id, graph.settings, node.title);
    for (const childId of node.children) {
        const child = graph.nodes.get(childId);
        if (!child) continue;
        const next = child.parents.filter(pid => pid !== id);
        await setBlockAttrs(childId, {
            [parentAttrKey(graph.settings)]: next.map(pid => linkTextFor(pid, graph)).join("\n"),
        });
    }
    await removeDocByID(id);
    try {
        await flushTransaction();
    } catch {
        // 忽略刷新失败
    }
}

// ===== 迁移工具 =====

export interface MigrationProgress {
    done: number;
    total: number;
    current: string;
}

export interface MigrationResult {
    updated: number;
    skipped: number;
    failed: number;
    messages: string[];
}

function physicalParentHPath(hpath: string): string {
    return hpathParent(hpath);
}

/** 物理目录 → 虚拟关系：按 hpath 找物理父文档，写入 parent 属性。 */
export async function convertPhysicalToVirtual(
    graph: VirtualFolderGraph,
    options: {overwrite?: boolean; onProgress?: (p: MigrationProgress) => void} = {},
): Promise<MigrationResult> {
    const byHPath = new Map<string, VirtualFolderNode>();
    for (const node of graph.nodes.values()) {
        if (node.hpath) byHPath.set(normalizePathKey(node.hpath), node);
    }
    const result: MigrationResult = {updated: 0, skipped: 0, failed: 0, messages: []};
    const total = graph.nodes.size;
    let done = 0;
    for (const node of graph.nodes.values()) {
        done++;
        options.onProgress?.({done, total, current: node.title});
        if (!node.hpath || node.hpath === "/") {
            result.skipped++;
            continue;
        }
        let parentHPath = physicalParentHPath(node.hpath);
        let parent: VirtualFolderNode | undefined;
        while (parentHPath && parentHPath !== "/") {
            parent = byHPath.get(normalizePathKey(parentHPath));
            if (parent) break;
            parentHPath = physicalParentHPath(parentHPath);
        }
        if (!parent || parent.id === node.id) {
            result.skipped++;
            continue;
        }
        const next = options.overwrite ? [parent.id] : (node.parents.includes(parent.id)
            ? node.parents.slice() : node.parents.concat(parent.id));
        try {
            await setBlockAttrs(node.id, {
                [parentAttrKey(graph.settings)]: next.map(pid => linkTextFor(pid, graph)).join("\n"),
            });
            result.updated++;
        } catch (error) {
            result.failed++;
            if (result.messages.length < 30) {
                result.messages.push(`${node.title}: ${(error as Error)?.message || String(error)}`);
            }
        }
    }
    if (result.updated) {
        try {
            await flushTransaction();
        } catch {
            // 刷新 SQL 失败不影响已写入的属性
        }
    }
    return result;
}

/**
 * 虚拟树 → 物理目录：只处理“恰好一个父级”的节点，按树自顶向下移动。
 * 多父级节点无法映射成单一物理目录，跳过并报告；跨笔记本也跳过。
 */
export async function convertVirtualToPhysical(
    graph: VirtualFolderGraph,
    options: {onProgress?: (p: MigrationProgress) => void} = {},
): Promise<MigrationResult> {
    const result: MigrationResult = {updated: 0, skipped: 0, failed: 0, messages: []};
    const cycleNodes = new Set<string>(graph.cycles.flat());
    const order: string[] = [];
    const visited = new Set<string>();
    const walk = (id: string) => {
        if (visited.has(id)) return;
        visited.add(id);
        order.push(id);
        for (const child of sortVirtualIds(graph.nodes.get(id)?.children || [], graph, "name", "asc", false)) {
            walk(child);
        }
    };
    for (const root of sortVirtualIds(graph.roots, graph, "name", "asc", false)) walk(root);
    for (const id of graph.nodes.keys()) if (!visited.has(id)) walk(id);
    const total = order.length;
    let done = 0;
    for (const id of order) {
        done++;
        const node = graph.nodes.get(id);
        if (!node) continue;
        options.onProgress?.({done, total, current: node.title});
        if (cycleNodes.has(id)) {
            result.skipped++;
            if (result.messages.length < 30) result.messages.push(`${node.title}: 处于循环引用中，已跳过`);
            continue;
        }
        if (node.parents.length > 1) {
            result.skipped++;
            if (result.messages.length < 30) result.messages.push(`${node.title}: 有多个父级，无法映射单一物理目录`);
            continue;
        }
        const parentId = node.parents[0] || "";
        if (!parentId) {
            result.skipped++;
            continue;
        }
        const parent = graph.nodes.get(parentId);
        if (!parent) {
            result.skipped++;
            continue;
        }
        if (parent.box !== node.box) {
            result.skipped++;
            if (result.messages.length < 30) result.messages.push(`${node.title}: 与父级不在同一笔记本，已跳过`);
            continue;
        }
        if (node.parentIdPhysical === parent.id) {
            result.skipped++;
            continue;
        }
        try {
            await moveDocsByID([node.id], parent.id);
            result.updated++;
        } catch (error) {
            result.failed++;
            if (result.messages.length < 30) {
                result.messages.push(`${node.title}: ${(error as Error)?.message || String(error)}`);
            }
        }
    }
    if (result.updated) {
        try {
            await flushTransaction();
        } catch {
            // 刷新 SQL 失败不影响已完成的移动
        }
    }
    return result;
}

/** 从单个文档读取属性（右键“编辑属性”/排障用）。 */
export async function readNodeAttrs(id: string): Promise<Record<string, string>> {
    return await getBlockAttrs(id);
}
