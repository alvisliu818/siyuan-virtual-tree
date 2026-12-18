// 诊断与运行情况面板：从 Obsidian diagnostics 模块迁移并补全运行状态栏。
// - 汇总思源版本、插件版本、平台、工作空间、挂载根、双链索引规模、插件数据文件；
// - 采集 JS 堆内存、运行时长、本地版本历史、最近使用与错误/警告计数；
// - 底部状态栏常驻显示内存占用（可被状态栏整理隐藏），点击打开「运行情况」；
// - 收集运行期 console.error / 未捕获异常（环形缓冲，最多 50 条）；
// - 生成 Markdown 报告 / 纯文本运行摘要，可复制反馈问题。全程只读。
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
            <div class="syfe-diag__hint">汇总运行时长、内存、错误/警告、挂载树、双链索引、本地版本与最近使用；下方可管理统一搜索索引（状态、增量补索引、重建、索引当前文件）。可复制运行摘要或完整 Markdown 报告反馈问题。</div>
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
    const textEl = dialog.element.querySelector("#syfe-diag-text") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-diag-status") as HTMLElement;
    let idxPollTimer: number | undefined;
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
    void collect(true);
    void refreshIndexStatus();
}

function updateRuntimeStatus(): void {
    if (!statusItem || !statusLabel) return;
    const snap = readLightRuntimeSnapshot();
    const heap = formatRuntimeBytes(snap.memory.usedBytes);
    statusLabel.textContent = snap.memory.usedBytes === null ? `运行 ${formatRuntimeDuration(snap.uptimeMs)}` : `内存 ${heap}`;
    const tone = snap.errorCount > 0 ? "warn" : "ok";
    statusItem.dataset.tone = tone;
    if (statusDot) statusDot.dataset.tone = tone;
    statusItem.title = [
        "插件运行情况",
        `已运行：${formatRuntimeDuration(snap.uptimeMs)}`,
        `JS 堆：${heap} / ${formatRuntimeBytes(snap.memory.totalBytes)}（上限 ${formatRuntimeBytes(snap.memory.limitBytes)}）`,
        `错误 / 警告：${snap.errorCount} / ${snap.warnCount}`,
        `挂载树：${snap.rootCount} 项 · 本地版本：${snap.versionFiles} 个文件 / ${snap.versionCount} 条`,
        "点击查看运行情况",
    ].join("\n");
    statusItem.setAttribute("aria-label", `插件运行情况：${statusLabel.textContent}`);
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
    statusItem.title = "插件运行情况";

    statusDot = document.createElement("span");
    statusDot.className = "syfe-runtime-status__dot";
    statusLabel = document.createElement("span");
    statusLabel.className = "syfe-runtime-status__label";
    statusItem.append(statusDot, statusLabel);
    statusItem.addEventListener("click", () => openDiagnosticsDialog(plugin));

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
    statusItem?.remove();
    statusItem = null;
    statusLabel = null;
    statusDot = null;
}