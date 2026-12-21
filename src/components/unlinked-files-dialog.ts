// find-unlinked-files 完整面板：未链接文件 / 失效链接 / 空文件 / 空目录 / 忽略与输出设置。
// 扫描复用统一遍历，不依赖 Obsidian；可打开、创建缺失文件、写报告、删除到回收站、归档保留原路径。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {readDir} from "../api/file";
import {joinPath} from "../utils/path";
import {openFileTab} from "../tabs/editor-tab";
import {
    archiveOrphanPaths,
    createMissingFileFromLink,
    deleteOrphanPaths,
    formatSize,
    loadOrphanSettings,
    saveOrphanSettings,
    scanOrphanFiles,
    writeOrphanReport,
    writeWithoutTagsReport,
    type BrokenLinkItem,
    type EmptyFolderItem,
    type OrphanFileItem,
    type OrphanScanResult,
    type OrphanSettings,
} from "../utils/unlinked-files";

export type UnlinkedFilesTab = "orphan" | "broken" | "emptyFiles" | "emptyFolders" | "withoutTags" | "settings";
type SelectTab = Exclude<UnlinkedFilesTab, "settings">;

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 文件夹选择器（参考 find-unlinked-files 的 folder suggest）：按 /data 目录树选择，也支持手输路径。 */
function openVaultFolderPicker(initial: string, onPick: (path: string) => void): void {
    const normalizeDir = (raw: string) => {
        let p = String(raw || "").replace(/\\/g, "/").trim();
        if (!p) return "/data";
        if (!p.startsWith("/")) p = `/data/${p}`;
        p = p.replace(/\/+$/g, "");
        return p || "/data";
    };
    let current = normalizeDir(initial);
    const dialog = new Dialog({
        title: "选择库内文件夹",
        width: "560px",
        height: "500px",
        content: `<div class="b3-dialog__content syfe-orphan__picker">
            <div class="syfe-orphan__picker-bar">
                <button class="b3-button b3-button--outline" id="syfe-orphan-picker-up">上一级</button>
                <input class="b3-text-field fn__flex-1" id="syfe-orphan-picker-path" value="${esc(current)}" />
            </div>
            <div class="syfe-orphan__picker-list" id="syfe-orphan-picker-list"></div>
            <div class="syfe-orphan__actions">
                <button class="b3-button" id="syfe-orphan-picker-ok">选择当前文件夹</button>
                <button class="b3-button b3-button--outline" id="syfe-orphan-picker-cancel">取消</button>
                <span class="syfe-orphan__status" id="syfe-orphan-picker-status"></span>
            </div>
        </div>`,
    });
    const pathEl = dialog.element.querySelector("#syfe-orphan-picker-path") as HTMLInputElement;
    const listEl = dialog.element.querySelector("#syfe-orphan-picker-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-orphan-picker-status") as HTMLElement;
    const render = async () => {
        pathEl.value = current;
        listEl.innerHTML = `<div class="syfe-orphan__picker-empty">加载中…</div>`;
        try {
            const entries = await readDir(current);
            const dirs = (Array.isArray(entries) ? entries : [])
                .filter((e: any) => e && e.isDir && !String(e.name || "").startsWith("."))
                .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name), "zh-CN"));
            listEl.innerHTML = "";
            if (current !== "/data") {
                const up = document.createElement("div");
                up.className = "syfe-orphan__picker-row";
                up.dataset.path = current.split("/").slice(0, -1).join("/") || "/data";
                up.textContent = ".. 上一级";
                up.addEventListener("click", () => {
                    current = up.dataset.path || "/data";
                    void render();
                });
                listEl.appendChild(up);
            }
            if (!dirs.length) {
                const empty = document.createElement("div");
                empty.className = "syfe-orphan__picker-empty";
                empty.textContent = "此文件夹下没有子文件夹";
                listEl.appendChild(empty);
            }
            for (const d of dirs) {
                const row = document.createElement("div");
                row.className = "syfe-orphan__picker-row";
                row.dataset.path = joinPath(current, d.name);
                row.textContent = d.name;
                row.addEventListener("click", () => {
                    current = row.dataset.path || current;
                    void render();
                });
                listEl.appendChild(row);
            }
            statusEl.textContent = `当前：${current}`;
        } catch (e) {
            listEl.innerHTML = `<div class="syfe-orphan__picker-empty">无法读取目录：${esc((e as Error)?.message || String(e))}</div>`;
        }
    };
    dialog.element.querySelector("#syfe-orphan-picker-up")?.addEventListener("click", () => {
        if (current === "/data") return;
        current = current.split("/").slice(0, -1).join("/") || "/data";
        void render();
    });
    pathEl.addEventListener("change", () => {
        current = normalizeDir(pathEl.value);
        void render();
    });
    dialog.element.querySelector("#syfe-orphan-picker-ok")?.addEventListener("click", () => {
        const picked = normalizeDir(pathEl.value);
        onPick(picked);
        dialog.destroy();
    });
    dialog.element.querySelector("#syfe-orphan-picker-cancel")?.addEventListener("click", () => dialog.destroy());
    void render();
}

export function openUnlinkedFilesDialog(plugin: Plugin, opts?: {initialTab?: UnlinkedFilesTab; roots?: string[]}): void {
    let settings: OrphanSettings = loadOrphanSettings();
    let result: OrphanScanResult | null = null;
    let activeTab: UnlinkedFilesTab = opts?.initialTab || "orphan";
    let scanning = false;
    const listLimits = new Map<SelectTab, number>();
    const selected: Record<SelectTab, Set<string>> = {
        orphan: new Set<string>(),
        broken: new Set<string>(),
        emptyFiles: new Set<string>(),
        emptyFolders: new Set<string>(),
        withoutTags: new Set<string>(),
    };

    const dialog = new Dialog({
        title: "未链接文件与清理",
        content: `<div class="b3-dialog__content syfe-orphan">
            <div class="syfe-orphan__tabs" id="syfe-orphan-tabs">
                <button class="b3-button b3-button--text syfe-orphan__tab" data-tab="orphan">未链接文件</button>
                <button class="b3-button b3-button--text syfe-orphan__tab" data-tab="broken">失效链接</button>
                <button class="b3-button b3-button--text syfe-orphan__tab" data-tab="emptyFiles">空文件</button>
                <button class="b3-button b3-button--text syfe-orphan__tab" data-tab="emptyFolders">空目录</button>
                <button class="b3-button b3-button--text syfe-orphan__tab" data-tab="withoutTags">无标签文件</button>
                <button class="b3-button b3-button--text syfe-orphan__tab" data-tab="settings">设置</button>
            </div>
            <div class="syfe-orphan__hint" id="syfe-orphan-hint">扫描挂载根下没有被其他文件引用的文件、失效链接、空文件与空目录。可在「设置」配置忽略规则、输出文件名、归档目录与按类型删除/归档白名单。</div>
            <div class="syfe-orphan__actions" id="syfe-orphan-actions"></div>
            <div class="syfe-orphan__list" id="syfe-orphan-list"></div>
            <div class="syfe-orphan__settings" id="syfe-orphan-settings" style="display:none"></div>
        </div>`,
        width: "860px",
        height: "660px",
    });

    const tabsEl = dialog.element.querySelector("#syfe-orphan-tabs") as HTMLElement;
    const actionsEl = dialog.element.querySelector("#syfe-orphan-actions") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-orphan-list") as HTMLElement;
    const settingsEl = dialog.element.querySelector("#syfe-orphan-settings") as HTMLElement;
    const hintEl = dialog.element.querySelector("#syfe-orphan-hint") as HTMLElement;

    const updateTabButtons = () => {
        const r = result;
        const labels: Record<UnlinkedFilesTab, string> = {
            orphan: `未链接文件${r ? ` (${r.files.length})` : ""}`,
            broken: `失效链接${r ? ` (${r.broken.length})` : ""}`,
            emptyFiles: `空文件${r ? ` (${r.emptyFiles.length})` : ""}`,
            emptyFolders: `空目录${r ? ` (${r.emptyFolders.length})` : ""}`,
            withoutTags: `无标签文件${r ? ` (${r.withoutTags.length})` : ""}`,
            settings: "设置",
        };
        tabsEl.querySelectorAll<HTMLButtonElement>(".syfe-orphan__tab").forEach(btn => {
            const id = btn.dataset.tab as UnlinkedFilesTab;
            btn.textContent = labels[id];
            btn.classList.toggle("is-active", id === activeTab);
        });
    };

    const button = (id: string, label: string, cls = "b3-button b3-button--outline"): HTMLButtonElement => {
        const btn = document.createElement("button");
        btn.id = id;
        btn.className = cls;
        btn.textContent = label;
        return btn;
    };

    const renderSettings = () => {
        const s = settings;
        settingsEl.innerHTML = `
            <div class="syfe-orphan__settings-grid">
                <label class="syfe-orphan__field"><span>未链接扫描引用范围</span>
                    <select class="b3-select" id="syfe-orphan-set-scope-mode">
                        <option value="all"${s.scopeMode === "all" ? " selected" : ""}>整个库（所有挂载根）</option>
                        <option value="folder"${s.scopeMode === "folder" ? " selected" : ""}>当前文件夹</option>
                        <option value="parent"${s.scopeMode === "parent" ? " selected" : ""}>父文件夹</option>
                        <option value="grandparent"${s.scopeMode === "grandparent" ? " selected" : ""}>祖父文件夹</option>
                    </select></label>
                <label class="syfe-orphan__field"><span>当前文件夹路径（候选范围；留空=全部）</span>
                    <span class="syfe-orphan__field-row">
                        <input class="b3-text-field fn__flex-1" id="syfe-orphan-set-scope-folder" value="${esc(s.scopeFolder)}" placeholder="/data/notes/project">
                        <button class="b3-button b3-button--outline" type="button" id="syfe-orphan-set-scope-folder-browse">选择…</button>
                    </span></label>
                <label class="syfe-orphan__field"><span>输出文件名（相对首个扫描根；或以 / 开头）</span>
                    <input class="b3-text-field" id="syfe-orphan-set-output" value="${esc(s.outputFile)}"></label>
                <label class="syfe-orphan__field"><span>无标签文件输出文件名（不含 .md）</span>
                    <input class="b3-text-field" id="syfe-orphan-set-notags-output" value="${esc(s.withoutTagsOutputFile)}"></label>
                <label class="syfe-orphan__field syfe-orphan__field--wide"><span>无标签文件忽略文件（每行/逗号一条，支持 * 通配、/正则/）</span>
                    <textarea class="b3-text-field fn__block" id="syfe-orphan-set-notags-files" rows="2" spellcheck="false">${esc(s.withoutTagsIgnoreFiles)}</textarea></label>
                <label class="syfe-orphan__field syfe-orphan__field--wide"><span>无标签文件忽略目录（每行/逗号一条，支持相对路径、* 通配、/正则/）</span>
                    <textarea class="b3-text-field fn__block" id="syfe-orphan-set-notags-dirs" rows="2" spellcheck="false">${esc(s.withoutTagsIgnoreDirs)}</textarea></label>
                <label class="syfe-orphan__field"><span>未链接排序</span>
                    <select class="b3-select" id="syfe-orphan-set-sort">
                        <option value="name"${s.sortBy === "name" ? " selected" : ""}>按路径字母</option>
                        <option value="size"${s.sortBy === "size" ? " selected" : ""}>按文件大小（大→小）</option>
                    </select></label>
                <label class="syfe-orphan__field syfe-orphan__field--wide"><span>忽略文件（每行/逗号一条，支持路径片段、* 通配、/正则/）</span>
                    <textarea class="b3-text-field fn__block" id="syfe-orphan-set-files" rows="2" spellcheck="false">${esc(s.ignoreFiles)}</textarea></label>
                <label class="syfe-orphan__field syfe-orphan__field--wide"><span>忽略目录（每行/逗号一条，支持相对路径、* 通配、/正则/）</span>
                    <textarea class="b3-text-field fn__block" id="syfe-orphan-set-dirs" rows="2" spellcheck="false">${esc(s.ignoreDirs)}</textarea></label>
                <label class="syfe-orphan__field"><span>忽略标签（逗号/换行分隔；含任一标签的文件不列入未链接）</span>
                    <textarea class="b3-text-field fn__block" id="syfe-orphan-set-tags" rows="2" spellcheck="false">${esc(s.ignoreTags)}</textarea></label>
                <label class="syfe-orphan__field"><span>忽略链接到这些文件（每行一个文件名/路径；链接到它们的文件不计入未链接）</span>
                    <textarea class="b3-text-field fn__block" id="syfe-orphan-set-linkedto" rows="2" spellcheck="false">${esc(s.ignoreLinkedTo)}</textarea></label>
                <label class="syfe-orphan__field"><span>忽略文件类型（扩展名，每行/逗号一个，如 .pdf）</span>
                    <input class="b3-text-field" id="syfe-orphan-set-exts" value="${esc(s.ignoreExts)}"></label>
                <label class="syfe-orphan__field"><span>归档目录（相对首个扫描根；保留原相对路径）</span>
                    <input class="b3-text-field" id="syfe-orphan-set-archive" value="${esc(s.archiveFolder)}"></label>
                <label class="syfe-orphan__field"><span>允许删除的扩展名（留空=全部；每行/逗号一个）</span>
                    <input class="b3-text-field" id="syfe-orphan-set-delete-exts" value="${esc(s.deleteExts)}"></label>
                <label class="syfe-orphan__field"><span>允许归档的扩展名（留空=全部；每行/逗号一个）</span>
                    <input class="b3-text-field" id="syfe-orphan-set-archive-exts" value="${esc(s.archiveExts)}"></label>
            </div>
            <div class="syfe-orphan__actions">
                <button class="b3-button" id="syfe-orphan-settings-save">保存设置并重新扫描</button>
                <span class="syfe-orphan__status" id="syfe-orphan-settings-status"></span>
            </div>`;
        settingsEl.querySelector("#syfe-orphan-set-scope-folder-browse")?.addEventListener("click", () => {
            const input = settingsEl.querySelector("#syfe-orphan-set-scope-folder") as HTMLInputElement | null;
            openVaultFolderPicker(input?.value || "", picked => {
                if (input) input.value = picked;
            });
        });
        settingsEl.querySelector("#syfe-orphan-settings-save")?.addEventListener("click", () => {
            const val = (id: string) => (settingsEl.querySelector(`#${id}`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement)?.value || "";
            settings = saveOrphanSettings({
                ...settings,
                scopeMode: val("syfe-orphan-set-scope-mode") as any,
                scopeFolder: val("syfe-orphan-set-scope-folder"),
                outputFile: val("syfe-orphan-set-output"),
                withoutTagsOutputFile: val("syfe-orphan-set-notags-output"),
                withoutTagsIgnoreFiles: val("syfe-orphan-set-notags-files"),
                withoutTagsIgnoreDirs: val("syfe-orphan-set-notags-dirs"),
                sortBy: (val("syfe-orphan-set-sort") === "size" ? "size" : "name"),
                ignoreFiles: val("syfe-orphan-set-files"),
                ignoreDirs: val("syfe-orphan-set-dirs"),
                ignoreTags: val("syfe-orphan-set-tags"),
                ignoreLinkedTo: val("syfe-orphan-set-linkedto"),
                ignoreExts: val("syfe-orphan-set-exts"),
                archiveFolder: val("syfe-orphan-set-archive"),
                deleteExts: val("syfe-orphan-set-delete-exts"),
                archiveExts: val("syfe-orphan-set-archive-exts"),
            });
            showMessage("未链接文件设置已保存", 2000, "info");
            void scan();
        });
    };

    const renderList = () => {
        updateTabButtons();
        if (activeTab === "settings") {
            settingsEl.style.display = "";
            listEl.style.display = "none";
            actionsEl.innerHTML = "";
            actionsEl.style.display = "none";
            hintEl.textContent = "设置保存在本机浏览器 localStorage；输出文件、归档目录与按类型删除/归档白名单同样生效。";
            return;
        }
        settingsEl.style.display = "none";
        listEl.style.display = "";
        actionsEl.style.display = "";
        hintEl.textContent = activeTab === "withoutTags"
            ? "列出没有任何 frontmatter tags 或正文 #标签 的 Markdown 文件；可写入列表文件（忽略规则与输出文件名在「设置」中配置）。"
            : "扫描挂载根下没有被其他文件用 wikilink/相对链接引用过的文件、失效链接、空文件与空目录；可按文件夹设置引用来源范围（当前/父/祖父/整个库）。";

        actionsEl.innerHTML = "";
        if (activeTab === "orphan") {
            const scopeWrap = document.createElement("span");
            scopeWrap.className = "syfe-orphan__scope";
            const folderInput = document.createElement("input");
            folderInput.className = "b3-text-field syfe-orphan__scope-folder";
            folderInput.id = "syfe-orphan-scope-folder";
            folderInput.placeholder = "当前文件夹（留空=整个库）";
            folderInput.value = settings.scopeFolder;
            folderInput.title = "未链接候选只在该文件夹内产生；引用来源按右侧范围统计";
            const modeSel = document.createElement("select");
            modeSel.className = "b3-select syfe-orphan__scope-mode";
            modeSel.id = "syfe-orphan-scope-mode";
            const scopeOptions: Array<[string, string]> = [
                ["all", "整个库"],
                ["folder", "当前文件夹"],
                ["parent", "父文件夹"],
                ["grandparent", "祖父文件夹"],
            ];
            modeSel.innerHTML = scopeOptions.map(([v, label]) => `<option value="${v}"${settings.scopeMode === v ? " selected" : ""}>${label}</option>`).join("");
            const syncScope = () => {
                const mode = (["all", "folder", "parent", "grandparent"].includes(modeSel.value) ? modeSel.value : "all") as any;
                settings = saveOrphanSettings({...settings, scopeMode: mode, scopeFolder: folderInput.value});
            };
            folderInput.addEventListener("change", syncScope);
            modeSel.addEventListener("change", syncScope);
            const browseBtn = document.createElement("button");
            browseBtn.type = "button";
            browseBtn.className = "b3-button b3-button--outline syfe-orphan__scope-browse";
            browseBtn.id = "syfe-orphan-scope-folder-browse";
            browseBtn.textContent = "选择…";
            browseBtn.title = "从库内文件夹树选择候选范围";
            browseBtn.addEventListener("click", () => {
                openVaultFolderPicker(folderInput.value, picked => {
                    folderInput.value = picked;
                    syncScope();
                });
            });
            scopeWrap.append(folderInput, browseBtn, modeSel);
            actionsEl.appendChild(scopeWrap);
        }
        const scanBtn = button("syfe-orphan-scan", scanning ? "扫描中…" : "重新扫描");
        scanBtn.disabled = scanning;
        scanBtn.addEventListener("click", () => void scan());
        actionsEl.appendChild(scanBtn);

        const status = document.createElement("span");
        status.className = "syfe-orphan__status";
        status.id = "syfe-orphan-status";
        if (!result) {
            status.textContent = scanning ? "扫描中…" : "";
        } else {
            const cacheTotal = (result.cacheHits || 0) + (result.cacheMisses || 0);
            status.textContent = `扫描 ${result.scannedFiles} 文件 / ${result.scannedDirs} 目录${result.truncated ? "（已截断）" : ""} · ${result.scopeLabel || "整个库"}（引用来源 ${result.scopeSources ?? "—"}，候选 ${result.candidateEntries ?? "—"}${cacheTotal ? `，增量命中 ${result.cacheHits}/${cacheTotal}` : ""}）`;
        }
        actionsEl.appendChild(status);

        if (activeTab === "orphan") {
            const reportBtn = button("syfe-orphan-report", "写入报告文件");
            reportBtn.disabled = !result;
            reportBtn.addEventListener("click", () => void writeReport());
            const archiveBtn = button("syfe-orphan-archive", "归档所选");
            archiveBtn.disabled = !result || selected.orphan.size === 0;
            archiveBtn.addEventListener("click", () => void archiveSelected());
            const delBtn = button("syfe-orphan-delete", "删除所选", "b3-button b3-button--error");
            delBtn.disabled = !result || selected.orphan.size === 0;
            delBtn.addEventListener("click", () => void deleteSelected("orphan"));
            actionsEl.append(reportBtn, archiveBtn, delBtn);
        } else if (activeTab === "broken") {
            const createBtn = button("syfe-orphan-create", "创建所选缺失文件");
            createBtn.disabled = !result || selected.broken.size === 0;
            createBtn.addEventListener("click", () => void createSelectedBroken());
            actionsEl.append(createBtn);
        } else if (activeTab === "emptyFiles") {
            const delBtn = button("syfe-orphan-delete-empty", "删除所选空文件", "b3-button b3-button--error");
            delBtn.disabled = !result || selected.emptyFiles.size === 0;
            delBtn.addEventListener("click", () => void deleteSelected("emptyFiles"));
            actionsEl.append(delBtn);
        } else if (activeTab === "emptyFolders") {
            const delBtn = button("syfe-orphan-delete-empty-dirs", "删除所选空目录", "b3-button b3-button--error");
            delBtn.disabled = !result || selected.emptyFolders.size === 0;
            delBtn.addEventListener("click", () => void deleteSelected("emptyFolders"));
            actionsEl.append(delBtn);
        } else if (activeTab === "withoutTags") {
            const reportBtn = button("syfe-orphan-notags-report", "写入无标签文件列表");
            reportBtn.disabled = !result || !result.withoutTags.length;
            reportBtn.addEventListener("click", () => void writeNoTagsReport());
            actionsEl.append(reportBtn);
        }

        listEl.innerHTML = "";
        if (!result) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">${scanning ? "正在扫描挂载根…" : "点击「重新扫描」开始检查"}</div>`;
            return;
        }
        const items = itemsForTab(activeTab as SelectTab);
        const tab = activeTab as SelectTab;
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">当前分类没有条目</div>`;
            return;
        }
        const selectAll = document.createElement("label");
        selectAll.className = "syfe-orphan__selectall";
        const selectAllCb = document.createElement("input");
        selectAllCb.type = "checkbox";
        selectAllCb.checked = items.every(it => selected[tab].has(it.key));
        selectAllCb.addEventListener("change", () => {
            if (selectAllCb.checked) items.forEach(it => selected[tab].add(it.key));
            else selected[tab].clear();
            renderList();
        });
        selectAll.append(selectAllCb, document.createTextNode(" 全选本页"));
        listEl.appendChild(selectAll);
        const pageLimit = listLimits.get(tab) || 240;
        const visibleItems = items.slice(0, pageLimit);

        for (const item of visibleItems) {
            const row = document.createElement("div");
            row.className = "syfe-orphan__item";
            row.dataset.key = item.key;
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = selected[tab].has(item.key);
            cb.addEventListener("change", () => {
                if (cb.checked) selected[tab].add(item.key);
                else selected[tab].delete(item.key);
                renderList();
            });
            row.appendChild(cb);
            const name = document.createElement("span");
            name.className = "syfe-orphan__name";
            name.textContent = item.title;
            name.title = item.title;
            const path = document.createElement("span");
            path.className = "syfe-orphan__path";
            path.textContent = item.meta;
            path.title = item.meta;
            row.append(name, path);
            for (const action of item.actions || []) {
                const btn = document.createElement("button");
                btn.className = "b3-button b3-button--text";
                btn.textContent = action.label;
                btn.addEventListener("click", action.run);
                row.appendChild(btn);
            }
            listEl.appendChild(row);
        }
        if (items.length > visibleItems.length) {
            const more = document.createElement("button");
            more.id = "syfe-orphan-more";
            more.className = "b3-button b3-button--outline syfe-orphan__more";
            more.textContent = `显示更多（已显示 ${visibleItems.length} / ${items.length}）`;
            more.addEventListener("click", () => {
                listLimits.set(tab, pageLimit + 240);
                renderList();
            });
            listEl.appendChild(more);
        }
    };

    type TabItem = {
        key: string;
        title: string;
        meta: string;
        actions?: {label: string; run: () => void}[];
    };

    const itemsForTab = (tab: UnlinkedFilesTab): TabItem[] => {
        if (!result) return [];
        if (tab === "orphan") {
            return result.files.map((f: OrphanFileItem) => ({
                key: f.path,
                title: f.name,
                meta: `${f.path} · ${formatSize(f.size)}`,
                actions: [{label: "打开", run: () => { openFileTab(plugin as any, f.path); dialog.destroy(); }}],
            }));
        }
        if (tab === "broken") {
            return result.broken.map((b: BrokenLinkItem) => ({
                key: b.id,
                title: `${b.kind === "wiki" ? "[[双链]]" : "Markdown 链接"} → ${b.target}`,
                meta: `${b.sourcePath}:${b.line} · 将创建 ${b.resolvedPath}`,
                actions: [{label: "打开来源", run: () => { openFileTab(plugin as any, b.sourcePath); dialog.destroy(); }}],
            }));
        }
        if (tab === "emptyFiles") {
            return result.emptyFiles.map((f: OrphanFileItem) => ({
                key: f.path,
                title: f.name,
                meta: `${f.path} · ${formatSize(f.size)}`,
                actions: [{label: "打开", run: () => { openFileTab(plugin as any, f.path); dialog.destroy(); }}],
            }));
        }
        if (tab === "emptyFolders") {
            return result.emptyFolders.map((d: EmptyFolderItem) => ({
                key: d.path,
                title: d.name,
                meta: d.path,
            }));
        }
        if (tab === "withoutTags") {
            return result.withoutTags.map((f: OrphanFileItem) => ({
                key: f.path,
                title: f.name,
                meta: `${f.path} · ${formatSize(f.size)}`,
                actions: [{label: "打开", run: () => { openFileTab(plugin as any, f.path); dialog.destroy(); }}],
            }));
        }
        return [];
    };

    const writeReport = async () => {
        if (!result) return;
        try {
            const target = await writeOrphanReport(result, settings);
            showMessage(`报告已写入：${target}`, 3000, "info");
        } catch (e) {
            showMessage(`写入报告失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    const writeNoTagsReport = async () => {
        if (!result) return;
        try {
            const target = await writeWithoutTagsReport(result, settings);
            showMessage(`无标签文件列表已写入：${target}`, 3200, "info");
        } catch (e) {
            showMessage(`写入无标签列表失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    const scan = async () => {
        if (scanning) return;
        scanning = true;
        listLimits.clear();
        selected.orphan.clear();
        selected.broken.clear();
        selected.emptyFiles.clear();
        selected.emptyFolders.clear();
        selected.withoutTags.clear();
        renderList();
        try {
            const scopeEl = dialog.element.querySelector("#syfe-orphan-scope-folder") as HTMLInputElement | null;
            const modeEl = dialog.element.querySelector("#syfe-orphan-scope-mode") as HTMLSelectElement | null;
            if (scopeEl) {
                settings = saveOrphanSettings({...settings, scopeFolder: scopeEl.value, scopeMode: (modeEl?.value as any) || settings.scopeMode});
            }
            result = await scanOrphanFiles({
                roots: opts?.roots,
                settings,
                scope: {mode: settings.scopeMode, folder: settings.scopeFolder},
                maxFiles: opts?.roots ? 2000 : 5000,
            });
            scanning = false;
            renderList();
        } catch (e) {
            scanning = false;
            renderList();
            const status = dialog.element.querySelector("#syfe-orphan-status") as HTMLElement | null;
            if (status) status.textContent = `扫描失败：${(e as Error)?.message || e}`;
            showMessage((e as Error)?.message || String(e), 4000, "error");
        }
    };

    const archiveSelected = async () => {
        if (!result || !selected.orphan.size) return;
        if (!window.confirm(`确定归档所选 ${selected.orphan.size} 个文件到「${settings.archiveFolder}」？`)) return;
        const items = result.files.filter(f => selected.orphan.has(f.path)).map(f => ({path: f.path, isDir: false}));
        const res = await archiveOrphanPaths(items, settings, result.roots);
        if (res.failed.length) showMessage(`已归档 ${res.archived.length} 个，失败 ${res.failed.length} 个：${res.failed[0].error}`, 5000, "error");
        else showMessage(`已归档 ${res.archived.length} 个文件`, 2500, "info");
        await scan();
    };

    const deleteSelected = async (tab: "orphan" | "emptyFiles" | "emptyFolders") => {
        if (!result) return;
        const keys = selected[tab];
        if (!keys.size) return;
        if (!window.confirm(`确定把所选 ${keys.size} 项移入回收站？`)) return;
        let items: {path: string; isDir?: boolean}[] = [];
        if (tab === "orphan") items = result.files.filter(f => keys.has(f.path)).map(f => ({path: f.path, isDir: false}));
        else if (tab === "emptyFiles") items = result.emptyFiles.filter(f => keys.has(f.path)).map(f => ({path: f.path, isDir: false}));
        else items = result.emptyFolders.filter(d => keys.has(d.path)).map(d => ({path: d.path, isDir: true}));
        const res = await deleteOrphanPaths(items, settings);
        if (res.failed.length) showMessage(`已删除 ${res.deleted.length} 项，失败 ${res.failed.length} 项：${res.failed[0].error}`, 5000, "error");
        else showMessage(`已移入回收站 ${res.deleted.length} 项`, 2500, "info");
        await scan();
    };

    const createSelectedBroken = async () => {
        if (!result) return;
        const items = result.broken.filter(b => selected.broken.has(b.id));
        if (!items.length) return;
        if (!window.confirm(`确定为 ${items.length} 条失效链接创建缺失文件？`)) return;
        let ok = 0;
        const fails: string[] = [];
        for (const item of items) {
            try {
                await createMissingFileFromLink(item);
                ok++;
            } catch (e) {
                fails.push(`${item.target}: ${(e as Error)?.message || e}`);
            }
        }
        if (fails.length) showMessage(`已创建 ${ok} 个，失败 ${fails.length} 个：${fails[0]}`, 5000, "error");
        else showMessage(`已创建 ${ok} 个缺失文件`, 2500, "info");
        await scan();
    };

    tabsEl.querySelectorAll<HTMLButtonElement>(".syfe-orphan__tab").forEach(btn => {
        btn.addEventListener("click", () => {
            activeTab = (btn.dataset.tab as UnlinkedFilesTab) || "orphan";
            renderList();
        });
    });

    renderSettings();
    renderList();
    void scan();
}