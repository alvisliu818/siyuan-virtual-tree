// CM6 播放列表块（media-extended 的最小版）
//
// ```playlist
// title: 课程音频
// music-test/test1.wav | 第一讲
// https://example.com/audio.mp3 | 补充
// ```
//
// 只播放直链音视频；本地文件由宿主解析成 blob URL。列表按 ended 自动播下一项。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {parseMediaPlaylistBlock, downloadPlaylistM3U8, type MediaPlaylistItem, type MediaPlaylistSpec} from "../utils/media-playlist";
import {attachMediaSubtitles, type MediaSubtitleHandle} from "../utils/media-subtitles";
import {loadMediaPrefs} from "../utils/media-prefs";

const OPEN_FENCE = /^\s*```\s*playlist\s*$/i;
const CLOSE_FENCE = /^\s*```\s*$/;

interface PlaylistBlock {
    from: number;
    to: number;
    source: string;
}

interface MediaPlaylistOptions {
    resolveSrc?: (src: string) => Promise<string | null>;
    resolvePath?: (src: string) => string | null;
}

function formatClock(seconds: number): string {
    if (!Number.isFinite(seconds)) return "—";
    const value = Math.max(0, seconds);
    const total = Math.floor(value);
    const fraction = Math.round((value - total) * 1000) / 1000;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const tail = fraction ? `.${String(fraction).slice(2)}` : "";
    const body = `${String(s).padStart(2, "0")}${tail}`;
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${body}` : `${m}:${body}`;
}

function rangeLabel(item: MediaPlaylistItem): string {
    if (item.start !== undefined && item.end !== undefined) {
        return `${formatClock(item.start)}–${formatClock(item.end)}`;
    }
    if (item.start !== undefined) return `${formatClock(item.start)}+`;
    if (item.end !== undefined) return `→${formatClock(item.end)}`;
    return "";
}

function scanBlocks(state: EditorState): PlaylistBlock[] {
    const out: PlaylistBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        const open = OPEN_FENCE.test(doc.line(n).text);
        if (!open) {
            if (/^\s*```/.test(doc.line(n).text) && !CLOSE_FENCE.test(doc.line(n).text)) {
                for (let m = n + 1; m <= doc.lines; m++) {
                    if (CLOSE_FENCE.test(doc.line(m).text)) {
                        n = m;
                        break;
                    }
                }
            }
            continue;
        }
        const lines: string[] = [];
        let end = 0;
        for (let m = n + 1; m <= doc.lines; m++) {
            if (CLOSE_FENCE.test(doc.line(m).text)) {
                end = m;
                break;
            }
            lines.push(doc.line(m).text);
        }
        if (!end) continue;
        out.push({from: doc.line(n).from, to: doc.line(end).to, source: lines.join("\n")});
        n = end;
    }
    return out;
}

class MediaPlaylistWidget extends WidgetType {
    constructor(
        readonly source: string,
        readonly resolveSrc?: MediaPlaylistOptions["resolveSrc"],
        readonly resolvePath?: MediaPlaylistOptions["resolvePath"],
    ) {
        super();
    }

    eq(other: MediaPlaylistWidget): boolean {
        return other.source === this.source;
    }

    get estimatedHeight(): number {
        return 460;
    }

    toDOM(): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-media-playlist";
        wrap.contentEditable = "false";

        let spec: MediaPlaylistSpec;
        try {
            spec = parseMediaPlaylistBlock(this.source);
        } catch (e) {
            const error = document.createElement("div");
            error.className = "syfe-media-playlist__error";
            error.textContent = `无法生成播放列表：${(e as Error)?.message || e}`;
            wrap.appendChild(error);
            return wrap;
        }

        const head = document.createElement("div");
        head.className = "syfe-media-playlist__head";
        const badge = document.createElement("span");
        badge.className = "syfe-media-playlist__badge";
        badge.textContent = "播放列表";
        head.appendChild(badge);
        const title = document.createElement("span");
        title.className = "syfe-media-playlist__title";
        title.title = spec.title;
        title.textContent = spec.title || spec.items[0]?.title || "播放列表";
        head.appendChild(title);
        const count = document.createElement("span");
        count.className = "syfe-media-playlist__count";
        head.appendChild(count);
        // M3U8 导出：本地媒体转 file:// URL，播放器（VLC/PotPlayer 等）可直接打开
        const exportBtn = document.createElement("button");
        exportBtn.type = "button";
        exportBtn.className = "syfe-media-playlist__nav syfe-media-playlist__export";
        exportBtn.textContent = "M3U8";
        exportBtn.title = "导出播放列表（.m3u8）";
        exportBtn.addEventListener("click", () => {
            try {
                const filename = downloadPlaylistM3U8(spec, (url) => this.resolvePath?.(url) ?? null);
                exportBtn.title = `已导出 ${filename}`;
            } catch (e) {
                exportBtn.title = `导出失败：${(e as Error)?.message || e}`;
            }
        });
        head.appendChild(exportBtn);
        const prev = document.createElement("button");
        prev.type = "button";
        prev.className = "syfe-media-playlist__nav";
        prev.textContent = "⏮";
        prev.title = "上一项";
        prev.addEventListener("click", () => play(currentIndex - 1));
        head.appendChild(prev);
        const next = document.createElement("button");
        next.type = "button";
        next.className = "syfe-media-playlist__nav";
        next.textContent = "⏭";
        next.title = "下一项";
        next.addEventListener("click", () => play(currentIndex + 1));
        head.appendChild(next);
        wrap.appendChild(head);

        const stage = document.createElement("div");
        stage.className = "syfe-media-playlist__stage";
        wrap.appendChild(stage);

        const list = document.createElement("div");
        list.className = "syfe-media-playlist__list";
        wrap.appendChild(list);

        let currentIndex = -1;
        let media: HTMLMediaElement | null = null;
        let playToken = 0;
        let subtitleHandle: MediaSubtitleHandle | null = null;

        const setActive = () => {
            if (!spec.title) title.textContent = spec.items[currentIndex]?.title || "播放列表";
            count.textContent = `${currentIndex + 1} / ${spec.items.length}`;
            prev.disabled = currentIndex <= 0;
            next.disabled = currentIndex >= spec.items.length - 1;
            list.querySelectorAll<HTMLElement>(".syfe-media-playlist__item").forEach((el, i) => {
                el.classList.toggle("is-active", i === currentIndex);
            });
            const active = list.querySelector<HTMLElement>(".syfe-media-playlist__item.is-active");
            if (active) {
                const listRect = list.getBoundingClientRect();
                const itemRect = active.getBoundingClientRect();
                if (itemRect.top < listRect.top) list.scrollTop -= listRect.top - itemRect.top;
                else if (itemRect.bottom > listRect.bottom) list.scrollTop += itemRect.bottom - listRect.bottom;
            }
        };

        const showError = (message: string) => {
            const box = document.createElement("div");
            box.className = "syfe-media-playlist__error";
            box.textContent = message;
            stage.innerHTML = "";
            stage.appendChild(box);
        };

        const applySource = (
            el: HTMLMediaElement,
            item: MediaPlaylistItem,
            index: number,
            token: number,
            autoplay: boolean,
        ) => {
            const startPlayback = () => {
                if (!autoplay || token !== playToken || currentIndex !== index) return;
                void el.play().catch(() => {
                    // 浏览器拦截自动播放时保留 controls，让用户手动点播放
                });
            };
            if (!item.local) {
                el.src = item.url;
                startPlayback();
                return;
            }
            if (!this.resolveSrc) {
                showError(`无法读取本地媒体：${item.url}`);
                return;
            }
            void this.resolveSrc(item.url).then((url) => {
                if (token !== playToken || currentIndex !== index || !el.isConnected) return;
                if (!url) {
                    showError(`无法读取本地媒体：${item.url}`);
                    return;
                }
                el.src = url;
                startPlayback();
            }).catch((e) => {
                if (token === playToken) showError(`无法读取本地媒体：${(e as Error)?.message || e}`);
            });
        };

        const play = (index: number, autoplay = true) => {
            if (index < 0 || index >= spec.items.length) return;
            currentIndex = index;
            const item = spec.items[index]!;
            const token = ++playToken;
            try {
                subtitleHandle?.dispose();
            } catch {
                // 忽略
            }
            subtitleHandle = null;
            try {
                media?.pause();
            } catch {
                // 忽略
            }
            stage.innerHTML = "";
            stage.className = "syfe-media-playlist__stage";
            stage.classList.toggle("is-audio", item.kind === "audio");
            stage.style.height = `${item.kind === "audio" ? 64 : spec.height}px`;
            const el = document.createElement(item.kind === "audio" ? "audio" : "video");
            el.className = "syfe-media-playlist__media";
            el.controls = true;
            const mediaPrefs = loadMediaPrefs();
            el.preload = mediaPrefs.loadStrategy === "play" ? "none" : "auto";
            el.volume = Math.max(0, Math.min(1, mediaPrefs.defaultVolume / 100));
            if (item.kind === "video") (el as HTMLVideoElement).playsInline = true;
            el.addEventListener("ended", () => {
                if (currentIndex === index && index < spec.items.length - 1) play(index + 1);
            });
            el.addEventListener("error", () => {
                if (token === playToken) showError(`无法加载媒体：${item.title}`);
            });
            stage.appendChild(el);
            media = el;
            if (item.local) {
                const target = this.resolvePath?.(item.url) || item.url;
                void attachMediaSubtitles(el, target, {captionHost: wrap, before: list}).then((handle) => {
                    if (!handle) return;
                    if (token !== playToken || !el.isConnected) {
                        handle.dispose();
                        return;
                    }
                    subtitleHandle = handle;
                });
            }
            let rangeDone = false;
            el.addEventListener("loadedmetadata", () => {
                if (token !== playToken || currentIndex !== index || item.start === undefined) return;
                const duration = Number.isFinite(el.duration) ? el.duration : Number.POSITIVE_INFINITY;
                try {
                    el.currentTime = Math.max(0, Math.min(item.start, duration > 0 ? duration - 0.05 : item.start));
                } catch {
                    // 元数据异常时保持默认起点
                }
            });
            el.addEventListener("timeupdate", () => {
                if (rangeDone || item.end === undefined) return;
                if (token !== playToken || currentIndex !== index) return;
                if (el.currentTime < item.end - 0.03) return;
                rangeDone = true;
                try {
                    el.pause();
                } catch {
                    // 忽略
                }
                if (index < spec.items.length - 1) play(index + 1);
                else {
                    try {
                        el.currentTime = Math.max(0, item.end - 0.03);
                    } catch {
                        // 忽略
                    }
                }
            });
            applySource(el, item, index, token, autoplay);
            setActive();
        };

        list.innerHTML = spec.items.map((item, index) => `<button type="button"
            class="syfe-media-playlist__item" data-index="${index}">
            <span class="syfe-media-playlist__index">${String(index + 1).padStart(2, "0")}</span>
            <span class="syfe-media-playlist__name">${escapeHTML(item.title)}</span>
            ${rangeLabel(item) ? `<span class="syfe-media-playlist__range">${escapeHTML(rangeLabel(item))}</span>` : ""}
            <span class="syfe-media-playlist__kind">${escapeHTML(item.label)}</span>
        </button>`).join("");
        list.addEventListener("click", (e) => {
            const item = (e.target as HTMLElement).closest<HTMLElement>(".syfe-media-playlist__item");
            if (!item) return;
            const index = Number(item.dataset.index);
            if (Number.isFinite(index)) play(index);
        });

        (wrap as any).__syfePlaylist = {
            destroy: () => {
                playToken++;
                try {
                    subtitleHandle?.dispose();
                } catch {
                    // 忽略
                }
                subtitleHandle = null;
                try {
                    media?.pause();
                } catch {
                    // 忽略
                }
                media = null;
            },
        };
        play(0, false);
        return wrap;
    }

    destroy(dom: HTMLElement): void {
        (dom as any).__syfePlaylist?.destroy?.();
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function escapeHTML(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function buildDecorations(state: EditorState, opts: MediaPlaylistOptions = {}): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new MediaPlaylistWidget(block.source, opts.resolveSrc, opts.resolvePath),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6MediaPlaylist(opts: MediaPlaylistOptions = {}): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts),
        update: (value, tr) => tr.docChanged ? buildDecorations(tr.state, opts) : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}
