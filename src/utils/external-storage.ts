// 外部存储根目录（参考 my obsidian 的「库外存储根目录」设计）。
// 所有库外数据统一存放在 <根目录>/<工作空间名>/<对应文件夹>，不同工作空间隔离；
// 设置留空回退默认 E:/HOME/Runtime/SiYuan（独立于 Obsidian 的 E:/HOME/Runtime，避免冲突）；
export const DEFAULT_EXTERNAL_STORAGE_ROOT = "E:/HOME/Runtime/SiYuan";

/** 各模块在 <外部根>/<工作空间>/ 下的标准子目录（对齐 my obsidian 全局库外存储布局）。 */
export const EXTERNAL_FOLDER_UNIFIED_INDEX = "unified-index";
export const EXTERNAL_FOLDER_SAVE_CONTROL = "save-control-versions";
export const EXTERNAL_FOLDER_SCROLLING = "scrolling";
export const EXTERNAL_FOLDER_EXTENSIONS = "extensions";
export const EXTERNAL_FOLDER_LAN_SYNC = "lan-vault-sync";
export const EXTERNAL_FOLDER_ONEDRIVE = "onedrive-sync";
export const EXTERNAL_FOLDER_LIVESYNC = "livesync";
export const EXTERNAL_FOLDER_COMMAND_PALETTE = "command-palette";
export const EXTERNAL_FOLDER_RUNTIME = "runtime-state";
export const EXTERNAL_FOLDER_MAINTENANCE = "maintenance-backups";
export const EXTERNAL_FOLDER_TRASH = ".vt";

/** 规整外部存储根：只接受绝对路径（盘符 / Unix / UNC），非法或留空返回 ""。 */
export function normalizeExternalRoot(raw?: string): string {
    const value = String(raw ?? "").trim().replace(/\\/g, "/");
    if (!value) return "";
    const absolute = /^[A-Za-z]:\//.test(value) || value.startsWith("/");
    if (!absolute) return "";
    const trimmed = value.replace(/\/+$/, "");
    return trimmed || "/";
}

/** 生效的外部存储根（空/非法 → 默认 E:/HOME/Runtime）。 */
export function resolveExternalRoot(configured?: string): string {
    return normalizeExternalRoot(configured) || DEFAULT_EXTERNAL_STORAGE_ROOT;
}

/** 工作空间目录 → 安全的单级文件夹名（取末段，清洗 Windows 非法字符，默认 workspace）。 */
export function workspaceRuntimeName(workspaceDir?: string, fallback = "workspace"): string {
    const base = String(workspaceDir ?? "").trim().replace(/[\\/]+$/, "");
    const parts = base.split(/[\\/]/);
    const raw = String(parts[parts.length - 1] || "").trim() || fallback;
    const safe = raw
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
        .replace(/[. ]+$/g, "");
    return safe || fallback;
}

/** <外部根>/<工作空间名> */
export function workspaceRuntimeRoot(configuredRoot?: string, workspaceDir?: string): string {
    return `${resolveExternalRoot(configuredRoot)}/${workspaceRuntimeName(workspaceDir)}`;
}

/** <外部根>/<工作空间名>/<folder> */
export function workspaceRuntimeFolder(folder: string, configuredRoot?: string, workspaceDir?: string): string {
    const clean = String(folder ?? "").replace(/^[\\/]+|[\\/]+$/g, "");
    const root = workspaceRuntimeRoot(configuredRoot, workspaceDir);
    return clean ? `${root}/${clean}` : root;
}

/** 当前思源工作空间系统目录（桌面端才有；取不到返回空串）。 */
export function currentWorkspaceDir(): string {
    try {
        return String((window as any)?.siyuan?.config?.system?.workspaceDir || "").replace(/[\\/]+$/, "");
    } catch {
        return "";
    }
}