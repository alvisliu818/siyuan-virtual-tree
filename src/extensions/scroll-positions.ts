// 记住 Markdown 阅读/编辑位置(obsidian scrolling 的 remember scroll position 核心能力)
//
// 只存「行号」而不是像素:字号/窗口宽度变化后像素没有意义,行号仍能落回同一段。
// 写入按路径去抖,避免每次光标移动都落盘;启动时懒加载,文件不存在静默忽略。
import type {Plugin} from "siyuan";
import {loadLocalStateJsonMigrated, loadLocalStateTextMigrated, saveLocalStateText} from "../utils/local-state";

const STORAGE_KEY = "scroll-positions.json";
const MAX_ENTRIES = 2000;
const SAVE_DELAY = 800;

export interface ScrollPositionEntry {
    line: number;
    scrollTop?: number;
    updatedAt: number;
}

let positions: Record<string, ScrollPositionEntry> = {};
let maxEntries = MAX_ENTRIES;
let keepOldest = false;
let saveOnExitOnly = false;
let dirty = false;
let saver: ((data: string) => Promise<void>) | null = null;
let saveTimer: number | undefined;

/** 应用 Obsidian scrolling 位置记忆配置：0 表示不限制条数；超限时默认淘汰最久未用，可改为保留最旧；
 * saveOnExitOnly 为 true 时只在插件卸载/退出时整表落盘（参考 RememberFileStateFeature.writeOnExitOnly）。 */
export function applyScrollPositionConfig(limit: number | undefined, keepOldestEntries?: boolean, saveOnExitOnlyFlag?: boolean): void {
    const next = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : MAX_ENTRIES;
    maxEntries = next <= 0 ? 0 : Math.min(50000, next);
    keepOldest = keepOldestEntries === true;
    const nextExitOnly = saveOnExitOnlyFlag === true;
    const changed = saveOnExitOnly !== nextExitOnly;
    saveOnExitOnly = nextExitOnly;
    prune();
    if (changed && !saveOnExitOnly && dirty) scheduleSave();
}

export function isScrollSaveOnExitOnly(): boolean {
    return saveOnExitOnly;
}

export function flushScrollPositions(): void {
    if (saveTimer) {
        window.clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    if (dirty) writePositionsNow();
}

export function disposeScrollPositions(): void {
    flushScrollPositions();
    saver = null;
    dirty = false;
}

function writePositionsNow(): void {
    if (!saver) return;
    dirty = false;
    void saver(JSON.stringify({positions})).catch(() => {
        dirty = true;
    });
}

export function getScrollPositionCount(): number {
    return Object.keys(positions).length;
}

export async function initScrollPositions(plugin: Plugin): Promise<void> {
    // 存到全局库外根 <外部根>/<工作空间>/scrolling/scroll-positions.json；
    // 旧数据(旧 /external 或 petal 的 scroll-positions.json)首次加载时自动迁移。
    saver = (data: string) => saveLocalStateText(STORAGE_KEY, data);
    positions = {};
    dirty = false;
    try {
        const rawText = await loadLocalStateTextMigrated(plugin as any, STORAGE_KEY);
        const raw = rawText ? (() => {
            try { return JSON.parse(rawText); } catch { return rawText; }
        })() : await loadLocalStateJsonMigrated<any>(plugin as any, STORAGE_KEY);
        if (raw) {
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            const src = parsed?.positions && typeof parsed.positions === "object" ? parsed.positions : parsed;
            if (src && typeof src === "object") {
                for (const [path, entry] of Object.entries(src as Record<string, any>)) {
                    const line = Number(entry?.line);
                    const top = Number(entry?.scrollTop);
                    if (path && Number.isFinite(line) && line > 0) {
                        positions[path] = {
                            line: Math.floor(line),
                            ...(Number.isFinite(top) && top >= 0 ? {scrollTop: Math.max(0, Math.round(top))} : {}),
                            updatedAt: Number(entry?.updatedAt) || 0,
                        };
                    }
                }
            }
        }
    } catch {
        // 损坏/旧格式:从空开始,不影响打开文件
    }
}

export function getScrollLine(path: string): number | null {
    const entry = positions[path];
    return entry && entry.line > 0 ? entry.line : null;
}

export function getScrollPosition(path: string): ScrollPositionEntry | null {
    const entry = positions[path];
    if (!entry) return null;
    return {
        line: entry.line,
        ...(entry.scrollTop !== undefined ? {scrollTop: entry.scrollTop} : {}),
        updatedAt: entry.updatedAt,
    };
}

export function rememberScrollPosition(path: string, line: number, scrollTop?: number): void {
    if (!path || (line <= 0 && !(scrollTop !== undefined && scrollTop > 0))) return;
    const nextLine = Number.isFinite(line) && line > 0 ? Math.floor(line) : 1;
    const nextTop = scrollTop !== undefined && Number.isFinite(scrollTop) && scrollTop >= 0
        ? Math.round(scrollTop) : undefined;
    const old = positions[path];
    if (old && old.line === nextLine && old.scrollTop === nextTop) return;
    positions[path] = {
        line: nextLine,
        ...(nextTop !== undefined ? {scrollTop: nextTop} : {}),
        updatedAt: Date.now(),
    };
    prune();
    scheduleSave();
}

export function rememberScrollLine(path: string, line: number): void {
    rememberScrollPosition(path, line, positions[path]?.scrollTop);
}

export function clearScrollLine(path: string): void {
    if (!(path in positions)) return;
    delete positions[path];
    scheduleSave();
}

function prune(): void {
    if (!maxEntries) return;
    const keys = Object.keys(positions);
    if (keys.length <= maxEntries) return;
    // 默认保留最近使用的位置，淘汰最旧；keepOldest 时反过来保留最早的位置。
    keys.sort((a, b) => (positions[a].updatedAt || 0) - (positions[b].updatedAt || 0));
    const dropCount = keys.length - maxEntries;
    const targets = keepOldest ? keys.slice(-dropCount) : keys.slice(0, dropCount);
    for (const key of targets) {
        delete positions[key];
        dirty = true;
    }
}

function scheduleSave(): void {
    dirty = true;
    if (!saver) return;
    if (saveOnExitOnly) return;
    if (saveTimer) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
        saveTimer = undefined;
        if (!dirty) return;
        writePositionsNow();
    }, SAVE_DELAY);
}
