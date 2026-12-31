// 分享收件箱面板：侧栏 Dock 与对话框共用同一套列表/导入逻辑。
//
// Android 端「分享到思源」只会把文件交给思源的收件箱，插件在 WebView 里读不到
// 系统分享的暂存目录；用户在插件里点「导入收件箱」后，附件进入 data/assets，
// 这里按附件所属文档的创建时间倒序列出，点条目直接打开，移动端还能再次分享。
import {Menu, showMessage} from "siyuan";
import {querySQL, lsNotebooks, postJSON} from "../api/file";
import {openFileTab} from "../tabs/editor-tab";
import {getFileIcon} from "../utils/icons";
import {basename} from "../utils/path";
import {canShareWithOtherApps, shareFileToOtherApps, openFileWithOtherApps} from "../utils/system-share";
import {openAttachmentImportDialog} from "./attachment-import-dialog";

export interface ShareInboxPanelHandle {
    refresh(): void;
    destroy(): void;
}

/** 0.6.1025：分享收件箱面板异步操作阶段。 */
export type ShareInboxAsyncStage = "import-start" | "import-success" | "import-error" | "import-finally" | "copy-start" | "copy-success" | "copy-error";

/** 0.6.1025：分享收件箱面板异步操作生命周期门控计划。 */
export interface ShareInboxAsyncLifecyclePlan {
    proceed: boolean;
    notify: boolean;
    updateUi: boolean;
    scheduleRefresh: boolean;
    resetButton: boolean;
}

/** 0.6.1025：面板已销毁或脱离文档后，导入/复制在途异步结果不再提示、不更新界面、不恢复按钮、不安排刷新。 */
export function shareInboxAsyncLifecyclePlan(alive: boolean, stage: ShareInboxAsyncStage): ShareInboxAsyncLifecyclePlan {
    const live = alive === true;
    const empty: ShareInboxAsyncLifecyclePlan = {proceed: false, notify: false, updateUi: false, scheduleRefresh: false, resetButton: false};
    if (!live) return empty;
    switch (stage) {
    case "import-start":
        return {proceed: true, notify: false, updateUi: true, scheduleRefresh: false, resetButton: false};
    case "import-success":
        return {proceed: false, notify: true, updateUi: true, scheduleRefresh: true, resetButton: false};
    case "import-error":
        return {proceed: false, notify: true, updateUi: true, scheduleRefresh: false, resetButton: false};
    case "import-finally":
        return {proceed: false, notify: false, updateUi: false, scheduleRefresh: false, resetButton: true};
    case "copy-start":
        return {proceed: true, notify: false, updateUi: false, scheduleRefresh: false, resetButton: false};
    case "copy-success":
    case "copy-error":
        return {proceed: false, notify: true, updateUi: false, scheduleRefresh: false, resetButton: false};
    default:
        return empty;
    }
}

/** 测试用：0.6.1025 分享收件箱面板导入与复制销毁后门控（8 项）。 */
export function shareInboxAsyncLifecycle1025ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const startAlive = shareInboxAsyncLifecyclePlan(true, "import-start");
    const startClosed = shareInboxAsyncLifecyclePlan(false, "import-start");
    const successAlive = shareInboxAsyncLifecyclePlan(true, "import-success");
    const successClosed = shareInboxAsyncLifecyclePlan(false, "import-success");
    const errorAlive = shareInboxAsyncLifecyclePlan(true, "import-error");
    const errorClosed = shareInboxAsyncLifecyclePlan(false, "import-error");
    const finallyAlive = shareInboxAsyncLifecyclePlan(true, "import-finally");
    const finallyClosed = shareInboxAsyncLifecyclePlan(false, "import-finally");
    const copyStartAlive = shareInboxAsyncLifecyclePlan(true, "copy-start");
    const copyStartClosed = shareInboxAsyncLifecyclePlan(false, "copy-start");
    const copyOkAlive = shareInboxAsyncLifecyclePlan(true, "copy-success");
    const copyOkClosed = shareInboxAsyncLifecyclePlan(false, "copy-success");
    const copyErrAlive = shareInboxAsyncLifecyclePlan(true, "copy-error");
    const copyErrClosed = shareInboxAsyncLifecyclePlan(false, "copy-error");
    const unknown = shareInboxAsyncLifecyclePlan(true, "unknown" as any);
    const checks = [
        {name: "导入启动时面板存活允许执行并更新界面", pass: startAlive.proceed === true && startAlive.updateUi === true && startAlive.notify === false && startAlive.scheduleRefresh === false && startAlive.resetButton === false},
        {name: "导入启动时面板已销毁拒绝执行且不更新界面", pass: startClosed.proceed === false && startClosed.updateUi === false && startClosed.notify === false && startClosed.scheduleRefresh === false && startClosed.resetButton === false},
        {name: "导入完成时面板存活提示并更新界面且安排刷新", pass: successAlive.proceed === false && successAlive.updateUi === true && successAlive.notify === true && successAlive.scheduleRefresh === true && successAlive.resetButton === false},
        {name: "导入完成时面板已销毁不提示不更新界面不安排刷新", pass: successClosed.proceed === false && successClosed.updateUi === false && successClosed.notify === false && successClosed.scheduleRefresh === false && successClosed.resetButton === false},
        {name: "导入失败时面板存活提示并更新界面，销毁后静默", pass: errorAlive.notify === true && errorAlive.updateUi === true && errorAlive.scheduleRefresh === false && errorClosed.notify === false && errorClosed.updateUi === false && errorClosed.scheduleRefresh === false},
        {name: "导入收尾仅面板存活时恢复按钮", pass: finallyAlive.resetButton === true && finallyAlive.notify === false && finallyAlive.updateUi === false && finallyClosed.resetButton === false},
        {name: "复制启动仅存活时写入剪贴板，完成提示仅存活时显示", pass: copyStartAlive.proceed === true && copyStartClosed.proceed === false && copyOkAlive.notify === true && copyOkClosed.notify === false && copyErrAlive.notify === true && copyErrClosed.notify === false},
        {name: "未知阶段一律拒绝且不提示不更新界面不恢复按钮", pass: unknown.proceed === false && unknown.notify === false && unknown.updateUi === false && unknown.scheduleRefresh === false && unknown.resetButton === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type ShareInboxLoadStage = "load-start" | "load-ok" | "load-error" | "notebooks-ok" | "notebooks-error" | "render" | "files-changed";

/** 0.6.1034：分享收件箱面板加载/渲染生命周期计划。面板销毁或宿主脱离文档后，列表与笔记本加载在途结果、渲染与延迟刷新全部跳过。 */
export function shareInboxLoadLifecyclePlan(alive: boolean, stage: ShareInboxLoadStage): {proceed: boolean; updateUi: boolean; render: boolean; scheduleRefresh: boolean} {
    const empty = {proceed: false, updateUi: false, render: false, scheduleRefresh: false};
    if (alive !== true) return empty;
    if (stage === "load-start") return {proceed: true, updateUi: true, render: false, scheduleRefresh: false};
    if (stage === "load-ok") return {proceed: true, updateUi: true, render: true, scheduleRefresh: false};
    if (stage === "load-error") return {proceed: false, updateUi: true, render: false, scheduleRefresh: false};
    if (stage === "notebooks-ok" || stage === "notebooks-error") return {proceed: false, updateUi: true, render: false, scheduleRefresh: false};
    if (stage === "render") return {proceed: true, updateUi: false, render: true, scheduleRefresh: false};
    if (stage === "files-changed") return {proceed: true, updateUi: false, render: false, scheduleRefresh: true};
    return empty;
}

/** 测试用：0.6.1034 分享收件箱面板加载与笔记本读取在宿主脱离/销毁后不写界面不刷新（8 项）。 */
export function shareInboxLoadLifecycle1034ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aliveStart = shareInboxLoadLifecyclePlan(true, "load-start");
    const deadStart = shareInboxLoadLifecyclePlan(false, "load-start");
    const aliveOk = shareInboxLoadLifecyclePlan(true, "load-ok");
    const deadOk = shareInboxLoadLifecyclePlan(false, "load-ok");
    const aliveErr = shareInboxLoadLifecyclePlan(true, "load-error");
    const deadErr = shareInboxLoadLifecyclePlan(false, "load-error");
    const aliveNotebook = shareInboxLoadLifecyclePlan(true, "notebooks-ok");
    const deadNotebook = shareInboxLoadLifecyclePlan(false, "notebooks-ok");
    const aliveNotebookErr = shareInboxLoadLifecyclePlan(true, "notebooks-error");
    const deadNotebookErr = shareInboxLoadLifecyclePlan(false, "notebooks-error");
    const aliveRender = shareInboxLoadLifecyclePlan(true, "render");
    const deadRender = shareInboxLoadLifecyclePlan(false, "render");
    const aliveChanged = shareInboxLoadLifecyclePlan(true, "files-changed");
    const deadChanged = shareInboxLoadLifecyclePlan(false, "files-changed");
    const unknownAlive = shareInboxLoadLifecyclePlan(true, "unknown" as ShareInboxLoadStage);
    const unknownDead = shareInboxLoadLifecyclePlan(false, "unknown" as ShareInboxLoadStage);
    const quiet = (p: any): boolean => p.proceed === false && p.updateUi === false && p.render === false && p.scheduleRefresh === false;
    const checks = [
        {name: "面板存活允许发起收件箱列表加载并写占位界面", pass: aliveStart.proceed === true && aliveStart.updateUi === true && aliveStart.render === false && aliveStart.scheduleRefresh === false},
        {name: "面板销毁或宿主脱离后拒绝列表加载且不写界面", pass: quiet(deadStart)},
        {name: "列表加载成功仅面板存活时写回数据并渲染列表", pass: aliveOk.proceed === true && aliveOk.updateUi === true && aliveOk.render === true && aliveOk.scheduleRefresh === false && quiet(deadOk)},
        {name: "列表加载失败仅面板存活时写错误占位与状态", pass: aliveErr.updateUi === true && aliveErr.proceed === false && aliveErr.render === false && quiet(deadErr)},
        {name: "笔记本读取结果仅面板存活时写回下拉选项与失败占位", pass: aliveNotebook.updateUi === true && aliveNotebookErr.updateUi === true && aliveNotebook.render === false && aliveNotebookErr.render === false && quiet(deadNotebook) && quiet(deadNotebookErr)},
        {name: "列表渲染仅面板存活时执行", pass: aliveRender.proceed === true && aliveRender.render === true && aliveRender.updateUi === false && quiet(deadRender)},
        {name: "文件变更监听仅面板存活时安排延迟刷新", pass: aliveChanged.proceed === true && aliveChanged.scheduleRefresh === true && aliveChanged.updateUi === false && quiet(deadChanged)},
        {name: "收件箱加载未知阶段一律拒绝且不写界面不刷新", pass: quiet(unknownAlive) && quiet(unknownDead)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

interface InboxRow {
    path: string;
    name: string;
    created: number;
    hpath: string;
    rootId: string;
}

type RangeKey = "1d" | "7d" | "all";

const RANGE_MS: Record<RangeKey, number> = {
    "1d": 24 * 60 * 60 * 1000,
    "7d": 7 * 24 * 60 * 60 * 1000,
    all: 0,
};

const NOTEBOOK_KEY = "syfe-share-inbox-notebook";

function esc(text: string): string {
    return String(text || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function parseCreated(value: any): number {
    const text = String(value || "");
    if (!/^\d{14}$/.test(text)) return 0;
    const n = (a: number, b: number) => Number(text.slice(a, b));
    return new Date(n(0, 4), n(4, 6) - 1, n(6, 8), n(8, 10), n(10, 12), n(12, 14)).getTime();
}

function formatTime(ms: number): string {
    if (!ms) return "时间未知";
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    const diff = Date.now() - ms;
    if (diff >= 0 && diff < 60_000) return "刚刚";
    if (diff >= 0 && diff < 60 * 60_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff >= 0 && diff < 24 * 60 * 60_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// assets 表里的路径是相对 data 的 assets/...；插件文件 API 要工作空间根路径。
function absPath(path: string): string {
    const p = String(path || "").replace(/\\/g, "/");
    if (p.startsWith("/data/")) return p;
    return "/data/" + p.replace(/^\/+/, "");
}

function rowIcon(name: string): string {
    return `<svg class="syfe-sinbox__fileicon"><use xlink:href="#${getFileIcon(name)}"></use></svg>`;
}

async function loadInboxRows(): Promise<InboxRow[]> {
    const rows = await querySQL(`
        SELECT a.path AS p, a.name AS n, b.created AS c, b.hpath AS hp, b.root_id AS rid
        FROM assets a
        LEFT JOIN blocks b ON b.id = a.block_id
        WHERE a.path LIKE 'assets/%'
        ORDER BY b.created DESC
        LIMIT 800
    `);
    const byPath = new Map<string, InboxRow>();
    for (const row of rows as any[]) {
        const path = String(row?.p || "");
        if (!path || byPath.has(path)) continue;
        byPath.set(path, {
            path,
            name: String(row?.n || basename(path)),
            created: parseCreated(row?.c),
            hpath: String(row?.hp || ""),
            rootId: String(row?.rid || ""),
        });
    }
    return [...byPath.values()].sort((a, b) => b.created - a.created);
}

export function mountShareInboxPanel(plugin: any, host: HTMLElement): ShareInboxPanelHandle {
    let allRows: InboxRow[] = [];
    let range: RangeKey = "all";
    let keyword = "";
    let loading = false;
    let disposed = false;
    let refreshTimer = 0;
    let changeTimer = 0;
    let importRefreshTimer = 0;
    const alive = (): boolean => !disposed && host.isConnected;

    host.classList.add("syfe-sinbox", "fn__flex-column");
    host.innerHTML = `
        <div class="syfe-sinbox__actions">
            <select class="b3-select syfe-sinbox__notebook" data-role="notebook" title="导入到哪个笔记本">
                <option value="">读取笔记本…</option>
            </select>
            <button class="b3-button b3-button--text syfe-sinbox__importbtn" data-act="import" title="把思源收件箱里的分享导入到选中笔记本">导入</button>
            <span class="fn__flex-1"></span>
            <span class="block__icon syfe-sinbox__iconbtn" data-act="import-file" title="选择文件导入">
                <svg><use xlink:href="#iconUpload"></use></svg>
            </span>
            <span class="block__icon syfe-sinbox__iconbtn" data-act="refresh" title="刷新">
                <svg><use xlink:href="#iconRefresh"></use></svg>
            </span>
        </div>
        <div class="syfe-sinbox__filters">
            <input class="b3-text-field syfe-sinbox__search" data-role="search" placeholder="筛选文件名 / 来源文档">
            <div class="syfe-sinbox__ranges">
                <button class="b3-button b3-button--text" data-range="1d">24h</button>
                <button class="b3-button b3-button--text" data-range="7d">7天</button>
                <button class="b3-button b3-button--text" data-range="all">全部</button>
            </div>
        </div>
        <div class="syfe-sinbox__countline">
            <span data-role="count">读取中…</span>
            <span class="syfe-sinbox__hinticon" title="列表按附件所属文档的创建时间倒序；分享导入后附件会进入资源库。">?</span>
        </div>
        <div class="syfe-sinbox__list" data-role="list"></div>
        <div class="syfe-sinbox__foot"><span data-role="status">准备读取资源库…</span></div>`;

    const listEl = host.querySelector('[data-role="list"]') as HTMLElement;
    const countEl = host.querySelector('[data-role="count"]') as HTMLElement;
    const statusEl = host.querySelector('[data-role="status"]') as HTMLElement;
    const searchEl = host.querySelector('[data-role="search"]') as HTMLInputElement;
    const notebookEl = host.querySelector('[data-role="notebook"]') as HTMLSelectElement;
    const rangeEls = Array.from(host.querySelectorAll("[data-range]")) as HTMLElement[];

    const setStatus = (text: string) => {
        if (statusEl && alive()) statusEl.textContent = text;
    };

    // Dock 收起时也会收到 files-changed/定时刷新；不可见就不查库，省手机电量。
    const panelVisible = (): boolean => host.isConnected && host.getClientRects().length > 0;

    const visibleRows = (): InboxRow[] => {
        const now = Date.now();
        const span = RANGE_MS[range];
        const kw = keyword.trim().toLowerCase();
        return allRows.filter(row => {
            if (span && (!row.created || now - row.created > span)) return false;
            if (!kw) return true;
            return row.name.toLowerCase().includes(kw) || row.hpath.toLowerCase().includes(kw);
        });
    };

    const renderRange = () => {
        for (const el of rangeEls) {
            el.classList.toggle("syfe-sinbox__range--on", el.dataset.range === range);
        }
    };

    const render = () => {
        if (!shareInboxLoadLifecyclePlan(alive(), "render").render) return;
        const rows = visibleRows();
        countEl.textContent = allRows.length
            ? `显示 ${rows.length} / ${allRows.length} 项 · 最新在前`
            : "暂无附件";
        if (!rows.length) {
            const hasAny = allRows.length > 0;
            listEl.innerHTML = `<div class="syfe-sinbox__empty">
                <div class="syfe-sinbox__emptytitle">${hasAny ? "当前筛选没有匹配的文件" : "还没有收到分享文件"}</div>
                <div class="syfe-sinbox__emptyhint">${hasAny
                    ? "换个时间范围，或清空筛选关键词。"
                    : "在微信 / QQ / 文件管理器里选「分享到思源」，再点上面的「导入」；也可以点上传图标直接选文件。"}</div>
            </div>`;
            return;
        }
        listEl.innerHTML = rows.map((row, idx) => {
            const metaParts = [row.hpath ? `来源 ${row.hpath}` : "来源未知", formatTime(row.created)];
            return `<div class="syfe-sinbox__row" data-idx="${idx}" title="${esc(row.path)}">
                <span class="syfe-sinbox__icon">${rowIcon(row.name)}</span>
                <div class="syfe-sinbox__main">
                    <div class="syfe-sinbox__name">${esc(row.name)}</div>
                    <div class="syfe-sinbox__meta">${esc(metaParts.join(" · "))}</div>
                </div>
                <span class="block__icon syfe-sinbox__more" data-op="more" title="更多操作">
                    <svg><use xlink:href="#iconMore"></use></svg>
                </span>
            </div>`;
        }).join("");
    };

    const load = async (silent = false) => {
        const startPlan = shareInboxLoadLifecyclePlan(alive(), "load-start");
        if (loading || !startPlan.proceed) return;
        if (silent && !panelVisible()) return;
        loading = true;
        if (!silent && startPlan.updateUi) {
            listEl.innerHTML = `<div class="syfe-sinbox__empty"><div class="syfe-sinbox__emptytitle">正在读取资源库…</div></div>`;
            setStatus("查询 assets 表…");
        }
        try {
            const rows = await loadInboxRows();
            const okPlan = shareInboxLoadLifecyclePlan(alive(), "load-ok");
            if (!okPlan.proceed) return;
            allRows = rows;
            if (okPlan.updateUi) setStatus(`已读取 ${allRows.length} 个附件${allRows[0]?.created ? `，最新 ${formatTime(allRows[0].created)}` : ""}`);
            if (okPlan.render) render();
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            const errPlan = shareInboxLoadLifecyclePlan(alive(), "load-error");
            if (!errPlan.updateUi) return;
            listEl.innerHTML = `<div class="syfe-sinbox__empty"><div class="syfe-sinbox__emptytitle">读取失败</div><div class="syfe-sinbox__emptyhint">${esc(msg)}</div></div>`;
            setStatus(`读取失败：${msg}`);
        } finally {
            loading = false;
        }
    };

    const loadNotebooks = async () => {
        try {
            const list = (await lsNotebooks()).filter((n: any) => n && !n.closed);
            if (!shareInboxLoadLifecyclePlan(alive(), "notebooks-ok").updateUi) return;
            const saved = localStorage.getItem(NOTEBOOK_KEY) || "";
            const selected = list.some((n: any) => n.id === saved) ? saved : (list[0]?.id || "");
            notebookEl.innerHTML = list.length
                ? list.map((n: any) => `<option value="${esc(n.id)}"${n.id === selected ? " selected" : ""}>${esc(n.name || n.id)}</option>`).join("")
                : `<option value="">没有打开的笔记本</option>`;
        } catch {
            if (shareInboxLoadLifecyclePlan(alive(), "notebooks-error").updateUi) notebookEl.innerHTML = `<option value="">笔记本读取失败</option>`;
        }
    };

    const importShorthands = async () => {
        const startPlan = shareInboxAsyncLifecyclePlan(alive(), "import-start");
        if (!startPlan.proceed) return;
        const notebook = notebookEl.value;
        if (!notebook) {
            showMessage("请先选择一个导入目标笔记本", 3000, "error");
            return;
        }
        const btn = host.querySelector('[data-act="import"]') as HTMLButtonElement | null;
        if (startPlan.updateUi && btn) btn.disabled = true;
        if (startPlan.updateUi) setStatus("正在把思源收件箱里的分享导入到笔记本…");
        try {
            const ids = await postJSON<any>("/api/filetree/moveLocalShorthands", {notebook});
            const count = Array.isArray(ids) ? ids.length : Number((ids as any)?.count || 0);
            const okPlan = shareInboxAsyncLifecyclePlan(alive(), "import-success");
            if (count) {
                if (okPlan.notify) showMessage(`已导入 ${count} 条分享，正在刷新列表`, 3000, "info");
                if (okPlan.updateUi) setStatus(`已导入 ${count} 条分享，等待索引更新…`);
                if (okPlan.scheduleRefresh) {
                    window.clearTimeout(importRefreshTimer);
                    importRefreshTimer = window.setTimeout(() => void load(true), 700);
                }
            } else {
                if (okPlan.notify) showMessage("收件箱里没有待导入的分享", 3000, "info");
                if (okPlan.updateUi) setStatus("收件箱里没有待导入的分享；分享文件后请先在思源原生收件箱里确认");
            }
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            const errPlan = shareInboxAsyncLifecyclePlan(alive(), "import-error");
            if (errPlan.notify) showMessage(`导入失败：${msg}`, 5000, "error");
            if (errPlan.updateUi) setStatus(`导入失败：${msg}`);
        } finally {
            const finallyPlan = shareInboxAsyncLifecyclePlan(alive(), "import-finally");
            if (finallyPlan.resetButton && btn) btn.disabled = false;
        }
    };

    const copyText = (text: string, ok: string) => {
        const startPlan = shareInboxAsyncLifecyclePlan(alive(), "copy-start");
        if (!startPlan.proceed) return;
        navigator.clipboard.writeText(text)
            .then(() => {
                if (shareInboxAsyncLifecyclePlan(alive(), "copy-success").notify) showMessage(ok, 1500, "info");
            })
            .catch(() => {
                if (shareInboxAsyncLifecyclePlan(alive(), "copy-error").notify) showMessage("复制失败，请手动选择路径", 3000, "error");
            });
    };

    const openSourceDoc = (row: InboxRow) => {
        if (!row.rootId) return;
        window.open(`siyuan://blocks/${row.rootId}`, "_blank");
    };

    const showMore = (row: InboxRow, anchor: HTMLElement) => {
        const menu = new Menu();
        menu.addItem({
            icon: "iconOpen",
            label: "打开文件",
            click: () => openFileTab(plugin, absPath(row.path)),
        });
        if (canShareWithOtherApps()) {
            menu.addItem({
                icon: "iconUpload",
                label: "分享到其他应用",
                click: () => void shareFileToOtherApps(absPath(row.path)),
            });
            menu.addItem({
                icon: "iconOpen",
                label: "用其他应用打开",
                click: () => void openFileWithOtherApps(absPath(row.path)),
            });
        }
        menu.addItem({
            icon: "iconCopy",
            label: "复制资源路径",
            click: () => copyText(row.path, "资源路径已复制"),
        });
        if (row.rootId) {
            menu.addSeparator();
            menu.addItem({
                icon: "iconFile",
                label: "打开来源文档",
                click: () => openSourceDoc(row),
            });
        }
        const rect = anchor.getBoundingClientRect();
        menu.open({
            x: Math.max(8, Math.min(rect.left, window.innerWidth - 230)),
            y: Math.min(rect.bottom + 4, window.innerHeight - 220),
        });
    };

    const onClick = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        const actEl = target.closest("[data-act]") as HTMLElement | null;
        if (actEl) {
            const act = actEl.dataset.act;
            if (act === "refresh") void load();
            else if (act === "import") void importShorthands();
            else if (act === "import-file") openAttachmentImportDialog(plugin);
            return;
        }
        const rangeEl = target.closest("[data-range]") as HTMLElement | null;
        if (rangeEl) {
            range = (rangeEl.dataset.range as RangeKey) || "7d";
            renderRange();
            render();
            return;
        }
        const rowEl = target.closest("[data-idx]") as HTMLElement | null;
        if (!rowEl) return;
        const idx = Number(rowEl.dataset.idx);
        const row = visibleRows()[idx];
        if (!row) return;
        const moreEl = target.closest('[data-op="more"]') as HTMLElement | null;
        if (moreEl) {
            e.stopPropagation();
            showMore(row, moreEl);
            return;
        }
        openFileTab(plugin, absPath(row.path));
    };
    host.addEventListener("click", onClick);

    const onSearch = () => {
        keyword = searchEl.value || "";
        render();
    };
    searchEl.addEventListener("input", onSearch);

    const onNotebook = () => {
        if (notebookEl.value) localStorage.setItem(NOTEBOOK_KEY, notebookEl.value);
    };
    notebookEl.addEventListener("change", onNotebook);

    const onFilesChanged = () => {
        if (!shareInboxLoadLifecyclePlan(alive(), "files-changed").scheduleRefresh) return;
        window.clearTimeout(changeTimer);
        changeTimer = window.setTimeout(() => void load(true), 800);
    };
    window.addEventListener("syfe:files-changed", onFilesChanged);

    // Dock 不会每次展开都重新 init，定时轻量刷新；打开时也能看到最新导入。
    refreshTimer = window.setInterval(() => void load(true), 60_000);

    renderRange();
    void loadNotebooks();
    void load();

    return {
        refresh: () => void load(),
        destroy() {
            disposed = true;
            window.clearTimeout(refreshTimer);
            window.clearTimeout(changeTimer);
            window.clearTimeout(importRefreshTimer);
            host.removeEventListener("click", onClick);
            searchEl.removeEventListener("input", onSearch);
            notebookEl.removeEventListener("change", onNotebook);
            window.removeEventListener("syfe:files-changed", onFilesChanged);
            host.classList.remove("syfe-sinbox");
            host.innerHTML = "";
        },
    };
}