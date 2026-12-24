// 参考资源管理对话框（按功能并入本插件，不新增模块目录）：
// 管理本插件开发中参考过的 Obsidian 插件、思源插件与其他资料，支持状态/标签/备注/收藏/对应功能维护、
// 批量操作、JSON 导入导出、从本地参考库扫描同步，并持久化到本插件 reference-resources.json。
import {confirm, Dialog, showMessage} from "siyuan";
import {openWithExternalApp} from "../utils/external-app";
import {openExternalUrl} from "../utils/link-mount";
import {parseStoredData} from "../utils/stored-data";
import {
    allReferenceTags,
    allReferenceTaskTypes,
    countReferenceByStatus,
    countReferenceByTag,
    countReferenceByTaskType,
    countReferenceByType,
    createReferenceResource,
    defaultReferenceResourceSettings,
    defaultSiyuanPluginsRoot,
    ensureBuiltinReferenceResources,
    exportReferenceResources,
    filterReferenceResources,
    formatLocalDateTime,
    formatReferenceDateTime,
    importReferenceResources,
    isLocalPathAvailable,
    mergeScannedReferenceResources,
    normalizeReferenceDateTime,
    parseReferenceTagInput,
    patchReferenceResource,
    readReferenceUpstreamBaseline,
    REFERENCE_RESOURCES_STORAGE_FILE,
    REFERENCE_STATUS_LABELS,
    REFERENCE_STATUS_ORDER,
    REFERENCE_SYNC_MODE_LABELS,
    REFERENCE_SYNC_MODE_ORDER,
    REFERENCE_SYNC_STATUS_LABELS,
    REFERENCE_SYNC_STATUS_ORDER,
    REFERENCE_TASK_TYPES,
    REFERENCE_TYPE_LABELS,
    REFERENCE_TYPE_ORDER,
    ReferenceResource,
    ReferenceResourceFilter,
    ReferenceResourceSettings,
    ReferenceResourceStatus,
    ReferenceResourceType,
    ReferenceSyncMode,
    ReferenceSyncStatus,
    referenceResourceHasUpdates,
    refreshAllReferenceResourceUpstream,
    refreshReferenceResourceUpstream,
    restoreBuiltinReferenceResources,
    sanitizeReferenceResourceSettings,
    scanReferenceResources,
    shortReferenceCommit,
} from "../utils/reference-resources";

function esc(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function typeClass(type: ReferenceResourceType): string {
    return type === "obsidian" ? "obsidian" : type === "siyuan" ? "siyuan" : "other";
}

function typeShort(type: ReferenceResourceType): string {
    return type === "obsidian" ? "O" : type === "siyuan" ? "S" : "R";
}

async function copyText(value: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(value);
            return true;
        }
    } catch {
        // 回退 execCommand
    }
    try {
        const ta = document.createElement("textarea");
        ta.value = value;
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

function downloadJSON(filename: string, content: string): void {
    try {
        const blob = new Blob([content], {type: "application/json;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1200);
    } catch {
        // 忽略下载失败，剪贴板已尝试复制
    }
}

export function openReferenceResourcesDialog(plugin: any): void {
    let settings: ReferenceResourceSettings = defaultReferenceResourceSettings();
    let loading = true;
    let busy = false;
    let updatingUpstream = false;
    let currentId: string | null = null;
    const selected = new Set<string>();
    let filter: ReferenceResourceFilter = {
        query: "",
        type: "all",
        status: "all",
        tag: null,
        favoritesOnly: false,
        taskType: null,
    };

    const dialog = new Dialog({
        title: "参考资源管理",
        width: "1180px",
        height: "800px",
        content: `<div class="b3-dialog__content syfe-rr">
            <div class="syfe-rr__shell">
                <div class="syfe-rr__side" id="rr-side"></div>
                <div class="syfe-rr__main">
                    <div class="syfe-rr__toolbar">
                        <input class="b3-text-field syfe-rr__search" id="rr-search" type="search" placeholder="搜索名称、来源、任务类型、参考版本/提交、功能、备注…" autocomplete="off" />
                        <span class="syfe-rr__count" id="rr-count"></span>
                        <button class="b3-button b3-button--text" data-rr-act="new" title="新建一条参考资源">＋ 新建</button>
                        <button class="b3-button b3-button--text" data-rr-act="select-all">全选可见</button>
                        <button class="b3-button b3-button--text" data-rr-act="clear-selection">清空选择</button>
                    </div>
                    <div class="syfe-rr__batchbar" id="rr-batchbar"></div>
                    <div class="syfe-rr__list" id="rr-list"></div>
                </div>
                <div class="syfe-rr__detail" id="rr-detail"></div>
            </div>
            <div class="syfe-rr__statusbar">
                <span class="syfe-rr__hint" id="rr-status">参考资源只保存在本插件 reference-resources.json；参考档案、上游基线与更新扫描只读取本地参考目录的版本清单和 Git 历史。</span>
                <div class="syfe-rr__statusactions">
                    <button class="b3-button b3-button--text" data-rr-act="restore-builtin">恢复内置目录</button>
                    <button class="b3-button b3-button--text" data-rr-act="export">导出 JSON</button>
                    <button class="b3-button b3-button--text" data-rr-act="import">导入 JSON</button>
                    <input type="file" id="rr-import-file" accept=".json,application/json" hidden />
                    <button class="b3-button b3-button--cancel" data-rr-act="close">关闭</button>
                </div>
            </div>
        </div>`,
    });

    const root = dialog.element.querySelector(".syfe-rr") as HTMLElement;
    const sideEl = dialog.element.querySelector("#rr-side") as HTMLElement;
    const listEl = dialog.element.querySelector("#rr-list") as HTMLElement;
    const detailEl = dialog.element.querySelector("#rr-detail") as HTMLElement;
    const countEl = dialog.element.querySelector("#rr-count") as HTMLElement;
    const batchbarEl = dialog.element.querySelector("#rr-batchbar") as HTMLElement;
    const statusEl = dialog.element.querySelector("#rr-status") as HTMLElement;
    const searchEl = dialog.element.querySelector("#rr-search") as HTMLInputElement;

    const isAlive = (): boolean => !!root && root.isConnected;

    function setStatus(text: string): void {
        if (statusEl) statusEl.textContent = text;
    }

    function saveSettings(): void {
        settings.seeded = true;
        void plugin.saveData(REFERENCE_RESOURCES_STORAGE_FILE, settings).catch((err: any) => {
            console.warn("[reference-resources] save failed", err);
            if (isAlive()) showMessage(`保存参考资源失败：${String(err?.message || err)}`, 4000, "error");
        });
    }

    function resourceById(id: string | null): ReferenceResource | null {
        if (!id) return null;
        return settings.resources.find((item) => item.id === id) || null;
    }

    function applyFilter(patch: Partial<ReferenceResourceFilter> = {}): void {
        filter = {
            query: filter.query,
            type: "all",
            status: "all",
            tag: null,
            favoritesOnly: false,
            taskType: null,
            ...patch,
        };
    }

    function clearFilters(): void {
        filter = {
            query: "",
            type: "all",
            status: "all",
            tag: null,
            favoritesOnly: false,
            taskType: null,
        };
        if (searchEl) searchEl.value = "";
    }

    function updateToolbar(): void {
        if (!countEl) return;
        const visible = filterReferenceResources(settings.resources, filter);
        countEl.textContent = selected.size
            ? `已选 ${selected.size} · 显示 ${visible.length} / 共 ${settings.resources.length}`
            : `显示 ${visible.length} / 共 ${settings.resources.length}`;
        if (!batchbarEl) return;
        if (!selected.size) {
            batchbarEl.innerHTML = `<span class="syfe-rr__batchhint">勾选列表项后可批量收藏、设状态、加标签或删除；也可直接编辑右侧详情。</span>`;
            return;
        }
        const statusOptions = REFERENCE_STATUS_ORDER.map(
            (status) => `<option value="${status}">${REFERENCE_STATUS_LABELS[status]}</option>`,
        ).join("");
        batchbarEl.innerHTML = `<span class="syfe-rr__batchinfo">已选 ${selected.size} 项</span>
            <button class="b3-button b3-button--text" data-rr-act="batch-favorite" ${busy ? "disabled" : ""}>★ 收藏所选</button>
            <select class="b3-select syfe-rr__batchselect" id="rr-batch-status">${statusOptions}</select>
            <button class="b3-button b3-button--text" data-rr-act="batch-status" ${busy ? "disabled" : ""}>设状态</button>
            <input class="b3-text-field syfe-rr__batchinput" id="rr-batch-tag" type="text" placeholder="批量加标签，逗号分隔" />
            <button class="b3-button b3-button--text" data-rr-act="batch-tag" ${busy ? "disabled" : ""}>加标签</button>
            <button class="b3-button b3-button--text mod-warning" data-rr-act="batch-delete" ${busy ? "disabled" : ""}>删除所选</button>`;
    }

    function renderSidebar(): void {
        if (!sideEl) return;
        const statusCounts = countReferenceByStatus(settings.resources);
        const typeCounts = countReferenceByType(settings.resources);
        const taskCounts = countReferenceByTaskType(settings.resources);
        const tagCounts = countReferenceByTag(settings.resources);
        const favoritesCount = settings.resources.filter((item) => item.favorite).length;
        const allActive =
            filter.status === "all" &&
            filter.type === "all" &&
            !filter.tag &&
            !filter.favoritesOnly &&
            filter.taskType === null;
        const nav = (
            label: string,
            count: number,
            active: boolean,
            attrs: string,
            dot = "",
        ): string => `<div class="syfe-rr__nav${active ? " is-active" : ""}" ${attrs}>
                ${dot}<span class="syfe-rr__navlabel">${esc(label)}</span><span class="syfe-rr__navcount">${count}</span>
            </div>`;
        const statusRows = REFERENCE_STATUS_ORDER.map((status) =>
            nav(
                REFERENCE_STATUS_LABELS[status],
                statusCounts[status],
                filter.status === status &&
                    filter.type === "all" &&
                    !filter.tag &&
                    !filter.favoritesOnly &&
                    filter.taskType === null,
                `data-rr-act="filter-status" data-status="${status}"`,
                `<span class="syfe-rr__dot syfe-rr__dot--${status}"></span>`,
            ),
        ).join("");
        const typeRows = REFERENCE_TYPE_ORDER.map((type) =>
            nav(
                REFERENCE_TYPE_LABELS[type],
                typeCounts[type],
                filter.type === type &&
                    filter.status === "all" &&
                    !filter.tag &&
                    !filter.favoritesOnly &&
                    filter.taskType === null,
                `data-rr-act="filter-type" data-type="${type}"`,
                `<span class="syfe-rr__typedot syfe-rr__typedot--${typeClass(type)}">${typeShort(type)}</span>`,
            ),
        ).join("");
        const presentTaskTypes = allReferenceTaskTypes(settings.resources);
        const taskTypes = [...REFERENCE_TASK_TYPES];
        for (const taskType of presentTaskTypes) {
            if (!taskTypes.includes(taskType)) taskTypes.push(taskType);
        }
        const taskRows = taskTypes
            .map((taskType) =>
                nav(
                    taskType,
                    taskCounts.get(taskType) || 0,
                    filter.taskType === taskType,
                    `data-rr-act="filter-task-type" data-tasktype="${esc(taskType)}" title="按任务类型筛选 / 再次点击清除"`,
                    `<span class="syfe-rr__taskdot"></span>`,
                ),
            )
            .join("");
        const tags = allReferenceTags(settings.resources);
        const tagRows = tags.length
            ? tags
                  .map((tag) => {
                      const active = filter.tag === tag;
                      const count = tagCounts.get(tag) || 0;
                      return `<div class="syfe-rr__nav syfe-rr__nav--tag${active ? " is-active" : ""}" data-rr-act="filter-tag" data-tag="${esc(tag)}" title="点击筛选 / 再次点击清除">
                          <span class="syfe-rr__taghash">#</span><span class="syfe-rr__navlabel">${esc(tag)}</span><span class="syfe-rr__navcount">${count}</span>
                      </div>`;
                  })
                  .join("")
            : `<div class="syfe-rr__sideempty">暂无标签</div>`;
        const located = settings.resources.filter((item) => item.localPath && isLocalPathAvailable(item.localPath)).length;
        const defaultStatusOptions = REFERENCE_STATUS_ORDER.map(
            (status) => `<option value="${status}" ${settings.defaultStatus === status ? "selected" : ""}>${REFERENCE_STATUS_LABELS[status]}</option>`,
        ).join("");
        sideEl.innerHTML = `<div class="syfe-rr__sidehead"><span>视图</span></div>
            ${nav("全部资源", settings.resources.length, allActive, `data-rr-act="filter-all"`)}
            ${nav("★ 收藏", favoritesCount, filter.favoritesOnly && filter.taskType === null, `data-rr-act="filter-favorites"`)}
            ${statusRows}
            <div class="syfe-rr__sidehead"><span>任务类型</span>${filter.taskType ? `<button class="syfe-rr__minilink" data-rr-act="filter-task-type" data-tasktype="${esc(filter.taskType)}">清除</button>` : ""}</div>
            <div class="syfe-rr__taglist syfe-rr__tasklist">${taskRows}</div>
            <div class="syfe-rr__sidehead"><span>类型</span></div>
            ${typeRows}
            <div class="syfe-rr__sidehead"><span>标签</span>${filter.tag ? `<button class="syfe-rr__minilink" data-rr-act="filter-tag" data-tag="${esc(filter.tag)}">清除</button>` : ""}</div>
            <div class="syfe-rr__taglist">${tagRows}</div>
            <div class="syfe-rr__sidehead"><span>参考源</span></div>
            <div class="syfe-rr__rootsection">
                <div class="syfe-rr__rootlabel">Obsidian 参考库</div>
                <input class="b3-text-field syfe-rr__rootinput" id="rr-root-obsidian" type="text" value="${esc(settings.obsidianRoot)}" placeholder="例如 E:\\HOME\\Code\\obsidian\\obsidian-my-obsidian" />
                <div class="syfe-rr__rootbtns">
                    <button class="b3-button b3-button--outline syfe-rr__rootbtn" data-rr-act="scan" data-kind="obsidian" ${busy ? "disabled" : ""}>扫描 Obsidian 参考库</button>
                    <button class="b3-button b3-button--text syfe-rr__rootbtn" data-rr-act="open-root" data-kind="obsidian">打开目录</button>
                </div>
                <div class="syfe-rr__rootlabel">思源插件目录</div>
                <input class="b3-text-field syfe-rr__rootinput" id="rr-root-siyuan" type="text" value="${esc(settings.siyuanRoot)}" placeholder="工作空间/data/plugins" />
                <div class="syfe-rr__rootbtns">
                    <button class="b3-button b3-button--outline syfe-rr__rootbtn" data-rr-act="scan" data-kind="siyuan" ${busy ? "disabled" : ""}>扫描思源插件</button>
                    <button class="b3-button b3-button--text syfe-rr__rootbtn" data-rr-act="open-root" data-kind="siyuan">打开目录</button>
                </div>
                <button class="b3-button b3-button--outline syfe-rr__rootbtn syfe-rr__scanupdatesbtn" data-rr-act="scan-updates-all" ${updatingUpstream ? "disabled" : ""}>${updatingUpstream ? "正在扫描上游更新…" : "扫描全部参考后更新"}</button>
                <div class="syfe-rr__rootdesc">扫描按来源 id 合并，只补全空字段、更新版本与本地路径，不覆盖已有状态、标签、备注、收藏与参考档案。「扫描全部参考后更新」按参考提交或完成时间对比本地 Git 历史。</div>
            </div>
            <div class="syfe-rr__sidehead"><span>选项</span></div>
            <label class="syfe-rr__opt"><input type="checkbox" id="rr-opt-desc" ${settings.showDescriptions ? "checked" : ""} /><span>列表显示资源描述</span></label>
            <div class="syfe-rr__optrow"><span>新扫描默认状态</span><select class="b3-select syfe-rr__optselect" id="rr-opt-status">${defaultStatusOptions}</select></div>
            <div class="syfe-rr__sidestat">共 ${settings.resources.length} 个资源 · 已定位本地目录 ${located} 个<br/>内置 ${settings.resources.filter((item) => item.builtin).length} 个 · 自定义 ${settings.resources.filter((item) => !item.builtin).length} 个</div>`;
    }

    function renderList(): void {
        if (!listEl) return;
        const scrollTop = listEl.scrollTop;
        updateToolbar();
        if (loading) {
            listEl.innerHTML = `<div class="syfe-rr__empty">正在加载参考资源…</div>`;
            return;
        }
        const rows = filterReferenceResources(settings.resources, filter);
        if (!rows.length) {
            const hint = settings.resources.length
                ? "没有匹配当前筛选的参考资源。"
                : "还没有参考资源，可以新建，或在左侧填写参考源目录后扫描。";
            listEl.innerHTML = `<div class="syfe-rr__empty">${esc(hint)}</div>`;
            return;
        }
        const pathCache = new Map<string, boolean>();
        const pathOk = (p: string): boolean => {
            if (!p) return false;
            if (!pathCache.has(p)) pathCache.set(p, isLocalPathAvailable(p));
            return pathCache.get(p) || false;
        };
        listEl.innerHTML = rows
            .map((item) => {
                const tagBadges = item.tags
                    .slice(0, 5)
                    .map((tag) => `<span class="syfe-rr__tag">#${esc(tag)}</span>`)
                    .join("");
                const moreTags = item.tags.length > 5 ? `<span class="syfe-rr__tagmore">+${item.tags.length - 5}</span>` : "";
                const localBadge = item.localPath
                    ? `<span class="syfe-rr__locbadge ${pathOk(item.localPath) ? "is-ok" : "is-missing"}">${pathOk(item.localPath) ? "本地可用" : "本地未找到"}</span>`
                    : "";
                const hasUpdates = referenceResourceHasUpdates(item);
                return `<div class="syfe-rr__row${currentId === item.id ? " is-current" : ""}${item.status === "excluded" ? " is-excluded" : ""}" data-rr-row="${esc(item.id)}">
                    <input type="checkbox" class="syfe-rr__check" data-rr-check="${esc(item.id)}" ${selected.has(item.id) ? "checked" : ""} />
                    <span class="syfe-rr__typebadge syfe-rr__typebadge--${typeClass(item.type)}" title="${esc(REFERENCE_TYPE_LABELS[item.type])}">${typeShort(item.type)}</span>
                    <div class="syfe-rr__rowbody">
                        <div class="syfe-rr__rowtitle">
                            <span class="syfe-rr__name">${esc(item.name)}</span>
                            <button type="button" class="syfe-rr__star${item.favorite ? " is-on" : ""}" data-rr-act="toggle-favorite" data-id="${esc(item.id)}" title="${item.favorite ? "取消收藏" : "收藏"}">${item.favorite ? "★" : "☆"}</button>
                        </div>
                        <div class="syfe-rr__meta">
                            <span>${esc(item.sourceId || "自定义")}</span>
                            ${item.author ? `<span>${esc(item.author)}</span>` : ""}
                            ${item.version ? `<span>v${esc(item.version)}</span>` : ""}
                            ${item.referenceVersion ? `<span>参考 v${esc(item.referenceVersion)}</span>` : ""}
                            ${item.referenceCommit ? `<span title="参考提交 ${esc(item.referenceCommit)}">@${esc(shortReferenceCommit(item.referenceCommit))}</span>` : ""}
                            ${item.license ? `<span>${esc(item.license)}</span>` : ""}
                        </div>
                        ${settings.showDescriptions && item.description ? `<div class="syfe-rr__rowdesc">${esc(item.description)}</div>` : ""}
                        ${item.feature ? `<div class="syfe-rr__rowfeature">对应功能：${esc(item.feature)}</div>` : ""}
                        ${item.completedAt ? `<div class="syfe-rr__rowcompleted">参考完成：${esc(formatReferenceDateTime(item.completedAt))}</div>` : ""}
                        <div class="syfe-rr__badges">
                            <span class="syfe-rr__statuspill syfe-rr__statuspill--${item.status}">${esc(REFERENCE_STATUS_LABELS[item.status])}</span>
                            <span class="syfe-rr__taskpill">${esc(item.taskType || "未分类")}</span>
                            ${item.syncMode === "bidirectional" ? `<span class="syfe-rr__syncpill syfe-rr__syncpill--bidirectional" title="协作方向：${esc(REFERENCE_SYNC_MODE_LABELS.bidirectional)}">⇄ 双向</span>` : ""}
                            ${item.syncMode === "bidirectional" ? `<span class="syfe-rr__syncpill syfe-rr__syncpill--${item.syncStatus}" title="双向同步状态：${esc(REFERENCE_SYNC_STATUS_LABELS[item.syncStatus])}">${esc(REFERENCE_SYNC_STATUS_LABELS[item.syncStatus])}</span>` : ""}
                            ${hasUpdates ? `<span class="syfe-rr__updatepill">参考后有更新${item.newVersion ? ` · ${esc(item.newVersion)}` : ""}</span>` : ""}
                            ${localBadge}
                            ${tagBadges}${moreTags}
                            ${item.note ? `<span class="syfe-rr__notehint">有备注</span>` : ""}
                        </div>
                    </div>
                    <div class="syfe-rr__rowright">
                        ${item.url ? `<button type="button" class="syfe-rr__mini" data-rr-act="open-url" data-id="${esc(item.id)}" title="打开参考链接">↗</button>` : ""}
                        ${item.localPath ? `<button type="button" class="syfe-rr__mini" data-rr-act="open-path" data-id="${esc(item.id)}" title="打开本地目录">📁</button>` : ""}
                    </div>
                </div>`;
            })
            .join("");
        listEl.scrollTop = scrollTop;
    }

    function renderDetail(): void {
        if (!detailEl) return;
        const item = resourceById(currentId);
        if (!item) {
            detailEl.innerHTML = `<div class="syfe-rr__detailempty">选择一条参考资源查看、编辑状态、标签、备注、链接与本地路径；也可以点击上方「＋ 新建」。</div>`;
            return;
        }
        const localOk = item.localPath ? isLocalPathAvailable(item.localPath) : false;
        const typeOptions = REFERENCE_TYPE_ORDER.map(
            (type) => `<option value="${type}" ${item.type === type ? "selected" : ""}>${REFERENCE_TYPE_LABELS[type]}</option>`,
        ).join("");
        const statusOptions = REFERENCE_STATUS_ORDER.map(
            (status) => `<option value="${status}" ${item.status === status ? "selected" : ""}>${REFERENCE_STATUS_LABELS[status]}</option>`,
        ).join("");
        const syncModeOptions = REFERENCE_SYNC_MODE_ORDER.map(
            (mode) => `<option value="${mode}" ${item.syncMode === mode ? "selected" : ""}>${REFERENCE_SYNC_MODE_LABELS[mode]}</option>`,
        ).join("");
        const syncStatusOptions = REFERENCE_SYNC_STATUS_ORDER.map(
            (status) => `<option value="${status}" ${item.syncStatus === status ? "selected" : ""}>${REFERENCE_SYNC_STATUS_LABELS[status]}</option>`,
        ).join("");
        const taskTypeChoices = [...REFERENCE_TASK_TYPES];
        for (const taskType of allReferenceTaskTypes(settings.resources)) {
            if (taskType && !taskTypeChoices.includes(taskType)) taskTypeChoices.push(taskType);
        }
        if (item.taskType && !taskTypeChoices.includes(item.taskType)) taskTypeChoices.unshift(item.taskType);
        const taskTypeDatalist = taskTypeChoices
            .map((taskType) => `<option value="${esc(taskType)}"></option>`)
            .join("");
        const hasUpdates = referenceResourceHasUpdates(item);
        detailEl.innerHTML = `<div class="syfe-rr__detailhead">
                <div class="syfe-rr__detailtitle">${esc(item.name)}</div>
                <div class="syfe-rr__detailsub">${esc(item.id)}${item.sourceId ? ` · ${esc(item.sourceId)}` : ""}${item.builtin ? " · 内置目录" : " · 自定义"}</div>
            </div>
            <div class="syfe-rr__detailactions">
                <button class="b3-button b3-button--outline" data-rr-act="toggle-favorite" data-id="${esc(item.id)}">${item.favorite ? "★ 已收藏" : "☆ 收藏"}</button>
                ${item.url ? `<button class="b3-button b3-button--outline" data-rr-act="open-url" data-id="${esc(item.id)}">打开链接</button>` : ""}
                ${item.localPath ? `<button class="b3-button b3-button--outline" data-rr-act="open-path" data-id="${esc(item.id)}">打开本地目录</button><button class="b3-button b3-button--outline" data-rr-act="copy-path" data-id="${esc(item.id)}">复制路径</button>` : ""}
                ${item.localPath ? `<button class="b3-button b3-button--outline" data-rr-act="capture-baseline" data-id="${esc(item.id)}" ${updatingUpstream ? "disabled" : ""}>记录上游基线</button><button class="b3-button b3-button--outline" data-rr-act="scan-updates-current" data-id="${esc(item.id)}" ${updatingUpstream ? "disabled" : ""}>刷新参考后更新</button>` : ""}
            </div>
            <div class="syfe-rr__field">
                <div class="syfe-rr__fieldlabel">名称</div>
                <input class="b3-text-field syfe-rr__input" id="rr-f-name" type="text" value="${esc(item.name)}" />
            </div>
            <div class="syfe-rr__grid2">
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">类型</div>
                    <select class="b3-select syfe-rr__input" id="rr-f-type">${typeOptions}</select>
                </div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">状态</div>
                    <select class="b3-select syfe-rr__input" id="rr-f-status">${statusOptions}</select>
                </div>
            </div>
            <div class="syfe-rr__grid2">
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">同步方向</div>
                    <select class="b3-select syfe-rr__input" id="rr-f-syncmode">${syncModeOptions}</select>
                    <div class="syfe-rr__fielddesc">单向参考：只参考对方；双向同步：双方改动互相同步。</div>
                </div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">同步状态</div>
                    <select class="b3-select syfe-rr__input" id="rr-f-syncstatus" ${item.syncMode === "bidirectional" ? "" : "disabled"}>${syncStatusOptions}</select>
                    <div class="syfe-rr__fielddesc">双向同步条目用于标注当前是否已同步；暂只标注，不自动回写对端。</div>
                </div>
            </div>
            ${item.syncMode === "bidirectional" ? `<div class="syfe-rr__archivecard syfe-rr__synccard">
                <div class="syfe-rr__sectiontitle">双向同步标注</div>
                <div class="syfe-rr__fielddesc">只记录本插件相对对端的差异与相关提交，不会自动修改或同步对端仓库。</div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">差异</div>
                    <textarea class="b3-text-field syfe-rr__input syfe-rr__textarea syfe-rr__textarea--tall" id="rr-f-syncdiff" placeholder="记录本插件相对对端的差异（哪些改动尚未同步/已同步）">${esc(item.syncDiff)}</textarea>
                </div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">相关提交</div>
                    <textarea class="b3-text-field syfe-rr__input syfe-rr__textarea" id="rr-f-synccommits" placeholder="本插件侧相关提交，每行一条（短 hash 标题）">${esc(item.syncCommits)}</textarea>
                </div>
            </div>` : ""}
            <div class="syfe-rr__grid2">
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">任务类型</div>
                    <input class="b3-text-field syfe-rr__input" id="rr-f-tasktype" type="text" list="rr-tasktype-list" value="${esc(item.taskType)}" placeholder="功能迁移 / 功能补齐 / 缺陷修复…" />
                    <datalist id="rr-tasktype-list">${taskTypeDatalist}</datalist>
                </div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">参考完成时间</div>
                    <div class="syfe-rr__inlinerow">
                        <input class="b3-text-field syfe-rr__input" id="rr-f-completed" type="datetime-local" value="${esc(item.completedAt)}" />
                        <button type="button" class="b3-button b3-button--outline syfe-rr__smallbtn" data-rr-act="completed-now" data-id="${esc(item.id)}">现在</button>
                    </div>
                    <div class="syfe-rr__fielddesc">设为「已并入」且未填写时会自动记录当前时间。</div>
                </div>
            </div>
            <div class="syfe-rr__field">
                <div class="syfe-rr__fieldlabel">来源标识</div>
                <div class="syfe-rr__fielddesc">上游插件 id、模块目录名或自定义标识；扫描时按类型 + 来源标识合并。</div>
                <input class="b3-text-field syfe-rr__input" id="rr-f-source" type="text" value="${esc(item.sourceId)}" placeholder="例如 md-editor / siyuan-plugin-browser" />
            </div>
            <div class="syfe-rr__field">
                <div class="syfe-rr__fieldlabel">对应功能 / 并入位置</div>
                <div class="syfe-rr__fielddesc">记录该参考资源对应到本插件的哪项功能。</div>
                <input class="b3-text-field syfe-rr__input" id="rr-f-feature" type="text" value="${esc(item.feature)}" placeholder="例如 编辑工具条 / 浏览器套件" />
            </div>
            <div class="syfe-rr__archivecard">
                <div class="syfe-rr__sectiontitle">参考档案</div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">参考时的上游版本与提交</div>
                    <div class="syfe-rr__fielddesc">记录开始/完成参考时依据的上游版本与 Git 提交；「记录上游基线」读取本地参考目录当前 HEAD 与版本。</div>
                    <div class="syfe-rr__grid2">
                        <input class="b3-text-field syfe-rr__input" id="rr-f-refversion" type="text" value="${esc(item.referenceVersion)}" placeholder="参考版本，例如 4.1.15" />
                        <div class="syfe-rr__inlinerow">
                            <input class="b3-text-field syfe-rr__input" id="rr-f-refcommit" type="text" value="${esc(item.referenceCommit)}" placeholder="参考提交 hash" />
                            <button type="button" class="b3-button b3-button--outline syfe-rr__smallbtn" data-rr-act="capture-baseline" data-id="${esc(item.id)}" ${updatingUpstream ? "disabled" : ""}>取当前基线</button>
                        </div>
                    </div>
                </div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">已参考的功能</div>
                    <div class="syfe-rr__fielddesc">记录已从该参考资源迁入/补齐的功能，每行一项。</div>
                    <textarea class="b3-text-field syfe-rr__input syfe-rr__textarea" id="rr-f-referenced" placeholder="例如：自定义命令前缀/后缀插入&#10;正则替换命令">${esc(item.referencedFeatures)}</textarea>
                </div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">还没参考的功能</div>
                    <div class="syfe-rr__fielddesc">记录尚未迁入的功能或后续待办，每行一项。</div>
                    <textarea class="b3-text-field syfe-rr__input syfe-rr__textarea" id="rr-f-unreferenced" placeholder="例如：多光标编辑&#10;移动端同步">${esc(item.unreferencedFeatures)}</textarea>
                </div>
            </div>
            <div class="syfe-rr__upstream${hasUpdates ? " has-updates" : ""}">
                <div class="syfe-rr__upstreamhead">
                    <div>
                        <div class="syfe-rr__sectiontitle">参考之后的上游更新</div>
                        <div class="syfe-rr__fielddesc">按参考提交（无则按参考完成时间）对比本地参考目录的 Git 历史，自动列出新提交、新功能与新版本；字段可手动修正。</div>
                    </div>
                    <button type="button" class="b3-button b3-button--outline syfe-rr__smallbtn" data-rr-act="scan-updates-current" data-id="${esc(item.id)}" ${updatingUpstream ? "disabled" : ""}>${updatingUpstream ? "扫描中…" : "扫描上游更新"}</button>
                </div>
                ${hasUpdates ? `<div class="syfe-rr__updatebanner">参考之后发现上游更新，可对照下方内容决定是否继续迁移。</div>` : ""}
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">新版本</div>
                    <input class="b3-text-field syfe-rr__input" id="rr-f-newversion" type="text" value="${esc(item.newVersion)}" placeholder="参考之后上游发布的新版本或 tag" />
                </div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">新提交</div>
                    <textarea class="b3-text-field syfe-rr__input syfe-rr__textarea syfe-rr__textarea--tall" id="rr-f-newcommits" placeholder="参考完成后上游新增的提交，每行一条（短 hash 日期 标题）">${esc(item.newCommits)}</textarea>
                </div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">新功能</div>
                    <textarea class="b3-text-field syfe-rr__input syfe-rr__textarea" id="rr-f-newfeatures" placeholder="从上游新提交提取的新功能，每行一项">${esc(item.newFeatures)}</textarea>
                </div>
            </div>
            <div class="syfe-rr__grid2">
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">作者</div>
                    <input class="b3-text-field syfe-rr__input" id="rr-f-author" type="text" value="${esc(item.author)}" />
                </div>
                <div class="syfe-rr__field">
                    <div class="syfe-rr__fieldlabel">当前上游版本</div>
                    <input class="b3-text-field syfe-rr__input" id="rr-f-version" type="text" value="${esc(item.version)}" />
                </div>
            </div>
            <div class="syfe-rr__field">
                <div class="syfe-rr__fieldlabel">许可证</div>
                <input class="b3-text-field syfe-rr__input" id="rr-f-license" type="text" value="${esc(item.license)}" placeholder="MIT / GPL-3.0 / AGPL-3.0…" />
            </div>
            <div class="syfe-rr__field">
                <div class="syfe-rr__fieldlabel">参考链接</div>
                <input class="b3-text-field syfe-rr__input" id="rr-f-url" type="text" value="${esc(item.url)}" placeholder="https://github.com/…" />
            </div>
            <div class="syfe-rr__field">
                <div class="syfe-rr__fieldlabel">本地路径</div>
                <input class="b3-text-field syfe-rr__input" id="rr-f-path" type="text" value="${esc(item.localPath)}" placeholder="本地参考源码目录（可留空）" />
                <div class="syfe-rr__pathstate ${localOk ? "is-ok" : item.localPath ? "is-missing" : ""}" id="rr-f-pathstate">${item.localPath ? (localOk ? "✓ 本地目录可用" : "✕ 本地目录未找到") : "未设置本地路径"}</div>
            </div>
            <div class="syfe-rr__field">
                <div class="syfe-rr__fieldlabel">标签</div>
                <div class="syfe-rr__fielddesc">用逗号分隔；侧栏可按标签筛选。</div>
                <input class="b3-text-field syfe-rr__input" id="rr-f-tags" type="text" value="${esc(item.tags.join(", "))}" placeholder="编辑, 工具" />
            </div>
            <div class="syfe-rr__field">
                <div class="syfe-rr__fieldlabel">描述</div>
                <textarea class="b3-text-field syfe-rr__input syfe-rr__textarea" id="rr-f-desc" placeholder="参考资源的功能说明…">${esc(item.description)}</textarea>
            </div>
            <div class="syfe-rr__field">
                <div class="syfe-rr__fieldlabel">备注</div>
                <textarea class="b3-text-field syfe-rr__input syfe-rr__textarea" id="rr-f-note" placeholder="迁移记录、许可注意、差异说明、后续待办…">${esc(item.note)}</textarea>
            </div>
            <div class="syfe-rr__detailfooter">
                <button class="b3-button b3-button--outline mod-warning" data-rr-act="delete-current" data-id="${esc(item.id)}">删除该参考资源</button>
                ${item.builtin ? `<span class="syfe-rr__builtinhint">内置条目删除后可通过底部「恢复内置目录」补回。</span>` : ""}
            </div>`;
    }

    function renderAll(): void {
        if (!isAlive()) return;
        renderSidebar();
        renderList();
        renderDetail();
    }

    async function openUrlFor(item: ReferenceResource | null): Promise<void> {
        if (!item) return;
        const url = item.url.trim();
        if (!url) {
            showMessage("这条参考资源没有填写参考链接", 2600, "info");
            return;
        }
        try {
            openExternalUrl(url);
        } catch (err: any) {
            showMessage(`打开链接失败：${String(err?.message || err)}`, 4000, "error");
        }
    }

    async function openPathFor(item: ReferenceResource | null): Promise<void> {
        if (!item) return;
        const p = item.localPath.trim();
        if (!p) {
            showMessage("这条参考资源没有设置本地路径", 2600, "info");
            return;
        }
        if (!isLocalPathAvailable(p)) {
            showMessage(`本地目录不存在：${p}`, 4200, "error");
            return;
        }
        try {
            await openWithExternalApp(p);
        } catch (err: any) {
            showMessage(`打开本地目录失败：${String(err?.message || err)}`, 4500, "error");
        }
    }

    async function copyPathFor(item: ReferenceResource | null): Promise<void> {
        if (!item) return;
        const p = item.localPath.trim();
        if (!p) {
            showMessage("这条参考资源没有设置本地路径", 2600, "info");
            return;
        }
        const ok = await copyText(p);
        showMessage(ok ? "已复制本地路径" : "复制失败，请手动选择路径复制", ok ? 2000 : 3600, ok ? "info" : "error");
    }

    async function runScan(kind: "obsidian" | "siyuan"): Promise<void> {
        if (busy) return;
        const rootInput = root.querySelector(
            kind === "obsidian" ? "#rr-root-obsidian" : "#rr-root-siyuan",
        ) as HTMLInputElement | null;
        if (rootInput) {
            if (kind === "obsidian") settings.obsidianRoot = rootInput.value.trim();
            else settings.siyuanRoot = rootInput.value.trim();
        }
        saveSettings();
        busy = true;
        updateToolbar();
        const label = kind === "obsidian" ? "Obsidian 参考库" : "思源插件目录";
        setStatus(`正在扫描 ${label}…`);
        if (root) {
            root.querySelectorAll<HTMLButtonElement>(`[data-rr-act="scan"]`).forEach((btn) => {
                btn.disabled = true;
            });
        }
        await delay(30);
        try {
            const rootPath = kind === "obsidian" ? settings.obsidianRoot : settings.siyuanRoot;
            const scanned = scanReferenceResources(kind, rootPath);
            const merged = mergeScannedReferenceResources(settings, scanned);
            saveSettings();
            busy = false;
            renderAll();
            const unit = kind === "obsidian" ? "Obsidian 模块" : "思源插件";
            const msg = scanned.length
                ? `扫描完成：读取 ${scanned.length} 个 ${unit}，新增 ${merged.added}，更新 ${merged.updated}，未变化 ${merged.unchanged}`
                : `扫描完成：没有在目录里找到 ${unit}`;
            setStatus(msg);
            showMessage(msg, 4200, scanned.length ? "info" : "error");
        } catch (err: any) {
            busy = false;
            const msg = `扫描失败：${String(err?.message || err)}`;
            setStatus(msg);
            renderSidebar();
            renderList();
            showMessage(msg, 5200, "error");
        }
    }

    async function captureBaselineFor(
        item: ReferenceResource | null,
        opts: {silent?: boolean} = {},
    ): Promise<void> {
        if (!item) return;
        const p = item.localPath.trim();
        if (!p) {
            if (!opts.silent) showMessage("这条参考资源没有设置本地路径，无法读取上游基线", 3200, "info");
            return;
        }
        if (!isLocalPathAvailable(p)) {
            if (!opts.silent) showMessage(`本地目录不存在：${p}`, 4200, "error");
            return;
        }
        if (updatingUpstream) return;
        updatingUpstream = true;
        try {
            if (!opts.silent) setStatus(`正在读取「${item.name}」的上游版本与提交…`);
            if (isAlive()) {
                renderSidebar();
                renderList();
                if (currentId === item.id) renderDetail();
            }
            await delay(20);
            const baseline = await readReferenceUpstreamBaseline(p);
            if (!baseline) {
                updatingUpstream = false;
                if (isAlive()) renderAll();
                if (!opts.silent) {
                    const msg = "读取上游基线失败：本地目录里没有 Git 仓库，也没有找到 manifest/package 版本清单";
                    setStatus(msg);
                    showMessage(msg, 4200, "error");
                }
                return;
            }
            const patch: Partial<ReferenceResource> = {
                newCommits: "",
                newFeatures: "",
                newVersion: "",
            };
            if (baseline.commit) patch.referenceCommit = baseline.commit;
            if (baseline.version) patch.referenceVersion = baseline.version;
            if (!patch.referenceCommit && !patch.referenceVersion) {
                updatingUpstream = false;
                if (isAlive()) renderAll();
                if (!opts.silent) showMessage("没有读取到版本或提交；请确认本地目录是 Git 仓库或包含版本清单", 4200, "info");
                return;
            }
            patchReferenceResource(item, patch);
            saveSettings();
            updatingUpstream = false;
            if (isAlive()) {
                renderSidebar();
                renderList();
                if (currentId === item.id) renderDetail();
            }
            const parts: string[] = [];
            if (baseline.commit) parts.push(`提交 ${shortReferenceCommit(baseline.commit)}`);
            if (baseline.version) parts.push(`版本 ${baseline.version}`);
            const msg = `已记录「${item.name}」上游基线：${parts.join("，")}`;
            if (!opts.silent) {
                setStatus(msg);
                showMessage(msg, 3200, "info");
            } else {
                setStatus(`已自动记录「${item.name}」参考基线：${parts.join("，")}`);
            }
        } catch (err: any) {
            updatingUpstream = false;
            if (isAlive()) renderAll();
            if (!opts.silent) {
                const msg = `读取上游基线失败：${String(err?.message || err)}`;
                setStatus(msg);
                showMessage(msg, 4600, "error");
            }
        }
    }

    async function runUpstreamScanCurrent(item: ReferenceResource | null): Promise<void> {
        if (!item || updatingUpstream) return;
        updatingUpstream = true;
        try {
            setStatus(`正在检查「${item.name}」参考之后的上游更新…`);
            if (isAlive()) {
                renderSidebar();
                renderList();
                renderDetail();
            }
            await delay(20);
            const check = await refreshReferenceResourceUpstream(item);
            saveSettings();
            updatingUpstream = false;
            if (isAlive()) renderAll();
            const msg = check.ok
                ? `上游检查：${item.name} · ${check.message}`
                : `上游检查失败：${check.message}`;
            setStatus(msg);
            showMessage(msg, 4600, check.ok ? "info" : "error");
        } catch (err: any) {
            updatingUpstream = false;
            if (isAlive()) renderAll();
            const msg = `上游检查失败：${String(err?.message || err)}`;
            setStatus(msg);
            showMessage(msg, 4600, "error");
        }
    }

    async function runUpstreamScanAll(): Promise<void> {
        if (updatingUpstream) return;
        updatingUpstream = true;
        try {
            setStatus("正在扫描已记录参考基线的本地资源，对照上游 Git 历史检查新提交、新功能与新版本…");
            if (isAlive()) {
                renderSidebar();
                renderList();
                renderDetail();
            }
            await delay(30);
            const result = await refreshAllReferenceResourceUpstream(settings.resources);
            saveSettings();
            updatingUpstream = false;
            if (isAlive()) renderAll();
            const msg = `上游更新扫描完成：检查 ${result.checked} 个，更新 ${result.updated} 个，发现参考后更新 ${result.withUpdates} 个${result.failed ? `，检查失败/跳过 ${result.failed} 个` : ""}（仅扫描已记录参考版本/提交/完成时间且本地可用的目录）`;
            setStatus(msg);
            showMessage(msg, 5200, "info");
        } catch (err: any) {
            updatingUpstream = false;
            if (isAlive()) renderAll();
            const msg = `扫描上游更新失败：${String(err?.message || err)}`;
            setStatus(msg);
            showMessage(msg, 5000, "error");
        }
    }

    function handleImportText(raw: string): void {
        try {
            const result = importReferenceResources(settings, raw);
            settings.seeded = true;
            saveSettings();
            renderAll();
            const msg = `导入完成：新增 ${result.added}，更新 ${result.updated}`;
            setStatus(msg);
            showMessage(msg, 3600, "info");
        } catch (err: any) {
            const msg = `导入失败：${String(err?.message || err)}`;
            setStatus(msg);
            showMessage(msg, 5000, "error");
        }
    }

    function handleExport(): void {
        const json = exportReferenceResources(settings);
        downloadJSON("reference-resources.json", json);
        void copyText(json).then((ok) => {
            showMessage(
                ok ? "已导出 reference-resources.json，并复制到剪贴板" : "已导出 reference-resources.json",
                3200,
                "info",
            );
        });
    }

    function deleteResources(ids: string[], title: string, message: string): void {
        if (!ids.length) return;
        confirm(title, message, () => {
            const removing = new Set(ids);
            settings.resources = settings.resources.filter((item) => !removing.has(item.id));
            for (const id of ids) selected.delete(id);
            if (currentId && removing.has(currentId)) currentId = null;
            saveSettings();
            renderAll();
            showMessage(`已删除 ${ids.length} 条参考资源`, 2400, "info");
        });
    }

    function updateDetailField(field: string, value: string): void {
        const item = resourceById(currentId);
        if (!item) return;
        switch (field) {
            case "name":
                patchReferenceResource(item, {name: value.trim().slice(0, 160) || item.sourceId || "未命名参考资源"});
                saveSettings();
                renderSidebar();
                renderList();
                return;
            case "source":
                patchReferenceResource(item, {sourceId: value.trim().slice(0, 160)});
                saveSettings();
                renderSidebar();
                renderList();
                return;
            case "feature":
                patchReferenceResource(item, {feature: value.trim().slice(0, 240)});
                saveSettings();
                renderList();
                return;
            case "tasktype":
                patchReferenceResource(item, {taskType: value.trim().slice(0, 80) || "未分类"});
                saveSettings();
                renderSidebar();
                renderList();
                return;
            case "completed":
                patchReferenceResource(item, {completedAt: normalizeReferenceDateTime(value)});
                saveSettings();
                renderList();
                return;
            case "refversion":
                patchReferenceResource(item, {referenceVersion: value.trim().slice(0, 80)});
                saveSettings();
                renderList();
                return;
            case "refcommit":
                patchReferenceResource(item, {referenceCommit: value.trim().slice(0, 80)});
                saveSettings();
                renderList();
                return;
            case "referenced":
                patchReferenceResource(item, {referencedFeatures: value.slice(0, 4000)});
                saveSettings();
                renderList();
                return;
            case "unreferenced":
                patchReferenceResource(item, {unreferencedFeatures: value.slice(0, 4000)});
                saveSettings();
                renderList();
                return;
            case "newversion":
                patchReferenceResource(item, {newVersion: value.trim().slice(0, 80)});
                saveSettings();
                renderList();
                return;
            case "newcommits":
                patchReferenceResource(item, {newCommits: value.slice(0, 12000)});
                saveSettings();
                renderList();
                return;
            case "newfeatures":
                patchReferenceResource(item, {newFeatures: value.slice(0, 6000)});
                saveSettings();
                renderList();
                return;
            case "author":
                patchReferenceResource(item, {author: value.trim().slice(0, 160)});
                saveSettings();
                renderList();
                return;
            case "version":
                patchReferenceResource(item, {version: value.trim().slice(0, 80)});
                saveSettings();
                renderList();
                return;
            case "license":
                patchReferenceResource(item, {license: value.trim().slice(0, 160)});
                saveSettings();
                renderList();
                return;
            case "url":
                patchReferenceResource(item, {url: value.trim().slice(0, 1000)});
                saveSettings();
                renderList();
                renderDetail();
                return;
            case "path":
                patchReferenceResource(item, {localPath: value.trim().slice(0, 1000)});
                saveSettings();
                renderList();
                renderDetail();
                return;
            case "tags":
                patchReferenceResource(item, {tags: parseReferenceTagInput(value)});
                saveSettings();
                renderSidebar();
                renderList();
                return;
            case "description":
                patchReferenceResource(item, {description: value.trim().slice(0, 3000)});
                saveSettings();
                renderList();
                return;
            case "note":
                patchReferenceResource(item, {note: value.slice(0, 4000)});
                saveSettings();
                renderList();
                return;
            case "syncdiff":
                patchReferenceResource(item, {syncDiff: value.slice(0, 8000)});
                saveSettings();
                renderList();
                return;
            case "synccommits":
                patchReferenceResource(item, {syncCommits: value.slice(0, 6000)});
                saveSettings();
                renderList();
                return;
            default:
                return;
        }
    }

    root.addEventListener("input", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (target instanceof HTMLInputElement && target.id === "rr-search") {
            filter.query = target.value;
            renderList();
        }
    });

    root.addEventListener("change", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (!target) return;
        if (target instanceof HTMLInputElement && target.hasAttribute("data-rr-check")) {
            const id = target.getAttribute("data-rr-check") || "";
            if (id) {
                if (target.checked) selected.add(id);
                else selected.delete(id);
                updateToolbar();
            }
            return;
        }
        if (target instanceof HTMLInputElement && target.id === "rr-import-file") {
            const file = target.files?.[0];
            target.value = "";
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => handleImportText(String(reader.result || ""));
            reader.onerror = () => showMessage("读取导入文件失败", 3600, "error");
            reader.readAsText(file);
            return;
        }
        if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement)) {
            return;
        }
        if (target.id === "rr-root-obsidian" && target instanceof HTMLInputElement) {
            settings.obsidianRoot = target.value.trim();
            saveSettings();
            renderSidebar();
            return;
        }
        if (target.id === "rr-root-siyuan" && target instanceof HTMLInputElement) {
            settings.siyuanRoot = target.value.trim();
            saveSettings();
            renderSidebar();
            return;
        }
        if (target.id === "rr-opt-desc" && target instanceof HTMLInputElement) {
            settings.showDescriptions = target.checked;
            saveSettings();
            renderList();
            return;
        }
        if (target.id === "rr-opt-status" && target instanceof HTMLSelectElement) {
            settings.defaultStatus = target.value as ReferenceResourceStatus;
            saveSettings();
            return;
        }
        switch (target.id) {
            case "rr-f-name":
                updateDetailField("name", target.value);
                return;
            case "rr-f-type": {
                const item = resourceById(currentId);
                if (item) {
                    patchReferenceResource(item, {type: target.value as ReferenceResourceType});
                    saveSettings();
                    renderAll();
                }
                return;
            }
            case "rr-f-status": {
                const item = resourceById(currentId);
                if (item) {
                    const status = target.value as ReferenceResourceStatus;
                    const patch: Partial<ReferenceResource> = {status};
                    if (status === "included" && !item.completedAt) {
                        patch.completedAt = formatLocalDateTime(new Date());
                    }
                    patchReferenceResource(item, patch);
                    saveSettings();
                    renderAll();
                    if (status === "included" && (!item.referenceCommit || !item.referenceVersion)) {
                        void captureBaselineFor(item, {silent: true});
                    }
                }
                return;
            }
            case "rr-f-syncmode": {
                const item = resourceById(currentId);
                if (item) {
                    const mode = target.value as ReferenceSyncMode;
                    const patch: Partial<ReferenceResource> = {syncMode: mode};
                    if (mode === "bidirectional" && item.syncMode !== "bidirectional") patch.syncStatus = "unsynced";
                    if (mode === "one-way") patch.syncStatus = "synced";
                    patchReferenceResource(item, patch);
                    saveSettings();
                    renderAll();
                    setStatus(
                        mode === "bidirectional"
                            ? `已将「${item.name}」设为双向同步（仅标注差异/提交/未同步，不会自动同步对端仓库）`
                            : `已将「${item.name}」设为单向参考`,
                    );
                }
                return;
            }
            case "rr-f-syncstatus": {
                const item = resourceById(currentId);
                if (item) {
                    patchReferenceResource(item, {syncStatus: target.value as ReferenceSyncStatus});
                    saveSettings();
                    renderAll();
                }
                return;
            }
            case "rr-f-tasktype":
                updateDetailField("tasktype", target.value);
                return;
            case "rr-f-completed":
                updateDetailField("completed", target.value);
                return;
            case "rr-f-refversion":
                updateDetailField("refversion", target.value);
                return;
            case "rr-f-refcommit":
                updateDetailField("refcommit", target.value);
                return;
            case "rr-f-referenced":
                updateDetailField("referenced", target.value);
                return;
            case "rr-f-unreferenced":
                updateDetailField("unreferenced", target.value);
                return;
            case "rr-f-newversion":
                updateDetailField("newversion", target.value);
                return;
            case "rr-f-newcommits":
                updateDetailField("newcommits", target.value);
                return;
            case "rr-f-newfeatures":
                updateDetailField("newfeatures", target.value);
                return;
            case "rr-f-source":
                updateDetailField("source", target.value);
                return;
            case "rr-f-feature":
                updateDetailField("feature", target.value);
                return;
            case "rr-f-author":
                updateDetailField("author", target.value);
                return;
            case "rr-f-version":
                updateDetailField("version", target.value);
                return;
            case "rr-f-license":
                updateDetailField("license", target.value);
                return;
            case "rr-f-url":
                updateDetailField("url", target.value);
                return;
            case "rr-f-path":
                updateDetailField("path", target.value);
                return;
            case "rr-f-tags":
                updateDetailField("tags", target.value);
                renderDetail();
                return;
            case "rr-f-desc":
                updateDetailField("description", target.value);
                return;
            case "rr-f-note":
                updateDetailField("note", target.value);
                return;
            case "rr-f-syncdiff":
                updateDetailField("syncdiff", target.value);
                return;
            case "rr-f-synccommits":
                updateDetailField("synccommits", target.value);
                return;
            default:
                return;
        }
    });

    root.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (!target) return;
        if (target instanceof HTMLInputElement && target.hasAttribute("data-rr-check")) return;
        const actEl = target.closest("[data-rr-act]") as HTMLElement | null;
        if (actEl) {
            ev.stopPropagation();
            const act = actEl.getAttribute("data-rr-act") || "";
            const id = actEl.getAttribute("data-id") || currentId || "";
            switch (act) {
                case "close":
                    dialog.destroy();
                    return;
                case "new": {
                    const item = createReferenceResource(settings, "other");
                    clearFilters();
                    currentId = item.id;
                    saveSettings();
                    renderAll();
                    window.setTimeout(() => {
                        if (!isAlive()) return;
                        const input = detailEl.querySelector("#rr-f-name") as HTMLInputElement | null;
                        input?.focus();
                        input?.select();
                    }, 30);
                    setStatus("已新建参考资源，请在右侧填写名称、类型与来源标识。");
                    return;
                }
                case "select-all": {
                    for (const item of filterReferenceResources(settings.resources, filter)) selected.add(item.id);
                    renderList();
                    return;
                }
                case "clear-selection":
                    selected.clear();
                    renderList();
                    return;
                case "filter-all":
                    clearFilters();
                    renderSidebar();
                    renderList();
                    return;
                case "filter-favorites":
                    applyFilter({favoritesOnly: true});
                    renderSidebar();
                    renderList();
                    return;
                case "filter-status": {
                    const status = (actEl.getAttribute("data-status") || "all") as ReferenceResourceStatus;
                    applyFilter({status});
                    renderSidebar();
                    renderList();
                    return;
                }
                case "filter-type": {
                    const type = (actEl.getAttribute("data-type") || "all") as ReferenceResourceType;
                    applyFilter({type});
                    renderSidebar();
                    renderList();
                    return;
                }
                case "filter-task-type": {
                    const taskType = actEl.getAttribute("data-tasktype") || "";
                    applyFilter({taskType: filter.taskType === taskType ? null : taskType});
                    renderSidebar();
                    renderList();
                    return;
                }
                case "filter-tag": {
                    const tag = actEl.getAttribute("data-tag") || "";
                    applyFilter({tag: filter.tag === tag ? null : tag});
                    renderSidebar();
                    renderList();
                    return;
                }
                case "toggle-favorite": {
                    const item = resourceById(id);
                    if (!item) return;
                    patchReferenceResource(item, {favorite: !item.favorite});
                    saveSettings();
                    renderSidebar();
                    renderList();
                    if (currentId) renderDetail();
                    return;
                }
                case "open-url":
                    void openUrlFor(resourceById(id));
                    return;
                case "open-path":
                    void openPathFor(resourceById(id));
                    return;
                case "copy-path":
                    void copyPathFor(resourceById(id));
                    return;
                case "scan":
                    void runScan(actEl.getAttribute("data-kind") === "siyuan" ? "siyuan" : "obsidian");
                    return;
                case "capture-baseline":
                    void captureBaselineFor(resourceById(id));
                    return;
                case "completed-now": {
                    const item = resourceById(id);
                    if (!item) return;
                    patchReferenceResource(item, {completedAt: formatLocalDateTime(new Date())});
                    saveSettings();
                    renderAll();
                    setStatus(`已将「${item.name}」的参考完成时间设为现在（${formatReferenceDateTime(item.completedAt)}）`);
                    return;
                }
                case "scan-updates-current":
                    void runUpstreamScanCurrent(resourceById(id));
                    return;
                case "scan-updates-all":
                    void runUpstreamScanAll();
                    return;
                case "open-root": {
                    const kind = actEl.getAttribute("data-kind") === "siyuan" ? "siyuan" : "obsidian";
                    const p = kind === "obsidian" ? settings.obsidianRoot : settings.siyuanRoot;
                    if (!p) {
                        showMessage(kind === "obsidian" ? "请先填写 Obsidian 参考库目录" : "请先填写思源插件目录", 3000, "info");
                        return;
                    }
                    if (!isLocalPathAvailable(p)) {
                        showMessage(`目录不存在：${p}`, 4200, "error");
                        return;
                    }
                    void openWithExternalApp(p).catch((err: any) => {
                        showMessage(`打开目录失败：${String(err?.message || err)}`, 4500, "error");
                    });
                    return;
                }
                case "restore-builtin": {
                    const added = restoreBuiltinReferenceResources(settings);
                    if (!added) {
                        showMessage("内置目录已完整，不需要恢复", 2600, "info");
                        return;
                    }
                    saveSettings();
                    renderAll();
                    showMessage(`已补回 ${added} 个内置参考资源`, 3000, "info");
                    return;
                }
                case "export":
                    handleExport();
                    return;
                case "import": {
                    const input = dialog.element.querySelector("#rr-import-file") as HTMLInputElement | null;
                    input?.click();
                    return;
                }
                case "delete-current": {
                    const item = resourceById(id);
                    if (!item) return;
                    deleteResources(
                        [item.id],
                        "删除参考资源",
                        `确定删除「${item.name}」？只删除本插件里的这条资源记录，不会删除本地参考源码。`,
                    );
                    return;
                }
                case "batch-favorite": {
                    const ids = Array.from(selected);
                    if (!ids.length) return;
                    for (const item of settings.resources) {
                        if (selected.has(item.id) && !item.favorite) {
                            patchReferenceResource(item, {favorite: true});
                        }
                    }
                    saveSettings();
                    renderAll();
                    showMessage(`已收藏所选 ${ids.length} 条参考资源`, 2600, "info");
                    return;
                }
                case "batch-status": {
                    const select = batchbarEl.querySelector("#rr-batch-status") as HTMLSelectElement | null;
                    const status = (select?.value || "referenced") as ReferenceResourceStatus;
                    if (!selected.size) return;
                    for (const item of settings.resources) {
                        if (selected.has(item.id)) patchReferenceResource(item, {status});
                    }
                    saveSettings();
                    renderAll();
                    showMessage(`已将所选 ${selected.size} 条设为「${REFERENCE_STATUS_LABELS[status]}」`, 2600, "info");
                    return;
                }
                case "batch-tag": {
                    const input = batchbarEl.querySelector("#rr-batch-tag") as HTMLInputElement | null;
                    const newTags = parseReferenceTagInput(input?.value || "");
                    if (!selected.size) return;
                    if (!newTags.length) {
                        showMessage("请输入要添加的标签", 2600, "info");
                        input?.focus();
                        return;
                    }
                    for (const item of settings.resources) {
                        if (!selected.has(item.id)) continue;
                        const merged = [...item.tags];
                        const existingLower = new Set(merged.map((tag) => tag.toLowerCase()));
                        for (const tag of newTags) {
                            if (!existingLower.has(tag.toLowerCase())) {
                                merged.push(tag);
                                existingLower.add(tag.toLowerCase());
                            }
                        }
                        patchReferenceResource(item, {tags: merged});
                    }
                    saveSettings();
                    renderAll();
                    showMessage(`已为所选 ${selected.size} 条添加标签：${newTags.join("、")}`, 2800, "info");
                    return;
                }
                case "batch-delete": {
                    const ids = Array.from(selected);
                    deleteResources(
                        ids,
                        "批量删除参考资源",
                        `确定删除所选的 ${ids.length} 条参考资源？只删除本插件里的记录，不会删除本地源码。`,
                    );
                    return;
                }
                default:
                    return;
            }
        }
        const row = target.closest("[data-rr-row]") as HTMLElement | null;
        if (row) {
            currentId = row.getAttribute("data-rr-row") || null;
            renderList();
            renderDetail();
        }
    });

    async function init(): Promise<void> {
        try {
            const raw = await plugin.loadData(REFERENCE_RESOURCES_STORAGE_FILE);
            settings = sanitizeReferenceResourceSettings(parseStoredData(raw));
            if (!settings.siyuanRoot) {
                const fallback = defaultSiyuanPluginsRoot();
                if (fallback && !parseStoredData(raw)?.siyuanRoot) settings.siyuanRoot = fallback;
            }
            const seededNow = ensureBuiltinReferenceResources(settings);
            if (seededNow) saveSettings();
        } catch (err) {
            console.warn("[reference-resources] load settings failed", err);
            settings = defaultReferenceResourceSettings();
            ensureBuiltinReferenceResources(settings);
            saveSettings();
        }
        if (!isAlive()) return;
        loading = false;
        searchEl.value = filter.query;
        renderAll();
    }

    renderAll();
    void init();
}