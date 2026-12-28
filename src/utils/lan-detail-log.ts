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
let flushTimer: any = null;
let flushActive = false;
let flushPromise: Promise<void> = Promise.resolve();
let fileGeneration = 0;
/** 异步清盘期间暂停新的定时落盘，确保清空后的文件不会在新日志落盘前又被截断。 */
let clearDepth = 0;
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

export interface LanDetailLogIoOptions {
    fs?: any;
    pathMod?: any;
    workspaceDir?: string;
    /** 启动回填期间若已有新日志进入内存环，保留新日志并排在旧日志之后 */
    mergeLive?: boolean;
}

function clearDetailMemory(): void {
    ring.length = 0;
    droppedEntries = 0;
    seqCounter = 0;
    fileQueue.length = 0;
    bytesWritten = 0;
}

function cancelScheduledFlush(): void {
    if (!flushTimer) return;
    try {
        const g: any = globalThis;
        if (typeof g.clearTimeout === "function") g.clearTimeout(flushTimer);
    } catch { /* 忽略 */ }
    flushTimer = null;
}

export function clearDetailLog(): void {
    clearDetailMemory();
    const gen = ++fileGeneration;
    cancelScheduledFlush();
    // 内存环形缓冲清了,落盘的 JSONL 也要清;否则后台进程重启后
    // seedDetailLogFromFile 会把用户刚清掉的日志又贴回来。
    try {
        const req = getNativeRequire();
        const file = detailFilePath();
        if (req && file) req("fs").writeFileSync(file, "");
    } catch { /* 清盘失败只影响持久化 */ }
    // 0.6.700：若清空时还有正在追加的旧批次，等它结束后再异步截断一次，避免旧批次回写。
    clearDepth++;
    const pending = flushActive ? flushPromise : Promise.resolve();
    void pending.catch(() => undefined).then(async () => {
        if (gen === fileGeneration) await truncateDetailLogFileAsync();
    }).finally(() => {
        clearDepth = Math.max(0, clearDepth - 1);
        if (clearDepth === 0 && fileQueue.length) scheduleFlush();
    });
    notifyLater();
}

/** 0.6.700：异步清空详细日志（渲染进程/守护进程 HTTP 清空路由使用），等待在途落盘后异步截断文件。 */
export async function clearDetailLogAsync(opts?: LanDetailLogIoOptions): Promise<void> {
    clearDetailMemory();
    const gen = ++fileGeneration;
    cancelScheduledFlush();
    clearDepth++;
    try {
        const pending = flushActive ? flushPromise : null;
        if (pending) {
            try { await pending; } catch { /* 在途落盘失败不影响清空 */ }
        }
        if (gen === fileGeneration) await truncateDetailLogFileAsync(opts);
        if (gen === fileGeneration) {
            bytesWritten = 0;
            notifyLater();
        }
    } finally {
        clearDepth = Math.max(0, clearDepth - 1);
        if (clearDepth === 0 && fileQueue.length) scheduleFlush();
    }
}

/** 从落盘文件读取候选路径（按优先级：当前数据目录、旧版 lan-vault-sync、旧版根目录）。 */
function detailLogCandidates(workspaceDir: string, pathMod: any): string[] {
    const dir = String(workspaceDir || "").trim();
    if (!dir || !pathMod) return [];
    const dataDir = lanSyncDataFolderPath(undefined, undefined, dir);
    return [
        pathMod.join(dataDir, "lan-detail.log"),
        pathMod.join(dir, "external", "siyuan-virtual-tree", "lan-vault-sync", "lan-detail.log"),
        pathMod.join(dir, "external", "siyuan-virtual-tree", "lan-detail.log"),
    ];
}

function parseDetailLogText(text: string): LanDetailEntry[] {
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
    return parsed;
}

function applySeededDetailLogText(text: string, mergeLive: boolean): number {
    const parsed = parseDetailLogText(text);
    if (!text && !(mergeLive && ring.length)) return 0;
    const live = mergeLive ? ring.slice() : [];
    const source = mergeLive ? [...parsed, ...live] : parsed;
    const keep = source.slice(-MAX_ENTRIES);
    ring.length = 0;
    seqCounter = 0;
    for (const e of keep) ring.push({...e, seq: ++seqCounter});
    droppedEntries = Math.max(0, source.length - keep.length);
    notifyLater();
    return ring.length;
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
        const file = detailLogCandidates(dir, pathMod).find((p) => fsMod.existsSync(p));
        if (!file) return 0;
        const text = String(fsMod.readFileSync(file, "utf8") || "");
        if (!text) return 0;
        return applySeededDetailLogText(text, false);
    } catch {
        return 0;
    }
}

/**
 * 0.6.700：异步回填落盘详细日志（优先 fs.promises.access/readFile，延迟让出事件循环；缺少 promises 同步回退）。
 * 守护进程启动时调用并让日志查询等待该 Promise，避免大文件（最多 16MB）读取阻塞后台进程启动。
 */
export async function seedDetailLogFromFileAsync(workspaceDir: string, opts?: LanDetailLogIoOptions): Promise<number> {
    try {
        const dir = String(workspaceDir || "").trim();
        if (!dir) return 0;
        let fsMod = opts?.fs;
        let pathMod = opts?.pathMod;
        if (!fsMod || !pathMod) {
            const req = getNativeRequire();
            if (req) {
                try { if (!fsMod) fsMod = req("fs"); } catch { /* 保持原样 */ }
                try { if (!pathMod) pathMod = req("path"); } catch { /* 保持原样 */ }
            }
        }
        if (!fsMod || !pathMod) return 0;
        const candidates = detailLogCandidates(dir, pathMod);
        if (!candidates.length) return 0;
        const psp = fsMod.promises;
        if (!psp || typeof psp.access !== "function" || typeof psp.readFile !== "function") {
            if (opts?.fs || opts?.pathMod) {
                if (typeof fsMod.existsSync !== "function" || typeof fsMod.readFileSync !== "function") return 0;
                const file = candidates.find((p: string) => fsMod.existsSync(p));
                if (!file) return 0;
                const text = String(fsMod.readFileSync(file, "utf8") || "");
                if (!text) return opts?.mergeLive ? applySeededDetailLogText("", true) : 0;
                return applySeededDetailLogText(text, opts?.mergeLive === true);
            }
            return seedDetailLogFromFile(dir);
        }
        let file = "";
        for (const candidate of candidates) {
            try {
                await psp.access(candidate);
                file = candidate;
                break;
            } catch { /* 尝试下一个兼容路径 */ }
        }
        if (!file) return 0;
        const text = String(await psp.readFile(file, "utf8") || "");
        if (!text) return opts?.mergeLive ? applySeededDetailLogText("", true) : 0;
        return applySeededDetailLogText(text, opts?.mergeLive === true);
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

function detailFilePath(workspaceDir?: string, pathModOverride?: any): string {
    try {
        let pathMod = pathModOverride;
        if (!pathMod) {
            const req = getNativeRequire();
            pathMod = req?.("path");
        }
        const dir = String(workspaceDir || (globalThis as any)?.window?.siyuan?.config?.system?.workspaceDir || "").trim();
        if (!pathMod || !dir) return "";
        return pathMod.join(lanSyncDataFolderPath(undefined, undefined, dir), "lan-detail.log");
    } catch {
        return "";
    }
}

/** 0.6.700：异步截断详细日志文件（优先 fs.promises.writeFile/truncate，缺失 promises 同步回退，失败静默）。 */
async function truncateDetailLogFileAsync(opts?: LanDetailLogIoOptions): Promise<void> {
    try {
        let fsMod = opts?.fs;
        let pathMod = opts?.pathMod;
        if (!fsMod || !pathMod) {
            const req = getNativeRequire();
            if (req) {
                try { if (!fsMod) fsMod = req("fs"); } catch { /* 保持原样 */ }
                try { if (!pathMod) pathMod = req("path"); } catch { /* 保持原样 */ }
            }
        }
        if (!fsMod || !pathMod) return;
        const file = detailFilePath(opts?.workspaceDir, pathMod);
        if (!file) return;
        const psp = fsMod.promises;
        if (psp && typeof psp.writeFile === "function") {
            await psp.writeFile(file, "");
            return;
        }
        if (psp && typeof psp.truncate === "function") {
            await psp.truncate(file, 0);
            return;
        }
        if (typeof fsMod.writeFileSync === "function") fsMod.writeFileSync(file, "");
        else if (typeof fsMod.truncateSync === "function") fsMod.truncateSync(file, 0);
    } catch { /* 清盘失败只影响持久化 */ }
}

function scheduleFlush(): void {
    if (clearDepth > 0 || flushActive || flushTimer || !fileQueue.length) return;
    const g: any = globalThis;
    if (typeof g.setTimeout !== "function") return;
    flushTimer = g.setTimeout(() => {
        flushTimer = null;
        flushActive = true;
        const gen = fileGeneration;
        flushPromise = flushFile(gen).catch(() => undefined).finally(() => {
            flushActive = false;
            flushPromise = Promise.resolve();
            if (fileQueue.length) scheduleFlush();
        });
    }, FLUSH_INTERVAL_MS);
}

async function flushFile(gen = fileGeneration): Promise<void> {
    if (!fileQueue.length || gen !== fileGeneration) return;
    const file = detailFilePath();
    if (!file) {
        if (gen === fileGeneration) fileQueue.length = 0;
        return;
    }
    try {
        const req = getNativeRequire();
        if (!req) {
            if (gen === fileGeneration) fileQueue.length = 0;
            return;
        }
        const fsp = req("fs").promises;
        const pathMod = req("path");
        const dir = pathMod.dirname(file);
        await fsp.mkdir(dir, {recursive: true});
        if (gen !== fileGeneration) return;
        // 轮转:单文件到 16MB 就换成 .1(只留一份历史,免得占空间)
        try {
            const st = await fsp.stat(file);
            if (gen !== fileGeneration) return;
            bytesWritten = st.size;
            if (st.size > MAX_FILE_BYTES) {
                await fsp.rename(file, file + ".1").catch(() => undefined);
                bytesWritten = 0;
            }
        } catch {
            bytesWritten = 0;
        }
        while (fileQueue.length) {
            if (gen !== fileGeneration) return;
            const batch = fileQueue.splice(0, 300).join("\n") + "\n";
            await fsp.appendFile(file, batch);
            if (gen !== fileGeneration) return;
            bytesWritten += batch.length;
        }
    } catch {
        // 磁盘不可写就只留内存,别让日志把同步拖死
        if (gen === fileGeneration) fileQueue.length = 0;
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

/** 0.6.700 自检：详细日志启动回填与清空异步化（桌面 5 项，移动端 1 项 skipped）。 */
export async function lanDetailLogAsync0700ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, ok: !!pass, ...(pass ? {} : {detail})});
    };
    rec("detail_log_async_api_ready",
        typeof seedDetailLogFromFileAsync === "function"
        && typeof clearDetailLogAsync === "function"
        && typeof seedDetailLogFromFile === "function"
        && typeof clearDetailLog === "function",
        {
            asyncSeed: typeof seedDetailLogFromFileAsync,
            asyncClear: typeof clearDetailLogAsync,
            syncSeed: typeof seedDetailLogFromFile,
            syncClear: typeof clearDetailLog,
        });
    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，详细日志落盘异步用例跳过"};
    }
    const fs = req("fs");
    const pathMod = req("path");
    const os = req("os");
    const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
    const runTimed = async <T>(fn: () => Promise<T>): Promise<{value: T; ticks: number}> => {
        let ticks = 0;
        const timer = setInterval(() => { ticks++; }, 2);
        try {
            const value = await fn();
            return {value, ticks};
        } finally {
            clearInterval(timer);
        }
    };
    const savedRing = ring.slice();
    const savedSeq = seqCounter;
    const savedDropped = droppedEntries;
    const savedQueue = fileQueue.slice();
    const savedBytes = bytesWritten;
    let tmpDir = "";
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-detail0700-"));
        const dataDir = lanSyncDataFolderPath(undefined, undefined, tmpDir);
        fs.mkdirSync(dataDir, {recursive: true});
        const logFile = pathMod.join(dataDir, "lan-detail.log");
        const fileLines = [
            JSON.stringify({at: 1000, taskId: "seed-1", level: "info", event: "file.seed", message: "from-file-1"}),
            "not-json-line",
            JSON.stringify({at: 2000, taskId: "seed-2", level: "warn", event: "file.seed", rel: "dir/b.txt", message: "from-file-2", data: {n: 2}}),
        ].join("\n") + "\n";
        fs.writeFileSync(logFile, fileLines, "utf8");

        // 1) 异步回填：让出事件循环、只读一次文件、不调用同步 API，跳过坏行并连续编号
        clearDetailMemory();
        let syncCalls = 0;
        let accessCalls = 0;
        let readCalls = 0;
        let ticks = 0;
        const slowReadFs = {
            existsSync() { syncCalls++; throw new Error("sync existsSync should not be called"); },
            readFileSync() { syncCalls++; throw new Error("sync readFileSync should not be called"); },
            promises: {
                access: async (p: string) => {
                    await delay(25);
                    ticks++;
                    accessCalls++;
                    return fs.promises.access(p);
                },
                readFile: async (p: string, enc: string) => {
                    await delay(25);
                    ticks++;
                    readCalls++;
                    return fs.promises.readFile(p, enc);
                },
            },
        };
        const timedSeed = await runTimed(() => seedDetailLogFromFileAsync(tmpDir, {fs: slowReadFs as any, pathMod}));
        const seeded = detailEntries().entries;
        rec("seed_async_yields_and_merges",
            timedSeed.value === 2
            && timedSeed.ticks >= 1
            && ticks >= 2
            && syncCalls === 0
            && accessCalls === 1
            && readCalls === 1
            && seeded.length === 2
            && seeded[0].seq === 1 && seeded[1].seq === 2
            && seeded[0].message === "from-file-1"
            && seeded[1].message === "from-file-2"
            && seeded[1].level === "warn"
            && seeded[1].rel === "dir/b.txt",
            {result: timedSeed.value, ticks: timedSeed.ticks, timerTicks: ticks, syncCalls, accessCalls, readCalls, seeded});

        // 2) mergeLive：回填等待期间进入内存环的新日志保留并排在旧文件日志之后
        clearDetailMemory();
        seqCounter = 77;
        ring.push({seq: 77, at: 3000, taskId: "live-1", level: "info", event: "live.seed", message: "live-before"});
        let mergeSyncCalls = 0;
        const slowMergeFs = {
            existsSync() { mergeSyncCalls++; return true; },
            readFileSync() { mergeSyncCalls++; return fileLines; },
            promises: {
                access: async (p: string) => { await delay(25); return fs.promises.access(p); },
                readFile: async (p: string, enc: string) => { await delay(25); return fs.promises.readFile(p, enc); },
            },
        };
        const mergePromise = seedDetailLogFromFileAsync(tmpDir, {fs: slowMergeFs as any, pathMod, mergeLive: true});
        await delay(10);
        ring.push({seq: 78, at: 4000, taskId: "live-2", level: "info", event: "live.seed", message: "live-during"});
        const mergedCount = await mergePromise;
        const merged = detailEntries().entries;
        rec("seed_async_merge_live_entries",
            mergedCount === 4
            && mergeSyncCalls === 0
            && merged.length === 4
            && merged.map(e => e.seq).join(",") === "1,2,3,4"
            && merged[0].message === "from-file-1"
            && merged[1].message === "from-file-2"
            && merged[2].message === "live-before"
            && merged[3].message === "live-during",
            {mergedCount, mergeSyncCalls, merged});

        // 3) 缺少 fs.promises 时同步回退；缺失文件/异步读取抛错均安全返回 0
        clearDetailMemory();
        let fallbackExists = 0;
        let fallbackRead = 0;
        const syncOnlyReadFs = {
            existsSync(p: string) { fallbackExists++; return fs.existsSync(p); },
            readFileSync(p: string, enc: string) { fallbackRead++; return fs.readFileSync(p, enc); },
        };
        const fallbackCount = await seedDetailLogFromFileAsync(tmpDir, {fs: syncOnlyReadFs as any, pathMod});
        const fallbackEntries = detailEntries().entries;
        const fallbackExistsAfter = fallbackExists;
        const fallbackReadAfter = fallbackRead;
        const missingDir = pathMod.join(tmpDir, "no-such-workspace");
        fallbackExists = 0;
        fallbackRead = 0;
        const missingCount = await seedDetailLogFromFileAsync(missingDir, {fs: syncOnlyReadFs as any, pathMod});
        const missingExists = fallbackExists;
        let rejectSyncCalls = 0;
        const rejectFs = {
            existsSync() { rejectSyncCalls++; return true; },
            readFileSync() { rejectSyncCalls++; return ""; },
            promises: {
                access: async () => undefined,
                readFile: async () => { throw new Error("io failure"); },
            },
        };
        const rejectCount = await seedDetailLogFromFileAsync(tmpDir, {fs: rejectFs as any, pathMod});
        rec("seed_async_sync_fallback_and_missing",
            fallbackCount === 2
            && fallbackExistsAfter >= 1
            && fallbackReadAfter === 1
            && fallbackEntries.length === 2
            && fallbackEntries[1].message === "from-file-2"
            && missingCount === 0
            && missingExists >= 1
            && rejectCount === 0
            && rejectSyncCalls === 0,
            {fallbackCount, fallbackExists: fallbackExistsAfter, fallbackRead: fallbackReadAfter, missingCount, missingExists, rejectCount, rejectSyncCalls});

        // 4) 异步清空：等待在途 append 结束后再异步截断，旧批次不会把清空后的文件写回
        fs.writeFileSync(logFile, "OLD-LINE\nSTALE-INFLIGHT\n", "utf8");
        // 先把文件写成仅 OLD-LINE，模拟在途 flush 稍后追加 STALE-INFLIGHT
        fs.writeFileSync(logFile, "OLD-LINE\n", "utf8");
        ring.push({seq: 1, at: 5000, taskId: "clear-1", level: "info", event: "live.clear", message: "to-be-cleared"});
        seqCounter = 1;
        droppedEntries = 3;
        fileQueue.push("queued-stale");
        bytesWritten = 123;
        flushActive = true;
        let simulateFlush = true;
        flushPromise = (async () => {
            await delay(30);
            if (simulateFlush) await fs.promises.appendFile(logFile, "STALE-INFLIGHT\n", "utf8");
            flushActive = false;
            flushPromise = Promise.resolve();
        })();
        let clearWrites = 0;
        let clearTicks = 0;
        let syncClearCalls = 0;
        let staleSeenBeforeTruncate = false;
        const slowClearFs = {
            existsSync() { syncClearCalls++; throw new Error("no sync exists"); },
            writeFileSync() { syncClearCalls++; throw new Error("no sync write"); },
            promises: {
                writeFile: async (p: string, data: any) => {
                    await delay(20);
                    clearTicks++;
                    clearWrites++;
                    staleSeenBeforeTruncate = fs.readFileSync(p, "utf8").includes("STALE-INFLIGHT");
                    return fs.promises.writeFile(p, data);
                },
            },
        };
        const timedClear = await runTimed(() => clearDetailLogAsync({workspaceDir: tmpDir, fs: slowClearFs as any, pathMod}));
        const diskAfterClear = fs.readFileSync(logFile, "utf8");
        rec("clear_async_waits_flush_and_truncates",
            timedClear.ticks >= 1
            && clearTicks >= 1
            && clearWrites === 1
            && syncClearCalls === 0
            && staleSeenBeforeTruncate
            && diskAfterClear === ""
            && ring.length === 0
            && seqCounter === 0
            && droppedEntries === 0
            && fileQueue.length === 0
            && bytesWritten === 0,
            {timerTicks: timedClear.ticks, clearTicks, clearWrites, syncClearCalls, staleSeenBeforeTruncate, diskAfterClear, ring: ring.length, queue: fileQueue.length});

        // 5) 清空缺少 promises 时同步回退；异步写盘失败静默不抛错
        fs.writeFileSync(logFile, "OLD-2\n", "utf8");
        let fallbackWrites = 0;
        const syncOnlyWriteFs = {
            writeFileSync(p: string, d: any) { fallbackWrites++; fs.writeFileSync(p, d); },
        };
        await clearDetailLogAsync({workspaceDir: tmpDir, fs: syncOnlyWriteFs as any, pathMod});
        const diskAfterFallback = fs.readFileSync(logFile, "utf8");
        let clearError: any = null;
        const badClearFs = {
            promises: {
                writeFile: async () => { throw new Error("disk full"); },
            },
            writeFileSync() { throw new Error("sync disk full"); },
        };
        try {
            await clearDetailLogAsync({workspaceDir: tmpDir, fs: badClearFs as any, pathMod});
        } catch (e) {
            clearError = e;
        }
        rec("clear_async_sync_fallback_and_errors",
            fallbackWrites === 1
            && diskAfterFallback === ""
            && clearError === null,
            {fallbackWrites, diskAfterFallback, clearError: clearError ? String(clearError) : null});
    } catch (e) {
        rec("detail_log_async_unexpected_error", false, {error: String(e), stack: (e as any)?.stack});
    } finally {
        flushActive = false;
        flushPromise = Promise.resolve();
        clearDepth = 0;
        cancelScheduledFlush();
        ring.length = 0;
        for (const e of savedRing) ring.push(e);
        seqCounter = savedSeq;
        droppedEntries = savedDropped;
        fileQueue.length = 0;
        for (const l of savedQueue) fileQueue.push(l);
        bytesWritten = savedBytes;
        try { if (tmpDir) fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 清理临时目录失败不影响结果 */ }
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: "desktop", checks};
}