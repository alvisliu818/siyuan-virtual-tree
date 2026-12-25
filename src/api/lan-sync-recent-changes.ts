// 局域网同步「最近变更」：记录每次实际同步新增/修改/删除的文件（参考 Syncthing Android
// RecentChangesActivity / RecentChangesScreen 与 /rest/events/disk 的 DiskEvent 语义）。
//
// 与「同步记录」不同，这里面向「文件视图」：合并所有任务、按最近时间倒序，带修改来源
// （本机/对端设备名）与动作（新增/修改/删除），支持跨任务筛选、搜索、精确时间切换，
// 点击非删除项打开本端文件；最多保留 100 条，保存在 localStorage（多窗口同步）。
import type {LanSyncReport, LanSyncTask} from "./lan-sync";
import {parseLanLinks} from "../utils/lan-links";

export const LAN_RECENT_CHANGES_KEY = "syfe-lan-sync-recent-changes";
export const LAN_RECENT_CHANGES_EVENT = "syfe-lan-sync-recent-changes";
export const LAN_RECENT_CHANGES_LIMIT = 100;

export type LanRecentChangeAction = "added" | "modified" | "deleted";
export type LanRecentChangeSource = "local" | "remote";
export type LanRecentChangeType = "file" | "dir";

export interface LanRecentChange {
    /** 递增事件序号（用于「被后续删除覆盖」的裁剪，对应 Syncthing DiskEvent.id） */
    id: number;
    /** 变更记录时间（毫秒时间戳） */
    time: number;
    taskId: string;
    taskName: string;
    /** 同步根内相对路径（统一 / 分隔） */
    path: string;
    action: LanRecentChangeAction;
    type: LanRecentChangeType;
    source: LanRecentChangeSource;
    /** 修改来源显示名：本机或对端设备名（参考 DiskEventData.modifiedBy 的设备名解析） */
    modifiedBy: string;
}

export type LanRecentChangeDraft = Omit<LanRecentChange, "id" | "time">;

interface RecentStoreLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

const memoryFallback: {list: LanRecentChange[]} = {list: []};

function storage(): RecentStoreLike | null {
    try {
        if (typeof localStorage !== "undefined" && localStorage) return localStorage;
    } catch {
        /* 某些受限环境访问 localStorage 会抛错，退回内存 */
    }
    return null;
}

function normalizePath(raw: unknown): string {
    let p = String(raw ?? "").trim().replace(/\\/g, "/");
    p = p.replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
    p = p.replace(/\/+$/, "");
    if (!p || p === "." || p === "..") return "";
    if (p.split("/").some(seg => seg === "..")) return "";
    return p;
}

function splitArrow(raw: unknown): {oldPath: string; newPath: string} | null {
    const s = String(raw ?? "");
    const idx = s.lastIndexOf(" → ");
    if (idx <= 0) return null;
    const oldPath = normalizePath(s.slice(0, idx));
    const newPath = normalizePath(s.slice(idx + 3));
    if (!oldPath || !newPath) return null;
    return {oldPath, newPath};
}

function isAction(v: unknown): v is LanRecentChangeAction {
    return v === "added" || v === "modified" || v === "deleted";
}

function isSource(v: unknown): v is LanRecentChangeSource {
    return v === "local" || v === "remote";
}

function isType(v: unknown): v is LanRecentChangeType {
    return v === "file" || v === "dir";
}

function sanitizeStored(raw: unknown): LanRecentChange[] {
    if (!Array.isArray(raw)) return [];
    const out: LanRecentChange[] = [];
    const seen = new Set<number>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const x = item as any;
        const id = Math.floor(Number(x.id) || 0);
        const time = Math.floor(Number(x.time) || 0);
        const path = normalizePath(x.path);
        const taskId = String(x.taskId || "").trim();
        if (id <= 0 || time <= 0 || !path || !taskId || seen.has(id)) continue;
        if (!isAction(x.action) || !isSource(x.source) || !isType(x.type)) continue;
        seen.add(id);
        out.push({
            id,
            time,
            taskId,
            taskName: String(x.taskName || taskId),
            path,
            action: x.action,
            type: x.type,
            source: x.source,
            modifiedBy: String(x.modifiedBy || (x.source === "local" ? "本机" : "对端")),
        });
    }
    out.sort((a, b) => b.id - a.id);
    return out.slice(0, LAN_RECENT_CHANGES_LIMIT);
}

function readStored(): LanRecentChange[] {
    const s = storage();
    if (!s) return memoryFallback.list.slice();
    try {
        const raw = s.getItem(LAN_RECENT_CHANGES_KEY);
        if (!raw) return [];
        return sanitizeStored(JSON.parse(raw));
    } catch {
        return memoryFallback.list.slice();
    }
}

function writeStored(list: LanRecentChange[]): void {
    const next = sanitizeStored(list);
    memoryFallback.list = next.slice();
    const s = storage();
    if (s) {
        try {
            if (next.length) s.setItem(LAN_RECENT_CHANGES_KEY, JSON.stringify(next));
            else s.setItem(LAN_RECENT_CHANGES_KEY, "[]");
        } catch {
            /* 存储配额/隐私模式失败时保留内存副本 */
        }
    }
    try {
        if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new CustomEvent(LAN_RECENT_CHANGES_EVENT, {detail: {count: next.length}}));
        }
    } catch {
        /* 事件派发失败不影响记录 */
    }
}

export function lanRecentActionLabel(action: LanRecentChangeAction): string {
    if (action === "added") return "新增";
    if (action === "deleted") return "删除";
    return "修改";
}

export function lanRecentTypeLabel(type: LanRecentChangeType): string {
    return type === "dir" ? "目录" : "文件";
}

export function fileNameOfRecentPath(path: string): string {
    const p = normalizePath(path);
    const idx = p.lastIndexOf("/");
    return idx >= 0 ? p.slice(idx + 1) : p;
}

export function parentPathOfRecentPath(path: string): string {
    const p = normalizePath(path);
    const idx = p.lastIndexOf("/");
    return idx > 0 ? p.slice(0, idx) : "";
}

/** 位置列：[任务名]/父目录（对应 Android RecentChange.folderPath） */
export function formatLanRecentFolderPath(change: Pick<LanRecentChange, "taskName" | "taskId" | "path">): string {
    const label = change.taskName || change.taskId || "任务";
    const parent = parentPathOfRecentPath(change.path);
    return parent ? `[${label}]/${parent}` : `[${label}]`;
}

/** 解析对端设备显示名：agent:xxx 链路优先设备名，其他按 URL 主机名。 */
export function resolveLanRecentPeerLabel(plugin: any, task: Pick<LanSyncTask, "remoteRootId" | "remoteUrl"> | null | undefined): string {
    const rootId = String(task?.remoteRootId || "");
    const url = String(task?.remoteUrl || "");
    let links: Array<{role?: string; id?: string; pairId?: string; name?: string; deviceName?: string; deviceId?: string; url?: string}>= [];
    try {
        links = parseLanLinks(plugin?.config?.lanLinks).links as any[];
    } catch {
        links = [];
    }
    if (rootId.startsWith("agent:")) {
        const id = rootId.slice("agent:".length).trim();
        const hit = links.find(l => l.role === "agent" && (
            (l.deviceId && String(l.deviceId) === id)
            || (l.id && String(l.id) === id)
            || (l.pairId && String(l.pairId) === id)
            || (l.name && String(l.name) === id)
        ));
        if (hit) {
            const name = String(hit.deviceName || "").trim() || String(hit.name || "").trim();
            if (name) return name;
        }
        return id || "对端";
    }
    if (url.startsWith("agent:")) {
        const id = url.slice("agent:".length).trim();
        const hit = links.find(l => l.role === "agent" && (
            (l.deviceId && String(l.deviceId) === id)
            || (l.id && String(l.id) === id)
            || (l.pairId && String(l.pairId) === id)
        ));
        const name = hit ? String(hit.deviceName || "").trim() || String(hit.name || "").trim() : "";
        return name || id || "对端";
    }
    if (url) {
        try {
            const host = new URL(url).hostname;
            if (host) return host;
        } catch {
            /* 非标准 URL 直接回退原文 */
        }
        return url;
    }
    return "对端";
}

/** 从单轮同步报告生成待记录的最近变更草稿（按动作发生顺序，同一来源+路径后者覆盖前者）。 */
export function buildLanRecentChangeDrafts(
    plugin: any,
    task: LanSyncTask,
    report: LanSyncReport | null | undefined,
    opts?: {localLabel?: string; peerLabel?: string},
): LanRecentChangeDraft[] {
    if (!task?.id || !report) return [];
    const localLabel = String(opts?.localLabel || "").trim() || "本机";
    const peerLabel = String(opts?.peerLabel || "").trim() || resolveLanRecentPeerLabel(plugin, task);
    const taskId = String(task.id);
    const taskName = String(task.name || task.id);
    const map = new Map<string, LanRecentChangeDraft>();
    const put = (source: LanRecentChangeSource, action: LanRecentChangeAction, pathRaw: unknown, type: LanRecentChangeType = "file"): void => {
        const path = normalizePath(pathRaw);
        if (!path) return;
        const modifiedBy = source === "local" ? localLabel : peerLabel;
        map.set(`${source}:${path}`, {taskId, taskName, path, action, type, source, modifiedBy});
    };
    const putRename = (source: LanRecentChangeSource, raw: unknown): void => {
        const pair = splitArrow(raw);
        if (!pair) return;
        put(source, "deleted", pair.oldPath);
        put(source, "added", pair.newPath);
    };
    // 冲突副本：report.conflictCopies 形如 "原路径 → 副本路径"，副本为本机新生成文件
    for (const raw of report.conflictCopies || []) {
        const pair = splitArrow(raw);
        if (pair) put("remote", "added", pair.newPath);
    }
    for (const raw of report.renamedLocal || []) putRename("local", raw);
    for (const raw of report.renamedRemote || []) putRename("remote", raw);
    for (const raw of report.deletedRemote || []) put("local", "deleted", raw);
    for (const raw of report.deletedLocal || []) put("remote", "deleted", raw);
    for (const raw of report.revertedLocal || []) put("remote", "modified", raw);
    for (const raw of report.pushed || []) put("local", "modified", raw);
    for (const raw of report.pulled || []) put("remote", "modified", raw);
    return Array.from(map.values());
}

/** 裁剪无用事件（对齐 Android `List<DiskEvent>.withoutUselessEvents`）：
 *  丢弃空数据；丢弃被后续同路径删除覆盖的新增/修改；丢弃位于后续被删除目录下的任意条目。 */
export function withoutUselessRecentChanges(list: LanRecentChange[]): LanRecentChange[] {
    const valid = (list || []).filter(e => !!e && !!normalizePath(e.path)).slice().sort((a, b) => a.id - b.id);
    const lastDeletedAt = new Map<string, number>();
    const lastDirDeletedAt = new Map<string, number>();
    const keepHighest = (map: Map<string, number>, key: string, id: number): void => {
        const cur = map.get(key);
        if (cur === undefined || id > cur) map.set(key, id);
    };
    for (const ev of valid) {
        if (ev.action !== "deleted") continue;
        const path = normalizePath(ev.path);
        keepHighest(lastDeletedAt, path, ev.id);
        if (ev.type === "dir") keepHighest(lastDirDeletedAt, path, ev.id);
    }
    if (!lastDeletedAt.size) return valid;
    const deletedAfter = (map: Map<string, number>, path: string, id: number): boolean => {
        const t = map.get(path);
        return t !== undefined && t > id;
    };
    return valid.filter(ev => {
        const path = normalizePath(ev.path);
        const supersededByDelete = ev.action !== "deleted" && deletedAfter(lastDeletedAt, path, ev.id);
        if (supersededByDelete) return false;
        let slash = path.lastIndexOf("/");
        while (slash > 0) {
            const ancestor = path.slice(0, slash);
            if (deletedAfter(lastDirDeletedAt, ancestor, ev.id)) return false;
            slash = path.lastIndexOf("/", slash - 1);
        }
        return true;
    });
}

/** 把一次非预览同步报告的变更写入最近变更存储；返回新增条目（旧的在前）。 */
export function recordLanRecentChangesFromReport(
    plugin: any,
    task: LanSyncTask,
    report: LanSyncReport,
    opts?: {now?: number; localLabel?: string; peerLabel?: string},
): LanRecentChange[] {
    const drafts = buildLanRecentChangeDrafts(plugin, task, report, opts);
    if (!drafts.length) return [];
    const existing = readStored();
    const now = Math.max(0, Math.floor(Number(opts?.now) || Date.now()));
    const maxExistingId = existing.reduce((mx, e) => Math.max(mx, e.id), 0);
    const fresh: LanRecentChange[] = drafts.map((d, index) => ({
        ...d,
        id: maxExistingId + index + 1,
        time: now,
    }));
    const chronological = existing.slice().sort((a, b) => a.id - b.id).concat(fresh);
    const filtered = withoutUselessRecentChanges(chronological).slice(-LAN_RECENT_CHANGES_LIMIT);
    writeStored(filtered.slice().reverse());
    return fresh;
}

/** 最近变更列表（最新在前）。 */
export function listLanRecentChanges(): LanRecentChange[] {
    return readStored().slice().sort((a, b) => b.id - a.id);
}

export function clearLanRecentChanges(): void {
    writeStored([]);
}

/** 任务筛选 + 文本搜索（文件名 / 路径 / 任务 / 来源 / 动作，忽略大小写）。 */
export function filterLanRecentChanges(
    entries: LanRecentChange[],
    opts?: {taskId?: string; query?: string},
): LanRecentChange[] {
    const taskId = String(opts?.taskId || "").trim();
    const needle = String(opts?.query || "").trim().toLowerCase();
    return (entries || []).filter(e => {
        if (taskId && e.taskId !== taskId) return false;
        if (!needle) return true;
        const hay = `${e.path} ${fileNameOfRecentPath(e.path)} ${e.taskName || ""} ${e.taskId} ${e.modifiedBy} ${lanRecentActionLabel(e.action)} ${lanRecentTypeLabel(e.type)}`.toLowerCase();
        return hay.includes(needle);
    });
}

/** 删除项无法打开；目录/文件可定位到本端路径（对应 Android RecentChange.canOpen）。 */
export function canOpenLanRecentChange(change: Pick<LanRecentChange, "action" | "type">): boolean {
    return change.action !== "deleted" && (change.type === "file" || change.type === "dir");
}

/** 时间显示：精确时间或相对时间（参考 Android PREF_SHOW_EXACT_TIMES）。 */
export function formatLanRecentTime(ts: number, exact: boolean, now = Date.now()): string {
    if (!ts) return "—";
    const d = new Date(ts);
    if (exact) return d.toLocaleString();
    const diff = Math.max(0, now - ts);
    if (diff < 60_000) return "刚刚";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    if (diff < 172_800_000) return `昨天 ${d.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"})}`;
    return d.toLocaleDateString();
}

/** 导出文本（供复制/诊断报告使用）。 */
export function formatLanRecentChangesReport(entries: LanRecentChange[]): string {
    if (!entries.length) return "暂无最近变更。";
    const lines = ["# 最近变更", ""];
    for (const e of entries) {
        lines.push(`- ${new Date(e.time).toLocaleString()} [${lanRecentActionLabel(e.action)}/${lanRecentTypeLabel(e.type)}] ${e.taskName || e.taskId} · ${e.path} · 来源:${e.modifiedBy}`);
    }
    return lines.join("\n");
}