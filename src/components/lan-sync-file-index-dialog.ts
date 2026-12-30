// 文件索引与单文件详情窗口（参考 Syncthing /rest/db/browse 的全局目录树与
// /rest/db/file 的 global/local/availability 单文件详情）。
//
// 左侧浏览最近同步基线与待处理/失败/历史版本/最近变更汇总出的只读文件索引，
// 右侧按需查看单文件详情并实时 stat 本机文件；不重新扫描网络或磁盘。
import {Dialog} from "siyuan";
import type {Plugin} from "siyuan";
import {parseLanSyncTasks, type LanSyncTask} from "../api/lan-sync";
import {
    buildLanSyncFileDetail,
    formatLanSyncFileBytes,
    formatLanSyncFileTime,
    listLanSyncDirectory,
    loadLanSyncFileIndex,
    searchLanSyncFileIndex,
    summarizeLanSyncFileIndexBundle,
    type LanSyncBrowseEntry,
    type LanSyncFileDetail,
    type LanSyncFileIndexBundle,
    type LanSyncFileIndexEntry,
} from "../api/lan-sync-file-index";
import {deviceLocalRoot} from "../utils/sync-root";
import {attachDialogHost} from "../tabs/dialog-host-tab";

interface LanFileIndexDialogPlugin extends Plugin {
    app: any;
    name: string;
    config: any;
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function flagLabel(flag: string): string {
    switch (flag) {
        case "baseline": return "已同步";
        case "need": return "待处理";
        case "remoteNeed": return "对端还需";
        case "localChanged": return "仅拉取变更";
        case "failed": return "失败";
        case "version": return "历史版本";
        case "recent": return "最近变更";
        default: return flag;
    }
}

function flagClass(flag: string): string {
    switch (flag) {
        case "baseline": return "is-synced";
        case "need": return "is-need";
        case "remoteNeed": return "is-remote";
        case "localChanged": return "is-local";
        case "failed": return "is-failed";
        case "version": return "is-version";
        default: return "is-muted";
    }
}

function entryBadges(flags: string[], issueCount: number): string {
    if (!flags.length) return "";
    if (!issueCount && flags.length === 1 && flags[0] === "baseline") {
        return `<span class="syfe-lanidx__pill is-synced">已同步</span>`;
    }
    const shown = flags.filter(f => f !== "baseline" && f !== "recent");
    if (flags.includes("baseline") && !shown.includes("need") && !shown.includes("remoteNeed") && !shown.includes("localChanged") && !shown.includes("failed")) {
        shown.unshift("baseline");
    }
    return shown.slice(0, 4).map(f => `<span class="syfe-lanidx__pill ${flagClass(f)}">${esc(flagLabel(f))}</span>`).join("");
}

/** 0.6.961：文件索引弹窗存活且已挂载时允许异步 UI 写回。 */
export function lanFileIndexAsyncUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.961：文件索引加载仅允许存活弹窗的最新请求写回。 */
export function lanFileIndexLoadApplies(alive: boolean, seq: number, latestSeq: number): boolean {
    return alive === true && seq === latestSeq;
}

/** 0.6.961：复制详情反馈仅在弹窗存活时更新状态栏。 */
export function lanFileIndexCopyFeedbackAction(alive: boolean, ok: boolean): {apply: boolean; text: string | null} {
    if (alive !== true) return {apply: false, text: null};
    return {apply: true, text: ok === true ? "已复制文件详情" : "复制失败，请手动选择文本复制"};
}

/** 0.6.961：文件索引弹窗销毁清理与底层销毁仅在首次调用时执行。 */
export function lanFileIndexDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 测试用：0.6.961 文件索引弹窗生命周期与加载/复制异步门控（8 项）。 */
export function lanFileIndexDialogLifecycle0961ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const copyOk = lanFileIndexCopyFeedbackAction(true, true);
    const copyErr = lanFileIndexCopyFeedbackAction(true, false);
    const copyClosed = lanFileIndexCopyFeedbackAction(false, true);
    const firstDestroy = lanFileIndexDestroyAction(false);
    const secondDestroy = lanFileIndexDestroyAction(true);
    const checks = [
        {name: "文件索引弹窗存活挂载时允许异步写回", pass: lanFileIndexAsyncUiApplies(true) === true && lanFileIndexAsyncUiApplies(false) === false},
        {name: "文件索引弹窗关闭后加载结果不写回", pass: lanFileIndexLoadApplies(false, 2, 2) === false},
        {name: "文件索引旧加载晚到时不覆盖最新请求", pass: lanFileIndexLoadApplies(true, 1, 2) === false && lanFileIndexLoadApplies(true, 2, 2) === true},
        {name: "文件索引销毁清理仅执行一次", pass: firstDestroy.cleanup === true && firstDestroy.destroy === true && secondDestroy.cleanup === false},
        {name: "文件索引重复销毁不再底层销毁", pass: secondDestroy.destroy === false},
        {name: "文件索引存活复制成功提示已复制", pass: copyOk.apply === true && copyOk.text === "已复制文件详情"},
        {name: "文件索引存活复制失败提示手动复制", pass: copyErr.apply === true && copyErr.text === "复制失败，请手动选择文本复制"},
        {name: "文件索引关闭后复制回调不更新状态", pass: copyClosed.apply === false && copyClosed.text === null},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanFileIndexDialog(plugin: LanFileIndexDialogPlugin, initialTaskId?: string): Dialog {
    let tasks: LanSyncTask[] = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    let closed = false;
    let currentTaskId = initialTaskId && tasks.some(t => t.id === initialTaskId) ? initialTaskId : (tasks[0]?.id || "");
    let bundle: LanSyncFileIndexBundle | null = null;
    let prefix = "";
    let query = "";
    let selectedPath = "";
    let loading = false;
    let loadSeq = 0;
    let statusText = "";

    const content = `
        <div class="syfe-lanidx">
            <div class="syfe-lanidx__banner">
                <svg><use xlink:href="#iconInfo"></use></svg>
                <div>
                    <b>文件索引与单文件详情（参考 /rest/db/browse、/rest/db/file）</b>
                    <p>左侧从上次同步基线、最新待处理清单、失败项、历史版本与最近变更汇总出只读文件索引，可逐级浏览目录或按路径筛选；右侧显示单文件的本机实时状态、上次同步基线、待处理动作、失败项、历史版本与最近变更。不重新扫描磁盘或网络；本插件为文件级协议，不记录目录/符号链接与块级索引、块哈希与版本向量。</p>
                </div>
            </div>
            <div class="syfe-lanidx__bar">
                <select class="b3-select" id="syfe-lanidx-task" data-idx-task title="选择要浏览文件索引的同步任务"></select>
                <span class="syfe-lanidx__meta" id="syfe-lanidx-meta" data-idx-meta></span>
                <button class="b3-button b3-button--outline" id="syfe-lanidx-refresh" data-idx-refresh title="重新读取文件索引（基线、待处理清单、失败项、历史版本与最近变更）">
                    <svg><use xlink:href="#iconRefresh"></use></svg>刷新
                </button>
            </div>
            <div class="syfe-lanidx__err fn__none" id="syfe-lanidx-err" data-idx-error></div>
            <div class="syfe-lanidx__main">
                <div class="syfe-lanidx__nav">
                    <div class="syfe-lanidx__crumb" id="syfe-lanidx-crumb" data-idx-crumb></div>
                    <div class="syfe-lanidx__search">
                        <svg><use xlink:href="#iconSearch"></use></svg>
                        <input class="b3-text-field" id="syfe-lanidx-search" data-idx-search placeholder="筛选路径，如 Tine/a.md（空格分词）" />
                    </div>
                    <div class="syfe-lanidx__list" id="syfe-lanidx-list" data-idx-list></div>
                </div>
                <div class="syfe-lanidx__detail" id="syfe-lanidx-detail" data-idx-detail></div>
            </div>
            <div class="syfe-lanidx__foot">
                <span data-idx-status id="syfe-lanidx-status">${""}</span>
                <span>数据来源：同步基线 + 最新待处理清单 + 失败项 + 历史版本 + 最近变更；不包含令牌等凭据。</span>
            </div>
        </div>`;

    const dialog = new Dialog({
        title: "文件索引",
        width: "980px",
        height: "720px",
        content,
    });
    const root = dialog.element.querySelector(".syfe-lanidx") as HTMLElement;
    const taskSel = root.querySelector("#syfe-lanidx-task") as HTMLSelectElement;
    const metaEl = root.querySelector("#syfe-lanidx-meta") as HTMLElement;
    const refreshBtn = root.querySelector("#syfe-lanidx-refresh") as HTMLButtonElement;
    const errEl = root.querySelector("#syfe-lanidx-err") as HTMLElement;
    const crumbEl = root.querySelector("#syfe-lanidx-crumb") as HTMLElement;
    const searchInput = root.querySelector("#syfe-lanidx-search") as HTMLInputElement;
    const listEl = root.querySelector("#syfe-lanidx-list") as HTMLElement;
    const detailEl = root.querySelector("#syfe-lanidx-detail") as HTMLElement;
    const statusEl = root.querySelector("#syfe-lanidx-status") as HTMLElement;

    const currentTask = (): LanSyncTask | undefined => tasks.find(t => t.id === currentTaskId);
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const action = lanFileIndexDestroyAction(closed);
        if (!action.cleanup) return;
        closed = true;
        loadSeq++;
        if (action.destroy) originalDestroy();
    };

    const renderTaskOptions = (): void => {
        if (!lanFileIndexAsyncUiApplies(alive())) return;
        tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
        if (!tasks.length) {
            currentTaskId = "";
            taskSel.disabled = true;
            taskSel.innerHTML = `<option value="">（暂无同步任务）</option>`;
            return;
        }
        if (!tasks.some(t => t.id === currentTaskId)) currentTaskId = tasks[0].id;
        taskSel.disabled = false;
        taskSel.innerHTML = tasks.map(t => `<option value="${esc(t.id)}"${t.id === currentTaskId ? " selected" : ""}>${esc(t.name || t.id)}</option>`).join("");
    };

    const setStatus = (text: string): void => {
        if (!lanFileIndexAsyncUiApplies(alive())) return;
        statusText = text;
        statusEl.textContent = text;
    };

    const renderMeta = (): void => {
        if (!lanFileIndexAsyncUiApplies(alive())) return;
        const task = currentTask();
        if (!task) {
            metaEl.textContent = "暂无同步任务";
            refreshBtn.disabled = true;
            return;
        }
        refreshBtn.disabled = loading;
        if (loading && !bundle) {
            metaEl.textContent = "读取文件索引中…";
            return;
        }
        if (!bundle) {
            metaEl.textContent = "尚无文件索引";
            return;
        }
        const s = summarizeLanSyncFileIndexBundle(bundle);
        metaEl.textContent = `索引 ${s.indexedFiles} 个文件 · 基线 ${s.baselineFiles} · 需关注 ${s.issueFiles} · 历史版本 ${s.versionEntries} · 读取于 ${formatLanSyncFileTime(bundle.generatedAt)}`;
    };

    const renderCrumb = (): void => {
        if (!lanFileIndexAsyncUiApplies(alive())) return;
        if (query.trim()) {
            crumbEl.innerHTML = `<span class="syfe-lanidx__crumb-title">搜索结果</span><button class="syfe-lanidx__crumb-btn" data-idx-crumb-go="" type="button" title="清除搜索并返回根目录">返回目录</button>`;
            return;
        }
        const parts = prefix ? prefix.split("/") : [];
        const html: string[] = [`<button class="syfe-lanidx__crumb-btn${parts.length ? "" : " is-current"}" data-idx-crumb-go="" type="button">根目录</button>`];
        let acc = "";
        for (const part of parts) {
            acc = acc ? `${acc}/${part}` : part;
            html.push(`<span class="syfe-lanidx__crumb-sep">/</span>`);
            html.push(`<button class="syfe-lanidx__crumb-btn" data-idx-crumb-go="${esc(acc)}" type="button">${esc(part)}</button>`);
        }
        crumbEl.innerHTML = html.join("");
    };

    const renderEntryRow = (e: LanSyncBrowseEntry, showPath: boolean): string => {
        if (e.type === "dir") {
            const issue = e.issueCount > 0 ? `<span class="syfe-lanidx__pill is-need">需关注 ${e.issueCount}</span>` : "";
            const badges = entryBadges(e.flags, e.issueCount);
            return `
                <div class="syfe-lanidx__row syfe-lanidx__row--dir" data-idx-entry data-idx-kind="dir" data-idx-path="${esc(e.path)}" title="进入目录 ${esc(e.path)}">
                    <div class="syfe-lanidx__row-name"><span class="syfe-lanidx__kind is-dir">目录</span><span class="syfe-lanidx__name">${esc(e.name)}</span></div>
                    <div class="syfe-lanidx__row-meta"><span>${e.fileCount} 个文件 · ${esc(formatLanSyncFileBytes(e.size))}</span>${issue}${badges}</div>
                </div>`;
        }
        const active = selectedPath && selectedPath === e.path ? " is-active" : "";
        return `
            <div class="syfe-lanidx__row syfe-lanidx__row--file${active}" data-idx-entry data-idx-kind="file" data-idx-path="${esc(e.path)}" title="${esc(e.path)}">
                <div class="syfe-lanidx__row-name"><span class="syfe-lanidx__kind">文件</span><span class="syfe-lanidx__name">${esc(showPath ? e.path : e.name)}</span></div>
                <div class="syfe-lanidx__row-meta"><span>${esc(formatLanSyncFileBytes(e.size))}</span>${entryBadges(e.flags, e.issueCount)}</div>
            </div>`;
    };

    const renderEntryFromIndex = (entry: LanSyncFileIndexEntry, showPath: boolean): string => {
        return renderEntryRow({
            name: entry.name,
            path: entry.path,
            type: "file",
            size: entry.size,
            fileCount: 1,
            issueCount: entry.issueCount,
            flags: entry.flags,
        }, showPath);
    };

    const renderList = (): void => {
        if (!lanFileIndexAsyncUiApplies(alive())) return;
        if (!currentTask()) {
            listEl.innerHTML = `<div class="syfe-lanidx__empty">暂无同步任务，请先在局域网同步面板创建任务</div>`;
            return;
        }
        if (loading && !bundle) {
            listEl.innerHTML = `<div class="syfe-lanidx__empty">正在读取文件索引…</div>`;
            return;
        }
        if (!bundle) {
            listEl.innerHTML = `<div class="syfe-lanidx__empty">暂无文件索引数据</div>`;
            return;
        }
        const q = query.trim();
        if (q) {
            const {total, results} = searchLanSyncFileIndex(bundle.entries, q, 300);
            if (!results.length) {
                listEl.innerHTML = `<div class="syfe-lanidx__empty">没有匹配「${esc(q)}」的索引文件</div>`;
                setStatus(`搜索「${q}」无结果`);
                return;
            }
            listEl.innerHTML = results.map(e => renderEntryFromIndex(e, true)).join("")
                + (total > results.length ? `<div class="syfe-lanidx__more">共命中 ${total} 条，仅展示前 ${results.length} 条，请细化筛选条件</div>` : "");
            setStatus(`搜索「${q}」命中 ${total} 条${total > results.length ? `（展示前 ${results.length} 条）` : ""}`);
            return;
        }
        const rows = listLanSyncDirectory(bundle.entries, prefix);
        if (!rows.length) {
            const empty = bundle.entries.length
                ? "该目录下没有索引文件"
                : "尚无文件索引。请先完成一次预览/同步，或查看待处理项/失败项/历史版本后再回来浏览。";
            listEl.innerHTML = `<div class="syfe-lanidx__empty">${empty}</div>`;
            setStatus("");
            return;
        }
        listEl.innerHTML = rows.map(r => renderEntryRow(r, false)).join("");
        setStatus("");
    };

    const kvRow = (label: string, value: string, hook: string, valueClass = ""): string => `
        <div class="syfe-lanidx__kv">
            <span>${esc(label)}</span>
            <b class="${valueClass}" ${hook}>${esc(value)}</b>
        </div>`;

    const renderDetail = (): void => {
        if (!lanFileIndexAsyncUiApplies(alive())) return;
        if (!selectedPath) {
            detailEl.innerHTML = `
                <div class="syfe-lanidx__empty syfe-lanidx__empty--detail">
                    <b>请选择左侧文件查看详情</b>
                    <p>可以逐级进入目录，或在搜索框输入路径关键词（如 a.md）；选中文件后显示本机实时状态、上次同步基线、待处理动作、失败项、历史版本与最近变更。</p>
                </div>`;
            return;
        }
        if (!bundle) {
            detailEl.innerHTML = `<div class="syfe-lanidx__empty syfe-lanidx__empty--detail">暂无文件索引数据</div>`;
            return;
        }
        const d: LanSyncFileDetail | null = buildLanSyncFileDetail(bundle, selectedPath);
        if (!d) {
            detailEl.innerHTML = `<div class="syfe-lanidx__empty syfe-lanidx__empty--detail">索引中未找到 ${esc(selectedPath)}</div>`;
            return;
        }
        const onDiskText = !d.onDisk.checked
            ? "未检测（当前环境无法 stat 本机文件或未配置本机根目录）"
            : d.onDisk.exists
                ? `存在 · ${formatLanSyncFileBytes(d.onDisk.size)} · 修改时间 ${formatLanSyncFileTime(d.onDisk.mtime)}`
                : "未找到（可能已删除或尚未下载到本机）";
        const localBase = d.baseline
            ? `${formatLanSyncFileBytes(d.baseline.size)} · 修改时间 ${formatLanSyncFileTime(d.baseline.localMtime)}${d.baseline.localHash ? ` · 哈希 ${d.baseline.localHash}` : ""}`
            : "无基线（尚未成功同步过）";
        const remoteBase = d.baseline
            ? `${formatLanSyncFileBytes(d.baseline.remoteSize)} · 修改时间 ${formatLanSyncFileTime(d.baseline.remoteMtime)}${d.baseline.remoteHash ? ` · 哈希 ${d.baseline.remoteHash}` : ""}`
            : "无基线（尚未成功同步过）";
        const planText = d.plan
            ? `${d.plan.actionLabel}${d.plan.reason ? `（原因：${d.plan.reason}）` : ""}${d.plan.choice ? `（选择：${d.plan.choice}）` : ""}`
            : "无";
        const localChangeText = d.localChange ? `${d.localChange.label} · ${formatLanSyncFileBytes(d.localChange.size)}` : "无";
        const failedText = d.failed
            ? `${d.failed.kindLabel} · 尝试 ${d.failed.attempts} 次 · 最近 ${formatLanSyncFileTime(d.failed.lastAt)}${d.failed.reason ? ` · ${d.failed.reason}` : ""}`
            : "无";

        const versionsHtml = d.versions.length
            ? d.versions.slice(0, 30).map(v => `
                <div class="syfe-lanidx__subrow" data-idx-detail-version>
                    <span>${esc(formatLanSyncFileTime(v.archivedAt))}</span>
                    <span>${esc(formatLanSyncFileBytes(v.size))}</span>
                    <span>${esc(v.kind || "历史版本")}</span>
                </div>`).join("")
            : `<div class="syfe-lanidx__muted">暂无历史版本</div>`;
        const recentHtml = d.recent.length
            ? d.recent.slice(0, 20).map(r => `
                <div class="syfe-lanidx__subrow" data-idx-detail-recent>
                    <span>${esc(formatLanSyncFileTime(r.time))}</span>
                    <span>${esc(r.sourceLabel)}${r.modifiedBy ? `（${esc(r.modifiedBy)}）` : ""}</span>
                    <span>${esc(r.actionLabel)}${esc(r.typeLabel)}</span>
                </div>`).join("")
            : `<div class="syfe-lanidx__muted">暂无最近变更记录（仅保留最近 100 条同步变更）</div>`;

        const availabilityClass = d.availability === "both" ? "is-synced"
            : d.availability === "local-only" ? "is-local"
            : d.availability === "remote-only" ? "is-remote" : "is-muted";

        detailEl.innerHTML = `
            <div class="syfe-lanidx__detail-head">
                <div class="syfe-lanidx__detail-path" data-idx-detail-path title="${esc(d.path)}">${esc(d.path)}</div>
                <div class="syfe-lanidx__detail-sub">
                    <span class="syfe-lanidx__pill ${availabilityClass}" data-idx-detail-availability>${esc(d.availabilityLabel)}</span>
                    <span class="syfe-lanidx__detail-summary" data-idx-detail-summary>${esc(d.summary)}</span>
                </div>
                <button class="b3-button b3-button--outline syfe-lanidx__copy" data-idx-copy type="button" title="复制当前文件详情文本">复制详情</button>
            </div>
            <div class="syfe-lanidx__cards">
                <section class="syfe-lanidx__card">
                    <h4><svg><use xlink:href="#iconFiles"></use></svg>本机与对端</h4>
                    ${kvRow("本机文件（实时）", onDiskText, "data-idx-detail-ondisk")}
                    ${kvRow("上次同步本机", localBase, "data-idx-detail-localbase")}
                    ${kvRow("上次同步对端", remoteBase, "data-idx-detail-remotebase")}
                </section>
                <section class="syfe-lanidx__card">
                    <h4><svg><use xlink:href="#iconTable"></use></svg>同步状态</h4>
                    ${kvRow("可用性", d.availabilityLabel, "data-idx-detail-avail")}
                    ${kvRow("待处理", planText, "data-idx-detail-plan")}
                    ${kvRow("对端还需", d.remoteNeed ? "是（对端仍需从本端拉取或删除）" : "否", "data-idx-detail-remoteneed")}
                    ${kvRow("仅拉取本机变更", localChangeText, "data-idx-detail-localchange")}
                    ${kvRow("失败项", failedText, "data-idx-detail-failed")}
                </section>
                <section class="syfe-lanidx__card">
                    <h4><svg><use xlink:href="#iconInfo"></use></svg>历史版本（${d.versions.length}）</h4>
                    ${versionsHtml}
                </section>
                <section class="syfe-lanidx__card">
                    <h4><svg><use xlink:href="#iconInfo"></use></svg>最近变更（${d.recent.length}）</h4>
                    ${recentHtml}
                </section>
            </div>`;
    };

    const renderAll = (): void => {
        if (!lanFileIndexAsyncUiApplies(alive())) return;
        renderMeta();
        renderCrumb();
        renderList();
        renderDetail();
    };

    const load = async (): Promise<void> => {
        if (!lanFileIndexAsyncUiApplies(alive())) return;
        renderTaskOptions();
        const seq = ++loadSeq;
        const task = currentTask();
        loading = true;
        bundle = null;
        selectedPath = "";
        prefix = "";
        query = "";
        searchInput.value = "";
        errEl.classList.add("fn__none");
        errEl.textContent = "";
        setStatus("");
        if (!task) {
            loading = false;
            renderAll();
            return;
        }
        renderAll();
        try {
            const localRoot = deviceLocalRoot(task as any);
            const loaded = await loadLanSyncFileIndex(plugin, {id: task.id, name: task.name || task.id, localRoot});
            if (!lanFileIndexLoadApplies(alive(), seq, loadSeq)) return;
            bundle = loaded;
            loading = false;
            renderAll();
        } catch (e: any) {
            if (!lanFileIndexLoadApplies(alive(), seq, loadSeq)) return;
            loading = false;
            bundle = null;
            errEl.textContent = `读取文件索引失败: ${e?.message || e}`;
            errEl.classList.remove("fn__none");
            renderAll();
        }
    };

    taskSel.addEventListener("change", () => {
        currentTaskId = taskSel.value;
        void load();
    });
    refreshBtn.addEventListener("click", () => void load());
    searchInput.addEventListener("input", () => {
        query = searchInput.value;
        selectedPath = "";
        setStatus("");
        renderCrumb();
        renderList();
        renderDetail();
    });
    crumbEl.addEventListener("click", (ev: MouseEvent) => {
        const btn = (ev.target as HTMLElement).closest("[data-idx-crumb-go]") as HTMLElement | null;
        if (!btn) return;
        const target = typeof btn.dataset.idxCrumbGo === "string" ? btn.dataset.idxCrumbGo : "";
        const wasSearch = !!query.trim();
        if (wasSearch) {
            query = "";
            searchInput.value = "";
            prefix = "";
        } else {
            prefix = target;
        }
        selectedPath = "";
        setStatus("");
        renderAll();
    });
    listEl.addEventListener("click", (ev: MouseEvent) => {
        const row = (ev.target as HTMLElement).closest("[data-idx-entry]") as HTMLElement | null;
        if (!row) return;
        const path = String(row.dataset.idxPath || "");
        if (row.dataset.idxKind === "dir") {
            prefix = path;
            query = "";
            searchInput.value = "";
            selectedPath = "";
            setStatus("");
            renderAll();
            return;
        }
        selectedPath = path;
        renderList();
        renderDetail();
    });
    detailEl.addEventListener("click", (ev: MouseEvent) => {
        const btn = (ev.target as HTMLElement).closest("[data-idx-copy]") as HTMLElement | null;
        if (!btn || !bundle || !selectedPath) return;
        const d = buildLanSyncFileDetail(bundle, selectedPath);
        if (!d) return;
        const text = d.report.join("\n");
        const done = (ok: boolean): void => {
            const feedback = lanFileIndexCopyFeedbackAction(alive(), ok);
            if (feedback.apply && feedback.text !== null) setStatus(feedback.text);
        };
        const fallbackCopy = (): boolean => {
            try {
                const ta = document.createElement("textarea");
                ta.value = text;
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
        };
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                void navigator.clipboard.writeText(text).then(() => done(true)).catch(() => done(fallbackCopy()));
                return;
            }
        } catch { /* 回退 execCommand */ }
        done(fallbackCopy());
    });

    void load();
    return attachDialogHost(plugin, dialog, "lanSyncFileIndex", "文件索引");
}