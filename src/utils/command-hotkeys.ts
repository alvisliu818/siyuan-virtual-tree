// 命令面板的偏好（置顶 / 最近 / 隐藏 / 自定义快捷键 / 别名）与全局快捷键监听。
// 快捷键只绑定本插件注册的命令，不改思源原生快捷键配置。
import {
    listPluginCommands,
    runPluginCommand,
    type PluginCommandInfo,
} from "./command-registry";
import {loadLocalStateJson, saveLocalStateJson} from "./local-state";
import {hotkeyMatches, normalizeHotkeyText, parseHotkey, type HotkeyDef} from "./hotkey";

export const PALETTE_PREFS_FILE = "command-palette.json";
export const MAX_RECENT = 12;
export const MAX_MACROS = 30;
export const MAX_MACRO_STEPS = 30;
export const MACRO_COMMAND_PREFIX = "macro:";

export interface MacroCommandStep {
    type: "command";
    langKey: string;
}

export interface MacroDelayStep {
    type: "delay";
    ms: number;
}

export interface MacroLoopStep {
    type: "loop";
    langKey: string;
    times: number;
}

export type MacroStep = MacroCommandStep | MacroDelayStep | MacroLoopStep;

export interface MacroDef {
    id: string;
    name: string;
    startup: boolean;
    steps: MacroStep[];
}

export interface PalettePrefs {
    pinned: string[];
    recent: string[];
    hidden: string[];
    hotkeys: Record<string, string>;
    aliases: Record<string, string>;
    macros: MacroDef[];
}

export function uniqueStrings(value: unknown, limit = 200): string[] {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== "string") continue;
        const key = item.trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
        if (out.length >= limit) break;
    }
    return out;
}

export function sanitizeHotkeyMap(raw: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    const used = new Set<string>();
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const langKey = String(key || "").trim();
        const normalized = normalizeHotkeyText(String(value ?? ""));
        if (!langKey || !normalized || used.has(normalized.toLowerCase())) continue;
        used.add(normalized.toLowerCase());
        out[langKey] = normalized;
    }
    return out;
}

export function sanitizeAliasMap(raw: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const langKey = String(key || "").trim();
        const alias = String(value ?? "").replace(/\s+/g, " ").trim();
        if (langKey && alias) out[langKey] = alias;
    }
    return out;
}

export function sanitizeMacroSteps(raw: unknown): MacroStep[] {
    if (!Array.isArray(raw)) return [];
    const out: MacroStep[] = [];
    for (const item of raw) {
        if (out.length >= MAX_MACRO_STEPS) break;
        if (!item || typeof item !== "object") continue;
        const step = item as Record<string, unknown>;
        // 兼容参考 Commander 的 Action 数值枚举：0=命令、1=延时、3=循环
        const numericAction = typeof step.action === "number" ? step.action : null;
        const kind = numericAction === 0 ? "command"
            : numericAction === 1 ? "delay"
            : numericAction === 3 ? "loop"
            : String(step.type ?? step.action ?? "").trim().toLowerCase();
        if (kind === "delay") {
            const n = Number(step.ms ?? step.delay ?? 250);
            out.push({type: "delay", ms: Math.max(0, Math.min(60_000, Math.round(Number.isFinite(n) ? n : 250)))});
            continue;
        }
        if (kind === "loop") {
            const langKey = String(step.langKey ?? step.commandId ?? "").trim();
            const n = Number(step.times ?? step.count ?? 1);
            if (langKey && langKey.length <= 160) {
                out.push({type: "loop", langKey, times: Math.max(1, Math.min(100, Math.round(Number.isFinite(n) ? n : 1)))});
            }
            continue;
        }
        if (kind === "command") {
            const langKey = String(step.langKey ?? step.commandId ?? "").trim();
            if (langKey && langKey.length <= 160) out.push({type: "command", langKey});
        }
    }
    return out;
}

export function sanitizeMacros(raw: unknown): MacroDef[] {
    if (!Array.isArray(raw)) return [];
    const out: MacroDef[] = [];
    const ids = new Set<string>();
    for (let i = 0; i < raw.length && out.length < MAX_MACROS; i++) {
        const item = raw[i];
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        let id = String(rec.id ?? "").trim().slice(0, 80);
        if (!id || ids.has(id)) {
            let n = i + 1;
            while (ids.has(`macro-${n}`)) n++;
            id = `macro-${n}`;
        }
        ids.add(id);
        const rawName = String(rec.name ?? "").replace(/\s+/g, " ").trim();
        out.push({
            id,
            name: (rawName || `宏 ${out.length + 1}`).slice(0, 80),
            startup: rec.startup === true,
            steps: sanitizeMacroSteps(rec.steps ?? rec.macro),
        });
    }
    return out;
}

export function emptyPalettePrefs(): PalettePrefs {
    return {pinned: [], recent: [], hidden: [], hotkeys: {}, aliases: {}, macros: []};
}

export async function loadPalettePrefs(): Promise<PalettePrefs> {
    try {
        const raw = await loadLocalStateJson<any>(PALETTE_PREFS_FILE);
        return {
            pinned: uniqueStrings(raw?.pinned),
            recent: uniqueStrings(raw?.recent, MAX_RECENT),
            hidden: uniqueStrings(raw?.hidden),
            hotkeys: sanitizeHotkeyMap(raw?.hotkeys),
            aliases: sanitizeAliasMap(raw?.aliases),
            macros: sanitizeMacros(raw?.macros),
        };
    } catch {
        return emptyPalettePrefs();
    }
}

export function savePalettePrefs(prefs: PalettePrefs): Promise<void> {
    return saveLocalStateJson(PALETTE_PREFS_FILE, {
        pinned: prefs.pinned,
        recent: prefs.recent.slice(0, MAX_RECENT),
        hidden: prefs.hidden,
        hotkeys: sanitizeHotkeyMap(prefs.hotkeys),
        aliases: sanitizeAliasMap(prefs.aliases),
        macros: sanitizeMacros(prefs.macros),
    }).catch(() => {
        // 偏好记录是便利功能，写失败不影响命令执行
    });
}

interface BoundHotkey {
    langKey: string;
    def: HotkeyDef;
    text: string;
    hasPrimaryMod: boolean;
}

let pluginRef: any = null;
let keyHandler: ((e: KeyboardEvent) => void) | null = null;
let boundHotkeys: BoundHotkey[] = [];

function isEditableTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    if (el.isContentEditable) return true;
    return !!el.closest?.("[contenteditable='true'], .ProseMirror, .cm-content, .vditor-reset");
}

export async function reloadCommandHotkeys(plugin: any = pluginRef): Promise<void> {
    if (!plugin) return;
    pluginRef = plugin;
    const prefs = await loadPalettePrefs();
    const known = new Set(listPluginCommands(plugin).map(cmd => cmd.langKey));
    const next: BoundHotkey[] = [];
    const seen = new Set<string>();
    for (const [langKey, rawText] of Object.entries(prefs.hotkeys)) {
        if (!known.has(langKey)) continue;
        const text = normalizeHotkeyText(rawText);
        const def = parseHotkey(text);
        if (!def) continue;
        const lower = text.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        next.push({langKey, def, text, hasPrimaryMod: def.ctrl || def.alt || def.meta});
    }
    boundHotkeys = next;
}

export function installCommandHotkeys(plugin: any): void {
    uninstallCommandHotkeys();
    pluginRef = plugin;
    void reloadCommandHotkeys(plugin);
    keyHandler = (e: KeyboardEvent) => {
        if (e.defaultPrevented || e.isComposing || e.repeat) return;
        if (!boundHotkeys.length) return;
        const editable = isEditableTarget(e.target);
        for (const bound of boundHotkeys) {
            if (!hotkeyMatches(e, bound.def)) continue;
            // 没有 Ctrl/Alt/Meta 的裸快捷键在输入框/编辑器里不抢键
            if (editable && !bound.hasPrimaryMod) continue;
            e.preventDefault();
            e.stopPropagation();
            void runPluginCommand(pluginRef, bound.langKey).catch(() => undefined);
            return;
        }
    };
    window.addEventListener("keydown", keyHandler, true);
}

export function uninstallCommandHotkeys(): void {
    if (keyHandler) {
        try {
            window.removeEventListener("keydown", keyHandler, true);
        } catch {
            // ignore
        }
    }
    keyHandler = null;
    boundHotkeys = [];
}

/** 供测试/诊断读取当前已生效的自定义快捷键。 */
export function getBoundCommandHotkeys(): Array<{langKey: string; hotkey: string}> {
    return boundHotkeys.map(item => ({langKey: item.langKey, hotkey: item.text}));
}

export function commandHotkeyConflict(
    prefs: PalettePrefs,
    commands: PluginCommandInfo[],
    langKey: string,
    hotkey: string,
): {langKey: string; name: string} | null {
    const normalized = normalizeHotkeyText(hotkey).toLowerCase();
    if (!normalized) return null;
    for (const cmd of commands) {
        if (cmd.langKey === langKey) continue;
        const own = normalizeHotkeyText(cmd.hotkey).toLowerCase();
        if (own && own === normalized) return {langKey: cmd.langKey, name: cmd.name};
        const custom = normalizeHotkeyText(prefs.hotkeys[cmd.langKey] || "").toLowerCase();
        if (custom && custom === normalized) return {langKey: cmd.langKey, name: cmd.name};
    }
    return null;
}