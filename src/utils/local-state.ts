// 插件「本机运行态」数据存储:同步记录、同步过程状态(基线/墓碑/索引)、版本清单等。
//
// 为什么不用 plugin.loadData/saveData:
//   它落在 data/storage/petal/<插件>/ 下,而 petal 目录属于思源官方同步范围。
//   同步记录/基线这类数据是「这台设备自己的」,一旦被官方 S3 或 OneDrive 同步到
//   另一台设备,两端会互相覆盖(手机和电脑的基线互相打架,表现为一直提示未同步)。
//
// 存储位置(对齐 my obsidian 全局库外存储根目录):
//   - 桌面端(有原生 fs):<外部根>/<工作空间名>/<模块目录>/<文件名>，不同工作空间隔离；
//     各模块目录:save-control-versions(版本历史)、scrolling(阅读位置)、
//     lan-vault-sync(局域网同步运行态)、onedrive-sync、command-palette、runtime-state。
//   - 移动端/无原生 fs:回退内核路径 /external/siyuan-virtual-tree/<name>
//     (工作空间根下的 external 与 data 同级,官方同步不覆盖 data 之外的文件)。
//   - 旧数据自动迁移:先读新库外位置；没有则读旧 /external 位置并复制过去；
//     仍没有则由 loadLocalState*Migrated 从旧 petal(plugin.loadData) 搬一次。
import {
    isNativeFsAvailable,
    nativeReadTextFile,
    nativeRemoveFile,
    nativeWriteFile,
} from "../api/native-fs";
import {
    currentWorkspaceDir,
    EXTERNAL_FOLDER_COMMAND_PALETTE,
    EXTERNAL_FOLDER_LAN_SYNC,
    EXTERNAL_FOLDER_LIVESYNC,
    EXTERNAL_FOLDER_ONEDRIVE,
    EXTERNAL_FOLDER_RUNTIME,
    EXTERNAL_FOLDER_SAVE_CONTROL,
    EXTERNAL_FOLDER_SCROLLING,
    workspaceRuntimeFolder,
} from "./external-storage";

const STATE_BASE = "/external/siyuan-virtual-tree";

let pluginRef: {config?: {externalStorageRoot?: string}} | null = null;

/** 主插件加载配置后登记一次；之后每次读写都会实时读取 config.externalStorageRoot。 */
export function configureLocalStateStorage(plugin: any): void {
    pluginRef = plugin || null;
}

export function localStatePath(name: string): string {
    return `${STATE_BASE}/${name}`;
}

/** 某个运行态文件归属的模块子目录（与 my obsidian 库外存储目录命名保持一致）。 */
export function localStateModuleFolder(name: string): string {
    const base = String(name || "").split("/").pop() || "state.json";
    if (base === "file-versions.json" || base === "file-version-settings.json") return EXTERNAL_FOLDER_SAVE_CONTROL;
    if (base === "scroll-positions.json") return EXTERNAL_FOLDER_SCROLLING;
    if (base.startsWith("lan-")) return EXTERNAL_FOLDER_LAN_SYNC;
    if (base.startsWith("livesync-")) return EXTERNAL_FOLDER_LIVESYNC;
    if (base.startsWith("od-")) return EXTERNAL_FOLDER_ONEDRIVE;
    if (base.startsWith("command-palette")) return EXTERNAL_FOLDER_COMMAND_PALETTE;
    return EXTERNAL_FOLDER_RUNTIME;
}

/** 当前桌面端库外真实路径；无原生 fs / 无工作空间时返回 ""（走旧内核回退路径）。 */
export function localStateExternalPath(name: string): string {
    if (!isNativeFsAvailable()) return "";
    const ws = currentWorkspaceDir();
    if (!ws) return "";
    const base = String(name || "").split("/").pop() || "state.json";
    const root = pluginRef?.config?.externalStorageRoot ?? "";
    return `${workspaceRuntimeFolder(localStateModuleFolder(name), root, ws)}/${base}`;
}

/** 写入运行态 JSON(对象或字符串)。失败抛错,调用方决定是否降级。 */
export async function saveLocalStateJson(name: string, data: unknown): Promise<void> {
    const text = typeof data === "string" ? data : JSON.stringify(data);
    await saveLocalStateText(name, text);
}

export async function saveLocalStateText(name: string, text: string): Promise<void> {
    // 桌面端优先写到库外全局存储根，避免工作空间目录膨胀并保持各模块集中管理
    const external = localStateExternalPath(name);
    if (external) {
        try {
            await nativeWriteFile(external, text);
            return;
        } catch (e) {
            console.warn(`[local-state] 写入库外路径失败,回退内置 external 目录: ${external}`, e);
        }
    }
    const fileName = name.split("/").pop() || "state.json";
    const fd = new FormData();
    fd.append("path", localStatePath(name));
    fd.append("isDir", "false");
    fd.append("modTime", String(Math.floor(Date.now() / 1000)));
    fd.append("file", new File([new Blob([text], {type: "application/json"})], fileName));
    const resp = await fetch("/api/file/putFile", {method: "POST", body: fd});
    let envelope: any = null;
    try {
        envelope = await resp.json();
    } catch {
        if (resp.ok) return;
        throw new Error(`putFile ${resp.status} for ${name}`);
    }
    if (!envelope || envelope.code !== 0) {
        throw new Error(`putFile failed [${name}]: ${envelope?.msg || resp.status}`);
    }
}

/**
 * 读取旧内核路径(/external/siyuan-virtual-tree/<name>)。
 * /api/file/getFile 成功时直接返回文件正文,文件缺失时返回 {"code":404,...}。
 */
async function loadLegacyLocalStateText(name: string): Promise<string | null> {
    try {
        const resp = await fetch("/api/file/getFile", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({path: localStatePath(name)}),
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

/**
 * 读取运行态文本。不存在返回 null。
 * 桌面端先读库外新位置；缺失时读旧 /external 位置并自动复制到库外新位置。
 */
export async function loadLocalStateText(name: string): Promise<string | null> {
    const external = localStateExternalPath(name);
    if (external) {
        try {
            const text = await nativeReadTextFile(external);
            if (text !== null && text !== undefined && text !== "") return text;
        } catch {
            // 文件不存在/尚未迁移 → 走旧位置
        }
        const legacy = await loadLegacyLocalStateText(name);
        if (legacy !== null) {
            // 从工作空间 /external 自动搬到全局库外根，失败不阻塞读取
            await nativeWriteFile(external, legacy).catch(() => undefined);
            return legacy;
        }
        return null;
    }
    return loadLegacyLocalStateText(name);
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
    try {
        await fetch("/api/file/removeFile", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({path: localStatePath(name)}),
        });
    } catch {
        /* 删除失败不致命 */
    }
}

interface LegacyStore {
    loadData(key: string): Promise<any>;
    saveData(key: string, data: any): Promise<void>;
}

/**
 * 读运行态 JSON;新位置没有时,从旧的 petal 存储(plugin.loadData)搬一次。
 * 迁移成功后写入库外存储根(移动端写 /external),旧键不再读取(但也不删除,留给用户手动清理)。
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