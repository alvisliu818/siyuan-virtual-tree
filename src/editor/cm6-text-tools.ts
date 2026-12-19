// editing-toolbar 文本增强命令的 CM6 接入、选项弹窗与工具菜单定义。
import {Dialog, showMessage} from "siyuan";
import type {EditorView} from "@codemirror/view";
import {
    applyTextToolToText,
    type EditorTextToolId,
    type EditorTextToolOptions,
    type EditorTextToolResult,
} from "../utils/editor-text-tools";

export type {EditorTextToolId, EditorTextToolOptions} from "../utils/editor-text-tools";

export interface EditorTextToolDef {
    id: EditorTextToolId;
    label: string;
    title: string;
    /** 需要弹窗输入额外参数 */
    dialog?: boolean;
}

export interface EditorTextToolGroup {
    label: string;
    items: EditorTextToolDef[];
}

export const TEXT_TOOL_GROUPS: EditorTextToolGroup[] = [
    {
        label: "文本清理",
        items: [
            {id: "plainText", label: "复制为纯文本", title: "去掉 Markdown 语法后把选中文本复制到剪贴板"},
            {id: "insertBlankLines", label: "行间插入空行", title: "在选中文本或全文的每两行之间插入一个空行"},
            {id: "removeBlankLines", label: "删除空行", title: "删除选中文本中的空行"},
            {id: "dedupeLines", label: "行去重", title: "按行去重（忽略首尾空格差异，保留段落空行）"},
            {id: "trimLineEnds", label: "去行首尾空格", title: "去除选中文本每一行首尾的空白"},
            {id: "compressSpaces", label: "压缩多余空格", title: "把连续半角/全角空格压缩为一个"},
            {id: "removeAllWhitespace", label: "删除所有空白", title: "删除选中文本中的半角/全角空格与制表符"},
        ],
    },
    {
        label: "拆分与合并",
        items: [
            {id: "splitLines", label: "按分隔符拆分为多行", title: "按编号、箭头或常见分隔符拆分（忽略引号/括号内）"},
            {id: "mergeLines", label: "合并行…", title: "按分隔符或智能规则把多行合并成一段", dialog: true},
            {id: "extractBetween", label: "提取两段文本之间…", title: "提取起始/结束字符串之间的内容并替换选区或全文", dialog: true},
            {id: "numberLines", label: "按序号重新编号…", title: "为选中文本的非空行添加自定义起始/步长编号", dialog: true},
        ],
    },
    {
        label: "列表与排版",
        items: [
            {id: "renumberList", label: "重编号有序列表", title: "按缩进层级重编号有序列表"},
            {id: "cycleList", label: "循环切换列表类型", title: "普通文本 → 无序列表 → 有序列表 → 任务列表 → 普通文本"},
            {id: "smartSymbols", label: "智能全半角标点", title: "中文语境转全角标点并补中英文间距；英文语境转半角标点"},
            {id: "listToTable", label: "列表转表格", title: "把多级 Markdown 列表转换为 Markdown 表格"},
            {id: "tableToList", label: "表格转列表", title: "把 Markdown 表格转换为多级列表（未选中时作用于光标所在表格）"},
            {id: "toggleInlineMath", label: "切换行内公式", title: "用 $…$ 包裹选区；空选区插入 $$ 并把光标放在中间"},
        ],
    },
    {
        label: "格式",
        items: [
            {id: "clearFormat", label: "清除内联格式", title: "移除选中文本（或当前行）的加粗/斜体/删除线/高亮/行内代码与内联 HTML 样式"},
        ],
    },
];

export const TEXT_TOOL_DEFS: EditorTextToolDef[] = TEXT_TOOL_GROUPS.flatMap(group => group.items);

export function isTextToolDialog(id: EditorTextToolId): boolean {
    return TEXT_TOOL_DEFS.some(item => item.id === id && item.dialog);
}

function clamp(n: number, min: number, max: number): number {
    if (n < min) return min;
    if (n > max) return max;
    return n;
}

/** 仅替换文档差异片段，保留 CM6 撤销栈与滚动位置。 */
function dispatchTextToolResult(view: EditorView, oldText: string, result: EditorTextToolResult): void {
    if (!result.changed) return;
    let start = 0;
    const max = Math.min(oldText.length, result.text.length);
    while (start < max && oldText.charCodeAt(start) === result.text.charCodeAt(start)) start++;
    let oldEnd = oldText.length;
    let newEnd = result.text.length;
    while (oldEnd > start && newEnd > start && oldText.charCodeAt(oldEnd - 1) === result.text.charCodeAt(newEnd - 1)) {
        oldEnd--;
        newEnd--;
    }
    view.dispatch({
        changes: {from: start, to: oldEnd, insert: result.text.slice(start, newEnd)},
        selection: {anchor: clamp(result.selectionStart, 0, result.text.length), head: clamp(result.selectionEnd, 0, result.text.length)},
        userEvent: "input",
    });
    view.focus();
}

export function runTextToolOnView(
    view: EditorView,
    tool: EditorTextToolId,
    options: EditorTextToolOptions = {},
): boolean {
    const sel = view.state.selection.main;
    const oldText = view.state.doc.toString();
    const result = applyTextToolToText(oldText, sel.from, sel.to, tool, options);
    if (result.copyText !== undefined) {
        void navigator.clipboard.writeText(result.copyText)
            .then(() => showMessage(result.notice || "已复制纯文本", 2600, "info"))
            .catch((e) => showMessage(`复制失败：${(e as Error)?.message || e}`, 3600, "error"));
        view.focus();
        return true;
    }
    dispatchTextToolResult(view, oldText, result);
    if (result.notice) showMessage(result.notice, result.changed ? 2600 : 3400, "info");
    if (!result.changed) view.focus();
    return true;
}

interface TextToolField {
    key: string;
    label: string;
    value: string;
    placeholder?: string;
    type?: "text" | "number";
}

function promptTextToolFields(
    title: string,
    description: string,
    fields: TextToolField[],
    submitLabel: string,
): Promise<Record<string, string> | null> {
    return new Promise((resolve) => {
        const fieldHtml = fields.map((field, index) => `
            <label class="syfe-text-tool-field" style="display:block;margin:8px 0 2px;">
                <span class="syfe-text-tool-field__label" style="display:block;margin-bottom:4px;">${field.label}</span>
                <input class="b3-text-field fn__block" data-field-index="${index}" type="${field.type || "text"}"
                    value="${field.value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"
                    placeholder="${(field.placeholder || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}">
            </label>`).join("");
        const dialog = new Dialog({
            title,
            content: `<div class="b3-dialog__content syfe-text-tool-dialog">
                <div class="syfe-orphan__hint">${description}</div>
                ${fieldHtml}
                <div class="syfe-orphan__actions" style="margin-top:12px;display:flex;gap:8px;justify-content:flex-end;">
                    <button class="b3-button b3-button--cancel" data-action="cancel" type="button">取消</button>
                    <button class="b3-button b3-button--text" data-action="ok" type="button">${submitLabel}</button>
                </div>
            </div>`,
            width: "460px",
            height: `${210 + fields.length * 58}px`,
        });
        const inputs = Array.from(dialog.element.querySelectorAll<HTMLInputElement>("[data-field-index]"));
        let settled = false;
        const finish = (value: Record<string, string> | null) => {
            if (settled) return;
            settled = true;
            try { dialog.destroy(); } catch { /* 已关闭 */ }
            resolve(value);
        };
        (dialog.element.querySelector('[data-action="ok"]') as HTMLButtonElement).addEventListener("click", () => {
            const out: Record<string, string> = {};
            fields.forEach((field, index) => {
                out[field.key] = inputs[index]?.value ?? "";
            });
            finish(out);
        });
        (dialog.element.querySelector('[data-action="cancel"]') as HTMLButtonElement).addEventListener("click", () => finish(null));
        setTimeout(() => inputs[0]?.focus(), 0);
    });
}

export async function openTextToolDialog(view: EditorView, id: EditorTextToolId): Promise<void> {
    const hasSelection = !view.state.selection.main.empty;
    if (id === "extractBetween") {
        const values = await promptTextToolFields(
            "提取两段文本之间",
            hasSelection
                ? "在选中文本中提取起始字符串与结束字符串之间的内容；提取结果会替换当前选区。"
                : "当前没有选区，将在整篇文档中提取；提取结果会替换整篇文档，请先确认或备份。",
            [
                {key: "start", label: "起始字符串", value: "[", placeholder: "例如 [ 或 {{"},
                {key: "end", label: "结束字符串", value: "]", placeholder: "例如 ] 或 }}"},
            ],
            "开始提取",
        );
        if (!values) {
            view.focus();
            return;
        }
        runTextToolOnView(view, "extractBetween", {start: values.start, end: values.end});
        return;
    }
    if (id === "mergeLines") {
        const values = await promptTextToolFields(
            "合并行",
            "请先选中要合并的多行文本。分隔符留空时：中文直接连接、英文加空格，并保留空行作为段落分隔。",
            [
                {key: "separator", label: "分隔符（留空 = 智能合并）", value: "", placeholder: "例如 空格、逗号或空字符串"},
            ],
            "合并行",
        );
        if (!values) {
            view.focus();
            return;
        }
        const sep = values.separator;
        runTextToolOnView(view, "mergeLines", {
            separator: sep,
            preserveParagraphs: sep === "",
            trimLines: true,
        });
        return;
    }
    if (id === "numberLines") {
        const values = await promptTextToolFields(
            "按序号重新编号",
            "请先选中要编号的多行文本；空行会保留且不参与编号。",
            [
                {key: "start", label: "起始序号", value: "1", type: "number"},
                {key: "step", label: "步长", value: "1", type: "number"},
                {key: "separator", label: "序号后分隔符", value: ". ", placeholder: ". / ) / 、"},
            ],
            "开始编号",
        );
        if (!values) {
            view.focus();
            return;
        }
        const start = Number(values.start);
        const step = Number(values.step);
        runTextToolOnView(view, "numberLines", {
            numberStart: Number.isFinite(start) ? start : 1,
            numberStep: Number.isFinite(step) && step !== 0 ? step : 1,
            numberSeparator: values.separator || ". ",
        });
        return;
    }
    runTextToolOnView(view, id);
}