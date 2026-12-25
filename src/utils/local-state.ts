// 插件「本机运行态」数据存储:同步记录、同步过程状态(基线/墓碑/索引)、版本清单等。
//
// 为什么不用 plugin.loadData/saveData:
//   它落在 data/storage/petal/<插件>/ 下,而 petal 目录属于思源官方同步范围。
//   同步记录/基线这类数据是「这台设备自己的」,一旦被官方 S3 或 OneDrive 同步到
//   另一台设备,两端会互相覆盖(手机和电脑的基线互相打架,表现为一直提示未同步)。
//
// 存储位置(对齐 my obsidian 全局库外存储根目录):
//   - 默认外部存储根:<工作空间>/external/siyuan-virtual-tree（桌面端与移动端一致）；
//     各模块目录在其下按功能划分:save-control-versions(版本历史)、scrolling(阅读位置)、
//     lan-sync(局域网同步运行态，可在设置里调整子文件夹名)、onedrive-sync、command-palette、runtime-state。
//   - 桌面端(有原生 fs):<外部存储根>/<模块目录>/<文件名>。
//   - 移动端/无原生 fs:内核路径 /external/siyuan-virtual-tree/<模块目录>/<文件名>
//     (工作空间根下的 external 与 data 同级,官方同步不覆盖 data 之外的文件)。
//   - 旧数据自动迁移:先读新位置；没有则读旧默认位置(旧全局默认根/旧 lan-vault-sync/旧扁平 external)并复制过去；
//     仍没有则由 loadLocalState*Migrated 从旧 petal(plugin.loadData) 搬一次。
import {
    isNativeFsAvailable,
    nativeReadTextFile,
    nativeRemoveFile,
    nativeWriteFile,
} from "../api/native-fs";
import {
    configureExternalStorage,
    currentWorkspaceDir,
    DEFAULT_EXTERNAL_STORAGE_ROOT,
    EXTERNAL_FOLDER_COMMAND_PALETTE,
    EXTERNAL_FOLDER_LIVESYNC,
    EXTERNAL_FOLDER_ONEDRIVE,
    EXTERNAL_FOLDER_RUNTIME,
    EXTERNAL_FOLDER_SAVE_CONTROL,
    EXTERNAL_FOLDER_SCROLLING,
    externalStorageKernelBasePath,
    getExternalStorageRuntimeConfig,
    LEGACY_DEFAULT_EXTERNAL_STORAGE_ROOT,
    LEGACY_EXTERNAL_FOLDER_LAN_SYNC,
    normalizeLanSyncDataFolder,
    workspaceRuntimeFolder,
    workspaceRuntimeName,
} from "./external-storage";

let pluginRef: {config?: {externalStorageRoot?: string; lanSyncDataDir?: string}} | null = null;

/** 主插件加载配置后登记一次；之后每次读写都会实时读取 config.externalStorageRoot 与 config.lanSyncDataDir。 */
export function configureLocalStateStorage(plugin: any): void {
    pluginRef = plugin || null;
    configureExternalStorage({
        externalStorageRoot: String(plugin?.config?.externalStorageRoot ?? ""),
        lanSyncDataDir: String(plugin?.config?.lanSyncDataDir ?? ""),
    });
}

function stateBaseName(name: string): string {
    return String(name || "").split("/").pop() || "state.json";
}

/** 某个运行态文件归属的模块子目录（与 my obsidian 库外存储目录命名保持一致）。 */
export function localStateModuleFolder(name: string): string {
    const base = stateBaseName(name);
    if (base === "file-versions.json" || base === "file-version-settings.json") return EXTERNAL_FOLDER_SAVE_CONTROL;
    if (base === "scroll-positions.json") return EXTERNAL_FOLDER_SCROLLING;
    if (base.startsWith("lan-")) {
        const cfg = getExternalStorageRuntimeConfig();
        const fromPlugin = pluginRef?.config?.lanSyncDataDir;
        const raw = fromPlugin !== undefined && fromPlugin !== null && String(fromPlugin).trim()
            ? fromPlugin
            : cfg.lanSyncDataDir;
        return normalizeLanSyncDataFolder(raw);
    }
    if (base.startsWith("livesync-")) return EXTERNAL_FOLDER_LIVESYNC;
    if (base.startsWith("od-")) return EXTERNAL_FOLDER_ONEDRIVE;
    if (base.startsWith("command-palette")) return EXTERNAL_FOLDER_COMMAND_PALETTE;
    return EXTERNAL_FOLDER_RUNTIME;
}

/** 旧版模块目录（局域网同步旧目录为 lan-vault-sync，其余模块保持不变）。 */
function legacyLocalStateModuleFolder(name: string): string {
    const base = stateBaseName(name);
    if (base.startsWith("lan-")) return LEGACY_EXTERNAL_FOLDER_LAN_SYNC;
    return localStateModuleFolder(name);
}

/** 移动端/内核 API 的新位置路径（工作空间相对路径）。 */
export function localStatePath(name: string): string {
    const base = stateBaseName(name);
    const root = externalStorageKernelBasePath().replace(/\/+$/, "");
    const folder = localStateModuleFolder(name).replace(/^\/+|\/+$/g, "");
    return folder ? `${root}/${folder}/${base}` : `${root}/${base}`;
}

/** 旧版内核扁平路径 /external/siyuan-virtual-tree/<name>（仅用于自动迁移读取）。 */
export function localStateLegacyFlatPath(name: string): string {
    return `/${DEFAULT_EXTERNAL_STORAGE_ROOT}/${stateBaseName(name)}`;
}

/** 当前桌面端库外真实路径；无原生 fs / 无工作空间时返回 ""（走内核回退路径）。 */
export function localStateExternalPath(name: string): string {
    if (!isNativeFsAvailable()) return "";
    const ws = currentWorkspaceDir();
    if (!ws) return "";
    const base = stateBaseName(name);
    const cfg = getExternalStorageRuntimeConfig();
    const root = pluginRef?.config?.externalStorageRoot ?? cfg.externalStorageRoot ?? "";
    return `${workspaceRuntimeFolder(localStateModuleFolder(name), root, ws)}/${base}`;
}

/** 桌面端旧位置候选：旧全局默认根、旧模块目录(如 lan-vault-sync)与旧工作空间扁平 external 路径。 */
function legacyNativeLocalStatePaths(name: string): string[] {
    const ws = currentWorkspaceDir();
    if (!ws) return [];
    const base = stateBaseName(name);
    const cfg = getExternalStorageRuntimeConfig();
    const root = pluginRef?.config?.externalStorageRoot ?? cfg.externalStorageRoot ?? "";
    const oldFolder = legacyLocalStateModuleFolder(name);
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (p: string) => {
        const key = p.replace(/\\/g, "/").toLowerCase();
        if (p && !seen.has(key)) {
            seen.add(key);
            out.push(p);
        }
    };
    add(`${LEGACY_DEFAULT_EXTERNAL_STORAGE_ROOT}/${workspaceRuntimeName(ws)}/${oldFolder}/${base}`);
    add(`${workspaceRuntimeFolder(oldFolder, root, ws)}/${base}`);
    add(`${ws.replace(/[\\/]+$/, "")}/external/siyuan-virtual-tree/${base}`);
    return out;
}

/** 写入运行态 JSON(对象或字符串)。失败抛错,调用方决定是否降级。 */
export async function saveLocalStateJson(name: string, data: unknown): Promise<void> {
    const text = typeof data === "string" ? data : JSON.stringify(data);
    await saveLocalStateText(name, text);
}

async function putKernelLocalStateText(path: string, text: string, fileName: string): Promise<void> {
    const fd = new FormData();
    fd.append("path", path);
    fd.append("isDir", "false");
    fd.append("modTime", String(Math.floor(Date.now() / 1000)));
    fd.append("file", new File([new Blob([text], {type: "application/json"})], fileName));
    const resp = await fetch("/api/file/putFile", {method: "POST", body: fd});
    let envelope: any = null;
    try {
        envelope = await resp.json();
    } catch {
        if (resp.ok) return;
        throw new Error(`putFile ${resp.status} for ${path}`);
    }
    if (!envelope || envelope.code !== 0) {
        throw new Error(`putFile failed [${path}]: ${envelope?.msg || resp.status}`);
    }
}

export async function saveLocalStateText(name: string, text: string): Promise<void> {
    // 桌面端优先写到外部存储目录，避免工作空间 data 目录膨胀并保持各模块集中管理
    const external = localStateExternalPath(name);
    if (external) {
        try {
            await nativeWriteFile(external, text);
            return;
        } catch (e) {
            console.warn(`[local-state] 写入外部存储路径失败,回退内置 external 目录: ${external}`, e);
        }
    }
    const fileName = stateBaseName(name);
    await putKernelLocalStateText(localStatePath(name), text, fileName);
}

/**
 * 读取指定内核路径。 /api/file/getFile 成功时直接返回文件正文,文件缺失时返回 {"code":404,...}。
 */
async function loadKernelLocalStateTextAt(path: string): Promise<string | null> {
    try {
        const resp = await fetch("/api/file/getFile", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({path}),
        });
        if (!resp.ok) return null;
        const text = await resp.text();
        if (!text) return null;
        const trimmed = text.trim();
        if (trimmed.startsWith('{"code"')) {
            try {
                const j = JSON.parse(trimmed);
                if (typeof j?.code === "number" && j.code !== 0) return null;
            } catch {
                /* 正文恰好以 {"code" 开头但非信封,按内容处理 */
            }
        }
        return text;
    } catch {
        return null;
    }
}

/** 读取旧内核扁平路径(/external/siyuan-virtual-tree/<name>)与旧 lan-vault-sync 模块路径。 */
async function loadLegacyLocalStateText(name: string): Promise<string | null> {
    const base = stateBaseName(name);
    const oldFolder = legacyLocalStateModuleFolder(name);
    const candidates: string[] = [];
    if (oldFolder) candidates.push(`/${DEFAULT_EXTERNAL_STORAGE_ROOT}/${oldFolder}/${base}`);
    candidates.push(localStateLegacyFlatPath(name));
    for (const path of candidates) {
        const text = await loadKernelLocalStateTextAt(path);
        if (text !== null) return text;
    }
    return null;
}

async function readNativeTextFileSafe(path: string): Promise<string | null> {
    try {
        const text = await nativeReadTextFile(path);
        if (text !== null && text !== undefined && text !== "") return text;
    } catch {
        /* 文件不存在/尚未迁移 */
    }
    return null;
}

/**
 * 读取运行态文本。不存在返回 null。
 * 桌面端先读外部存储新位置；缺失时依次读旧位置并自动复制到新位置；
 * 移动端先读内核新位置，缺失时读旧扁平位置并复制到新位置。
 */
export async function loadLocalStateText(name: string): Promise<string | null> {
    const external = localStateExternalPath(name);
    if (external) {
        const current = await readNativeTextFileSafe(external);
        if (current !== null) return current;
        for (const legacyPath of legacyNativeLocalStatePaths(name)) {
            const legacy = await readNativeTextFileSafe(legacyPath);
            if (legacy !== null) {
                await nativeWriteFile(external, legacy).catch(() => undefined);
                return legacy;
            }
        }
        const legacy = await loadLegacyLocalStateText(name);
        if (legacy !== null) {
            await nativeWriteFile(external, legacy).catch(() => undefined);
            return legacy;
        }
        return null;
    }
    const currentPath = localStatePath(name);
    const current = await loadKernelLocalStateTextAt(currentPath);
    if (current !== null) return current;
    const legacy = await loadLegacyLocalStateText(name);
    if (legacy !== null) {
        await putKernelLocalStateText(currentPath, legacy, stateBaseName(name)).catch(() => undefined);
        return legacy;
    }
    return null;
}

export async function loadLocalStateJson<T = any>(name: string): Promise<T | null> {
    const text = await loadLocalStateText(name);
    if (!text) return null;
    try {
        return JSON.parse(text) as T;
    } catch {
        return null;
    }
}

export async function removeLocalState(name: string): Promise<void> {
    const external = localStateExternalPath(name);
    if (external) {
        try {
            await nativeRemoveFile(external);
        } catch {
            /* 文件不存在/删除失败不致命 */
        }
    }
    for (const path of [localStatePath(name), localStateLegacyFlatPath(name)]) {
        try {
            await fetch("/api/file/removeFile", {
                method: "POST",
                headers: {"Content-Type": "application/json"},
                body: JSON.stringify({path}),
            });
        } catch {
            /* 删除失败不致命 */
        }
    }
}

interface LegacyStore {
    loadData(key: string): Promise<any>;
    saveData(key: string, data: any): Promise<void>;
}

/**
 * 读运行态 JSON;新位置没有时,从旧的 petal 存储(plugin.loadData)搬一次。
 * 迁移成功后写入外部存储目录(移动端写 /external),旧键不再读取(但也不删除,留给用户手动清理)。
 */
export async function loadLocalStateJsonMigrated<T = any>(plugin: LegacyStore | null | undefined, name: string): Promise<T | null> {
    const local = await loadLocalStateJson<T>(name);
    if (local !== null) return local;
    if (!plugin) return null;
    try {
        const legacy = await plugin.loadData(name);
        if (legacy === null || legacy === undefined) return null;
        await saveLocalStateJson(name, legacy as any).catch(() => undefined);
        return legacy as T;
    } catch {
        return null;
    }
}

/** 同上,但按「文本」迁移(历史数据是 JSON 字符串而不是对象时用)。 */
export async function loadLocalStateTextMigrated(plugin: LegacyStore | null | undefined, name: string): Promise<string | null> {
    const local = await loadLocalStateText(name);
    if (local !== null) return local;
    if (!plugin) return null;
    try {
        const legacy = await plugin.loadData(name);
        if (legacy === null || legacy === undefined) return null;
        const text = typeof legacy === "string" ? legacy : JSON.stringify(legacy);
        if (!text) return null;
        await saveLocalStateText(name, text).catch(() => undefined);
        return text;
    } catch {
        return null;
    }
}