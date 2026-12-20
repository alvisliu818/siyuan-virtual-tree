// Sync Engine 触发调度（0.6.275）：启动同步、窗口焦点同步、本机文件变化同步。
// 定时 ak 仍由各后端现有 autoMinutes 轮询负责；这里只补事件驱动触发，
// 统一管理四个云后端（S3 / WebDAV / GDrive / Dropbox）的监听器、防抖计时器与清理。
import {getNativeRequire} from "../utils/native-require";
import {pickSyncFs} from "./lan-sync";
import {normalizeSyncExtras, type SyncEngineExtras} from "./sync-engine-extras";

export interface TriggerTask extends SyncEngineExtras {
    id: string;
    name?: string;
    localRoot?: string;
    localRootDesktop?: string;
}

export interface TriggerBackendSpec {
    key: string;
    getTasks: (plugin: any) => TriggerTask[];
    runTask: (plugin: any, task: any) => Promise<unknown>;
}

interface WatcherState {
    root: string;
    watcher: any;
    timer: ReturnType<typeof setTimeout> | null;
}

interface BackendState {
    spec: TriggerBackendSpec;
    plugin: any;
    focusHandler: (() => void) | null;
    visibilityHandler: (() => void) | null;
    startupTimers: Map<string, ReturnType<typeof setTimeout>>;
    watchers: Map<string, WatcherState>;
}

const states = new Map<string, BackendState>();
const startupFired = new Map<string, Set<string>>();
const lastFocusAt = new Map<string, number>();
const lastTriggerAt = new Map<string, {at: number; reason: string}>();
let lastTriggerInfo: {backend: string; taskId: string; reason: string; at: number} | null = null;

export function getSyncEngineLastTrigger(): {backend: string; taskId: string; reason: string; at: number} | null {
    return lastTriggerInfo;
}

function isIgnoredWatchPath(rel: string): boolean {
    const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean) return true;
    if (clean.endsWith(".sy") || clean.includes("/.sy/")) return true;
    if (/(^|\/)(\.git|node_modules|\.siyuan|temp|trash)(\/|$)/i.test(clean)) return true;
    if (/\.(tmp|part|lock|swp|swx)$/i.test(clean)) return true;
    if (/(^|\/)~/.test(clean) || clean.startsWith(".")) return true;
    return false;
}

function triggerRun(state: BackendState, taskId: string, reason: string): void {
    const fresh = state.spec.getTasks(state.plugin).find((t) => t.id === taskId);
    if (!fresh) return;
    const cfg = normalizeSyncExtras(fresh);
    if (reason === "startup" && !cfg.syncOnStartup) return;
    if (reason === "focus" && !cfg.syncOnFocus) return;
    if (reason === "save" && !cfg.syncOnSave) return;
    const now = Date.now();
    const key = `${state.spec.key}:${taskId}`;
    const prev = lastTriggerAt.get(key);
    if (prev && prev.at === now && prev.reason === reason) return;
    lastTriggerAt.set(key, {at: now, reason});
    lastTriggerInfo = {backend: state.spec.key, taskId, reason, at: now};
    void Promise.resolve()
        .then(() => state.spec.runTask(state.plugin, fresh))
        .catch((e) => {
            console.warn(`[siyuan-virtual-tree] ${state.spec.key} 触发同步(${reason})失败:`, e);
        });
}

function scheduleStartup(state: BackendState, task: TriggerTask, cfg: ReturnType<typeof normalizeSyncExtras>): void {
    if (!cfg.syncOnStartup) return;
    const fired = startupFired.get(state.spec.key) || new Set<string>();
    startupFired.set(state.spec.key, fired);
    if (fired.has(task.id)) return;
    const prev = state.startupTimers.get(task.id);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
        state.startupTimers.delete(task.id);
        const fresh = state.spec.getTasks(state.plugin).find((t) => t.id === task.id);
        if (!fresh || !normalizeSyncExtras(fresh).syncOnStartup) return;
        fired.add(task.id);
        triggerRun(state, task.id, "startup");
    }, cfg.startupDelaySec * 1000);
    state.startupTimers.set(task.id, timer);
}

function setupWatcher(state: BackendState, task: TriggerTask, cfg: ReturnType<typeof normalizeSyncExtras>): void {
    const existing = state.watchers.get(task.id);
    if (!cfg.syncOnSave) {
        if (existing) {
            try { existing.watcher.close(); } catch { /* ignore */ }
            if (existing.timer) clearTimeout(existing.timer);
            state.watchers.delete(task.id);
        }
        return;
    }
    let root = "";
    try {
        root = pickSyncFs(task as any).root;
    } catch {
        return;
    }
    if (existing && existing.root === root) return;
    if (existing) {
        try { existing.watcher.close(); } catch { /* ignore */ }
        if (existing.timer) clearTimeout(existing.timer);
        state.watchers.delete(task.id);
    }
    const req = getNativeRequire();
    const fs = req?.("fs");
    const pathMod = req?.("path");
    if (!fs || !pathMod || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) return;
    let watcher: any;
    const onEvent = (_eventType: string, filename: string | Buffer | null): void => {
        const name = filename ? String(filename) : "";
        if (name && isIgnoredWatchPath(name)) return;
        const cur = state.watchers.get(task.id);
        if (!cur) return;
        if (cur.timer) clearTimeout(cur.timer);
        cur.timer = setTimeout(() => {
            const entry = state.watchers.get(task.id);
            if (entry) entry.timer = null;
            triggerRun(state, task.id, "save");
        }, cfg.saveDebounceSec * 1000);
    };
    try {
        watcher = fs.watch(root, {recursive: true}, onEvent);
        watcher.on("error", () => {
            const cur = state.watchers.get(task.id);
            if (cur && cur.watcher === watcher) state.watchers.delete(task.id);
            try { watcher.close(); } catch { /* ignore */ }
        });
    } catch {
        // 某些平台/网络盘不支持 recursive watch：静默退化，保留定时/焦点/启动触发
        return;
    }
    state.watchers.set(task.id, {root, watcher, timer: null});
}

function configureState(state: BackendState): void {
    const tasks = state.spec.getTasks(state.plugin) || [];
    const ids = new Set<string>();
    for (const task of tasks) {
        if (!task?.id) continue;
        ids.add(task.id);
        const cfg = normalizeSyncExtras(task);
        scheduleStartup(state, task, cfg);
        setupWatcher(state, task, cfg);
    }
    for (const [id, entry] of [...state.watchers]) {
        if (ids.has(id)) continue;
        try { entry.watcher.close(); } catch { /* ignore */ }
        if (entry.timer) clearTimeout(entry.timer);
        state.watchers.delete(id);
    }
    for (const [id, timer] of [...state.startupTimers]) {
        if (ids.has(id)) continue;
        clearTimeout(timer);
        state.startupTimers.delete(id);
    }
}

export function configureSyncEngineTriggers(plugin: any, spec: TriggerBackendSpec): void {
    stopSyncEngineTriggers(spec.key);
    const state: BackendState = {
        spec,
        plugin,
        focusHandler: null,
        visibilityHandler: null,
        startupTimers: new Map(),
        watchers: new Map(),
    };
    state.focusHandler = () => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        const tasks = spec.getTasks(plugin) || [];
        const now = Date.now();
        for (const task of tasks) {
            if (!task?.id) continue;
            const cfg = normalizeSyncExtras(task);
            if (!cfg.syncOnFocus) continue;
            const key = `${spec.key}:${task.id}`;
            const last = lastFocusAt.get(key) || 0;
            if (now - last < cfg.focusMinIntervalSec * 1000) continue;
            lastFocusAt.set(key, now);
            triggerRun(state, task.id, "focus");
        }
    };
    state.visibilityHandler = () => {
        if (typeof document !== "undefined" && document.visibilityState === "visible") {
            state.focusHandler?.();
        }
    };
    try {
        window.addEventListener("focus", state.focusHandler);
        document.addEventListener("visibilitychange", state.visibilityHandler);
    } catch {
        // ignore non-browser environment
    }
    states.set(spec.key, state);
    configureState(state);
}

export function stopSyncEngineTriggers(key: string): void {
    const state = states.get(key);
    if (!state) return;
    if (state.focusHandler) {
        try { window.removeEventListener("focus", state.focusHandler); } catch { /* ignore */ }
    }
    if (state.visibilityHandler) {
        try { document.removeEventListener("visibilitychange", state.visibilityHandler); } catch { /* ignore */ }
    }
    for (const timer of state.startupTimers.values()) clearTimeout(timer);
    for (const entry of state.watchers.values()) {
        try { entry.watcher.close(); } catch { /* ignore */ }
        if (entry.timer) clearTimeout(entry.timer);
    }
    state.startupTimers.clear();
    state.watchers.clear();
    states.delete(key);
}

export function syncEngineTriggerStatus(): {
    backends: string[];
    startupFired: Record<string, string[]>;
    watchers: Record<string, number>;
    lastFocus: Record<string, number>;
} {
    const activeBackends = [...states.keys()];
    const watchers: Record<string, number> = {};
    for (const [key, state] of states) watchers[key] = state.watchers.size;
    return {
        backends: activeBackends,
        startupFired: Object.fromEntries([...startupFired.entries()].map(([k, v]) => [k, [...v]])),
        watchers,
        lastFocus: Object.fromEntries([...lastFocusAt.entries()]),
    };
}

/** 测试/诊断：允许在重配前清理启动触发标记（正常使用时无需调用）。 */
export function resetSyncEngineTriggerState(): void {
    startupFired.clear();
    lastFocusAt.clear();
    lastTriggerAt.clear();
    lastTriggerInfo = null;
    for (const state of states.values()) {
        for (const timer of state.startupTimers.values()) clearTimeout(timer);
        state.startupTimers.clear();
    }
}