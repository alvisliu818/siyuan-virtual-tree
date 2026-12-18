// 「文件」视图：Momentum worklife File Manager (quickAccess) 按功能并入规划器。
// 存储概览（占用环 + 类型环图 + 计数）、按文件夹占用树图、文件夹卡片（定位到文件树）、
// 近 12 个月修改活动、最近修改 / 已固定 / 最近打开三栏。
import {ViewCtx} from "../context";
import {escapeHTML} from "../ui-common";
import {openEntry} from "../../components/entry-menu";
import {revealInFileTree} from "../../components/file-tree";
import {getRecentEntries, type RecentEntry} from "../../recent-files";
import {fileIconHTML} from "../../utils/icons";
import {basename, dirname} from "../../utils/path";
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

async function handleClick(ctx: ViewCtx, ev: Event): Promise<void> {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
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
}