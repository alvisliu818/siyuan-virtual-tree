// 当前原生思源文档上下文：变量、事件与输出通道共用。
// 原生文档不是 Markdown 文件，路径按思源存储的 .sy 路径暴露；正文通过只读导出 API 获取。
import {exportMdContent, getBlockInfo} from "../api/file";
import {basename} from "./path";
import {toSystemPath} from "./system-path";

export interface ActiveNativeDocContext {
    id: string;
    /** 思源内核路径，如 /data/2024.../note.sy */
    filePath: string;
    /** 系统绝对路径 */
    systemPath: string;
    /** 文档标题（文件名去扩展名） */
    title: string;
    /** 所属笔记本名称（用于 {{folder_name}}） */
    folderName: string;
    text: string;
    selection: string;
    caret: {text: string; line: number; column: number; offset: number} | null;
}

/** 当前编辑器里的原生文档 id；没有打开原生文档时返回空串。 */
export function activeNativeDocId(): string {
    try {
        const focused = (document.activeElement as Element | null)?.closest?.(".protyle");
        const ownTitle = focused?.querySelector(".protyle-title[data-node-id]") as HTMLElement | null;
        if (ownTitle?.getAttribute("data-node-id")) return ownTitle.getAttribute("data-node-id") || "";
        // 页面里可能同时存在标题的 lite fragment（.protyle-title__rich），它不是真正的编辑器。
        const titles = Array.from(document.querySelectorAll(".protyle-title[data-node-id]")) as HTMLElement[];
        const title = titles.find(el => !el.closest(".protyle-title__rich"));
        return title?.getAttribute("data-node-id") || "";
    } catch {
        return "";
    }
}

function nativeSelection(): {selection: string; caret: ActiveNativeDocContext["caret"]} {
    try {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return {selection: "", caret: null};
        const selection = sel.isCollapsed ? "" : String(sel);
        const node = sel.anchorNode;
        const el = (node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement) || null;
        const block = el?.closest?.("[data-node-id]") as HTMLElement | null;
        const text = (block?.textContent || "").trim();
        return {
            selection,
            caret: text ? {text, line: 0, column: sel.anchorOffset || 0, offset: sel.anchorOffset || 0} : null,
        };
    } catch {
        return {selection: "", caret: null};
    }
}

const textCache = new Map<string, {at: number; text: string}>();

/** 读取当前原生文档的路径、Markdown 正文与选区；失败时返回空字段，不抛错。 */
export async function getActiveNativeDocContext(): Promise<ActiveNativeDocContext | null> {
    const id = activeNativeDocId();
    if (!id) return null;
    let info: {box?: string; path?: string; rootID?: string; rootTitle?: string} = {};
    try {
        info = await getBlockInfo(id);
    } catch {
        // 路径读取失败时仍可用于选区/正文
    }
    const kernelPath = info.box && info.path ? `/data/${info.box}${info.path}` : "";
    const systemPath = kernelPath ? toSystemPath(kernelPath) : "";
    if (kernelPath) rememberNativeDocPath(id, kernelPath);
    const title = String(info.rootTitle || (info.path ? basename(info.path).replace(/\.sy$/i, "") : "")).trim();
    const folderName = String(((window as any)?.siyuan?.notebooks || []).find((n: any) => n && n.id === info.box)?.name || "");
    let text = "";
    const cached = textCache.get(id);
    if (cached && Date.now() - cached.at < 2000) {
        text = cached.text;
    } else {
        try {
            const exported = await exportMdContent(id);
            text = exported?.content || "";
            textCache.set(id, {at: Date.now(), text});
            if (textCache.size > 8) {
                const first = textCache.keys().next().value;
                if (first) textCache.delete(first);
            }
        } catch {
            // 导出失败时留空，变量仍然保留
        }
    }
    const sel = nativeSelection();
    return {id, filePath: kernelPath, systemPath, title, folderName, text, ...sel};
}

/** 供同步调用方使用：已知当前原生文档 id 时返回缓存路径（没有则空串）。 */
export function activeNativeFilePath(): string {
    const id = activeNativeDocId();
    if (!id) return "";
    return nativePathCache.get(id) || "";
}

const nativePathCache = new Map<string, string>();

/** 记录一次路径查询结果，供事件处理里的同步 file 变量使用。 */
export function rememberNativeDocPath(id: string, filePath: string): void {
    if (id && filePath) nativePathCache.set(id, filePath);
}

/** 轻量刷新当前原生文档路径缓存（不导出正文），供切换文档事件同步使用。 */
export async function warmActiveNativeDocPath(): Promise<string> {
    const id = activeNativeDocId();
    if (!id) return "";
    const cached = nativePathCache.get(id);
    if (cached) return cached;
    try {
        const info = await getBlockInfo(id);
        const filePath = info.box && info.path ? `/data/${info.box}${info.path}` : "";
        rememberNativeDocPath(id, filePath);
        return filePath;
    } catch {
        return "";
    }
}
