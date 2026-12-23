// CM6 划词快捷操作(FleurDict 合并):选中英文后右键菜单 / 选区气泡共用。
// 只收录英文单词或短语;在线词典查不到(或离线、或短语)时仍允许先加入生词本,
// 释义留占位,之后可在生词本里补全。
import type {Extension} from "@codemirror/state";
import {EditorView} from "@codemirror/view";
import {Menu, showMessage} from "siyuan";
import {lookupDictionary, normalizeWord} from "../utils/dictionary";
import {addWordbookEntry, findWordbookEntry} from "../utils/wordbook";
import {openDictDialog} from "../components/dict-dialog";
import {openFleurAiDialog} from "../utils/fleurdict-ai";
import {appendCustomMenuItems} from "../utils/custom-menu";
import {foldAnywhereMenuItems} from "./cm6-fold";
import {appendTranscriptMenuItems} from "./cm6-custom-menu";

/** 选区里是否含英文字母(用于决定是否展示划词快捷条/菜单)。 */
export function selectionHasEnglish(text: string): boolean {
    return /[A-Za-z]/.test(String(text || ""));
}

/** 从选中文本中提取要查询/收录的英文单词或短语(去掉常见 Markdown 标记)。 */
export function extractEnglishTerm(text: string): string {
    const cleaned = String(text || "")
        .replace(/^#{1,6}\s*/gm, "")
        .replace(/\*\*|__|~~|`/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/^\s*[-*+]\s+/gm, "")
        .replace(/\s+/g, " ")
        .trim();
    if (!cleaned) return "";
    const match = cleaned.match(/[A-Za-z][A-Za-z'’-]*(?:\s+[A-Za-z][A-Za-z'’-]*){0,5}/);
    const raw = match ? match[0] : cleaned;
    return normalizeWord(raw).slice(0, 64);
}

function summaryOf(result: {meanings: Array<{partOfSpeech: string; definitions: Array<{definition: string}>}>}): string {
    const first = result.meanings[0];
    if (!first) return "";
    const pos = first.partOfSpeech && first.partOfSpeech !== "—" ? `[${first.partOfSpeech}] ` : "";
    return `${pos}${first.definitions[0]?.definition || ""}`.trim();
}

/** 把一个英文单词/短语加入生词本;单词会先尝试在线词典补全音标与释义。 */
export async function addTermToWordbook(raw: string, context = ""): Promise<void> {
    const word = extractEnglishTerm(raw) || normalizeWord(raw);
    if (!word) {
        showMessage("选区里没有可收录的英文单词", 2200, "error");
        return;
    }
    const existing = findWordbookEntry(word);
    if (existing) {
        showMessage(`「${existing.word}」已在生词本`, 1800, "info");
        return;
    }
    let definition = "";
    let phonetic: string | undefined;
    if (!/\s/.test(word)) {
        try {
            const result = await lookupDictionary(word);
            phonetic = result.phonetic;
            definition = summaryOf(result);
        } catch { /* 离线/未收录时仍收录,不阻塞划词操作 */ }
    }
    if (!definition) definition = /\s/.test(word) ? "（短语，待补充释义）" : "（暂未查到释义）";
    addWordbookEntry({word, phonetic, definition, context: context || undefined});
    showMessage(`已加入生词本「${word}」`, 1800, "info");
}

/** 右键选区菜单:查词 / 加入生词本 / AI 翻译 / AI 详解(仅在选区含英文时接管)。 */
export function cm6DictSelectionMenu(): Extension {
    return EditorView.domEventHandlers({
        contextmenu(event, view) {
            const sel = view.state.selection.main;
            if (sel.empty) return false;
            const raw = view.state.sliceDoc(sel.from, sel.to).trim();
            if (!raw || !selectionHasEnglish(raw)) return false;
            const word = extractEnglishTerm(raw);
            if (!word) return false;
            const line = view.state.doc.lineAt(sel.from).text.trim().slice(0, 500);
            event.preventDefault();
            event.stopPropagation();
            const menu = new Menu();
            menu.addItem({
                icon: "iconSearch",
                label: `查词：${word}`,
                click: () => openDictDialog(word, line),
            });
            menu.addItem({
                icon: "iconBookmark",
                label: "加入生词本",
                click: () => void addTermToWordbook(word, line),
            });
            menu.addSeparator();
            menu.addItem({
                icon: "iconLanguage",
                label: "AI 翻译",
                click: () => { openFleurAiDialog((window as any).syfePlugin, "translate", raw, line); },
            });
            menu.addItem({
                icon: "iconSparkles",
                label: "AI 详解",
                click: () => { openFleurAiDialog((window as any).syfePlugin, "detail", raw, line); },
            });
            if (appendTranscriptMenuItems(menu, view, raw)) menu.addSeparator();
            // 划词查词菜单里同样追加用户自定义的「编辑器右键」命令与任意位置折叠子菜单
            appendCustomMenuItems(menu, "editor");
            const shellHook = (window as any).__syfeShellEditorMenu;
            if (shellHook && typeof shellHook.hasCommands === "function" && shellHook.hasCommands()) {
                menu.addSeparator();
                shellHook.append?.(menu, view);
            }
            const foldItems = foldAnywhereMenuItems(view);
            if (foldItems) {
                menu.addSeparator();
                menu.addItem({icon: "iconFoldUnFold", label: "任意位置折叠", submenu: foldItems as any});
            }
            menu.open({x: event.clientX, y: event.clientY});
            return true;
        },
    });
}