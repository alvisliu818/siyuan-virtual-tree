// 远程完成度与总体同步进度（参考 Syncthing /rest/db/completion?device=<id>&folder=<id>、
// Syncthing Android RemoteCompletion / LocalCompletion / RestApi.getTotalSyncCompletion）。
//
// 每轮预览/同步结束后，按最终计划里「对端还需要从本端拉取或删除的路径」记录该任务对某个对端的完成度：
//   对端完成度 = lanSyncCompletionPercent(全局字节, 对端还需字节, 对端还需文件数)
// 与 Syncthing 的 FolderCompletion 口径一致（全局 = 两侧并集，排除 Windows 无效文件名）。
//
// 设备完成度严格按 Syncthing WebUI / Android RemoteCompletion 规则：忽略 0% 与 100% 的任务后取平均，
// 还需字节/文件数按全部未暂停任务累加；没有任何任务记录时返回 null，避免给未同步过的设备误报 100%。
// 总体同步进度按 Android RestApi.getTotalSyncCompletion：在线设备数为 0 时不可用（-1）；
// 本机任务完成度 100% 时直接取设备完成度，否则取两者平均并向下取整。

export const LAN_COMPLETION_STORAGE_KEY = "syfe-lan-sync-completion";
export const LAN_COMPLETION_EVENT = "syfe-lan-sync-completion";
export const LAN_COMPLETION_MAX_ENTRIES = 200;

export interface LanTaskCompletionRecord {
    taskId: string;
    taskName: string;
    deviceId: string;
    deviceName: string;
    /** 对端完成度百分比（0–100，向下取整；参考 Syncthing FolderCompletion / Android RemoteCompletionInfo） */
    completion: number;
    /** 对端还需要从本端拉取/删除的文件数与字节数 */
    needFiles: number;
    needBytes: number;
    /** 本机完成度（同一轮计划的 FolderCompletion / Android LocalCompletion） */
    localCompletion: number;
    globalFiles: number;
    globalBytes: number;
    paused: boolean;
    preview: boolean;
    updatedAt: number;
}

export interface LanTaskCompletionInput {
    taskId: string;
    taskName?: string;
    deviceId: string;
    deviceName?: string;
    completion: number;
    needFiles?: number;
    needBytes?: number;
    localCompletion?: number;
    globalFiles?: number;
    globalBytes?: number;
    paused?: boolean;
    preview?: boolean;
    updatedAt?: number;
}

export interface LanDeviceCompletionSummary {
    deviceId: string;
    deviceName: string;
    completion: number;
    needFiles: number;
    needBytes: number;
    taskCount: number;
    updatedAt: number;
    syncing: boolean;
}

export interface LanTotalSyncCompletion {
    /** 总体同步进度 0–100；-1 表示没有在线设备，按 Android 口径不可计算 */
    overall: number;
    localCompletion: number;
    /** 在线设备对端完成度；-1 表示没有在线设备 */
    remoteCompletion: number;
    connectedDeviceCount: number;
    localTaskCount: number;
    remoteFolderCount: number;
}

export interface LanCompletionSnapshot {
    generatedAt: string;
    records: LanTaskCompletionRecord[];
    devices: LanDeviceCompletionSummary[];
}

interface CompletionStore {
    version: 1;
    records: Record<string, LanTaskCompletionRecord>;
}

let cache: CompletionStore | null = null;

function storage(): Storage | null {
    try {
        if (typeof localStorage !== "undefined" && localStorage) return localStorage;
    } catch { /* 访问受限 */ }
    return null;
}

function emptyStore(): CompletionStore {
    return {version: 1, records: {}};
}

function normalizePercent(value: unknown, fallback = 0): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return Math.max(0, Math.min(100, Math.floor(fallback)));
    return Math.max(0, Math.min(100, Math.floor(n)));
}

function normalizeCount(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
}

function normalizeTime(value: unknown, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.floor(n);
}

function recordKey(deviceId: string, taskId: string): string {
    return `${deviceId}::${taskId}`;
}

function sanitizeRecord(raw: any): LanTaskCompletionRecord | null {
    if (!raw || typeof raw !== "object") return null;
    const taskId = String(raw.taskId || "").trim();
    const deviceId = String(raw.deviceId || "").trim();
    if (!taskId || !deviceId) return null;
    const updatedAt = normalizeTime(raw.updatedAt, 0);
    if (updatedAt <= 0) return null;
    const needFiles = normalizeCount(raw.needFiles);
    const needBytes = normalizeCount(raw.needBytes);
    const completion = raw.completion !== undefined && raw.completion !== null && Number.isFinite(Number(raw.completion))
        ? normalizePercent(raw.completion)
        : (needFiles > 0 || needBytes > 0 ? 95 : 100);
    return {
        taskId,
        taskName: String(raw.taskName || taskId),
        deviceId,
        deviceName: String(raw.deviceName || deviceId),
        completion,
        needFiles,
        needBytes,
        localCompletion: normalizePercent(raw.localCompletion, 100),
        globalFiles: normalizeCount(raw.globalFiles),
        globalBytes: normalizeCount(raw.globalBytes),
        paused: raw.paused === true,
        preview: raw.preview === true,
        updatedAt,
    };
}

function sanitizeStore(raw: any): CompletionStore {
    const out = emptyStore();
    const records = raw && typeof raw === "object" ? raw.records : null;
    if (!records || typeof records !== "object") return out;
    const entries: LanTaskCompletionRecord[] = [];
    for (const key of Object.keys(records)) {
        const rec = sanitizeRecord(records[key]);
        if (rec) entries.push(rec);
    }
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    for (const rec of entries.slice(0, LAN_COMPLETION_MAX_ENTRIES)) {
        out.records[recordKey(rec.deviceId, rec.taskId)] = rec;
    }
    return out;
}

function loadStore(): CompletionStore {
    if (cache) return cache;
    let parsed: any = null;
    try {
        const text = storage()?.getItem(LAN_COMPLETION_STORAGE_KEY) || "";
        if (text) parsed = JSON.parse(text);
    } catch { /* 损坏或不可用时退回空存储 */ }
    cache = sanitizeStore(parsed);
    return cache;
}

function dispatchCompletionChanged(): void {
    try {
        if (typeof window !== "undefined" && typeof CustomEvent === "function" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new CustomEvent(LAN_COMPLETION_EVENT));
        }
    } catch { /* 事件派发失败不影响统计 */ }
}

function writePersisted(dispatch = true): void {
    if (!cache) return;
    try {
        storage()?.setItem(LAN_COMPLETION_STORAGE_KEY, JSON.stringify(cache));
    } catch { /* 存储不可用或配额不足时保留内存记录 */ }
    if (dispatch) dispatchCompletionChanged();
}

function clampEntries(): void {
    if (!cache) return;
    const entries = Object.values(cache.records);
    if (entries.length <= LAN_COMPLETION_MAX_ENTRIES) return;
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    const next: Record<string, LanTaskCompletionRecord> = {};
    for (const rec of entries.slice(0, LAN_COMPLETION_MAX_ENTRIES)) {
        next[recordKey(rec.deviceId, rec.taskId)] = rec;
    }
    cache.records = next;
}

/** 记录一次任务对某个对端的完成度快照（按 deviceId + taskId 覆盖合并，最多保留 200 条）。 */
export function recordLanTaskCompletion(input: LanTaskCompletionInput): LanTaskCompletionRecord | null {
    const taskId = String(input?.taskId || "").trim();
    const deviceId = String(input?.deviceId || "").trim();
    if (!taskId || !deviceId) return null;
    const store = loadStore();
    const key = recordKey(deviceId, taskId);
    const prev = store.records[key];
    const now = normalizeTime(input.updatedAt, Date.now());
    const completion = normalizePercent(input.completion, prev?.completion ?? 100);
    const needFiles = input.needFiles === undefined ? (prev?.needFiles ?? 0) : normalizeCount(input.needFiles);
    const needBytes = input.needBytes === undefined ? (prev?.needBytes ?? 0) : normalizeCount(input.needBytes);
    const rec: LanTaskCompletionRecord = {
        taskId,
        taskName: String(input.taskName || prev?.taskName || taskId),
        deviceId,
        deviceName: String(input.deviceName || prev?.deviceName || deviceId),
        completion,
        needFiles,
        needBytes,
        localCompletion: input.localCompletion === undefined
            ? (prev?.localCompletion ?? 100)
            : normalizePercent(input.localCompletion, 100),
        globalFiles: input.globalFiles === undefined ? (prev?.globalFiles ?? 0) : normalizeCount(input.globalFiles),
        globalBytes: input.globalBytes === undefined ? (prev?.globalBytes ?? 0) : normalizeCount(input.globalBytes),
        paused: input.paused === undefined ? (prev?.paused ?? false) : input.paused === true,
        preview: input.preview === undefined ? (prev?.preview ?? false) : input.preview === true,
        updatedAt: now,
    };
    store.records[key] = rec;
    clampEntries();
    writePersisted();
    return rec;
}

export function getLanCompletionRecords(): LanTaskCompletionRecord[] {
    const store = loadStore();
    return Object.values(store.records).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getLanTaskCompletionRecords(taskId: string): LanTaskCompletionRecord[] {
    const id = String(taskId || "");
    return getLanCompletionRecords().filter(rec => rec.taskId === id);
}

/** 某任务最近一次记录（用于任务详情补全；多设备时取 updatedAt 最新的一条）。 */
export function getLatestLanTaskCompletion(taskId: string): LanTaskCompletionRecord | undefined {
    return getLanTaskCompletionRecords(taskId)[0];
}

export function normalizeLanRemoteCompletionPaused(rec: LanTaskCompletionRecord, pausedTaskIds?: Iterable<string>): boolean {
    if (rec.paused) return true;
    if (!pausedTaskIds) return false;
    for (const id of pausedTaskIds) {
        if (String(id) === rec.taskId) return true;
    }
    return false;
}

/** 某设备的远程完成度（对齐 Android RemoteCompletion.getDeviceCompletion/getDeviceNeedBytes）。 */
export function getLanDeviceCompletionSummary(
    deviceId: string,
    opts: {pausedTaskIds?: Iterable<string>} = {},
): LanDeviceCompletionSummary | null {
    const id = String(deviceId || "");
    if (!id) return null;
    const records = getLanCompletionRecords().filter(rec => rec.deviceId === id);
    if (!records.length) return null;
    let sumCompletion = 0;
    let folderCount = 0;
    let needFiles = 0;
    let needBytes = 0;
    let taskCount = 0;
    let updatedAt = 0;
    let deviceName = "";
    for (const rec of records) {
        if (rec.updatedAt > updatedAt) {
            updatedAt = rec.updatedAt;
            if (rec.deviceName) deviceName = rec.deviceName;
        }
        if (normalizeLanRemoteCompletionPaused(rec, opts.pausedTaskIds)) continue;
        taskCount++;
        needFiles += normalizeCount(rec.needFiles);
        needBytes += normalizeCount(rec.needBytes);
        const pct = normalizePercent(rec.completion);
        // Syncthing WebUI / Android：0% 与 100% 都按「已同步」处理，不参与平均。
        if (pct !== 0 && pct !== 100) {
            sumCompletion += pct;
            folderCount++;
        }
    }
    const completion = folderCount === 0 ? 100 : normalizePercent(sumCompletion / folderCount);
    return {
        deviceId: id,
        deviceName: deviceName || id,
        completion,
        needFiles,
        needBytes,
        taskCount,
        updatedAt,
        syncing: completion < 100 || needFiles > 0 || needBytes > 0,
    };
}

/** 全部设备汇总（诊断与支持包使用，不按在线状态过滤）。 */
export function summarizeLanDeviceCompletions(pausedTaskIds?: Iterable<string>): LanDeviceCompletionSummary[] {
    const ids = Array.from(new Set(getLanCompletionRecords().map(rec => rec.deviceId)));
    const out: LanDeviceCompletionSummary[] = [];
    for (const id of ids) {
        const summary = getLanDeviceCompletionSummary(id, {pausedTaskIds});
        if (summary) out.push(summary);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 本机任务完成度（对齐 Android LocalCompletion.getTotalFolderCompletion）：未暂停且非 100% 的任务取平均。 */
export function getLanLocalTotalCompletion(pausedTaskIds?: Iterable<string>): {completion: number; taskCount: number} {
    const latestByTask = new Map<string, LanTaskCompletionRecord>();
    for (const rec of getLanCompletionRecords()) {
        if (!latestByTask.has(rec.taskId)) latestByTask.set(rec.taskId, rec);
    }
    let sum = 0;
    let count = 0;
    for (const rec of latestByTask.values()) {
        if (normalizeLanRemoteCompletionPaused(rec, pausedTaskIds)) continue;
        const pct = normalizePercent(rec.localCompletion);
        if (pct !== 100) {
            sum += pct;
            count++;
        }
    }
    return {completion: count === 0 ? 100 : normalizePercent(sum / count), taskCount: count};
}

/**
 * 总体同步进度（对齐 Android RestApi.getTotalSyncCompletion）：
 * - 在线设备数为 0 → overall = -1（不展示）；
 * - 在线设备的任务对端完成度忽略 0%/100% 后取平均（与 Android RemoteCompletion.getTotalDeviceCompletion 一致）；
 * - 本机完成度 100% 时直接取设备完成度，否则取两者平均向下取整。
 */
export function getLanTotalSyncCompletion(opts: {
    connectedDeviceIds?: Iterable<string>;
    pausedTaskIds?: Iterable<string>;
} = {}): LanTotalSyncCompletion {
    const local = getLanLocalTotalCompletion(opts.pausedTaskIds);
    const connected = Array.from(new Set(Array.from(opts.connectedDeviceIds || []).map(id => String(id || "").trim()).filter(Boolean)));
    let remoteCompletion = -1;
    let remoteFolderCount = 0;
    if (connected.length > 0) {
        let sum = 0;
        let folderCount = 0;
        for (const deviceId of connected) {
            const records = getLanCompletionRecords().filter(rec => rec.deviceId === deviceId);
            for (const rec of records) {
                if (normalizeLanRemoteCompletionPaused(rec, opts.pausedTaskIds)) continue;
                const pct = normalizePercent(rec.completion);
                if (pct !== 0 && pct !== 100) {
                    sum += pct;
                    folderCount++;
                }
            }
        }
        remoteFolderCount = folderCount;
        remoteCompletion = folderCount === 0 ? 100 : normalizePercent(sum / folderCount);
    }
    let overall = -1;
    if (remoteCompletion >= 0) {
        if (local.completion === 100) overall = remoteCompletion;
        else overall = normalizePercent(Math.floor((local.completion + remoteCompletion) / 2));
    }
    return {
        overall,
        localCompletion: local.completion,
        remoteCompletion,
        connectedDeviceCount: connected.length,
        localTaskCount: local.taskCount,
        remoteFolderCount,
    };
}

export function buildLanCompletionSnapshot(pausedTaskIds?: Iterable<string>): LanCompletionSnapshot {
    return {
        generatedAt: new Date().toISOString(),
        records: getLanCompletionRecords(),
        devices: summarizeLanDeviceCompletions(pausedTaskIds),
    };
}

export function formatLanCompletionBytes(n: number): string {
    const num = Math.max(0, Number(n) || 0);
    if (num < 1024) return `${Math.floor(num)} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
    if (num < 1024 * 1024 * 1024) return `${(num / 1024 / 1024).toFixed(1)} MB`;
    return `${(num / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function formatLanTaskCompletionLine(rec: LanTaskCompletionRecord, opts: {exactTimes?: boolean; now?: number} = {}): string {
    const now = opts.now || Date.now();
    const ago = Math.max(0, now - rec.updatedAt);
    const when = opts.exactTimes
        ? new Date(rec.updatedAt).toLocaleString("zh-CN", {hour12: false})
        : (ago < 60_000 ? "刚刚" : ago < 3_600_000 ? `${Math.floor(ago / 60_000)} 分钟前` : `${Math.floor(ago / 3_600_000)} 小时前`);
    const need = rec.needFiles > 0 || rec.needBytes > 0
        ? `还需 ${rec.needFiles} 个/${formatLanCompletionBytes(rec.needBytes)}`
        : "对端已就绪";
    return `${rec.deviceName || rec.deviceId} · ${rec.taskName || rec.taskId}: 对端完成度 ${normalizePercent(rec.completion)}% · ${need} · 本机 ${normalizePercent(rec.localCompletion)}%${rec.paused ? " · 已暂停" : ""}${rec.preview ? " · 预览" : ""} · ${when}`;
}

export function formatLanDeviceCompletionBrief(summary: LanDeviceCompletionSummary | null | undefined, opts: {exactTime?: boolean} = {}): string {
    if (!summary) return "";
    const parts = [`对端完成度 ${summary.completion}%`];
    if (summary.needFiles > 0 || summary.needBytes > 0) {
        parts.push(`还需 ${summary.needFiles} 个/${formatLanCompletionBytes(summary.needBytes)}`);
    } else if (!summary.syncing) {
        parts.push("对端已同步");
    }
    if (summary.taskCount > 1) parts.push(`${summary.taskCount} 个任务`);
    if (opts.exactTime && summary.updatedAt > 0) {
        parts.push(new Date(summary.updatedAt).toLocaleString("zh-CN", {hour12: false}));
    }
    return parts.join(" · ");
}

export function formatLanCompletionSummaryDetail(total: LanTotalSyncCompletion, opts: {allRecordedDevices?: boolean} = {}): string {
    const local = `本机 ${total.localCompletion}%`;
    const deviceLabel = opts.allRecordedDevices ? "台已记录设备" : "台在线";
    const remote = total.remoteCompletion < 0
        ? "对端 不可用（无在线设备）"
        : `对端 ${total.remoteCompletion}%（${total.connectedDeviceCount} ${deviceLabel}${total.remoteFolderCount ? `，${total.remoteFolderCount} 个未完成任务` : ""}）`;
    const overall = total.overall < 0 ? "总体 不可用" : `总体 ${total.overall}%`;
    return `${overall} · ${local} · ${remote}`;
}

export function formatLanCompletionReportLines(records: LanTaskCompletionRecord[], devices: LanDeviceCompletionSummary[]): string[] {
    const lines: string[] = [];
    if (!records.length) return ["  - 暂无对端完成度记录。"];
    lines.push(`  - 设备汇总(${devices.length} 台): ${devices.map(d => `${d.deviceName || d.deviceId} ${d.completion}%${d.needFiles || d.needBytes ? `(还需 ${d.needFiles} 个/${formatLanCompletionBytes(d.needBytes)})` : ""}`).join(" · ")}`);
    for (const rec of records.slice(0, 100)) {
        lines.push(`  - ${formatLanTaskCompletionLine(rec, {exactTimes: true})}`);
    }
    if (records.length > 100) lines.push(`  - … 共 ${records.length} 条`);
    return lines;
}

export function getLanCompletionStoreForTest(): any {
    return JSON.parse(JSON.stringify(loadStore()));
}

export function restoreLanCompletionForTest(raw: any): void {
    cache = sanitizeStore(raw);
    writePersisted();
}

export function resetLanCompletionForTest(): void {
    cache = emptyStore();
    try {
        storage()?.removeItem(LAN_COMPLETION_STORAGE_KEY);
    } catch { /* 忽略 */ }
    dispatchCompletionChanged();
}