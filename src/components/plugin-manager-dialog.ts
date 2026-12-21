// 插件管理器对话框（better-manager 按功能并入）：
// 对思源已安装插件做分组、标签、备注、自定义显示名、搜索筛选与批量启停。
// 启停直接调用思源自身的插件入口并持久化；分组/标签/备注只存本插件 plugin-manager.json。
import {confirm, Dialog, showMessage} from "siyuan";
import {postJSON} from "../api/file";
import {openExternalUrl} from "../utils/link-mount";
import {isMobileFrontend} from "../utils/platform";
import {parseStoredData} from "../utils/stored-data";
import {
    colorForPluginManagerIndex,
    countPluginManagerByGroup,
    countPluginManagerByTag,
    DEFAULT_PLUGIN_MANAGER_SETTINGS,
    filterPluginManagerPlugins,
    PLUGIN_MANAGER_STORAGE_FILE,
    PluginManagerFilter,
    PluginManagerPluginView,
    PluginManagerRecord,
    PluginManagerSettings,
    pluginManagerDisplayName,
    sanitizePluginManagerSettings,
    slugifyPluginManagerName,
    uniquePluginManagerName,
} from "../utils/plugin-manager";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function localized(value: any): string {
    if (typeof value === "string") return value;
    if (value && typeof value === "object") return value["zh-CN"] || value.default || Object.values(value)[0] || "";
    return "";
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function runtimePluginNames(): Set<string> {
    const arr = (window as any)?.siyuan?.ws?.app?.plugins;
    const names = new Set<string>();
    if (Array.isArray(arr)) {
        for (const item of arr) {
            if (item && typeof item.name === "string") names.add(item.name);
        }
    }
    return names;
}

function frontendName(): string {
    return isMobileFrontend() ? "mobile" : "desktop";
}

function selfPluginId(plugin: any): string {
    return typeof plugin?.name === "string" && plugin.name ? plugin.name : "siyuan-virtual-tree";
}

function toView(raw: any, settings: PluginManagerSettings, selfId: string, runtime: Set<string>): PluginManagerPluginView {
    const id = typeof raw?.name === "string" ? raw.name : "";
    const record = settings.records[id];
    const tags = (record?.tags || []).filter((tagId) => settings.tags.some((tag) => tag.id === tagId));
    const group = record?.group && settings.groups.some((item) => item.id === record.group) ? record.group : "";
    const fronts = Array.isArray(raw?.frontends) ? raw.frontends.map((value: any) => String(value || "").toLowerCase()) : [];
    const hasDesktop = fronts.some((value: string) => value.includes("desktop"));
    const hasMobile = fronts.some((value: string) => value.includes("mobile"));
    const isDesktopOnly = fronts.length > 0 && hasDesktop && !hasMobile;
    return {
        id,
        name: raw?.preferredName || localized(raw?.displayName) || id,
        alias: record?.alias || "",
        description: raw?.preferredDesc || localized(raw?.description) || "",
        author: typeof raw?.author === "string" ? raw.author : "",
        version: typeof raw?.version === "string" ? raw.version : "",
        url: typeof raw?.url === "string" ? raw.url : typeof raw?.repoURL === "string" ? raw.repoURL : "",
        iconURL: typeof raw?.iconURL === "string" ? raw.iconURL : "",
        isDesktopOnly,
        enabled: raw?.enabled === true,
        running: runtime.has(id),
        isSelf: id === selfId,
        group,
        tags,
        note: record?.note || "",
    };
}

/** 命令面板/快捷键入口：切换插件管理器列表是否显示插件描述。 */
export async function togglePluginManagerShowDescriptions(plugin: any): Promise<boolean> {
    let settings: PluginManagerSettings = {...DEFAULT_PLUGIN_MANAGER_SETTINGS, records: {}, groups: [], tags: []};
    try {
        const raw = await plugin?.loadData?.(PLUGIN_MANAGER_STORAGE_FILE);
        settings = sanitizePluginManagerSettings(parseStoredData(raw));
    } catch (err) {
        console.warn("[plugin-manager] load settings failed", err);
    }
    settings.showDescriptions = !settings.showDescriptions;
    try {
        await plugin?.saveData?.(PLUGIN_MANAGER_STORAGE_FILE, settings);
    } catch (err: any) {
        showMessage(`保存插件管理器配置失败：${String(err?.message || err)}`, 4000, "error");
        return settings.showDescriptions;
    }
    showMessage(settings.showDescriptions ? "插件管理器已开启列表描述显示" : "插件管理器已关闭列表描述显示", 2500, "info");
    return settings.showDescriptions;
}

export function openPluginManagerDialog(plugin: any): void {
    let settings: PluginManagerSettings = {...DEFAULT_PLUGIN_MANAGER_SETTINGS, records: {}, groups: [], tags: []};
    let rawPackages: any[] = [];
    let plugins: PluginManagerPluginView[] = [];
    let loading = true;
    let loadError = "";
    let busy = false;
    let loadSeq = 0;
    const selected = new Set<string>();
    let currentId: string | null = null;
    let filter: PluginManagerFilter = {query: "", status: "all", group: null, tag: null};
    const selfId = selfPluginId(plugin);

    const dialog = new Dialog({
        title: "插件管理器",
        width: "1120px",
        height: "780px",
        content: `<div class="b3-dialog__content syfe-pm">
            <div class="syfe-pm__shell">
                <div class="syfe-pm__side" id="pm-side"></div>
                <div class="syfe-pm__main">
                    <div class="syfe-pm__toolbar">
                        <input class="b3-text-field syfe-pm__search" id="pm-search" type="search" placeholder="搜索名称、id、作者、备注…" autocomplete="off" />
                        <span class="syfe-pm__count" id="pm-count"></span>
                        <button class="b3-button b3-button--text" data-pm-act="select-all">全选可见</button>
                        <button class="b3-button b3-button--text" data-pm-act="clear-selection">清空选择</button>
                        <button class="b3-button b3-button--text" data-pm-act="refresh">刷新列表</button>
                        <div class="syfe-pm__batch" id="pm-batch"></div>
                    </div>
                    <div class="syfe-pm__list" id="pm-list"></div>
                </div>
                <div class="syfe-pm__detail" id="pm-detail"></div>
            </div>
            <div class="syfe-pm__statusbar">
                <span class="syfe-pm__hint" id="pm-status">分组、标签、备注和显示名只保存在本插件；启用/停用由思源自己持久化。</span>
                <button class="b3-button b3-button--cancel" data-pm-act="close">关闭</button>
            </div>
        </div>`,
    });

    const root = dialog.element.querySelector(".syfe-pm") as HTMLElement;
    const sideEl = dialog.element.querySelector("#pm-side") as HTMLElement;
    const listEl = dialog.element.querySelector("#pm-list") as HTMLElement;
    const detailEl = dialog.element.querySelector("#pm-detail") as HTMLElement;
    const countEl = dialog.element.querySelector("#pm-count") as HTMLElement;
    const batchEl = dialog.element.querySelector("#pm-batch") as HTMLElement;
    const statusEl = dialog.element.querySelector("#pm-status") as HTMLElement;
    const searchEl = dialog.element.querySelector("#pm-search") as HTMLInputElement;

    const isAlive = (): boolean => !!root && root.isConnected;

    function setStatus(text: string): void {
        if (statusEl) statusEl.textContent = text;
    }

    function saveSettings(): void {
        void plugin.saveData(PLUGIN_MANAGER_STORAGE_FILE, settings).catch((err: any) => {
            console.warn("[plugin-manager] save failed", err);
            if (isAlive()) showMessage(`保存插件管理器配置失败：${String(err?.message || err)}`, 4000, "error");
        });
    }

    function rebuildViews(): void {
        const runtime = runtimePluginNames();
        plugins = rawPackages
            .map((raw) => toView(raw, settings, selfId, runtime))
            .filter((item) => !!item.id)
            .sort((a, b) => pluginManagerDisplayName(a).localeCompare(pluginManagerDisplayName(b), "zh-CN"));
    }

    function recordOf(id: string): PluginManagerRecord {
        return (
            settings.records[id] ?? {
                id,
                alias: "",
                group: "",
                tags: [],
                note: "",
            }
        );
    }

    function updateRecord(id: string, patch: Partial<PluginManagerRecord>): void {
        const previous = recordOf(id);
        const next: PluginManagerRecord = {...previous, ...patch, id};
        next.alias = next.alias.trim();
        next.group = next.group.trim();
        next.tags = Array.from(new Set(next.tags));
        next.note = next.note.slice(0, 4000);
        if (!next.alias && !next.group && next.tags.length === 0 && !next.note.trim()) {
            delete settings.records[id];
        } else {
            settings.records[id] = next;
        }
        saveSettings();
        rebuildViews();
    }

    function updateToolbar(): void {
        const visible = filterPluginManagerPlugins(plugins, filter);
        if (countEl) {
            countEl.textContent = selected.size ? `已选 ${selected.size} · 显示 ${visible.length}` : `显示 ${visible.length}`;
        }
        if (!batchEl) return;
        const disabled = selected.size === 0 || busy;
        batchEl.innerHTML = `<button class="b3-button b3-button--text mod-cta" data-pm-act="batch-enable" ${disabled ? "disabled" : ""}>启用所选</button>
            <button class="b3-button b3-button--text mod-warning" data-pm-act="batch-disable" ${disabled ? "disabled" : ""}>停用所选</button>`;
    }

    function renderSidebar(): void {
        if (!sideEl) return;
        const groupCounts = countPluginManagerByGroup(plugins);
        const tagCounts = countPluginManagerByTag(plugins);
        const enabledCount = plugins.filter((p) => p.enabled).length;
        const disabledCount = plugins.length - enabledCount;
        const nav = (label: string, count: number, active: boolean, act: string, status: string): string =>
            `<div class="syfe-pm__nav${active ? " is-active" : ""}" data-pm-act="${act}" data-status="${status}">
                <span class="syfe-pm__navlabel">${esc(label)}</span><span class="syfe-pm__navcount">${count}</span>
            </div>`;
        const groupRows = settings.groups
            .map((group) => {
                const active = filter.group === group.id;
                return `<div class="syfe-pm__nav syfe-pm__nav--item${active ? " is-active" : ""}" data-pm-act="filter-group" data-id="${esc(group.id)}">
                    <span class="syfe-pm__dot" style="background:${esc(group.color)}"></span>
                    <span class="syfe-pm__navlabel">${esc(group.name)}</span>
                    <span class="syfe-pm__navcount">${groupCounts.get(group.id) ?? 0}</span>
                    <button class="syfe-pm__mini" data-pm-act="rename-group" data-id="${esc(group.id)}" title="重命名分组">✎</button>
                    <button class="syfe-pm__mini" data-pm-act="delete-group" data-id="${esc(group.id)}" title="删除分组">×</button>
                </div>`;
            })
            .join("");
        const tagRows = settings.tags
            .map((tag) => {
                const active = filter.tag === tag.id;
                return `<div class="syfe-pm__nav syfe-pm__nav--item${active ? " is-active" : ""}" data-pm-act="filter-tag" data-id="${esc(tag.id)}">
                    <span class="syfe-pm__dot" style="background:${esc(tag.color)}"></span>
                    <span class="syfe-pm__navlabel">#${esc(tag.name)}</span>
                    <span class="syfe-pm__navcount">${tagCounts.get(tag.id) ?? 0}</span>
                    <button class="syfe-pm__mini" data-pm-act="rename-tag" data-id="${esc(tag.id)}" title="重命名标签">✎</button>
                    <button class="syfe-pm__mini" data-pm-act="delete-tag" data-id="${esc(tag.id)}" title="删除标签">×</button>
                </div>`;
            })
            .join("");
        sideEl.innerHTML = `<div class="syfe-pm__sidehead"><span>视图</span></div>
            ${nav("全部插件", plugins.length, filter.status === "all" && !filter.group && !filter.tag, "filter-status", "all")}
            ${nav("已启用", enabledCount, filter.status === "enabled" && !filter.group && !filter.tag, "filter-status", "enabled")}
            ${nav("已停用", disabledCount, filter.status === "disabled" && !filter.group && !filter.tag, "filter-status", "disabled")}
            <div class="syfe-pm__sidehead"><span>分组</span><button class="syfe-pm__mini syfe-pm__plus" data-pm-act="new-group" title="新建分组">＋</button></div>
            ${groupRows || `<div class="syfe-pm__sideempty">暂无分组</div>`}
            <div class="syfe-pm__sidehead"><span>标签</span><button class="syfe-pm__mini syfe-pm__plus" data-pm-act="new-tag" title="新建标签">＋</button></div>
            ${tagRows || `<div class="syfe-pm__sideempty">暂无标签</div>`}
            <div class="syfe-pm__sidehead"><span>选项</span></div>
            <label class="syfe-pm__opt"><input type="checkbox" id="pm-opt-confirm" ${settings.confirmBatch ? "checked" : ""} /><span>批量启停前确认</span></label>
            <label class="syfe-pm__opt"><input type="checkbox" id="pm-opt-desc" ${settings.showDescriptions ? "checked" : ""} /><span>列表显示插件描述</span></label>
            <div class="syfe-pm__sidestat">已记录 ${Object.keys(settings.records).length} 个插件<br/>${settings.groups.length} 个分组 · ${settings.tags.length} 个标签</div>`;
    }

    function renderList(): void {
        if (!listEl) return;
        const scrollTop = listEl.scrollTop;
        updateToolbar();
        if (loading) {
            listEl.innerHTML = `<div class="syfe-pm__empty">正在加载已安装插件…</div>`;
            return;
        }
        if (loadError) {
            listEl.innerHTML = `<div class="syfe-pm__empty syfe-pm__empty--error">加载失败：${esc(loadError)}</div>`;
            return;
        }
        const rows = filterPluginManagerPlugins(plugins, filter);
        if (!rows.length) {
            listEl.innerHTML = `<div class="syfe-pm__empty">没有匹配的插件</div>`;
            return;
        }
        listEl.innerHTML = rows
            .map((item) => {
                const group = item.group ? settings.groups.find((g) => g.id === item.group) : null;
                const tagBadges = item.tags
                    .map((tagId) => settings.tags.find((t) => t.id === tagId))
                    .filter((tag): tag is NonNullable<typeof tag> => !!tag)
                    .map((tag) => `<span class="syfe-pm__badge" style="border-color:${esc(tag.color)};color:${esc(tag.color)}">#${esc(tag.name)}</span>`)
                    .join("");
                const groupBadge = group
                    ? `<span class="syfe-pm__badge" style="border-color:${esc(group.color)};color:${esc(group.color)}">${esc(group.name)}</span>`
                    : "";
                const icon = item.iconURL
                    ? `<img class="syfe-pm__icon" src="${esc(item.iconURL)}" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display=''" /><span class="syfe-pm__iconfallback" style="display:none">🧩</span>`
                    : `<span class="syfe-pm__iconfallback">🧩</span>`;
                const stateText = item.isSelf ? "当前插件" : item.enabled ? (item.running ? "运行中" : "已启用") : "已停用";
                const toggleTitle = item.isSelf ? "当前插件不能在管理器里启停" : item.enabled ? "停用" : "启用";
                return `<div class="syfe-pm__row${currentId === item.id ? " is-current" : ""}${item.enabled ? "" : " is-off"}" data-pm-row="${esc(item.id)}">
                    <input type="checkbox" class="syfe-pm__check" data-pm-check="${esc(item.id)}" ${selected.has(item.id) ? "checked" : ""} ${item.isSelf ? "disabled" : ""} />
                    <div class="syfe-pm__avatar">${icon}</div>
                    <div class="syfe-pm__rowbody">
                        <div class="syfe-pm__rowtitle">
                            <span class="syfe-pm__name">${esc(pluginManagerDisplayName(item))}</span>
                            ${item.alias ? `<span class="syfe-pm__orig">${esc(item.name)}</span>` : ""}
                            ${item.isSelf ? `<span class="syfe-pm__self">当前插件</span>` : ""}
                        </div>
                        <div class="syfe-pm__meta"><span>${esc(item.id)}</span><span>v${esc(item.version || "—")}</span>${item.author ? `<span>${esc(item.author)}</span>` : ""}</div>
                        ${settings.showDescriptions && item.description ? `<div class="syfe-pm__rowdesc">${esc(item.description)}</div>` : ""}
                        <div class="syfe-pm__badges">${groupBadge}${tagBadges}${item.note ? `<span class="syfe-pm__badge is-muted">有备注</span>` : ""}</div>
                    </div>
                    <div class="syfe-pm__rowright">
                        <span class="syfe-pm__state ${item.enabled ? "is-on" : "is-off"}">${stateText}</span>
                        <button type="button" class="syfe-pm__switch${item.enabled ? " is-on" : ""}" role="switch" aria-checked="${item.enabled}" aria-label="${toggleTitle}" title="${toggleTitle}" data-pm-act="toggle" data-id="${esc(item.id)}" ${item.isSelf || busy ? "disabled" : ""}></button>
                    </div>
                </div>`;
            })
            .join("");
        listEl.scrollTop = scrollTop;
    }

    function renderDetail(): void {
        if (!detailEl) return;
        const id = currentId;
        if (!id) {
            detailEl.innerHTML = `<div class="syfe-pm__detailempty">选择一个插件查看分组、标签和备注</div>`;
            return;
        }
        const item = plugins.find((row) => row.id === id);
        if (!item) {
            detailEl.innerHTML = `<div class="syfe-pm__detailempty">插件已不在已安装列表中</div>`;
            return;
        }
        const groupOptions = [`<option value="" ${!item.group ? "selected" : ""}>未分组</option>`]
            .concat(settings.groups.map((g) => `<option value="${esc(g.id)}" ${item.group === g.id ? "selected" : ""}>${esc(g.name)}</option>`))
            .join("");
        const tagNames = item.tags
            .map((tagId) => settings.tags.find((tag) => tag.id === tagId)?.name || tagId)
            .filter(Boolean)
            .join(", ");
        const toggleLabel = item.isSelf ? "当前插件" : item.enabled ? "停用" : "启用";
        const toggleDisabled = item.isSelf || busy ? "disabled" : "";
        detailEl.innerHTML = `<div class="syfe-pm__detailhead">
                <div class="syfe-pm__detailtitle">${esc(pluginManagerDisplayName(item))}</div>
                <div class="syfe-pm__detailsub">${esc(item.id)} · v${esc(item.version || "—")}</div>
            </div>
            <div class="syfe-pm__detailactions">
                <button class="b3-button ${item.enabled ? "mod-warning" : "mod-cta"}" data-pm-act="toggle" data-id="${esc(item.id)}" ${toggleDisabled}>${toggleLabel}</button>
                ${item.url ? `<button class="b3-button b3-button--outline" data-pm-act="open-url" data-url="${esc(item.url)}">插件主页</button>` : ""}
            </div>
            <div class="syfe-pm__field">
                <div class="syfe-pm__fieldlabel">显示名</div>
                <div class="syfe-pm__fielddesc">留空使用插件原名；只影响管理器里的显示。</div>
                <input class="b3-text-field syfe-pm__input" id="pm-detail-alias" type="text" value="${esc(item.alias)}" placeholder="${esc(item.name || item.id)}" />
            </div>
            <div class="syfe-pm__field">
                <div class="syfe-pm__fieldlabel">分组</div>
                <select class="b3-select syfe-pm__input" id="pm-detail-group">${groupOptions}</select>
            </div>
            <div class="syfe-pm__field">
                <div class="syfe-pm__fieldlabel">标签</div>
                <div class="syfe-pm__fielddesc">用逗号分隔；不存在的标签会自动创建。</div>
                <input class="b3-text-field syfe-pm__input" id="pm-detail-tags" type="text" value="${esc(tagNames)}" placeholder="核心, 待整理" />
            </div>
            <div class="syfe-pm__field">
                <div class="syfe-pm__fieldlabel">备注</div>
                <textarea class="b3-text-field syfe-pm__input syfe-pm__note" id="pm-detail-note" placeholder="这个插件负责什么、为什么停用、替代品是什么…">${esc(item.note)}</textarea>
            </div>
            ${item.description ? `<div class="syfe-pm__field"><div class="syfe-pm__fieldlabel">插件描述</div><div class="syfe-pm__readonly">${esc(item.description)}</div></div>` : ""}
            <div class="syfe-pm__field">
                <div class="syfe-pm__fieldlabel">插件信息</div>
                <div class="syfe-pm__readonly">${esc(item.author || "未知作者")} · ${item.isDesktopOnly ? "仅桌面端" : "桌面/移动端"} · ${item.isSelf ? "当前插件" : item.enabled ? (item.running ? "已加载" : "已启用未加载") : "未启用"}</div>
            </div>
            <div class="syfe-pm__detailfooter">
                <button class="b3-button b3-button--outline" data-pm-act="clear-record" data-id="${esc(item.id)}" ${settings.records[item.id] ? "" : "disabled"}>清除本插件记录</button>
            </div>`;
    }

    function renderAll(): void {
        if (!isAlive()) return;
        renderSidebar();
        renderList();
        renderDetail();
    }

    function addGroup(nameRaw: string): void {
        const name = uniquePluginManagerName(nameRaw.trim(), new Set(settings.groups.map((g) => g.name)));
        let id = slugifyPluginManagerName(name) || `group-${Date.now()}`;
        if (settings.groups.some((g) => g.id === id)) id = `${id}-${Date.now()}`;
        settings.groups.push({id, name, color: colorForPluginManagerIndex(settings.groups.length)});
        saveSettings();
        renderAll();
    }

    function addTag(nameRaw: string): void {
        const name = uniquePluginManagerName(nameRaw.trim(), new Set(settings.tags.map((t) => t.name)));
        let id = slugifyPluginManagerName(name) || `tag-${Date.now()}`;
        if (settings.tags.some((t) => t.id === id)) id = `${id}-${Date.now()}`;
        settings.tags.push({id, name, color: colorForPluginManagerIndex(settings.tags.length + 3)});
        saveSettings();
        renderAll();
    }

    function renameGroup(id: string, nameRaw: string): void {
        const group = settings.groups.find((item) => item.id === id);
        const name = nameRaw.trim();
        if (!group || !name) return;
        group.name = name;
        saveSettings();
        renderAll();
    }

    function renameTag(id: string, nameRaw: string): void {
        const tag = settings.tags.find((item) => item.id === id);
        const name = nameRaw.trim();
        if (!tag || !name) return;
        tag.name = name;
        saveSettings();
        renderAll();
    }

    function deleteGroup(id: string): void {
        const group = settings.groups.find((item) => item.id === id);
        if (!group) return;
        confirm("删除分组", `确定删除分组「${group.name}」？组内插件会回到未分组。`, () => {
            settings.groups = settings.groups.filter((item) => item.id !== id);
            for (const record of Object.values(settings.records)) {
                if (record.group === id) record.group = "";
            }
            if (filter.group === id) filter.group = null;
            saveSettings();
            rebuildViews();
            renderAll();
        });
    }

    function deleteTag(id: string): void {
        const tag = settings.tags.find((item) => item.id === id);
        if (!tag) return;
        confirm("删除标签", `确定删除标签「#${tag.name}」？所有插件上的该标签会一并移除。`, () => {
            settings.tags = settings.tags.filter((item) => item.id !== id);
            for (const record of Object.values(settings.records)) {
                record.tags = record.tags.filter((tagId) => tagId !== id);
            }
            if (filter.tag === id) filter.tag = null;
            saveSettings();
            rebuildViews();
            renderAll();
        });
    }

    function updateTagsFromInput(id: string, input: string): void {
        const names = input
            .split(/[,，]/)
            .map((name) => name.trim())
            .filter(Boolean);
        const ids: string[] = [];
        for (const name of names) {
            let tag = settings.tags.find((item) => item.name.toLowerCase() === name.toLowerCase());
            if (!tag) {
                let tagId = slugifyPluginManagerName(name) || `tag-${Date.now()}`;
                if (settings.tags.some((item) => item.id === tagId)) tagId = `${tagId}-${Date.now()}`;
                tag = {id: tagId, name, color: colorForPluginManagerIndex(settings.tags.length + 3)};
                settings.tags.push(tag);
            }
            ids.push(tag.id);
        }
        updateRecord(id, {tags: ids});
        saveSettings();
        renderAll();
    }

    async function refreshPlugins(opts: {silent?: boolean; toast?: boolean} = {}): Promise<void> {
        const mySeq = ++loadSeq;
        if (!opts.silent) {
            loading = true;
            loadError = "";
            if (isAlive()) renderList();
        }
        try {
            const data = await postJSON<{packages?: any[]}>("/api/bazaar/getInstalledPlugin", {
                frontend: frontendName(),
                keyword: "",
            });
            if (mySeq !== loadSeq || !isAlive()) return;
            rawPackages = Array.isArray(data?.packages) ? data.packages : [];
            rebuildViews();
            loading = false;
            loadError = "";
            for (const id of Array.from(selected)) {
                if (!plugins.some((item) => item.id === id && !item.isSelf)) selected.delete(id);
            }
            renderAll();
            if (opts.toast) showMessage(`已刷新：${plugins.length} 个已安装插件`, 2000, "info");
        } catch (err: any) {
            if (mySeq !== loadSeq || !isAlive()) return;
            loading = false;
            loadError = String(err?.message || err);
            renderList();
            if (opts.toast) showMessage(`刷新插件列表失败：${loadError}`, 4000, "error");
        }
    }

    function applyPluginState(id: string, enabled: boolean): Promise<any> {
        const app = (window as any)?.siyuan?.ws?.app?.appId || "PIPI";
        return postJSON("/api/petal/setPetalEnabled", {packageName: id, enabled, app});
    }

    async function setPluginEnabled(id: string, enabled: boolean): Promise<void> {
        if (busy) return;
        const item = plugins.find((row) => row.id === id);
        if (!item || item.isSelf) return;
        busy = true;
        setStatus(`${enabled ? "启用" : "停用"}「${pluginManagerDisplayName(item)}」…`);
        renderList();
        renderDetail();
        try {
            await applyPluginState(id, enabled);
            if (isAlive()) showMessage(`${pluginManagerDisplayName(item)} 已${enabled ? "启用" : "停用"}`, 2500, "info");
        } catch (err: any) {
            console.error(`[plugin-manager] ${enabled ? "enable" : "disable"} ${id} failed`, err);
            if (isAlive()) showMessage(`${pluginManagerDisplayName(item)} ${enabled ? "启用" : "停用"}失败：${String(err?.message || err)}`, 5000, "error");
        } finally {
            busy = false;
            if (isAlive()) {
                setStatus("分组、标签、备注和显示名只保存在本插件；启用/停用由思源自己持久化。");
                await delay(250);
                await refreshPlugins({silent: true});
                window.setTimeout(() => {
                    if (isAlive()) void refreshPlugins({silent: true});
                }, 1400);
            }
        }
    }

    async function batchSet(enabled: boolean): Promise<void> {
        const ids = Array.from(selected).filter((id) => id !== selfId && plugins.some((item) => item.id === id && !item.isSelf));
        if (!ids.length || busy) return;
        const run = async (): Promise<void> => {
            busy = true;
            renderList();
            let ok = 0;
            let failed = 0;
            setStatus(`正在批量${enabled ? "启用" : "停用"} ${ids.length} 个插件…`);
            for (const id of ids) {
                try {
                    await applyPluginState(id, enabled);
                    ok++;
                } catch (err) {
                    failed++;
                    console.error(`[plugin-manager] batch ${enabled ? "enable" : "disable"} ${id} failed`, err);
                }
                await delay(80);
            }
            busy = false;
            selected.clear();
            setStatus("分组、标签、备注和显示名只保存在本插件；启用/停用由思源自己持久化。");
            showMessage(`批量${enabled ? "启用" : "停用"}完成：成功 ${ok}${failed ? `，失败 ${failed}` : ""}`, 5000, failed ? "error" : "info");
            await delay(250);
            if (isAlive()) {
                await refreshPlugins({silent: true});
                window.setTimeout(() => {
                    if (isAlive()) void refreshPlugins({silent: true});
                }, 1400);
            }
        };
        const title = `批量${enabled ? "启用" : "停用"} ${ids.length} 个插件`;
        const message = enabled
            ? "启用会立即加载这些插件，插件较多时可能卡顿几秒。继续？"
            : "停用会立即卸载这些插件；若插件里有未保存状态，思源会按自己的流程处理。继续？";
        if (settings.confirmBatch) {
            confirm(title, message, () => void run());
        } else {
            await run();
        }
    }

    root.addEventListener("input", (ev) => {
        const target = ev.target as HTMLInputElement;
        if (target.id === "pm-search") {
            filter.query = target.value;
            renderList();
        }
    });

    root.addEventListener("change", (ev) => {
        const target = ev.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
        if (target instanceof HTMLInputElement && target.hasAttribute("data-pm-check")) {
            const id = target.getAttribute("data-pm-check") || "";
            if (id) {
                if (target.checked) selected.add(id);
                else selected.delete(id);
                updateToolbar();
            }
            return;
        }
        if (target.id === "pm-opt-confirm" && target instanceof HTMLInputElement) {
            settings.confirmBatch = target.checked;
            saveSettings();
            return;
        }
        if (target.id === "pm-opt-desc" && target instanceof HTMLInputElement) {
            settings.showDescriptions = target.checked;
            saveSettings();
            renderList();
            return;
        }
        if (target.id === "pm-detail-alias" && currentId) {
            updateRecord(currentId, {alias: target.value});
            renderAll();
            return;
        }
        if (target.id === "pm-detail-group" && currentId) {
            updateRecord(currentId, {group: target.value});
            renderAll();
            return;
        }
        if (target.id === "pm-detail-tags" && currentId) {
            updateTagsFromInput(currentId, target.value);
            return;
        }
        if (target.id === "pm-detail-note" && currentId) {
            updateRecord(currentId, {note: target.value});
            renderSidebar();
            renderList();
        }
    });

    root.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        if (target instanceof HTMLInputElement && target.hasAttribute("data-pm-check")) return;
        const actEl = target.closest("[data-pm-act]") as HTMLElement | null;
        if (actEl) {
            ev.stopPropagation();
            const act = actEl.getAttribute("data-pm-act") || "";
            const id = actEl.getAttribute("data-id") || "";
            switch (act) {
                case "close":
                    dialog.destroy();
                    return;
                case "refresh":
                    void refreshPlugins({toast: true});
                    return;
                case "select-all":
                    for (const item of filterPluginManagerPlugins(plugins, filter)) {
                        if (!item.isSelf) selected.add(item.id);
                    }
                    renderList();
                    return;
                case "clear-selection":
                    selected.clear();
                    renderList();
                    return;
                case "filter-status": {
                    const status = (actEl.getAttribute("data-status") || "all") as "all" | "enabled" | "disabled";
                    filter = {...filter, status, group: null, tag: null};
                    renderSidebar();
                    renderList();
                    return;
                }
                case "filter-group": {
                    filter = {...filter, group: filter.group === id ? null : id, tag: null, status: "all"};
                    renderSidebar();
                    renderList();
                    return;
                }
                case "filter-tag": {
                    filter = {...filter, tag: filter.tag === id ? null : id, group: null, status: "all"};
                    renderSidebar();
                    renderList();
                    return;
                }
                case "new-group": {
                    const value = window.prompt("新建分组", "例如：编辑、同步、视觉");
                    if (value && value.trim()) addGroup(value);
                    return;
                }
                case "new-tag": {
                    const value = window.prompt("新建标签", "例如：核心、待整理");
                    if (value && value.trim()) addTag(value);
                    return;
                }
                case "rename-group": {
                    const group = settings.groups.find((item) => item.id === id);
                    const value = group ? window.prompt("重命名分组", group.name) : null;
                    if (value && value.trim()) renameGroup(id, value);
                    return;
                }
                case "rename-tag": {
                    const tag = settings.tags.find((item) => item.id === id);
                    const value = tag ? window.prompt("重命名标签", tag.name) : null;
                    if (value && value.trim()) renameTag(id, value);
                    return;
                }
                case "delete-group":
                    deleteGroup(id);
                    return;
                case "delete-tag":
                    deleteTag(id);
                    return;
                case "clear-record":
                    if (id) {
                        delete settings.records[id];
                        saveSettings();
                        rebuildViews();
                        renderAll();
                    }
                    return;
                case "toggle": {
                    const item = plugins.find((row) => row.id === id);
                    if (item) void setPluginEnabled(id, !item.enabled);
                    return;
                }
                case "batch-enable":
                    void batchSet(true);
                    return;
                case "batch-disable":
                    void batchSet(false);
                    return;
                case "open-url": {
                    const url = actEl.getAttribute("data-url") || "";
                    if (url) void openExternalUrl(url);
                    return;
                }
                default:
                    return;
            }
        }
        const row = target.closest("[data-pm-row]") as HTMLElement | null;
        if (row) {
            currentId = row.getAttribute("data-pm-row") || null;
            renderList();
            renderDetail();
        }
    });

    async function init(): Promise<void> {
        try {
            const raw = await plugin.loadData(PLUGIN_MANAGER_STORAGE_FILE);
            settings = sanitizePluginManagerSettings(parseStoredData(raw));
        } catch (err) {
            console.warn("[plugin-manager] load settings failed", err);
            settings = {...DEFAULT_PLUGIN_MANAGER_SETTINGS, records: {}, groups: [], tags: []};
        }
        if (!isAlive()) return;
        searchEl.value = filter.query;
        renderAll();
        await refreshPlugins();
    }

    renderAll();
    void init();
}