// 局域网同步任务管理对话框(桌面端)。
// 任务 = 本端目录 + 对端地址/共享根 + 方向 + 白/黑名单正则。
// 两个操作:预览差异(只算不动手)、立即同步(按三方比对模型执行,见 api/lan-sync.ts)。
import {Dialog, showMessage, confirm} from "siyuan";
import {attachDialogHost} from "../tabs/dialog-host-tab";
import {
    LanSyncTask,
    LanSyncReport,
    parseLanSyncTasks,
    saveLanSyncTasks,
    mergeLanSyncTaskEdits,
    lanPing,
    createLanSendPingState,
    lanSendPingStart,
    lanSendPingBindAbort,
    lanSendPingInvalidate,
    lanSendPingFinish,
    lanTaskEditPingStillApplies,
    clearSyncBaseline,
    formatLanSyncReport,
    createLanSyncConflictMergeIo,
    createLanSyncConflictMergeIoWithFs,
    lanSyncCountConflictCopyEntries,
    computeLanSyncSummaryStats,
    emptyLanSyncReport,
    bytesToBase64,
    base64ToBytes,
    lanUpdatePluginFromPeer,
    loadLanSyncVersions,
    deleteLanSyncVersion,
    clearLanSyncVersions,
    groupLanSyncVersions,
    filterLanSyncVersionGroups,
    pruneLanSyncVersionSelections,
    applyLanSyncVersionMassAction,
    restoreLanSyncVersionsBatch,
    resolveLanVersionDir,
    normalizeLanVersionEnv,
    validateLanExternalVersionCommand,
    normalizeLanCopyRangeMethod,
    normalizeLanSyncBlockPullOrder,
    normalizeLanSyncNumConnections,
    normalizeLanSyncHashers,
    normalizeLanSyncCopiers,
    parseLanSyncVersionMaxSizeMb,
    normalizeLanSyncXattrFilter,
    addLanSyncXattrFilterRule,
    buildLanSyncXattrFilterFromUi,
    describeLanSyncXattrFilterUi,
    type LanSyncXattrFilterEntry,
    type LanSyncVersionEntry,
    type LanSyncVersionGroup,
    type LanSyncVersionSelections,
    type LanSyncVersionMassAction,
} from "../api/lan-sync";
import {
    LAN_SYNC_STATE_EVENT,
    getLanSyncState,
    getLanSyncForceMode,
    getLanAutoMinutes,
    isLanTaskRunning,
    pauseLanSyncTask,
    cancelLanSyncTask,
    previewLanSync,
    reloadLanSyncStates,
    runLanSync,
    setLanSyncForceMode,
    startLanSyncLiveSync,
    type LanSyncRunState,
} from "../api/lan-sync-runtime";
import {isMobileFrontend} from "../utils/platform";
import {validateSyncRuleText} from "../utils/sync-path-filter";
import {applyDeviceRoot, deviceLocalRoot, otherPlatformRoot, rootScopeTitle} from "../utils/sync-root";
import {MOBILE_MIRROR_BASE} from "../utils/device-mirror";
import {DEFAULT_SYNC_EXCLUDE_RULES} from "../utils/sync-defaults";
import {openLanIgnoredDeletesDialog} from "./lan-sync-ignored-deletes-dialog";
import {getLanDiscoverySettings, lanDiscoverySupported, listLanPeers, parseLanConnectionString, startLanDiscovery, normalizeLanAllowedRemoteNets, formatLanHostForUrl, formatLanHostForDisplay} from "../api/lan-sync-discovery";
import {attachLegacyTaskProfiles, createSyncProfileInteractive, editSyncProfileInteractive, fillSyncProfileSelect, loadSyncProfiles, persistSyncProfiles} from "./sync-scope-profile";
import {openLanPairingDialog, parseLanScannedQrPayload, pickAndDecodeLanQrImage} from "./lan-sync-pairing-dialog";
import {openSyncScopeTreeDialog} from "./sync-scope-tree-dialog";
import {openSyncConflictMergeDialog} from "./sync-conflict-merge-dialog";
import {parseConflictCopyEntry} from "../utils/sync-conflict-merge";
import {lanEncryptionSupported} from "../api/lan-sync-crypto";
import {normalizeLanCollabPollMs} from "../api/lan-sync-collab";
import {formatLanFileSize, lanUntrustedLinkConflictForTask, normalizeLanCompression, normalizeLanGroupName, untrustedLanLinkForTask} from "../utils/lan-links";
import {lanScanAbort0937ChecksForTest, scanLanSyncServer} from "../utils/lan-auto-switch";
import {isSharedStorageBridgeAvailable} from "../api/shared-storage";
import {openSharedStorageDialog} from "./shared-storage-dialog";
import {
    applyLanSyncConfigBackup,
    buildLanSyncSupportBundle,
    encryptLanSyncConfigBackup,
    serializeLanSyncConfigBackup,
} from "../api/lan-sync-diagnostics";
import {
    buildLanFolderStatusSnapshot,
    formatLanFolderStatusBrief,
    formatLanFolderStatusReportLines,
    formatLanFolderStatusSummaryDetail,
    summarizeLanFolderStatus,
    recordLanFolderStatus,
    getLanFolderStatusSnapshot,
    clearLanFolderStatusSnapshots,
} from "../api/lan-sync-folder-status";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function newTaskId(): string {
    return "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export const LAN_SYNC_REVERT_BASE_TITLE = "参考 Receive Only 的「Revert local changes」：丢弃本机修改/新增/删除，把本机恢复为远端版本；不会生成冲突副本，被移除的本机新增文件会进插件回收站（开启版本保留时先归档）";

export interface LanSyncRevertActionState {
    visible: boolean;
    disabled: boolean;
    reason: "not-receive-only" | "no-task" | "running" | "syncing" | "paused" | "no-local-changes" | "ready";
    protectedCount: number;
    title: string;
}

/**
 * 0.6.628 参考 Syncthing c8c38f735：仅拉取任务的「还原本地更改」只在任务空闲且存在
 * 本机保护改动（修改/新增/删除）时启用；忙碌、暂停或未检测到保护改动时保留入口但禁用并说明原因，
 * 避免用户反复点击后没有可见结果。
 */
export function resolveLanSyncRevertAction(input: {
    direction?: string;
    currentId?: string;
    running?: boolean;
    syncing?: boolean;
    paused?: boolean;
    summary?: Partial<NonNullable<LanSyncRunState["summary"]>> | null;
}): LanSyncRevertActionState {
    const visible = String(input?.direction || "") === "pull";
    const cleanCount = (value: unknown): number => {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    const summary = input?.summary;
    const protectedCount = cleanCount(summary?.localChanges)
        + cleanCount(summary?.localAdditions)
        + cleanCount(summary?.localDeletions);
    if (!visible) {
        return {visible: false, disabled: true, reason: "not-receive-only", protectedCount, title: LAN_SYNC_REVERT_BASE_TITLE};
    }
    if (!input?.currentId) {
        return {
            visible: true, disabled: true, reason: "no-task", protectedCount,
            title: "请先选择或保存一个仅拉取任务，再使用还原本地更改",
        };
    }
    if (input?.running) {
        return {
            visible: true, disabled: true, reason: "running", protectedCount,
            title: "同步进行中，完成后再还原本地更改",
        };
    }
    if (input?.syncing) {
        return {
            visible: true, disabled: true, reason: "syncing", protectedCount,
            title: "当前正在执行其他任务操作，请稍后再还原本地更改",
        };
    }
    if (input?.paused) {
        return {
            visible: true, disabled: true, reason: "paused", protectedCount,
            title: "任务已暂停，请先继续完成或取消当前同步后再还原本地更改",
        };
    }
    if (protectedCount <= 0) {
        return {
            visible: true, disabled: true, reason: "no-local-changes", protectedCount,
            title: "当前未检测到仅拉取保护的本机改动；可先点击「立即同步」或「预览差异」检测最新改动，再还原本地更改",
        };
    }
    return {
        visible: true, disabled: false, reason: "ready", protectedCount,
        title: `${LAN_SYNC_REVERT_BASE_TITLE}（当前检测到 ${protectedCount} 项本机保护改动）`,
    };
}

/** 0.6.628 自检：还原本地更改按钮的可见/禁用/原因/计数与标题（参考 Syncthing c8c38f735）。 */
export function lanSyncRevertAction0628ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    const ready = resolveLanSyncRevertAction({
        direction: "pull", currentId: "t1", summary: {localChanges: 2, localAdditions: 1, localDeletions: 1},
    });
    add("idle_with_protected_changes_ready",
        ready.visible && !ready.disabled && ready.reason === "ready" && ready.protectedCount === 4
        && ready.title.includes("Revert local changes") && ready.title.includes("4 项"),
        ready);
    const zero = resolveLanSyncRevertAction({
        direction: "pull", currentId: "t1", summary: {localChanges: 0, localAdditions: 0, localDeletions: 0},
    });
    add("idle_zero_changes_disabled",
        zero.visible && zero.disabled && zero.reason === "no-local-changes" && zero.protectedCount === 0
        && zero.title.includes("未检测到仅拉取保护"),
        zero);
    const missing = resolveLanSyncRevertAction({direction: "pull", currentId: "t1"});
    add("missing_summary_disabled",
        missing.visible && missing.disabled && missing.reason === "no-local-changes" && missing.protectedCount === 0,
        missing);
    const running = resolveLanSyncRevertAction({
        direction: "pull", currentId: "t1", running: true, summary: {localChanges: 1},
    });
    add("running_disabled_with_reason",
        running.visible && running.disabled && running.reason === "running" && running.title.includes("同步进行中"),
        running);
    const syncing = resolveLanSyncRevertAction({
        direction: "pull", currentId: "t1", syncing: true, summary: {localAdditions: 1},
    });
    add("syncing_disabled_with_reason",
        syncing.visible && syncing.disabled && syncing.reason === "syncing" && syncing.title.includes("其他任务操作"),
        syncing);
    const paused = resolveLanSyncRevertAction({
        direction: "pull", currentId: "t1", paused: true, summary: {localDeletions: 1},
    });
    add("paused_disabled_with_reason",
        paused.visible && paused.disabled && paused.reason === "paused" && paused.title.includes("已暂停"),
        paused);
    const noTask = resolveLanSyncRevertAction({direction: "pull", currentId: "", summary: {localChanges: 1}});
    add("no_task_disabled", noTask.visible && noTask.disabled && noTask.reason === "no-task", noTask);
    const both = resolveLanSyncRevertAction({direction: "both", currentId: "t1", summary: {localChanges: 1}});
    const push = resolveLanSyncRevertAction({direction: "push", currentId: "t1", summary: {localChanges: 1}});
    add("non_receive_only_hidden",
        !both.visible && both.disabled && both.reason === "not-receive-only"
        && !push.visible && push.disabled && push.reason === "not-receive-only",
        {both, push});
    const sanitized = resolveLanSyncRevertAction({
        direction: "pull", currentId: "t1", summary: {localChanges: -3, localAdditions: NaN, localDeletions: 2.9},
    });
    add("count_sanitized",
        sanitized.visible && !sanitized.disabled && sanitized.reason === "ready" && sanitized.protectedCount === 2,
        sanitized);
    const single = resolveLanSyncRevertAction({
        direction: "pull", currentId: "t1", summary: {localDeletions: 1},
    });
    add("single_deletion_ready",
        single.visible && !single.disabled && single.reason === "ready" && single.protectedCount === 1
        && single.title.includes("1 项"),
        single);
    return {ok: checks.every(c => c.pass), checks};
}

/**
 * 0.6.629 参考 Syncthing ab9b11749：同步令牌、连接串、隧道令牌等秘密输入框禁用浏览器自动填充、
 * 拼写检查、自动纠错与首字母大写，避免令牌被保存为表单历史或提交到云端输入辅助。
 */
export function hardenLanSecretInputAutofill(input: HTMLInputElement): void {
    input.setAttribute("autocomplete", "off");
    input.setAttribute("autocorrect", "off");
    input.setAttribute("autocapitalize", "off");
    input.setAttribute("spellcheck", "false");
    input.setAttribute("data-lan-secret-input", "1");
}

/** 0.6.629 自检：秘密输入框自动填充/拼写检查等属性（参考 Syncthing ab9b11749）。 */
export function lanSecretAutofill0629ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    const input = document.createElement("input");
    input.type = "text";
    input.value = "tok-0629-keep";
    hardenLanSecretInputAutofill(input);
    add("autocomplete_off", input.getAttribute("autocomplete") === "off", {value: input.getAttribute("autocomplete")});
    add("spellcheck_false", input.getAttribute("spellcheck") === "false" && input.spellcheck === false, {value: input.getAttribute("spellcheck")});
    add("autocapitalize_off", input.getAttribute("autocapitalize") === "off", {value: input.getAttribute("autocapitalize")});
    add("autocorrect_off", input.getAttribute("autocorrect") === "off", {value: input.getAttribute("autocorrect")});
    add("secret_marker_set", input.getAttribute("data-lan-secret-input") === "1", {value: input.getAttribute("data-lan-secret-input")});
    add("value_preserved", input.value === "tok-0629-keep", {value: input.value});
    return {ok: checks.every(c => c.pass), checks};
}

/**
 * 备份密码显示/隐藏切换（参考 Syncthing Android 9995624e PasswordPreference）：
 * 同步按钮文案、title、aria-label 与 aria-pressed，保持输入框已填密码不变。
 */
export function syncLanPasswordVisibilityToggle(
    input: {type: string},
    button: {textContent: string | null; title: string; setAttribute(name: string, value: string): void},
    label = "密码",
): boolean {
    const visible = input.type !== "password";
    const action = visible ? `隐藏${label}` : `显示${label}`;
    button.textContent = visible ? "隐藏" : "显示";
    button.title = action;
    button.setAttribute("aria-pressed", visible ? "true" : "false");
    button.setAttribute("aria-label", action);
    return visible;
}

/** 切换密码输入框明文/密文显示并同步按钮状态，返回切换后的可见状态。 */
export function toggleLanPasswordVisibility(
    input: {type: string},
    button: {textContent: string | null; title: string; setAttribute(name: string, value: string): void},
    label = "密码",
): boolean {
    input.type = input.type === "password" ? "text" : "password";
    return syncLanPasswordVisibilityToggle(input, button, label);
}

/** 绑定密码输入框与显示/隐藏按钮：初始保持密文，点击切换且不清空输入内容。 */
export function bindLanPasswordVisibilityToggle(input: HTMLInputElement, button: HTMLButtonElement, label = "密码"): void {
    syncLanPasswordVisibilityToggle(input, button, label);
    button.addEventListener("click", () => {
        toggleLanPasswordVisibility(input, button, label);
    });
}

/** 0.6.618 自检：备份密码显示/隐藏状态、文案、无障碍属性、输入值保持与多个控件互不影响（参考 Syncthing Android 9995624e）。 */
export function lanBackupPasswordVisibility0618ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    const makeButton = (): {btn: any; click: () => void} => {
        const attrs: Record<string, string> = {};
        const listeners: Array<(ev?: any) => void> = [];
        const btn: any = {
            textContent: "",
            title: "",
            setAttribute: (name: string, value: string): void => { attrs[name] = String(value); },
            getAttribute: (name: string): string | null => attrs[name] ?? null,
            addEventListener: (type: string, fn: (ev?: any) => void): void => {
                if (type === "click" && typeof fn === "function") listeners.push(fn);
            },
        };
        return {btn, click: (): void => { for (const fn of listeners.slice()) fn({type: "click"}); }};
    };
    const makeInput = (type = "password", value = "s3cret-备份密码"): any => ({type, value});
    const a = makeButton();
    const inputA = makeInput();
    bindLanPasswordVisibilityToggle(inputA, a.btn, "备份密码");
    add("initial_masked",
        inputA.type === "password" && a.btn.textContent === "显示"
        && a.btn.getAttribute("aria-pressed") === "false"
        && a.btn.getAttribute("aria-label") === "显示备份密码"
        && a.btn.title === "显示备份密码",
        {type: inputA.type, text: a.btn.textContent, title: a.btn.title, pressed: a.btn.getAttribute("aria-pressed")});
    a.click();
    add("click_shows_plaintext",
        inputA.type === "text" && a.btn.textContent === "隐藏"
        && a.btn.getAttribute("aria-pressed") === "true"
        && a.btn.getAttribute("aria-label") === "隐藏备份密码"
        && a.btn.title === "隐藏备份密码",
        {type: inputA.type, text: a.btn.textContent, title: a.btn.title, pressed: a.btn.getAttribute("aria-pressed")});
    add("value_preserved", inputA.value === "s3cret-备份密码", {value: inputA.value});
    a.click();
    add("click_hides_again",
        inputA.type === "password" && a.btn.textContent === "显示"
        && a.btn.getAttribute("aria-pressed") === "false"
        && a.btn.getAttribute("aria-label") === "显示备份密码",
        {type: inputA.type, text: a.btn.textContent, pressed: a.btn.getAttribute("aria-pressed")});
    const b = makeButton();
    const inputB = makeInput();
    bindLanPasswordVisibilityToggle(inputB, b.btn, "备份密码");
    a.click();
    b.click();
    add("independent_controls",
        inputA.type === "text" && a.btn.textContent === "隐藏" && a.btn.getAttribute("aria-pressed") === "true"
        && inputB.type === "text" && b.btn.textContent === "隐藏" && b.btn.getAttribute("aria-pressed") === "true",
        {aType: inputA.type, bType: inputB.type});
    const toggledBack = toggleLanPasswordVisibility(inputA, a.btn, "备份密码");
    const afterHideType = inputA.type;
    const toggledShown = toggleLanPasswordVisibility(inputA, a.btn, "备份密码");
    add("toggle_helper_return_value",
        toggledBack === false && afterHideType === "password" && toggledShown === true && inputA.type === "text",
        {toggledBack, afterHideType, toggledShown, type: inputA.type});
    const c = makeButton();
    const inputC = makeInput();
    bindLanPasswordVisibilityToggle(inputC, c.btn, "备份密码");
    toggleLanPasswordVisibility(inputC, c.btn, "备份密码");
    toggleLanPasswordVisibility(inputC, c.btn, "备份密码");
    add("label_tracks_state",
        c.btn.textContent === "显示" && c.btn.title === "显示备份密码"
        && c.btn.getAttribute("aria-label") === "显示备份密码"
        && c.btn.getAttribute("aria-pressed") === "false",
        {text: c.btn.textContent, title: c.btn.title});
    return {ok: checks.every(c2 => c2.pass), checks};
}

/** 从同步报告的「原路径 → 冲突副本路径」列表中去重并过滤不可解析条目。 */
export function collectLanSyncConflictMergeEntries(report: Pick<LanSyncReport, "conflictCopies"> | null | undefined): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of report?.conflictCopies || []) {
        const entry = String(raw ?? "").trim();
        if (!entry || seen.has(entry)) continue;
        if (!parseConflictCopyEntry(entry)) continue;
        seen.add(entry);
        out.push(entry);
    }
    return out;
}

export type LanSyncConflictMergeReason = "no-conflicts" | "no-task" | "syncing" | "running" | "ready";

export interface LanSyncConflictMergeActionState {
    visible: boolean;
    disabled: boolean;
    reason: LanSyncConflictMergeReason;
    count: number;
    title: string;
}

/** 局域网同步报告区「解决冲突…」按钮状态：只有本轮存在冲突副本时出现；同步中或无任务时保留入口但禁用。 */
export function resolveLanSyncConflictMergeAction(input: {
    entries?: string[] | null;
    hasTask?: boolean;
    running?: boolean;
    syncing?: boolean;
}): LanSyncConflictMergeActionState {
    const cleaned = Array.isArray(input?.entries)
        ? Array.from(new Set(input.entries.map(v => String(v ?? "").trim()).filter(Boolean)))
        : [];
    const count = cleaned.length;
    if (count <= 0) {
        return {
            visible: false, disabled: true, reason: "no-conflicts", count: 0,
            title: "本轮同步没有可合并的冲突副本",
        };
    }
    if (!input?.hasTask) {
        return {
            visible: true, disabled: true, reason: "no-task", count,
            title: `请先选择或保存同步任务，再解决冲突副本（${count} 项）`,
        };
    }
    if (input?.running) {
        return {
            visible: true, disabled: true, reason: "running", count,
            title: `任务正在同步，完成后再解决冲突副本（${count} 项）`,
        };
    }
    if (input?.syncing) {
        return {
            visible: true, disabled: true, reason: "syncing", count,
            title: `当前正在执行其他任务操作，完成后再解决冲突副本（${count} 项）`,
        };
    }
    return {
        visible: true, disabled: false, reason: "ready", count,
        title: `逐块比较本地与冲突副本并合并到原文件，保存后删除已处理的冲突副本（${count} 项）`,
    };
}

/** 0.6.852 自检：历史冲突副本发现统计、文件夹状态展示与局域网冲突合并入口/IO 适配。 */
export async function lanSyncConflictCopiesMerge0852ForTest(): Promise<{ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>}> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    const local = {
        "notes/a.md": {size: 1},
        "notes/a（冲突副本 2026-01-01 1200）.md": {size: 2},
        "notes/b.sync-conflict-20260101-120000-ABCDEF.md": {size: 3},
        "dir/sub/c（冲突副本 2026-01-01 1200 2）.md": {size: 4},
        "docs（冲突副本 2026-01-01 1200）/one.md": {size: 5},
        "docs（冲突副本 2026-01-01 1200）/sub/two.md": {size: 6},
        "notes/plain（冲突副本）.md": {size: 7},
    };
    try {
        const counted = lanSyncCountConflictCopyEntries(local);
        const countedArray = lanSyncCountConflictCopyEntries(["x.md", "x.sync-conflict-20260101-120000-ABCDEF.md", "d（冲突副本 2026）/a.md", "d（冲突副本 2026）/b.md"]);
        add("count_conflict_copy_entries", counted === 4 && countedArray === 2 && lanSyncCountConflictCopyEntries({}) === 0, {counted, countedArray});

        const stats = computeLanSyncSummaryStats(local, {}, ["notes/a.md"], 0);
        const statsReport = emptyLanSyncReport();
        statsReport.stats = stats;
        const statsText = formatLanSyncReport(statsReport);
        add("summary_stats_and_report_include_conflict_copies", stats.conflictCopies === 4 && stats.localFiles === 7 && statsText.includes("冲突副本 4 个"), {conflictCopies: stats.conflictCopies, hasLine: statsText.includes("冲突副本 4 个")});

        const replay = emptyLanSyncReport();
        const entryA = "notes/a.md → notes/a（冲突副本 2026-01-01 1200）.md";
        const entryB = "notes/b.md -> notes/b.sync-conflict-20260101-120000-ABCDEF.md";
        replay.conflictCopies = [entryA, entryA, "bad entry", entryB, "  "];
        const collected = collectLanSyncConflictMergeEntries(replay);
        add("collect_conflict_merge_entries_dedupes_and_filters", collected.length === 2 && collected[0] === entryA && collected[1] === entryB, collected);

        const hidden = resolveLanSyncConflictMergeAction({entries: [], hasTask: true});
        const noTask = resolveLanSyncConflictMergeAction({entries: collected, hasTask: false});
        const runningAction = resolveLanSyncConflictMergeAction({entries: collected, hasTask: true, running: true});
        const syncingAction = resolveLanSyncConflictMergeAction({entries: collected, hasTask: true, syncing: true});
        const ready = resolveLanSyncConflictMergeAction({entries: [...collected, entryA, " "], hasTask: true});
        add("conflict_merge_action_states",
            !hidden.visible && hidden.disabled && hidden.reason === "no-conflicts"
            && noTask.visible && noTask.disabled && noTask.reason === "no-task"
            && runningAction.visible && runningAction.disabled && runningAction.reason === "running"
            && syncingAction.visible && syncingAction.disabled && syncingAction.reason === "syncing"
            && ready.visible && !ready.disabled && ready.reason === "ready" && ready.count === 2 && ready.title.includes("2 项"),
            {hidden: hidden.reason, noTask: noTask.reason, running: runningAction.reason, syncing: syncingAction.reason, ready});

        const T0 = 1_800_000_000_000;
        const task = {id: "t-0852-folder", name: "冲突副本统计", direction: "both" as const, remoteUrl: "http://127.0.0.1:39199", paused: false, localRoot: "E:\\Notes"};
        const snap = buildLanFolderStatusSnapshot({task, stats, plan: [], preview: false, phase: "done", trigger: "manual", now: T0});
        const brief = formatLanFolderStatusBrief(snap);
        const lines = formatLanFolderStatusReportLines([snap]).join("\n");
        const summary = summarizeLanFolderStatus([snap]);
        const detail = formatLanFolderStatusSummaryDetail(summary);
        let persistedOk = false;
        try {
            clearLanFolderStatusSnapshots(task.id);
            recordLanFolderStatus({task, stats, plan: [], preview: true, phase: "done", trigger: "manual", now: T0});
            persistedOk = getLanFolderStatusSnapshot(task.id)?.conflictCopies === 4;
        } finally {
            clearLanFolderStatusSnapshots(task.id);
        }
        add("folder_status_reports_conflict_copies",
            snap.conflictCopies === 4 && brief.includes("冲突副本 4 个") && lines.includes("冲突副本 4 个")
            && summary.withConflictCopies === 1 && detail.includes("有冲突副本 1") && persistedOk,
            {conflictCopies: snap.conflictCopies, brief, persistedOk});

        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const makeFakeFs = (initial: Record<string, string>, options?: {writeBytes?: boolean; remove?: boolean}) => {
            const files = new Map<string, string>(Object.entries(initial));
            const calls: string[] = [];
            const fake: any = {
                async read(root: string, rel: string) {
                    calls.push(`read:${root}:${rel}`);
                    if (!files.has(rel)) throw new Error(`ENOENT:${rel}`);
                    const bytes = enc.encode(files.get(rel)!);
                    return {dataBase64: bytesToBase64(bytes), size: bytes.length};
                },
                async write(root: string, rel: string, dataBase64: string) {
                    calls.push(`write:${root}:${rel}`);
                    files.set(rel, dec.decode(base64ToBytes(dataBase64)));
                },
            };
            if (options?.writeBytes !== false) {
                fake.writeBytes = async (root: string, rel: string, data: Uint8Array) => {
                    calls.push(`writeBytes:${root}:${rel}`);
                    files.set(rel, dec.decode(data));
                };
            }
            if (options?.remove !== false) {
                fake.remove = async (root: string, rel: string) => {
                    calls.push(`remove:${root}:${rel}`);
                    files.delete(rel);
                };
            }
            return {fake, files, calls};
        };

        const copyRel = "orig（冲突副本 2026-01-01 1200）.md";
        const f1 = makeFakeFs({"orig.md": "L1\nL2\n", [copyRel]: "L1\nR2\n"});
        const io1 = createLanSyncConflictMergeIoWithFs(f1.fake, "root");
        const localText = await io1.read("orig.md");
        const copyText = await io1.read(copyRel);
        await io1.write("orig.md", `${localText}R2\n`);
        const mergedText = await io1.read("orig.md");
        await io1.remove(copyRel);
        add("io_bytes_roundtrip_read_write_remove",
            localText === "L1\nL2\n" && copyText === "L1\nR2\n" && mergedText === "L1\nL2\nR2\n"
            && !f1.files.has(copyRel) && f1.files.get("orig.md") === "L1\nL2\nR2\n"
            && f1.calls.some(c => c.startsWith("writeBytes:root:orig.md"))
            && f1.calls.some(c => c.startsWith("remove:root:")),
            {localText, copyText, mergedText, calls: f1.calls});

        const f2 = makeFakeFs({"a.md": "OLD"}, {writeBytes: false});
        const io2 = createLanSyncConflictMergeIoWithFs(f2.fake, "root");
        await io2.write("a.md", "MERGED");
        add("io_falls_back_to_base64_write",
            f2.files.get("a.md") === "MERGED"
            && f2.calls.some(c => c === "write:root:a.md")
            && !f2.calls.some(c => c.startsWith("writeBytes:")),
            f2.calls);

        const f3 = makeFakeFs({"a.md": "OLD"}, {writeBytes: false, remove: false});
        let noRemoveErr = "";
        try {
            await createLanSyncConflictMergeIoWithFs(f3.fake, "root").remove("a.md");
        } catch (e) {
            noRemoveErr = String((e as Error)?.message || e);
        }
        const emptyBuilt = createLanSyncConflictMergeIo({localRoot: ""} as any);
        add("io_missing_remove_and_missing_root_errors",
            /不支持删除冲突副本/.test(noRemoveErr) && f3.files.has("a.md")
            && emptyBuilt.io === null && /未找到本端同步目录/.test(String(emptyBuilt.error || "")),
            {noRemoveErr, emptyError: emptyBuilt.error});
    } catch (e: any) {
        add("pure_harness_exception", false, String(e?.stack || e));
    }
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.937：自动搜索同网段地址的结果只在请求仍为当前且弹窗仍连接时应用。 */
export function lanSyncAutoSwitchShouldApply(
    controller: AbortController | null | undefined,
    active: AbortController | null | undefined,
    connected: boolean,
): boolean {
    return !!controller && !controller.signal.aborted && active === controller && connected === true;
}

/** 0.6.937 自检：同网段扫描取消与对话请求归属判定。 */
export async function lanSyncAutoSwitchAbort0937ForTest(): Promise<{ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>}> {
    const checks = await lanScanAbort0937ChecksForTest();
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    try {
        const current = new AbortController();
        const stale = new AbortController();
        add("dialog_auto_switch_accepts_current_connected_request",
            lanSyncAutoSwitchShouldApply(current, current, true) === true);
        const aborted = new AbortController();
        aborted.abort();
        const rejected = lanSyncAutoSwitchShouldApply(aborted, aborted, true) === false
            && lanSyncAutoSwitchShouldApply(current, stale, true) === false
            && lanSyncAutoSwitchShouldApply(current, current, false) === false
            && lanSyncAutoSwitchShouldApply(null, current, true) === false;
        add("dialog_auto_switch_rejects_aborted_stale_disconnected_or_missing", rejected);
    } catch (e: any) {
        add("unexpected_error", false, String(e?.stack || e));
    }
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanSyncDialog(plugin: any): Dialog {
    // 移动端也可作为客户端:本端目录须为 /data/... 内核路径(文件走内核 API 读写),
    // 对端地址填桌面端服务端(http://桌面机IP:39099)。服务端本身仅桌面端可开。
    let tasks: LanSyncTask[] = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    let currentId: string = tasks[0]?.id || "";
    let syncProfiles = loadSyncProfiles(plugin);
    let legacyProfilesDirty = attachLegacyTaskProfiles(syncProfiles.profiles, tasks);
    let syncing = false;
    // 0.6.925：任务编辑「测试连接」的在途状态与取消控制器；切换任务或修改连接目标时作废旧请求并中止底层请求。
    const taskPingState = createLanSendPingState();
    const invalidateTaskPing = (): boolean => lanSendPingInvalidate(taskPingState);
    // 0.6.937：自动搜索同网段地址的在途扫描控制器；关闭对话框时立即中止。
    let autoSwitchAbort: AbortController | null = null;
    const cancelAutoSwitch = (): void => {
        const prev = autoSwitchAbort;
        autoSwitchAbort = null;
        try { prev?.abort(); } catch { /* 忽略 */ }
    };

    const dialog = new Dialog({
        title: "局域网同步",
        width: "720px",
        height: "560px",
        destroyCallback: () => {
            try { invalidateTaskPing(); } catch { /* 忽略 */ }
            cancelAutoSwitch();
        },
        content: `
            <div class="b3-dialog__content syfe-lansync">
                <div class="syfe-lansync__layout">
                    <div class="syfe-lansync__side">
                        <div class="syfe-lansync__tasks" id="syfe-ls-tasks"></div>
                        <div class="syfe-lansync__side-actions">
                            <button class="b3-button b3-button--text" id="syfe-ls-new">新建任务</button>
                            <button class="b3-button b3-button--text" id="syfe-ls-del">删除任务</button>
                        </div>
                        <div class="syfe-lansync__side-actions" style="padding-top:4px">
                            <select class="b3-select" id="syfe-ls-force-mode" title="全局强制启动/停止自动与实时同步（对应安卓端强制开关；手动「立即同步」不受影响）" style="width:100%">
                                <option value="">自动同步：按任务条件</option>
                                <option value="force-start">强制启动（忽略运行条件）</option>
                                <option value="force-stop">强制停止自动同步</option>
                            </select>
                        </div>
                    </div>
                    <div class="syfe-lansync__main">
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>名称</span><input class="b3-text-field" id="syfe-ls-name" /></div>
                            <div class="syfe-gitrepo__field"><span>分组</span><input class="b3-text-field" id="syfe-ls-group" placeholder="可选：任务分组标签（参考 FolderConfiguration.Group）" /></div>
                            <div class="syfe-gitrepo__field"><span>本端目录</span><input class="b3-text-field" id="syfe-ls-root" placeholder="移动端:/data/笔记、/external 或 shared://Download/SiYuan;桌面端:/data/笔记 或 E:\\Notes" style="flex:1" /><button class="b3-button b3-button--outline" id="syfe-ls-root-shared" style="display:none" title="选择 Android 共享文件夹(下载目录等)作为本端目录">共享文件夹…</button></div>
                            <div class="syfe-gitrepo__field"><span></span><span class="syfe-lansync__hint" id="syfe-ls-root-scope"></span></div>
                            <div class="syfe-gitrepo__field"><span>对端地址</span><input class="b3-text-field" id="syfe-ls-url" placeholder="http://192.168.1.20:39099" /></div>
                            <div class="syfe-gitrepo__field">
                                <span>连接串</span>
                                <input class="b3-text-field" id="syfe-ls-conn" placeholder="粘贴 syfe-lan://192.168.1.20:39099?token=..." style="flex:1" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" data-lan-secret-input="1" />
                                <button class="b3-button b3-button--text" id="syfe-ls-conn-apply">应用</button>
                                <button class="b3-button b3-button--text" id="syfe-ls-conn-qr">二维码</button>
                                <button class="b3-button b3-button--text" id="syfe-ls-conn-scan" title="选择二维码图片（连接串、地址或设备 ID 二维码）并识别填入">识图</button>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>发现设备</span>
                                <button class="b3-button b3-button--outline" id="syfe-ls-scan">扫描同网段设备</button>
                                <button class="b3-button b3-button--outline" id="syfe-ls-autoswitch" title="旧地址连不上时，在当前网段搜索同一令牌的同步服务并填入新地址">自动搜索地址</button>
                                <span class="syfe-lansync__hint" id="syfe-ls-scan-state"></span>
                            </div>
                            <div class="syfe-gitrepo__field"><span>对端令牌</span><input class="b3-text-field" id="syfe-ls-token" placeholder="空 = 用本机令牌" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" data-lan-secret-input="1" /></div>
                            <div class="syfe-gitrepo__field">
                                <span>方向</span>
                                <select class="b3-select" id="syfe-ls-dir">
                                    <option value="both">双向</option>
                                    <option value="push">仅推送</option>
                                    <option value="pull">仅拉取</option>
                                </select>
                                <select class="b3-select" id="syfe-ls-remote-root" title="对端共享根(测试连接后选择)"></select>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>自动同步</span>
                                <input class="b3-text-field" id="syfe-ls-auto" type="number" min="0" step="1" placeholder="0 = 跟随全局(默认 1 分钟);单位分钟" title="桌面端开启实时同步后自动轮询会自动关闭;关闭实时同步后恢复此间隔" />
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>实时同步</span>
                                <label class="syfe-lansync__check" title="桌面端监听本机目录并接收对端 WebSocket 通知；移动端主要接收对端通知，本机改动建议配合自动同步间隔">
                                    <input id="syfe-ls-live" type="checkbox" checked />
                                    本机或对端变化后自动同步（默认开启；桌面端开启后自动轮询自动关闭；移动端为对端实时推送）
                                </label>
                                <label class="syfe-lansync__check" title="参考 FSWatcherEnabled：关闭后不再用 fs.watch 监听本机目录变化，仍接收对端实时通知；本机改动由自动同步间隔或定时重扫发现（移动端无本机监听）">
                                    <input id="syfe-ls-fswatch" type="checkbox" checked />
                                    监听本机目录变化（关闭后仍接收对端实时通知，本机改动靠自动同步或定时重扫）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>实时协作</span>
                                <label class="syfe-lansync__check" title="打开任务范围内的 Markdown/文本文件时接入 CRDT 实时合并；两端可同时编辑同一篇笔记，操作按字符合并而不是整文件互相覆盖。对端也需使用 0.6.255+ 并勾选同一任务">
                                    <input id="syfe-ls-collab" type="checkbox" />
                                    启用 CRDT 实时协作（打开的文本笔记与对端边写边合并）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>协作轮询</span>
                                <input class="b3-text-field" id="syfe-ls-collab-poll" type="number" min="200" max="10000" step="1" placeholder="空 = 默认 800 毫秒（范围 200~10000）" title="实时协作会话向对端增量拉取操作的轮询间隔（毫秒）；空/0 使用默认 800 毫秒，范围 200~10000，超出会钳制到边界，小数四舍五入" />
                                <span class="syfe-lansync__hint">增量拉取间隔，默认 800ms，范围 200~10000</span>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>未下载文件</span>
                                <label class="syfe-lansync__check" title="开启后，扫描本端目录与共享根清单时跳过 Windows 云盘未下载的占位文件（FILE_ATTRIBUTE_OFFLINE / RECALL_ON_OPEN / RECALL_ON_DATA_ACCESS，如百度同步盘中尚未下载的文件、OneDrive 仅在线文件）：不读取也不上传、不因对端有同名文件而拉取覆盖，保留原基线；在本机下载完成后自动恢复参与同步。仅 Windows 桌面端本机目录生效">
                                    <input id="syfe-ls-skip-cloud-placeholders" type="checkbox" />
                                    跳过云盘未下载的占位文件（如百度同步盘，不读取、不上传、不拉取）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>权限位</span>
                                <label class="syfe-lansync__check" title="参考 IgnorePerms：开启后扫描、比对和推送时不携带 POSIX 权限位，拉取/接收写入时不应用对端权限位，本机保持现有权限，权限位变化也不再触发同步；仅桌面原生 Linux/macOS 参与权限同步，Windows、移动端与不支持 chmod 的环境自动忽略">
                                    <input id="syfe-ls-ignore-permissions" type="checkbox" />
                                    忽略权限位（不比较、不同步、不应用远端权限）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>属主继承</span>
                                <label class="syfe-lansync__check" title="参考 CopyOwnershipFromParent：开启后，拉取写入时新建的各级父目录与落盘文件会尽量沿用其父目录的 POSIX 用户/组属主（chown）。仅 Linux/macOS 桌面端本机目录生效；Windows、移动端或权限不足时自动忽略，不影响内容同步">
                                    <input id="syfe-ls-copy-ownership" type="checkbox" />
                                    新建目录与文件沿用父目录属主（仅 Linux/macOS 桌面端生效）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>跨设备属主</span>
                                <label class="syfe-lansync__check" title="参考 SyncOwnership：开启后，扫描本机文件时携带 POSIX 属主/属组元数据，写入/拉取时按名称优先、数值回退尝试 chown；与「属主继承」同时开启时本项优先且互斥。仅 Linux/macOS 桌面端本机目录生效；Windows、移动端或权限不足时自动忽略，不影响内容同步">
                                    <input id="syfe-ls-sync-ownership" type="checkbox" />
                                    同步属主/属组（拉取时应用对端属主，优先于属主继承；仅 Linux/macOS 桌面端生效）
                                </label>
                                <label class="syfe-lansync__check" title="参考 SendOwnership：开启后，扫描本机文件时发送 POSIX 属主/属组元数据给对端（对端需开启同步属主才会应用）。仅 Linux/macOS 桌面端本机目录生效">
                                    <input id="syfe-ls-send-ownership" type="checkbox" />
                                    发送本机属主/属组给对端（仅 Linux/macOS 桌面端生效）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>扩展属性</span>
                                <label class="syfe-lansync__check" title="参考 SyncXattrs：开启后，扫描并发送本机 POSIX 扩展属性（xattr），拉取/接收文件时按远端属性集合增删改（空集合清空受允许属性，未允许的既有属性保持不变）。仅桌面原生 Linux/macOS 生效，Windows 与移动端自动忽略">
                                    <input id="syfe-ls-sync-xattrs" type="checkbox" />
                                    同步扩展属性（xattr，仅 Linux/macOS 桌面端生效）
                                </label>
                                <label class="syfe-lansync__check" title="参考 SendXattrs：开启后，扫描本机文件时发送 POSIX 扩展属性给对端（对端需开启同步扩展属性才会应用）。仅 Linux/macOS 桌面端本机目录生效">
                                    <input id="syfe-ls-send-xattrs" type="checkbox" />
                                    发送本机扩展属性给对端（仅 Linux/macOS 桌面端生效）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field" id="syfe-ls-xattr-filter-field" style="display:none;flex-wrap:wrap;align-items:flex-start;gap:8px">
                                <span>扩展属性过滤</span>
                                <div style="flex:1;min-width:260px;display:flex;flex-direction:column;gap:8px">
                                    <div class="syfe-lansync__hint" title="规则按顺序逐条匹配，首条命中生效（勾选=允许该属性，不勾选=拒绝）。未配置任何规则时默认允许全部扩展属性；配置规则后，未命中任何规则的属性默认拒绝。匹配模式使用 Go path.Match 风格通配符：* 匹配任意非 / 字符序列，? 匹配单个字符，[abc] / [a-z] 字符类；空匹配的规则保存时会丢弃。单条/总计上限按属性名与值的字节数合计过滤，0 表示不保留任何扩展属性">规则按顺序首条命中生效；未配置规则默认允许全部，配置后未命中默认拒绝；空规则不保存</div>
                                    <div id="syfe-ls-xattr-filter-rows" style="display:flex;flex-direction:column;gap:6px"></div>
                                    <div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px">
                                        <button class="b3-button b3-button--outline" id="syfe-ls-xattr-filter-add" type="button" title="新增一条扩展属性过滤规则（勾选=允许，不勾选=拒绝）">＋ 添加规则</button>
                                        <span class="syfe-lansync__hint" id="syfe-ls-xattr-filter-meta"></span>
                                    </div>
                                    <div style="display:flex;align-items:center;flex-wrap:wrap;gap:12px">
                                        <label style="display:inline-flex;align-items:center;gap:6px" title="单条扩展属性名称与值的字节上限，默认 1024 字节；0 表示不保留任何扩展属性">
                                            <span>单条上限(字节)</span>
                                            <input class="b3-text-field" id="syfe-ls-xattr-max-single" type="number" min="0" max="67108864" step="1" style="width:110px" />
                                        </label>
                                        <label style="display:inline-flex;align-items:center;gap:6px" title="所有扩展属性名称与值的累计字节上限，默认 4096 字节；0 表示不保留任何扩展属性">
                                            <span>总计上限(字节)</span>
                                            <input class="b3-text-field" id="syfe-ls-xattr-max-total" type="number" min="0" max="67108864" step="1" style="width:110px" />
                                        </label>
                                    </div>
                                </div>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>忽略路径</span>
                                <label class="syfe-lansync__check" title="只对本任务放行；不修改设置里的全局忽略路径">
                                    <input id="syfe-ls-allow-ignored" type="checkbox" />
                                    允许同步默认忽略路径（如 data/external）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>跟随删除</span>
                                <label class="syfe-lansync__check" title="对端删掉某个文件后，本端没改动过的同路径文件也移入插件回收站（可恢复），不用逐条确认">
                                    <input id="syfe-ls-mirror-deletes" type="checkbox" />
                                    对端删除后本端也删除（进插件回收站，可恢复）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>忽略对端删除</span>
                                <label class="syfe-lansync__check" title="开启后，对端同步过来的删除操作不会删掉本端文件/文件夹，而是标记为「该端已删除」并保留本端；之后同步不会把这些内容自动传回对端。对端重新创建该文件后会自动清除标记，恢复正常比较与冲突处理。与「跟随删除」同时开启时本项优先。">
                                    <input id="syfe-ls-ignore-remote-deletes" type="checkbox" />
                                    对端删除时保留本端并标记（不自动传回；对端重建后恢复正常比较）
                                </label>
                                <button class="b3-button b3-button--text" id="syfe-ls-ignored-deletes" type="button" title="查看和管理已标记为对端删除的文件或文件夹">管理标记…</button>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>传输加密</span>
                                <label class="syfe-lansync__check" title="AES-256-GCM，密钥由对端令牌派生；两端都要升级到支持加密的版本">
                                    <input id="syfe-ls-encrypt" type="checkbox" />
                                    AES-256-GCM 链路加密（两端都需升级）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>单文件上限</span>
                                <input class="b3-text-field" id="syfe-ls-maxmb" type="number" min="0" step="1" placeholder="0 = 默认(桌面端不限,受磁盘空间限制 / 移动端按设置 20/50/100MB);单位 MB" />
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>同步内容</span>
                                <select class="b3-select" id="syfe-ls-scope-profile" style="flex:1"></select>
                                <button class="b3-button b3-button--text" id="syfe-ls-scope-edit">编辑…</button>
                                <button class="b3-button b3-button--outline" id="syfe-ls-scope-new">新建…</button>
                            </div>
                        </div>
                        <div class="syfe-lansync__peers" id="syfe-ls-peers"></div>
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__hint">
                                白/黑名单支持路径前缀(如 Notes/子目录,大小写不敏感)或正则(/主体/标志,如 /\.tmp$/i,每行一条),匹配任务范围内的相对路径(目录分隔符用 /)。
                                白名单空 = 全部包含;黑名单命中即排除。示例:<code>\\.md$</code>、<code>assets/</code>、<code>temp/.*\\.log</code><br />
                                <b>默认忽略</b>:桌面端任务会跳过设置里的「桌面端同步忽略路径」(默认 <code>data/external</code>,可修改或留空关闭);移动端以它为根的任务不受影响。确实要同步该目录时,勾选上方「允许同步默认忽略路径」,只对本任务放行。<br />
                                <b>未下载文件</b>:勾选上方「跳过云盘未下载的占位文件」后,百度同步盘、OneDrive 等云盘中尚未下载到本机的占位文件不会读取、上传或拉取覆盖,原同步基线保留;在本机下载完成后下一轮自动恢复参与同步(仅 Windows 桌面端本机目录生效)。<br />
                                <b>同步内容</b>:任务上方可选择一份已有配置，或点「新建…」现场创建；
                                配置库与 OneDrive 共用（设置 → OneDrive → 同步内容）。仅当本端根覆盖整个工作空间或 data 根时生效,
                                笔记与附件始终同步,配置/外观/书签/插件文件/插件数据需在该配置里勾选后才同步。<br />
                                <b>移动端</b>:本端目录可为工作空间内路径(如 <code>/data/笔记</code>、<code>/external</code>),也可点「共享文件夹…」选择 Android 共享目录
                                (<code>shared://Download/SiYuan</code> 等,文件写在公共存储里,其它 App 与电脑可直接访问);
                                服务端仅桌面端可开,对端地址填桌面端 IP。<br />
                                <b>按设备保存</b>:桌面端和移动端各存一份本端目录(配置仍随官方同步整份传递),在手机改目录不会改到电脑端。<br />
                                <b>路径映射</b>:桌面端填盘符目录(如 <code>E:\HOME\BaiduSyncdisk\test</code>)时,移动端自动映射成
                                <code>/external/sync/E/HOME/BaiduSyncdisk/test</code>(盘符树原样落下去),虚拟树点桌面节点在手机上也能打开;
                                <code>/external</code> 不进官方 S3 同步,App 覆盖升级不丢。<br />
                                <b>连接</b>:同一 Wi-Fi/热点下点「扫描同网段设备」可自动填地址和共享根;令牌用设置页「连接信息」里复制的连接串粘贴到上方,连令牌一起填好。
                            </div>
                            <div class="syfe-gitrepo__field"><span>白名单</span><textarea class="b3-text-field" id="syfe-ls-include" rows="3" style="flex:1"></textarea><button class="b3-button b3-button--outline" id="syfe-ls-include-tree">目录选择…</button></div>
                            <div class="syfe-gitrepo__field"><span>黑名单</span><textarea class="b3-text-field" id="syfe-ls-exclude" rows="3" style="flex:1"></textarea><button class="b3-button b3-button--outline" id="syfe-ls-exclude-tree">目录选择…</button></div>
                        </div>
                        <div class="syfe-gitrepo__sec syfe-lansync__advanced">
                            <div class="syfe-gitrepo__hint">
                                <b>高级同步设置（参考 / 安卓端）</b><br />
                                黑名单选「glob（.stignore 风格）」时支持逐行 glob：<code>!规则</code> 取反重新包含、<code>/foo</code> 仅从根锚定、<code>cache/</code> 匹配整个目录、<code>**</code> 跨目录通配、<code>(?i)</code> 忽略大小写、<code>//</code> 注释；该模式下还会自动读取本端任务根目录的 <code>.stignore</code>（支持 <code>#include 文件</code> 递归引入、<code>#escape=字符</code> 替换转义符；.stignore 规则排在任务黑名单之前，规则按出现顺序首条命中生效，<code>!规则</code> 例外需写在对应忽略规则之前；未锚定或多级 <code>!</code> 规则会让被忽略目录继续遍历而非直接剪枝，以发现被重新包含的文件）。白名单与旧任务仍按原正则/路径前缀规则解析。<br />
                                版本归档保存在本端任务根目录的 <code>.lansync-versions/</code>（不会被同步到对端）；simple 按每个文件保留份数，staggered 按年龄区间稀疏保留，trashcan 只保留每个路径的最新一份旧版；external 在覆盖/删除前执行本机外部命令（仅桌面端本机目录，支持 <code>%FILE_PATH%</code> / <code>%FOLDER_PATH%</code> / <code>%RELATIVE_PATH%</code> 占位符，命令需自行把原文件移走或删除）。<br />
                                文件夹标记：桌面端本机任务首次同步会在任务根创建 <code>.stfolder</code>（不会同步到对端）；之后该标记缺失（如磁盘未挂载、目录被清空）会停止同步并提示，避免把空目录当成「本端全删」；最小磁盘余量支持固定 MB 或百分比（如 <code>256</code> / <code>1%</code>）。<br />
                                扩展属性过滤：勾选同步或发送扩展属性后出现规则列表，可按顺序配置允许/拒绝的属性名模式（首条命中生效，空规则不保存）；无规则默认允许全部，有规则时未命中默认拒绝，末尾为 <code>*</code> 时可自行兜底；单条/总计上限按属性名与值字节数计算，留空或非法值回退默认 1024 / 4096 字节。<br />
                                「暂停」与下方同步条件只约束自动/实时触发，手动点「立即同步」始终执行；未勾选/留空的条件不生效。
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>忽略规则</span>
                                <select class="b3-select" id="syfe-ls-ignore-syntax">
                                    <option value="regex">正则 / 路径前缀（默认）</option>
                                    <option value="glob">glob（.stignore 风格）</option>
                                </select>
                                <span class="syfe-lansync__hint">仅作用于上方黑名单</span>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>传输顺序</span>
                                <select class="b3-select" id="syfe-ls-order">
                                    <option value="default">默认（保持原有顺序）</option>
                                    <option value="alphabetic">按文件名 A → Z</option>
                                    <option value="smallest">最小文件优先</option>
                                    <option value="largest">最大文件优先</option>
                                    <option value="oldest">最旧修改优先</option>
                                    <option value="newest">最新修改优先</option>
                                    <option value="random">随机顺序</option>
                                </select>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>块拉取顺序</span>
                                <select class="b3-select" id="syfe-ls-block-pull-order" title="参考 FolderConfiguration.BlockPullOrder：控制大文件分片拉取时向对端请求各分片的顺序；inOrder 按偏移顺序（默认，保持既有行为）；standard 按本机与对端设备 ID 排序决定本机分块优先，其余分块整体随机；random 分片请求随机顺序。均按 4 个分片一窗重排，收齐后仍按偏移顺序写入断点文件">
                                    <option value="inOrder">按偏移顺序（inOrder，默认）</option>
                                    <option value="standard">标准（standard，本机分块优先）</option>
                                    <option value="random">随机（random）</option>
                                </select>
                                <span class="syfe-lansync__hint">仅影响大文件分片拉取时的请求顺序，不改动落盘顺序</span>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>分片并行连接</span>
                                <input class="b3-text-field" id="syfe-ls-num-connections" type="number" min="1" max="8" step="1" placeholder="1 = 单路顺序（默认，可填 1~8）" title="参考 DeviceConfiguration.NumConnections：大文件分片拉取时同一窗口内并发请求分片的连接数；空/0/1 为单路顺序（默认，保持既有行为），2~8 按块拉取顺序并发请求，收齐整窗后仍按偏移升序写入断点文件；并发越高内存窗口越大（每路约 4MB），仍受拉取待写入预算约束" />
                                <span class="syfe-lansync__hint">并行请求分片、顺序落盘；默认 1 保持旧行为，可填 1~8</span>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>传输压缩</span>
                                <select class="b3-select" id="syfe-ls-compression" title="参考 DeviceConfiguration.Compression：发送给对端时启用 gzip 压缩，metadata 仅压缩清单/状态等元数据，always 同时压缩文件内容与对端响应；未设置跟随连接方式（设备级）设置，默认关闭以兼容旧版对端；两端都需为支持压缩的版本">
                                    <option value="">跟随连接方式（默认关闭）</option>
                                    <option value="never">关闭（never）</option>
                                    <option value="metadata">仅元数据（metadata）</option>
                                    <option value="always">全部数据（always）</option>
                                </select>
                                <span class="syfe-lansync__hint">任务级覆盖设备级设置；gzip 仅在本任务发送与对端响应时生效</span>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>版本保留</span>
                                <select class="b3-select" id="syfe-ls-version-type">
                                    <option value="none">关闭（不保留旧版本）</option>
                                    <option value="simple">simple（按份数保留）</option>
                                    <option value="staggered">staggered（按时间稀疏保留）</option>
                                    <option value="trashcan">trashcan（每路径保留最新旧版）</option>
                                    <option value="external">external（外部命令，仅桌面端本机目录）</option>
                                </select>
                                <button class="b3-button b3-button--text" id="syfe-ls-versions" type="button" title="查看、恢复或删除历史版本">历史版本…</button>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>版本命令</span>
                                <input class="b3-text-field" id="syfe-ls-version-command" placeholder="external 命令，支持 %FILE_PATH% / %FOLDER_PATH% / %RELATIVE_PATH%（需移走或删除原文件）" style="flex:1" />
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>版本环境</span>
                                <textarea class="b3-text-field" id="syfe-ls-version-env" rows="2" placeholder="external 命令附加环境变量，每行 KEY=VALUE（可选；空行与 # 注释忽略）" style="flex:1" title="参考安卓端 PREF_ENVIRONMENT_VARIABLES：传给 external 版本命令的额外环境变量，每行 KEY=VALUE"></textarea>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>文件复制方式</span>
                                <select class="b3-select" id="syfe-ls-copy-range" title="参考 CopyRangeMethod：影响历史版本归档/恢复时的本机文件复制">
                                    <option value="standard">标准复制（默认）</option>
                                    <option value="all">写时复制克隆优先（reflink，失败自动回退标准复制）</option>
                                </select>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>版本目录</span>
                                <input class="b3-text-field" id="syfe-ls-version-dir" placeholder="相对任务根，默认 .lansync-versions（如 history/versions）" style="flex:1" title="参考 FSPath：历史版本归档目录，只能填任务根内的相对路径（不支持绝对路径或 ..）；该目录始终不参与扫描与同步，自定义 MarkerName 目录/.siyuan 不可用作版本目录" />
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span>版本参数</span>
                                <input class="b3-text-field" id="syfe-ls-version-keep" type="number" min="1" step="1" placeholder="simple 保留份数（默认 5）" style="flex:1;min-width:130px" />
                                <input class="b3-text-field" id="syfe-ls-version-cleanout" type="number" min="0" step="1" placeholder="清理天数（0=不限）" style="flex:1;min-width:130px" />
                                <input class="b3-text-field" id="syfe-ls-version-maxage" type="number" min="1" step="1" placeholder="staggered 最长天数（默认 365）" style="flex:1;min-width:150px" />
                                <input class="b3-text-field" id="syfe-ls-version-maxsize" type="number" min="0" step="any" placeholder="版本总大小上限 MiB（0=不限，可填小数）" style="flex:1;min-width:160px" title="对齐 版本总大小上限（MiB，1 MiB = 1024×1024 字节；支持最多 6 位小数，如 0.5/1.25，保存时按字节四舍五入，非法输入保留原值）：超出后按归档时间从旧到新删除（同时间按相对路径稳定排序），清理后同时递归移除版本目录内的空目录" />
                                <input class="b3-text-field" id="syfe-ls-version-cleanup" type="number" min="0" step="1" placeholder="版本清理间隔分钟（空/0=每次同步后清理）" style="flex:1;min-width:190px" />
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span>高级参数</span>
                                <input class="b3-text-field" id="syfe-ls-max-conflicts" type="number" min="0" step="1" placeholder="冲突副本上限（默认 10；0=不限）" style="flex:1;min-width:160px" />
                                <input class="b3-text-field" id="syfe-ls-max-concurrent" type="number" min="0" max="256" step="1" placeholder="最大并发写入（推送默认 6；拉取未设 Copiers 时生效；1~256）" style="flex:1;min-width:170px" />
                                <input class="b3-text-field" id="syfe-ls-copiers" type="number" min="0" max="256" step="1" aria-label="拉取文件并发" placeholder="拉取文件并发 Copiers（空/0=自动 2 路；可填 1~256，2×CPU 封顶）" style="flex:1;min-width:290px" title="参考 FolderConfiguration.Copiers / defaultCopiers：拉取文件级并发协程数；空或 0 为自动（默认 2 路），正数按指定值取整，实际并发不超过 2×CPU 核数；设置后覆盖拉取侧的「最大并发写入」，推送并发仍由「最大并发写入」控制" />
                                <input class="b3-text-field" id="syfe-ls-max-pending" type="number" min="0" max="1048576" step="1024" placeholder="拉取待写入上限 KiB（默认 32768；最小 16384）" style="flex:1;min-width:230px" title="参考 PullerMaxPendingKiB：所有拉取写入共用该字节预算（KiB），空/0 用默认 32768，最小 16384；超过预算的新文件排队等待" />
                                <input class="b3-text-field" id="syfe-ls-max-send" type="number" min="0" step="1" placeholder="发送限速 KB/s（空=跟随全局；0=不限）" style="flex:1;min-width:190px" title="参考 MaxSendKbps：留空跟随设置页「全局发送限速」；填 0 表示本任务不限速；正数覆盖全局" />
                                <input class="b3-text-field" id="syfe-ls-max-recv" type="number" min="0" step="1" placeholder="接收限速 KB/s（空=跟随全局；0=不限）" style="flex:1;min-width:190px" title="参考 MaxRecvKbps：留空跟随设置页「全局接收限速」；填 0 表示本任务不限速；正数覆盖全局" />
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span></span>
                                <input class="b3-text-field" id="syfe-ls-min-free" type="text" placeholder="最小磁盘余量 MB 或 %（如 256 或 1%；默认 256MB）" style="flex:1;min-width:190px" />
                                <input class="b3-text-field" id="syfe-ls-mtime-window" type="number" min="0" step="0.5" placeholder="mtime 容差秒（桌面默认 0；安卓共享存储自动 2）" title="mtime 容差（秒）：≥1 时按填写值；小于 1 或留空时桌面为 0，Android 共享/外部存储与无法判定的文件系统自动 2 秒（仅 /data 内部 ext 文件系统为 0）" style="flex:1;min-width:130px" />
                                <input class="b3-text-field" id="syfe-ls-watcher-delay" type="number" min="0" step="0.5" placeholder="实时防抖秒（默认 3.5）" style="flex:1;min-width:140px" />
                                <input class="b3-text-field" id="syfe-ls-watcher-timeout" type="number" min="0" step="1" placeholder="实时最长等待秒（空=自动）" style="flex:1;min-width:150px" />
                                <input class="b3-text-field" id="syfe-ls-marker-name" type="text" placeholder="文件夹标记名（默认 .stfolder）" style="flex:1;min-width:170px" />
                                <input class="b3-text-field" id="syfe-ls-scan-progress-interval" type="number" min="0" max="3600" step="0.1" placeholder="扫描进度间隔秒（空/0=默认 0.3 秒）" style="flex:1;min-width:200px" title="参考 ScanProgressIntervalS：扫描阶段界面进度刷新最小间隔秒数；空或 0 沿用默认 0.3 秒，正数越大刷新越少" />
                                <input class="b3-text-field" id="syfe-ls-hashers" type="number" min="0" max="64" step="1" aria-label="扫描哈希并发" placeholder="扫描哈希并发（空/0=自动按 CPU；可填 1~64）" style="flex:1;min-width:230px" title="参考 FolderConfiguration.Hashers / model.numHashers：扫描阶段并行计算文件 SHA-256 的哈希协程数；空或 0 为自动（Windows/Android 取 CPU 核数 1/4，其余平台取 1/2，至少 1），正数按指定值取整（上限 64），实际协程数不超过待哈希文件数" />
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span></span>
                                <input class="b3-text-field" id="syfe-ls-pull-delay" type="number" min="0" max="60" step="0.5" placeholder="对端变更聚合延迟秒（默认 1；0=立即）" style="flex:1;min-width:220px" title="参考 PullerDelayS：收到对端版本变化后等待该秒数再拉取，窗口内多次变化合并成一轮；运行/抑制窗口内到达的对端变化不丢弃，结束后补跑" />
                                <input class="b3-text-field" id="syfe-ls-pull-pause" type="number" min="0" step="1" placeholder="失败重试退避秒（默认 1；连续失败指数翻倍，上限 60×）" style="flex:1;min-width:230px" title="参考 PullerPauseS：连续失败后按基数 × 2^(次数-1) 退避，最长 60 倍" />
                                <input class="b3-text-field" id="syfe-ls-keep-temp" type="number" min="0" step="1" placeholder="临时文件保留小时（默认 24；0=扫描时立即清理）" style="flex:1;min-width:210px" title="参考 KeepTemporariesH：扫描时清理超过保留时长的 .lansync-part-* / .lansync-upload-* 断点临时文件" />
                                <input class="b3-text-field" id="syfe-ls-rescan-interval" type="number" min="0" step="1" placeholder="定时全量重扫间隔秒（空/0=关闭；默认关闭）" style="flex:1;min-width:230px" title="参考 RescanIntervalS：按间隔触发一次完整扫描与同步，下一次间隔在 75%~125% 间随机抖动；即使开启实时同步或关闭周期自动同步也独立生效，尊重暂停/运行条件/失败退避" />
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>允许远端网段</span>
                                <input class="b3-text-field" id="syfe-ls-allowed-nets" placeholder="允许访问的远端 IP/CIDR，逗号或换行分隔（留空不限；如 192.168.1.0/24, 10.0.0.5）" style="flex:1" title="参考 AllowedNetworks：同步/预演前解析对端主机地址，不在白名单网段内则拒绝连接；留空不限制" />
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span>文件夹行为</span>
                                <label class="syfe-lansync__check" title="对应 IgnoreDelete；勾选后忽略对端发来的删除：本端保留文件与基线，不跟随删除、不写忽略标记；本端修改后会重新推送，本端删除仍正常同步到对端"><input id="syfe-ls-ignore-deletes" type="checkbox" />忽略对端删除（本端保留，不跟随删除）</label>
                                <label class="syfe-lansync__check" title="参考 7c07610ab：双向任务中对端已删除且本机又修改同一文件时，默认推送本机修改重建对端；勾选后改为删除获胜，本机原路径删除，修改版本另存为冲突副本（可恢复）。与「忽略对端删除」同时勾选时忽略删除优先"><input id="syfe-ls-delete-conflict-wins" type="checkbox" />对端删除在冲突中获胜（本机修改另存副本）</label>
                                <label class="syfe-lansync__check" title="对应 DisableFsync；默认写盘后 fsync，关闭可提速但崩溃时可能丢最近写入"><input id="syfe-ls-disable-fsync" type="checkbox" />关闭写盘 fsync（更快，掉电可能损坏）</label>
                                <label class="syfe-lansync__check" title="对应 DisableSparseFiles；默认拉取全零分片时不传输字节并优先扩展文件长度留空（支持稀疏文件系统时），勾选后强制写入零字节"><input id="syfe-ls-disable-sparse-files" type="checkbox" />禁用稀疏文件（全零分片强制写零）</label>
                                <label class="syfe-lansync__check" title="对应 CaseSensitiveFS；默认在 Windows/macOS 检测仅大小写不同的同名路径并阻断覆盖，勾选后关闭检测"><input id="syfe-ls-case-sensitive" type="checkbox" />假定文件系统大小写敏感（关闭大小写冲突检测）</label>
                                <label class="syfe-lansync__check" title="对应 JunctionsAsDirs；默认跳过符号链接/junction，勾选后把 Windows 目录联接按普通目录扫描（真实路径防循环）"><input id="syfe-ls-junctions" type="checkbox" />将 Windows junction（目录联接）当作目录扫描</label>
                                <label class="syfe-lansync__check" title="对应 AutoNormalize；默认开启。扫描时自动把非 NFC（Linux/Windows）/非 NFD（macOS）文件名改成规范形式，规范化后同名已存在则跳过该非规范条目"><input id="syfe-ls-auto-normalize" type="checkbox" />自动规范化文件名（Unicode NFC/NFD，默认开启）</label>
                                <label class="syfe-lansync__check" title="对应 BlockIndexing；默认开启：扫描后维护本任务文件 SHA-256 分块索引，拉取大文件时优先复用本任务已有块，并作为跨文件夹块复用的前提；关闭后丢弃/不建立索引"><input id="syfe-ls-block-indexing" type="checkbox" />块索引（BlockIndexing，默认开启）</label>
                                <label class="syfe-lansync__check" title="对应 CrossFolderBlockReuse；默认开启：需本任务与其他任务都开启 BlockIndexing 且其他任务开启本开关，拉取大文件时可复用其他任务块索引中的块"><input id="syfe-ls-cross-folder-block-reuse" type="checkbox" />跨文件夹块复用（CrossFolderBlockReuse，默认开启）</label>
                                <label class="syfe-lansync__check" title="默认开启：允许从对端拉取文件块；关闭后仍交换索引、上传本机文件并执行删除，但不向对端请求文件数据；空文件、本机已有相同内容副本与全零分块可本地落盘，其余需要远端数据的分块会失败并等待重新开启"><input id="syfe-ls-block-pulling" type="checkbox" />拉取文件块（BlockPulling，默认开启）</label>
                                <label class="syfe-lansync__check" title="对应 FolderTypeReceiveEncrypted；勾选后该目录只作为对端加密镜像保存 .lanenc 密文与加密索引，本机不读取内容也不主动同步（请在对端受信任任务填写相同密码并用「仅推送」）"><input id="syfe-ls-receive-encrypted" type="checkbox" />接收端加密目录（仅存密文，本机不主动同步）</label>
                                <input class="b3-text-field" id="syfe-ls-folder-encryption-password" type="password" autocomplete="new-password" placeholder="加密密码（受信任端填写；仅推送，对端只存密文，留空=不加密）" style="flex:1;min-width:260px" title="对应 EncryptionPassword：受信任端在推送前把文件按 4MiB 分块用 AES-256-GCM 加密，对端只看得到 .lanenc 密文与不可逆文件 id；本任务仅支持「仅推送」方向" />
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>暂停</span>
                                <label class="syfe-lansync__check">
                                    <input id="syfe-ls-paused" type="checkbox" />
                                    暂停该任务的自动/实时同步（手动「立即同步」仍可运行）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span>同步条件</span>
                                <label class="syfe-lansync__check"><input id="syfe-ls-wifi-only" type="checkbox" />仅 Wi‑Fi/有线网络</label>
                                <label class="syfe-lansync__check"><input id="syfe-ls-allow-mobile" type="checkbox" checked />允许移动数据</label>
                                <label class="syfe-lansync__check"><input id="syfe-ls-allow-metered" type="checkbox" checked />允许计费 Wi‑Fi</label>
                                <label class="syfe-lansync__check"><input id="syfe-ls-allow-roaming" type="checkbox" checked />允许漫游</label>
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span></span>
                                <select class="b3-select" id="syfe-ls-power-source" style="flex:1;min-width:140px">
                                    <option value="any">电源条件：不限</option>
                                    <option value="charger">仅充电时自动同步</option>
                                    <option value="battery">仅电池供电时自动同步</option>
                                </select>
                                <input class="b3-text-field" id="syfe-ls-min-battery" type="number" min="0" max="100" step="1" placeholder="最低电量 %（0=关闭）" title="最低电量门槛：0=关闭；仅电池供电且电量低于设定值时阻止自动/实时同步，充电时不限制" style="flex:1;min-width:140px" />
                                <input class="b3-text-field" id="syfe-ls-schedule-interval" type="number" min="0" step="1" placeholder="距上次同步间隔分钟（0=不限）" style="flex:1;min-width:170px" />
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span>高级条件</span>
                                <label class="syfe-lansync__check" title="对应安卓端的「尊重省电模式」；系统省电或浏览器数据节省开启时跳过自动/实时同步"><input id="syfe-ls-respect-battery-saving" type="checkbox" />省电模式时不自动同步</label>
                                <label class="syfe-lansync__check" title="对应安卓端的「尊重总同步开关」；系统/宿主报告总同步关闭时跳过自动/实时同步"><input id="syfe-ls-respect-master-sync" type="checkbox" />系统总同步关闭时不自动同步</label>
                                <label class="syfe-lansync__check" title="对应安卓端的飞行模式放行；离线时仍尝试同步（充电/电量等其它条件继续生效）"><input id="syfe-ls-allow-flight" type="checkbox" />离线/飞行模式下仍尝试同步</label>
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span>定时窗口</span>
                                <label class="syfe-lansync__check" title="对应安卓端的定时运行：等待睡眠间隔后开放一段运行时长，窗口结束再进入睡眠"><input id="syfe-ls-time-schedule" type="checkbox" />启用定时运行窗口</label>
                                <input class="b3-text-field" id="syfe-ls-sync-duration" type="number" min="1" step="1" placeholder="每次运行分钟（默认 5）" style="flex:1;min-width:150px" />
                                <input class="b3-text-field" id="syfe-ls-sleep-interval" type="number" min="1" step="1" placeholder="睡眠间隔分钟（默认 60）" style="flex:1;min-width:160px" />
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>完成脚本</span>
                                <label class="syfe-lansync__check" title="同步完成后按文件名顺序执行本端任务根标记目录（默认 .stfolder，可自定义 MarkerName）下的 *.sh，传入参数 sync_complete，工作目录为任务根；仅桌面端本机目录生效，脚本失败只记日志"><input id="syfe-ls-complete-script" type="checkbox" />同步完成后执行标记目录下 *.sh（sync_complete）</label>
                            </div>
                            <div class="syfe-gitrepo__field" style="flex-wrap:wrap">
                                <span>SSID 白名单</span>
                                <label class="syfe-lansync__check" title="参考安卓端 PREF_USE_WIFI_SSID_WHITELIST：关闭后即使填写白名单也不校验；白名单为空时始终不限制"><input id="syfe-ls-use-wifi-whitelist" type="checkbox" checked />启用白名单</label>
                                <input class="b3-text-field" id="syfe-ls-wifi-whitelist" placeholder="多个 Wi‑Fi 名称用逗号或换行分隔；空 = 不限制（移动端无法读取 SSID 时会跳过自动同步）" style="flex:1;min-width:220px" />
                            </div>
                        </div>
                        <div class="syfe-gitrepo__actions">
                            <button class="b3-button b3-button--text" id="syfe-ls-save">保存任务</button>
                            <button class="b3-button b3-button--text" id="syfe-ls-ping">测试连接</button>
                            <button class="b3-button b3-button--text" id="syfe-ls-baseline">重置基线</button>
                            <button class="b3-button b3-button--text" id="syfe-ls-preview">预览差异</button>
                            <button class="b3-button b3-button--text" id="syfe-ls-resolve-conflicts" style="display:none" title="逐块比较本地与冲突副本并合并到原文件，保存后删除已处理的冲突副本">解决冲突…</button>
                            <button class="b3-button b3-button--text" id="syfe-ls-revert" style="display:none" title="参考 Receive Only 的「Revert local changes」：丢弃本机修改/新增/删除，把本机恢复为远端版本；不会生成冲突副本，被移除的本机新增文件会进插件回收站（开启版本保留时先归档）">还原本地更改…</button>
                            <button class="b3-button b3-button--text" id="syfe-ls-override" style="display:none" title="参考 Send Only 的「Override Changes」：以本机目录为准覆盖对端——对端多出的文件会被删除（对端进插件回收站），本机文件全部上传；仅在确认本机是唯一正确版本时使用">覆盖对端更改…</button>
                            <button class="b3-button b3-button--outline" id="syfe-ls-run">立即同步</button>
                            <button class="b3-button b3-button--outline" id="syfe-ls-update-plugin" title="从当前对端服务端下载本插件 .syplugin.zip，并在本机思源内核覆盖安装（手机端一键更新用）">一键更新插件</button>
                            <button class="b3-button b3-button--text" id="syfe-ls-pause" style="display:none">暂停</button>
                            <button class="b3-button b3-button--text" id="syfe-ls-cancel" style="display:none">取消同步</button>
                        </div>
                        <div class="syfe-gitrepo__status" id="syfe-ls-status"></div>
                        <pre class="syfe-lansync__report" id="syfe-ls-report"></pre>
                    </div>
                </div>
            </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const inputOf = (sel: string) => q(sel) as HTMLInputElement;
    const taOf = (sel: string) => q(sel) as HTMLTextAreaElement;
    const tasksEl = q("#syfe-ls-tasks") as HTMLElement;
    const remoteRootSel = q("#syfe-ls-remote-root") as HTMLSelectElement;
    const statusEl = q("#syfe-ls-status") as HTMLElement;
    const reportEl = q("#syfe-ls-report") as HTMLElement;
    const peersEl = q("#syfe-ls-peers") as HTMLElement;
    const scanStateEl = q("#syfe-ls-scan-state") as HTMLElement;
    let peerTimer: ReturnType<typeof setInterval> | null = null;
    const runBtn = q("#syfe-ls-run") as HTMLButtonElement;
    const revertBtn = q("#syfe-ls-revert") as HTMLButtonElement;
    const overrideBtn = q("#syfe-ls-override") as HTMLButtonElement;
    const pauseBtn = q("#syfe-ls-pause") as HTMLButtonElement;
    const cancelBtn = q("#syfe-ls-cancel") as HTMLButtonElement;
    const conflictMergeBtn = q("#syfe-ls-resolve-conflicts") as HTMLButtonElement;
    let conflictMergeEntries: string[] = [];
    let conflictMergeTask: LanSyncTask | null = null;
    let conflictMergeReport: LanSyncReport | null = null;
    let mainClosed = false;
    (q("#syfe-ls-force-mode") as HTMLSelectElement).value = getLanSyncForceMode(plugin);

    const pickScopeTree = (mode: "include" | "exclude"): void => {
        const root = inputOf("#syfe-ls-root").value.trim();
        const current = mode === "include" ? taOf("#syfe-ls-include").value : taOf("#syfe-ls-exclude").value;
        openSyncScopeTreeDialog({
            root,
            mode,
            existingRules: current,
            onApply: (rules, appliedMode) => {
                const target = appliedMode === "include" ? taOf("#syfe-ls-include") : taOf("#syfe-ls-exclude");
                target.value = rules;
            },
        });
    };
    q("#syfe-ls-include-tree").addEventListener("click", () => pickScopeTree("include"));
    q("#syfe-ls-exclude-tree").addEventListener("click", () => pickScopeTree("exclude"));

    const mobile = isMobileFrontend();
    if (isSharedStorageBridgeAvailable()) {
        const sharedBtn = q("#syfe-ls-root-shared") as HTMLButtonElement;
        sharedBtn.style.display = "";
        sharedBtn.addEventListener("click", () => {
            openSharedStorageDialog({
                title: "选择局域网同步本端目录(共享文件夹)",
                startPath: /^shared:\/\//i.test(inputOf("#syfe-ls-root").value.trim()) ? inputOf("#syfe-ls-root").value.trim() : undefined,
                onPicked: (vPath) => {
                    inputOf("#syfe-ls-root").value = vPath;
                },
            });
        });
    }
    if (!lanEncryptionSupported()) {
        const enc = q("#syfe-ls-encrypt") as HTMLInputElement;
        enc.disabled = true;
        enc.checked = false;
        enc.parentElement?.setAttribute("title", "当前环境不支持 AES-GCM(需要 WebCrypto 或桌面端 Node);升级思源/系统后可启用");
    }
    if (mobile) {
        const live = q("#syfe-ls-live") as HTMLInputElement;
        // 移动端没有 Node fs.watch,但可以订阅对端 WebSocket revision 并在收到通知后拉取;
        // 本机改动仍建议设置自动同步间隔,这里不再禁用实时开关。
        live.title = "移动端接收对端实时推送；本机改动建议同时设置自动同步间隔";
    }
    // 桌面端开启实时同步时周期自动轮询自动关闭:输入框置灰并暂存原间隔,关掉实时同步后恢复。
    const syncAutoFieldState = (): void => {
        const live = inputOf("#syfe-ls-live") as HTMLInputElement;
        const auto = inputOf("#syfe-ls-auto") as HTMLInputElement;
        const watcher = inputOf("#syfe-ls-fswatch") as HTMLInputElement;
        const direction = (q("#syfe-ls-dir") as HTMLSelectElement)?.value || "both";
        const suspended = live.checked && !mobile;
        if (suspended) {
            if (auto.dataset.liveBackup === undefined) auto.dataset.liveBackup = auto.value;
            auto.value = "";
            auto.placeholder = "实时同步已开启,自动轮询已自动关闭";
        } else if (auto.dataset.liveBackup !== undefined) {
            auto.value = auto.dataset.liveBackup;
            delete auto.dataset.liveBackup;
            auto.placeholder = "0 = 跟随全局(默认 1 分钟);单位分钟";
        }
        auto.disabled = suspended;
        // 本机文件监听只在桌面端、实时同步开启且不是仅拉取任务时可配置
        const watcherUsable = live.checked && !mobile && direction !== "pull";
        watcher.disabled = !watcherUsable;
        const watcherLabel = watcher.closest("label") as HTMLElement | null;
        if (watcherLabel) watcherLabel.style.opacity = watcherUsable ? "" : "0.55";
    };
    q("#syfe-ls-live").addEventListener("change", syncAutoFieldState);
    // 对齐 Syncthing FolderConfiguration 规范化：SyncOwnership 优先于 CopyOwnershipFromParent，勾选时互斥禁用属主继承
    const syncOwnershipInput = inputOf("#syfe-ls-sync-ownership") as HTMLInputElement;
    const copyOwnershipInput = inputOf("#syfe-ls-copy-ownership") as HTMLInputElement;
    const syncOwnershipFieldState = (): void => {
        if (syncOwnershipInput.checked) copyOwnershipInput.checked = false;
        copyOwnershipInput.disabled = syncOwnershipInput.checked;
        const copyLabel = copyOwnershipInput.closest("label") as HTMLElement | null;
        if (copyLabel) copyLabel.style.opacity = syncOwnershipInput.checked ? "0.55" : "";
    };
    syncOwnershipInput.addEventListener("change", syncOwnershipFieldState);
    // 0.6.847 扩展属性过滤规则编辑：勾选同步或发送扩展属性时展开，支持增删规则、允许/拒绝开关、匹配模式与单条/总计上限
    const syncXattrsInput = inputOf("#syfe-ls-sync-xattrs") as HTMLInputElement;
    const sendXattrsInput = inputOf("#syfe-ls-send-xattrs") as HTMLInputElement;
    const xattrFilterField = q("#syfe-ls-xattr-filter-field") as HTMLElement;
    const xattrRowsEl = q("#syfe-ls-xattr-filter-rows") as HTMLElement;
    const xattrMetaEl = q("#syfe-ls-xattr-filter-meta") as HTMLElement;
    const xattrMaxSingleInput = inputOf("#syfe-ls-xattr-max-single") as HTMLInputElement;
    const xattrMaxTotalInput = inputOf("#syfe-ls-xattr-max-total") as HTMLInputElement;
    let xattrFilterEntries: LanSyncXattrFilterEntry[] = [];
    const renderXattrFilterMeta = (): void => {
        const desc = describeLanSyncXattrFilterUi(xattrFilterEntries);
        xattrMetaEl.textContent = [desc.defaultText, desc.hint].filter(Boolean).join("；");
    };
    const renderXattrFilterRows = (): void => {
        if (!xattrFilterEntries.length) {
            xattrRowsEl.innerHTML = `<div class="syfe-lansync__hint" style="opacity:.75">暂无规则</div>`;
            return;
        }
        xattrRowsEl.innerHTML = xattrFilterEntries.map((e, i) => `
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <label style="display:inline-flex;align-items:center;gap:4px;white-space:nowrap" title="勾选=允许匹配的扩展属性，不勾选=拒绝">
                    <input type="checkbox" class="syfe-lansync__xattr-permit" data-index="${i}"${e.permit ? " checked" : ""} /> 允许
                </label>
                <input class="b3-text-field syfe-lansync__xattr-match" data-index="${i}" value="${esc(e.match)}" placeholder="属性名模式，如 user.* 或 security.*" style="flex:1;min-width:140px" autocomplete="off" spellcheck="false" />
                <button class="b3-button b3-button--text syfe-lansync__xattr-remove" type="button" data-index="${i}" title="删除这条规则">删除</button>
            </div>`).join("");
    };
    const syncXattrsFieldState = (): void => {
        const visible = syncXattrsInput.checked || sendXattrsInput.checked;
        xattrFilterField.style.display = visible ? "" : "none";
        if (visible) {
            renderXattrFilterRows();
            renderXattrFilterMeta();
        }
    };
    syncXattrsInput.addEventListener("change", syncXattrsFieldState);
    sendXattrsInput.addEventListener("change", syncXattrsFieldState);
    xattrRowsEl.addEventListener("input", (ev) => {
        const el = ev.target as HTMLInputElement | null;
        if (!el || !el.classList?.contains("syfe-lansync__xattr-match")) return;
        const i = Number(el.dataset.index);
        if (Number.isInteger(i) && xattrFilterEntries[i]) {
            xattrFilterEntries[i].match = el.value;
            renderXattrFilterMeta();
        }
    });
    xattrRowsEl.addEventListener("change", (ev) => {
        const el = ev.target as HTMLInputElement | null;
        if (!el || !el.classList?.contains("syfe-lansync__xattr-permit")) return;
        const i = Number(el.dataset.index);
        if (Number.isInteger(i) && xattrFilterEntries[i]) {
            xattrFilterEntries[i].permit = el.checked;
            renderXattrFilterMeta();
        }
    });
    xattrRowsEl.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement | null)?.closest?.("button.syfe-lansync__xattr-remove") as HTMLElement | null;
        if (!btn) return;
        const i = Number(btn.dataset.index);
        if (!Number.isInteger(i) || !xattrFilterEntries[i]) return;
        xattrFilterEntries.splice(i, 1);
        renderXattrFilterRows();
        renderXattrFilterMeta();
    });
    q("#syfe-ls-xattr-filter-add").addEventListener("click", () => {
        xattrFilterEntries = addLanSyncXattrFilterRule(xattrFilterEntries);
        renderXattrFilterRows();
        renderXattrFilterMeta();
        const blankIndex = xattrFilterEntries.findIndex(e => e.match === "");
        if (blankIndex >= 0) {
            (xattrRowsEl.querySelector(`input.syfe-lansync__xattr-match[data-index="${blankIndex}"]`) as HTMLInputElement | null)?.focus();
        }
    });
    // 接收端加密目录与受信任端加密密码互斥：接收端只存密文，不需要也不能填写密码
    const receiveEncryptedInput = inputOf("#syfe-ls-receive-encrypted") as HTMLInputElement;
    const folderEncPasswordInput = inputOf("#syfe-ls-folder-encryption-password") as HTMLInputElement;
    const syncFolderEncFieldState = (): void => {
        folderEncPasswordInput.disabled = receiveEncryptedInput.checked;
        const passLabel = folderEncPasswordInput;
        passLabel.title = receiveEncryptedInput.checked
            ? "当前任务为接收端加密目录：仅保存密文，密码请填在受信任端任务里"
            : "对应 EncryptionPassword：受信任端在推送前把文件按 4MiB 分块用 AES-256-GCM 加密，对端只看得到 .lanenc 密文与不可逆文件 id；本任务仅支持「仅推送」方向";
    };
    receiveEncryptedInput.addEventListener("change", () => {
        if (receiveEncryptedInput.checked) folderEncPasswordInput.value = "";
        syncFolderEncFieldState();
    });
    folderEncPasswordInput.addEventListener("input", () => {
        if (folderEncPasswordInput.value.trim()) {
            receiveEncryptedInput.checked = false;
            syncFolderEncFieldState();
        }
    });
    q("#syfe-ls-dir").addEventListener("change", () => {
        syncAutoFieldState();
        refreshRunButtons();
    });

    const refreshRunButtons = (): void => {
        if (!lanSyncMainUiApplies(mainClosed)) return;
        const st = currentId ? getLanSyncState(currentId) : undefined;
        const running = !!currentId && (st?.phase === "running" || isLanTaskRunning(currentId));
        const paused = st?.phase === "paused";
        const task = cur();
        const liveDirection = currentId ? ((q("#syfe-ls-dir") as HTMLSelectElement)?.value || task?.direction || "both") : (task?.direction || "both");
        const receiveOnly = liveDirection === "pull";
        const sendOnly = liveDirection === "push";
        runBtn.textContent = running ? "同步中…" : paused ? "继续同步" : receiveOnly ? "拉取同步" : sendOnly ? "推送同步" : "立即同步";
        runBtn.disabled = running || syncing || !currentId;
        if (revertBtn) {
            const revertAction = resolveLanSyncRevertAction({
                direction: liveDirection,
                currentId,
                running,
                syncing,
                paused,
                summary: st?.summary,
            });
            revertBtn.style.display = revertAction.visible ? "" : "none";
            revertBtn.disabled = revertAction.disabled;
            revertBtn.title = revertAction.title;
            revertBtn.dataset.revertReason = revertAction.reason;
            revertBtn.setAttribute("aria-disabled", revertAction.disabled ? "true" : "false");
        }
        if (overrideBtn) {
            overrideBtn.style.display = sendOnly ? "" : "none";
            overrideBtn.disabled = running || syncing || !currentId;
        }
        if (conflictMergeBtn) {
            const sameTask = !!conflictMergeTask && conflictMergeTask.id === currentId;
            const action = resolveLanSyncConflictMergeAction({
                entries: sameTask ? conflictMergeEntries : [],
                hasTask: sameTask,
                running,
                syncing,
            });
            conflictMergeBtn.style.display = action.visible ? "" : "none";
            conflictMergeBtn.disabled = action.disabled;
            conflictMergeBtn.title = action.title;
            conflictMergeBtn.dataset.mergeReason = action.reason;
            conflictMergeBtn.setAttribute("aria-disabled", action.disabled ? "true" : "false");
        }
        pauseBtn.style.display = running ? "" : "none";
        pauseBtn.disabled = !running;
        cancelBtn.style.display = running || paused ? "" : "none";
        cancelBtn.disabled = !running && !paused;
    };

    const cur = (): LanSyncTask | undefined => tasks.find(t => t.id === currentId);

    const renderTasks = (): void => {
        if (!lanSyncMainUiApplies(mainClosed)) return;
        if (tasks.length === 0) {
            tasksEl.innerHTML = `<div class="syfe-lansync__empty">还没有任务</div>`;
            return;
        }
        tasksEl.innerHTML = tasks.map(t => `
            <div class="syfe-lansync__task${t.id === currentId ? " syfe-lansync__task--on" : ""}" data-id="${esc(t.id)}">
                <span class="syfe-lansync__task-name">${esc(t.name || t.id)}</span>
                <span class="syfe-lansync__task-sub">${esc(deviceLocalRoot(t))}${t.group ? ` · 分组 ${t.group}` : ""}${getLanAutoMinutes(plugin, t) > 0 ? ` · 自动 ${getLanAutoMinutes(plugin, t)}′` : ""}${t.liveSync ? " · 实时" : ""}${t.collab ? " · 协作" : ""}${t.skipCloudPlaceholders ? " · 跳过未下载" : ""}${t.ignorePermissions ? " · 忽略权限" : ""}${t.copyOwnershipFromParent ? " · 属主继承" : ""}${t.syncOwnership ? " · 同步属主" : ""}${t.sendOwnership ? " · 发送属主" : ""}${t.syncXattrs ? " · 同步扩展属性" : ""}${t.sendXattrs ? " · 发送扩展属性" : ""}${t.disableSparseFiles ? " · 禁用稀疏文件" : ""}${t.blockPullOrder && normalizeLanSyncBlockPullOrder(t.blockPullOrder) !== "inOrder" ? ` · 块顺序 ${normalizeLanSyncBlockPullOrder(t.blockPullOrder) === "random" ? "随机" : "标准"}` : ""}${t.numConnections && normalizeLanSyncNumConnections(t.numConnections) > 1 ? ` · 并行 ${normalizeLanSyncNumConnections(t.numConnections)} 路` : ""}${t.hashers && normalizeLanSyncHashers(t.hashers) > 0 ? ` · 哈希 ${normalizeLanSyncHashers(t.hashers)} 路` : ""}${t.copiers && normalizeLanSyncCopiers(t.copiers) > 0 ? ` · 复制 ${normalizeLanSyncCopiers(t.copiers)} 路` : ""}${t.blockIndexing === false ? " · 无块索引" : " · 块索引"}${t.blockIndexing !== false && t.crossFolderBlockReuse !== false ? " · 跨文件夹块复用" : ""}${t.blockPulling === false ? " · 不拉取块" : ""}${t.receiveEncrypted ? " · 接收端加密" : ""}${String(t.folderEncryptionPassword || "").trim() ? " · 加密发送" : ""}${untrustedLanLinkForTask(plugin.config, t) ? " · 不受信任设备" : ""}${t.paused ? " · 已暂停" : ""}${t.versioningType && t.versioningType !== "none" ? " · 版本" : ""}</span>
            </div>`).join("");
    };

    const fillEditor = (): void => {
        invalidateTaskPing();
        const t = cur();
        inputOf("#syfe-ls-name").value = t?.name || "";
        inputOf("#syfe-ls-group").value = t?.group || "";
        inputOf("#syfe-ls-root").value = t ? deviceLocalRoot(t) : "";
        inputOf("#syfe-ls-root").title = t ? rootScopeTitle(t) : "";
        // 只展示本机目录;另一平台的目录在提示行里说明,避免用户以为被清空了
        const other = otherPlatformRoot(t);
        const mirror = other.path.startsWith(`${MOBILE_MIRROR_BASE}/`);
        q("#syfe-ls-root-scope").textContent = other.path
            ? `${other.label}用的是 ${other.path}${mirror ? "（按盘符自动映射，改本端目录会跟着更新）" : "，本机修改不会改动它"}`
            : "";
        inputOf("#syfe-ls-url").value = t?.remoteUrl || "";
        inputOf("#syfe-ls-token").value = t?.remoteToken || "";
        (q("#syfe-ls-dir") as HTMLSelectElement).value = t?.direction || "both";
        const autoInput = inputOf("#syfe-ls-auto") as HTMLInputElement;
        delete autoInput.dataset.liveBackup;
        autoInput.disabled = false;
        autoInput.placeholder = "0 = 跟随全局(默认 1 分钟);单位分钟";
        autoInput.value = t ? String(t.autoMinutes || 0) : "";
        // 实时同步默认开启:新建任务直接勾选;旧任务字段缺省也视为开启,只有显式关闭才是未勾选。
        inputOf("#syfe-ls-live").checked = t ? t.liveSync !== false : true;
        inputOf("#syfe-ls-fswatch").checked = t ? t.fsWatcherEnabled !== false : true;
        syncAutoFieldState();
        inputOf("#syfe-ls-collab").checked = t?.collab === true;
        {
            const poll = normalizeLanCollabPollMs(t?.collabPollMs);
            inputOf("#syfe-ls-collab-poll").value = poll === undefined ? "" : String(poll);
        }
        inputOf("#syfe-ls-skip-cloud-placeholders").checked = t?.skipCloudPlaceholders === true;
        inputOf("#syfe-ls-ignore-permissions").checked = t?.ignorePermissions === true;
        inputOf("#syfe-ls-copy-ownership").checked = t?.copyOwnershipFromParent === true && t?.syncOwnership !== true;
        inputOf("#syfe-ls-sync-ownership").checked = t?.syncOwnership === true;
        inputOf("#syfe-ls-send-ownership").checked = t?.sendOwnership === true;
        syncOwnershipFieldState();
        inputOf("#syfe-ls-sync-xattrs").checked = t?.syncXattrs === true;
        inputOf("#syfe-ls-send-xattrs").checked = t?.sendXattrs === true;
        {
            const xf = normalizeLanSyncXattrFilter(t?.xattrFilter);
            xattrFilterEntries = xf.entries.map(e => ({match: e.match, permit: e.permit}));
            xattrMaxSingleInput.value = String(xf.maxSingleEntrySize);
            xattrMaxTotalInput.value = String(xf.maxTotalSize);
            syncXattrsFieldState();
        }
        inputOf("#syfe-ls-encrypt").checked = t?.encrypt === true;
        inputOf("#syfe-ls-mirror-deletes").checked = t?.mirrorDeletes === true;
        inputOf("#syfe-ls-ignore-remote-deletes").checked = t?.ignoreRemoteDeletes === true;
        inputOf("#syfe-ls-ignore-deletes").checked = t?.ignoreDeletes === true;
        inputOf("#syfe-ls-delete-conflict-wins").checked = t?.deleteConflictWins === true;
        inputOf("#syfe-ls-allow-ignored").checked = t?.allowIgnoredPath === true;
        inputOf("#syfe-ls-maxmb").value = t?.maxFileBytes ? String(Math.round(t.maxFileBytes / 1024 / 1024)) : "";
        fillSyncProfileSelect(q("#syfe-ls-scope-profile") as HTMLSelectElement, syncProfiles.profiles, t?.scopeId || syncProfiles.defaultId);
        taOf("#syfe-ls-include").value = t?.includeRules || "";
        taOf("#syfe-ls-exclude").value = t?.excludeRules || "";
        const optStr = (v: any): string => v === undefined || v === null ? "" : String(v);
        inputOf("#syfe-ls-ignore-syntax").value = t?.ignoreSyntax === "glob" ? "glob" : "regex";
        inputOf("#syfe-ls-order").value = t?.transferOrder || "default";
        (q("#syfe-ls-block-pull-order") as HTMLSelectElement).value = normalizeLanSyncBlockPullOrder(t?.blockPullOrder);
        {
            const nc = normalizeLanSyncNumConnections(t?.numConnections);
            (q("#syfe-ls-num-connections") as HTMLInputElement).value = nc > 1 ? String(nc) : "";
        }
        inputOf("#syfe-ls-compression").value = normalizeLanCompression(t?.compression) || "";
        inputOf("#syfe-ls-version-type").value = t?.versioningType || "none";
        inputOf("#syfe-ls-version-keep").value = optStr(t?.versionKeep);
        inputOf("#syfe-ls-version-cleanout").value = optStr(t?.versionCleanoutDays);
        inputOf("#syfe-ls-version-maxage").value = optStr(t?.versionMaxAgeDays);
        inputOf("#syfe-ls-version-maxsize").value = optStr(t?.versionMaxSizeMb);
        inputOf("#syfe-ls-version-command").value = t?.versionCommand || "";
        taOf("#syfe-ls-version-env").value = t?.versionEnv || "";
        (q("#syfe-ls-copy-range") as HTMLSelectElement).value = normalizeLanCopyRangeMethod(t?.copyRangeMethod);
        inputOf("#syfe-ls-allowed-nets").value = normalizeLanAllowedRemoteNets(t?.allowedRemoteNets).join(", ");
        inputOf("#syfe-ls-version-dir").value = t?.versionDir || "";
        inputOf("#syfe-ls-version-cleanup").value = optStr(t?.versionCleanupIntervalMin);
        inputOf("#syfe-ls-max-conflicts").value = optStr(t?.maxConflicts);
        inputOf("#syfe-ls-max-concurrent").value = optStr(t?.maxConcurrentWrites);
        const cp = normalizeLanSyncCopiers(t?.copiers);
        inputOf("#syfe-ls-copiers").value = cp > 0 ? String(cp) : "";
        inputOf("#syfe-ls-max-pending").value = optStr(t?.maxPendingKiB);
        inputOf("#syfe-ls-max-send").value = optStr(t?.maxSendKbps);
        inputOf("#syfe-ls-max-recv").value = optStr(t?.maxRecvKbps);
        inputOf("#syfe-ls-min-free").value = optStr(t?.minDiskFreeMb);
        inputOf("#syfe-ls-mtime-window").value = optStr(t?.modTimeWindowSec);
        inputOf("#syfe-ls-watcher-delay").value = optStr(t?.watcherDelaySec);
        inputOf("#syfe-ls-watcher-timeout").value = optStr(t?.fsWatcherTimeoutSec);
        inputOf("#syfe-ls-marker-name").value = t?.markerName || "";
        inputOf("#syfe-ls-scan-progress-interval").value = optStr(t?.scanProgressIntervalSec);
        const hz = normalizeLanSyncHashers(t?.hashers);
        inputOf("#syfe-ls-hashers").value = hz > 0 ? String(hz) : "";
        inputOf("#syfe-ls-pull-delay").value = optStr(t?.pullDelaySec);
        inputOf("#syfe-ls-pull-pause").value = optStr(t?.pullPauseSec);
        inputOf("#syfe-ls-keep-temp").value = optStr(t?.keepTemporariesHours);
        inputOf("#syfe-ls-rescan-interval").value = optStr(t?.rescanIntervalSec);
        inputOf("#syfe-ls-disable-fsync").checked = t?.disableFsync === true;
        inputOf("#syfe-ls-disable-sparse-files").checked = t?.disableSparseFiles === true;
        inputOf("#syfe-ls-case-sensitive").checked = t?.caseSensitiveFS === true;
        inputOf("#syfe-ls-junctions").checked = t?.junctionsAsDirs === true;
        // 新任务默认开启自动文件名规范化（对齐 Syncthing AutoNormalize 默认 true）；旧任务未保存字段时按开启显示
        inputOf("#syfe-ls-auto-normalize").checked = t ? t.autoNormalize !== false : true;
        // 新任务与旧任务缺省均开启块索引/跨文件夹块复用（对齐 Syncthing BlockIndexing / CrossFolderBlockReuse 默认 true）
        inputOf("#syfe-ls-block-indexing").checked = t ? t.blockIndexing !== false : true;
        inputOf("#syfe-ls-cross-folder-block-reuse").checked = t ? t.crossFolderBlockReuse !== false : true;
        inputOf("#syfe-ls-block-pulling").checked = t ? t.blockPulling !== false : true;
        receiveEncryptedInput.checked = t?.receiveEncrypted === true;
        folderEncPasswordInput.value = t?.folderEncryptionPassword || "";
        syncFolderEncFieldState();
        inputOf("#syfe-ls-paused").checked = t?.paused === true;
        inputOf("#syfe-ls-wifi-only").checked = t?.syncWifiOnly === true;
        inputOf("#syfe-ls-allow-mobile").checked = t?.syncAllowMobileData !== false;
        inputOf("#syfe-ls-allow-metered").checked = t?.syncAllowMeteredWifi !== false;
        inputOf("#syfe-ls-allow-roaming").checked = t?.syncAllowRoaming !== false;
        inputOf("#syfe-ls-power-source").value = t?.batteryOnly === true && t?.chargingOnly !== true
            ? "battery" : (t?.chargingOnly === true ? "charger" : "any");
        inputOf("#syfe-ls-min-battery").value = optStr(t?.minBatteryPct);
        inputOf("#syfe-ls-schedule-interval").value = optStr(t?.scheduleIntervalMin);
        // 新任务默认开启“省电模式时不自动同步”（对齐 Syncthing Android 默认 true）；旧任务未保存过该字段时保持关闭
        inputOf("#syfe-ls-respect-battery-saving").checked = t ? t.respectBatterySaving === true : true;
        inputOf("#syfe-ls-respect-master-sync").checked = t?.respectMasterSync === true;
        inputOf("#syfe-ls-allow-flight").checked = t?.allowFlightMode === true;
        inputOf("#syfe-ls-time-schedule").checked = t?.runOnTimeSchedule === true;
        inputOf("#syfe-ls-sync-duration").value = optStr(t?.syncDurationMin);
        inputOf("#syfe-ls-sleep-interval").value = optStr(t?.sleepIntervalMin);
        inputOf("#syfe-ls-complete-script").checked = t?.syncCompleteScript === true;
        inputOf("#syfe-ls-use-wifi-whitelist").checked = t ? t.syncUseWifiWhitelist !== false : true;
        inputOf("#syfe-ls-wifi-whitelist").value = t?.syncWifiWhitelist || "";
        remoteRootSel.innerHTML = t?.remoteRootId
            ? `<option value="${esc(t.remoteRootId)}">${esc(t.remoteRootId)}</option>` : "";
    };

    const setReport = (report: LanSyncReport | null, text?: string, task?: LanSyncTask): void => {
        if (!lanSyncMainUiApplies(mainClosed)) return;
        reportEl.textContent = text ?? (report ? formatLanSyncReport(report) : "");
        const entries = report && task ? collectLanSyncConflictMergeEntries(report) : [];
        conflictMergeEntries = entries;
        conflictMergeTask = entries.length && task ? {...task} : null;
        conflictMergeReport = report && entries.length
            ? {...report, conflictCopies: [...(report.conflictCopies || [])]}
            : null;
        refreshRunButtons();
    };

    const renderPeers = (): void => {
        if (!lanSyncMainUiApplies(mainClosed)) return;
        if (!lanDiscoverySupported()) {
            peersEl.innerHTML = `<div class="syfe-lansync__peer-empty">移动端不支持设备发现;请直接填写桌面端的 IP:端口</div>`;
            return;
        }
        const peers = listLanPeers();
        if (!peers.length) {
            peersEl.innerHTML = `<div class="syfe-lansync__peer-empty">同网段暂未发现设备。确认对端已开「启用同步服务端」,并在同一 Wi-Fi/热点;防火墙需放行 UDP ${getLanDiscoverySettings(plugin).port} 与 TCP 同步端口。</div>`;
            return;
        }
        peersEl.innerHTML = peers.map(peer => {
            const roots = peer.roots.length
                ? `${peer.roots.length} 个共享根 · ${esc(peer.roots[0].name || peer.roots[0].id)}`
                : "对端暂无共享任务(或未启用同步服务端)";
            const disabled = peer.port > 0 ? "" : " disabled";
            return `<div class="syfe-lansync__peer">
                <div class="syfe-lansync__peer-main">
                    <b>${esc(peer.name)}</b>
                    <span>${esc(peer.address)}:${peer.port || "?"}</span>
                    <span class="syfe-lansync__peer-sub">${roots}</span>
                </div>
                <button class="b3-button b3-button--text" data-peer-use="${esc(peer.deviceId)}"${disabled}>使用</button>
            </div>`;
        }).join("");
    };

    const applyConnectionString = (): void => {
        const input = inputOf("#syfe-ls-conn");
        const parsed = parseLanConnectionString(input.value);
        if (!parsed) {
            showMessage("连接串格式不对:应形如 syfe-lan://192.168.1.20:39099?token=...", 4000, "error");
            return;
        }
        if (invalidateTaskPing()) statusEl.textContent = "连接信息已修改，请重新测试连接";
        inputOf("#syfe-ls-url").value = parsed.url;
        if (parsed.token) inputOf("#syfe-ls-token").value = parsed.token;
        if (parsed.rootId) {
            remoteRootSel.innerHTML = `<option value="${esc(parsed.rootId)}">${esc(parsed.rootId)}</option>`;
            remoteRootSel.value = parsed.rootId;
        }
        statusEl.textContent = parsed.token
            ? "连接串已应用(地址 + 令牌 + 共享根)"
            : "连接串已应用,但里面没有令牌;请确认对端连接串是否复制完整";
    };

    const collectEditor = (): LanSyncTask => {
        const existing = cur();
        const maxMb = Math.max(0, Math.floor(Number(inputOf("#syfe-ls-maxmb").value) || 0));
        const optInt = (sel: string, min = 0): number | undefined => {
            const raw = inputOf(sel).value.trim();
            if (raw === "") return undefined;
            const n = Math.floor(Number(raw));
            return Number.isFinite(n) ? Math.max(min, n) : undefined;
        };
        const optNum = (sel: string, min = 0): number | undefined => {
            const raw = inputOf(sel).value.trim();
            if (raw === "") return undefined;
            const n = Number(raw);
            return Number.isFinite(n) ? Math.max(min, n) : undefined;
        };
        const versionMaxSizeParsed = parseLanSyncVersionMaxSizeMb(inputOf("#syfe-ls-version-maxsize").value);
        const ignoreSyntax = (q("#syfe-ls-ignore-syntax") as HTMLSelectElement).value === "glob" ? "glob" : undefined;
        const order = (q("#syfe-ls-order") as HTMLSelectElement).value || "default";
        const blockPullOrder = normalizeLanSyncBlockPullOrder((q("#syfe-ls-block-pull-order") as HTMLSelectElement).value);
        const numConnections = normalizeLanSyncNumConnections((q("#syfe-ls-num-connections") as HTMLInputElement).value);
        const hashers = normalizeLanSyncHashers((q("#syfe-ls-hashers") as HTMLInputElement).value);
        const copiers = normalizeLanSyncCopiers((q("#syfe-ls-copiers") as HTMLInputElement).value);
        const compression = normalizeLanCompression((q("#syfe-ls-compression") as HTMLSelectElement).value);
        const versionType = (q("#syfe-ls-version-type") as HTMLSelectElement).value || "none";
        const powerSource = (q("#syfe-ls-power-source") as HTMLSelectElement).value || "any";
        const xattrsUiVisible = inputOf("#syfe-ls-sync-xattrs").checked || inputOf("#syfe-ls-send-xattrs").checked;
        const xattrFilter = xattrsUiVisible
            ? buildLanSyncXattrFilterFromUi({
                entries: xattrFilterEntries,
                maxSingleEntrySize: xattrMaxSingleInput.value,
                maxTotalSize: xattrMaxTotalInput.value,
            })
            : existing?.xattrFilter;
        const base: LanSyncTask = mergeLanSyncTaskEdits(existing, {
            id: existing?.id || newTaskId(),
            name: inputOf("#syfe-ls-name").value.trim() || "同步任务",
            group: normalizeLanGroupName(inputOf("#syfe-ls-group").value),
            localRoot: existing?.localRoot,
            localRootDesktop: existing?.localRootDesktop,
            localRootMobile: existing?.localRootMobile,
            remoteUrl: inputOf("#syfe-ls-url").value.trim(),
            remoteRootId: remoteRootSel.value || existing?.remoteRootId || "",
            remoteToken: inputOf("#syfe-ls-token").value.trim(),
            direction: ((q("#syfe-ls-dir") as HTMLSelectElement).value || "both") as LanSyncTask["direction"],
            includeRules: taOf("#syfe-ls-include").value,
            excludeRules: taOf("#syfe-ls-exclude").value,
            // 实时同步开启时输入框被暂存清空,保存时保留原间隔,关掉实时同步后还能恢复。
            autoMinutes: Math.max(0, Math.floor(Number(inputOf("#syfe-ls-auto").value || inputOf("#syfe-ls-auto").dataset.liveBackup || "") || 0)),
            liveSync: inputOf("#syfe-ls-live").checked,
            fsWatcherEnabled: inputOf("#syfe-ls-fswatch").checked,
            collab: inputOf("#syfe-ls-collab").checked || undefined,
            collabPollMs: normalizeLanCollabPollMs(inputOf("#syfe-ls-collab-poll").value),
            skipCloudPlaceholders: inputOf("#syfe-ls-skip-cloud-placeholders").checked || undefined,
            ignorePermissions: inputOf("#syfe-ls-ignore-permissions").checked || undefined,
            copyOwnershipFromParent: (!inputOf("#syfe-ls-sync-ownership").checked && inputOf("#syfe-ls-copy-ownership").checked) || undefined,
            syncOwnership: inputOf("#syfe-ls-sync-ownership").checked || undefined,
            sendOwnership: inputOf("#syfe-ls-send-ownership").checked || undefined,
            syncXattrs: inputOf("#syfe-ls-sync-xattrs").checked || undefined,
            sendXattrs: inputOf("#syfe-ls-send-xattrs").checked || undefined,
            xattrFilter,
            encrypt: inputOf("#syfe-ls-encrypt").checked || undefined,
            mirrorDeletes: inputOf("#syfe-ls-mirror-deletes").checked || undefined,
            ignoreRemoteDeletes: inputOf("#syfe-ls-ignore-remote-deletes").checked || undefined,
            ignoreDeletes: inputOf("#syfe-ls-ignore-deletes").checked || undefined,
            deleteConflictWins: inputOf("#syfe-ls-delete-conflict-wins").checked || undefined,
            allowIgnoredPath: inputOf("#syfe-ls-allow-ignored").checked || undefined,
            maxFileBytes: maxMb > 0 ? maxMb * 1024 * 1024 : undefined,
            scopeId: (q("#syfe-ls-scope-profile") as HTMLSelectElement).value !== "__new__"
                ? (q("#syfe-ls-scope-profile") as HTMLSelectElement).value || undefined
                : undefined,
            ...(ignoreSyntax ? {ignoreSyntax} : {}),
            transferOrder: order !== "default" ? order as LanSyncTask["transferOrder"] : undefined,
            blockPullOrder: blockPullOrder !== "inOrder" ? blockPullOrder : undefined,
            numConnections: numConnections > 1 ? numConnections : undefined,
            hashers: hashers > 0 ? hashers : undefined,
            compression,
            versioningType: versionType !== "none" ? versionType as LanSyncTask["versioningType"] : undefined,
            versionKeep: optInt("#syfe-ls-version-keep", 1),
            versionCleanoutDays: optInt("#syfe-ls-version-cleanout", 0),
            versionMaxAgeDays: optInt("#syfe-ls-version-maxage", 1),
            versionMaxSizeMb: versionMaxSizeParsed === undefined ? existing?.versionMaxSizeMb : versionMaxSizeParsed,
            versionCleanupIntervalMin: optInt("#syfe-ls-version-cleanup", 0),
            versionCommand: versionType === "external" ? (inputOf("#syfe-ls-version-command").value.trim() || undefined) : undefined,
            versionEnv: versionType === "external" ? (normalizeLanVersionEnv(taOf("#syfe-ls-version-env").value) || undefined) : undefined,
            copyRangeMethod: (q("#syfe-ls-copy-range") as HTMLSelectElement).value === "all" ? "all" as const : undefined,
            allowedRemoteNets: (() => {
                const normalized = normalizeLanAllowedRemoteNets(inputOf("#syfe-ls-allowed-nets").value);
                return normalized.length ? normalized.join(", ") : undefined;
            })(),
            versionDir: inputOf("#syfe-ls-version-dir").value.trim() || undefined,
            maxConflicts: optInt("#syfe-ls-max-conflicts", 0),
            maxConcurrentWrites: optInt("#syfe-ls-max-concurrent", 0),
            copiers: copiers > 0 ? copiers : undefined,
            maxPendingKiB: (() => {
                const raw = inputOf("#syfe-ls-max-pending").value.trim();
                if (!raw) return undefined;
                const n = Math.floor(Number(raw));
                if (!Number.isFinite(n) || n <= 0) return undefined;
                return Math.min(1048576, Math.max(16384, n));
            })(),
            maxSendKbps: optInt("#syfe-ls-max-send", 0),
            maxRecvKbps: optInt("#syfe-ls-max-recv", 0),
            minDiskFreeMb: (() => {
                const raw = inputOf("#syfe-ls-min-free").value.trim();
                if (!raw) return undefined;
                if (/%$/.test(raw)) {
                    const pct = Number(raw.replace(/%\s*$/, ""));
                    if (!Number.isFinite(pct)) return undefined;
                    return `${Math.max(0, Math.min(100, pct))}%`;
                }
                const n = Number(raw);
                return Number.isFinite(n) ? Math.max(0, n) : undefined;
            })(),
            modTimeWindowSec: optNum("#syfe-ls-mtime-window", 0),
            watcherDelaySec: optNum("#syfe-ls-watcher-delay", 0),
            fsWatcherTimeoutSec: optNum("#syfe-ls-watcher-timeout", 0),
            scanProgressIntervalSec: optNum("#syfe-ls-scan-progress-interval", 0),
            markerName: (() => {
                const raw = inputOf("#syfe-ls-marker-name").value.trim();
                return raw && raw !== ".stfolder" ? raw : undefined;
            })(),
            pullDelaySec: optNum("#syfe-ls-pull-delay", 0),
            pullPauseSec: optNum("#syfe-ls-pull-pause", 0),
            keepTemporariesHours: optNum("#syfe-ls-keep-temp", 0),
            rescanIntervalSec: optInt("#syfe-ls-rescan-interval", 0) || undefined,
            disableFsync: inputOf("#syfe-ls-disable-fsync").checked || undefined,
            disableSparseFiles: inputOf("#syfe-ls-disable-sparse-files").checked || undefined,
            caseSensitiveFS: inputOf("#syfe-ls-case-sensitive").checked || undefined,
            junctionsAsDirs: inputOf("#syfe-ls-junctions").checked || undefined,
            autoNormalize: inputOf("#syfe-ls-auto-normalize").checked ? undefined : false,
            blockIndexing: inputOf("#syfe-ls-block-indexing").checked ? undefined : false,
            crossFolderBlockReuse: inputOf("#syfe-ls-cross-folder-block-reuse").checked ? undefined : false,
            blockPulling: inputOf("#syfe-ls-block-pulling").checked ? undefined : false,
            receiveEncrypted: inputOf("#syfe-ls-receive-encrypted").checked || undefined,
            folderEncryptionPassword: (() => {
                const raw = inputOf("#syfe-ls-folder-encryption-password").value.trim();
                return raw || undefined;
            })(),
            paused: inputOf("#syfe-ls-paused").checked || undefined,
            syncWifiOnly: inputOf("#syfe-ls-wifi-only").checked || undefined,
            syncAllowMobileData: inputOf("#syfe-ls-allow-mobile").checked ? undefined : false,
            syncAllowMeteredWifi: inputOf("#syfe-ls-allow-metered").checked ? undefined : false,
            syncAllowRoaming: inputOf("#syfe-ls-allow-roaming").checked ? undefined : false,
            chargingOnly: powerSource === "charger" || undefined,
            batteryOnly: powerSource === "battery" || undefined,
            minBatteryPct: optInt("#syfe-ls-min-battery", 0),
            respectBatterySaving: inputOf("#syfe-ls-respect-battery-saving").checked || undefined,
            respectMasterSync: inputOf("#syfe-ls-respect-master-sync").checked || undefined,
            allowFlightMode: inputOf("#syfe-ls-allow-flight").checked || undefined,
            runOnTimeSchedule: inputOf("#syfe-ls-time-schedule").checked || undefined,
            syncDurationMin: optInt("#syfe-ls-sync-duration", 1),
            sleepIntervalMin: optInt("#syfe-ls-sleep-interval", 1),
            syncCompleteScript: inputOf("#syfe-ls-complete-script").checked || undefined,
            scheduleIntervalMin: optInt("#syfe-ls-schedule-interval", 0),
            syncUseWifiWhitelist: inputOf("#syfe-ls-use-wifi-whitelist").checked ? undefined : false,
            syncWifiWhitelist: inputOf("#syfe-ls-wifi-whitelist").value.trim() || undefined,
            lastSyncTs: existing?.lastSyncTs,
        });
        // 只写本机平台的目录字段;另一端若是「按盘符推出来的镜像」就一起更新
        return applyDeviceRoot(base, inputOf("#syfe-ls-root").value.trim(), {mirrorPeer: true});
    };

    const saveCurrent = async (silent = false): Promise<void> => {
        const start = lanSyncMainSaveLifecyclePlan(mainClosed, "start", silent);
        if (!start.proceed) return;
        const t = collectEditor();
        // 正则校验:无效正则保存时直接拦下,避免运行时静默忽略;glob 模式下黑名单按 .stignore 语义解析
        const ruleChecks: Array<[string, string]> = [["白名单", t.includeRules]];
        if (t.ignoreSyntax !== "glob") ruleChecks.push(["黑名单", t.excludeRules]);
        for (const [label, text] of ruleChecks) {
            const bad = validateSyncRuleText(text).invalid[0];
            if (bad) {
                showMessage(`${label}规则无效: ${bad.raw}（${bad.reason}）`, 4000, "error");
                return;
            }
        }
        if (t.versioningType === "external") {
            if (!t.versionCommand) {
                showMessage("版本保留选 external 时需要填写版本命令（命令负责把原文件移走或删除）", 4000, "error");
                return;
            }
            const commandCheck = validateLanExternalVersionCommand(t.versionCommand);
            if (!commandCheck.ok) {
                showMessage(commandCheck.error, 4500, "error");
                return;
            }
        }
        try {
            resolveLanVersionDir({versionDir: t.versionDir, markerName: t.markerName});
        } catch (e) {
            showMessage(`版本目录无效：${(e as Error)?.message || e}`, 4000, "error");
            return;
        }
        if (!deviceLocalRoot(t)) {
            showMessage(isMobileFrontend()
                ? "请填写本端目录:移动端填工作空间内路径(如 /data/笔记 或 /external)或共享文件夹路径(如 shared://Download/SiYuan)"
                : "请填写本端目录:/data/笔记 或本机路径 E:\\Notes", 4000, "error");
            return;
        }
        if (t.receiveEncrypted && t.folderEncryptionPassword) {
            showMessage("接收端加密目录与加密密码不能同时设置：受信任端填密码，对端只勾选接收端加密目录", 4500, "error");
            return;
        }
        if (t.folderEncryptionPassword && t.direction !== "push") {
            showMessage("接收端加密任务仅支持「仅推送」方向（受信任端 → 接收端加密目录）", 4500, "error");
            return;
        }
        const untrustedConflict = lanUntrustedLinkConflictForTask(plugin.config, t);
        if (untrustedConflict) {
            showMessage(untrustedConflict, 5000, "error");
            return;
        }
        const idx = tasks.findIndex(x => x.id === t.id);
        if (idx >= 0) tasks[idx] = t; else tasks.push(t);
        currentId = t.id;
        if (legacyProfilesDirty) {
            const saved = await persistSyncProfiles(plugin, syncProfiles.profiles, syncProfiles.defaultId);
            syncProfiles = saved;
            legacyProfilesDirty = false;
        }
        const beforeTasks = lanSyncMainSaveLifecyclePlan(mainClosed, "before-tasks", silent);
        if (!beforeTasks.persistTasks) return;
        await saveLanSyncTasks(plugin, tasks);
        const afterSave = lanSyncMainSaveLifecyclePlan(mainClosed, "after-tasks", silent);
        if (afterSave.startLiveSync) startLanSyncLiveSync(plugin);
        if (afterSave.renderTasks) renderTasks();
        if (afterSave.refreshButtons) refreshRunButtons();
        if (afterSave.showToast) showMessage("任务已保存", 2000, "info");
    };

    const withTask = (fn: (t: LanSyncTask) => Promise<void>): (() => void) => {
        return () => {
            if (syncing) return;
            const start = lanSyncMainWithTaskPlan(mainClosed, "start");
            if (!start.proceed || !start.saveCurrent) return;
            void (async () => {
                syncing = true;
                try {
                    // 先把编辑器当前内容落盘,再取最新的任务对象(编辑未保存也生效)
                    await saveCurrent(true);
                    const afterSave = lanSyncMainWithTaskPlan(mainClosed, "after-save");
                    if (!afterSave.proceed || !afterSave.runAction) return;
                    const t = cur();
                    if (!t) return;
                    await fn(t);
                } catch (e) {
                    const after = lanSyncMainAfterAction(mainClosed, false);
                    if (after.applyUi) {
                        statusEl.textContent = "";
                        if (after.failureReport) setReport(null, `失败: ${(e as Error)?.message || e}`);
                    }
                } finally {
                    const end = lanSyncMainWithTaskPlan(mainClosed, "finally");
                    if (end.resetSyncing) syncing = false;
                    if (end.refreshButtons) refreshRunButtons();
                }
            })();
        };
    };

    // 任务列表点击切换
    tasksEl.addEventListener("click", (e: MouseEvent) => {
        const el = (e.target as HTMLElement).closest("[data-id]") as HTMLElement | null;
        if (!el) return;
        currentId = el.dataset.id || "";
        renderTasks();
        fillEditor();
        setReport(null, "");
        statusEl.textContent = "";
        refreshRunButtons();
    });

    q("#syfe-ls-conn-apply").addEventListener("click", applyConnectionString);
    const onTaskConnectionEdited = (): void => {
        if (invalidateTaskPing()) statusEl.textContent = "连接信息已修改，请重新测试连接";
    };
    q("#syfe-ls-url").addEventListener("input", onTaskConnectionEdited);
    q("#syfe-ls-token").addEventListener("input", onTaskConnectionEdited);
    q("#syfe-ls-ignored-deletes").addEventListener("click", () => {
        void (async () => {
            if (syncing) return;
            // 先把编辑器内容落盘，再带着当前任务 id 打开标记管理面板
            await saveCurrent(true);
            const follow = lanSyncMainAsyncFollowupAction(mainClosed, true);
            if (follow.openDialog) openLanIgnoredDeletesDialog(plugin as any, currentId || undefined);
        })();
    });
    q("#syfe-ls-conn-qr").addEventListener("click", () => {
        const text = inputOf("#syfe-ls-conn").value.trim();
        if (!text) {
            showMessage("先把连接串粘贴到输入框,或到设置页「连接信息」里生成二维码", 3500, "error");
            return;
        }
        openLanPairingDialog(text, "局域网任务配对");
    });
    q("#syfe-ls-conn-scan").addEventListener("click", () => {
        void (async () => {
            try {
                const text = await pickAndDecodeLanQrImage();
                if (!lanSyncMainUiApplies(mainClosed)) return;
                if (!text) return;
                const parsed = parseLanScannedQrPayload(text, plugin as any);
                if (!parsed) {
                    showMessage("图片中未识别到有效二维码，或内容不是局域网连接串/地址/设备 ID", 4000, "error");
                    return;
                }
                if (parsed.kind === "connection" && /^syfe-temp:\/\//i.test(parsed.raw)) {
                    showMessage("这是临时收发连接串，请在「局域网收发」发送页粘贴或识图", 4000, "info");
                    return;
                }
                if (parsed.kind === "device" && !parsed.baseUrl) {
                    showMessage(parsed.resolvedFrom === "self"
                        ? "这是本机设备 ID 二维码"
                        : "识别到设备 ID，但当前局域网未发现该设备；请确认对方在线且已开启设备发现/同步服务", 4500, "error");
                    return;
                }
                inputOf("#syfe-ls-conn").value = parsed.kind === "connection" ? parsed.raw : parsed.baseUrl;
                applyConnectionString();
                if (parsed.token) inputOf("#syfe-ls-token").value = parsed.token;
                if (parsed.peerName) statusEl.textContent = `已从二维码填入地址（${parsed.peerName}）`;
                showMessage("已识别二维码并填入连接信息", 2500, "info");
            } catch (e) {
                if (!lanSyncMainUiApplies(mainClosed)) return;
                showMessage(`识图失败：${(e as Error)?.message || e}`, 3500, "error");
            }
        })();
    });
    inputOf("#syfe-ls-conn").addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") applyConnectionString();
    });

    // 一键局域网更新插件:从当前选中的对端服务端下载本插件包并由本机内核覆盖安装
    q("#syfe-ls-update-plugin").addEventListener("click", () => {
        if (syncing) return;
        const btn = q("#syfe-ls-update-plugin") as HTMLButtonElement;
        if (btn.disabled) return;
        const start = lanSyncPluginUpdatePlan(mainClosed, "start");
        if (!start.proceed || !start.saveCurrent) return;
        btn.disabled = true;
        statusEl.textContent = "正在从对端下载插件包并安装…";
        setReport(null, "");
        void (async () => {
            try {
                await saveCurrent(true);
                const afterSave = lanSyncPluginUpdatePlan(mainClosed, "after-save");
                if (!afterSave.proceed || !afterSave.updatePlugin) return;
                const t = cur();
                if (!t) throw new Error("请先保存一个局域网任务");
                const res = await lanUpdatePluginFromPeer(plugin, t.id);
                const done = lanSyncPluginUpdatePlan(mainClosed, "after-update");
                if (done.applyUi) {
                    const from = res.previousVersion ? `${res.previousVersion} → ` : "";
                    statusEl.textContent = `插件更新完成：${from}${res.version || "新版本"}（思源将自动重载插件）`;
                    setReport(null, `已从对端更新插件：${from}${res.version || "新版本"}`);
                    if (done.showToast) showMessage(`插件已更新：${from}${res.version || "新版本"}`, 5000, "info");
                }
            } catch (e) {
                const msg = (e as Error)?.message || String(e);
                const fail = lanSyncPluginUpdatePlan(mainClosed, "after-error");
                if (fail.applyUi) {
                    statusEl.textContent = "";
                    setReport(null, `更新插件失败: ${msg}`);
                    if (fail.showError) showMessage(`更新插件失败：${msg}`, 5000, "error");
                }
            } finally {
                const end = lanSyncPluginUpdatePlan(mainClosed, "finally");
                if (end.restoreButton) btn.disabled = false;
            }
        })();
    });

    const stopPeerTimer = (): void => {
        if (peerTimer) {
            clearInterval(peerTimer);
            peerTimer = null;
        }
    };
    const scanPeers = (seconds = 12): void => {
        if (!lanDiscoverySupported()) {
            showMessage("设备发现仅桌面端可用;移动端请直接填对端地址", 3500, "info");
            return;
        }
        const discoveryCfg = getLanDiscoverySettings(plugin);
        if (!discoveryCfg.enabled) {
            if (lanSyncMainUiApplies(mainClosed)) showMessage("局域网设备发现已关闭，请在设置 → 局域网同步中开启", 3200, "info");
            return;
        }
        startLanDiscovery(plugin);
        stopPeerTimer();
        let left = seconds;
        scanStateEl.textContent = `扫描中…(${discoveryCfg.port})`;
        renderPeers();
        peerTimer = setInterval(() => {
            if (!lanSyncMainUiApplies(mainClosed)) {
                stopPeerTimer();
                return;
            }
            left -= 1;
            renderPeers();
            if (left <= 0) {
                stopPeerTimer();
                const count = listLanPeers().length;
                scanStateEl.textContent = count ? `发现 ${count} 台设备` : "未发现设备";
            } else {
                scanStateEl.textContent = `扫描中…剩余 ${left}s`;
            }
        }, 1000);
    };
    q("#syfe-ls-scan").addEventListener("click", () => scanPeers());
    q("#syfe-ls-autoswitch").addEventListener("click", () => {
        const urlInput = inputOf("#syfe-ls-url");
        const oldUrl = urlInput.value.trim();
        if (!oldUrl) {
            showMessage("请先填写对端地址（至少包含端口），再自动搜索同网段地址", 3200, "info");
            return;
        }
        const token = inputOf("#syfe-ls-token").value.trim() || String((plugin as any)?.config?.lanSyncToken || "").trim();
        if (!token) {
            showMessage("缺少对端令牌：请先填写对端令牌，或在设置页生成/复制连接串", 3500, "error");
            return;
        }
        const btn = q("#syfe-ls-autoswitch") as HTMLButtonElement;
        if (btn.disabled) return;
        cancelAutoSwitch();
        const controller = new AbortController();
        autoSwitchAbort = controller;
        btn.disabled = true;
        scanStateEl.textContent = "正在搜索同网段同步服务…";
        void (async () => {
            try {
                const oldRoot = remoteRootSel.value || "";
                const res = await scanLanSyncServer({
                    urls: [oldUrl],
                    token,
                    expectedRootId: oldRoot || undefined,
                    signal: controller.signal,
                });
                if (!lanSyncAutoSwitchShouldApply(controller, autoSwitchAbort, dialog.element?.isConnected === true)) return;
                if (!res) {
                    scanStateEl.textContent = "未找到同一令牌的同步服务";
                    showMessage("当前网段没有找到同一令牌的同步服务，请确认对端已开启同步服务端、两端在同一网络", 4500, "error");
                    return;
                }
                invalidateTaskPing();
                urlInput.value = res.url;
                if (res.roots.length) {
                    const keep = oldRoot && res.roots.some(r => r.id === oldRoot) ? oldRoot : res.roots[0].id;
                    remoteRootSel.innerHTML = res.roots
                        .map(root => `<option value="${esc(root.id)}">${esc(root.name || root.id)}（${esc(root.id)}）</option>`)
                        .join("");
                    remoteRootSel.value = keep;
                }
                scanStateEl.textContent = `已切换到 ${res.ip}:${res.port}（${res.device}）`;
                showMessage(`已找到同步服务 ${res.device}，地址已填入，点「保存任务」生效`, 3200, "info");
            } catch (e) {
                if (!lanSyncAutoSwitchShouldApply(controller, autoSwitchAbort, dialog.element?.isConnected === true)) return;
                scanStateEl.textContent = "搜索失败";
                showMessage(`搜索失败：${(e as Error)?.message || e}`, 4000, "error");
            } finally {
                if (autoSwitchAbort === controller) autoSwitchAbort = null;
                if (!controller.signal.aborted) btn.disabled = false;
            }
        })();
    });
    peersEl.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement).closest("[data-peer-use]") as HTMLElement | null;
        if (!btn) return;
        const peer = listLanPeers().find(item => item.deviceId === btn.dataset.peerUse);
        if (!peer || peer.port <= 0) return;
        invalidateTaskPing();
        inputOf("#syfe-ls-url").value = `http://${formatLanHostForUrl(peer.address)}:${peer.port}`;
        if (peer.roots.length) {
            remoteRootSel.innerHTML = peer.roots
                .map(root => `<option value="${esc(root.id)}">${esc(root.name)}(${esc(root.id)})</option>`)
                .join("");
            remoteRootSel.value = peer.roots[0].id;
        }
        statusEl.textContent = peer.roots.length
            ? `已填入 ${peer.name} (${formatLanHostForDisplay(peer.address)}:${peer.port});共享根已选,点「测试连接」前请先填对端令牌或粘贴连接串`
            : `已填入 ${peer.name},但对端还没有共享任务:请先在对端建一个同步任务`;
    });

    const forceModeSel = q("#syfe-ls-force-mode") as HTMLSelectElement;
    let forceModeBusy = false;
    forceModeSel.addEventListener("change", async () => {
        const prevMode = String(plugin.config?.lanSyncForceMode || "");
        const gate = lanSyncForceModePlan(mainClosed, forceModeBusy, "gate");
        if (!gate.allow) {
            if (!mainClosed && !forceModeBusy) forceModeSel.value = prevMode;
            return;
        }
        forceModeBusy = true;
        if (gate.disableSelect) forceModeSel.disabled = true;
        try {
            const mode = await setLanSyncForceMode(plugin as any, forceModeSel.value);
            const ui = lanSyncForceModePlan(mainClosed, forceModeBusy, "ok");
            if (!ui.applyUi) return;
            forceModeSel.value = mode;
            if (ui.showSuccess) {
                showMessage(mode === "force-start" ? "已全局强制启动自动同步（忽略运行条件；手动同步不受影响）"
                    : mode === "force-stop" ? "已全局强制停止自动同步（手动「立即同步」仍可运行）"
                        : "自动同步恢复按任务条件运行", 3200, "info");
            }
        } catch (e) {
            const ui = lanSyncForceModePlan(mainClosed, forceModeBusy, "error");
            if (!ui.applyUi) return;
            forceModeSel.value = String(plugin.config?.lanSyncForceMode || prevMode);
            if (ui.showError) showMessage(`切换自动同步模式失败：${(e as Error)?.message || e}`, 4500, "error");
        } finally {
            if (lanSyncForceModePlan(mainClosed, forceModeBusy, "ok").resetBusy) {
                forceModeBusy = false;
                forceModeSel.disabled = false;
            }
        }
    });

    q("#syfe-ls-new").addEventListener("click", () => {
        const t: LanSyncTask = {
            id: newTaskId(),
            name: "同步任务",
            localRoot: "",
            remoteUrl: "",
            remoteRootId: "",
            remoteToken: "",
            direction: "both",
            includeRules: "",
            excludeRules: DEFAULT_SYNC_EXCLUDE_RULES,
        };
        tasks.push(t);
        currentId = t.id;
        renderTasks();
        fillEditor();
        refreshRunButtons();
    });

    q("#syfe-ls-del").addEventListener("click", () => {
        if (!cur()) return;
        tasks = tasks.filter(t => t.id !== currentId);
        currentId = tasks[0]?.id || "";
        void saveLanSyncTasks(plugin, tasks);
        renderTasks();
        fillEditor();
        setReport(null, "");
        refreshRunButtons();
    });

    q("#syfe-ls-scope-profile").addEventListener("change", () => {
        const select = q("#syfe-ls-scope-profile") as HTMLSelectElement;
        if (select.value !== "__new__") return;
        void (async () => {
            const result = await createSyncProfileInteractive(plugin, syncProfiles.profiles, syncProfiles.defaultId, () => !mainClosed);
            if (!lanSyncMainUiApplies(mainClosed)) return;
            syncProfiles = {profiles: result.profiles, defaultId: result.defaultId};
            fillSyncProfileSelect(select, syncProfiles.profiles, result.created?.id || syncProfiles.defaultId);
        })();
    });
    q("#syfe-ls-scope-new").addEventListener("click", () => {
        void (async () => {
            const result = await createSyncProfileInteractive(plugin, syncProfiles.profiles, syncProfiles.defaultId, () => !mainClosed);
            if (!lanSyncMainUiApplies(mainClosed)) return;
            syncProfiles = {profiles: result.profiles, defaultId: result.defaultId};
            const select = q("#syfe-ls-scope-profile") as HTMLSelectElement;
            fillSyncProfileSelect(select, syncProfiles.profiles, result.created?.id || syncProfiles.defaultId);
        })();
    });
    q("#syfe-ls-scope-edit").addEventListener("click", () => {
        void (async () => {
            const select = q("#syfe-ls-scope-profile") as HTMLSelectElement;
            const profile = syncProfiles.profiles.find(item => item.id === select.value);
            if (!profile) return;
            syncProfiles = await editSyncProfileInteractive(plugin, syncProfiles.profiles, syncProfiles.defaultId, profile, () => !mainClosed);
            if (!lanSyncMainUiApplies(mainClosed)) return;
            fillSyncProfileSelect(select, syncProfiles.profiles, profile.id);
        })();
    });

    q("#syfe-ls-versions").addEventListener("click", () => {
        void (async () => {
            await saveCurrent(true);
            const t = cur();
            const follow = lanSyncMainAsyncFollowupAction(mainClosed, true);
            if (t && follow.openDialog) openLanSyncVersionsDialog(plugin, t);
        })();
    });
    q("#syfe-ls-save").addEventListener("click", () => void saveCurrent());

    q("#syfe-ls-ping").addEventListener("click", withTask(async (t) => {
        const mySeq = lanSendPingStart(taskPingState);
        if (mySeq === null) return;
        const pingCtrl = new AbortController();
        lanSendPingBindAbort(taskPingState, mySeq, pingCtrl);
        const req = {seq: mySeq, taskId: t.id, url: t.remoteUrl || "", token: t.remoteToken || ""};
        const currentReq = () => ({
            seq: taskPingState.reqSeq,
            taskId: currentId,
            url: inputOf("#syfe-ls-url").value,
            token: inputOf("#syfe-ls-token").value,
        });
        statusEl.textContent = "连接中...";
        try {
            let ping: Awaited<ReturnType<typeof lanPing>>;
            try {
                ping = await lanPing(t, 8000, pingCtrl.signal);
            } catch (e) {
                // 任务切换/连接信息修改会作废序号并中止请求，旧请求失败不再覆盖当前任务状态。
                if (!lanTaskEditPingStillApplies(req, currentReq())) return;
                throw e;
            }
            if (!lanTaskEditPingStillApplies(req, currentReq())) {
                if (currentId === t.id && lanSyncMainUiApplies(mainClosed)) statusEl.textContent = "连接信息已修改，请重新测试连接";
                return;
            }
            if (!lanSyncMainUiApplies(mainClosed)) return;
            const wantedAgent = t.remoteRootId.startsWith("agent:");
            const agentRoots = ping.roots.filter(r => r.id.startsWith("agent:"));
            // 任务指向设备隧道时只列设备根。否则手机掉线时会把桌面自己的
            // lan-xxx 根选进来，下一次同步就变成“桌面同步桌面”。
            const candidates = wantedAgent ? agentRoots : ping.roots;
            const exact = candidates.find(r => r.id === t.remoteRootId);
            if (candidates.length > 0) {
                remoteRootSel.innerHTML = candidates
                    .map(r => `<option value="${esc(r.id)}">${esc(r.name || r.id)}(${esc(r.id)})</option>`)
                    .join("");
                if (!exact) {
                    remoteRootSel.insertAdjacentHTML("afterbegin", `<option value="" disabled selected>请选择共享根</option>`);
                    remoteRootSel.value = "";
                }
            } else {
                // 保留原值,避免“测试连接失败”后随手点保存把 remoteRootId 清空
                const fallback = t.remoteRootId || "";
                remoteRootSel.innerHTML = fallback
                    ? `<option value="${esc(fallback)}">${esc(fallback)} — ${wantedAgent ? "手机端未连接" : "对端没有此任务"}</option>`
                    : `<option value="">(${wantedAgent ? "手机端未连接" : "对端还没有任务"})</option>`;
            }
            if (exact) {
                remoteRootSel.value = exact.id;
                await saveCurrent();
                if (lanSyncMainUiApplies(mainClosed)) statusEl.textContent = `连接成功,已确认共享根 ${exact.id}`;
            } else if (candidates.length === 1) {
                remoteRootSel.value = candidates[0].id;
                await saveCurrent();
                if (lanSyncMainUiApplies(mainClosed)) statusEl.textContent = `连接成功,已切换到共享根 ${candidates[0].id}`;
            } else if (candidates.length > 1) {
                statusEl.textContent = `发现 ${candidates.length} 个共享根,请选择后保存`;
            } else {
                statusEl.textContent = wantedAgent
                    ? "连接成功,但手机端隧道未连接或任务未注册;请在手机上打开思源并确认设备接入在线"
                    : "连接成功,但对端还没有共享任务";
            }
        } finally {
            lanSendPingFinish(taskPingState, mySeq);
        }
    }));

    q("#syfe-ls-baseline").addEventListener("click", () => {
        const t = cur();
        if (!t) return;
        confirm("重置同步基线", `清空任务「${t.name || t.id}」的基线?下次同步会重新比对并建立新基线,不会删除任何文件。`, () => {
            const execution = lanSyncMainConfirmExecutionPlan(mainClosed, "reset-baseline");
            if (!execution.proceed || !execution.clearBaseline) return;
            void (async () => {
                await clearSyncBaseline(plugin, t.id);
                const follow = lanSyncMainAsyncFollowupAction(mainClosed, true);
                if (follow.applyUi) statusEl.textContent = "基线已清空;下次预览/同步会重新建立基线";
                if (follow.showToast) showMessage("同步基线已重置", 2500, "info");
            })();
        });
    });

    q("#syfe-ls-preview").addEventListener("click", withTask(async (t) => {
        if (lanSyncMainUiApplies(mainClosed)) statusEl.textContent = "比对中...";
        const report = await previewLanSync(plugin, t, msg => {
            if (lanSyncMainUiApplies(mainClosed)) statusEl.textContent = msg;
        });
        if (lanSyncMainUiApplies(mainClosed)) statusEl.textContent = report.cancelled ? "差异预览已取消" : "差异预览(未做任何修改)";
        setReport(report, undefined, t);
    }));

    const runSyncOnce = async (t: LanSyncTask, allowBulkDeletes: boolean, keepStatus = false, extraOptions?: {receiveOnlyRevert?: boolean; overrideRemote?: boolean}): Promise<ReturnType<typeof runLanSync>> => {
        const modeLabel = extraOptions?.receiveOnlyRevert ? "还原本地更改" : extraOptions?.overrideRemote ? "覆盖对端更改" : "";
        if (lanSyncMainUiApplies(mainClosed)) statusEl.textContent = allowBulkDeletes ? "已确认批量删除，同步中..." : modeLabel ? `${modeLabel}…` : "同步中...";
        const report = await runLanSync(plugin, t, false, msg => {
            if (!keepStatus && lanSyncMainUiApplies(mainClosed)) statusEl.textContent = msg;
        }, {trigger: "manual", allowBulkDeletes, receiveOnlyRevert: extraOptions?.receiveOnlyRevert === true, overrideRemote: extraOptions?.overrideRemote === true});
        if (!report.cancelled) {
            const completion = lanSyncMainRunCompletionPlan(mainClosed, "sync-finished");
            if (completion.updateTask) t.lastSyncTs = Date.now();
            if (completion.saveTasks) {
                await saveLanSyncTasks(plugin, tasks);
                const afterSave = lanSyncMainRunCompletionPlan(mainClosed, "after-save");
                if (afterSave.applyUi) {
                    if (report.heldDeletions?.length) statusEl.textContent = `批量删除保护：已暂停 ${report.heldDeletions.length} 项删除，等待确认`;
                    else if (modeLabel) statusEl.textContent = `${modeLabel}完成 ${new Date().toLocaleTimeString()}`;
                    else statusEl.textContent = `同步完成 ${new Date().toLocaleTimeString()}`;
                }
            }
        } else {
            const cancelledPlan = lanSyncMainRunCompletionPlan(mainClosed, "cancelled");
            if (cancelledPlan.applyUi) {
                const st = getLanSyncState(t.id);
                statusEl.textContent = st?.phase === "paused" ? "同步已暂停,可继续" : "同步已取消(已完成部分保留)";
            }
        }
        setReport(report, undefined, t);
        refreshRunButtons();
        return report;
    };

    q("#syfe-ls-run").addEventListener("click", withTask(async (t) => {
        const report = await runSyncOnce(t, false);
        const held = report.heldDeletions || [];
        if (held.length > 0 && !report.cancelled) {
            const heldPlan = lanSyncMainRunCompletionPlan(mainClosed, "confirm-held");
            if (!heldPlan.proceed || !heldPlan.showConfirm) return;
            const remote = held.filter(x => x.direction === "deleteRemote").length;
            const local = held.filter(x => x.direction === "deleteLocal").length;
            confirm(
                "批量删除保护",
                `本轮识别到 ${held.length} 个推断删除（本机已删除→删远端 ${remote} 个，云端已删除→删本机 ${local} 个），超过安全阈值，已全部暂停。请先确认不是同步目录/规则配置错误。\n\n确认后才会真正执行删除；不确定时请点「取消」，文件不会改动，基线也会保留。`,
                () => {
                    const execution = lanSyncMainConfirmExecutionPlan(mainClosed, "bulk-delete");
                    if (!execution.proceed || !execution.runSync) return;
                    void (async () => {
                        try {
                            const r2 = await runSyncOnce(t, true);
                            const after = lanSyncMainConfirmExecutionPlan(mainClosed, "bulk-delete");
                            if (!after.notify) return;
                            if (r2.heldDeletions?.length) showMessage(`仍有 ${r2.heldDeletions.length} 项删除被暂停`, 3000, "info");
                            else showMessage("已确认批量删除并完成同步", 2500, "info");
                        } catch (e) {
                            const after = lanSyncMainConfirmExecutionPlan(mainClosed, "bulk-delete");
                            if (after.reportError) setReport(null, `失败: ${(e as Error)?.message || e}`);
                        }
                    })();
                },
            );
        }
    }));

    q("#syfe-ls-resolve-conflicts").addEventListener("click", () => {
        if (syncing) return;
        const task = conflictMergeTask;
        const entries = conflictMergeEntries.slice();
        if (!task || !entries.length) return;
        const built = createLanSyncConflictMergeIo(task);
        if (!built.io) {
            showMessage(`无法打开冲突合并：${built.error || "未找到本端同步目录"}`, 4500, "error");
            return;
        }
        const remaining = new Set(entries);
        let reportConflictCount = Math.max(entries.length, Number(conflictMergeReport?.stats?.conflictCopies) || 0);
        const applyRemainingToReport = (): void => {
            conflictMergeEntries = conflictMergeEntries.filter(e => remaining.has(e));
            if (conflictMergeReport) {
                const nextStats = conflictMergeReport.stats
                    ? {...conflictMergeReport.stats, conflictCopies: Math.min(Number(conflictMergeReport.stats.conflictCopies) || 0, reportConflictCount)}
                    : conflictMergeReport.stats;
                conflictMergeReport = {
                    ...conflictMergeReport,
                    conflictCopies: conflictMergeEntries.slice(),
                    ...(nextStats ? {stats: nextStats} : {}),
                };
                reportEl.textContent = formatLanSyncReport(conflictMergeReport);
            }
            if (conflictMergeEntries.length === 0) {
                conflictMergeTask = null;
                conflictMergeReport = null;
            }
            refreshRunButtons();
        };
        openSyncConflictMergeDialog({
            localRoot: deviceLocalRoot(task),
            entries,
            io: built.io,
            onResolved: (entry) => {
                if (remaining.delete(entry)) reportConflictCount = Math.max(0, reportConflictCount - 1);
                applyRemainingToReport();
                statusEl.textContent = `已合并冲突副本：${task.name || task.id}（剩余 ${conflictMergeEntries.length} 项）`;
            },
            onAllResolved: () => {
                const left = conflictMergeEntries.length;
                reportConflictCount = Math.max(0, reportConflictCount - left);
                remaining.clear();
                applyRemainingToReport();
                statusEl.textContent = `冲突副本已全部合并：${task.name || task.id}`;
            },
        });
    });

    q("#syfe-ls-revert").addEventListener("click", withTask(async (t) => {
        if (t.direction !== "pull") {
            showMessage("只有「仅拉取」任务支持还原本地更改", 3000, "info");
            return;
        }
        confirm(
            "还原本地更改",
            "参考 Receive Only 的「Revert local changes」：\n\n将丢弃本机对「仅拉取」目录的修改、本机新增文件与本机删除，把本机恢复为远端版本。\n不会生成冲突副本；本机新增文件会进插件回收站（若开启版本保留会先归档旧版本）。\n\n确定还原本地更改吗？",
            () => {
                const execution = lanSyncMainConfirmExecutionPlan(mainClosed, "revert-local");
                if (!execution.proceed || !execution.runSync) return;
                void (async () => {
                    try {
                        await runSyncOnce(t, false, false, {receiveOnlyRevert: true});
                    } catch (e) {
                        const after = lanSyncMainConfirmExecutionPlan(mainClosed, "revert-local");
                        if (after.reportError) setReport(null, `还原本地更改失败: ${(e as Error)?.message || e}`);
                    }
                })();
            },
        );
    }));

    q("#syfe-ls-override").addEventListener("click", withTask(async (t) => {
        if (t.direction !== "push") {
            showMessage("只有「仅推送」任务支持覆盖对端更改", 3000, "info");
            return;
        }
        confirm(
            "覆盖对端更改",
            "参考 Send Only 的「Override Changes」：\n\n将以本机目录为准覆盖对端：本机文件全部上传覆盖对端版本，对端多出的文件会被删除（对端进插件回收站），对端删除过的本机文件会重新上传。\n\n此操作会改动对端文件，仅在确认本机是唯一正确版本时使用。确定覆盖对端更改吗？",
            () => {
                const execution = lanSyncMainConfirmExecutionPlan(mainClosed, "override-remote");
                if (!execution.proceed || !execution.runSync) return;
                void (async () => {
                    try {
                        await runSyncOnce(t, false, false, {overrideRemote: true});
                    } catch (e) {
                        const after = lanSyncMainConfirmExecutionPlan(mainClosed, "override-remote");
                        if (after.reportError) setReport(null, `覆盖对端更改失败: ${(e as Error)?.message || e}`);
                    }
                })();
            },
        );
    }));

    pauseBtn.addEventListener("click", () => {
        if (!currentId) return;
        if (!pauseLanSyncTask(currentId)) showMessage("当前没有正在运行的同步任务", 2500, "info");
        refreshRunButtons();
    });
    cancelBtn.addEventListener("click", () => {
        if (!currentId) return;
        if (!cancelLanSyncTask(currentId)) showMessage("当前没有正在运行的同步任务", 2500, "info");
        refreshRunButtons();
    });

    const stateHandler = (): void => {
        const st = currentId ? getLanSyncState(currentId) : undefined;
        if (st?.phase === "running") statusEl.textContent = st.message || "同步中...";
        refreshRunButtons();
    };
    window.addEventListener(LAN_SYNC_STATE_EVENT, stateHandler);
    const storageHandler = (e: StorageEvent): void => {
        if (!e.key || /lanSyncTasks|config/i.test(e.key)) {
            reloadLanSyncStates();
            refreshRunButtons();
        }
    };
    window.addEventListener("storage", storageHandler);
    const originalMainDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const action = lanSyncMainDestroyAction(mainClosed);
        if (!action.cleanup) return;
        mainClosed = true;
        if (action.cleanup) {
            window.removeEventListener(LAN_SYNC_STATE_EVENT, stateHandler);
            window.removeEventListener("storage", storageHandler);
            stopPeerTimer();
            // 0.6.930：关闭对话框即作废在途测试连接，防止旧响应在销毁后继续写回或自动保存共享根。
            invalidateTaskPing();
            cancelAutoSwitch();
        }
        if (action.destroy) originalMainDestroy();
    };

    renderTasks();
    fillEditor();
    refreshRunButtons();
    if (lanDiscoverySupported()) {
        startLanDiscovery(plugin);
        renderPeers();
    } else {
        peersEl.innerHTML = `<div class="syfe-lansync__peer-empty">移动端不支持设备发现;请直接填写桌面端的 IP:端口</div>`;
    }
    return attachDialogHost(plugin, dialog, "lanSync", "局域网同步");
}

/** 历史版本管理（参考 Syncthing Restore Versions）：按文件分组、按名称/归档日期筛选、逐文件选择版本与批量恢复/删除/清空。 */
/** 0.6.969：局域网同步主弹窗未关闭时允许异步 UI 写回。 */
export function lanSyncMainUiApplies(closed: boolean): boolean {
    return closed !== true;
}

/** 0.6.969：保存完成提示仅在主弹窗存活且非静默保存时显示。 */
export function lanSyncMainSaveToastAction(closed: boolean, silent: boolean): boolean {
    return closed !== true && silent !== true;
}

/** 0.6.969：任务操作异步结束仅在主弹窗存活时写回状态与失败报告。 */
export function lanSyncMainAfterAction(closed: boolean, ok: boolean): {applyUi: boolean; failureReport: boolean} {
    const live = closed !== true;
    return {applyUi: live, failureReport: live && ok !== true};
}

/** 0.6.969：主弹窗销毁清理与底层销毁仅在首次调用时执行。 */
export function lanSyncMainDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 测试用：0.6.969 局域网同步主弹窗销毁幂等与异步 UI 写回门控（8 项）。 */
export function lanSyncMainDialogLifecycle0969ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okAlive = lanSyncMainAfterAction(false, true);
    const failAlive = lanSyncMainAfterAction(false, false);
    const okClosed = lanSyncMainAfterAction(true, true);
    const failClosed = lanSyncMainAfterAction(true, false);
    const firstDestroy = lanSyncMainDestroyAction(false);
    const secondDestroy = lanSyncMainDestroyAction(true);
    const checks = [
        {name: "主弹窗未关闭时允许异步 UI 写回", pass: lanSyncMainUiApplies(false) === true && lanSyncMainUiApplies(true) === false},
        {name: "主弹窗关闭后跳过异步 UI 写回", pass: lanSyncMainUiApplies(true) === false},
        {name: "保存完成且非静默时显示提示", pass: lanSyncMainSaveToastAction(false, false) === true},
        {name: "静默保存或主弹窗关闭后不显示保存提示", pass: lanSyncMainSaveToastAction(false, true) === false && lanSyncMainSaveToastAction(true, false) === false},
        {name: "任务操作成功且存活时写回界面", pass: okAlive.applyUi === true && okAlive.failureReport === false},
        {name: "任务操作失败且存活时写回失败报告", pass: failAlive.applyUi === true && failAlive.failureReport === true},
        {name: "任务操作关闭后成功或失败均不写回", pass: okClosed.applyUi === false && okClosed.failureReport === false && failClosed.applyUi === false && failClosed.failureReport === false},
        {name: "主弹窗销毁清理幂等且仅首次销毁", pass: firstDestroy.cleanup === true && firstDestroy.destroy === true && secondDestroy.cleanup === false && secondDestroy.destroy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.970：同步主弹窗异步后续动作（提示、错误、打开后续弹窗）仅在未关闭时执行。 */
export function lanSyncMainAsyncFollowupAction(closed: boolean, ok: boolean): {applyUi: boolean; showToast: boolean; errorToast: boolean; openDialog: boolean} {
    const live = closed !== true;
    const success = live && ok === true;
    return {applyUi: live, showToast: success, errorToast: live && ok !== true, openDialog: success};
}

/** 测试用：0.6.970 同步主弹窗异步入口提示与后续弹窗门控（8 项）。 */
export function lanSyncMainAsyncFollowup0970ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okAlive = lanSyncMainAsyncFollowupAction(false, true);
    const failAlive = lanSyncMainAsyncFollowupAction(false, false);
    const okClosed = lanSyncMainAsyncFollowupAction(true, true);
    const failClosed = lanSyncMainAsyncFollowupAction(true, false);
    const checks = [
        {name: "主弹窗未关闭时允许异步后续写回", pass: okAlive.applyUi === true && failAlive.applyUi === true},
        {name: "主弹窗关闭后禁止异步后续写回", pass: okClosed.applyUi === false && failClosed.applyUi === false},
        {name: "存活且成功时显示成功提示", pass: okAlive.showToast === true && okAlive.errorToast === false},
        {name: "存活且成功时允许打开后续弹窗", pass: okAlive.openDialog === true},
        {name: "存活且失败时显示错误提示", pass: failAlive.errorToast === true && failAlive.showToast === false},
        {name: "存活且失败时不打开后续弹窗", pass: failAlive.openDialog === false},
        {name: "关闭后成功不显示提示也不打开后续弹窗", pass: okClosed.showToast === false && okClosed.errorToast === false && okClosed.openDialog === false},
        {name: "关闭后失败不显示错误提示且不写回", pass: failClosed.showToast === false && failClosed.errorToast === false && failClosed.openDialog === false && lanSyncMainUiApplies(true) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanSyncMainConfirmAction = "reset-baseline" | "bulk-delete" | "revert-local" | "override-remote";

/** 0.6.1004：同步主弹窗确认回调执行计划。弹窗关闭后四类确认均不修改数据、不执行同步、不提示或报错。 */
export function lanSyncMainConfirmExecutionPlan(closed: boolean, action: LanSyncMainConfirmAction): {proceed: boolean; clearBaseline: boolean; runSync: boolean; mutateData: boolean; notify: boolean; reportError: boolean} {
    const valid = action === "reset-baseline" || action === "bulk-delete" || action === "revert-local" || action === "override-remote";
    const live = closed !== true && valid;
    return {
        proceed: live,
        clearBaseline: live && action === "reset-baseline",
        runSync: live && action !== "reset-baseline",
        mutateData: live,
        notify: live,
        reportError: live,
    };
}

/** 测试用：0.6.1004 同步主弹窗四类确认回调在关闭后不执行数据修改与同步（8 项）。 */
export function lanSyncMainConfirmExecution1004ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const resetLive = lanSyncMainConfirmExecutionPlan(false, "reset-baseline");
    const bulkLive = lanSyncMainConfirmExecutionPlan(false, "bulk-delete");
    const revertLive = lanSyncMainConfirmExecutionPlan(false, "revert-local");
    const overrideLive = lanSyncMainConfirmExecutionPlan(false, "override-remote");
    const resetClosed = lanSyncMainConfirmExecutionPlan(true, "reset-baseline");
    const bulkClosed = lanSyncMainConfirmExecutionPlan(true, "bulk-delete");
    const revertClosed = lanSyncMainConfirmExecutionPlan(true, "revert-local");
    const overrideClosed = lanSyncMainConfirmExecutionPlan(true, "override-remote");
    const liveAll = [resetLive, bulkLive, revertLive, overrideLive];
    const closedAll = [resetClosed, bulkClosed, revertClosed, overrideClosed];
    const unknown = lanSyncMainConfirmExecutionPlan(false, "unknown" as LanSyncMainConfirmAction);
    const checks = [
        {name: "同步主弹窗重置基线确认存活允许清空基线", pass: resetLive.proceed === true && resetLive.clearBaseline === true && resetLive.mutateData === true && resetLive.runSync === false},
        {name: "同步主弹窗批量删除确认存活允许执行同步", pass: bulkLive.proceed === true && bulkLive.runSync === true && bulkLive.mutateData === true && bulkLive.clearBaseline === false},
        {name: "同步主弹窗还原本地更改确认存活允许执行同步", pass: revertLive.proceed === true && revertLive.runSync === true && revertLive.mutateData === true && revertLive.clearBaseline === false},
        {name: "同步主弹窗覆盖对端更改确认存活允许执行同步", pass: overrideLive.proceed === true && overrideLive.runSync === true && overrideLive.mutateData === true && overrideLive.clearBaseline === false},
        {name: "同步主弹窗关闭后四类确认均不执行", pass: closedAll.every(p => p.proceed === false && p.mutateData === false && p.clearBaseline === false && p.runSync === false)},
        {name: "同步主弹窗关闭后四类确认均不提示不报错", pass: closedAll.every(p => p.notify === false && p.reportError === false)},
        {name: "同步主弹窗存活确认允许提示并报告失败", pass: liveAll.every(p => p.notify === true && p.reportError === true)},
        {name: "同步主弹窗确认执行计划与主弹窗存活门控一致", pass: liveAll.every(p => p.proceed === lanSyncMainUiApplies(false)) && closedAll.every(p => p.proceed === lanSyncMainUiApplies(true)) && unknown.proceed === false && unknown.mutateData === false && unknown.runSync === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanPluginUpdateStage = "start" | "after-save" | "after-update" | "after-error" | "finally";

/** 0.6.1013：主弹窗一键更新插件生命周期计划。启动与保存完成后须弹窗存活才下载安装；成功/失败界面与结束恢复按钮仅存活执行。 */
export function lanSyncPluginUpdatePlan(closed: boolean, stage: LanPluginUpdateStage): {proceed: boolean; saveCurrent: boolean; updatePlugin: boolean; applyUi: boolean; showToast: boolean; showError: boolean; restoreButton: boolean} {
    const alive = closed !== true;
    const base = {proceed: false, saveCurrent: false, updatePlugin: false, applyUi: false, showToast: false, showError: false, restoreButton: false};
    if (stage === "start") return {...base, proceed: alive, saveCurrent: alive};
    if (stage === "after-save") return {...base, proceed: alive, updatePlugin: alive};
    if (stage === "after-update") return {...base, applyUi: alive, showToast: alive};
    if (stage === "after-error") return {...base, applyUi: alive, showError: alive};
    if (stage === "finally") return {...base, restoreButton: alive};
    return base;
}

/** 测试用：0.6.1013 主弹窗一键更新插件保存后存活门控与界面恢复（8 项）。 */
export function lanSyncPluginUpdate1013ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startAlive = lanSyncPluginUpdatePlan(false, "start");
    const startClosed = lanSyncPluginUpdatePlan(true, "start");
    const afterSaveAlive = lanSyncPluginUpdatePlan(false, "after-save");
    const afterSaveClosed = lanSyncPluginUpdatePlan(true, "after-save");
    const doneAlive = lanSyncPluginUpdatePlan(false, "after-update");
    const doneClosed = lanSyncPluginUpdatePlan(true, "after-update");
    const failAlive = lanSyncPluginUpdatePlan(false, "after-error");
    const failClosed = lanSyncPluginUpdatePlan(true, "after-error");
    const finallyAlive = lanSyncPluginUpdatePlan(false, "finally");
    const finallyClosed = lanSyncPluginUpdatePlan(true, "finally");
    const unknown = lanSyncPluginUpdatePlan(false, "unknown" as LanPluginUpdateStage);
    const checks = [
        {name: "一键更新插件启动存活允许保存当前任务", pass: startAlive.proceed === true && startAlive.saveCurrent === true && startAlive.updatePlugin === false && startAlive.applyUi === false},
        {name: "一键更新插件启动主弹窗关闭时拒绝", pass: startClosed.proceed === false && startClosed.saveCurrent === false && startClosed.updatePlugin === false},
        {name: "保存完成后主弹窗存活允许下载并安装插件", pass: afterSaveAlive.proceed === true && afterSaveAlive.updatePlugin === true && afterSaveAlive.saveCurrent === false && afterSaveAlive.applyUi === false},
        {name: "保存完成后主弹窗关闭不再下载安装插件", pass: afterSaveClosed.proceed === false && afterSaveClosed.updatePlugin === false && afterSaveClosed.saveCurrent === false},
        {name: "插件更新成功后仅存活写状态并提示", pass: doneAlive.applyUi === true && doneAlive.showToast === true && doneAlive.showError === false && doneClosed.applyUi === false && doneClosed.showToast === false},
        {name: "插件更新失败后仅存活写失败状态并提示", pass: failAlive.applyUi === true && failAlive.showError === true && failAlive.showToast === false && failClosed.applyUi === false && failClosed.showError === false},
        {name: "插件更新结束仅存活恢复更新按钮", pass: finallyAlive.restoreButton === true && finallyClosed.restoreButton === false && finallyAlive.applyUi === false && finallyAlive.updatePlugin === false},
        {name: "一键更新插件未知阶段一律拒绝", pass: Object.values(unknown).every(v => v === false)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanSyncWithTaskStage = "start" | "after-save" | "finally";

/** 0.6.1010：同步主弹窗任务动作生命周期计划。启动前须弹窗存活；保存当前任务后若弹窗已关闭不再执行同步/预览/连接测试；结束时始终复位忙碌标记，仅存活刷新运行按钮。 */
export function lanSyncMainWithTaskPlan(closed: boolean, stage: LanSyncWithTaskStage): {proceed: boolean; saveCurrent: boolean; runAction: boolean; resetSyncing: boolean; refreshButtons: boolean} {
    const alive = closed !== true;
    if (stage === "start") {
        return {proceed: alive, saveCurrent: alive, runAction: false, resetSyncing: false, refreshButtons: false};
    }
    if (stage === "after-save") {
        return {proceed: alive, saveCurrent: false, runAction: alive, resetSyncing: false, refreshButtons: false};
    }
    if (stage === "finally") {
        return {proceed: false, saveCurrent: false, runAction: false, resetSyncing: true, refreshButtons: alive};
    }
    return {proceed: false, saveCurrent: false, runAction: false, resetSyncing: false, refreshButtons: false};
}

/** 测试用：0.6.1010 同步主弹窗任务动作保存后存活门控与结束清理（8 项）。 */
export function lanSyncMainWithTaskLifecycle1010ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanSyncMainWithTaskPlan(false, "start");
    const startClosed = lanSyncMainWithTaskPlan(true, "start");
    const afterLive = lanSyncMainWithTaskPlan(false, "after-save");
    const afterClosed = lanSyncMainWithTaskPlan(true, "after-save");
    const finallyLive = lanSyncMainWithTaskPlan(false, "finally");
    const finallyClosed = lanSyncMainWithTaskPlan(true, "finally");
    const unknown = lanSyncMainWithTaskPlan(false, "unknown" as LanSyncWithTaskStage);
    const checks = [
        {name: "同步任务动作启动存活时允许保存当前任务", pass: startLive.proceed === true && startLive.saveCurrent === true && startLive.runAction === false && startLive.resetSyncing === false && startLive.refreshButtons === false},
        {name: "同步任务动作启动主弹窗关闭时拒绝", pass: startClosed.proceed === false && startClosed.saveCurrent === false && startClosed.runAction === false},
        {name: "保存完成后主弹窗存活允许执行同步动作", pass: afterLive.proceed === true && afterLive.runAction === true && afterLive.saveCurrent === false},
        {name: "保存完成后主弹窗关闭不再执行同步动作", pass: afterClosed.proceed === false && afterClosed.runAction === false && afterClosed.saveCurrent === false},
        {name: "任务动作结束始终复位同步中标记", pass: finallyLive.resetSyncing === true && finallyClosed.resetSyncing === true && finallyLive.proceed === false && finallyClosed.proceed === false},
        {name: "任务动作结束时主弹窗存活才刷新运行按钮", pass: finallyLive.refreshButtons === true && finallyLive.runAction === false && finallyLive.saveCurrent === false},
        {name: "任务动作结束主弹窗关闭时复位但不刷新界面", pass: finallyClosed.resetSyncing === true && finallyClosed.refreshButtons === false && finallyClosed.runAction === false},
        {name: "同步任务动作未知阶段一律拒绝", pass: unknown.proceed === false && unknown.saveCurrent === false && unknown.runAction === false && unknown.resetSyncing === false && unknown.refreshButtons === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanSyncMainSaveStage = "start" | "before-tasks" | "after-tasks";

/** 0.6.1020：同步主弹窗保存任务生命周期计划。启动时弹窗已关闭拒绝保存；保存内容配置期间弹窗关闭仍完成任务落盘与后台实时同步启动；任务持久化完成后仅弹窗存活时重绘任务列表、刷新运行按钮并提示保存成功。 */
export function lanSyncMainSaveLifecyclePlan(closed: boolean, stage: LanSyncMainSaveStage, silent = false): {proceed: boolean; persistProfiles: boolean; persistTasks: boolean; startLiveSync: boolean; renderTasks: boolean; refreshButtons: boolean; showToast: boolean} {
    const alive = closed !== true;
    const idle = {proceed: false, persistProfiles: false, persistTasks: false, startLiveSync: false, renderTasks: false, refreshButtons: false, showToast: false};
    if (stage === "start") {
        if (!alive) return idle;
        return {proceed: true, persistProfiles: true, persistTasks: true, startLiveSync: false, renderTasks: false, refreshButtons: false, showToast: false};
    }
    if (stage === "before-tasks") {
        return {...idle, proceed: true, persistTasks: true};
    }
    if (stage === "after-tasks") {
        return {proceed: false, persistProfiles: false, persistTasks: false, startLiveSync: true, renderTasks: alive, refreshButtons: alive, showToast: alive && silent !== true};
    }
    return idle;
}

/** 测试用：0.6.1020 同步主弹窗保存任务在弹窗销毁后仍完成落盘与后台同步启动，但不重绘不刷新不提示（8 项）。 */
export function lanSyncMainSaveLifecycle1020ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanSyncMainSaveLifecyclePlan(false, "start");
    const startClosed = lanSyncMainSaveLifecyclePlan(true, "start");
    const beforeLive = lanSyncMainSaveLifecyclePlan(false, "before-tasks");
    const beforeClosed = lanSyncMainSaveLifecyclePlan(true, "before-tasks");
    const afterLive = lanSyncMainSaveLifecyclePlan(false, "after-tasks", false);
    const afterSilent = lanSyncMainSaveLifecyclePlan(false, "after-tasks", true);
    const afterClosed = lanSyncMainSaveLifecyclePlan(true, "after-tasks", false);
    const unknown = lanSyncMainSaveLifecyclePlan(false, "unknown" as LanSyncMainSaveStage, false);
    const checks = [
        {name: "保存启动时弹窗存活允许持久化内容配置与任务", pass: startLive.proceed === true && startLive.persistProfiles === true && startLive.persistTasks === true && startLive.startLiveSync === false && startLive.renderTasks === false && startLive.refreshButtons === false && startLive.showToast === false},
        {name: "保存启动时弹窗已关闭拒绝保存", pass: startClosed.proceed === false && startClosed.persistProfiles === false && startClosed.persistTasks === false && startClosed.startLiveSync === false && startClosed.renderTasks === false && startClosed.refreshButtons === false && startClosed.showToast === false},
        {name: "内容配置保存后弹窗存活继续保存任务", pass: beforeLive.proceed === true && beforeLive.persistProfiles === false && beforeLive.persistTasks === true && beforeLive.renderTasks === false && beforeLive.showToast === false},
        {name: "内容配置保存期间弹窗关闭仍完成任务落盘", pass: beforeClosed.proceed === true && beforeClosed.persistTasks === true && beforeClosed.persistProfiles === false && beforeClosed.startLiveSync === false && beforeClosed.renderTasks === false && beforeClosed.refreshButtons === false},
        {name: "任务保存完成后弹窗存活启动实时同步并刷新界面提示", pass: afterLive.proceed === false && afterLive.persistTasks === false && afterLive.startLiveSync === true && afterLive.renderTasks === true && afterLive.refreshButtons === true && afterLive.showToast === true},
        {name: "任务静默保存完成后弹窗存活启动同步并刷新但不提示", pass: afterSilent.startLiveSync === true && afterSilent.renderTasks === true && afterSilent.refreshButtons === true && afterSilent.showToast === false && afterSilent.proceed === false},
        {name: "任务保存完成后弹窗已关闭仍启动后台同步但不重绘不刷新不提示", pass: afterClosed.startLiveSync === true && afterClosed.renderTasks === false && afterClosed.refreshButtons === false && afterClosed.showToast === false && afterClosed.proceed === false},
        {name: "保存未知阶段一律拒绝", pass: unknown.proceed === false && unknown.persistProfiles === false && unknown.persistTasks === false && unknown.startLiveSync === false && unknown.renderTasks === false && unknown.refreshButtons === false && unknown.showToast === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1046：同步主弹窗单次同步完成后的收尾计划。弹窗关闭后不再修改旧任务对象或拿旧任务快照落盘，不再写完成/取消状态或弹出批量删除确认；存活时保持原有更新、落盘、状态与确认行为，未知阶段一律拒绝。 */
export type LanSyncMainRunCompletionPhase = "sync-finished" | "after-save" | "cancelled" | "confirm-held";
export interface LanSyncMainRunCompletionPlan {
    proceed: boolean;
    updateTask: boolean;
    saveTasks: boolean;
    applyUi: boolean;
    showConfirm: boolean;
}
export function lanSyncMainRunCompletionPlan(closed: boolean, phase: LanSyncMainRunCompletionPhase): LanSyncMainRunCompletionPlan {
    const off: LanSyncMainRunCompletionPlan = {proceed: false, updateTask: false, saveTasks: false, applyUi: false, showConfirm: false};
    const known: LanSyncMainRunCompletionPhase[] = ["sync-finished", "after-save", "cancelled", "confirm-held"];
    if (!known.includes(phase)) return off;
    if (phase === "confirm-held") {
        if (closed === true) return off;
        return {proceed: true, updateTask: false, saveTasks: false, applyUi: false, showConfirm: true};
    }
    if (closed === true) {
        if (phase === "sync-finished") return {proceed: true, updateTask: false, saveTasks: false, applyUi: false, showConfirm: false};
        return off;
    }
    if (phase === "sync-finished") return {proceed: true, updateTask: true, saveTasks: true, applyUi: true, showConfirm: false};
    if (phase === "after-save") return {proceed: true, updateTask: false, saveTasks: false, applyUi: true, showConfirm: false};
    return {proceed: true, updateTask: false, saveTasks: false, applyUi: true, showConfirm: false};
}

/** 测试用：0.6.1046 同步主弹窗单次同步完成/取消/批量删除确认在关闭后的收尾门控（8 项）。 */
export function lanSyncMainRunCompletion1046ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const finishLive = lanSyncMainRunCompletionPlan(false, "sync-finished");
    const finishClosed = lanSyncMainRunCompletionPlan(true, "sync-finished");
    const afterSaveLive = lanSyncMainRunCompletionPlan(false, "after-save");
    const afterSaveClosed = lanSyncMainRunCompletionPlan(true, "after-save");
    const cancelledLive = lanSyncMainRunCompletionPlan(false, "cancelled");
    const cancelledClosed = lanSyncMainRunCompletionPlan(true, "cancelled");
    const confirmLive = lanSyncMainRunCompletionPlan(false, "confirm-held");
    const confirmClosed = lanSyncMainRunCompletionPlan(true, "confirm-held");
    const unknownLive = lanSyncMainRunCompletionPlan(false, "unknown" as LanSyncMainRunCompletionPhase);
    const unknownClosed = lanSyncMainRunCompletionPlan(true, "unknown" as LanSyncMainRunCompletionPhase);
    const off = (p: LanSyncMainRunCompletionPlan): boolean => p.proceed === false && p.updateTask === false && p.saveTasks === false && p.applyUi === false && p.showConfirm === false;
    const checks = [
        {name: "同步主弹窗存活时完成后允许更新任务时间并落盘任务列表", pass: finishLive.proceed === true && finishLive.updateTask === true && finishLive.saveTasks === true && finishLive.applyUi === true && finishLive.showConfirm === false},
        {name: "同步主弹窗关闭后同步完成不修改旧任务对象也不保存旧任务快照", pass: finishClosed.proceed === true && finishClosed.updateTask === false && finishClosed.saveTasks === false && finishClosed.showConfirm === false},
        {name: "同步主弹窗关闭后仍返回同步报告但无完成状态界面更新", pass: finishClosed.proceed === true && finishClosed.applyUi === false},
        {name: "同步主弹窗存活保存完成后允许写完成状态或批量删除保护提示", pass: afterSaveLive.proceed === true && afterSaveLive.applyUi === true && afterSaveLive.saveTasks === false && afterSaveLive.updateTask === false},
        {name: "同步主弹窗保存任务期间关闭后跳过完成状态写回", pass: afterSaveClosed.applyUi === false && afterSaveClosed.saveTasks === false && afterSaveClosed.updateTask === false},
        {name: "同步主弹窗存活取消后允许写暂停或取消状态，关闭后静默", pass: cancelledLive.proceed === true && cancelledLive.applyUi === true && cancelledClosed.applyUi === false},
        {name: "同步主弹窗存活检测到暂缓删除时允许弹出批量删除确认", pass: confirmLive.proceed === true && confirmLive.showConfirm === true && confirmLive.updateTask === false && confirmLive.saveTasks === false},
        {name: "同步主弹窗关闭后即使有暂缓删除也不弹确认且未知阶段一律拒绝", pass: off(confirmClosed) && off(cancelledClosed) && off(unknownLive) && off(unknownClosed)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanSettingsMaintenanceAction = "clear-all-versions" | "reset-all-baselines" | "delete-sync-profile";

/** 0.6.1008：同步设置维护确认执行计划。设置页关闭后，清空全部历史版本、重置全部同步基线、删除同步内容配置确认均不执行数据修改、按钮切换或结果提示。 */
export function lanSettingsMaintenanceConfirmExecutionPlan(alive: boolean, action: LanSettingsMaintenanceAction): {proceed: boolean; mutateData: boolean; disableButton: boolean; restoreButton: boolean; notifyResult: boolean; reportError: boolean} {
    const valid = action === "clear-all-versions" || action === "reset-all-baselines" || action === "delete-sync-profile";
    const live = alive === true && valid;
    const buttonAction = action === "clear-all-versions" || action === "reset-all-baselines";
    return {
        proceed: live,
        mutateData: live,
        disableButton: live && buttonAction,
        restoreButton: live && buttonAction,
        notifyResult: live && buttonAction,
        reportError: live && buttonAction,
    };
}

/** 测试用：0.6.1008 同步设置维护操作确认在设置页关闭后不执行数据修改或提示（8 项）。 */
export function lanSettingsMaintenanceConfirmExecution1008ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const clearLive = lanSettingsMaintenanceConfirmExecutionPlan(true, "clear-all-versions");
    const resetLive = lanSettingsMaintenanceConfirmExecutionPlan(true, "reset-all-baselines");
    const deleteLive = lanSettingsMaintenanceConfirmExecutionPlan(true, "delete-sync-profile");
    const clearClosed = lanSettingsMaintenanceConfirmExecutionPlan(false, "clear-all-versions");
    const resetClosed = lanSettingsMaintenanceConfirmExecutionPlan(false, "reset-all-baselines");
    const deleteClosed = lanSettingsMaintenanceConfirmExecutionPlan(false, "delete-sync-profile");
    const liveAll = [clearLive, resetLive, deleteLive];
    const closedAll = [clearClosed, resetClosed, deleteClosed];
    const unknown = lanSettingsMaintenanceConfirmExecutionPlan(true, "unknown" as LanSettingsMaintenanceAction);
    const checks = [
        {name: "同步设置清空全部历史版本确认存活允许执行并禁用按钮", pass: clearLive.proceed === true && clearLive.mutateData === true && clearLive.disableButton === true && clearLive.restoreButton === true && clearLive.notifyResult === true && clearLive.reportError === true},
        {name: "同步设置重置全部同步基线确认存活允许执行并禁用按钮", pass: resetLive.proceed === true && resetLive.mutateData === true && resetLive.disableButton === true && resetLive.restoreButton === true && resetLive.notifyResult === true && resetLive.reportError === true},
        {name: "同步设置删除同步内容配置确认存活允许修改并保存", pass: deleteLive.proceed === true && deleteLive.mutateData === true && deleteLive.disableButton === false && deleteLive.restoreButton === false && deleteLive.notifyResult === false && deleteLive.reportError === false},
        {name: "同步设置清空历史确认在设置页关闭后不执行", pass: clearClosed.proceed === false && clearClosed.mutateData === false && clearClosed.disableButton === false && clearClosed.restoreButton === false && clearClosed.notifyResult === false && clearClosed.reportError === false},
        {name: "同步设置重置基线确认在设置页关闭后不执行", pass: resetClosed.proceed === false && resetClosed.mutateData === false && resetClosed.disableButton === false && resetClosed.restoreButton === false && resetClosed.notifyResult === false && resetClosed.reportError === false},
        {name: "同步设置删除配置确认在设置页关闭后不执行", pass: deleteClosed.proceed === false && deleteClosed.mutateData === false && deleteClosed.disableButton === false && deleteClosed.restoreButton === false && deleteClosed.notifyResult === false && deleteClosed.reportError === false},
        {name: "同步设置维护确认计划与设置存活门控一致", pass: liveAll.every(p => p.proceed === true && p.mutateData === true) && closedAll.every(p => p.proceed === false && p.mutateData === false)},
        {name: "同步设置维护未知操作一律拒绝", pass: unknown.proceed === false && unknown.mutateData === false && unknown.disableButton === false && unknown.restoreButton === false && unknown.notifyResult === false && unknown.reportError === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.965：历史版本弹窗存活且已挂载时允许异步 UI 写回。 */
/** 0.6.987 强制同步模式切换计划：关闭或切换中拒绝；存活空闲时禁用下拉；存活成功应用界面并提示成功；存活失败应用界面并提示错误；结果均重置忙碌恢复下拉，关闭后静默。 */
export function lanSyncForceModePlan(closed: boolean, busy: boolean, stage: "gate" | "ok" | "error"): {allow: boolean; disableSelect: boolean; applyUi: boolean; showSuccess: boolean; showError: boolean; resetBusy: boolean} {
    if (stage === "gate") {
        if (closed === true || busy === true) return {allow: false, disableSelect: false, applyUi: false, showSuccess: false, showError: false, resetBusy: false};
        return {allow: true, disableSelect: true, applyUi: false, showSuccess: false, showError: false, resetBusy: false};
    }
    if (closed === true) return {allow: false, disableSelect: false, applyUi: false, showSuccess: false, showError: false, resetBusy: false};
    if (stage === "ok") return {allow: true, disableSelect: false, applyUi: true, showSuccess: true, showError: false, resetBusy: true};
    return {allow: true, disableSelect: false, applyUi: true, showSuccess: false, showError: true, resetBusy: true};
}

/** 测试用：0.6.987 强制同步模式切换防重、成功/失败界面处理与关闭后静默（8 项）。 */
export function lanSyncForceMode0987ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const gateOk = lanSyncForceModePlan(false, false, "gate");
    const gateBusy = lanSyncForceModePlan(false, true, "gate");
    const gateClosed = lanSyncForceModePlan(true, false, "gate");
    const ok = lanSyncForceModePlan(false, false, "ok");
    const error = lanSyncForceModePlan(false, false, "error");
    const okClosed = lanSyncForceModePlan(true, false, "ok");
    const errorClosed = lanSyncForceModePlan(true, false, "error");
    const checks = [
        {name: "存活空闲允许切换并禁用下拉", pass: gateOk.allow === true && gateOk.disableSelect === true && gateOk.applyUi === false && gateOk.resetBusy === false},
        {name: "切换进行中拒绝重复切换", pass: gateBusy.allow === false && gateBusy.disableSelect === false && gateBusy.applyUi === false && gateBusy.resetBusy === false},
        {name: "弹窗关闭后拒绝切换", pass: gateClosed.allow === false && gateClosed.disableSelect === false && gateClosed.applyUi === false && gateClosed.showSuccess === false && gateClosed.showError === false},
        {name: "存活成功应用界面并提示成功", pass: ok.applyUi === true && ok.showSuccess === true && ok.showError === false && ok.resetBusy === true},
        {name: "存活成功重置忙碌并恢复下拉", pass: ok.resetBusy === true && ok.disableSelect === false},
        {name: "存活失败应用界面并提示错误且恢复下拉", pass: error.applyUi === true && error.showSuccess === false && error.showError === true && error.resetBusy === true},
        {name: "关闭后成功不应用界面不提示不重置忙碌", pass: okClosed.applyUi === false && okClosed.showSuccess === false && okClosed.showError === false && okClosed.resetBusy === false},
        {name: "关闭后失败不应用界面不提示不重置忙碌", pass: errorClosed.applyUi === false && errorClosed.showSuccess === false && errorClosed.showError === false && errorClosed.resetBusy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function lanVersionsUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.965：历史版本加载仅允许存活弹窗的最新请求写回。 */
export function lanVersionsLoadApplies(alive: boolean, seq: number, latestSeq: number): boolean {
    return alive === true && seq === latestSeq;
}

/** 0.6.965：历史版本状态提示仅在存活弹窗写回文本与错误样式。 */
export function lanVersionsStatusAction(alive: boolean, text: string, isError: boolean): {applyUi: boolean; text: string | null; isError: boolean} {
    if (alive !== true) return {applyUi: false, text: null, isError: false};
    return {applyUi: true, text, isError: isError === true};
}

/** 0.6.965：历史版本弹窗销毁清理与底层销毁仅在首次调用时执行。 */
export function lanVersionsDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 测试用：0.6.965 历史版本弹窗生命周期、加载竞态与异步状态写回门控（8 项）。 */
export function lanVersionsDialogLifecycle0965ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const statusOk = lanVersionsStatusAction(true, "已恢复 2 个文件的历史版本", false);
    const statusErr = lanVersionsStatusAction(true, "批量恢复失败: denied", true);
    const statusClosed = lanVersionsStatusAction(false, "读取历史版本失败: denied", true);
    const firstDestroy = lanVersionsDestroyAction(false);
    const secondDestroy = lanVersionsDestroyAction(true);
    const checks = [
        {name: "历史版本弹窗存活挂载时允许写回", pass: lanVersionsUiApplies(true) === true && lanVersionsUiApplies(false) === false},
        {name: "历史版本弹窗关闭后渲染与状态写回跳过", pass: lanVersionsUiApplies(false) === false && lanVersionsStatusAction(false, "x", false).applyUi === false},
        {name: "历史版本旧加载晚到时不覆盖最新结果", pass: lanVersionsLoadApplies(true, 1, 2) === false && lanVersionsLoadApplies(true, 2, 2) === true},
        {name: "历史版本弹窗关闭后加载结果不写回", pass: lanVersionsLoadApplies(false, 2, 2) === false},
        {name: "历史版本状态提示存活保留文本与正常样式", pass: statusOk.applyUi === true && statusOk.text === "已恢复 2 个文件的历史版本" && statusOk.isError === false},
        {name: "历史版本状态提示存活保留错误文本与错误样式", pass: statusErr.applyUi === true && statusErr.text === "批量恢复失败: denied" && statusErr.isError === true},
        {name: "历史版本状态提示关闭后静默", pass: statusClosed.applyUi === false && statusClosed.text === null && statusClosed.isError === false},
        {name: "历史版本销毁清理幂等且仅首次销毁", pass: firstDestroy.cleanup === true && firstDestroy.destroy === true && secondDestroy.cleanup === false && secondDestroy.destroy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.999 历史版本变更操作计划：弹窗销毁后开始阶段不执行，成功与失败结果均不写状态不重载不渲染；存活开始允许执行，存活成功允许写状态并重载，存活失败仅提示并重渲染，按操作类型决定是否重置忙碌。 */
export function lanVersionsMutationPlan(alive: boolean, phase: "gate" | "done", ok: boolean, hasBusy: boolean): {proceed: boolean; mutateState: boolean; resetBusy: boolean; showStatus: boolean; reload: boolean; render: boolean} {
    if (alive !== true) return {proceed: false, mutateState: false, resetBusy: false, showStatus: false, reload: false, render: false};
    if (phase === "gate") return {proceed: true, mutateState: false, resetBusy: false, showStatus: false, reload: false, render: false};
    if (ok === true) return {proceed: true, mutateState: true, resetBusy: hasBusy === true, showStatus: true, reload: true, render: false};
    return {proceed: true, mutateState: false, resetBusy: hasBusy === true, showStatus: true, reload: false, render: true};
}

/** 测试用：0.6.999 历史版本恢复、删除与清空操作的开始门控、成功落状态与失败提示生命周期（8 项）。 */
export function lanVersionsMutation0999ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const gate = lanVersionsMutationPlan(true, "gate", true, true);
    const deleteGate = lanVersionsMutationPlan(true, "gate", true, false);
    const okBusy = lanVersionsMutationPlan(true, "done", true, true);
    const okNoBusy = lanVersionsMutationPlan(true, "done", true, false);
    const failBusy = lanVersionsMutationPlan(true, "done", false, true);
    const failNoBusy = lanVersionsMutationPlan(true, "done", false, false);
    const closedGate = lanVersionsMutationPlan(false, "gate", true, true);
    const closedOk = lanVersionsMutationPlan(false, "done", true, true);
    const closedFail = lanVersionsMutationPlan(false, "done", false, true);
    const closedDeleteOk = lanVersionsMutationPlan(false, "done", true, false);
    const checks = [
        {name: "存活开始阶段允许恢复与清空执行", pass: gate.proceed === true && gate.mutateState === false && gate.resetBusy === false && gate.showStatus === false && gate.reload === false && gate.render === false},
        {name: "存活开始阶段允许删除执行且不重置忙碌", pass: deleteGate.proceed === true && deleteGate.resetBusy === false && deleteGate.reload === false && deleteGate.render === false},
        {name: "存活成功允许恢复与清空写状态重载并重置忙碌", pass: okBusy.proceed === true && okBusy.mutateState === true && okBusy.resetBusy === true && okBusy.showStatus === true && okBusy.reload === true && okBusy.render === false},
        {name: "存活成功允许删除写状态重载且不重置忙碌", pass: okNoBusy.mutateState === true && okNoBusy.resetBusy === false && okNoBusy.showStatus === true && okNoBusy.reload === true && okNoBusy.render === false},
        {name: "存活失败恢复与清空提示状态并重渲染且重置忙碌", pass: failBusy.mutateState === false && failBusy.resetBusy === true && failBusy.showStatus === true && failBusy.reload === false && failBusy.render === true},
        {name: "存活失败删除提示状态并重渲染且不重置忙碌", pass: failNoBusy.mutateState === false && failNoBusy.resetBusy === false && failNoBusy.showStatus === true && failNoBusy.reload === false && failNoBusy.render === true},
        {name: "弹窗销毁后开始阶段静默不执行", pass: closedGate.proceed === false && closedGate.mutateState === false && closedGate.showStatus === false && closedGate.reload === false && closedGate.render === false},
        {name: "弹窗销毁后成功与失败均不写状态不重载不渲染", pass: closedOk.mutateState === false && closedOk.resetBusy === false && closedOk.showStatus === false && closedOk.reload === false && closedOk.render === false && closedFail.mutateState === false && closedFail.resetBusy === false && closedFail.showStatus === false && closedFail.reload === false && closedFail.render === false && closedDeleteOk.mutateState === false && closedDeleteOk.showStatus === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanSyncVersionsDialog(plugin: any, task: LanSyncTask): Dialog {
    const dialog = new Dialog({
        title: `历史版本 - ${task.name || task.id}`,
        width: "820px",
        height: "620px",
        content: `
            <div class="b3-dialog__content syfe-lv">
                <div class="syfe-lv__bar">
                    <span class="syfe-lv__summary" id="syfe-lv-summary">加载中…</span>
                    <button class="b3-button b3-button--outline" id="syfe-lv-refresh" type="button">刷新</button>
                    <button class="b3-button b3-button--outline" id="syfe-lv-clear" type="button">清空全部…</button>
                </div>
                <div class="syfe-lv__filters">
                    <input class="b3-text-field syfe-lv__search" id="syfe-lv-search" type="search" placeholder="按文件名筛选（不区分大小写，支持 / 或 \\）" autocomplete="off" />
                    <select class="b3-select syfe-lv__preset" id="syfe-lv-preset" title="按归档日期范围筛选历史版本">
                        <option value="all">全部时间</option>
                        <option value="today">今天</option>
                        <option value="yesterday">昨天</option>
                        <option value="7d">最近 7 天</option>
                        <option value="30d">最近 30 天</option>
                        <option value="month">本月</option>
                        <option value="lastMonth">上月</option>
                        <option value="custom">自定义…</option>
                    </select>
                    <label class="syfe-lv__date"><span>开始</span><input class="b3-text-field" id="syfe-lv-start" type="date" /></label>
                    <label class="syfe-lv__date"><span>结束</span><input class="b3-text-field" id="syfe-lv-end" type="date" /></label>
                </div>
                <div class="syfe-lv__toolbar">
                    <span class="syfe-lv__toolbarlabel">批量选择</span>
                    <button class="b3-button b3-button--outline syfe-lv__mass" data-mass="latest" type="button">选择最新版本</button>
                    <button class="b3-button b3-button--outline syfe-lv__mass" data-mass="oldest" type="button">选择最早版本</button>
                    <button class="b3-button b3-button--outline syfe-lv__mass" data-mass="unset" type="button">全部不恢复</button>
                    <span class="fn__flex-1"></span>
                    <span class="syfe-lv__selected" id="syfe-lv-selected">已选择 0 个文件</span>
                    <button class="b3-button b3-button--outline" id="syfe-lv-restore" type="button" disabled>恢复所选…</button>
                </div>
                <div class="syfe-lv__errors" id="syfe-lv-errors" hidden></div>
                <div class="syfe-lv__list" id="syfe-lv-list"></div>
                <div class="syfe-lv__status" id="syfe-lv-status"></div>
            </div>`,
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const summaryEl = q("#syfe-lv-summary");
    const listEl = q("#syfe-lv-list");
    const statusEl = q("#syfe-lv-status");
    const errorsEl = q("#syfe-lv-errors");
    const searchInput = q("#syfe-lv-search") as HTMLInputElement;
    const presetSelect = q("#syfe-lv-preset") as HTMLSelectElement;
    const startInput = q("#syfe-lv-start") as HTMLInputElement;
    const endInput = q("#syfe-lv-end") as HTMLInputElement;
    const selectedEl = q("#syfe-lv-selected");
    const restoreBtn = q("#syfe-lv-restore") as HTMLButtonElement;
    const clearBtn = q("#syfe-lv-clear") as HTMLButtonElement;
    let allEntries: LanSyncVersionEntry[] = [];
    let allGroups: LanSyncVersionGroup[] = [];
    let selections: LanSyncVersionSelections = {};
    let errors: Array<{rel: string; error: string}> = [];
    let busy = false;
    let closed = false;
    let loadSeq = 0;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const action = lanVersionsDestroyAction(closed);
        if (!action.cleanup) return;
        closed = true;
        loadSeq++;
        if (action.destroy) originalDestroy();
    };
    const fmtTime = (ms: number): string => new Date(ms || Date.now()).toLocaleString("zh-CN", {hour12: false});
    const fmtSize = (n: number): string => formatLanFileSize(n);
    const pad2 = (n: number): string => String(n).padStart(2, "0");
    const dateInputValue = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const parseDayMs = (raw: string, endOfDay: boolean): number | undefined => {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw || "").trim());
        if (!m) return undefined;
        const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
        const dt = new Date(y, mo, d, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
        if (dt.getFullYear() !== y || dt.getMonth() !== mo || dt.getDate() !== d) return NaN;
        return dt.getTime();
    };
    const presetRange = (preset: string): {start: string; end: string} | null => {
        const now = new Date();
        const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
        const today = new Date(y, m, d);
        switch (preset) {
            case "all": return {start: "", end: ""};
            case "today": return {start: dateInputValue(today), end: dateInputValue(today)};
            case "yesterday": {
                const dt = new Date(y, m, d - 1);
                return {start: dateInputValue(dt), end: dateInputValue(dt)};
            }
            case "7d": return {start: dateInputValue(new Date(y, m, d - 6)), end: dateInputValue(today)};
            case "30d": return {start: dateInputValue(new Date(y, m, d - 29)), end: dateInputValue(today)};
            case "month": return {start: dateInputValue(new Date(y, m, 1)), end: dateInputValue(today)};
            case "lastMonth": {
                const first = new Date(y, m - 1, 1);
                const last = new Date(y, m, 0);
                return {start: dateInputValue(first), end: dateInputValue(last)};
            }
            default: return null;
        }
    };
    const setStatus = (text: string, err = false): void => {
        const action = lanVersionsStatusAction(alive(), text, err);
        if (!action.applyUi || action.text === null) return;
        statusEl.textContent = action.text;
        statusEl.classList.toggle("syfe-lv__status--err", action.isError);
    };
    const currentFilter = () => {
        const startRaw = startInput.value.trim();
        const endRaw = endInput.value.trim();
        const startMs = startRaw ? parseDayMs(startRaw, false) : undefined;
        const endMs = endRaw ? parseDayMs(endRaw, true) : undefined;
        const invalidDate = (startMs !== undefined && Number.isNaN(startMs)) || (endMs !== undefined && Number.isNaN(endMs));
        const invalidOrder = !invalidDate && startMs !== undefined && endMs !== undefined && startMs > endMs;
        const groups = invalidDate || invalidOrder ? [] : filterLanSyncVersionGroups(allGroups, {
            text: searchInput.value,
            ...(startMs !== undefined && !Number.isNaN(startMs) ? {startMs} : {}),
            ...(endMs !== undefined && !Number.isNaN(endMs) ? {endMs} : {}),
        });
        return {groups, invalidDate, invalidOrder};
    };
    const render = (): void => {
        if (!lanVersionsUiApplies(alive())) return;
        const totalBytes = allEntries.reduce((sum, e) => sum + (Number(e.size) || 0), 0);
        const dirLabel = (() => {
            try { return resolveLanVersionDir(task) || ".lansync-versions"; } catch { return ".lansync-versions"; }
        })();
        summaryEl.textContent = allEntries.length
            ? `共 ${allEntries.length} 个历史版本 · ${allGroups.length} 个文件 · ${fmtSize(totalBytes)} · 保存在 ${dirLabel}/（仅本机，不同步）`
            : "暂无历史版本";
        const {groups: visible, invalidOrder} = currentFilter();
        const selectedCount = Object.keys(selections).length;
        selectedEl.textContent = `已选择 ${selectedCount} 个文件`;
        restoreBtn.disabled = busy || selectedCount < 1;
        restoreBtn.textContent = busy ? "恢复中…" : "恢复所选…";
        clearBtn.disabled = busy || !allEntries.length;
        (q("#syfe-lv-refresh") as HTMLButtonElement).disabled = busy;
        dialog.element.querySelectorAll<HTMLButtonElement>("[data-mass]").forEach(btn => {
            btn.disabled = busy || !visible.length;
        });
        errorsEl.hidden = !errors.length;
        errorsEl.innerHTML = errors.length
            ? `<div class="syfe-lv__errorstitle">部分项目恢复失败（${errors.length}）：</div>` + errors.map(err => `
                <div class="syfe-lv__errorrow">
                    <span class="syfe-lv__errorpath" title="${esc(err.rel)}">${esc(err.rel)}</span>
                    <span class="syfe-lv__errorreason">${esc(err.error)}</span>
                </div>`).join("")
            : "";
        if (!visible.length) {
            if (!allEntries.length) {
                listEl.innerHTML = `<div class="syfe-lv__empty">当前任务还没有保留的历史版本。在任务里开启「版本保留」后，覆盖或删除本机文件前会自动归档旧版本。</div>`;
            } else if (invalidOrder) {
                listEl.innerHTML = `<div class="syfe-lv__empty">开始日期不能晚于结束日期，请调整日期范围。</div>`;
            } else {
                listEl.innerHTML = `<div class="syfe-lv__empty">没有符合筛选条件的历史版本。</div>`;
            }
            return;
        }
        listEl.innerHTML = visible.map((group, groupIdx) => {
            const selectedAt = Number(selections[group.rel]);
            const hasSelected = Object.prototype.hasOwnProperty.call(selections, group.rel);
            return `<div class="syfe-lv__group" data-rel="${esc(group.rel)}">
                <div class="syfe-lv__grouphead">
                    <div class="syfe-lv__path" title="${esc(group.rel)}">${esc(group.rel)}</div>
                    <span class="syfe-lv__count">${group.versions.length} 个版本</span>
                    ${hasSelected
                        ? `<span class="syfe-lv__badge">将恢复 ${esc(fmtTime(selectedAt))}</span><button class="b3-button b3-button--text syfe-lv__unpick" data-unpick="${groupIdx}" type="button" ${busy ? "disabled" : ""}>不恢复</button>`
                        : `<span class="syfe-lv__badge syfe-lv__badge--muted">不恢复</span>`}
                </div>
                <div class="syfe-lv__versions">
                    ${group.versions.map(v => {
                        const at = Number(v.archivedAt) || 0;
                        const checked = hasSelected && Number(selections[group.rel]) === at;
                        return `<div class="syfe-lv__row${checked ? " syfe-lv__row--selected" : ""}">
                            <label class="syfe-lv__pick" title="选择此历史版本用于批量恢复">
                                <input type="radio" name="syfe-lv-pick-${groupIdx}" value="${at}" data-pick="${groupIdx}" ${checked ? "checked" : ""} ${busy ? "disabled" : ""} />
                                <span class="syfe-lv__picktext">${checked ? "已选择" : "选择"}</span>
                            </label>
                            <div class="syfe-lv__main">
                                <div class="syfe-lv__meta"><b>${esc(fmtTime(at))}</b> · ${fmtSize(v.size)} · ${esc(v.kind)}</div>
                                <div class="syfe-lv__sub" title="${esc(v.archiveRel)}">${esc(v.archiveRel)}</div>
                            </div>
                            <div class="syfe-lv__actions">
                                <button class="b3-button b3-button--text" data-act="delete" data-rel="${esc(group.rel)}" data-at="${at}" type="button" ${busy ? "disabled" : ""}>删除</button>
                            </div>
                        </div>`;
                    }).join("")}
                </div>
            </div>`;
        }).join("");
    };
    const reload = async (): Promise<void> => {
        if (!lanVersionsUiApplies(alive())) return;
        const seq = ++loadSeq;
        try {
            const nextEntries = await loadLanSyncVersions(plugin, task.id);
            if (!lanVersionsLoadApplies(alive(), seq, loadSeq)) return;
            allEntries = nextEntries;
            allGroups = groupLanSyncVersions(allEntries);
            selections = pruneLanSyncVersionSelections(currentFilter().groups, selections);
            render();
        } catch (e) {
            if (!lanVersionsLoadApplies(alive(), seq, loadSeq)) return;
            setStatus(`读取历史版本失败: ${(e as Error)?.message || e}`, true);
            render();
        }
    };
    const applyFilters = (): void => {
        if (!lanVersionsUiApplies(alive())) return;
        selections = pruneLanSyncVersionSelections(currentFilter().groups, selections);
        errors = [];
        render();
    };
    const doRestore = async (): Promise<void> => {
        const startPlan = lanVersionsMutationPlan(alive(), "gate", true, true);
        if (!startPlan.proceed) return;
        const picked = {...selections};
        const count = Object.keys(picked).length;
        if (!count || busy) return;
        busy = true;
        errors = [];
        setStatus(`正在恢复 ${count} 个文件的历史版本…`);
        render();
        try {
            const res = await restoreLanSyncVersionsBatch(plugin as any, task, picked);
            const plan = lanVersionsMutationPlan(alive(), "done", true, true);
            if (!plan.mutateState) return;
            selections = {};
            errors = res.errors;
            busy = false;
            await reload();
            if (errors.length) {
                setStatus(`已恢复 ${res.restored.length} 个，失败 ${errors.length} 个；请查看上方失败清单`, true);
            } else {
                setStatus(`已恢复 ${res.restored.length} 个文件的历史版本`);
            }
        } catch (e) {
            const plan = lanVersionsMutationPlan(alive(), "done", false, true);
            if (plan.resetBusy) busy = false;
            if (plan.showStatus) setStatus(`批量恢复失败: ${(e as Error)?.message || e}`, true);
            if (plan.render) render();
        }
    };
    searchInput.addEventListener("input", applyFilters);
    presetSelect.addEventListener("change", () => {
        const range = presetRange(presetSelect.value);
        if (!range) return;
        startInput.value = range.start;
        endInput.value = range.end;
        applyFilters();
    });
    const onManualDate = (): void => {
        presetSelect.value = "custom";
        applyFilters();
    };
    startInput.addEventListener("change", onManualDate);
    endInput.addEventListener("change", onManualDate);
    q("#syfe-lv-refresh").addEventListener("click", () => {
        if (!busy) {
            errors = [];
            void reload();
        }
    });
    dialog.element.querySelectorAll<HTMLButtonElement>("[data-mass]").forEach(btn => {
        btn.addEventListener("click", () => {
            if (busy) return;
            const action = btn.dataset.mass as LanSyncVersionMassAction;
            if (action !== "latest" && action !== "oldest" && action !== "unset") return;
            const groups = currentFilter().groups;
            selections = applyLanSyncVersionMassAction(groups, selections, action);
            selections = pruneLanSyncVersionSelections(groups, selections);
            errors = [];
            render();
        });
    });
    restoreBtn.addEventListener("click", () => {
        const count = Object.keys(selections).length;
        if (!count || busy) return;
        confirm("批量恢复历史版本", `将恢复 ${count} 个文件选定的历史版本；恢复前会按当前版本策略归档现有文件，恢复成功后对应历史版本会从列表移除。`, () => {
            if (lanVersionsMutationPlan(alive(), "gate", true, true).proceed) void doRestore();
        });
    });
    listEl.addEventListener("change", (ev: Event) => {
        const input = (ev.target as HTMLElement).closest("input[data-pick]") as HTMLInputElement | null;
        if (!input || busy) return;
        const groupIdx = Number(input.dataset.pick);
        const group = currentFilter().groups[groupIdx];
        if (!group) return;
        const at = Number(input.value) || 0;
        selections = {...selections, [group.rel]: at};
        errors = [];
        render();
    });
    listEl.addEventListener("click", (ev: MouseEvent) => {
        const target = ev.target as HTMLElement;
        const unpick = target.closest("[data-unpick]") as HTMLButtonElement | null;
        if (unpick) {
            const group = currentFilter().groups[Number(unpick.dataset.unpick)];
            if (group) {
                const next = {...selections};
                delete next[group.rel];
                selections = next;
                errors = [];
                render();
            }
            return;
        }
        const btn = target.closest("button[data-act]") as HTMLButtonElement | null;
        if (!btn || busy) return;
        const rel = String(btn.dataset.rel || "");
        const at = Number(btn.dataset.at) || 0;
        const entry = allEntries.find(e => e.rel === rel && (Number(e.archivedAt) || 0) === at);
        if (!entry) return;
        const act = btn.dataset.act;
        if (act === "delete") {
            confirm("删除历史版本", `删除「${entry.rel}」在 ${fmtTime(entry.archivedAt)} 的历史版本？此操作不可恢复。`, () => {
                void (async () => {
                    const startPlan = lanVersionsMutationPlan(alive(), "gate", true, false);
                    if (!startPlan.proceed) return;
                    try {
                        await deleteLanSyncVersion(plugin as any, task, entry);
                        const plan = lanVersionsMutationPlan(alive(), "done", true, false);
                        if (!plan.mutateState) return;
                        setStatus(`已删除 ${entry.rel} 的该历史版本`);
                        errors = [];
                        await reload();
                    } catch (e) {
                        const plan = lanVersionsMutationPlan(alive(), "done", false, false);
                        if (plan.showStatus) setStatus(`删除失败: ${(e as Error)?.message || e}`, true);
                    }
                })();
            });
        }
    });
    clearBtn.addEventListener("click", () => {
        if (!allEntries.length || busy) return;
        confirm("清空历史版本", `删除任务「${task.name || task.id}」的全部 ${allEntries.length} 个历史版本？此操作不可恢复。`, () => {
            void (async () => {
                const startPlan = lanVersionsMutationPlan(alive(), "gate", true, true);
                if (!startPlan.proceed) return;
                busy = true;
                setStatus("清理中…");
                render();
                try {
                    const n = await clearLanSyncVersions(plugin as any, task);
                    const plan = lanVersionsMutationPlan(alive(), "done", true, true);
                    if (!plan.mutateState) return;
                    selections = {};
                    errors = [];
                    busy = false;
                    setStatus(`已清空 ${n} 个历史版本`);
                    await reload();
                } catch (e) {
                    const plan = lanVersionsMutationPlan(alive(), "done", false, true);
                    if (plan.resetBusy) busy = false;
                    if (plan.showStatus) setStatus(`清空失败: ${(e as Error)?.message || e}`, true);
                    if (plan.render) render();
                }
            })();
        });
    });
    void reload();
    return attachDialogHost(plugin, dialog, "lanSyncVersions", "历史版本");
}

// ===== 局域网同步配置备份/恢复与诊断支持包（参考 Syncthing Android 设置导入导出 / Support Bundle） =====

function triggerLanBlobDownload(blob: Blob, fileName: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
        try { URL.revokeObjectURL(url); } catch { /* 忽略 */ }
    }, 10_000);
}

function lanConfiguredBackupDir(plugin: any): string {
    try {
        return typeof plugin?.lanSyncBackupDirResolved === "function" ? String(plugin.lanSyncBackupDirResolved() || "") : "";
    } catch {
        return "";
    }
}

function saveLanSyncBackupToConfiguredDir(plugin: any, fileName: string, content: string | Uint8Array): string {
    if (!lanConfiguredBackupDir(plugin)) return "";
    if (typeof plugin?.lanSyncSaveBackupFile !== "function") return "";
    const saved = plugin.lanSyncSaveBackupFile(fileName, content);
    return saved ? String(saved) : "";
}

/** 0.6.694：优先使用插件异步备份写入，保留旧同步方法回退。 */
async function saveLanSyncBackupToConfiguredDirAsync(plugin: any, fileName: string, content: string | Uint8Array): Promise<string> {
    if (!lanConfiguredBackupDir(plugin)) return "";
    if (typeof plugin?.lanSyncSaveBackupFileAsync === "function") {
        const saved = await plugin.lanSyncSaveBackupFileAsync(fileName, content);
        return saved ? String(saved) : "";
    }
    return saveLanSyncBackupToConfiguredDir(plugin, fileName, content);
}

/** 导出局域网同步配置为 JSON 备份文件（任务、共享根、令牌、连接方式与全局局域网开关；不含其它插件设置）。
 *  填写「配置备份目录」时直接保存到该目录并返回完整路径，留空则走浏览器下载并返回文件名。 */
export function downloadLanSyncConfigBackup(plugin: any): string {
    const {fileName, json} = serializeLanSyncConfigBackup(plugin);
    const savedPath = saveLanSyncBackupToConfiguredDir(plugin, fileName, json);
    if (savedPath) return savedPath;
    triggerLanBlobDownload(new Blob([json], {type: "application/json;charset=utf-8"}), fileName);
    return fileName;
}

/** 0.6.694：异步导出局域网同步配置备份（备份目录写入不阻塞界面，行为与同步版一致）。 */
export async function downloadLanSyncConfigBackupAsync(plugin: any): Promise<string> {
    const {fileName, json} = serializeLanSyncConfigBackup(plugin);
    const savedPath = await saveLanSyncBackupToConfiguredDirAsync(plugin, fileName, json);
    if (savedPath) return savedPath;
    triggerLanBlobDownload(new Blob([json], {type: "application/json;charset=utf-8"}), fileName);
    return fileName;
}

/** 按设置页密码导出配置备份；密码非空时由插件用 AES-GCM 加密信封输出。 */
export async function downloadLanSyncConfigBackupWithPassword(plugin: any, password: string): Promise<string> {
    const pass = String(password || "");
    if (!pass) return downloadLanSyncConfigBackupAsync(plugin);
    let fileName = "";
    let json = "";
    if (typeof plugin?.lanSyncExportConfigBackupWithPassword === "function") {
        const raw = await plugin.lanSyncExportConfigBackupWithPassword(pass);
        const parsed = JSON.parse(String(raw || "{}"));
        fileName = String(parsed.fileName || "");
        json = String(parsed.json || "");
    } else {
        const {fileName: fn, json: plain} = serializeLanSyncConfigBackup(plugin);
        fileName = fn;
        json = await encryptLanSyncConfigBackup(plain, pass);
    }
    if (!fileName || !json) throw new Error("生成加密配置备份失败");
    const savedPath = await saveLanSyncBackupToConfiguredDirAsync(plugin, fileName, json);
    if (savedPath) return savedPath;
    triggerLanBlobDownload(new Blob([json], {type: "application/json;charset=utf-8"}), fileName);
    return fileName;
}

/** 生成并下载诊断支持包 zip（脱敏配置 + 诊断报告 + 运行态，不含令牌明文）；填写备份目录时保存到该目录。 */
export async function downloadLanSyncSupportBundle(plugin: any): Promise<string> {
    const bundle = await buildLanSyncSupportBundle(plugin);
    if (lanConfiguredBackupDir(plugin)) {
        const bytes = await bundle.zip.generateAsync({type: "uint8array", compression: "DEFLATE"});
        const savedPath = await saveLanSyncBackupToConfiguredDirAsync(plugin, bundle.fileName, bytes);
        if (savedPath) return savedPath;
    }
    const blob = await bundle.zip.generateAsync({type: "blob", compression: "DEFLATE"});
    triggerLanBlobDownload(blob, bundle.fileName);
    return bundle.fileName;
}

/** 0.6.1022：设置页导出配置/诊断支持包结果生命周期计划。设置页存活时成功/失败提示对应级别，结束时恢复导出按钮；设置页关闭后不提示、不写按钮状态。 */
export type LanSettingsExportPhase = "success" | "error" | "finally";

export function lanSettingsExportLifecyclePlan(alive: boolean, phase: LanSettingsExportPhase): {applyUi: boolean; showToast: boolean; toastType: "info" | "error" | ""; restoreButton: boolean} {
    if (alive !== true) return {applyUi: false, showToast: false, toastType: "", restoreButton: false};
    if (phase === "success") return {applyUi: true, showToast: true, toastType: "info", restoreButton: false};
    if (phase === "error") return {applyUi: true, showToast: true, toastType: "error", restoreButton: false};
    if (phase === "finally") return {applyUi: true, showToast: false, toastType: "", restoreButton: true};
    return {applyUi: false, showToast: false, toastType: "", restoreButton: false};
}

/** 测试用：0.6.1022 设置页导出配置与诊断支持包在设置页关闭后不提示、不恢复按钮（8 项）。 */
export function lanSettingsExportLifecycle1022ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const okLive = lanSettingsExportLifecyclePlan(true, "success");
    const okClosed = lanSettingsExportLifecyclePlan(false, "success");
    const errLive = lanSettingsExportLifecyclePlan(true, "error");
    const errClosed = lanSettingsExportLifecyclePlan(false, "error");
    const finLive = lanSettingsExportLifecyclePlan(true, "finally");
    const finClosed = lanSettingsExportLifecyclePlan(false, "finally");
    const unknown = lanSettingsExportLifecyclePlan(true, "unknown" as LanSettingsExportPhase);
    const all = [okLive, okClosed, errLive, errClosed, finLive, finClosed, unknown];
    const checks = [
        {name: "导出成功且设置页存活提示成功信息", pass: okLive.applyUi === true && okLive.showToast === true && okLive.toastType === "info" && okLive.restoreButton === false},
        {name: "导出成功但设置页已关闭静默且不恢复按钮", pass: okClosed.applyUi === false && okClosed.showToast === false && okClosed.toastType === "" && okClosed.restoreButton === false},
        {name: "导出失败且设置页存活提示错误信息", pass: errLive.applyUi === true && errLive.showToast === true && errLive.toastType === "error" && errLive.restoreButton === false},
        {name: "导出失败但设置页已关闭静默且不恢复按钮", pass: errClosed.applyUi === false && errClosed.showToast === false && errClosed.toastType === "" && errClosed.restoreButton === false},
        {name: "导出结束设置页存活仅恢复按钮不提示", pass: finLive.applyUi === true && finLive.showToast === false && finLive.toastType === "" && finLive.restoreButton === true},
        {name: "导出结束但设置页已关闭不恢复不提示不写界面", pass: finClosed.applyUi === false && finClosed.showToast === false && finClosed.toastType === "" && finClosed.restoreButton === false},
        {name: "导出成功与失败提示互斥且设置页关闭后一律不写界面", pass: okLive.showToast === true && errLive.showToast === true && okLive.toastType === "info" && errLive.toastType === "error" && [okClosed, errClosed, finClosed].every(p => p.applyUi === false && p.showToast === false && p.toastType === "" && p.restoreButton === false)},
        {name: "导出未知阶段一律静默不恢复按钮", pass: unknown.applyUi === false && unknown.showToast === false && unknown.toastType === "" && unknown.restoreButton === false && all.every(p => !(p.showToast && p.restoreButton))},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1023：设置页复制连接串生命周期计划。启动时设置页已关闭不写剪贴板；复制成功或失败返回后仅连接信息区域仍挂载才提示对应结果。 */
export type LanSettingsCopyPhase = "start" | "success" | "error";

export function lanSettingsCopyLifecyclePlan(alive: boolean, phase: LanSettingsCopyPhase): {proceed: boolean; writeClipboard: boolean; showToast: boolean; toastType: "info" | "error" | ""} {
    const live = alive === true;
    if (phase === "start") return {proceed: live, writeClipboard: live, showToast: false, toastType: ""};
    if (phase === "success") return {proceed: false, writeClipboard: false, showToast: live, toastType: live ? "info" : ""};
    if (phase === "error") return {proceed: false, writeClipboard: false, showToast: live, toastType: live ? "error" : ""};
    return {proceed: false, writeClipboard: false, showToast: false, toastType: ""};
}

/** 测试用：0.6.1023 设置页复制连接串在设置页关闭后不写剪贴板、成功或失败提示静默（8 项）。 */
export function lanSettingsCopyLifecycle1023ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanSettingsCopyLifecyclePlan(true, "start");
    const startClosed = lanSettingsCopyLifecyclePlan(false, "start");
    const okLive = lanSettingsCopyLifecyclePlan(true, "success");
    const okClosed = lanSettingsCopyLifecyclePlan(false, "success");
    const errLive = lanSettingsCopyLifecyclePlan(true, "error");
    const errClosed = lanSettingsCopyLifecyclePlan(false, "error");
    const unknown = lanSettingsCopyLifecyclePlan(true, "unknown" as LanSettingsCopyPhase);
    const all = [startLive, startClosed, okLive, okClosed, errLive, errClosed, unknown];
    const checks = [
        {name: "复制连接串启动时设置页存活允许写剪贴板", pass: startLive.proceed === true && startLive.writeClipboard === true && startLive.showToast === false && startLive.toastType === ""},
        {name: "复制连接串启动时设置页已关闭拒绝写剪贴板", pass: startClosed.proceed === false && startClosed.writeClipboard === false && startClosed.showToast === false && startClosed.toastType === ""},
        {name: "复制连接串成功且设置页存活提示成功信息", pass: okLive.proceed === false && okLive.writeClipboard === false && okLive.showToast === true && okLive.toastType === "info"},
        {name: "复制连接串成功但设置页已关闭静默", pass: okClosed.proceed === false && okClosed.writeClipboard === false && okClosed.showToast === false && okClosed.toastType === ""},
        {name: "复制连接串失败且设置页存活提示错误信息", pass: errLive.proceed === false && errLive.writeClipboard === false && errLive.showToast === true && errLive.toastType === "error"},
        {name: "复制连接串失败但设置页已关闭静默", pass: errClosed.proceed === false && errClosed.writeClipboard === false && errClosed.showToast === false && errClosed.toastType === ""},
        {name: "复制连接串成功与失败提示互斥且仅设置页存活提示", pass: okLive.toastType === "info" && errLive.toastType === "error" && okLive.showToast === true && errLive.showToast === true && okClosed.showToast === false && errClosed.showToast === false},
        {name: "复制连接串未知阶段一律静默不写剪贴板", pass: unknown.proceed === false && unknown.writeClipboard === false && unknown.showToast === false && unknown.toastType === "" && all.every(p => !(p.proceed && p.showToast))},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.966：配置导入弹窗存活且已挂载时允许异步 UI 写回。 */
export function lanImportUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.966：备份目录读取反馈仅存活弹窗写回文本域/标签/状态与错误提示。 */
export function lanImportDirReadFeedbackAction(alive: boolean, ok: boolean): {applyUi: boolean; applyData: boolean; status: boolean; toast: boolean; toastType: "info" | "error" | ""} {
    if (alive !== true) return {applyUi: false, applyData: false, status: false, toast: false, toastType: ""};
    if (ok === true) return {applyUi: true, applyData: true, status: true, toast: false, toastType: ""};
    return {applyUi: true, applyData: false, status: true, toast: true, toastType: "error"};
}

/** 0.6.966：导入应用完成动作；存活成功才关闭并提示，存活失败恢复按钮并提示，关闭后静默。 */
export function lanImportApplyFinishAction(alive: boolean, ok: boolean): {applyUi: boolean; close: boolean; reenable: boolean; messageType: "info" | "error" | ""} {
    if (alive !== true) return {applyUi: false, close: false, reenable: false, messageType: ""};
    if (ok === true) return {applyUi: true, close: true, reenable: false, messageType: "info"};
    return {applyUi: true, close: false, reenable: true, messageType: "error"};
}

/** 0.6.966：导入弹窗销毁清理与底层销毁仅在首次调用时执行。 */
export function lanImportDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 测试用：0.6.966 配置导入弹窗生命周期与异步 UI 写回门控（8 项）。 */
export function lanImportDialogLifecycle0966ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const dirOk = lanImportDirReadFeedbackAction(true, true);
    const dirErr = lanImportDirReadFeedbackAction(true, false);
    const dirClosed = lanImportDirReadFeedbackAction(false, true);
    const dirClosedErr = lanImportDirReadFeedbackAction(false, false);
    const applyOk = lanImportApplyFinishAction(true, true);
    const applyErr = lanImportApplyFinishAction(true, false);
    const applyClosed = lanImportApplyFinishAction(false, true);
    const applyClosedErr = lanImportApplyFinishAction(false, false);
    const firstDestroy = lanImportDestroyAction(false);
    const secondDestroy = lanImportDestroyAction(true);
    const checks = [
        {name: "配置导入弹窗存活挂载时允许写回", pass: lanImportUiApplies(true) === true && lanImportUiApplies(false) === false},
        {name: "备份目录读取成功仅存活写回数据与状态", pass: dirOk.applyUi === true && dirOk.applyData === true && dirOk.status === true && dirOk.toast === false},
        {name: "备份目录读取失败仅存活写回状态并弹出错误提示", pass: dirErr.applyUi === true && dirErr.applyData === false && dirErr.status === true && dirErr.toast === true && dirErr.toastType === "error"},
        {name: "备份目录读取关闭后静默", pass: dirClosed.applyUi === false && dirClosed.applyData === false && dirClosed.status === false && dirClosedErr.applyUi === false && dirClosedErr.toast === false},
        {name: "导入成功仅存活关闭弹窗并提示", pass: applyOk.applyUi === true && applyOk.close === true && applyOk.reenable === false && applyOk.messageType === "info"},
        {name: "导入失败仅存活恢复按钮并提示错误", pass: applyErr.applyUi === true && applyErr.close === false && applyErr.reenable === true && applyErr.messageType === "error"},
        {name: "导入完成关闭后静默且不重复关闭", pass: applyClosed.applyUi === false && applyClosed.close === false && applyClosed.reenable === false && applyClosedErr.applyUi === false},
        {name: "导入弹窗销毁清理幂等且仅首次销毁", pass: firstDestroy.cleanup === true && firstDestroy.destroy === true && secondDestroy.cleanup === false && secondDestroy.destroy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 导入局域网同步配置备份：选择/粘贴 JSON -> 校验并只覆盖局域网同步字段 -> 立即应用并刷新设置页。 */
export function openLanSyncImportDialog(plugin: any): Dialog {
    const dialog = new Dialog({
        title: "导入局域网同步配置",
        width: "780px",
        height: "580px",
        content: `<div class="syfe-gitrepo" style="height:100%;display:flex;flex-direction:column;gap:10px">
            <div class="syfe-gitrepo__hint">选择或粘贴由「导出配置」生成的 JSON 备份；若设置页填写了「配置备份目录」，也可一键读取该目录最新一份备份。导入只覆盖备份中包含的局域网同步字段（任务、共享根、令牌、连接方式与全局开关），不会改动其它插件设置；若备份已加密，请在下方输入导出时设置的备份密码。导入确认后立即应用并刷新设置页显示。</div>
            <div class="fn__flex" style="gap:8px;align-items:center">
                <input type="file" id="syfe-ls-import-file" accept=".json,application/json" style="display:none" />
                <button class="b3-button b3-button--outline" id="syfe-ls-import-pick" type="button">选择备份文件…</button>
                <button class="b3-button b3-button--outline" id="syfe-ls-import-from-dir" type="button">读取备份目录最新</button>
                <span class="syfe-gitrepo__hint" id="syfe-ls-import-file-name">未选择文件</span>
            </div>
            <div class="fn__flex" style="gap:8px;align-items:center;flex-wrap:wrap">
                <span class="syfe-gitrepo__hint" style="flex:none">备份密码</span>
                <input class="b3-text-field" id="syfe-ls-import-password" type="password" autocomplete="off" placeholder="明文备份留空；加密备份请输入导出时设置的密码" style="flex:1" />
                <button type="button" class="b3-button b3-button--text syfe-lantemp__eyebtn" id="syfe-ls-import-password-eye" title="显示备份密码" aria-label="显示备份密码" aria-pressed="false">显示</button>
            </div>
            <textarea class="b3-text-field" id="syfe-ls-import-text" style="flex:1;min-height:220px;resize:none;font-family:var(--b3-font-family-code);font-size:12px;line-height:1.5" placeholder='在此粘贴备份 JSON（明文或加密信封）'></textarea>
            <div class="syfe-gitrepo__hint" id="syfe-ls-import-status"></div>
            <div class="fn__flex" style="gap:8px;align-items:center">
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--cancel" id="syfe-ls-import-cancel" type="button">取消</button>
                <button class="b3-button b3-button--outline" id="syfe-ls-import-apply" type="button">导入并应用</button>
            </div>
        </div>`,
    });
    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    const fileInput = q("#syfe-ls-import-file") as HTMLInputElement;
    const fileLabel = q("#syfe-ls-import-file-name");
    const textarea = q("#syfe-ls-import-text") as HTMLTextAreaElement;
    const passwordInput = q("#syfe-ls-import-password") as HTMLInputElement;
    const passwordToggle = q("#syfe-ls-import-password-eye") as HTMLButtonElement;
    bindLanPasswordVisibilityToggle(passwordInput, passwordToggle, "备份密码");
    const statusEl = q("#syfe-ls-import-status");
    const applyBtn = q("#syfe-ls-import-apply") as HTMLButtonElement;
    const fromDirBtn = q("#syfe-ls-import-from-dir") as HTMLButtonElement;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const action = lanImportDestroyAction(closed);
        if (!action.cleanup) return;
        closed = true;
        if (action.destroy) originalDestroy();
    };
    const configuredDir = lanConfiguredBackupDir(plugin);
    if (configuredDir) {
        fromDirBtn.title = `从 ${configuredDir} 读取最新一份配置备份`;
    } else {
        fromDirBtn.disabled = true;
        fromDirBtn.title = "在设置页填写「配置备份目录」后可一键读取该目录最新配置备份（参考安卓端 PREF_BACKUP_REL_PATH_TO_ZIP）";
    }

    q("#syfe-ls-import-pick").addEventListener("click", () => fileInput.click());
    fromDirBtn.addEventListener("click", () => {
        if (fromDirBtn.disabled) return;
        fromDirBtn.disabled = true;
        void (async () => {
            try {
                let parsed: any;
                if (typeof plugin?.lanSyncReadLatestConfigBackupAsync === "function") {
                    parsed = JSON.parse(String(await plugin.lanSyncReadLatestConfigBackupAsync() || "{}"));
                } else if (typeof plugin?.lanSyncReadLatestConfigBackup === "function") {
                    parsed = JSON.parse(String(plugin.lanSyncReadLatestConfigBackup() || "{}"));
                } else {
                    throw new Error("当前环境不支持读取备份目录");
                }
                const raw = String(parsed.raw || "");
                if (!raw) throw new Error("最新备份文件为空");
                const feedback = lanImportDirReadFeedbackAction(alive(), true);
                if (!feedback.applyUi) return;
                if (feedback.applyData) {
                    textarea.value = raw;
                    const sizeKb = Math.max(1, Math.round(Number(parsed.size || 0) / 1024));
                    fileLabel.textContent = `${parsed.fileName || "最新备份"}（${sizeKb} KB）`;
                }
                if (feedback.status) statusEl.textContent = `已读取备份目录最新备份：${parsed.fileName || ""}；点击「导入并应用」生效`;
            } catch (e) {
                const msg = String((e as Error)?.message || e);
                const feedback = lanImportDirReadFeedbackAction(alive(), false);
                if (!feedback.applyUi) return;
                if (feedback.status) statusEl.textContent = `读取备份目录失败：${msg}`;
                if (feedback.toast) showMessage(`读取备份目录失败：${msg}`, 4000, feedback.toastType || "error");
            } finally {
                if (lanImportUiApplies(alive())) fromDirBtn.disabled = false;
            }
        })();
    });
    fileInput.addEventListener("change", () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        fileLabel.textContent = `${file.name}（${Math.max(1, Math.round(file.size / 1024))} KB）`;
        const reader = new FileReader();
        reader.onload = () => {
            if (!lanImportUiApplies(alive())) return;
            textarea.value = String(reader.result || "");
            statusEl.textContent = "已读取备份文件，点击「导入并应用」生效";
        };
        reader.onerror = () => {
            if (!lanImportUiApplies(alive())) return;
            statusEl.textContent = `读取文件失败：${reader.error?.message || "未知错误"}`;
        };
        reader.readAsText(file, "utf-8");
    });
    q("#syfe-ls-import-cancel").addEventListener("click", () => dialog.destroy());
    applyBtn.addEventListener("click", () => {
        const text = textarea.value.trim();
        if (!text) {
            showMessage("请先选择备份文件或粘贴备份 JSON", 3000, "info");
            return;
        }
        statusEl.textContent = "正在导入…";
        applyBtn.disabled = true;
        void (async () => {
            try {
                const password = passwordInput.value || "";
                const raw = typeof plugin?.lanSyncImportConfigBackup === "function"
                    ? await plugin.lanSyncImportConfigBackup(text, password)
                    : JSON.stringify(await applyLanSyncConfigBackup(plugin, text, password));
                const res = JSON.parse(String(raw || "{}"));
                const resetCount = Number(res.resetBaselines || 0);
                const resetNote = resetCount > 0 ? `，并重置 ${resetCount} 个目录/标记缺失任务的同步基线` : "";
                const finish = lanImportApplyFinishAction(alive(), true);
                if (!finish.applyUi) return;
                statusEl.textContent = "导入成功";
                showMessage(`已导入局域网同步配置：${res.fields || 0} 项字段、${res.tasks || 0} 个任务、${res.sharedRoots || 0} 个共享根${resetNote}`, 5000, finish.messageType || "info");
                if (finish.close) dialog.destroy();
            } catch (e) {
                const msg = String((e as Error)?.message || e);
                const finish = lanImportApplyFinishAction(alive(), false);
                if (!finish.applyUi) return;
                statusEl.textContent = `导入失败：${msg}`;
                showMessage(`导入失败：${msg}`, 5000, finish.messageType || "error");
                if (finish.reenable) applyBtn.disabled = false;
            }
        })();
    });
    return attachDialogHost(plugin, dialog, "lanImportConfig", "导入局域网同步配置");
}