// md-editor（Logseq 大纲）的最小纯函数：
// - Ctrl/Cmd+Enter 循环 TODO / DOING / DONE
// - 按 id:: 找所属块，供 ((id)) / {{embed ((id))}} 跳转与只读嵌入
//
// 只解析 Logseq 风格的 `- ` 列表；不使用 Obsidian API。

export type LogseqTaskMarker = "TODO" | "DOING" | "DONE";

export interface TaskCycleEdit {
    /** 相对行首的替换起点 */
    from: number;
    /** 相对行首的替换终点 */
    to: number;
    insert: string;
}

export interface LogseqBlockInfo {
    /** 所属列表项所在行（0 基） */
    startLine: number;
    /** 块结束行（不含，0 基） */
    endLine: number;
    /** 块文本：第一行去掉列表标记，后续行去掉一级缩进 */
    text: string;
}

const LIST_LINE_RE = /^(\s*)([-*+]|\d+[.)])\s+/;
const TASK_LINE_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)(TODO|DOING|DONE)(\s+)?/;

function indentWidth(raw: string): number {
    let width = 0;
    for (const ch of raw) {
        if (ch === "\t") width += 4;
        else if (ch === " ") width++;
        else break;
    }
    return width;
}

/** Ctrl/Cmd+Enter：TODO → DOING → DONE → 无标记 → TODO；非列表行返回 null */
export function cycleTaskLine(line: string): TaskCycleEdit | null {
    const list = LIST_LINE_RE.exec(line);
    if (!list) return null;
    const task = TASK_LINE_RE.exec(line);
    if (!task) {
        const bulletEnd = list[0].length;
        return {from: bulletEnd, to: bulletEnd, insert: "TODO "};
    }
    const marker = task[2] as LogseqTaskMarker;
    const from = task[1]!.length;
    const to = task[0].length;
    if (marker === "TODO") return {from, to, insert: "DOING "};
    if (marker === "DOING") return {from, to, insert: "DONE "};
    return {from, to, insert: ""};
}

function stripOneLevel(line: string): string {
    if (line.startsWith("\t")) return line.slice(1);
    if (line.startsWith("    ")) return line.slice(4);
    if (line.startsWith("  ")) return line.slice(2);
    if (line.startsWith(" ")) return line.slice(1);
    return line;
}

/** 找 `id:: <id>` 所属的列表块；找不到返回 null */
export function findLogseqBlock(lines: string[], id: string): LogseqBlockInfo | null {
    const wanted = String(id || "").trim().toLowerCase();
    if (!wanted) return null;
    let idLine = -1;
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*id::\s*([A-Za-z0-9_-]+)\s*$/i.exec(lines[i] || "");
        if (m && m[1]!.toLowerCase() === wanted) {
            idLine = i;
            break;
        }
    }
    if (idLine < 0) return null;

    let anchor = idLine;
    let parentIndent = indentWidth((/^(\s*)/.exec(lines[idLine] || "") || ["", ""])[1] || "");
    for (let i = idLine; i >= 0; i--) {
        const m = LIST_LINE_RE.exec(lines[i] || "");
        if (m) {
            anchor = i;
            parentIndent = indentWidth(m[1] || "");
            break;
        }
    }
    // 没有列表父项时，至少把 id:: 这一行当作块
    if (!LIST_LINE_RE.test(lines[anchor] || "")) {
        return {startLine: anchor, endLine: anchor + 1, text: (lines[anchor] || "").trim()};
    }

    let end = anchor + 1;
    for (let i = anchor + 1; i < lines.length; i++) {
        const line = lines[i] || "";
        if (!line.trim()) {
            end = i + 1;
            continue;
        }
        const item = LIST_LINE_RE.exec(line);
        if (item && indentWidth(item[1] || "") <= parentIndent) break;
        end = i + 1;
    }

    const first = (lines[anchor] || "").replace(LIST_LINE_RE, "");
    const rest = lines.slice(anchor + 1, end).map(stripOneLevel);
    const text = [first, ...rest].join("\n").replace(/\s+$/g, "");
    return {startLine: anchor, endLine: end, text};
}
