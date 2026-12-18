// CM6 远程媒体嵌入块（media-extended 的最小版）
//
// ```media
// https://www.youtube.com/watch?v=...
// title: 课程第一节
// start: 12:30
// end: 18:00
// ```
//
// YouTube / 哔哩哔哩 / Vimeo 走 iframe，直链 mp4/webm/mp3 等走
// <video>/<audio>，其余 URL 显示可打开的链接卡片。不下载媒体，
// 不解析平台元数据，也不做播放列表。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {parseMediaEmbedBlock, type MediaEmbedSpec} from "../utils/media-embed";
import {attachMediaSubtitles, type MediaSubtitleHandle} from "../utils/media-subtitles";

const OPEN_FENCE = /^\s*```\s*media\s*$/i;
const CLOSE_FENCE = /^\s*```\s*$/;

interface MediaBlock {
    from: number;
    to: number;
    source: string;
}

function scanBlocks(state: EditorState): MediaBlock[] {
    const out: MediaBlock[] = [];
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
        out.push({
            from: doc.line(n).from,
            to: doc.line(end).to,
            source: lines.join("\n"),
        });
        n = end;
    }
    return out;
}

function formatTime(seconds: number | undefined): string {
    if (seconds === undefined) return "";
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
        : `${m}:${String(s).padStart(2, "0")}`;
}

interface MediaEmbedOptions {
    /** 本地媒体：把相对/绝对路径解析成可播放的 blob URL */
    resolveSrc?: (src: string) => Promise<string | null>;
    /** 本地媒体：解析成工作空间真实路径（用于查找同名 .lrc/.srt/.vtt 字幕/歌词） */
    resolvePath?: (src: string) => string | null;
}

class MediaEmbedWidget extends WidgetType {
    constructor(
        readonly source: string,
        readonly resolveSrc?: MediaEmbedOptions["resolveSrc"],
        readonly resolvePath?: MediaEmbedOptions["resolvePath"],
    ) {
        super();
    }

    eq(other: MediaEmbedWidget): boolean {
        return other.source === this.source;
    }

    get estimatedHeight(): number {
        return 380;
    }

    private applySource(media: HTMLMediaElement, spec: MediaEmbedSpec, stage: HTMLElement): void {
        if (!spec.local) {
            media.src = spec.embedUrl || spec.url;
            return;
        }
        if (!this.resolveSrc) {
            stage.textContent = "无法读取本地媒体：缺少资源解析器";
            return;
        }
        void this.resolveSrc(spec.url).then((url) => {
            if (!media.isConnected) return;
            if (!url) {
                stage.textContent = `无法读取本地媒体：${spec.url}`;
                return;
            }
            media.src = url;
        }).catch((e) => {
            if (!media.isConnected) return;
            stage.textContent = `无法读取本地媒体：${(e as Error)?.message || e}`;
        });
    }

    toDOM(): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-media-embed";
        wrap.contentEditable = "false";

        let spec: MediaEmbedSpec;
        try {
            spec = parseMediaEmbedBlock(this.source);
        } catch (e) {
            const error = document.createElement("div");
            error.className = "syfe-media-embed__error";
            error.textContent = `无法嵌入媒体：${(e as Error)?.message || e}`;
            wrap.appendChild(error);
            return wrap;
        }

        const head = document.createElement("div");
        head.className = "syfe-media-embed__head";
        const badge = document.createElement("span");
        badge.className = `syfe-media-embed__badge syfe-media-embed__badge--${spec.kind}`;
        badge.textContent = spec.label;
        head.appendChild(badge);
        const title = document.createElement("span");
        title.className = "syfe-media-embed__title";
        title.textContent = spec.title;
        title.title = spec.title;
        head.appendChild(title);
        const open = document.createElement("button");
        open.type = "button";
        open.className = "syfe-media-embed__open";
        open.textContent = "在浏览器打开";
        open.addEventListener("mousedown", (e) => e.preventDefault());
        open.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            window.open(spec.url, "_blank", "noopener");
        });
        if (spec.local) open.style.display = "none";
        head.appendChild(open);
        wrap.appendChild(head);

        let subtitleHandle: MediaSubtitleHandle | null = null;
        let subtitleBtn: HTMLButtonElement | null = null;
        const mountSubtitles = (media: HTMLMediaElement, target: string) => {
            void attachMediaSubtitles(media, target, {captionHost: wrap}).then((handle) => {
                if (!handle || !media.isConnected) return;
                subtitleHandle = handle;
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "syfe-media-embed__subs";
                btn.textContent = "字幕";
                btn.title = `${handle.format.toUpperCase()}${handle.source === "embedded" ? " · 内嵌" : ""}（点击显隐）`;
                btn.addEventListener("mousedown", (e) => e.preventDefault());
                btn.addEventListener("click", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const on = subtitleHandle?.toggle();
                    btn.classList.toggle("is-on", on !== false);
                });
                btn.classList.add("is-on");
                subtitleBtn = btn;
                head.insertBefore(btn, open);
            });
        };
        const rangeEnded = (media: HTMLMediaElement) => {
            if (spec.end === undefined || media.currentTime < spec.end) return;
            if (spec.loop && spec.start !== undefined) {
                try {
                    media.currentTime = Math.min(spec.start, Math.max(0, (Number.isFinite(media.duration) ? media.duration : spec.start) - 0.05));
                } catch {
                    // 忽略
                }
                if (media.paused) void media.play().catch(() => {});
            } else {
                media.pause();
            }
        };
        const stage = document.createElement("div");
        stage.className = "syfe-media-embed__stage";
        stage.style.height = `${spec.kind === "audio" ? 64 : spec.kind === "link" ? 72 : spec.height}px`;
        if (spec.kind === "youtube" || spec.kind === "bilibili" || spec.kind === "vimeo") {
            const iframe = document.createElement("iframe");
            iframe.className = "syfe-media-embed__iframe";
            iframe.src = spec.embedUrl || spec.url;
            iframe.title = spec.title;
            iframe.loading = "lazy";
            iframe.referrerPolicy = "strict-origin-when-cross-origin";
            iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen";
            iframe.allowFullscreen = true;
            stage.appendChild(iframe);
        } else if (spec.kind === "video") {
            const video = document.createElement("video");
            video.className = "syfe-media-embed__media";
            video.controls = true;
            video.preload = "metadata";
            video.playsInline = true;
            this.applySource(video, spec, stage);
            video.addEventListener("loadedmetadata", () => {
                if (spec.start !== undefined && Number.isFinite(video.duration)) {
                    try {
                        video.currentTime = Math.min(spec.start, Math.max(0, video.duration - 0.1));
                    } catch {
                        // 忽略：元数据尚未可定位
                    }
                }
            });
            video.addEventListener("timeupdate", () => rangeEnded(video));
            stage.appendChild(video);
            if (spec.local) {
                const target = this.resolvePath?.(spec.url) || spec.url;
                mountSubtitles(video, target);
            }
        } else if (spec.kind === "audio") {
            const audio = document.createElement("audio");
            audio.className = "syfe-media-embed__media";
            audio.controls = true;
            audio.preload = "metadata";
            this.applySource(audio, spec, stage);
            audio.addEventListener("loadedmetadata", () => {
                if (spec.start !== undefined && Number.isFinite(audio.duration)) {
                    try {
                        audio.currentTime = Math.min(spec.start, Math.max(0, audio.duration - 0.1));
                    } catch {
                        // 忽略
                    }
                }
            });
            audio.addEventListener("timeupdate", () => rangeEnded(audio));
            stage.appendChild(audio);
            if (spec.local) {
                const target = this.resolvePath?.(spec.url) || spec.url;
                mountSubtitles(audio, target);
            }
        } else {
            stage.classList.add("syfe-media-embed__stage--link");
            const link = document.createElement("a");
            link.className = "syfe-media-embed__link";
            link.href = spec.url;
            link.target = "_blank";
            link.rel = "noreferrer noopener";
            link.textContent = spec.url;
            link.addEventListener("click", (e) => {
                e.preventDefault();
                window.open(spec.url, "_blank", "noopener");
            });
            stage.appendChild(link);
        }
        wrap.appendChild(stage);
        const meta = document.createElement("div");
        meta.className = "syfe-media-embed__meta";
        const range = spec.start !== undefined
            ? `${formatTime(spec.start)}${spec.end !== undefined ? ` – ${formatTime(spec.end)}` : " 起"}`
            : "";
        meta.textContent = range ? `${range}  ·  ${spec.url}` : spec.url;
        wrap.appendChild(meta);
        (wrap as any).__syfeMediaEmbed = {
            video: stage.querySelector("video, audio"),
            get subtitle() { return subtitleHandle; },
        };
        return wrap;
    }

    destroy(dom: HTMLElement): void {
        const info = (dom as any).__syfeMediaEmbed;
        try {
            info?.subtitle?.dispose?.();
        } catch {
            // 忽略
        }
        try {
            info?.video?.pause?.();
        } catch {
            // 忽略
        }
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(state: EditorState, opts: MediaEmbedOptions = {}): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new MediaEmbedWidget(block.source, opts.resolveSrc, opts.resolvePath),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

export function cm6MediaEmbed(opts: MediaEmbedOptions = {}): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: (state) => buildDecorations(state, opts),
        update: (value, tr) => tr.docChanged ? buildDecorations(tr.state, opts) : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}
