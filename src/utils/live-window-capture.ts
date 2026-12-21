// 实时转写窗口截图（参考 audio-recorder live/windowCapture 与 windowPickerModal）：
// 通过 Electron desktopCapturer 列出可截图窗口，按窗口标题/ID 取缩略图 PNG。
// 不可用的宿主（无 remote/desktopCapturer）静默返回空列表，不影响实时转写主流程。

import {getNativeRequire} from "./native-require";

export interface CapturableWindow {
    id: string;
    name: string;
}

interface CapturerSource {
    id?: unknown;
    name?: unknown;
    thumbnail?: {toPNG?: () => ArrayBuffer | Uint8Array} | null;
}

interface DesktopCapturer {
    getSources: (options: {
        types: string[];
        thumbnailSize?: {width: number; height: number};
        fetchWindowIcons?: boolean;
    }) => Promise<CapturerSource[]>;
}

interface ElectronRemote {
    getBuiltin?: (name: string) => unknown;
    desktopCapturer?: unknown;
    require?: (id: string) => {desktopCapturer?: unknown};
}

export const LIVE_SCREENSHOT_WIDTH = 1920;
export const LIVE_SCREENSHOT_HEIGHT = 1080;

function desktopCapturer(): DesktopCapturer | null {
    const candidatesReq: Array<((id: string) => any) | null> = [
        (() => {
            try {
                return typeof (window as any).require === "function" ? (window as any).require.bind(window) : null;
            } catch {
                return null;
            }
        })(),
        (() => {
            try {
                return getNativeRequire();
            } catch {
                return null;
            }
        })(),
    ];
    for (const req of candidatesReq) {
        if (!req) continue;
        let electron: any;
        try {
            electron = req("electron");
        } catch {
            continue;
        }
        const remote = electron?.remote as ElectronRemote | undefined;
        const reads = [
            () => remote?.getBuiltin?.("desktopCapturer"),
            () => remote?.desktopCapturer,
            () => remote?.require?.("electron")?.desktopCapturer,
            () => electron?.desktopCapturer,
        ];
        for (const read of reads) {
            try {
                const found = read() as DesktopCapturer | undefined;
                if (typeof found?.getSources === "function") return found;
            } catch {
                // 当前入口不可用，尝试下一种
            }
        }
    }
    return null;
}

export function normalizeCapturableWindows(sources: unknown): CapturableWindow[] {
    if (!Array.isArray(sources)) return [];
    const seen = new Set<string>();
    const out: CapturableWindow[] = [];
    for (const raw of sources) {
        const src = raw as CapturerSource;
        const id = String(src?.id ?? "").trim();
        const name = String(src?.name ?? "").trim();
        if (!id || !name) continue;
        const key = `${id}\u0000${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({id, name});
    }
    return out;
}

/** 列出当前可截图的窗口标题（无 capturer 或失败返回空数组）。 */
export async function listCapturableWindows(): Promise<CapturableWindow[]> {
    const capturer = desktopCapturer();
    if (!capturer) return [];
    try {
        const sources = await capturer.getSources({types: ["window"]});
        return normalizeCapturableWindows(sources);
    } catch {
        return [];
    }
}

function toPngBuffer(source: CapturerSource | undefined): ArrayBuffer | null {
    try {
        const png = source?.thumbnail?.toPNG?.();
        if (!png) return null;
        if (png instanceof ArrayBuffer) return png;
        if (ArrayBuffer.isView(png)) {
            return png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer;
        }
        return null;
    } catch {
        return null;
    }
}

/** 按窗口标题截取 PNG（精确匹配优先，其次包含匹配；每次实时重新列源避免窗口 ID 过期）。 */
export async function captureWindowByName(
    name: string,
    width = LIVE_SCREENSHOT_WIDTH,
    height = LIVE_SCREENSHOT_HEIGHT,
): Promise<ArrayBuffer | null> {
    const wanted = String(name || "").trim();
    if (!wanted) return null;
    const capturer = desktopCapturer();
    if (!capturer) return null;
    try {
        const sources = await capturer.getSources({
            types: ["window"],
            thumbnailSize: {width, height},
        });
        const source = sources.find(item => String(item?.name ?? "").trim() === wanted)
            ?? sources.find(item => String(item?.name ?? "").includes(wanted));
        return toPngBuffer(source);
    } catch {
        return null;
    }
}

/** 按桌面源 ID 截取 PNG（找不到返回 null）。 */
export async function captureWindowPng(
    windowId: string,
    width = LIVE_SCREENSHOT_WIDTH,
    height = LIVE_SCREENSHOT_HEIGHT,
): Promise<ArrayBuffer | null> {
    const wanted = String(windowId || "").trim();
    if (!wanted) return null;
    const capturer = desktopCapturer();
    if (!capturer) return null;
    try {
        const sources = await capturer.getSources({
            types: ["window"],
            thumbnailSize: {width, height},
        });
        return toPngBuffer(sources.find(item => String(item?.id ?? "") === wanted));
    } catch {
        return null;
    }
}

/** 实时转写截图文件名（按本地时间生成，同一秒重名时由 uploadAsset 去重）。 */
export function liveScreenshotFileName(kind: string, now: Date): string {
    const p = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
    const safeKind = String(kind || "截屏").replace(/[\\/:*?"<>|]+/g, "-").trim() || "截屏";
    return `实时转写-${stamp}-${safeKind}.png`;
}