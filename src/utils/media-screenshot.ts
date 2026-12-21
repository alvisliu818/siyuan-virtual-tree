// 视频当前帧截图（media-extended 的 Copy screenshot / Save screenshot 按功能并入）。
// 用 canvas 抓取当前 <video> 帧：支持复制到剪贴板，或上传为思源资源并插入笔记。
// 另并入 screenshotFormat / screenshotQuality / screenshotFolderPath 设置。
import {uploadAsset} from "../api/file";
import {basename} from "./path";
import type {MediaScreenshotFormat} from "./media-prefs";

const SCREENSHOT_MIME: Record<MediaScreenshotFormat, string> = {
    png: "image/png",
    jpeg: "image/jpeg",
    webp: "image/webp",
};

const SCREENSHOT_EXT: Record<MediaScreenshotFormat, string> = {
    png: "png",
    jpeg: "jpg",
    webp: "webp",
};

export interface ScreenshotOptions {
    format?: MediaScreenshotFormat;
    /** 0.1–1，仅 jpeg/webp 生效 */
    quality?: number;
}

function resolveFormat(format: unknown): MediaScreenshotFormat {
    return format === "jpeg" || format === "webp" ? format : "png";
}

/** 截图目录归一成思源 uploadAsset 的 assetsDirPath；空返回空串（沿用附件位置设置）。 */
export function normalizeScreenshotFolderPath(raw: unknown): string {
    const p = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!p) return "";
    if (/^data(\/|$)/i.test(p)) return `/${p}`;
    if (/^assets(\/|$)/i.test(p)) return `/data/${p}`;
    return `/data/${p}`;
}

export async function captureVideoFrameBlob(video: HTMLVideoElement, options?: ScreenshotOptions): Promise<Blob> {
    if (!video) throw new Error("没有可用的视频元素");
    if (!video.videoWidth || !video.videoHeight) throw new Error("视频画面尚未就绪");
    const format = resolveFormat(options?.format);
    const mime = SCREENSHOT_MIME[format];
    const quality = Math.max(0.1, Math.min(1, Number(options?.quality) || 0.92));
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建画布上下文");
    try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch (e) {
        throw new Error(`抓取视频帧失败（可能是跨域视频）: ${(e as Error)?.message || e}`);
    }
    return await new Promise<Blob>((resolve, reject) => {
        try {
            canvas.toBlob((blob) => {
                if (blob) resolve(blob);
                else reject(new Error(`生成 ${format.toUpperCase()} 失败`));
            }, mime, format === "png" ? undefined : quality);
        } catch (e) {
            reject(new Error(`导出 ${format.toUpperCase()} 失败: ${(e as Error)?.message || e}`));
        }
    });
}

export async function copyVideoFrameToClipboard(video: HTMLVideoElement, options?: ScreenshotOptions): Promise<void> {
    const format = resolveFormat(options?.format);
    const blob = await captureVideoFrameBlob(video, options);
    const clipboard = navigator.clipboard as any;
    const ClipboardItemCtor = (window as any).ClipboardItem;
    if (!clipboard?.write || !ClipboardItemCtor) {
        throw new Error("当前环境不支持写入图片剪贴板，请改用「截图保存到笔记」");
    }
    await clipboard.write([new ClipboardItemCtor({[SCREENSHOT_MIME[format]]: blob})]);
}

function pad(n: number, w = 2): string {
    return String(n).padStart(w, "0");
}

export function buildScreenshotName(path: string, seconds: number, format: MediaScreenshotFormat = "png"): string {
    const stem = basename(path).replace(/\.[^.]+$/, "");
    const t = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const totalMs = Math.round(t * 1000);
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    return `${stem}-${pad(h)}-${pad(m)}-${pad(s)}-${pad(ms, 3)}.${SCREENSHOT_EXT[resolveFormat(format)]}`;
}

export async function saveVideoFrameAsAsset(
    video: HTMLVideoElement,
    mediaPath: string,
    options?: ScreenshotOptions & {seconds?: number; folderPath?: string},
): Promise<string> {
    const format = resolveFormat(options?.format);
    const seconds = options?.seconds ?? video.currentTime ?? 0;
    const blob = await captureVideoFrameBlob(video, options);
    const name = buildScreenshotName(mediaPath, seconds, format);
    const folder = normalizeScreenshotFolderPath(options?.folderPath);
    return await uploadAsset(name, blob, folder || undefined, mediaPath);
}