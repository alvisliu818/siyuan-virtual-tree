// 插件内唯一类型标识与常量
// 注:WORKSPACE_ROOT 定义在 utils/path.ts(避免与 path.ts 形成循环依赖)
import {extname, SIYUAN_ROOT} from "./utils/path";

// 插件名(与 plugin.json 的 name 一致)。插件数据存储目录 data/storage/petal/<名>/ 由它拼出,
// 深层模块拿不到 plugin 实例,只能按约定硬编码。
export const PLUGIN_NAME = "siyuan-virtual-tree";
// 局域网/OneDrive 同步任务配置变化:虚拟文档树据此刷新行末同步状态圆点
export const SYNC_TASKS_CHANGED_EVENT = "syfe:sync-tasks-changed";

export const TAB_TYPE = "siyuan-file-editor-tab";
export const IMAGE_TAB_TYPE = "siyuan-file-editor-image";
export const OFFICE_TAB_TYPE = "siyuan-file-editor-office";
// Word 排版预览(docx-preview 只读,保留分页/页眉页脚)
export const DOCX_PREVIEW_TAB_TYPE = "siyuan-file-editor-docx-preview";
export const SEARCH_TAB_TYPE = "siyuan-file-editor-search";
// 版本比较页签(历史版本 ↔ 当前内容,或两个历史版本互比)
export const DIFF_TAB_TYPE = "siyuan-file-editor-diff";
export const TERMINAL_TAB_TYPE = "siyuan-file-editor-terminal";
export const MARKDOWN_TAB_TYPE = "siyuan-file-editor-markdown";
// 音视频播放器 Tab(视频/音频文件不进文本编辑器,也不再提示"二进制文件")
export const MEDIA_TAB_TYPE = "siyuan-file-editor-media";
// PDF 查看 Tab(PDF.js 自建阅读器：canvas + 文本层，支持划词查词/生词本/AI 翻译)
export const PDF_TAB_TYPE = "siyuan-file-editor-pdf";
// 新标签页(接管顶部「+」后打开的启动台:搜索 + 固定 + 最近打开 + 收藏)
export const START_TAB_TYPE = "siyuan-file-editor-start";
// Jupyter Notebook(.ipynb)查看与编辑 Tab
export const NOTEBOOK_TAB_TYPE = "siyuan-file-editor-notebook";
// Excalidraw(.excalidraw JSON)只读预览 Tab
export const EXCALIDRAW_TAB_TYPE = "siyuan-file-editor-excalidraw";
// JSON Canvas(.canvas)编辑器 Tab(advanced-canvas 按功能实现)
export const CANVAS_TAB_TYPE = "siyuan-file-editor-canvas";
// 消息中心 Tab(监听思源 snackbar,按日期归档;并入自 obsidian-messages)
export const MESSAGES_TAB_TYPE = "siyuan-file-editor-messages";
// 局域网同步「详细日志」Tab:逐文件、逐块流水账,可按任务/级别过滤
export const LAN_DETAIL_LOG_TAB_TYPE = "siyuan-file-editor-lan-detail-log";
export const DOCK_TYPE = "siyuan-file-editor-dock";
// 侧边栏「最近使用」面板(展示最近打开的文件)
export const RECENT_DOCK_TYPE = "siyuan-file-editor-recent-dock";
// 侧边栏「标签」面板(按标签聚合文件/文件夹,文件夹可就地展开)
export const TAG_DOCK_TYPE = "siyuan-file-editor-tag-dock";
// 侧边栏「虚拟文档树」面板(用户自建树,初始为空,可挂载文件/文件夹/思源文档/思源块)
export const MOUNT_TREE_DOCK_TYPE = "siyuan-file-editor-mount-tree-dock";
// 侧边栏「日志流」面板(用思源原生文档承载的每日日志,按日期连续流)
export const JOURNALS_DOCK_TYPE = "siyuan-file-editor-journals-dock";
// 日志流独立页签(宽屏连续流;移动端走同等视图的浮层)
export const JOURNALS_TAB_TYPE = "siyuan-file-editor-journals";
export const BACKLINK_DOCK_TYPE = "siyuan-file-editor-backlink-dock";
export const MOUNT_TREE_TAB_TYPE = "siyuan-file-editor-mount-tree";
// 侧边栏「文档属性」面板(思源文档块属性编辑,跟随当前活动文档)
export const DOC_PROPERTIES_DOCK_TYPE = "siyuan-file-editor-doc-properties-dock";
// 侧边栏「终端」面板(复用终端 Tab 的 xterm + 三后端实现,常驻侧栏底部)
export const TERMINAL_DOCK_TYPE = "siyuan-file-editor-terminal-dock";
// 侧边栏「Git」面板(本地仓库 status/diff/暂存/提交/推送/拉取/分支/历史;仅桌面端)
export const GIT_DOCK_TYPE = "siyuan-file-editor-git-dock";
// 侧边栏「OneDrive 同步」面板(任务状态/进度/手动同步/预览差异)
export const OD_SYNC_DOCK_TYPE = "siyuan-file-editor-od-sync-dock";
export const LAN_SYNC_DOCK_TYPE = "siyuan-file-editor-lan-sync-dock";
// 侧边栏「局域网收发」面板（LocalSend 风格：添加文件/文件夹监控修改与发送记录、临时收发）
export const LAN_TRANSFER_DOCK_TYPE = "siyuan-file-editor-lan-transfer-dock";
// 侧边栏「局域网设备」面板（UDP 发现本机与同网段设备、经转发接入的移动端）
export const LAN_DEVICES_DOCK_TYPE = "siyuan-file-editor-lan-devices-dock";
// 侧边栏「卡片」面板（可下拉切换任意看板卡片）
export const DASH_CARD_DOCK_TYPE = "siyuan-file-editor-dash-card-dock";
// 侧边栏「分享收件箱」面板(其他 App 分享进思源的附件,导入后可打开/再次分享)
export const SHARE_INBOX_DOCK_TYPE = "siyuan-file-editor-share-inbox-dock";

// Markdown 扩展名(由独立的 Markdown Tab 打开,支持所见即所得/源码双模式)
export const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);

// 是否为 Markdown 文件
export function isMarkdownFile(path: string): boolean {
    return MARKDOWN_EXTENSIONS.has(extname(path));
}

// 是否为 PDF(走原生 PDF Tab,只读)
export function isPdfFile(path: string): boolean {
    return extname(path) === ".pdf";
}

// 是否为 Excalidraw 绘图(纯 JSON / JSON 后缀 / Obsidian 的 .excalidraw.md)
export function isExcalidrawFile(path: string): boolean {
    return /\.excalidraw(\.md|\.json)?$/i.test(path);
}

// 是否为 JSON Canvas(.canvas)
export function isCanvasFile(path: string): boolean {
    return extname(path) === ".canvas";
}

// 终端服务默认 WebSocket 地址
export const DEFAULT_TERMINAL_SERVER_URL = "ws://127.0.0.1:9800";

// 插件数据存储键
export const STORAGE_CONFIG = "config.json";
// 思源文档挂载记录(挂到真实目录下的 sydoc:// 虚拟条目)
export const STORAGE_SY_MOUNTS = "sy-mounts.json";
// 百度网盘配置(Cookie 凭据与同步空间目录,bdpan:// 虚拟条目依赖)
export const STORAGE_BD_CONFIG = "baidu-pan.json";
export const STORAGE_OD_CONFIG = "onedrive.json";
export const STORAGE_MAIL_CONFIG = "outlook-mail.json";
export const STORAGE_IMAP_CONFIG = "imap-mail.json";
// Git 仓库配置(GitHub / Gitee 访问令牌,github:// 与 gitee:// 虚拟条目依赖)
export const STORAGE_GIT_CONFIG = "git-repo.json";
// 插件库注册表(库内链接条目 → 外部真实路径 + Git 远端绑定)
export const STORAGE_LIBRARY = "library.json";

// 文件浏览根目录(思源工作空间 data 目录)
export const WORKSPACE_ROOT = SIYUAN_ROOT;

// 搜索时识别为文本的扩展名
export const TEXT_EXTENSIONS = new Set([
    ".md", ".markdown", ".txt", ".json", ".json5", ".excalidraw", ".js", ".jsx", ".ts", ".tsx",
    ".css", ".scss", ".less", ".html", ".htm", ".xml", ".svg", ".yaml", ".yml",
    ".toml", ".ini", ".conf", ".cfg", ".py", ".go", ".rs", ".java", ".c", ".h",
    ".cpp", ".hpp", ".cs", ".rb", ".php", ".sh", ".bash", ".zsh", ".sql",
    ".graphql", ".gql", ".vue", ".svelte", ".env", ".gitignore", ".log",
]);

// 二进制扩展名(不在编辑器中打开)
export const BINARY_EXTENSIONS = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".tiff",
    ".pdf", ".zip", ".gz", ".tar", ".rar", ".7z",
    ".mp3", ".mp4", ".wav", ".webm", ".mov", ".avi",
    ".ttf", ".otf", ".woff", ".woff2", ".eot",
    ".exe", ".dll", ".so", ".dylib", ".class", ".jar", ".war", ".apk",
    ".bin", ".dat", ".iso", ".dmg", ".msi", ".wasm", ".pyc", ".o", ".a", ".lib", ".obj",
    ".db", ".sqlite", ".sqlite3", ".pak", ".psd",
]);

// 图片扩展名(以图片查看 Tab 打开,而非文本编辑器)
export const IMAGE_EXTENSIONS = new Set([
    ".png", ".jpg", ".jpeg", ".jfif", ".pjpeg", ".gif", ".bmp", ".ico",
    ".webp", ".tif", ".tiff", ".svg", ".apng", ".avif",
]);

// ===== Jupyter Notebook 支持 =====
// .ipynb 由独立的 Notebook Tab 打开(单元格渲染/编辑;不支持内核执行,仅显示已保存的输出)
export function isNotebookFile(path: string): boolean {
    return getExt(path) === ".ipynb";
}

// ===== Office 文档支持 =====
// 电子表格:可在内嵌表格编辑器中编辑
export const SPREADSHEET_EXTENSIONS = new Set([".xlsx", ".xlsm", ".csv", ".tsv"]);
// 文档:docx → HTML 富文本编辑
export const DOCUMENT_EXTENSIONS = new Set([".docx"]);
// 演示文稿:pptx 渲染预览 + 文本级编辑
export const PRESENTATION_EXTENSIONS = new Set([".pptx"]);
// 旧版二进制格式(Office 97-2003 / WPS),JS 无法可靠解析,走外部应用打开
export const LEGACY_OFFICE_EXTENSIONS = new Set([
    ".doc", ".xls", ".ppt", ".wps", ".et", ".dps", ".dot", ".xlt", ".pot",
]);

// Office 文档类型
export type OfficeKind = "spreadsheet" | "document" | "presentation" | "legacy";

// 取小写扩展名(含点)
// 用 extname(基于 basename)而非 split("/").pop(),才能正确处理 Windows 反斜杠路径
export function getExt(path: string): string {
    return extname(path);
}

// 判断路径属于哪种 Office 文档;非 Office 文件返回 null
export function getOfficeKind(path: string): OfficeKind | null {
    const ext = getExt(path);
    if (SPREADSHEET_EXTENSIONS.has(ext)) return "spreadsheet";
    if (DOCUMENT_EXTENSIONS.has(ext)) return "document";
    if (PRESENTATION_EXTENSIONS.has(ext)) return "presentation";
    if (LEGACY_OFFICE_EXTENSIONS.has(ext)) return "legacy";
    return null;
}

// 是否为需要走 Office Tab 的文档
export function isOfficeFile(path: string): boolean {
    return getOfficeKind(path) !== null;
}

// 根据路径扩展名判断是否为图片文件
export function isImageFile(path: string): boolean {
    return IMAGE_EXTENSIONS.has(extname(path));
}

// 图片扩展名 → MIME 类型映射
const IMAGE_MIME_MAP: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".jfif": "image/jpeg",
    ".pjpeg": "image/jpeg",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".webp": "image/webp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".svg": "image/svg+xml",
    ".apng": "image/apng",
    ".avif": "image/avif",
};

// 根据路径扩展名推断图片 MIME 类型
export function getImageMime(path: string): string {
    return IMAGE_MIME_MAP[extname(path)] || "application/octet-stream";
}

// ===== 音视频支持 =====
// 视频扩展名(以播放器 Tab 打开)
// ⚠ .ts/.mts 同时是 TypeScript 源码扩展名,这里不按视频处理:代码文件优先,
//   MPEG-TS 视频可用 .m2ts,或改名/外部播放器打开。
export const VIDEO_EXTENSIONS = new Set([
    ".mp4", ".m4v", ".webm", ".ogv", ".mov", ".mkv", ".avi", ".wmv",
    ".flv", ".3gp", ".3g2", ".mpg", ".mpeg", ".mpe", ".m2ts",
]);

// 音频扩展名(以播放器 Tab 打开)
export const AUDIO_EXTENSIONS = new Set([
    ".mp3", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".flac", ".wma",
    ".opus", ".weba", ".aiff", ".aif", ".aifc", ".mid", ".midi", ".amr",
]);

// 音视频类型
export type MediaKind = "video" | "audio";

// 判断路径属于哪种媒体;非音视频文件返回 null
// http(s) URL 先去掉查询串/锚点，兼容 CDN 直链（如 https://x/a.mp3?token=1）
export function getMediaKind(path: string): MediaKind | null {
    const clean = /^https?:\/\//i.test(path) ? (path.split(/[?#]/)[0] || path) : path;
    const ext = extname(clean);
    if (VIDEO_EXTENSIONS.has(ext)) return "video";
    if (AUDIO_EXTENSIONS.has(ext)) return "audio";
    return null;
}

// 是否为视频文件
export function isVideoFile(path: string): boolean {
    return VIDEO_EXTENSIONS.has(extname(path));
}

// 是否为音频文件
export function isAudioFile(path: string): boolean {
    return AUDIO_EXTENSIONS.has(extname(path));
}

// 是否为音视频文件(由播放器 Tab 打开)
export function isMediaFile(path: string): boolean {
    return getMediaKind(path) !== null;
}

// 媒体扩展名 → MIME 类型映射(交给 <video>/<audio> 解码,让浏览器按容器类型探测)
const MEDIA_MIME_MAP: Record<string, string> = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".ogv": "video/ogg",
    ".mov": "video/quicktime",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
    ".wmv": "video/x-ms-wmv",
    ".flv": "video/x-flv",
    ".3gp": "video/3gpp",
    ".3g2": "video/3gpp2",
    ".mpg": "video/mpeg",
    ".mpeg": "video/mpeg",
    ".mpe": "video/mpeg",
    ".ts": "video/mp2t",
    ".mts": "video/mp2t",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".wma": "audio/x-ms-wma",
    ".opus": "audio/ogg",
    ".weba": "audio/webm",
    ".aiff": "audio/aiff",
    ".aif": "audio/aiff",
    ".aifc": "audio/aiff",
    ".mid": "audio/midi",
    ".midi": "audio/midi",
    ".amr": "audio/amr",
};

// 根据路径扩展名推断图片或音视频 MIME(本地资源 blob URL 需要正确的 type)
export function getMediaMime(path: string): string {
    const clean = /^https?:\/\//i.test(path) ? (path.split(/[?#]/)[0] || path) : path;
    const ext = extname(clean);
    return IMAGE_MIME_MAP[ext] || MEDIA_MIME_MAP[ext] || "application/octet-stream";
}

// 格式化文件体积
export function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
