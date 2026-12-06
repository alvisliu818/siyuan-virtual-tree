// 文件用时统计(tracetime 的最小版)。
// 只统计本插件页签:每 5 秒看一次当前可见页签,前台运行且 5 分钟内有键鼠/滚轮活动才累计。
// 数据存 tracetime.json,按本地日期分组,只保留最近 120 天。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "tracetime.json";
const TICK_MS = 5000;
const IDLE_LIMIT_MS = 5 * 60 * 1000;
const KEEP_DAYS = 120;

interface TracetimeStore {
    version: 1;
    days: Record<string, Record<string, number>>;
}

export interface TracetimeStats {
    today: string;
    todayTotal: number;
    allTotal: number;
    items: {path: string; seconds: number}[];
}

let store: TracetimeStore = {version: 1, days: {}};
let pluginRef: any = null;
let timer = 0;
let lastTick = 0;
let lastPath = "";
let lastActivity = Date.now();
let dirty = false;
const activityEvents = ["pointerdown", "keydown", "wheel", "touchstart"];

function localDay(d = new Date()): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

function activePluginPath(plugin: any): string {
    const opened = plugin?.getOpenedTab?.() || {};
    for (const list of Object.values(opened)) {
        for (const tab of (list as any[]) || []) {
            const el = tab?.element as HTMLElement | undefined;
            if (!el || !el.isConnected || el.offsetParent === null) continue;
            const path = tab?.data?.path;
            if (typeof path === "string" && path) return path;
        }
    }
    return "";
}

function markActivity(): void {
    lastActivity = Date.now();
}

function pruneDays(): void {
    const keys = Object.keys(store.days).sort();
    while (keys.length > KEEP_DAYS) {
        const old = keys.shift();
        if (old) delete store.days[old];
    }
}

function addSeconds(path: string, seconds: number): void {
    if (seconds <= 0) return;
    const day = localDay();
    if (!store.days[day]) store.days[day] = {};
    store.days[day][path] = (store.days[day][path] || 0) + seconds;
    dirty = true;
    pruneDays();
}

function tick(): void {
    const now = Date.now();
    if (document.visibilityState !== "visible" || now - lastActivity > IDLE_LIMIT_MS) {
        lastTick = now;
        return;
    }
    const path = activePluginPath(pluginRef);
    if (!path) {
        lastPath = "";
        lastTick = now;
        return;
    }
    if (path !== lastPath) {
        lastPath = path;
        lastTick = now;
        return;
    }
    const delta = Math.min(15, Math.max(0, (now - lastTick) / 1000));
    if (delta >= 1) {
        addSeconds(path, Math.round(delta));
        lastTick = now;
    }
}

export async function initTracetime(plugin: Plugin): Promise<void> {
    pluginRef = plugin;
    store = {version: 1, days: {}};
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (src?.days && typeof src.days === "object") {
            for (const [day, files] of Object.entries(src.days)) {
                if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !files || typeof files !== "object") continue;
                const clean: Record<string, number> = {};
                for (const [path, seconds] of Object.entries(files as Record<string, unknown>)) {
                    const n = Number(seconds);
                    if (path && Number.isFinite(n) && n > 0) clean[path] = Math.round(n);
                }
                if (Object.keys(clean).length) store.days[day] = clean;
            }
        }
    } catch {
        store = {version: 1, days: {}};
    }
    pruneDays();
    lastTick = Date.now();
    lastActivity = Date.now();
    lastPath = "";
    for (const ev of activityEvents) document.addEventListener(ev, markActivity, {passive: true});
    timer = window.setInterval(tick, TICK_MS);
}

export function stopTracetime(): void {
    if (timer) window.clearInterval(timer);
    timer = 0;
    for (const ev of activityEvents) document.removeEventListener(ev, markActivity);
    pluginRef = null;
}

export async function flushTracetime(): Promise<void> {
    if (!pluginRef || !dirty) return;
    await pluginRef.saveData(STORAGE_KEY, store);
    dirty = false;
}

export function getTracetimeStats(): TracetimeStats {
    const today = localDay();
    const todayFiles = store.days[today] || {};
    const items = Object.entries(todayFiles)
        .map(([path, seconds]) => ({path, seconds}))
        .sort((a, b) => b.seconds - a.seconds);
    let allTotal = 0;
    for (const files of Object.values(store.days)) {
        for (const seconds of Object.values(files)) allTotal += seconds;
    }
    return {
        today,
        todayTotal: items.reduce((n, item) => n + item.seconds, 0),
        allTotal,
        items,
    };
}

export async function clearTracetime(): Promise<void> {
    store = {version: 1, days: {}};
    dirty = false;
    if (pluginRef) await pluginRef.saveData(STORAGE_KEY, store);
}

export function formatTracetime(seconds: number): string {
    const n = Math.max(0, Math.round(Number(seconds) || 0));
    if (n >= 3600) return `${Math.floor(n / 3600)} 小时 ${Math.floor((n % 3600) / 60)} 分`;
    if (n >= 60) return `${Math.floor(n / 60)} 分 ${n % 60} 秒`;
    return `${n} 秒`;
}
