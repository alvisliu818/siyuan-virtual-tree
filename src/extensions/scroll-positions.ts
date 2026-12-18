// 记住 Markdown 阅读/编辑位置(obsidian scrolling 的 remember scroll position 核心能力)
//
// 只存「行号」而不是像素:字号/窗口宽度变化后像素没有意义,行号仍能落回同一段。
// 写入按路径去抖,避免每次光标移动都落盘;启动时懒加载,文件不存在静默忽略。
import type {Plugin} from "siyuan";
import {loadLocalStateJsonMigrated, loadLocalStateTextMigrated, saveLocalStateText} from "../utils/local-state";

const STORAGE_KEY = "scroll-positions.json";
const MAX_ENTRIES = 2000;
const SAVE_DELAY = 800;

interface PositionEntry {
    line: number;
    updatedAt: number;
}

let positions: Record<string, PositionEntry> = {};
let saver: ((data: string) => Promise<void>) | null = null;
let saveTimer: number | undefined;

export async function initScrollPositions(plugin: Plugin): Promise<void> {
    // 存到全局库外根 <外部根>/<工作空间>/scrolling/scroll-positions.json；
    // 旧数据(旧 /external 或 petal 的 scroll-positions.json)首次加载时自动迁移。
    saver = (data: string) => saveLocalStateText(STORAGE_KEY, data);
    positions = {};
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
                    if (path && Number.isFinite(line) && line > 0) {
                        positions[path] = {line: Math.floor(line), updatedAt: Number(entry?.updatedAt) || 0};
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

export function rememberScrollLine(path: string, line: number): void {
    if (!path || !Number.isFinite(line) || line <= 0) return;
    const next = Math.floor(line);
    const old = positions[path];
    if (old && old.line === next) return;
    positions[path] = {line: next, updatedAt: Date.now()};
    prune();
    scheduleSave();
}

export function clearScrollLine(path: string): void {
    if (!(path in positions)) return;
    delete positions[path];
    scheduleSave();
}

function prune(): void {
    const keys = Object.keys(positions);
    if (keys.length <= MAX_ENTRIES) return;
    keys.sort((a, b) => (positions[a].updatedAt || 0) - (positions[b].updatedAt || 0));
    for (let i = 0; i < keys.length - MAX_ENTRIES; i++) delete positions[keys[i]];
}

function scheduleSave(): void {
    if (!saver) return;
    if (saveTimer) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
        saveTimer = undefined;
        const data = JSON.stringify({positions});
        void saver?.(data).catch(() => undefined);
    }, SAVE_DELAY);
}
