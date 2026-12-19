// Obsidian editing-toolbar 配置与命令执行语义（按功能并入 CM6 格式工具条）。
// 支持自定义前缀/后缀命令、正则替换命令、条件匹配、整行/全文作用域以及 JSON 导入导出。
// 配置持久化在插件数据 editing-toolbar.json，与全局设置分离，便于迁移和备份。
import type {Plugin} from "siyuan";

export const EDITING_TOOLBAR_STORAGE = "editing-toolbar.json";

export interface ToolbarCustomCommand {
    id: string;
    name: string;
    icon: string;
    prefix: string;
    suffix: string;
    /** 插入后光标相对行偏移（参考 Obsidian editing-toolbar 的 line 字段） */
    line: number;
    /** 插入后光标相对字符偏移；0 = 保持选区/停在包装内容内 */
    char: number;
    islinehead: boolean;
    useRegex: boolean;
    regexPattern: string;
    regexReplacement: string;
    regexCaseInsensitive: boolean;
    regexGlobal: boolean;
    regexMultiline: boolean;
    useCondition: boolean;
    conditionPattern: string;
}

export type ToolbarPositionStyle = "top" | "following" | "fixed";
export type ToolbarAestheticStyle = "default" | "compact" | "glass";

export interface EditingToolbarConfig {
    version: 1;
    enabled: boolean;
    showAi: boolean;
    useCurrentLineForRegex: boolean;
    /** 工具条位置：顶部（默认）/ 跟随光标浮动 / 吸顶固定 */
    positionStyle: ToolbarPositionStyle;
    /** 外观：默认 / 紧凑 / 玻璃 */
    aestheticStyle: ToolbarAestheticStyle;
    /** 图标/按钮文字基准大小（px） */
    toolbarIconSize: number;
    /** 自定义背景色，空字符串表示跟随主题 */
    toolbarBackgroundColor: string;
    /** 自定义图标/文字颜色，空字符串表示跟随主题 */
    toolbarIconColor: string;
    customCommands: ToolbarCustomCommand[];
}

export interface ToolbarCommandResult {
    changed: boolean;
    text: string;
    selectionStart: number;
    selectionEnd: number;
    notice?: string;
}

const cache = new WeakMap<object, EditingToolbarConfig>();
const pendingLoads = new WeakMap<object, Promise<EditingToolbarConfig>>();

export function defaultEditingToolbarConfig(): EditingToolbarConfig {
    return {
        version: 1,
        enabled: true,
        showAi: true,
        useCurrentLineForRegex: true,
        positionStyle: "top",
        aestheticStyle: "default",
        toolbarIconSize: 18,
        toolbarBackgroundColor: "",
        toolbarIconColor: "",
        customCommands: [],
    };
}

let idSeed = 0;
export function newToolbarCommandId(prefix = "cmd"): string {
    idSeed += 1;
    return `${prefix}-${Date.now().toString(36)}-${idSeed.toString(36)}`;
}

export function defaultToolbarCommand(): ToolbarCustomCommand {
    return {
        id: newToolbarCommandId(),
        name: "",
        icon: "",
        prefix: "",
        suffix: "",
        line: 0,
        char: 0,
        islinehead: false,
        useRegex: false,
        regexPattern: "",
        regexReplacement: "",
        regexCaseInsensitive: false,
        regexGlobal: true,
        regexMultiline: false,
        useCondition: false,
        conditionPattern: "",
    };
}

export function decodeToolbarEscapes(text: string): string {
    let out = "";
    const src = String(text ?? "");
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (ch === "\\" && i + 1 < src.length) {
            const next = src[i + 1];
            if (next === "n") {
                out += "\n";
                i++;
                continue;
            }
            if (next === "t") {
                out += "\t";
                i++;
                continue;
            }
            if (next === "\\") {
                out += "\\";
                i++;
                continue;
            }
        }
        out += ch;
    }
    return out;
}

function asBool(value: any, fallback: boolean): boolean {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === 1 || value === "1") return true;
    if (value === "false" || value === 0 || value === "0") return false;
    return fallback;
}

function asInt(value: any, fallback = 0): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.trunc(n);
}

function asPosition(value: any): ToolbarPositionStyle {
    return value === "following" || value === "fixed" ? value : "top";
}

function asAesthetic(value: any): ToolbarAestheticStyle {
    return value === "compact" || value === "glass" ? value : "default";
}

function asColor(value: any): string {
    const raw = String(value ?? "").trim();
    if (!raw) return "";
    if (raw.length > 80) return "";
    // 只接受颜色字面量/主题变量，避免把任意文本注入样式
    if (/^(#[0-9a-fA-F]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|var\(--[\w-]+\)|transparent|[a-zA-Z]{3,20})$/.test(raw)) return raw;
    return "";
}

const SETTING_KEYS = [
    "enabled", "showAi", "useCurrentLineForRegex",
    "positionStyle", "aestheticStyle", "toolbarIconSize", "toolbarBackgroundColor", "toolbarIconColor",
] as const;

export function normalizeToolbarCommand(raw: any, index = 0): ToolbarCustomCommand | null {
    if (!raw || typeof raw !== "object") return null;
    const base = defaultToolbarCommand();
    const id = String(raw.id ?? "").trim().replace(/\s+/g, "-") || newToolbarCommandId(`cmd${index + 1}`);
    const name = String(raw.name ?? "").trim() || id;
    const hasRegex = asBool(raw.useRegex, false) || (!!String(raw.regexPattern ?? "").trim() && !String(raw.prefix ?? "") && !String(raw.suffix ?? ""));
    return {
        id,
        name,
        icon: String(raw.icon ?? "").trim(),
        prefix: String(raw.prefix ?? ""),
        suffix: String(raw.suffix ?? ""),
        line: asInt(raw.line ?? raw.lineOffset, 0),
        char: asInt(raw.char ?? raw.charOffset, 0),
        islinehead: asBool(raw.islinehead ?? raw.lineHead, false),
        useRegex: hasRegex,
        regexPattern: String(raw.regexPattern ?? raw.regexFind ?? ""),
        regexReplacement: String(raw.regexReplacement ?? raw.regexReplace ?? ""),
        regexCaseInsensitive: asBool(raw.regexCaseInsensitive, false),
        regexGlobal: asBool(raw.regexGlobal, true),
        regexMultiline: asBool(raw.regexMultiline, false),
        useCondition: asBool(raw.useCondition, false),
        conditionPattern: String(raw.conditionPattern ?? raw.condition ?? ""),
    };
}

export function normalizeEditingToolbarConfig(raw: any): EditingToolbarConfig {
    const base = defaultEditingToolbarConfig();
    let value: any = raw;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            return base;
        }
    }
    if (!value || typeof value !== "object") return base;
    // 兼容本插件导出的 {settings, customCommands} 与 Obsidian editing-toolbar 的 data.json
    const settings = value.settings && typeof value.settings === "object" ? value.settings : value;
    const rawCommands = Array.isArray(settings.customCommands)
        ? settings.customCommands
        : Array.isArray(value.customCommands)
            ? value.customCommands
            : [];
    const seen = new Set<string>();
    const customCommands: ToolbarCustomCommand[] = [];
    rawCommands.forEach((item: any, index: number) => {
        const cmd = normalizeToolbarCommand(item, index);
        if (!cmd) return;
        if (seen.has(cmd.id)) cmd.id = `${cmd.id}-${index + 1}`;
        seen.add(cmd.id);
        customCommands.push(cmd);
    });
    return {
        version: 1,
        enabled: asBool(settings.enabled, true),
        showAi: asBool(settings.showAi, true),
        useCurrentLineForRegex: asBool(settings.useCurrentLineForRegex, true),
        positionStyle: asPosition(settings.positionStyle),
        aestheticStyle: asAesthetic(settings.aestheticStyle ?? settings.style),
        toolbarIconSize: clamp(asInt(settings.toolbarIconSize ?? settings.iconSize, 18), 12, 28),
        toolbarBackgroundColor: asColor(settings.toolbarBackgroundColor),
        toolbarIconColor: asColor(settings.toolbarIconColor),
        customCommands,
    };
}

export function cloneEditingToolbarConfig(cfg: EditingToolbarConfig): EditingToolbarConfig {
    return normalizeEditingToolbarConfig(JSON.parse(JSON.stringify(cfg || defaultEditingToolbarConfig())));
}

export function getEditingToolbarConfig(plugin?: any): EditingToolbarConfig {
    if (!plugin || typeof plugin !== "object") return defaultEditingToolbarConfig();
    return cache.get(plugin) || defaultEditingToolbarConfig();
}

export async function loadEditingToolbarConfig(plugin?: any): Promise<EditingToolbarConfig> {
    if (!plugin || typeof plugin.loadData !== "function") return defaultEditingToolbarConfig();
    const existing = pendingLoads.get(plugin);
    if (existing) return existing;
    const task = (async () => {
        try {
            const stored = await plugin.loadData(EDITING_TOOLBAR_STORAGE);
            const cfg = normalizeEditingToolbarConfig(stored);
            cache.set(plugin, cfg);
            return cfg;
        } catch {
            const cfg = defaultEditingToolbarConfig();
            cache.set(plugin, cfg);
            return cfg;
        } finally {
            pendingLoads.delete(plugin);
        }
    })();
    pendingLoads.set(plugin, task);
    return task;
}

export function notifyEditingToolbarChanged(): void {
    if (typeof document !== "undefined" && typeof CustomEvent !== "undefined") {
        document.dispatchEvent(new CustomEvent("syfe-editing-toolbar-changed"));
    }
}

export async function saveEditingToolbarConfig(plugin: any, config: EditingToolbarConfig): Promise<EditingToolbarConfig> {
    const clean = normalizeEditingToolbarConfig(config);
    if (!plugin || typeof plugin.saveData !== "function") throw new Error("当前插件不支持持久化编辑工具条配置");
    await plugin.saveData(EDITING_TOOLBAR_STORAGE, clean);
    cache.set(plugin, clean);
    notifyEditingToolbarChanged();
    return clean;
}

export function exportEditingToolbarConfig(config: EditingToolbarConfig): string {
    const clean = normalizeEditingToolbarConfig(config);
    return JSON.stringify({
        type: "siyuan-virtual-tree-editing-toolbar",
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: {
            enabled: clean.enabled,
            showAi: clean.showAi,
            useCurrentLineForRegex: clean.useCurrentLineForRegex,
            positionStyle: clean.positionStyle,
            aestheticStyle: clean.aestheticStyle,
            toolbarIconSize: clean.toolbarIconSize,
            toolbarBackgroundColor: clean.toolbarBackgroundColor,
            toolbarIconColor: clean.toolbarIconColor,
        },
        customCommands: clean.customCommands,
    }, null, 2);
}

export function importEditingToolbarConfig(
    current: EditingToolbarConfig,
    jsonText: string,
    mode: "update" | "overwrite" = "update",
): EditingToolbarConfig {
    let parsed: any;
    try {
        parsed = JSON.parse(String(jsonText || "").trim());
    } catch (e: any) {
        throw new Error(`JSON 解析失败：${e?.message || e}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("配置必须是 JSON 对象");
    }
    const rawSettings = parsed.settings && typeof parsed.settings === "object" ? parsed.settings : parsed;
    const hasCommands = Array.isArray(parsed.customCommands)
        || (parsed.settings && Array.isArray(parsed.settings.customCommands));
    const hasSettings = !!parsed.settings || SETTING_KEYS.some(key => key in rawSettings || key in parsed);
    if (!hasCommands && !hasSettings) {
        throw new Error("未找到可导入的编辑工具条配置（需要 customCommands/settings 等字段）");
    }
    const incoming = normalizeEditingToolbarConfig(parsed);
    if (mode === "overwrite") {
        return incoming;
    }
    const next = cloneEditingToolbarConfig(current);
    const settings = parsed.settings && typeof parsed.settings === "object" ? parsed.settings : parsed;
    if ("enabled" in settings) next.enabled = incoming.enabled;
    if ("showAi" in settings) next.showAi = incoming.showAi;
    if ("useCurrentLineForRegex" in settings || "useCurrentLineForRegex" in parsed) {
        next.useCurrentLineForRegex = incoming.useCurrentLineForRegex;
    }
    if ("positionStyle" in settings) next.positionStyle = incoming.positionStyle;
    if ("aestheticStyle" in settings || "style" in settings) next.aestheticStyle = incoming.aestheticStyle;
    if ("toolbarIconSize" in settings || "iconSize" in settings) next.toolbarIconSize = incoming.toolbarIconSize;
    if ("toolbarBackgroundColor" in settings) next.toolbarBackgroundColor = incoming.toolbarBackgroundColor;
    if ("toolbarIconColor" in settings) next.toolbarIconColor = incoming.toolbarIconColor;
    const byId = new Map(next.customCommands.map(cmd => [cmd.id, cmd]));
    for (const cmd of incoming.customCommands) {
        byId.set(cmd.id, cmd);
    }
    next.customCommands = Array.from(byId.values());
    return next;
}

export interface ToolbarApplyOptions {
    /** 无选区时正则命令作用于当前行（false 时作用于全文） */
    useCurrentLineForRegex?: boolean;
}

function clamp(n: number, min: number, max: number): number {
    if (n < min) return min;
    if (n > max) return max;
    return n;
}

function lineBoundsAt(text: string, offset: number): {start: number; end: number} {
    const pos = clamp(offset, 0, text.length);
    let start = pos;
    while (start > 0 && text[start - 1] !== "\n") start--;
    let end = pos;
    while (end < text.length && text[end] !== "\n") end++;
    return {start, end};
}

function moveByLineChar(text: string, base: number, lineDelta: number, charDelta: number): number {
    const pos = clamp(base, 0, text.length);
    if (!lineDelta && !charDelta) return pos;
    const {start} = lineBoundsAt(text, pos);
    const col = pos - start;
    let targetLineStart = start;
    if (lineDelta > 0) {
        for (let i = 0; i < lineDelta; i++) {
            const nl = text.indexOf("\n", targetLineStart);
            if (nl < 0) {
                targetLineStart = lineBoundsAt(text, text.length).start;
                break;
            }
            targetLineStart = nl + 1;
        }
    } else if (lineDelta < 0) {
        for (let i = 0; i < -lineDelta; i++) {
            if (targetLineStart <= 0) break;
            targetLineStart = lineBoundsAt(text, targetLineStart - 1).start;
        }
    }
    const lineEnd = lineBoundsAt(text, targetLineStart).end;
    return clamp(targetLineStart + Math.max(0, col + charDelta), targetLineStart, lineEnd);
}

/**
 * 在完整文本文档上执行自定义工具条命令，返回新文本与新选区。
 * 纯函数，便于 CDP/单元探针直接验证，不依赖 CM6 视图。
 */
export function applyToolbarCommandToText(
    text: string,
    from: number,
    to: number,
    command: ToolbarCustomCommand,
    options: ToolbarApplyOptions = {},
): ToolbarCommandResult {
    const doc = String(text ?? "");
    let start = clamp(Math.min(from, to), 0, doc.length);
    let end = clamp(Math.max(from, to), 0, doc.length);
    if (command.useRegex) {
        let targetStart = start;
        let targetEnd = end;
        if (start === end) {
            if (options.useCurrentLineForRegex !== false) {
                const bounds = lineBoundsAt(doc, start);
                if (!doc.slice(bounds.start, bounds.end).trim()) {
                    return {changed: false, text: doc, selectionStart: start, selectionEnd: end, notice: "当前行为空，请先选中文本或移到非空行"};
                }
                targetStart = bounds.start;
                targetEnd = bounds.end;
            } else {
                targetStart = 0;
                targetEnd = doc.length;
            }
        }
        const target = doc.slice(targetStart, targetEnd);
        if (!command.regexPattern) {
            return {changed: false, text: doc, selectionStart: start, selectionEnd: end, notice: "正则表达式为空"};
        }
        if (command.useCondition && command.conditionPattern) {
            try {
                if (!new RegExp(command.conditionPattern).test(target)) {
                    return {changed: false, text: doc, selectionStart: start, selectionEnd: end, notice: "文本不满足条件，未执行替换"};
                }
            } catch (e: any) {
                return {changed: false, text: doc, selectionStart: start, selectionEnd: end, notice: `条件正则无效：${e?.message || e}`};
            }
        }
        let flags = command.regexGlobal !== false ? "g" : "";
        if (command.regexCaseInsensitive) flags += "i";
        if (command.regexMultiline) flags += "m";
        let regex: RegExp;
        try {
            regex = new RegExp(command.regexPattern, flags);
        } catch (e: any) {
            return {changed: false, text: doc, selectionStart: start, selectionEnd: end, notice: `正则表达式无效：${e?.message || e}`};
        }
        const replaced = target.replace(regex, command.regexReplacement ?? "");
        if (replaced === target) {
            return {changed: false, text: doc, selectionStart: start, selectionEnd: end, notice: "没有匹配到可替换的内容"};
        }
        const next = doc.slice(0, targetStart) + replaced + doc.slice(targetEnd);
        return {changed: true, text: next, selectionStart: targetStart, selectionEnd: targetStart + replaced.length};
    }

    let prefix = decodeToolbarEscapes(command.prefix ?? "");
    const suffix = decodeToolbarEscapes(command.suffix ?? "");
    if (!prefix && !suffix) {
        return {changed: false, text: doc, selectionStart: start, selectionEnd: end, notice: "命令的前缀和后缀都为空"};
    }
    const selected = doc.slice(start, end);
    if (start !== end) {
        const before = start >= prefix.length ? doc.slice(start - prefix.length, start) : "";
        const after = doc.slice(end, end + suffix.length);
        if (prefix && suffix && before === prefix && after === suffix) {
            const next = doc.slice(0, start - prefix.length) + selected + doc.slice(end + suffix.length);
            return {changed: true, text: next, selectionStart: start - prefix.length, selectionEnd: end - prefix.length};
        }
        const next = doc.slice(0, start) + prefix + selected + suffix + doc.slice(end);
        return {changed: true, text: next, selectionStart: start + prefix.length, selectionEnd: start + prefix.length + selected.length};
    }

    // 空选区：贴行首命令且当前不在行首时，先换行再插入（与上游一致）
    if (command.islinehead) {
        const bounds = lineBoundsAt(doc, start);
        if (start > bounds.start) prefix = "\n" + prefix;
    }
    const next = doc.slice(0, start) + prefix + suffix + doc.slice(start);
    const innerStart = start + prefix.length;
    const hasOffset = (command.line || 0) !== 0 || (command.char || 0) > 0;
    if (hasOffset) {
        const cursor = moveByLineChar(next, innerStart, command.line || 0, Math.max(0, command.char || 0));
        return {changed: true, text: next, selectionStart: cursor, selectionEnd: cursor};
    }
    return {changed: true, text: next, selectionStart: innerStart, selectionEnd: innerStart};
}

/** 清除选区（或光标所在行）常见 Markdown/内联 HTML 格式，保留文字内容。 */
export function clearInlineFormatting(text: string, from: number, to: number): ToolbarCommandResult {
    const doc = String(text ?? "");
    let start = clamp(Math.min(from, to), 0, doc.length);
    let end = clamp(Math.max(from, to), 0, doc.length);
    if (start === end) {
        const bounds = lineBoundsAt(doc, start);
        start = bounds.start;
        end = bounds.end;
    }
    const target = doc.slice(start, end);
    let cleaned = target
        .replace(/<span\b[^>]*style=["'][^"']*(?:color|background-color)[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi, "$1")
        .replace(/<\/?(?:u|mark|s|del|ins|b|strong|i|em|font)\b[^>]*>/gi, "")
        .replace(/\*\*([\s\S]*?)\*\*/g, "$1")
        .replace(/__([\s\S]*?)__/g, "$1")
        .replace(/~~([\s\S]*?)~~/g, "$1")
        .replace(/==([\s\S]*?)==/g, "$1")
        .replace(/`([^`\n]+)`/g, "$1")
        .replace(/<br\s*\/?>/gi, "");
    if (cleaned === target) {
        return {changed: false, text: doc, selectionStart: start, selectionEnd: end, notice: "未发现可清除的内联格式"};
    }
    const next = doc.slice(0, start) + cleaned + doc.slice(end);
    return {changed: true, text: next, selectionStart: start, selectionEnd: start + cleaned.length};
}