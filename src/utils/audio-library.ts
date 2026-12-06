// 音乐库扫描(music-player 的最小版)。
//
// 只做“找到音频文件 + 记住收藏/音量/播放模式”,播放与 UI 在
// components/music-player.ts。不解析 ID3/封面/歌词,也不建立持久索引:
// 每次打开面板按需扫描,最多 MAX_FILES 个文件。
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

export interface MusicPlayerState {
    version: number;
    favorites: string[];
    volume: number;
    rate: number;
    mode: MusicPlayMode;
    lastPath?: string;
}

const STORAGE_KEY = "music-player.json";
const MAX_FILES = 2000;
const MAX_DEPTH = 8;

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

async function rootsToScan(): Promise<string[]> {
    const roots = ["/data", ...collectScanRoots()];
    return [...new Set(roots)].filter(r => r && !(r.startsWith("/data/") && r !== "/data"));
}

/** 扫描本地/挂载根下的音频文件;只读,不改动任何文件。 */
export async function scanAudioTracks(maxFiles = MAX_FILES): Promise<AudioTrack[]> {
    const roots = await rootsToScan();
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
    }
    return out.sort((a, b) => a.path.localeCompare(b.path, "zh-Hans-CN"));
}

export function defaultMusicPlayerState(): MusicPlayerState {
    return {version: 1, favorites: [], volume: 0.8, rate: 1, mode: "order"};
}

export function normalizeMusicPlayerState(raw: any): MusicPlayerState {
    const base = defaultMusicPlayerState();
    if (!raw || typeof raw !== "object") return base;
    const mode: MusicPlayMode = ["order", "loop", "one", "shuffle"].includes(raw.mode) ? raw.mode : base.mode;
    const volume = Number(raw.volume);
    const rate = Number(raw.rate);
    const favorites: string[] = Array.isArray(raw.favorites)
        ? [...new Set<string>(raw.favorites.filter((x: any): x is string => typeof x === "string"))]
        : [];
    return {
        version: 1,
        favorites,
        volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : base.volume,
        rate: Number.isFinite(rate) && rate >= 0.5 && rate <= 2 ? rate : base.rate,
        mode,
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
