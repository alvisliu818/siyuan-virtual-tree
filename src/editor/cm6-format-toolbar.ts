// CM6 顶部格式工具条(Obsidian editing-toolbar 的最小版)
//
// 只在 CM6 实时预览的编辑面显示;阅读态/只读态不挂。按钮走 CM6 原生命令,
// 不直接操作 DOM,选区/撤销栈与快捷键行为一致。工具条本身不抢焦点:
// mousedown 先 preventDefault,点击后命令执行完再把焦点还给编辑器。
import {Dialog, showMessage} from "siyuan";
import {showPanel, type Command, type EditorView} from "@codemirror/view";
import type {Extension} from "@codemirror/state";
import {undo, redo} from "@codemirror/commands";
import {makeToggleInlineCommand, insertLinkCommand} from "./cm6-inline";
import {openMarkdownOutlineDialog} from "../components/markdown-outline-dialog";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {chatCompletion} from "../api/ai";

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
    ai?: "continue" | "polish" | "concise" | "expand" | "custom";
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

function cleanAiOutput(raw: string): string {
    let out = String(raw || "").trim();
    const fence = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(out);
    if (fence) out = fence[1].trim();
    out = out.replace(/^(?:改写后(?:的文本|内容)?|润色后(?:的文本|内容)?|续写(?:内容)?)\s*[:：]\s*/i, "");
    return out.trim();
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

function promptCustomRewrite(): Promise<string | null> {
    return new Promise((resolve) => {
        const dialog = new Dialog({
            title: "AI 自定义改写",
            content: `<div class="b3-dialog__content syfe-ai-rewrite-dialog">
                <div class="syfe-orphan__hint">描述你想要的改写方式（例如：改成正式公文风格 / 转为要点清单 / 翻译成英文）。将作用于当前选区，未选中时作用于光标所在段落。</div>
                <textarea class="b3-text-field fn__block" id="syfe-ai-rewrite-instruction" rows="4" placeholder="请把这段文字改写得更正式、条理更清晰"></textarea>
                <div class="syfe-orphan__actions" style="margin-top:10px;display:flex;gap:8px;justify-content:flex-end;">
                    <button class="b3-button b3-button--cancel" id="syfe-ai-rewrite-cancel" type="button">取消</button>
                    <button class="b3-button b3-button--text" id="syfe-ai-rewrite-ok" type="button">开始改写</button>
                </div>
            </div>`,
            width: "520px",
            height: "300px",
        });
        const input = dialog.element.querySelector("#syfe-ai-rewrite-instruction") as HTMLTextAreaElement;
        let settled = false;
        const finish = (value: string | null) => {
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
            finish(v);
        });
        (dialog.element.querySelector("#syfe-ai-rewrite-cancel") as HTMLButtonElement).addEventListener("click", () => finish(null));
        setTimeout(() => input.focus(), 0);
    });
}

async function runAiAction(view: EditorView, plugin: any, kind: NonNullable<FormatAction["ai"]>): Promise<void> {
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
        } else {
            const instruction = await promptCustomRewrite();
            if (!instruction) return;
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

function aiAction(kind: NonNullable<FormatAction["ai"]>, plugin: any): Command {
    return (view: EditorView) => {
        void runAiAction(view, plugin, kind);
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
    {label: "❝", title: "引用", run: toggleLinePrefix("> ")},
    {label: "💡", title: "插入提示块 (callout)", run: insertBlock("> [!note]\n> ")},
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
    {label: "⛶", title: "专注全屏模式（隐藏侧栏/停靠栏）", run: toggleFocusMode()},
];

/**
 * 顶部格式工具条扩展。按钮的 mousedown 不抢编辑器焦点,
 * 命令执行后统一 view.focus(),连续点击不会丢选区。
 */
export function cm6FormatToolbar(plugin?: any): Extension {
    return showPanel.of((view) => {
        const actions: FormatAction[] = [
            ...ACTIONS,
            {label: "续写", title: "AI 续写：根据光标前文自然续写一段", ai: "continue", keepFocus: true, dividerBefore: true, run: aiAction("continue", plugin)},
            {label: "润色", title: "AI 润色：作用于选区或光标所在段落", ai: "polish", keepFocus: true, run: aiAction("polish", plugin)},
            {label: "精简", title: "AI 精简：压缩选区或段落", ai: "concise", keepFocus: true, run: aiAction("concise", plugin)},
            {label: "扩写", title: "AI 扩写：补充细节与例子", ai: "expand", keepFocus: true, run: aiAction("expand", plugin)},
            {label: "改写", title: "AI 自定义改写：输入要求后改写选区或段落", ai: "custom", keepFocus: true, run: aiAction("custom", plugin)},
        ];
        const dom = document.createElement("div");
        dom.className = "syfe-cm-formatbar";
        dom.setAttribute("role", "toolbar");
        dom.setAttribute("aria-label", "Markdown 格式");

        let palette: HTMLElement | null = null;
        let outsideHandler: ((e: MouseEvent) => void) | null = null;
        const closePalette = () => {
            if (palette) palette.remove();
            palette = null;
            if (outsideHandler) document.removeEventListener("mousedown", outsideHandler, true);
            outsideHandler = null;
        };
        const openPalette = (kind: "color" | "background", anchor: HTMLButtonElement) => {
            closePalette();
            palette = document.createElement("div");
            palette.className = "syfe-cm-formatbar__palette";
            palette.setAttribute("role", "menu");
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
                    closePalette();
                    view.focus();
                });
                palette.appendChild(swatch);
            }
            dom.appendChild(palette);
            palette.style.left = `${anchor.offsetLeft}px`;
            outsideHandler = (ev: MouseEvent) => {
                if (palette && !palette.contains(ev.target as Node) && ev.target !== anchor) closePalette();
            };
            document.addEventListener("mousedown", outsideHandler, true);
        };

        for (const action of actions) {
            if (action.dividerBefore) {
                const sep = document.createElement("span");
                sep.className = "syfe-cm-formatbar__sep";
                sep.setAttribute("aria-hidden", "true");
                dom.appendChild(sep);
            }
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
                closePalette();
                action.run(view);
                if (!action.keepFocus) view.focus();
            });
            dom.appendChild(button);
        }

        return {dom, top: true};
    });
}
