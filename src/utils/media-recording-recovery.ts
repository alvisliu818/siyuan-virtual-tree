// 录音崩溃恢复（参考 audio-recorder 的分块持久化与恢复）。
// 录制过程中把每个 MediaRecorder 的 dataavailable 分块写入 IndexedDB，
// 正常保存成功后清理；异常关闭或关闭对话框时未保存的录音可在下次打开时恢复。
// 不依赖第三方库；IndexedDB 不可用时静默降级（不影响正常录制）。

import {buildPcmWavBlob, type PcmWavMeta} from "./audio-pcm-capture";

export type RecordingMode = "audio" | "camera" | "screen";

export interface RecoveryTrackMeta {
    label: string;
    mime: string;
    /** 原始 PCM 直录 WAV 的格式信息；存在时恢复分块为裸 PCM，需要补 WAV 头。 */
    wav?: PcmWavMeta;
}

export interface RecoverySessionMeta {
    id: string;
    createdAt: number;
    mode: RecordingMode;
    mime: string;
    tracks: RecoveryTrackMeta[];
}

export interface RecoveryTrackBlob {
    label: string;
    mime: string;
    blob: Blob;
}

export interface RecoverySessionData extends RecoverySessionMeta {
    tracks: RecoveryTrackMeta[];
    trackBlobs: RecoveryTrackBlob[];
    totalBytes: number;
}

interface RecoveryChunkRecord {
    key: string;
    sessionId: string;
    track: number;
    seq: number;
    blob: Blob;
}

interface RecoverySessionRecord extends RecoverySessionMeta {}

const DB_NAME = "syfe-recording-recovery";
const DB_VERSION = 1;
const SESSIONS_STORE = "sessions";
const CHUNKS_STORE = "chunks";
const CHUNKS_INDEX = "sessionId";

function hasIndexedDb(): boolean {
    try {
        return typeof indexedDB !== "undefined" && !!indexedDB;
    } catch {
        return false;
    }
}

function openRecoveryDb(): Promise<IDBDatabase | null> {
    if (!hasIndexedDb()) return Promise.resolve(null);
    return new Promise(resolve => {
        let settled = false;
        const finish = (db: IDBDatabase | null) => {
            if (settled) return;
            settled = true;
            resolve(db);
        };
        try {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
                    db.createObjectStore(SESSIONS_STORE, {keyPath: "id"});
                }
                if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
                    const store = db.createObjectStore(CHUNKS_STORE, {keyPath: "key"});
                    if (!store.indexNames.contains(CHUNKS_INDEX)) {
                        store.createIndex(CHUNKS_INDEX, "sessionId", {unique: false});
                    }
                }
            };
            req.onsuccess = () => finish(req.result);
            req.onerror = () => finish(null);
            req.onblocked = () => finish(null);
        } catch {
            finish(null);
        }
    });
}

function txDone(tx: IDBTransaction): Promise<boolean> {
    return new Promise(resolve => {
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
    });
}

function requestResult<T>(req: IDBRequest<T>): Promise<T | null> {
    return new Promise(resolve => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
    });
}

export async function createRecoverySession(meta: RecoverySessionMeta): Promise<boolean> {
    const db = await openRecoveryDb();
    if (!db) return false;
    try {
        const tx = db.transaction(SESSIONS_STORE, "readwrite");
        tx.objectStore(SESSIONS_STORE).put(meta as RecoverySessionRecord);
        return await txDone(tx);
    } catch {
        return false;
    } finally {
        try { db.close(); } catch { /* ignore */ }
    }
}

export async function appendRecoveryChunk(
    sessionId: string,
    track: number,
    seq: number,
    blob: Blob,
): Promise<boolean> {
    if (!sessionId || !blob || !blob.size) return false;
    const db = await openRecoveryDb();
    if (!db) return false;
    try {
        const tx = db.transaction(CHUNKS_STORE, "readwrite");
        const record: RecoveryChunkRecord = {
            key: `${sessionId}:${track}:${seq}`,
            sessionId,
            track,
            seq,
            blob,
        };
        tx.objectStore(CHUNKS_STORE).put(record);
        return await txDone(tx);
    } catch {
        return false;
    } finally {
        try { db.close(); } catch { /* ignore */ }
    }
}

export async function listRecoverySessions(): Promise<RecoverySessionMeta[]> {
    const db = await openRecoveryDb();
    if (!db) return [];
    try {
        const tx = db.transaction(SESSIONS_STORE, "readonly");
        const all = await requestResult(tx.objectStore(SESSIONS_STORE).getAll() as IDBRequest<RecoverySessionRecord[]>);
        if (!Array.isArray(all)) return [];
        return all
            .filter(meta => meta && typeof meta.id === "string" && Array.isArray(meta.tracks))
            .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    } catch {
        return [];
    } finally {
        try { db.close(); } catch { /* ignore */ }
    }
}

export async function loadRecoverySession(sessionId: string): Promise<RecoverySessionData | null> {
    if (!sessionId) return null;
    const db = await openRecoveryDb();
    if (!db) return null;
    try {
        const tx = db.transaction([SESSIONS_STORE, CHUNKS_STORE], "readonly");
        const meta = await requestResult(
            tx.objectStore(SESSIONS_STORE).get(sessionId) as IDBRequest<RecoverySessionRecord | undefined>,
        );
        if (!meta) return null;
        const chunks = await requestResult(
            tx.objectStore(CHUNKS_STORE).index(CHUNKS_INDEX).getAll(sessionId) as IDBRequest<RecoveryChunkRecord[]>,
        ) || [];
        const grouped: RecoveryChunkRecord[][] = meta.tracks.map(() => []);
        for (const chunk of chunks) {
            const t = Math.max(0, Math.min(meta.tracks.length - 1, Number(chunk.track) || 0));
            if (meta.tracks.length > 0) grouped[t].push(chunk);
        }
        const trackBlobs: RecoveryTrackBlob[] = [];
        let totalBytes = 0;
        meta.tracks.forEach((track, i) => {
            const list = grouped[i].sort((a, b) => a.seq - b.seq).map(c => c.blob).filter(Boolean);
            if (!list.length) return;
            const blob = track.wav
                ? buildPcmWavBlob(list, track.wav, track.mime || "audio/wav")
                : new Blob(list, {type: track.mime || meta.mime || "application/octet-stream"});
            if (!blob.size) return;
            totalBytes += blob.size;
            trackBlobs.push({label: track.label || `轨${i + 1}`, mime: track.mime || blob.type || meta.mime || "", blob});
        });
        if (!trackBlobs.length) return null;
        return {...meta, trackBlobs, totalBytes};
    } catch {
        return null;
    } finally {
        try { db.close(); } catch { /* ignore */ }
    }
}

export async function findLatestRecoverableSession(): Promise<RecoverySessionData | null> {
    const sessions = await listRecoverySessions();
    for (const meta of sessions) {
        const data = await loadRecoverySession(meta.id);
        if (data && data.totalBytes > 0) return data;
    }
    return null;
}

export async function deleteRecoverySession(sessionId: string): Promise<boolean> {
    if (!sessionId) return false;
    const db = await openRecoveryDb();
    if (!db) return false;
    try {
        const tx = db.transaction([SESSIONS_STORE, CHUNKS_STORE], "readwrite");
        tx.objectStore(SESSIONS_STORE).delete(sessionId);
        const index = tx.objectStore(CHUNKS_STORE).index(CHUNKS_INDEX);
        const range = IDBKeyRange.only(sessionId);
        const cursorReq = index.openKeyCursor(range);
        cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            tx.objectStore(CHUNKS_STORE).delete(cursor.primaryKey);
            cursor.continue();
        };
        return await txDone(tx);
    } catch {
        return false;
    } finally {
        try { db.close(); } catch { /* ignore */ }
    }
}

/** 清理过期或超出保留数的恢复会话；keepId 对应的会话始终保留。 */
export async function pruneRecoverySessions(keepId = "", maxSessions = 5, maxAgeMs = 14 * 24 * 3600 * 1000): Promise<void> {
    const sessions = await listRecoverySessions();
    const now = Date.now();
    const keep: string[] = [];
    const drop: string[] = [];
    for (const session of sessions) {
        const id = session.id;
        if (id === keepId) {
            keep.push(id);
            continue;
        }
        const expired = maxAgeMs > 0 && now - (Number(session.createdAt) || 0) > maxAgeMs;
        if (expired || keep.length >= maxSessions) drop.push(id);
        else keep.push(id);
    }
    await Promise.all(drop.map(id => deleteRecoverySession(id)));
}

export function formatRecoveryTime(createdAt: number): string {
    const d = new Date(Number(createdAt) || Date.now());
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function recoveryModeLabel(mode: RecordingMode): string {
    if (mode === "camera") return "摄像头";
    if (mode === "screen") return "屏幕";
    return "麦克风";
}