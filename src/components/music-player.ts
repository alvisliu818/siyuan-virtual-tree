// 音乐库 + 常驻浮动播放器。
//
// 参考 Obsidian music-player 补齐:标签/封面/内嵌歌词解析(含逐字歌词)、
// 歌单(新建/重命名/删除/添加/移除)、按专辑与歌手分组、当前队列弹窗、
// 唱片视图、音乐文件夹过滤、自动播放与默认播放模式、键盘快捷键。
// 外部同名 .lrc/.srt/.vtt 歌词仍优先于内嵌歌词;pipeline 不联网、不改文件。
import {Dialog, showMessage} from "siyuan";
import {readBinaryFile} from "../api/file";
import {formatFileSize, getMediaMime} from "../constants";
import {basename, dirname} from "../utils/path";
import {
    AudioTrack,
    MusicPlayMode,
    MusicPlaylist,
    MusicPlayerState,
    MusicTrackMetadataCache,
    defaultMusicPlayerState,
    loadMusicPlayerState,
    saveMusicPlayerState,
    scanAudioTracks,
    trackInMusicFolder,
} from "../utils/audio-library";
import {AudioMetadata, lightweightMetadata, parseAudioMetadata} from "../utils/audio-metadata";
import {resolveAudioCover} from "../utils/audio-cover";
import {LoadedLyrics, activeLyricIndex, loadLyricsForAudio} from "../utils/lyrics";

type MusicTab = "all" | "fav" | "playlist" | "album" | "artist" | "queue";
type GroupKind = "album" | "artist";

const MODE_LABEL: Record<MusicPlayMode, string> = {
    order: "顺序",
    loop: "列表循环",
    one: "单曲循环",
    shuffle: "随机",
};
const MODE_ORDER: MusicPlayMode[] = ["order", "loop", "one", "shuffle"];
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
const MAX_RENDER_ROWS = 600;
const MAX_METADATA_ENRICH = 300;
const MAX_METADATA_CACHE = 500;

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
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

function trackDirLabel(t: AudioTrack): string {
    return t.dir || "/";
}

function newPlaylistId(): string {
    return `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

class MusicPlayerController {
    private plugin: any;
    private audio: HTMLAudioElement;
    private dialog: Dialog | null = null;
    private extraDialogs: Dialog[] = [];
    private dock: HTMLElement | null = null;
    private lyricsPanel: HTMLElement | null = null;
    private discPanel: HTMLElement | null = null;
    private lyrics: LoadedLyrics | null = null;
    private lyricIndex = -1;
    private tracks: AudioTrack[] = [];
    private queue: AudioTrack[] = [];
    private current: AudioTrack | null = null;
    private objectUrl = "";
    private state: MusicPlayerState = defaultMusicPlayerState();
    private stateReady: Promise<void>;
    private metadata = new Map<string, AudioMetadata>();
    private metadataLoaded = new Set<string>();
    private coverUrls = new Map<string, string>();
    private scanning = false;
    private rescanQueued = false;
    private enriching = false;
    private tab: MusicTab = "all";
    private groupFilter: {kind: GroupKind; value: string} | null = null;
    private selectedPlaylistId = "";
    private query = "";
    private saveTimer: number | undefined;
    private disposed = false;
    private onOtherPlay?: (ev: Event) => void;

    constructor(plugin: any) {
        this.plugin = plugin;
        this.audio = document.createElement("audio");
        this.audio.preload = "metadata";
        // 仪表盘音乐卡片开始播放时自动暂停音乐库，避免两个播放器同时出声
        this.onOtherPlay = (ev: Event) => {
            if ((ev as CustomEvent).detail !== "library") this.audio.pause();
        };
        window.addEventListener("syfe-music-other-play", this.onOtherPlay);
        this.audio.addEventListener("timeupdate", () => this.syncControls());
        this.audio.addEventListener("loadedmetadata", () => this.syncControls());
        this.audio.addEventListener("play", () => this.syncControls());
        this.audio.addEventListener("pause", () => this.syncControls());
        this.audio.addEventListener("ended", () => void this.onEnded());
        this.audio.addEventListener("error", () => {
            if (this.audio.src) this.setStatus("音频加载失败");
        });
        document.addEventListener("keydown", this.onKeydown);
        this.stateReady = this.loadState();
    }

    private onKeydown = (e: KeyboardEvent): void => {
        if (!this.current || !this.dock) return;
        const target = e.target as HTMLElement | null;
        if (target && typeof target.closest === "function" && target.closest("input,textarea,select,button,a,[contenteditable='true'],.protyle-wysiwyg")) return;
        const mod = e.ctrlKey || e.metaKey || e.altKey;
        if (mod) {
            if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
            if (e.code === "ArrowRight" || e.key === "n" || e.key === "N") {
                e.preventDefault();
                void this.playRelative(1);
            } else if (e.code === "ArrowLeft" || e.key === "p" || e.key === "P") {
                e.preventDefault();
                void this.playRelative(-1);
            }
            return;
        }
        if (e.code === "Space") {
            e.preventDefault();
            void this.togglePlay();
        } else if (e.code === "ArrowRight") {
            e.preventDefault();
            if (Number.isFinite(this.audio.duration)) this.audio.currentTime = Math.min(this.audio.duration, this.audio.currentTime + 5);
        } else if (e.code === "ArrowLeft") {
            e.preventDefault();
            this.audio.currentTime = Math.max(0, this.audio.currentTime - 5);
        } else if (e.code === "ArrowUp") {
            e.preventDefault();
            this.setVolume(this.state.volume + 0.05);
        } else if (e.code === "ArrowDown") {
            e.preventDefault();
            this.setVolume(this.state.volume - 0.05);
        } else if (e.key === "n" || e.key === "N") {
            e.preventDefault();
            void this.playRelative(1);
        } else if (e.key === "p" || e.key === "P") {
            e.preventDefault();
            void this.playRelative(-1);
        }
    };

    private async loadState(): Promise<void> {
        this.state = await loadMusicPlayerState(this.plugin);
        // 默认播放模式在启动/重新加载后生效，会话内可继续用模式按钮切换
        this.state.mode = this.state.defaultMode;
        this.audio.volume = this.state.volume;
        this.audio.playbackRate = this.state.rate;
        this.metadata.clear();
        this.metadataLoaded.clear();
        for (const [path, cache] of Object.entries(this.state.metadata || {})) {
            this.metadata.set(path, {...cache});
            this.metadataLoaded.add(path);
        }
        if (this.dock) this.syncControls();
        if (this.dialog) {
            this.loadSettingsForm();
            this.renderList();
        }
    }

    private persist(): void {
        if (this.disposed) return;
        if (this.saveTimer !== undefined) window.clearTimeout(this.saveTimer);
        this.saveTimer = window.setTimeout(() => {
            this.saveTimer = undefined;
            void saveMusicPlayerState(this.plugin, this.state);
        }, 400);
    }

    private persistMetadata(): void {
        const keys = [...this.metadata.keys()].slice(-MAX_METADATA_CACHE);
        const out: Record<string, MusicTrackMetadataCache> = {};
        for (const key of keys) {
            const light = lightweightMetadata(this.metadata.get(key) || {});
            if (Object.keys(light).length) out[key] = light;
        }
        this.state.metadata = out;
        this.persist();
    }

    private setStatus(text: string): void {
        const el = this.dialog?.element.querySelector("#syfe-musiclib-status") as HTMLElement | null;
        if (el) el.textContent = text;
    }

    private setVolume(v: number): void {
        this.state.volume = Math.min(1, Math.max(0, v));
        this.audio.volume = this.state.volume;
        this.persist();
        this.syncControls();
    }

    open(): void {
        if (this.disposed) return;
        if (this.dialog) {
            this.dialog.destroy();
            this.dialog = null;
        }
        this.buildDialog();
        this.renderList();
        void this.stateReady.then(() => {
            if (this.disposed || !this.dialog) return;
            this.renderList();
            if (this.tracks.length) this.updateCountStatus();
            if (!this.tracks.length && !this.scanning) void this.scan();
            else if (this.state.autoplayOnOpen && !this.current) void this.maybeAutoplay();
        });
    }

    private buildDialog(): void {
        const dlg = new Dialog({
            title: "音乐库 · 本地音频",
            width: "980px",
            height: "78vh",
            content: `<div class="syfe-musiclib">
    <div class="syfe-musiclib__head">
        <input id="syfe-musiclib-search" class="b3-text-field fn__flex-1" placeholder="搜索标题 / 歌手 / 专辑 / 文件名" />
        <div class="syfe-musiclib__tabs">
            <button class="b3-button b3-button--outline syfe-musiclib__tab syfe-musiclib__tab--on" data-tab="all">全部</button>
            <button class="b3-button b3-button--outline syfe-musiclib__tab" data-tab="fav">收藏</button>
            <button class="b3-button b3-button--outline syfe-musiclib__tab" data-tab="playlist">歌单</button>
            <button class="b3-button b3-button--outline syfe-musiclib__tab" data-tab="album">专辑</button>
            <button class="b3-button b3-button--outline syfe-musiclib__tab" data-tab="artist">艺术家</button>
            <button class="b3-button b3-button--outline syfe-musiclib__tab" data-tab="queue">队列</button>
        </div>
        <button class="b3-button b3-button--outline" id="syfe-musiclib-settings-btn" title="音乐库设置">设置</button>
        <button class="b3-button b3-button--outline" id="syfe-musiclib-rescan">重新扫描</button>
    </div>
    <div class="syfe-musiclib__settings" id="syfe-musiclib-settings" hidden>
        <div class="syfe-musiclib__setrow">
            <label for="syfe-musiclib-folder">音乐文件夹</label>
            <input id="syfe-musiclib-folder" class="b3-text-field fn__flex-1" placeholder="留空扫描全部；例如 /data/music 或文件夹名" />
            <button class="b3-button b3-button--outline" id="syfe-musiclib-folder-save">保存</button>
        </div>
        <div class="syfe-musiclib__setrow">
            <label><input type="checkbox" id="syfe-musiclib-autoplay" /> 打开音乐库时自动播放</label>
            <label>默认播放模式
                <select class="b3-select" id="syfe-musiclib-defaultmode">${MODE_ORDER.map(m => `<option value="${m}">${MODE_LABEL[m]}</option>`).join("")}</select>
            </label>
            <button class="b3-button b3-button--outline" id="syfe-musiclib-enrich">读取音频标签</button>
        </div>
        <div class="syfe-musiclib__setrow" id="syfe-musiclib-autoplay-path-row">
            <label for="syfe-musiclib-autoplay-path">自动播放曲目</label>
            <input id="syfe-musiclib-autoplay-path" class="b3-text-field fn__flex-1" placeholder="音频完整路径；留空或匹配不到时播放第一首" />
        </div>
        <div class="syfe-musiclib__sethint">读取 MP3(ID3v2/ID3v1)、FLAC、M4A 的标题、歌手、专辑、封面与内嵌歌词；外部同名 cover.* / 同名图片 / .lrc/.srt/.vtt 优先。</div>
    </div>
    <div class="syfe-musiclib__hint" id="syfe-musiclib-status">准备扫描…</div>
    <div class="syfe-musiclib__list" id="syfe-musiclib-list"></div>
    <div class="syfe-musiclib__foot">
        <span>点击行播放；播放后使用右下角浮动条控制，关闭此窗口不会停止播放。</span>
        <span id="syfe-musiclib-count"></span>
    </div>
</div>`,
        });
        this.dialog = dlg;
        const root = dlg.element;
        const search = root.querySelector("#syfe-musiclib-search") as HTMLInputElement;
        search.value = this.query;
        search.addEventListener("input", () => {
            this.query = search.value.trim();
            this.renderList();
        });
        root.querySelector("#syfe-musiclib-rescan")?.addEventListener("click", () => void this.scan());
        root.querySelector("#syfe-musiclib-settings-btn")?.addEventListener("click", () => {
            const panel = root.querySelector("#syfe-musiclib-settings") as HTMLElement | null;
            if (!panel) return;
            panel.hidden = !panel.hidden;
            this.loadSettingsForm();
        });
        root.querySelector("#syfe-musiclib-folder-save")?.addEventListener("click", () => this.saveMusicFolder());
        const folderInput = root.querySelector("#syfe-musiclib-folder") as HTMLInputElement | null;
        folderInput?.addEventListener("keydown", e => {
            if (e.key === "Enter") this.saveMusicFolder();
        });
        root.querySelector("#syfe-musiclib-autoplay")?.addEventListener("change", () => {
            const cb = root.querySelector("#syfe-musiclib-autoplay") as HTMLInputElement | null;
            this.state.autoplayOnOpen = !!cb?.checked;
            this.syncAutoplayPathVisibility();
            this.persist();
        });
        const autoplayPathInput = root.querySelector("#syfe-musiclib-autoplay-path") as HTMLInputElement | null;
        autoplayPathInput?.addEventListener("change", () => {
            this.state.autoPlayOpenTrackPath = autoplayPathInput.value.trim();
            autoplayPathInput.value = this.state.autoPlayOpenTrackPath;
            this.persist();
        });
        autoplayPathInput?.addEventListener("keydown", e => {
            if (e.key === "Enter") {
                this.state.autoPlayOpenTrackPath = autoplayPathInput.value.trim();
                autoplayPathInput.value = this.state.autoPlayOpenTrackPath;
                this.persist();
            }
        });
        root.querySelector("#syfe-musiclib-defaultmode")?.addEventListener("change", () => {
            const sel = root.querySelector("#syfe-musiclib-defaultmode") as HTMLSelectElement | null;
            const val = sel?.value as MusicPlayMode;
            if (MODE_ORDER.includes(val)) {
                this.state.defaultMode = val;
                this.state.mode = val;
                this.persist();
                this.syncControls();
            }
        });
        root.querySelector("#syfe-musiclib-enrich")?.addEventListener("click", () => void this.enrichAllMetadata());
        root.querySelectorAll<HTMLElement>("[data-tab]").forEach(btn => {
            btn.addEventListener("click", () => {
                const tab = btn.dataset.tab as MusicTab;
                if (!["all", "fav", "playlist", "album", "artist", "queue"].includes(tab)) return;
                this.tab = tab;
                this.groupFilter = null;
                if (tab === "playlist") this.ensurePlaylistSelection();
                if (tab === "album" || tab === "artist") void this.enrichAllMetadata();
                this.renderList();
            });
        });
        const list = root.querySelector("#syfe-musiclib-list") as HTMLElement;
        list.addEventListener("click", (e: MouseEvent) => this.onListClick(e));
        this.loadSettingsForm();
        this.updateTabButtons();
    }

    private loadSettingsForm(): void {
        const root = this.dialog?.element;
        if (!root) return;
        const folder = root.querySelector("#syfe-musiclib-folder") as HTMLInputElement | null;
        if (folder && document.activeElement !== folder) folder.value = this.state.musicFolder;
        const cb = root.querySelector("#syfe-musiclib-autoplay") as HTMLInputElement | null;
        if (cb) cb.checked = !!this.state.autoplayOnOpen;
        const autoplayPathInput = root.querySelector("#syfe-musiclib-autoplay-path") as HTMLInputElement | null;
        if (autoplayPathInput && document.activeElement !== autoplayPathInput) {
            autoplayPathInput.value = this.state.autoPlayOpenTrackPath || "";
        }
        this.syncAutoplayPathVisibility();
        const sel = root.querySelector("#syfe-musiclib-defaultmode") as HTMLSelectElement | null;
        if (sel) sel.value = this.state.defaultMode;
    }

    /** 参考 music-player：仅开启「打开时自动播放」时显示指定曲目输入框 */
    private syncAutoplayPathVisibility(): void {
        const row = this.dialog?.element.querySelector("#syfe-musiclib-autoplay-path-row") as HTMLElement | null;
        if (row) row.hidden = !this.state.autoplayOnOpen;
    }

    private saveMusicFolder(): void {
        const folder = this.dialog?.element.querySelector("#syfe-musiclib-folder") as HTMLInputElement | null;
        this.state.musicFolder = folder?.value.trim() || "";
        this.persist();
        this.groupFilter = null;
        this.renderList();
        this.updateCountStatus();
        showMessage(this.state.musicFolder ? "已保存音乐文件夹过滤" : "已恢复扫描全部音频", 2200, "info");
        void this.scan();
    }

    private updateCountStatus(): void {
        const total = this.folderTracks().length;
        if (!this.dialog) return;
        if (!this.tracks.length) {
            this.setStatus("没有找到音频文件（支持 mp3/wav/ogg/m4a/flac/aac 等）");
        } else if (this.state.musicFolder) {
            this.setStatus(`音乐文件夹「${this.state.musicFolder}」内找到 ${total} 首（共扫描 ${this.tracks.length} 首）`);
        } else {
            this.setStatus(`已找到 ${this.tracks.length} 首音频`);
        }
    }

    private folderTracks(): AudioTrack[] {
        return this.tracks.filter(t => trackInMusicFolder(t.path, this.state.musicFolder));
    }

    private metaFor(track: AudioTrack | string | null | undefined): AudioMetadata {
        if (!track) return {};
        const path = typeof track === "string" ? track : track.path;
        return this.metadata.get(path) || {};
    }

    private displayTitle(track: AudioTrack): string {
        return this.metaFor(track).title || track.name;
    }

    private groupKey(track: AudioTrack, kind: GroupKind): string {
        const m = this.metaFor(track);
        const raw = kind === "album" ? (m.album || "") : (m.artist || m.albumArtist || "");
        return raw.trim() || (kind === "album" ? "未知专辑" : "未知艺术家");
    }

    private groupMembers(kind: GroupKind, value: string): AudioTrack[] {
        const q = this.query.toLowerCase();
        return this.folderTracks().filter(t => {
            if (this.groupKey(t, kind) !== value) return false;
            if (!q) return true;
            const m = this.metaFor(t);
            const hay = [t.name, t.path, m.title, m.artist, m.album, m.albumArtist, m.genre].filter(Boolean).join(" ").toLowerCase();
            return hay.includes(q);
        });
    }

    private visibleTracks(): AudioTrack[] {
        if (this.tab === "queue") return this.queue.slice();
        const q = this.query.toLowerCase();
        const favs = new Set(this.state.favorites);
        if (this.tab === "album" || this.tab === "artist") {
            if (!this.groupFilter) return [];
            const base = this.groupMembers(this.groupFilter.kind, this.groupFilter.value);
            return base;
        }
        if (this.tab === "playlist") {
            const pl = this.state.playlists.find(p => p.id === this.selectedPlaylistId);
            if (!pl) return [];
            const set = new Set(pl.tracks);
            const filtered = this.folderTracks().filter(t => set.has(t.path));
            if (!q) return filtered;
            return filtered.filter(t => this.trackMatchesQuery(t, q));
        }
        return this.folderTracks().filter(t => {
            if (this.tab === "fav" && !favs.has(t.path)) return false;
            return !q || this.trackMatchesQuery(t, q);
        });
    }

    private trackMatchesQuery(t: AudioTrack, q: string): boolean {
        const m = this.metaFor(t);
        const hay = [t.name, t.path, m.title, m.artist, m.album, m.albumArtist, m.genre, m.year]
            .filter(Boolean).join(" ").toLowerCase();
        return hay.includes(q);
    }

    private ensurePlaylistSelection(): void {
        if (!this.state.playlists.some(p => p.id === this.selectedPlaylistId)) {
            this.selectedPlaylistId = this.state.playlists[0]?.id || "";
        }
    }

    private updateTabButtons(): void {
        const root = this.dialog?.element;
        if (!root) return;
        root.querySelectorAll<HTMLElement>("[data-tab]").forEach(btn => {
            btn.classList.toggle("syfe-musiclib__tab--on", btn.dataset.tab === this.tab);
        });
    }

    private renderList(): void {
        if (!this.dialog) return;
        this.updateTabButtons();
        const list = this.dialog.element.querySelector("#syfe-musiclib-list") as HTMLElement | null;
        const count = this.dialog.element.querySelector("#syfe-musiclib-count") as HTMLElement | null;
        if (!list) return;
        const favs = new Set(this.state.favorites);
        const q = this.query.toLowerCase();

        if (this.tab === "queue") {
            if (count) count.textContent = this.queue.length ? `队列 ${this.queue.length} 首` : "";
            if (!this.queue.length) {
                list.innerHTML = `<div class="syfe-musiclib__empty">队列为空，从歌曲列表点击歌曲开始播放。</div>`;
                return;
            }
            const rows = this.queue.slice(0, MAX_RENDER_ROWS).map((t, i) => this.renderTrackRow(t, favs, {queueIndex: i, queueMode: true})).join("");
            list.innerHTML = `<div class="syfe-musiclib__queuebar"><span>当前队列 · ${this.queue.length} 首</span><button class="b3-button b3-button--outline syfe-musiclib__smallbtn" data-qclear="1">清空并停止</button></div>${rows}`;
            return;
        }

        if ((this.tab === "album" || this.tab === "artist") && !this.groupFilter) {
            const kind = this.tab;
            const groups = new Map<string, AudioTrack[]>();
            for (const t of this.folderTracks()) {
                const key = this.groupKey(t, kind);
                if (q && !key.toLowerCase().includes(q) && !this.trackMatchesQuery(t, q)) continue;
                const arr = groups.get(key) || [];
                arr.push(t);
                groups.set(key, arr);
            }
            const entries = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh-Hans-CN"));
            if (count) count.textContent = `${entries.length} 个${kind === "album" ? "专辑" : "艺术家"}`;
            if (!entries.length) {
                list.innerHTML = `<div class="syfe-musiclib__empty">${this.folderTracks().length ? "没有匹配的" + (kind === "album" ? "专辑" : "艺术家") : "还没有扫描到音频文件。"}</div>`;
                return;
            }
            const missing = this.folderTracks().filter(t => !this.metadataLoaded.has(t.path)).length;
            const tip = missing ? `<div class="syfe-musiclib__grouptip">还有 ${missing} 首未读取标签${this.enriching ? "，正在读取…" : ""}</div>` : "";
            list.innerHTML = `${tip}${entries.map(([name, tracks]) => {
                const first = tracks[0];
                const cover = first ? this.coverUrls.get(first.path) : "";
                return `<div class="syfe-musiclib__group" data-group-kind="${kind}" data-group-value="${escapeHTML(name)}">
    <div class="syfe-musiclib__gcover">${cover ? `<img src="${escapeHTML(cover)}" alt="" />` : "♪"}</div>
    <div class="syfe-musiclib__gmeta">
        <div class="syfe-musiclib__gname">${escapeHTML(name)}</div>
        <div class="syfe-musiclib__gsub">${tracks.length} 首</div>
    </div>
    <span class="syfe-musiclib__play">查看</span>
</div>`;
            }).join("")}`;
            return;
        }

        if (this.tab === "playlist") {
            this.ensurePlaylistSelection();
            const pl = this.state.playlists.find(p => p.id === this.selectedPlaylistId);
            const chips = this.state.playlists.map(p => `<button class="syfe-musiclib__plchip${p.id === this.selectedPlaylistId ? " syfe-musiclib__plchip--on" : ""}" data-plselect="${escapeHTML(p.id)}">${escapeHTML(p.name)} · ${p.tracks.length}</button>`).join("");
            const bar = `<div class="syfe-musiclib__plbar"><div class="syfe-musiclib__plchips">${chips}<button class="syfe-musiclib__plnew" data-plnew="1">＋ 新建歌单</button></div>${pl ? `<div class="syfe-musiclib__placts"><button class="b3-button b3-button--outline syfe-musiclib__smallbtn" data-plrename="${escapeHTML(pl.id)}">重命名</button><button class="b3-button b3-button--outline syfe-musiclib__smallbtn" data-pldelete="${escapeHTML(pl.id)}">删除</button></div>` : ""}</div>`;
            const all = this.visibleTracks();
            if (count) count.textContent = pl ? `${pl.name} · ${all.length} 首` : "";
            if (!this.state.playlists.length) {
                list.innerHTML = `${bar}<div class="syfe-musiclib__empty">还没有歌单，点击「＋ 新建歌单」创建；也可以在歌曲行点击「＋歌单」加入。</div>`;
                return;
            }
            if (!pl) {
                list.innerHTML = `${bar}<div class="syfe-musiclib__empty">请选择或新建一个歌单。</div>`;
                return;
            }
            if (!all.length) {
                list.innerHTML = `${bar}<div class="syfe-musiclib__empty">这个歌单还没有歌曲。切到「全部」并在歌曲行点击「＋歌单」添加。</div>`;
                return;
            }
            list.innerHTML = `${bar}${all.slice(0, MAX_RENDER_ROWS).map(t => this.renderTrackRow(t, favs, {playlistId: pl.id})).join("")}`;
            return;
        }

        if (this.tab === "album" || this.tab === "artist") {
            const kind = this.tab;
            const gf = this.groupFilter!;
            const all = this.visibleTracks();
            if (count) count.textContent = `${gf.value} · ${all.length} 首`;
            const head = `<div class="syfe-musiclib__crumb"><button class="syfe-musiclib__back" data-group-back="1">← 返回${kind === "album" ? "专辑" : "艺术家"}</button><b>${escapeHTML(gf.value)}</b></div>`;
            if (!all.length) {
                list.innerHTML = `${head}<div class="syfe-musiclib__empty">没有匹配的音频</div>`;
                return;
            }
            list.innerHTML = `${head}${all.slice(0, MAX_RENDER_ROWS).map(t => this.renderTrackRow(t, favs, {})).join("")}`;
            return;
        }

        const all = this.visibleTracks();
        if (count) count.textContent = all.length ? `${all.length} 首${all.length > MAX_RENDER_ROWS ? `（显示前 ${MAX_RENDER_ROWS}）` : ""}` : "";
        if (!all.length) {
            list.innerHTML = `<div class="syfe-musiclib__empty">${this.tracks.length ? (this.state.musicFolder ? "音乐文件夹过滤后没有匹配的音频" : "没有匹配的音频") : "还没有扫描到音频文件。"}</div>`;
            return;
        }
        list.innerHTML = all.slice(0, MAX_RENDER_ROWS).map(t => this.renderTrackRow(t, favs, {})).join("");
    }

    private renderTrackRow(
        t: AudioTrack,
        favs: Set<string>,
        opts: {playlistId?: string; queueIndex?: number; queueMode?: boolean},
    ): string {
        const meta = this.metaFor(t);
        const title = meta.title || t.name;
        const sub = [meta.artist, meta.album].filter(Boolean).join(" · ") || trackDirLabel(t);
        const cover = this.coverUrls.get(t.path) || "";
        const on = this.current?.path === t.path;
        const idx = opts.queueMode && opts.queueIndex !== undefined
            ? `<span class="syfe-musiclib__idx">${opts.queueIndex + 1}</span>` : "";
        const removePl = opts.playlistId
            ? `<button class="syfe-musiclib__iconbtn" data-rmpl="${escapeHTML(opts.playlistId)}" title="从歌单移除">－</button>` : "";
        const removeQ = opts.queueMode
            ? `<button class="syfe-musiclib__iconbtn" data-qremove="${escapeHTML(t.path)}" title="从队列移除">－</button>` : "";
        return `<div class="syfe-musiclib__row${on ? " syfe-musiclib__row--on" : ""}" data-path="${escapeHTML(t.path)}">
    ${idx}
    <div class="syfe-musiclib__thumb">${cover ? `<img src="${escapeHTML(cover)}" alt="" />` : "♪"}</div>
    <button class="syfe-musiclib__star" data-star="${escapeHTML(t.path)}" title="${favs.has(t.path) ? "取消收藏" : "收藏"}">${favs.has(t.path) ? "★" : "☆"}</button>
    <div class="syfe-musiclib__meta">
        <div class="syfe-musiclib__name" title="${escapeHTML(title)}">${escapeHTML(title)}</div>
        <div class="syfe-musiclib__path" title="${escapeHTML(t.path)}">${escapeHTML(sub)}${meta.title && t.name !== title ? ` · ${escapeHTML(t.name)}` : ""}</div>
    </div>
    <span class="syfe-musiclib__size">${t.size ? formatFileSize(t.size) : ""}</span>
    <button class="syfe-musiclib__iconbtn" data-addpl="${escapeHTML(t.path)}" title="添加到歌单">＋歌单</button>
    ${removePl}${removeQ}
    <span class="syfe-musiclib__play">${on ? "播放中" : "播放"}</span>
</div>`;
    }

    private onListClick(e: MouseEvent): void {
        const target = e.target as HTMLElement;
        const stop = () => {
            e.preventDefault();
            e.stopPropagation();
        };
        const plSelect = target.closest("[data-plselect]") as HTMLElement | null;
        if (plSelect?.dataset.plselect) {
            stop();
            this.selectedPlaylistId = plSelect.dataset.plselect;
            this.renderList();
            return;
        }
        if (target.closest("[data-plnew]")) {
            stop();
            this.createPlaylistInteractive();
            return;
        }
        const renameBtn = target.closest("[data-plrename]") as HTMLElement | null;
        if (renameBtn?.dataset.plrename) {
            stop();
            this.renamePlaylistInteractive(renameBtn.dataset.plrename);
            return;
        }
        const delBtn = target.closest("[data-pldelete]") as HTMLElement | null;
        if (delBtn?.dataset.pldelete) {
            stop();
            this.deletePlaylistInteractive(delBtn.dataset.pldelete);
            return;
        }
        if (target.closest("[data-group-back]")) {
            stop();
            this.groupFilter = null;
            this.renderList();
            return;
        }
        const group = target.closest("[data-group-kind]") as HTMLElement | null;
        if (group?.dataset.groupKind) {
            const kind = group.dataset.groupKind as GroupKind;
            this.groupFilter = {kind, value: group.dataset.groupValue || "未知"};
            this.renderList();
            return;
        }
        const star = target.closest("[data-star]") as HTMLElement | null;
        if (star?.dataset.star) {
            stop();
            this.toggleFavorite(star.dataset.star);
            return;
        }
        const addPl = target.closest("[data-addpl]") as HTMLElement | null;
        if (addPl?.dataset.addpl) {
            stop();
            this.openPlaylistPicker(addPl.dataset.addpl);
            return;
        }
        const rmPl = target.closest("[data-rmpl]") as HTMLElement | null;
        if (rmPl?.dataset.rmpl) {
            stop();
            const row = target.closest("[data-path]") as HTMLElement | null;
            if (row?.dataset.path) this.removeFromPlaylist(rmPl.dataset.rmpl, row.dataset.path);
            return;
        }
        const rmQ = target.closest("[data-qremove]") as HTMLElement | null;
        if (rmQ?.dataset.qremove) {
            stop();
            this.removeFromQueue(rmQ.dataset.qremove);
            return;
        }
        if (target.closest("[data-qclear]")) {
            stop();
            this.clearQueue();
            return;
        }
        const row = target.closest("[data-path]") as HTMLElement | null;
        if (!row?.dataset.path) return;
        const track = this.tracks.find(t => t.path === row.dataset.path) || this.queue.find(t => t.path === row.dataset.path);
        if (!track) return;
        const queue = this.tab === "queue" ? this.queue.slice() : this.visibleTracks();
        void this.playTrack(track, queue);
    }

    private toggleFavorite(path: string): void {
        const set = new Set(this.state.favorites);
        if (set.has(path)) set.delete(path);
        else set.add(path);
        this.state.favorites = [...set];
        this.persist();
        this.renderList();
        this.syncControls();
    }

    private trackDialog(dlg: Dialog): Dialog {
        this.extraDialogs.push(dlg);
        return dlg;
    }

    private closeExtraDialog(dlg: Dialog): void {
        try {
            dlg.destroy();
        } catch {
            // 对话框可能已被外部关闭
        }
        this.extraDialogs = this.extraDialogs.filter(d => d !== dlg);
    }

    private openTextPrompt(title: string, label: string, value: string, onOk: (text: string) => void): void {
        const dlg = this.trackDialog(new Dialog({
            title,
            width: "360px",
            content: `<div class="syfe-musiclib__prompt">
    <div class="syfe-musiclib__promptlabel">${escapeHTML(label)}</div>
    <input class="b3-text-field fn__flex-1" id="syfe-musiclib-prompt-input" value="${escapeHTML(value)}" />
    <div class="syfe-musiclib__promptact">
        <button class="b3-button b3-button--outline" data-prompt-cancel="1">取消</button>
        <button class="b3-button b3-button--text" data-prompt-ok="1">确定</button>
    </div>
</div>`,
        }));
        const root = dlg.element;
        const input = root.querySelector("#syfe-musiclib-prompt-input") as HTMLInputElement;
        const submit = () => {
            const text = input.value.trim();
            if (!text) {
                showMessage("请输入名称", 2000, "info");
                return;
            }
            this.closeExtraDialog(dlg);
            onOk(text);
        };
        root.querySelector("[data-prompt-ok]")?.addEventListener("click", submit);
        root.querySelector("[data-prompt-cancel]")?.addEventListener("click", () => this.closeExtraDialog(dlg));
        input.addEventListener("keydown", e => {
            if (e.key === "Enter") {
                e.preventDefault();
                submit();
            }
        });
        window.setTimeout(() => {
            input.focus();
            input.select();
        }, 50);
    }

    private openConfirm(title: string, message: string, onOk: () => void): void {
        const dlg = this.trackDialog(new Dialog({
            title,
            width: "360px",
            content: `<div class="syfe-musiclib__prompt">
    <div class="syfe-musiclib__promptlabel">${escapeHTML(message)}</div>
    <div class="syfe-musiclib__promptact">
        <button class="b3-button b3-button--outline" data-confirm-cancel="1">取消</button>
        <button class="b3-button b3-button--text" data-confirm-ok="1">确定</button>
    </div>
</div>`,
        }));
        const root = dlg.element;
        root.querySelector("[data-confirm-ok]")?.addEventListener("click", () => {
            this.closeExtraDialog(dlg);
            onOk();
        });
        root.querySelector("[data-confirm-cancel]")?.addEventListener("click", () => this.closeExtraDialog(dlg));
    }

    private createPlaylistInteractive(): void {
        this.openTextPrompt("新建歌单", "歌单名称", "", name => {
            const pl: MusicPlaylist = {id: newPlaylistId(), name, tracks: [], createdAt: Date.now()};
            this.state.playlists.push(pl);
            this.selectedPlaylistId = pl.id;
            this.tab = "playlist";
            this.groupFilter = null;
            this.persist();
            this.renderList();
            showMessage(`已创建歌单「${name}」`, 2000, "info");
        });
    }

    private renamePlaylistInteractive(id: string): void {
        const pl = this.state.playlists.find(p => p.id === id);
        if (!pl) return;
        this.openTextPrompt("重命名歌单", "新的歌单名称", pl.name, name => {
            pl.name = name;
            this.persist();
            this.renderList();
        });
    }

    private deletePlaylistInteractive(id: string): void {
        const pl = this.state.playlists.find(p => p.id === id);
        if (!pl) return;
        this.openConfirm("删除歌单", `确定删除歌单「${pl.name}」吗？不会删除本地音频文件。`, () => {
            this.state.playlists = this.state.playlists.filter(p => p.id !== id);
            if (this.selectedPlaylistId === id) this.selectedPlaylistId = this.state.playlists[0]?.id || "";
            this.persist();
            this.renderList();
            showMessage("歌单已删除", 1800, "info");
        });
    }

    private addToPlaylist(playlistId: string, trackPath: string): boolean {
        const pl = this.state.playlists.find(p => p.id === playlistId);
        if (!pl) return false;
        if (pl.tracks.includes(trackPath)) return false;
        pl.tracks.push(trackPath);
        this.persist();
        this.renderList();
        return true;
    }

    private openPlaylistPicker(trackPath: string): void {
        const track = this.tracks.find(t => t.path === trackPath);
        if (!track) return;
        const rows = this.state.playlists.map(pl => {
            const has = pl.tracks.includes(trackPath);
            return `<button class="syfe-musiclib__pick" data-pick="${escapeHTML(pl.id)}">
    <span>${escapeHTML(pl.name)}</span>
    <span class="syfe-musiclib__picksub">${pl.tracks.length} 首${has ? " · 已在歌单 ✓" : ""}</span>
</button>`;
        }).join("");
        const dlg = this.trackDialog(new Dialog({
            title: `添加到歌单 · ${this.displayTitle(track)}`,
            width: "400px",
            height: "52vh",
            content: `<div class="syfe-musiclib__picker">
    <div class="syfe-musiclib__picklist">${rows || `<div class="syfe-musiclib__empty">还没有歌单，可在下面新建。</div>`}</div>
    <div class="syfe-musiclib__picknew">
        <input class="b3-text-field fn__flex-1" id="syfe-musiclib-picker-new" placeholder="新歌单名称" />
        <button class="b3-button b3-button--outline" data-picker-create="1">新建并加入</button>
    </div>
</div>`,
        }));
        const root = dlg.element;
        root.querySelectorAll<HTMLElement>("[data-pick]").forEach(btn => {
            btn.addEventListener("click", () => {
                const id = btn.dataset.pick || "";
                const added = this.addToPlaylist(id, trackPath);
                const pl = this.state.playlists.find(p => p.id === id);
                showMessage(added ? `已添加到歌单「${pl?.name || ""}」` : "这首歌曲已在歌单中", 1800, "info");
                this.closeExtraDialog(dlg);
            });
        });
        const createBtn = root.querySelector("[data-picker-create]");
        createBtn?.addEventListener("click", () => {
            const input = root.querySelector("#syfe-musiclib-picker-new") as HTMLInputElement | null;
            const name = input?.value.trim() || "";
            if (!name) {
                showMessage("请输入歌单名称", 1800, "info");
                return;
            }
            const pl: MusicPlaylist = {id: newPlaylistId(), name, tracks: [trackPath], createdAt: Date.now()};
            this.state.playlists.push(pl);
            this.selectedPlaylistId = pl.id;
            this.persist();
            this.renderList();
            showMessage(`已新建歌单「${name}」并加入`, 1800, "info");
            this.closeExtraDialog(dlg);
        });
    }

    private removeFromPlaylist(playlistId: string, trackPath: string): void {
        const pl = this.state.playlists.find(p => p.id === playlistId);
        if (!pl) return;
        pl.tracks = pl.tracks.filter(p => p !== trackPath);
        this.persist();
        this.renderList();
    }

    private removeFromQueue(trackPath: string): void {
        const i = this.queue.findIndex(t => t.path === trackPath);
        if (i < 0) return;
        this.queue.splice(i, 1);
        if (!this.queue.length) {
            this.setStatus("队列已清空");
        }
        this.renderList();
        this.syncControls();
    }

    private clearQueue(): void {
        this.queue = [];
        this.closeDock();
    }

    async scan(): Promise<void> {
        if (this.scanning) {
            this.rescanQueued = true;
            return;
        }
        this.scanning = true;
        this.setStatus("扫描音频文件…");
        try {
            const tracks = await scanAudioTracks(2000, this.state.musicFolder);
            this.tracks = tracks;
            this.updateCountStatus();
            this.renderList();
            if (this.state.autoplayOnOpen && !this.current && this.folderTracks().length) void this.maybeAutoplay();
        } catch (e) {
            this.setStatus(`扫描失败：${(e as Error)?.message || e}`);
        } finally {
            this.scanning = false;
            if (this.rescanQueued && !this.disposed) {
                this.rescanQueued = false;
                void this.scan();
            }
        }
    }

    private async maybeAutoplay(): Promise<void> {
        if (this.current || this.disposed) return;
        const list = this.folderTracks();
        if (!list.length) return;
        const wanted = String(this.state.autoPlayOpenTrackPath || "").trim();
        const picked = wanted ? list.find(t => t.path === wanted) : undefined;
        await this.playTrack(picked || list[0], list);
    }

    private async enrichAllMetadata(): Promise<void> {
        if (this.enriching || this.disposed) return;
        const pending = this.folderTracks().filter(t => !this.metadataLoaded.has(t.path)).slice(0, MAX_METADATA_ENRICH);
        if (!pending.length) {
            if (this.dialog) {
                this.renderList();
                this.setStatus(`音频标签已读取（${this.folderTracks().length} 首）`);
            }
            return;
        }
        this.enriching = true;
        let done = 0;
        try {
            for (const track of pending) {
                if (this.disposed) break;
                try {
                    const buf = await readBinaryFile(track.path);
                    const parsed = parseAudioMetadata(new Uint8Array(buf));
                    const light = lightweightMetadata(parsed);
                    const existing = this.metadata.get(track.path) || {};
                    this.metadata.set(track.path, {...existing, ...light});
                    this.metadataLoaded.add(track.path);
                } catch {
                    this.metadataLoaded.add(track.path);
                }
                done++;
                if (done % 3 === 0 || done === pending.length) {
                    this.setStatus(`读取音频标签 ${done}/${pending.length}…`);
                }
            }
            this.persistMetadata();
        } finally {
            this.enriching = false;
        }
        if (this.disposed || !this.dialog) return;
        this.renderList();
        const left = this.folderTracks().filter(t => !this.metadataLoaded.has(t.path)).length;
        this.setStatus(left ? `已读取 ${done} 首标签，仍有 ${left} 首未读取（可再次点击读取）` : `已读取音频标签，共 ${this.folderTracks().length} 首`);
    }

    private parseMetadataForTrack(track: AudioTrack, bytes: Uint8Array): AudioMetadata {
        let parsed: AudioMetadata = {};
        try {
            parsed = parseAudioMetadata(bytes);
        } catch {
            parsed = {};
        }
        const existing = this.metadata.get(track.path) || {};
        const merged: AudioMetadata = {...existing, ...parsed};
        this.metadata.set(track.path, merged);
        this.metadataLoaded.add(track.path);
        const light = lightweightMetadata(merged);
        if (Object.keys(light).length) {
            this.state.metadata[track.path] = light;
            const keys = Object.keys(this.state.metadata);
            if (keys.length > MAX_METADATA_CACHE) {
                for (const k of keys.slice(0, keys.length - MAX_METADATA_CACHE)) delete this.state.metadata[k];
            }
        }
        this.persist();
        return merged;
    }

    private makeCoverUrl(path: string, coverData: Uint8Array, mime: string): string {
        const old = this.coverUrls.get(path);
        if (old) URL.revokeObjectURL(old);
        const bytes = new Uint8Array(coverData);
        const url = URL.createObjectURL(new Blob([bytes.buffer], {type: mime || "image/jpeg"}));
        this.coverUrls.set(path, url);
        return url;
    }

    private async loadCover(track: AudioTrack, meta: AudioMetadata): Promise<void> {
        try {
            const cover = await resolveAudioCover(track.path, meta);
            if (this.current?.path !== track.path) return;
            if (cover?.data?.length) {
                this.makeCoverUrl(track.path, cover.data, cover.mime);
                this.syncControls();
                this.renderList();
            }
        } catch {
            // 封面读取失败不影响播放
        }
    }

    private async playTrack(track: AudioTrack, queue?: AudioTrack[]): Promise<void> {
        const q = queue?.length ? queue.slice() : [track];
        if (!q.some(t => t.path === track.path)) q.unshift(track);
        this.queue = q;
        this.current = track;
        this.state.lastPath = track.path;
        this.persist();
        this.showDock();
        this.setStatus(`打开 ${this.displayTitle(track)}…`);
        this.lyrics = null;
        this.lyricIndex = -1;
        this.syncLyrics(true);
        this.syncControls();
        try {
            const buf = await readBinaryFile(track.path);
            if (this.current?.path !== track.path) return;
            const meta = this.parseMetadataForTrack(track, new Uint8Array(buf));
            // 标签解析后立即开始播放,歌词/封面在后台补加载,避免慢目录拖住起播
            void this.loadLyrics(track, meta);
            void this.loadCover(track, meta);
            if (this.current?.path !== track.path) return;
            if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
            const blob = new Blob([buf], {type: getMediaMime(track.path)});
            this.objectUrl = URL.createObjectURL(blob);
            this.audio.src = this.objectUrl;
            window.dispatchEvent(new CustomEvent("syfe-music-other-play", {detail: "library"}));
            this.audio.volume = this.state.volume;
            this.audio.playbackRate = this.state.rate;
            this.audio.currentTime = 0;
            await this.audio.play();
            this.setStatus(`正在播放：${this.displayTitle(track)}${meta.artist ? ` · ${meta.artist}` : ""}`);
        } catch (e) {
            this.setStatus(`播放失败：${(e as Error)?.message || e}`);
            showMessage(`播放失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            this.renderList();
            this.syncControls();
        }
    }

    private async loadLyrics(track: AudioTrack, meta?: AudioMetadata): Promise<void> {
        let loaded: LoadedLyrics | null = null;
        try {
            loaded = await loadLyricsForAudio(track.path, meta?.lyrics);
        } catch {
            loaded = null;
        }
        if (this.current?.path !== track.path) return;
        this.lyrics = loaded;
        this.lyricIndex = -1;
        if (!loaded && this.lyricsPanel) {
            this.lyricsPanel.remove();
            this.lyricsPanel = null;
        }
        if (this.lyricsPanel) this.renderLyricsPanel();
        this.syncLyrics(true);
    }

    private syncLyrics(force = false): void {
        const lineEl = this.dock?.querySelector("#syfe-music-dock-lyric") as HTMLElement | null;
        const btn = this.dock?.querySelector('[data-act="lyrics"]') as HTMLButtonElement | null;
        const lines = this.lyrics?.lines || [];
        const index = this.lyrics ? activeLyricIndex(lines, this.audio.currentTime) : -1;
        const changed = force || index !== this.lyricIndex;
        this.lyricIndex = index;
        if (btn) {
            btn.disabled = !lines.length;
            btn.classList.toggle("syfe-music-dock__btn--on", !!this.lyricsPanel);
            btn.title = lines.length
                ? `显示歌词（${this.lyrics!.format.toUpperCase()}${this.lyrics!.source === "embedded" ? " · 内嵌" : ""}）`
                : "没有歌词（同名 .lrc/.srt/.vtt 或内嵌歌词）";
        }
        if (lineEl) {
            lineEl.textContent = index >= 0 ? lines[index].text : "";
            lineEl.title = lineEl.textContent;
            lineEl.classList.toggle("syfe-music-dock__lyric--empty", !lineEl.textContent);
        }
        if (!this.lyricsPanel) return;
        const panel = this.lyricsPanel;
        if (!changed) {
            this.updateKaraokeWords(panel, lines, index);
            return;
        }
        let active: HTMLElement | null = null;
        panel.querySelectorAll<HTMLElement>("[data-lyric-time]").forEach((el, i) => {
            const on = i === index;
            el.classList.toggle("syfe-music-lyrics__line--on", on);
            if (on) active = el;
        });
        this.updateKaraokeWords(panel, lines, index);
        if (active) {
            const el = active as HTMLElement;
            panel.scrollTop = Math.max(0, el.offsetTop - panel.clientHeight / 2 + el.offsetHeight / 2);
        }
    }

    private updateKaraokeWords(panel: HTMLElement, lines: LoadedLyrics["lines"], index: number): void {
        const line = index >= 0 ? lines[index] : null;
        if (!line?.words?.length) return;
        const active = panel.querySelector<HTMLElement>(".syfe-music-lyrics__line--on");
        if (!active) return;
        const now = this.audio.currentTime + 0.05;
        active.querySelectorAll<HTMLElement>("[data-word-time]").forEach(el => {
            const t = Number(el.dataset.wordTime);
            el.classList.toggle("syfe-music-lyrics__word--on", Number.isFinite(t) && t <= now);
        });
    }

    private toggleLyrics(): void {
        if (!this.lyrics?.lines.length) {
            showMessage("这首音频没有同名 .lrc / .srt / .vtt 或内嵌歌词", 3000, "info");
            return;
        }
        if (this.lyricsPanel) {
            this.lyricsPanel.remove();
            this.lyricsPanel = null;
            this.syncLyrics(true);
            return;
        }
        this.renderLyricsPanel();
        this.syncLyrics(true);
    }

    private renderLyricsPanel(): void {
        if (!this.lyrics?.lines.length) return;
        if (!this.lyricsPanel) {
            const panel = document.createElement("div");
            panel.className = "syfe-music-lyrics";
            panel.addEventListener("click", (e: MouseEvent) => {
                const line = (e.target as HTMLElement).closest("[data-lyric-time]") as HTMLElement | null;
                if (!line) return;
                const t = Number(line.dataset.lyricTime);
                if (!Number.isFinite(t)) return;
                this.audio.currentTime = t;
                if (this.audio.paused) void this.audio.play().catch(() => undefined);
                this.syncLyrics(true);
            });
            document.body.appendChild(panel);
            this.lyricsPanel = panel;
        }
        const panel = this.lyricsPanel;
        const sourceLabel = this.lyrics.source === "embedded" ? " · 内嵌" : "";
        panel.innerHTML = `<div class="syfe-music-lyrics__head">${escapeHTML(basename(this.lyrics.path))} · ${this.lyrics.format.toUpperCase()}${sourceLabel}</div>${this.lyrics.lines.map(l => {
            const content = l.words?.length
                ? l.words.map(w => `<span class="syfe-music-lyrics__word" data-word-time="${w.time}">${escapeHTML(w.text)}</span>`).join("")
                : escapeHTML(l.text);
            return `<div class="syfe-music-lyrics__line" data-lyric-time="${l.time}">${content}</div>`;
        }).join("")}`;
    }

    private queueIndex(): number {
        if (!this.current) return -1;
        return this.queue.findIndex(t => t.path === this.current!.path);
    }

    private async playRelative(delta: number, auto = false): Promise<void> {
        if (!this.queue.length) return;
        let index = this.queueIndex();
        if (index < 0) index = 0;
        else index += delta;
        if (index < 0 || index >= this.queue.length) {
            if (this.state.mode === "loop") index = (index + this.queue.length) % this.queue.length;
            else if (!auto) index = (index + this.queue.length) % this.queue.length;
            else {
                this.audio.pause();
                return;
            }
        }
        const next = this.queue[index];
        if (next) await this.playTrack(next, this.queue);
    }

    private async onEnded(): Promise<void> {
        if (!this.current) return;
        if (this.state.mode === "one") {
            this.audio.currentTime = 0;
            try {
                await this.audio.play();
            } catch {
                // 自动播放被拦截时保持暂停
            }
            return;
        }
        if (this.state.mode === "shuffle" && this.queue.length > 1) {
            let index = Math.floor(Math.random() * this.queue.length);
            if (this.queue[index]?.path === this.current.path) index = (index + 1) % this.queue.length;
            const next = this.queue[index];
            if (next) await this.playTrack(next, this.queue);
            return;
        }
        await this.playRelative(1, true);
    }

    private showDock(): void {
        if (this.dock) {
            this.dock.style.display = "";
            this.syncControls();
            return;
        }
        const dock = document.createElement("div");
        dock.className = "syfe-music-dock";
        dock.innerHTML = `<div class="syfe-music-dock__cover" data-act="disc" title="唱片视图">♪</div>
<div class="syfe-music-dock__main">
    <div class="syfe-music-dock__title" id="syfe-music-dock-title">未在播放</div>
    <div class="syfe-music-dock__sub" id="syfe-music-dock-sub"></div>
    <div class="syfe-music-dock__lyric" id="syfe-music-dock-lyric"></div>
</div>
<div class="syfe-music-dock__controls">
    <button class="syfe-music-dock__btn" data-act="prev" title="上一首">⏮</button>
    <button class="syfe-music-dock__btn syfe-music-dock__btn--main" data-act="play" title="播放/暂停">▶</button>
    <button class="syfe-music-dock__btn" data-act="next" title="下一首">⏭</button>
    <button class="syfe-music-dock__btn syfe-music-dock__btn--small" data-act="mode" title="播放模式">顺序</button>
    <button class="syfe-music-dock__btn syfe-music-dock__btn--small" data-act="lyrics" title="显示歌词" disabled>词</button>
    <button class="syfe-music-dock__btn syfe-music-dock__btn--small" data-act="queue" title="查看队列">队</button>
</div>
<input class="syfe-music-dock__seek" data-act="seek" type="range" min="0" max="1000" value="0" />
<div class="syfe-music-dock__time" id="syfe-music-dock-time">0:00 / 0:00</div>
<select class="b3-select syfe-music-dock__rate" data-act="rate" title="播放速度">${RATES.map(r => `<option value="${r}">${r}x</option>`).join("")}</select>
<input class="syfe-music-dock__volume" data-act="volume" type="range" min="0" max="100" value="80" title="音量" />
<button class="syfe-music-dock__btn syfe-music-dock__btn--close" data-act="close" title="关闭播放器">×</button>`;
        dock.appendChild(this.audio);
        document.body.appendChild(dock);
        this.dock = dock;
        dock.addEventListener("click", (e: MouseEvent) => {
            const btn = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
            if (!btn) return;
            const act = btn.dataset.act;
            if (act === "prev") void this.playRelative(-1);
            else if (act === "next") void this.playRelative(1);
            else if (act === "play") void this.togglePlay();
            else if (act === "mode") this.cycleMode();
            else if (act === "lyrics") this.toggleLyrics();
            else if (act === "disc") this.toggleDisc();
            else if (act === "queue") this.openQueue();
            else if (act === "close") this.closeDock();
        });
        const seek = dock.querySelector('[data-act="seek"]') as HTMLInputElement;
        seek.addEventListener("input", () => {
            if (!Number.isFinite(this.audio.duration) || this.audio.duration <= 0) return;
            this.audio.currentTime = (Number(seek.value) / 1000) * this.audio.duration;
        });
        const volume = dock.querySelector('[data-act="volume"]') as HTMLInputElement;
        volume.addEventListener("input", () => {
            this.setVolume(Number(volume.value) / 100);
        });
        const rate = dock.querySelector('[data-act="rate"]') as HTMLSelectElement;
        rate.addEventListener("change", () => {
            const n = Number(rate.value);
            if (!RATES.includes(n)) return;
            this.state.rate = n;
            this.audio.playbackRate = n;
            this.persist();
        });
        this.syncControls();
    }

    private openQueue(): void {
        this.tab = "queue";
        this.groupFilter = null;
        if (!this.dialog || !document.body.contains(this.dialog.element)) {
            this.open();
        } else {
            this.renderList();
            this.updateTabButtons();
        }
    }

    private toggleDisc(): void {
        if (!this.current) return;
        if (this.discPanel) {
            this.discPanel.remove();
            this.discPanel = null;
            return;
        }
        const panel = document.createElement("div");
        panel.className = "syfe-music-disc";
        panel.innerHTML = `<button class="syfe-music-disc__close" data-disc-close="1" title="关闭唱片视图">×</button>
<div class="syfe-music-disc__cover" id="syfe-music-disc-cover">♪</div>
<div class="syfe-music-disc__title" id="syfe-music-disc-title"></div>
<div class="syfe-music-disc__sub" id="syfe-music-disc-sub"></div>
<div class="syfe-music-disc__hint">点击封面切换唱片视图 · 空格播放/暂停</div>`;
        panel.addEventListener("click", e => {
            if ((e.target as HTMLElement).closest("[data-disc-close]")) {
                panel.remove();
                this.discPanel = null;
            }
        });
        document.body.appendChild(panel);
        this.discPanel = panel;
        this.syncDisc();
    }

    private syncDisc(): void {
        if (!this.discPanel) return;
        const coverEl = this.discPanel.querySelector("#syfe-music-disc-cover") as HTMLElement | null;
        const titleEl = this.discPanel.querySelector("#syfe-music-disc-title") as HTMLElement | null;
        const subEl = this.discPanel.querySelector("#syfe-music-disc-sub") as HTMLElement | null;
        const meta = this.metaFor(this.current);
        const title = this.current ? this.displayTitle(this.current) : "未在播放";
        const sub = this.current
            ? [meta.artist, meta.album].filter(Boolean).join(" · ") || dirname(this.current.path)
            : "";
        if (titleEl) titleEl.textContent = title;
        if (subEl) subEl.textContent = sub;
        this.discPanel.classList.toggle("syfe-music-disc--playing", !this.audio.paused);
        if (coverEl) {
            const url = this.current ? this.coverUrls.get(this.current.path) || "" : "";
            const prev = coverEl.dataset.src || "";
            if (url !== prev) {
                coverEl.dataset.src = url;
                coverEl.innerHTML = url ? `<img src="${escapeHTML(url)}" alt="" />` : "♪";
            }
        }
    }

    private async togglePlay(): Promise<void> {
        if (!this.current) {
            const list = this.tab === "queue" ? this.queue : this.visibleTracks().length ? this.visibleTracks() : this.folderTracks();
            const first = list[0] || this.folderTracks()[0];
            if (first) await this.playTrack(first, list.length ? list : [first]);
            return;
        }
        if (this.audio.paused) {
            if (!this.audio.src) {
                await this.playTrack(this.current, this.queue);
                return;
            }
            try {
                await this.audio.play();
            } catch (e) {
                showMessage(`继续播放失败：${(e as Error)?.message || e}`, 3000, "error");
            }
        } else {
            this.audio.pause();
        }
        this.syncControls();
    }

    private cycleMode(): void {
        const i = MODE_ORDER.indexOf(this.state.mode);
        this.state.mode = MODE_ORDER[(i + 1) % MODE_ORDER.length];
        this.persist();
        this.syncControls();
    }

    private closeDock(): void {
        this.audio.pause();
        this.audio.removeAttribute("src");
        this.audio.load();
        if (this.objectUrl) {
            URL.revokeObjectURL(this.objectUrl);
            this.objectUrl = "";
        }
        this.current = null;
        this.queue = [];
        this.lyrics = null;
        this.lyricIndex = -1;
        this.lyricsPanel?.remove();
        this.lyricsPanel = null;
        this.discPanel?.remove();
        this.discPanel = null;
        this.dock?.remove();
        this.dock = null;
        this.renderList();
    }

    private syncControls(): void {
        if (!this.dock) return;
        const title = this.dock.querySelector("#syfe-music-dock-title") as HTMLElement | null;
        const sub = this.dock.querySelector("#syfe-music-dock-sub") as HTMLElement | null;
        const play = this.dock.querySelector('[data-act="play"]') as HTMLElement | null;
        const mode = this.dock.querySelector('[data-act="mode"]') as HTMLElement | null;
        const seek = this.dock.querySelector('[data-act="seek"]') as HTMLInputElement | null;
        const volume = this.dock.querySelector('[data-act="volume"]') as HTMLInputElement | null;
        const rate = this.dock.querySelector('[data-act="rate"]') as HTMLSelectElement | null;
        const time = this.dock.querySelector("#syfe-music-dock-time") as HTMLElement | null;
        const coverEl = this.dock.querySelector(".syfe-music-dock__cover") as HTMLElement | null;
        const meta = this.metaFor(this.current);
        if (title) title.textContent = this.current ? this.displayTitle(this.current) : "未在播放";
        if (sub) {
            const line = this.current
                ? [meta.artist, meta.album].filter(Boolean).join(" · ") || dirname(this.current.path)
                : "";
            sub.textContent = line;
            sub.title = line;
        }
        if (play) play.textContent = this.audio.paused ? "▶" : "❚❚";
        if (mode) mode.textContent = MODE_LABEL[this.state.mode];
        if (seek) {
            const d = this.audio.duration;
            seek.value = Number.isFinite(d) && d > 0 ? String(Math.round((this.audio.currentTime / d) * 1000)) : "0";
        }
        if (time) time.textContent = `${fmtTime(this.audio.currentTime)} / ${fmtTime(this.audio.duration)}`;
        if (volume) volume.value = String(Math.round(this.state.volume * 100));
        if (rate) rate.value = String(this.state.rate);
        if (coverEl) {
            const url = this.current ? this.coverUrls.get(this.current.path) || "" : "";
            const prev = coverEl.dataset.src || "";
            const playing = !this.audio.paused;
            coverEl.classList.toggle("syfe-music-dock__cover--playing", playing);
            if (url !== prev) {
                coverEl.dataset.src = url;
                coverEl.innerHTML = url ? `<img src="${escapeHTML(url)}" alt="" />` : "♪";
            }
        }
        this.dialog?.element.querySelectorAll(".syfe-musiclib__row--on").forEach(el => {
            if ((el as HTMLElement).dataset.path !== this.current?.path) el.classList.remove("syfe-musiclib__row--on");
        });
        const row = this.dialog?.element.querySelector(`.syfe-musiclib__row[data-path="${CSS.escape(this.current?.path || "")}"]`) as HTMLElement | null;
        if (row) row.classList.add("syfe-musiclib__row--on");
        this.syncDisc();
        this.syncLyrics();
    }

    dispose(): void {
        this.disposed = true;
        document.removeEventListener("keydown", this.onKeydown);
        if (this.onOtherPlay) {
            window.removeEventListener("syfe-music-other-play", this.onOtherPlay);
            this.onOtherPlay = undefined;
        }
        this.closeDock();
        for (const dlg of this.extraDialogs.slice()) {
            try {
                dlg.destroy();
            } catch {
                // ignore
            }
        }
        this.extraDialogs = [];
        this.dialog?.destroy();
        this.dialog = null;
        for (const url of this.coverUrls.values()) URL.revokeObjectURL(url);
        this.coverUrls.clear();
        this.metadata.clear();
        this.metadataLoaded.clear();
    }
}

let controller: MusicPlayerController | null = null;

export function openMusicPlayer(plugin: any): void {
    if (!controller) controller = new MusicPlayerController(plugin);
    controller.open();
}

export function disposeMusicPlayer(): void {
    controller?.dispose();
    controller = null;
}