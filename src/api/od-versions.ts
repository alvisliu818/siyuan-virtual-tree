// 本机同步版本库(OneDrive 云同步专用)。
//
// 记录四类内容,保留天数/总容量/单条上限由设置页配置(默认 30 天 / 64MB / 8MB):
//   base            上次成功同步后的内容(自动非重叠合并的公共基线)
//   previousBase    再上一次成功同步的内容(恢复「上次同步前」版本)
//   discardedLocal  冲突保留云端时被舍弃的本机版本
//   localDeleted    云端已删、用户确认删除本机前的本机内容
//
// 只存元数据索引与内容(base64)在一个 JSON 里,按总量裁剪;写入防抖,
// 避免同步 100 个文件时反复 saveData。恢复时由 UI 调用
// restoreOdVersionCopy,总是写同目录副本,不覆盖当前文件。
import type {Plugin} from "siyuan";
import {pickSyncFs, base64ToBytes, bytesToBase64} from "./lan-sync";
import {basename, dirname, extname, joinPath} from "../utils/path";
import {loadLocalStateTextMigrated, saveLocalStateText} from "../utils/local-state";

export const OD_VERSIONS_STORE = "od-versions.json";
export const OD_VERSIONS_DEFAULT_KEEP_DAYS = 30;
export const OD_VERSIONS_DEFAULT_MAX_MB = 64;
export const OD_VERSIONS_DEFAULT_ENTRY_MB = 8;
export const OD_VERSIONS_RETENTION_MS = OD_VERSIONS_DEFAULT_KEEP_DAYS * 24 * 60 * 60 * 1000;
const STORE_VERSION = 2;
const MAX_ENTRIES = 3000;
// 单文件 JSON 存储。base64 比原始字节大约 1/3,64MB 原始内容会写成 ~85MB JSON;
// 这曾在 260817 全量同步时每 900ms 重写一次,直接把渲染进程拖到白屏。
// 这里按「编码后体积」硬顶 16MB,配置里的更大值只对更早的版本有效。
const MAX_ENCODED_STORE_BYTES = 16 * 1024 * 1024;

function encodedBytes(store: OdVersionStore): number {
    return store.entries.reduce((n, e) => n + e.dataBase64.length, 0);
}

function historyLimits(plugin?: Plugin): {retentionMs: number; maxEntryBytes: number; maxTotalBytes: number} {
    const cfg: any = (plugin as any)?.config || {};
    const keepDaysRaw = Number(cfg.syncHistoryKeepDays);
    const keepDays = Number.isFinite(keepDaysRaw) && keepDaysRaw >= 0 ? keepDaysRaw : OD_VERSIONS_DEFAULT_KEEP_DAYS;
    const maxMbRaw = Number(cfg.syncHistoryMaxMB);
    const maxMb = Number.isFinite(maxMbRaw) && maxMbRaw > 0 ? maxMbRaw : OD_VERSIONS_DEFAULT_MAX_MB;
    const entryMbRaw = Number(cfg.syncHistoryMaxEntryMB);
    const entryMb = Number.isFinite(entryMbRaw) && entryMbRaw > 0 ? entryMbRaw : OD_VERSIONS_DEFAULT_ENTRY_MB;
    return {
        retentionMs: keepDays > 0 ? keepDays * 24 * 60 * 60 * 1000 : Number.MAX_SAFE_INTEGER,
        maxEntryBytes: Math.max(1, Math.round(entryMb * 1024 * 1024)),
        maxTotalBytes: Math.min(Math.round(maxMb * 1024 * 1024), MAX_ENCODED_STORE_BYTES),
    };
}

export type OdVersionKind = "base" | "previousBase" | "discardedLocal" | "localDeleted";

export interface OdVersionEntry {
    id: string;
    taskId: string;
    taskName: string;
    rel: string;
    kind: OdVersionKind;
    ts: number;
    size: number;
    /** 冲突副本路径 / 备注 */
    note?: string;
}

interface StoredVersion extends OdVersionEntry {
    dataBase64: string;
}

interface OdVersionStore {
    version: number;
    entries: StoredVersion[];
}

let cache: OdVersionStore | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let savePlugin: Plugin | null = null;
let saveChain: Promise<void> = Promise.resolve();
let saveDirty = false;

function emptyStore(): OdVersionStore {
    return {version: STORE_VERSION, entries: []};
}

function normalize(raw: any): StoredVersion | null {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id || "");
    const taskId = String(raw.taskId || "");
    const rel = String(raw.rel || "");
    const kind = raw.kind === "discardedLocal" || raw.kind === "localDeleted" || raw.kind === "previousBase"
        ? raw.kind
        : "base";
    const ts = Number(raw.ts);
    const dataBase64 = String(raw.dataBase64 || "");
    if (!id || !taskId || !rel || !Number.isFinite(ts) || !dataBase64) return null;
    return {
        id, taskId, taskName: String(raw.taskName || taskId), rel, kind,
        ts, size: Number(raw.size) || base64ToBytes(dataBase64).length,
        ...(raw.note ? {note: String(raw.note)} : {}),
        dataBase64,
    };
}

async function load(plugin: Plugin): Promise<OdVersionStore> {
    if (cache) return cache;
    try {
        const raw = await loadLocalStateTextMigrated(plugin, OD_VERSIONS_STORE);
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!parsed || Number(parsed.version) !== STORE_VERSION || !Array.isArray(parsed.entries)) {
            cache = emptyStore();
            return cache;
        }
        cache = {version: STORE_VERSION, entries: []};
        for (const it of parsed.entries) {
            const e = normalize(it);
            if (e) cache.entries.push(e);
        }
        trim(cache, Date.now(), historyLimits(plugin));
        return cache;
    } catch {
        cache = emptyStore();
        return cache;
    }
}

function trim(store: OdVersionStore, now = Date.now(), limits = historyLimits()): void {
    const cutoff = limits.retentionMs >= Number.MAX_SAFE_INTEGER ? 0 : now - limits.retentionMs;
    store.entries = store.entries.filter(e => e.ts >= cutoff);
    store.entries.sort((a, b) => a.ts - b.ts);
    // 用 base64 长度而不是原始 size:JSON 落盘体积由编码后的字符串决定。
    let total = encodedBytes(store);
    while (store.entries.length > MAX_ENTRIES || total > limits.maxTotalBytes) {
        const dropped = store.entries.shift();
        if (!dropped) break;
        total -= dropped.dataBase64.length;
    }
}

function scheduleSave(plugin: Plugin): void {
    savePlugin = plugin;
    saveDirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void flushOdVersions();
    }, 5000);
}

export async function flushOdVersions(): Promise<void> {
    if (!savePlugin || !cache || !saveDirty) return;
    saveDirty = false;
    const plugin = savePlugin;
    const store = cache;
    // 先同步序列化再排队写盘:期间不会再有 await 插入,快照就是当前内容。
    const text = JSON.stringify(store);
    saveChain = saveChain.then(async () => {
        try {
            await saveLocalStateText(OD_VERSIONS_STORE, text);
        } catch (e) {
            console.warn("[siyuan-file-editor] 保存本机同步版本失败:", e);
        }
    });
    await saveChain;
    // 写盘期间又记了新版本:再排一次,但不阻塞当前同步。
    if (saveDirty) scheduleSave(plugin);
}

/**
 * 写一条版本记录。同 taskId+rel+kind 只保留最新一条,避免每轮同步膨胀;
 * 超过单条 8MB 或总量上限时自动丢弃旧记录。
 */
export async function recordOdVersion(
    plugin: Plugin,
    task: {id: string; name?: string},
    rel: string,
    dataBase64: string,
    kind: OdVersionKind,
    note?: string,
): Promise<void> {
    if (!dataBase64 || !rel) return;
    const limits = historyLimits(plugin);
    const size = base64ToBytes(dataBase64).length;
    if (size > limits.maxEntryBytes) return;
    const store = await load(plugin);
    const key = `${task.id}\u0000${rel}\u0000${kind}`;
    let idx = -1;
    for (let i = store.entries.length - 1; i >= 0; i--) {
        const e = store.entries[i];
        if (`${e.taskId}\u0000${e.rel}\u0000${e.kind}` === key) {
            idx = i;
            break;
        }
    }
    const entry: StoredVersion = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        taskId: task.id,
        taskName: task.name || task.id,
        rel, kind, ts: Date.now(), size,
        ...(note ? {note} : {}),
        dataBase64,
    };
    if (kind === "base") {
        // base 记录的是「刚同步完」的内容;把上一条 base 挪到 previousBase,
        // 这样回收站里始终能找回「上次同步前」的版本,而自动合并仍用最新 base。
        const current = idx >= 0 ? store.entries[idx] : undefined;
        if (current && current.dataBase64 !== dataBase64) {
            const prevKey = `${task.id}\u0000${rel}\u0000previousBase`;
            let prevIdx = -1;
            for (let i = store.entries.length - 1; i >= 0; i--) {
                const e = store.entries[i];
                if (`${e.taskId}\u0000${e.rel}\u0000${e.kind}` === prevKey) {
                    prevIdx = i;
                    break;
                }
            }
            const prev: StoredVersion = {
                ...current,
                id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
                kind: "previousBase",
                ts: current.ts,
                note: "上一次成功同步的内容",
            };
            if (prevIdx >= 0) store.entries[prevIdx] = prev; else store.entries.push(prev);
        }
    }
    if (idx >= 0) store.entries[idx] = entry; else store.entries.push(entry);
    trim(store, Date.now(), limits);
    scheduleSave(plugin);
}

/** 最近一次成功同步的文本内容;超过 2MB、二进制或找不到返回 undefined。 */
export async function getOdBaseText(plugin: Plugin, taskId: string, rel: string): Promise<string | undefined> {
    const store = await load(plugin);
    const entry = [...store.entries].reverse().find(e => e.taskId === taskId && e.rel === rel && e.kind === "base");
    if (!entry || entry.size > 2 * 1024 * 1024) return undefined;
    try {
        const text = new TextDecoder("utf-8", {fatal: true}).decode(base64ToBytes(entry.dataBase64));
        // 含 NUL 的按二进制处理,避免把 docx 之类当文本合并
        if (text.includes("\u0000")) return undefined;
        return text;
    } catch {
        return undefined;
    }
}

export async function listOdVersions(plugin: Plugin, taskId?: string): Promise<OdVersionEntry[]> {
    const store = await load(plugin);
    trim(store, Date.now(), historyLimits(plugin));
    return store.entries
        .filter(e => !taskId || e.taskId === taskId)
        .map(({dataBase64, ...meta}) => meta)
        .sort((a, b) => b.ts - a.ts);
}

export async function getOdVersionBytes(plugin: Plugin, id: string): Promise<Uint8Array | null> {
    const store = await load(plugin);
    const entry = store.entries.find(e => e.id === id);
    return entry ? base64ToBytes(entry.dataBase64) : null;
}

export async function removeOdVersion(plugin: Plugin, id: string): Promise<void> {
    const store = await load(plugin);
    store.entries = store.entries.filter(e => e.id !== id);
    scheduleSave(plugin);
}

export async function clearOdVersions(plugin: Plugin): Promise<void> {
    // 先取消防抖并等旧写盘结束,避免旧的快照在清空之后又把记录写回来。
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    saveDirty = false;
    await saveChain;
    cache = emptyStore();
    savePlugin = plugin;
    await saveLocalStateText(OD_VERSIONS_STORE, JSON.stringify(cache));
}

function copyStamp(ts: number): string {
    const d = new Date(Number.isFinite(ts) && ts > 0 ? ts : Date.now());
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`;
}

function copyName(rel: string, ts: number, index: number): string {
    const dir = dirname(rel);
    const name = basename(rel);
    const ext = extname(name);
    const stem = ext ? name.slice(0, name.length - ext.length) : name;
    const suffix = index > 0 ? ` ${index + 1}` : "";
    return joinPath(dir, `${stem}（恢复 ${copyStamp(ts)}${suffix}）${ext}`);
}

/** 恢复到任务本端目录的同目录副本,不覆盖当前文件。返回写入的相对路径。 */
export async function restoreOdVersionCopy(
    plugin: Plugin,
    task: {id: string; name?: string; localRoot?: string; localRootDesktop?: string; localRootMobile?: string},
    entry: OdVersionEntry,
): Promise<string> {
    const bytes = await getOdVersionBytes(plugin, entry.id);
    if (!bytes) throw new Error("版本内容已被清理");
    const {fs, root} = pickSyncFs(task as any);
    for (let i = 0; i < 40; i++) {
        const candidate = copyName(entry.rel, entry.ts, i);
        const st = await fs.stat(root, candidate).catch(() => null);
        if (!st) {
            await fs.write(root, candidate, bytesToBase64(bytes), Date.now());
            return candidate;
        }
    }
    throw new Error("同目录恢复副本过多,请清理后再试");
}
