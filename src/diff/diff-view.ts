// 共用差异渲染层:任何两个文本的并排/内联视图都走这里。
//
// 版本历史、比较页签、通用比较对话框、OneDrive 冲突预览都用同一套
// DiffOp 与同一份 DOM 结构,样式只需维护 index.scss 里的 .syfe-diff。

import {
    diffStats,
    diffText,
    toInline,
    toSideBySide,
    type DiffInlineRow,
    type DiffOp,
    type DiffRow,
} from "./text-diff";

export type DiffMode = "inline" | "side";

export interface DiffResult {
    ops: DiffOp[];
    added: number;
    removed: number;
    blocks: number;
    leftEmpty: boolean;
    rightEmpty: boolean;
}

export function computeTextDiff(left: string, right: string): DiffResult {
    const ops = diffText(left, right);
    const st = diffStats(ops);
    return {
        ops,
        added: st.added,
        removed: st.removed,
        blocks: st.blocks,
        leftEmpty: left.length === 0,
        rightEmpty: right.length === 0,
    };
}

export function diffStatsText(res: Pick<DiffResult, "blocks" | "added" | "removed">): string {
    if (res.blocks === 0) return "两侧内容一致";
    return `共 ${res.blocks} 处改动(+${res.added} -${res.removed})`;
}

function escapeHTML(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function rowTextCell(no: number, text: string): string {
    return `<span class="syfe-diff__no">${no || ""}</span><span class="syfe-diff__text">${escapeHTML(text)}</span>`;
}

function sideRowHTML(rows: DiffRow[]): string {
    return rows.map(r => {
        const l = r.left;
        const rr = r.right;
        const leftCls = l ? `syfe-diff__cell syfe-diff__cell--${l.type}` : "syfe-diff__cell syfe-diff__cell--empty";
        const rightCls = rr ? `syfe-diff__cell syfe-diff__cell--${rr.type}` : "syfe-diff__cell syfe-diff__cell--empty";
        const lText = l ? rowTextCell(l.no, l.text) : "";
        const rText = rr ? rowTextCell(rr.no, rr.text) : "";
        return `<div class="syfe-diff__row"><div class="${leftCls}">${lText}</div><div class="${rightCls}">${rText}</div></div>`;
    }).join("");
}

function inlineRowHTML(rows: DiffInlineRow[]): string {
    return rows.map(r => {
        const sign = r.type === "add" ? "+" : r.type === "del" ? "-" : " ";
        return `<div class="syfe-diff__row syfe-diff__row--${r.type}"><span class="syfe-diff__sign">${sign}</span>${rowTextCell(r.no, r.text)}</div>`;
    }).join("");
}

export interface RenderDiffOptions {
    mode: DiffMode;
    onlyChanges: boolean;
    /** 单次最多渲染行数;超出截断,避免超大文件把渲染进程拖垮 */
    maxRows?: number;
}

export interface RenderDiffResult {
    truncated: number;
    rows: number;
}

/** 把差异渲染进容器。返回被截断的行数(0 = 完整渲染)。 */
export function renderDiffView(container: HTMLElement, ops: DiffOp[], opts: RenderDiffOptions): RenderDiffResult {
    const maxRows = Math.max(1, opts.maxRows ?? 4000);
    if (opts.mode === "side") {
        // 先对齐再筛「只看改动」:否则删除行和新增行会被拆成上下两行,
        // 并排视图看不出它们本来是一处替换。
        let rows = toSideBySide(ops);
        if (opts.onlyChanges) {
            rows = rows.filter(r => (r.left && r.left.type !== "equal") || (r.right && r.right.type !== "equal"));
        }
        let truncated = 0;
        if (rows.length > maxRows) {
            truncated = rows.length - maxRows;
            rows = rows.slice(0, maxRows);
        }
        container.innerHTML = `<div class="syfe-diff syfe-diff--side">${sideRowHTML(rows)}</div>`;
        return {truncated, rows: rows.length};
    }

    let rows = toInline(ops);
    if (opts.onlyChanges) rows = rows.filter(r => r.type !== "equal");
    let truncated = 0;
    if (rows.length > maxRows) {
        truncated = rows.length - maxRows;
        rows = rows.slice(0, maxRows);
    }
    container.innerHTML = `<div class="syfe-diff syfe-diff--inline">${inlineRowHTML(rows)}</div>`;
    return {truncated, rows: rows.length};
}

/** 差异视图的空态/错误态文案块,三种入口共用同一 class。 */
export function diffMessageHTML(text: string): string {
    return `<div class="syfe-diff__empty">${escapeHTML(text)}</div>`;
}

export {escapeHTML as escapeDiffHTML};
