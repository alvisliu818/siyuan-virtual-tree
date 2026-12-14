// 独立局域网共享根:不绑定同步任务,只把本机一个目录暴露给已配对设备读写。
// 任务根仍自动共享;这份配置只是额外的、可单独管理的共享目录。
import {basename} from "./path";

export interface LanSharedRoot {
    id: string;
    name: string;
    /** kernel /data/... 或系统绝对路径 */
    path: string;
}

export function newLanSharedRootId(): string {
    return "share-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function parseLanSharedRoots(raw: unknown): LanSharedRoot[] {
    let data: any = raw;
    if (typeof raw === "string") {
        if (!raw.trim()) return [];
        try {
            data = JSON.parse(raw);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(data)) return [];
    const out: LanSharedRoot[] = [];
    const ids = new Set<string>();
    for (const item of data) {
        if (!item || typeof item !== "object") continue;
        const path = String(item.path || "").trim();
        if (!path) continue;
        let id = String(item.id || "").trim() || newLanSharedRootId();
        if (ids.has(id)) id = newLanSharedRootId();
        ids.add(id);
        const name = String(item.name || "").trim() || basename(path) || id;
        out.push({id, name, path});
    }
    return out;
}

export function serializeLanSharedRoots(roots: LanSharedRoot[]): string {
    return JSON.stringify(parseLanSharedRoots(roots as any));
}
