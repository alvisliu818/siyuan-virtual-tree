// 自定义右键菜单编辑器(Obsidian Commander 核心子集)。
//
// 能做的事克制但够用:从本插件自己的命令里挑几条,排序、改名、选作用范围
// (文件 / 文件夹 / 两者),保存后出现在文件树右键菜单的末尾。
// 不做「隐藏原生命令」「缎带按钮」「状态栏按钮」—— 那些要么依赖 Obsidian 的 UI 宿主,
// 要么需要改写思源的菜单树,收益不抵风险。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import type {CustomMenuItem} from "../types";
import {saveConfig} from "../utils/config";
import {listPluginCommands, rankCommands, type PluginCommandInfo} from "../utils/command-registry";

const SCOPE_LABELS: Record<CustomMenuItem["scope"], string> = {
    all: "文件与文件夹",
    file: "仅文件",
    dir: "仅文件夹",
};

export function openCustomMenuEditor(plugin: Plugin | any): void {
    const items: CustomMenuItem[] = (Array.isArray(plugin?.config?.customMenuItems) ? plugin.config.customMenuItems : [])
        .map((item: CustomMenuItem) => ({...item}));

    const dialog = new Dialog({
        title: "自定义右键菜单",
        content: `<div class="b3-dialog__content syfe-cmenu">
            <div class="syfe-cmenu__hint">从本插件的命令里挑几条，追加到文件树右键菜单末尾。命令以后被删掉时，这一项会自动隐藏。</div>
            <div class="syfe-cmenu__list"></div>
            <div class="syfe-cmenu__foot">
                <button class="b3-button b3-button--outline syfe-cmenu__add">添加命令…</button>
                <span class="syfe-cmenu__count"></span>
            </div>
        </div>`,
        width: "640px",
    });

    const listEl = dialog.element.querySelector(".syfe-cmenu__list") as HTMLElement;
    const countEl = dialog.element.querySelector(".syfe-cmenu__count") as HTMLElement;
    const commands = listPluginCommands(plugin);
    const commandMap = new Map(commands.map(cmd => [cmd.langKey, cmd]));

    const commit = async () => {
        plugin.config.customMenuItems = items;
        await saveConfig(plugin, plugin.config);
    };

    const render = () => {
        countEl.textContent = items.length ? `共 ${items.length} 项` : "";
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-cmenu__empty">还没有自定义项。点下面的「添加命令…」挑一个。</div>`;
            return;
        }
        listEl.innerHTML = items.map((item, idx) => {
            const cmd = commandMap.get(item.command);
            const missing = !cmd;
            return `<div class="syfe-cmenu__row${missing ? " is-missing" : ""}" data-idx="${idx}">
                <input class="b3-text-field syfe-cmenu__label" data-role="label" value="${escapeAttr(item.label || "")}"
                    placeholder="${escapeAttr(cmd ? cmd.name : "命令已不存在")}">
                <select class="b3-select syfe-cmenu__scope" data-role="scope">
                    ${(Object.keys(SCOPE_LABELS) as CustomMenuItem["scope"][]).map(scope =>
                        `<option value="${scope}"${item.scope === scope ? " selected" : ""}>${SCOPE_LABELS[scope]}</option>`).join("")}
                </select>
                <span class="syfe-cmenu__cmd" title="${escapeAttr(item.command)}">${escapeHtml(missing ? "⚠ " + item.command : item.command)}</span>
                <button class="b3-button b3-button--text syfe-cmenu__btn" data-role="up" ${idx === 0 ? "disabled" : ""}>↑</button>
                <button class="b3-button b3-button--text syfe-cmenu__btn" data-role="down" ${idx === items.length - 1 ? "disabled" : ""}>↓</button>
                <button class="b3-button b3-button--text syfe-cmenu__btn syfe-cmenu__del" data-role="del">×</button>
            </div>`;
        }).join("");
    };

    listEl.addEventListener("input", (e: Event) => {
        const target = e.target as HTMLElement;
        if (target?.dataset?.role !== "label") return;
        const row = target.closest(".syfe-cmenu__row") as HTMLElement | null;
        const idx = parseInt(row?.dataset.idx || "-1", 10);
        if (idx < 0 || !items[idx]) return;
        items[idx].label = (target as HTMLInputElement).value;
        void commit();
    });
    listEl.addEventListener("change", (e: Event) => {
        const target = e.target as HTMLElement;
        if (target?.dataset?.role !== "scope") return;
        const row = target.closest(".syfe-cmenu__row") as HTMLElement | null;
        const idx = parseInt(row?.dataset.idx || "-1", 10);
        if (idx < 0 || !items[idx]) return;
        items[idx].scope = (target as HTMLSelectElement).value as CustomMenuItem["scope"];
        void commit();
    });
    listEl.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement)?.closest("[data-role]") as HTMLElement | null;
        if (!btn) return;
        const role = btn.dataset.role;
        const row = btn.closest(".syfe-cmenu__row") as HTMLElement | null;
        const idx = parseInt(row?.dataset.idx || "-1", 10);
        if (idx < 0 || !items[idx]) return;
        if (role === "up" && idx > 0) {
            [items[idx - 1], items[idx]] = [items[idx], items[idx - 1]];
        } else if (role === "down" && idx < items.length - 1) {
            [items[idx + 1], items[idx]] = [items[idx], items[idx + 1]];
        } else if (role === "del") {
            items.splice(idx, 1);
        } else {
            return;
        }
        void commit();
        render();
    });

    (dialog.element.querySelector(".syfe-cmenu__add") as HTMLButtonElement).addEventListener("click", () => {
        openCommandPicker(commands, (cmd) => {
            if (items.some(item => item.command === cmd.langKey)) {
                showMessage(`「${cmd.name}」已经在列表里了`, 2500, "info");
                return;
            }
            items.push({
                id: `cm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                command: cmd.langKey,
                label: "",
                scope: "all",
            });
            void commit();
            render();
        });
    });

    render();
}

// 命令选择器:搜索框 + 列表,点一条就回调
function openCommandPicker(commands: PluginCommandInfo[], onPick: (cmd: PluginCommandInfo) => void): void {
    const picker = new Dialog({
        title: "选择命令",
        content: `<div class="b3-dialog__content syfe-cmenu-pick">
            <input class="b3-text-field fn__block syfe-cmenu-pick__input" placeholder="搜索命令…">
            <div class="syfe-cmenu-pick__list"></div>
        </div>`,
        width: "520px",
    });
    const inputEl = picker.element.querySelector(".syfe-cmenu-pick__input") as HTMLInputElement;
    const listEl = picker.element.querySelector(".syfe-cmenu-pick__list") as HTMLElement;

    let matched: PluginCommandInfo[] = [];

    const render = () => {
        matched = rankCommands(commands, inputEl.value).slice(0, 60);
        if (!matched.length) {
            listEl.innerHTML = `<div class="syfe-cmenu-pick__empty">没有匹配的命令</div>`;
            return;
        }
        listEl.innerHTML = matched.map((cmd, idx) => `
            <div class="syfe-cmenu-pick__row" data-idx="${idx}">
                <span>${escapeHtml(cmd.name)}</span>
                ${cmd.hotkey ? `<span class="syfe-palette__hotkey">${escapeHtml(cmd.hotkey)}</span>` : ""}
            </div>`).join("");
    };

    inputEl.addEventListener("input", render);
    inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            const first = matched[0];
            if (first) {
                e.preventDefault();
                picker.destroy();
                onPick(first);
            }
        }
    });
    listEl.addEventListener("click", (e: MouseEvent) => {
        const row = (e.target as HTMLElement)?.closest(".syfe-cmenu-pick__row") as HTMLElement | null;
        if (!row) return;
        const idx = parseInt(row.dataset.idx || "-1", 10);
        const cmd = matched[idx];
        if (!cmd) return;
        picker.destroy();
        onPick(cmd);
    });

    render();
    setTimeout(() => inputEl.focus(), 40);
}

function escapeHtml(text: string): string {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
    return escapeHtml(text).replace(/"/g, "&quot;");
}
