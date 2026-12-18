// Obsidian scrolling 剩余显示选项：把配置映射到 documentElement 的全局类/CSS 变量，
// 让 markdown 编辑器（CM6 / 阅读态）与虚拟文档树在不重建实例的情况下跟随设置生效。
import type {EditorConfig} from "../types";

export function normalizeScrollingLineLength(raw: string | undefined): string {
    const value = String(raw ?? "").trim();
    if (/^\d+(?:\.\d+)?(px|ch|%|rem|em|vw)$/i.test(value)) return value;
    return "760px";
}

export function applyScrollingPreferences(config: Partial<EditorConfig> | null | undefined): void {
    if (typeof document === "undefined" || !document.documentElement) return;
    const root = document.documentElement;
    root.classList.toggle("syfe-scroll-line-length", config?.scrollingLineLengthEnabled === true);
    root.style.setProperty("--syfe-scroll-line-width", normalizeScrollingLineLength(config?.scrollingLineLength));

    const barMode = config?.scrollingScrollbarMode || "default";
    root.classList.toggle("syfe-scrollbar-hidden", barMode === "hidden");
    root.classList.toggle("syfe-scrollbar-auto", barMode === "auto");
    root.classList.toggle("syfe-scroll-tree-horizontal", config?.scrollingFileTreeHorizontal === true);
}