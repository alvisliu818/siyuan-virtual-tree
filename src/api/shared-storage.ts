// Android 共享文件夹后端:把 JSAndroid 桥接的共享存储读写能力包装成
// 与 file.ts 其它后端一致的异步文件原语,支持任意大小文件的分块读写。
//
// 桥接方法(EditorNativeBridge 自动把 xxxAsync 暴露成返回 Promise 的 xxx):
//   getSharedStorageAccess() / requestSharedStorageAccess() → {granted, root?}
//   listSharedDir(path) → {path, entries:[{name,isDir,size,updated}], truncated}
//   readSharedFile(path, offset, maxBytes) → {size, offset, length, eof, base64}
//   writeSharedFile(path, offset, base64, total, mtimeMs) → {size, written, eof}
//   mkdirSharedDir(path) / removeSharedEntry(path) / renameSharedEntry(from, to, mtimeMs)
//   statSharedEntry(path) → {exists, isDir, size, updated}
// path 一律传相对共享存储根的路径(如 Download/siyuan-test/a.md);桥接内部再做根目录约束与 Android/data 拦截。
import {DirEntry} from "../types";
import {decodeAuto} from "../utils/encoding";
import {sortFileEntries} from "../utils/file-name-sort";
import {decodeBase64} from "../utils/base64";
import {
    isSharedStoragePath,
    normalizeSharedStorageVPath,
    sharedStorageRelPath,
} from "../utils/shared-storage-path";

const READ_CHUNK_BYTES = 1024 * 1024;
// 写入每块 1MB:与读取一致,桥接调用少一半;Android WebView 的 JS 桥 1.4MB base64
// 字符串已由 readSharedFile 长期验证可稳定往返。
const WRITE_CHUNK_BYTES = 1024 * 1024;

export interface SharedStorageAccess {
    granted: boolean;
    /** 共享存储根绝对路径(由原生侧返回,如 /storage/emulated/0) */
    root?: string;
}

interface SharedBridge {
    getSharedStorageAccess?: () => Promise<SharedStorageAccess>;
    requestSharedStorageAccess?: () => Promise<SharedStorageAccess>;
    listSharedDir?: (path: string) => Promise<{
        path: string;
        entries: Array<{name: string; isDir: boolean; size: number; updated: number}>;
        truncated: boolean;
    }>;
    readSharedFile?: (path: string, offset: string, maxBytes: string) => Promise<{
        path: string;
        size: number;
        offset: number;
        length: number;
        eof: boolean;
        base64: string;
    }>;
    writeSharedFile?: (path: string, offset: string, base64: string, total: string, mtimeMs: string) => Promise<{
        path: string;
        offset: number;
        written: number;
        size: number;
        eof: boolean;
    }>;
    mkdirSharedDir?: (path: string) => Promise<{path: string}>;
    removeSharedEntry?: (path: string) => Promise<{path: string; removed: boolean}>;
    renameSharedEntry?: (fromPath: string, toPath: string, mtimeMs: string) => Promise<{path: string}>;
    statSharedEntry?: (path: string) => Promise<{path: string; exists: boolean; isDir: boolean; size: number; updated: number}>;
}

function bridge(): SharedBridge {
    const b = (typeof window !== "undefined" ? (window as any).JSAndroid : null) as SharedBridge | null;
    if (!b || typeof b.listSharedDir !== "function" || typeof b.readSharedFile !== "function"
        || typeof b.writeSharedFile !== "function" || typeof b.mkdirSharedDir !== "function"
        || typeof b.removeSharedEntry !== "function" || typeof b.renameSharedEntry !== "function"
        || typeof b.statSharedEntry !== "function") {
        throw new Error("当前环境不支持读写共享文件夹:需要已包含共享存储读写桥接的思源 Android 客户端(桌面端请直接使用文件系统路径)");
    }
    return b;
}

/** 同步探测桥接是否存在(用于菜单/对话框决定是否显示共享文件夹入口) */
export function isSharedStorageBridgeAvailable(): boolean {
    try {
        bridge();
        return true;
    } catch {
        return false;
    }
}

function mapBridgeError(action: string, e: any): Error {
    const raw = String(e?.message || e || "").trim();
    if (/not granted/i.test(raw)) {
        return new Error(`${action}失败:未授予共享文件夹访问权限,请在思源 Android 客户端中允许「所有文件访问权限」`);
    }
    if (/outside shared storage|not accessible|invalid path/i.test(raw)) {
        return new Error(`${action}失败:路径不在共享文件夹允许访问的范围内(${raw})`);
    }
    return new Error(`${action}失败:${raw || "未知错误"}`);
}

async function call<T>(action: string, fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e: any) {
        throw mapBridgeError(action, e);
    }
}

export async function getSharedStorageAccess(): Promise<SharedStorageAccess> {
    const b = bridge();
    if (typeof b.getSharedStorageAccess !== "function") {
        return {granted: false};
    }
    try {
        return await b.getSharedStorageAccess();
    } catch {
        return {granted: false};
    }
}

/** 打开系统授权页申请「所有文件访问权限」,返回最新授权状态 */
export async function requestSharedStorageAccess(): Promise<SharedStorageAccess> {
    const b = bridge();
    if (typeof b.requestSharedStorageAccess !== "function") {
        throw new Error("当前客户端不支持申请共享文件夹访问权限");
    }
    return await b.requestSharedStorageAccess();
}

function assertNotRoot(vPath: string, action: string): {rel: string; vPath: string} {
    if (!isSharedStoragePath(vPath)) throw new Error(`不是共享文件夹路径: ${vPath}`);
    const normalized = normalizeSharedStorageVPath(vPath);
    const rel = sharedStorageRelPath(normalized);
    if (!rel) throw new Error(`${action}失败:不能对共享文件夹根目录执行该操作`);
    return {rel, vPath: normalized};
}

function encodeBase64(bytes: Uint8Array): string {
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)) as unknown as number[]);
    }
    return btoa(bin);
}

// ===== 目录 =====

export async function sharedListDirDetailed(vPath: string): Promise<{entries: DirEntry[]; truncated: boolean}> {
    const b = bridge();
    const rel = sharedStorageRelPath(vPath);
    const res = await call(`读取共享文件夹目录 ${vPath}`, () => b.listSharedDir!(rel));
    const list: DirEntry[] = (res?.entries || []).map(e => ({
        name: String(e.name || ""),
        isDir: !!e.isDir,
        size: Number(e.size) || 0,
        // 与内核 readDir 一致:updated 为 Unix 秒数(同步引擎按 Number(updated)*1000 取 mtime)
        updated: String(Number(e.updated) || 0),
    })).filter(e => e.name);
    return {entries: sortFileEntries(list), truncated: res?.truncated === true};
}

export async function sharedListDir(vPath: string): Promise<DirEntry[]> {
    return (await sharedListDirDetailed(vPath)).entries;
}

// ===== 读取 =====

export async function sharedReadBinaryFile(vPath: string): Promise<ArrayBuffer> {
    const b = bridge();
    if (!isSharedStoragePath(vPath)) throw new Error(`不是共享文件夹路径: ${vPath}`);
    const rel = sharedStorageRelPath(vPath);
    if (!rel) throw new Error("不能把共享文件夹根目录当作文件读取");
    const first = await call(`读取共享文件夹文件 ${vPath}`, () => b.readSharedFile!(rel, "0", String(READ_CHUNK_BYTES)));
    const total = Math.max(0, Number(first?.size) || 0);
    if (total === 0) return new ArrayBuffer(0);
    const out = new Uint8Array(total);
    let copied = 0;
    let eof = !!first.eof;
    let nextOffset = 0;
    const copyChunk = (chunk: {offset: number; length: number; base64: string}): void => {
        const bytes = decodeBase64(String(chunk.base64 || ""));
        if (!bytes.length) return;
        const at = Number.isFinite(Number(chunk.offset)) ? Number(chunk.offset) : nextOffset;
        if (at < 0 || at >= total) return;
        const n = Math.min(bytes.length, total - at);
        out.set(bytes.subarray(0, n), at);
        copied = Math.max(copied, at + n);
    };
    copyChunk(first);
    nextOffset = copied;
    let guard = 0;
    const maxSteps = Math.ceil(total / READ_CHUNK_BYTES) + 16;
    while (!eof && nextOffset < total) {
        if (++guard > maxSteps) throw new Error(`读取共享文件夹文件失败:分块次数异常 ${vPath}`);
        const want = Math.min(READ_CHUNK_BYTES, total - nextOffset);
        const part = await call(`读取共享文件夹文件 ${vPath}`, () => b.readSharedFile!(rel, String(nextOffset), String(want)));
        const before = copied;
        copyChunk(part);
        if (copied <= before) break;
        eof = !!part.eof;
        nextOffset = copied;
    }
    if (copied === total) return out.buffer as ArrayBuffer;
    return out.slice(0, copied).buffer as ArrayBuffer;
}

export async function sharedReadTextFile(vPath: string): Promise<string> {
    return decodeAuto(new Uint8Array(await sharedReadBinaryFile(vPath)));
}

/** 读取 [offset, offset+length) 片段,返回字节与文件当前总大小(分片同步用) */
export async function sharedReadRange(vPath: string, offset: number, length: number): Promise<{bytes: Uint8Array; total: number}> {
    const b = bridge();
    if (!isSharedStoragePath(vPath)) throw new Error(`不是共享文件夹路径: ${vPath}`);
    const rel = sharedStorageRelPath(vPath);
    if (!rel) throw new Error("不能把共享文件夹根目录当作文件读取");
    let total = -1;
    const parts: Uint8Array[] = [];
    let got = 0;
    let cur = Math.max(0, Number(offset) || 0);
    const wantTotal = Math.max(0, Number(length) || 0);
    let guard = 0;
    const maxSteps = Math.ceil(wantTotal / READ_CHUNK_BYTES) + 8;
    while (got < wantTotal) {
        if (++guard > maxSteps) throw new Error(`读取共享文件夹文件失败:分片次数异常 ${vPath}`);
        const want = Math.min(READ_CHUNK_BYTES, wantTotal - got);
        const part = await call(`读取共享文件夹文件 ${vPath}`, () => b.readSharedFile!(rel, String(cur), String(want)));
        if (total < 0) total = Math.max(0, Number(part?.size) || 0);
        const bytes = decodeBase64(String(part.base64 || ""));
        if (bytes.length) {
            parts.push(bytes);
            got += bytes.length;
            cur += bytes.length;
        }
        if (part.eof || !bytes.length) break;
    }
    const bytes = new Uint8Array(got);
    let at = 0;
    for (const p of parts) {
        bytes.set(p, at);
        at += p.length;
    }
    return {bytes, total: total < 0 ? at : total};
}

// ===== 写入 =====

// 同一路径的写入串行化:分块写/并发保存不会互相截断
const writeChains = new Map<string, Promise<unknown>>();

function enqueueWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = writeChains.get(key) || Promise.resolve();
    const run = prev.then(task, task);
    const guarded = run.then(() => undefined, () => undefined);
    writeChains.set(key, guarded);
    void guarded.finally(() => {
        if (writeChains.get(key) === guarded) writeChains.delete(key);
    });
    return run;
}

async function writeBytesInternal(vPath: string, bytes: Uint8Array, mtimeMs: number): Promise<void> {
    const b = bridge();
    if (!isSharedStoragePath(vPath)) throw new Error(`不是共享文件夹路径: ${vPath}`);
    const rel = sharedStorageRelPath(vPath);
    if (!rel) throw new Error("不能写入共享文件夹根目录");
    const total = bytes.byteLength;
    const mtimeArg = Number.isFinite(mtimeMs) && mtimeMs > 0 ? String(Math.round(mtimeMs)) : "";
    if (total === 0) {
        await call(`写入共享文件夹文件 ${vPath}`, () => b.writeSharedFile!(rel, "0", "", "0", mtimeArg));
        return;
    }
    let offset = 0;
    while (offset < total) {
        const end = Math.min(total, offset + WRITE_CHUNK_BYTES);
        const chunk = bytes.subarray(offset, end);
        const b64 = encodeBase64(chunk);
        await call(`写入共享文件夹文件 ${vPath}`, () => b.writeSharedFile!(rel, String(offset), b64, String(total), mtimeArg));
        offset = end;
    }
}

/** 整文件写入(自动分块、覆盖并截断旧内容);mtimeMs 可选 */
export function sharedWriteBinaryFile(vPath: string, data: ArrayBuffer | Uint8Array, mtimeMs = 0): Promise<void> {
    const key = normalizeSharedStorageVPath(vPath);
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    // 复制一份字节,避免调用方后续复用缓冲区导致分块内容变化
    const copy = bytes.slice();
    return enqueueWrite(key, () => writeBytesInternal(key, copy, mtimeMs));
}

export async function sharedWriteTextFile(vPath: string, content: string): Promise<void> {
    await sharedWriteBinaryFile(vPath, new TextEncoder().encode(content), 0);
}

/** 在指定偏移写入一段字节(分片断点续传用):不截断已有前文,写完把文件长度对齐到 offset+len */
export async function sharedWriteRange(vPath: string, offset: number, bytes: Uint8Array, mtimeMs = 0): Promise<number> {
    const b = bridge();
    const key = normalizeSharedStorageVPath(vPath);
    const rel = sharedStorageRelPath(key);
    if (!rel) throw new Error("不能写入共享文件夹根目录");
    const data = bytes.slice();
    return enqueueWrite(key, async () => {
        let done = 0;
        let cur = Math.max(0, Number(offset) || 0);
        const endTotal = cur + data.byteLength;
        const mtimeArg = Number.isFinite(mtimeMs) && mtimeMs > 0 ? String(Math.round(mtimeMs)) : "";
        if (data.byteLength === 0) {
            // 0 字节也要确保文件存在(截断到 offset)
            await call(`写入共享文件夹文件 ${key}`, () => b.writeSharedFile!(rel, String(cur), "", String(endTotal), mtimeArg));
            return cur;
        }
        while (done < data.byteLength) {
            const end = Math.min(data.byteLength, done + WRITE_CHUNK_BYTES);
            const chunk = data.subarray(done, end);
            await call(`写入共享文件夹文件 ${key}`, () => b.writeSharedFile!(rel, String(cur), encodeBase64(chunk), String(endTotal), mtimeArg));
            cur += chunk.length;
            done = end;
        }
        return cur;
    });
}

// ===== 目录/删除/改名/状态 =====

export async function sharedMkdir(vPath: string): Promise<void> {
    const b = bridge();
    if (!isSharedStoragePath(vPath)) throw new Error(`不是共享文件夹路径: ${vPath}`);
    const rel = sharedStorageRelPath(vPath);
    if (!rel) return; // 根目录天然存在
    await call(`创建共享文件夹目录 ${vPath}`, () => b.mkdirSharedDir!(rel));
}

export async function sharedRemove(vPath: string): Promise<void> {
    const b = bridge();
    const {rel} = assertNotRoot(vPath, "删除");
    await call(`删除共享文件夹条目 ${vPath}`, () => b.removeSharedEntry!(rel));
}

export async function sharedRename(fromVPath: string, toVPath: string): Promise<void> {
    const b = bridge();
    const from = assertNotRoot(fromVPath, "重命名");
    const to = assertNotRoot(toVPath, "重命名");
    await call(`重命名共享文件夹条目 ${fromVPath} → ${toVPath}`, () => b.renameSharedEntry!(from.rel, to.rel, ""));
}

export interface SharedStatResult {
    path: string;
    exists: boolean;
    isDir: boolean;
    size: number;
    mtimeMs: number;
}

export async function sharedStat(vPath: string): Promise<SharedStatResult | null> {
    const b = bridge();
    if (!isSharedStoragePath(vPath)) throw new Error(`不是共享文件夹路径: ${vPath}`);
    const normalized = normalizeSharedStorageVPath(vPath);
    const rel = sharedStorageRelPath(normalized);
    if (!rel) {
        return {path: normalized, exists: true, isDir: true, size: 0, mtimeMs: Date.now()};
    }
    const res = await call(`读取共享文件夹状态 ${vPath}`, () => b.statSharedEntry!(rel));
    if (!res?.exists) return null;
    const updated = Number(res.updated) || 0;
    return {
        path: normalized,
        exists: true,
        isDir: !!res.isDir,
        size: Number(res.size) || 0,
        mtimeMs: updated > 0 ? updated * 1000 : 0,
    };
}