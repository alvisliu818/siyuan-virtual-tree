// CM6 中文分词补丁（Obsidian cm-chs-patch 的移植）。
//
// 1) 双击按中文词语选择（Intl.Segmenter，而不是 CM6 默认的单字/整段）；
// 2) Ctrl/Alt + ←/→ 按中文词语移动光标，加 Shift 扩展选择；
// 3) Ctrl/Alt + Backspace/Delete 删除整个中文词。
// 非中文位置一律返回 false，交回 CM6 默认行为（英文单词/空行/跨行不受影响）。
import {EditorSelection, Prec, type Extension, type EditorState} from "@codemirror/state";
import {EditorView, keymap, type Command} from "@codemirror/view";

const HAN = /[\u3400-\u9fff\uf900-\ufaff]/;

let segmenter: any;

function getSegmenter(): any {
    if (segmenter !== undefined) return segmenter;
    try {
        const S = (Intl as any).Segmenter;
        segmenter = typeof S === "function" ? new S("zh", {granularity: "word"}) : null;
    } catch {
        segmenter = null;
    }
    return segmenter;
}

/** 找到 pos 所在的中文词；点在中英文/标点上返回 null，交回 CM6 默认逻辑。 */
export function chineseWordAt(text: string, offset: number): {from: number; to: number} | null {
    const seg = getSegmenter();
    if (!seg || !text || !HAN.test(text)) return null;
    const safe = Math.max(0, Math.min(text.length, offset));
    let hit: {index: number; segment: string} | null = null;
    for (const part of seg.segment(text)) {
        const start = part.index;
        const end = start + part.segment.length;
        if (safe >= start && safe < end) {
            hit = {index: start, segment: part.segment};
            break;
        }
        if (safe === end && part.segment.length) {
            hit = {index: start, segment: part.segment};
        }
    }
    if (!hit || !HAN.test(hit.segment)) return null;
    return {from: hit.index, to: hit.index + hit.segment.length};
}

/** 行内按词计算下一个光标位置；返回 null 表示交给 CM6 默认逻辑。 */
function wordTarget(state: EditorState, pos: number, dir: -1 | 1): number | null {
    const line = state.doc.lineAt(pos);
    const text = line.text;
    const offset = pos - line.from;
    if (!text) return null;
    if (dir < 0) {
        if (offset <= 0) return null;
        const prev = text[offset - 1];
        if (!HAN.test(prev)) return null;
        const hit = chineseWordAt(text, offset - 1);
        return hit && hit.from < offset ? line.from + hit.from : null;
    }
    if (offset >= text.length) return null;
    const hit = chineseWordAt(text, offset);
    if (!hit) return null;
    return hit.to > offset ? line.from + hit.to : null;
}

function moveByWord(view: EditorView, dir: -1 | 1, extend: boolean): boolean {
    const state = view.state;
    const targets: Array<{head: number; anchor: number} | null> = state.selection.ranges.map(range => {
        const head = wordTarget(state, range.head, dir);
        if (head === null) return null;
        if (extend) return {head, anchor: range.anchor};
        return {head, anchor: head};
    });
    if (targets.some(t => t === null)) return false;
    const next = (targets as Array<{head: number; anchor: number}>).map(t =>
        t.head === t.anchor ? EditorSelection.cursor(t.head) : EditorSelection.range(t.anchor, t.head));
    view.dispatch({selection: EditorSelection.create(next, state.selection.mainIndex)});
    return true;
}

function deleteWord(view: EditorView, dir: -1 | 1): boolean {
    const state = view.state;
    if (state.selection.ranges.some(r => !r.empty)) return false;
    const changes: Array<{from: number; to: number}> = [];
    for (const range of state.selection.ranges) {
        const line = state.doc.lineAt(range.head);
        const offset = range.head - line.from;
        let hit: {from: number; to: number} | null = null;
        if (dir < 0) {
            if (offset <= 0 || !HAN.test(line.text[offset - 1])) return false;
            hit = chineseWordAt(line.text, offset - 1);
        } else {
            if (offset >= line.text.length) return false;
            hit = chineseWordAt(line.text, offset);
        }
        if (!hit) return false;
        changes.push({from: line.from + hit.from, to: line.from + hit.to});
    }
    view.dispatch({changes});
    return true;
}

const moveLeft: Command = view => moveByWord(view, -1, false);
const moveRight: Command = view => moveByWord(view, 1, false);
const selectLeft: Command = view => moveByWord(view, -1, true);
const selectRight: Command = view => moveByWord(view, 1, true);
const delBack: Command = view => deleteWord(view, -1);
const delForward: Command = view => deleteWord(view, 1);

export function cm6ChineseWordSelect(): Extension {
    if (!getSegmenter()) return [];
    return [
        EditorView.mouseSelectionStyle.of((view, event) => {
            if (event.button !== 0 || event.detail !== 2) return null;
            const pos = view.posAtCoords({x: event.clientX, y: event.clientY});
            if (pos === null) return null;
            const line = view.state.doc.lineAt(pos);
            const range = chineseWordAt(line.text, pos - line.from);
            if (!range || range.to <= range.from) return null;
            const from = line.from + range.from;
            const to = line.from + range.to;
            return {
                get: () => EditorSelection.single(from, to),
                update: () => {
                    // 双击后即使拖拽也保持词边界；文档变化时位置由 CM6 重新请求
                },
            };
        }),
        Prec.high(keymap.of([
            {key: "Mod-ArrowLeft", run: moveLeft},
            {key: "Mod-ArrowRight", run: moveRight},
            {key: "Shift-Mod-ArrowLeft", run: selectLeft},
            {key: "Shift-Mod-ArrowRight", run: selectRight},
            {key: "Alt-ArrowLeft", run: moveLeft},
            {key: "Alt-ArrowRight", run: moveRight},
            {key: "Shift-Alt-ArrowLeft", run: selectLeft},
            {key: "Shift-Alt-ArrowRight", run: selectRight},
            {key: "Mod-Backspace", run: delBack},
            {key: "Mod-Delete", run: delForward},
            {key: "Alt-Backspace", run: delBack},
            {key: "Alt-Delete", run: delForward},
        ])),
    ];
}