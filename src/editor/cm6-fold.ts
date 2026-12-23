// 标题 / 列表 / 围栏代码 + 成对标记的任意位置折叠(obsidian fold-anywhere 完整行为)
//
// CM6 自带的折叠只覆盖代码块的花括号;Markdown 的层级结构需要 foldService:
//  - 标题:折叠到下一个同级或更高级标题之前(末级标题折到文末)
//  - 列表项:按行首缩进折叠整个子树(含空行与更深缩进)
//  - 围栏代码:折叠到同字符、长度不短于开围栏的收围栏
//  - YAML frontmatter:首行 --- 折到下一个 ---
//  - 成对区域标记(%% REGION %% / %% ENDREGION %%):任意位置起点到终点
//  - 按行标记(%% LINEFOLDSTART %% / %% LINEFOLDEND %%):行尾到行尾
// 支持选区一键包裹折叠、当前标记区间折叠/展开、折叠全部区域/行区域、移除标记、
// 自动折叠、标记芯片点击折叠与 Ctrl/Cmd 点击移除、芯片右键菜单。
import {
    codeFolding,
    foldEffect,
    foldGutter,
    foldKeymap,
    foldService,
    foldedRanges,
    unfoldEffect,
} from "@codemirror/language";
import {
    Decoration,
    EditorView,
    ViewPlugin,
    WidgetType,
    keymap,
    type DecorationSet,
    type ViewUpdate,
} from "@codemirror/view";
import {Facet, type EditorState, type Extension, type Range} from "@codemirror/state";
import {Menu, showMessage} from "siyuan";

export interface FoldAnywhereConfig {
    startMarker: string;
    endMarker: string;
    lineFoldMarker: string;
    lineFoldEndMarker: string;
    autoFoldOnLoad: boolean;
}

/** 跨会话语义化保存的单条折叠区间：行列 + 首尾行原文锚点（文档增删后按原文重新定位）。 */
export interface FoldStateEntry {
    fromLine: number;
    fromCol: number;
    toLine: number;
    toCol: number;
    fromText: string;
    toText: string;
}

/** 每文件折叠状态持久化钩子（由 markdown-tab 注入插件存储）。 */
export interface FoldPersistenceHooks {
    /** 返回已保存折叠；null/undefined 表示该文件尚无记录（此时走自动折叠）。 */
    getInitial?: () => FoldStateEntry[] | null | undefined | Promise<FoldStateEntry[] | null | undefined>;
    onChange?: (entries: FoldStateEntry[]) => void;
}

/** 清洗持久化的折叠记录：限制最多 500 条，非法条目丢弃。 */
export function normalizeFoldEntries(raw: unknown): FoldStateEntry[] | null {
    if (raw == null) return null;
    if (!Array.isArray(raw)) return [];
    const out: FoldStateEntry[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const o = item as Record<string, unknown>;
        const fromLine = Math.round(Number(o.fromLine));
        const toLine = Math.round(Number(o.toLine));
        const fromCol = Math.round(Number(o.fromCol));
        const toCol = Math.round(Number(o.toCol));
        if (!Number.isFinite(fromLine) || !Number.isFinite(toLine)) continue;
        if (!Number.isFinite(fromCol) || !Number.isFinite(toCol)) continue;
        if (fromLine < 1 || toLine < 1 || fromCol < 0 || toCol < 0) continue;
        const fromText = typeof o.fromText === "string" ? o.fromText : "";
        const toText = typeof o.toText === "string" ? o.toText : "";
        out.push({fromLine, fromCol, toLine, toCol, fromText, toText});
        if (out.length >= 500) break;
    }
    return out;
}

export const DEFAULT_FOLD_ANYWHERE_CONFIG: FoldAnywhereConfig = {
    startMarker: "%% REGION %%",
    endMarker: "%% ENDREGION %%",
    lineFoldMarker: "%% LINEFOLDSTART %%",
    lineFoldEndMarker: "%% LINEFOLDEND %%",
    autoFoldOnLoad: true,
};

function nonEmptyMarker(raw: unknown, fallback: string): string {
    const s = String(raw ?? "").trim();
    return s || fallback;
}

export function normalizeFoldAnywhereConfig(input?: Partial<FoldAnywhereConfig> | null): FoldAnywhereConfig {
    const src = input || {};
    return {
        startMarker: nonEmptyMarker(src.startMarker, DEFAULT_FOLD_ANYWHERE_CONFIG.startMarker),
        endMarker: nonEmptyMarker(src.endMarker, DEFAULT_FOLD_ANYWHERE_CONFIG.endMarker),
        lineFoldMarker: nonEmptyMarker(src.lineFoldMarker, DEFAULT_FOLD_ANYWHERE_CONFIG.lineFoldMarker),
        lineFoldEndMarker: nonEmptyMarker(src.lineFoldEndMarker, DEFAULT_FOLD_ANYWHERE_CONFIG.lineFoldEndMarker),
        autoFoldOnLoad: src.autoFoldOnLoad !== false,
    };
}

const foldAnywhereConfigFacet = Facet.define<Partial<FoldAnywhereConfig>, FoldAnywhereConfig>({
    combine(values) {
        const merged: Partial<FoldAnywhereConfig> = {};
        for (const value of values) Object.assign(merged, value || {});
        return normalizeFoldAnywhereConfig(merged);
    },
});

function foldConfigOf(state: EditorState): FoldAnywhereConfig {
    return state.facet(foldAnywhereConfigFacet);
}

/** 标记当前编辑器启用了 fold-anywhere 扩展（供右键菜单判断是否展示子菜单）。 */
const foldAnywhereActiveFacet = Facet.define<boolean, boolean>({
    combine(values) {
        return values.some(Boolean);
    },
});

function escapeRegExp(raw: string): string {
    return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface MarkerRange {
    from: number;
    to: number;
    kind: "region" | "line";
}

/** 扫描文档中的成对标记，返回可折叠区间（含嵌套与按行区间）。 */
export function getMarkerRanges(state: EditorState, cfg?: Partial<FoldAnywhereConfig>): MarkerRange[] {
    const settings = normalizeFoldAnywhereConfig({...foldConfigOf(state), ...(cfg || {})});
    const out: MarkerRange[] = [];
    const startRe = new RegExp(escapeRegExp(settings.startMarker), "g");
    const endRe = new RegExp(escapeRegExp(settings.endMarker), "g");
    const lineStartRe = new RegExp(escapeRegExp(settings.lineFoldMarker) + "\\s*$", "g");
    const lineEndRe = new RegExp(escapeRegExp(settings.lineFoldEndMarker) + "\\s*$", "g");
    const stack: Array<{pos: number}> = [];
    const lineStack: Array<{pos: number}> = [];

    for (let i = 1; i <= state.doc.lines; i++) {
        const line = state.doc.line(i);
        // 按行标记：起止都要求在行尾
        lineStartRe.lastIndex = 0;
        lineEndRe.lastIndex = 0;
        const ls = lineStartRe.exec(line.text);
        const le = lineEndRe.exec(line.text);
        if (ls) lineStack.push({pos: line.from + ls.index});
        if (le && lineStack.length > 0) {
            const start = lineStack.pop() as {pos: number};
            if (start.pos < line.to) out.push({from: start.pos, to: line.to, kind: "line"});
        }

        // 区域标记：同一行可以出现多个，按位置排序后用栈配对
        startRe.lastIndex = 0;
        endRe.lastIndex = 0;
        const markers: Array<{type: "start" | "end"; pos: number; len: number}> = [];
        let m: RegExpExecArray | null;
        while ((m = startRe.exec(line.text)) !== null) {
            markers.push({type: "start", pos: line.from + m.index, len: m[0].length});
            if (m[0].length === 0) startRe.lastIndex++;
        }
        while ((m = endRe.exec(line.text)) !== null) {
            markers.push({type: "end", pos: line.from + m.index, len: m[0].length});
            if (m[0].length === 0) endRe.lastIndex++;
        }
        // 起止标记文本相同（配置冲突）时避免重复配对
        const dedup: typeof markers = [];
        for (const marker of markers.sort((a, b) => a.pos - b.pos || (a.type === "end" ? -1 : 1))) {
            if (dedup.some(x => x.pos === marker.pos && x.type === marker.type)) continue;
            dedup.push(marker);
        }
        for (const marker of dedup) {
            if (marker.type === "start") {
                stack.push({pos: marker.pos});
            } else if (stack.length > 0) {
                const start = stack.pop() as {pos: number};
                const endPos = marker.pos + marker.len;
                if (endPos > start.pos) out.push({from: start.pos, to: endPos, kind: "region"});
            }
        }
    }
    return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** 返回从 lineStart 所在行开始可折叠的标记区间（同一行多个起点取最内层）。 */
function markerRangeAtLine(state: EditorState, lineStart: number): MarkerRange | null {
    const line = state.doc.lineAt(lineStart);
    const ranges = getMarkerRanges(state).filter(r => r.from >= line.from && r.from <= line.to);
    if (!ranges.length) return null;
    return ranges.sort((a, b) => (a.to - a.from) - (b.to - b.from))[0];
}

interface FoldRange {
    from: number;
    to: number;
}

function lineText(state: EditorState, lineNo: number): string {
    return state.doc.line(lineNo).text;
}

/** 返回从 lineStart 所在行起可折叠的区间（结构折叠部分）；不可折叠返回 null。 */
function foldAt(state: EditorState, lineStart: number): FoldRange | null {
    const line = state.doc.lineAt(lineStart);
    const text = line.text;
    if (!text.trim()) return null;

    // YAML frontmatter:仅第 1 行的 --- 且后面存在收尾 ---
    if (line.number === 1 && /^---\s*$/.test(text)) {
        for (let i = 2; i <= state.doc.lines; i++) {
            if (/^---\s*$/.test(lineText(state, i))) {
                return line.to < state.doc.line(i).from ? {from: line.to, to: state.doc.line(i).from} : null;
            }
        }
        return null;
    }

    // 围栏代码:``` / ~~~,收围栏字符相同且长度不短于开围栏
    const fence = /^\s*(`{3,}|~{3,})/.exec(text);
    if (fence) {
        const mark = fence[1];
        const ch = mark[0];
        const min = mark.length;
        for (let i = line.number + 1; i <= state.doc.lines; i++) {
            const m = new RegExp("^\\s*" + ch + "{" + min + ",}\\s*$").exec(lineText(state, i));
            if (m) {
                const to = state.doc.line(i).from;
                return line.to < to ? {from: line.to, to} : null;
            }
        }
        return null;
    }

    // 标题:折到下一个 level <= 当前 level 的标题前
    const heading = /^(#{1,6})\s+\S/.exec(text);
    if (heading) {
        const level = heading[1].length;
        let end = state.doc.lines;
        for (let i = line.number + 1; i <= state.doc.lines; i++) {
            const h = /^(#{1,6})\s+\S/.exec(lineText(state, i));
            if (h && h[1].length <= level) {
                end = i - 1;
                break;
            }
        }
        return end > line.number ? {from: line.to, to: state.doc.line(end).to} : null;
    }

    // 列表项:按缩进折叠子树;下一个非空行缩进 <= 当前缩进即结束
    const item = /^(\s*)(?:[-*+]|\d+[.)])\s+\S/.exec(text);
    if (item) {
        const indent = item[1].replace(/\t/g, "    ").length;
        let end = line.number;
        for (let i = line.number + 1; i <= state.doc.lines; i++) {
            const t = lineText(state, i);
            if (!t.trim()) continue;
            const lead = /^\s*/.exec(t)?.[0] || "";
            const cur = lead.replace(/\t/g, "    ").length;
            if (cur <= indent) break;
            end = i;
        }
        return end > line.number ? {from: line.to, to: state.doc.line(end).to} : null;
    }

    return null;
}

function isFolded(view: EditorView, range: FoldRange): boolean {
    const iter = foldedRanges(view.state).iter();
    while (iter.value) {
        if (iter.from === range.from && iter.to === range.to) return true;
        iter.next();
    }
    return false;
}

function rangesAtCursor(view: EditorView): MarkerRange[] {
    const cfg = foldConfigOf(view.state);
    const pos = view.state.selection.main.head;
    return getMarkerRanges(view.state, cfg)
        .filter(r => r.from <= pos && pos <= r.to)
        .sort((a, b) => (a.to - a.from) - (b.to - b.from));
}

export function foldAnywhereAllMarkerRegions(view: EditorView): number {
    const ranges = getMarkerRanges(view.state);
    if (!ranges.length) return 0;
    view.dispatch({effects: ranges.map(r => foldEffect.of({from: r.from, to: r.to}))});
    return ranges.length;
}

export function foldAnywhereLineRegions(view: EditorView): number {
    const ranges = getMarkerRanges(view.state).filter(r => r.kind === "line");
    if (!ranges.length) return 0;
    view.dispatch({effects: ranges.map(r => foldEffect.of({from: r.from, to: r.to}))});
    return ranges.length;
}

export function foldAnywhereAtCursor(view: EditorView): boolean {
    const ranges = rangesAtCursor(view);
    if (!ranges.length) return false;
    const range = ranges[0];
    view.dispatch({
        effects: foldEffect.of({from: range.from, to: range.to}),
        selection: {anchor: range.to, head: range.to},
    });
    return true;
}

export function unfoldAnywhereAtCursor(view: EditorView): boolean {
    const ranges = rangesAtCursor(view);
    if (!ranges.length) return false;
    for (const range of ranges) view.dispatch({effects: unfoldEffect.of({from: range.from, to: range.to})});
    return true;
}

/** 给当前选区首尾包上标记并立即折叠（无选区返回 false）。 */
export function foldAnywhereSelection(view: EditorView, cfg?: Partial<FoldAnywhereConfig>): boolean {
    if (view.state.readOnly) return false;
    const settings = normalizeFoldAnywhereConfig({...foldConfigOf(view.state), ...(cfg || {})});
    const sel = view.state.selection.main;
    if (sel.empty) return false;
    const selectedRaw = view.state.sliceDoc(sel.from, sel.to);
    if (!selectedRaw.trim()) return false;

    // 思源块属性 `{: id="..."}` 属于块尾，结束标记要插在它前面
    let body = selectedRaw;
    let tail = "";
    const ial = /(\s*\{:[^}]*\}\s*)$/.exec(selectedRaw);
    if (ial && selectedRaw.slice(0, ial.index).trim().length > 0) {
        body = selectedRaw.slice(0, ial.index).trim();
        tail = ial[1];
    } else {
        body = selectedRaw.trim();
    }
    const before = sel.from > 0 ? view.state.sliceDoc(sel.from - 1, sel.from) : "";
    const after = sel.to < view.state.doc.length ? view.state.sliceDoc(sel.to, sel.to + 1) : "";
    const lead = before && !/\s/.test(before) ? " " : "";
    const trail = after && !/\s/.test(after) ? " " : "";
    const replacement = `${lead}${settings.startMarker} ${body} ${settings.endMarker}${tail}${trail}`;
    const startTo = sel.from + lead.length + settings.startMarker.length;
    const endFrom = sel.from + lead.length + settings.startMarker.length + 1 + body.length + 1;
    const endTo = endFrom + settings.endMarker.length;
    view.dispatch({
        changes: {from: sel.from, to: sel.to, insert: replacement},
        selection: {anchor: endTo, head: endTo},
    });
    view.dispatch({effects: foldEffect.of({from: startTo, to: endTo})});
    return true;
}

/** 在光标处插入单个标记；有选区时不动作（由选区折叠命令处理）。 */
export function insertFoldAnywhereMarker(view: EditorView, marker: string): boolean {
    if (view.state.readOnly) return false;
    const sel = view.state.selection.main;
    if (!sel.empty) return false;
    const pos = sel.head;
    const before = pos > 0 ? view.state.sliceDoc(pos - 1, pos) : "";
    const after = pos < view.state.doc.length ? view.state.sliceDoc(pos, pos + 1) : "";
    const lead = before && !/\s/.test(before) ? " " : "";
    const trail = after && !/\s/.test(after) ? " " : "";
    const insert = `${lead}${marker}${trail || " "}`;
    const cursor = pos + lead.length + marker.length;
    view.dispatch({
        changes: {from: pos, to: pos, insert},
        selection: {anchor: cursor, head: cursor},
    });
    return true;
}

export function removeFoldAnywhereMarkers(view: EditorView): number {
    if (view.state.readOnly) return 0;
    const settings = foldConfigOf(view.state);
    const markers = [settings.startMarker, settings.endMarker, settings.lineFoldMarker, settings.lineFoldEndMarker]
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);
    const text = view.state.doc.toString();
    const re = new RegExp(markers.map(escapeRegExp).join("|"), "g");
    const changes: Array<{from: number; to: number; insert: string}> = [];
    let m: RegExpExecArray | null;
    let lastEnd = -1;
    while ((m = re.exec(text)) !== null) {
        if (m[0].length === 0) {
            re.lastIndex++;
            continue;
        }
        if (m.index < lastEnd) continue;
        let from = m.index;
        let to = m.index + m[0].length;
        // 删掉标记两侧空格，避免留下双空格；跨行不吞换行
        if (from > 0 && text[from - 1] === " " && to < text.length && text[to] === " ") {
            from--;
            to++;
        } else if (from > 0 && text[from - 1] === " ") from--;
        else if (to < text.length && text[to] === " ") to++;
        changes.push({from, to, insert: ""});
        lastEnd = to;
    }
    if (!changes.length) return 0;
    view.dispatch({changes});
    return changes.length;
}

export function getFoldAnywhereRangesForTest(state: EditorState, cfg?: Partial<FoldAnywhereConfig>): MarkerRange[] {
    return getMarkerRanges(state, cfg);
}

/** 当前已折叠区间快照（含标题/列表等结构折叠与标记区间折叠）。 */
export function captureFoldStateForTest(state: EditorState): FoldStateEntry[] {
    const entries: FoldStateEntry[] = [];
    const iter = foldedRanges(state).iter();
    while (iter.value) {
        if (iter.to > iter.from) {
            const fromLine = state.doc.lineAt(iter.from);
            const toLine = state.doc.lineAt(iter.to);
            entries.push({
                fromLine: fromLine.number,
                fromCol: iter.from - fromLine.from,
                toLine: toLine.number,
                toCol: iter.to - toLine.from,
                fromText: fromLine.text,
                toText: toLine.text,
            });
        }
        iter.next();
    }
    entries.sort((a, b) => a.fromLine - b.fromLine || a.fromCol - b.fromCol || a.toLine - b.toLine || a.toCol - b.toCol);
    return entries;
}

function findFoldAnchorLine(state: EditorState, savedLine: number, savedText: string): {from: number; to: number; number: number; text: string} | null {
    const lines = state.doc.lines;
    if (!lines) return null;
    const inRange = Math.max(1, Math.min(lines, savedLine));
    if (state.doc.line(inRange).text === savedText) return state.doc.line(inRange);
    let best: {from: number; to: number; number: number; text: string} | null = null;
    let bestDist = Infinity;
    for (let i = 1; i <= lines; i++) {
        const line = state.doc.line(i);
        if (line.text !== savedText) continue;
        const dist = Math.abs(i - savedLine);
        if (dist < bestDist) {
            best = line;
            bestDist = dist;
            if (dist === 0) break;
        }
    }
    return best;
}

/** 把保存的折叠记录按当前文档重新定位成 foldEffect 区间（找不到锚点行则跳过）。 */
export function resolveFoldStateForTest(state: EditorState, entries: FoldStateEntry[] | null | undefined): FoldRange[] {
    if (!entries || !entries.length) return [];
    const out: FoldRange[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
        const fromLine = findFoldAnchorLine(state, entry.fromLine, entry.fromText);
        const toLine = findFoldAnchorLine(state, entry.toLine, entry.toText);
        if (!fromLine || !toLine) continue;
        const from = fromLine.from + Math.max(0, Math.min(fromLine.text.length, entry.fromCol));
        const to = toLine.from + Math.max(0, Math.min(toLine.text.length, entry.toCol));
        if (to <= from) continue;
        const key = `${from}:${to}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({from, to});
    }
    out.sort((a, b) => a.from - b.from || a.to - b.to);
    return out;
}

/** 折叠编辑器右键菜单的「任意位置折叠」子菜单项；未启用折叠扩展时返回 null。 */
export function foldAnywhereMenuItems(view: EditorView): any[] | null {
    if (!view.state.facet(foldAnywhereActiveFacet)) return null;
    const cfg = foldConfigOf(view.state);
    const readOnly = view.state.readOnly;
    const sel = view.state.selection.main;
    const items: any[] = [];
    if (!readOnly && !sel.empty) {
        items.push({icon: "iconContract", label: "折叠所选文本", click: () => foldAnywhereSelection(view)});
    }
    const atCursor = rangesAtCursor(view);
    if (atCursor.length) {
        items.push({
            icon: "iconFoldUnFold",
            label: atCursor.some(r => isFolded(view, r)) ? "展开光标所在标记区域" : "折叠光标所在标记区域",
            click: () => {
                if (atCursor.some(r => isFolded(view, r))) unfoldAnywhereAtCursor(view);
                else foldAnywhereAtCursor(view);
            },
        });
    }
    if (!readOnly) {
        items.push({icon: "iconFlag", label: "标记为起点", click: () => void insertFoldAnywhereMarker(view, cfg.startMarker)});
        items.push({icon: "iconFlag", label: "标记为终点", click: () => void insertFoldAnywhereMarker(view, cfg.endMarker)});
    }
    const ranges = getMarkerRanges(view.state);
    if (ranges.length) {
        items.push({icon: "iconFoldUnFold", label: "折叠全部标记区域", click: () => void foldAnywhereAllMarkerRegions(view)});
    }
    if (!readOnly) {
        const text = view.state.doc.toString();
        const markers = [cfg.startMarker, cfg.endMarker, cfg.lineFoldMarker, cfg.lineFoldEndMarker].filter(Boolean);
        if (markers.some(m => text.includes(m))) {
            items.push({icon: "iconTrashcan", label: "移除全部标记", click: () => void removeFoldAnywhereMarkers(view)});
        }
    }
    return items.length ? items : null;
}

class FoldMarkerWidget extends WidgetType {
    constructor(
        readonly markText: string,
        readonly kind: "start" | "end" | "line-start" | "line-end",
        readonly from: number,
        readonly to: number,
    ) {
        super();
    }

    eq(other: FoldMarkerWidget): boolean {
        return other.markText === this.markText
            && other.kind === this.kind
            && other.from === this.from
            && other.to === this.to;
    }

    private pairedRange(view: EditorView): MarkerRange | null {
        const ranges = getMarkerRanges(view.state).filter(r => r.from <= this.from && r.to >= this.to);
        if (!ranges.length) return null;
        return ranges.sort((a, b) => (a.to - a.from) - (b.to - b.from))[0];
    }

    private toggleFold(view: EditorView): void {
        const range = this.pairedRange(view);
        if (!range) return;
        const foldRange = {from: range.from, to: range.to};
        if (isFolded(view, foldRange)) {
            view.dispatch({effects: unfoldEffect.of(foldRange)});
        } else {
            view.dispatch({
                effects: foldEffect.of(foldRange),
                selection: {anchor: range.to, head: range.to},
            });
        }
    }

    private remove(view: EditorView): void {
        if (view.state.readOnly) {
            showMessage("只读模式不能移除标记", 2200, "info");
            return;
        }
        let from = this.from;
        let to = this.to;
        const text = view.state.doc.toString();
        if (from > 0 && text[from - 1] === " " && to < text.length && text[to] === " ") {
            from--;
            to++;
        } else if (from > 0 && text[from - 1] === " ") from--;
        else if (to < text.length && text[to] === " ") to++;
        view.dispatch({changes: {from, to, insert: ""}});
    }

    toDOM(view: EditorView): HTMLElement {
        const el = document.createElement("span");
        el.className = `syfe-fold-anywhere-mark syfe-fold-anywhere-mark--${this.kind}`;
        el.dataset.kind = this.kind;
        el.dataset.from = String(this.from);
        el.dataset.to = String(this.to);
        el.contentEditable = "false";
        const glyph = this.kind === "start" ? "▾"
            : this.kind === "end" ? "▴"
            : this.kind === "line-start" ? "↕" : "↧";
        el.textContent = glyph;
        el.title = `${this.markText}\n点击折叠/展开；Ctrl/Cmd+点击移除标记；右键更多`;
        el.setAttribute("aria-label", `折叠标记 ${this.markText}`);
        el.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        el.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (event.ctrlKey || event.metaKey) this.remove(view);
            else this.toggleFold(view);
        });
        el.addEventListener("contextmenu", (event) => {
            event.preventDefault();
            event.stopPropagation();
            const menu = new Menu();
            const range = this.pairedRange(view);
            menu.addItem({
                icon: "iconFoldUnFold",
                label: range && isFolded(view, range) ? "展开此标记区域" : "折叠此标记区域",
                click: () => this.toggleFold(view),
            });
            if (!view.state.readOnly) {
                menu.addItem({icon: "iconTrashcan", label: "移除该标记", click: () => this.remove(view)});
            }
            menu.open({x: event.clientX, y: event.clientY});
        });
        return el;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildMarkerDecorations(view: EditorView): DecorationSet {
    const cfg = foldConfigOf(view.state);
    const markers: Array<{text: string; kind: "start" | "end" | "line-start" | "line-end"}> = [
        {text: cfg.startMarker, kind: "start"},
        {text: cfg.endMarker, kind: "end"},
        {text: cfg.lineFoldMarker, kind: "line-start"},
        {text: cfg.lineFoldEndMarker, kind: "line-end"},
    ];
    const decos: Range<Decoration>[] = [];
    const seen = new Set<string>();
    for (const {from, to} of view.visibleRanges) {
        const startLine = view.state.doc.lineAt(from).number;
        const endLine = view.state.doc.lineAt(to).number;
        for (let i = startLine; i <= endLine; i++) {
            const line = view.state.doc.line(i);
            for (const marker of markers) {
                if (!marker.text) continue;
                const re = new RegExp(escapeRegExp(marker.text), "g");
                let m: RegExpExecArray | null;
                while ((m = re.exec(line.text)) !== null) {
                    const p = line.from + m.index;
                    const key = `${p}:${m[0].length}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    decos.push(Decoration.replace({
                        widget: new FoldMarkerWidget(marker.text, marker.kind, p, p + m[0].length),
                    }).range(p, p + m[0].length));
                }
            }
        }
    }
    decos.sort((a, b) => a.from - b.from || a.to - b.to);
    return Decoration.set(decos, true);
}

function foldAnywhereViewPlugin(autoFold: boolean, persistence?: FoldPersistenceHooks) {
    return ViewPlugin.fromClass(class {
        decorations: DecorationSet;
        private initialDone = false;
        private initScheduled = false;
        private restoring = false;
        private lastSavedKey = "";

        constructor(private readonly view: EditorView) {
            this.decorations = buildMarkerDecorations(view);
            this.scheduleInit(0, 0);
        }

        private snapshot(): FoldStateEntry[] {
            return captureFoldStateForTest(this.view.state);
        }

        private persist(force = false): void {
            if (!persistence?.onChange) return;
            let snap: FoldStateEntry[];
            try {
                snap = this.snapshot();
            } catch {
                return;
            }
            const key = JSON.stringify(snap);
            if (!force && key === this.lastSavedKey) return;
            this.lastSavedKey = key;
            try {
                persistence.onChange(snap);
            } catch { /* 持久化失败不影响编辑 */ }
        }

        private scheduleInit(delay: number, attempt: number): void {
            if (this.initialDone || this.initScheduled) return;
            this.initScheduled = true;
            window.setTimeout(() => {
                this.initScheduled = false;
                if (this.initialDone) return;
                const view = this.view;
                if (!view.dom.isConnected && attempt < 60) {
                    this.scheduleInit(60, attempt + 1);
                    return;
                }
                const finish = (savedRaw: FoldStateEntry[] | null): void => {
                    if (this.initialDone) return;
                    const saved = savedRaw && savedRaw.length ? savedRaw : (savedRaw ? [] : null);
                    if (saved && saved.length) {
                        const ranges = resolveFoldStateForTest(view.state, saved);
                        if (!ranges.length && attempt < 25 && (view.state.doc.length === 0 || view.state.doc.lines <= 1)) {
                            // 文档文本可能稍后才由外部 setter 注入，再等等
                            this.scheduleInit(80, attempt + 1);
                            return;
                        }
                        this.initialDone = true;
                        if (ranges.length) {
                            this.restoring = true;
                            view.dispatch({effects: ranges.map(r => foldEffect.of({from: r.from, to: r.to}))});
                            this.restoring = false;
                        }
                        this.lastSavedKey = JSON.stringify(this.snapshot());
                        return;
                    }
                    if (saved) {
                        // 用户曾把所有折叠展开并保存为空数组：尊重状态，不再自动折叠标记
                        this.initialDone = true;
                        this.lastSavedKey = JSON.stringify(this.snapshot());
                        return;
                    }
                    const ranges = autoFold ? getMarkerRanges(view.state) : [];
                    if (autoFold && ranges.length) {
                        this.initialDone = true;
                        this.restoring = true;
                        view.dispatch({effects: ranges.map(r => foldEffect.of({from: r.from, to: r.to}))});
                        this.restoring = false;
                        this.persist(true);
                    } else if (autoFold && attempt < 25) {
                        // 页签内容可能在下一拍才通过外部文本 setter 注入
                        this.scheduleInit(80, attempt + 1);
                    } else {
                        this.initialDone = true;
                        this.lastSavedKey = JSON.stringify(this.snapshot());
                    }
                };
                if (persistence?.getInitial) {
                    let result: FoldStateEntry[] | null | undefined | Promise<FoldStateEntry[] | null | undefined>;
                    try {
                        result = persistence.getInitial();
                    } catch {
                        result = null;
                    }
                    if (result && typeof (result as Promise<FoldStateEntry[] | null | undefined>).then === "function") {
                        (result as Promise<FoldStateEntry[] | null | undefined>).then(
                            value => finish(normalizeFoldEntries(value)),
                            () => finish(null),
                        );
                    } else {
                        finish(normalizeFoldEntries(result));
                    }
                } else {
                    finish(null);
                }
            }, delay);
        }

        update(update: ViewUpdate): void {
            if (update.docChanged || update.viewportChanged) {
                this.decorations = buildMarkerDecorations(update.view);
            }
            const foldChanged = update.transactions.some(tr =>
                tr.effects.some(e => e.is(foldEffect) || e.is(unfoldEffect)));
            if (!this.initialDone) {
                if (autoFold && update.docChanged && !this.initScheduled) this.scheduleInit(0, 0);
                return;
            }
            if (!this.restoring && (foldChanged || update.docChanged)) this.persist();
        }
    }, {
        decorations: (v) => v.decorations,
        provide: (plugin) => EditorView.atomicRanges.of((view) => {
            return view.plugin(plugin)?.decorations || Decoration.none;
        }),
    });
}

function foldServiceFunc(state: EditorState, lineStart: number): FoldRange | null {
    const marker = markerRangeAtLine(state, lineStart);
    if (marker) return {from: marker.from, to: marker.to};
    return foldAt(state, lineStart);
}

/** 折叠扩展：标题、列表、围栏代码、frontmatter 与成对标记；仅在设置开启时调用。 */
export function cm6FoldAnywhere(config?: Partial<FoldAnywhereConfig>, persistence?: FoldPersistenceHooks): Extension {
    const normalized = normalizeFoldAnywhereConfig(config);
    return [
        foldAnywhereActiveFacet.of(true),
        foldAnywhereConfigFacet.of(normalized),
        foldService.of(foldServiceFunc),
        codeFolding(),
        foldAnywhereViewPlugin(normalized.autoFoldOnLoad, persistence),
        foldGutter({
            markerDOM: (open) => {
                const span = document.createElement("span");
                span.className = open ? "syfe-fold-marker syfe-fold-marker--open" : "syfe-fold-marker";
                span.textContent = open ? "▾" : "▸";
                span.title = open ? "折叠" : "展开";
                return span;
            },
        }),
        keymap.of(foldKeymap),
    ];
}