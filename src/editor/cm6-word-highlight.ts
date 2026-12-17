// CM6 生词高亮(FleurDict 合并):编辑器里把生词本中的单词/短语按复习进度标色。
//
// 颜色分级由 wordbook 的 SM-2 复习次数推导(0 陌生红 / 1 渐熟黄 / 2-3 熟悉绿 /
// 4+ 已掌握不高亮),不额外加字段;可见范围扫描 + 组合正则,避免逐词遍历全文。
// 代码块 / 行内代码 / 链接 URL / YAML frontmatter 内不高亮。
// 生词本增删改或复习评分后通过 subscribeWordbook 广播,所有打开的编辑器立即刷新。
import {StateEffect, StateField, RangeSetBuilder, type Extension} from "@codemirror/state";
import {Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate} from "@codemirror/view";
import {syntaxTree} from "@codemirror/language";
import {getWordbookEntries, getWordbookRevision, subscribeWordbook, wordHighlightLevel} from "../utils/wordbook";

const HIGHLIGHT_CLASSES = ["syfe-word-hl-red", "syfe-word-hl-yellow", "syfe-word-hl-green"] as const;

const EXCLUDED_NODES = new Set([
    "FencedCode",
    "CodeBlock",
    "HTMLBlock",
    "InlineCode",
    "URL",
    "Comment",
    "InlineMath",
    "BlockMath",
]);

const refreshEffect = StateEffect.define<number>();
const refreshField = StateField.define<number>({
    create() { return 0; },
    update(value, tr) {
        for (const effect of tr.effects) {
            if (effect.is(refreshEffect)) value += effect.value;
        }
        return value;
    },
});

interface CompiledWords {
    revision: number;
    regex: RegExp | null;
    classByWord: Map<string, string>;
}

let compiled: CompiledWords | null = null;

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compiledWords(): CompiledWords | null {
    const revision = getWordbookRevision();
    if (compiled && compiled.revision === revision) {
        return compiled.regex ? compiled : null;
    }
    const classByWord = new Map<string, string>();
    for (const entry of getWordbookEntries()) {
        const level = wordHighlightLevel(entry);
        if (level >= 3) continue;
        const key = entry.word.toLowerCase();
        if (!key || classByWord.has(key)) continue;
        classByWord.set(key, HIGHLIGHT_CLASSES[level as 0 | 1 | 2]);
    }
    const words = Array.from(classByWord.keys())
        .filter(word => /[a-z]/i.test(word))
        .sort((a, b) => b.length - a.length);
    if (!words.length) {
        compiled = {revision, regex: null, classByWord};
        return null;
    }
    compiled = {
        revision,
        regex: new RegExp(`\\b(?:${words.map(escapeRegExp).join("|")})\\b`, "gi"),
        classByWord,
    };
    return compiled;
}

function inFrontmatter(state: {doc: {lines: number; line(n: number): {text: string; to: number}}}, pos: number): boolean {
    const doc = state.doc;
    if (doc.lines < 2 || pos > doc.line(1).to + 1024) return false;
    if (!/^\s*---\s*$/.test(doc.line(1).text)) return false;
    for (let n = 2; n <= doc.lines; n++) {
        if (/^\s*---\s*$/.test(doc.line(n).text)) return pos <= doc.line(n).to;
    }
    return false;
}

function inExcludedContext(view: EditorView, from: number, to: number): boolean {
    const tree = syntaxTree(view.state);
    if (!tree) return false;
    const check = (pos: number): boolean => {
        for (let node: any = tree.resolveInner(pos, 1); node; node = node.parent) {
            if (EXCLUDED_NODES.has(node.name)) return true;
        }
        return false;
    };
    return check(from) || check(Math.max(from, to - 1));
}

interface DecorationItem {
    from: number;
    to: number;
    cls: string;
}

function buildDecorations(view: EditorView): DecorationSet {
    const matcher = compiledWords();
    if (!matcher?.regex) return Decoration.none;
    const regex = matcher.regex;
    const items: DecorationItem[] = [];
    for (const range of view.visibleRanges) {
        const text = view.state.doc.sliceString(range.from, range.to);
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(text)) !== null) {
            const cls = matcher.classByWord.get(match[0].toLowerCase());
            if (!cls) continue;
            const from = range.from + match.index;
            const to = from + match[0].length;
            if (inFrontmatter(view.state, from) || inExcludedContext(view, from, to)) continue;
            items.push({from, to, cls});
        }
    }
    if (!items.length) return Decoration.none;
    items.sort((a, b) => a.from - b.from || a.to - b.to);
    const builder = new RangeSetBuilder<Decoration>();
    let lastTo = -1;
    for (const item of items) {
        if (item.from < lastTo) continue;
        builder.add(item.from, item.to, Decoration.mark({class: item.cls}));
        lastTo = item.to;
    }
    return builder.finish();
}

/** CM6 生词高亮扩展(编辑态与只读阅读态共用)。 */
export function cm6WordHighlight(): Extension {
    const plugin = ViewPlugin.define((view: EditorView) => {
        let decorations = buildDecorations(view);
        let refreshCount = view.state.field(refreshField);
        const unsubscribe = subscribeWordbook(() => {
            try {
                view.dispatch({effects: refreshEffect.of(1)});
            } catch { /* 编辑器已销毁 */ }
        });
        return {
            get decorations(): DecorationSet {
                return decorations;
            },
            update(update: ViewUpdate) {
                const count = update.state.field(refreshField);
                const refreshed = count !== refreshCount;
                refreshCount = count;
                if (refreshed || update.docChanged || update.viewportChanged) {
                    decorations = buildDecorations(view);
                }
            },
            destroy() {
                unsubscribe();
            },
        };
    }, {
        decorations: value => value.decorations,
    });
    return [refreshField, plugin];
}