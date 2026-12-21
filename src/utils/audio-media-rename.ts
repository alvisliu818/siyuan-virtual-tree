// 音频媒体数据随文件重命名/移动迁移（参考 audio-recorder EnhancedPlayerRegistrar / MarkerSearchIndex / ProfileNoteStore 的 rename 处理）。
//
// 文件树改名/移动或外部重命名完成后调用：把按路径索引的插件数据同步到新路径，
// 避免媒体标记、章节、音乐库收藏/歌单、转写队列与同目录 sidecar 变成孤儿：
//   - 同目录 <音频>.markers.json 随单文件重命名；目标已存在时合并 markers 后清理旧 sidecar；
//   - media-marks.json：按路径 key 迁移（目录移动按前缀迁移），目标 key 已有标记时合并去重；
//   - music-player.json：收藏、歌单曲目、元数据缓存 key、上次播放路径；
//   - audio-transcribe-queue.json：队列项路径迁移并去重。
// 直接读写插件数据文件（/data/storage/petal/siyuan-virtual-tree/*.json），不依赖插件实例，
// 因此文件树与外部重命名处理都能调用；不触碰 .sy 文档。
import {readTextFile, removeFile, renameFile, writeFile} from "../api/file";
import {sidecarPathFor} from "./media-sidecar";

const PLUGIN_DATA_BASE = "/data/storage/petal/siyuan-virtual-tree";
const MEDIA_MARKS_FILE = "media-marks.json";
const MUSIC_PLAYER_FILE = "music-player.json";
const TRANSCRIBE_QUEUE_FILE = "audio-transcribe-queue.json";

export interface AudioRenameMigrationResult {
    oldPath: string;
    newPath: string;
    sidecar: "renamed" | "merged" | "none";
    marksMoved: number;
    marksMerged: number;
    musicChanged: number;
    queueMoved: number;
    errors: string[];
}

function toSlash(raw: unknown): string {
    return String(raw ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

/** 把旧路径（或其子路径）映射到新路径；精确匹配或目录前缀匹配，其余原样返回。 */
export function remapAudioTrackingPath(path: string, oldPath: string, newPath: string): string {
    const p = toSlash(path);
    const oldP = toSlash(oldPath);
    const newP = toSlash(newPath);
    if (!p || !oldP || !newP || oldP === newP) return p;
    if (p === oldP) return newP;
    if (p.startsWith(`${oldP}/`)) return `${newP}${p.slice(oldP.length)}`;
    return p;
}

/** 同目录 sidecar 路径（导出便于测试与调用方定位）。 */
export function audioSidecarPathFor(path: string): string | null {
    return sidecarPathFor(path);
}

function markKeyOf(mark: any): string {
    if (mark && typeof mark === "object" && typeof mark.id === "string" && mark.id) return `id:${mark.id}`;
    const t = Number(mark?.t);
    const time = Number.isFinite(t) ? t.toFixed(2) : "?";
    return `t:${time}|${String(mark?.kind || "bookmark")}|${String(mark?.label || "")}`;
}

/** 合并两组媒体标记：优先按 id 去重，无 id 时按时间/类型/标签去重，结果按时间升序。 */
export function mergeAudioMarkLists(primary: readonly any[], incoming: readonly any[]): {merged: any[]; added: number} {
    const out: any[] = [];
    const seen = new Set<string>();
    for (const mark of [...(primary || []), ...(incoming || [])]) {
        if (!mark || typeof mark !== "object") continue;
        const key = markKeyOf(mark);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(mark);
    }
    const before = (primary || []).length;
    out.sort((a, b) => Number(a?.t || 0) - Number(b?.t || 0));
    return {merged: out, added: Math.max(0, out.length - before)};
}

/** 纯函数：重映射媒体标记存储中的路径 key，返回新对象与统计。 */
export function remapAudioMarksStore(
    raw: unknown,
    oldPath: string,
    newPath: string,
): {store: Record<string, any[]>; moved: number; merged: number; changed: boolean} {
    const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, any> : {};
    const out: Record<string, any[]> = {};
    let moved = 0;
    let mergedCount = 0;
    let changed = false;
    const moving: Array<{key: string; list: any[]}> = [];
    // 先保留原路径未变的既有数据为目标基准，再把迁移过来的标记并入其后
    for (const [key, value] of Object.entries(source)) {
        if (!Array.isArray(value)) continue;
        const list = value.filter(mark => mark && typeof mark === "object");
        const remapped = remapAudioTrackingPath(key, oldPath, newPath) || key;
        if (remapped === key) {
            out[key] = list.slice().sort((a, b) => Number(a?.t || 0) - Number(b?.t || 0));
        } else {
            moving.push({key: remapped, list});
        }
    }
    for (const {key: targetKey, list} of moving) {
        const existing = out[targetKey];
        if (existing) {
            const merged = mergeAudioMarkLists(existing, list);
            out[targetKey] = merged.merged;
            mergedCount += merged.added;
        } else {
            out[targetKey] = list.slice().sort((a, b) => Number(a?.t || 0) - Number(b?.t || 0));
        }
        moved++;
        changed = true;
    }
    return {store: out, moved, merged: mergedCount, changed};
}

/** 纯函数：重映射音乐库状态中的路径。 */
export function remapMusicPlayerState(
    raw: unknown,
    oldPath: string,
    newPath: string,
): {state: Record<string, any> | null; changed: number} {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {state: null, changed: 0};
    const src = raw as Record<string, any>;
    const state: Record<string, any> = {...src};
    let changed = 0;
    const remap = (p: unknown): unknown => {
        if (typeof p !== "string") return p;
        const next = remapAudioTrackingPath(p, oldPath, newPath);
        if (next !== p) changed++;
        return next;
    };
    if (Array.isArray(src.favorites)) {
        const seen = new Set<string>();
        const favorites: string[] = [];
        for (const item of src.favorites) {
            if (typeof item !== "string") continue;
            const mapped = String(remap(item));
            if (seen.has(mapped)) continue;
            seen.add(mapped);
            favorites.push(mapped);
        }
        if (favorites.length !== src.favorites.length) changed++;
        state.favorites = favorites;
    }
    if (Array.isArray(src.playlists)) {
        state.playlists = src.playlists.map((pl: any) => {
            if (!pl || typeof pl !== "object") return pl;
            if (!Array.isArray(pl.tracks)) return {...pl};
            const seen = new Set<string>();
            const tracks: string[] = [];
            for (const track of pl.tracks) {
                if (typeof track !== "string") continue;
                const mapped = String(remap(track));
                if (seen.has(mapped)) continue;
                seen.add(mapped);
                tracks.push(mapped);
            }
            if (tracks.length !== pl.tracks.length) changed++;
            return {...pl, tracks};
        });
    }
    if (src.metadata && typeof src.metadata === "object" && !Array.isArray(src.metadata)) {
        const metadata: Record<string, any> = {};
        for (const [key, value] of Object.entries(src.metadata)) {
            const mapped = remapAudioTrackingPath(key, oldPath, newPath);
            if (mapped !== key) changed++;
            metadata[mapped] = value;
        }
        state.metadata = metadata;
    }
    if (typeof src.lastPath === "string") {
        const mapped = remapAudioTrackingPath(src.lastPath, oldPath, newPath);
        if (mapped !== src.lastPath) changed++;
        state.lastPath = mapped;
    }
    return {state, changed};
}

/** 纯函数：重映射转写队列条目路径并去重。 */
export function remapTranscribeQueueState(
    raw: unknown,
    oldPath: string,
    newPath: string,
): {state: Record<string, any> | null; moved: number} {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {state: null, moved: 0};
    const src = raw as Record<string, any>;
    if (!Array.isArray(src.entries)) return {state: {...src}, moved: 0};
    let moved = 0;
    const seen = new Set<string>();
    const entries: any[] = [];
    for (const entry of src.entries) {
        if (!entry || typeof entry !== "object" || typeof entry.path !== "string") continue;
        const mapped = remapAudioTrackingPath(entry.path, oldPath, newPath);
        if (mapped !== entry.path) moved++;
        if (seen.has(mapped)) continue;
        seen.add(mapped);
        entries.push(mapped === entry.path ? entry : {...entry, path: mapped});
    }
    return {state: {...src, entries}, moved};
}

async function readOptionalText(path: string): Promise<string | null> {
    try {
        return await readTextFile(path);
    } catch {
        return null;
    }
}

async function readJson(path: string): Promise<any | null> {
    const raw = await readOptionalText(path);
    if (raw === null) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

async function writeJson(path: string, data: unknown): Promise<void> {
    await writeFile(path, JSON.stringify(data, null, 2));
}

async function migrateSidecar(oldPath: string, newPath: string, result: AudioRenameMigrationResult): Promise<void> {
    const oldSidecar = sidecarPathFor(oldPath);
    const newSidecar = sidecarPathFor(newPath);
    if (!oldSidecar || !newSidecar || oldSidecar === newSidecar) return;
    const oldRaw = await readOptionalText(oldSidecar);
    if (oldRaw === null) return;
    let newRaw: string | null = null;
    try {
        newRaw = await readOptionalText(newSidecar);
    } catch {
        newRaw = null;
    }
    if (newRaw === null) {
        try {
            await renameFile(oldSidecar, newSidecar);
            result.sidecar = "renamed";
        } catch (e: any) {
            result.errors.push(`sidecar rename failed: ${String(e?.message || e)}`);
        }
        return;
    }
    // 目标 sidecar 已存在：合并 markers，保留目标文档的其它段（transcript/playback 等）
    try {
        const oldDoc = JSON.parse(oldRaw);
        const newDoc = JSON.parse(newRaw);
        const asArray = (doc: any): any[] => Array.isArray(doc) ? doc : (Array.isArray(doc?.markers) ? doc.markers : []);
        const merged = mergeAudioMarkLists(asArray(newDoc), asArray(oldDoc)).merged;
        const payload = newDoc && typeof newDoc === "object" && !Array.isArray(newDoc)
            ? {...newDoc, version: newDoc.version ?? 2, markers: merged}
            : {version: 2, markers: merged};
        await writeFile(newSidecar, JSON.stringify(payload, null, 2));
        try {
            await removeFile(oldSidecar);
        } catch (e: any) {
            result.errors.push(`old sidecar cleanup failed: ${String(e?.message || e)}`);
        }
        result.sidecar = "merged";
    } catch (e: any) {
        result.errors.push(`sidecar merge failed: ${String(e?.message || e)}`);
    }
}

/**
 * 迁移一个音频文件/目录相关的媒体数据。失败按项记入 errors，不抛出以便重命名主流程继续。
 */
export async function migrateAudioMediaPaths(
    oldPathInput: string,
    newPathInput: string,
    options: {dataBase?: string} = {},
): Promise<AudioRenameMigrationResult> {
    const oldPath = toSlash(oldPathInput);
    const newPath = toSlash(newPathInput);
    const dataBase = toSlash(options.dataBase || PLUGIN_DATA_BASE);
    const result: AudioRenameMigrationResult = {
        oldPath,
        newPath,
        sidecar: "none",
        marksMoved: 0,
        marksMerged: 0,
        musicChanged: 0,
        queueMoved: 0,
        errors: [],
    };
    if (!oldPath || !newPath || oldPath === newPath) return result;

    try {
        await migrateSidecar(oldPath, newPath, result);
    } catch (e: any) {
        result.errors.push(`sidecar: ${String(e?.message || e)}`);
    }

    try {
        const marksPath = `${dataBase}/${MEDIA_MARKS_FILE}`;
        const marksRaw = await readJson(marksPath);
        if (marksRaw && typeof marksRaw === "object" && !Array.isArray(marksRaw)) {
            const remapped = remapAudioMarksStore(marksRaw, oldPath, newPath);
            if (remapped.changed) {
                await writeJson(marksPath, remapped.store);
                result.marksMoved = remapped.moved;
                result.marksMerged = remapped.merged;
            }
        }
    } catch (e: any) {
        result.errors.push(`marks: ${String(e?.message || e)}`);
    }

    try {
        const musicPath = `${dataBase}/${MUSIC_PLAYER_FILE}`;
        const musicRaw = await readJson(musicPath);
        if (musicRaw && typeof musicRaw === "object" && !Array.isArray(musicRaw)) {
            const remapped = remapMusicPlayerState(musicRaw, oldPath, newPath);
            if (remapped.state && remapped.changed > 0) {
                await writeJson(musicPath, remapped.state);
                result.musicChanged = remapped.changed;
            }
        }
    } catch (e: any) {
        result.errors.push(`music: ${String(e?.message || e)}`);
    }

    try {
        const queuePath = `${dataBase}/${TRANSCRIBE_QUEUE_FILE}`;
        const queueRaw = await readJson(queuePath);
        if (queueRaw && typeof queueRaw === "object" && !Array.isArray(queueRaw)) {
            const remapped = remapTranscribeQueueState(queueRaw, oldPath, newPath);
            if (remapped.state && remapped.moved > 0) {
                await writeJson(queuePath, remapped.state);
                result.queueMoved = remapped.moved;
            }
        }
    } catch (e: any) {
        result.errors.push(`queue: ${String(e?.message || e)}`);
    }

    return result;
}