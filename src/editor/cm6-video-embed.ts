// CM6 Markdown 视频嵌入渲染与拖拽缩放（参考 media-journal 的嵌入尺寸与 addResizeHandle）。
//
// 只接管独占一行的视频嵌入：
//   ![alt|400](assets/demo.webm)
//   ![[assets/demo.webm|400]]
//   <video src="assets/demo.webm" controls width="400"></video>
// 显示原生 <video controls>，右下角手柄拖动后把宽度写回 Markdown 源行，
// 走编辑器文档变更 → 自动保存链路；不修改资源文件。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {loadMediaPrefs} from "../utils/media-prefs";
import {
    parseVideoEmbedLine,
    rewriteVideoEmbedWidth,
    splitVideoEmbedPath,
    normalizeVideoEmbedWidth,
    VIDEO_EMBED_MAX_WIDTH,
    VIDEO_EMBED_MIN_WIDTH,
    type VideoEmbedSpec,
} from "../utils/media-video-embed";

interface VideoEmbedLine {
    from: number;
    to: number;
    spec: VideoEmbedSpec;
}

function scanVideoEmbedLines(state: EditorState): VideoEmbedLine[] {
    const out: VideoEmbedLine[] = [];
    const doc = state.doc;
    let fence: {char: string; length: number} | null = null;
    for (let n = 1; n <= doc.lines; n++) {
        const line = doc.line(n);
        const text = line.text;
        const marker = /^\s*(`{3,}|~{3,})/.exec(text);
        if (fence) {
            if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length
                && text.slice(marker[0].length).trim() === "") {
                fence = null;
            }
            continue;
        }
        if (marker) {
            fence = {char: marker[1]![0]!, length: marker[1]!.length};
            continue;
        }
        // 跳过 MyST 冒号围栏块，避免吃掉指令内的视频语法
        if (/^\s*:{3,}/.test(text)) continue;
        const spec = parseVideoEmbedLine(text);
        if (!spec) continue;
        out.push({from: line.from, to: line.to, spec});
    }
    return out;
}

class VideoEmbedWidget extends WidgetType {
    constructor(
        readonly spec: VideoEmbedSpec,
        readonly from: number,
        readonly to: number,
        readonly resolveSrc?: (src: string) => Promise<string | null>,
    ) {
        super();
    }

    eq(other: VideoEmbedWidget): boolean {
        return other.spec.raw === this.spec.raw && other.from === this.from && other.to === this.to;
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-cm-video-embed";
        wrap.dataset.syfeVideoEmbed = "1";
        wrap.dataset.syfeVideoKind = this.spec.kind;
        wrap.contentEditable = "false";

        const video = document.createElement("video");
        video.className = "syfe-cm-video-embed__media";
        video.controls = true;
        video.playsInline = true;
        video.dataset.syfeVideoPath = this.spec.path;
        const prefs = loadMediaPrefs();
        video.preload = prefs.loadStrategy === "play" ? "none" : "metadata";
        video.volume = Math.max(0, Math.min(1, prefs.defaultVolume / 100));
        if (this.spec.width) video.style.width = `${this.spec.width}px`;
        const {path, fragment} = splitVideoEmbedPath(this.spec.path);
        const applySrc = (url: string) => {
            if (!video.isConnected) return;
            video.src = fragment && !/[#]/.test(url) ? `${url}${fragment}` : url;
        };
        if (this.resolveSrc) {
            this.resolveSrc(path).then((url) => applySrc(url || path)).catch(() => applySrc(path));
        } else {
            applySrc(path);
        }

        const handle = document.createElement("div");
        handle.className = "syfe-cm-video-embed__resize";
        handle.tabIndex = 0;
        handle.setAttribute("role", "separator");
        handle.setAttribute("aria-label", "拖动调整视频宽度");
        handle.title = "拖动调整视频宽度（120–2000px）";

        const persistWidth = (rawWidth: unknown) => {
            const width = normalizeVideoEmbedWidth(rawWidth);
            if (width === null) return;
            if (this.from < 0 || this.to > view.state.doc.length) return;
            const current = view.state.doc.sliceString(this.from, this.to);
            const next = rewriteVideoEmbedWidth(current, width);
            if (next !== current) {
                view.dispatch({changes: {from: this.from, to: this.to, insert: next}});
            }
        };

        let dragging = false;
        let pointerId = -1;
        let startX = 0;
        let startWidth = 0;
        let lastWidth = this.spec.width ?? 0;
        const onMove = (ev: PointerEvent) => {
            if (!dragging) return;
            ev.preventDefault();
            const next = normalizeVideoEmbedWidth(startWidth + ev.clientX - startX)
                ?? Math.max(VIDEO_EMBED_MIN_WIDTH, Math.min(VIDEO_EMBED_MAX_WIDTH, Math.round(startWidth + ev.clientX - startX)));
            lastWidth = next;
            video.style.width = `${next}px`;
            view.requestMeasure();
        };
        const finish = (ev: PointerEvent, commit: boolean) => {
            if (!dragging) return;
            dragging = false;
            wrap.classList.remove("is-resizing");
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onCancel);
            try {
                if (pointerId >= 0 && handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
            } catch {
                // 忽略
            }
            pointerId = -1;
            const finalWidth = normalizeVideoEmbedWidth(video.getBoundingClientRect().width || lastWidth);
            if (commit && finalWidth !== null) {
                lastWidth = finalWidth;
                persistWidth(finalWidth);
            }
            ev.preventDefault();
            view.requestMeasure();
        };
        const onUp = (ev: PointerEvent) => finish(ev, true);
        const onCancel = (ev: PointerEvent) => finish(ev, false);
        handle.addEventListener("pointerdown", (ev) => {
            if (ev.button !== 0) return;
            ev.preventDefault();
            ev.stopPropagation();
            dragging = true;
            pointerId = ev.pointerId;
            startX = ev.clientX;
            startWidth = Math.max(VIDEO_EMBED_MIN_WIDTH, video.getBoundingClientRect().width || this.spec.width || 320);
            wrap.classList.add("is-resizing");
            try {
                handle.setPointerCapture(ev.pointerId);
            } catch {
                // 忽略
            }
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
            window.addEventListener("pointercancel", onCancel);
        });
        // 键盘可用性：左右方向键微调 10px 并立即持久化
        handle.addEventListener("keydown", (ev) => {
            if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
            ev.preventDefault();
            ev.stopPropagation();
            const base = normalizeVideoEmbedWidth(video.getBoundingClientRect().width || this.spec.width || 320) || 320;
            const next = normalizeVideoEmbedWidth(base + (ev.key === "ArrowRight" ? 10 : -10));
            if (next !== null) {
                video.style.width = `${next}px`;
                persistWidth(next);
                view.requestMeasure();
            }
        });

        wrap.addEventListener("mousedown", (ev) => {
            const target = ev.target as HTMLElement | null;
            if (target?.closest(".syfe-cm-video-embed__resize")) return;
            // 让原生视频控件正常交互，但不要把编辑器选区拖进块内
            ev.stopPropagation();
        });
        wrap.appendChild(video);
        wrap.appendChild(handle);
        (wrap as any).__syfeVideoEmbed = {
            video,
            handle,
            spec: this.spec,
            persistWidth,
        };
        return wrap;
    }

    ignoreEvent(): boolean {
        return false;
    }
}

export interface Cm6MarkdownVideoEmbedOptions {
    resolveSrc?: (src: string) => Promise<string | null>;
}

export function cm6MarkdownVideoEmbeds(opts: Cm6MarkdownVideoEmbedOptions = {}): Extension {
    const build = (state: EditorState): DecorationSet => {
        const ranges: Array<Range<Decoration>> = [];
        for (const block of scanVideoEmbedLines(state)) {
            ranges.push(Decoration.replace({
                widget: new VideoEmbedWidget(block.spec, block.from, block.to, opts.resolveSrc),
                block: true,
            }).range(block.from, block.to));
        }
        return Decoration.set(ranges, true);
    };
    const field = StateField.define<DecorationSet>({
        create: (state) => build(state),
        update: (value, tr) => tr.docChanged ? build(tr.state) : value.map(tr.changes),
        provide: (f) => EditorView.decorations.from(f),
    });
    return [field];
}