// 仪表盘「音乐」卡片：对标 Hearth Music 卡（vault 文件夹 / 列表 + 专辑分组 + 布局）。
//
// 与 components/music-player.ts 的音乐库共用 AudioTrack 扫描类型与本地音频文件，
// 但播放元素独立常驻模块（卡片重绘、切换页签不打断播放）；两个播放器通过
// syfe-music-other-play 事件互斥，避免同时出声。
import {Dialog, showMessage} from "siyuan";
import {readBinaryFile, readDir} from "../api/file";
import {getMediaMime} from "../constants";
import {isAudioTrackPath, type AudioTrack} from "./audio-library";
import {openFilePicker} from "../components/file-picker";
import {openMusicPlayer} from "../components/music-player";

export type MusicCardLayout = "classic" | "medium" | "full" | "large";
type MusicCardSource = "folder" | "list";
type MusicRepeat = "off" | "all" | "one";

export interface MusicCardConfig {
    source: MusicCardSource;
    folder: string;
    includeSubfolders: boolean;
    showAlbums: boolean;
    files: string[];
    layout: MusicCardLayout;
    showQueue: boolean;
}

interface MusicCardState {
    volume: number;
    muted: boolean;
    repeat: MusicRepeat;
    shuffle: boolean;
    lastPath: string;
    position: number;
}

const CONFIG_KEY = "syfe-extra-music-v1";
const STATE_KEY = "syfe-music-card-state-v1";
const PLAY_EVENT = "syfe-music-other-play";
const MAX_SCAN = 1500;
const MAX_QUEUE_ROWS = 250;

const DEFAULT_CONFIG: MusicCardConfig = {
    source: "folder",
    folder: "",
    includeSubfolders: true,
    showAlbums: false,
    files: [],
    layout: "classic",
    showQueue: true,
};

function esc(s: any): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function normalizeConfig(raw: any): MusicCardConfig {
    const base = {...DEFAULT_CONFIG};
    if (!raw || typeof raw !== "object") return base;
    const source: MusicCardSource = raw.source === "list" ? "list" : "folder";
    const layout: MusicCardLayout = ["classic", "medium", "full", "large"].includes(raw.layout) ? raw.layout : "classic";
    return {
        source,
        folder: typeof raw.folder === "string" ? raw.folder.replace(/\\/g, "/").replace(/\/+$/, "") : "",
        includeSubfolders: raw.includeSubfolders !== false,
        showAlbums: raw.showAlbums === true,
        files: Array.isArray(raw.files)
            ? [...new Set<string>(raw.files.filter((x: any): x is string => typeof x === "string" && !!x.trim()).map((x: string) => x.replace(/\\/g, "/")))]
            : [],
        layout,
        showQueue: raw.showQueue !== false,
    };
}

function loadConfig(): MusicCardConfig {
    try {
        return normalizeConfig(JSON.parse(localStorage.getItem(CONFIG_KEY) || "null"));
    } catch {
        return {...DEFAULT_CONFIG, files: []};
    }
}

let config: MusicCardConfig = loadConfig();

function saveConfig(next: MusicCardConfig): void {
    config = normalizeConfig(next);
    try {
        localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
    } catch {
        // ignore
    }
}

function defaultState(): MusicCardState {
    return {volume: 0.8, muted: false, repeat: "off", shuffle: false, lastPath: "", position: 0};
}

function loadState(): MusicCardState {
    try {
        const raw = JSON.parse(localStorage.getItem(STATE_KEY) || "null");
        if (!raw || typeof raw !== "object") return defaultState();
        const volume = Number(raw.volume);
        const position = Number(raw.position);
        return {
            volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0.8,
            muted: raw.muted === true,
            repeat: raw.repeat === "all" || raw.repeat === "one" ? raw.repeat : "off",
            shuffle: raw.shuffle === true,
            lastPath: typeof raw.lastPath === "string" ? raw.lastPath : "",
            position: Number.isFinite(position) && position >= 0 ? position : 0,
        };
    } catch {
        return defaultState();
    }
}

let state: MusicCardState = loadState();

function saveState(): void {
    try {
        localStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch {
        // ignore
    }
}

let audio: HTMLAudioElement | null = null;
let audioBound = false;
let objectUrl = "";
let loadToken = 0;
let currentTrack: AudioTrack | null = null;
let queue: AudioTrack[] = [];
let tracks: AudioTrack[] = [];
let tracksKey = "";
let tracksLoading = false;
let tracksError = "";
let activeAlbum = "";
let statusText = "";
let shufflePlayed = new Set<string>();
let lastStateSave = 0;

function baseName(path: string): string {
    const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return i >= 0 ? path.slice(i + 1) : path;
}

function dirName(path: string): string {
    const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return i > 0 ? path.slice(0, i) : "";
}

function displayName(path: string): string {
    return baseName(path).replace(/\.[a-z0-9]+$/i, "") || baseName(path);
}

function fmtTime(sec: number): string {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function configKey(cfg: MusicCardConfig): string {
    return `${cfg.source}|${cfg.folder}|${cfg.includeSubfolders ? 1 : 0}|${cfg.files.join("|")}`;
}

function sortTracks(list: AudioTrack[]): AudioTrack[] {
    return list.slice().sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", {numeric: true, sensitivity: "base"}));
}

async function scanFolderTracks(folder: string, includeSubfolders: boolean): Promise<AudioTrack[]> {
    const root = folder.replace(/\/+$/, "");
    if (!root) return [];
    const out: AudioTrack[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
        if (out.length >= MAX_SCAN) return;
        if (!includeSubfolders && depth > 0) return;
        if (depth > 8) return;
        let entries: Awaited<ReturnType<typeof readDir>>;
        try {
            entries = await readDir(dir);
        } catch {
            return;
        }
        for (const ent of entries) {
            if (out.length >= MAX_SCAN) break;
            if (!ent?.name || ent.name.startsWith(".")) continue;
            const full = `${dir.replace(/[/\\]$/, "")}/${ent.name}`;
            if (ent.isDir) {
                if (includeSubfolders) await walk(full, depth + 1);
                continue;
            }
            if (!isAudioTrackPath(full)) continue;
            const ext = /\.([a-z0-9]+)$/i.exec(full)?.[1]?.toLowerCase() || "";
            out.push({
                path: full,
                name: baseName(full),
                dir: dirName(full),
                ext,
                size: Number((ent as any).size) || 0,
                updated: 0,
            });
        }
    };
    await walk(root, 0);
    return sortTracks(out);
}

function listTracks(files: string[]): AudioTrack[] {
    const out: AudioTrack[] = [];
    for (const raw of files) {
        const path = raw.trim().replace(/\\/g, "/");
        if (!path || !isAudioTrackPath(path)) continue;
        out.push({
            path,
            name: baseName(path),
            dir: dirName(path),
            ext: /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() || "",
            size: 0,
            updated: 0,
        });
    }
    return out;
}

async function loadTracks(force = false): Promise<void> {
    const key = configKey(config);
    if (!force && tracksLoading) return;
    if (!force && key === tracksKey && tracks.length) return;
    if (!force && key === tracksKey && !tracksLoading && tracksError === "" && tracksKey !== "") return;
    // 换了音乐来源：未播放时清掉上一来源的当前曲目
    if (key !== tracksKey && (!audio || audio.paused)) {
        currentTrack = null;
        queue = [];
        statusText = "";
    }
    tracksKey = key;
    tracksLoading = true;
    tracksError = "";
    activeAlbum = "";
    statusText = "";
    rerenderAllMusicCards();
    try {
        if (config.source === "list") {
            tracks = listTracks(config.files);
        } else {
            tracks = await scanFolderTracks(config.folder, config.includeSubfolders);
        }
        if (tracksKey !== key) return;
    } catch (e) {
        tracks = [];
        tracksError = `扫描失败：${(e as Error)?.message || e}`;
    } finally {
        if (tracksKey === key) tracksLoading = false;
    }
    restoreLastTrack();
    rerenderAllMusicCards();
    syncMusicCardDOM();
}

function restoreLastTrack(): void {
    if (currentTrack || !state.lastPath) return;
    const found = tracks.find(t => t.path === state.lastPath);
    if (found) {
        currentTrack = found;
        queue = [];
    }
}

function relativeDir(track: AudioTrack): string {
    const root = config.folder.replace(/\/+$/, "");
    if (config.source !== "folder" || !root) return "";
    const prefix = `${root}/`;
    if (!track.path.startsWith(prefix)) return "";
    const rel = track.path.slice(prefix.length);
    const i = rel.lastIndexOf("/");
    return i >= 0 ? rel.slice(0, i) : "";
}

function albumGroups(): {albums: Map<string, AudioTrack[]>; loose: AudioTrack[]} {
    const albums = new Map<string, AudioTrack[]>();
    const loose: AudioTrack[] = [];
    for (const t of tracks) {
        const rel = relativeDir(t);
        if (!rel) {
            loose.push(t);
            continue;
        }
        const list = albums.get(rel) || [];
        list.push(t);
        albums.set(rel, list);
    }
    return {albums, loose};
}

function albumsMode(): boolean {
    return config.source === "folder" && config.showAlbums && config.includeSubfolders;
}

function viewTracks(): AudioTrack[] {
    if (!albumsMode()) return tracks;
    const {albums, loose} = albumGroups();
    if (activeAlbum) return albums.get(activeAlbum) || [];
    return loose.length ? loose : tracks;
}

function queueForTrack(track: AudioTrack): AudioTrack[] {
    if (!albumsMode()) return tracks;
    const rel = relativeDir(track);
    if (rel) {
        const list = albumGroups().albums.get(rel);
        if (list?.length) return list;
    }
    const {loose} = albumGroups();
    if (loose.some(t => t.path === track.path) && loose.length) return loose;
    return tracks;
}

function ensureAudio(): HTMLAudioElement {
    if (audio) return audio;
    audio = document.createElement("audio");
    audio.preload = "metadata";
    audio.volume = state.volume;
    audio.muted = state.muted;
    audio.addEventListener("timeupdate", () => {
        if (!audio) return;
        const now = Date.now();
        if (now - lastStateSave > 900) {
            lastStateSave = now;
            if (currentTrack && audio.src) {
                state.lastPath = currentTrack.path;
                state.position = audio.currentTime || 0;
                saveState();
            }
        }
        syncMusicCardDOM();
    });
    audio.addEventListener("loadedmetadata", () => syncMusicCardDOM());
    audio.addEventListener("durationchange", () => syncMusicCardDOM());
    audio.addEventListener("play", () => {
        statusText = "";
        syncMusicCardDOM();
    });
    audio.addEventListener("pause", () => {
        if (currentTrack && audio?.src) {
            state.lastPath = currentTrack.path;
            state.position = audio.currentTime || 0;
            saveState();
        }
        syncMusicCardDOM();
    });
    audio.addEventListener("ended", () => {
        if (state.repeat === "one" && audio) {
            audio.currentTime = 0;
            void audio.play().catch(() => undefined);
            return;
        }
        nextTrack(true);
    });
    audio.addEventListener("error", () => {
        if (audio?.src) {
            statusText = "音频加载失败";
            syncMusicCardDOM();
        }
    });
    if (!audioBound) {
        audioBound = true;
        window.addEventListener(PLAY_EVENT, (ev) => {
            if ((ev as CustomEvent).detail !== "card") {
                try { audio?.pause(); } catch { /* ignore */ }
            }
        });
        window.addEventListener("beforeunload", () => {
            if (audio && currentTrack && audio.src) {
                state.lastPath = currentTrack.path;
                state.position = audio.currentTime || 0;
                saveState();
            }
        });
    }
    return audio;
}

function waitForMetadata(el: HTMLAudioElement, timeoutMs = 10000): Promise<void> {
    if (el.readyState >= 1) return Promise.resolve();
    return new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
            if (done) return;
            done = true;
            el.removeEventListener("loadedmetadata", finish);
            el.removeEventListener("error", finish);
            window.clearTimeout(timer);
            resolve();
        };
        const timer = window.setTimeout(finish, timeoutMs);
        el.addEventListener("loadedmetadata", finish);
        el.addEventListener("error", finish);
    });
}

function stopPlaybackOnly(): void {
    if (!audio) return;
    try {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
    } catch {
        // ignore
    }
    if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = "";
    }
}

async function playTrack(track: AudioTrack, list?: AudioTrack[]): Promise<void> {
    const nextQueue = list?.length ? list : queueForTrack(track);
    queue = nextQueue.length ? nextQueue : [track];
    const same = currentTrack?.path === track.path && !!audio && !!audio.src;
    if (same && audio) {
        if (audio.paused) {
            window.dispatchEvent(new CustomEvent(PLAY_EVENT, {detail: "card"}));
            try { await audio.play(); statusText = ""; } catch (e) { statusText = `播放失败：${(e as Error)?.message || e}`; }
        }
        syncMusicCardDOM();
        return;
    }
    currentTrack = track;
    shufflePlayed = new Set();
    const token = ++loadToken;
    statusText = `正在打开 ${displayName(track.path)}…`;
    syncMusicCardDOM();
    try {
        const buf = await readBinaryFile(track.path);
        if (token !== loadToken) return;
        const el = ensureAudio();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        const blob = new Blob([buf], {type: getMediaMime(track.path)});
        objectUrl = URL.createObjectURL(blob);
        el.src = objectUrl;
        el.volume = state.volume;
        el.muted = state.muted;
        el.loop = false;
        window.dispatchEvent(new CustomEvent(PLAY_EVENT, {detail: "card"}));
        await waitForMetadata(el);
        if (token !== loadToken) return;
        const resume = state.lastPath === track.path ? state.position : 0;
        if (resume > 0.5 && Number.isFinite(el.duration) && resume < el.duration - 0.5) {
            try { el.currentTime = resume; } catch { /* ignore */ }
        }
        state.lastPath = track.path;
        await el.play();
        statusText = "";
    } catch (e) {
        if (token === loadToken) statusText = `播放失败：${(e as Error)?.message || e}`;
    }
    syncMusicCardDOM();
}

function togglePlay(): void {
    if (audio && audio.src && currentTrack) {
        if (audio.paused) {
            window.dispatchEvent(new CustomEvent(PLAY_EVENT, {detail: "card"}));
            void audio.play().catch((e) => {
                statusText = `播放失败：${(e as Error)?.message || e}`;
                syncMusicCardDOM();
            });
        } else {
            audio.pause();
        }
        return;
    }
    if (!currentTrack) {
        const list = viewTracks();
        const first = list[0] || tracks[0];
        if (first) void playTrack(first, queueForTrack(first));
        else showMessage("没有可播放的音频：请先在设置里选择音乐文件夹或添加音频文件", 3000, "info");
        return;
    }
    void playTrack(currentTrack, queue.length ? queue : queueForTrack(currentTrack));
}

function nextTrack(auto = false): void {
    const list = queue.length ? queue : viewTracks();
    if (!list.length) return;
    if (state.repeat === "one" && auto && audio) {
        audio.currentTime = 0;
        void audio.play().catch(() => undefined);
        return;
    }
    const curPath = currentTrack?.path || "";
    if (state.shuffle && list.length > 1) {
        if (curPath) shufflePlayed.add(curPath);
        if (auto && state.repeat === "off" && shufflePlayed.size >= list.length) {
            if (audio) {
                try { audio.pause(); audio.currentTime = 0; } catch { /* ignore */ }
            }
            statusText = "队列已播放完";
            syncMusicCardDOM();
            return;
        }
        const used = state.repeat === "off" ? shufflePlayed : new Set<string>();
        const pool = list.filter(t => t.path !== curPath && !used.has(t.path));
        const candidates = pool.length ? pool : list.filter(t => t.path !== curPath);
        const pick = candidates[Math.floor(Math.random() * candidates.length)] || list[0];
        void playTrack(pick, list);
        return;
    }
    const idx = list.findIndex(t => t.path === curPath);
    let nextIdx = idx + 1;
    if (idx < 0) nextIdx = 0;
    if (nextIdx >= list.length) {
        if (state.repeat === "all") nextIdx = 0;
        else {
            if (auto && audio) {
                try { audio.pause(); audio.currentTime = 0; } catch { /* ignore */ }
                statusText = "队列已播放完";
                syncMusicCardDOM();
            }
            return;
        }
    }
    void playTrack(list[nextIdx], list);
}

function prevTrack(): void {
    if (audio && audio.currentTime > 3) {
        try { audio.currentTime = 0; } catch { /* ignore */ }
        syncMusicCardDOM();
        return;
    }
    const list = queue.length ? queue : viewTracks();
    if (!list.length) return;
    const idx = list.findIndex(t => t.path === currentTrack?.path);
    if (idx <= 0) {
        if (state.repeat === "all" && idx === 0) void playTrack(list[list.length - 1], list);
        else if (idx < 0) void playTrack(list[0], list);
        return;
    }
    void playTrack(list[idx - 1], list);
}

function cycleRepeat(): void {
    state.repeat = state.repeat === "off" ? "all" : state.repeat === "all" ? "one" : "off";
    saveState();
    syncMusicCardDOM();
}

function toggleShuffle(): void {
    state.shuffle = !state.shuffle;
    shufflePlayed = new Set();
    saveState();
    syncMusicCardDOM();
}

function setVolume(v: number): void {
    state.volume = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0.8));
    if (state.volume > 0) state.muted = false;
    if (audio) {
        audio.volume = state.volume;
        audio.muted = state.muted;
    }
    saveState();
    syncMusicCardDOM();
}

function toggleMute(): void {
    state.muted = !state.muted;
    if (audio) audio.muted = state.muted;
    saveState();
    syncMusicCardDOM();
}

function seekTo(value: number): void {
    if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const sec = Math.max(0, Math.min(audio.duration, (value / 1000) * audio.duration));
    try {
        audio.currentTime = sec;
        state.position = sec;
        state.lastPath = currentTrack?.path || state.lastPath;
        saveState();
    } catch {
        // ignore
    }
    syncMusicCardDOM();
}

function currentLabel(): string {
    if (currentTrack) return displayName(currentTrack.path);
    return "未在播放";
}

function currentSubLabel(): string {
    if (!currentTrack) {
        if (config.source === "folder") return config.folder ? (config.folder.split("/").filter(Boolean).pop() || config.folder) : "未选择音乐文件夹";
        return config.files.length ? `播放列表 · ${config.files.length} 首` : "播放列表为空";
    }
    const rel = relativeDir(currentTrack);
    const dir = rel || dirName(currentTrack.path).split("/").filter(Boolean).pop() || "";
    return dir ? `${dir} · ${currentTrack.ext.toUpperCase()}` : currentTrack.ext.toUpperCase();
}

function sourceSummary(): string {
    if (config.source === "folder") {
        const name = config.folder ? (config.folder.split("/").filter(Boolean).pop() || config.folder) : "未选择文件夹";
        return `文件夹：${name} · ${tracks.length} 首${config.includeSubfolders ? "（含子文件夹）" : ""}`;
    }
    return `文件列表 · ${tracks.length} 首`;
}

function albumName(key: string): string {
    return key.split("/").filter(Boolean).pop() || key;
}

function trackAlbumLabel(t: AudioTrack): string {
    if (config.source === "folder") {
        const rel = relativeDir(t);
        if (rel) return rel;
        return "散曲";
    }
    return dirName(t.path);
}

function trackRowHTML(t: AudioTrack, index: number, activePath: string): string {
    const on = t.path === activePath;
    const playing = on && !!audio && !audio.paused;
    return `<button type="button" class="syfe-music__row${on ? " is-on" : ""}" data-extra-action="music-track" data-path="${esc(t.path)}" title="${esc(t.path)}">
        <span class="syfe-music__rowidx">${playing ? "♪" : index + 1}</span>
        <span class="syfe-music__rowmeta">
            <span class="syfe-music__rowname">${esc(displayName(t.path))}</span>
            <span class="syfe-music__rowsub">${esc(trackAlbumLabel(t))}</span>
        </span>
    </button>`;
}

function queueHTML(): string {
    if (tracksLoading) return `<div class="syfe-start__dash-empty">扫描音乐文件…</div>`;
    if (tracksError) return `<div class="syfe-start__dash-empty">${esc(tracksError)}</div>`;
    const hasSource = config.source === "folder" ? !!config.folder : config.files.length > 0;
    if (!hasSource) {
        return `<div class="syfe-music__empty">
            <div>还没有选择音乐来源</div>
            <div class="syfe-music__emptyacts">
                ${config.source === "folder" ? `<button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="music-pick-folder">选择文件夹</button>` : ""}
                <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="music-settings">设置</button>
            </div>
        </div>`;
    }
    if (!tracks.length) {
        return `<div class="syfe-music__empty">
            <div>没有找到音频文件（mp3 / m4a / flac / wav / ogg / aac / opus）</div>
            <div class="syfe-music__emptyacts">
                <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="music-rescan">重新扫描</button>
                <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="music-settings">设置</button>
            </div>
        </div>`;
    }
    const activePath = currentTrack?.path || "";
    if (albumsMode()) {
        const {albums, loose} = albumGroups();
        if (activeAlbum && albums.has(activeAlbum)) {
            const list = albums.get(activeAlbum) || [];
            const rows = list.slice(0, MAX_QUEUE_ROWS).map((t, i) => trackRowHTML(t, i, activePath)).join("");
            return `<div class="syfe-music__queuehead">
                    <button type="button" class="syfe-music__crumb" data-extra-action="music-album-back">‹ 专辑</button>
                    <b>${esc(albumName(activeAlbum))}</b><span>${list.length} 首</span>
                </div>
                <div class="syfe-music__rows">${rows}${list.length > MAX_QUEUE_ROWS ? `<div class="syfe-music__more">还有 ${list.length - MAX_QUEUE_ROWS} 首未显示</div>` : ""}</div>`;
        }
        const albumRows = [...albums.entries()].map(([key, list]) =>
            `<button type="button" class="syfe-music__album" data-extra-action="music-album" data-album="${esc(key)}" title="${esc(key)}">
                <span class="syfe-music__albumname">▸ ${esc(albumName(key))}</span>
                <span class="syfe-music__albumcount">${list.length} 首</span>
            </button>`).join("");
        const looseRows = loose.length
            ? `<div class="syfe-music__grouphead">散曲 <span>${loose.length}</span></div>
               <div class="syfe-music__rows">${loose.slice(0, MAX_QUEUE_ROWS).map((t, i) => trackRowHTML(t, i, activePath)).join("")}</div>`
            : "";
        if (!albums.size && !loose.length) return `<div class="syfe-start__dash-empty">没有可显示的音频</div>`;
        return `<div class="syfe-music__albums">${albumRows}</div>${looseRows}`;
    }
    const rows = tracks.slice(0, MAX_QUEUE_ROWS).map((t, i) => trackRowHTML(t, i, activePath)).join("");
    return `<div class="syfe-music__rows">${rows}${tracks.length > MAX_QUEUE_ROWS ? `<div class="syfe-music__more">还有 ${tracks.length - MAX_QUEUE_ROWS} 首未显示</div>` : ""}</div>`;
}

export function musicCardHTML(): string {
    if (tracksKey !== configKey(config) && !tracksLoading) {
        // 首次渲染先放扫描占位，由 refreshHearthExtraCards / 这里的延时任务异步加载
        window.setTimeout(() => { void loadTracks(); }, 0);
    }
    restoreLastTrack();
    const layout = config.layout;
    const curPath = currentTrack?.path || "";
    const playbackLabel = audio && audio.src && !audio.paused ? "暂停" : "播放";
    return `<div class="syfe-music" data-music-card data-music-layout="${esc(layout)}">
        <div class="syfe-music__art" aria-hidden="true">
            <div class="syfe-music__disc"><span class="syfe-music__note">♪</span></div>
        </div>
        <div class="syfe-music__main">
            <div class="syfe-music__now">
                <div class="syfe-music__title" data-music-title title="${esc(currentTrack?.path || "")}">${esc(currentLabel())}</div>
                <div class="syfe-music__sub" data-music-sub>${esc(currentSubLabel())}</div>
            </div>
            <div class="syfe-music__seekrow">
                <span class="syfe-music__time" data-music-ctime>0:00</span>
                <input type="range" class="syfe-music__seek" data-extra-field="musicSeek" min="0" max="1000" step="1" value="0" aria-label="播放进度" />
                <span class="syfe-music__time" data-music-dtime>0:00</span>
            </div>
            <div class="syfe-music__transport">
                <button type="button" class="syfe-music__btn syfe-music__btn--small${state.shuffle ? " is-active" : ""}" data-extra-action="music-shuffle" title="随机播放">⤨</button>
                <button type="button" class="syfe-music__btn" data-extra-action="music-prev" title="上一首">⏮</button>
                <button type="button" class="syfe-music__btn syfe-music__btn--play" data-extra-action="music-play" title="${playbackLabel}">${playbackLabel === "暂停" ? "❚❚" : "▶"}</button>
                <button type="button" class="syfe-music__btn" data-extra-action="music-next" title="下一首">⏭</button>
                <button type="button" class="syfe-music__btn syfe-music__btn--small${state.repeat !== "off" ? " is-active" : ""}" data-extra-action="music-repeat" title="${state.repeat === "one" ? "单曲循环" : state.repeat === "all" ? "列表循环" : "不循环"}">${state.repeat === "one" ? "🔂" : "↻"}</button>
                <span class="fn__flex-1"></span>
                <button type="button" class="syfe-music__btn syfe-music__btn--small" data-extra-action="music-mute" title="${state.muted || state.volume === 0 ? "取消静音" : "静音"}">${state.muted || state.volume === 0 ? "🔇" : "🔊"}</button>
                <input type="range" class="syfe-music__volume" data-extra-field="musicVolume" min="0" max="100" step="1" value="${Math.round(state.volume * 100)}" aria-label="音量" />
            </div>
            <div class="syfe-music__status" data-music-status>${esc(statusText || sourceSummary())}</div>
        </div>
        ${config.showQueue ? `<div class="syfe-music__queue" data-music-queue>${queueHTML()}</div>` : ""}
        <div class="syfe-music__foot">
            <span class="syfe-music__footinfo" title="${esc(config.folder || config.files.join("\n"))}">${config.source === "folder" ? esc(config.folder || "未选择文件夹") : `${config.files.length} 个文件`}</span>
            <span class="fn__flex-1"></span>
            <button type="button" class="syfe-music__link" data-extra-action="music-rescan" title="重新扫描音乐文件">扫描</button>
            <button type="button" class="syfe-music__link" data-extra-action="music-library" title="打开音乐库（含歌词 / 搜索 / 收藏）">音乐库</button>
            <button type="button" class="syfe-music__link" data-extra-action="music-settings" title="音乐卡片设置">设置</button>
        </div>
    </div>`;
}

function rerenderAllMusicCards(): void {
    if (typeof document === "undefined") return;
    const cards = document.querySelectorAll<HTMLElement>("[data-music-card]");
    cards.forEach(card => {
        if (!card.isConnected) return;
        // 保留外层容器,只替换内部结构
        const tmp = document.createElement("div");
        tmp.innerHTML = musicCardHTML();
        const next = tmp.firstElementChild as HTMLElement | null;
        if (next) card.replaceWith(next);
    });
}

export function syncMusicCardDOM(): void {
    if (typeof document === "undefined") return;
    const cards = document.querySelectorAll<HTMLElement>("[data-music-card]");
    if (!cards.length) return;
    const playing = !!audio && !!audio.src && !audio.paused;
    const dur = audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    const cur = audio ? (Number.isFinite(audio.currentTime) ? audio.currentTime : 0) : 0;
    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    cards.forEach(card => {
        card.classList.toggle("is-playing", playing);
        card.style.setProperty("--music-progress", `${pct}%`);
        card.dataset.musicLayout = config.layout;
        const title = card.querySelector("[data-music-title]") as HTMLElement | null;
        if (title) {
            title.textContent = currentLabel();
            title.title = currentTrack?.path || "";
        }
        const sub = card.querySelector("[data-music-sub]") as HTMLElement | null;
        if (sub) sub.textContent = currentSubLabel();
        const ctime = card.querySelector("[data-music-ctime]") as HTMLElement | null;
        if (ctime) ctime.textContent = fmtTime(cur);
        const dtime = card.querySelector("[data-music-dtime]") as HTMLElement | null;
        if (dtime) dtime.textContent = fmtTime(dur);
        const seek = card.querySelector("[data-extra-field='musicSeek']") as HTMLInputElement | null;
        if (seek && document.activeElement !== seek) seek.value = String(Math.round(pct * 10));
        const vol = card.querySelector("[data-extra-field='musicVolume']") as HTMLInputElement | null;
        if (vol && document.activeElement !== vol) vol.value = String(Math.round(state.volume * 100));
        const play = card.querySelector("[data-extra-action='music-play']") as HTMLElement | null;
        if (play) {
            play.textContent = playing ? "❚❚" : "▶";
            play.title = playing ? "暂停" : "播放";
        }
        const shuffle = card.querySelector("[data-extra-action='music-shuffle']") as HTMLElement | null;
        if (shuffle) shuffle.classList.toggle("is-active", state.shuffle);
        const repeat = card.querySelector("[data-extra-action='music-repeat']") as HTMLElement | null;
        if (repeat) {
            repeat.textContent = state.repeat === "one" ? "🔂" : "↻";
            repeat.classList.toggle("is-active", state.repeat !== "off");
            repeat.title = state.repeat === "one" ? "单曲循环" : state.repeat === "all" ? "列表循环" : "不循环";
        }
        const mute = card.querySelector("[data-extra-action='music-mute']") as HTMLElement | null;
        if (mute) {
            mute.textContent = state.muted || state.volume === 0 ? "🔇" : "🔊";
            mute.title = state.muted || state.volume === 0 ? "取消静音" : "静音";
        }
        const status = card.querySelector("[data-music-status]") as HTMLElement | null;
        if (status) status.textContent = statusText || sourceSummary();
        const curPath = currentTrack?.path || "";
        card.querySelectorAll<HTMLElement>(".syfe-music__row[data-path]").forEach((row, index) => {
            const on = row.dataset.path === curPath;
            row.classList.toggle("is-on", on);
            const idx = row.querySelector(".syfe-music__rowidx") as HTMLElement | null;
            if (idx) idx.textContent = on && playing ? "♪" : String(index + 1);
        });
    });
}

export async function refreshMusicCard(force = false): Promise<void> {
    config = loadConfig();
    restoreLastTrack();
    await loadTracks(force);
    syncMusicCardDOM();
}

export function handleMusicCardClick(e: MouseEvent, plugin?: any): boolean {
    const el = (e.target as HTMLElement)?.closest?.("[data-extra-action]") as HTMLElement | null;
    if (!el) return false;
    const action = el.dataset.extraAction || "";
    if (!action.startsWith("music-")) return false;
    e.preventDefault();
    if (action === "music-play") {
        togglePlay();
    } else if (action === "music-next") {
        nextTrack(false);
    } else if (action === "music-prev") {
        prevTrack();
    } else if (action === "music-shuffle") {
        toggleShuffle();
    } else if (action === "music-repeat") {
        cycleRepeat();
    } else if (action === "music-mute") {
        toggleMute();
    } else if (action === "music-track") {
        const path = el.dataset.path || "";
        const track = tracks.find(t => t.path === path) || (currentTrack?.path === path ? currentTrack : undefined);
        if (track) void playTrack(track, queueForTrack(track));
    } else if (action === "music-album") {
        activeAlbum = el.dataset.album || "";
        rerenderAllMusicCards();
        syncMusicCardDOM();
    } else if (action === "music-album-back") {
        activeAlbum = "";
        rerenderAllMusicCards();
        syncMusicCardDOM();
    } else if (action === "music-rescan") {
        void loadTracks(true);
    } else if (action === "music-settings") {
        openMusicCardSettings();
    } else if (action === "music-library") {
        void refreshMusicCard();
        openMusicPlayer(plugin);
    } else if (action === "music-pick-folder") {
        const start = config.folder && config.folder.startsWith("/") ? config.folder : "/data";
        openFilePicker({
            rootPath: start,
            allowDir: true,
            onPick(path, isDir) {
                if (!isDir) {
                    showMessage("请选择音乐文件夹", 2600, "info");
                    return;
                }
                saveConfig({...config, folder: path});
                void loadTracks(true);
            },
        });
    } else {
        return false;
    }
    return true;
}

export function handleMusicCardInput(target: HTMLElement): boolean {
    const field = target as HTMLInputElement;
    if (!field?.dataset?.extraField) return false;
    if (field.dataset.extraField === "musicSeek") {
        seekTo(Number(field.value) || 0);
        return true;
    }
    if (field.dataset.extraField === "musicVolume") {
        setVolume((Number(field.value) || 0) / 100);
        return true;
    }
    return false;
}

export function openMusicCardSettings(): void {
    const cfg = {...config, files: config.files.slice()};
    const dlg = new Dialog({
        title: "音乐卡片设置",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-music-set">
            <div class="syfe-music-set__row">
                <label class="syfe-music-set__lbl">音乐来源</label>
                <select class="b3-select fn__block" id="syfe-music-set-source">
                    <option value="folder"${cfg.source === "folder" ? " selected" : ""}>文件夹（扫描该文件夹里的音频）</option>
                    <option value="list"${cfg.source === "list" ? " selected" : ""}>文件列表（手动添加的音频文件）</option>
                </select>
            </div>
            <div class="syfe-music-set__row" data-music-set-folder>
                <label class="syfe-music-set__lbl">音乐文件夹</label>
                <div class="syfe-music-set__inline">
                    <input class="b3-text-field fn__flex-1" id="syfe-music-set-folder" value="${esc(cfg.folder)}" placeholder="/data/music 或挂载目录路径" />
                    <button type="button" class="b3-button b3-button--outline" id="syfe-music-set-pick-folder">选择…</button>
                </div>
                <label class="syfe-music-set__check"><input type="checkbox" id="syfe-music-set-sub"${cfg.includeSubfolders ? " checked" : ""}/> 包含子文件夹</label>
                <label class="syfe-music-set__check"><input type="checkbox" id="syfe-music-set-albums"${cfg.showAlbums ? " checked" : ""}/> 子文件夹按专辑显示（折叠，一首歌按所在专辑作为播放队列）</label>
            </div>
            <div class="syfe-music-set__row" data-music-set-list>
                <label class="syfe-music-set__lbl">音频文件（每行一个路径）</label>
                <textarea class="b3-text-field fn__block" id="syfe-music-set-files" rows="5" placeholder="/data/assets/a.mp3">${esc(cfg.files.join("\n"))}</textarea>
                <button type="button" class="b3-button b3-button--outline" id="syfe-music-set-pick-file">添加音频文件…</button>
            </div>
            <div class="syfe-music-set__row">
                <label class="syfe-music-set__lbl">卡片布局</label>
                <select class="b3-select fn__block" id="syfe-music-set-layout">
                    <option value="classic"${cfg.layout === "classic" ? " selected" : ""}>经典（唱片 + 控制条 + 队列）</option>
                    <option value="medium"${cfg.layout === "medium" ? " selected" : ""}>中等（方形唱片在左，适合宽卡片）</option>
                    <option value="full"${cfg.layout === "full" ? " selected" : ""}>整幅唱片（唱片作背景，控制条叠在下方）</option>
                    <option value="large"${cfg.layout === "large" ? " selected" : ""}>大唱片（左侧大唱片，右侧控制条与队列）</option>
                </select>
            </div>
            <label class="syfe-music-set__check"><input type="checkbox" id="syfe-music-set-queue"${cfg.showQueue ? " checked" : ""}/> 显示播放队列 / 专辑列表</label>
            <div class="syfe-music-set__hint">播放使用思源内置音频元素：格式支持取决于平台（mp3 / m4a / flac / wav / ogg / opus）。音乐卡片与「音乐库」共用音频文件，但各自播放时另一个会自动暂停。</div>
            <div class="syfe-music-set__foot">
                <button type="button" class="b3-button b3-button--cancel" id="syfe-music-set-cancel">取消</button>
                <button type="button" class="b3-button b3-button--text" id="syfe-music-set-save">保存</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const sourceSel = root.querySelector("#syfe-music-set-source") as HTMLSelectElement;
    const folderRow = root.querySelector("[data-music-set-folder]") as HTMLElement;
    const listRow = root.querySelector("[data-music-set-list]") as HTMLElement;
    const folderInput = root.querySelector("#syfe-music-set-folder") as HTMLInputElement;
    const filesTA = root.querySelector("#syfe-music-set-files") as HTMLTextAreaElement;
    const syncRows = (): void => {
        const isFolder = sourceSel.value !== "list";
        folderRow.style.display = isFolder ? "" : "none";
        listRow.style.display = isFolder ? "none" : "";
    };
    sourceSel.addEventListener("change", syncRows);
    syncRows();
    root.querySelector("#syfe-music-set-pick-folder")?.addEventListener("click", () => {
        openFilePicker({
            rootPath: folderInput.value.trim() || "/data",
            allowDir: true,
            onPick(path, isDir) {
                if (!isDir) {
                    showMessage("请选择一个文件夹", 2400, "info");
                    return;
                }
                folderInput.value = path;
            },
        });
    });
    root.querySelector("#syfe-music-set-pick-file")?.addEventListener("click", () => {
        openFilePicker({
            rootPath: folderInput.value.trim() || "/data",
            allowDir: false,
            onPick(path) {
                const cur = filesTA.value.trim();
                if (!cur.split(/\r?\n/).includes(path)) filesTA.value = cur ? `${cur}\n${path}` : path;
            },
        });
    });
    root.querySelector("#syfe-music-set-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-music-set-save")?.addEventListener("click", () => {
        const next: MusicCardConfig = {
            source: sourceSel.value === "list" ? "list" : "folder",
            folder: folderInput.value.trim().replace(/\\/g, "/").replace(/\/+$/, ""),
            includeSubfolders: (root.querySelector("#syfe-music-set-sub") as HTMLInputElement).checked,
            showAlbums: (root.querySelector("#syfe-music-set-albums") as HTMLInputElement).checked,
            files: filesTA.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean),
            layout: (root.querySelector("#syfe-music-set-layout") as HTMLSelectElement).value as MusicCardLayout,
            showQueue: (root.querySelector("#syfe-music-set-queue") as HTMLInputElement).checked,
        };
        saveConfig(next);
        activeAlbum = "";
        dlg.destroy();
        void loadTracks(true);
    });
}

export function disposeMusicCard(): void {
    stopPlaybackOnly();
    currentTrack = null;
    queue = [];
    statusText = "";
}