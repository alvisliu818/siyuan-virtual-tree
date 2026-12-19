import {extname} from "./path";
import {getFileIconFor as getExtFileIcon, getFolderIcon as getExtFolderIcon} from "../extensions/icon-theme-loader";

// 扩展名 → 思源内置 SVG icon id 映射(当无扩展图标主题时使用)
const ICON_MAP: Record<string, string> = {
    ".md": "iconMarkdown",
    ".markdown": "iconMarkdown",
    ".json": "iconCode",
    ".ipynb": "iconCode",
    ".js": "iconCode",
    ".jsx": "iconCode",
    ".ts": "iconCode",
    ".tsx": "iconCode",
    ".css": "iconCode",
    ".scss": "iconCode",
    ".less": "iconCode",
    ".html": "iconCode",
    ".htm": "iconCode",
    ".xml": "iconCode",
    ".yaml": "iconCode",
    ".yml": "iconCode",
    ".toml": "iconCode",
    ".ini": "iconCode",
    ".py": "iconCode",
    ".go": "iconCode",
    ".rs": "iconCode",
    ".java": "iconCode",
    ".c": "iconCode",
    ".h": "iconCode",
    ".cpp": "iconCode",
    ".sh": "iconCode",
    ".sql": "iconCode",
    ".svg": "iconImage",
    ".png": "iconImage",
    ".jpg": "iconImage",
    ".jpeg": "iconImage",
    ".gif": "iconImage",
    ".bmp": "iconImage",
    ".webp": "iconImage",
    ".pdf": "iconFile",
    // 音视频:思源内置 iconVideo / iconRecord(NodeAudio 用的也是 iconRecord)
    ".mp4": "iconVideo",
    ".m4v": "iconVideo",
    ".webm": "iconVideo",
    ".ogv": "iconVideo",
    ".mov": "iconVideo",
    ".mkv": "iconVideo",
    ".avi": "iconVideo",
    ".wmv": "iconVideo",
    ".flv": "iconVideo",
    ".mp3": "iconRecord",
    ".wav": "iconRecord",
    ".ogg": "iconRecord",
    ".m4a": "iconRecord",
    ".aac": "iconRecord",
    ".flac": "iconRecord",
    ".wma": "iconRecord",
    ".opus": "iconRecord",
};

// .sylink 思源文档链接文件的专用图标(与资源管理器 .ico 同一套设计)
const SYFE_LINK_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><defs><linearGradient id="t" x1="24" y1="16" x2="232" y2="240" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#5B9BFF"/><stop offset="1" stop-color="#2458E6"/></linearGradient><linearGradient id="l" x1="82" y1="122" x2="174" y2="170" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#3B82F6"/><stop offset="1" stop-color="#1D4ED8"/></linearGradient></defs><rect x="16" y="16" width="224" height="224" rx="56" fill="url(#t)"/><rect x="17.5" y="17.5" width="221" height="221" rx="54.5" fill="none" stroke="#fff" stroke-opacity=".18" stroke-width="3"/><path d="M86 44h62l40 40v122a18 18 0 0 1-18 18H86a18 18 0 0 1-18-18V62a18 18 0 0 1 18-18z" fill="#fff"/><path d="M148 44v32a8 8 0 0 0 8 8h32z" fill="#C9DDFF"/><path d="M118 122h-12a24 24 0 0 0 0 48h12M138 122h12a24 24 0 0 1 0 48h-12M112 146h32" fill="none" stroke="url(#l)" stroke-width="15" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SYFE_LINK_ICON_SRC = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(SYFE_LINK_ICON_SVG)}`;

// 根据文件名返回思源内置 icon id,未知类型返回 iconFile
export function getFileIcon(name: string): string {
    const ext = extname(name);
    return ICON_MAP[ext] || "iconFile";
}

// 生成文件图标的 HTML
// 如果激活了图标主题(扩展主题或内置 Material)，优先使用其 SVG 图标,否则回退到思源内置图标
export function fileIconHTML(name: string, context: "default" | "tab" = "default"): string {
    // .sylink（兼容旧 .syfe）是自有文档链接格式,始终用专用图标,不让图标主题回退成通用空白文件
    if (/\.(sylink|syfe)$/i.test(String(name || ""))) {
        return `<img class="syfe-tree__ext-icon syfe-tree__ext-icon--syfe" src="${SYFE_LINK_ICON_SRC}" alt="" />`;
    }
    const extIcon = getExtFileIcon(name, context);
    if (extIcon) {
        return `<img class="syfe-tree__ext-icon" src="${extIcon}" alt="" />`;
    }
    return `<svg class="b3-list-item__graphic"><use xlink:href="#${getFileIcon(name)}"></use></svg>`;
}

// 生成文件夹图标的 HTML
// name: 文件夹名(用于按名称匹配特定图标,如 src → folder-src)
// expanded: 是否展开状态(展开状态使用不同图标)
export function folderIconHTML(name?: string, expanded?: boolean): string {
    const extIcon = getExtFolderIcon(name, expanded);
    if (extIcon) {
        return `<img class="syfe-tree__ext-icon" src="${extIcon}" alt="" />`;
    }
    return `<svg class="b3-list-item__graphic"><use xlink:href="#iconFolder"></use></svg>`;
}

// 生成带 icon 的 SVG HTML(兼容旧接口)
export function iconHTML(iconId: string): string {
    return `<svg class="b3-list-item__graphic"><use xlink:href="#${iconId}"></use></svg>`;
}
