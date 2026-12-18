// 音频封面解析(music-player 参考实现 coverFinder):
// 同目录 cover.* → 与音频同名的图片 → 音频内嵌封面。
import {readBinaryFile, readDir} from "../api/file";
import {basename, dirname} from "./path";
import {AudioMetadata} from "./audio-metadata";

export interface AudioCover {
    mime: string;
    data: Uint8Array;
    source: "folder" | "basename" | "embedded";
}

const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"]);

function extOf(name: string): string {
    const m = /\.([a-z0-9]+)$/i.exec(name);
    return m ? m[1].toLowerCase() : "";
}

function mimeForImage(name: string, data?: Uint8Array): string {
    const ext = extOf(name);
    if (ext === "png") return "image/png";
    if (ext === "webp") return "image/webp";
    if (ext === "gif") return "image/gif";
    if (ext === "bmp") return "image/bmp";
    if (ext === "avif") return "image/avif";
    if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
    if (data?.length) {
        if (data[0] === 0xff && data[1] === 0xd8) return "image/jpeg";
        if (data[0] === 0x89 && data[1] === 0x50) return "image/png";
        if (data[0] === 0x47 && data[1] === 0x49) return "image/gif";
        if (data[0] === 0x52 && data[1] === 0x49 && data[8] === 0x57) return "image/webp";
    }
    return "image/jpeg";
}

async function readImage(path: string, source: AudioCover["source"]): Promise<AudioCover | null> {
    try {
        const buf = await readBinaryFile(path);
        const data = new Uint8Array(buf);
        if (!data.length) return null;
        return {mime: mimeForImage(path, data), data, source};
    } catch {
        return null;
    }
}

/** 按参考顺序查找封面;文件系统读不到时返回内嵌封面或 null。 */
export async function resolveAudioCover(audioPath: string, meta?: AudioMetadata): Promise<AudioCover | null> {
    const dir = dirname(audioPath);
    const stem = basename(audioPath).replace(/\.[^.]+$/, "").toLowerCase();
    try {
        const entries = await readDir(dir);
        const images = entries
            .filter(e => !e.isDir && IMAGE_EXT.has(extOf(e.name)))
            .map(e => e.name)
            .sort((a, b) => a.localeCompare(b, "en"));
        const coverFile = images.find(n => n.replace(/\.[^.]+$/, "").toLowerCase() === "cover");
        if (coverFile) {
            const found = await readImage(`${dir}/${coverFile}`, "folder");
            if (found) return found;
        }
        const sameFile = images.find(n => n.replace(/\.[^.]+$/, "").toLowerCase() === stem);
        if (sameFile) {
            const found = await readImage(`${dir}/${sameFile}`, "basename");
            if (found) return found;
        }
    } catch {
        // 目录不可读时继续尝试内嵌封面
    }
    if (meta?.coverData?.length) {
        return {
            mime: meta.coverMime || mimeForImage("", meta.coverData),
            data: meta.coverData,
            source: "embedded",
        };
    }
    return null;
}