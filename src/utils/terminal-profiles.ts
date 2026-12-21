// 终端配置档案、外观选项与历史记录存储。
// 对应参考仓库 terminal 模块：多终端 profile、历史保存/恢复、外观定制。
// 数据属于本机运行态，统一走 local-state 的库外目录，不写入同步中的 petal 数据。
import type {ITheme} from "@xterm/xterm";
import {
    loadLocalStateJson,
    saveLocalStateJson,
} from "./local-state";

export interface TerminalProfile {
    id: string;
    name: string;
    /** auto | pwsh | powershell | cmd | bash | 自定义可执行文件路径 */
    shell: string;
    /** /data 相对目录、系统绝对路径或留空跟随当前文件树 */
    cwd: string;
    args: string[];
    env: Record<string, string>;
    fontSize?: number;
    fontFamily?: string;
    cursorStyle?: "block" | "underline" | "bar";
    cursorBlink?: boolean;
    scrollback?: number;
    theme?: TerminalThemeName;
    createdAt: number;
    updatedAt: number;
}

export type TerminalThemeName = "dark" | "light" | "solarized" | "contrast";

export interface TerminalProfileDocument {
    version: 1;
    profiles: TerminalProfile[];
}

export interface TerminalHistoryEntry {
    key: string;
    cwd: string;
    shell: string;
    profileId?: string;
    lines: string[];
    updatedAt: number;
}

export interface TerminalHistoryDocument {
    version: 1;
    entries: TerminalHistoryEntry[];
}

export interface TerminalAppearance {
    fontSize: number;
    fontFamily: string;
    cursorStyle: "block" | "underline" | "bar";
    cursorBlink: boolean;
    scrollback: number;
    themeName: TerminalThemeName;
    theme: ITheme;
    themeLabel: string;
}

export const TERMINAL_THEMES: Record<TerminalThemeName, {label: string; theme: ITheme}> = {
    dark: {
        label: "深色（默认）",
        theme: {
            background: "#1e1e1e",
            foreground: "#d4d4d4",
            cursor: "#d4d4d4",
            cursorAccent: "#1e1e1e",
            selectionBackground: "#264f78",
            black: "#000000",
            red: "#cd3131",
            green: "#0dbc79",
            yellow: "#e5e510",
            blue: "#2472c8",
            magenta: "#bc3fbc",
            cyan: "#11a8cd",
            white: "#e5e5e5",
            brightBlack: "#666666",
            brightRed: "#f14c4c",
            brightGreen: "#23d18b",
            brightYellow: "#f5f543",
            brightBlue: "#3b8eea",
            brightMagenta: "#d670d6",
            brightCyan: "#29b8db",
            brightWhite: "#ffffff",
        },
    },
    light: {
        label: "浅色",
        theme: {
            background: "#ffffff",
            foreground: "#24292f",
            cursor: "#24292f",
            cursorAccent: "#ffffff",
            selectionBackground: "#b6d7ff",
            black: "#24292f",
            red: "#cf222e",
            green: "#116329",
            yellow: "#9a6700",
            blue: "#0969da",
            magenta: "#8250df",
            cyan: "#1b7c83",
            white: "#6e7781",
            brightBlack: "#57606a",
            brightRed: "#a40e26",
            brightGreen: "#1a7f37",
            brightYellow: "#bf8700",
            brightBlue: "#218bff",
            brightMagenta: "#a475f9",
            brightCyan: "#3192aa",
            brightWhite: "#8c959f",
        },
    },
    solarized: {
        label: "Solarized Dark",
        theme: {
            background: "#002b36",
            foreground: "#839496",
            cursor: "#93a1a1",
            cursorAccent: "#002b36",
            selectionBackground: "#073642",
            black: "#073642",
            red: "#dc322f",
            green: "#859900",
            yellow: "#b58900",
            blue: "#268bd2",
            magenta: "#d33682",
            cyan: "#2aa198",
            white: "#eee8d5",
            brightBlack: "#586e75",
            brightRed: "#cb4b16",
            brightGreen: "#586e75",
            brightYellow: "#657b83",
            brightBlue: "#839496",
            brightMagenta: "#6c71c4",
            brightCyan: "#93a1a1",
            brightWhite: "#fdf6e3",
        },
    },
    contrast: {
        label: "高对比度",
        theme: {
            background: "#000000",
            foreground: "#ffffff",
            cursor: "#ffff00",
            cursorAccent: "#000000",
            selectionBackground: "#0050a0",
            black: "#000000",
            red: "#ff5555",
            green: "#55ff55",
            yellow: "#ffff55",
            blue: "#5599ff",
            magenta: "#ff55ff",
            cyan: "#55ffff",
            white: "#ffffff",
            brightBlack: "#888888",
            brightRed: "#ff8888",
            brightGreen: "#88ff88",
            brightYellow: "#ffff88",
            brightBlue: "#88bbff",
            brightMagenta: "#ff88ff",
            brightCyan: "#88ffff",
            brightWhite: "#ffffff",
        },
    },
};

export const TERMINAL_THEME_NAMES = Object.keys(TERMINAL_THEMES) as TerminalThemeName[];

const PROFILE_FILE = "terminal-profiles.json";
const HISTORY_FILE = "terminal-history.json";
const CUSTOM_TITLES_KEY = "syfe-terminal-custom-titles-v1";
export const MAX_TERMINAL_HISTORY_LINES = 2000;
const MAX_HISTORY_ENTRIES = 30;

let profileCache: TerminalProfile[] | null = null;
let profileLoadPromise: Promise<TerminalProfile[]> | null = null;
let historyCache: TerminalHistoryDocument | null = null;
let historyLoadPromise: Promise<TerminalHistoryDocument> | null = null;
let historyWriteChain: Promise<void> = Promise.resolve();
let historyWriteTimer: number | null = null;
let customTitlesCache: Record<string, string> | null = null;

function makeId(): string {
    return `tp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function parseTerminalArgs(text: string): string[] {
    const out: string[] = [];
    const src = String(text || "");
    let cur = "";
    let quote = "";
    let escaped = false;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (escaped) {
            cur += ch;
            escaped = false;
            continue;
        }
        if (ch === "\\" && quote !== "'") {
            escaped = true;
            continue;
        }
        if (quote) {
            if (ch === quote) quote = "";
            else cur += ch;
            continue;
        }
        if (ch === "'" || ch === "\"") {
            quote = ch;
            continue;
        }
        if (/\s/.test(ch)) {
            if (cur) {
                out.push(cur);
                cur = "";
            }
            continue;
        }
        cur += ch;
    }
    if (escaped) cur += "\\";
    if (cur) out.push(cur);
    return out;
}

export function formatTerminalArgs(args: string[]|undefined): string {
    return (args || []).map(arg => {
        const s = String(arg ?? "");
        if (!s) return "\"\"";
        if (/[\s"'\\]/.test(s)) return `"${s.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
        return s;
    }).join(" ");
}

export function parseTerminalEnv(text: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const raw of String(text || "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const idx = line.indexOf("=");
        if (idx <= 0) continue;
        const key = line.slice(0, idx).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        env[key] = line.slice(idx + 1).trim();
    }
    return env;
}

export function formatTerminalEnv(env: Record<string, string>|undefined): string {
    return Object.entries(env || {}).map(([k, v]) => `${k}=${v}`).join("\n");
}

function clampInt(value: any, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function sanitizeProfile(raw: any): TerminalProfile | null {
    if (!raw || typeof raw !== "object") return null;
    const name = String(raw.name || "").trim() || "未命名终端";
    const shell = String(raw.shell || "auto").trim() || "auto";
    const cwd = String(raw.cwd || "").trim();
    const args = Array.isArray(raw.args)
        ? raw.args.map((v: any) => String(v)).filter((v: string) => v.length > 0)
        : parseTerminalArgs(String(raw.args || ""));
    const env = raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
        ? Object.fromEntries(Object.entries(raw.env).map(([k, v]) => [String(k), String(v)]))
        : parseTerminalEnv(String(raw.env || ""));
    const out: TerminalProfile = {
        id: String(raw.id || makeId()),
        name,
        shell,
        cwd,
        args,
        env,
        createdAt: Number(raw.createdAt) || Date.now(),
        updatedAt: Number(raw.updatedAt) || Date.now(),
    };
    if (raw.fontSize != null && Number(raw.fontSize) > 0) out.fontSize = clampInt(raw.fontSize, 8, 48, 14);
    if (raw.fontFamily) out.fontFamily = String(raw.fontFamily);
    if (raw.cursorStyle === "block" || raw.cursorStyle === "underline" || raw.cursorStyle === "bar") out.cursorStyle = raw.cursorStyle;
    if (typeof raw.cursorBlink === "boolean") out.cursorBlink = raw.cursorBlink;
    if (raw.scrollback != null) out.scrollback = clampInt(raw.scrollback, 100, 100000, 5000);
    if (raw.theme && (TERMINAL_THEME_NAMES as string[]).includes(raw.theme)) out.theme = raw.theme;
    return out;
}

function sanitizeProfiles(raw: any): TerminalProfile[] {
    const list = Array.isArray(raw?.profiles) ? raw.profiles : Array.isArray(raw) ? raw : [];
    const seen = new Set<string>();
    const out: TerminalProfile[] = [];
    for (const item of list) {
        const p = sanitizeProfile(item);
        if (!p) continue;
        if (seen.has(p.id)) p.id = makeId();
        seen.add(p.id);
        out.push(p);
    }
    return out;
}

export function newTerminalProfile(patch: Partial<TerminalProfile> = {}): TerminalProfile {
    const now = Date.now();
    return {
        id: patch.id || makeId(),
        name: patch.name || "新终端配置",
        shell: patch.shell || "auto",
        cwd: patch.cwd || "",
        args: patch.args ? patch.args.slice() : [],
        env: {...(patch.env || {})},
        fontSize: patch.fontSize,
        fontFamily: patch.fontFamily,
        cursorStyle: patch.cursorStyle,
        cursorBlink: patch.cursorBlink,
        scrollback: patch.scrollback,
        theme: patch.theme,
        createdAt: patch.createdAt || now,
        updatedAt: patch.updatedAt || now,
    };
}

export async function initTerminalProfiles(): Promise<TerminalProfile[]> {
    if (profileCache) return profileCache;
    if (profileLoadPromise) return profileLoadPromise;
    profileLoadPromise = (async () => {
        let raw: any = null;
        try {
            raw = await loadLocalStateJson<any>(PROFILE_FILE);
        } catch {
            raw = null;
        }
        profileCache = sanitizeProfiles(raw);
        profileLoadPromise = null;
        return profileCache;
    })();
    return profileLoadPromise;
}

export function listTerminalProfiles(): TerminalProfile[] {
    return (profileCache || []).map(p => ({
        ...p,
        args: p.args.slice(),
        env: {...p.env},
    }));
}

export function getTerminalProfile(id: string): TerminalProfile | null {
    const hit = (profileCache || []).find(p => p.id === id);
    if (!hit) return null;
    return {...hit, args: hit.args.slice(), env: {...hit.env}};
}

export async function saveTerminalProfiles(profiles: TerminalProfile[]): Promise<TerminalProfile[]> {
    profileCache = sanitizeProfiles({profiles});
    profileLoadPromise = null;
    const doc: TerminalProfileDocument = {version: 1, profiles: profileCache};
    await saveLocalStateJson(PROFILE_FILE, doc);
    return listTerminalProfiles();
}

export function resetTerminalProfilesCacheForTest(): void {
    profileCache = null;
    profileLoadPromise = null;
}

export function resolveTerminalAppearance(
    config: any,
    profile?: TerminalProfile | null,
): TerminalAppearance {
    const themeName = (profile?.theme && TERMINAL_THEMES[profile.theme]) ? profile.theme
        : (config?.terminalTheme && TERMINAL_THEMES[config.terminalTheme as TerminalThemeName]) ? config.terminalTheme as TerminalThemeName
            : "dark";
    const themeDef = TERMINAL_THEMES[themeName];
    return {
        fontSize: clampInt(profile?.fontSize ?? config?.terminalFontSize ?? config?.fontSize ?? 14, 8, 48, 14),
        fontFamily: String(profile?.fontFamily || config?.terminalFontFamily || "Menlo, Consolas, 'Courier New', monospace"),
        cursorStyle: profile?.cursorStyle || (config?.terminalCursorStyle === "underline" || config?.terminalCursorStyle === "bar" ? config.terminalCursorStyle : "block"),
        cursorBlink: typeof profile?.cursorBlink === "boolean" ? profile.cursorBlink : config?.terminalCursorBlink !== false,
        scrollback: clampInt(profile?.scrollback ?? config?.terminalScrollback ?? 5000, 100, 100000, 5000),
        themeName,
        theme: {...themeDef.theme},
        themeLabel: themeDef.label,
    };
}

export function terminalHistoryKey(cwd: string, shell: string, profileId?: string): string {
    return `${profileId || "default"}::${String(cwd || "")}::${String(shell || "auto")}`;
}

// 终端页签手动重命名：按历史 key（profile/cwd/shell）存在本地，刷新与重开页签后恢复
function loadCustomTitles(): Record<string, string> {
    if (customTitlesCache) return customTitlesCache;
    let parsed: any = null;
    try {
        const raw = window.localStorage.getItem(CUSTOM_TITLES_KEY);
        if (raw) parsed = JSON.parse(raw);
    } catch {
        parsed = null;
    }
    const out: Record<string, string> = {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
            const title = String(v ?? "").trim();
            if (k && title) out[k] = title;
        }
    }
    customTitlesCache = out;
    return out;
}

function saveCustomTitles(map: Record<string, string>): void {
    customTitlesCache = {...map};
    try {
        if (Object.keys(map).length) window.localStorage.setItem(CUSTOM_TITLES_KEY, JSON.stringify(map));
        else window.localStorage.removeItem(CUSTOM_TITLES_KEY);
    } catch {
        // 本地存储不可用时仅保留内存态
    }
}

export function getTerminalCustomTitle(key: string): string {
    if (!key) return "";
    return loadCustomTitles()[key] || "";
}

export function setTerminalCustomTitle(key: string, title: string): void {
    if (!key) return;
    const next = {...loadCustomTitles()};
    const clean = String(title ?? "").trim();
    if (clean) next[key] = clean;
    else delete next[key];
    saveCustomTitles(next);
}

export function resetTerminalCustomTitlesCacheForTest(): void {
    customTitlesCache = null;
}

function sanitizeHistory(raw: any): TerminalHistoryDocument {
    const list = Array.isArray(raw?.entries) ? raw.entries : [];
    const entries: TerminalHistoryEntry[] = [];
    for (const item of list) {
        if (!item || typeof item !== "object" || !item.key) continue;
        entries.push({
            key: String(item.key),
            cwd: String(item.cwd || ""),
            shell: String(item.shell || "auto"),
            profileId: item.profileId ? String(item.profileId) : undefined,
            lines: Array.isArray(item.lines)
                ? item.lines.map((line: any) => String(line)).slice(-MAX_TERMINAL_HISTORY_LINES)
                : [],
            updatedAt: Number(item.updatedAt) || 0,
        });
    }
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    return {version: 1, entries: entries.slice(0, MAX_HISTORY_ENTRIES)};
}

export async function loadTerminalHistoryDocument(): Promise<TerminalHistoryDocument> {
    if (historyCache) return historyCache;
    if (historyLoadPromise) return historyLoadPromise;
    historyLoadPromise = (async () => {
        let raw: any = null;
        try {
            raw = await loadLocalStateJson<any>(HISTORY_FILE);
        } catch {
            raw = null;
        }
        historyCache = sanitizeHistory(raw);
        historyLoadPromise = null;
        return historyCache;
    })();
    return historyLoadPromise;
}

export async function getTerminalHistoryEntry(key: string): Promise<TerminalHistoryEntry | null> {
    const doc = await loadTerminalHistoryDocument();
    const hit = doc.entries.find(e => e.key === key);
    return hit ? {...hit, lines: hit.lines.slice()} : null;
}

function persistHistoryNow(): Promise<void> {
    if (!historyCache) return Promise.resolve();
    const snapshot = {
        version: 1 as const,
        entries: historyCache.entries.map(e => ({...e, lines: e.lines.slice()})),
    };
    historyWriteChain = historyWriteChain.catch(() => undefined).then(async () => {
        try {
            await saveLocalStateJson(HISTORY_FILE, snapshot);
        } catch (e) {
            console.warn("[terminal] 保存终端历史失败:", e);
        }
    });
    return historyWriteChain;
}

export function saveTerminalHistoryEntry(entry: TerminalHistoryEntry, immediate = false): Promise<void> {
    if (historyWriteTimer != null) {
        clearTimeout(historyWriteTimer);
        historyWriteTimer = null;
    }
    const normalized: TerminalHistoryEntry = {
        ...entry,
        lines: (entry.lines || []).slice(-MAX_TERMINAL_HISTORY_LINES),
        updatedAt: Date.now(),
    };
    if (historyCache) {
        historyCache.entries = [normalized, ...historyCache.entries.filter(e => e.key !== normalized.key)]
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, MAX_HISTORY_ENTRIES);
    } else {
        historyCache = {version: 1, entries: [normalized]};
    }
    if (immediate) return persistHistoryNow();
    historyWriteTimer = window.setTimeout(() => {
        historyWriteTimer = null;
        void persistHistoryNow();
    }, 500);
    return Promise.resolve();
}

export async function flushTerminalHistoryWrites(): Promise<void> {
    if (historyWriteTimer != null) {
        clearTimeout(historyWriteTimer);
        historyWriteTimer = null;
    }
    await persistHistoryNow();
    await historyWriteChain;
}

export function resetTerminalHistoryCacheForTest(): void {
    if (historyWriteTimer != null) {
        clearTimeout(historyWriteTimer);
        historyWriteTimer = null;
    }
    historyCache = null;
    historyLoadPromise = null;
}