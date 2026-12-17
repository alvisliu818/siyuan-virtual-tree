// 音乐库 + 常驻浮动播放器(music-player 的最小版)。
//
// 对话框负责扫描/搜索/收藏,播放本身放在 body 下的浮动条里:
// 关闭对话框、切换页签都不影响播放。不解析 ID3 封面/歌词,
// 也不接入在线音乐;只播放本地/挂载目录里的音频文件。
import {Dialog, showMessage} from "siyuan";
import {readBinaryFile} from "../api/file";
import {formatFileSize, getMediaMime} from "../constants";
import {basename, dirname} from "../utils/path";
import {
    AudioTrack,
    MusicPlayMode,
    MusicPlayerState,
    defaultMusicPlayerState,
    loadMusicPlayerState,
    saveMusicPlayerState,
    scanAudioTracks,
} from "../utils/audio-library";
import {LoadedLyrics, activeLyricIndex, loadLyricsForAudio} from "../utils/lyrics";

const MODE_LABEL: Record<MusicPlayMode, string> = {
    order: "顺序",
    loop: "列表循环",
    one: "单曲循环",
    shuffle: "随机",
};

const MODE_ORDER: MusicPlayMode[] = ["order", "loop", "one", "shuffle"];
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
const MAX_RENDER_ROWS = 600;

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

class MusicPlayerController {
    private plugin: any;
    private audio: HTMLAudioElement;
    private dialog: Dialog | null = null;
    private dock: HTMLElement | null = null;
    private lyricsPanel: HTMLElement | null = null;
    private lyrics: LoadedLyrics | null = null;
    private lyricIndex = -1;
    private tracks: AudioTrack[] = [];
    private queue: AudioTrack[] = [];
    private current: AudioTrack | null = null;
    private objectUrl = "";
    private state: MusicPlayerState = defaultMusicPlayerState();
    private scanning = false;
    private tab: "all" | "fav" = "all";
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
        void this.loadState();
    }

    private async loadState(): Promise<void> {
        this.state = await loadMusicPlayerState(this.plugin);
        this.audio.volume = this.state.volume;
        this.audio.playbackRate = this.state.rate;
        if (this.dock) this.syncControls();
    }

    private persist(): void {
        if (this.saveTimer !== undefined) window.clearTimeout(this.saveTimer);
        this.saveTimer = window.setTimeout(() => {
            this.saveTimer = undefined;
            void saveMusicPlayerState(this.plugin, this.state);
        }, 500);
    }

    private setStatus(text: string): void {
        const el = this.dialog?.element.querySelector("#syfe-music-status") as HTMLElement | null;
        if (el) el.textContent = text;
    }

    open(): void {
        if (this.disposed) return;
        if (this.dialog) {
            this.dialog.destroy();
            this.dialog = null;
        }
        this.buildDialog();
        this.renderList();
        if (this.tracks.length) this.setStatus(`已找到 ${this.tracks.length} 首音频`);
        if (!this.tracks.length && !this.scanning) void this.scan();
    }

    private buildDialog(): void {
        const dlg = new Dialog({
            title: "音乐库 · 本地音频",
            width: "920px",
            height: "72vh",
            content: `<div class="syfe-music">
    <div class="syfe-music__head">
        <input id="syfe-music-search" class="b3-text-field fn__flex-1" placeholder="搜索文件名 / 路径" />
        <div class="syfe-music__tabs">
            <button class="b3-button b3-button--outline syfe-music__tab syfe-music__tab--on" data-tab="all">全部</button>
            <button class="b3-button b3-button--outline syfe-music__tab" data-tab="fav">收藏</button>
        </div>
        <button class="b3-button b3-button--outline" id="syfe-music-rescan">重新扫描</button>
    </div>
    <div class="syfe-music__hint" id="syfe-music-status">准备扫描…</div>
    <div class="syfe-music__list" id="syfe-music-list"></div>
    <div class="syfe-music__foot">
        <span>点击行播放；播放后使用右下角浮动条控制，关闭此窗口不会停止播放。</span>
        <span id="syfe-music-count"></span>
    </div>
</div>`,
        });
        this.dialog = dlg;
        const root = dlg.element;
        const search = root.querySelector("#syfe-music-search") as HTMLInputElement;
        search.value = this.query;
        search.addEventListener("input", () => {
            this.query = search.value.trim();
            this.renderList();
        });
        root.querySelector("#syfe-music-rescan")?.addEventListener("click", () => void this.scan());
        root.querySelectorAll<HTMLElement>("[data-tab]").forEach(btn => {
            btn.addEventListener("click", () => {
                this.tab = btn.dataset.tab === "fav" ? "fav" : "all";
                root.querySelectorAll("[data-tab]").forEach(b => b.classList.toggle("syfe-music__tab--on", b === btn));
                this.renderList();
            });
        });
        const list = root.querySelector("#syfe-music-list") as HTMLElement;
        list.addEventListener("click", (e: MouseEvent) => {
            const target = e.target as HTMLElement;
            const star = target.closest("[data-star]") as HTMLElement | null;
            if (star?.dataset.star) {
                e.stopPropagation();
                this.toggleFavorite(star.dataset.star);
                return;
            }
            const row = target.closest("[data-path]") as HTMLElement | null;
            if (!row?.dataset.path) return;
            const track = this.tracks.find(t => t.path === row.dataset.path);
            if (track) void this.playTrack(track, this.visibleTracks());
        });
        // 双击不额外处理:单击已经播放,双击第二次会因同一路径直接重播。
        dlg.element.addEventListener("click", (e: MouseEvent) => {
            if ((e.target as HTMLElement).closest("[data-act]")) return;
        });
    }

    private visibleTracks(): AudioTrack[] {
        const q = this.query.toLowerCase();
        const favs = new Set(this.state.favorites);
        return this.tracks.filter(t => {
            if (this.tab === "fav" && !favs.has(t.path)) return false;
            if (!q) return true;
            return t.name.toLowerCase().includes(q) || t.path.toLowerCase().includes(q);
        });
    }

    private renderList(): void {
        if (!this.dialog) return;
        const list = this.dialog.element.querySelector("#syfe-music-list") as HTMLElement | null;
        const count = this.dialog.element.querySelector("#syfe-music-count") as HTMLElement | null;
        if (!list) return;
        const all = this.visibleTracks();
        const favs = new Set(this.state.favorites);
        if (count) count.textContent = all.length ? `${all.length} 首${all.length > MAX_RENDER_ROWS ? `（显示前 ${MAX_RENDER_ROWS}）` : ""}` : "";
        if (!all.length) {
            list.innerHTML = `<div class="syfe-music__empty">${this.tracks.length ? "没有匹配的音频" : "还没有扫描到音频文件。"}</div>`;
            return;
        }
        list.innerHTML = all.slice(0, MAX_RENDER_ROWS).map(t => {
            const on = this.current?.path === t.path;
            return `<div class="syfe-music__row${on ? " syfe-music__row--on" : ""}" data-path="${escapeHTML(t.path)}">
    <button class="syfe-music__star" data-star="${escapeHTML(t.path)}" title="${favs.has(t.path) ? "取消收藏" : "收藏"}">${favs.has(t.path) ? "★" : "☆"}</button>
    <div class="syfe-music__meta">
        <div class="syfe-music__name" title="${escapeHTML(t.name)}">${escapeHTML(t.name)}</div>
        <div class="syfe-music__path" title="${escapeHTML(t.path)}">${escapeHTML(trackDirLabel(t))}</div>
    </div>
    <span class="syfe-music__size">${t.size ? formatFileSize(t.size) : ""}</span>
    <span class="syfe-music__play">${on ? "播放中" : "播放"}</span>
</div>`;
        }).join("");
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

    async scan(): Promise<void> {
        if (this.scanning) return;
        this.scanning = true;
        this.setStatus("扫描音频文件…");
        try {
            const tracks = await scanAudioTracks();
            this.tracks = tracks;
            this.setStatus(tracks.length ? `已找到 ${tracks.length} 首音频` : "没有找到音频文件（支持 mp3/wav/ogg/m4a/flac/aac 等）");
            this.renderList();
        } catch (e) {
            this.setStatus(`扫描失败：${(e as Error)?.message || e}`);
        } finally {
            this.scanning = false;
        }
    }

    private async playTrack(track: AudioTrack, queue?: AudioTrack[]): Promise<void> {
        this.queue = queue?.length ? queue : [track];
        this.current = track;
        this.state.lastPath = track.path;
        this.persist();
        this.showDock();
        this.setStatus(`打开 ${track.name}…`);
        this.lyrics = null;
        this.lyricIndex = -1;
        this.lyricsPanel?.remove();
        this.lyricsPanel = null;
        this.syncLyrics(true);
        void this.loadLyrics(track);
        this.syncControls();
        try {
            const buf = await readBinaryFile(track.path);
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
            this.setStatus(`正在播放：${track.name}`);
        } catch (e) {
            this.setStatus(`播放失败：${(e as Error)?.message || e}`);
            showMessage(`播放失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            this.renderList();
            this.syncControls();
        }
    }

    private async loadLyrics(track: AudioTrack): Promise<void> {
        let loaded: LoadedLyrics | null = null;
        try {
            loaded = await loadLyricsForAudio(track.path);
        } catch {
            loaded = null;
        }
        if (this.current?.path !== track.path) return;
        this.lyrics = loaded;
        this.lyricIndex = -1;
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
            btn.title = lines.length ? `显示歌词（${this.lyrics!.format.toUpperCase()}）` : "没有同名歌词文件";
        }
        if (lineEl) {
            lineEl.textContent = index >= 0 ? lines[index].text : "";
            lineEl.title = lineEl.textContent;
            lineEl.classList.toggle("syfe-music-dock__lyric--empty", !lineEl.textContent);
        }
        if (!this.lyricsPanel || !changed) return;
        const panel = this.lyricsPanel;
        let active: HTMLElement | null = null;
        panel.querySelectorAll<HTMLElement>("[data-lyric-time]").forEach((el, i) => {
            const on = i === index;
            el.classList.toggle("syfe-music-lyrics__line--on", on);
            if (on) active = el;
        });
        if (active) {
            const el = active as HTMLElement;
            panel.scrollTop = Math.max(0, el.offsetTop - panel.clientHeight / 2 + el.offsetHeight / 2);
        }
    }

    private toggleLyrics(): void {
        if (!this.lyrics?.lines.length) {
            showMessage("这首音频没有同名 .lrc / .srt / .vtt 歌词", 3000, "info");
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
        panel.innerHTML = `<div class="syfe-music-lyrics__head">${escapeHTML(basename(this.lyrics.path))} · ${this.lyrics.format.toUpperCase()}</div>${this.lyrics.lines.map(l => `<div class="syfe-music-lyrics__line" data-lyric-time="${l.time}">${escapeHTML(l.text)}</div>`).join("")}`;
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
        dock.innerHTML = `<div class="syfe-music-dock__main">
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
            else if (act === "close") this.closeDock();
        });
        const seek = dock.querySelector('[data-act="seek"]') as HTMLInputElement;
        seek.addEventListener("input", () => {
            if (!Number.isFinite(this.audio.duration) || this.audio.duration <= 0) return;
            this.audio.currentTime = (Number(seek.value) / 1000) * this.audio.duration;
        });
        const volume = dock.querySelector('[data-act="volume"]') as HTMLInputElement;
        volume.addEventListener("input", () => {
            this.state.volume = Math.min(1, Math.max(0, Number(volume.value) / 100));
            this.audio.volume = this.state.volume;
            this.persist();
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

    private async togglePlay(): Promise<void> {
        if (!this.current) {
            const first = this.visibleTracks()[0] || this.tracks[0];
            if (first) await this.playTrack(first, this.visibleTracks());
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
        if (title) title.textContent = this.current ? basename(this.current.path) : "未在播放";
        if (sub) sub.textContent = this.current ? dirname(this.current.path) : "";
        if (play) play.textContent = this.audio.paused ? "▶" : "❚❚";
        if (mode) mode.textContent = MODE_LABEL[this.state.mode];
        if (seek) {
            const d = this.audio.duration;
            seek.value = Number.isFinite(d) && d > 0 ? String(Math.round((this.audio.currentTime / d) * 1000)) : "0";
        }
        if (time) time.textContent = `${fmtTime(this.audio.currentTime)} / ${fmtTime(this.audio.duration)}`;
        if (volume) volume.value = String(Math.round(this.state.volume * 100));
        if (rate) rate.value = String(this.state.rate);
        const row = this.dialog?.element.querySelector(`.syfe-music__row[data-path="${CSS.escape(this.current?.path || "")}"]`) as HTMLElement | null;
        this.dialog?.element.querySelectorAll(".syfe-music__row--on").forEach(el => {
            if (el !== row) el.classList.remove("syfe-music__row--on");
        });
        this.syncLyrics();
    }

    dispose(): void {
        this.disposed = true;
        if (this.onOtherPlay) {
            window.removeEventListener("syfe-music-other-play", this.onOtherPlay);
            this.onOtherPlay = undefined;
        }
        this.closeDock();
        this.dialog?.destroy();
        this.dialog = null;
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
