// 配置方案对话框。
// 支持方案描述、复制/重命名/删除、覆盖、编辑方案 JSON、导出 JSON，
// 应用前展示当前配置与目标方案的差异并二次确认。
import {Dialog, showMessage} from "siyuan";
import {saveConfig} from "../utils/config";
import {
    addProfile,
    diffConfigs,
    duplicateProfile,
    exportProfileFullJson,
    loadConfigProfiles,
    parseImportedProfile,
    parseProfileConfigJson,
    removeProfile,
    renameProfile,
    saveConfigProfiles,
    snapshotConfig,
    updateProfileConfig,
    updateProfileDescription,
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

function configSize(config: Record<string, any>): number {
    try {
        return JSON.stringify(config || {}).length;
    } catch {
        return 0;
    }
}

export async function openConfigProfilesDialog(plugin: any): Promise<void> {
    let store: ConfigProfilesStore = await loadConfigProfiles(plugin);
    let editingId = "";
    let pendingApply: ConfigProfile | null = null;

    const dialog = new Dialog({
        title: "配置方案（多套插件配置快照）",
        width: "800px",
        height: "660px",
        content: `<div class="b3-dialog__content syfe-cfgprof">
            <div class="syfe-cfgprof__hint">一套方案保存当前插件的整份主配置（编辑器、同步、planner、界面等设置）。应用前会自动把当前配置备份为「切换前备份」方案，并展示配置差异；不改动思源全局设置和其他插件。</div>
            <div class="syfe-cfgprof__bar">
                <input class="b3-text-field fn__flex-1" data-role="new-name" placeholder="新方案名称，例如：写作模式" />
                <input class="b3-text-field fn__flex-1" data-role="new-desc" placeholder="方案描述（可选）" />
                <button class="b3-button" data-act="save-new">保存当前配置为新方案</button>
                <button class="b3-button b3-button--outline" data-act="export">导出当前配置</button>
            </div>
            <div class="syfe-cfgprof__confirm" data-role="apply-preview" hidden>
                <div class="syfe-cfgprof__confirm-head">
                    <strong data-role="apply-title"></strong>
                    <button class="b3-button b3-button--text" data-act="apply-cancel">取消</button>
                    <button class="b3-button" data-act="apply-confirm">确认应用</button>
                </div>
                <div class="syfe-cfgprof__diff" data-role="apply-diff"></div>
            </div>
            <div class="syfe-cfgprof__list" data-role="list"></div>
            <div class="syfe-cfgprof__import">
                <div class="syfe-cfgprof__label">导入 JSON（支持 {"{name, description?, config}"} 或整份配置对象）</div>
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
    const descEl = q<HTMLInputElement>('[data-role="new-desc"]');
    const importEl = q<HTMLTextAreaElement>('[data-role="import-json"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const previewEl = q<HTMLElement>('[data-role="apply-preview"]');
    const previewTitleEl = q<HTMLElement>('[data-role="apply-title"]');
    const previewDiffEl = q<HTMLElement>('[data-role="apply-diff"]');

    const persist = async () => {
        try {
            await saveConfigProfiles(plugin, store);
        } catch (e) {
            showMessage(`保存方案列表失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    const hidePreview = () => {
        pendingApply = null;
        previewEl.hidden = true;
        previewTitleEl.textContent = "";
        previewDiffEl.innerHTML = "";
    };

    const showApplyPreview = (profile: ConfigProfile) => {
        pendingApply = profile;
        const diff = diffConfigs(snapshotConfig(plugin), profile.config);
        previewEl.hidden = false;
        previewTitleEl.textContent = `应用「${profile.name}」前确认 · 当前配置与目标方案共 ${diff.total} 处差异`;
        if (!diff.total) {
            previewDiffEl.innerHTML = `<div class="syfe-cfgprof__diff-empty">目标方案与当前配置一致；仍可点击「确认应用」重新载入该方案。</div>`;
        } else {
            previewDiffEl.innerHTML = diff.entries.map(entry => {
                const label = entry.kind === "added" ? "新增" : entry.kind === "removed" ? "删除" : "修改";
                return `<div class="syfe-cfgprof__diff-row"><span class="syfe-cfgprof__diff-kind syfe-cfgprof__diff-kind--${entry.kind}">${label}</span>
                    <span class="syfe-cfgprof__diff-path">${esc(entry.path)}</span>
                    <span class="syfe-cfgprof__diff-val">${esc(entry.before)} → ${esc(entry.after)}</span></div>`;
            }).join("") + (diff.total > diff.entries.length ? `<div class="syfe-cfgprof__diff-more">…还有 ${diff.total - diff.entries.length} 处差异未显示</div>` : "");
        }
        previewEl.scrollIntoView?.({block: "nearest"});
    };

    const applyProfile = async (profile: ConfigProfile) => {
        try {
            const backup = store.profiles.find(p => p.name === "切换前备份");
            const current = snapshotConfig(plugin);
            if (backup) {
                backup.config = current;
                backup.updatedAt = Date.now();
            } else {
                addProfile(store, "切换前备份", current, "切换配置方案前自动备份");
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
            hidePreview();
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
            const size = configSize(profile.config);
            const activeBadge = profile.id === store.activeId ? ` <span class="syfe-cfgprof__badge">当前方案</span>` : "";
            const editing = editingId === profile.id;
            row.dataset.profileId = profile.id;
            row.innerHTML = `<div class="syfe-cfgprof__main">
                    <div class="syfe-cfgprof__namerow">
                        <input class="b3-text-field syfe-cfgprof__name" value="${esc(profile.name)}" data-role="name" title="重命名方案" />
                        ${activeBadge}
                    </div>
                    <input class="b3-text-field syfe-cfgprof__desc" value="${esc(profile.description || "")}" data-role="desc" placeholder="方案描述（可选）" />
                    <div class="syfe-cfgprof__meta">${keyCount} 项顶层配置 · ${size} 字节 · 更新于 ${esc(fmtTime(profile.updatedAt))}</div>
                </div>
                <div class="syfe-cfgprof__rowbtns">
                    <button class="b3-button" data-act="apply">应用</button>
                    <button class="b3-button b3-button--outline" data-act="overwrite">覆盖</button>
                    <button class="b3-button b3-button--outline" data-act="duplicate">复制方案</button>
                    <button class="b3-button b3-button--text" data-act="edit-json">${editing ? "收起 JSON" : "编辑 JSON"}</button>
                    <button class="b3-button b3-button--text" data-act="copy">复制 JSON</button>
                    <button class="b3-button b3-button--text" data-act="del">删除</button>
                </div>
                ${editing ? `<div class="syfe-cfgprof__editor">
                    <textarea class="b3-text-field syfe-cfgprof__textarea" data-role="edit-json" spellcheck="false">${esc(JSON.stringify(profile.config, null, 2))}</textarea>
                    <div class="syfe-cfgprof__actions">
                        <button class="b3-button" data-act="save-json">保存 JSON</button>
                        <button class="b3-button b3-button--text" data-act="cancel-json">取消</button>
                        <span class="syfe-cfgprof__editor-tip">必须是 JSON 对象；保存不会自动应用，需点「应用」</span>
                    </div>
                </div>` : ""}`;
            const nameInput = row.querySelector('[data-role="name"]') as HTMLInputElement;
            nameInput.addEventListener("change", async () => {
                if (renameProfile(store, profile.id, nameInput.value)) {
                    await persist();
                    render();
                } else {
                    nameInput.value = profile.name;
                }
            });
            const descInput = row.querySelector('[data-role="desc"]') as HTMLInputElement;
            descInput.addEventListener("change", async () => {
                updateProfileDescription(store, profile.id, descInput.value);
                await persist();
                statusEl.textContent = `已更新「${profile.name}」的描述`;
            });
            row.querySelector('[data-act="apply"]')?.addEventListener("click", () => showApplyPreview(profile));
            row.querySelector('[data-act="overwrite"]')?.addEventListener("click", async () => {
                updateProfileConfig(store, profile.id, snapshotConfig(plugin));
                await persist();
                if (pendingApply?.id === profile.id) hidePreview();
                render();
                statusEl.textContent = `已用当前配置覆盖「${profile.name}」`;
                showMessage(`已覆盖方案：${profile.name}`, 3000, "info");
            });
            row.querySelector('[data-act="duplicate"]')?.addEventListener("click", async () => {
                const copy = duplicateProfile(store, profile.id);
                if (!copy) return;
                await persist();
                render();
                statusEl.textContent = `已复制方案为「${copy.name}」`;
            });
            row.querySelector('[data-act="copy"]')?.addEventListener("click", async () => {
                await copyText(exportProfileFullJson(profile));
                showMessage("已复制方案 JSON", 2500, "info");
            });
            row.querySelector('[data-act="edit-json"]')?.addEventListener("click", () => {
                editingId = editing ? "" : profile.id;
                render();
            });
            row.querySelector('[data-act="cancel-json"]')?.addEventListener("click", () => {
                editingId = "";
                render();
            });
            row.querySelector('[data-act="save-json"]')?.addEventListener("click", async () => {
                const textarea = row.querySelector('[data-role="edit-json"]') as HTMLTextAreaElement | null;
                const parsed = parseProfileConfigJson(textarea?.value || "");
                if (!parsed) {
                    showMessage("方案 JSON 解析失败：需要是一个 JSON 对象", 4000, "error");
                    return;
                }
                updateProfileConfig(store, profile.id, parsed);
                await persist();
                editingId = "";
                render();
                statusEl.textContent = `已保存「${profile.name}」的 JSON 配置（尚未应用）`;
            });
            row.querySelector('[data-act="del"]')?.addEventListener("click", async () => {
                if (!window.confirm(`删除配置方案「${profile.name}」？`)) return;
                removeProfile(store, profile.id);
                if (editingId === profile.id) editingId = "";
                if (pendingApply?.id === profile.id) hidePreview();
                await persist();
                render();
            });
            listEl.appendChild(row);
        }
    };

    previewEl.querySelector('[data-act="apply-confirm"]')?.addEventListener("click", () => {
        if (pendingApply) void applyProfile(pendingApply);
    });
    previewEl.querySelector('[data-act="apply-cancel"]')?.addEventListener("click", hidePreview);
    q<HTMLButtonElement>('[data-act="save-new"]').addEventListener("click", async () => {
        const name = nameEl.value.trim() || `方案 ${store.profiles.length + 1}`;
        const profile = addProfile(store, name, snapshotConfig(plugin), descEl.value.trim());
        store.activeId = profile.id;
        await persist();
        nameEl.value = "";
        descEl.value = "";
        render();
        statusEl.textContent = `已保存方案「${profile.name}」`;
    });
    q<HTMLButtonElement>('[data-act="export"]').addEventListener("click", async () => {
        const active = store.profiles.find(p => p.id === store.activeId);
        const name = active?.name || "当前配置";
        const out: Record<string, any> = {name, config: snapshotConfig(plugin)};
        if (active?.description) out.description = active.description;
        await copyText(JSON.stringify(out, null, 2));
        statusEl.textContent = "已复制当前配置 JSON（可直接粘贴到下方导入或保存到文件）";
    });
    q<HTMLButtonElement>('[data-act="import"]').addEventListener("click", async () => {
        const parsed = parseImportedProfile(importEl.value.trim());
        if (!parsed) {
            showMessage("JSON 解析失败或格式不正确", 4000, "error");
            return;
        }
        const profile = addProfile(store, parsed.name, parsed.config, parsed.description || "");
        await persist();
        importEl.value = "";
        render();
        statusEl.textContent = `已从 JSON 新建方案「${profile.name}」`;
    });

    render();
}