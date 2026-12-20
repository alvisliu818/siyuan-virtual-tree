// 通用文本页签自动保存队列(按功能并入自 Obsidian save-control 的 PendingSaveQueue /
// EditActivityTracker / externalScheduler 语义)。
// - 所有 Monaco 文本模型(Markdown 源码/实时预览、代码/文本页签)共享同一套「编辑停顿后静默保存」:
//   每次编辑重置计时,停顿达到 markdownAutoSaveSeconds 后保存;默认 0=关闭,保持手动保存。
// - 自动保存调用页签自己的 save(silent, {autosave:true}) 以先把 live 编辑面同步到模型;
//   没有打开页签时退回 saveModel(path, {autosave:true})。
// - 自动保存失败/被并发保存跳过时保持脏状态并重新排程,不会丢修改。
import {TAB_TYPE, MARKDOWN_TAB_TYPE} from "../constants";
import {
    isDirty,
    listDirtyModelPaths,
    onDidChangeDirtyPath,
    saveModel,
} from "./model-manager";

export interface PendingSaveTab {
    save?: (silent?: boolean, opts?: {autosave?: boolean}) => Promise<void>;
}

export interface PendingSaveQueueSnapshot {
    enabled: boolean;
    delaySeconds: number;
    pendingCount: number;
    pendingPaths: string[];
}

let pluginRef: any = null;
let unsubscribeDirty: (() => void) | null = null;
const timers = new Map<string, number>();

/** 读取自动保存停顿秒数(0=关闭;支持 0-3600,非法值回退关闭)。 */
export function getAutoSaveDelaySeconds(plugin: any = pluginRef): number {
    const raw = Number(plugin?.config?.markdownAutoSaveSeconds ?? 0);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.max(1, Math.min(3600, Math.floor(raw)));
}

/** 在打开的页签里找某个路径可用的保存入口(同步 live 编辑面)。 */
export function findOpenTabSaver(plugin: any, path: string): PendingSaveTab | null {
    const opened = (plugin?.getOpenedTab?.() ?? {}) as Record<string, any[]>;
    for (const key of [TAB_TYPE, MARKDOWN_TAB_TYPE]) {
        for (const tab of opened[key] || []) {
            if (tab?.data?.path === path && typeof tab.save === "function") return tab as PendingSaveTab;
        }
    }
    return null;
}

function cancelTimer(path: string): void {
    const tid = timers.get(path);
    if (tid !== undefined) {
        window.clearTimeout(tid);
        timers.delete(path);
    }
}

/** 取消某路径的待自动保存计时(显式保存、放弃更改、页签关闭时调用)。 */
export function cancelPendingSave(path: string): void {
    cancelTimer(path);
}

/** 按「编辑停顿」重排某路径的自动保存计时;关闭自动保存时仅清理已有计时。 */
export function schedulePendingSave(path: string, delaySeconds?: number): void {
    if (!path) return;
    const delay = delaySeconds !== undefined ? Math.max(0, Math.floor(delaySeconds)) : getAutoSaveDelaySeconds();
    cancelTimer(path);
    if (!pluginRef || delay <= 0) return;
    const tid = window.setTimeout(() => {
        timers.delete(path);
        void flushPendingSave(path);
    }, delay * 1000);
    timers.set(path, tid);
}

/** 立即落盘单个脏路径(自动保存语义:保留会话基线)。 */
export async function flushPendingSave(path: string): Promise<boolean> {
    cancelTimer(path);
    if (!isDirty(path)) return false;
    const tab = findOpenTabSaver(pluginRef, path);
    try {
        if (tab?.save) await tab.save(true, {autosave: true});
        else await saveModel(path, {autosave: true});
    } catch (e) {
        console.warn("[syfe-autosave] 自动保存失败:", e);
    }
    if (isDirty(path)) {
        // 保存失败,或页签正在保存中(guard 直接返回):重新排程,避免修改永久滞留
        if (getAutoSaveDelaySeconds() > 0) schedulePendingSave(path);
        return false;
    }
    return true;
}

/** 立即冲刷所有待自动保存/脏路径(测试、手动「全部保存」、退出前可调用)。 */
export async function flushAllPendingSaves(): Promise<number> {
    const paths = new Set<string>([...timers.keys(), ...listDirtyModelPaths()]);
    timers.forEach((tid) => window.clearTimeout(tid));
    timers.clear();
    let saved = 0;
    for (const path of paths) {
        if (await flushPendingSave(path)) saved++;
    }
    return saved;
}

export function hasPendingSave(path: string): boolean {
    return timers.has(path);
}

/** 测试/诊断快照。 */
export function getPendingSaveQueueSnapshot(plugin: any = pluginRef): PendingSaveQueueSnapshot {
    const delaySeconds = getAutoSaveDelaySeconds(plugin);
    const pendingPaths = [...timers.keys()];
    return {
        enabled: !!plugin && delaySeconds > 0,
        delaySeconds,
        pendingCount: pendingPaths.length,
        pendingPaths,
    };
}

/**
 * 注入插件实例并按配置启用/停用队列;配置变更(设置保存)后可重复调用。
 * 订阅逐文件脏变化:每次编辑都会重置停顿计时。
 */
export function configurePendingSaveQueue(plugin: any): void {
    pluginRef = plugin;
    if (!unsubscribeDirty) {
        unsubscribeDirty = onDidChangeDirtyPath((path, dirty) => {
            if (dirty) schedulePendingSave(path);
            else cancelTimer(path);
        });
    }
    const delay = getAutoSaveDelaySeconds(plugin);
    if (delay <= 0) {
        cancelAllPendingSaves();
        return;
    }
    for (const path of listDirtyModelPaths()) schedulePendingSave(path, delay);
}

/** 取消全部待自动保存计时(不写盘)。 */
export function cancelAllPendingSaves(): void {
    timers.forEach((tid) => window.clearTimeout(tid));
    timers.clear();
}

/** 插件卸载时调用:清理计时并退订。 */
export function disposePendingSaveQueue(): void {
    cancelAllPendingSaves();
    if (unsubscribeDirty) {
        unsubscribeDirty();
        unsubscribeDirty = null;
    }
    pluginRef = null;
}

/** 测试隔离:清空全部计时。 */
export function resetPendingSaveQueueForTest(): void {
    cancelAllPendingSaves();
}