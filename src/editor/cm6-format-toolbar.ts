// CM6 顶部格式工具条(Obsidian editing-toolbar 的最小版)
//
// 只在 CM6 实时预览的编辑面显示;阅读态/只读态不挂。按钮走 CM6 原生命令,
// 不直接操作 DOM,选区/撤销栈与快捷键行为一致。工具条本身不抢焦点:
// mousedown 先 preventDefault,点击后命令执行完再把焦点还给编辑器。
import {showPanel, type Command, type EditorView} from "@codemirror/view";
import type {Extension} from "@codemirror/state";
import {makeToggleInlineCommand, insertLinkCommand} from "./cm6-inline";
import {openMarkdownOutlineDialog} from "../components/markdown-outline-dialog";

interface FormatAction {
    label: string;
    title: string;
    run: Command;
    className?: string;
    /** 打开对话框等场景不要立刻把焦点抢回编辑器 */
    keepFocus?: boolean;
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

const ACTIONS: FormatAction[] = [
    {label: "B", title: "加粗 (Ctrl/Cmd+B)", className: "is-bold", run: makeToggleInlineCommand("StrongEmphasis", "**", "**")},
    {label: "I", title: "斜体 (Ctrl/Cmd+I)", className: "is-italic", run: makeToggleInlineCommand("Emphasis", "*", "*")},
    {label: "S", title: "删除线 (Ctrl/Cmd+Shift+X)", className: "is-strike", run: makeToggleInlineCommand("Strikethrough", "~~", "~~")},
    {label: "</>", title: "行内代码 (Ctrl/Cmd+E)", className: "is-code", run: makeToggleInlineCommand("InlineCode", "`", "`")},
    {label: "H", title: "高亮 (Ctrl/Cmd+Shift+H)", className: "is-highlight", run: makeToggleInlineCommand("Highlight", "==", "==")},
    {label: "🔗", title: "插入链接", run: insertLinkCommand},
    {label: "H1", title: "标题 1", run: setHeadingLevel(1)},
    {label: "H2", title: "标题 2", run: setHeadingLevel(2)},
    {label: "H3", title: "标题 3", run: setHeadingLevel(3)},
    {label: "☰", title: "文档大纲", keepFocus: true, run: (view) => {
        openMarkdownOutlineDialog(view);
        return true;
    }},
    {label: "•", title: "无序列表", run: toggleLinePrefix("- ")},
    {label: "1.", title: "有序列表", run: toggleLinePrefix("1. ")},
    {label: "☑", title: "任务列表", run: toggleTaskList()},
    {label: "❝", title: "引用", run: toggleLinePrefix("> ")},
    {label: "💡", title: "插入提示块 (callout)", run: insertBlock("> [!note]\n> ")},
    {label: "{ }", title: "插入代码块", run: insertBlock("```\n\n```\n", 4)},
    {label: "∑", title: "插入公式块", run: insertBlock("$$\n\n$$\n", 3)},
    {label: "🖼", title: "插入图片语法", run: insertBlock("![]()", 4)},
    {label: "▦", title: "插入表格", run: insertBlock("\n| 列 1 | 列 2 |\n| --- | --- |\n|  |  |\n", 6)},
    {label: "—", title: "分隔线", run: insertBlock("\n---\n")},
];

/**
 * 顶部格式工具条扩展。按钮的 mousedown 不抢编辑器焦点,
 * 命令执行后统一 view.focus(),连续点击不会丢选区。
 */
export function cm6FormatToolbar(): Extension {
    return showPanel.of((view) => {
        const dom = document.createElement("div");
        dom.className = "syfe-cm-formatbar";
        dom.setAttribute("role", "toolbar");
        dom.setAttribute("aria-label", "Markdown 格式");

        for (const action of ACTIONS) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = `syfe-cm-formatbar__btn${action.className ? ` ${action.className}` : ""}`;
            button.title = action.title;
            button.textContent = action.label;
            button.addEventListener("mousedown", (e) => e.preventDefault());
            button.addEventListener("click", () => {
                action.run(view);
                if (!action.keepFocus) view.focus();
            });
            dom.appendChild(button);
        }

        return {dom, top: true};
    });
}
