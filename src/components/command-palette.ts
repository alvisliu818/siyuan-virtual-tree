// 命令面板(Obsidian Commander 核心子集:把命令从设置页拉到随手可用的地方)。
//
// 思源自带的设置里能搜命令,但要先进设置、切到快捷键页、再慢慢找。
// 这里给一个随叫随到的列表:输入几个字母就按模糊得分排好,回车直接跑。
// 只列本插件注册的命令 —— 不去碰思源内置命令,免得跟着内核版本漂。
// 额外提供 Commander 风格的收藏置顶、最近使用、隐藏管理、自定义快捷键与别名。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    listPluginCommands,
    rankCommands,
    runPluginCommand,
    type PluginCommandInfo,
} from "../utils/command-registry";
import {
    MAX_RECENT,
    commandHotkeyConflict,
    loadPalettePrefs,
    reloadCommandHotkeys,
    savePalettePrefs,
    type PalettePrefs,
} from "../utils/command-hotkeys";
import {hotkeyFromEvent, normalizeHotkeyText} from "../utils/hotkey";
import {openMacroManagerDialog} from "./macro-manager-dialog";

export async function openCommandPalette(plugin: Plugin | any): Promise<void> {
    let all = listPluginCommands(plugin);
    let knownKeys = new Set(all.map(cmd => cmd.langKey));
    let prefs: PalettePrefs = await loadPalettePrefs();
    prefs.pinned = prefs.pinned.filter(key => knownKeys.has(key));
    prefs.recent = prefs.recent.filter(key => knownKeys.has(key));
    prefs.hidden = prefs.hidden.filter(key => knownKeys.has(key));
    for (const key of Object.keys(prefs.hotkeys)) {
        if (!knownKeys.has(key)) delete prefs.hotkeys[key];
    }
    for (const key of Object.keys(prefs.aliases)) {
        if (!knownKeys.has(key)) delete prefs.aliases[key];
    }
    let showHidden = false;
    let showBindings = false;
    let filtered = all.slice();
    let active = 0;

    const dialog = new Dialog({
        title: "命令面板",
        content: `<div class="b3-dialog__content syfe-palette">
            <input class="b3-text-field fn__block syfe-palette__input" placeholder="输入命令名或别名，回车执行（↑↓ 选择，Esc 关闭；点 ☆ 置顶）">
            <div class="syfe-palette__meta">
                <span class="syfe-palette__meta-text"></span>
                <button type="button" class="syfe-palette__hidden-toggle syfe-palette__macros-btn" data-act="open-macros">宏管理</button>
                <button type="button" class="syfe-palette__hidden-toggle syfe-palette__bindings-toggle" data-act="toggle-bindings">快捷键/别名</button>
                <button type="button" class="syfe-palette__hidden-toggle" hidden></button>
            </div>
            <div class="syfe-palette__bindpanel" data-role="bindpanel" hidden>
                <div class="syfe-palette__bindrow">
                    <select class="b3-select fn__flex-1" data-role="bind-command"></select>
                    <input class="b3-text-field fn__flex-1" data-role="bind-alias" placeholder="别名（逗号分隔，供搜索，可留空）" />
                </div>
                <div class="syfe-palette__bindrow">
                    <input class="b3-text-field fn__flex-1" data-role="bind-hotkey" readonly placeholder="点击后按下组合键（如 Ctrl+Alt+P）；Backspace 清空" />
                    <button type="button" class="b3-button b3-button--outline" data-act="bind-clear">清除快捷键</button>
                    <button type="button" class="b3-button" data-act="bind-save">保存</button>
                    <button type="button" class="b3-button b3-button--text" data-act="bind-close">关闭</button>
                </div>
                <div class="syfe-palette__bindhint" data-role="bind-hint">快捷键只绑定本插件命令；不带 Ctrl/Alt/Meta 的快捷键在输入框/编辑器内不抢键。</div>
            </div>
            <div class="syfe-palette__list"></div>
        </div>`,
        width: "640px",
    });

    const inputEl = dialog.element.querySelector(".syfe-palette__input") as HTMLInputElement;
    const listEl = dialog.element.querySelector(".syfe-palette__list") as HTMLElement;
    const metaTextEl = dialog.element.querySelector(".syfe-palette__meta-text") as HTMLElement;
    const hiddenToggleEl = dialog.element.querySelector(".syfe-palette__hidden-toggle:not(.syfe-palette__bindings-toggle)") as HTMLButtonElement;
    const bindPanelEl = dialog.element.querySelector('[data-role="bindpanel"]') as HTMLElement;
    const bindCommandEl = dialog.element.querySelector('[data-role="bind-command"]') as HTMLSelectElement;
    const bindAliasEl = dialog.element.querySelector('[data-role="bind-alias"]') as HTMLInputElement;
    const bindHotkeyEl = dialog.element.querySelector('[data-role="bind-hotkey"]') as HTMLInputElement;
    const bindHintEl = dialog.element.querySelector('[data-role="bind-hint"]') as HTMLElement;

    const populateBindSelect = () => {
        const sortedForSelect = all.slice().sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
        const previous = bindCommandEl.value;
        bindCommandEl.innerHTML = sortedForSelect
            .map(cmd => `<option value="${escapeAttr(cmd.langKey)}">${escapeHtml(cmd.name)}</option>`)
            .join("");
        if (previous && sortedForSelect.some(cmd => cmd.langKey === previous)) bindCommandEl.value = previous;
    };
    populateBindSelect();

    const isPinned = (langKey: string) => prefs.pinned.includes(langKey);
    const isHidden = (langKey: string) => prefs.hidden.includes(langKey);
    const customHotkeyOf = (langKey: string) => prefs.hotkeys[langKey] || "";
    const effectiveHotkey = (cmd: PluginCommandInfo) => customHotkeyOf(cmd.langKey) || cmd.hotkey;

    const syncBindInputs = (langKey?: string) => {
        const key = langKey || bindCommandEl.value || all[0]?.langKey || "";
        if (!key) return;
        bindCommandEl.value = key;
        bindAliasEl.value = prefs.aliases[key] || "";
        bindHotkeyEl.value = prefs.hotkeys[key] || "";
    };

    const setBindHint = (text: string, tone: "info" | "error" = "info") => {
        bindHintEl.textContent = text;
        bindHintEl.classList.toggle("is-error", tone === "error");
    };

    const openBindPanel = (langKey?: string) => {
        showBindings = true;
        bindPanelEl.hidden = false;
        syncBindInputs(langKey);
        setBindHint("快捷键只绑定本插件命令；不带 Ctrl/Alt/Meta 的快捷键在输入框/编辑器内不抢键。");
        setTimeout(() => bindHotkeyEl.focus(), 30);
    };

    /** 空查询:置顶 -> 最近使用 -> 其余注册顺序；有查询:匹配结果里置顶命令优先。 */
    const orderResults = (query: string): PluginCommandInfo[] => {
        const pool = showHidden ? all : all.filter(cmd => !isHidden(cmd.langKey));
        const ranked = rankCommands(pool, query, prefs.aliases);
        if (!query.trim()) {
            const byKey = new Map(pool.map(cmd => [cmd.langKey, cmd]));
            const out: PluginCommandInfo[] = [];
            const used = new Set<string>();
            for (const key of prefs.pinned) {
                const cmd = byKey.get(key);
                if (!cmd || used.has(key)) continue;
                used.add(key);
                out.push(cmd);
            }
            for (const key of prefs.recent) {
                const cmd = byKey.get(key);
                if (!cmd || used.has(key)) continue;
                used.add(key);
                out.push(cmd);
            }
            for (const cmd of pool) {
                if (used.has(cmd.langKey)) continue;
                used.add(cmd.langKey);
                out.push(cmd);
            }
            return out;
        }
        const pinnedSet = new Set(prefs.pinned);
        return [
            ...ranked.filter(cmd => pinnedSet.has(cmd.langKey)),
            ...ranked.filter(cmd => !pinnedSet.has(cmd.langKey)),
        ];
    };

    const render = () => {
        const hiddenCount = prefs.hidden.length;
        const poolSize = showHidden ? all.length : all.length - hiddenCount;
        if (!filtered.length) {
            listEl.innerHTML = `<div class="syfe-palette__empty">${poolSize === 0 ? "所有命令都已隐藏，可点下方按钮恢复" : "没有匹配的命令"}</div>`;
            metaTextEl.textContent = `共 ${poolSize} 条命令`;
            hiddenToggleEl.hidden = hiddenCount === 0 && !showHidden;
            hiddenToggleEl.textContent = showHidden ? `收起已隐藏 (${hiddenCount})` : `管理已隐藏 (${hiddenCount})`;
            return;
        }
        active = Math.max(0, Math.min(active, filtered.length - 1));
        // 列表最多渲染 50 行:命令上百条时全渲染会让输入变卡
        const shown = filtered.slice(0, 50);
        listEl.innerHTML = shown.map((cmd, idx) => {
            const pinned = isPinned(cmd.langKey);
            const hidden = isHidden(cmd.langKey);
            const isCustomHotkey = !!customHotkeyOf(cmd.langKey);
            const hk = effectiveHotkey(cmd);
            const alias = prefs.aliases[cmd.langKey] || "";
            return `
            <div class="syfe-palette__row${idx === active ? " is-active" : ""}${hidden ? " is-hidden-command" : ""}" data-idx="${idx}">
                <span class="syfe-palette__name">${escapeHtml(cmd.name)}${alias ? `<span class="syfe-palette__alias">${escapeHtml(alias)}</span>` : ""}</span>
                <span class="syfe-palette__right">
                    ${hk ? `<span class="syfe-palette__hotkey${isCustomHotkey ? " is-custom" : ""}">${escapeHtml(hk)}</span>` : ""}
                    <button class="syfe-palette__bind" data-bind="${escapeAttr(cmd.langKey)}" title="设置自定义快捷键 / 别名">⌨</button>
                    <button class="syfe-palette__hide" data-hide="${escapeAttr(cmd.langKey)}" title="${hidden ? "恢复显示命令" : "从命令面板隐藏"}">${hidden ? "恢复" : "隐藏"}</button>
                    <button class="syfe-palette__pin${pinned ? " is-pinned" : ""}" data-pin="${escapeAttr(cmd.langKey)}" title="${pinned ? "取消置顶" : "置顶命令"}">${pinned ? "★" : "☆"}</button>
                </span>
            </div>`;
        }).join("");
        const customHotkeys = Object.keys(prefs.hotkeys).length;
        const prefsNote = prefs.pinned.length || prefs.recent.length || hiddenCount || customHotkeys
            ? ` · 置顶 ${prefs.pinned.length} · 最近 ${prefs.recent.length}${hiddenCount ? ` · 隐藏 ${hiddenCount}` : ""}${customHotkeys ? ` · 自定义快捷键 ${customHotkeys}` : ""}`
            : "";
        metaTextEl.textContent = filtered.length === poolSize
            ? `共 ${poolSize} 条命令${prefsNote}`
            : `匹配 ${filtered.length} / ${poolSize} 条${filtered.length > shown.length ? "（只显示前 50）" : ""}`;
        hiddenToggleEl.hidden = hiddenCount === 0 && !showHidden;
        hiddenToggleEl.textContent = showHidden ? `收起已隐藏 (${hiddenCount})` : `管理已隐藏 (${hiddenCount})`;
        const activeEl = listEl.querySelector(".syfe-palette__row.is-active") as HTMLElement;
        activeEl?.scrollIntoView({block: "nearest"});
    };

    const recordRecent = (langKey: string) => {
        prefs.recent = [langKey, ...prefs.recent.filter(key => key !== langKey)].slice(0, MAX_RECENT);
        savePalettePrefs(prefs);
    };

    const togglePin = (langKey: string) => {
        if (!langKey) return;
        if (isPinned(langKey)) prefs.pinned = prefs.pinned.filter(key => key !== langKey);
        else prefs.pinned = [...prefs.pinned, langKey];
        savePalettePrefs(prefs);
        applyFilter();
    };

    const toggleHidden = (langKey: string) => {
        if (!langKey) return;
        if (isHidden(langKey)) {
            prefs.hidden = prefs.hidden.filter(key => key !== langKey);
        } else {
            prefs.hidden = [...prefs.hidden, langKey];
            prefs.pinned = prefs.pinned.filter(key => key !== langKey);
        }
        savePalettePrefs(prefs);
        applyFilter();
    };

    const saveBinding = () => {
        const langKey = bindCommandEl.value;
        if (!langKey) return;
        const alias = bindAliasEl.value.replace(/\s+/g, " ").trim();
        const rawHotkey = bindHotkeyEl.value.trim();
        const hotkey = normalizeHotkeyText(rawHotkey);
        if (rawHotkey && !hotkey) {
            setBindHint("快捷键格式无法识别，请使用 Ctrl+Alt+P 这类组合", "error");
            return;
        }
        if (hotkey) {
            const conflict = commandHotkeyConflict(prefs, all, langKey, hotkey);
            if (conflict) {
                setBindHint(`与命令「${conflict.name}」的快捷键 ${hotkey} 冲突，未保存`, "error");
                return;
            }
        }
        if (alias) prefs.aliases[langKey] = alias;
        else delete prefs.aliases[langKey];
        if (hotkey) prefs.hotkeys[langKey] = hotkey;
        else delete prefs.hotkeys[langKey];
        void savePalettePrefs(prefs).then(() => reloadCommandHotkeys(plugin));
        applyFilter();
        syncBindInputs(langKey);
        const bare = !!hotkey && !/(Ctrl|Alt|Meta)\+/.test(hotkey);
        setBindHint(
            hotkey
                ? `已保存：${hotkey}${bare ? "（无 Ctrl/Alt/Meta，在输入框/编辑器内不触发）" : ""}`
                : "已保存（该命令无自定义快捷键）",
            "info",
        );
    };

    const run = async (cmd: PluginCommandInfo | undefined) => {
        if (!cmd) return;
        recordRecent(cmd.langKey);
        dialog.destroy();
        const ok = await runPluginCommand(plugin, cmd.langKey);
        if (!ok) showMessage(`命令「${cmd.name}」不可执行`, 3000, "error");
    };

    const applyFilter = () => {
        filtered = orderResults(inputEl.value);
        active = 0;
        render();
    };

    const refreshAfterMacroEdit = async () => {
        all = listPluginCommands(plugin);
        knownKeys = new Set(all.map(cmd => cmd.langKey));
        const fresh = await loadPalettePrefs();
        fresh.pinned = fresh.pinned.filter(key => knownKeys.has(key));
        fresh.recent = fresh.recent.filter(key => knownKeys.has(key));
        fresh.hidden = fresh.hidden.filter(key => knownKeys.has(key));
        for (const key of Object.keys(fresh.hotkeys)) {
            if (!knownKeys.has(key)) delete fresh.hotkeys[key];
        }
        for (const key of Object.keys(fresh.aliases)) {
            if (!knownKeys.has(key)) delete fresh.aliases[key];
        }
        prefs = fresh;
        populateBindSelect();
        syncBindInputs();
        applyFilter();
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
        const target = e.target as HTMLElement | null;
        const bindBtn = target?.closest(".syfe-palette__bind") as HTMLElement | null;
        if (bindBtn) {
            e.preventDefault();
            e.stopPropagation();
            openBindPanel(String(bindBtn.dataset.bind || ""));
            return;
        }
        const hideBtn = target?.closest(".syfe-palette__hide") as HTMLElement | null;
        if (hideBtn) {
            e.preventDefault();
            e.stopPropagation();
            toggleHidden(String(hideBtn.dataset.hide || ""));
            return;
        }
        const pinBtn = target?.closest(".syfe-palette__pin") as HTMLElement | null;
        if (pinBtn) {
            e.preventDefault();
            e.stopPropagation();
            togglePin(String(pinBtn.dataset.pin || ""));
            return;
        }
        const row = target?.closest(".syfe-palette__row") as HTMLElement | null;
        if (!row) return;
        const idx = parseInt(row.dataset.idx || "-1", 10);
        void run(filtered[idx]);
    });
    hiddenToggleEl.addEventListener("click", () => {
        showHidden = !showHidden;
        applyFilter();
    });
    (dialog.element.querySelector('[data-act="toggle-bindings"]') as HTMLButtonElement).addEventListener("click", () => {
        if (showBindings) {
            showBindings = false;
            bindPanelEl.hidden = true;
            return;
        }
        const activeRow = filtered[active];
        openBindPanel(activeRow?.langKey);
    });
    bindCommandEl.addEventListener("change", () => {
        syncBindInputs(bindCommandEl.value);
        setBindHint("已切换命令，修改后点「保存」才会生效");
    });
    bindHotkeyEl.addEventListener("keydown", (e: KeyboardEvent) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") {
            bindHotkeyEl.blur();
            return;
        }
        if (e.key === "Backspace" || e.key === "Delete") {
            bindHotkeyEl.value = "";
            setBindHint("快捷键已清空，点「保存」生效");
            return;
        }
        if (e.key === "Tab") {
            bindHotkeyEl.blur();
            return;
        }
        const combo = hotkeyFromEvent(e);
        if (!combo) return;
        bindHotkeyEl.value = combo;
        setBindHint(`已录入 ${combo}，点「保存」生效`);
    });
    bindHotkeyEl.addEventListener("click", () => {
        setBindHint("请直接按下组合键；Backspace/Delete 清空，Esc 退出录入");
    });
    (dialog.element.querySelector('[data-act="bind-clear"]') as HTMLButtonElement).addEventListener("click", () => {
        bindHotkeyEl.value = "";
        saveBinding();
    });
    (dialog.element.querySelector('[data-act="bind-save"]') as HTMLButtonElement).addEventListener("click", saveBinding);
    (dialog.element.querySelector('[data-act="bind-close"]') as HTMLButtonElement).addEventListener("click", () => {
        showBindings = false;
        bindPanelEl.hidden = true;
    });
    (dialog.element.querySelector('[data-act="open-macros"]') as HTMLButtonElement).addEventListener("click", () => {
        void openMacroManagerDialog(plugin, refreshAfterMacroEdit);
    });

    applyFilter();
    setTimeout(() => inputEl.focus(), 40);
}

function escapeHtml(text: string): string {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
    return escapeHtml(text).replace(/"/g, "&quot;");
}