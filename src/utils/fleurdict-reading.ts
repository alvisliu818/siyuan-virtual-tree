// FleurDict 阅读/PDF 划词增强与生词高亮（按功能并入现有工具层）：
// - PDF 文本层双击英文查词、选区右键菜单、选区清洗；
// - 阅读模式双击英文查词与可选右键菜单（readingModeContextMenu）；
// - 阅读模式与 PDF 文本层的生词本三级高亮（CSS Custom Highlight API，不修改文本层 DOM）；
// - 订阅生词本与词典设置变化，自动刷新高亮。
import type {Plugin} from "siyuan";
import {Menu, showMessage} from "siyuan";
import {openDictDialog} from "../components/dict-dialog";
import {
    addWordbookEntry,
    findWordbookEntry,
    getWordbookEntries,
    subscribeWordbook,
    wordHighlightLevel,
} from "./wordbook";
import {getDictionarySettings, normalizeDictionaryWord} from "./local-dictionary";
import {buildFleurdictAiPrompt, openFleurAiDialog, type FleurAiKind} from "./fleurdict-ai";

const LIGATURE_MAP: Record<string, string> = {
    "\uFB00": "ff",
    "\uFB01": "fi",
    "\uFB02": "fl",
    "\uFB03": "ffi",
    "\uFB04": "ffl",
};

/**
 * 清洗 PDF 选区文字：去软连字符、合并跨行连字符、展开连字、统一破折号、
 * 折叠空白、去首尾标点，并限制最多 8 个词。
 */
export function normalizePdfSelection(raw: string): string {
    let text = String(raw || "");
    text = text.replace(/\u00AD/g, "");
    text = text.replace(/(\p{L})-\s*\n\s*(\p{L})/gu, "$1$2");
    text = text.replace(/[\u2010-\u2015\u2212]/g, "-");
    text = text.replace(/[\uFB00-\uFB04]/g, ch => LIGATURE_MAP[ch] || ch);
    text = text.replace(/\s+/g, " ").trim();
    text = text.replace(/^[^A-Za-z0-9\u00C0-\u024F]+|[^A-Za-z0-9\u00C0-\u024F]+$/g, "");
    const words = text.split(/\s+/).filter(Boolean).slice(0, 8);
    return words.join(" ").trim();
}

/** 从一段文字与字符偏移处提取英文单词（不含标点，最多 64 字符）。 */
export function extractWordAtOffset(text: string, offset: number): string {
    const src = String(text || "");
    if (!src) return "";
    let i = Math.max(0, Math.min(src.length, Math.floor(offset)));
    const isWordChar = (ch: string) => /[A-Za-z'’-]/.test(ch);
    if (i > 0 && (i >= src.length || !isWordChar(src[i] || ""))) i -= 1;
    if (i < 0 || !isWordChar(src[i] || "")) {
        // 光标可能正落在空白/标点后，向右找最近的字母
        let j = i;
        while (j < src.length && !isWordChar(src[j])) j += 1;
        if (j >= src.length) return "";
        i = j;
    }
    let start = i;
    let end = i + 1;
    while (start > 0 && isWordChar(src[start - 1])) start -= 1;
    while (end < src.length && isWordChar(src[end])) end += 1;
    const word = src.slice(start, end).replace(/^['’-]+|['’-]+$/g, "");
    if (!/[A-Za-z]/.test(word)) return "";
    return word.slice(0, 64);
}

function caretWordAtPoint(x: number, y: number, root: HTMLElement): string {
    try {
        let node: Node | null = null;
        let offset = 0;
        const doc = document as any;
        if (typeof doc.caretPositionFromPoint === "function") {
            const pos = doc.caretPositionFromPoint(x, y);
            node = pos?.offsetNode || null;
            offset = Number(pos?.offset || 0);
        } else if (typeof doc.caretRangeFromPoint === "function") {
            const range = doc.caretRangeFromPoint(x, y);
            node = range?.startContainer || null;
            offset = Number(range?.startOffset || 0);
        }
        if (!node || node.nodeType !== 3) return "";
        const parent = node.parentElement;
        if (!parent || !root.contains(parent)) return "";
        return extractWordAtOffset(node.textContent || "", offset);
    } catch {
        return "";
    }
}

function compactContext(text: string, max = 500): string {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
}

function contextForNode(node: Node | null, fallback = ""): string {
    try {
        const el = node?.nodeType === 3 ? node.parentElement : (node as HTMLElement | null);
        const block = el?.closest?.("p,li,blockquote,td,th,div") || el;
        return compactContext(block?.textContent || fallback);
    } catch {
        return compactContext(fallback);
    }
}

function quickAddWordbook(raw: string, context: string, source: string): void {
    const word = normalizeDictionaryWord(raw) || normalizePdfSelection(raw);
    if (!word) {
        showMessage("没有可收录的英文单词", 2000, "error");
        return;
    }
    const existing = findWordbookEntry(word);
    if (existing) {
        showMessage(`「${existing.word}」已在生词本`, 1800, "info");
        return;
    }
    const added = addWordbookEntry({
        word,
        definition: `（来自${source}划词）`,
        context,
    });
    showMessage(added ? `已加入生词本「${added.word}」` : "加入生词本失败", 2000, added ? "info" : "error");
}

function selectionInside(layer: Element): string {
    try {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
        const range = sel.getRangeAt(0);
        const node = range.commonAncestorContainer;
        const el = node.nodeType === 3 ? node.parentElement : (node as HTMLElement | null);
        if (!el || !layer.contains(el)) return "";
        return sel.toString();
    } catch {
        return "";
    }
}

function selectionInsideRoot(root: Element): string {
    try {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
        const range = sel.getRangeAt(0);
        const node = range.commonAncestorContainer;
        const el = node.nodeType === 3 ? node.parentElement : (node as HTMLElement | null);
        if (!el || !root.contains(el)) return "";
        return sel.toString();
    } catch {
        return "";
    }
}

function countWords(text: string): number {
    return String(text || "").trim().split(/\s+/).filter(Boolean).length;
}

export type FleurSelectionMenuAction = "lookup" | "wordbook" | "ai-translate" | "ai-detail" | "separator";

export interface FleurSelectionMenuItem {
    label: string;
    action: FleurSelectionMenuAction;
}

/** 构造划词右键菜单项：短文本含查词/生词本，长文本只保留 AI 翻译/AI 详解。 */
export function buildFleurSelectionMenuModel(raw: string, term: string, simpleLabel = "查词"): FleurSelectionMenuItem[] {
    const items: FleurSelectionMenuItem[] = [];
    const short = countWords(raw) <= 3;
    if (short && term) {
        items.push({label: `${simpleLabel}：${term}`, action: "lookup"});
        items.push({label: "加入生词本", action: "wordbook"});
        items.push({label: "", action: "separator"});
    }
    items.push({label: "AI 翻译", action: "ai-translate"});
    items.push({label: "AI 详解", action: "ai-detail"});
    return items;
}

function showSelectionMenu(
    event: MouseEvent,
    opts: {term: string; raw: string; context: string; simpleLabel: string; source: string},
): void {
    const {term, raw, context, simpleLabel, source} = opts;
    const plugin = (window as any).syfePlugin as Plugin | undefined;
    const menu = new Menu();
    for (const item of buildFleurSelectionMenuModel(raw, term, simpleLabel)) {
        if (item.action === "separator") {
            menu.addSeparator();
        } else if (item.action === "lookup") {
            menu.addItem({
                icon: "iconSearch",
                label: item.label,
                click: () => { openDictDialog(term, context, plugin); },
            });
        } else if (item.action === "wordbook") {
            menu.addItem({
                icon: "iconBookmark",
                label: item.label,
                click: () => quickAddWordbook(term, context, source),
            });
        } else if (item.action === "ai-translate") {
            menu.addItem({
                icon: "iconLanguage",
                label: item.label,
                click: () => { openFleurAiDialog(plugin, "translate", raw, context); },
            });
        } else {
            menu.addItem({
                icon: "iconSparkles",
                label: item.label,
                click: () => { openFleurAiDialog(plugin, "detail", raw, context); },
            });
        }
    }
    event.preventDefault();
    event.stopPropagation();
    menu.open({x: event.clientX, y: event.clientY});
}

export interface WordbookHighlightRule {
    word: string;
    level: 1 | 2 | 3;
}

export interface WordMatchRange {
    start: number;
    end: number;
    word: string;
    level: 1 | 2 | 3;
}

/** 在单段文本中找出所有生词（忽略大小写，按完整英文词边界匹配）。 */
export function findWordbookMatches(text: string, rules: WordbookHighlightRule[]): WordMatchRange[] {
    const src = String(text || "");
    if (!src) return [];
    const byWord = new Map<string, 1 | 2 | 3>();
    for (const rule of rules) {
        const word = String(rule.word || "").trim();
        if (!word) continue;
        const key = word.toLowerCase();
        const prev = byWord.get(key);
        if (!prev || rule.level < prev) byWord.set(key, rule.level);
    }
    if (!byWord.size) return [];
    const words = Array.from(byWord.keys()).sort((a, b) => b.length - a.length);
    const escaped = words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    let re: RegExp;
    try {
        re = new RegExp(`(?<![A-Za-z])(${escaped.join("|")})(?![A-Za-z])`, "gi");
    } catch {
        return [];
    }
    const out: WordMatchRange[] = [];
    let match: RegExpExecArray | null;
    while ((match = re.exec(src))) {
        const word = match[1];
        const level = byWord.get(word.toLowerCase());
        if (level) out.push({start: match.index, end: match.index + word.length, word, level});
        if (re.lastIndex <= match.index) re.lastIndex += 1;
    }
    return out;
}

function highlightRulesFromWordbook(): WordbookHighlightRule[] {
    const rules: WordbookHighlightRule[] = [];
    for (const entry of getWordbookEntries()) {
        // wordHighlightLevel: 0=陌生(红) / 1=渐熟(黄) / 2=熟悉(绿) / 3=已掌握(不高亮)
        const level = wordHighlightLevel(entry);
        if (level === 0) rules.push({word: entry.word, level: 1});
        else if (level === 1) rules.push({word: entry.word, level: 2});
        else if (level === 2) rules.push({word: entry.word, level: 3});
    }
    return rules;
}

function collectRanges(root: Element, rules: WordbookHighlightRule[]): {
    red: Range[];
    yellow: Range[];
    green: Range[];
    count: number;
} {
    const red: Range[] = [];
    const yellow: Range[] = [];
    const green: Range[] = [];
    let count = 0;
    try {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                const parent = (node as Text).parentElement;
                if (!parent) return NodeFilter.FILTER_REJECT;
                if (parent.closest("script,style,textarea,input,button,.endOfContent")) return NodeFilter.FILTER_REJECT;
                return (node.textContent || "").trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
            },
        });
        let node = walker.nextNode() as Text | null;
        while (node) {
            const text = node.textContent || "";
            const matches = findWordbookMatches(text, rules);
            for (const match of matches) {
                const range = document.createRange();
                try {
                    range.setStart(node, match.start);
                    range.setEnd(node, match.end);
                } catch {
                    continue;
                }
                if (match.level === 1) red.push(range);
                else if (match.level === 2) yellow.push(range);
                else green.push(range);
                count += 1;
            }
            node = walker.nextNode() as Text | null;
        }
    } catch {
        // 某些环境不支持 TreeWalker filter；跳过即可
    }
    return {red, yellow, green, count};
}

export interface FleurHighlightResult {
    reading: number;
    pdf: number;
    red: number;
    yellow: number;
    green: number;
}

/** 依据当前词典设置与生词本刷新阅读模式 / PDF 文本层高亮。 */
export function applyFleurdictHighlights(): FleurHighlightResult {
    const result: FleurHighlightResult = {reading: 0, pdf: 0, red: 0, yellow: 0, green: 0};
    const cssAny = (window as any).CSS;
    const HighlightCtor = (window as any).Highlight;
    try {
        cssAny?.highlights?.delete("syfe-wordbook-red");
        cssAny?.highlights?.delete("syfe-wordbook-yellow");
        cssAny?.highlights?.delete("syfe-wordbook-green");
    } catch { /* ignore */ }
    let settings;
    try {
        settings = getDictionarySettings();
    } catch {
        return result;
    }
    if (!HighlightCtor || !cssAny?.highlights) {
        (window as any).__syfeFleurLastHighlight = result;
        return result;
    }
    const rules = highlightRulesFromWordbook();
    if (!rules.length) {
        (window as any).__syfeFleurLastHighlight = result;
        return result;
    }
    const red: Range[] = [];
    const yellow: Range[] = [];
    const green: Range[] = [];
    if (settings.highlightEnabled) {
        const roots = document.querySelectorAll(".syfe-md__content--reading");
        roots.forEach(root => {
            const got = collectRanges(root, rules);
            red.push(...got.red);
            yellow.push(...got.yellow);
            green.push(...got.green);
            result.reading += got.count;
        });
    }
    if (settings.pdfHighlightEnabled) {
        const layers = document.querySelectorAll(".syfe-pdf-page__text");
        layers.forEach(layer => {
            const got = collectRanges(layer, rules);
            red.push(...got.red);
            yellow.push(...got.yellow);
            green.push(...got.green);
            result.pdf += got.count;
        });
    }
    try {
        if (red.length) cssAny.highlights.set("syfe-wordbook-red", new HighlightCtor(...red));
        if (yellow.length) cssAny.highlights.set("syfe-wordbook-yellow", new HighlightCtor(...yellow));
        if (green.length) cssAny.highlights.set("syfe-wordbook-green", new HighlightCtor(...green));
    } catch { /* ignore */ }
    result.red = red.length;
    result.yellow = yellow.length;
    result.green = green.length;
    (window as any).__syfeFleurLastHighlight = result;
    return result;
}

function dispatchDblClick(event: MouseEvent): boolean {
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== "function") return false;
    const settings = getDictionarySettings();
    const plugin = (window as any).syfePlugin as Plugin | undefined;

    const pdfLayer = target.closest(".syfe-pdf-page__text") as HTMLElement | null;
    if (pdfLayer) {
        if (!settings.pdfLookupEnabled) return false;
        const raw = selectionInside(pdfLayer) || caretWordAtPoint(event.clientX, event.clientY, pdfLayer);
        const term = normalizePdfSelection(raw);
        if (!term || !/[A-Za-z]/.test(term)) return false;
        const pageEl = pdfLayer.closest(".syfe-pdf-page") as HTMLElement | null;
        const pageNo = Number(pageEl?.dataset.page || 0) || 0;
        const pageText = compactContext(pdfLayer.textContent || "", 800);
        const context = `${pageNo ? `第 ${pageNo} 页：` : ""}${pageText}`;
        openDictDialog(term, context, plugin);
        return true;
    }

    const readingRoot = target.closest(".syfe-md__content--reading") as HTMLElement | null;
    if (!readingRoot) return false;
    if (target.closest("a,button,input,textarea,select,[contenteditable='true']")) return false;
    const term = caretWordAtPoint(event.clientX, event.clientY, readingRoot);
    if (!term) return false;
    const context = contextForNode(target, readingRoot.textContent || "");
    event.preventDefault();
    try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
    openDictDialog(term, context, plugin);
    return true;
}

function dispatchContextMenu(event: MouseEvent): boolean {
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== "function") return false;
    const settings = getDictionarySettings();

    const pdfLayer = target.closest(".syfe-pdf-page__text") as HTMLElement | null;
    if (pdfLayer && settings.pdfContextMenu) {
        const raw = normalizePdfSelection(selectionInside(pdfLayer));
        if (!raw || !/[A-Za-z]/.test(raw)) return false;
        const pageEl = pdfLayer.closest(".syfe-pdf-page") as HTMLElement | null;
        const pageNo = Number(pageEl?.dataset.page || 0) || 0;
        const context = `${pageNo ? `第 ${pageNo} 页：` : ""}${compactContext(pdfLayer.textContent || "", 800)}`;
        const term = normalizeDictionaryWord(raw) || raw;
        showSelectionMenu(event, {term, raw, context, simpleLabel: "查词", source: "PDF"});
        return true;
    }

    const readingRoot = target.closest(".syfe-md__content--reading") as HTMLElement | null;
    if (readingRoot && settings.readingModeContextMenu) {
        if (target.closest("a,button,input,textarea,select,[contenteditable='true']")) return false;
        const raw = selectionInsideRoot(readingRoot).replace(/\s+/g, " ").trim();
        if (!raw || !/[A-Za-z]/.test(raw)) return false;
        const context = contextForNode(target, readingRoot.textContent || "");
        const term = normalizeDictionaryWord(raw) || raw;
        showSelectionMenu(event, {term, raw, context, simpleLabel: "查词", source: "阅读模式"});
        return true;
    }
    return false;
}

/**
 * 注册全局阅读 / PDF 划词监听、生词高亮刷新与观察器。
 * 返回注销函数（插件卸载时调用）。
 */
export function registerFleurdictReading(plugin: Plugin): () => void {
    try {
        (window as any).__syfeFleurExtrasCleanup?.();
    } catch { /* ignore */ }

    let refreshTimer: number | undefined;
    const scheduleRefresh = (): void => {
        // 节流而非防抖：思源自身 DOM 会持续变化，防抖会被不断重置导致高亮迟迟不刷新
        if (refreshTimer !== undefined) return;
        refreshTimer = window.setTimeout(() => {
            refreshTimer = undefined;
            applyFleurdictHighlights();
        }, 160);
    };

    const onDblClick = (event: MouseEvent) => {
        try {
            if (dispatchDblClick(event)) scheduleRefresh();
        } catch (e) {
            console.warn("[syfe-fleurdict] dblclick handler failed", e);
        }
    };
    const onContextMenu = (event: MouseEvent) => {
        try {
            dispatchContextMenu(event);
        } catch (e) {
            console.warn("[syfe-fleurdict] contextmenu handler failed", e);
        }
    };

    document.addEventListener("dblclick", onDblClick, true);
    document.addEventListener("contextmenu", onContextMenu, true);
    window.addEventListener("syfe:dict-settings-changed", scheduleRefresh);
    const unsubWordbook = subscribeWordbook(() => scheduleRefresh());

    let observer: MutationObserver | null = null;
    try {
        observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if (m.type === "attributes" || m.addedNodes.length || m.removedNodes.length) {
                    scheduleRefresh();
                    return;
                }
            }
        });
        observer.observe(document.documentElement || document.body, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
            attributeFilter: ["class"],
        });
    } catch {
        observer = null;
    }

    const cleanup = (): void => {
        document.removeEventListener("dblclick", onDblClick, true);
        document.removeEventListener("contextmenu", onContextMenu, true);
        window.removeEventListener("syfe:dict-settings-changed", scheduleRefresh);
        try { unsubWordbook(); } catch { /* ignore */ }
        try { observer?.disconnect(); } catch { /* ignore */ }
        if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
        try {
            const h = (window as any).CSS?.highlights;
            h?.delete("syfe-wordbook-red");
            h?.delete("syfe-wordbook-yellow");
            h?.delete("syfe-wordbook-green");
        } catch { /* ignore */ }
        if ((window as any).__syfeFleurExtrasCleanup === cleanup) {
            delete (window as any).__syfeFleurExtrasCleanup;
            delete (window as any).__syfeFleurExtras;
        }
    };

    (window as any).__syfeFleurExtrasCleanup = cleanup;
    (window as any).__syfeFleurExtras = {
        plugin,
        cleanup,
        refresh: applyFleurdictHighlights,
        normalizePdfSelection,
        extractWordAtOffset,
        findWordbookMatches,
        selectionMenuModel: buildFleurSelectionMenuModel,
        buildPrompt: buildFleurdictAiPrompt,
        openAi: (kind: FleurAiKind, text: string, context = "", runner?: (system: string, prompt: string) => Promise<string>) =>
            openFleurAiDialog(plugin, kind, text, context, runner ? {runner} : {}),
    };

    try { applyFleurdictHighlights(); } catch { /* ignore */ }
    scheduleRefresh();
    return cleanup;
}