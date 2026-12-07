// 命令面板(Obsidian Commander 核心子集:把命令从设置页拉到随手可用的地方)。
//
// 思源自带的设置里能搜命令,但要先进设置、切到快捷键页、再慢慢找。
// 这里给一个随叫随到的列表:输入几个字母就按模糊得分排好,回车直接跑。
// 只列本插件注册的命令 —— 不去碰思源内置命令,免得跟着内核版本漂。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    listPluginCommands,
    rankCommands,
    runPluginCommand,
    type PluginCommandInfo,
} from "../utils/command-registry";

export function openCommandPalette(plugin: Plugin | any): void {
    const all = listPluginCommands(plugin);
    let filtered = all.slice();
    let active = 0;

    const dialog = new Dialog({
        title: "命令面板",
        content: `<div class="b3-dialog__content syfe-palette">
            <input class="b3-text-field fn__block syfe-palette__input" placeholder="输入命令名，回车执行（↑↓ 选择，Esc 关闭）">
            <div class="syfe-palette__meta"></div>
            <div class="syfe-palette__list"></div>
        </div>`,
        width: "560px",
    });

    const inputEl = dialog.element.querySelector(".syfe-palette__input") as HTMLInputElement;
    const listEl = dialog.element.querySelector(".syfe-palette__list") as HTMLElement;
    const metaEl = dialog.element.querySelector(".syfe-palette__meta") as HTMLElement;

    const render = () => {
        if (!filtered.length) {
            listEl.innerHTML = `<div class="syfe-palette__empty">没有匹配的命令</div>`;
            metaEl.textContent = `共 ${all.length} 条命令`;
            return;
        }
        active = Math.max(0, Math.min(active, filtered.length - 1));
        // 列表最多渲染 50 行:命令上百条时全渲染会让输入变卡
        const shown = filtered.slice(0, 50);
        listEl.innerHTML = shown.map((cmd, idx) => `
            <div class="syfe-palette__row${idx === active ? " is-active" : ""}" data-idx="${idx}">
                <span class="syfe-palette__name">${escapeHtml(cmd.name)}</span>
                ${cmd.hotkey ? `<span class="syfe-palette__hotkey">${escapeHtml(cmd.hotkey)}</span>` : ""}
            </div>`).join("");
        metaEl.textContent = filtered.length === all.length
            ? `共 ${all.length} 条命令`
            : `匹配 ${filtered.length} / ${all.length} 条${filtered.length > shown.length ? "（只显示前 50）" : ""}`;
        const activeEl = listEl.querySelector(".syfe-palette__row.is-active") as HTMLElement;
        activeEl?.scrollIntoView({block: "nearest"});
    };

    const run = async (cmd: PluginCommandInfo | undefined) => {
        if (!cmd) return;
        dialog.destroy();
        const ok = await runPluginCommand(plugin, cmd.langKey);
        if (!ok) showMessage(`命令「${cmd.name}」不可执行`, 3000, "error");
    };

    const applyFilter = () => {
        filtered = rankCommands(all, inputEl.value);
        active = 0;
        render();
    };

    inputEl.addEventListener("input", applyFilter);
    inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "ArrowDown") {
            e.preventDefault();
            active = Math.min(active + 1, Math.min(filtered.length, 50) - 1);
            render();
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            active = Math.max(active - 1, 0);
            render();
        } else if (e.key === "Enter") {
            e.preventDefault();
            void run(filtered[active]);
        } else if (e.key === "Escape") {
            e.preventDefault();
            dialog.destroy();
        }
    });
    listEl.addEventListener("click", (e: MouseEvent) => {
        const row = (e.target as HTMLElement)?.closest(".syfe-palette__row") as HTMLElement | null;
        if (!row) return;
        const idx = parseInt(row.dataset.idx || "-1", 10);
        void run(filtered[idx]);
    });

    applyFilter();
    setTimeout(() => inputEl.focus(), 40);
}

function escapeHtml(text: string): string {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
