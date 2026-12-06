// 自定义附件保存目录(custom-attachment-location 的最小版)。
// 只作用于本插件发起的 /api/asset/upload:目录以工作空间 data 为根,
// 空值表示使用思源默认 assets/。不改变思源原生粘贴/拖入的保存位置。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "attachment-location.json";
let assetsDirPath = "";

export function getAttachmentAssetsDirPath(): string {
    return assetsDirPath;
}

// 规范化成内核要求的 /dir/ 形式;拒绝绝对路径、.. 和 Windows 非法字符。
export function normalizeAttachmentDir(raw: string): {path: string; error?: string} {
    const value = String(raw || "").trim();
    if (!value) return {path: ""};
    let s = value.replace(/\\/g, "/");
    if (/^[A-Za-z]:/.test(s) || s.startsWith("//")) {
        return {path: "", error: "请填写 data 下的相对目录，不要使用盘符或网络路径"};
    }
    s = s.replace(/^\/+|\/+$/g, "");
    const parts = s.split("/").filter(Boolean);
    if (!parts.length) return {path: ""};
    for (const part of parts) {
        if (part === "." || part === "..") {
            return {path: "", error: "目录不能包含 . 或 .."};
        }
        if (/[<>:"|?*\x00-\x1f]/.test(part)) {
            return {path: "", error: `目录名包含非法字符: ${part}`};
        }
    }
    return {path: "/" + parts.join("/") + "/"};
}

export async function initAttachmentLocation(plugin: Plugin): Promise<void> {
    assetsDirPath = "";
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        const normalized = normalizeAttachmentDir(src?.assetsDirPath || "");
        if (!normalized.error) assetsDirPath = normalized.path;
    } catch {
        assetsDirPath = "";
    }
}

export async function setAttachmentDir(plugin: Plugin, raw: string): Promise<string> {
    const normalized = normalizeAttachmentDir(raw);
    if (normalized.error) throw new Error(normalized.error);
    await plugin.saveData(STORAGE_KEY, {version: 1, assetsDirPath: normalized.path});
    assetsDirPath = normalized.path;
    return normalized.path;
}
