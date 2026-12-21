// 终端自定义按键映射（对齐参考仓库 terminal 的 keymappings）：
// 支持 ignore / passthrough / 滚动 / 发送 ESC 序列 / 十六进制字节 / 文本；
// 可按平台限定（win32 / darwin / linux），默认包含 Shift+Enter→ESC CR 与
// macOS Natural Text Editing 等映射。
export type TerminalKeymapPlatform = "win32" | "darwin" | "linux" | null;

export type TerminalKeymapAction =
    | "ignore"
    | "passthrough"
    | "scrollLines"
    | "scrollPages"
    | "scrollToBottom"
    | "scrollToTop"
    | "sendEscapeSequence"
    | "sendHexCode"
    | "sendText";

export interface TerminalKeymap {
    key: string;
    ctrl: boolean;
    alt: boolean;
    meta: boolean;
    shift: boolean;
    platform: TerminalKeymapPlatform;
    action: TerminalKeymapAction;
    actionArg: string | number | null;
}

export const TERMINAL_KEYMAP_ACTIONS: TerminalKeymapAction[] = [
    "ignore",
    "passthrough",
    "scrollLines",
    "scrollPages",
    "scrollToBottom",
    "scrollToTop",
    "sendEscapeSequence",
    "sendHexCode",
    "sendText",
];

export const TERMINAL_KEYMAP_PLATFORMS: TerminalKeymapPlatform[] = [null, "win32", "darwin", "linux"];

export const TERMINAL_KEYMAP_ACTION_LABELS: Record<TerminalKeymapAction, string> = {
    ignore: "忽略（不发送）",
    passthrough: "交给终端默认处理",
    scrollLines: "向上/下滚动指定行数",
    scrollPages: "向上/下滚动指定页数",
    scrollToBottom: "滚动到底部",
    scrollToTop: "滚动到顶部",
    sendEscapeSequence: "发送 ESC + 序列",
    sendHexCode: "发送十六进制字节（空格分隔）",
    sendText: "发送文本（支持 \\n \\t \\e \\a）",
};

function keymap(
    key: string,
    action: TerminalKeymapAction,
    actionArg: string | number | null,
    mods: Partial<Pick<TerminalKeymap, "ctrl" | "alt" | "meta" | "shift" | "platform">> = {},
): TerminalKeymap {
    return {
        key,
        ctrl: mods.ctrl === true,
        alt: mods.alt === true,
        meta: mods.meta === true,
        shift: mods.shift === true,
        platform: mods.platform ?? null,
        action,
        actionArg,
    };
}

/** 默认映射：与参考仓库 terminal 3.28 的默认 keymappings 对齐 */
export const DEFAULT_TERMINAL_KEYMAPS: TerminalKeymap[] = [
    // Shift+Enter → ESC CR（Claude Code 等 TUI 区分 Shift+Enter 与 Enter）
    keymap("Enter", "sendEscapeSequence", "\r", {shift: true}),
    keymap("PageUp", "scrollPages", -1),
    keymap("PageDown", "scrollPages", 1),
    keymap("Home", "scrollToTop", null),
    keymap("End", "scrollToBottom", null),
    // macOS Natural Text Editing
    keymap("ArrowLeft", "sendEscapeSequence", "b", {alt: true, platform: "darwin"}),
    keymap("ArrowRight", "sendEscapeSequence", "f", {alt: true, platform: "darwin"}),
    keymap("ArrowLeft", "sendHexCode", "01", {meta: true, platform: "darwin"}),
    keymap("ArrowRight", "sendHexCode", "05", {meta: true, platform: "darwin"}),
    keymap("Backspace", "sendHexCode", "17", {alt: true, platform: "darwin"}),
    keymap("Backspace", "sendHexCode", "15", {meta: true, platform: "darwin"}),
    keymap("Delete", "sendEscapeSequence", "d", {alt: true, platform: "darwin"}),
];

export function cloneTerminalKeymaps(list: TerminalKeymap[]): TerminalKeymap[] {
    return (list || []).map(m => ({...m}));
}

export function sanitizeTerminalKeymap(raw: any): TerminalKeymap | null {
    if (!raw || typeof raw !== "object") return null;
    const action = TERMINAL_KEYMAP_ACTIONS.includes(raw.action) ? raw.action as TerminalKeymapAction : "ignore";
    let actionArg: string | number | null = null;
    if (action === "scrollLines" || action === "scrollPages") {
        const n = Number(raw.actionArg);
        actionArg = Number.isFinite(n) ? n : 1;
    } else if (action === "sendEscapeSequence" || action === "sendHexCode" || action === "sendText") {
        actionArg = raw.actionArg == null ? "" : String(raw.actionArg);
    }
    const platform = TERMINAL_KEYMAP_PLATFORMS.includes(raw.platform) ? raw.platform as TerminalKeymapPlatform : null;
    const out: TerminalKeymap = {
        key: String(raw.key || ""),
        ctrl: raw.ctrl === true,
        alt: raw.alt === true,
        meta: raw.meta === true,
        shift: raw.shift === true,
        platform,
        action,
        actionArg,
    };
    return out.key ? out : null;
}

export function sanitizeTerminalKeymaps(raw: unknown): TerminalKeymap[] {
    if (!Array.isArray(raw)) return cloneTerminalKeymaps(DEFAULT_TERMINAL_KEYMAPS);
    const out: TerminalKeymap[] = [];
    for (const item of raw) {
        const m = sanitizeTerminalKeymap(item);
        if (m) out.push(m);
    }
    return out;
}

/** 配置里没有 terminalKeymaps 字段时回退默认；显式空数组表示用户删光了映射 */
export function getEffectiveTerminalKeymaps(raw: unknown): TerminalKeymap[] {
    return sanitizeTerminalKeymaps(raw);
}

export function getTerminalPlatform(): Exclude<TerminalKeymapPlatform, null> {
    try {
        const ua = String(navigator.userAgent || "").toLowerCase();
        const pf = String((navigator as any).platform || "").toLowerCase();
        if (ua.includes("mac") || pf.includes("mac")) return "darwin";
        if (ua.includes("win") || pf.includes("win")) return "win32";
        return "linux";
    } catch {
        return "linux";
    }
}

export function formatTerminalKeymapShortcut(m: Pick<TerminalKeymap, "key" | "ctrl" | "alt" | "meta" | "shift">): string {
    const parts: string[] = [];
    if (m.ctrl) parts.push("Ctrl");
    if (m.alt) parts.push("Alt");
    if (m.meta) parts.push("Meta");
    if (m.shift) parts.push("Shift");
    parts.push(m.key || "?");
    return parts.join("+");
}

export function terminalKeymapSignature(m: Pick<TerminalKeymap, "key" | "ctrl" | "alt" | "meta" | "shift" | "platform">): string {
    return `${m.platform ?? "*"}|${m.ctrl ? "C" : "-"}${m.alt ? "A" : "-"}${m.meta ? "M" : "-"}${m.shift ? "S" : "-"}|${m.key}`;
}

export function terminalKeymapsConflict(
    a: Pick<TerminalKeymap, "key" | "ctrl" | "alt" | "meta" | "shift" | "platform">,
    b: Pick<TerminalKeymap, "key" | "ctrl" | "alt" | "meta" | "shift" | "platform">,
): boolean {
    if (a.key !== b.key || a.ctrl !== b.ctrl || a.alt !== b.alt || a.meta !== b.meta || a.shift !== b.shift) return false;
    if (!a.platform || !b.platform) return true;
    return a.platform === b.platform;
}

export function terminalKeymapMatches(
    event: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey">,
    mapping: TerminalKeymap,
    platform: string = getTerminalPlatform(),
): boolean {
    if (mapping.platform !== null && mapping.platform !== platform) return false;
    return event.key === mapping.key
        && event.ctrlKey === mapping.ctrl
        && event.altKey === mapping.alt
        && event.metaKey === mapping.meta
        && event.shiftKey === mapping.shift;
}

export function findTerminalKeymap(
    event: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey">,
    keymaps: TerminalKeymap[],
    platform: string = getTerminalPlatform(),
): TerminalKeymap | null {
    for (const mapping of keymaps || []) {
        if (terminalKeymapMatches(event, mapping, platform)) return mapping;
    }
    return null;
}

export function decodeTerminalKeymapText(arg: string): string {
    return String(arg ?? "")
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\e/g, "\x1b")
        .replace(/\\a/g, "\x07");
}

export function decodeTerminalKeymapHex(arg: string): string {
    return String(arg ?? "")
        .trim()
        .split(/\s+/)
        .map(token => parseInt(token, 16))
        .filter(n => !Number.isNaN(n))
        .map(n => String.fromCharCode(n))
        .join("");
}

/** 执行映射动作：返回 true 表示事件继续交给 xterm（passthrough），false 表示已接管/抑制 */
export function applyTerminalKeymap(
    term: {
        input(data: string): void;
        scrollLines?(amount: number): void;
        scrollPages?(amount: number): void;
        scrollToBottom?(): void;
        scrollToTop?(): void;
    },
    mapping: TerminalKeymap,
): boolean {
    switch (mapping.action) {
        case "ignore":
            return false;
        case "passthrough":
            return true;
        case "scrollLines":
            term.scrollLines?.(Number(mapping.actionArg) || 1);
            return false;
        case "scrollPages":
            term.scrollPages?.(Number(mapping.actionArg) || 1);
            return false;
        case "scrollToBottom":
            term.scrollToBottom?.();
            return false;
        case "scrollToTop":
            term.scrollToTop?.();
            return false;
        case "sendEscapeSequence":
            term.input("\x1b" + String(mapping.actionArg ?? ""));
            return false;
        case "sendHexCode": {
            const chars = decodeTerminalKeymapHex(String(mapping.actionArg ?? ""));
            if (chars) term.input(chars);
            return false;
        }
        case "sendText":
            term.input(decodeTerminalKeymapText(String(mapping.actionArg ?? "")));
            return false;
        default:
            return false;
    }
}