// 视频当前帧截图（media-extended 的 Copy screenshot / Save screenshot 按功能并入）。
// 用 canvas 抓取当前 <video> 帧：支持复制到剪贴板，或上传为思源资源并插入笔记。
import {uploadAsset} from "../api/file";
import {basename} from "./path";

export async function captureVideoFrameBlob(video: HTMLVideoElement): Promise<Blob> {
    if (!video) throw new Error("没有可用的视频元素");
    if (!video.videoWidth || !video.videoHeight) throw new Error("视频画面尚未就绪");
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
                else reject(new Error("生成 PNG 失败"));
            }, "image/png");
        } catch (e) {
            reject(new Error(`导出 PNG 失败: ${(e as Error)?.message || e}`));
        }
    });
}

export async function copyVideoFrameToClipboard(video: HTMLVideoElement): Promise<void> {
    const blob = await captureVideoFrameBlob(video);
    const clipboard = navigator.clipboard as any;
    const ClipboardItemCtor = (window as any).ClipboardItem;
    if (!clipboard?.write || !ClipboardItemCtor) {
        throw new Error("当前环境不支持写入图片剪贴板，请改用「截图保存到笔记」");
    }
    await clipboard.write([new ClipboardItemCtor({"image/png": blob})]);
}

function pad(n: number, w = 2): string {
    return String(n).padStart(w, "0");
}

export function buildScreenshotName(path: string, seconds: number): string {
    const stem = basename(path).replace(/\.[^.]+$/, "");
    const t = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const totalMs = Math.round(t * 1000);
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    return `${stem}-${pad(h)}-${pad(m)}-${pad(s)}-${pad(ms, 3)}.png`;
}

export async function saveVideoFrameAsAsset(video: HTMLVideoElement, mediaPath: string): Promise<string> {
    const blob = await captureVideoFrameBlob(video);
    const name = buildScreenshotName(mediaPath, video.currentTime || 0);
    const url = await uploadAsset(name, blob, undefined, mediaPath);
    return url;
}