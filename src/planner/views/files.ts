// 「文件」视图：Momentum worklife File Manager (quickAccess) 按功能并入规划器。
// 存储概览（占用环 + 类型环图 + 计数）、按文件夹占用树图、文件夹卡片（定位到文件树）、
// 近 12 个月修改活动、最近修改 / 已固定 / 最近打开三栏。
import {ViewCtx} from "../context";
import {escapeHTML} from "../ui-common";
import {openEntry} from "../../components/entry-menu";
import {revealInFileTree} from "../../components/file-tree";
import {openGdriveSyncDialog} from "../../components/gdrive-sync-dialog";
import {getRecentEntries, type RecentEntry} from "../../recent-files";
import {fileIconHTML} from "../../utils/icons";
import {basename, dirname, joinPath} from "../../utils/path";
import {showMessage} from "siyuan";
import {
    downloadGdriveBrowserEntry,
    GDRIVE_EXPORT_MIME,
    GdriveBrowserEntry,
    GdriveSyncTask,
    listGdriveBrowserTree,
    parseGdriveSyncTasks,
    runGdriveSyncTask,
    saveGdriveSyncTasks,
    uploadGdriveBrowserFile,
} from "../../api/gdrive-sync";
import {bytesToBase64, formatLanSyncReport, pickSyncFs} from "../../api/lan-sync";
import {findActiveEditorPath} from "../../version-control/version-actions";
import {isVirtualPath} from "../../utils/virtual-tree";
import {
    exportReadableNotesToSiYuan,
    formatReadableNotesSummary,
} from "../readable-notes";
import {
    donutChartSVG,
    donutLegendHTML,
    lineChartSVG,
    ringProgressSVG,
    treemapHTML,
} from "../../utils/charts";
import {
    docPinKey,
    formatManagerSize,
    formatRelativeTime,
    loadFileManagerPrefs,
    pinKeyOfFile,
    saveFileManagerPrefs,
    scanWorkspaceFiles,
    type FileManagerPrefs,
    type FileManagerSnapshot,
    type WorkspaceFileEntry,
} from "../file-manager";

const CACHE_TTL = 20_000;
const PALETTE = ["#4c8bff", "#2f9e44", "#f08c00", "#e03131", "#9c36b5", "#0c8599", "#e8590c", "#868e96"];

interface FMState {
    snapshot: FileManagerSnapshot | null;
    snapshotAt: number;
    prefs: FileManagerPrefs;
    prefsLoaded: boolean;
    prefsLoading: boolean;
    scanning: boolean;
    error: string;
    ctx: ViewCtx | null;
    root: HTMLElement | null;
    body: HTMLElement | null;
}

const state: FMState = {
    snapshot: null,
    snapshotAt: 0,
    prefs: {pins: []},
    prefsLoaded: false,
    prefsLoading: false,
    scanning: false,
    error: "",
    ctx: null,
    root: null,
    body: null,
};

// ===== Momentum driveBrowser：文件视图内嵌 Google Drive 浏览器（对比工作空间状态/下载导出/上传/立即同步） =====

type DriveStatus = "same" | "only_drive" | "only_local" | "diff" | "native";

interface DriveRow {
    path: string;
    remote?: GdriveBrowserEntry;
    localPath?: string;
    localSize?: number;
    localMtimeMs?: number;
    status: DriveStatus;
    size: number;
    modifiedMs: number;
}

const DRIVE_STATUS_META: Record<DriveStatus, {label: string; icon: string; color: string}> = {
    same: {label: "一致", icon: "✓", color: "#2f9e44"},
    only_drive: {label: "仅云端", icon: "☁", color: "#4c8bff"},
    only_local: {label: "仅本地", icon: "💾", color: "#0c8599"},
    diff: {label: "有差异", icon: "⚠", color: "#f08c00"},
    native: {label: "Google 文档", icon: "G", color: "#9c36b5"},
};

interface DriveState {
    tasks: GdriveSyncTask[];
    taskId: string;
    loaded: boolean;
    loadedTaskId: string;
    loading: boolean;
    syncing: boolean;
    error: string;
    statusMsg: string;
    report: string;
    rows: DriveRow[];
    search: string;
    filters: Set<DriveStatus>;
    onlyDiff: boolean;
    sortField: "name" | "status" | "size" | "modified";
    sortDir: 1 | -1;
    ctx: ViewCtx | null;
}

const driveState: DriveState = {
    tasks: [],
    taskId: "",
    loaded: false,
    loadedTaskId: "",
    loading: false,
    syncing: false,
    error: "",
    statusMsg: "",
    report: "",
    rows: [],
    search: "",
    filters: new Set<DriveStatus>(),
    onlyDiff: false,
    sortField: "name",
    sortDir: 1,
    ctx: null,
};

function snapshotFresh(): boolean {
    return !!state.snapshot && Date.now() - state.snapshotAt < CACHE_TTL;
}

export function renderFiles(ctx: ViewCtx): void {
    const {container} = ctx;
    container.innerHTML = "";
    const root = document.createElement("div");
    root.className = "syfe-files";
    root.innerHTML = `
        <div class="syfe-pl__toolbar syfe-fm__toolbar">
            <span class="syfe-fm__title">📁 文件管理</span>
            <span class="syfe-fm__sub" id="syfe-fm-summary"></span>
            <span class="fn__flex-1"></span>
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-fm-readable-notes title="把财务/营养/健身记录导出为可读命名的思源笔记与月度 Hub">可读笔记</button>
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-fm-refresh>${state.scanning ? "扫描中…" : "刷新"}</button>
        </div>
        <div id="syfe-fm-body" class="syfe-fm__body"></div>`;
    container.appendChild(root);

    state.ctx = ctx;
    state.root = root;
    state.body = root.querySelector("#syfe-fm-body") as HTMLElement;

    root.addEventListener("click", (ev) => {
        void handleClick(ctx, ev);
    });
    root.addEventListener("input", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (target?.id === "syfe-fm-drive-search") {
            driveState.search = (target as HTMLInputElement).value || "";
            paintDriveTable();
        }
    });
    root.addEventListener("change", (ev) => {
        void handleDriveChange(ctx, ev);
    });

    if (!state.prefsLoaded && !state.prefsLoading) {
        void ensurePrefs(ctx);
    }

    if (state.snapshot && snapshotFresh()) {
        paintBody();
    } else {
        paintLoading(root);
        void loadSnapshot(ctx, false);
    }
}

function paintLoading(root: HTMLElement | null = state.root): void {
    if (!root) return;
    const body = root.querySelector("#syfe-fm-body") as HTMLElement | null;
    if (body) body.innerHTML = `<div class="syfe-pl__hintline syfe-fm__loading">正在扫描 /data 下的用户文件…</div>`;
    const summary = root.querySelector("#syfe-fm-summary") as HTMLElement | null;
    if (summary) summary.textContent = "正在扫描…";
    const btn = root.querySelector("[data-fm-refresh]") as HTMLButtonElement | null;
    if (btn && state.scanning) btn.textContent = "扫描中…";
}

async function ensurePrefs(ctx: ViewCtx): Promise<void> {
    if (state.prefsLoaded || state.prefsLoading) return;
    state.prefsLoading = true;
    try {
        state.prefs = await loadFileManagerPrefs(ctx.plugin);
        state.prefsLoaded = true;
    } catch (e) {
        state.prefs = {pins: []};
        state.prefsLoaded = true;
        console.warn("[files] 读取固定列表失败:", e);
    } finally {
        state.prefsLoading = false;
    }
    if (state.snapshot) paintBody();
}

async function loadSnapshot(ctx: ViewCtx, force: boolean): Promise<void> {
    if (state.scanning) return;
    if (!force && snapshotFresh()) {
        paintBody();
        return;
    }
    state.scanning = true;
    state.error = "";
    const btn = state.root?.querySelector("[data-fm-refresh]") as HTMLButtonElement | null;
    if (btn) {
        btn.disabled = true;
        btn.textContent = "扫描中…";
    }
    paintLoading();
    try {
        const snap = await scanWorkspaceFiles();
        state.snapshot = snap;
        state.snapshotAt = Date.now();
    } catch (e) {
        state.error = String((e as Error)?.message || e);
        state.snapshot = null;
        state.snapshotAt = 0;
    } finally {
        state.scanning = false;
        if (btn) {
            btn.disabled = false;
            btn.textContent = "刷新";
        }
    }
    if (!state.prefsLoaded) await ensurePrefs(ctx);
    paintBody();
}

function paintBody(): void {
    if (!state.ctx || !state.root || !state.body) return;
    if (!state.root.isConnected) return;
    const summary = state.root.querySelector("#syfe-fm-summary") as HTMLElement | null;
    if (state.error) {
        if (summary) summary.textContent = "扫描失败";
        state.body.dataset.fmTotal = "";
        state.body.innerHTML = `<div class="syfe-pl__hintline syfe-fm__error">扫描文件失败：${escapeHTML(state.error)}</div>`;
        return;
    }
    const snap = state.snapshot;
    if (!snap) return;
    const scannedTime = new Date(snap.scannedAt).toLocaleTimeString("zh-CN", {hour12: false});
    if (summary) {
        summary.textContent = `扫描 /data（跳过系统目录）· ${snap.totalCount} 个文件 · ${formatManagerSize(snap.totalSize)} · ${snap.noteCount} 篇思源文档 · 更新于 ${scannedTime}${snap.truncated ? " · 已达扫描上限" : ""}`;
    }
    state.body.dataset.fmTotal = String(snap.totalCount);
    state.body.dataset.fmNotes = String(snap.noteCount);
    state.body.dataset.fmFolders = String(snap.folders.length);
    state.body.dataset.fmTypes = String(snap.typeCount);
    state.body.dataset.fmTruncated = snap.truncated ? "1" : "0";
    state.body.innerHTML = bodyHTML(snap, state.prefs);
    void syncDrivePanel();
}

function bodyHTML(snap: FileManagerSnapshot, prefs: FileManagerPrefs): string {
    const pinSet = new Set(prefs.pins);
    const byPath = new Map<string, WorkspaceFileEntry>();
    const byDoc = new Map<string, WorkspaceFileEntry>();
    for (const f of snap.files) {
        byPath.set(f.path, f);
        if (f.docId) byDoc.set(f.docId, f);
    }

    const overview = overviewHTML(snap);
    const treemap = treemapSectionHTML(snap);
    const folders = foldersSectionHTML(snap);
    const activity = activitySectionHTML(snap);
    const recentModified = recentModifiedSectionHTML(snap, pinSet);
    const pinned = pinnedSectionHTML(snap, prefs, byPath, byDoc);
    const recentOpened = recentOpenedSectionHTML(snap, pinSet);

    return `
        <div class="syfe-pl__panel" id="syfe-fm-overview">
            <div class="syfe-pl__panelhead">存储概览</div>
            ${overview}
        </div>
        <div class="syfe-pl__panel" id="syfe-fm-treemap">
            <div class="syfe-pl__panelhead">按文件夹占用</div>
            ${treemap}
        </div>
        <div class="syfe-pl__panel" id="syfe-fm-folders">
            <div class="syfe-pl__panelhead">文件夹</div>
            ${folders}
        </div>
        <div class="syfe-pl__panel" id="syfe-fm-activity">
            <div class="syfe-pl__panelhead">活动 — 每月修改文件数（近 12 个月）</div>
            ${activity}
        </div>
        <div class="syfe-fm__cols">
            <div class="syfe-pl__panel" id="syfe-fm-recent">
                <div class="syfe-pl__panelhead">最近修改</div>
                ${recentModified}
            </div>
            <div class="syfe-pl__panel" id="syfe-fm-pinned">
                <div class="syfe-pl__panelhead">📌 已固定</div>
                ${pinned}
            </div>
            <div class="syfe-pl__panel" id="syfe-fm-opened">
                <div class="syfe-pl__panelhead">🕘 最近打开</div>
                ${recentOpened}
            </div>
        </div>
        <div class="syfe-pl__panel" id="syfe-fm-drive">
            <div class="syfe-pl__panelhead syfe-fm__drivehead">
                <span>☁ Google Drive ⇄ 工作空间</span>
                <span class="syfe-fm__drivetasks" id="syfe-fm-drive-tasks"></span>
                <span class="fn__flex-1"></span>
                <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-fm-drive-manage>任务设置…</button>
                <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-fm-drive-refresh>刷新</button>
                <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-fm-drive-save-active title="把当前打开的文本文件上传/更新到 Google Drive">保存当前文件</button>
                <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-fm-drive-sync>立即同步</button>
            </div>
            <div id="syfe-fm-drive-body" class="syfe-fm__drivebody"></div>
        </div>`;
}

function overviewHTML(snap: FileManagerSnapshot): string {
    const useSize = snap.totalSize > 0;
    const types = snap.types.slice(0, 7);
    const rest = snap.types.slice(7);
    const restVal = rest.reduce((s, t) => s + (useSize ? t.size : t.count), 0);
    const segments = types.map((t, i) => ({
        label: t.ext,
        value: useSize ? t.size : t.count,
        color: PALETTE[i % PALETTE.length],
    }));
    if (rest.length && restVal > 0) {
        segments.push({label: `其他 ${rest.length} 类`, value: restVal, color: "#868e96"});
    }
    const centerLabel = useSize ? formatManagerSize(snap.totalSize) : `${snap.totalCount} 个文件`;
    const ring = ringProgressSVG(snap.totalCount > 0 ? 1 : 0, {
        size: 96,
        thickness: 9,
        color: "#3b82f6",
        label: centerLabel,
        sub: "总占用",
    });
    const donut = donutChartSVG(segments, {
        size: 132,
        thickness: 18,
        centerLabel: `${snap.totalCount}`,
        centerSub: "个文件",
    });
    const legend = segments.length ? donutLegendHTML(segments) : `<span class="syfe-pl__small">暂无文件类型</span>`;
    const stat = (key: string, label: string, value: string) => `<div class="syfe-fm__stat" data-fm-stat="${key}">
        <div class="syfe-fm__statval">${escapeHTML(value)}</div>
        <div class="syfe-fm__statlabel">${escapeHTML(label)}</div>
    </div>`;
    return `<div class="syfe-fm__toprow">
        <div class="syfe-fm__ring">${ring}</div>
        <div class="syfe-fm__donut">${donut}${legend}</div>
        <div class="syfe-fm__counters">
            ${stat("files", "文件数", String(snap.totalCount))}
            ${stat("size", "总占用", formatManagerSize(snap.totalSize))}
            ${stat("types", "文件类型", String(snap.typeCount))}
            ${stat("notes", "思源文档", String(snap.noteCount))}
        </div>
    </div>`;
}

function treemapSectionHTML(snap: FileManagerSnapshot): string {
    if (!snap.folders.length) return `<div class="syfe-pl__hintline">没有可统计的文件</div>`;
    const useSize = snap.totalSize > 0;
    const sorted = snap.folders.slice().sort((a, b) => {
        const av = useSize ? a.size : a.count;
        const bv = useSize ? b.size : b.count;
        return bv - av || b.count - a.count;
    });
    const top = sorted.length > 12 ? sorted.slice(0, 12) : sorted;
    const rest = sorted.slice(12);
    const tiles = top.map((f, i) => ({
        label: `${f.name} · ${formatManagerSize(f.size)}`,
        value: Math.max(1, useSize ? f.size : f.count),
        color: PALETTE[i % PALETTE.length],
    }));
    if (rest.length) {
        const restCount = rest.reduce((s, f) => s + f.count, 0);
        const restSize = rest.reduce((s, f) => s + f.size, 0);
        tiles.push({
            label: `其他 ${rest.length} 个 · ${formatManagerSize(restSize)}`,
            value: Math.max(1, useSize ? restSize : restCount),
            color: "#868e96",
        });
    }
    return `<div class="syfe-fm__treemap">${treemapHTML(tiles, {height: 220, colors: PALETTE})}</div>`;
}

function foldersSectionHTML(snap: FileManagerSnapshot): string {
    if (!snap.folders.length) return `<div class="syfe-pl__hintline">没有文件夹</div>`;
    const cards = snap.folders.map(f => `<button type="button" class="syfe-fm__folder" data-fm-folder="${escapeHTML(f.path)}" title="在文件树中定位 ${escapeHTML(f.path)}">
        <span class="syfe-fm__foldericon">📁</span>
        <span class="syfe-fm__folderbody">
            <span class="syfe-fm__foldername">${escapeHTML(f.name)}</span>
            <span class="syfe-fm__foldermeta">${f.count} 个文件 · ${escapeHTML(formatManagerSize(f.size))}</span>
        </span>
    </button>`).join("");
    return `<div class="syfe-fm__foldergrid">${cards}</div>`;
}

function activitySectionHTML(snap: FileManagerSnapshot): string {
    return `<div class="syfe-fm__activity">${lineChartSVG(
        snap.months.map(m => ({label: m.label, value: m.count})),
        {width: 720, height: 190, color: "#3b82f6", area: true, smooth: true, unit: " 个"},
    )}</div>`;
}

interface PinView {
    key: string;
    kind: "doc" | "file";
    id?: string;
    path?: string;
    label: string;
    meta: string;
    icon: string;
    stale: boolean;
}

function resolvePin(
    key: string,
    snap: FileManagerSnapshot,
    byPath: Map<string, WorkspaceFileEntry>,
    byDoc: Map<string, WorkspaceFileEntry>,
    folderNames: Map<string, string>,
): PinView {
    if (key.startsWith("doc:")) {
        const id = key.slice(4);
        const file = byDoc.get(id);
        if (file) {
            return {
                key,
                kind: "doc",
                id,
                label: file.title,
                meta: `思源文档 · ${folderNames.get(file.folder) || "根目录"} · ${formatManagerSize(file.size)}`,
                icon: `<svg><use xlink:href="#iconFile"></use></svg>`,
                stale: false,
            };
        }
        return {key, kind: "doc", id, label: id, meta: "文档不在当前扫描结果中", icon: "⚠", stale: true};
    }
    const file = byPath.get(key);
    if (file) {
        return {
            key,
            kind: "file",
            path: file.path,
            label: file.title,
            meta: `${folderNames.get(file.folder) || "根目录"} · ${formatManagerSize(file.size)}`,
            icon: fileIconHTML(file.name),
            stale: false,
        };
    }
    return {
        key,
        kind: "file",
        path: key,
        label: basename(key) || key,
        meta: "文件不在当前扫描结果中",
        icon: "⚠",
        stale: true,
    };
}

function rowHTML(opts: {
    kind: "doc" | "file";
    id?: string;
    path?: string;
    label: string;
    meta: string;
    icon: string;
    pinKey?: string;
    pinned?: boolean;
    unpin?: boolean;
    stale?: boolean;
    title?: string;
}): string {
    const openAttrs = opts.kind === "doc"
        ? `data-fm-open data-fm-kind="doc" data-fm-id="${escapeHTML(opts.id || "")}"`
        : `data-fm-open data-fm-kind="file" data-fm-path="${escapeHTML(opts.path || "")}"`;
    const title = opts.title || opts.label;
    const openBtn = `<button type="button" class="syfe-fm__open" ${openAttrs} ${opts.stale ? "disabled" : ""} title="${escapeHTML(title)}">
        <span class="syfe-fm__icon">${opts.icon}</span>
        <span class="syfe-fm__main">
            <span class="syfe-fm__name">${escapeHTML(opts.label)}</span>
            <span class="syfe-fm__meta">${escapeHTML(opts.meta)}</span>
        </span>
    </button>`;
    const pinBtn = opts.pinKey
        ? `<button type="button" class="syfe-fm__pin${opts.pinned ? " is-pinned" : ""}${opts.unpin ? " syfe-fm__unpin" : ""}" data-fm-pin="${escapeHTML(opts.pinKey)}" title="${opts.unpin || opts.pinned ? "取消固定" : "固定"}">${opts.unpin ? "×" : (opts.pinned ? "📌" : "📍")}</button>`
        : "";
    return `<div class="syfe-fm__row${opts.stale ? " is-stale" : ""}">${openBtn}${pinBtn}</div>`;
}

function recentModifiedSectionHTML(snap: FileManagerSnapshot, pinSet: Set<string>): string {
    const top = snap.files.slice().sort((a, b) => b.mtimeMs - a.mtimeMs || b.size - a.size).slice(0, 8);
    if (!top.length) return `<div class="syfe-pl__hintline">没有文件</div>`;
    return `<div class="syfe-fm__list">${top.map(f => {
        const pinKey = pinKeyOfFile(f);
        const icon = f.docId ? `<svg><use xlink:href="#iconFile"></use></svg>` : fileIconHTML(f.name);
        const meta = `${formatManagerSize(f.size)} · ${formatRelativeTime(f.mtimeMs)}${f.docId ? " · 思源文档" : ""}`;
        return rowHTML({
            kind: f.docId ? "doc" : "file",
            id: f.docId,
            path: f.path,
            label: f.title,
            meta,
            icon,
            pinKey,
            pinned: pinSet.has(pinKey),
            title: f.path,
        });
    }).join("")}</div>`;
}

function pinnedSectionHTML(
    snap: FileManagerSnapshot,
    prefs: FileManagerPrefs,
    byPath: Map<string, WorkspaceFileEntry>,
    byDoc: Map<string, WorkspaceFileEntry>,
): string {
    if (!prefs.pins.length) {
        return `<div class="syfe-fm__empty syfe-pl__small">还没有固定文件；点最近修改或最近打开条目上的 📍 固定。</div>`;
    }
    const folderNames = new Map(snap.folders.map(f => [f.key, f.name]));
    const rows = prefs.pins.map(key => {
        const pv = resolvePin(key, snap, byPath, byDoc, folderNames);
        return rowHTML({
            kind: pv.kind,
            id: pv.id,
            path: pv.path,
            label: pv.label,
            meta: pv.meta,
            icon: pv.icon,
            pinKey: key,
            pinned: true,
            unpin: true,
            stale: pv.stale,
            title: pv.kind === "doc" ? pv.id : pv.path,
        });
    }).join("");
    return `<div class="syfe-fm__list">${rows}</div>`;
}

function recentOpenedSectionHTML(snap: FileManagerSnapshot, pinSet: Set<string>): string {
    void snap;
    const entries: RecentEntry[] = getRecentEntries().slice(0, 12);
    if (!entries.length) return `<div class="syfe-fm__empty syfe-pl__small">还没有最近打开的文件；打开文件或思源文档后会出现在这里。</div>`;
    const rows = entries.map(e => {
        if (e.kind === "doc") {
            const key = docPinKey(e.id);
            return rowHTML({
                kind: "doc",
                id: e.id,
                label: e.title || e.id,
                meta: e.hpath || "思源文档",
                icon: `<svg><use xlink:href="#iconFile"></use></svg>`,
                pinKey: key,
                pinned: pinSet.has(key),
                title: e.hpath || e.title || e.id,
            });
        }
        const name = basename(e.path);
        return rowHTML({
            kind: "file",
            path: e.path,
            label: name,
            meta: dirname(e.path) || e.path,
            icon: fileIconHTML(name),
            pinKey: e.path,
            pinned: pinSet.has(e.path),
            title: e.path,
        });
    }).join("");
    return `<div class="syfe-fm__list">${rows}</div>`;
}

async function togglePin(ctx: ViewCtx, key: string): Promise<void> {
    if (!key) return;
    const pins = state.prefs.pins.slice();
    const idx = pins.indexOf(key);
    if (idx >= 0) pins.splice(idx, 1);
    else pins.unshift(key);
    state.prefs = {pins};
    state.prefsLoaded = true;
    paintBody();
    try {
        await saveFileManagerPrefs(ctx.plugin, state.prefs);
    } catch (e) {
        console.warn("[files] 保存固定列表失败:", e);
    }
}

function driveCurrentTask(): GdriveSyncTask | undefined {
    return driveState.tasks.find(t => t.id === driveState.taskId);
}

function scanDriveLocal(task: GdriveSyncTask): Promise<Record<string, {size?: number; mtimeMs?: number}>> {
    try {
        const {fs, root} = pickSyncFs(task);
        return fs.scan(root).catch(() => ({}));
    } catch {
        return Promise.resolve({});
    }
}

function buildDriveRows(
    remote: GdriveBrowserEntry[],
    local: Record<string, {size?: number; mtimeMs?: number}>,
): DriveRow[] {
    const map = new Map<string, DriveRow>();
    const matchedLocal = new Set<string>();
    for (const r of remote) {
        const expExt = r.isGoogleNative ? GDRIVE_EXPORT_MIME[r.mimeType]?.ext : "";
        const localKey = expExt && !local[r.path] && local[`${r.path}.${expExt}`] ? `${r.path}.${expExt}` : r.path;
        const l = local[localKey];
        if (l) matchedLocal.add(localKey);
        let status: DriveStatus = r.isGoogleNative ? "native" : "only_drive";
        if (!r.isGoogleNative && l) status = Number(l.size) === Number(r.size) ? "same" : "diff";
        map.set(r.path, {
            path: r.path,
            remote: r,
            ...(l ? {localPath: localKey, localSize: Number(l.size) || 0, localMtimeMs: Number(l.mtimeMs) || 0} : {}),
            status,
            size: Number(r.size) || Number(l?.size) || 0,
            modifiedMs: Date.parse(r.modifiedTime || "") || Number(l?.mtimeMs) || 0,
        });
    }
    for (const [rel, st] of Object.entries(local)) {
        if (map.has(rel) || matchedLocal.has(rel)) continue;
        map.set(rel, {
            path: rel,
            localPath: rel,
            localSize: Number(st.size) || 0,
            localMtimeMs: Number(st.mtimeMs) || 0,
            status: "only_local",
            size: Number(st.size) || 0,
            modifiedMs: Number(st.mtimeMs) || 0,
        });
    }
    return [...map.values()];
}

const DRIVE_STATUS_ORDER: Record<DriveStatus, number> = {diff: 0, only_drive: 1, only_local: 2, native: 3, same: 4};

function visibleDriveRows(): DriveRow[] {
    const q = driveState.search.trim().toLowerCase();
    let rows = driveState.rows.filter((r) => {
        if (q && !r.path.toLowerCase().includes(q)) return false;
        if (driveState.filters.size && !driveState.filters.has(r.status)) return false;
        if (driveState.onlyDiff && r.status !== "diff" && r.status !== "only_drive" && r.status !== "only_local") return false;
        return true;
    });
    const dir = driveState.sortDir;
    rows = rows.slice().sort((a, b) => {
        let d = 0;
        switch (driveState.sortField) {
            case "status": d = DRIVE_STATUS_ORDER[a.status] - DRIVE_STATUS_ORDER[b.status]; break;
            case "size": d = (a.size || 0) - (b.size || 0); break;
            case "modified": d = (a.modifiedMs || 0) - (b.modifiedMs || 0); break;
            default: d = a.path.localeCompare(b.path);
        }
        return d * dir || a.path.localeCompare(b.path);
    });
    return rows;
}

function paintDriveHead(): void {
    const root = state.root;
    if (!root) return;
    const tasksEl = root.querySelector("#syfe-fm-drive-tasks") as HTMLElement | null;
    if (tasksEl) {
        if (!driveState.tasks.length) {
            tasksEl.innerHTML = `<span class="syfe-fm__drivetaskname">未配置同步任务</span>`;
        } else if (driveState.tasks.length === 1) {
            tasksEl.innerHTML = `<span class="syfe-fm__drivetaskname">${escapeHTML(driveState.tasks[0].name || driveState.tasks[0].id)}</span>`;
        } else {
            tasksEl.innerHTML = `<select class="b3-select syfe-fm__driveselect" id="syfe-fm-drive-task">${driveState.tasks.map(t =>
                `<option value="${escapeHTML(t.id)}"${t.id === driveState.taskId ? " selected" : ""}>${escapeHTML(t.name || t.id)}</option>`).join("")}</select>`;
        }
    }
    const refreshBtn = root.querySelector("[data-fm-drive-refresh]") as HTMLButtonElement | null;
    if (refreshBtn) {
        refreshBtn.disabled = driveState.loading || driveState.syncing;
        refreshBtn.textContent = driveState.loading ? "读取中…" : "刷新";
    }
    const syncBtn = root.querySelector("[data-fm-drive-sync]") as HTMLButtonElement | null;
    if (syncBtn) {
        syncBtn.disabled = driveState.loading || driveState.syncing || !driveCurrentTask();
        syncBtn.textContent = driveState.syncing ? "同步中…" : "立即同步";
    }
}

function driveTableHTML(): string {
    if (!driveCurrentTask()) {
        return `<div class="syfe-fm__driveempty">还没有 Google Drive 同步任务。先创建同步任务，再在这里对比云端与工作空间文件、按需下载/导出或上传。</div>`;
    }
    if (driveState.loading && !driveState.rows.length) {
        return `<div class="syfe-fm__driveempty">正在读取 Google Drive 与工作空间文件…</div>`;
    }
    const rows = visibleDriveRows();
    if (!rows.length) {
        return driveState.rows.length
            ? `<div class="syfe-fm__driveempty">没有符合筛选条件的文件。</div>`
            : `<div class="syfe-fm__driveempty">两边都没有文件。可从同步任务目录或云端新建文件。</div>`;
    }
    const sortMark = (field: DriveState["sortField"]) => driveState.sortField === field ? (driveState.sortDir > 0 ? " ↑" : " ↓") : "";
    const body = rows.map((r) => {
        const meta = DRIVE_STATUS_META[r.status];
        const remote = r.remote;
        const isNative = r.status === "native";
        const remoteLabel = remote
            ? `${remote.isGoogleNative ? "G" : "☁"} ${escapeHTML(r.path)}${remote.isGoogleNative && GDRIVE_EXPORT_MIME[remote.mimeType] ? ` <span class="syfe-fm__driveext">.${GDRIVE_EXPORT_MIME[remote.mimeType].ext}</span>` : ""}`
            : "—";
        const localLabel = r.localSize !== undefined
            ? `<span class="syfe-fm__drivelocal">💾 ${escapeHTML(r.localPath || r.path)}</span>`
            : "—";
        const time = r.modifiedMs ? new Date(r.modifiedMs).toLocaleString("zh-CN", {hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"}) : "—";
        return `
            <div class="syfe-fm__driverow" data-fm-drive-row="${escapeHTML(r.path)}" data-status="${r.status}">
                <div class="syfe-fm__drivecell syfe-fm__drivefile">
                    ${remote ? `<button type="button" class="syfe-fm__drivelink" data-fm-drive-download="${escapeHTML(r.path)}" title="下载/导出到本地并打开">${remoteLabel}</button>` : `<span class="syfe-fm__dash">—</span>`}
                    ${remote?.isGoogleNative ? `<span class="syfe-fm__drivenative">Google 原生文档 · 仅支持导出</span>` : ""}
                </div>
                <div class="syfe-fm__drivecell">
                    <span class="syfe-fm__drivebadge" style="color:${meta.color};border-color:${meta.color}55;background:${meta.color}12">${meta.icon} ${meta.label}</span>
                </div>
                <div class="syfe-fm__drivecell syfe-fm__drivesize">${formatManagerSize(r.size || 0)}</div>
                <div class="syfe-fm__drivecell syfe-fm__drivetime">${escapeHTML(time)}</div>
                <div class="syfe-fm__drivecell syfe-fm__driveacts">
                    ${remote ? `<button type="button" class="syfe-fm__drivebtn" data-fm-drive-download="${escapeHTML(r.path)}" title="下载/导出到本地" ${driveState.syncing ? "disabled" : ""}>⬇</button>` : ""}
                    ${r.localSize !== undefined ? `<button type="button" class="syfe-fm__drivebtn" data-fm-drive-open="${escapeHTML(r.localPath || r.path)}" title="打开本地文件">↗</button>` : ""}
                    ${r.localSize !== undefined && !isNative ? `<button type="button" class="syfe-fm__drivebtn" data-fm-drive-upload="${escapeHTML(r.path)}" title="上传/覆盖到 Google Drive" ${driveState.syncing ? "disabled" : ""}>⬆</button>` : ""}
                </div>
                ${r.localSize !== undefined && !isNative ? `<div class="syfe-fm__drivelocalcell">${localLabel}</div>` : `<div class="syfe-fm__drivelocalcell">${r.localSize !== undefined ? localLabel : "—"}</div>`}
            </div>`;
    }).join("");
    return `
        <div class="syfe-fm__drivetable">
            <div class="syfe-fm__drivethead">
                <button type="button" data-fm-drive-sort="name">Google Drive 文件${sortMark("name")}</button>
                <button type="button" data-fm-drive-sort="status">状态${sortMark("status")}</button>
                <button type="button" data-fm-drive-sort="size">大小${sortMark("size")}</button>
                <button type="button" data-fm-drive-sort="modified">修改时间${sortMark("modified")}</button>
                <span>操作</span>
            </div>
            <div class="syfe-fm__driverows">${body}</div>
        </div>`;
}

function driveBodyHTML(): string {
    if (!driveState.tasks.length) {
        return `<div class="syfe-fm__driveempty">还没有 Google Drive 同步任务。
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-fm-drive-manage>打开 Google Drive 同步设置</button>
        </div>`;
    }
    const counts: Record<DriveStatus, number> = {same: 0, only_drive: 0, only_local: 0, diff: 0, native: 0};
    for (const r of driveState.rows) counts[r.status]++;
    const segments = (Object.keys(DRIVE_STATUS_META) as DriveStatus[])
        .filter((st) => counts[st] > 0)
        .map((st) => ({label: DRIVE_STATUS_META[st].label, value: counts[st], color: DRIVE_STATUS_META[st].color}));
    const dash = driveState.rows.length ? `
        <div class="syfe-fm__drivedash">
            <div class="syfe-fm__drivechart">
                ${donutChartSVG(segments, {size: 118, thickness: 16, centerLabel: String(driveState.rows.length), centerSub: "个文件"})}
                ${donutLegendHTML(segments)}
            </div>
            <div class="syfe-fm__drivecards">
                ${(Object.keys(DRIVE_STATUS_META) as DriveStatus[]).map((st) => {
                    const meta = DRIVE_STATUS_META[st];
                    const active = driveState.filters.has(st);
                    return `<button type="button" class="syfe-fm__drivecard${active ? " is-active" : ""}" data-fm-drive-filter="${st}" style="--drive-color:${meta.color}">
                        <span class="syfe-fm__drivecardicon" style="color:${meta.color}">${meta.icon}</span>
                        <span class="syfe-fm__drivecardnum">${counts[st] || 0}</span>
                        <span class="syfe-fm__drivecardlabel">${meta.label}</span>
                    </button>`;
                }).join("")}
            </div>
        </div>` : "";
    const chips = (Object.keys(DRIVE_STATUS_META) as DriveStatus[]).map((st) => {
        const meta = DRIVE_STATUS_META[st];
        const active = driveState.filters.has(st);
        return `<button type="button" class="syfe-fm__drivechip${active ? " is-active" : ""}" data-fm-drive-filter="${st}" style="--drive-color:${meta.color}">${meta.icon} ${meta.label} ${counts[st] || 0}</button>`;
    }).join("");
    const controls = `
        <div class="syfe-fm__drivetoolbar">
            <input class="b3-text-field syfe-fm__drivesearch" id="syfe-fm-drive-search" placeholder="搜索路径…" value="${escapeHTML(driveState.search)}" />
            <div class="syfe-fm__drivechips">${chips}</div>
            <label class="syfe-fm__driveonly"><input type="checkbox" id="syfe-fm-drive-onlydiff"${driveState.onlyDiff ? " checked" : ""} /> 仅差异</label>
            <span class="fn__flex-1"></span>
            <span class="syfe-fm__drivecount" id="syfe-fm-drive-count">${visibleDriveRows().length}/${driveState.rows.length}</span>
        </div>`;
    const status = driveState.statusMsg ? `<div class="syfe-fm__drivestatus">${escapeHTML(driveState.statusMsg)}</div>` : "";
    const err = driveState.error ? `<div class="syfe-fm__driveerr">${escapeHTML(driveState.error)}</div>` : "";
    const report = driveState.report ? `<pre class="syfe-fm__drivereport">${escapeHTML(driveState.report)}</pre>` : "";
    return `${err}${dash}${controls}<div id="syfe-fm-drive-table">${driveTableHTML()}</div>${status}${report}`;
}

function paintDriveBody(): void {
    const body = state.root?.querySelector("#syfe-fm-drive-body") as HTMLElement | null;
    if (!body) return;
    body.innerHTML = driveBodyHTML();
    paintDriveHead();
}

function paintDriveTable(): void {
    const table = state.root?.querySelector("#syfe-fm-drive-table") as HTMLElement | null;
    if (!table) return;
    table.innerHTML = driveTableHTML();
    const count = state.root?.querySelector("#syfe-fm-drive-count") as HTMLElement | null;
    if (count) count.textContent = `${visibleDriveRows().length}/${driveState.rows.length}`;
}

async function loadDrive(ctx: ViewCtx, force: boolean): Promise<void> {
    if (driveState.loading) return;
    const task = driveCurrentTask();
    if (!task) {
        driveState.rows = [];
        driveState.loaded = true;
        driveState.loadedTaskId = "";
        driveState.error = "";
        paintDriveBody();
        return;
    }
    if (!force && driveState.loaded && driveState.loadedTaskId === task.id) {
        paintDriveBody();
        return;
    }
    driveState.loading = true;
    driveState.error = "";
    driveState.statusMsg = "正在读取 Google Drive 与工作空间文件…";
    paintDriveBody();
    try {
        const [remote, local] = await Promise.all([
            listGdriveBrowserTree(task),
            scanDriveLocal(task),
        ]);
        driveState.rows = buildDriveRows(remote, local);
        driveState.loaded = true;
        driveState.loadedTaskId = task.id;
    } catch (e) {
        driveState.error = `读取 Google Drive 失败：${(e as Error)?.message || e}`;
        driveState.loaded = true;
        driveState.loadedTaskId = task.id;
    } finally {
        driveState.loading = false;
        driveState.statusMsg = "";
        paintDriveBody();
    }
    void ctx;
}

async function syncDrivePanel(): Promise<void> {
    const ctx = state.ctx;
    const root = state.root;
    if (!ctx || !root || !root.isConnected) return;
    driveState.ctx = ctx;
    const tasks = parseGdriveSyncTasks((ctx.plugin as any)?.config?.gdriveSyncTasks);
    const prevId = driveState.taskId;
    driveState.tasks = tasks;
    if (!driveState.taskId || !tasks.some(t => t.id === driveState.taskId)) {
        driveState.taskId = tasks[0]?.id || "";
        driveState.loaded = false;
        driveState.loadedTaskId = "";
        driveState.rows = [];
        driveState.error = "";
        driveState.report = "";
        driveState.statusMsg = "";
    } else if (prevId !== driveState.taskId) {
        driveState.loaded = false;
    }
    paintDriveHead();
    const task = driveCurrentTask();
    if (!task) {
        driveState.rows = [];
        driveState.loaded = true;
        driveState.loading = false;
        paintDriveBody();
        return;
    }
    if (driveState.loaded && driveState.loadedTaskId === task.id) {
        paintDriveBody();
        return;
    }
    await loadDrive(ctx, true);
}

async function runDriveSync(ctx: ViewCtx): Promise<void> {
    if (driveState.syncing) return;
    const task = driveCurrentTask();
    if (!task) return;
    driveState.syncing = true;
    driveState.error = "";
    driveState.report = "";
    driveState.statusMsg = "同步中…";
    paintDriveBody();
    let ok = false;
    try {
        const report = await runGdriveSyncTask(ctx.plugin as any, task, false, (msg) => {
            driveState.statusMsg = String(msg || "");
            const el = state.root?.querySelector(".syfe-fm__drivestatus") as HTMLElement | null;
            if (el) el.textContent = driveState.statusMsg;
        });
        driveState.report = formatLanSyncReport(report);
        const fresh = parseGdriveSyncTasks((ctx.plugin as any)?.config?.gdriveSyncTasks);
        const hit = fresh.find((t) => t.id === task.id);
        if (hit) {
            hit.lastSyncTs = Date.now();
            await saveGdriveSyncTasks(ctx.plugin as any, fresh);
        }
        driveState.tasks = fresh;
        driveState.loaded = false;
        driveState.loadedTaskId = "";
        ok = true;
    } catch (e) {
        driveState.error = `同步失败：${(e as Error)?.message || e}`;
    } finally {
        driveState.syncing = false;
        driveState.statusMsg = "";
        paintDriveHead();
        if (ok) await loadDrive(ctx, true);
        else paintDriveBody();
    }
}

function openDriveLocal(ctx: ViewCtx, path: string): void {
    const task = driveCurrentTask();
    if (!task) return;
    try {
        const {root} = pickSyncFs(task);
        openEntry(ctx.plugin as any, {kind: "file", path: joinPath(root, path)});
    } catch (e) {
        showMessage(`打开本地文件失败：${(e as Error)?.message || e}`, 4000, "error");
    }
}

async function downloadDriveRow(ctx: ViewCtx, path: string): Promise<void> {
    const task = driveCurrentTask();
    const row = driveState.rows.find((r) => r.path === path);
    if (!task || !row?.remote || driveState.syncing) return;
    driveState.statusMsg = `正在下载 ${path}…`;
    paintDriveBody();
    try {
        const {bytes, ext} = await downloadGdriveBrowserEntry(task, row.remote);
        let rel = path;
        if (row.remote.isGoogleNative) {
            if (!ext) throw new Error("Google 文档没有可用的导出格式");
            if (!rel.toLowerCase().endsWith("." + ext.toLowerCase())) rel = `${rel}.${ext}`;
        }
        const {fs, root} = pickSyncFs(task);
        await fs.write(root, rel, bytesToBase64(bytes), Date.now());
        showMessage(`已下载到本地：${rel}`, 3000, "info");
        try {
            openEntry(ctx.plugin as any, {kind: "file", path: joinPath(root, rel)});
        } catch {
            // 让用户能在文件树里手动打开
        }
        driveState.loaded = false;
        driveState.statusMsg = "";
        await loadDrive(ctx, true);
    } catch (e) {
        driveState.error = `下载失败：${(e as Error)?.message || e}`;
        driveState.statusMsg = "";
        paintDriveBody();
    }
}

async function uploadDriveRow(ctx: ViewCtx, path: string): Promise<void> {
    const task = driveCurrentTask();
    const row = driveState.rows.find((r) => r.path === path);
    if (!task || !row || row.localSize === undefined || driveState.syncing) return;
    driveState.statusMsg = `正在上传 ${path}…`;
    paintDriveBody();
    try {
        const {fs, root} = pickSyncFs(task);
        const localRel = row.localPath || path;
        const buf = await fs.read(root, localRel);
        await uploadGdriveBrowserFile(task, path, buf.dataBase64, row.remote?.id);
        showMessage(`已上传到 Google Drive：${path}`, 3000, "info");
        driveState.loaded = false;
        driveState.statusMsg = "";
        await loadDrive(ctx, true);
    } catch (e) {
        driveState.error = `上传失败：${(e as Error)?.message || e}`;
        driveState.statusMsg = "";
        paintDriveBody();
    }
}

function normDriveRel(rel: string): string {
    return String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
}

/** 当前打开的文本文件 → 对应 Drive 同步任务的上传/更新（Momentum saveActiveToDrive）。 */
export async function uploadActiveFileToDrive(plugin: any): Promise<{taskName: string; rel: string; updated: boolean}> {
    const tasks = parseGdriveSyncTasks(plugin?.config?.gdriveSyncTasks);
    if (!tasks.length) throw new Error("还没有 Google Drive 同步任务");
    const active = findActiveEditorPath(plugin);
    if (!active || isVirtualPath(active)) throw new Error("当前没有打开的本地文本文件");
    const activeSlash = active.replace(/\\/g, "/");
    const activeCmp = activeSlash.toLowerCase();
    let matched: {task: GdriveSyncTask; root: string; rel: string} | null = null;
    for (const task of tasks) {
        let root = "";
        try {
            root = pickSyncFs(task).root;
        } catch {
            continue;
        }
        const rootSlash = root.replace(/\\/g, "/").replace(/\/+$/, "");
        if (!rootSlash) continue;
        const rootCmp = rootSlash.toLowerCase();
        if (!activeCmp.startsWith(rootCmp + "/")) continue;
        const rel = normDriveRel(activeSlash.slice(rootSlash.length + 1));
        if (!rel) continue;
        if (!matched || rootSlash.length > matched.root.length) matched = {task, root, rel};
    }
    if (!matched) throw new Error("当前文件不在任何 Google Drive 同步任务目录内");
    const {task, root, rel} = matched;
    const {fs} = pickSyncFs(task);
    const buf = await fs.read(root, rel);
    const tree = await listGdriveBrowserTree(task);
    const relCmp = normDriveRel(rel).toLowerCase();
    const existing = tree.find((e) => !e.isFolder && normDriveRel(e.path).toLowerCase() === relCmp);
    if (existing?.isGoogleNative) throw new Error("当前文件对应 Google 原生文档，无法直接覆盖上传");
    await uploadGdriveBrowserFile(task, rel, buf.dataBase64, existing?.id);
    return {taskName: task.name || task.id, rel, updated: !!existing};
}

export async function saveCurrentFileToGdrive(plugin: any): Promise<void> {
    try {
        const res = await uploadActiveFileToDrive(plugin);
        showMessage(`已${res.updated ? "更新" : "上传"}到 Google Drive：${res.rel}`, 3200, "info");
    } catch (e) {
        showMessage(`保存到 Google Drive 失败：${(e as Error)?.message || e}`, 4500, "error");
    }
}

/** 立即同步所有 Google Drive 任务（Momentum sync Google Drive now）。 */
export async function syncGoogleDriveNow(plugin: any): Promise<void> {
    const tasks = parseGdriveSyncTasks(plugin?.config?.gdriveSyncTasks);
    if (!tasks.length) {
        showMessage("还没有 Google Drive 同步任务", 3000, "info");
        return;
    }
    let okCount = 0;
    let failCount = 0;
    const parts: string[] = [];
    for (const task of tasks) {
        try {
            const report = await runGdriveSyncTask(plugin, task, false);
            const fresh = parseGdriveSyncTasks(plugin?.config?.gdriveSyncTasks);
            const hit = fresh.find((t) => t.id === task.id);
            if (hit) {
                hit.lastSyncTs = Date.now();
                await saveGdriveSyncTasks(plugin, fresh);
            }
            okCount++;
            parts.push(`${task.name || task.id}: ${formatLanSyncReport(report)}`);
        } catch (e) {
            failCount++;
            parts.push(`${task.name || task.id}: 失败 ${(e as Error)?.message || e}`);
        }
    }
    const summary = `Google Drive 同步完成（${okCount} 成功${failCount ? `，${failCount} 失败` : ""}）：${parts.join("；")}`;
    showMessage(summary, 6500, failCount ? "error" : "info");
}

async function handleDriveClick(ctx: ViewCtx, target: HTMLElement): Promise<boolean> {
    const manage = target.closest("[data-fm-drive-manage]") as HTMLElement | null;
    if (manage) {
        openGdriveSyncDialog(ctx.plugin);
        return true;
    }
    const refresh = target.closest("[data-fm-drive-refresh]") as HTMLElement | null;
    if (refresh) {
        driveState.loaded = false;
        await loadDrive(ctx, true);
        return true;
    }
    const sync = target.closest("[data-fm-drive-sync]") as HTMLElement | null;
    if (sync) {
        await runDriveSync(ctx);
        return true;
    }
    const saveActive = target.closest("[data-fm-drive-save-active]") as HTMLElement | null;
    if (saveActive) {
        if (driveState.syncing) return true;
        driveState.statusMsg = "正在上传当前文件…";
        driveState.error = "";
        paintDriveBody();
        try {
            const res = await uploadActiveFileToDrive(ctx.plugin);
            showMessage(`已${res.updated ? "更新" : "上传"}到 Google Drive：${res.rel}`, 3200, "info");
            driveState.loaded = false;
            driveState.statusMsg = "";
            await loadDrive(ctx, true);
        } catch (e) {
            driveState.error = `保存当前文件失败：${(e as Error)?.message || e}`;
            driveState.statusMsg = "";
            paintDriveBody();
        }
        return true;
    }
    const filter = target.closest("[data-fm-drive-filter]") as HTMLElement | null;
    if (filter?.dataset.fmDriveFilter) {
        const st = filter.dataset.fmDriveFilter as DriveStatus;
        if (driveState.filters.has(st)) driveState.filters.delete(st);
        else driveState.filters.add(st);
        paintDriveBody();
        return true;
    }
    const sort = target.closest("[data-fm-drive-sort]") as HTMLElement | null;
    if (sort?.dataset.fmDriveSort) {
        const field = sort.dataset.fmDriveSort as DriveState["sortField"];
        if (driveState.sortField === field) driveState.sortDir = driveState.sortDir > 0 ? -1 : 1;
        else {
            driveState.sortField = field;
            driveState.sortDir = 1;
        }
        paintDriveTable();
        return true;
    }
    const dl = target.closest("[data-fm-drive-download]") as HTMLElement | null;
    if (dl) {
        await downloadDriveRow(ctx, dl.dataset.fmDriveDownload || "");
        return true;
    }
    const up = target.closest("[data-fm-drive-upload]") as HTMLElement | null;
    if (up) {
        await uploadDriveRow(ctx, up.dataset.fmDriveUpload || "");
        return true;
    }
    const open = target.closest("[data-fm-drive-open]") as HTMLElement | null;
    if (open) {
        openDriveLocal(ctx, open.dataset.fmDriveOpen || "");
        return true;
    }
    return false;
}

async function handleDriveChange(ctx: ViewCtx, ev: Event): Promise<void> {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    if (target.id === "syfe-fm-drive-task") {
        driveState.taskId = (target as HTMLSelectElement).value || "";
        driveState.loaded = false;
        driveState.loadedTaskId = "";
        driveState.rows = [];
        driveState.error = "";
        driveState.report = "";
        driveState.statusMsg = "";
        paintDriveHead();
        await loadDrive(ctx, true);
        return;
    }
    if (target.id === "syfe-fm-drive-onlydiff") {
        driveState.onlyDiff = (target as HTMLInputElement).checked;
        paintDriveTable();
    }
}

async function handleClick(ctx: ViewCtx, ev: Event): Promise<void> {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    if (target.closest("#syfe-fm-drive")) {
        if (await handleDriveClick(ctx, target)) return;
    }
    const readableBtn = target.closest("[data-fm-readable-notes]") as HTMLButtonElement | null;
    if (readableBtn) {
        if (readableBtn.disabled) return;
        readableBtn.disabled = true;
        const oldLabel = readableBtn.textContent || "可读笔记";
        readableBtn.textContent = "导出中…";
        try {
            const res = await exportReadableNotesToSiYuan();
            showMessage(formatReadableNotesSummary(res), 4200, "info");
            if (res.firstHubId) openEntry(ctx.plugin as any, {kind: "doc", id: res.firstHubId});
        } catch (e) {
            showMessage(`导出可读笔记失败：${(e as Error)?.message || e}`, 4500, "error");
        } finally {
            readableBtn.disabled = false;
            readableBtn.textContent = oldLabel;
        }
        return;
    }
    const refresh = target.closest("[data-fm-refresh]") as HTMLElement | null;
    if (refresh) {
        if (state.scanning) return;
        state.snapshot = null;
        state.snapshotAt = 0;
        await loadSnapshot(ctx, true);
        return;
    }
    const pinBtn = target.closest("[data-fm-pin]") as HTMLElement | null;
    if (pinBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        const key = pinBtn.dataset.fmPin || "";
        if (key) await togglePin(ctx, key);
        return;
    }
    const folderEl = target.closest("[data-fm-folder]") as HTMLElement | null;
    if (folderEl) {
        const path = folderEl.dataset.fmFolder || "/data";
        await revealInFileTree(path);
        return;
    }
    const openEl = target.closest("[data-fm-open]") as HTMLElement | null;
    if (openEl) {
        if ((openEl as HTMLButtonElement).disabled) return;
        const kind = openEl.dataset.fmKind;
        if (kind === "doc") {
            const id = openEl.dataset.fmId || "";
            if (id) openEntry(ctx.plugin as any, {kind: "doc", id});
        } else {
            const path = openEl.dataset.fmPath || "";
            if (path) openEntry(ctx.plugin as any, {kind: "file", path});
        }
    }
}

/** 供测试/调试：清空内存缓存（不写盘）。 */
export function resetFilesViewCache(): void {
    state.snapshot = null;
    state.snapshotAt = 0;
    state.prefs = {pins: []};
    state.prefsLoaded = false;
    state.prefsLoading = false;
    state.scanning = false;
    state.error = "";
    driveState.tasks = [];
    driveState.taskId = "";
    driveState.loaded = false;
    driveState.loadedTaskId = "";
    driveState.loading = false;
    driveState.syncing = false;
    driveState.error = "";
    driveState.statusMsg = "";
    driveState.report = "";
    driveState.rows = [];
    driveState.search = "";
    driveState.filters = new Set<DriveStatus>();
    driveState.onlyDiff = false;
    driveState.sortField = "name";
    driveState.sortDir = 1;
    driveState.ctx = null;
}