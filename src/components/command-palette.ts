// 命令面板(Obsidian Commander 核心子集:把命令从设置页拉到随手可用的地方)。
//
// 思源自带的设置里能搜命令,但要先进设置、切到快捷键页、再慢慢找。
// 这里给一个随叫随到的列表:输入几个字母就按模糊得分排好,回车直接跑。
// 只列本插件注册的命令 —— 不去碰思源内置命令,免得跟着内核版本漂。
// 额外提供 Commander 风格的收藏置顶与最近使用(空查询时置顶/最近排在最前)。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    listPluginCommands,
    rankCommands,
    runPluginCommand,
    type PluginCommandInfo,
} from "../utils/command-registry";
import {loadLocalStateJson, saveLocalStateJson} from "../utils/local-state";

const PREFS_FILE = "command-palette.json";
const MAX_RECENT = 12;

interface PalettePrefs {
    pinned: string[];
    recent: string[];
    hidden: string[];
}

function uniqueStrings(value: unknown, limit = 200): string[] {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== "string") continue;
        const key = item.trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
        if (out.length >= limit) break;
    }
    return out;
}

async function loadPrefs(): Promise<PalettePrefs> {
    try {
        const raw = await loadLocalStateJson<any>(PREFS_FILE);
        return {
            pinned: uniqueStrings(raw?.pinned),
            recent: uniqueStrings(raw?.recent, MAX_RECENT),
            hidden: uniqueStrings(raw?.hidden),
        };
    } catch {
        return {pinned: [], recent: [], hidden: []};
    }
}

function savePrefs(prefs: PalettePrefs): void {
    void saveLocalStateJson(PREFS_FILE, {
        pinned: prefs.pinned,
        recent: prefs.recent.slice(0, MAX_RECENT),
        hidden: prefs.hidden,
    }).catch(() => {
        // 收藏/最近/隐藏记录是便利功能，写失败不影响命令执行
    });
}

export async function openCommandPalette(plugin: Plugin | any): Promise<void> {
    const all = listPluginCommands(plugin);
    const knownKeys = new Set(all.map(cmd => cmd.langKey));
    const prefs = await loadPrefs();
    prefs.pinned = prefs.pinned.filter(key => knownKeys.has(key));
    prefs.recent = prefs.recent.filter(key => knownKeys.has(key));
    prefs.hidden = prefs.hidden.filter(key => knownKeys.has(key));
    let showHidden = false;
    let filtered = all.slice();
    let active = 0;

    const dialog = new Dialog({
        title: "命令面板",
        content: `<div class="b3-dialog__content syfe-palette">
            <input class="b3-text-field fn__block syfe-palette__input" placeholder="输入命令名，回车执行（↑↓ 选择，Esc 关闭；点 ☆ 置顶）">
            <div class="syfe-palette__meta"><span class="syfe-palette__meta-text"></span><button type="button" class="syfe-palette__hidden-toggle" hidden></button></div>
            <div class="syfe-palette__list"></div>
        </div>`,
        width: "580px",
    });

    const inputEl = dialog.element.querySelector(".syfe-palette__input") as HTMLInputElement;
    const listEl = dialog.element.querySelector(".syfe-palette__list") as HTMLElement;
    const metaTextEl = dialog.element.querySelector(".syfe-palette__meta-text") as HTMLElement;
    const hiddenToggleEl = dialog.element.querySelector(".syfe-palette__hidden-toggle") as HTMLButtonElement;

    const isPinned = (langKey: string) => prefs.pinned.includes(langKey);
    const isHidden = (langKey: string) => prefs.hidden.includes(langKey);

    /** 空查询:置顶 -> 最近使用 -> 其余注册顺序；有查询:匹配结果里置顶命令优先。 */
    const orderResults = (query: string): PluginCommandInfo[] => {
        const pool = showHidden ? all : all.filter(cmd => !isHidden(cmd.langKey));
        const ranked = rankCommands(pool, query);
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
            return `
            <div class="syfe-palette__row${idx === active ? " is-active" : ""}${hidden ? " is-hidden-command" : ""}" data-idx="${idx}">
                <span class="syfe-palette__name">${escapeHtml(cmd.name)}</span>
                <span class="syfe-palette__right">
                    ${cmd.hotkey ? `<span class="syfe-palette__hotkey">${escapeHtml(cmd.hotkey)}</span>` : ""}
                    <button class="syfe-palette__hide" data-hide="${escapeHtml(cmd.langKey)}" title="${hidden ? "恢复显示命令" : "从命令面板隐藏"}">${hidden ? "恢复" : "隐藏"}</button>
                    <button class="syfe-palette__pin${pinned ? " is-pinned" : ""}" data-pin="${escapeHtml(cmd.langKey)}" title="${pinned ? "取消置顶" : "置顶命令"}">${pinned ? "★" : "☆"}</button>
                </span>
            </div>`;
        }).join("");
        const prefsNote = prefs.pinned.length || prefs.recent.length || hiddenCount
            ? ` · 置顶 ${prefs.pinned.length} · 最近 ${prefs.recent.length}${hiddenCount ? ` · 隐藏 ${hiddenCount}` : ""}`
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
        savePrefs(prefs);
    };

    const togglePin = (langKey: string) => {
        if (!langKey) return;
        if (isPinned(langKey)) prefs.pinned = prefs.pinned.filter(key => key !== langKey);
        else prefs.pinned = [...prefs.pinned, langKey];
        savePrefs(prefs);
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
        savePrefs(prefs);
        applyFilter();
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

    applyFilter();
    setTimeout(() => inputEl.focus(), 40);
}

function escapeHtml(text: string): string {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}