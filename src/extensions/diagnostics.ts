// 诊断与运行情况面板：从 Obsidian diagnostics 模块迁移并补全运行状态栏。
// - 汇总思源版本、插件版本、平台、工作空间、挂载根、双链索引规模、插件数据文件；
// - 采集 JS 堆内存、运行时长、本地版本历史、最近使用与错误/警告计数；
// - 底部状态栏常驻显示内存占用（可被状态栏整理隐藏），点击打开「运行情况」；
// - 收集运行期 console.error / 未捕获异常（环形缓冲，最多 50 条）；
// - 生成 Markdown 报告 / 纯文本运行摘要，可复制反馈问题；
// - 数据治理：模块数据文件清单、导出全部数据备份、导入恢复、单文件导出/导入/归档重置、生成体检报告。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {readDir} from "../api/file";
import {getRoots} from "../mount-tree";
import {getLinkIndex} from "../utils/wikilink";
import {getVersionStats} from "../version-control/file-versions";
import {getRecentEntries} from "../recent-files";
import {
    getUnifiedIndexStatus,
    rebuildUnifiedIndex,
    syncUnifiedIndex,
    indexCurrentEditorFile,
} from "../utils/index-manager";
import {
    readPluginDataInventory,
    buildDataGovernanceMarkdown,
    exportPluginDataBackup,
    importPluginDataBackup,
    exportPluginDataFile,
    importPluginDataFile,
    resetPluginDataFile,
    writeDiagnosticWorkspaceFile,
    dataStamp,
    validatePluginDataBackup,
    type PluginDataInventory,
} from "../utils/data-governance";

interface LogEntry {
    time: number;
    level: "error" | "warn";
    text: string;
}

const MAX_LOGS = 50;
const logs: LogEntry[] = [];
let installed = false;
let totalErrors = 0;
let totalWarns = 0;
const startedAt = Date.now();

let statusItem: HTMLButtonElement | null = null;
let statusLabel: HTMLSpanElement | null = null;
let statusDot: HTMLSpanElement | null = null;
let statusTimer: ReturnType<typeof setInterval> | null = null;
let statusPop: HTMLDivElement | null = null;
let statusPopHideTimer: number | undefined;
let statusPopRefs: {
    dot: HTMLSpanElement;
    heap: HTMLElement;
    heapCap: HTMLElement;
    heapFill: HTMLElement;
    uptime: HTMLElement;
    errors: HTMLElement;
    mounts: HTMLElement;
    versions: HTMLElement;
} | null = null;

function hideRuntimePop(): void {
    if (statusPopHideTimer !== undefined) {
        window.clearTimeout(statusPopHideTimer);
        statusPopHideTimer = undefined;
    }
    statusPop?.classList.remove("is-open");
}

function scheduleHideRuntimePop(): void {
    if (statusPopHideTimer !== undefined) window.clearTimeout(statusPopHideTimer);
    // 给鼠标从状态栏移到弹窗（或反向）留一点跨缝隙时间；没有其他自动关闭定时器，
    // 只要鼠标还停在状态栏条目或弹窗上就会一直显示。
    statusPopHideTimer = window.setTimeout(() => {
        statusPopHideTimer = undefined;
        statusPop?.classList.remove("is-open");
    }, 160);
}

function positionRuntimePop(): void {
    if (!statusItem || !statusPop || !statusPop.classList.contains("is-open")) return;
    const rect = statusItem.getBoundingClientRect();
    statusPop.style.left = "0px";
    statusPop.style.top = "0px";
    const pw = statusPop.offsetWidth;
    const ph = statusPop.offsetHeight;
    const gap = 10;
    const margin = 8;
    let left = rect.left + rect.width / 2 - pw / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - pw - margin));
    let top = rect.top - ph - gap;
    let below = false;
    if (top < margin) {
        top = Math.min(rect.bottom + gap, window.innerHeight - ph - margin);
        below = true;
    }
    statusPop.style.left = `${Math.round(left)}px`;
    statusPop.style.top = `${Math.round(top)}px`;
    const arrowX = Math.max(14, Math.min(pw - 14, rect.left + rect.width / 2 - left));
    statusPop.style.setProperty("--syfe-pop-arrow-x", `${Math.round(arrowX)}px`);
    statusPop.classList.toggle("is-below", below);
}

function showRuntimePop(): void {
    if (!statusItem || !statusPop) return;
    if (statusPopHideTimer !== undefined) {
        window.clearTimeout(statusPopHideTimer);
        statusPopHideTimer = undefined;
    }
    updateRuntimeStatus();
    statusPop.classList.add("is-open");
    positionRuntimePop();
}

function createRuntimePop(): HTMLDivElement {
    const pop = document.createElement("div");
    pop.className = "syfe-runtime-pop";
    pop.setAttribute("role", "tooltip");
    const makeRow = (label: string, valueClass: string): {row: HTMLDivElement; value: HTMLElement} => {
        const row = document.createElement("div");
        row.className = "syfe-runtime-pop__row";
        const name = document.createElement("span");
        name.className = "syfe-runtime-pop__name";
        name.textContent = label;
        const value = document.createElement("span");
        value.className = `syfe-runtime-pop__value ${valueClass}`;
        row.append(name, value);
        return {row, value};
    };

    const head = document.createElement("div");
    head.className = "syfe-runtime-pop__head";
    const dot = document.createElement("span");
    dot.className = "syfe-runtime-pop__dot";
    const title = document.createElement("span");
    title.className = "syfe-runtime-pop__title";
    title.textContent = "运行情况";
    const hint = document.createElement("span");
    hint.className = "syfe-runtime-pop__hint";
    hint.textContent = "点击查看详情";
    head.append(dot, title, hint);

    const body = document.createElement("div");
    body.className = "syfe-runtime-pop__body";

    const mem = document.createElement("div");
    mem.className = "syfe-runtime-pop__mem";
    const memHead = document.createElement("div");
    memHead.className = "syfe-runtime-pop__memhead";
    const memName = document.createElement("span");
    memName.className = "syfe-runtime-pop__name";
    memName.textContent = "JS 堆内存";
    const heap = document.createElement("span");
    heap.className = "syfe-runtime-pop__value syfe-runtime-pop__heap";
    memHead.append(memName, heap);
    const bar = document.createElement("div");
    bar.className = "syfe-runtime-pop__membar";
    const fill = document.createElement("i");
    fill.className = "syfe-runtime-pop__memfill";
    bar.appendChild(fill);
    const cap = document.createElement("div");
    cap.className = "syfe-runtime-pop__memcap";
    mem.append(memHead, bar, cap);

    const uptime = makeRow("已运行", "syfe-runtime-pop__uptime");
    const errors = makeRow("错误 / 警告", "syfe-runtime-pop__errors");
    const mounts = makeRow("挂载树", "syfe-runtime-pop__mounts");
    const versions = makeRow("本地版本", "syfe-runtime-pop__versions");
    body.append(mem, uptime.row, errors.row, mounts.row, versions.row);
    pop.append(head, body);

    pop.addEventListener("mouseenter", () => {
        if (statusPopHideTimer !== undefined) {
            window.clearTimeout(statusPopHideTimer);
            statusPopHideTimer = undefined;
        }
    });
    pop.addEventListener("mouseleave", (ev) => {
        const to = ev.relatedTarget as Node | null;
        if (to && statusItem && (to === statusItem || statusItem.contains(to))) return;
        scheduleHideRuntimePop();
    });

    statusPopRefs = {
        dot,
        heap,
        heapCap: cap,
        heapFill: fill,
        uptime: uptime.value,
        errors: errors.value,
        mounts: mounts.value,
        versions: versions.value,
    };
    return pop;
}

function stringifyArg(arg: any): string {
    if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
    if (typeof arg === "string") return arg;
    try {
        return JSON.stringify(arg);
    } catch {
        return String(arg);
    }
}

/** 安装 console.error / warn 与未捕获异常的环形缓冲；重复调用安全。 */
export function initDiagnostics(): void {
    if (installed) return;
    installed = true;
    const origError = console.error.bind(console);
    const origWarn = console.warn.bind(console);
    console.error = (...args: any[]) => {
        push("error", args.map(stringifyArg).join(" "));
        origError(...args);
    };
    console.warn = (...args: any[]) => {
        push("warn", args.map(stringifyArg).join(" "));
        origWarn(...args);
    };
    window.addEventListener("error", (e) => {
        push("error", `${e.message} @ ${e.filename || "?"}:${e.lineno || 0}`);
    });
    window.addEventListener("unhandledrejection", (e: any) => {
        push("error", `unhandledrejection: ${stringifyArg(e?.reason)}`);
    });
}

function push(level: "error" | "warn", text: string): void {
    if (!text) return;
    if (level === "error") totalErrors++;
    else totalWarns++;
    logs.push({time: Date.now(), level, text: text.slice(0, 600)});
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
}

function countTree(items: any[]): number {
    let n = 0;
    for (const it of items) {
        n++;
        if (Array.isArray(it.children)) n += countTree(it.children);
    }
    return n;
}

function fmtTime(ts: number): string {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatRuntimeBytes(n: number | null | undefined): string {
    if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return "—";
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatRuntimeDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return "—";
    const totalSec = Math.floor(ms / 1000);
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
    if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
    return `${seconds}s`;
}

export interface RuntimeMemorySnapshot {
    usedBytes: number | null;
    totalBytes: number | null;
    limitBytes: number | null;
}

function readMemory(): RuntimeMemorySnapshot {
    const mem = (performance as any).memory;
    if (!mem) return {usedBytes: null, totalBytes: null, limitBytes: null};
    const toNum = (v: any): number | null => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? n : null;
    };
    return {
        usedBytes: toNum(mem.usedJSHeapSize),
        totalBytes: toNum(mem.totalJSHeapSize),
        limitBytes: toNum(mem.jsHeapSizeLimit),
    };
}

export interface RuntimeSnapshot {
    at: number;
    uptimeMs: number;
    memory: RuntimeMemorySnapshot;
    errorCount: number;
    warnCount: number;
    rootCount: number;
    itemCount: number;
    indexNames: number | null;
    indexStems: number | null;
    versionFiles: number;
    versionCount: number;
    recentCount: number;
    dataBytes: number | null;
}

/** 轻量快照：只读内存 / 计数，供状态栏高频轮询。 */
export function readLightRuntimeSnapshot(): RuntimeSnapshot {
    const roots = getRoots();
    const vs = getVersionStats();
    let recentCount = 0;
    try {
        recentCount = getRecentEntries().length;
    } catch {
        // ignore
    }
    return {
        at: Date.now(),
        uptimeMs: Date.now() - startedAt,
        memory: readMemory(),
        errorCount: totalErrors,
        warnCount: totalWarns,
        rootCount: roots.length,
        itemCount: countTree(roots as any[]),
        indexNames: null,
        indexStems: null,
        versionFiles: vs.files,
        versionCount: vs.versions,
        recentCount,
        dataBytes: null,
    };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), ms);
        promise.then(
            v => { clearTimeout(timer); resolve(v); },
            e => { clearTimeout(timer); reject(e); },
        );
    });
}

/** 完整快照：补充双链索引与插件数据目录大小。 */
export async function collectRuntimeSnapshot(plugin: Plugin): Promise<RuntimeSnapshot> {
    const snap = readLightRuntimeSnapshot();
    try {
        // 遇到扫描很慢/离线挂载时不能卡住运行情况面板
        const index = await withTimeout(getLinkIndex(), 1200);
        snap.indexNames = index.byName.size;
        snap.indexStems = index.byStem.size;
    } catch {
        // 索引不可用或仍在构建时保留 —
    }
    const cfg: any = (window as any).siyuan?.config || {};
    const sys: any = cfg.system || {};
    if (sys.workspaceDir) {
        const petalDir = `${String(sys.workspaceDir).replace(/\\/g, "/")}/data/storage/petal/siyuan-virtual-tree`;
        try {
            const entries = await withTimeout(readDir(petalDir), 1200);
            snap.dataBytes = entries.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
        } catch {
            snap.dataBytes = null;
        }
    }
    return snap;
}

/** 生成给命令面板 / 面板按钮共用的纯文本运行摘要。 */
export function buildRuntimeSummary(plugin: Plugin, snap: RuntimeSnapshot): string {
    let pluginVersion = (plugin as any)?.version || "未知";
    const mem = snap.memory;
    const pct = mem.usedBytes && mem.limitBytes
        ? `${((mem.usedBytes / mem.limitBytes) * 100).toFixed(1)}%`
        : "—";
    return [
        `思源虚拟文档树 v${pluginVersion}`,
        `生成时间：${fmtTime(snap.at)}`,
        `已运行：${formatRuntimeDuration(snap.uptimeMs)}`,
        `内存：JS 堆 ${formatRuntimeBytes(mem.usedBytes)} / ${formatRuntimeBytes(mem.totalBytes)}（上限 ${formatRuntimeBytes(mem.limitBytes)}，占上限 ${pct}）`,
        `错误 / 警告：${snap.errorCount} / ${snap.warnCount}（当前保留 ${logs.length} 条日志）`,
        `挂载树：${snap.rootCount} 项挂载 / ${snap.itemCount} 个全部条目`,
        `双链索引：${snap.indexNames === null ? "—" : `${snap.indexNames} 个名称 / ${snap.indexStems ?? 0} 个去扩展名`}`,
        `本地版本历史：${snap.versionFiles} 个文件 / ${snap.versionCount} 条记录`,
        `最近使用：${snap.recentCount} 条`,
        `插件数据：${formatRuntimeBytes(snap.dataBytes)}`,
    ].join("\n");
}

function copyTextWithFallback(text: string): Promise<boolean> {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        return navigator.clipboard.writeText(text).then(() => true, () => false);
    }
    try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return Promise.resolve(ok);
    } catch {
        return Promise.resolve(false);
    }
}

export async function copyRuntimeSummary(plugin: Plugin): Promise<void> {
    try {
        const snap = await collectRuntimeSnapshot(plugin);
        const ok = await copyTextWithFallback(buildRuntimeSummary(plugin, snap));
        showMessage(ok ? "运行摘要已复制" : "复制失败", ok ? 2000 : 3000, ok ? "info" : "error");
    } catch (e) {
        showMessage(`复制运行摘要失败：${(e as Error)?.message || e}`, 4000, "error");
    }
}

export async function collectDiagnostics(plugin: Plugin): Promise<string> {
    const lines: string[] = [];
    const cfg: any = (window as any).siyuan?.config || {};
    const sys: any = cfg.system || {};
    lines.push("# 插件诊断报告");
    lines.push("");
    lines.push(`生成时间：${fmtTime(Date.now())}`);
    lines.push("");
    lines.push("## 环境");
    lines.push(`- 思源版本：${sys.kernelVersion || sys.version || "未知"}`);
    let pluginVersion = (plugin as any).version || "未知";
    try {
        const resp = await fetch(`/plugins/${encodeURIComponent((plugin as any).name || "siyuan-virtual-tree")}/plugin.json`);
        if (resp.ok) pluginVersion = String((await resp.json())?.version || pluginVersion);
    } catch {
        // 版本读取失败不影响其余诊断
    }
    lines.push(`- 插件版本：${pluginVersion}`);
    lines.push(`- 平台：${(window as any).siyuan?.mobile ? "移动端" : "桌面端"}`);
    lines.push(`- 工作空间：${sys.workspaceDir || "未知"}`);
    lines.push(`- 主题：${cfg.appearance?.mode === 1 ? "深色" : "浅色"} / ${cfg.appearance?.themeLight || "-"}`);
    lines.push("");

    const roots = getRoots();
    const mem = readMemory();
    const vs = getVersionStats();
    let recentCount = 0;
    try {
        recentCount = getRecentEntries().length;
    } catch {
        // ignore
    }
    lines.push("## 运行情况");
    lines.push(`- 已运行：${formatRuntimeDuration(Date.now() - startedAt)}`);
    lines.push(`- JS 堆：${formatRuntimeBytes(mem.usedBytes)} / ${formatRuntimeBytes(mem.totalBytes)}（上限 ${formatRuntimeBytes(mem.limitBytes)}）`);
    lines.push(`- 捕获错误 / 警告：${totalErrors} / ${totalWarns}（当前保留 ${logs.length} 条）`);
    lines.push(`- 本地版本历史：${vs.files} 个文件 / ${vs.versions} 条记录`);
    lines.push(`- 最近使用：${recentCount} 条`);
    lines.push("");

    lines.push("## 挂载树");
    lines.push(`- 顶层挂载：${roots.length} 项，全部条目：${countTree(roots)} 项`);
    for (const r of roots.slice(0, 20)) {
        lines.push(`  - [${r.kind}] ${r.name} ${r.path ? `(${r.path})` : ""}`);
    }
    if (roots.length > 20) lines.push(`  - …另有 ${roots.length - 20} 项`);
    lines.push("");

    try {
        const index = await withTimeout(getLinkIndex(), 1400);
        lines.push("## 双链索引");
        lines.push(`- 文件名条目：${index.byName.size}`);
        lines.push(`- 去扩展名条目：${index.byStem.size}`);
        lines.push(`- 是否因配额截断：${index.truncated ? "是" : "否"}`);
        lines.push(`- 构建时间：${index.builtAt ? fmtTime(index.builtAt) : "未知"}`);
        lines.push("");
    } catch (e) {
        lines.push(`## 双链索引\n- 暂不可用或仍在构建：${(e as Error)?.message || e}\n`);
    }

    const petalDir = sys.workspaceDir ? `${String(sys.workspaceDir).replace(/\\/g, "/")}/data/storage/petal/siyuan-virtual-tree` : "";
    if (petalDir) {
        lines.push("## 插件数据文件");
        try {
            const entries = await withTimeout(readDir(petalDir), 1400);
            if (!entries.length) lines.push("- （空）");
            for (const f of entries.slice(0, 40)) {
                lines.push(`- ${f.name}${f.isDir ? "/" : ` (${f.size} B)`}`);
            }
            if (entries.length > 40) lines.push(`- …另有 ${entries.length - 40} 项`);
        } catch (e) {
            lines.push(`- 读取超时或失败：${(e as Error)?.message || e}`);
        }
        lines.push("");
    }

    try {
        const inv = await readPluginDataInventory(plugin);
        lines.push(buildDataGovernanceMarkdown(inv));
    } catch (e) {
        lines.push(`## 数据治理\n- 暂不可用：${(e as Error)?.message || e}\n`);
    }

    lines.push("## 最近的错误 / 警告");
    if (!logs.length) {
        lines.push("- 本次运行没有捕获到错误或警告");
    } else {
        for (const log of logs.slice(-30)) {
            lines.push(`- [${log.level}] ${fmtTime(log.time)} ${log.text}`);
        }
    }
    return lines.join("\n");
}

/** 导出全部模块数据到 `<workspace>/data/Diagnostics/模块数据-<时间>.json`。 */
export function exportAllModuleData(plugin: Plugin): {path: string; included: number; skipped: number; bytes: number} {
    const res = exportPluginDataBackup(plugin);
    return {
        path: res.path,
        included: res.backup.stats.included,
        skipped: res.backup.stats.skipped,
        bytes: res.backup.stats.includedBytes,
    };
}

/** 生成插件体检 Markdown 并写入 `<workspace>/data/Diagnostics/插件体检-<时间>.md`。 */
export async function generateModuleHealthReport(plugin: Plugin): Promise<string> {
    const report = await collectDiagnostics(plugin);
    const text = report.replace(/^# 插件诊断报告/m, "# 插件体检报告");
    return writeDiagnosticWorkspaceFile(plugin, `插件体检-${dataStamp()}.md`, text);
}

export {validatePluginDataBackup, importPluginDataBackup, exportPluginDataFile, importPluginDataFile, resetPluginDataFile};

function escapeHtml(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escapeAttr(s: unknown): string {
    return escapeHtml(s).replace(/'/g, "&#39;");
}

function renderRuntimeCards(host: HTMLElement, snap: RuntimeSnapshot): void {
    const mem = snap.memory;
    const pct = mem.usedBytes && mem.limitBytes ? mem.usedBytes / mem.limitBytes : 0;
    const memLevel = pct >= 0.85 ? "bad" : pct >= 0.65 ? "warn" : "ok";
    const cards: Array<{label: string; value: string; meta: string; level?: "ok" | "warn" | "bad"}> = [
        {
            label: "运行时长",
            value: formatRuntimeDuration(snap.uptimeMs),
            meta: `采样于 ${fmtTime(snap.at)}`,
        },
        {
            label: "JS 堆内存",
            value: formatRuntimeBytes(mem.usedBytes),
            meta: `已用 / 总量 ${formatRuntimeBytes(mem.totalBytes)} · 上限 ${formatRuntimeBytes(mem.limitBytes)}`,
            level: memLevel,
        },
        {
            label: "错误 / 警告",
            value: `${snap.errorCount} / ${snap.warnCount}`,
            meta: `当前保留 ${logs.length} 条环形日志`,
            level: snap.errorCount > 0 ? "warn" : "ok",
        },
        {
            label: "挂载树",
            value: `${snap.rootCount} 项`,
            meta: `全部条目 ${snap.itemCount} 项`,
        },
        {
            label: "双链索引",
            value: snap.indexNames === null ? "—" : `${snap.indexNames} 个名称`,
            meta: `去扩展名 ${snap.indexStems ?? "—"} 个`,
        },
        {
            label: "本地版本历史",
            value: `${snap.versionFiles} 个文件`,
            meta: `${snap.versionCount} 条历史记录`,
        },
        {
            label: "最近使用",
            value: `${snap.recentCount} 条`,
            meta: "文件与思源文档",
        },
        {
            label: "插件数据",
            value: formatRuntimeBytes(snap.dataBytes),
            meta: "storage/petal 文件总大小",
        },
    ];
    host.innerHTML = cards.map(c => `
        <div class="syfe-diag__rtcard is-${c.level || "ok"}">
            <div class="syfe-diag__rtlabel">${c.label}</div>
            <div class="syfe-diag__rtvalue">${c.value}</div>
            <div class="syfe-diag__rtmeta">${c.meta}</div>
        </div>`).join("");
}

export function openDiagnosticsDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "运行情况 · 插件诊断",
        content: `<div class="b3-dialog__content syfe-diag">
            <div class="syfe-diag__hint">汇总运行时长、内存、错误/警告、挂载树、双链索引、本地版本与最近使用；下方可管理统一搜索索引（状态、增量补索引、重建、索引当前文件）并治理插件数据（导出全部备份、导入恢复、单文件导出/重置、生成体检报告）。可复制运行摘要或完整 Markdown 报告反馈问题。</div>
            <div class="syfe-diag__rtgrid" id="syfe-diag-rtgrid"></div>
            <div class="syfe-diag__section-title">统一搜索索引管理</div>
            <div class="syfe-diag__rtgrid" id="syfe-diag-idxgrid"></div>
            <div class="syfe-diag__actions">
                <button class="b3-button b3-button--outline" id="syfe-idx-refresh">刷新索引状态</button>
                <button class="b3-button b3-button--outline" id="syfe-idx-sync">增量补索引</button>
                <button class="b3-button b3-button--outline" id="syfe-idx-rebuild">重建索引</button>
                <button class="b3-button b3-button--outline" id="syfe-idx-current">索引当前文件</button>
                <span class="syfe-diag__status" id="syfe-diag-idxstatus"></span>
            </div>
            <div class="syfe-diag__section-title">插件数据治理</div>
            <div class="syfe-diag__rtgrid" id="syfe-diag-datacards"></div>
            <div class="syfe-diag__actions">
                <button class="b3-button b3-button--outline" id="syfe-diag-export-all">导出全部数据</button>
                <button class="b3-button b3-button--outline" id="syfe-diag-import">导入恢复</button>
                <button class="b3-button b3-button--outline" id="syfe-diag-health">生成体检报告</button>
                <input type="file" id="syfe-diag-import-file" accept=".json,application/json" hidden>
                <span class="syfe-diag__status" id="syfe-diag-datastatus"></span>
            </div>
            <div class="syfe-diag__datalist" id="syfe-diag-datafiles"></div>
            <div class="syfe-diag__actions">
                <button class="b3-button b3-button--outline" id="syfe-diag-refresh">刷新状态</button>
                <button class="b3-button b3-button--text" id="syfe-diag-summary">复制运行摘要</button>
                <button class="b3-button b3-button--text" id="syfe-diag-copy">复制报告</button>
                <button class="b3-button b3-button--outline" id="syfe-diag-rebuild">重新收集报告</button>
                <span class="syfe-diag__status" id="syfe-diag-status"></span>
            </div>
            <textarea class="b3-text-field syfe-diag__text" id="syfe-diag-text" spellcheck="false" readonly></textarea>
        </div>`,
        width: "900px",
        height: "760px",
    });
    const gridEl = dialog.element.querySelector("#syfe-diag-rtgrid") as HTMLElement;
    const idxGridEl = dialog.element.querySelector("#syfe-diag-idxgrid") as HTMLElement;
    const idxStatusEl = dialog.element.querySelector("#syfe-diag-idxstatus") as HTMLElement;
    const dataCardsEl = dialog.element.querySelector("#syfe-diag-datacards") as HTMLElement;
    const dataFilesEl = dialog.element.querySelector("#syfe-diag-datafiles") as HTMLElement;
    const dataStatusEl = dialog.element.querySelector("#syfe-diag-datastatus") as HTMLElement;
    const importInput = dialog.element.querySelector("#syfe-diag-import-file") as HTMLInputElement;
    const textEl = dialog.element.querySelector("#syfe-diag-text") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-diag-status") as HTMLElement;
    let idxPollTimer: number | undefined;
    let pendingImportFile: string | null = null;
    let dataInventory: PluginDataInventory | null = null;
    const dialogAlive = (): boolean => {
        try { return !!dialog.element && dialog.element.isConnected; } catch { return false; }
    };
    const renderIndexStatus = (st: any) => {
        if (!st) {
            idxGridEl.innerHTML = `<div class="syfe-diag__rtcard is-warn"><div class="syfe-diag__rtlabel">统一搜索索引</div><div class="syfe-diag__rtvalue">—</div><div class="syfe-diag__rtmeta">暂无状态</div></div>`;
            return;
        }
        const ok = st.ok !== false && st.supported !== false;
        const cards: Array<{label: string; value: string; meta: string; level?: "ok" | "warn" | "bad"}> = [
            {
                label: "SQLite FTS5",
                value: st.supported === false ? "不可用" : (st.building ? "构建中" : "可用"),
                meta: st.supported === false ? "当前环境无 node:sqlite" : (st.building ? `阶段：${st.phase || "处理中"}` : `阶段：${st.phase || "idle"}`),
                level: st.supported === false || st.error ? "bad" : (st.building ? "warn" : "ok"),
            },
            {
                label: "构建进度",
                value: `${Number(st.indexed) || 0} / ${Number(st.total) || 0}`,
                meta: st.truncated ? "已达扫描上限，结果已截断" : "已处理 / 本次扫描文件",
                level: st.truncated ? "warn" : "ok",
            },
            {
                label: "已索引文件",
                value: `${Number(st.filesCount) || 0} 个`,
                meta: "files 表元数据条目",
            },
            {
                label: "已提取正文",
                value: `${Number(st.docsCount) || 0} 个`,
                meta: `可读文件 ${Number(st.readableCount) || 0} 个`,
            },
            {
                label: "文件标签",
                value: `${Number(st.tagsCount) || 0} 个`,
                meta: "来自 frontmatter tags 与 #标签",
            },
            {
                label: "最近同步",
                value: st.lastSync ? fmtTime(Number(st.lastSync)) : "尚未同步",
                meta: st.error ? `错误：${st.error}` : `${Array.isArray(st.roots) ? st.roots.length : 0} 个扫描根`,
                level: st.error ? "bad" : "ok",
            },
        ];
        idxGridEl.innerHTML = cards.map(c => `
            <div class="syfe-diag__rtcard is-${c.level || "ok"}">
                <div class="syfe-diag__rtlabel">${escapeHtml(c.label)}</div>
                <div class="syfe-diag__rtvalue">${escapeHtml(c.value)}</div>
                <div class="syfe-diag__rtmeta">${escapeHtml(c.meta)}</div>
            </div>`).join("")
            + (st.dbPath ? `<div class="syfe-diag__idxpath" title="${escapeAttr(st.dbPath)}">数据库：${escapeHtml(String(st.dbPath))}</div>` : "");
        if (!ok) idxStatusEl.textContent = `索引不可用：${st.error || "当前运行环境不支持 node:sqlite"}`;
        else if (st.building) idxStatusEl.textContent = `后台索引中：${st.phase || "处理中"} ${Number(st.indexed) || 0}/${Number(st.total) || 0}`;
        else idxStatusEl.textContent = st.lastSync ? `索引就绪 · 最近同步 ${fmtTime(Number(st.lastSync))}` : "索引就绪";
    };
    const refreshIndexStatus = async (): Promise<void> => {
        if (!dialogAlive()) return;
        idxStatusEl.textContent = "读取索引状态…";
        try {
            const st = await getUnifiedIndexStatus(plugin);
            if (!dialogAlive()) return;
            renderIndexStatus(st);
            if (st?.building) {
                if (idxPollTimer) window.clearTimeout(idxPollTimer);
                idxPollTimer = window.setTimeout(() => { void refreshIndexStatus(); }, 1200);
            }
        } catch (e) {
            if (!dialogAlive()) return;
            idxGridEl.innerHTML = `<div class="syfe-diag__rtcard is-warn"><div class="syfe-diag__rtlabel">统一搜索索引</div><div class="syfe-diag__rtvalue">状态不可用</div><div class="syfe-diag__rtmeta">${escapeHtml((e as Error)?.message || String(e))}</div></div>`;
            idxStatusEl.textContent = `读取索引状态失败：${(e as Error)?.message || e}`;
        }
    };
    const dataKindLabels: Record<string, string> = {data: "模块数据", cache: "缓存", log: "日志", backup: "备份残留", other: "其他"};
    const renderDataGovernance = (inv: PluginDataInventory): void => {
        const skippedCount = inv.files.length - inv.exportableCount;
        const cards: Array<{label: string; value: string; meta: string; level?: "ok" | "warn" | "bad"}> = [
            {
                label: "顶层数据文件",
                value: `${inv.files.length} 个`,
                meta: `合计 ${formatRuntimeBytes(inv.totalBytes)} · 子目录 ${inv.directories.length} 个`,
            },
            {
                label: "模块数据",
                value: `${inv.dataCount} 个`,
                meta: `合计 ${formatRuntimeBytes(inv.dataBytes)}`,
            },
            {
                label: "可打包备份",
                value: `${inv.exportableCount} 个`,
                meta: `预计 ${formatRuntimeBytes(inv.exportableBytes)} · 跳过 ${skippedCount} 个`,
                level: inv.exportableCount ? "ok" : "warn",
            },
            {
                label: "缓存 / 日志 / 备份残留 / 超大",
                value: `${inv.cacheCount} / ${inv.logCount} / ${inv.backupCount} / ${inv.oversizedCount}`,
                meta: inv.backupCount > 0 ? "备份残留可在下方归档清理" : "无备份残留",
                level: inv.backupCount > 0 ? "warn" : "ok",
            },
        ];
        dataCardsEl.innerHTML = cards.map(c => `
            <div class="syfe-diag__rtcard is-${c.level || "ok"}">
                <div class="syfe-diag__rtlabel">${escapeHtml(c.label)}</div>
                <div class="syfe-diag__rtvalue">${escapeHtml(c.value)}</div>
                <div class="syfe-diag__rtmeta">${escapeHtml(c.meta)}</div>
            </div>`).join("");
        const rows = inv.files.slice(0, 100);
        dataFilesEl.innerHTML = rows.length ? rows.map(f => {
            const meta = `${formatRuntimeBytes(f.size)} · ${dataKindLabels[f.kind] || f.kind}${f.keys !== null ? ` · ${f.keys} 键` : ""}${f.exportable ? "" : ` · ${f.reason || "跳过导出"}`}`;
            return `<div class="syfe-diag__datarow" data-name="${escapeAttr(f.name)}">
                <span class="syfe-diag__dataname" title="${escapeAttr(f.name)}">${escapeHtml(f.name)}</span>
                <span class="syfe-diag__datameta">${escapeHtml(meta)}</span>
                <span class="syfe-diag__dataops">
                    <button class="b3-button b3-button--text" data-op="export">导出</button>
                    <button class="b3-button b3-button--text" data-op="import">导入</button>
                    <button class="b3-button b3-button--text" data-op="reset">重置</button>
                </span>
            </div>`;
        }).join("") + (inv.files.length > 100 ? `<div class="syfe-diag__datamore">…另有 ${inv.files.length - 100} 个数据文件，完整清单见诊断报告</div>` : "")
            : `<div class="syfe-diag__datamore">插件数据目录为空或尚不可用</div>`;
    };
    const refreshData = async (): Promise<void> => {
        if (!dialogAlive()) return;
        try {
            dataInventory = await readPluginDataInventory(plugin);
            if (!dialogAlive()) return;
            renderDataGovernance(dataInventory);
            dataStatusEl.textContent = `已扫描 ${dataInventory.files.length} 个文件`;
        } catch (e) {
            if (!dialogAlive()) return;
            dataCardsEl.innerHTML = `<div class="syfe-diag__rtcard is-warn"><div class="syfe-diag__rtlabel">插件数据治理</div><div class="syfe-diag__rtvalue">不可用</div><div class="syfe-diag__rtmeta">${escapeHtml((e as Error)?.message || String(e))}</div></div>`;
            dataFilesEl.innerHTML = "";
            dataStatusEl.textContent = `扫描数据目录失败：${(e as Error)?.message || e}`;
        }
    };
    const collect = async (includeReport = true) => {
        statusEl.textContent = "收集中…";
        try {
            const snap = await collectRuntimeSnapshot(plugin);
            renderRuntimeCards(gridEl, snap);
            if (includeReport) {
                textEl.value = await collectDiagnostics(plugin);
            }
            statusEl.textContent = `已更新：${fmtTime(snap.at)} · 报告 ${textEl.value.length} 字符`;
        } catch (e) {
            statusEl.textContent = `收集失败：${(e as Error)?.message || e}`;
        }
    };
    (dialog.element.querySelector("#syfe-diag-refresh") as HTMLButtonElement).addEventListener("click", () => void collect(false));
    (dialog.element.querySelector("#syfe-diag-rebuild") as HTMLButtonElement).addEventListener("click", () => void collect(true));
    (dialog.element.querySelector("#syfe-diag-summary") as HTMLButtonElement).addEventListener("click", () => void copyRuntimeSummary(plugin));
    (dialog.element.querySelector("#syfe-diag-copy") as HTMLButtonElement).addEventListener("click", () => {
        if (!textEl.value) {
            showMessage("还没有报告内容", 3000, "error");
            return;
        }
        void copyTextWithFallback(textEl.value).then(ok => {
            showMessage(ok ? "诊断报告已复制" : "复制失败", ok ? 2000 : 3000, ok ? "info" : "error");
        });
    });
    (dialog.element.querySelector("#syfe-idx-refresh") as HTMLButtonElement).addEventListener("click", () => void refreshIndexStatus());
    (dialog.element.querySelector("#syfe-idx-sync") as HTMLButtonElement).addEventListener("click", async () => {
        idxStatusEl.textContent = "正在启动增量补索引…";
        try {
            const res = await syncUnifiedIndex(plugin);
            if (!res?.ok) throw new Error(res?.error || "后台服务不支持 SQLite 索引");
            await refreshIndexStatus();
        } catch (e) {
            idxStatusEl.textContent = `增量补索引失败：${(e as Error)?.message || e}`;
        }
    });
    (dialog.element.querySelector("#syfe-idx-rebuild") as HTMLButtonElement).addEventListener("click", async () => {
        idxStatusEl.textContent = "正在重建索引…";
        try {
            const res = await rebuildUnifiedIndex(plugin);
            if (!res?.ok) throw new Error(res?.error || "后台服务不支持 SQLite 索引");
            await refreshIndexStatus();
        } catch (e) {
            idxStatusEl.textContent = `重建索引失败：${(e as Error)?.message || e}`;
        }
    });
    (dialog.element.querySelector("#syfe-idx-current") as HTMLButtonElement).addEventListener("click", async () => {
        idxStatusEl.textContent = "正在索引当前文件…";
        try {
            const res = await indexCurrentEditorFile(plugin);
            if (!res?.ok) throw new Error(res?.error || "补索引失败");
            const n = Number(res.filesIndexed ?? res.indexed ?? 0) || 0;
            showMessage(n > 0 ? `当前文件已加入索引（${n} 个）` : "当前文件索引已是最新", 2500, "info");
            await refreshIndexStatus();
        } catch (e) {
            idxStatusEl.textContent = `索引当前文件失败：${(e as Error)?.message || e}`;
            showMessage(`索引当前文件失败：${(e as Error)?.message || e}`, 3200, "error");
        }
    });
    (dialog.element.querySelector("#syfe-diag-export-all") as HTMLButtonElement).addEventListener("click", () => {
        dataStatusEl.textContent = "正在打包全部模块数据…";
        try {
            const res = exportAllModuleData(plugin);
            dataStatusEl.textContent = `已导出 ${res.included} 个数据文件（跳过 ${res.skipped} 个）：${res.path}`;
            showMessage(`已导出全部模块数据：${res.path}`, 3500, "info");
        } catch (e) {
            dataStatusEl.textContent = `导出失败：${(e as Error)?.message || e}`;
            showMessage(`导出全部模块数据失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-diag-import") as HTMLButtonElement).addEventListener("click", () => {
        pendingImportFile = null;
        importInput.value = "";
        importInput.click();
    });
    (dialog.element.querySelector("#syfe-diag-health") as HTMLButtonElement).addEventListener("click", async () => {
        dataStatusEl.textContent = "正在生成插件体检报告…";
        try {
            const p = await generateModuleHealthReport(plugin);
            dataStatusEl.textContent = `体检报告已写入：${p}`;
            showMessage(`插件体检报告已生成：${p}`, 3500, "info");
            await collect(true);
        } catch (e) {
            dataStatusEl.textContent = `生成体检报告失败：${(e as Error)?.message || e}`;
            showMessage(`生成体检报告失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    dataFilesEl.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement)?.closest?.("button[data-op]") as HTMLButtonElement | null;
        if (!btn) return;
        const row = btn.closest(".syfe-diag__datarow") as HTMLElement | null;
        const name = row?.dataset.name || "";
        if (!name) return;
        const op = btn.dataset.op;
        if (op === "export") {
            try {
                const res = exportPluginDataFile(plugin, name);
                dataStatusEl.textContent = `已导出 ${name}（${formatRuntimeBytes(res.size)}）：${res.path}`;
                showMessage(`已导出数据文件：${res.path}`, 3000, "info");
            } catch (e) {
                dataStatusEl.textContent = `导出 ${name} 失败：${(e as Error)?.message || e}`;
                showMessage(`导出失败：${(e as Error)?.message || e}`, 3500, "error");
            }
        } else if (op === "import") {
            pendingImportFile = name;
            importInput.value = "";
            importInput.click();
        } else if (op === "reset") {
            if (typeof window.confirm === "function" && !window.confirm(`归档重置数据文件「${name}」？原文件会移动到 data/Diagnostics/reset-backups，不会直接删除。`)) return;
            try {
                const res = resetPluginDataFile(plugin, name);
                dataStatusEl.textContent = `已归档重置 ${name}：${res.archivedPath || "已完成"}`;
                showMessage(`已归档重置：${name}（刷新界面后生效）`, 3200, "info");
                void refreshData();
                void collect(true);
            } catch (e) {
                dataStatusEl.textContent = `重置 ${name} 失败：${(e as Error)?.message || e}`;
                showMessage(`重置失败：${(e as Error)?.message || e}`, 3500, "error");
            }
        }
    });
    importInput.addEventListener("change", async () => {
        const file = importInput.files && importInput.files[0];
        if (!file) return;
        dataStatusEl.textContent = `读取备份 ${file.name}…`;
        try {
            const text = await file.text();
            if (pendingImportFile) {
                const target = pendingImportFile;
                if (typeof window.confirm === "function" && !window.confirm(`用备份文件「${file.name}」覆盖数据文件「${target}」？当前文件会先保存为 .bak-preimport 备份。`)) {
                    dataStatusEl.textContent = "已取消导入";
                    return;
                }
                const res = importPluginDataFile(plugin, target, text);
                dataStatusEl.textContent = `已恢复单文件 ${res.restored}${res.preImportBackup ? `（原文件备份：${res.preImportBackup}）` : ""}`;
                showMessage(`已恢复数据文件：${res.restored}`, 3200, "info");
            } else {
                const backup = validatePluginDataBackup(text);
                if (typeof window.confirm === "function" && !window.confirm(`从备份恢复 ${Object.keys(backup.files).length} 个数据文件？同名文件会先保存为 .bak-preimport 备份，备份之后新增的文件保持不变。`)) {
                    dataStatusEl.textContent = "已取消导入";
                    return;
                }
                const res = importPluginDataBackup(plugin, text);
                dataStatusEl.textContent = `已恢复 ${res.restored.length} 个数据文件（原文件自动备份 ${res.preImportBackups.length} 个），请重载界面使配置生效`;
                showMessage(`已恢复 ${res.restored.length} 个数据文件，请重载界面`, 3800, "info");
            }
            await refreshData();
            await collect(true);
        } catch (e) {
            dataStatusEl.textContent = `导入失败：${(e as Error)?.message || e}`;
            showMessage(`导入失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            pendingImportFile = null;
            importInput.value = "";
        }
    });
    void collect(true);
    void refreshIndexStatus();
    void refreshData();
}

function updateRuntimeStatus(): void {
    if (!statusItem || !statusLabel) return;
    const snap = readLightRuntimeSnapshot();
    const heap = formatRuntimeBytes(snap.memory.usedBytes);
    statusLabel.textContent = snap.memory.usedBytes === null ? `运行 ${formatRuntimeDuration(snap.uptimeMs)}` : `内存 ${heap}`;
    const tone = snap.errorCount > 0 ? "warn" : "ok";
    statusItem.dataset.tone = tone;
    if (statusDot) statusDot.dataset.tone = tone;
    // 不再使用原生 title：浏览器原生提示几秒后会自动消失；改用下面自绘的运行情况气泡。
    statusItem.removeAttribute("title");
    statusItem.setAttribute("aria-label", `插件运行情况：${statusLabel.textContent}`);
    if (statusPopRefs) {
        const refs = statusPopRefs;
        const used = snap.memory.usedBytes;
        const total = snap.memory.totalBytes;
        const limit = snap.memory.limitBytes;
        refs.dot.dataset.tone = tone;
        refs.uptime.textContent = formatRuntimeDuration(snap.uptimeMs);
        refs.errors.textContent = `${snap.errorCount} / ${snap.warnCount}`;
        refs.errors.dataset.tone = tone;
        refs.mounts.textContent = `${snap.rootCount} 项`;
        refs.versions.textContent = `${snap.versionFiles} 个文件 / ${snap.versionCount} 条`;
        if (used === null) {
            refs.heap.textContent = "当前环境不可用";
            refs.heapCap.textContent = "";
            refs.heapFill.style.width = "0%";
        } else {
            refs.heap.textContent = `${heap} / ${formatRuntimeBytes(total)}`;
            const pct = total && total > 0 ? Math.max(0, Math.min(100, (used / total) * 100)) : 0;
            refs.heapFill.style.width = `${pct.toFixed(1)}%`;
            refs.heapCap.textContent = `堆上限 ${formatRuntimeBytes(limit)}`;
        }
        if (statusPop) {
            statusPop.dataset.tone = tone;
            if (statusPop.classList.contains("is-open")) positionRuntimePop();
        }
    }
}

/** 在思源底部状态栏创建运行情况条目（布局就绪后调用）。 */
export function initRuntimeStatus(plugin: Plugin): void {
    disposeRuntimeStatus();
    const root = document.querySelector("#status") as HTMLElement | null
        || document.querySelector(".status") as HTMLElement | null;
    if (!root) return;
    statusItem = document.createElement("button");
    statusItem.type = "button";
    statusItem.className = "syfe-runtime-status";
    statusItem.dataset.statusbarEntry = "syfeRuntime";
    statusItem.setAttribute("data-statusbar-entry", "syfeRuntime");
    statusItem.setAttribute("aria-label", "插件运行情况");

    statusDot = document.createElement("span");
    statusDot.className = "syfe-runtime-status__dot";
    statusLabel = document.createElement("span");
    statusLabel.className = "syfe-runtime-status__label";
    statusItem.append(statusDot, statusLabel);
    statusItem.addEventListener("click", () => openDiagnosticsDialog(plugin));

    statusPop = createRuntimePop();
    document.body.appendChild(statusPop);
    statusItem.addEventListener("mouseenter", () => showRuntimePop());
    statusItem.addEventListener("mouseleave", (ev) => {
        const to = ev.relatedTarget as Node | null;
        if (to && statusPop && statusPop.contains(to)) return;
        scheduleHideRuntimePop();
    });
    window.addEventListener("resize", positionRuntimePop);

    const help = root.querySelector<HTMLElement>('[data-statusbar-entry="statusHelp"], #statusHelp');
    if (help) root.insertBefore(statusItem, help);
    else root.appendChild(statusItem);
    updateRuntimeStatus();
    statusTimer = setInterval(updateRuntimeStatus, 3000);
}

export function disposeRuntimeStatus(): void {
    if (statusTimer) {
        clearInterval(statusTimer);
        statusTimer = null;
    }
    if (statusPopHideTimer !== undefined) {
        window.clearTimeout(statusPopHideTimer);
        statusPopHideTimer = undefined;
    }
    window.removeEventListener("resize", positionRuntimePop);
    statusPop?.remove();
    statusPop = null;
    statusPopRefs = null;
    statusItem?.remove();
    statusItem = null;
    statusLabel = null;
    statusDot = null;
}