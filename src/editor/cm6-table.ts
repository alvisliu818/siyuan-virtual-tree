// CM6 Markdown 表格可视化编辑:单元格级导航 + 行列结构操作 + 管道对齐。
//
// 语义参考:
//  - Obsidian Table Editor:Tab/Enter 在单元格间移动、行尾 Tab/末行 Enter 自动加行;
//    结构操作整表重排(按列宽对齐管道),单事务一步撤销。
//  - SilverBullet(源码↔渲染切换):光标进表格 → 源码态编辑,出表格 → 卡片渲染
//    (源码态恢复在 cm6-render.ts 的表格分支,本文件只提供导航与结构操作)。
//  - Logseq shui table v2:焦点环绕规则只作视觉参考,这里按 Obsidian 惯例实现。
//
// 编辑模型:单元格编辑永远是普通文本事务(不做 widget 编辑态),结构操作 =
// 解析整表 → 改单元格矩阵 → 按列宽对齐重排 → 单事务整表替换。
//
// 语法层(与 cm6-render.ts 的 renderGfmTable 同一语义,保证导航与渲染一致):
//  - `\|` 转义管道不是分隔符;
//  - 反引号行内码内的 `|` 不是分隔符;
//  - 行内公式($…$ / $$…$$ / \(…\))内的 `|` 不是分隔符
//    (货币误判防护同 renderGfmTable:闭合符后不能紧跟字母数字)。
//
// 定位入口:结构命令均支持 at?(行内任意位置)——行菜单对指定行操作时传入该行,
// 键位命令不传(用当前光标)。

import {EditorSelection, EditorState, Extension, Prec} from "@codemirror/state";
import {EditorView, ViewPlugin, keymap} from "@codemirror/view";
import {openTableExportDialog} from "../components/table-export-dialog";
import {TableExportFormat, tableRowsToDelimited} from "../utils/table-export";

const RE_TABLE_ROW = /^\s{0,3}\|.*\|\s*$/;

// ===== 表格块定位 =====

export interface TableBlock {
    /** 首行/末行行号(1-based,含) */
    fromLine: number;
    toLine: number;
    from: number;
    to: number;
}

/** 光标/指定位置所在的顶层表格块(与 cm6-render 的块扫描同语义:首行 0 缩进 + 连续管道行) */
export function tableAt(state: EditorState, pos: number): TableBlock | null {
    const doc = state.doc;
    const ln = doc.lineAt(Math.max(0, Math.min(pos, doc.length)));
    if (!RE_TABLE_ROW.test(ln.text)) return null;
    let head = ln.number;
    while (head > 1 && RE_TABLE_ROW.test(doc.line(head - 1).text)) head--;
    let tail = ln.number;
    while (tail + 1 <= doc.lines && RE_TABLE_ROW.test(doc.line(tail + 1).text)) tail++;
    // 与渲染器一致:首行必须 0 缩进,否则那张"表"不会被渲染成卡片,编辑也不该接管
    if (/^\s{1,}/.test(doc.line(head).text)) return null;
    return {fromLine: head, toLine: tail, from: doc.line(head).from, to: doc.line(tail).to};
}

/** 行内公式闭合位置(带货币误判防护,语义对齐 cm6-render 的 findMathClose) */
function findMathCloseIdx(text: string, from: number, close: string): number {
    let at = from;
    while ((at = text.indexOf(close, at)) >= 0) {
        const tex = text.slice(from, at).trim();
        const after = text[at + close.length] ?? "";
        if (tex && !/[\w]/.test(after)) return at;
        at += close.length;
    }
    return -1;
}

export interface CellRange {
    /** 原始片段区间(行内偏移,含首尾空格) */
    start: number;
    end: number;
    /** trim 后内容的区间(导航落点用) */
    cStart: number;
    cEnd: number;
    /** trim 后的原始文本(含转义/定界符,写回时不二次处理) */
    text: string;
}

/**
 * 单行表格行的单元格区间(行内偏移)。管道语义:排除 `\|` 转义、反引号行内码、
 * 行内公式($…$ / $$…$$ / \(…\));真分隔管道不足一对 → null(不是表格行)。
 */
export function cellRanges(line: string): CellRange[] | null {
    const n = line.length;
    const seps: number[] = [];
    let i = 0;
    let codeTicks = 0; // 0=不在行内码;否则为开启定界符的反引号长度
    let mathClose: string | null = null;
    while (i < n) {
        if (mathClose) {
            if (line.startsWith(mathClose, i)) { i += mathClose.length; mathClose = null; continue; }
            i++;
            continue;
        }
        const ch = line[i];
        if (ch === "\\") { i += 2; continue; } // 转义连同伴字符整体跳过(\|、\$、\\)
        if (ch === "`") {
            let len = 1;
            while (line[i + len] === "`") len++;
            if (!codeTicks) { codeTicks = len; }
            else if (len === codeTicks) { codeTicks = 0; }
            i += len;
            continue;
        }
        if (ch === "$") {
            const closer = line.startsWith("$$", i) ? "$$" : "$";
            const close = findMathCloseIdx(line, i + closer.length, closer);
            if (close >= 0) { mathClose = closer; i = i + closer.length; continue; }
            i += closer.length;
            continue;
        }
        if (line.startsWith("\\(", i)) {
            const close = line.indexOf("\\)", i + 2);
            if (close >= 0) { i = close + 2; continue; }
        }
        if (ch === "|") seps.push(i);
        i++;
    }
    if (seps.length < 2) return null;
    const out: CellRange[] = [];
    for (let k = 0; k + 1 < seps.length; k++) {
        const start = seps[k] + 1;
        const end = seps[k + 1];
        const raw = line.slice(start, end);
        const text = raw.trim();
        let cStart: number;
        let cEnd: number;
        if (!text) {
            // 空单元格(常见于对齐填充的空白格):落点放在管道后的第一个空格处,
            // 避免 trimStart/trimEnd 同时删光空白导致 cStart > cEnd。
            cStart = start + Math.min(1, raw.length);
            cEnd = cStart;
        } else {
            const cutL = raw.length - raw.trimStart().length;
            const cutR = raw.length - raw.trimEnd().length;
            cStart = start + cutL;
            cEnd = end - cutR;
        }
        out.push({start, end, cStart, cEnd, text});
    }
    return out.length ? out : null;
}

// ===== 表格模型 =====

type Align = "left" | "center" | "right" | null;

interface TableModel {
    /** 单元格文本矩阵(第 0 行 = 表头;分隔行不在矩阵里) */
    rows: string[][];
    /** 列对齐(来自分隔行) */
    aligns: Align[];
    /** 表行前导缩进(顶层表格为空串) */
    indent: string;
    /** 原 sep 行是否有首/尾管道(写回时保持习惯) */
    sepLeadPipe: boolean;
    sepTrailPipe: boolean;
}

function parseAlignCell(s: string): Align {
    const t = s.trim();
    if (t.startsWith(":") && t.endsWith(":")) return "center";
    if (t.endsWith(":")) return "right";
    if (t.startsWith(":")) return "left";
    return null;
}

function parseTableModel(lines: string[]): TableModel | null {
    if (lines.length < 2) return null;
    const header = cellRanges(lines[0]);
    const sep = cellRanges(lines[1]);
    if (!header || !sep) return null;
    const cols = header.length;
    const aligns: Align[] = [];
    for (let c = 0; c < cols; c++) aligns.push(parseAlignCell(sep[c]?.text || "---"));
    const rows: string[][] = [header.map((c) => c.text)];
    for (let r = 2; r < lines.length; r++) {
        const cr = cellRanges(lines[r]);
        const cells: string[] = [];
        for (let c = 0; c < cols; c++) cells.push(cr?.[c]?.text ?? "");
        rows.push(cells);
    }
    const sepTrim = lines[1].trim();
    const indentM = /^(\s*)/.exec(lines[0]);
    return {
        rows,
        aligns,
        indent: indentM ? indentM[1] : "",
        sepLeadPipe: sepTrim.startsWith("|"),
        sepTrailPipe: sepTrim.endsWith("|") && !sepTrim.endsWith("\\|"),
    };
}

/** 写回时的单元格文本清洗:换行压成空格、管道转义(单元格是单行实体) */
function cellOut(text: string): string {
    return String(text || "").replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|").trim();
}

function serializeTable(m: TableModel, pad: boolean): string[] {
    const cols = m.aligns.length;
    const widths: number[] = [];
    for (let c = 0; c < cols; c++) {
        let w = 3;
        for (const row of m.rows) w = Math.max(w, cellOut(row[c]).length);
        widths.push(w);
    }
    const padCell = (text: string, c: number): string => {
        const t = cellOut(text);
        if (!pad) return t;
        const a = m.aligns[c];
        if (a === "right") return t.padStart(widths[c]);
        if (a === "center") {
            const total = widths[c];
            const l = Math.floor((total - t.length) / 2);
            return " ".repeat(l) + t + " ".repeat(total - t.length - l);
        }
        return t.padEnd(widths[c]);
    };
    if (!pad) {
        // advanced-tables 的 weak format：不填充列宽，也去掉单元格与管道之间额外空格。
        const lines: string[] = [];
        for (let r = 0; r < m.rows.length; r++) {
            lines.push(m.indent + "|" + m.rows[r].map((_, c) => padCell(m.rows[r][c], c)).join("|") + "|");
            if (r === 0) {
                const sepCells = m.aligns.map((a) => {
                    if (a === "center") return ":---:";
                    if (a === "right") return "---:";
                    if (a === "left") return ":---";
                    return "---";
                });
                const lead = m.sepLeadPipe ? "|" : "";
                const trail = m.sepTrailPipe ? "|" : "";
                lines.push(m.indent + lead + sepCells.join("|") + trail);
            }
        }
        return lines;
    }
    const lines: string[] = [];
    for (let r = 0; r < m.rows.length; r++) {
        lines.push(m.indent + "| " + m.rows[r].map((_, c) => padCell(m.rows[r][c], c)).join(" | ") + " |");
        if (r === 0) {
            // 分隔行:对齐符按列宽展开(保证 ≥3 个连字符)
            const sepCells = m.aligns.map((a, c) => {
                const w = Math.max(3, widths[c]);
                if (a === "center") return ":" + "-".repeat(Math.max(1, w - 2)) + ":";
                if (a === "right") return "-".repeat(Math.max(2, w - 1)) + ":";
                if (a === "left") return ":" + "-".repeat(Math.max(2, w - 1));
                return "-".repeat(w);
            });
            const lead = m.sepLeadPipe ? "|" : "";
            const trail = m.sepTrailPipe ? "|" : "";
            lines.push(m.indent + lead + sepCells.join("|") + trail);
        }
    }
    return lines;
}

// ===== 单元格定位 =====

/** 指定行(物理行号)的矩阵行序:0=header,1..n=body(跳过 sep 行) */
function matrixRowOf(tb: TableBlock, lineNo: number): number {
    if (lineNo === tb.fromLine) return 0;
    return lineNo - tb.fromLine - 1;
}

/** 逻辑行(跳过 sep)物理行号列表:0=header,1..=body */
function logicalRows(tb: TableBlock): number[] {
    const out: number[] = [tb.fromLine];
    for (let n = tb.fromLine + 2; n <= tb.toLine; n++) out.push(n);
    return out;
}

/** 光标/指定位置所在单元格 (row, col) 与内容区间(doc 坐标) */
function locateCell(state: EditorState, tb: TableBlock, pos: number): {row: number; col: number; cStart: number; cEnd: number} | null {
    const doc = state.doc;
    const ln = doc.lineAt(pos);
    const cells = cellRanges(ln.text);
    if (!cells) return null;
    const off = pos - ln.from;
    let col = cells.findIndex((c) => off >= c.start && off <= c.end);
    if (col < 0) {
        // 光标落在管道分隔符上:按其后半格归属
        col = Math.max(0, cells.findIndex((c) => off < c.start) - 1);
    }
    return {
        row: matrixRowOf(tb, ln.number),
        col,
        cStart: ln.from + cells[col].cStart,
        cEnd: ln.from + cells[col].cEnd,
    };
}

/** 某逻辑行(row:0=header,1..=body)某列的内容起点 doc 坐标;不可用返回 -1 */
export function cellSourcePos(state: EditorState, tb: TableBlock, row: number, col: number): number {
    const doc = state.doc;
    const lineNo = row === 0 ? tb.fromLine : tb.fromLine + row + 1;
    if (lineNo < tb.fromLine || lineNo > tb.toLine) return -1;
    const line = doc.line(lineNo);
    const cells = cellRanges(line.text);
    if (!cells) return -1;
    const idx = Math.min(Math.max(0, col), cells.length - 1);
    return line.from + cells[idx].cStart;
}

function moveCursor(view: EditorView, anchor: number): void {
    view.dispatch({selection: EditorSelection.single(anchor), scrollIntoView: true});
}

function linesOf(state: EditorState, tb: TableBlock): string[] {
    const out: string[] = [];
    for (let n = tb.fromLine; n <= tb.toLine; n++) out.push(state.doc.line(n).text);
    return out;
}

/** 整表替换 + 光标落到新矩阵 (row, col) 格内容起点 */
function replaceTable(view: EditorView, tb: TableBlock, model: TableModel, pad: boolean, target?: {row: number; col: number}): void {
    const lines = serializeTable(model, pad);
    const oldDoc = view.state.doc;
    const from = oldDoc.line(tb.fromLine).from;
    const to = oldDoc.line(tb.toLine).to;
    // 不再给出基于旧文档偏移的占位选区：表格变短时旧 to 可能越界（如关闭空格填充后的
    // weak format），交由 CM6 映射原选区，随后再按新文档定位光标。
    view.dispatch({
        changes: {from, to, insert: lines.join("\n")},
        scrollIntoView: true,
        userEvent: "input",
    });
    if (target) {
        // 替换后表格首行行号不变;物理行 = header(0) → fromLine,body r → fromLine + r + 1(sep 在其后)
        const lineNo = target.row === 0 ? tb.fromLine : tb.fromLine + target.row + 1;
        const nl = view.state.doc.line(Math.min(lineNo, view.state.doc.lines));
        const cells = cellRanges(nl.text);
        const idx = Math.min(Math.max(0, target.col), (cells?.length ?? 1) - 1);
        const anchor = nl.from + (cells?.[idx]?.cStart ?? nl.text.length);
        view.dispatch({selection: EditorSelection.single(anchor), scrollIntoView: true});
    } else {
        view.dispatch({selection: EditorSelection.single(view.state.doc.line(tb.fromLine).from), scrollIntoView: true});
    }
}

// ===== 导航命令(键位;用当前光标) =====

/** Tab:下一单元格;行末格 → 下一行首格;末行末格 → 追加一行再进入 */
export function tableTabCommand(view: EditorView): boolean {
    const state = view.state;
    if (!state.selection.main.empty) return false;
    const tb = tableAt(state, state.selection.main.head);
    if (!tb || tb.toLine - tb.fromLine < 1) return false;
    const cur = locateCell(state, tb, state.selection.main.head);
    if (!cur) return false;
    const doc = state.doc;
    const line = doc.lineAt(state.selection.main.head);
    const cells = cellRanges(line.text);
    if (!cells) return false;
    const isSep = line.number === tb.fromLine + 1;
    const logical = logicalRows(tb);
    const rowIdx = isSep ? 0 : logical.indexOf(line.number);
    // 同行右移
    if (!isSep && cur.col + 1 < cells.length) {
        moveCursor(view, line.from + cells[cur.col + 1].cStart);
        return true;
    }
    // 下一行首格
    if (rowIdx + 1 < logical.length) {
        const target = doc.line(logical[rowIdx + 1]);
        const tc = cellRanges(target.text);
        if (tc) { moveCursor(view, target.from + tc[0].cStart); return true; }
    }
    // 末行:追加一行并进入首格
    return appendRow(view, state, tb, 0);
}

/** Shift+Tab:上一单元格(内容尾);行首格 → 上一行末格;表头首格吞键 */
export function tableShiftTabCommand(view: EditorView): boolean {
    const state = view.state;
    if (!state.selection.main.empty) return false;
    const tb = tableAt(state, state.selection.main.head);
    if (!tb || tb.toLine - tb.fromLine < 1) return false;
    const cur = locateCell(state, tb, state.selection.main.head);
    if (!cur) return false;
    const doc = state.doc;
    const line = doc.lineAt(state.selection.main.head);
    const cells = cellRanges(line.text);
    if (!cells) return false;
    const isSep = line.number === tb.fromLine + 1;
    const logical = logicalRows(tb);
    const rowIdx = isSep ? 0 : logical.indexOf(line.number);
    if (!isSep && cur.col > 0) {
        moveCursor(view, line.from + cells[cur.col - 1].cEnd);
        return true;
    }
    if (rowIdx > 0) {
        const target = doc.line(logical[rowIdx - 1]);
        const tc = cellRanges(target.text);
        if (tc) { moveCursor(view, target.from + tc[tc.length - 1].cEnd); return true; }
    }
    return true; // 表头首格:吞键(避免回落到列表缩进误伤表格)
}

/** Enter:同列下一行;末行 → 追加一行。选区非空不接管 */
export function tableEnterCommand(view: EditorView): boolean {
    const state = view.state;
    if (!state.selection.main.empty) return false;
    const tb = tableAt(state, state.selection.main.head);
    if (!tb || tb.toLine - tb.fromLine < 1) return false;
    const cur = locateCell(state, tb, state.selection.main.head);
    if (!cur) return false;
    const doc = state.doc;
    const line = doc.lineAt(state.selection.main.head);
    const isSep = line.number === tb.fromLine + 1;
    const logical = logicalRows(tb);
    const rowIdx = isSep ? 0 : logical.indexOf(line.number);
    if (rowIdx + 1 < logical.length) {
        const target = doc.line(logical[rowIdx + 1]);
        const tc = cellRanges(target.text);
        if (tc) {
            const c = tc[Math.min(cur.col, tc.length - 1)];
            moveCursor(view, target.from + c.cStart);
            return true;
        }
    }
    return appendRow(view, state, tb, cur.col);
}

/** 命令面板显式导航：下一单元格（与 Tab 一致）。 */
export function tableNextCellCommand(view: EditorView): boolean {
    return tableTabCommand(view);
}

/** 命令面板显式导航：上一单元格（与 Shift+Tab 一致）。 */
export function tablePreviousCellCommand(view: EditorView): boolean {
    return tableShiftTabCommand(view);
}

/** 命令面板显式导航：同列下一行（与 Enter 一致）。 */
export function tableNextRowCommand(view: EditorView): boolean {
    return tableEnterCommand(view);
}

/** 表尾追加空行,光标落到第 col 格内容起点 */
function appendRow(view: EditorView, state: EditorState, tb: TableBlock, col: number): boolean {
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return false;
    const rows = [...model.rows, new Array(model.aligns.length).fill("")];
    const lines = serializeTable({...model, rows}, true);
    const newLineText = lines[lines.length - 1];
    const insertFrom = state.doc.line(tb.toLine).to;
    const cells = cellRanges(newLineText);
    const idx = Math.min(Math.max(0, col), (cells?.length ?? 1) - 1);
    const newLineFrom = insertFrom + 1;
    const anchor = newLineFrom + (cells?.[idx]?.cStart ?? newLineText.length);
    view.dispatch({
        changes: {from: insertFrom, insert: "\n" + newLineText},
        selection: EditorSelection.single(anchor),
        scrollIntoView: true,
        userEvent: "input",
    });
    return true;
}

/** 方向键上/下:同列移动(按单元格列号,保留列内相对偏移);表格边界 return false */
function tableArrowCommand(view: EditorView, dir: -1 | 1): boolean {
    const state = view.state;
    if (!state.selection.main.empty) return false;
    const tb = tableAt(state, state.selection.main.head);
    if (!tb || tb.toLine - tb.fromLine < 1) return false;
    const cur = locateCell(state, tb, state.selection.main.head);
    if (!cur) return false;
    const doc = state.doc;
    const line = doc.lineAt(state.selection.main.head);
    const isSep = line.number === tb.fromLine + 1;
    const logical = logicalRows(tb);
    const rowIdx = isSep ? 0 : logical.indexOf(line.number);
    const nextIdx = rowIdx + dir;
    if (nextIdx < 0 || nextIdx >= logical.length) return false; // 表格边界:交给默认行为
    const target = doc.line(logical[nextIdx]);
    const tc = cellRanges(target.text);
    if (!tc) return false;
    const col = Math.min(cur.col, tc.length - 1);
    const cell = tc[col];
    const curCells = cellRanges(line.text);
    const curCell = curCells?.[Math.min(cur.col, (curCells?.length ?? 1) - 1)];
    const rel = curCell ? state.selection.main.head - (line.from + curCell.cStart) : 0;
    const offset = Math.max(cell.cStart, Math.min(cell.cEnd, cell.cStart + Math.max(0, rel)));
    moveCursor(view, target.from + offset);
    return true;
}

export function tableArrowUpCommand(view: EditorView): boolean {
    return tableArrowCommand(view, -1);
}

export function tableArrowDownCommand(view: EditorView): boolean {
    return tableArrowCommand(view, 1);
}

// ===== 结构命令(整表重排;at 指定操作锚点行,缺省用光标) =====

function cmdPos(state: EditorState, at?: number): number {
    if (at !== undefined) return at;
    return state.selection.main.head;
}

export function tableInsertColumnLeft(view: EditorView, at?: number): boolean {
    return newColumn(view, -1, at);
}

export function tableInsertColumnRight(view: EditorView, at?: number): boolean {
    return newColumn(view, 1, at);
}

function newColumn(view: EditorView, side: -1 | 1, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return false;
    const cur = locateCell(state, tb, pos);
    const col = Math.max(0, Math.min((cur?.col ?? 0) + (side === 1 ? 1 : 0), model.aligns.length - 1));
    const insertAt = side === 1 ? col + 1 : col;
    const rows = model.rows.map((r) => {
        const nr = [...r];
        nr.splice(insertAt, 0, "");
        return nr;
    });
    const aligns = [...model.aligns];
    aligns.splice(insertAt, 0, null);
    replaceTable(view, tb, {...model, rows, aligns}, true, {row: matrixRowOf(tb, state.doc.lineAt(pos).number), col: insertAt});
    return true;
}

export function tableDeleteColumn(view: EditorView, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return false;
    if (model.aligns.length <= 1) return false; // 只剩一列:不可删
    const cur = locateCell(state, tb, pos);
    const col = Math.max(0, Math.min(cur?.col ?? 0, model.aligns.length - 1));
    const rows = model.rows.map((r) => r.filter((_, c) => c !== col));
    const aligns = model.aligns.filter((_, c) => c !== col);
    replaceTable(view, tb, {...model, rows, aligns}, true);
    return true;
}

export function tableMoveColumnLeft(view: EditorView, at?: number): boolean {
    return moveColumn(view, -1, at);
}

export function tableMoveColumnRight(view: EditorView, at?: number): boolean {
    return moveColumn(view, 1, at);
}

function moveColumn(view: EditorView, dir: -1 | 1, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return false;
    const cur = locateCell(state, tb, pos);
    const col = Math.max(0, Math.min(cur?.col ?? 0, model.aligns.length - 1));
    const swap = col + dir;
    if (swap < 0 || swap >= model.aligns.length) return false;
    const rows = model.rows.map((r) => {
        const nr = [...r];
        [nr[col], nr[swap]] = [nr[swap], nr[col]];
        return nr;
    });
    const aligns = [...model.aligns];
    [aligns[col], aligns[swap]] = [aligns[swap], aligns[col]];
    replaceTable(view, tb, {...model, rows, aligns}, true, {row: matrixRowOf(tb, state.doc.lineAt(pos).number), col: swap});
    return true;
}

export function tableInsertRowAbove(view: EditorView, at?: number): boolean {
    return insertRow(view, -1, at);
}

export function tableInsertRowBelow(view: EditorView, at?: number): boolean {
    return insertRow(view, 1, at);
}

function insertRow(view: EditorView, side: -1 | 1, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return false;
    const mRow = matrixRowOf(tb, state.doc.lineAt(pos).number);
    if (mRow === 0 && side === -1) return false; // 表头上不可插行
    const insertAt = mRow === 0 ? 1 : mRow + (side === 1 ? 1 : 0);
    const rows = [...model.rows];
    rows.splice(insertAt, 0, new Array(model.aligns.length).fill(""));
    replaceTable(view, tb, {...model, rows}, true, {row: insertAt, col: 0});
    return true;
}

export function tableDeleteRow(view: EditorView, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return false;
    const mRow = matrixRowOf(tb, state.doc.lineAt(pos).number);
    if (mRow === 0) return false; // 表头不可删(删整表走卡片菜单)
    const rows = model.rows.filter((_, r) => r !== mRow);
    replaceTable(view, tb, {...model, rows}, true, mRow - 1 >= 0 ? {row: mRow - 1, col: 0} : undefined);
    return true;
}

export function tableMoveRowUp(view: EditorView, at?: number): boolean {
    return moveRow(view, -1, at);
}

export function tableMoveRowDown(view: EditorView, at?: number): boolean {
    return moveRow(view, 1, at);
}

function moveRow(view: EditorView, dir: -1 | 1, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return false;
    const mRow = matrixRowOf(tb, state.doc.lineAt(pos).number);
    const swap = mRow + dir;
    if (mRow <= 0 || swap <= 0 || swap >= model.rows.length) return false; // 表头固定
    const rows = [...model.rows];
    [rows[mRow], rows[swap]] = [rows[swap], rows[mRow]];
    replaceTable(view, tb, {...model, rows}, true, {row: swap, col: 0});
    return true;
}

/** 整表按列宽对齐重排(对齐符语义保留;SilverBullet Table: Format 同款行为)。
 *  是否用空格填充列宽由 Advanced Tables 的 Pad cell width using spaces 设置控制。 */
export function tableFormatCommand(view: EditorView, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return false;
    replaceTable(view, tb, model, isTableFormatPadEnabled());
    return true;
}

function tableSortValue(raw: string): number | null {
    const s = String(raw || "").trim().replace(/[,\s，]/g, "").replace(/^[¥$€£￥]/, "").replace(/%$/, "");
    if (!s || !/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
}

function compareTableCells(a: string, b: string): number {
    const sa = String(a || "").trim();
    const sb = String(b || "").trim();
    if (!sa && !sb) return 0;
    if (!sa) return 1;              // 空值固定排最后
    if (!sb) return -1;
    const na = tableSortValue(sa);
    const nb = tableSortValue(sb);
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return sa.localeCompare(sb, "zh-CN", {numeric: true, sensitivity: "base"});
}

/** 按当前列排序正文行(表头不动);dir=1 升序,-1 降序,同值保持原顺序 */
export function tableSortCommand(view: EditorView, dir: 1 | -1 = 1, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model || model.rows.length < 3) return false; // 只有表头+一行,无需排序
    const cur = locateCell(state, tb, pos);
    const col = Math.max(0, Math.min(cur?.col ?? 0, model.aligns.length - 1));
    const head = model.rows[0];
    const body = model.rows.slice(1).map((row, idx) => ({row, idx}));
    body.sort((a, b) => {
        const av = String(a.row[col] ?? "").trim();
        const bv = String(b.row[col] ?? "").trim();
        if (!av && !bv) return a.idx - b.idx;
        if (!av) return 1;
        if (!bv) return -1;
        return compareTableCells(av, bv) * dir || a.idx - b.idx;
    });
    replaceTable(view, tb, {...model, rows: [head, ...body.map((x) => x.row)]}, true, {row: 1, col});
    return true;
}

/** 转置表格:行列互换,原首列成为新表头,对齐重置 */
export function tableTransposeCommand(view: EditorView, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model || model.aligns.length < 2 || model.rows.length < 2) return false;
    const cols = model.aligns.length;
    const newRows: string[][] = [];
    for (let c = 0; c < cols; c++) newRows.push(model.rows.map((r) => r[c] ?? ""));
    const aligns: Align[] = newRows[0].map(() => null);
    replaceTable(view, tb, {...model, rows: newRows, aligns}, true, {row: 1, col: 0});
    return true;
}

/** 设置当前列对齐（left/center/right/null）；沿用原单元格导航目标 */
export function tableAlignColumnCommand(view: EditorView, align: Align, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return false;
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return false;
    const cur = locateCell(state, tb, pos);
    const col = Math.max(0, Math.min(cur?.col ?? 0, model.aligns.length - 1));
    const aligns = model.aligns.slice();
    aligns[col] = align;
    replaceTable(view, tb, {...model, aligns}, true, {row: cur?.row ?? 1, col});
    return true;
}

/** 读取当前表格的单元格矩阵（第 0 行 = 表头）；不在表格内返回 null */
export function tableRowsAt(view: EditorView, at?: number): string[][] | null {
    const state = view.state;
    const pos = cmdPos(state, at);
    const tb = tableAt(state, pos);
    if (!tb) return null;
    const model = parseTableModel(linesOf(state, tb));
    return model ? model.rows.map((row) => row.slice()) : null;
}

/** 导出当前表格为 CSV/TSV 文本；默认 CSV 含表头（RFC 4180 转义）；不在表格内返回 null */
export function tableToCSV(view: EditorView, at?: number, format: TableExportFormat = "csv", includeHeaders = true): string | null {
    const rows = tableRowsAt(view, at);
    if (!rows) return null;
    return tableRowsToDelimited(rows, format, includeHeaders);
}

/** 格式化文档内所有顶层表格（统一列宽与分隔行） */
export function tableFormatAllCommand(view: EditorView): boolean {
    const state = view.state;
    const doc = state.doc;
    const changes: Array<{from: number; to: number; insert: string}> = [];
    let n = 1;
    let count = 0;
    while (n <= doc.lines) {
        const line = doc.line(n);
        const tb = tableAt(state, line.from);
        if (tb && tb.fromLine === n) {
            const model = parseTableModel(linesOf(state, tb));
            if (model) {
                const out = serializeTable(model, isTableFormatPadEnabled()).join("\n");
                const from = doc.line(tb.fromLine).from;
                const to = doc.line(tb.toLine).to;
                if (doc.sliceString(from, to) !== out) {
                    changes.push({from, to, insert: out});
                    count++;
                }
            }
            n = tb.toLine + 1;
        } else {
            n++;
        }
    }
    if (!count) return false;
    view.dispatch({changes, userEvent: "input"});
    return true;
}

// ===== TBLFM 公式求值（Advanced Tables 公式行按功能并入） =====

export interface TableFormulaResult {
    found: boolean;
    ok: boolean;
    applied: number;
    errors: string[];
    message: string;
}

const TBLFM_LINE_RE = /^\s{0,3}<!--\s*TBLFM:\s*(.+?)\s*-->\s*$/i;

interface CellRefSpec {
    rowSpec?: string;
    colSpec?: string;
}

function parseCellRefToken(text: string): CellRefSpec {
    const s = text.trim();
    if (!s) throw new Error("空单元格引用");
    let i = 0;
    let rowSpec: string | undefined;
    let colSpec: string | undefined;
    if (s[i] === "@") {
        i++;
        const start = i;
        while (i < s.length && s[i] !== "$") i++;
        rowSpec = s.slice(start, i);
        if (!/^(I|<|>|[+-]?\d+)$/.test(rowSpec)) throw new Error(`无效行引用 @${rowSpec}`);
    }
    if (i < s.length && s[i] === "$") {
        i++;
        colSpec = s.slice(i);
        if (!/^(<|>|[+-]?\d+)$/.test(colSpec)) throw new Error(`无效列引用 $${colSpec}`);
        i = s.length;
    }
    if (i !== s.length || (!rowSpec && !colSpec)) throw new Error(`无效单元格引用：${s}`);
    return {rowSpec, colSpec};
}

function resolveRowSpec(spec: string | undefined, ctxRow: number, height: number): number {
    let row: number;
    if (spec === undefined) row = ctxRow;
    else if (spec === "I") row = Math.min(1, height - 1);
    else if (spec === "<") row = 0;
    else if (spec === ">") row = height - 1;
    else if (spec.startsWith("+") || spec.startsWith("-")) row = ctxRow + Number(spec);
    else row = Number(spec) - 1;
    if (!Number.isInteger(row) || row < 0 || row >= height) throw new Error(`行引用越界：${spec ?? String(ctxRow + 1)}`);
    return row;
}

function resolveColSpec(spec: string | undefined, ctxCol: number, width: number): number {
    let col: number;
    if (spec === undefined) col = ctxCol;
    else if (spec === "<") col = 0;
    else if (spec === ">") col = width - 1;
    else if (spec.startsWith("+") || spec.startsWith("-")) col = ctxCol + Number(spec);
    else col = Number(spec) - 1;
    if (!Number.isInteger(col) || col < 0 || col >= width) throw new Error(`列引用越界：${spec ?? String(ctxCol + 1)}`);
    return col;
}

function resolveCellRef(spec: CellRefSpec, ctxRow: number, ctxCol: number, model: TableModel): {row: number; col: number} {
    return {
        row: resolveRowSpec(spec.rowSpec, ctxRow, model.rows.length),
        col: resolveColSpec(spec.colSpec, ctxCol, model.aligns.length),
    };
}

/** 按顶层分隔符切分（忽略括号与引号内的分隔符） */
function splitTopLevelStr(text: string, sep: string): string[] {
    const out: string[] = [];
    let cur = "";
    let depth = 0;
    let quote = "";
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            cur += ch;
            if (ch === quote && text[i - 1] !== "\\") quote = "";
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === "(" || ch === "[") depth++;
        else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
        if (depth === 0 && text.startsWith(sep, i)) {
            if (sep === "=") {
                const prev = text[i - 1] || "";
                const next = text[i + 1] || "";
                if (prev === ">" || prev === "<" || prev === "!" || prev === "=" || next === "=") {
                    cur += ch;
                    continue;
                }
            }
            out.push(cur);
            cur = "";
            i += sep.length - 1;
            continue;
        }
        cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

interface FormulaSpec {
    destStart: CellRefSpec;
    destEnd?: CellRefSpec;
    expr: string;
    directive: string;
}

function parseFormulaSpec(raw: string): FormulaSpec {
    const eq = splitTopLevelStr(raw, "=");
    if (eq.length < 2) throw new Error("公式缺少 =");
    const lhs = eq[0].trim();
    const rhs = eq.slice(1).join("=").trim();
    const semi = splitTopLevelStr(rhs, ";");
    const expr = (semi[0] || "").trim();
    const directive = semi.slice(1).join(";").trim();
    if (!expr) throw new Error("公式缺少表达式");
    const destParts = lhs.split("..").map((p) => p.trim());
    if (destParts.length > 2 || destParts.some((p) => !p)) throw new Error(`无效目标范围：${lhs}`);
    const destStart = parseCellRefToken(destParts[0]);
    const destEnd = destParts[1] ? parseCellRefToken(destParts[1]) : undefined;
    return {destStart, destEnd, expr, directive};
}

type FormulaScalar = number | string | boolean;
type FormulaVal = {kind: "scalar"; value: FormulaScalar} | {kind: "range"; values: FormulaScalar[]};

interface FormulaToken {
    type: "num" | "str" | "ref" | "id" | "op" | "lparen" | "rparen" | "comma" | "range";
    text: string;
}

function tokenizeFormula(expr: string): FormulaToken[] {
    const out: FormulaToken[] = [];
    let i = 0;
    while (i < expr.length) {
        const ch = expr[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === "(") { out.push({type: "lparen", text: ch}); i++; continue; }
        if (ch === ")") { out.push({type: "rparen", text: ch}); i++; continue; }
        if (ch === ",") { out.push({type: "comma", text: ch}); i++; continue; }
        if (ch === '"' || ch === "'") {
            const quote = ch;
            let j = i + 1;
            let text = "";
            let closed = false;
            while (j < expr.length) {
                const c = expr[j];
                if (c === "\\" && j + 1 < expr.length) { text += expr[j + 1]; j += 2; continue; }
                if (c === quote) { closed = true; j++; break; }
                text += c;
                j++;
            }
            if (!closed) throw new Error("字符串缺少结束引号");
            out.push({type: "str", text});
            i = j;
            continue;
        }
        if (expr.startsWith("..", i)) { out.push({type: "range", text: ".."}); i += 2; continue; }
        if (ch === "@" || ch === "$") {
            const m = ch === "@"
                ? /^@(?:(?:I|<|>|[+-]?\d+)(?:\$(?:<|>|[+-]?\d+))?|\$(?:<|>|[+-]?\d+))/.exec(expr.slice(i))
                : /^\$(?:<|>|[+-]?\d+)/.exec(expr.slice(i));
            if (!m) throw new Error(`无效引用：${expr.slice(i, i + 12)}`);
            out.push({type: "ref", text: m[0]});
            i += m[0].length;
            continue;
        }
        if (/[0-9.]/.test(ch)) {
            const m = /^(?:\d+\.\d+|\d+|\.\d+)/.exec(expr.slice(i));
            if (!m) throw new Error(`无效数字：${expr.slice(i, i + 8)}`);
            out.push({type: "num", text: m[0]});
            i += m[0].length;
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expr.slice(i));
            if (!m) throw new Error(`无效函数名：${expr.slice(i, i + 8)}`);
            out.push({type: "id", text: m[0].toLowerCase()});
            i += m[0].length;
            continue;
        }
        const two = expr.slice(i, i + 2);
        if ([">=", "<=", "==", "!="].includes(two)) {
            out.push({type: "op", text: two});
            i += 2;
            continue;
        }
        if ("+-*/><".includes(ch)) {
            out.push({type: "op", text: ch});
            i++;
            continue;
        }
        throw new Error(`无法识别的字符：${ch}`);
    }
    return out;
}

function formulaNum(v: FormulaScalar): number {
    if (typeof v === "number") return v;
    if (typeof v === "boolean") return v ? 1 : 0;
    const s = String(v ?? "").trim().replace(/[,\s，]/g, "");
    if (!s) return 0;
    const n = Number(s);
    if (!Number.isFinite(n)) throw new Error(`「${String(v)}」不是数字`);
    return n;
}

function scalarAsText(v: FormulaScalar): string {
    if (typeof v === "number") {
        if (!Number.isFinite(v)) throw new Error("计算结果不是有限数字");
        return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(6)));
    }
    if (typeof v === "boolean") return v ? "true" : "false";
    return String(v ?? "");
}

function applyFormulaDirective(value: FormulaScalar, directive: string): string {
    if (!directive) return scalarAsText(value);
    if (directive.startsWith("%.")) {
        const m = /^%\.(\d+)f$/.exec(directive);
        if (m) return formulaNum(value).toFixed(Math.min(12, Math.max(0, Number(m[1]))));
    }
    if (directive === "hm") {
        if (typeof value === "number") {
            const total = Math.max(0, Math.round(value));
            return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
        }
        const d = new Date(String(value));
        if (!Number.isNaN(d.getTime())) return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }
    if (directive === "dt") {
        const d = typeof value === "number" ? new Date(value < 1e12 ? value * 1000 : value) : new Date(String(value));
        if (!Number.isNaN(d.getTime())) {
            const pad = (n: number) => String(n).padStart(2, "0");
            return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }
    }
    throw new Error(`无效格式指令：${directive}`);
}

class FormulaExprParser {
    private tokens: FormulaToken[];
    private pos = 0;

    constructor(expr: string, private ctxRow: number, private ctxCol: number, private model: TableModel) {
        this.tokens = tokenizeFormula(expr);
    }

    parse(): FormulaVal {
        if (!this.tokens.length) throw new Error("公式缺少表达式");
        const val = this.parseComparison();
        if (this.pos < this.tokens.length) throw new Error(`无法解析：${this.tokens[this.pos].text}`);
        if (val.kind === "range") throw new Error("范围只能用于 sum()/mean()");
        return val;
    }

    private peek(): FormulaToken | undefined {
        return this.tokens[this.pos];
    }

    private next(): FormulaToken | undefined {
        return this.tokens[this.pos++];
    }

    private expect(text: string): void {
        const tok = this.next();
        if (!tok || tok.text !== text) throw new Error(`缺少 ${text}`);
    }

    private parseComparison(): FormulaVal {
        const left = this.parseAdd();
        const tok = this.peek();
        if (tok && tok.type === "op" && [">", "<", ">=", "<=", "==", "!="].includes(tok.text)) {
            this.next();
            const right = this.parseAdd();
            if (left.kind !== "scalar" || right.kind !== "scalar") throw new Error("比较运算两侧必须是单值");
            const a = left.value;
            const b = right.value;
            let eq = false;
            try {
                const na = formulaNum(a);
                const nb = formulaNum(b);
                eq = na === nb;
                switch (tok.text) {
                    case ">": return {kind: "scalar", value: na > nb};
                    case "<": return {kind: "scalar", value: na < nb};
                    case ">=": return {kind: "scalar", value: na >= nb};
                    case "<=": return {kind: "scalar", value: na <= nb};
                    case "==": return {kind: "scalar", value: eq};
                    case "!=": return {kind: "scalar", value: !eq};
                }
            } catch {
                const sa = scalarAsText(a);
                const sb = scalarAsText(b);
                switch (tok.text) {
                    case "==": return {kind: "scalar", value: sa === sb};
                    case "!=": return {kind: "scalar", value: sa !== sb};
                    case ">": return {kind: "scalar", value: sa > sb};
                    case "<": return {kind: "scalar", value: sa < sb};
                    case ">=": return {kind: "scalar", value: sa >= sb};
                    case "<=": return {kind: "scalar", value: sa <= sb};
                }
            }
        }
        return left;
    }

    private parseAdd(): FormulaVal {
        let left = this.parseMul();
        while (this.peek()?.type === "op" && (this.peek()!.text === "+" || this.peek()!.text === "-")) {
            const op = this.next()!.text;
            const right = this.parseMul();
            if (left.kind !== "scalar" || right.kind !== "scalar") throw new Error("算术运算两侧必须是单值");
            const a = formulaNum(left.value);
            const b = formulaNum(right.value);
            left = {kind: "scalar", value: op === "+" ? a + b : a - b};
        }
        return left;
    }

    private parseMul(): FormulaVal {
        let left = this.parseUnary();
        while (this.peek()?.type === "op" && (this.peek()!.text === "*" || this.peek()!.text === "/")) {
            const op = this.next()!.text;
            const right = this.parseUnary();
            if (left.kind !== "scalar" || right.kind !== "scalar") throw new Error("算术运算两侧必须是单值");
            const a = formulaNum(left.value);
            const b = formulaNum(right.value);
            if (op === "/" && b === 0) throw new Error("除数为 0");
            left = {kind: "scalar", value: op === "*" ? a * b : a / b};
        }
        return left;
    }

    private parseUnary(): FormulaVal {
        const tok = this.peek();
        if (tok?.type === "op" && (tok.text === "-" || tok.text === "+")) {
            this.next();
            const val = this.parseUnary();
            if (val.kind !== "scalar") throw new Error("一元运算必须是单值");
            const n = formulaNum(val.value);
            return {kind: "scalar", value: tok.text === "-" ? -n : n};
        }
        return this.parsePrimary();
    }

    private resolveRef(tok: string, forRange = false): {row: number; col: number} {
        const spec = parseCellRefToken(tok);
        const pos = resolveCellRef(spec, this.ctxRow, this.ctxCol, this.model);
        if (!Number.isInteger(pos.row) || !Number.isInteger(pos.col)) throw new Error(`无效引用：${tok}`);
        return pos;
    }

    private readCell(row: number, col: number): string {
        return String(this.model.rows[row]?.[col] ?? "").trim();
    }

    private parsePrimary(): FormulaVal {
        const tok = this.next();
        if (!tok) throw new Error("表达式不完整");
        if (tok.type === "num") return {kind: "scalar", value: Number(tok.text)};
        if (tok.type === "str") return {kind: "scalar", value: tok.text};
        if (tok.type === "ref") {
            const start = this.resolveRef(tok.text);
            if (this.peek()?.type === "range") {
                this.next();
                const endTok = this.next();
                if (!endTok || endTok.type !== "ref") throw new Error("范围缺少结束引用");
                const end = this.resolveRef(endTok.text);
                const r0 = Math.min(start.row, end.row);
                const r1 = Math.max(start.row, end.row);
                const c0 = Math.min(start.col, end.col);
                const c1 = Math.max(start.col, end.col);
                const values: FormulaScalar[] = [];
                for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) values.push(this.readCell(r, c));
                return {kind: "range", values};
            }
            return {kind: "scalar", value: this.readCell(start.row, start.col)};
        }
        if (tok.type === "lparen") {
            const val = this.parseComparison();
            this.expect(")");
            return val;
        }
        if (tok.type === "id") {
            const fn = tok.text;
            if (fn === "sum" || fn === "mean") {
                this.expect("(");
                const val = this.parseComparison();
                this.expect(")");
                const items = val.kind === "range" ? val.values : [val.value];
                const nums = items.filter((v) => String(v).trim() !== "").map((v) => formulaNum(v));
                if (!nums.length) return {kind: "scalar", value: 0};
                const total = nums.reduce((a, b) => a + b, 0);
                return {kind: "scalar", value: fn === "sum" ? total : total / nums.length};
            }
            if (fn === "if") {
                this.expect("(");
                const cond = this.parseComparison();
                this.expect(",");
                const a = this.parseComparison();
                this.expect(",");
                const b = this.parseComparison();
                this.expect(")");
                if (cond.kind !== "scalar") throw new Error("if 条件必须是单值");
                const truth = typeof cond.value === "boolean" ? cond.value : Boolean(formulaNum(cond.value));
                return truth ? a : b;
            }
            throw new Error(`未知函数：${fn}`);
        }
        throw new Error(`无法解析：${tok.text}`);
    }
}

function evaluateFormulaCell(spec: FormulaSpec, row: number, col: number, model: TableModel): string {
    const parser = new FormulaExprParser(spec.expr, row, col, model);
    const val = parser.parse();
    if (val.kind !== "scalar") throw new Error("表达式结果是范围");
    return applyFormulaDirective(val.value, spec.directive);
}

interface TableWithFormula {
    tb: TableBlock;
    formulaLines: Array<{lineNo: number; expr: string}>;
    endLine: number;
}

function tableWithFormulaBlock(state: EditorState, pos: number): TableWithFormula | null {
    let tb = tableAt(state, pos);
    if (!tb) {
        const ln = state.doc.lineAt(pos);
        if (!TBLFM_LINE_RE.test(ln.text)) return null;
        // 允许表格与 TBLFM 公式行之间隔空行，但仍要求上方最近的非空内容就是表格
        let n = ln.number - 1;
        while (n >= 1) {
            const text = state.doc.line(n).text;
            if (!text.trim() || TBLFM_LINE_RE.test(text)) {
                n--;
                continue;
            }
            break;
        }
        if (n < 1 || !RE_TABLE_ROW.test(state.doc.line(n).text)) return null;
        tb = tableAt(state, state.doc.line(n).from);
        if (!tb) return null;
    }
    const formulaLines: Array<{lineNo: number; expr: string}> = [];
    let formulaEnd = tb.toLine;
    let n = tb.toLine + 1;
    while (n <= state.doc.lines) {
        const line = state.doc.line(n);
        const m = TBLFM_LINE_RE.exec(line.text);
        if (m) {
            const formulas = splitTopLevelStr(m[1], "::");
            for (const f of formulas) formulaLines.push({lineNo: n, expr: f});
            formulaEnd = n;
            n++;
            continue;
        }
        if (!line.text.trim()) {
            n++;
            continue;
        }
        break;
    }
    return {tb, formulaLines, endLine: formulaEnd};
}

/** 计算当前表格下方 `<!-- TBLFM: ... -->` 公式行并写回表格。 */
export function tableEvaluateFormulas(view: EditorView, at?: number): TableFormulaResult {
    const state = view.state;
    const pos = cmdPos(state, at);
    const info = tableWithFormulaBlock(state, pos);
    if (!info) {
        return {found: false, ok: false, applied: 0, errors: [], message: "当前光标不在 Markdown 表格或 TBLFM 公式行内"};
    }
    if (!info.formulaLines.length) {
        return {
            found: true,
            ok: false,
            applied: 0,
            errors: [],
            message: "未找到 TBLFM 公式行（在表格下方写 <!-- TBLFM: @2$3 = (@2$1 * @2$2) -->）",
        };
    }
    const tb = info.tb;
    const model = parseTableModel(linesOf(state, tb));
    if (!model) return {found: true, ok: false, applied: 0, errors: ["表格解析失败"], message: "表格解析失败"};
    const errors: string[] = [];
    let applied = 0;
    for (const item of info.formulaLines) {
        try {
            const spec = parseFormulaSpec(item.expr);
            const start = resolveCellRef(spec.destStart, 0, 0, model);
            const end = spec.destEnd ? resolveCellRef(spec.destEnd, 0, 0, model) : start;
            const r0 = Math.min(start.row, end.row);
            const r1 = Math.max(start.row, end.row);
            const c0 = Math.min(start.col, end.col);
            const c1 = Math.max(start.col, end.col);
            for (let r = r0; r <= r1; r++) {
                for (let c = c0; c <= c1; c++) {
                    const value = evaluateFormulaCell(spec, r, c, model);
                    model.rows[r][c] = value;
                    applied++;
                }
            }
        } catch (err) {
            errors.push(`${item.expr}：${err instanceof Error ? err.message : String(err)}`);
        }
    }
    if (errors.length) {
        return {
            found: true,
            ok: false,
            applied: 0,
            errors,
            message: `表格公式计算失败：${errors[0]}${errors.length > 1 ? `（共 ${errors.length} 处）` : ""}`,
        };
    }
    const cursorLine = state.doc.lineAt(pos).number;
    const target = cursorLine >= tb.fromLine && cursorLine <= tb.toLine ? locateCell(state, tb, pos) : undefined;
    replaceTable(view, tb, model, true, target ? {row: target.row, col: target.col} : undefined);
    return {found: true, ok: true, applied, errors: [], message: `已计算 ${applied} 个公式`};
}

/** 把光标移出当前表格（含紧随其后的 TBLFM 公式行）。 */
export function tableEscapeCommand(view: EditorView, at?: number): boolean {
    const state = view.state;
    const pos = cmdPos(state, at);
    const info = tableWithFormulaBlock(state, pos);
    if (!info) return false;
    if (!tableAt(state, pos) && !info.formulaLines.length) return false;
    const endLine = info.endLine;
    if (endLine < state.doc.lines) {
        moveCursor(view, state.doc.line(endLine + 1).from);
        return true;
    }
    const to = state.doc.line(endLine).to;
    view.dispatch({
        changes: {from: to, insert: "\n\n"},
        selection: EditorSelection.single(to + 1),
        scrollIntoView: true,
        userEvent: "input",
    });
    return true;
}

/** 插入表格骨架。at = 行号时插在该行后;否则插在光标处。光标落表头首格 */
export function tableInsertCommand(view: EditorView, at?: number): boolean {
    const state = view.state;
    const skeleton = ["| 列 1 | 列 2 | 列 3 |", "| --- | --- | --- |", "|  |  |  |", "|  |  |  |"];
    let from: number;
    let lead: string;
    if (at !== undefined) {
        const line = state.doc.line(at);
        from = line.to;
        lead = "\n";
    } else {
        const line = state.doc.lineAt(state.selection.main.head);
        from = state.selection.main.head;
        lead = line.text.trim() === "" ? "" : "\n";
    }
    view.dispatch({
        changes: {from, insert: lead + skeleton.join("\n")},
        selection: EditorSelection.single(from + lead.length + 2),
        scrollIntoView: true,
        userEvent: "input",
    });
    return true;
}

// ===== 扩展装配 =====

/** 粘贴 HTML 表格 / TSV(Excel、网页表格)→ markdown 管道表。光标在表格内时不接管 */
function pasteAsTable(view: EditorView, event: ClipboardEvent): boolean {
    const state = view.state;
    if (state.readOnly) return false;
    if (tableAt(state, state.selection.main.head)) return false;
    const dt = event.clipboardData;
    if (!dt) return false;
    const html = dt.getData("text/html") || "";
    const plain = dt.getData("text/plain") || "";
    let rows: string[][] | null = null;
    if (/<table[\s>]/i.test(html)) {
        try {
            const dom = new DOMParser().parseFromString(html, "text/html");
            const trs = Array.from(dom.querySelectorAll("tr"));
            const parsed = trs
                .map((tr) => Array.from(tr.querySelectorAll("th,td")).map((c) => (c.textContent || "").replace(/\s*\n\s*/g, " ").trim()))
                .filter((cells) => cells.length > 0);
            const cols = Math.max(0, ...parsed.map((r) => r.length));
            if (parsed.length >= 1 && cols >= 2) {
                rows = parsed.map((r) => {
                    const out = r.slice(0, cols);
                    while (out.length < cols) out.push("");
                    return out;
                });
            }
        } catch { /* HTML 解析失败回落纯文本 */ }
    }
    if (!rows) {
        // TSV:有 tab 且 ≥2 列(Excel/Sheets 复制是 tab 分隔)
        const lines = plain.replace(/\r/g, "").split("\n").filter((l) => l !== "");
        if (lines.length >= 1 && lines.some((l) => l.includes("\t"))) {
            const parsed = lines.map((l) => l.split("\t").map((c) => c.trim()));
            const cols = Math.max(0, ...parsed.map((r) => r.length));
            if (cols >= 2) {
                rows = parsed.map((r) => {
                    const out = r.slice(0, cols);
                    while (out.length < cols) out.push("");
                    return out;
                });
            }
        }
    }
    if (!rows) return false;
    const aligns: Align[] = rows[0].map(() => null);
    const model: TableModel = {rows, aligns, indent: "", sepLeadPipe: true, sepTrailPipe: true};
    const tableLines = serializeTable(model, false);
    const pos = state.selection.main.head;
    const line = state.doc.lineAt(pos);
    const atLineEnd = pos >= line.to;
    const lead = line.text.trim() === "" ? "" : "\n";
    const insert = lead + tableLines.join("\n") + (atLineEnd ? "" : "\n");
    view.dispatch({
        changes: {from: pos, insert},
        selection: EditorSelection.single(pos + lead.length + 2),
        scrollIntoView: true,
        userEvent: "input.paste",
    });
    return true;
}

/** 表格可视化编辑扩展:单元格导航键位 + 粘贴表格转换。只读态命令自然穿透 */
export function cm6TableKeymap(): Extension {
    return [
        Prec.high(keymap.of([
            {key: "Tab", run: tableTabCommand},
            {key: "Shift-Tab", run: tableShiftTabCommand},
            {key: "Enter", run: tableEnterCommand},
            {key: "ArrowUp", run: tableArrowUpCommand},
            {key: "ArrowDown", run: tableArrowDownCommand},
        ])),
        EditorView.domEventHandlers({
            paste: (event, view) => pasteAsTable(view, event),
        }),
    ];
}

// ===== advanced-tables 风格的悬浮表格控制工具条 =====

const TABLE_CONTROLS_ENABLED_KEY = "syfe-table-controls-enabled-v1";
const TABLE_FORMAT_PAD_KEY = "syfe-table-format-pad-v1";

/** 读取 Advanced Tables「Pad cell width using spaces」设置（默认开启）。 */
export function isTableFormatPadEnabled(): boolean {
    try { return localStorage.getItem(TABLE_FORMAT_PAD_KEY) !== "0"; } catch { return true; }
}

/** 设置表格格式化是否用空格填充列宽，并通知表格格式化命令即时生效。 */
export function setTableFormatPadEnabled(enabled: boolean): void {
    try { localStorage.setItem(TABLE_FORMAT_PAD_KEY, enabled ? "1" : "0"); } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent("syfe:table-format-pad-changed", {detail: {enabled}}));
}

/** 读取表格控制工具条开关（默认关闭，与 advanced-tables 的显式开启一致）。 */
export function isTableControlsEnabled(): boolean {
    try { return localStorage.getItem(TABLE_CONTROLS_ENABLED_KEY) === "1"; } catch { return false; }
}

/** 设置表格控制工具条开关并通知所有已挂载编辑器。 */
export function setTableControlsEnabled(enabled: boolean): void {
    try { localStorage.setItem(TABLE_CONTROLS_ENABLED_KEY, enabled ? "1" : "0"); } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent("syfe:table-controls-changed", {detail: {enabled}}));
}

/** 切换表格控制工具条，返回切换后的状态。 */
export function toggleTableControls(): boolean {
    const next = !isTableControlsEnabled();
    setTableControlsEnabled(next);
    return next;
}


const TABLE_CONTROL_BUTTONS: Array<{act: string; label: string; title: string} | "sep"> = [
    {act: "row-above", label: "↑+行", title: "在上方插入行"},
    {act: "row-below", label: "↓+行", title: "在下方插入行"},
    {act: "row-delete", label: "删行", title: "删除当前行"},
    {act: "row-up", label: "行↑", title: "上移当前行"},
    {act: "row-down", label: "行↓", title: "下移当前行"},
    "sep",
    {act: "col-left", label: "←+列", title: "在左侧插入列"},
    {act: "col-right", label: "→+列", title: "在右侧插入列"},
    {act: "col-delete", label: "删列", title: "删除当前列"},
    {act: "col-move-left", label: "列←", title: "左移当前列"},
    {act: "col-move-right", label: "列→", title: "右移当前列"},
    "sep",
    {act: "align-left", label: "左", title: "当前列左对齐"},
    {act: "align-center", label: "中", title: "当前列居中对齐"},
    {act: "align-right", label: "右", title: "当前列右对齐"},
    {act: "align-clear", label: "清对齐", title: "清除当前列对齐"},
    "sep",
    {act: "sort-asc", label: "升序", title: "按当前列升序排序"},
    {act: "sort-desc", label: "降序", title: "按当前列降序排序"},
    {act: "transpose", label: "转置", title: "转置表格（行列互换）"},
    {act: "format", label: "美化", title: "按列宽重新对齐表格管道"},
    {act: "formula", label: "公式", title: "计算表格下方 TBLFM 公式行"},
    {act: "csv", label: "CSV", title: "导出当前表格为 CSV / TSV"},
    {act: "escape", label: "移出", title: "把光标移出表格"},
];

/** 渲染态表格 widget 上下文：@conql/codemirror-live-markdown 用 `.cm-table-editor`
 *  替换表格块，光标/焦点落在可编辑单元格里时 CM6 自身 selection 不一定在表格源码内，
 *  这里把当前焦点单元格映射回表格源码位置 (row 0=表头, col=列号)，供结构命令使用。 */
interface RenderedTableContext {
    widget: HTMLElement;
    tb: TableBlock;
    row: number;
    col: number;
    at: number;
}

function renderedTableContext(view: EditorView, active: Element | null): RenderedTableContext | null {
    const widget = active?.closest?.(".cm-table-editor") as HTMLElement | null;
    if (!widget || !view.dom.contains(widget)) return null;
    const cellEl = active as HTMLElement | null;
    if (!cellEl?.classList?.contains("cm-table-cell")) return null;
    let pos: number;
    try { pos = view.posAtDOM(widget); } catch { return null; }
    const tb = tableAt(view.state, pos);
    if (!tb) return null;
    const td = cellEl.closest("th, td") as HTMLTableCellElement | null;
    if (!td) return null;
    const tr = td.parentElement as HTMLTableRowElement | null;
    const maxRow = Math.max(0, tb.toLine - tb.fromLine - 1);
    const row = Math.max(0, Math.min(tr?.rowIndex ?? 0, maxRow));
    const col = Math.max(0, td.cellIndex ?? 0);
    const at = cellSourcePos(view.state, tb, row, col);
    if (at < 0) return null;
    return {widget, tb, row, col, at};
}

/** 悬浮表格控制工具条（ViewPlugin）：开启后光标位于表格内时显示在表格附近。
 *  同时兼容源码态光标与 live-markdown 渲染态可编辑表格单元格。
 *  所有操作复用 cm6-table 的行列/排序/对齐/公式函数，单事务撤销。 */
export function cm6TableControls(): Extension {
    return ViewPlugin.fromClass(class {
        readonly view: EditorView;
        readonly bar: HTMLElement;
        readonly statusEl: HTMLElement;
        enabled: boolean;
        raf = 0;
        statusTimer = 0;
        destroyed = false;
        private readonly onScroll = () => this.schedule();
        private readonly onResize = () => this.schedule();
        private readonly onToggle = () => {
            this.enabled = isTableControlsEnabled();
            this.schedule();
        };
        private readonly onFocus = () => this.schedule();

        constructor(view: EditorView) {
            this.view = view;
            this.enabled = isTableControlsEnabled();
            const bar = document.createElement("div");
            bar.className = "syfe-table-controls";
            bar.setAttribute("role", "toolbar");
            bar.setAttribute("aria-label", "表格控制工具条");
            bar.tabIndex = -1;
            for (const item of TABLE_CONTROL_BUTTONS) {
                if (item === "sep") {
                    const sep = document.createElement("span");
                    sep.className = "syfe-table-controls__sep";
                    bar.appendChild(sep);
                    continue;
                }
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "syfe-table-controls__btn";
                btn.dataset.tableAct = item.act;
                btn.textContent = item.label;
                btn.title = item.title;
                btn.tabIndex = -1;
                btn.addEventListener("mousedown", (e) => e.preventDefault());
                btn.addEventListener("click", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    void this.run(item.act);
                });
                bar.appendChild(btn);
            }
            const status = document.createElement("span");
            status.className = "syfe-table-controls__status";
            bar.appendChild(status);
            bar.addEventListener("mousedown", (e) => e.preventDefault());
            bar.style.display = "none";
            document.body.appendChild(bar);
            this.bar = bar;
            this.statusEl = status;
            view.scrollDOM.addEventListener("scroll", this.onScroll, {passive: true});
            window.addEventListener("resize", this.onResize);
            window.addEventListener("syfe:table-controls-changed", this.onToggle as EventListener);
            view.dom.addEventListener("focusin", this.onFocus);
            view.dom.addEventListener("focusout", this.onFocus);
            this.schedule();
        }

        update(u: any): void {
            if (u.docChanged || u.selectionSet || u.viewportChanged || u.geometryChanged || u.focusChanged) this.schedule();
        }

        destroy(): void {
            this.destroyed = true;
            if (this.raf) cancelAnimationFrame(this.raf);
            if (this.statusTimer) window.clearTimeout(this.statusTimer);
            this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
            window.removeEventListener("resize", this.onResize);
            window.removeEventListener("syfe:table-controls-changed", this.onToggle as EventListener);
            this.view.dom.removeEventListener("focusin", this.onFocus);
            this.view.dom.removeEventListener("focusout", this.onFocus);
            this.bar.remove();
        }

        schedule(): void {
            if (this.destroyed || this.raf) return;
            this.raf = requestAnimationFrame(() => {
                this.raf = 0;
                this.updatePosition();
            });
        }

        showStatus(message: string): void {
            this.statusEl.textContent = message;
            this.statusEl.classList.toggle("is-visible", !!message);
            if (this.statusTimer) window.clearTimeout(this.statusTimer);
            if (message) {
                this.statusTimer = window.setTimeout(() => {
                    this.statusEl.textContent = "";
                    this.statusEl.classList.remove("is-visible");
                }, 2600);
            }
        }

        private renderedContext(): RenderedTableContext | null {
            return renderedTableContext(this.view, document.activeElement);
        }

        updatePosition(): void {
            if (this.destroyed) return;
            const view = this.view;
            if (!this.enabled || view.state.readOnly) {
                this.bar.style.display = "none";
                return;
            }
            const rendered = this.renderedContext();
            let info: TableWithFormula | null = null;
            let coords: {left: number; top: number; bottom: number} | null = null;
            if (rendered) {
                info = tableWithFormulaBlock(view.state, rendered.tb.from);
                const r = rendered.widget.getBoundingClientRect();
                if (r.width > 0 || r.height > 0) coords = {left: r.left, top: r.top, bottom: r.bottom};
            } else if (view.hasFocus) {
                const head = view.state.selection.main.head;
                info = tableWithFormulaBlock(view.state, head);
                if (info) coords = view.coordsAtPos(info.tb.from);
            }
            if (!info || !coords) {
                this.bar.style.display = "none";
                return;
            }
            if (this.bar.style.display === "none") {
                this.bar.style.display = "flex";
            }
            const rect = this.bar.getBoundingClientRect();
            const width = rect.width || 720;
            const height = rect.height || 36;
            const margin = 8;
            const maxLeft = Math.max(margin, window.innerWidth - width - margin);
            const left = Math.max(margin, Math.min(maxLeft, coords.left));
            let top = coords.top - height - 8;
            if (top < margin) top = coords.bottom + 8;
            const maxTop = Math.max(margin, window.innerHeight - height - margin);
            top = Math.max(margin, Math.min(maxTop, top));
            this.bar.style.left = `${Math.round(left)}px`;
            this.bar.style.top = `${Math.round(top)}px`;
        }

        /** 渲染态表格操作后把焦点还回同位置单元格，保持工具条持续可用。 */
        private refocusRendered(from: number | null, row: number, col: number): void {
            requestAnimationFrame(() => {
                if (this.destroyed) return;
                const view = this.view;
                for (const dom of Array.from(view.dom.querySelectorAll<HTMLElement>(".cm-table-editor"))) {
                    let pos: number;
                    try { pos = view.posAtDOM(dom); } catch { continue; }
                    const tb = tableAt(view.state, pos);
                    if (!tb || (from !== null && tb.from !== from)) continue;
                    const rows = dom.querySelectorAll("tr");
                    if (!rows.length) break;
                    const tr = rows[Math.max(0, Math.min(row, rows.length - 1))];
                    if (!tr.cells.length) break;
                    const td = tr.cells[Math.max(0, Math.min(col, tr.cells.length - 1))];
                    const editor = td.querySelector<HTMLElement>(".cm-table-cell");
                    if (editor) {
                        editor.focus();
                        const range = editor.ownerDocument.createRange();
                        range.selectNodeContents(editor);
                        const sel = editor.ownerDocument.getSelection();
                        sel?.removeAllRanges();
                        sel?.addRange(range);
                        return;
                    }
                    break;
                }
                view.focus();
            });
        }

        async run(act: string): Promise<void> {
            const view = this.view;
            const rendered = this.renderedContext();
            const at = rendered ? rendered.at : view.state.selection.main.head;
            const keepRenderedFocus = !!rendered && act !== "escape" && act !== "csv";
            const tableFrom = rendered?.tb.from ?? null;
            const focusRow = rendered?.row ?? 0;
            const focusCol = rendered?.col ?? 0;
            let message = "";
            try {
                switch (act) {
                    case "row-above": if (!tableInsertRowAbove(view, at)) message = "光标不在表格内"; break;
                    case "row-below": if (!tableInsertRowBelow(view, at)) message = "光标不在表格内"; break;
                    case "row-delete": if (!tableDeleteRow(view, at)) message = "无法删除当前行"; break;
                    case "row-up": if (!tableMoveRowUp(view, at)) message = "当前行已到顶部"; break;
                    case "row-down": if (!tableMoveRowDown(view, at)) message = "当前行已到底部"; break;
                    case "col-left": if (!tableInsertColumnLeft(view, at)) message = "光标不在表格内"; break;
                    case "col-right": if (!tableInsertColumnRight(view, at)) message = "光标不在表格内"; break;
                    case "col-delete": if (!tableDeleteColumn(view, at)) message = "无法删除当前列"; break;
                    case "col-move-left": if (!tableMoveColumnLeft(view, at)) message = "当前列已到最左侧"; break;
                    case "col-move-right": if (!tableMoveColumnRight(view, at)) message = "当前列已到最右侧"; break;
                    case "align-left": if (!tableAlignColumnCommand(view, "left", at)) message = "光标不在表格内"; break;
                    case "align-center": if (!tableAlignColumnCommand(view, "center", at)) message = "光标不在表格内"; break;
                    case "align-right": if (!tableAlignColumnCommand(view, "right", at)) message = "光标不在表格内"; break;
                    case "align-clear": if (!tableAlignColumnCommand(view, null, at)) message = "光标不在表格内"; break;
                    case "sort-asc": if (!tableSortCommand(view, 1, at)) message = "光标不在表格内"; break;
                    case "sort-desc": if (!tableSortCommand(view, -1, at)) message = "光标不在表格内"; break;
                    case "transpose": if (!tableTransposeCommand(view, at)) message = "无法转置当前表格"; break;
                    case "format": tableFormatCommand(view, at); break;
                    case "formula": {
                        const res = tableEvaluateFormulas(view, at);
                        message = res.message || (res.ok ? `已计算 ${res.applied} 项公式` : "公式计算失败");
                        break;
                    }
                    case "csv": {
                        const rows = tableRowsAt(view, at);
                        if (!rows) message = "光标不在表格内";
                        else openTableExportDialog({rows});
                        break;
                    }
                    case "escape": if (!tableEscapeCommand(view, at)) message = "当前不在表格内"; break;
                }
            } catch (err) {
                message = `操作失败：${(err as Error)?.message || err}`;
            }
            this.showStatus(message);
            if (act === "escape" && rendered) view.focus();
            else if (keepRenderedFocus) this.refocusRendered(tableFrom, focusRow, focusCol);
            this.schedule();
        }
    });
}
