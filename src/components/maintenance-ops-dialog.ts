// 维护中心 · 运维面板：配置快照 / 空间体检 / 重复文件 / 挂载与同步体检 / 保养计划。
// 功能对应 my obsidian modules/maintenance，按功能并入现有「维护运营中心」，不新建独立模块。
import {Dialog, showMessage} from "siyuan";
import {
    type DedupeCancelToken,
    type DedupeOptions,
    type DedupeReport,
    type MaintenanceOpsData,
    type MaintenancePlan,
    type MaintenancePlanResult,
    type MaintenanceSnapshotInfo,
    type MaintenanceSpaceReport,
    type MountHealth,
    type SyncHealth,
    createMaintenanceSnapshot,
    defaultMaintenanceBackupRoot,
    deleteMaintenanceSnapshot,
    drillMaintenanceSnapshot,
    formatBytes,
    formatTime,
    isMaintenanceNativeAvailable,
    keepMaintenanceDuplicates,
    linkMaintenanceDuplicates,
    listMaintenanceSnapshots,
    loadMaintenanceOps,
    maintenanceBackupRoot,
    nextPlanRun,
    planLabel,
    restoreMaintenanceSnapshot,
    rollbackLatestMaintenanceSnapshot,
    runMaintenancePlan,
    sanitizeDedupeOptions,
    sanitizePlan,
    scanMaintenanceDedupe,
    scanMaintenanceHealth,
    scanMaintenanceSpace,
    updateMaintenanceOps,
    verifyMaintenanceSnapshot,
} from "../utils/maintenance-ops";
import {
    cleanupScannedSyncConflicts,
    defaultSyncConflictTargets,
    scanSyncConflictTargets,
    type SyncConflictScanResult,
} from "../utils/sync-conflicts";

export type MaintenanceOpsTab = "backup" | "space" | "dedupe" | "health" | "plan";

const TAB_LABELS: Array<{id: MaintenanceOpsTab; label: string}> = [
    {id: "backup", label: "配置快照"},
    {id: "space", label: "空间体检"},
    {id: "dedupe", label: "重复文件"},
    {id: "health", label: "挂载与同步"},
    {id: "plan", label: "保养计划"},
];

function esc(s: unknown): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function askConfirm(message: string): boolean {
    try {
        return window.confirm(message);
    } catch {
        return true;
    }
}

function mountStateLabel(state: string): string {
    if (state === "ok") return "正常";
    if (state === "remote") return "远程";
    if (state === "partial") return "部分可用";
    if (state === "missing") return "缺失";
    if (state === "disabled") return "已停用";
    return "未知";
}

function syncStateLabel(state: string): string {
    if (state === "ok") return "正常";
    if (state === "warn") return "注意";
    if (state === "off") return "未运行";
    return "未知";
}

export function openMaintenanceOpsDialog(plugin: any, initialTab: MaintenanceOpsTab = "backup"): void {
    let tab: MaintenanceOpsTab = initialTab;
    let seq = 0;
    let actionHandler: ((act: string, el: HTMLElement) => void | Promise<void>) | null = null;
    let spaceReport: MaintenanceSpaceReport | null = null;
    let healthReport: {mounts: MountHealth[]; sync: SyncHealth[]} | null = null;
    let conflictScan: SyncConflictScanResult | null = null;
    let conflictExtraDirs = "";
    let dedupeReport: DedupeReport | null = null;
    let dedupeToken: DedupeCancelToken | null = null;
    let dedupeRunning = false;

    const dialog = new Dialog({
        title: "维护中心 · 运维面板",
        content: `<div class="b3-dialog__content syfe-mops">
            <div class="syfe-mops__tabs">${TAB_LABELS.map((t) =>
                `<button class="b3-button b3-button--text syfe-mops__tab" data-tab="${t.id}">${esc(t.label)}</button>`).join("")}</div>
            <div class="syfe-mops__body" data-role="body"></div>
        </div>`,
        width: "900px",
        height: "86vh",
    });

    const body = dialog.element.querySelector('[data-role="body"]') as HTMLElement;
    const tabsEl = dialog.element.querySelector(".syfe-mops__tabs") as HTMLElement;

    const setActiveTab = () => {
        tabsEl.querySelectorAll<HTMLElement>("[data-tab]").forEach((btn) => {
            btn.classList.toggle("is-active", btn.dataset.tab === tab);
        });
    };

    const fail = (message: string, err: unknown) => {
        console.warn(`[siyuan-virtual-tree] maintenance ops "${message}" failed:`, err);
        showMessage(`${message}：${err instanceof Error ? err.message : String(err)}`, 5000, "error");
    };

    const renderBackup = async (my: number) => {
        if (!isMaintenanceNativeAvailable()) {
            body.innerHTML = `<div class="syfe-mops__empty">配置快照需要思源桌面端（Node 文件系统）。当前环境无法创建或回滚配置快照。</div>`;
            return;
        }
        const data = await loadMaintenanceOps(plugin);
        const snaps = await listMaintenanceSnapshots(plugin, data);
        if (my !== seq) return;
        const root = maintenanceBackupRoot(plugin, data);
        const defRoot = defaultMaintenanceBackupRoot(plugin);
        body.innerHTML = `
            <div class="syfe-mops__hint">把工作空间 <code>conf/conf.json</code>、<code>conf/appearance/**</code>、<code>data/snippets/**</code> 与插件配置 JSON 复制到库外快照目录；回滚前会先备份当前状态。恢复 <code>conf/conf.json</code> 后需重启思源生效。</div>
            <div class="syfe-mops__grid4">
                <div class="syfe-mops__card"><div class="syfe-mops__card-label">快照数</div><div class="syfe-mops__card-value" data-stat="snap-count">${snaps.length}</div><div class="syfe-mops__card-sub">保留上限 ${data.maxSnapshots} 份</div></div>
                <div class="syfe-mops__card"><div class="syfe-mops__card-label">快照占用</div><div class="syfe-mops__card-value" data-stat="snap-bytes">${formatBytes(snaps.reduce((n, s) => n + (Number(s.bytes) || 0), 0))}</div><div class="syfe-mops__card-sub">包含配置与外观</div></div>
                <div class="syfe-mops__card"><div class="syfe-mops__card-label">自动基线</div><div class="syfe-mops__card-value" data-stat="auto-state">${data.autoSnapshot ? "开启" : "关闭"}</div><div class="syfe-mops__card-sub">上次检查 ${formatTime(data.lastCheckAt)}</div></div>
                <div class="syfe-mops__card"><div class="syfe-mops__card-label">最近演练</div><div class="syfe-mops__card-value" data-stat="drill-state">${data.lastDrillAt ? "通过" : "未做"}</div><div class="syfe-mops__card-sub">${formatTime(data.lastDrillAt)}</div></div>
            </div>
            <div class="syfe-mops__rowline">
                <span class="syfe-mops__label">快照目录</span>
                <span class="syfe-mops__mono" data-role="backup-root">${esc(root)}</span>
            </div>
            <div class="syfe-mops__form">
                <label class="syfe-mops__field"><span>自定义快照目录（绝对路径，留空用库外默认目录）</span>
                    <input class="b3-text-field" data-field="backupRoot" type="text" placeholder="${esc(defRoot)}" value="${esc(data.backupRoot)}" />
                </label>
                <label class="syfe-mops__field syfe-mops__field--inline"><span>保留快照数</span>
                    <input class="b3-text-field" data-field="maxSnapshots" type="number" min="1" max="20" value="${data.maxSnapshots}" />
                </label>
                <label class="syfe-mops__check"><input type="checkbox" data-field="autoSnapshot" ${data.autoSnapshot ? "checked" : ""} /> 开启启动自动基线快照（版本或配置变化时留档）</label>
            </div>
            <div class="syfe-mops__actions">
                <button class="b3-button" data-act="backup-save">保存设置</button>
                <button class="b3-button b3-button--outline" data-act="backup-now">立即创建配置快照</button>
                <button class="b3-button b3-button--outline" data-act="backup-verify-latest">校验最近快照</button>
                <button class="b3-button b3-button--outline" data-act="backup-rollback-latest">回滚最近快照</button>
                <button class="b3-button b3-button--text" data-act="backup-refresh">刷新</button>
            </div>
            <div class="syfe-mops__status" data-role="backup-status">${snaps.length ? `最近快照：${esc(snaps[0].name)}（${esc(snaps[0].reason)}）` : "还没有配置快照"}</div>
            <div class="syfe-mops__list" data-role="snap-list">
                ${snaps.length ? snaps.map((s) => `
                    <div class="syfe-mops__row" data-snap="${esc(s.name)}">
                        <div class="syfe-mops__row-main">
                            <div class="syfe-mops__row-title">${esc(s.name)} <span class="syfe-mops__badge">${esc(s.reason)}</span></div>
                            <div class="syfe-mops__row-meta">${esc(formatTime(s.createdAt))} · ${esc(formatBytes(s.bytes))} · ${s.entries.length} 个文件${s.skipped ? ` · 跳过 ${s.skipped}` : ""}</div>
                        </div>
                        <div class="syfe-mops__row-actions">
                            <button class="b3-button b3-button--text" data-act="snap-verify" data-name="${esc(s.name)}">校验</button>
                            <button class="b3-button b3-button--text" data-act="snap-drill" data-name="${esc(s.name)}">演练</button>
                            <button class="b3-button b3-button--text" data-act="snap-restore" data-name="${esc(s.name)}">回滚</button>
                            <button class="b3-button b3-button--text" data-act="snap-delete" data-name="${esc(s.name)}">删除</button>
                        </div>
                    </div>`).join("") : `<div class="syfe-mops__empty">点击「立即创建配置快照」建立第一份基线。</div>`}
            </div>`;

        const findSnap = async (name: string): Promise<MaintenanceSnapshotInfo | null> => {
            const list = await listMaintenanceSnapshots(plugin);
            return list.find((s) => s.name === name) || null;
        };
        const setStatus = (text: string) => {
            const el = body.querySelector('[data-role="backup-status"]') as HTMLElement | null;
            if (el) el.textContent = text;
        };

        actionHandler = async (act, el) => {
            if (act === "backup-refresh") {
                await renderCurrent();
                return;
            }
            if (act === "backup-save") {
                const auto = (body.querySelector('[data-field="autoSnapshot"]') as HTMLInputElement | null)?.checked === true;
                const max = Number((body.querySelector('[data-field="maxSnapshots"]') as HTMLInputElement | null)?.value || 3);
                const backupRoot = String((body.querySelector('[data-field="backupRoot"]') as HTMLInputElement | null)?.value || "").trim();
                if (backupRoot && !/^[A-Za-z]:[\\/]|^\/|^\\\\/.test(backupRoot)) {
                    showMessage("快照目录必须是绝对路径（如 E:/Backups/siyuan）", 4500, "error");
                    return;
                }
                await updateMaintenanceOps(plugin, {autoSnapshot: auto, maxSnapshots: max, backupRoot});
                showMessage("维护快照设置已保存", 2500, "info");
                await renderCurrent();
                return;
            }
            if (act === "backup-now") {
                el.setAttribute("disabled", "true");
                setStatus("正在创建配置快照…");
                try {
                    const snap = await createMaintenanceSnapshot(plugin, "手动快照");
                    showMessage(`配置快照已创建：${snap.name}（${formatBytes(snap.bytes)}）`, 3500, "info");
                    await renderCurrent();
                } finally {
                    el.removeAttribute("disabled");
                }
                return;
            }
            if (act === "backup-verify-latest") {
                const snaps = await listMaintenanceSnapshots(plugin);
                if (!snaps.length) {
                    showMessage("还没有可校验的快照", 3000, "info");
                    return;
                }
                const snap = snaps[0];
                setStatus(`正在校验 ${snap.name}…`);
                const res = await verifyMaintenanceSnapshot(snap);
                const ok = !res.missing && !res.mismatch;
                setStatus(`校验 ${snap.name}：${res.checked} 个文件，缺失 ${res.missing}，哈希不符 ${res.mismatch}`);
                showMessage(ok ? `快照校验通过（${res.checked} 个文件）` : `快照校验失败：缺失 ${res.missing}，哈希不符 ${res.mismatch}`,
                    ok ? 3000 : 5000, ok ? "info" : "error");
                return;
            }
            if (act === "backup-rollback-latest") {
                const snaps = await listMaintenanceSnapshots(plugin);
                if (!snaps.length) {
                    showMessage("还没有可回滚的快照", 3000, "info");
                    return;
                }
                if (!askConfirm(`确定回滚到最近快照「${snaps[0].name}」？将先自动备份当前配置。`)) return;
                el.setAttribute("disabled", "true");
                setStatus("正在回滚…");
                try {
                    const snap = await rollbackLatestMaintenanceSnapshot(plugin);
                    showMessage(snap ? `已回滚到 ${snap.name}，请重启思源使配置完全生效` : "没有可回滚的快照", 4500, "info");
                    await renderCurrent();
                } finally {
                    el.removeAttribute("disabled");
                }
                return;
            }
            const name = el.dataset.name || "";
            const snap = name ? await findSnap(name) : null;
            if (!snap) {
                showMessage("快照已不存在，请刷新列表", 3500, "error");
                await renderCurrent();
                return;
            }
            if (act === "snap-verify") {
                const res = await verifyMaintenanceSnapshot(snap);
                const ok = !res.missing && !res.mismatch;
                showMessage(ok ? `校验通过：${res.checked} 个文件` : `校验失败：缺失 ${res.missing}，哈希不符 ${res.mismatch}`,
                    ok ? 3000 : 5000, ok ? "info" : "error");
                return;
            }
            if (act === "snap-drill") {
                const res = await drillMaintenanceSnapshot(plugin, snap);
                const ok = !res.missing && !res.mismatch;
                showMessage(ok ? `恢复演练通过：${res.checked} 个文件` : `恢复演练失败：缺失 ${res.missing}，哈希不符 ${res.mismatch}`,
                    ok ? 3000 : 5000, ok ? "info" : "error");
                await renderCurrent();
                return;
            }
            if (act === "snap-restore") {
                if (!askConfirm(`确定用快照「${snap.name}」覆盖当前配置？回滚前会自动备份当前状态。`)) return;
                el.setAttribute("disabled", "true");
                await restoreByButton(snap);
                return;
            }
            if (act === "snap-delete") {
                if (!askConfirm(`确定删除快照「${snap.name}」？`)) return;
                await deleteMaintenanceSnapshot(plugin, snap);
                showMessage("快照已删除", 2500, "info");
                await renderCurrent();
            }
        };

        const restoreByButton = async (snap: MaintenanceSnapshotInfo) => {
            setStatus(`正在回滚 ${snap.name}…`);
            try {
                const res = await restoreMaintenanceSnapshot(plugin, snap);
                showMessage(`已回滚 ${res.restored} 个文件${res.skipped ? `，跳过 ${res.skipped} 个` : ""}；请重启思源使配置生效`, 4500, "info");
                await renderCurrent();
            } catch (err) {
                fail("回滚失败", err);
            }
        };
    };

    const renderSpace = async (my: number) => {
        if (!isMaintenanceNativeAvailable()) {
            body.innerHTML = `<div class="syfe-mops__empty">空间体检需要思源桌面端。</div>`;
            return;
        }
        const renderReport = (report: MaintenanceSpaceReport | null, loading: boolean) => {
            const cards = report ? `
                <div class="syfe-mops__grid4">
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">笔记</div><div class="syfe-mops__card-value" data-stat="space-notes">${report.notes}</div><div class="syfe-mops__card-sub">${esc(formatBytes(report.noteBytes))}（.sy）</div></div>
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">附件/其他文件</div><div class="syfe-mops__card-value" data-stat="space-assets">${report.attachments}</div><div class="syfe-mops__card-sub">${esc(formatBytes(report.attachmentBytes))}</div></div>
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">数据目录合计</div><div class="syfe-mops__card-value" data-stat="space-total">${esc(formatBytes(report.totalBytes))}</div><div class="syfe-mops__card-sub">${report.files} 个文件</div></div>
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">可清理重复</div><div class="syfe-mops__card-value" data-stat="space-dup">${esc(formatBytes(report.duplicateWasted))}</div><div class="syfe-mops__card-sub">${report.duplicateCount} 组${report.duplicatesTruncated ? "（已截断）" : ""}</div></div>
                </div>
                <div class="syfe-mops__grid4">
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">插件数据</div><div class="syfe-mops__card-value">${esc(formatBytes(report.pluginDataBytes))}</div><div class="syfe-mops__card-sub">data/storage/petal</div></div>
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">插件回收站</div><div class="syfe-mops__card-value">${esc(formatBytes(report.trashBytes))}</div><div class="syfe-mops__card-sub">可恢复删除区</div></div>
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">配置快照</div><div class="syfe-mops__card-value">${esc(formatBytes(report.backupBytes))}</div><div class="syfe-mops__card-sub">maintenance-backups</div></div>
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">磁盘剩余</div><div class="syfe-mops__card-value">${report.freeBytes == null ? "—" : esc(formatBytes(report.freeBytes))}</div><div class="syfe-mops__card-sub">工作空间所在卷</div></div>
                </div>
                <div class="syfe-mops__cols">
                    <div>
                        <div class="syfe-mops__section">目录占用（Top 12）</div>
                        <table class="syfe-mops__table"><thead><tr><th>目录</th><th>文件</th><th>占用</th></tr></thead><tbody>
                            ${report.folders.map((f) => `<tr><td>${esc(f.name)}</td><td>${f.files}</td><td>${esc(formatBytes(f.bytes))}</td></tr>`).join("") || `<tr><td colspan="3">—</td></tr>`}
                        </tbody></table>
                        <div class="syfe-mops__section">扩展名占用（Top 14）</div>
                        <table class="syfe-mops__table"><thead><tr><th>类型</th><th>文件</th><th>占用</th></tr></thead><tbody>
                            ${report.exts.map((f) => `<tr><td>${esc(f.ext)}</td><td>${f.files}</td><td>${esc(formatBytes(f.bytes))}</td></tr>`).join("") || `<tr><td colspan="3">—</td></tr>`}
                        </tbody></table>
                    </div>
                    <div>
                        <div class="syfe-mops__section">最大文件（Top 15）</div>
                        <div class="syfe-mops__mini-list">${report.largest.map((f) => `<div class="syfe-mops__mini-row"><span class="syfe-mops__mono" title="${esc(f.path)}">${esc(f.path)}</span><span>${esc(formatBytes(f.size))}</span></div>`).join("") || `<div class="syfe-mops__empty">—</div>`}</div>
                        <div class="syfe-mops__section">零字节文件（最多 50 条）</div>
                        <div class="syfe-mops__mini-list">${report.zero.map((f) => `<div class="syfe-mops__mini-row"><span class="syfe-mops__mono" title="${esc(f.path)}">${esc(f.path)}</span></div>`).join("") || `<div class="syfe-mops__empty">没有零字节文件</div>`}</div>
                    </div>
                </div>
                <div class="syfe-mops__hint">扫描时间 ${esc(formatTime(report.scannedAt))}；只统计 <code>data/</code> 下的笔记与附件，不包含 storage/temp/trash/plugins。</div>`
                : `<div class="syfe-mops__empty">${loading ? "正在扫描数据目录…" : "点击「重新扫描」统计库空间占用与重复附件。"}</div>`;
            body.innerHTML = `
                <div class="syfe-mops__hint">空间体检只读扫描 <code>data/</code> 目录：统计笔记/附件/插件数据/回收站/配置快照占用、最大文件、零字节文件与重复附件，不会改动任何文件。</div>
                <div class="syfe-mops__actions">
                    <button class="b3-button" data-act="space-scan">${loading ? "扫描中…" : "重新扫描"}</button>
                    <button class="b3-button b3-button--outline" data-act="goto-dedupe">去重复文件页清理</button>
                </div>
                ${cards}`;
        };
        renderReport(spaceReport, false);
        actionHandler = async (act, el) => {
            if (act === "goto-dedupe") {
                await switchTab("dedupe");
                return;
            }
            if (act === "space-scan") {
                el.setAttribute("disabled", "true");
                (el as HTMLButtonElement).textContent = "扫描中…";
                try {
                    spaceReport = await scanMaintenanceSpace(plugin);
                    if (my === seq) renderReport(spaceReport, false);
                } catch (err) {
                    fail("空间扫描失败", err);
                    if (my === seq) renderReport(spaceReport, false);
                }
                return;
            }
        };
    };

    const renderDedupe = async (my: number) => {
        if (!isMaintenanceNativeAvailable()) {
            body.innerHTML = `<div class="syfe-mops__empty">重复文件扫描需要思源桌面端。</div>`;
            return;
        }
        const data = await loadMaintenanceOps(plugin);
        if (my !== seq) return;
        const opts = dedupeReport?.options || data.dedupe;
        const draw = () => {
            const r = dedupeReport;
            body.innerHTML = `
                <div class="syfe-mops__hint">按「体积 + SHA-256」找内容完全相同的文件；默认只看附件（排除 .sy/.md 笔记），小于 1KB 不比对。路径相对 <code>data/</code>；清理只移入插件回收站（可恢复）。</div>
                <div class="syfe-mops__form syfe-mops__form--dedupe">
                    <label class="syfe-mops__field"><span>最小字节</span><input class="b3-text-field" data-field="minBytes" type="number" min="0" value="${opts.minBytes}" /></label>
                    <label class="syfe-mops__field"><span>最大字节（0 不限）</span><input class="b3-text-field" data-field="maxBytes" type="number" min="0" value="${opts.maxBytes}" /></label>
                    <label class="syfe-mops__field"><span>范围</span><select class="b3-select" data-field="scope"><option value="attachments" ${opts.scope === "attachments" ? "selected" : ""}>仅附件</option><option value="all" ${opts.scope === "all" ? "selected" : ""}>全部文件</option></select></label>
                    <label class="syfe-mops__field"><span>目录过滤（逗号分隔，相对 data）</span><input class="b3-text-field" data-field="folders" type="text" placeholder="assets, 2026xxx" value="${esc(opts.folders.join(", "))}" /></label>
                    <label class="syfe-mops__field"><span>路径白名单正则</span><input class="b3-text-field" data-field="include" type="text" placeholder="" value="${esc(opts.include)}" /></label>
                    <label class="syfe-mops__field"><span>路径黑名单正则</span><input class="b3-text-field" data-field="exclude" type="text" placeholder="" value="${esc(opts.exclude)}" /></label>
                    <label class="syfe-mops__check"><input type="checkbox" data-field="sameName" ${opts.sameName ? "checked" : ""} /> 顺带列出同名文件（不代表内容相同）</label>
                </div>
                <div class="syfe-mops__actions">
                    <button class="b3-button" data-act="dedupe-scan">${dedupeRunning ? "扫描中…" : "开始扫描"}</button>
                    <button class="b3-button b3-button--outline" data-act="dedupe-cancel" ${dedupeRunning ? "" : "disabled"}>取消</button>
                    <span class="syfe-mops__status" data-role="dedupe-status">${r ? `扫描 ${r.candidates} 个候选 · 实际哈希 ${r.hashed} 个${r.skippedLarge ? ` · 跳过超大 ${r.skippedLarge}` : ""}${r.unreadable ? ` · 不可读 ${r.unreadable}` : ""}${r.cancelled ? "（已取消）" : ""}` : "尚未扫描"}</span>
                </div>
                ${r?.patternError ? `<div class="syfe-mops__error">${esc(r.patternError)}</div>` : ""}
                ${r ? `
                    <div class="syfe-mops__grid3">
                        <div class="syfe-mops__card"><div class="syfe-mops__card-label">内容重复组</div><div class="syfe-mops__card-value" data-stat="dedupe-groups">${r.groups.length}</div><div class="syfe-mops__card-sub">涉及 ${r.groups.reduce((n, g) => n + g.entries.length, 0)} 个文件</div></div>
                        <div class="syfe-mops__card"><div class="syfe-mops__card-label">可释放空间</div><div class="syfe-mops__card-value" data-stat="dedupe-wasted">${esc(formatBytes(r.groups.reduce((n, g) => n + g.wasted, 0)))}</div><div class="syfe-mops__card-sub">保留每组一份后可省</div></div>
                        <div class="syfe-mops__card"><div class="syfe-mops__card-label">同名文件组</div><div class="syfe-mops__card-value" data-stat="dedupe-same-name">${r.options.sameName ? r.sameName.length : "—"}</div><div class="syfe-mops__card-sub">${r.options.sameName ? "仅列出，不默认删除" : "未勾选"}</div></div>
                    </div>
                    <div class="syfe-mops__section">内容重复（按可释放空间排序）</div>
                    <div class="syfe-mops__list" data-role="dedupe-groups">
                        ${r.groups.length ? r.groups.map((g, gi) => `
                            <div class="syfe-mops__group" data-group="${gi}" data-hash="${esc(g.hash)}">
                                <div class="syfe-mops__group-head">
                                    <span>${esc(formatBytes(g.size))} × ${g.entries.length} · 可省 ${esc(formatBytes(g.wasted))}</span>
                                    <span class="syfe-mops__mono">${esc(g.hash.slice(0, 16))}…</span>
                                </div>
                                <div class="syfe-mops__entries">
                                    ${g.entries.map((e, ei) => `
                                        <label class="syfe-mops__entry">
                                            <input type="radio" name="keeper-${gi}" value="${esc(e.path)}" ${e.path === g.keeper ? "checked" : ""} />
                                            <span class="syfe-mops__mono">${esc(e.path)}</span>
                                            <span class="syfe-mops__muted">${esc(formatBytes(e.size))} · ${esc(formatTime(e.mtime))}</span>
                                        </label>`).join("")}
                                </div>
                                <div class="syfe-mops__group-actions">
                                    <button class="b3-button b3-button--outline" data-act="dedupe-keep" data-index="${gi}">保留所选，其余移入回收站</button>
                                    <button class="b3-button b3-button--outline" data-act="dedupe-link" data-index="${gi}">其余换成硬链接（不删路径）</button>
                                </div>
                            </div>`).join("") : `<div class="syfe-mops__empty">没有发现内容重复的文件。</div>`}
                    </div>
                    ${r.options.sameName ? `
                        <div class="syfe-mops__section">同名文件（不看内容）</div>
                        <div class="syfe-mops__list">${r.sameName.length ? r.sameName.map((g) => `
                            <div class="syfe-mops__row"><div class="syfe-mops__row-main"><div class="syfe-mops__row-title">${esc(g.name)} <span class="syfe-mops__badge">${g.entries.length} 份</span></div>
                            <div class="syfe-mops__row-meta">${g.entries.map((e) => esc(e.path)).join(" · ")}</div></div></div>`).join("") : `<div class="syfe-mops__empty">没有同名文件。</div>`}</div>` : ""}
                ` : ""}`;
        };
        draw();

        const readOptions = (): DedupeOptions => {
            const q = (name: string) => body.querySelector(`[data-field="${name}"]`) as HTMLInputElement | HTMLSelectElement | null;
            return sanitizeDedupeOptions({
                minBytes: Number(q("minBytes")?.value || 0),
                maxBytes: Number(q("maxBytes")?.value || 0),
                scope: q("scope")?.value === "all" ? "all" : "attachments",
                sameName: (q("sameName") as HTMLInputElement | null)?.checked === true,
                folders: String(q("folders")?.value || "").split(/[,，\n]/).map((s) => s.trim()).filter(Boolean),
                include: String(q("include")?.value || ""),
                exclude: String(q("exclude")?.value || ""),
            });
        };

        const runScan = async (options: DedupeOptions) => {
            dedupeRunning = true;
            dedupeToken = {cancelled: false};
            dedupeReport = null;
            draw();
            const statusEl = body.querySelector('[data-role="dedupe-status"]') as HTMLElement | null;
            try {
                await updateMaintenanceOps(plugin, {dedupe: options});
                dedupeReport = await scanMaintenanceDedupe(plugin, options, {
                    token: dedupeToken,
                    onProgress: (done, total) => {
                        if (statusEl) statusEl.textContent = `正在哈希 ${done}/${total}…`;
                    },
                });
            } catch (err) {
                fail("重复文件扫描失败", err);
            } finally {
                dedupeRunning = false;
                dedupeToken = null;
                if (my === seq) draw();
            }
        };

        actionHandler = async (act, el) => {
            if (act === "dedupe-scan") {
                const options = readOptions();
                await runScan(options);
                return;
            }
            if (act === "dedupe-cancel") {
                if (dedupeToken) dedupeToken.cancelled = true;
                return;
            }
            if (act === "dedupe-keep" || act === "dedupe-link") {
                const idx = Number(el.dataset.index);
                const group = dedupeReport?.groups[idx];
                if (!group) return;
                const picked = (body.querySelector(`input[name="keeper-${idx}"]:checked`) as HTMLInputElement | null)?.value || group.keeper;
                if (act === "dedupe-keep") {
                    if (!askConfirm(`确定保留「${picked}」，把同组其余 ${group.entries.length - 1} 个文件移入插件回收站？`)) return;
                    el.setAttribute("disabled", "true");
                    const res = await keepMaintenanceDuplicates(plugin, group, picked);
                    showMessage(`已移入回收站 ${res.done} 个${res.skipped ? `，跳过 ${res.skipped} 个` : ""}`, 4000, "info");
                } else {
                    if (!askConfirm(`确定把同组其余副本改为指向「${picked}」的硬链接？不删除路径，只省磁盘。`)) return;
                    el.setAttribute("disabled", "true");
                    const res = await linkMaintenanceDuplicates(plugin, group, picked);
                    showMessage(res.failed || res.cross
                        ? `硬链接完成 ${res.done} 个，已是同 inode ${res.same}，跨卷/失败跳过 ${res.cross + res.failed}`
                        : `已换成硬链接 ${res.done} 个${res.same ? `，已是同 inode ${res.same}` : ""}`, 4500, "info");
                }
                const options = dedupeReport?.options || readOptions();
                await runScan(options);
            }
        };
    };

    const renderHealth = async (my: number) => {
        if (!isMaintenanceNativeAvailable()) {
            body.innerHTML = `<div class="syfe-mops__empty">挂载体检需要思源桌面端（检查本地路径是否存在）。</div>`;
            return;
        }
        const conflictTargets = async () => {
            const extra = conflictExtraDirs.split(/[\n,，;；]+/).map((s) => s.trim()).filter(Boolean);
            return defaultSyncConflictTargets(plugin?.name, extra);
        };
        const draw = () => {
            const r = healthReport;
            const c = conflictScan;
            body.innerHTML = `
                <div class="syfe-mops__hint">检查虚拟文档树挂载路径是否仍可访问、合并挂载各来源是否齐全；并汇总局域网同步 / OneDrive 同步任务的上次运行状态与待处理冲突。</div>
                <div class="syfe-mops__actions">
                    <button class="b3-button" data-act="health-scan">${r ? "重新体检" : "开始体检"}</button>
                    <span class="syfe-mops__status" data-role="health-status">${r ? `${r.mounts.length} 个挂载 · ${r.sync.length} 个同步任务 · 需注意 ${r.mounts.filter((m) => m.state === "missing" || m.state === "partial").length + r.sync.filter((s) => s.state === "warn").length} 项` : "尚未体检"}</span>
                </div>
                ${r ? `
                    <div class="syfe-mops__section">虚拟文档树挂载（${r.mounts.length}）</div>
                    <table class="syfe-mops__table" data-role="mount-table"><thead><tr><th>名称</th><th>类型</th><th>状态</th><th>路径/说明</th></tr></thead><tbody>
                        ${r.mounts.length ? r.mounts.map((m) => `<tr><td>${esc(m.label)}</td><td>${esc(m.kind)}</td><td><span class="syfe-mops__pill syfe-mops__pill--${esc(m.state)}">${esc(mountStateLabel(m.state))}</span></td><td><span class="syfe-mops__mono" title="${esc(m.path)}">${esc(m.path)}</span><div class="syfe-mops__muted">${esc(m.detail)}</div></td></tr>`).join("") : `<tr><td colspan="4">还没有虚拟文档树挂载</td></tr>`}
                    </tbody></table>
                    <div class="syfe-mops__section">同步任务（${r.sync.length}）</div>
                    <table class="syfe-mops__table" data-role="sync-table"><thead><tr><th>任务</th><th>状态</th><th>上次运行</th><th>详情</th></tr></thead><tbody>
                        ${r.sync.length ? r.sync.map((s) => `<tr><td>${esc(s.name)}</td><td><span class="syfe-mops__pill syfe-mops__pill--${s.state === "warn" ? "missing" : s.state === "ok" ? "ok" : "off"}">${esc(syncStateLabel(s.state))}</span></td><td>${esc(formatTime(s.lastSync))}</td><td>${esc(s.detail)}</td></tr>`).join("") : `<tr><td colspan="4">还没有局域网 / OneDrive 同步任务</td></tr>`}
                    </tbody></table>
                ` : ""}
                <div class="syfe-mops__section">Syncthing / 第三方同步冲突副本（.sync-conflict-*）</div>
                <div class="syfe-mops__hint">递归扫描工作空间 /data 与插件数据目录（默认跳过 assets/history 等），也可填写额外目录（每行或逗号分隔）。清理时按修改时间保留最新版本并写回规范文件，删除其余冲突副本。</div>
                <div class="syfe-mops__actions">
                    <input class="b3-text-field fn__flex-1" data-role="conflicts-extra" value="${esc(conflictExtraDirs)}" placeholder="额外扫描目录，例如 /data/notebook-id 或 E:/sync/vault" />
                    <button class="b3-button b3-button--outline" data-act="conflicts-scan">扫描冲突副本</button>
                    <button class="b3-button" data-act="conflicts-clean" ${c && c.totalConflicts ? "" : "disabled"}>清理冲突副本</button>
                    <span class="syfe-mops__status" data-role="conflicts-status">${c ? `发现 ${c.totalConflicts} 个冲突副本（${c.groups.length} 组）${c.errors.length ? ` · ${c.errors.length} 个目录读取失败` : ""}` : "尚未扫描"}</span>
                </div>
                ${c ? (c.groups.length ? `
                    <table class="syfe-mops__table" data-role="conflicts-table"><thead><tr><th>目录</th><th>规范文件</th><th>保留版本</th><th>冲突副本</th><th>处理</th></tr></thead><tbody>
                        ${c.groups.slice(0, 80).map((g) => `<tr>
                            <td><span class="syfe-mops__mono" title="${esc(g.dir)}">${esc(g.dir)}</span></td>
                            <td><span class="syfe-mops__mono" title="${esc(g.canonicalPath)}">${esc(g.base)}</span>${g.canonicalExists ? "" : `<div class="syfe-mops__muted">规范文件不存在，将新建</div>`}</td>
                            <td><span class="syfe-mops__mono" title="${esc(g.winnerPath)}">${esc(g.winnerName)}</span><div class="syfe-mops__muted">${esc(g.needsRestore ? "较新，清理时写回规范文件" : "规范文件本身最新，仅删除副本")}</div></td>
                            <td>${g.removable.length} 个</td>
                            <td>${g.skippedReason ? `<span class="syfe-mops__muted">${esc(g.skippedReason)}</span>` : esc(formatTime(Math.max(...g.entries.map((e) => e.ms), 0)))}</td>
                        </tr>`).join("")}
                    </tbody></table>
                    ${c.groups.length > 80 ? `<div class="syfe-mops__muted">仅显示前 80 组，共 ${c.groups.length} 组</div>` : ""}
                ` : `<div class="syfe-mops__muted">未发现 .sync-conflict-* 冲突副本。</div>`) : ""}
                ${c && c.errors.length ? `<div class="syfe-mops__muted">部分目录读取失败：${esc(c.errors.slice(0, 3).join("；"))}${c.errors.length > 3 ? "…" : ""}</div>` : ""}
            `;
        };
        draw();
        actionHandler = async (act, el) => {
            if (act !== "health-scan" && act !== "conflicts-scan" && act !== "conflicts-clean") return;
            if (act === "health-scan") {
                el.setAttribute("disabled", "true");
                try {
                    healthReport = await scanMaintenanceHealth(plugin);
                    if (my === seq) draw();
                } catch (err) {
                    fail("挂载与同步体检失败", err);
                    if (my === seq) draw();
                }
                return;
            }
            const extraEl = body.querySelector('[data-role="conflicts-extra"]') as HTMLInputElement | null;
            if (extraEl) conflictExtraDirs = extraEl.value;
            if (act === "conflicts-scan") {
                el.setAttribute("disabled", "true");
                const st = body.querySelector('[data-role="conflicts-status"]') as HTMLElement | null;
                if (st) st.textContent = "正在扫描冲突副本…";
                try {
                    const targets = await conflictTargets();
                    conflictScan = await scanSyncConflictTargets(targets);
                    if (my === seq) draw();
                } catch (err) {
                    fail("扫描同步冲突副本失败", err);
                    if (my === seq) draw();
                }
                return;
            }
            let planScan = conflictScan;
            if (!planScan) {
                const targets = await conflictTargets();
                planScan = await scanSyncConflictTargets(targets);
            }
            if (!planScan.totalConflicts) {
                showMessage("未发现可清理的同步冲突副本", 3000, "info");
                conflictScan = planScan;
                if (my === seq) draw();
                return;
            }
            if (!askConfirm(`确定清理 ${planScan.totalConflicts} 个冲突副本？将按修改时间把最新版本写回规范文件，然后删除冲突副本（非文本文件若较新会跳过）。`)) return;
            el.setAttribute("disabled", "true");
            const cleanSt = body.querySelector('[data-role="conflicts-status"]') as HTMLElement | null;
            if (cleanSt) cleanSt.textContent = "正在清理冲突副本…";
            try {
                const {scan: afterScan, result} = await cleanupScannedSyncConflicts(planScan);
                conflictScan = afterScan;
                showMessage(`已清理 ${result.removed} 个冲突副本，写回 ${result.restored} 个规范文件${result.skipped ? `，跳过 ${result.skipped} 组` : ""}${result.failed ? `，失败 ${result.failed} 项` : ""}`, result.failed ? 6000 : 4500, result.failed ? "error" : "info");
                if (my === seq) draw();
            } catch (err) {
                fail("清理同步冲突副本失败", err);
                if (my === seq) draw();
            }
        };
    };

    const renderPlan = async (my: number) => {
        if (!isMaintenanceNativeAvailable()) {
            body.innerHTML = `<div class="syfe-mops__empty">保养计划需要思源桌面端。</div>`;
            return;
        }
        const data = await loadMaintenanceOps(plugin);
        if (my !== seq) return;
        const p: MaintenancePlan = data.plan;
        const taskDefs: Array<{key: keyof MaintenancePlan["tasks"]; label: string; desc: string}> = [
            {key: "backup", label: "配置快照", desc: "拍一份更新保险快照"},
            {key: "prune", label: "修剪快照", desc: "按保留上限删旧快照"},
            {key: "trash", label: "过期回收站", desc: "清理 30 天前插件回收站条目"},
            {key: "lint", label: "库巡检", desc: "统计断链/空笔记等问题（最多 500 篇）"},
            {key: "drill", label: "恢复演练", desc: "25 天未演练则复制最近快照校验"},
            {key: "space", label: "空间体检", desc: "统计占用与重复附件"},
            {key: "report", label: "写报告", desc: "输出 Markdown 报告到备份目录 reports/"},
        ];
        const draw = () => {
            const next = data.planNextAt ? formatTime(data.planNextAt) : (p.enabled ? "保存后计算" : "未启用");
            body.innerHTML = `
                <div class="syfe-mops__hint">保养计划只在桌面端后台执行；到点后等待用户至少 2 分钟无操作再跑，避免抢占前台编辑。报告写到快照目录 <code>reports/</code>。</div>
                <div class="syfe-mops__grid3">
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">计划状态</div><div class="syfe-mops__card-value" data-stat="plan-enabled">${p.enabled ? "已启用" : "未启用"}</div><div class="syfe-mops__card-sub">${esc(planLabel(p))}</div></div>
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">下次执行</div><div class="syfe-mops__card-value syfe-mops__card-value--small" data-stat="plan-next">${esc(next)}</div><div class="syfe-mops__card-sub">上次 ${esc(formatTime(data.planLastAt))}</div></div>
                    <div class="syfe-mops__card"><div class="syfe-mops__card-label">上次结果</div><div class="syfe-mops__card-value syfe-mops__card-value--small" data-stat="plan-last">${esc(data.planLastResult || "尚未运行")}</div><div class="syfe-mops__card-sub">${data.planLastReport ? `报告：${esc(data.planLastReport)}` : "无报告"}</div></div>
                </div>
                <div class="syfe-mops__form syfe-mops__form--plan">
                    <label class="syfe-mops__check"><input type="checkbox" data-field="planEnabled" ${p.enabled ? "checked" : ""} /> 启用定期保养计划</label>
                    <label class="syfe-mops__field"><span>频率</span><select class="b3-select" data-field="frequency"><option value="weekly" ${p.frequency === "weekly" ? "selected" : ""}>每周</option><option value="monthly" ${p.frequency === "monthly" ? "selected" : ""}>每月</option></select></label>
                    <label class="syfe-mops__field"><span>星期（每周）</span><select class="b3-select" data-field="weekday">${["日", "一", "二", "三", "四", "五", "六"].map((w, i) => `<option value="${i}" ${p.weekday === i ? "selected" : ""}>周${w}</option>`).join("")}</select></label>
                    <label class="syfe-mops__field"><span>日期（每月 1–28）</span><input class="b3-text-field" data-field="day" type="number" min="1" max="28" value="${p.day}" /></label>
                    <label class="syfe-mops__field"><span>小时（0–23）</span><input class="b3-text-field" data-field="hour" type="number" min="0" max="23" value="${p.hour}" /></label>
                </div>
                <div class="syfe-mops__section">执行的保养项</div>
                <div class="syfe-mops__tasks">
                    ${taskDefs.map((t) => `<label class="syfe-mops__track"><input type="checkbox" data-task="${t.key}" ${p.tasks[t.key] ? "checked" : ""} /><span><b>${esc(t.label)}</b><small>${esc(t.desc)}</small></span></label>`).join("")}
                </div>
                <div class="syfe-mops__actions">
                    <button class="b3-button" data-act="plan-save">保存计划</button>
                    <button class="b3-button b3-button--outline" data-act="plan-run">立即执行保养</button>
                    <span class="syfe-mops__status" data-role="plan-status"></span>
                </div>`;
        };
        draw();
        actionHandler = async (act, el) => {
            if (act === "plan-save") {
                const q = (name: string) => body.querySelector(`[data-field="${name}"]`) as HTMLInputElement | HTMLSelectElement | null;
                const tasks: any = {};
                body.querySelectorAll<HTMLInputElement>("[data-task]").forEach((cb) => {
                    tasks[cb.dataset.task || ""] = cb.checked;
                });
                const plan = sanitizePlan({
                    enabled: (q("planEnabled") as HTMLInputElement | null)?.checked === true,
                    frequency: q("frequency")?.value === "monthly" ? "monthly" : "weekly",
                    weekday: Number(q("weekday")?.value || 0),
                    day: Number(q("day")?.value || 1),
                    hour: Number(q("hour")?.value || 3),
                    tasks,
                });
                await updateMaintenanceOps(plugin, {
                    plan,
                    planNextAt: plan.enabled ? nextPlanRun(plan, Date.now()) : undefined,
                });
                showMessage(`保养计划已保存：${planLabel(plan)}`, 3500, "info");
                await renderCurrent();
                return;
            }
            if (act === "plan-run") {
                el.setAttribute("disabled", "true");
                const statusEl = body.querySelector('[data-role="plan-status"]') as HTMLElement | null;
                if (statusEl) statusEl.textContent = "正在执行保养…";
                try {
                    const res: MaintenancePlanResult = await runMaintenancePlan(plugin, true);
                    showMessage(res.failures.length ? `保养完成，${res.failures.length} 项失败：${res.failures.join("；")}` : `保养完成：${res.result}`, res.failures.length ? 6000 : 4500, res.failures.length ? "error" : "info");
                    await renderCurrent();
                } catch (err) {
                    fail("执行保养失败", err);
                    el.removeAttribute("disabled");
                    if (statusEl) statusEl.textContent = "执行失败";
                }
            }
        };
    };

    const renderCurrent = async (): Promise<void> => {
        const my = ++seq;
        setActiveTab();
        actionHandler = null;
        body.innerHTML = `<div class="syfe-mops__loading">加载中…</div>`;
        try {
            if (tab === "backup") await renderBackup(my);
            else if (tab === "space") await renderSpace(my);
            else if (tab === "dedupe") await renderDedupe(my);
            else if (tab === "health") await renderHealth(my);
            else await renderPlan(my);
        } catch (err) {
            if (my === seq) {
                body.innerHTML = `<div class="syfe-mops__empty">加载失败：${esc(err instanceof Error ? err.message : String(err))}</div>`;
            }
        }
    };

    const switchTab = async (next: MaintenanceOpsTab) => {
        tab = next;
        await renderCurrent();
    };

    dialog.element.addEventListener("click", (ev) => {
        const tabBtn = (ev.target as HTMLElement).closest("[data-tab]") as HTMLElement | null;
        if (tabBtn) {
            const next = tabBtn.dataset.tab as MaintenanceOpsTab;
            if (next && next !== tab) void switchTab(next);
            return;
        }
        const actEl = (ev.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        if (!actEl || !actionHandler) return;
        const act = actEl.dataset.act || "";
        if (!act) return;
        try {
            const ret = actionHandler(act, actEl);
            if (ret && typeof (ret as Promise<void>).catch === "function") {
                (ret as Promise<void>).catch((err) => fail("操作失败", err));
            }
        } catch (err) {
            fail("操作失败", err);
        }
    });

    void renderCurrent();
}