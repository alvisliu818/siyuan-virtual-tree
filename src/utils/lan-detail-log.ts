// 局域网同步的「详细日志」:逐文件、逐块的流水账。
//
// 设计取舍:
//  - 同步引擎有时跑在 daemon(独立进程)里,页面拿不到它的内存,所以日志要有
//    一份可被 HTTP 取走的环形缓冲;页面通过 /lan-sync/log?since=N 增量拉。
//    引擎退回到进程内运行时,页面直接读这个模块。
//  - 桌面端同时落盘 `<外部存储根>/<局域网同步数据目录>/lan-detail.log`（默认
//    工作空间/external/siyuan-virtual-tree/lan-sync/lan-detail.log，JSONL，16MB 轮转），
//    出问题可以直接把文件发出来;移动端没有 append 能力,只保留内存。
//  - 每条都带任务 id、事件名、相对路径与结构化字段,页签里能按级别/任务/关键词过滤。
import {getNativeRequire} from "./native-require";
import {lanSyncDataFolderPath} from "./external-storage";

export type LanDetailLevel = "info" | "warn" | "error" | "block" | "net";

export interface LanDetailEntry {
    seq: number;
    at: number;
    taskId: string;
    level: LanDetailLevel;
    event: string;
    rel?: string;
    message: string;
    data?: Record<string, unknown>;
}

const MAX_ENTRIES = 40000;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
// 落盘节流:每 400ms 一批,避免逐块日志把磁盘打满
const FLUSH_INTERVAL_MS = 400;

const ring: LanDetailEntry[] = [];
let seqCounter = 0;
let droppedEntries = 0;
const listeners = new Set<() => void>();
let notifyTimer: any = null;

const fileQueue: string[] = [];
let flushing = false;
let bytesWritten = 0;

function notifyLater(): void {
    if (notifyTimer) return;
    const g: any = globalThis;
    if (typeof g.setTimeout !== "function") return;
    notifyTimer = g.setTimeout(() => {
        notifyTimer = null;
        for (const fn of Array.from(listeners)) {
            try {
                fn();
            } catch { /* 单个订阅者异常不影响别人 */ }
        }
    }, 500);
}

/** 引擎侧调用:记一条详细日志。任何异常都不能影响同步主流程。 */
export function detailLog(
    taskId: string,
    level: LanDetailLevel,
    event: string,
    message: string,
    extra?: {rel?: string; data?: Record<string, unknown>},
): void {
    try {
        const entry: LanDetailEntry = {
            seq: ++seqCounter,
            at: Date.now(),
            taskId: String(taskId || ""),
            level,
            event,
            ...(extra?.rel ? {rel: extra.rel} : {}),
            message: String(message ?? ""),
            ...(extra?.data ? {data: extra.data} : {}),
        };
        ring.push(entry);
        if (ring.length > MAX_ENTRIES) {
            const cut = ring.length - MAX_ENTRIES;
            ring.splice(0, cut);
            droppedEntries += cut;
        }
        fileQueue.push(JSON.stringify(entry));
        if (fileQueue.length > 8000) fileQueue.splice(0, fileQueue.length - 8000);
        scheduleFlush();
        notifyLater();
    } catch { /* 日志失败不影响同步 */ }
}

export interface DetailQuery {
    taskId?: string;
    since?: number;
    limit?: number;
    levels?: LanDetailLevel[];
}

export function detailEntries(q: DetailQuery = {}): {entries: LanDetailEntry[]; lastSeq: number; total: number; dropped: number} {
    const since = Number(q.since) || 0;
    const limit = Math.max(1, Math.min(Number(q.limit) || 5000, 20000));
    const out: LanDetailEntry[] = [];
    for (let i = ring.length - 1; i >= 0; i--) {
        const e = ring[i];
        if (since && e.seq <= since) break;
        if (q.taskId && e.taskId !== q.taskId) continue;
        if (q.levels?.length && !q.levels.includes(e.level)) continue;
        out.push(e);
        if (out.length >= limit) break;
    }
    out.reverse();
    return {entries: out, lastSeq: seqCounter, total: ring.length, dropped: droppedEntries};
}

export function clearDetailLog(): void {
    ring.length = 0;
    droppedEntries = 0;
    seqCounter = 0;
    fileQueue.length = 0;
    bytesWritten = 0;
    // 内存环形缓冲清了,落盘的 JSONL 也要清;否则后台进程重启后
    // seedDetailLogFromFile 会把用户刚清掉的日志又贴回来。
    try {
        const req = getNativeRequire();
        const file = detailFilePath();
        if (req && file) req("fs").writeFileSync(file, "");
    } catch { /* 清盘失败只影响持久化 */ }
    notifyLater();
}

/**
 * 后台进程启动时用落盘的 lan-detail.log 回填环形缓冲。
 * 以前日志只在内存里,重启后台进程后「同步详细日志」就空白了,看起来像功能丢了。
 * 这里只取最后 MAX_ENTRIES 条,并把 seq 重新编号成连续值(旧文件里可能跨进程重置过 seq)。
 */
export function seedDetailLogFromFile(workspaceDir: string): number {
    try {
        const req = getNativeRequire();
        if (!req) return 0;
        const pathMod = req("path");
        const fsMod = req("fs");
        const dir = String(workspaceDir || "").trim();
        if (!dir) return 0;
        const candidates = [
            pathMod.join(lanSyncDataFolderPath(undefined, undefined, dir), "lan-detail.log"),
            pathMod.join(dir, "external", "siyuan-virtual-tree", "lan-vault-sync", "lan-detail.log"),
            pathMod.join(dir, "external", "siyuan-virtual-tree", "lan-detail.log"),
        ];
        const file = candidates.find((p) => fsMod.existsSync(p));
        if (!file) return 0;
        const text = String(fsMod.readFileSync(file, "utf8") || "");
        if (!text) return 0;
        const parsed: LanDetailEntry[] = [];
        for (const line of text.split(/\r?\n/)) {
            const s = line.trim();
            if (!s) continue;
            try {
                const e = JSON.parse(s);
                if (!e || typeof e.at !== "number" || !e.event || !e.taskId) continue;
                parsed.push({
                    seq: 0,
                    at: e.at,
                    taskId: String(e.taskId),
                    level: (["info", "warn", "error", "block", "net"].includes(e.level) ? e.level : "info") as LanDetailLevel,
                    event: String(e.event),
                    ...(e.rel ? {rel: String(e.rel)} : {}),
                    message: String(e.message || ""),
                    ...(e.data && typeof e.data === "object" ? {data: e.data} : {}),
                });
            } catch { /* 跳过坏行 */ }
        }
        const keep = parsed.slice(-MAX_ENTRIES);
        ring.length = 0;
        seqCounter = 0;
        for (const e of keep) ring.push({...e, seq: ++seqCounter});
        droppedEntries = Math.max(0, parsed.length - keep.length);
        notifyLater();
        return ring.length;
    } catch {
        return 0;
    }
}

export function subscribeDetailLog(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

/** 导出成纯文本(按时间正序),给「复制/保存」用 */
export function detailAsText(entries: LanDetailEntry[]): string {
    return entries.map(e => {
        const t = new Date(e.at).toISOString();
        const rel = e.rel ? ` ${e.rel}` : "";
        const data = e.data ? ` ${JSON.stringify(e.data)}` : "";
        return `${t} [${e.level}] ${e.taskId} ${e.event}${rel} ${e.message}${data}`;
    }).join("\n");
}

function detailFilePath(workspaceDir?: string): string {
    try {
        const req = getNativeRequire();
        const pathMod = req?.("path");
        const dir = String(workspaceDir || (globalThis as any)?.window?.siyuan?.config?.system?.workspaceDir || "").trim();
        if (!req || !pathMod || !dir) return "";
        return pathMod.join(lanSyncDataFolderPath(undefined, undefined, dir), "lan-detail.log");
    } catch {
        return "";
    }
}

function scheduleFlush(): void {
    if (flushing || !fileQueue.length) return;
    const g: any = globalThis;
    if (typeof g.setTimeout !== "function") return;
    flushing = true;
    g.setTimeout(() => {
        void flushFile().finally(() => {
            flushing = false;
            if (fileQueue.length) scheduleFlush();
        });
    }, FLUSH_INTERVAL_MS);
}

async function flushFile(): Promise<void> {
    const file = detailFilePath();
    if (!file) {
        fileQueue.length = 0;
        return;
    }
    try {
        const req = getNativeRequire();
        if (!req) {
            fileQueue.length = 0;
            return;
        }
        const fsp = req("fs").promises;
        const pathMod = req("path");
        const dir = pathMod.dirname(file);
        await fsp.mkdir(dir, {recursive: true});
        // 轮转:单文件到 16MB 就换成 .1(只留一份历史,免得占空间)
        try {
            const st = await fsp.stat(file);
            bytesWritten = st.size;
            if (st.size > MAX_FILE_BYTES) {
                await fsp.rename(file, file + ".1").catch(() => undefined);
                bytesWritten = 0;
            }
        } catch {
            bytesWritten = 0;
        }
        while (fileQueue.length) {
            const batch = fileQueue.splice(0, 300).join("\n") + "\n";
            await fsp.appendFile(file, batch);
            bytesWritten += batch.length;
        }
    } catch {
        // 磁盘不可写就只留内存,别让日志把同步拖死
        fileQueue.length = 0;
    }
}

/** 把当前内存里的日志整份写成文件(页签里的「导出」用);桌面端直接返回路径 */
export async function exportDetailLog(): Promise<string> {
    const text = detailAsText(ring);
    const file = detailFilePath();
    if (!file) return "";
    try {
        const req = getNativeRequire();
        if (!req) return "";
        const fsp = req("fs").promises;
        const pathMod = req("path");
        const target = file.replace(/lan-detail\.log$/, "lan-detail-export.log");
        await fsp.mkdir(pathMod.dirname(target), {recursive: true});
        await fsp.writeFile(target, text, "utf8");
        return target;
    } catch {
        return "";
    }
}