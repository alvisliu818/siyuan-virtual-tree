// 音频档案来源笔记通用工具（参考 audio-recorder settings/ProfileNoteStore / ProfileTextSource）。
// 章节指引、快速口述润色档案、转写词典等 profile 可把正文来源绑定到 vault 普通 .md 笔记：
// 每次运行前读取笔记正文（忽略 YAML frontmatter），缺失/读取失败时保留上次缓存正文。
// 不新增独立模块目录，也不依赖第三方库。
import {readTextFile} from "../api/file";

/** 规范化 note-backed 来源路径：仅接受 .md 笔记，统一正斜杠并去掉 file:// 前缀。 */
export function normalizeProfileSourcePath(raw: unknown): string {
    let s = typeof raw === "string" ? raw.trim() : "";
    if (!s) return "";
    s = s.replace(/\\/g, "/").replace(/^file:\/{2,3}/i, "");
    if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
    s = s.replace(/\/+/g, "/");
    return /\.md$/i.test(s) ? s : "";
}

/** 去掉 YAML frontmatter，返回笔记正文（参考 ProfileNoteStore.noteBody）。 */
export function profileNoteBody(content: string): string {
    const text = String(content ?? "");
    const match = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
    return match ? text.slice(match[0].length) : text;
}

/** 读取 note-backed 来源笔记正文（忽略 frontmatter）；非法路径/读取失败向上抛出。 */
export async function readProfileNoteBody(sourcePath: string): Promise<string> {
    const path = normalizeProfileSourcePath(sourcePath);
    if (!path) throw new Error("来源必须是 .md 笔记路径");
    return profileNoteBody(await readTextFile(path));
}

export interface ResolvedProfileText {
    text: string;
    /** note=本次从笔记读取成功；typed=未绑定笔记；fallback=笔记读取失败沿用缓存 */
    source: "typed" | "note" | "fallback";
    path?: string;
    error?: string;
}

/**
 * 解析一次运行要应用的 profile 正文：
 * - 未绑定 sourcePath：直接使用已保存的正文；
 * - 绑定 sourcePath：运行前读取笔记最新正文；
 * - 笔记缺失/不可读：沿用上次读取的缓存正文，并返回 error 供调用方提示。
 */
export async function resolveProfileText(
    sourcePath: string | undefined,
    fallbackText: string,
): Promise<ResolvedProfileText> {
    const path = normalizeProfileSourcePath(sourcePath);
    if (!path) return {text: String(fallbackText || ""), source: "typed"};
    try {
        return {text: await readProfileNoteBody(path), source: "note", path};
    } catch (e: any) {
        return {
            text: String(fallbackText || ""),
            source: "fallback",
            path,
            error: String(e?.message || e || "无法读取来源笔记"),
        };
    }
}