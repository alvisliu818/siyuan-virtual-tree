// CM6 中文分词选择：从 Obsidian cm-chs-patch 迁移的最小版。
//
// 只改「双击选词」：中文用 Intl.Segmenter 按词语切分，而不是 CM6 默认
// 按字符类别切成单字/整段。单击、三击、拖拽全部保持 CM6 原行为。
// 不支持 Segmenter 的旧浏览器直接不挂扩展。
import {EditorSelection, type Extension} from "@codemirror/state";
import {EditorView} from "@codemirror/view";

interface WordRange {
    from: number;
    to: number;
}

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

export function cm6ChineseWordSelect(): Extension {
    if (!getSegmenter()) return [];
    return EditorView.mouseSelectionStyle.of((view, event) => {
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
    });
}
