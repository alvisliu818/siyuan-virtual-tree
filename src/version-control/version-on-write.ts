// 写盘自动版本(参考 save-control autoVersion):文本文件每次成功落盘后记一条
// 「写盘」版本;若该文件此前没有任何历史,再把写盘前的磁盘基线补记为「写盘前」。
//
// 与旧的「保存前」逻辑差异:
//   - 写盘失败不产生任何版本(writeFile 只在成功返回后通知本模块);
//   - 同内容去重由 addVersion 统一处理,连续保存不会堆重复条目;
//   - 「写盘」「写盘前」各自受 maxOnWriteVersions(1-50,默认 10)限制;
//   - 单文件超过 2MB 跳过,自身产物/配置文件跳过;
//   - 同一文件串行排队,失败静默,不阻塞写盘。
import {
    hasAnyVersions,
    isVersionOnWriteEnabled,
    isVersionPathAllowed,
    recordVersion,
} from "./file-versions";

export const ON_WRITE_SNAPSHOT_NAME = "写盘";
export const ON_WRITE_PREVIOUS_NAME = "写盘前";
export const MAX_ON_WRITE_VERSION_BYTES = 2 * 1024 * 1024;
const MAX_BASELINES = 200;
const SUPPRESS_WINDOW_MS = 15_000;

// path -> 本次写盘之前的磁盘/模型内容;Map 插入顺序即 FIFO 淘汰顺序
const baselines = new Map<string, string>();
// path -> 串行链
const queues = new Map<string, Promise<void>>();
// path -> 回滚写盘抑制截止时间
const suppressed = new Map<string, number>();

export function isVersionOwnArtifact(path: string): boolean {
    const p = String(path || "").replace(/\\/g, "/");
    if (!p) return true;
    const lower = p.toLowerCase();
    if (lower.startsWith("/external/") || lower.startsWith("/temp/")) return true;
    if (/(^|\/)(\.siyuan|\.obsidian)(\/|$)/.test(lower)) return true;
    if (/\/data\/storage\/petal\/siyuan-virtual-tree(\/|$)/.test(lower)) return true;
    return false;
}

function byteLength(text: string): number {
    try {
        return new TextEncoder().encode(text).length;
    } catch {
        return text.length * 3;
    }
}

/** 写盘版本候选:开关开启、扩展名允许、不是插件自身产物、内容不超过 2MB。 */
export function isVersionOnWriteTrackable(path: string, content: string): boolean {
    if (!isVersionOnWriteEnabled()) return false;
    if (!path || !isVersionPathAllowed(path) || isVersionOwnArtifact(path)) return false;
    if (String(content ?? "").length > MAX_ON_WRITE_VERSION_BYTES) return false;
    return byteLength(String(content ?? "")) <= MAX_ON_WRITE_VERSION_BYTES;
}

function trimBaselines(): void {
    while (baselines.size > MAX_BASELINES) {
        const oldest = baselines.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        baselines.delete(oldest);
    }
}

/**
 * 记录/推进写盘前基线。只在没有基线时取,避免来回切页签把原始基线冲掉;
 * 写盘成功后再用 advanceWriteBaseline 推进。
 */
export function captureWriteBaseline(path: string, content: string): void {
    if (!isVersionOnWriteEnabled() || !path || isVersionOwnArtifact(path)) return;
    if (baselines.has(path)) return;
    baselines.set(path, String(content ?? ""));
    trimBaselines();
}

/** 写盘成功后把基线推进到最新内容(供下一次写盘前比较/补记)。 */
export function advanceWriteBaseline(path: string, content: string): void {
    if (!path || isVersionOwnArtifact(path)) return;
    baselines.set(path, String(content ?? ""));
    trimBaselines();
}

export function getWriteBaselineForTest(path: string): string | null {
    const value = baselines.get(path);
    return value === undefined ? null : value;
}

/** 回滚/丢弃类写盘前调用:15 秒内该路径的写盘不记版本。 */
export function suppressNextVersionOnWrite(path: string): void {
    if (!path) return;
    suppressed.set(path, Date.now() + SUPPRESS_WINDOW_MS);
}

function isSuppressed(path: string): boolean {
    const until = suppressed.get(path);
    if (until === undefined) return false;
    if (Date.now() <= until) return true;
    suppressed.delete(path);
    return false;
}

async function saveWrittenVersion(path: string, content: string): Promise<void> {
    if (!isVersionOnWriteEnabled()) return;
    if (!isVersionOnWriteTrackable(path, content)) return;
    const prev = baselines.get(path);
    const current = String(content ?? "");
    // ① 先补「写盘前」:仅当该文件尚无任何历史且基线确实不同,捕获版本史开始前的原始内容。
    //    recordVersion 仍受 keepCount/扩展名白名单约束;失败静默。
    if (prev !== undefined && prev !== current && !hasAnyVersions(path)) {
        try {
            recordVersion(path, prev, {kind: "write-pre", label: ON_WRITE_PREVIOUS_NAME});
        } catch {
            // 版本记录失败不影响写盘结果
        }
    }
    // ② 推进基线并记录本次写盘后的内容(与最新版本同内容自动跳过)。
    advanceWriteBaseline(path, current);
    try {
        recordVersion(path, current, {kind: "write", label: ON_WRITE_SNAPSHOT_NAME});
    } catch {
        // 版本记录失败不影响写盘结果
    }
}

/** 写盘成功后调用:按文件串行排队记录「写盘前/写盘」版本,不阻塞调用方。 */
export function queueVersionOnWrite(path: string, content: string): void {
    if (!isVersionOnWriteEnabled()) return;
    if (!path || isVersionOwnArtifact(path)) return;
    if (isSuppressed(path)) return;
    if (!isVersionOnWriteTrackable(path, content)) return;
    const key = path;
    const prev = queues.get(key) || Promise.resolve();
    const cur = prev
        .then(() => saveWrittenVersion(path, String(content ?? "")))
        .catch(() => undefined);
    queues.set(key, cur);
    void cur.then(() => {
        if (queues.get(key) === cur) queues.delete(key);
    });
}

/** 等待全部写盘版本队列落定(测试/脚本用)。 */
export async function flushVersionOnWriteQueue(): Promise<void> {
    while (queues.size > 0) {
        const pending = [...queues.values()];
        await Promise.all(pending).catch(() => undefined);
    }
}

/** 清空基线/队列/抑制状态(测试用;不删除已记录版本)。 */
export function resetVersionOnWriteStateForTest(): void {
    baselines.clear();
    suppressed.clear();
    queues.clear();
}