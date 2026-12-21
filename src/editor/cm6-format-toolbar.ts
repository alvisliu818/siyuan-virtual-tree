// CM6 顶部格式工具条(Obsidian editing-toolbar 的最小版)
//
// 只在 CM6 实时预览的编辑面显示;阅读态/只读态不挂。按钮走 CM6 原生命令,
// 不直接操作 DOM,选区/撤销栈与快捷键行为一致。工具条本身不抢焦点:
// mousedown 先 preventDefault,点击后命令执行完再把焦点还给编辑器。
import {Dialog, showMessage} from "siyuan";
import {showPanel, Decoration, EditorView, WidgetType, keymap, type Command} from "@codemirror/view";
import {Prec, StateEffect, StateField, type Extension} from "@codemirror/state";
import {undo, redo} from "@codemirror/commands";
import {makeToggleInlineCommand, insertLinkCommand} from "./cm6-inline";
import {openMarkdownOutlineDialog} from "../components/markdown-outline-dialog";
import {openEditingToolbarConfigDialog} from "../components/editing-toolbar-dialog";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {chatCompletion} from "../api/ai";
import {
    DEFAULT_TOOLBAR_FRONTMATTER_PROPERTIES,
    applyToolbarCommandToText,
    clearInlineFormatting,
    cloneEditingToolbarConfig,
    createDefaultToolbarFrontmatterPromptSettings,
    expandToolbarPromptTemplate,
    getEditingToolbarConfig,
    loadEditingToolbarConfig,
    rememberToolbarPromptHistory,
    renderToolbarFrontmatterPrompt,
    saveEditingToolbarConfig,
    type EditingToolbarConfig,
    type ToolbarCustomCommand,
    type ToolbarPromptTemplate,
} from "../utils/editing-toolbar-config";
import {
    isTextToolDialog,
    openTextToolDialog,
    runTextToolOnView,
    TEXT_TOOL_GROUPS,
} from "./cm6-text-tools";
import {uploadAsset, writeFile} from "../api/file";
import {basename, dirname, joinPath} from "../utils/path";
import {openCanvasTab} from "../tabs/canvas-tab";
import {findActiveEditorPath} from "../version-control/version-actions";

type ExtraAiKind = "fix" | "simplify" | "professional" | "casual"
    | "translate_en" | "translate_zh" | "translate_ja" | "translate_de" | "translate_fr" | "translate_es"
    | "explain" | "summarize"
    | "to_list" | "to_table" | "to_frontmatter" | "to_canvas";
type AiActionKind = "continue" | "polish" | "concise" | "expand" | "custom" | ExtraAiKind;

interface FormatAction {
    label: string;
    title: string;
    run: Command;
    className?: string;
    /** 打开对话框等场景不要立刻把焦点抢回编辑器 */
    keepFocus?: boolean;
    /** 颜色/背景色弹出调色板而非直接执行 */
    palette?: "color" | "background";
    /** 按钮前插入分组分隔线 */
    dividerBefore?: boolean;
    /** AI 改写/续写类型(不传为普通同步命令) */
    ai?: AiActionKind;
}

/** 对选中的每一行加/去前缀;已经在用该前缀的行再次点击会去掉。 */
function toggleLinePrefix(prefix: string): Command {
    const isList = prefix === "- " || prefix === "1. ";
    return (view: EditorView) => {
        const {state} = view;
        const changes: Array<{from: number; to: number; insert: string}> = [];
        const seen = new Set<number>();
        for (const range of state.selection.ranges) {
            const first = state.doc.lineAt(range.from).number;
            const last = state.doc.lineAt(range.to).number;
            for (let n = first; n <= last; n++) {
                if (seen.has(n)) continue;
                seen.add(n);
                const line = state.doc.line(n);
                if (line.text.startsWith(prefix)) {
                    changes.push({from: line.from, to: line.from + prefix.length, insert: ""});
                    continue;
                }
                if (!line.text.trim()) continue;

                // 列表/任务行换列表类型:复用原缩进,只替换标记,不再叠一层 "- 1. "
                if (isList) {
                    const list = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+/.exec(line.text);
                    if (list) {
                        changes.push({
                            from: line.from + list[1].length,
                            to: line.from + list[0].length,
                            insert: prefix,
                        });
                        continue;
                    }
                }

                // 标题转列表/引用:先去掉 ATX 标记,否则会得到 "- ## 标题"
                const heading = /^(\s*)#{1,6}\s+/.exec(line.text);
                if (heading) {
                    changes.push({
                        from: line.from + heading[1].length,
                        to: line.from + heading[0].length,
                        insert: prefix,
                    });
                } else {
                    changes.push({from: line.from, to: line.from, insert: prefix});
                }
            }
        }
        if (!changes.length) return false;
        view.dispatch({changes, userEvent: "input"});
        view.focus();
        return true;
    };
}

/** 设置选中行标题级别;level=0 移除标题标记。 */
function setHeadingLevel(level: number): Command {
    return (view: EditorView) => {
        const {state} = view;
        const changes: Array<{from: number; to: number; insert: string}> = [];
        const seen = new Set<number>();
        for (const range of state.selection.ranges) {
            const first = state.doc.lineAt(range.from).number;
            const last = state.doc.lineAt(range.to).number;
            for (let n = first; n <= last; n++) {
                if (seen.has(n)) continue;
                seen.add(n);
                const line = state.doc.line(n);
                const m = /^(\s*)(#{1,6})(\s?)/.exec(line.text);
                if (m) {
                    const from = line.from + m[1].length;
                    const to = line.from + m[0].length;
                    changes.push({from, to, insert: level > 0 ? "#".repeat(level) + " " : ""});
                } else if (level > 0 && line.text.trim()) {
                    changes.push({from: line.from, to: line.from, insert: "#".repeat(level) + " "});
                }
            }
        }
        if (!changes.length) return false;
        view.dispatch({changes, userEvent: "input"});
        view.focus();
        return true;
    };
}

/** 切换任务列表标记；已经是任务行时退回普通列表项。 */
function toggleTaskList(): Command {
    return (view: EditorView) => {
        const {state} = view;
        const changes: Array<{from: number; to: number; insert: string}> = [];
        const seen = new Set<number>();
        for (const range of state.selection.ranges) {
            const first = state.doc.lineAt(range.from).number;
            const last = state.doc.lineAt(range.to).number;
            for (let n = first; n <= last; n++) {
                if (seen.has(n)) continue;
                seen.add(n);
                const line = state.doc.line(n);
                if (!line.text.trim()) continue;
                const task = /^(\s*)[-*+]\s+\[[ xX]\]\s+/.exec(line.text);
                if (task) {
                    changes.push({
                        from: line.from + task[1]!.length,
                        to: line.from + task[0].length,
                        insert: "- ",
                    });
                    continue;
                }
                const list = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+/.exec(line.text);
                if (list) {
                    changes.push({
                        from: line.from + list[1]!.length,
                        to: line.from + list[0].length,
                        insert: "- [ ] ",
                    });
                    continue;
                }
                changes.push({from: line.from, to: line.from, insert: "- [ ] "});
            }
        }
        if (!changes.length) return false;
        view.dispatch({changes, userEvent: "input"});
        view.focus();
        return true;
    };
}

/** 在光标处插入一段 Markdown(表格/分隔线),并尽量把光标放到可继续输入的位置。 */
function insertBlock(text: string, cursorOffset = text.length): Command {
    return (view: EditorView) => {
        const pos = view.state.selection.main.head;
        view.dispatch({
            changes: {from: pos, insert: text},
            selection: {anchor: Math.min(pos + cursorOffset, pos + text.length)},
            userEvent: "input",
        });
        view.focus();
        return true;
    };
}

/** 用 open/close 包裹选区；空选区插入一对并选中占位内容，已有包裹则去掉。 */
function wrapSelection(open: string, close: string, placeholder = ""): Command {
    return (view: EditorView) => {
        const {state} = view;
        const changes: Array<{from: number; to: number; insert: string}> = [];
        let nextRange: {from: number; to: number} | null = null;
        let delta = 0;
        for (const range of state.selection.ranges) {
            const before = state.sliceDoc(Math.max(0, range.from - open.length), range.from);
            const after = state.sliceDoc(range.to, Math.min(state.doc.length, range.to + close.length));
            const text = state.sliceDoc(range.from, range.to);
            if (!range.empty && before === open && after === close) {
                changes.push({from: range.from - open.length, to: range.to + close.length, insert: text});
                if (range === state.selection.main) nextRange = {from: range.from - open.length + delta, to: range.to - open.length + delta};
                delta -= open.length + close.length;
                continue;
            }
            const body = text || placeholder;
            const insert = open + body + close;
            changes.push({from: range.from, to: range.to, insert});
            if (range === state.selection.main) {
                nextRange = {from: range.from + delta + open.length, to: range.from + delta + open.length + body.length};
            }
            delta += insert.length - text.length;
        }
        if (!changes.length) return false;
        view.dispatch({
            changes,
            selection: nextRange ? {anchor: nextRange.from, head: nextRange.to} : undefined,
            userEvent: "input",
        });
        view.focus();
        return true;
    };
}

/** 上下移动当前行（或选中的整行块）。 */
function swapSelectedLines(direction: -1 | 1): Command {
    return (view: EditorView) => {
        const {state} = view;
        const range = state.selection.main;
        const first = state.doc.lineAt(range.from);
        const last = state.doc.lineAt(range.to);
        if (direction < 0) {
            if (first.number <= 1) return false;
            const prev = state.doc.line(first.number - 1);
            const block = state.sliceDoc(first.from, last.to);
            const delta = -(prev.length + 1);
            view.dispatch({
                changes: {from: prev.from, to: last.to, insert: `${block}\n${prev.text}`},
                selection: {anchor: Math.max(prev.from, range.anchor + delta), head: Math.max(prev.from, range.head + delta)},
                userEvent: "input.move",
            });
        } else {
            if (last.number >= state.doc.lines) return false;
            const next = state.doc.line(last.number + 1);
            const block = state.sliceDoc(first.from, last.to);
            const delta = next.length + 1;
            view.dispatch({
                changes: {from: first.from, to: next.to, insert: `${next.text}\n${block}`},
                selection: {anchor: range.anchor + delta, head: range.head + delta},
                userEvent: "input.move",
            });
        }
        view.focus();
        return true;
    };
}

/** 复制/剪切选区（空选区取当前行），粘贴走异步剪贴板。 */
function clipboardAction(kind: "copy" | "cut" | "paste"): Command {
    return (view: EditorView) => {
        const {state} = view;
        const range = state.selection.main;
        if (kind === "paste") {
            const read = navigator.clipboard?.readText?.();
            if (!read) return false;
            void read.then((text) => {
                if (!text) return;
                view.dispatch({
                    changes: {from: range.from, to: range.to, insert: text},
                    selection: {anchor: range.from + text.length},
                    userEvent: "input.paste",
                });
                view.focus();
            }).catch(() => {});
            return true;
        }
        const text = range.empty ? state.doc.lineAt(range.from).text : state.sliceDoc(range.from, range.to);
        if (!text) return false;
        const write = navigator.clipboard?.writeText?.(text);
        if (write) void write.catch(() => {});
        if (kind === "cut") {
            const from = range.empty ? state.doc.lineAt(range.from).from : range.from;
            const to = range.empty ? state.doc.lineAt(range.from).to : range.to;
            view.dispatch({changes: {from, to, insert: ""}, userEvent: "delete.cut"});
        }
        view.focus();
        return true;
    };
}

/** 把选区转为 Obsidian 标签；选中文字中的空白替换为连字符。 */
function insertTagCommand(): Command {
    return (view: EditorView) => {
        const range = view.state.selection.main;
        const raw = view.state.sliceDoc(range.from, range.to).trim();
        if (raw) {
            const tag = raw.replace(/^#+|#+$/g, "").replace(/\s+/g, "-");
            view.dispatch({
                changes: {from: range.from, to: range.to, insert: `#${tag}`},
                selection: {anchor: range.from + 1 + tag.length},
                userEvent: "input",
            });
        } else {
            const tag = "标签";
            view.dispatch({
                changes: {from: range.from, insert: `#${tag}`},
                selection: {anchor: range.from + 1, head: range.from + 1 + tag.length},
                userEvent: "input",
            });
        }
        view.focus();
        return true;
    };
}

/** 切换任务清单勾选状态（[ ] ↔ [x]）；普通列表/文字会转成未勾选任务。 */
function toggleChecklistStatus(): Command {
    return (view: EditorView) => {
        const {state} = view;
        const changes: Array<{from: number; to: number; insert: string}> = [];
        const seen = new Set<number>();
        for (const range of state.selection.ranges) {
            const first = state.doc.lineAt(range.from).number;
            const last = state.doc.lineAt(range.to).number;
            for (let n = first; n <= last; n++) {
                if (seen.has(n)) continue;
                seen.add(n);
                const line = state.doc.line(n);
                const task = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+\[)([ xX])(\].*)$/.exec(line.text);
                if (task) {
                    const next = task[2] === " " ? "x" : " ";
                    changes.push({from: line.from + task[1].length, to: line.from + task[1].length + 1, insert: next});
                    continue;
                }
                const list = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+/.exec(line.text);
                if (list) {
                    const bulletEnd = list[0].length;
                    changes.push({from: line.from + bulletEnd, to: line.from + bulletEnd, insert: "[ ] "});
                    continue;
                }
                if (line.text.trim()) {
                    changes.push({from: line.from, to: line.from, insert: "- [ ] "});
                }
            }
        }
        if (!changes.length) return false;
        view.dispatch({changes, userEvent: "input"});
        view.focus();
        return true;
    };
}

/** 用 <sup>/<sub> 包裹选区；再次点击同一选区会去掉包裹（复用 wrapSelection 的成对切换）。 */
function toggleSupSub(tag: "sup" | "sub"): Command {
    return wrapSelection(`<${tag}>`, `</${tag}>`, tag === "sup" ? "上标" : "下标");
}

/** 把 Markdown 附件链接组装为独立函数，便于测试与复用。 */
export function buildAttachmentMarkdown(fileName: string, assetPath: string): string {
    const safeName = String(fileName || "附件").replace(/[\[\]|]/g, "\\$&");
    const cleanPath = String(assetPath || "").trim();
    const isImage = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(safeName);
    return `${isImage ? "!" : ""}[${safeName}](${cleanPath})`;
}

/** 选择本地文件 → 上传为思源资源 → 在光标/选区处插入 Markdown 链接（图片为嵌入语法）。 */
function attachFileCommand(plugin?: any): Command {
    return (view: EditorView) => {
        const input = document.createElement("input");
        input.type = "file";
        input.style.display = "none";
        input.setAttribute("data-role", "syfe-attach-input");
        document.body.appendChild(input);
        input.addEventListener("change", () => {
            const file = input.files && input.files[0];
            input.remove();
            if (!file) return;
            void (async () => {
                try {
                    showMessage(`正在上传附件：${file.name}`, 1800, "info");
                    const runtimePlugin = plugin || (window as any)?.siyuan?.ws?.app?.plugins?.find((p: any) => p?.name === "siyuan-virtual-tree");
                    const notePath = findActiveEditorPath(runtimePlugin) || "";
                    const assetPath = await uploadAsset(file.name, file, undefined, notePath);
                    const markdown = buildAttachmentMarkdown(file.name, assetPath);
                    const sel = view.state.selection.main;
                    view.dispatch({
                        changes: {from: sel.from, to: sel.to, insert: markdown},
                        selection: {anchor: sel.from + markdown.length},
                        userEvent: "input",
                    });
                    view.focus();
                    showMessage(`已插入附件：${file.name}`, 2400, "info");
                } catch (e: any) {
                    showMessage(`附件上传失败：${e?.message || e}`, 5000, "error");
                }
            })();
        });
        input.click();
        return true;
    };
}

const CALLOUT_TYPES: Array<{type: string; label: string}> = [
    {type: "note", label: "Note · 备注"},
    {type: "abstract", label: "Abstract · 摘要"},
    {type: "info", label: "Info · 信息"},
    {type: "todo", label: "Todo · 待办"},
    {type: "tip", label: "Tip · 提示"},
    {type: "success", label: "Success · 成功"},
    {type: "question", label: "Question · 疑问"},
    {type: "warning", label: "Warning · 警告"},
    {type: "failure", label: "Failure · 失败"},
    {type: "danger", label: "Danger · 危险"},
    {type: "bug", label: "Bug · 缺陷"},
    {type: "example", label: "Example · 示例"},
    {type: "quote", label: "Quote · 引用"},
];

/** 插入 Callout 弹窗：选择类型、折叠状态、标题与内容（对齐参考 insertCalloutModal）。 */
export function openInsertCalloutDialog(view: EditorView): void {
    const sel = view.state.selection.main;
    const selectedText = sel.from !== sel.to ? view.state.sliceDoc(sel.from, sel.to) : "";
    const dialog = new Dialog({
        title: "插入 Callout 提示块",
        width: "520px",
        content: `<div class="b3-dialog__content syfe-callout-dialog">
            <div class="syfe-callout-dialog__row">
                <div class="syfe-callout-dialog__field"><label>类型</label>
                    <select class="b3-select" data-field="type">
                        ${CALLOUT_TYPES.map(t => `<option value="${t.type}">${t.label}</option>`).join("")}
                    </select>
                </div>
                <div class="syfe-callout-dialog__field"><label>折叠状态</label>
                    <select class="b3-select" data-field="collapse">
                        <option value="none">不折叠</option>
                        <option value="open">默认展开（[!type]+）</option>
                        <option value="closed">默认折叠（[!type]-）</option>
                    </select>
                </div>
            </div>
            <div class="syfe-callout-dialog__field"><label>标题（可选）</label>
                <input class="b3-text-field" data-field="title" placeholder="留空则不写标题">
            </div>
            <div class="syfe-callout-dialog__field" style="margin-top:8px"><label>内容</label>
                <textarea class="b3-text-field syfe-callout-dialog__content" data-field="content" placeholder="支持多行 Markdown，每行会自动加 &gt; 前缀">${escHtml(selectedText)}</textarea>
            </div>
            <div class="syfe-callout-dialog__hint">有选区时会用提示块替换所选整行；否则在光标处/当前行下方插入。</div>
            <div class="syfe-callout-dialog__actions">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button" data-act="insert">插入</button>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const field = (name: string) => root.querySelector(`[data-field="${name}"]`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    const close = () => dialog.destroy?.();
    root.querySelector('[data-act="cancel"]')?.addEventListener("click", close);
    root.querySelector('[data-act="insert"]')?.addEventListener("click", () => {
        const type = (field("type") as HTMLSelectElement | null)?.value || "note";
        const collapse = (field("collapse") as HTMLSelectElement | null)?.value || "none";
        const title = String((field("title") as HTMLInputElement | null)?.value || "").trim().replace(/\s+/g, " ");
        const content = String((field("content") as HTMLTextAreaElement | null)?.value || "").replace(/\r\n/g, "\n");
        const suffix = collapse === "open" ? "+" : collapse === "closed" ? "-" : "";
        let block = `> [!${type}]${suffix}${title ? ` ${title}` : ""}`;
        if (content.trim()) {
            block += "\n" + content.split("\n").map(line => `> ${line}`).join("\n");
        } else {
            block += "\n> ";
        }
        const range = view.state.selection.main;
        const first = view.state.doc.lineAt(range.from);
        const last = view.state.doc.lineAt(range.to);
        const hasSelection = range.from !== range.to;
        let from = hasSelection ? first.from : range.from;
        let to = hasSelection ? last.to : range.to;
        let insert = block;
        if (!hasSelection && first.text.trim() && range.from > first.from) {
            insert = `\n${insert}`;
        } else if (!hasSelection && first.text.trim() && range.from === first.from) {
            insert = `${insert}\n`;
            to = from = first.to;
        }
        view.dispatch({
            changes: {from, to, insert},
            selection: {anchor: from + insert.length},
            userEvent: "input",
        });
        view.focus();
        dialog.destroy?.();
        showMessage(`已插入 ${type} Callout`, 2200, "info");
    });
}

function escHtml(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function toggleWorkplaceFocus(): Command {
    return (view: EditorView) => {
        document.body.classList.toggle("syfe-workplace-focus");
        const on = document.body.classList.contains("syfe-workplace-focus");
        showMessage(on ? "已进入工作区全屏专注（隐藏侧栏、页签栏、状态栏），再执行一次退出" : "已退出工作区全屏专注", 2400, "info");
        view.focus();
        return true;
    };
}

/** 用带内联样式的 span 包裹选区（文字颜色/背景色）。 */
function applyInlineStyle(prop: "color" | "background-color", value: string): Command {
    return (view: EditorView) => {
        const {state} = view;
        if (!state.selection.ranges.length) return false;
        const changes: Array<{from: number; to: number; insert: string}> = [];
        const singleEmpty = state.selection.ranges.length === 1 && state.selection.main.empty;
        for (const range of state.selection.ranges) {
            const selected = state.sliceDoc(range.from, range.to);
            const text = selected || "文字";
            changes.push({
                from: range.from,
                to: range.to,
                insert: `<span style="${prop}: ${value}">${text}</span>`,
            });
        }
        const selection = singleEmpty
            ? {anchor: state.selection.main.from + `<span style="${prop}: ${value}">`.length, head: state.selection.main.from + `<span style="${prop}: ${value}">`.length + 2}
            : undefined;
        view.dispatch({changes, selection, userEvent: "input"});
        view.focus();
        return true;
    };
}

/** 段落对齐：用 <div align="..."> 包裹选中行；已有包裹时改写或去掉。 */
function setAlignment(align: "left" | "center" | "right" | "justify"): Command {
    const alignRe = /^<div align="(?:left|center|right|justify)">\r?\n?([\s\S]*?)\r?\n?<\/div>$/;
    return (view: EditorView) => {
        const {state} = view;
        const changes: Array<{from: number; to: number; insert: string}> = [];
        const seen = new Set<string>();
        for (const range of state.selection.ranges) {
            const first = state.doc.lineAt(range.from);
            const last = state.doc.lineAt(range.to);
            const key = `${first.from}:${last.to}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const text = state.sliceDoc(first.from, last.to);
            const m = alignRe.exec(text.trim());
            if (m) {
                const inner = m[1];
                if (align === "left") {
                    changes.push({from: first.from, to: last.to, insert: inner});
                } else {
                    changes.push({from: first.from, to: last.to, insert: `<div align="${align}">\n${inner}\n</div>`});
                }
            } else if (align !== "left") {
                if (!text.trim()) continue;
                changes.push({from: first.from, to: last.to, insert: `<div align="${align}">\n${text}\n</div>`});
            }
        }
        if (!changes.length) return false;
        view.dispatch({changes, userEvent: "input"});
        view.focus();
        return true;
    };
}

/** 增加/减少选中行缩进（每次 2 个空格）。 */
function changeIndent(delta: 1 | -1): Command {
    return (view: EditorView) => {
        const {state} = view;
        const changes: Array<{from: number; to: number; insert: string}> = [];
        const seen = new Set<number>();
        for (const range of state.selection.ranges) {
            const first = state.doc.lineAt(range.from).number;
            const last = state.doc.lineAt(range.to).number;
            for (let n = first; n <= last; n++) {
                if (seen.has(n)) continue;
                seen.add(n);
                const line = state.doc.line(n);
                if (!line.text.trim()) continue;
                if (delta > 0) {
                    changes.push({from: line.from, to: line.from, insert: "  "});
                } else {
                    if (line.text.startsWith("\t")) {
                        changes.push({from: line.from, to: line.from + 1, insert: ""});
                    } else if (line.text.startsWith("  ")) {
                        changes.push({from: line.from, to: line.from + 2, insert: ""});
                    } else if (line.text.startsWith(" ")) {
                        changes.push({from: line.from, to: line.from + 1, insert: ""});
                    }
                }
            }
        }
        if (!changes.length) return false;
        view.dispatch({changes, userEvent: "input"});
        view.focus();
        return true;
    };
}

const LINE_PREFIX_RE = /^(\s*)(?:#{1,6}\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d{1,9}[.)]\s+|>\s+)/;
const painterStore = new WeakMap<EditorView, string>();

/** 格式刷：第一次点击复制当前行/段落前缀（标题/列表/任务/引用），第二次点击应用到选中行。 */
function formatPainter(): Command {
    return (view: EditorView) => {
        if (!painterStore.has(view)) {
            const line = view.state.doc.lineAt(view.state.selection.main.head);
            const m = LINE_PREFIX_RE.exec(line.text);
            painterStore.set(view, m ? m[0] : "");
            showMessage(m ? `格式刷已复制：${m[0].trim() || "纯文本"}` : "格式刷已复制：纯文本（再次点击清除目标行格式）", 2500);
            view.focus();
            return true;
        }
        const prefix = painterStore.get(view) || "";
        painterStore.delete(view);
        const {state} = view;
        const changes: Array<{from: number; to: number; insert: string}> = [];
        const seen = new Set<number>();
        for (const range of state.selection.ranges) {
            const first = state.doc.lineAt(range.from).number;
            const last = state.doc.lineAt(range.to).number;
            for (let n = first; n <= last; n++) {
                if (seen.has(n)) continue;
                seen.add(n);
                const line = state.doc.line(n);
                if (!line.text.trim()) continue;
                const m = /^(\s*)(#{1,6}\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d{1,9}[.)]\s+|>\s+)/.exec(line.text);
                if (m) {
                    changes.push({from: line.from + m[1].length, to: line.from + m[0].length, insert: prefix.replace(/^\s+/, "")});
                } else if (prefix) {
                    changes.push({from: line.from, to: line.from, insert: prefix});
                }
            }
        }
        if (changes.length) view.dispatch({changes, userEvent: "input"});
        view.focus();
        return true;
    };
}

function toggleFocusMode(): Command {
    return (view: EditorView) => {
        document.body.classList.toggle("syfe-editor-focus");
        const on = document.body.classList.contains("syfe-editor-focus");
        showMessage(on ? "已进入专注全屏模式，再点一次退出" : "已退出专注全屏模式", 2000);
        view.focus();
        return true;
    };
}

// ===== Editing Toolbar:AI 续写 / 改写(按功能并入工具条,调用模型管理里的对话模型) =====
const aiBusyViews = new WeakSet<EditorView>();

const AI_EXTRA_PRESETS: Record<ExtraAiKind, {label: string; toast: string; system: string}> = {
    fix: {
        label: "修正语法",
        toast: "AI 修正语法中…",
        system: "你是中文写作编辑。请修正用户提供的 Markdown 文本中的拼写、语法、标点与错别字，保留原意、Markdown 结构、链接与代码。只输出修正后的正文，不要解释。",
    },
    simplify: {
        label: "简化表达",
        toast: "AI 简化表达中…",
        system: "你是中文写作编辑。请用更简单直白的语言改写用户提供的 Markdown 文本，保留关键信息、Markdown 结构、链接与代码。只输出改写后的正文，不要解释。",
    },
    professional: {
        label: "专业语气",
        toast: "AI 改为专业语气中…",
        system: "你是中文写作编辑。请把用户提供的 Markdown 文本改写为专业、正式、条理清晰的表达，保留原意、Markdown 结构、链接与代码。只输出改写后的正文，不要解释。",
    },
    casual: {
        label: "轻松语气",
        toast: "AI 改为轻松语气中…",
        system: "你是中文写作编辑。请把用户提供的 Markdown 文本改写为自然、口语化、轻松的表达，保留原意、Markdown 结构、链接与代码。只输出改写后的正文，不要解释。",
    },
    translate_en: {
        label: "译为英文",
        toast: "AI 翻译成英文中…",
        system: "Translate the user's Markdown text into English. Preserve Markdown structure, links, and code. Output only the translation, without any explanation.",
    },
    translate_zh: {
        label: "译为中文",
        toast: "AI 翻译成中文中…",
        system: "将用户提供的 Markdown 文本翻译成简体中文，保留 Markdown 结构、链接与代码。只输出译文，不要解释。",
    },
    translate_ja: {
        label: "译为日文",
        toast: "AI 翻译成日文中…",
        system: "Translate the user's Markdown text into Japanese. Preserve Markdown structure, links, and code. Output only the translation, without any explanation.",
    },
    translate_de: {
        label: "译为德文",
        toast: "AI 翻译成德文中…",
        system: "Translate the user's Markdown text into German. Preserve Markdown structure, links, and code. Output only the translation, without any explanation.",
    },
    translate_fr: {
        label: "译为法文",
        toast: "AI 翻译成法文中…",
        system: "Translate the user's Markdown text into French. Preserve Markdown structure, links, and code. Output only the translation, without any explanation.",
    },
    translate_es: {
        label: "译为西班牙文",
        toast: "AI 翻译成西班牙文中…",
        system: "Translate the user's Markdown text into Spanish. Preserve Markdown structure, links, and code. Output only the translation, without any explanation.",
    },
    explain: {
        label: "解释文本",
        toast: "AI 解释文本中…",
        system: "你是学习助手。请用清晰、结构化的方式解释用户提供的 Markdown 文本的含义与要点，保留必要的 Markdown 结构。只输出解释内容，不要重复原文。",
    },
    summarize: {
        label: "总结要点",
        toast: "AI 总结要点中…",
        system: "你是写作助手。请总结用户提供的 Markdown 文本，保留关键信息与 Markdown 结构。只输出摘要正文，不要解释。",
    },
    to_list: {
        label: "转为列表",
        toast: "AI 转换为列表…",
        system: "你是 Markdown 整理助手。把用户提供的文本转换为清晰、结构化的 Markdown 列表（有层级时使用嵌套有序/无序列表）。保留链接、强调、标签、任务框等重要 Markdown。只输出列表正文，不要解释，不要输出代码围栏。",
    },
    to_table: {
        label: "转为表格",
        toast: "AI 转换为表格…",
        system: "你是 Markdown 整理助手。把用户提供的文本转换为规范、可直接使用的 Markdown 表格，选择简洁有意义的列标题，保留关键实体、链接、标签与内联格式。只输出表格正文，不要解释，不要输出代码围栏。",
    },
    to_frontmatter: {
        label: "生成 Frontmatter",
        toast: "AI 生成 Frontmatter…",
        system: "你是知识管理助手。根据笔记内容生成简洁实用的 YAML frontmatter，用 --- 包裹。优先使用 tags、aliases、status、type、project、area、source、created、updated、date、author、owner、rating、priority、due、cssclasses 等实用字段；复用已有 frontmatter 字段；只输出 frontmatter，不要解释。",
    },
    to_canvas: {
        label: "转为 Canvas 画布",
        toast: "AI 生成 Canvas 画布…",
        system: "你是知识可视化助手。将用户提供的文本整理为一份可用的 Obsidian JSON Canvas 1.0 文档。只输出合法 JSON 对象，不要解释，不要输出代码围栏。顶层必须包含 nodes 和 edges 数组；每个节点必须有唯一 16 位小写十六进制 id、type（text/file/link/group）、x、y、width、height；文本节点包含 Markdown 文本；边引用已存在的 fromNode/toNode。布局用整齐的从左到右或中心向外网格，避免重叠，内容充足时生成 5-12 个有意义的节点。",
    },
};

const AI_MORE_ITEMS: Array<{kind: ExtraAiKind; label: string; title: string}> = [
    {kind: "fix", label: "修正语法", title: "修正拼写、语法与标点"},
    {kind: "simplify", label: "简化表达", title: "用更简单直白的语言改写"},
    {kind: "professional", label: "专业语气", title: "改写为专业正式的表达"},
    {kind: "casual", label: "轻松语气", title: "改写为自然口语化的表达"},
    {kind: "translate_en", label: "译为英文", title: "翻译成英文"},
    {kind: "translate_zh", label: "译为中文", title: "翻译成简体中文"},
    {kind: "translate_ja", label: "译为日文", title: "翻译成日文"},
    {kind: "translate_de", label: "译为德文", title: "翻译成德文"},
    {kind: "translate_fr", label: "译为法文", title: "翻译成法文"},
    {kind: "translate_es", label: "译为西班牙文", title: "翻译成西班牙文"},
    {kind: "explain", label: "解释文本", title: "用结构化要点解释文本"},
    {kind: "summarize", label: "总结要点", title: "提炼摘要与关键要点"},
    {kind: "to_list", label: "转为列表", title: "把选区或段落整理为层级 Markdown 列表"},
    {kind: "to_table", label: "转为表格", title: "把选区或段落整理为 Markdown 表格"},
    {kind: "to_frontmatter", label: "生成 Frontmatter", title: "根据当前笔记内容生成/更新 YAML frontmatter"},
    {kind: "to_canvas", label: "转为 Canvas 画布", title: "把选区或段落整理为 JSON Canvas 并在同目录打开"},
];

function cleanAiOutput(raw: string): string {
    let out = String(raw || "").trim();
    const fence = /^```(?:markdown|md|yaml|yml|json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(out);
    if (fence) out = fence[1].trim();
    out = out.replace(/^(?:改写后(?:的文本|内容)?|润色后(?:的文本|内容)?|续写(?:内容)?)\s*[:：]\s*/i, "");
    return out.trim();
}

function normalizeFrontmatterOutput(raw: string): string {
    let out = cleanAiOutput(raw);
    out = out.replace(/^```(?:ya?ml)?\s*\n/i, "").replace(/\n```\s*$/i, "").trim();
    if (out.startsWith("---")) {
        const end = out.indexOf("\n---", 3);
        if (end >= 0) return out.slice(0, end + 4).trimEnd();
    }
    const body = out.replace(/^---\s*\n?/, "").replace(/\n---\s*$/, "").trim();
    return `---\n${body}\n---`;
}

function parseAiCanvasOutput(raw: string): string {
    let out = cleanAiOutput(raw);
    out = out.replace(/^```(?:json)?\s*\n/i, "").replace(/\n```\s*$/i, "").trim();
    const start = out.indexOf("{");
    const end = out.lastIndexOf("}");
    if (start >= 0 && end > start) out = out.slice(start, end + 1);
    let parsed: any;
    try {
        parsed = JSON.parse(out);
    } catch (e: any) {
        throw new Error(`AI 返回的画布 JSON 无法解析：${e?.message || e}`);
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.nodes)) {
        throw new Error("AI 返回的画布 JSON 缺少 nodes 数组");
    }
    const nodes = parsed.nodes.filter((n: any) => n && typeof n === "object").map((n: any, index: number) => ({
        ...n,
        id: String(n.id || `node${index + 1}`).slice(0, 32),
        type: ["text", "file", "link", "group"].includes(n.type) ? n.type : "text",
        x: Number.isFinite(Number(n.x)) ? Number(n.x) : index * 320,
        y: Number.isFinite(Number(n.y)) ? Number(n.y) : 0,
        width: Number.isFinite(Number(n.width)) ? Number(n.width) : 320,
        height: Number.isFinite(Number(n.height)) ? Number(n.height) : 180,
    }));
    if (!nodes.length) throw new Error("AI 返回的画布没有有效节点");
    const nodeIds = new Set(nodes.map((n: any) => n.id));
    const edges = (Array.isArray(parsed.edges) ? parsed.edges : []).filter((e: any) => (
        e && typeof e === "object" && nodeIds.has(String(e.fromNode)) && nodeIds.has(String(e.toNode))
    )).map((e: any, index: number) => ({
        ...e,
        id: String(e.id || `edge${index + 1}`).slice(0, 32),
        fromNode: String(e.fromNode),
        toNode: String(e.toNode),
    }));
    return JSON.stringify({...parsed, nodes, edges}, null, 2);
}

async function saveAiCanvas(plugin: any, raw: string): Promise<void> {
    const json = parseAiCanvasOutput(raw);
    const activePath = findActiveEditorPath(plugin) || "";
    const root = String(plugin?.getFileTreeRoot?.() || plugin?.config?.fileTreeRoot || "").trim();
    if (!activePath && !root) {
        throw new Error("请先把当前笔记放在插件文件树根目录内，或先打开一篇笔记，再生成画布");
    }
    const baseDir = activePath ? dirname(activePath) : root;
    const stem = activePath ? basename(activePath).replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|]/g, "_") : "AI画布";
    const fullPath = joinPath(baseDir, `${stem || "AI画布"}-AI画布-${Date.now().toString(36)}.canvas`);
    await writeFile(fullPath, json);
    try {
        window.dispatchEvent(new CustomEvent("syfe:files-changed"));
    } catch { /* ignore */ }
    openCanvasTab(plugin, fullPath, {forceNewTab: true});
    showMessage(`已生成 Canvas 画布：${basename(fullPath)}`, 3000, "info");
}

async function generateAiText(plugin: any, system: string, user: string): Promise<string> {
    if (!plugin) throw new Error("未找到插件实例，无法读取模型配置");
    const state = await loadModelHub(plugin);
    const model = chatModel(state);
    if (!model) throw new Error("未配置可用的对话模型，请先在模型管理中配置");
    const cfg = toAiConfig(model);
    return cleanAiOutput(await chatCompletionText(cfg, system, user));
}

async function chatCompletionText(cfg: any, system: string, user: string): Promise<string> {
    return chatCompletion(cfg, [
        {role: "system", content: system},
        {role: "user", content: user},
    ], {temperature: 0.4});
}

/** 取改写范围:有选区用选区,否则扩展为光标所在段落(前后空行之间)。 */
function rewriteRangeOf(view: EditorView): {from: number; to: number; text: string} {
    const sel = view.state.selection.main;
    if (!sel.empty) {
        return {from: sel.from, to: sel.to, text: view.state.doc.sliceString(sel.from, sel.to)};
    }
    const doc = view.state.doc;
    const head = sel.head;
    let line = doc.lineAt(head);
    let first = line;
    while (first.number > 1) {
        const prev = doc.line(first.number - 1);
        if (!prev.text.trim()) break;
        first = prev;
    }
    let last = line;
    while (last.number < doc.lines) {
        const next = doc.line(last.number + 1);
        if (!next.text.trim()) break;
        last = next;
    }
    return {from: first.from, to: last.to, text: doc.sliceString(first.from, last.to)};
}

function replaceRange(view: EditorView, from: number, to: number, insert: string): void {
    if (!insert) return;
    view.dispatch({
        changes: {from, to, insert},
        selection: {anchor: from + insert.length},
        userEvent: "input",
    });
    view.focus();
}

function toolbarPromptTemplateContext(view: EditorView, plugin: any, selectionText?: string): {
    selection: string;
    fileContent: string;
    filePath: string;
    fileName: string;
    vaultName: string;
    date: string;
    time: string;
    datetime: string;
} {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const path = findActiveEditorPath(plugin) || "";
    const workspaceDir = String((window as any)?.siyuan?.config?.system?.workspaceDir || "");
    const vaultName = workspaceDir.split(/[\\/]/).filter(Boolean).pop() || "思源笔记";
    return {
        selection: selectionText ?? rewriteRangeOf(view).text,
        fileContent: view.state.doc.toString().slice(0, 20000),
        filePath: path,
        fileName: basename(path || "未命名"),
        vaultName,
        date,
        time,
        datetime: `${date} ${time}`,
    };
}

interface CustomRewritePromptResult {
    instruction: string;
    historyEntry?: string;
}

function promptCustomRewrite(plugin: any, view: EditorView): Promise<CustomRewritePromptResult | null> {
    return new Promise((resolve) => {
        const cfg = getEditingToolbarConfig(plugin);
        const templates = Array.isArray(cfg.customPromptTemplates) ? cfg.customPromptTemplates : [];
        const history = Array.isArray(cfg.customPromptHistory) ? cfg.customPromptHistory : [];
        const context = toolbarPromptTemplateContext(view, plugin);
        const templateHtml = templates.length
            ? `<div class="syfe-ai-rewrite-templates">
                <div class="syfe-orphan__hint" style="margin-bottom:6px;">提示词模板（点击填入，可继续编辑）：</div>
                <div class="syfe-ai-rewrite-template-list">
                    ${templates.map((tpl, idx) => `<button class="b3-button b3-button--outline syfe-ai-rewrite-tpl" type="button" data-tpl="${idx}" title="${escHtml(tpl.prompt.slice(0, 300))}">${escHtml(tpl.name)}</button>`).join("")}
                </div>
            </div>`
            : "";
        const historyHtml = history.length
            ? `<select class="b3-select syfe-ai-rewrite-history" id="syfe-ai-rewrite-history" aria-label="最近使用的改写指令">
                <option value="">历史记录（最近 ${history.length} 条）</option>
                ${history.map((entry, idx) => `<option value="${idx}">${escHtml(entry.length > 80 ? `${entry.slice(0, 80)}…` : entry)}</option>`).join("")}
            </select>`
            : "";
        const dialog = new Dialog({
            title: "AI 自定义改写",
            content: `<div class="b3-dialog__content syfe-ai-rewrite-dialog">
                <div class="syfe-orphan__hint">描述你想要的改写方式（例如：改成正式公文风格 / 转为要点清单 / 翻译成英文）。将作用于当前选区，未选中时作用于光标所在段落。<br>可用变量：<code>{{selection}}</code> <code>{{file:content}}</code> <code>{{file:path}}</code> <code>{{file:name}}</code> <code>{{date}}</code> <code>{{time}}</code> <code>{{vault:name}}</code></div>
                ${templateHtml}
                ${historyHtml ? `<div class="syfe-ai-rewrite-history-row">${historyHtml}</div>` : ""}
                <textarea class="b3-text-field fn__block" id="syfe-ai-rewrite-instruction" rows="6" placeholder="请把这段文字改写得更正式、条理更清晰"></textarea>
                <div class="syfe-orphan__actions" style="margin-top:10px;display:flex;gap:8px;justify-content:flex-end;">
                    <button class="b3-button b3-button--cancel" id="syfe-ai-rewrite-cancel" type="button">取消</button>
                    <button class="b3-button b3-button--text" id="syfe-ai-rewrite-ok" type="button">开始改写</button>
                </div>
            </div>`,
            width: "560px",
            height: templates.length || history.length ? "440px" : "330px",
        });
        const input = dialog.element.querySelector("#syfe-ai-rewrite-instruction") as HTMLTextAreaElement;
        input.addEventListener("input", () => {
            delete input.dataset.fromTemplate;
        });
        dialog.element.querySelectorAll<HTMLButtonElement>(".syfe-ai-rewrite-tpl").forEach(btn => {
            btn.addEventListener("click", () => {
                const idx = Number(btn.dataset.tpl);
                const tpl = templates[idx];
                if (!tpl) return;
                input.value = expandToolbarPromptTemplate(tpl.prompt, context);
                input.dataset.fromTemplate = "1";
                input.focus();
            });
        });
        const historySelect = dialog.element.querySelector("#syfe-ai-rewrite-history") as HTMLSelectElement | null;
        historySelect?.addEventListener("change", () => {
            if (historySelect.value === "") return;
            const entry = history[Number(historySelect.value)];
            if (!entry) return;
            input.value = entry;
            delete input.dataset.fromTemplate;
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
        });
        let settled = false;
        const finish = (value: CustomRewritePromptResult | null) => {
            if (settled) return;
            settled = true;
            try { dialog.destroy(); } catch { /* 已关闭 */ }
            resolve(value);
        };
        (dialog.element.querySelector("#syfe-ai-rewrite-ok") as HTMLButtonElement).addEventListener("click", () => {
            const v = input.value.trim();
            if (!v) {
                showMessage("请先输入改写要求", 2500, "info");
                input.focus();
                return;
            }
            finish({instruction: v, historyEntry: input.dataset.fromTemplate === "1" ? undefined : v});
        });
        (dialog.element.querySelector("#syfe-ai-rewrite-cancel") as HTMLButtonElement).addEventListener("click", () => finish(null));
        dialog.element.addEventListener("click", (ev) => {
            if ((ev.target as HTMLElement)?.closest?.(".b3-dialog__close")) finish(null);
        });
        input.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") finish(null);
        });
        setTimeout(() => input.focus(), 0);
    });
}

/** 直接执行一个 AI 提示词模板（工具条「模板」菜单与命令入口共用）。 */
export async function runEditingToolbarPromptTemplate(view: EditorView, plugin: any, template: ToolbarPromptTemplate | string): Promise<void> {
    if (!plugin) {
        showMessage("未找到插件实例，无法调用 AI", 3000, "error");
        return;
    }
    const resolved = resolveToolbarPromptTemplate(plugin, template);
    if (!resolved) {
        showMessage("未找到指定的 AI 提示词模板", 3000, "error");
        return;
    }
    if (aiBusyViews.has(view)) {
        showMessage("AI 正在处理，请稍候…", 2000, "info");
        return;
    }
    const range = rewriteRangeOf(view);
    if (!range.text.trim()) {
        showMessage("没有可处理的文本：请先选中文字或把光标放在段落中", 3000, "info");
        return;
    }
    aiBusyViews.add(view);
    try {
        const context = toolbarPromptTemplateContext(view, plugin, range.text);
        const expanded = expandToolbarPromptTemplate(resolved.prompt, context).trim();
        const system = `你是 Markdown 写作助手。请严格按以下提示词模板要求处理给定文本，只输出处理后的正文，不要解释。\n提示词模板（${resolved.name}）：\n${expanded}`;
        showMessage(`AI 模板「${resolved.name}」处理中…`, 2000, "info");
        const out = await generateAiText(plugin, system, `原文：\n${range.text}`);
        if (!out) {
            showMessage("AI 未返回模板处理结果", 3000, "info");
            return;
        }
        replaceRange(view, range.from, range.to, out);
        showMessage(`AI 模板「${resolved.name}」已应用`, 2500, "info");
    } catch (e) {
        showMessage(`AI 模板处理失败：${(e as Error)?.message || e}`, 5000, "error");
    } finally {
        aiBusyViews.delete(view);
    }
}

function resolveToolbarPromptTemplate(plugin: any, templateOrId: ToolbarPromptTemplate | string): ToolbarPromptTemplate | null {
    if (typeof templateOrId === "object" && templateOrId) return templateOrId;
    const key = String(templateOrId || "").trim();
    if (!key) return null;
    const templates = getEditingToolbarConfig(plugin).customPromptTemplates || [];
    return templates.find(tpl => tpl.id === key || tpl.name === key) || null;
}

async function runAiAction(view: EditorView, plugin: any, kind: AiActionKind): Promise<void> {
    if (!plugin) {
        showMessage("未找到插件实例，无法调用 AI", 3000, "error");
        return;
    }
    if (aiBusyViews.has(view)) {
        showMessage("AI 正在处理，请稍候…", 2000, "info");
        return;
    }
    aiBusyViews.add(view);
    try {
        if (kind === "continue") {
            const sel = view.state.selection.main;
            const before = view.state.doc.sliceString(0, sel.to);
            const context = before.length > 6000 ? before.slice(-6000) : before;
            if (!context.trim()) {
                showMessage("请先输入一些内容，再使用 AI 续写", 3000, "info");
                return;
            }
            showMessage("AI 续写中…", 2000, "info");
            const out = await generateAiText(
                plugin,
                "你是写作助手。根据上文自然续写一小段（约 1-3 句），沿用原文语言、语气和 Markdown 风格。只输出续写的新增内容，不要重复上文，不要解释。",
                `上文：\n${context}`,
            );
            if (!out) {
                showMessage("AI 未返回续写内容", 3000, "info");
                return;
            }
            let insert = out;
            const beforeChar = sel.to > 0 ? view.state.doc.sliceString(sel.to - 1, sel.to) : "";
            if (/[A-Za-z0-9)]/.test(beforeChar) && /^[A-Za-z0-9(]/.test(insert)) insert = ` ${insert}`;
            if (/[.!?。！？]$/.test(beforeChar) === false && beforeChar && !/\s/.test(beforeChar) && /^[A-Za-z]/.test(insert)) insert = ` ${insert}`;
            replaceRange(view, sel.to, sel.to, insert);
            showMessage("AI 续写已插入", 2500, "info");
            return;
        }

        const range = rewriteRangeOf(view);

        if (kind === "to_frontmatter") {
            const wholeDoc = view.state.doc.toString();
            const existing = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(wholeDoc);
            const body = existing ? wholeDoc.slice(existing[0].length) : wholeDoc;
            if (!wholeDoc.trim()) {
                showMessage("当前笔记为空，无法生成 Frontmatter", 3000, "info");
                return;
            }
            const fmCfg = getEditingToolbarConfig(plugin).frontmatterPrompt || createDefaultToolbarFrontmatterPromptSettings();
            const customFm = fmCfg.mode === "custom";
            const fmSystem = customFm
                ? renderToolbarFrontmatterPrompt(fmCfg)
                : AI_EXTRA_PRESETS.to_frontmatter.system;
            const fmUser = customFm
                ? `请求属性：\n${fmCfg.properties.trim() || DEFAULT_TOOLBAR_FRONTMATTER_PROPERTIES}\n\n输出语言：${fmCfg.language.trim() || "auto"}\n\n当前 frontmatter：\n${existing ? existing[0].trim() : "（无）"}\n\n笔记正文：\n${body.slice(0, 12000)}`
                : `当前 frontmatter：\n${existing ? existing[0].trim() : "（无）"}\n\n笔记正文：\n${body.slice(0, 12000)}`;
            showMessage("AI 生成 Frontmatter 中…", 2000, "info");
            const out = await generateAiText(plugin, fmSystem, fmUser);
            if (!out) {
                showMessage("AI 未返回 Frontmatter", 3000, "info");
                return;
            }
            const block = normalizeFrontmatterOutput(out);
            if (existing) {
                replaceRange(view, 0, existing[0].length, `${block}\n`);
            } else {
                replaceRange(view, 0, 0, `${block}\n\n`);
            }
            showMessage(existing ? "已更新 Frontmatter" : "已写入 Frontmatter", 2600, "info");
            return;
        }

        if (kind === "to_canvas") {
            const sourceText = range.text.trim() ? range.text : view.state.doc.toString();
            if (!sourceText.trim()) {
                showMessage("没有可转换为画布的内容：请先选中文字或把光标放在段落中", 3000, "info");
                return;
            }
            showMessage("AI 生成 Canvas 画布中…", 2000, "info");
            const out = await generateAiText(plugin, AI_EXTRA_PRESETS.to_canvas.system, `原文：\n${sourceText.slice(0, 12000)}`);
            if (!out) {
                showMessage("AI 未返回画布内容", 3000, "info");
                return;
            }
            await saveAiCanvas(plugin, out);
            return;
        }

        if (!range.text.trim()) {
            showMessage("没有可改写的文本：请先选中文字或把光标放在段落中", 3000, "info");
            return;
        }
        let system = "";
        let user = `原文：\n${range.text}`;
        if (kind === "polish") {
            system = "你是中文写作编辑。请润色用户提供的 Markdown 文本：修正错别字与语病、提升清晰度和表达力，保留原意、Markdown 结构、链接与代码。只输出润色后的正文，不要解释。";
            showMessage("AI 润色中…", 2000, "info");
        } else if (kind === "concise") {
            system = "你是中文写作编辑。请精简压缩用户提供的 Markdown 文本：删除冗余和重复表述，保留关键信息、Markdown 结构、链接与代码。只输出精简后的正文，不要解释。";
            showMessage("AI 精简中…", 2000, "info");
        } else if (kind === "expand") {
            system = "你是中文写作助手。请扩写用户提供的 Markdown 文本：保持原意，补充必要的解释、细节或例子，沿用原有 Markdown 结构。只输出扩写后的正文，不要解释。";
            showMessage("AI 扩写中…", 2000, "info");
        } else if (kind in AI_EXTRA_PRESETS) {
            const preset = AI_EXTRA_PRESETS[kind as ExtraAiKind];
            system = preset.system;
            showMessage(preset.toast, 2000, "info");
        } else {
            const result = await promptCustomRewrite(plugin, view);
            if (!result) return;
            const instruction = result.instruction;
            if (result.historyEntry) {
                try {
                    await rememberToolbarPromptHistory(plugin, result.historyEntry);
                } catch { /* 历史记录失败不影响本次改写 */ }
            }
            system = `你是 Markdown 写作助手。请严格按用户要求改写给定文本，只输出改写后的正文，不要解释。\n改写要求：${instruction}`;
            user = `${user}\n\n改写要求：${instruction}`;
            showMessage("AI 改写中…", 2000, "info");
        }
        const out = await generateAiText(plugin, system, user);
        if (!out) {
            showMessage("AI 未返回改写内容", 3000, "info");
            return;
        }
        replaceRange(view, range.from, range.to, out);
        showMessage("AI 改写已应用", 2500, "info");
    } catch (e) {
        showMessage(`AI 处理失败：${(e as Error)?.message || e}`, 5000, "error");
    } finally {
        aiBusyViews.delete(view);
    }
}

function aiAction(kind: AiActionKind, plugin: any): Command {
    return (view: EditorView) => {
        void runAiAction(view, plugin, kind);
        return true;
    };
}

// ===== AI 内联补全 Ghost Text（对齐 editing-toolbar completion 扩展） =====
interface AiGhostState {
    pos: number;
    text: string;
}

const setAiGhost = StateEffect.define<AiGhostState | null>();
const aiGhostField = StateField.define<AiGhostState | null>({
    create: () => null,
    update(value, tr) {
        for (const effect of tr.effects) {
            if (effect.is(setAiGhost)) return effect.value;
        }
        if (tr.docChanged) return null;
        if (value && tr.state.selection.main.head !== value.pos) return null;
        return value;
    },
});

class AiGhostWidget extends WidgetType {
    constructor(readonly text: string) {
        super();
    }

    eq(other: AiGhostWidget): boolean {
        return this.text === other.text;
    }

    toDOM(): HTMLElement {
        const wrap = document.createElement("span");
        wrap.className = "syfe-ai-ghost";
        wrap.setAttribute("aria-label", "AI 补全建议，按 Tab 接受");
        const text = document.createElement("span");
        text.className = "syfe-ai-ghost__text";
        text.textContent = this.text;
        wrap.appendChild(text);
        const hint = document.createElement("span");
        hint.className = "syfe-ai-ghost__hint";
        hint.textContent = "Tab 接受";
        wrap.appendChild(hint);
        return wrap;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function acceptAiGhost(view: EditorView): boolean {
    const ghost = view.state.field(aiGhostField, false);
    if (!ghost) return false;
    view.dispatch({
        changes: {from: ghost.pos, to: ghost.pos, insert: ghost.text},
        selection: {anchor: ghost.pos + ghost.text.length},
        effects: setAiGhost.of(null),
        userEvent: "input.ai",
    });
    view.focus();
    return true;
}

function dismissAiGhost(view: EditorView): boolean {
    const ghost = view.state.field(aiGhostField, false);
    if (!ghost) return false;
    view.dispatch({effects: setAiGhost.of(null)});
    return true;
}

const aiGhostExtension: Extension = [
    aiGhostField,
    EditorView.decorations.compute([aiGhostField], (state) => {
        const ghost = state.field(aiGhostField, false);
        if (!ghost) return Decoration.none;
        return Decoration.set([
            Decoration.widget({widget: new AiGhostWidget(ghost.text), side: 1}).range(ghost.pos),
        ]);
    }),
    Prec.highest(keymap.of([
        {key: "Tab", run: acceptAiGhost},
        {key: "Escape", run: dismissAiGhost},
    ])),
];

const aiGhostBusy = new WeakSet<EditorView>();

function sanitizeGhostSuggestion(raw: string): string {
    let out = cleanAiOutput(raw);
    out = out.replace(/^```[^\n]*\n([\s\S]*?)\n```$/i, "$1");
    return out.replace(/^\n+/, "").trimEnd();
}

export async function triggerAiCompletion(view: EditorView, plugin: any, options?: {silent?: boolean}): Promise<void> {
    const silent = !!options?.silent;
    const notify = (msg: string, ms: number, level: "info" | "error" = "info") => {
        // 自动补全静默运行，避免输入过程反复弹出提示
        if (!silent) showMessage(msg, ms, level);
    };
    if (!plugin) {
        notify("未找到插件实例，无法调用 AI", 3000, "error");
        return;
    }
    if (aiGhostBusy.has(view)) {
        notify("AI 正在生成补全建议，请稍候…", 2000);
        return;
    }
    const sel = view.state.selection.main;
    const head = sel.head;
    const docText = view.state.doc.toString();
    const before = docText.slice(Math.max(0, head - 1800), head);
    if (!before.trim()) {
        notify("请先输入一些内容，再使用 AI 补全", 3000);
        return;
    }
    const after = docText.slice(head, Math.min(docText.length, head + 400));
    aiGhostBusy.add(view);
    try {
        notify("AI 补全中…", 1800);
        const out = await generateAiText(
            plugin,
            "你是行内写作补全器。请根据光标前后的 Markdown 内容，只输出紧接 <光标> 处应插入的续写文本，沿用原文语言、语气与 Markdown 风格；不要重复光标前文，不要解释，不要输出代码围栏。",
            `光标前文：\n${before}\n<光标>\n光标后文：\n${after}`,
        );
        if (view.state.doc.toString() !== docText || view.state.selection.main.head !== head) {
            notify("文档或光标已变化，已忽略本次补全建议", 2500);
            return;
        }
        const suggestion = sanitizeGhostSuggestion(out);
        if (!suggestion) {
            notify("AI 未返回补全内容", 2500);
            return;
        }
        view.dispatch({effects: setAiGhost.of({pos: head, text: suggestion})});
        notify("AI 补全建议已生成：按 Tab 接受，Esc 取消", 2600);
    } catch (e) {
        notify(`AI 补全失败：${(e as Error)?.message || e}`, 5000, "error");
    } finally {
        aiGhostBusy.delete(view);
    }
}

/** 仅替换文档差异片段，保留 CM6 撤销栈与滚动位置。 */
function dispatchToolbarTextResult(view: EditorView, oldText: string, result: {text: string; selectionStart: number; selectionEnd: number; changed: boolean}): void {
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
        selection: {anchor: result.selectionStart, head: result.selectionEnd},
        userEvent: "input",
    });
    view.focus();
}

function customCommandAction(command: ToolbarCustomCommand, getConfig: () => EditingToolbarConfig): Command {
    return (view: EditorView) => {
        const sel = view.state.selection.main;
        const oldText = view.state.doc.toString();
        const result = applyToolbarCommandToText(oldText, sel.from, sel.to, command, {
            useCurrentLineForRegex: getConfig().useCurrentLineForRegex,
        });
        if (result.notice) showMessage(result.notice, 2600, "info");
        dispatchToolbarTextResult(view, oldText, result);
        if (!result.changed) view.focus();
        return true;
    };
}

function clearFormattingAction(): Command {
    return (view: EditorView) => {
        const sel = view.state.selection.main;
        const oldText = view.state.doc.toString();
        const result = clearInlineFormatting(oldText, sel.from, sel.to);
        if (result.notice) showMessage(result.notice, 2600, "info");
        dispatchToolbarTextResult(view, oldText, result);
        if (!result.changed) view.focus();
        return true;
    };
}

const TEXT_COLORS = ["#e03131", "#f08c00", "#2f9e44", "#1971c2", "#6741d9", "#c2255c", "#495057", "#111111"];
const BG_COLORS = ["#fff3bf", "#ffe3e3", "#d3f9d8", "#d0ebff", "#e5dbff", "#ffdeeb", "#f1f3f5", "transparent"];

const ACTIONS: FormatAction[] = [
    {label: "B", title: "加粗 (Ctrl/Cmd+B)", className: "is-bold", run: makeToggleInlineCommand("StrongEmphasis", "**", "**")},
    {label: "I", title: "斜体 (Ctrl/Cmd+I)", className: "is-italic", run: makeToggleInlineCommand("Emphasis", "*", "*")},
    {label: "S", title: "删除线 (Ctrl/Cmd+Shift+X)", className: "is-strike", run: makeToggleInlineCommand("Strikethrough", "~~", "~~")},
    {label: "</>", title: "行内代码 (Ctrl/Cmd+E)", className: "is-code", run: makeToggleInlineCommand("InlineCode", "`", "`")},
    {label: "H", title: "高亮 (Ctrl/Cmd+Shift+H)", className: "is-highlight", run: makeToggleInlineCommand("Highlight", "==", "==")},
    {label: "🔗", title: "插入链接", run: insertLinkCommand},
    {label: "A", title: "文字颜色", className: "is-color", palette: "color", run: () => true},
    {label: "🖍", title: "背景色", className: "is-bgcolor", palette: "background", run: () => true},
    {label: "H1", title: "标题 1", dividerBefore: true, run: setHeadingLevel(1)},
    {label: "H2", title: "标题 2", run: setHeadingLevel(2)},
    {label: "H3", title: "标题 3", run: setHeadingLevel(3)},
    {label: "H4", title: "标题 4", run: setHeadingLevel(4)},
    {label: "H5", title: "标题 5", run: setHeadingLevel(5)},
    {label: "H6", title: "标题 6", run: setHeadingLevel(6)},
    {label: "☰", title: "文档大纲", keepFocus: true, run: (view) => {
        openMarkdownOutlineDialog(view);
        return true;
    }},
    {label: "•", title: "无序列表", dividerBefore: true, run: toggleLinePrefix("- ")},
    {label: "1.", title: "有序列表", run: toggleLinePrefix("1. ")},
    {label: "☑", title: "任务列表", run: toggleTaskList()},
    {label: "☑↻", title: "切换任务勾选状态（[ ] ↔ [x]）", className: "is-textbtn", run: toggleChecklistStatus()},
    {label: "❝", title: "引用", run: toggleLinePrefix("> ")},
    {label: "💡", title: "插入 Callout 提示块（类型 / 标题 / 折叠 / 内容）", run: (view) => {
        openInsertCalloutDialog(view);
        return true;
    }},
    {label: "x²", title: "上标 <sup>（再点一次取消）", className: "is-textbtn", run: toggleSupSub("sup")},
    {label: "x₂", title: "下标 <sub>（再点一次取消）", className: "is-textbtn", run: toggleSupSub("sub")},
    {label: "📎", title: "上传并插入附件（本地文件 → 思源资源）", run: attachFileCommand()},
    {label: "{ }", title: "插入代码块", run: insertBlock("```\n\n```\n", 4)},
    {label: "∑", title: "插入公式块", run: insertBlock("$$\n\n$$\n", 3)},
    {label: "🖼", title: "插入图片语法", run: insertBlock("![]()", 4)},
    {label: "▦", title: "插入表格", run: insertBlock("\n| 列 1 | 列 2 |\n| --- | --- |\n|  |  |\n", 6)},
    {label: "—", title: "分隔线", run: insertBlock("\n---\n")},
    {label: "左", title: "左对齐（去掉段对齐包裹）", className: "is-textbtn", dividerBefore: true, run: setAlignment("left")},
    {label: "中", title: "居中对齐", className: "is-textbtn", run: setAlignment("center")},
    {label: "右", title: "右对齐", className: "is-textbtn", run: setAlignment("right")},
    {label: "两", title: "两端对齐", className: "is-textbtn", run: setAlignment("justify")},
    {label: "→", title: "增加缩进", dividerBefore: true, run: changeIndent(1)},
    {label: "←", title: "减少缩进", run: changeIndent(-1)},
    {label: "↶", title: "撤销 (Ctrl/Cmd+Z)", dividerBefore: true, run: (view) => undo(view)},
    {label: "↷", title: "重做 (Ctrl/Cmd+Shift+Z)", run: (view) => redo(view)},
    {label: "🖌", title: "格式刷：先复制当前行格式，再选目标行点击应用", run: formatPainter()},
    {label: "⌫", title: "清除格式：移除选中文本（或当前行）的加粗/斜体/删除线/高亮/行内代码与内联 HTML 样式", run: clearFormattingAction()},
    {label: "⛶", title: "专注全屏模式（隐藏侧栏/停靠栏）", run: toggleFocusMode()},
    {label: "⛶+", title: "工作区全屏专注（隐藏侧栏、页签栏、状态栏）", run: toggleWorkplaceFocus()},
];

export type EditorToolbarActionId =
    | "bold" | "italic" | "strikethrough" | "highlight" | "inlineCode" | "inlineMath"
    | "bulletList" | "numberedList" | "taskList" | "cycleList" | "toggleChecklistStatus"
    | "quote" | "comments" | "callout" | "codeBlock" | "mathBlock" | "table" | "image"
    | "wikilink" | "embed" | "tag" | "link" | "divider"
    | "superscript" | "subscript" | "attachFile"
    | "alignLeft" | "alignCenter" | "alignRight" | "alignJustify"
    | "indent" | "undent" | "undo" | "redo" | "copy" | "cut" | "paste"
    | "swapLineUp" | "swapLineDown" | "formatBrush" | "clearFormat" | "outline" | "focus" | "workplaceFocus"
    | `heading${1 | 2 | 3 | 4 | 5 | 6}`;

/**
 * 命令面板入口：把工具条按钮上的编辑动作暴露成可绑定快捷键的独立动作。
 * 与点击工具条按钮走同一套 CM6 命令实现，不改 DOM 结构，不破坏撤销栈。
 */
export function runEditingToolbarAction(view: EditorView, action: EditorToolbarActionId, plugin?: any): boolean {
    const heading = /^heading([1-6])$/.exec(action);
    if (heading) return setHeadingLevel(Number(heading[1]))(view);
    switch (action) {
        case "bold": return makeToggleInlineCommand("StrongEmphasis", "**", "**")(view);
        case "italic": return makeToggleInlineCommand("Emphasis", "*", "*")(view);
        case "strikethrough": return makeToggleInlineCommand("Strikethrough", "~~", "~~")(view);
        case "highlight": return makeToggleInlineCommand("Highlight", "==", "==")(view);
        case "inlineCode": return makeToggleInlineCommand("InlineCode", "`", "`")(view);
        case "inlineMath": return runTextToolOnView(view, "toggleInlineMath");
        case "bulletList": return toggleLinePrefix("- ")(view);
        case "numberedList": return toggleLinePrefix("1. ")(view);
        case "taskList": return toggleTaskList()(view);
        case "cycleList": return runTextToolOnView(view, "cycleList");
        case "toggleChecklistStatus": return toggleChecklistStatus()(view);
        case "quote": return toggleLinePrefix("> ")(view);
        case "comments": return wrapSelection("%%", "%%", "注释")(view);
        case "callout": {
            openInsertCalloutDialog(view);
            return true;
        }
        case "superscript": return toggleSupSub("sup")(view);
        case "subscript": return toggleSupSub("sub")(view);
        case "attachFile": return attachFileCommand(plugin)(view);
        case "codeBlock": return insertBlock("```\n\n```\n", 4)(view);
        case "mathBlock": return insertBlock("$$\n\n$$\n", 3)(view);
        case "table": return insertBlock("\n| 列 1 | 列 2 |\n| --- | --- |\n|  |  |\n", 6)(view);
        case "image": return insertBlock("![]()", 4)(view);
        case "wikilink": return wrapSelection("[[", "]]", "笔记")(view);
        case "embed": return wrapSelection("![[", "]]", "文件")(view);
        case "tag": return insertTagCommand()(view);
        case "link": return insertLinkCommand(view);
        case "divider": return insertBlock("\n---\n")(view);
        case "alignLeft": return setAlignment("left")(view);
        case "alignCenter": return setAlignment("center")(view);
        case "alignRight": return setAlignment("right")(view);
        case "alignJustify": return setAlignment("justify")(view);
        case "indent": return changeIndent(1)(view);
        case "undent": return changeIndent(-1)(view);
        case "undo": return undo(view);
        case "redo": return redo(view);
        case "copy": return clipboardAction("copy")(view);
        case "cut": return clipboardAction("cut")(view);
        case "paste": return clipboardAction("paste")(view);
        case "swapLineUp": return swapSelectedLines(-1)(view);
        case "swapLineDown": return swapSelectedLines(1)(view);
        case "formatBrush": return formatPainter()(view);
        case "clearFormat": return clearFormattingAction()(view);
        case "outline": {
            openMarkdownOutlineDialog(view);
            return true;
        }
        case "focus": return toggleFocusMode()(view);
        case "workplaceFocus": return toggleWorkplaceFocus()(view);
        default: return false;
    }
}

/** AI 改写命令入口（润色 / 精简 / 扩写 / 自定义要求），与工具条 AI 按钮共用同一实现。 */
export function runEditingToolbarAiAction(view: EditorView, plugin: any, kind: "polish" | "concise" | "expand" | "custom"): boolean {
    if (!plugin) {
        showMessage("未找到插件实例，无法调用 AI", 3000, "error");
        return false;
    }
    void runAiAction(view, plugin, kind);
    return true;
}

/** 隐藏/显示编辑工具条（命令面板入口，写入 editing-toolbar.json 并即时刷新）。 */
export async function toggleEditingToolbarVisibility(plugin?: any): Promise<boolean> {
    if (!plugin) {
        showMessage("未找到插件实例，无法修改编辑工具条配置", 3000, "error");
        return false;
    }
    const current = await loadEditingToolbarConfig(plugin);
    const next = cloneEditingToolbarConfig(current);
    next.enabled = current.enabled === false;
    await saveEditingToolbarConfig(plugin, next);
    showMessage(next.enabled ? "已显示编辑工具条" : "已隐藏编辑工具条（可再次执行命令或到配置中开启）", 2800, "info");
    return next.enabled;
}

/** 切换工具条位置模式（top / fixed / following），写入配置并即时刷新所有已打开编辑器。 */
export async function setEditingToolbarPosition(plugin: any, position: "top" | "fixed" | "following"): Promise<boolean> {
    if (!plugin) {
        showMessage("未找到插件实例，无法修改编辑工具条位置", 3000, "error");
        return false;
    }
    const current = await loadEditingToolbarConfig(plugin);
    const next = cloneEditingToolbarConfig(current);
    next.positionStyle = position;
    await saveEditingToolbarConfig(plugin, next);
    const label = position === "following" ? "跟随光标" : position === "fixed" ? "吸顶固定" : "顶部";
    showMessage(`编辑工具条位置：${label}`, 2200, "info");
    return true;
}

/**
 * 顶部格式工具条扩展。按钮的 mousedown 不抢编辑器焦点,
 * 命令执行后统一 view.focus(),连续点击不会丢选区。
 * 配置来自 editing-toolbar.json，保存后通过 syfe-editing-toolbar-changed 事件即时重绘。
 */
export function cm6FormatToolbar(plugin?: any): Extension {
    const panel = showPanel.of((view) => {
        let config: EditingToolbarConfig = getEditingToolbarConfig(plugin);
        let destroyed = false;
        let positionBound = false;
        const dom = document.createElement("div");
        dom.className = "syfe-cm-formatbar";
        dom.setAttribute("role", "toolbar");
        dom.setAttribute("aria-label", "Markdown 格式");

        let popover: HTMLElement | null = null;
        let outsideHandler: ((e: MouseEvent) => void) | null = null;
        const closePopover = () => {
            if (popover) popover.remove();
            popover = null;
            if (outsideHandler) document.removeEventListener("mousedown", outsideHandler, true);
            outsideHandler = null;
        };
        const openPopover = (anchor: HTMLElement, cls: string, build: (box: HTMLElement) => void) => {
            if (popover && popover.dataset.anchor === String(anchor.offsetLeft)) {
                closePopover();
                return;
            }
            closePopover();
            popover = document.createElement("div");
            popover.className = `syfe-cm-formatbar__palette ${cls}`;
            popover.setAttribute("role", "menu");
            popover.dataset.anchor = String(anchor.offsetLeft);
            build(popover);
            dom.appendChild(popover);
            popover.style.left = `${Math.max(0, anchor.offsetLeft)}px`;
            outsideHandler = (ev: MouseEvent) => {
                if (popover && !popover.contains(ev.target as Node) && ev.target !== anchor) closePopover();
            };
            document.addEventListener("mousedown", outsideHandler, true);
        };
        const openPalette = (kind: "color" | "background", anchor: HTMLButtonElement) => {
            openPopover(anchor, "syfe-cm-formatbar__palette--colors", (box) => {
                const colors = kind === "color" ? TEXT_COLORS : BG_COLORS;
                for (const color of colors) {
                    const swatch = document.createElement("button");
                    swatch.type = "button";
                    swatch.className = `syfe-cm-formatbar__swatch${color === "transparent" ? " is-none" : ""}`;
                    swatch.title = color === "transparent" ? "清除背景色" : color;
                    swatch.style.background = color === "transparent" ? "transparent" : color;
                    swatch.addEventListener("mousedown", (ev) => ev.preventDefault());
                    swatch.addEventListener("click", () => {
                        applyInlineStyle(kind === "color" ? "color" : "background-color", color)(view);
                        closePopover();
                        view.focus();
                    });
                    box.appendChild(swatch);
                }
            });
        };
        const openAiMore = (anchor: HTMLButtonElement) => {
            openPopover(anchor, "syfe-cm-formatbar__palette--menu", (box) => {
                for (const item of AI_MORE_ITEMS) {
                    const btn = document.createElement("button");
                    btn.type = "button";
                    btn.className = "syfe-cm-formatbar__menu-item";
                    btn.textContent = item.label;
                    btn.title = item.title;
                    btn.addEventListener("mousedown", (ev) => ev.preventDefault());
                    btn.addEventListener("click", () => {
                        closePopover();
                        void runAiAction(view, plugin, item.kind);
                    });
                    box.appendChild(btn);
                }
            });
        };
        const openAiTemplates = (anchor: HTMLButtonElement) => {
            const templates = Array.isArray(config.customPromptTemplates) ? config.customPromptTemplates : [];
            openPopover(anchor, "syfe-cm-formatbar__palette--menu", (box) => {
                if (!templates.length) {
                    const hint = document.createElement("div");
                    hint.className = "syfe-cm-formatbar__menu-group";
                    hint.textContent = "尚未配置提示词模板，可在 ⚙ 编辑工具条配置中添加";
                    box.appendChild(hint);
                    return;
                }
                for (const tpl of templates.slice(0, 9)) {
                    const btn = document.createElement("button");
                    btn.type = "button";
                    btn.className = "syfe-cm-formatbar__menu-item";
                    btn.dataset.templateId = tpl.id;
                    btn.textContent = tpl.name;
                    btn.title = tpl.prompt.slice(0, 500);
                    btn.addEventListener("mousedown", (ev) => ev.preventDefault());
                    btn.addEventListener("click", () => {
                        closePopover();
                        void runEditingToolbarPromptTemplate(view, plugin, tpl);
                    });
                    box.appendChild(btn);
                }
            });
        };
        const openTextTools = (anchor: HTMLButtonElement) => {
            openPopover(anchor, "syfe-cm-formatbar__palette--menu syfe-cm-formatbar__palette--tools", (box) => {
                TEXT_TOOL_GROUPS.forEach((group, groupIndex) => {
                    if (groupIndex > 0) {
                        const sep = document.createElement("div");
                        sep.className = "syfe-cm-formatbar__menu-sep";
                        box.appendChild(sep);
                    }
                    const header = document.createElement("div");
                    header.className = "syfe-cm-formatbar__menu-group";
                    header.textContent = group.label;
                    box.appendChild(header);
                    for (const item of group.items) {
                        const btn = document.createElement("button");
                        btn.type = "button";
                        btn.className = "syfe-cm-formatbar__menu-item";
                        btn.textContent = item.label;
                        btn.title = item.title;
                        btn.dataset.textTool = item.id;
                        btn.addEventListener("mousedown", (ev) => ev.preventDefault());
                        btn.addEventListener("click", () => {
                            closePopover();
                            if (isTextToolDialog(item.id)) {
                                void openTextToolDialog(view, item.id);
                            } else {
                                runTextToolOnView(view, item.id);
                            }
                        });
                        box.appendChild(btn);
                    }
                });
            });
        };

        const appendSeparator = () => {
            const sep = document.createElement("span");
            sep.className = "syfe-cm-formatbar__sep";
            sep.setAttribute("aria-hidden", "true");
            dom.appendChild(sep);
        };
        const appendButton = (action: FormatAction) => {
            if (action.dividerBefore) appendSeparator();
            const button = document.createElement("button");
            button.type = "button";
            button.className = `syfe-cm-formatbar__btn${action.className ? ` ${action.className}` : ""}`;
            button.title = action.title;
            button.textContent = action.label;
            button.addEventListener("mousedown", (e) => e.preventDefault());
            button.addEventListener("click", () => {
                if (action.palette) {
                    openPalette(action.palette, button);
                    return;
                }
                closePopover();
                action.run(view);
                if (!action.keepFocus) view.focus();
            });
            dom.appendChild(button);
            return button;
        };

        const applyAppearance = () => {
            dom.dataset.position = config.positionStyle || "top";
            dom.dataset.aesthetic = config.aestheticStyle || "default";
            const size = Math.max(12, Math.min(28, Number(config.toolbarIconSize) || 18));
            dom.style.setProperty("--syfe-toolbar-icon-size", `${size}px`);
            if (config.toolbarBackgroundColor) dom.style.setProperty("--syfe-toolbar-bg", config.toolbarBackgroundColor);
            else dom.style.removeProperty("--syfe-toolbar-bg");
            if (config.toolbarIconColor) dom.style.setProperty("--syfe-toolbar-fg", config.toolbarIconColor);
            else dom.style.removeProperty("--syfe-toolbar-fg");
            if ((config.positionStyle || "top") === "top") {
                dom.style.left = "";
                dom.style.top = "";
                dom.style.width = "";
                dom.style.visibility = "";
            }
        };

        const clearFloatingPosition = () => {
            dom.style.left = "";
            dom.style.top = "";
            dom.style.width = "";
            dom.style.maxWidth = "";
            dom.style.visibility = "";
        };

        const updatePosition = () => {
            if (destroyed) return;
            const position = config.positionStyle || "top";
            const isEnabled = config.enabled !== false;
            if (position === "top" || !isEnabled) {
                clearFloatingPosition();
                return;
            }
            const editorRect = view.dom.getBoundingClientRect();
            if (!editorRect.width || editorRect.bottom <= 8 || editorRect.top >= window.innerHeight - 8) {
                dom.style.visibility = "hidden";
                return;
            }
            if (position === "fixed") {
                const height = dom.offsetHeight || 36;
                const visible = editorRect.bottom > height + 8;
                dom.style.visibility = visible ? "visible" : "hidden";
                dom.style.left = `${Math.max(0, editorRect.left)}px`;
                dom.style.top = `${Math.max(0, Math.min(window.innerHeight - height, editorRect.top))}px`;
                dom.style.width = `${Math.max(120, editorRect.right - editorRect.left)}px`;
                dom.style.maxWidth = "calc(100vw - 8px)";
                return;
            }
            // following：贴在当前光标/选区附近，空间不足时自动翻到选区上方
            try {
                const sel = view.state.selection.main;
                const coords = view.coordsAtPos(sel.head);
                if (!coords) {
                    dom.style.visibility = "hidden";
                    return;
                }
                dom.style.visibility = "hidden";
                dom.style.left = "8px";
                dom.style.top = "8px";
                dom.style.width = "max-content";
                dom.style.maxWidth = `${Math.min(960, window.innerWidth - 16)}px`;
                const rect = dom.getBoundingClientRect();
                const width = Math.min(rect.width || dom.offsetWidth || 480, window.innerWidth - 16);
                const height = rect.height || dom.offsetHeight || 36;
                const left = Math.max(8, Math.min(window.innerWidth - width - 8, coords.left));
                let topY = coords.bottom + 8;
                if (topY + height > window.innerHeight - 8) topY = Math.max(8, coords.top - height - 8);
                dom.style.left = `${left}px`;
                dom.style.top = `${topY}px`;
                dom.style.visibility = "visible";
            } catch {
                dom.style.visibility = "hidden";
            }
        };

        // 直接同步计算：后台/虚拟桌面里 requestAnimationFrame 会被暂停，工具条位置不能等下一帧
        const schedulePosition = () => {
            if (destroyed) return;
            updatePosition();
        };

        const render = () => {
            if (destroyed) return;
            closePopover();
            dom.innerHTML = "";
            dom.style.display = config.enabled === false ? "none" : "";
            if (config.enabled === false) {
                clearFloatingPosition();
                return;
            }
            applyAppearance();

            for (const action of ACTIONS) appendButton(action);

            appendSeparator();
            const textToolsBtn = document.createElement("button");
            textToolsBtn.type = "button";
            textToolsBtn.className = "syfe-cm-formatbar__btn is-texttool";
            textToolsBtn.title = "文本工具：纯文本 / 去重 / 空行 / 拆分合并 / 表格互转 / 全半角标点";
            textToolsBtn.textContent = "文 ▾";
            textToolsBtn.addEventListener("mousedown", (e) => e.preventDefault());
            textToolsBtn.addEventListener("click", () => openTextTools(textToolsBtn));
            dom.appendChild(textToolsBtn);

            if (config.customCommands.length) {
                appendSeparator();
                for (const cmd of config.customCommands) {
                    const label = (cmd.icon || cmd.name || "★").trim().slice(0, 4) || "★";
                    const kindText = cmd.useRegex ? `正则：${cmd.regexPattern}` : `${cmd.prefix || ""}…${cmd.suffix || ""}`;
                    appendButton({
                        label,
                        title: `${cmd.name}（自定义命令${cmd.useRegex ? " · " + kindText : ""}）`,
                        className: "is-customcmd",
                        keepFocus: false,
                        run: customCommandAction(cmd, () => config),
                    });
                }
            }

            const showRewrite = config.showAi !== false && config.enableRewrite !== false;
            const showCompletion = config.showAi !== false && config.enableInlineCompletion !== false;
            if (showRewrite || showCompletion) appendSeparator();
            if (showRewrite) {
                const baseAiActions: FormatAction[] = [
                    {label: "续写", title: "AI 续写：根据光标前文自然续写一段", ai: "continue", keepFocus: true, run: aiAction("continue", plugin)},
                    {label: "润色", title: "AI 润色：作用于选区或光标所在段落", ai: "polish", keepFocus: true, run: aiAction("polish", plugin)},
                    {label: "精简", title: "AI 精简：压缩选区或段落", ai: "concise", keepFocus: true, run: aiAction("concise", plugin)},
                    {label: "扩写", title: "AI 扩写：补充细节与例子", ai: "expand", keepFocus: true, run: aiAction("expand", plugin)},
                    {label: "改写", title: "AI 自定义改写：输入要求后改写选区或段落", ai: "custom", keepFocus: true, run: aiAction("custom", plugin)},
                ];
                for (const action of baseAiActions) appendButton(action);
                const moreBtn = document.createElement("button");
                moreBtn.type = "button";
                moreBtn.className = "syfe-cm-formatbar__btn is-aicmd";
                moreBtn.title = "AI 更多改写预设：语法/简化/语气/多语言翻译/解释/总结";
                moreBtn.textContent = "AI 更多 ▾";
                moreBtn.addEventListener("mousedown", (e) => e.preventDefault());
                moreBtn.addEventListener("click", () => openAiMore(moreBtn));
                dom.appendChild(moreBtn);
                if (Array.isArray(config.customPromptTemplates) && config.customPromptTemplates.length) {
                    const tplBtn = document.createElement("button");
                    tplBtn.type = "button";
                    tplBtn.className = "syfe-cm-formatbar__btn is-aicmd is-aitemplate";
                    tplBtn.title = "AI 提示词模板：一键套用自定义模板";
                    tplBtn.textContent = "模板 ▾";
                    tplBtn.addEventListener("mousedown", (e) => e.preventDefault());
                    tplBtn.addEventListener("click", () => openAiTemplates(tplBtn));
                    dom.appendChild(tplBtn);
                }
            }
            if (showCompletion) {
                const completeBtn = document.createElement("button");
                completeBtn.type = "button";
                completeBtn.className = "syfe-cm-formatbar__btn is-aicmd";
                let completionTitle = "AI 内联补全：生成 Ghost 建议，Tab 接受，Esc 取消";
                if (config.completionTrigger === "auto") {
                    completionTitle += `（自动触发已开启：停止输入 ${config.completionDelay}ms 后）`;
                }
                completeBtn.title = completionTitle;
                completeBtn.textContent = "✨补全";
                completeBtn.addEventListener("mousedown", (e) => e.preventDefault());
                completeBtn.addEventListener("click", () => {
                    closePopover();
                    void triggerAiCompletion(view, plugin);
                });
                dom.appendChild(completeBtn);
            }

            appendSeparator();
            appendButton({
                label: "⚙",
                title: "编辑工具条配置：自定义命令 / 正则命令 / 导入导出",
                keepFocus: true,
                run: () => {
                    if (!plugin) {
                        showMessage("未找到插件实例，无法打开工具条配置", 3000, "error");
                        return true;
                    }
                    void openEditingToolbarConfigDialog(plugin);
                    return true;
                },
            });
            schedulePosition();
        };

        const onChanged = () => {
            config = getEditingToolbarConfig(plugin);
            render();
        };
        const onViewportChange = () => schedulePosition();
        const bindPositionEvents = () => {
            if (positionBound) return;
            positionBound = true;
            view.dom.addEventListener("scroll", onViewportChange, true);
            window.addEventListener("resize", onViewportChange);
        };
        const unbindPositionEvents = () => {
            if (!positionBound) return;
            positionBound = false;
            view.dom.removeEventListener("scroll", onViewportChange, true);
            window.removeEventListener("resize", onViewportChange);
        };
        document.addEventListener("syfe-editing-toolbar-changed", onChanged);
        render();
        if (plugin) {
            void loadEditingToolbarConfig(plugin).then((loaded) => {
                if (destroyed) return;
                config = loaded;
                render();
            });
        }

        return {
            dom,
            top: true,
            mount: () => {
                bindPositionEvents();
                applyAppearance();
                schedulePosition();
            },
            update: (update) => {
                if ((config.positionStyle || "top") !== "top"
                    && (update.selectionSet || update.docChanged || update.viewportChanged || update.geometryChanged)) {
                    // CM6 禁止在 update 回调同步读取布局，推迟到微任务里量光标坐标
                    queueMicrotask(() => {
                        if (!destroyed) updatePosition();
                    });
                }
            },
            destroy: () => {
                destroyed = true;
                closePopover();
                unbindPositionEvents();
                document.removeEventListener("syfe-editing-toolbar-changed", onChanged);
            },
        };
    });
    let autoCompletionTimer: number | null = null;
    const autoCompletionListener = EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        if (autoCompletionTimer != null) {
            window.clearTimeout(autoCompletionTimer);
            autoCompletionTimer = null;
        }
        const cfg = getEditingToolbarConfig(plugin);
        if (cfg.showAi === false || cfg.enableInlineCompletion === false || cfg.completionTrigger !== "auto") return;
        const delay = Math.max(100, Math.min(5000, Number(cfg.completionDelay) || 500));
        autoCompletionTimer = window.setTimeout(() => {
            autoCompletionTimer = null;
            if (!update.view.dom.isConnected) return;
            const current = getEditingToolbarConfig(plugin);
            if (current.showAi === false || current.enableInlineCompletion === false || current.completionTrigger !== "auto") return;
            if (!update.view.state.selection.main.empty) return;
            if (!update.view.state.doc.toString().trim()) return;
            if (aiGhostBusy.has(update.view) || update.view.state.field(aiGhostField, false)) return;
            void triggerAiCompletion(update.view, plugin, {silent: true});
        }, delay);
    });
    return [panel, aiGhostExtension, autoCompletionListener];
}
