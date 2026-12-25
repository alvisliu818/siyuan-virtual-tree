// 外部存储根目录（参考 my obsidian 的「库外存储根目录」设计）。
// 默认位于思源工作空间根目录下的 external/siyuan-virtual-tree（桌面端与移动端一致）；
// 各模块存放在 <外部存储根>/<功能文件夹>。填写绝对路径时保留按 <目录>/<工作空间名> 隔离，
// 填写相对路径时基于当前工作空间解析，便于在桌面端与移动端之间保持一致。
export const DEFAULT_EXTERNAL_STORAGE_ROOT = "external/siyuan-virtual-tree";

/** 旧版默认外部存储根（仅用于把旧位置数据迁移到工作空间 external/siyuan-virtual-tree）。 */
export const LEGACY_DEFAULT_EXTERNAL_STORAGE_ROOT = "E:/HOME/Runtime/SiYuan";

/** 各模块在 <外部存储根>/ 下的标准子目录（对齐 my obsidian 全局库外存储布局）。 */
export const EXTERNAL_FOLDER_UNIFIED_INDEX = "unified-index";
export const EXTERNAL_FOLDER_SAVE_CONTROL = "save-control-versions";
export const EXTERNAL_FOLDER_SCROLLING = "scrolling";
export const EXTERNAL_FOLDER_EXTENSIONS = "extensions";
export const EXTERNAL_FOLDER_LAN_SYNC = "lan-sync";
export const LEGACY_EXTERNAL_FOLDER_LAN_SYNC = "lan-vault-sync";
export const EXTERNAL_FOLDER_ONEDRIVE = "onedrive-sync";
export const EXTERNAL_FOLDER_LIVESYNC = "livesync";
export const EXTERNAL_FOLDER_COMMAND_PALETTE = "command-palette";
export const EXTERNAL_FOLDER_RUNTIME = "runtime-state";
export const EXTERNAL_FOLDER_MAINTENANCE = "maintenance-backups";
export const EXTERNAL_FOLDER_TRASH = ".vt";

/** 局域网同步数据在外部存储根下的默认子文件夹名。 */
export const DEFAULT_LAN_SYNC_DATA_FOLDER = EXTERNAL_FOLDER_LAN_SYNC;

export interface ExternalStorageRuntimeConfig {
    externalStorageRoot: string;
    lanSyncDataDir: string;
}

let externalStorageRuntime: ExternalStorageRuntimeConfig = {
    externalStorageRoot: "",
    lanSyncDataDir: "",
};

/** 主插件加载/保存配置或后台 daemon 收到任务配置时登记一次当前生效的存储设置。 */
export function configureExternalStorage(next?: {externalStorageRoot?: string; lanSyncDataDir?: string} | null): void {
    externalStorageRuntime = {
        externalStorageRoot: String(next?.externalStorageRoot ?? "").trim(),
        lanSyncDataDir: String(next?.lanSyncDataDir ?? "").trim(),
    };
}

export function getExternalStorageRuntimeConfig(): ExternalStorageRuntimeConfig {
    return {...externalStorageRuntime};
}

export function isAbsoluteExternalPath(value: string): boolean {
    const v = String(value || "").trim().replace(/\\/g, "/");
    return /^[A-Za-z]:\//.test(v) || v.startsWith("/");
}

/** 规整外部存储路径：支持绝对路径（盘符 / Unix / UNC）或工作空间相对路径，含 .. 或留空返回 ""。 */
export function normalizeExternalRoot(raw?: string): string {
    let value = String(raw ?? "").trim().replace(/\\/g, "/");
    if (!value) return "";
    const unc = value.startsWith("//");
    value = value.replace(/\/{2,}/g, "/");
    if (unc && !value.startsWith("//")) value = "/" + value;
    if (value.split("/").some((seg) => seg === "..")) return "";
    const absolute = /^[A-Za-z]:\//.test(value) || value.startsWith("/");
    if (absolute) {
        if (value === "/" || /^[A-Za-z]:\/$/.test(value) || /^\/\/[^/]+\/[^/]+\/?$/.test(value)) {
            return value.replace(/\/$/, "") || "/";
        }
        const trimmed = value.replace(/\/+$/, "");
        return trimmed || "/";
    }
    const relative = value.replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (!relative || relative === ".") return "";
    return relative;
}

function normalizeWorkspaceDir(workspaceDir?: string): string {
    let value = String(workspaceDir ?? "").trim();
    if (!value) {
        try {
            value = String((window as any)?.siyuan?.config?.system?.workspaceDir || "").trim();
        } catch {
            value = "";
        }
    }
    return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function joinFsPath(root: string, child: string): string {
    const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const rest = String(child ?? "").replace(/^\/+|\/+$/g, "");
    if (!rest) return base || root;
    if (!base) return rest;
    if (base === "/") return `/${rest}`;
    return `${base}/${rest}`;
}

/** 工作空间根目录下的默认外部存储根：<工作空间>/external/siyuan-virtual-tree。 */
export function defaultExternalStorageRoot(workspaceDir?: string): string {
    const ws = normalizeWorkspaceDir(workspaceDir);
    return ws ? joinFsPath(ws, DEFAULT_EXTERNAL_STORAGE_ROOT) : DEFAULT_EXTERNAL_STORAGE_ROOT;
}

/**
 * 生效的外部存储根：
 * - 留空 → <工作空间>/external/siyuan-virtual-tree（桌面端/移动端一致）
 * - 相对路径 → <工作空间>/<相对路径>
 * - 绝对路径 → <绝对目录>/<工作空间名>（保留旧版多工作空间隔离语义）
 */
export function resolveExternalRoot(configured?: string, workspaceDir?: string): string {
    const ws = normalizeWorkspaceDir(workspaceDir);
    const norm = normalizeExternalRoot(configured);
    if (!norm) return defaultExternalStorageRoot(ws);
    if (isAbsoluteExternalPath(norm)) {
        const base = norm === "/" ? "/" : norm.replace(/\/+$/, "");
        return ws ? joinFsPath(base, workspaceRuntimeName(ws)) : base;
    }
    return ws ? joinFsPath(ws, norm) : norm;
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

/** 生效的外部存储根（默认 <工作空间>/external/siyuan-virtual-tree）。 */
export function workspaceRuntimeRoot(configuredRoot?: string, workspaceDir?: string): string {
    return resolveExternalRoot(configuredRoot, workspaceDir);
}

/** 规整相对子文件夹路径：拒绝绝对路径与 ..，清洗各段非法字符；留空/非法返回 fallback。 */
export function normalizeExternalSubfolder(raw: string | undefined, fallback = ""): string {
    const value = String(raw ?? "").trim().replace(/\\/g, "/");
    if (!value) return fallback;
    const norm = normalizeExternalRoot(value);
    if (!norm || isAbsoluteExternalPath(norm)) return fallback;
    const parts = norm
        .split("/")
        .filter((seg) => seg && seg !== ".")
        .map((seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, ""))
        .filter(Boolean);
    return parts.length ? parts.join("/") : fallback;
}

/** 局域网同步数据子文件夹（默认 lan-sync；支持相对子路径；绝对路径/含 .. 时回退默认）。 */
export function normalizeLanSyncDataFolder(raw?: string): string {
    return normalizeExternalSubfolder(raw, DEFAULT_LAN_SYNC_DATA_FOLDER);
}

/** <外部存储根>/<folder> */
export function workspaceRuntimeFolder(folder: string, configuredRoot?: string, workspaceDir?: string): string {
    const clean = normalizeExternalSubfolder(folder, "");
    const root = workspaceRuntimeRoot(configuredRoot, workspaceDir);
    return clean ? joinFsPath(root, clean) : root;
}

/** 局域网同步数据目录（默认 <外部存储根>/lan-sync，可由设置 lanSyncDataDir 调整）。 */
export function lanSyncDataFolderPath(configuredRoot?: string, lanSyncDataDir?: string, workspaceDir?: string): string {
    const root = configuredRoot !== undefined ? configuredRoot : externalStorageRuntime.externalStorageRoot;
    const folder = normalizeLanSyncDataFolder(lanSyncDataDir !== undefined ? lanSyncDataDir : externalStorageRuntime.lanSyncDataDir);
    return workspaceRuntimeFolder(folder, root, workspaceDir);
}

/** 移动端内核文件 API 使用的工作空间相对路径：默认 /external/siyuan-virtual-tree。 */
export function externalStorageKernelBasePath(configuredRoot?: string): string {
    const root = configuredRoot !== undefined ? configuredRoot : externalStorageRuntime.externalStorageRoot;
    const norm = normalizeExternalRoot(root);
    if (norm && !isAbsoluteExternalPath(norm)) {
        return "/" + norm.replace(/^\/+/, "");
    }
    return "/" + DEFAULT_EXTERNAL_STORAGE_ROOT;
}

/** 当前思源工作空间系统目录（桌面端才有；取不到返回空串）。 */
export function currentWorkspaceDir(): string {
    try {
        return String((window as any)?.siyuan?.config?.system?.workspaceDir || "").replace(/[\\/]+$/, "");
    } catch {
        return "";
    }
}