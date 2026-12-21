// 音乐库扫描与状态持久化。
//
// 扫描本地/挂载根下的音频文件;状态保存收藏、歌单、播放偏好、
// 音乐文件夹过滤与轻量标签缓存(标题/歌手/专辑等,不含封面二进制)。
import {readDir} from "../api/file";
import {collectScanRoots} from "./wikilink";

export interface AudioTrack {
    path: string;
    name: string;
    dir: string;
    ext: string;
    size: number;
    updated: number;
}

export type MusicPlayMode = "order" | "loop" | "one" | "shuffle";

export interface MusicPlaylist {
    id: string;
    name: string;
    tracks: string[];
    createdAt: number;
}

export interface MusicTrackMetadataCache {
    title?: string;
    artist?: string;
    album?: string;
    albumArtist?: string;
    genre?: string;
    year?: string;
    track?: string;
}

export interface MusicPlayerState {
    version: number;
    favorites: string[];
    playlists: MusicPlaylist[];
    volume: number;
    rate: number;
    mode: MusicPlayMode;
    defaultMode: MusicPlayMode;
    musicFolder: string;
    autoplayOnOpen: boolean;
    /** 打开时自动播放的曲目完整路径；留空或扫描结果中找不到时退回第一首（参考 music-player 的 autoPlayOpenTrackPath） */
    autoPlayOpenTrackPath: string;
    metadata: Record<string, MusicTrackMetadataCache>;
    lastPath?: string;
}

const STORAGE_KEY = "music-player.json";
const MAX_FILES = 2000;
const MAX_DEPTH = 8;
const MAX_METADATA_CACHE = 500;

const AUDIO_EXT = new Set([
    "mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus", "weba", "aiff", "aif", "wma",
]);

const SKIP_DIRS = new Set([
    ".git", "node_modules", ".siyuan", "trash", "temp", "widgets", "plugins",
    "storage", "history", "assets", "emojis", "snippets", "templates", "public",
    "backups", ".cache", "coverage", "dist", "build", "icons", "themes",
]);
const NATIVE_NOTEBOOK_RE = /^\d{14}-[a-z0-9]{7}$/;

export function isAudioTrackPath(path: string): boolean {
    const m = /\.([a-z0-9]+)$/i.exec(path);
    return !!m && AUDIO_EXT.has(m[1].toLowerCase());
}

/** 音乐文件夹过滤:留空表示全部;绝对/工作空间路径按前缀,短目录名按路径片段匹配。 */
export function trackInMusicFolder(path: string, folder: string): boolean {
    const raw = String(folder || "").trim();
    if (!raw) return true;
    const norm = raw.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!norm) return true;
    const p = path.replace(/\\/g, "/");
    if (p === norm || p.startsWith(norm + "/")) return true;
    if (!norm.startsWith("/") && !/^[a-zA-Z]:/.test(norm)) {
        return p.startsWith(norm + "/") || p.includes("/" + norm + "/");
    }
    return false;
}

function basename(path: string): string {
    const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return i >= 0 ? path.slice(i + 1) : path;
}

function dirname(path: string): string {
    const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return i > 0 ? path.slice(0, i) : "";
}

function parseUpdated(s: string | undefined): number {
    if (!s) return 0;
    const t = Date.parse(s);
    if (Number.isFinite(t)) return t;
    const n = Number(s);
    return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : 0;
}

async function rootsToScan(folder = ""): Promise<string[]> {
    const roots = ["/data", ...collectScanRoots()];
    const unique = [...new Set(roots)].filter(r => r && !(r.startsWith("/data/") && r !== "/data"));
    const raw = String(folder || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!raw) return unique;
    // 指定了音乐文件夹时只扫描该目录(绝对/工作空间路径)或本地根下同名子目录,避免全盘遍历与特殊协议挂载
    if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) return [raw];
    const localRoots = [...new Set(["/data", ...unique.filter(r => !r.includes("://"))])];
    const candidates = localRoots.map(root => `${root.replace(/\/+$/, "")}/${raw}`);
    return [...new Set(candidates)];
}

/** 扫描本地/挂载根(或指定音乐文件夹)下的音频文件;只读,不改动任何文件。 */
export async function scanAudioTracks(maxFiles = MAX_FILES, folder = ""): Promise<AudioTrack[]> {
    const roots = await rootsToScan(folder);
    const out: AudioTrack[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
        if (out.length >= maxFiles || depth > MAX_DEPTH) return;
        let entries: Awaited<ReturnType<typeof readDir>>;
        try {
            entries = await readDir(dir);
        } catch {
            return;
        }
        for (const ent of entries) {
            if (out.length >= maxFiles) break;
            const full = `${dir.replace(/[/\\]$/, "")}/${ent.name}`;
            if (ent.isDir) {
                const name = ent.name.toLowerCase();
                if (SKIP_DIRS.has(name) || ent.name.startsWith(".") || NATIVE_NOTEBOOK_RE.test(ent.name)) continue;
                await walk(full, depth + 1);
                continue;
            }
            if (!isAudioTrackPath(full)) continue;
            const ext = /\.([a-z0-9]+)$/i.exec(full)?.[1]?.toLowerCase() || "";
            out.push({
                path: full,
                name: basename(full),
                dir: dirname(full),
                ext,
                size: Number(ent.size) || 0,
                updated: parseUpdated(ent.updated),
            });
        }
    };

    for (const root of roots) {
        if (out.length >= maxFiles) break;
        await walk(root, 0);
        if (folder && out.length) break;
    }
    return out.sort((a, b) => a.path.localeCompare(b.path, "zh-Hans-CN"));
}

export function defaultMusicPlayerState(): MusicPlayerState {
    return {
        version: 2,
        favorites: [],
        playlists: [],
        volume: 0.8,
        rate: 1,
        mode: "order",
        defaultMode: "order",
        musicFolder: "",
        autoplayOnOpen: false,
        autoPlayOpenTrackPath: "",
        metadata: {},
    };
}

function isPlayMode(v: any): v is MusicPlayMode {
    return ["order", "loop", "one", "shuffle"].includes(v);
}

function normalizeMetadata(raw: any): Record<string, MusicTrackMetadataCache> {
    const out: Record<string, MusicTrackMetadataCache> = {};
    if (!raw || typeof raw !== "object") return out;
    const keys = Object.keys(raw).filter(k => typeof k === "string").slice(-MAX_METADATA_CACHE);
    for (const key of keys) {
        const item = raw[key];
        if (!item || typeof item !== "object") continue;
        const entry: MusicTrackMetadataCache = {};
        for (const f of ["title", "artist", "album", "albumArtist", "genre", "year", "track"] as const) {
            if (typeof item[f] === "string" && item[f].trim()) entry[f] = item[f].trim();
        }
        if (Object.keys(entry).length) out[key] = entry;
    }
    return out;
}

function normalizePlaylists(raw: any): MusicPlaylist[] {
    if (!Array.isArray(raw)) return [];
    const out: MusicPlaylist[] = [];
    const ids = new Set<string>();
    let seq = 0;
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        let id = typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 80) : "";
        if (!id || ids.has(id)) {
            do {
                id = `pl-${Date.now().toString(36)}-${(seq++).toString(36)}`;
            } while (ids.has(id));
        }
        ids.add(id);
        const name = typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 80) : "未命名歌单";
        const tracks = Array.isArray(item.tracks)
            ? [...new Set<string>(item.tracks.filter((x: any): x is string => typeof x === "string" && !!x.trim()))]
            : [];
        const createdAt = Number(item.createdAt) || Date.now();
        out.push({id, name, tracks, createdAt});
    }
    return out;
}

export function normalizeMusicPlayerState(raw: any): MusicPlayerState {
    const base = defaultMusicPlayerState();
    if (!raw || typeof raw !== "object") return base;
    const mode: MusicPlayMode = isPlayMode(raw.mode) ? raw.mode : base.mode;
    const defaultMode: MusicPlayMode = isPlayMode(raw.defaultMode)
        ? raw.defaultMode
        : isPlayMode(raw.mode) ? raw.mode : base.defaultMode;
    const volume = Number(raw.volume);
    const rate = Number(raw.rate);
    const favorites: string[] = Array.isArray(raw.favorites)
        ? [...new Set<string>(raw.favorites.filter((x: any): x is string => typeof x === "string"))]
        : [];
    return {
        version: 2,
        favorites,
        playlists: normalizePlaylists(raw.playlists),
        volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : base.volume,
        rate: Number.isFinite(rate) && rate >= 0.5 && rate <= 2 ? rate : base.rate,
        mode,
        defaultMode,
        musicFolder: typeof raw.musicFolder === "string" ? raw.musicFolder.trim() : "",
        autoplayOnOpen: raw.autoplayOnOpen === true,
        autoPlayOpenTrackPath: typeof raw.autoPlayOpenTrackPath === "string" ? raw.autoPlayOpenTrackPath.trim() : "",
        metadata: normalizeMetadata(raw.metadata),
        lastPath: typeof raw.lastPath === "string" ? raw.lastPath : undefined,
    };
}

export async function loadMusicPlayerState(plugin: {loadData(key: string): Promise<any>}): Promise<MusicPlayerState> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        return normalizeMusicPlayerState(raw);
    } catch {
        return defaultMusicPlayerState();
    }
}

export async function saveMusicPlayerState(
    plugin: {saveData(key: string, data: any): Promise<void>},
    state: MusicPlayerState,
): Promise<void> {
    try {
        await plugin.saveData(STORAGE_KEY, state);
    } catch {
        // 设置落盘失败不阻断播放
    }
}