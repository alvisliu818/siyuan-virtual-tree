// Markdown 标题面包屑
//
// 语义对齐 siyuan-breadcrumb(E:\HOME\Code\siyuan\siyuan-breadcrumb):显示"当前位置的
// 层级路径",点某项**就地滚动定位**到目标,不跳走、不换页签、不进入聚焦。
// 区别在于:那个插件接管的是思源原生 protyle 的面包屑(块级),
// 而我们的 Markdown Tab 是 Vditor / Monaco 渲染的**磁盘 .md 文件**,没有 protyle,
// 所以按"标题"重建同款能力 —— 对纯 markdown 来说标题就是天然的层级路径。
//
// 与渲染引擎无关:数据一律从「内容容器里的 h1~h6 元素 + 当前选区」推导,
// 因此实时预览/阅读(Vditor)与源码(Monaco)两条路都能用,调用方只需给差别的两件事:
// 怎么取光标、怎么滚动。

import {Dialog, Menu, showMessage} from "siyuan";
import {readTextFile} from "../api/file";
import {listMarkdownFiles} from "../utils/markdown-files";
import {basename, dirname, isRemotePath, isSiyuanPath} from "../utils/path";
import {collectScanRoots} from "../utils/wikilink";
import {extractMarkdownTags} from "../utils/unlinked-files";

export interface MdHeadingCrumbSettings {
    /** 是否显示标题面包屑 */
    enabled: boolean;
    /** 每项最大字符数，0 = 不限制 */
    maxLength: number;
    /** 悬浮标题项显示同级标题 */
    enableSiblingsMenu: boolean;
    /** 显示「下一级」展开箭头 */
    enableNextLevel: boolean;
    /** 悬浮箭头/条目延时展开下级 */
    hoverExpandChildren: boolean;
    /** 悬浮条目本体也展开下级子菜单（由思源 Menu 子菜单承接） */
    hoverExpandOnItem: boolean;
    /** 悬浮文档图标显示同标签笔记 */
    enableRelatedPages: boolean;
    /** 面包屑包含当前所在标题最后一级 */
    includeCurrentHeading: boolean;
    /** 悬浮菜单最多显示条目 */
    maxMenuItems: number;
    /** 吸顶显示：滚动时固定在顶部 */
    sticky: boolean;
    /** 跟随光标/滚动自动更新 */
    followCursor: boolean;
    /** 悬浮菜单弹出延时（毫秒） */
    hoverDelayMs: number;
    /** 代码文件顶部按缩进显示函数/块层级 */
    codeBreadcrumb: boolean;
}

export const DEFAULT_MD_HEADING_CRUMB_SETTINGS: MdHeadingCrumbSettings = {
    enabled: true,
    maxLength: 40,
    enableSiblingsMenu: true,
    enableNextLevel: true,
    hoverExpandChildren: true,
    hoverExpandOnItem: true,
    enableRelatedPages: true,
    includeCurrentHeading: true,
    maxMenuItems: 20,
    sticky: false,
    followCursor: true,
    hoverDelayMs: 160,
    codeBreadcrumb: true,
};

const MD_CRUMB_SETTINGS_KEY = "syfe-md-heading-crumbs-settings-v1";

function crumbInt(v: any, fallback: number, min: number, max: number): number {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

export function normalizeMdHeadingCrumbSettings(raw: any): MdHeadingCrumbSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const bool = (v: any, fallback: boolean) => typeof v === "boolean" ? v : fallback;
    return {
        enabled: bool(src.enabled, true),
        maxLength: crumbInt(src.maxLength, DEFAULT_MD_HEADING_CRUMB_SETTINGS.maxLength, 0, 300),
        enableSiblingsMenu: bool(src.enableSiblingsMenu, true),
        enableNextLevel: bool(src.enableNextLevel, true),
        hoverExpandChildren: bool(src.hoverExpandChildren, true),
        hoverExpandOnItem: bool(src.hoverExpandOnItem, true),
        enableRelatedPages: bool(src.enableRelatedPages, true),
        includeCurrentHeading: bool(src.includeCurrentHeading, true),
        maxMenuItems: crumbInt(src.maxMenuItems, DEFAULT_MD_HEADING_CRUMB_SETTINGS.maxMenuItems, 1, 100),
        sticky: bool(src.sticky, false),
        followCursor: bool(src.followCursor, true),
        hoverDelayMs: crumbInt(src.hoverDelayMs, DEFAULT_MD_HEADING_CRUMB_SETTINGS.hoverDelayMs, 0, 5000),
        codeBreadcrumb: bool(src.codeBreadcrumb, true),
    };
}

export function getMdHeadingCrumbSettings(): MdHeadingCrumbSettings {
    try {
        const raw = localStorage.getItem(MD_CRUMB_SETTINGS_KEY);
        return normalizeMdHeadingCrumbSettings(raw ? JSON.parse(raw) : null);
    } catch {
        return {...DEFAULT_MD_HEADING_CRUMB_SETTINGS};
    }
}

export function saveMdHeadingCrumbSettings(next: MdHeadingCrumbSettings): MdHeadingCrumbSettings {
    const normalized = normalizeMdHeadingCrumbSettings(next);
    try {
        localStorage.setItem(MD_CRUMB_SETTINGS_KEY, JSON.stringify(normalized));
    } catch {
        // 隐私模式/容量不足时不阻断
    }
    try {
        window.dispatchEvent(new CustomEvent("syfe-md-crumbs-settings"));
    } catch {
        // 非浏览器环境忽略
    }
    return normalized;
}

export interface MdRelatedPage {
    path: string;
    title: string;
    /** 与当前笔记共同的标签 */
    tags: string[];
    score?: number;
}

const relatedCache = new Map<string, {at: number; pages: MdRelatedPage[]}>();
const relatedPending = new Map<string, Promise<MdRelatedPage[]>>();

/** 按同标签查找其他笔记（对齐 Breadcrumb Nav 的「悬浮文件名显示同标签笔记」），缓存 10 秒。 */
/** 只扫描与当前文件最相关的本地范围：优先它所在的挂载根，其次当前目录与 /data，
 * 避免为了找同标签笔记遍历所有挂载盘（外部大目录会导致菜单迟迟不出现）。 */
function relatedScanRoots(currentPath: string): string[] {
    const norm = (p: string) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const cur = norm(currentPath);
    const curLower = cur.toLowerCase();
    const containing = collectScanRoots()
        .map(norm)
        .filter(r => r && !isRemotePath(r) && (curLower === r.toLowerCase() || curLower.startsWith(r.toLowerCase() + "/")))
        .sort((a, b) => b.length - a.length)[0];
    if (containing) return [containing];
    const out: string[] = [];
    if (isSiyuanPath(currentPath)) out.push("/data");
    const dir = norm(dirname(currentPath));
    if (dir && !out.some(r => r.toLowerCase() === dir.toLowerCase())) out.push(dir);
    if (!out.length) out.push("/data");
    return out;
}

export async function findRelatedPagesByTags(currentPath: string, currentText: string, limit = 20): Promise<MdRelatedPage[]> {
    const currentTags = extractMarkdownTags(currentText || "");
    if (!currentTags.length) return [];
    const currentLower = currentTags.map(t => t.toLowerCase());
    const key = `${(currentPath || "").toLowerCase()}|${currentLower.slice().sort().join(",")}`;
    const cached = relatedCache.get(key);
    if (cached && Date.now() - cached.at < 10000) return cached.pages.slice(0, limit);
    const pending = relatedPending.get(key);
    if (pending) return (await pending).slice(0, limit);
    const tagSet = new Set(currentLower);
    const job = (async (): Promise<MdRelatedPage[]> => {
        try {
            const files = await listMarkdownFiles({maxFiles: 500, maxDirs: 3000, roots: relatedScanRoots(currentPath)});
            const out: MdRelatedPage[] = [];
            let next = 0;
            const workers = Array.from({length: Math.min(8, files.length)}, async () => {
                for (;;) {
                    const i = next++;
                    if (i >= files.length) return;
                    const file = files[i];
                    if (file.path.toLowerCase() === (currentPath || "").toLowerCase()) continue;
                    let text = "";
                    try {
                        text = await readTextFile(file.path);
                    } catch {
                        continue;
                    }
                    const shared = extractMarkdownTags(text).filter(t => tagSet.has(t.toLowerCase()));
                    if (!shared.length) continue;
                    out.push({
                        path: file.path,
                        title: basename(file.path).replace(/\.md$/i, ""),
                        tags: shared,
                        score: shared.length,
                    });
                }
            });
            await Promise.all(workers);
            out.sort((a, b) => (b.score || 0) - (a.score || 0) || a.title.localeCompare(b.title, "zh-CN"));
            const pages = out.slice(0, 100);
            relatedCache.set(key, {at: Date.now(), pages});
            if (relatedCache.size > 40) relatedCache.clear();
            return pages;
        } finally {
            relatedPending.delete(key);
        }
    })();
    relatedPending.set(key, job);
    return (await job).slice(0, limit);
}

export function openMdHeadingCrumbSettingsDialog(): void {
    let s = getMdHeadingCrumbSettings();
    const dialog = new Dialog({
        title: "Markdown 标题面包屑设置",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-mdcrumb-settings">
            <div class="syfe-mdcrumb-settings__hint">控制 Markdown 页签内「H1 › H2 › …」面包屑：悬浮标题项看同级、悬浮箭头看下一级、悬浮文档图标看同标签笔记；设置保存在本机浏览器。</div>
            <label class="syfe-mdcrumb-settings__row"><span>启用标题面包屑</span><input type="checkbox" class="b3-switch" data-set="enabled" ${s.enabled ? "checked" : ""}></label>
            <label class="syfe-mdcrumb-settings__row"><span>每项最大字符数（0 = 不限制）</span><input type="number" class="b3-text-field" min="0" max="300" data-set="maxLength" value="${s.maxLength}"></label>
            <label class="syfe-mdcrumb-settings__row"><span>悬浮标题项显示同级标题</span><input type="checkbox" class="b3-switch" data-set="enableSiblingsMenu" ${s.enableSiblingsMenu ? "checked" : ""}></label>
            <label class="syfe-mdcrumb-settings__row"><span>显示「下一级」展开箭头</span><input type="checkbox" class="b3-switch" data-set="enableNextLevel" ${s.enableNextLevel ? "checked" : ""}></label>
            <label class="syfe-mdcrumb-settings__row"><span>悬浮展开下级/同级（160ms 延时）</span><input type="checkbox" class="b3-switch" data-set="hoverExpandChildren" ${s.hoverExpandChildren ? "checked" : ""}></label>
            <label class="syfe-mdcrumb-settings__row"><span>菜单项悬浮条目本体即展开下一级</span><input type="checkbox" class="b3-switch" data-set="hoverExpandOnItem" ${s.hoverExpandOnItem ? "checked" : ""}></label>
            <label class="syfe-mdcrumb-settings__row"><span>悬浮文档图标显示同标签笔记</span><input type="checkbox" class="b3-switch" data-set="enableRelatedPages" ${s.enableRelatedPages ? "checked" : ""}></label>
            <label class="syfe-mdcrumb-settings__row"><span>面包屑包含当前所在标题</span><input type="checkbox" class="b3-switch" data-set="includeCurrentHeading" ${s.includeCurrentHeading ? "checked" : ""}></label>
            <label class="syfe-mdcrumb-settings__row"><span>悬浮菜单最多条目</span><input type="number" class="b3-text-field" min="1" max="100" data-set="maxMenuItems" value="${s.maxMenuItems}"></label>
            <label class="syfe-mdcrumb-settings__row"><span>吸顶显示（滚动时固定在顶部）</span><input type="checkbox" class="b3-switch" data-set="sticky" ${s.sticky ? "checked" : ""}></label>
            <label class="syfe-mdcrumb-settings__row"><span>跟随光标/滚动自动更新</span><input type="checkbox" class="b3-switch" data-set="followCursor" ${s.followCursor ? "checked" : ""}></label>
            <label class="syfe-mdcrumb-settings__row"><span>悬浮弹出延时（毫秒，0 = 立即）</span><input type="number" class="b3-text-field" min="0" max="5000" data-set="hoverDelayMs" value="${s.hoverDelayMs}"></label>
            <label class="syfe-mdcrumb-settings__row"><span>代码文件顶部缩进面包屑</span><input type="checkbox" class="b3-switch" data-set="codeBreadcrumb" ${s.codeBreadcrumb ? "checked" : ""}></label>
            <div class="syfe-mdcrumb-settings__actions">
                <button class="b3-button b3-button--outline" data-act="reset">恢复默认</button>
                <button class="b3-button" data-act="save">保存设置</button>
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const read = (): MdHeadingCrumbSettings => {
        const next: any = {...s};
        root.querySelectorAll<HTMLInputElement>("[data-set]").forEach(el => {
            const key = el.dataset.set!;
            next[key] = el.type === "checkbox" ? el.checked : el.value;
        });
        return normalizeMdHeadingCrumbSettings(next);
    };
    root.querySelector('[data-act="save"]')?.addEventListener("click", () => {
        s = saveMdHeadingCrumbSettings(read());
        showMessage("标题面包屑设置已保存", 2000, "info");
        dialog.destroy();
    });
    root.querySelector('[data-act="reset"]')?.addEventListener("click", () => {
        s = saveMdHeadingCrumbSettings({...DEFAULT_MD_HEADING_CRUMB_SETTINGS});
        showMessage("已恢复默认设置", 2000, "info");
        dialog.destroy();
    });
    root.querySelector('[data-act="cancel"]')?.addEventListener("click", () => dialog.destroy());
}

export interface HeadingCrumb {
    /** 1~6 */
    level: number;
    text: string;
    /** Vditor 模式:标题元素 */
    element?: HTMLElement;
    /** Monaco 模式:行号(1-based) */
    line?: number;
    /** 是否还有下级标题(决定要不要渲染展开箭头) */
    hasChildren?: boolean;
}

/**
 * 标题路径 → HTML。复用编辑器路径面包屑的 seg/sep 样式,不维护第二套 CSS
 *
 * 结构对齐思源原生面包屑(siyuan-breadcrumb 接管的 .protyle-breadcrumb):
 * 每一项之间是同一个 `#iconRight` 右箭头,既是分隔符;**有下级时它本身就是
 * 可点按钮**,点开子级菜单 —— 即"展开子级"与"箭头"是同一个控件,不分开渲染。
 * 最后一级(当前所在标题)之后不加箭头;它有下级时仍保留可展开按钮。
 */
export function renderHeadingSegments(crumbs: HeadingCrumb[], doc?: {icon: boolean; hasChildren: boolean; maxLength?: number; showArrows?: boolean}): string {
    const out: string[] = [];
    const maxLen = doc?.maxLength ?? 40;
    const showArrows = doc?.showArrows !== false;
    // 纯装饰的箭头:仅分隔,不可点
    const sepArrow = () =>
        `<span class="syfe-editor__sep"><svg class="syfe-editor__arrow"><use xlink:href="#iconRight"></use></svg></span>`;
    // 可展开的箭头:按钮形态,点击列出子级(data-hexp/data-hdocexp 由调用方绑定)
    const expArrow = (attrs: string) =>
        showArrows
            ? `<button class="syfe-editor__arrow syfe-editor__arrow--exp" ${attrs} type="button" tabindex="-1">` +
                `<svg><use xlink:href="#iconRight"></use></svg></button>`
            : sepArrow();
    // 文档根(对齐思源原生面包屑的首项):点击回文档顶部
    if (doc?.icon) {
        out.push(
            `<span class="syfe-editor__seg syfe-md__hdoc" data-hdoc="1" title="文档开头">` +
            `<svg class="syfe-md__docicon"><use xlink:href="#iconFile"></use></svg></span>`,
        );
        // 根与第一级之间:有子级渲染可展开按钮,否则纯装饰箭头;没有标题时连箭头都不要
        if (crumbs.length > 0 || doc.hasChildren) {
            out.push(doc.hasChildren
                ? expArrow(`data-hdocexp="1" title="展开一级标题" aria-label="展开一级标题"`)
                : sepArrow());
        }
    }
    crumbs.forEach((c, i) => {
        const isLast = i === crumbs.length - 1;
        const label = maxLen > 0 && c.text.length > maxLen ? c.text.slice(0, maxLen) + "…" : c.text;
        out.push(
            `<span class="syfe-editor__seg" data-hidx="${i}" title="H${c.level} · 点击定位">${escapeHTML(label)}</span>`,
        );
        // 最后一级之后不加箭头(对齐原生);它有下级时仍保留可展开按钮
        if (isLast) {
            if (c.hasChildren) {
                out.push(expArrow(`data-hexp="${i}" title="展开下级标题" aria-label="展开下级标题"`));
            }
            return;
        }
        out.push(c.hasChildren
            ? expArrow(`data-hexp="${i}" title="展开下级标题" aria-label="展开下级标题"`)
            : sepArrow());
    });
    return out.join("");
}

/**
 * 从 DOM 推导标题路径。
 *
 * "当前所在标题"优先取光标所在的标题元素;光标不在标题里时,取**文档顺序上
 * 最后一个不晚于光标的标题**(即光标正处于谁的正文里)。随后从文档开头重新
 * 按层级压栈,得到 H1 › H2 › … 的完整祖先链。
 */
export function headingPathFromDom(container: HTMLElement | null, caretNode: Node | null): HeadingCrumb[] {
    if (!container) return [];
    const all = Array.from(container.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
    if (all.length === 0) return [];

    let current: HTMLElement | null = null;
    if (caretNode && container.contains(caretNode)) {
        // 光标在本容器里:优先取所在标题,否则取文档顺序上最后一个不晚于光标的标题
        const host = caretNode instanceof HTMLElement ? caretNode : caretNode.parentElement;
        if (host) current = host.closest("h1,h2,h3,h4,h5,h6") as HTMLElement | null;
        if (!current) {
            // DOCUMENT_POSITION_PRECEDING: 标题在光标之前 → 光标处于该标题的正文里
            for (const h of all) {
                if (h.compareDocumentPosition(caretNode) & Node.DOCUMENT_POSITION_PRECEDING) current = h;
                else break;
            }
        }
    }
    // 光标不在本文档(刚打开还没点进去 / 焦点在别的页签):按文档开头算,
    // 显示第一条标题路径。不能拿别的页签的光标做文档顺序比较 —— 那是任意值。
    if (!current) current = all[0];

    const stack: HTMLElement[] = [];
    for (const h of all) {
        const lv = levelOf(h);
        while (stack.length && levelOf(stack[stack.length - 1]) >= lv) stack.pop();
        stack.push(h);
        if (h === current) break;
    }
    return stack.map((h) => ({level: levelOf(h), text: textOf(h), element: h}));
}

/**
 * 从文本推导标题路径(Monaco 源码模式)。
 * 跳过 ``` / ~~~ 代码围栏里的 `#` 行,否则代码示例会被误当成标题。
 */
export function headingPathFromText(text: string, caretLine: number): HeadingCrumb[] {
    if (!text) return [];
    const lines = text.split("\n");
    const re = /^(#{1,6})\s+(.*)$/;
    let fence: string | null = null;
    const stack: Array<{level: number; text: string; line: number}> = [];
    // 扫到光标行(含):光标正好停在标题行上时,该标题也要进路径
    const limit = Math.max(0, Math.min(lines.length, caretLine || 1));
    for (let i = 0; i < limit; i++) {
        const line = lines[i];
        const fenceMatch = /^\s{0,3}(```|~~~)/.exec(line);
        if (fenceMatch) {
            const mark = fenceMatch[1];
            if (fence === null) fence = mark;
            else if (fence === mark) fence = null;
            continue;
        }
        if (fence !== null) continue;
        const m = re.exec(line);
        if (!m) continue;
        const lv = m[1].length;
        while (stack.length && stack[stack.length - 1].level >= lv) stack.pop();
        stack.push({level: lv, text: m[2].trim() || `第 ${i + 1} 行`, line: i + 1});
    }
    return stack.map((s) => ({level: s.level, text: s.text, line: s.line}));
}

/**
 * 某个标题的**直接下级**标题(DOM 版)。
 * 从该标题往后扫,收集层级 = 自身+1 的标题;遇到层级 ≤ 自身的就停(那是它的兄弟/长辈)。
 */
export function childHeadingsOfDom(container: HTMLElement | null, crumb: HeadingCrumb): HeadingCrumb[] {
    if (!container) return [];
    const all = Array.from(container.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
    // level 0 = 文档根:所有一级标题都是它的孩子
    if (crumb.level === 0) {
        return all.filter(h => levelOf(h) === 1).map(h => ({level: 1, text: textOf(h), element: h}));
    }
    if (!crumb.element) return [];
    const start = all.indexOf(crumb.element);
    if (start < 0) return [];
    const out: HeadingCrumb[] = [];
    for (let i = start + 1; i < all.length; i++) {
        const lv = levelOf(all[i]);
        if (lv <= crumb.level) break;
        if (lv === crumb.level + 1) out.push({level: lv, text: textOf(all[i]), element: all[i]});
    }
    return out;
}

/** 某个标题的直接下级标题(文本版,Monaco 源码模式;同样跳过代码围栏) */
export function childHeadingsOfText(text: string, crumb: HeadingCrumb): HeadingCrumb[] {
    if (!text) return [];
    if (!crumb.line && crumb.level !== 0) return [];
    const isRoot = crumb.level === 0;
    const startLine = isRoot ? 1 : (crumb.line as number);   // level 0 = 文档根,从头扫起
    const lines = text.split("\n");
    const re = /^(#{1,6})\s+(.*)$/;
    let fence: string | null = null;
    const out: HeadingCrumb[] = [];
    for (let i = startLine - 1; i < lines.length; i++) {
        const line = lines[i];
        const fenceMatch = /^\s{0,3}(```|~~~)/.exec(line);
        if (fenceMatch) {
            const mark = fenceMatch[1];
            if (fence === null) fence = mark;
            else if (fence === mark) fence = null;
            continue;
        }
        if (fence !== null) continue;
        // 非文档根时,起始行本身是当前标题,跳过
        if (!isRoot && i + 1 <= startLine) continue;
        const m = re.exec(line);
        if (!m) continue;
        const lv = m[1].length;
        if (!isRoot && lv <= crumb.level) break;
        if (lv === crumb.level + 1) out.push({level: lv, text: m[2].trim() || `第 ${i + 1} 行`, line: i + 1});
    }
    return out;
}

/** 文档内全部标题（DOM 版），用于计算同级标题。 */
export function allHeadingsOfDom(container: HTMLElement | null): HeadingCrumb[] {
    if (!container) return [];
    return Array.from(container.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")).map(h => ({
        level: levelOf(h),
        text: textOf(h),
        element: h,
    }));
}

/** 文档内全部标题（文本版，跳过代码围栏），用于计算同级标题。 */
export function allHeadingsOfText(text: string): HeadingCrumb[] {
    if (!text) return [];
    const lines = text.split("\n");
    const re = /^(#{1,6})\s+(.*)$/;
    const out: HeadingCrumb[] = [];
    let fence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fenceMatch = /^\s{0,3}(```|~~~)/.exec(line);
        if (fenceMatch) {
            const mark = fenceMatch[1];
            if (fence === null) fence = mark;
            else if (fence === mark) fence = null;
            continue;
        }
        if (fence !== null) continue;
        const m = re.exec(line);
        if (!m) continue;
        out.push({level: m[1].length, text: m[2].trim() || `第 ${i + 1} 行`, line: i + 1});
    }
    return out;
}

function headingMatches(a: HeadingCrumb, b: HeadingCrumb): boolean {
    if (a.element && b.element) return a.element === b.element;
    if (a.line && b.line) return a.line === b.line && a.level === b.level;
    return a.level === b.level && a.text === b.text;
}

/**
 * 计算某个标题的同级标题：同一父标题下、同层级的全部标题（含自身）。
 * 父标题按标题层级栈计算；没有父标题时归到文档根（parent = -1）。
 */
export function siblingHeadings(all: HeadingCrumb[], current: HeadingCrumb): HeadingCrumb[] {
    if (!all.length) return [];
    const parents: number[] = [];
    const stack: number[] = [];
    for (let i = 0; i < all.length; i++) {
        const h = all[i];
        while (stack.length && all[stack[stack.length - 1]].level >= h.level) stack.pop();
        parents.push(stack.length ? stack[stack.length - 1] : -1);
        stack.push(i);
    }
    let idx = all.findIndex(h => headingMatches(h, current));
    if (idx < 0) return [current];
    const p = parents[idx];
    return all.filter((h, i) => parents[i] === p && h.level === current.level);
}

export interface HeadingCrumbsHost {
    /** 面包屑行容器 */
    bar: HTMLElement;
    /** 当前内容容器(Vditor 渲染区 / Monaco 容器) */
    contentEl: () => HTMLElement | null;
    /** 当前光标节点(Vditor 模式);Monaco 模式返回 null */
    caretNode: () => Node | null;
    /** 是否源码(Monaco)模式 */
    isSource: () => boolean;
    /** 源码文本 */
    sourceText: () => string;
    /** 源码光标行(1-based) */
    sourceLine: () => number;
    /** 点击后的滚动定位 */
    jump: (crumb: HeadingCrumb) => void;
    /** 点文档图标:回到文档顶部(可选;不给则图标点了没反应) */
    jumpDocStart?: () => void;
    /**
     * 右键「复制链接」:crumb 为 null 表示复制整个文件的链接(右键文档图标)。
     * 由调用方按当前模式决定链接形态(Markdown 标题用锚点、源码模式用行号)。
     * 不提供时不显示该项。
     */
    copyLink?: (crumb: HeadingCrumb | null) => void;
    /** 悬浮文档图标：返回与当前笔记同标签的其他笔记（Breadcrumb Nav 同标签笔记菜单） */
    getRelatedPages?: (limit: number) => Promise<MdRelatedPage[]>;
    /** 点击同标签笔记条目 */
    openPath?: (path: string) => void;
}

export interface HeadingCrumbsHandle {
    /** 重新计算并渲染 */
    refresh(): void;
    dispose(): void;
}

/** 一键接线:内部管 selectionchange(防抖)+ 点击委托,返回 refresh/dispose */
export function enableHeadingCrumbs(host: HeadingCrumbsHost): HeadingCrumbsHandle {
    let debounce: number | undefined;
    let hoverTimer: number | undefined;
    let closeTimer: number | undefined;
    let hoverAnchor: Element | null = null;
    let activeMenu: Menu | null = null;

    const crumbsNow = (): HeadingCrumb[] => host.isSource()
        ? headingPathFromText(host.sourceText(), host.sourceLine())
        : headingPathFromDom(host.contentEl(), host.caretNode());

    // 某一级的直接下级标题(按当前模式取数)
    const childrenOf = (c: HeadingCrumb): HeadingCrumb[] => host.isSource()
        ? childHeadingsOfText(host.sourceText(), c)
        : childHeadingsOfDom(host.contentEl(), c);

    // 递归构建下级菜单:每个有下级的子项都带 submenu,悬浮即展开下一级。
    // 标题层级最多 6 级,level 单调递增,递归天然收敛,无需额外深度护栏。
    // iconHTML 传空串:思源的 addItem 默认无条件渲染左侧图标位(空 <use xlink:href="#">),
    // 传 iconHTML 走它的另一条分支,菜单项左侧就干净了(见思源 menus/Menu.ts 的 iconHTML 分支)
    const buildChildItems = (crumb: HeadingCrumb): any[] => {
        return childrenOf(crumb).map(k => {
            const sub = buildChildItems(k);
            return {
                icon: `iconH${Math.min(6, Math.max(1, k.level))}`,
                label: `H${k.level} ${k.text}`,
                click: () => host.jump(k),
                submenu: sub.length > 0 ? sub : undefined,
            };
        });
    };

    const cancelClose = () => {
        if (closeTimer) {
            window.clearTimeout(closeTimer);
            closeTimer = undefined;
        }
    };

    const cancelHover = () => {
        if (hoverTimer) {
            window.clearTimeout(hoverTimer);
            hoverTimer = undefined;
        }
        hoverAnchor = null;
    };

    const closeActiveMenu = () => {
        if (activeMenu) {
            try { activeMenu.close(); } catch { /* 已关闭 */ }
            activeMenu = null;
        }
    };

    const closeMenuSoon = () => {
        cancelClose();
        closeTimer = window.setTimeout(() => {
            closeTimer = undefined;
            closeActiveMenu();
        }, 240);
    };

    const openHoverMenu = (anchor: Element, items: any[], emptyLabel: string) => {
        cancelClose();
        closeActiveMenu();
        const menu = new Menu();
        if (!items.length) menu.addItem({icon: "iconInfo", label: emptyLabel, click: () => {}});
        else items.forEach(it => menu.addItem(it));
        const rect = anchor.getBoundingClientRect();
        menu.open({x: rect.left, y: rect.bottom + 4});
        activeMenu = menu;
        menu.element?.addEventListener("mouseenter", () => cancelClose());
        menu.element?.addEventListener("mouseleave", () => closeMenuSoon());
    };

    const scheduleHover = (anchor: Element, fn: () => void | Promise<void>) => {
        cancelHover();
        hoverAnchor = anchor;
        const delay = Math.max(0, Number(getMdHeadingCrumbSettings().hoverDelayMs) || 0);
        hoverTimer = window.setTimeout(() => {
            hoverTimer = undefined;
            const cur = hoverAnchor;
            if (cur !== anchor) return;
            const task = fn();
            if (task && typeof (task as Promise<void>).then === "function") {
                void (task as Promise<void>).catch(() => {});
            }
        }, delay);
    };

    const refresh = () => {
        const bar = host.bar;
        if (!bar) return;
        const settings = getMdHeadingCrumbSettings();
        bar.classList.toggle("is-sticky", !!settings.sticky);
        if (!settings.enabled) {
            bar.innerHTML = "";
            bar.style.display = "none";
            return;
        }
        const fullCrumbs = crumbsNow();
        if (fullCrumbs.length === 0) {
            bar.innerHTML = "";
            bar.style.display = "none";
            return;
        }
        // 标记每级有没有下级(决定要不要渲染展开箭头);
        // 中间的级必然有(下一级就是它的孩子),只有最后一级需要现查
        for (let i = 0; i < fullCrumbs.length; i++) {
            fullCrumbs[i].hasChildren = i < fullCrumbs.length - 1 || childrenOf(fullCrumbs[i]).length > 0;
        }
        const crumbs = settings.includeCurrentHeading ? fullCrumbs : fullCrumbs.slice(0, -1);
        if (!crumbs.length) {
            // 只要文档根时仍保留文件图标（若有标题则保留可展开的一级入口）
            const docHasChildren = fullCrumbs.some(c => c.level === 1);
            bar.innerHTML = renderHeadingSegments([], {icon: true, hasChildren: docHasChildren, maxLength: settings.maxLength, showArrows: settings.enableNextLevel});
            bar.style.display = "";
            return;
        }
        // 文档根图标:有一级标题才渲染展开箭头
        const docHasChildren = fullCrumbs.some(c => c.level === 1);
        bar.innerHTML = renderHeadingSegments(crumbs, {
            icon: true,
            hasChildren: docHasChildren,
            maxLength: settings.maxLength,
            showArrows: settings.enableNextLevel,
        });
        bar.style.display = "";
        // 滚动到最右,保证最后一级(当前所在标题)可见
        requestAnimationFrame(() => { bar.scrollLeft = bar.scrollWidth; });
    };

    const onSelection = () => {
        if (!getMdHeadingCrumbSettings().followCursor) return;
        // selectionchange 在输入时会密集触发,防抖;且只关心落在内容区里的选区
        if (debounce) window.clearTimeout(debounce);
        debounce = window.setTimeout(() => {
            debounce = undefined;
            const content = host.contentEl();
            const sel = window.getSelection();
            if (content && sel && sel.anchorNode && !content.contains(sel.anchorNode)) return;
            refresh();
        }, 120);
    };

    const onClick = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        // 文档根图标:回到文档顶部
        if (target.closest("[data-hdoc]")) {
            e.stopPropagation();
            e.preventDefault();
            host.jumpDocStart?.();
            return;
        }
        // 文档根的展开箭头:列出所有一级标题(同样级联下钻)
        const docExp = target.closest("[data-hdocexp]") as HTMLElement | null;
        if (docExp) {
            e.stopPropagation();
            e.preventDefault();
            const menu = new Menu();
            const items = buildChildItems({level: 0, text: "doc"});
            if (items.length === 0) {
                menu.addItem({icon: "iconInfo", label: "无一级标题", click: () => {}});
            } else {
                items.forEach(it => menu.addItem(it));
            }
            const rect = docExp.getBoundingClientRect();
            menu.open({x: rect.left, y: rect.bottom + 4});
            return;
        }
        // 展开箭头:列出直接下级标题,选中即跳转(面包屑随之延伸到那一级);
        // 子项上继续悬浮还能展开它的下级 —— 级联子菜单,可一路钻到最深层
        const exp = target.closest("[data-hexp]") as HTMLElement | null;
        if (exp) {
            // 不拦的话,这次 click 会继续冒泡到 document,把刚 open 的菜单又立刻关掉
            e.stopPropagation();
            e.preventDefault();
            const idx = Number(exp.dataset.hexp);
            const crumb = crumbsNow()[idx];
            if (!crumb) return;
            const menu = new Menu();
            const items = buildChildItems(crumb);
            if (items.length === 0) {
                menu.addItem({icon: "iconInfo", label: "无下级标题", click: () => {}});
            } else {
                items.forEach(it => menu.addItem(it));
            }
            const rect = exp.getBoundingClientRect();
            menu.open({x: rect.left, y: rect.bottom + 4});
            return;
        }
        // 普通分段:就地滚动定位到该标题
        const seg = target.closest("[data-hidx]") as HTMLElement | null;
        if (!seg) return;
        const idx = Number(seg.dataset.hidx);
        if (!Number.isFinite(idx)) return;
        const crumb = crumbsNow()[idx];
        if (!crumb) return;
        host.jump(crumb);
    };

    const onHover = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (!target) return;
        const settings = getMdHeadingCrumbSettings();
        if (!settings.enabled || !settings.hoverExpandChildren) return;

        const docIcon = target.closest("[data-hdoc]") as HTMLElement | null;
        if (docIcon) {
            if (!settings.enableRelatedPages || !host.getRelatedPages || !host.openPath) return;
            scheduleHover(docIcon, async () => {
                const pages = await host.getRelatedPages!(settings.maxMenuItems);
                if (hoverAnchor !== docIcon) return;
                const items = pages.slice(0, settings.maxMenuItems).map(p => ({
                    icon: "iconFileText",
                    label: `${p.title}${p.tags.length ? "  " + p.tags.slice(0, 4).map(t => `#${t}`).join(" ") : ""}`,
                    click: () => host.openPath!(p.path),
                }));
                openHoverMenu(docIcon, items, "没有同标签的其他笔记");
            });
            return;
        }

        const exp = target.closest("[data-hexp],[data-hdocexp]") as HTMLElement | null;
        if (exp) {
            if (!settings.enableNextLevel) return;
            scheduleHover(exp, () => {
                if (hoverAnchor !== exp) return;
                if (exp.dataset.hdocexp) {
                    const items = buildChildItems({level: 0, text: "doc"}).slice(0, settings.maxMenuItems);
                    openHoverMenu(exp, items, "无一级标题");
                    return;
                }
                const idx = Number(exp.dataset.hexp);
                const crumb = crumbsNow()[idx];
                if (!crumb) return;
                const items = buildChildItems(crumb).slice(0, settings.maxMenuItems);
                openHoverMenu(exp, items, "无下级标题");
            });
            return;
        }

        const seg = target.closest("[data-hidx]") as HTMLElement | null;
        if (!seg) return;
        if (!settings.enableSiblingsMenu || !settings.hoverExpandOnItem) return;
        scheduleHover(seg, () => {
            if (hoverAnchor !== seg) return;
            const idx = Number(seg.dataset.hidx);
            const current = crumbsNow()[idx];
            if (!current) return;
            const all = host.isSource() ? allHeadingsOfText(host.sourceText()) : allHeadingsOfDom(host.contentEl());
            const siblings = siblingHeadings(all, current).slice(0, settings.maxMenuItems);
            const items = siblings.map(h => ({
                icon: `iconH${Math.min(6, Math.max(1, h.level))}`,
                label: `H${h.level} ${h.text}${headingMatches(h, current) ? "  · 当前" : ""}`,
                click: () => host.jump(h),
            }));
            openHoverMenu(seg, items, "无同级标题");
        });
    };

    const onLeave = (e: MouseEvent) => {
        const to = e.relatedTarget as Node | null;
        if (to && host.bar.contains(to)) return;
        cancelHover();
        if (activeMenu) closeMenuSoon();
    };

    const onSettingsChanged = () => refresh();

    // 右键:复制「能定位到这里」的 Markdown 链接(详见 utils/file-ref.ts)
    // 文档图标 → 文件本身;某一级标题 → 带锚点/行号的链接
    const onContextMenu = (e: MouseEvent) => {
        if (!host.copyLink) return;
        const target = e.target as HTMLElement | null;
        if (!target) return;
        const docIcon = target.closest("[data-hdoc]");
        const seg = target.closest("[data-hidx]") as HTMLElement | null;
        if (!docIcon && !seg) return;
        e.preventDefault();
        e.stopPropagation();
        let crumb: HeadingCrumb | null = null;
        if (seg) {
            const idx = Number(seg.dataset.hidx);
            crumb = Number.isFinite(idx) ? (crumbsNow()[idx] || null) : null;
            if (!crumb) return;
        }
        const menu = new Menu();
        menu.addItem({
            icon: "iconLink",
            label: crumb ? `复制「${crumb.text}」链接` : "复制文件链接",
            click: () => host.copyLink!(crumb),
        });
        menu.open({x: e.clientX, y: e.clientY});
    };

    host.bar.addEventListener("click", onClick);
    host.bar.addEventListener("contextmenu", onContextMenu);
    host.bar.addEventListener("mouseover", onHover);
    host.bar.addEventListener("mouseout", onLeave);
    document.addEventListener("selectionchange", onSelection);
    window.addEventListener("syfe-md-crumbs-settings", onSettingsChanged);
    refresh();

    return {
        refresh,
        dispose() {
            if (debounce) window.clearTimeout(debounce);
            cancelHover();
            cancelClose();
            closeActiveMenu();
            host.bar.removeEventListener("click", onClick);
            host.bar.removeEventListener("contextmenu", onContextMenu);
            host.bar.removeEventListener("mouseover", onHover);
            host.bar.removeEventListener("mouseout", onLeave);
            document.removeEventListener("selectionchange", onSelection);
            window.removeEventListener("syfe-md-crumbs-settings", onSettingsChanged);
        },
    };
}

/** 代码文件缩进大纲：把以 `:` 或 `{` 结尾的块头按缩进串成路径（对齐 Breadcrumb Nav codeOutline）。 */
export interface CodeOutlineCrumb {
    line: number;
    text: string;
    indent: number;
}

export function buildCodeCrumbsAtLine(text: string, line1: number): CodeOutlineCrumb[] {
    const lines = String(text || "").split(/\r?\n/);
    const stack: CodeOutlineCrumb[] = [];
    let chain: CodeOutlineCrumb[] = [];
    const indentOf = (raw: string) => {
        let w = 0;
        for (const ch of raw) {
            if (ch === " ") w += 1;
            else if (ch === "\t") w += 4;
            else break;
        }
        return w;
    };
    const target = Math.max(1, Math.min(lines.length, Math.floor(line1) || 1));
    for (let i = 0; i < target; i++) {
        const raw = lines[i] ?? "";
        const trimmed = raw.trim();
        if (!trimmed) {
            chain = [...stack];
            continue;
        }
        const indent = indentOf(raw);
        while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
        const isHeader = /[:{]$/.test(trimmed) && !/^\/\//.test(trimmed);
        if (isHeader) {
            const node: CodeOutlineCrumb = {line: i + 1, text: trimmed, indent};
            stack.push(node);
        }
        chain = [...stack];
    }
    return chain.map(item => ({...item}));
}

export interface CodeCrumbsHost {
    bar: HTMLElement;
    getText: () => string;
    getLine: () => number;
    jump: (line: number) => void;
}

/** 代码文件顶部按缩进显示所在函数/循环/条件层级，点击某段跳到对应行。 */
export function enableCodeBreadcrumb(host: CodeCrumbsHost): HeadingCrumbsHandle {
    const refresh = () => {
        const bar = host.bar;
        if (!bar) return;
        const settings = getMdHeadingCrumbSettings();
        bar.classList.toggle("is-sticky", !!settings.sticky);
        if (!settings.enabled || !settings.codeBreadcrumb) {
            bar.innerHTML = "";
            bar.style.display = "none";
            return;
        }
        const chain = buildCodeCrumbsAtLine(host.getText(), host.getLine());
        if (!chain.length) {
            bar.innerHTML = "";
            bar.style.display = "none";
            return;
        }
        const maxLen = settings.maxLength || 0;
        const labelOf = (item: CodeOutlineCrumb) => {
            const one = item.text.replace(/\s+/g, " ");
            return maxLen > 0 && one.length > maxLen ? one.slice(0, maxLen) + "…" : one;
        };
        const sep = `<span class="syfe-editor__sep"><svg class="syfe-editor__arrow"><use xlink:href="#iconRight"></use></svg></span>`;
        bar.innerHTML = chain.map((item, idx) => {
            const seg = `<span class="syfe-editor__seg syfe-codecrumb__seg" data-cline="${item.line}" title="行 ${item.line} · 点击跳转">${escapeHTML(labelOf(item))}</span>`;
            return idx < chain.length - 1 ? seg + sep : seg;
        }).join("");
        bar.style.display = "";
        requestAnimationFrame(() => { bar.scrollLeft = bar.scrollWidth; });
    };
    const onClick = (event: MouseEvent) => {
        const seg = (event.target as HTMLElement | null)?.closest("[data-cline]") as HTMLElement | null;
        if (!seg) return;
        const line = Number(seg.dataset.cline);
        if (Number.isFinite(line) && line > 0) host.jump(line);
    };
    const onSettings = () => refresh();
    host.bar.addEventListener("click", onClick);
    window.addEventListener("syfe-md-crumbs-settings", onSettings);
    refresh();
    return {
        refresh,
        dispose() {
            host.bar.removeEventListener("click", onClick);
            window.removeEventListener("syfe-md-crumbs-settings", onSettings);
        },
    };
}

/** 定位后给标题一次短暂高亮(复用文件树定位的闪烁动画) */
export function flashHeading(el: HTMLElement): void {
    if (!el) return;
    el.classList.add("syfe-md__h--reveal");
    window.setTimeout(() => el.classList.remove("syfe-md__h--reveal"), 1700);
}

/** 找最近的可用滚动祖先(overflowY auto/scroll 且确实有溢出) */
export function scrollParentOf(el: HTMLElement): HTMLElement | null {
    let p = el.parentElement;
    while (p && p !== document.body) {
        const o = getComputedStyle(p).overflowY;
        if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p;
        p = p.parentElement;
    }
    return null;
}

/**
 * 把元素滚到滚动容器顶部。
 *
 * 不用 scrollIntoView:Vditor ir 维护着自己的光标状态,程序化改选区后它的滚动同步
 * 会把 scrollIntoView 的 smooth 动画抢回去(实测目标又回到视口外 -202px)。
 * 手动算 scrollTop 赋值则完全可控(实测稳定生效)。
 */
export function scrollToTopOf(el: HTMLElement, offset = 8): void {
    const sc = scrollParentOf(el);
    if (!sc) {
        el.scrollIntoView({block: "start"});
        return;
    }
    const rect = el.getBoundingClientRect();
    const sRect = sc.getBoundingClientRect();
    const top = sc.scrollTop + (rect.top - sRect.top) - offset;
    sc.scrollTop = Math.max(0, Math.round(top));
}

// ===== 内部工具 =====

function levelOf(h: HTMLElement): number {
    return Number(h.tagName.slice(1)) || 6;
}

function textOf(h: HTMLElement): string {
    // Vditor ir 模式的标题 textContent 会带上源码标记(`# 一级标题`),剥掉再显示
    const t = (h.textContent || "").replace(/^#{1,6}\s*/, "").replace(/\s+/g, " ").trim();
    return t || "(空标题)";
}

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
