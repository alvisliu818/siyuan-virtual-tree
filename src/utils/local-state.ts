// 插件「本机运行态」数据存储:同步记录、同步过程状态(基线/墓碑/索引)、版本清单等。
//
// 为什么不用 plugin.loadData/saveData:
//   它落在 data/storage/petal/<插件>/ 下,而 petal 目录属于思源官方同步范围。
//   同步记录/基线这类数据是「这台设备自己的」,一旦被官方 S3 或 OneDrive 同步到
//   另一台设备,两端会互相覆盖(手机和电脑的基线互相打架,表现为一直提示未同步)。
//
// 为什么是 /external:
//   - 思源内核以「工作空间」为根,前端用 /api/file/* 就能读写,桌面端和移动端都通;
//   - 工作空间根下的 external 与 data 同级,不在内核的同步索引里(官方同步只覆盖 data/),
//     所以本地可读、又不会被云端同步;
//   - 也不在 data/storage/petal 下,写入不会触发内核广播 reloadPlugin
//     (避免「自己写自己 → 插件被重载」的自激循环)。
//
// 路径口径:内核路径 /external/siyuan-virtual-tree/<name>。
// 桌面端真实位置:<工作空间>/external/siyuan-virtual-tree/<name>。

const STATE_BASE = "/external/siyuan-virtual-tree";

export function localStatePath(name: string): string {
    return `${STATE_BASE}/${name}`;
}

/** 写入运行态 JSON(对象或字符串)。失败抛错,调用方决定是否降级。 */
export async function saveLocalStateJson(name: string, data: unknown): Promise<void> {
    const text = typeof data === "string" ? data : JSON.stringify(data);
    await saveLocalStateText(name, text);
}

export async function saveLocalStateText(name: string, text: string): Promise<void> {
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
 * 读取运行态文本。不存在返回 null。
 * /api/file/getFile 成功时直接返回文件正文,文件缺失时返回 {"code":404,...}。
 */
export async function loadLocalStateText(name: string): Promise<string | null> {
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
 * 迁移成功后就写进 /external,旧键不再读取(但也不删除,留给用户手动清理)。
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