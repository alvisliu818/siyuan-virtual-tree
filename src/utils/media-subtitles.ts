// 嵌入式媒体字幕/歌词条（audio-player / media-extended 的同名字幕与歌词支持）
//
// 给 ```media / ```playlist 块里的本地 <video>/<audio> 挂载同名 .lrc/.srt/.vtt：
//  - 视频：显示单行字幕条（跟随当前时间切换）
//  - 音频：显示当前一句歌词（相当于单行歌词条）
// 不联网、不修改文件；查找逻辑复用 utils/lyrics.ts（先精确路径再大小写不敏感目录匹配）。
import {activeLyricIndex, loadLyricsForAudio, type LyricLine} from "./lyrics";
import {loadMediaPrefs} from "./media-prefs";

export interface MediaSubtitleHandle {
    readonly lines: LyricLine[];
    readonly format: string;
    readonly source: string;
    has(): boolean;
    isEnabled(): boolean;
    toggle(): boolean;
    setEnabled(on: boolean): void;
    dispose(): void;
}

export interface AttachMediaSubtitlesOptions {
    /** 音频内嵌歌词文本（可选，来自 parseAudioMetadata） */
    embeddedLyrics?: string;
    /** 字幕条插入位置（默认插在 media 后面） */
    captionHost?: HTMLElement;
    /** captionHost 内的参考节点：字幕条插在它前面 */
    before?: HTMLElement;
    /** 初始是否显示 */
    enabled?: boolean;
}

function buildCaptionEl(): HTMLElement {
    const el = document.createElement("div");
    el.className = "syfe-media-caption";
    el.hidden = true;
    return el;
}

/**
 * 异步加载同名字幕/歌词并给 media 挂上时间同步的 caption 条。
 * 返回 null 表示没有可用字幕/歌词。
 */
export async function attachMediaSubtitles(
    media: HTMLMediaElement,
    targetPath: string,
    opts: AttachMediaSubtitlesOptions = {},
): Promise<MediaSubtitleHandle | null> {
    if (!media || !targetPath) return null;
    const prefs = loadMediaPrefs();
    let loaded = null;
    try {
        loaded = await loadLyricsForAudio(targetPath, opts.embeddedLyrics, {
            subtitleFolderPath: prefs.subtitleFolderPath,
            language: prefs.defaultLanguage,
        });
    } catch {
        loaded = null;
    }
    if (!loaded?.lines.length) return null;
    if (!media.isConnected) return null;

    let enabled = opts.enabled !== undefined ? opts.enabled : prefs.enableSubtitle;
    const caption = buildCaptionEl();
    caption.dataset.source = loaded.source || "file";
    caption.dataset.format = loaded.format;
    const host = opts.captionHost;
    if (host) {
        if (opts.before && opts.before.parentElement === host) host.insertBefore(caption, opts.before);
        else host.appendChild(caption);
    } else if (media.parentElement) media.parentElement.insertBefore(caption, media.nextSibling);
    else media.addEventListener("loadedmetadata", () => {
        if (!caption.isConnected && media.parentElement) {
            media.parentElement.insertBefore(caption, media.nextSibling);
        }
    }, {once: true});

    const sync = () => {
        const idx = activeLyricIndex(loaded!.lines, Number.isFinite(media.currentTime) ? media.currentTime : 0);
        const line = enabled && idx >= 0 ? loaded!.lines[idx] : null;
        const text = line?.text || "";
        if (caption.textContent !== text) caption.textContent = text;
        caption.hidden = !text;
    };
    const onTime = () => sync();
    media.addEventListener("timeupdate", onTime);
    media.addEventListener("seeked", onTime);
    media.addEventListener("play", onTime);
    sync();

    return {
        lines: loaded.lines,
        format: loaded.format,
        source: loaded.source || "file",
        has: () => loaded!.lines.length > 0,
        isEnabled: () => enabled,
        toggle() {
            enabled = !enabled;
            sync();
            return enabled;
        },
        setEnabled(on: boolean) {
            enabled = on;
            sync();
        },
        dispose() {
            media.removeEventListener("timeupdate", onTime);
            media.removeEventListener("seeked", onTime);
            media.removeEventListener("play", onTime);
            try {
                caption.remove();
            } catch {
                // 忽略
            }
        },
    };
}