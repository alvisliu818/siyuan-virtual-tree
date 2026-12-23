// CM6 编辑器正文右键菜单:基础编辑动作 + 用户自定义命令(Commander 核心子集)。
//
// 只有配置里存在「编辑器右键」自定义命令时才接管原生右键事件;
// 没配置时直接放行,不改变默认行为。英文选区由 cm6-dict-actions 接管的场景,
// 那里也会追加同一批自定义命令(见 appendCustomMenuItems)。
import type {Extension} from "@codemirror/state";
import {EditorView} from "@codemirror/view";
import {Menu, showMessage} from "siyuan";
import {appendCustomMenuItems, buildCustomCommandEntries} from "../utils/custom-menu";
import {foldAnywhereMenuItems} from "./cm6-fold";

async function writeClipboard(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand("copy");
            ta.remove();
            return ok;
        } catch {
            return false;
        }
    }
}

export function appendTranscriptMenuItems(menu: Menu, view: EditorView, selectedText?: string): boolean {
    const transcriptHook = (window as any).__syfeTranscriptNoteMenu;
    const selection = view.state.selection.main;
    if (!transcriptHook || selection.empty) return false;
    const selected = selectedText ?? view.state.sliceDoc(selection.from, selection.to);
    const transcriptRange = {from: Math.min(selection.from, selection.to), to: Math.max(selection.from, selection.to)};
    const multiLine = selected.includes("\n");
    let added = false;
    if (!multiLine && typeof transcriptHook.split === "function") {
        menu.addItem({
            icon: "iconEdit",
            label: "将所选文字拆分为另一位说话人…",
            click: () => transcriptHook.split(transcriptRange),
        });
        added = true;
    }
    if (multiLine && typeof transcriptHook.merge === "function") {
        menu.addItem({
            icon: "iconEdit",
            label: "合并所选转写行为一行…",
            click: () => transcriptHook.merge(transcriptRange),
        });
        added = true;
    }
    return added;
}

export function cm6CustomEditorMenu(isReadOnly: () => boolean): Extension {
    return EditorView.domEventHandlers({
        contextmenu(event, view) {
            const entries = buildCustomCommandEntries("editor");
            const foldItems = foldAnywhereMenuItems(view);
            const transcriptHook = (window as any).__syfeTranscriptNoteMenu;
            const shellHook = (window as any).__syfeShellEditorMenu;
            const selection = view.state.selection.main;
            const transcriptAvailable = !!transcriptHook && !selection.empty;
            const shellAvailable = !!shellHook && typeof shellHook.hasCommands === "function" && !!shellHook.hasCommands();
            if (!entries.length && !foldItems && !transcriptAvailable && !shellAvailable) return false;
            event.preventDefault();
            event.stopPropagation();
            const menu = new Menu();
            const sel = selection;
            const hasSel = !sel.empty;
            const selected = hasSel ? view.state.sliceDoc(sel.from, sel.to) : "";
            const readOnly = isReadOnly();

            menu.addItem({
                icon: "iconCopy",
                label: hasSel ? "复制" : "复制当前行",
                click: () => {
                    const text = hasSel ? selected : view.state.doc.lineAt(sel.head).text;
                    void writeClipboard(text).then(ok => {
                        if (!ok) showMessage("复制失败：无法写入剪贴板", 2200, "error");
                    });
                },
            });
            if (!readOnly) {
                if (hasSel) {
                    menu.addItem({
                        icon: "iconEdit",
                        label: "剪切",
                        click: () => {
                            void writeClipboard(selected).then(ok => {
                                if (!ok) {
                                    showMessage("剪切失败：无法写入剪贴板", 2200, "error");
                                    return;
                                }
                                view.dispatch({
                                    changes: {from: sel.from, to: sel.to, insert: ""},
                                    userEvent: "delete",
                                });
                                view.focus();
                            });
                        },
                    });
                }
                menu.addItem({
                    icon: "iconAdd",
                    label: "粘贴",
                    click: () => {
                        void (async () => {
                            try {
                                const text = await navigator.clipboard.readText();
                                if (text) {
                                    view.dispatch(view.state.replaceSelection(text));
                                    view.focus();
                                }
                            } catch {
                                showMessage("无法读取剪贴板，请使用 Ctrl+V 粘贴", 2400, "error");
                            }
                        })();
                    },
                });
            }
            if (transcriptAvailable && transcriptHook) {
                menu.addSeparator();
                appendTranscriptMenuItems(menu, view, selected);
            }
            appendCustomMenuItems(menu, "editor");
            if (shellAvailable && typeof shellHook.append === "function") {
                menu.addSeparator();
                shellHook.append(menu, view);
            }
            if (foldItems) {
                menu.addSeparator();
                menu.addItem({icon: "iconFoldUnFold", label: "任意位置折叠", submenu: foldItems as any});
            }
            menu.open({x: event.clientX, y: event.clientY});
            return true;
        },
    });
}