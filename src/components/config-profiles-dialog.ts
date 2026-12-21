// 配置方案对话框。
// 支持方案描述、复制/重命名/删除、覆盖、编辑方案 JSON、导出 JSON，
// 应用前展示当前配置与目标方案的差异并二次确认。
import {Dialog, showMessage} from "siyuan";
import {readDir, readTextFile} from "../api/file";
import {saveConfig} from "../utils/config";
import {joinPath} from "../utils/path";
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

const DATA_MAX_BYTES = 512 * 1024;

function fmtBytes(n: number): string {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export async function openConfigProfilesDialog(plugin: any): Promise<void> {
    let store: ConfigProfilesStore = await loadConfigProfiles(plugin);
    let editingId = "";
    let pendingApply: ConfigProfile | null = null;
    const dataDir = `/data/storage/petal/${plugin?.manifest?.id || "siyuan-virtual-tree"}`;
    let dataFiles: Array<{name: string; size: number; updated: string}> = [];
    let dataSearch = "";
    let selectedDataName = "";
    let currentDataRaw = "";
    let dataLoaded = false;

    const dialog = new Dialog({
        title: "配置方案与插件数据",
        width: "880px",
        height: "700px",
        content: `<div class="b3-dialog__content syfe-cfgprof">
            <div class="syfe-cfgprof__tabs">
                <button class="syfe-cfgprof__tab syfe-cfgprof__tab--active" data-tab="profiles">配置方案</button>
                <button class="syfe-cfgprof__tab" data-tab="data">插件数据</button>
            </div>
            <div data-pane="profiles">
            <div class="syfe-cfgprof__hint">一套方案保存当前插件的整份主配置（编辑器、同步、planner、界面等设置）。应用其它方案前会自动把当前配置写回当前方案并备份为「切换前备份」方案，同时展示配置差异；不改动思源全局设置和其他插件。</div>
            <div class="syfe-cfgprof__bar">
                <input class="b3-text-field fn__flex-1" data-role="new-name" placeholder="新方案名称，例如：写作模式" />
                <input class="b3-text-field fn__flex-1" data-role="new-desc" placeholder="方案描述（可选）" />
                <button class="b3-button" data-act="save-new">保存当前配置为新方案</button>
                <button class="b3-button b3-button--outline" data-act="import-clipboard">从剪贴板导入</button>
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
            </div>
            <div data-pane="data" hidden>
                <div class="syfe-cfgprof__hint">直接编辑本插件数据目录 <code>${esc(dataDir)}</code> 下的 JSON 数据文件（只列出 ≤ 500 KB 的 .json；<code>config.json</code> 与 <code>config-profiles.json</code> 请在「配置方案」页管理）。保存前会校验 JSON，顶层必须是对象；超大文件（缓存、同步基线等）不会载入。</div>
                <div class="syfe-cfgprof__databar">
                    <input class="b3-text-field fn__flex-1" data-role="data-search" placeholder="搜索数据文件名…" />
                    <button class="b3-button b3-button--outline" data-act="data-refresh">刷新文件列表</button>
                    <span class="syfe-cfgprof__status" data-role="data-count"></span>
                </div>
                <div class="syfe-cfgprof__datagrid">
                    <div class="syfe-cfgprof__datalist" data-role="data-list"></div>
                    <div class="syfe-cfgprof__dataedit">
                        <div class="syfe-cfgprof__datahead">
                            <strong data-role="data-title">请选择数据文件</strong>
                            <span class="syfe-cfgprof__data-meta" data-role="data-meta"></span>
                        </div>
                        <textarea class="b3-text-field syfe-cfgprof__textarea syfe-cfgprof__data-textarea" data-role="data-json" spellcheck="false" disabled placeholder="选择左侧 JSON 数据文件后进行编辑…"></textarea>
                        <div class="syfe-cfgprof__actions syfe-cfgprof__data-actions">
                            <button class="b3-button b3-button--outline" data-act="data-format" disabled>格式化</button>
                            <button class="b3-button b3-button--outline" data-act="data-validate" disabled>校验</button>
                            <button class="b3-button" data-act="data-apply" disabled>应用并写入</button>
                            <button class="b3-button b3-button--outline" data-act="data-restore" disabled>恢复当前值</button>
                            <button class="b3-button b3-button--outline" data-act="data-reset" disabled>重置为 {}</button>
                        </div>
                        <div class="syfe-cfgprof__status syfe-cfgprof__data-status" data-role="data-status">修改后点击「应用并写入」即时写回磁盘；多数缓存在重新打开页签后重新读取。</div>
                    </div>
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
            // 切到其它方案前，把当前插件配置自动回写到当前 active 方案（与参考 applyProfile 一致）
            const prevActive = store.profiles.find(p => p.id === store.activeId && p.id !== profile.id);
            if (prevActive) {
                prevActive.config = JSON.parse(JSON.stringify(current));
                prevActive.updatedAt = Date.now();
            }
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
            statusEl.textContent = prevActive
                ? `已应用方案「${profile.name}」；原方案「${prevActive.name}」已回写当前配置`
                : `已应用方案「${profile.name}」；部分界面设置重新打开页签或刷新界面后生效`;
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
    q<HTMLButtonElement>('[data-act="import-clipboard"]').addEventListener("click", async () => {
        let raw = "";
        try {
            raw = await navigator.clipboard.readText();
        } catch (e: any) {
            showMessage(`读取剪贴板失败：${e?.message || e}（请允许剪贴板权限，或粘贴到下方输入框导入）`, 4500, "error");
            return;
        }
        raw = String(raw || "").trim();
        if (!raw) {
            showMessage("剪贴板为空：先复制一个方案 JSON 再点「从剪贴板导入」", 3500, "info");
            return;
        }
        const parsed = parseImportedProfile(raw);
        if (!parsed) {
            showMessage("剪贴板内容不是合法的方案 JSON（需要 {name, description?, config} 或整份配置对象）", 4500, "error");
            return;
        }
        const profile = addProfile(store, parsed.name, parsed.config, parsed.description || "");
        await persist();
        render();
        statusEl.textContent = `已从剪贴板新建方案「${profile.name}」`;
        showMessage(`已从剪贴板导入方案：${profile.name}`, 2600, "info");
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

    // ---- 插件数据 JSON 页签（参考 config-profiles 的数据页） ----
    const tabBtns = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-tab]"));
    const panes = Array.from(root.querySelectorAll<HTMLElement>("[data-pane]"));
    const dataSearchEl = q<HTMLInputElement>('[data-role="data-search"]');
    const dataListEl = q<HTMLElement>('[data-role="data-list"]');
    const dataCountEl = q<HTMLElement>('[data-role="data-count"]');
    const dataTitleEl = q<HTMLElement>('[data-role="data-title"]');
    const dataMetaEl = q<HTMLElement>('[data-role="data-meta"]');
    const dataJsonEl = q<HTMLTextAreaElement>('[data-role="data-json"]');
    const dataStatusEl = q<HTMLElement>('[data-role="data-status"]');
    const dataActionBtns = Array.from(root.querySelectorAll<HTMLButtonElement>(
        '[data-act="data-format"],[data-act="data-validate"],[data-act="data-apply"],[data-act="data-restore"],[data-act="data-reset"]'
    ));

    const setDataButtonsEnabled = (enabled: boolean) => {
        dataActionBtns.forEach(btn => { btn.disabled = !enabled; });
    };

    const prettyRaw = (raw: string): string => {
        try {
            return JSON.stringify(JSON.parse(raw), null, 2);
        } catch {
            return raw;
        }
    };

    const parseDataObject = (text: string): {value?: Record<string, any>; error?: string} => {
        let parsed: any;
        try {
            parsed = JSON.parse(text);
        } catch (e) {
            return {error: `JSON 解析失败：${(e as Error)?.message || e}`};
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return {error: "顶层必须是 JSON 对象（不能是数组或标量）"};
        }
        return {value: parsed};
    };

    const resetDataEditor = () => {
        selectedDataName = "";
        currentDataRaw = "";
        dataJsonEl.value = "";
        dataJsonEl.disabled = true;
        setDataButtonsEnabled(false);
        dataTitleEl.textContent = "请选择数据文件";
        dataMetaEl.textContent = "";
        dataStatusEl.textContent = "修改后点击「应用并写入」即时写回磁盘；多数缓存在重新打开页签后重新读取。";
    };

    const renderDataList = () => {
        const kw = dataSearch.trim().toLowerCase();
        const shown = dataFiles.filter(f => !kw || f.name.toLowerCase().includes(kw));
        if (!shown.length) {
            dataListEl.innerHTML = `<div class="syfe-cfgprof__dataempty">${dataFiles.length ? "没有匹配的文件名" : "没有可编辑的 JSON 数据文件"}</div>`;
            return;
        }
        dataListEl.innerHTML = shown.map(f => `<button class="syfe-cfgprof__dataitem${f.name === selectedDataName ? " syfe-cfgprof__dataitem--active" : ""}" data-file="${esc(f.name)}" title="${esc(f.name)}">
            <span class="syfe-cfgprof__dataitem-name">${esc(f.name)}</span>
            <span class="syfe-cfgprof__dataitem-meta">${esc(fmtBytes(f.size))}</span>
        </button>`).join("");
        dataListEl.querySelectorAll<HTMLButtonElement>("[data-file]").forEach(btn => {
            btn.addEventListener("click", () => void selectDataFile(btn.dataset.file || ""));
        });
    };

    const loadDataFiles = async () => {
        dataCountEl.textContent = "正在读取数据目录…";
        try {
            const entries = await readDir(dataDir);
            const jsonEntries = (entries || []).filter(e =>
                !e.isDir &&
                e.name.toLowerCase().endsWith(".json") &&
                e.name !== "config.json" &&
                e.name !== "config-profiles.json"
            );
            const skippedLarge = jsonEntries.filter(e => (Number(e.size) || 0) > DATA_MAX_BYTES).length;
            dataFiles = jsonEntries
                .filter(e => (Number(e.size) || 0) <= DATA_MAX_BYTES)
                .map(e => ({name: e.name, size: Number(e.size) || 0, updated: String(e.updated || "")}))
                .sort((a, b) => a.name.localeCompare(b.name));
            dataLoaded = true;
            dataCountEl.textContent = `可编辑 ${dataFiles.length} 个${skippedLarge ? ` · 已跳过 ${skippedLarge} 个超 500KB 文件` : ""}`;
        } catch (e) {
            dataFiles = [];
            dataCountEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        }
        renderDataList();
    };

    const selectDataFile = async (name: string) => {
        if (!name) return;
        const file = dataFiles.find(f => f.name === name);
        selectedDataName = name;
        dataStatusEl.textContent = "正在读取当前值…";
        renderDataList();
        try {
            const raw = await readTextFile(joinPath(dataDir, name));
            if (selectedDataName !== name) return;
            currentDataRaw = raw;
            dataJsonEl.value = prettyRaw(raw);
            dataJsonEl.disabled = false;
            setDataButtonsEnabled(true);
            dataTitleEl.textContent = name;
            dataMetaEl.textContent = file ? `${fmtBytes(file.size)}${file.updated ? ` · 更新于 ${file.updated}` : ""}` : "";
            try {
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                    dataStatusEl.textContent = "警告：当前文件顶层不是对象，仅可查看或重置为 {} 后应用。";
                } else {
                    dataStatusEl.textContent = "已载入当前值；修改后点击「应用并写入」。";
                }
            } catch {
                dataStatusEl.textContent = "警告：当前文件不是合法 JSON，可修正后应用或用「恢复当前值」还原。";
            }
        } catch (e) {
            if (selectedDataName !== name) return;
            dataJsonEl.value = "";
            dataJsonEl.disabled = true;
            setDataButtonsEnabled(false);
            dataStatusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        }
    };

    const switchTab = (tab: string) => {
        tabBtns.forEach(btn => btn.classList.toggle("syfe-cfgprof__tab--active", btn.dataset.tab === tab));
        panes.forEach(pane => { pane.hidden = pane.dataset.pane !== tab; });
        if (tab === "data" && !dataLoaded) void loadDataFiles();
    };
    tabBtns.forEach(btn => btn.addEventListener("click", () => switchTab(btn.dataset.tab || "profiles")));

    dataSearchEl.addEventListener("input", () => {
        dataSearch = dataSearchEl.value;
        renderDataList();
    });
    q<HTMLButtonElement>('[data-act="data-refresh"]').addEventListener("click", async () => {
        await loadDataFiles();
        if (selectedDataName && dataFiles.some(f => f.name === selectedDataName)) {
            await selectDataFile(selectedDataName);
        } else if (selectedDataName) {
            resetDataEditor();
        }
    });
    q<HTMLButtonElement>('[data-act="data-format"]').addEventListener("click", () => {
        if (!selectedDataName) return;
        try {
            dataJsonEl.value = JSON.stringify(JSON.parse(dataJsonEl.value), null, 2);
            dataStatusEl.textContent = "已格式化（尚未写入，点击「应用并写入」生效）。";
        } catch (e) {
            dataStatusEl.textContent = `格式化失败：${(e as Error)?.message || e}`;
        }
    });
    q<HTMLButtonElement>('[data-act="data-validate"]').addEventListener("click", () => {
        if (!selectedDataName) return;
        const parsed = parseDataObject(dataJsonEl.value);
        dataStatusEl.textContent = parsed.value
            ? `校验通过 · 顶层 ${Object.keys(parsed.value).length} 个键（尚未写入）`
            : `校验失败：${parsed.error}`;
    });
    q<HTMLButtonElement>('[data-act="data-apply"]').addEventListener("click", async () => {
        if (!selectedDataName) return;
        const name = selectedDataName;
        const parsed = parseDataObject(dataJsonEl.value);
        if (!parsed.value) {
            dataStatusEl.textContent = `无法应用：${parsed.error}`;
            showMessage(`数据 JSON 无法应用：${parsed.error}`, 4000, "error");
            return;
        }
        try {
            await plugin.saveData(name, parsed.value);
            currentDataRaw = JSON.stringify(parsed.value);
            dataJsonEl.value = JSON.stringify(parsed.value, null, 2);
            const file = dataFiles.find(f => f.name === name);
            if (file) file.size = new Blob([dataJsonEl.value]).size;
            dataMetaEl.textContent = file ? `${fmtBytes(file.size)} · 已写入` : "已写入";
            dataStatusEl.textContent = `已写入 ${name}（${Object.keys(parsed.value).length} 个顶层键）；部分界面重新打开页签后生效。`;
            showMessage(`已写入插件数据：${name}`, 3000, "info");
        } catch (e) {
            dataStatusEl.textContent = `写入失败：${(e as Error)?.message || e}`;
            showMessage(`写入失败：${(e as Error)?.message || e}`, 4500, "error");
        }
    });
    q<HTMLButtonElement>('[data-act="data-restore"]').addEventListener("click", () => {
        if (!selectedDataName) return;
        dataJsonEl.value = prettyRaw(currentDataRaw);
        dataStatusEl.textContent = "已恢复为磁盘当前值（未修改文件）。";
    });
    q<HTMLButtonElement>('[data-act="data-reset"]').addEventListener("click", () => {
        if (!selectedDataName) return;
        dataJsonEl.value = "{}";
        dataStatusEl.textContent = "已重置编辑区为 {}（尚未写入，点击「应用并写入」生效）。";
    });

    render();
}

/** 参考 config-profiles `save-config-profile` 命令：不打开主对话框，直接命名并保存当前整套配置为新方案。 */
export async function saveCurrentConfigAsNewProfile(plugin: any): Promise<ConfigProfile | null> {
    if (!plugin) return null;
    const name = await new Promise<string | null>((resolve) => {
        let settled = false;
        const done = (v: string | null) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(v);
        };
        const dlg = new Dialog({
            title: "配置方案：保存当前配置为新方案",
            width: "440px",
            content: `<div class="b3-dialog__content">
                <div class="syfe-cfgprof__hint">把当前整套插件配置保存成一个独立方案，之后可在「配置方案」里比较、覆盖或应用。</div>
                <input class="b3-text-field fn__flex-1" id="syfe-cfgprof-quick-name" type="text" placeholder="方案名称，例如：写作模式" />
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-cfgprof-quick-cancel" type="button">取消</button>
                <button class="b3-button b3-button--text" id="syfe-cfgprof-quick-ok" type="button">保存方案</button>
            </div>`,
        });
        const input = dlg.element.querySelector("#syfe-cfgprof-quick-name") as HTMLInputElement;
        const submit = () => {
            const value = input.value.trim();
            if (!value) {
                showMessage("请填写方案名称", 2200, "info");
                input.focus();
                return;
            }
            done(value);
        };
        dlg.element.querySelector("#syfe-cfgprof-quick-ok")?.addEventListener("click", submit);
        dlg.element.querySelector("#syfe-cfgprof-quick-cancel")?.addEventListener("click", () => done(null));
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                submit();
            } else if (e.key === "Escape") {
                e.preventDefault();
                done(null);
            }
        });
        setTimeout(() => {
            try { input.focus(); } catch { /* ignore */ }
        }, 0);
    });
    if (!name) return null;
    try {
        const store = await loadConfigProfiles(plugin);
        const profile = addProfile(store, name, snapshotConfig(plugin), "");
        await saveConfigProfiles(plugin, store);
        showMessage(`已保存配置方案：${profile.name}`, 3000, "info");
        return profile;
    } catch (e) {
        showMessage(`保存配置方案失败：${(e as Error)?.message || e}`, 4000, "error");
        return null;
    }
}