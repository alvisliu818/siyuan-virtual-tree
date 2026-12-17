// 配置方案对话框。
import {Dialog, showMessage} from "siyuan";
import {saveConfig} from "../utils/config";
import {
    addProfile,
    exportProfileJson,
    loadConfigProfiles,
    parseImportedProfile,
    removeProfile,
    renameProfile,
    saveConfigProfiles,
    snapshotConfig,
    updateProfileConfig,
    type ConfigProfile,
    type ConfigProfilesStore,
} from "../utils/config-profiles";
import {copyText} from "./file-tree";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function fmtTime(ms: number): string {
    try {
        return new Date(ms).toLocaleString("zh-CN", {hour12: false});
    } catch {
        return "—";
    }
}

export async function openConfigProfilesDialog(plugin: any): Promise<void> {
    let store: ConfigProfilesStore = await loadConfigProfiles(plugin);

    const dialog = new Dialog({
        title: "配置方案（多套插件配置快照）",
        width: "760px",
        height: "620px",
        content: `<div class="b3-dialog__content syfe-cfgprof">
            <div class="syfe-cfgprof__hint">一套方案保存当前插件的整份主配置（编辑器、同步、planner、界面等设置）。应用前会自动把当前配置备份为「切换前备份」方案；不改动思源全局设置和其他插件。</div>
            <div class="syfe-cfgprof__bar">
                <input class="b3-text-field fn__flex-1" data-role="new-name" placeholder="新方案名称，例如：写作模式" />
                <button class="b3-button" data-act="save-new">保存当前配置为新方案</button>
                <button class="b3-button b3-button--outline" data-act="export">导出当前配置</button>
            </div>
            <div class="syfe-cfgprof__list" data-role="list"></div>
            <div class="syfe-cfgprof__import">
                <div class="syfe-cfgprof__label">导入 JSON（支持 {"{name, config}"} 或整份配置对象）</div>
                <textarea class="b3-text-field syfe-cfgprof__textarea" data-role="import-json" placeholder="粘贴配置方案 JSON…"></textarea>
                <div class="syfe-cfgprof__actions">
                    <button class="b3-button b3-button--outline" data-act="import">从 JSON 新建方案</button>
                    <span class="syfe-cfgprof__status" data-role="status"></span>
                </div>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const listEl = q<HTMLElement>('[data-role="list"]');
    const nameEl = q<HTMLInputElement>('[data-role="new-name"]');
    const importEl = q<HTMLTextAreaElement>('[data-role="import-json"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');

    const persist = async () => {
        try {
            await saveConfigProfiles(plugin, store);
        } catch (e) {
            showMessage(`保存方案列表失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    const applyProfile = async (profile: ConfigProfile) => {
        try {
            const backup = store.profiles.find(p => p.name === "切换前备份");
            const current = snapshotConfig(plugin);
            if (backup) {
                backup.config = current;
                backup.updatedAt = Date.now();
            } else {
                addProfile(store, "切换前备份", current);
            }
            await saveConfig(plugin, profile.config as any);
            plugin.config = JSON.parse(JSON.stringify(profile.config));
            store.activeId = profile.id;
            await persist();
            try {
                plugin.refreshThemeSettingUI?.();
            } catch {
                // 主题刷新失败不影响配置落盘
            }
            render();
            statusEl.textContent = `已应用方案「${profile.name}」；部分界面设置重新打开页签或刷新界面后生效`;
            showMessage(`已切换到配置方案：${profile.name}`, 3500, "info");
        } catch (e) {
            showMessage(`应用失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    };

    const render = () => {
        listEl.innerHTML = "";
        if (!store.profiles.length) {
            listEl.innerHTML = `<div class="syfe-cfgprof__empty">还没有配置方案。填一个名称后点「保存当前配置为新方案」开始。</div>`;
            return;
        }
        for (const profile of store.profiles) {
            const row = document.createElement("div");
            row.className = "syfe-cfgprof__row" + (profile.id === store.activeId ? " syfe-cfgprof__row--active" : "");
            const keyCount = Object.keys(profile.config || {}).length;
            row.innerHTML = `<div class="syfe-cfgprof__main">
                    <input class="b3-text-field syfe-cfgprof__name" value="${esc(profile.name)}" data-role="name" />
                    <div class="syfe-cfgprof__meta">${keyCount} 项配置 · 更新于 ${esc(fmtTime(profile.updatedAt))}${profile.id === store.activeId ? " · 当前方案" : ""}</div>
                </div>
                <div class="syfe-cfgprof__rowbtns">
                    <button class="b3-button" data-act="apply">应用</button>
                    <button class="b3-button b3-button--outline" data-act="overwrite">覆盖</button>
                    <button class="b3-button b3-button--text" data-act="copy">复制 JSON</button>
                    <button class="b3-button b3-button--text" data-act="del">删除</button>
                </div>`;
            const nameInput = row.querySelector('[data-role="name"]') as HTMLInputElement;
            nameInput.addEventListener("change", async () => {
                if (renameProfile(store, profile.id, nameInput.value)) {
                    await persist();
                    render();
                } else {
                    nameInput.value = profile.name;
                }
            });
            row.querySelector('[data-act="apply"]')?.addEventListener("click", () => void applyProfile(profile));
            row.querySelector('[data-act="overwrite"]')?.addEventListener("click", async () => {
                updateProfileConfig(store, profile.id, snapshotConfig(plugin));
                await persist();
                render();
                statusEl.textContent = `已用当前配置覆盖「${profile.name}」`;
                showMessage(`已覆盖方案：${profile.name}`, 3000, "info");
            });
            row.querySelector('[data-act="copy"]')?.addEventListener("click", async () => {
                await copyText(exportProfileJson(profile.name, profile.config));
                showMessage("已复制方案 JSON", 2500, "info");
            });
            row.querySelector('[data-act="del"]')?.addEventListener("click", async () => {
                if (!window.confirm(`删除配置方案「${profile.name}」？`)) return;
                removeProfile(store, profile.id);
                await persist();
                render();
            });
            listEl.appendChild(row);
        }
    };

    q<HTMLButtonElement>('[data-act="save-new"]').addEventListener("click", async () => {
        const name = nameEl.value.trim() || `方案 ${store.profiles.length + 1}`;
        const profile = addProfile(store, name, snapshotConfig(plugin));
        store.activeId = profile.id;
        await persist();
        nameEl.value = "";
        render();
        statusEl.textContent = `已保存方案「${profile.name}」`;
    });
    q<HTMLButtonElement>('[data-act="export"]').addEventListener("click", async () => {
        const name = (store.profiles.find(p => p.id === store.activeId)?.name) || "当前配置";
        await copyText(exportProfileJson(name, snapshotConfig(plugin)));
        statusEl.textContent = "已复制当前配置 JSON（可直接粘贴到下方导入或保存到文件）";
    });
    q<HTMLButtonElement>('[data-act="import"]').addEventListener("click", async () => {
        const parsed = parseImportedProfile(importEl.value.trim());
        if (!parsed) {
            showMessage("JSON 解析失败或格式不正确", 4000, "error");
            return;
        }
        const profile = addProfile(store, parsed.name, parsed.config);
        await persist();
        importEl.value = "";
        render();
        statusEl.textContent = `已从 JSON 新建方案「${profile.name}」`;
    });

    render();
}