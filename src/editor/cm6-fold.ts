// 标题 / 列表 / 围栏代码的任意位置折叠(obsidian fold-anywhere 的核心行为)
//
// CM6 自带的折叠只覆盖代码块的花括号;Markdown 的层级结构需要 foldService:
//  - 标题:折叠到下一个同级或更高级标题之前(末级标题折到文末)
//  - 列表项:按行首缩进折叠整个子树(含空行与更深缩进)
//  - 围栏代码:折叠到同字符、长度不短于开围栏的收围栏
//  - YAML frontmatter:首行 --- 折到下一个 ---
// 折叠槽只在启用时挂载,避免默认界面多出一条窄槽。
import {foldGutter, foldKeymap, foldService} from "@codemirror/language";
import type {Extension} from "@codemirror/state";
import {keymap} from "@codemirror/view";

interface FoldRange {
    from: number;
    to: number;
}

function lineText(state: any, lineNo: number): string {
    return state.doc.line(lineNo).text;
}

/** 返回从 lineStart 所在行起可折叠的区间;不可折叠返回 null。 */
function foldAt(state: any, lineStart: number): FoldRange | null {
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

/** 折叠扩展:标题、列表、围栏代码、frontmatter;仅在设置开启时调用。 */
export function cm6FoldAnywhere(): Extension {
    return [
        foldService.of((state, lineStart) => foldAt(state, lineStart)),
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
