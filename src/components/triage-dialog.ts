// 待处理中心(triage):聚合同步冲突与库巡检结果,只做展示/跳转/忽略,不复制各模块能力。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {openFileTab} from "../tabs/editor-tab";
import {openVaultLintDialog} from "./vault-lint-dialog";
import {openConflictMergeDialog} from "./conflict-merge-dialog";
import {conflictInfo, scanConflicts} from "../utils/conflicts";
import {getIgnoredConflicts} from "../utils/config";
import {openMaintenanceOpsDialog} from "./maintenance-ops-dialog";
import {loadMaintenanceOps} from "../utils/maintenance-ops";
import {openDiagnosticsDialog, readLightRuntimeSnapshot} from "../extensions/diagnostics";
import {DEFAULT_LINT_OPTIONS, RULE_LABELS, RULE_ORDER, scanVaultLint, type LintResult} from "../utils/vault-lint";
import {
    activeItems,
    groupByKind,
    pruneIgnored,
    TRIAGE_KIND_LABELS,
    type IgnoreMap,
    type TriageItem,
} from "../utils/triage";

interface LintSettings {
    staleDays: number;
    requiredKeys: string[];
    maxNotes: number;
}

const STORAGE_KEY = "triage.json";

async function loadIgnored(plugin: Plugin): Promise<IgnoreMap> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        const ignored = src?.ignored && typeof src.ignored === "object" ? src.ignored : {};
        return pruneIgnored(ignored as IgnoreMap);
    } catch {
        return {};
    }
}

async function loadLintSettings(plugin: Plugin): Promise<LintSettings> {
    try {
        const raw = await plugin.loadData("vault-lint.json");
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        return {
            staleDays: Number(src?.staleDays) || DEFAULT_LINT_OPTIONS.staleDays,
            requiredKeys: Array.isArray(src?.requiredKeys) ? src.requiredKeys.filter((x: unknown) => typeof x === "string" && x) : [],
            maxNotes: Number(src?.maxNotes) || 3000,
        };
    } catch {
        return {staleDays: DEFAULT_LINT_OPTIONS.staleDays, requiredKeys: [], maxNotes: 3000};
    }
}

export function openTriageDialog(plugin: Plugin, opts: {autoScanLint?: boolean} = {}): void {
    const dialog = new Dialog({
        title: "待处理中心",
        content: `<div class="b3-dialog__content syfe-orphan syfe-triage">
            <div class="syfe-orphan__hint">聚合需要人看一眼的事情：同步冲突副本、库巡检问题、运行期捕获错误、定期保养失败。只做跳转与忽略，不自动改动文件。</div>
            <div class="syfe-orphan__actions">
                <button class="b3-button b3-button--text" id="syfe-triage-refresh">刷新</button>
                <button class="b3-button b3-button--text" id="syfe-triage-lint">扫描库问题</button>
                <button class="b3-button b3-button--text" id="syfe-triage-open-lint">打开库巡检</button>
                <span class="syfe-orphan__status" id="syfe-triage-status"></span>
            </div>
            <div class="syfe-orphan__list" id="syfe-triage-list"></div>
        </div>`,
        width: "820px",
        height: "600px",
    });

    const listEl = dialog.element.querySelector("#syfe-triage-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-triage-status") as HTMLElement;
    const refreshBtn = dialog.element.querySelector("#syfe-triage-refresh") as HTMLButtonElement;
    const lintBtn = dialog.element.querySelector("#syfe-triage-lint") as HTMLButtonElement;
    const openLintBtn = dialog.element.querySelector("#syfe-triage-open-lint") as HTMLButtonElement;

    let items: TriageItem[] = [];
    let ignored: IgnoreMap = {};
    let lintResult: LintResult | null = (plugin as any).lastVaultLint || null;
    let loading = false;

    const saveIgnored = async () => {
        try {
            await plugin.saveData(STORAGE_KEY, {ignored});
        } catch {
            // 忽略状态保存失败不阻塞
        }
    };

    const render = () => {
        listEl.innerHTML = "";
        const shown = activeItems(items, ignored);
        statusEl.textContent = `待处理 ${shown.length}`;
        if (!shown.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">现在没有需要处理的事情。点「扫描库问题」可刷新巡检结果。</div>`;
            return;
        }
        for (const group of groupByKind(shown)) {
            const sec = document.createElement("div");
            sec.className = "syfe-triage__group";
            const head = document.createElement("div");
            head.className = "syfe-triage__group-title";
            head.textContent = `${TRIAGE_KIND_LABELS[group.kind]} ${group.items.length}`;
            sec.appendChild(head);
            for (const item of group.items) {
                const row = document.createElement("div");
                row.className = "syfe-orphan__item syfe-triage__row";
                const body = document.createElement("div");
                body.className = "syfe-triage__body";
                const title = document.createElement("div");
                title.className = "syfe-triage__title";
                title.textContent = item.title;
                title.title = item.detail;
                const detail = document.createElement("div");
                detail.className = "syfe-triage__detail";
                detail.textContent = item.detail;
                body.append(title, detail);
                const ops = document.createElement("div");
                ops.className = "syfe-triage__ops";
                const handle = document.createElement("button");
                handle.className = "b3-button b3-button--text";
                handle.textContent = item.kind === "conflict" && item.path ? "合并" : "处理";
                handle.addEventListener("click", () => {
                    if (item.kind === "conflict" && item.path) {
                        const info = conflictInfo(item.path);
                        if (info) {
                            openConflictMergeDialog(plugin, info);
                        } else {
                            openFileTab(plugin as any, item.path);
                        }
                    } else if (item.path) {
                        openFileTab(plugin as any, item.path);
                    } else if (item.kind === "lint") {
                        dialog.destroy();
                        openVaultLintDialog(plugin);
                    } else if (item.kind === "maintenance") {
                        dialog.destroy();
                        openMaintenanceOpsDialog(plugin, "plan");
                    } else if (item.kind === "module") {
                        dialog.destroy();
                        openDiagnosticsDialog(plugin);
                    } else {
                        showMessage(item.detail, 3000, "info");
                    }
                });
                const ignore7 = document.createElement("button");
                ignore7.className = "b3-button b3-button--text";
                ignore7.textContent = "忽略 7 天";
                ignore7.addEventListener("click", () => {
                    ignored[item.key] = Date.now() + 7 * 24 * 60 * 60 * 1000;
                    ignored = pruneIgnored(ignored);
                    void saveIgnored();
                    render();
                });
                const ignore30 = document.createElement("button");
                ignore30.className = "b3-button b3-button--text";
                ignore30.textContent = "忽略 30 天";
                ignore30.addEventListener("click", () => {
                    ignored[item.key] = Date.now() + 30 * 24 * 60 * 60 * 1000;
                    ignored = pruneIgnored(ignored);
                    void saveIgnored();
                    render();
                });
                ops.append(handle, ignore7, ignore30);
                row.append(body, ops);
                sec.appendChild(row);
            }
            listEl.appendChild(sec);
        }
    };

    const collect = async () => {
        if (loading) return;
        loading = true;
        refreshBtn.disabled = true;
        statusEl.textContent = "正在收集…";
        try {
            const next: TriageItem[] = [];
            // 运行期诊断:捕获到的错误 / 警告(单插件架构下等价于参考模块的“模块异常”视图)
            try {
                const snap = readLightRuntimeSnapshot();
                if (snap.errorCount > 0) {
                    next.push({
                        key: "runtime:errors",
                        kind: "module",
                        title: `运行期捕获 ${snap.errorCount} 个错误${snap.warnCount ? ` / ${snap.warnCount} 个警告` : ""}`,
                        detail: `运行 ${Math.max(0, Math.round(snap.uptimeMs / 1000))} 秒，内存 ${Math.round((snap.memory.usedBytes || 0) / 1048576)} MB；打开诊断面板查看运行摘要与环形日志`,
                        module: "diagnostics",
                    });
                }
            } catch { /* 诊断快照失败不影响其他来源 */ }
            // 定期保养失败:不静默,进待处理(与参考 triage 对齐)
            try {
                const maint = await loadMaintenanceOps(plugin);
                const planResult = String(maint.planLastResult || "");
                if (planResult.includes("失败")) {
                    next.push({
                        key: "maintenance:plan",
                        kind: "maintenance",
                        title: "定期保养失败",
                        detail: `${planResult}${maint.planLastAt ? ` · ${new Date(maint.planLastAt).toLocaleString()}` : ""}`,
                        module: "maintenance",
                    });
                }
            } catch { /* 保养状态读取失败不影响其他来源 */ }
            if (lintResult) {
                for (const rule of RULE_ORDER) {
                    const list = lintResult.issues.filter(i => i.rule === rule);
                    if (!list.length) continue;
                    next.push({
                        key: `lint:${rule}`,
                        kind: "lint",
                        title: `${RULE_LABELS[rule]} ${list.length} 条`,
                        detail: list.slice(0, 3).map(i => i.path).join(" · ") + (list.length > 3 ? " …" : ""),
                        module: "vault-lint",
                        path: list[0]?.path,
                    });
                }
            }
            // 先渲染本地可立即得到的来源(运行期/保养/已缓存巡检),冲突扫描较慢时不让它们被“正在收集”挡住
            items = next.slice();
            render();
            const conflicts = await scanConflicts(20000, getIgnoredConflicts());
            const merged = next.slice();
            for (const c of conflicts.slice(0, 50)) {
                merged.push({
                    key: `conflict:${c.path}`,
                    kind: "conflict",
                    title: c.name,
                    detail: `${c.vendor} · 正本 ${c.originalPath}`,
                    module: "time-machine",
                    path: c.path,
                });
            }
            if (conflicts.length > 50) {
                merged.push({
                    key: "conflict:more",
                    kind: "conflict",
                    title: `还有 ${conflicts.length - 50} 个冲突副本`,
                    detail: "可先在文件树中逐个确认，或忽略 30 天",
                    module: "time-machine",
                });
            }
            items = merged;
            render();
        } catch (e) {
            statusEl.textContent = `收集失败：${(e as Error)?.message || e}`;
            listEl.innerHTML = "";
        } finally {
            loading = false;
            refreshBtn.disabled = false;
        }
    };

    const scanLint = async () => {
        if (loading) return;
        loading = true;
        lintBtn.disabled = true;
        statusEl.textContent = "正在扫描全库…";
        try {
            const settings = await loadLintSettings(plugin);
            lintResult = await scanVaultLint({
                staleDays: settings.staleDays,
                requiredKeys: settings.requiredKeys,
                emptyThreshold: DEFAULT_LINT_OPTIONS.emptyThreshold,
                maxNotes: settings.maxNotes,
            });
            (plugin as any).lastVaultLint = lintResult;
            showMessage(`库巡检完成：${lintResult.issues.length} 个问题`, 2500, "info");
            loading = false;
            await collect();
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
        } finally {
            loading = false;
            lintBtn.disabled = false;
        }
    };

    refreshBtn.addEventListener("click", () => void collect());
    lintBtn.addEventListener("click", () => void scanLint());
    openLintBtn.addEventListener("click", () => {
        dialog.destroy();
        openVaultLintDialog(plugin);
    });

    void loadIgnored(plugin).then(v => {
        ignored = v;
        render();
        void collect();
    });
    render();
    if (opts.autoScanLint) setTimeout(() => void scanLint(), 80);
}
