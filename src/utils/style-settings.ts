// 外观变量(style-settings 完整版)
// 1) 常用思源 CSS 变量的可视化覆盖 + 自定义变量；
// 2) 解析已启用 CSS 片段里的 /* @settings ... */ 注释，渲染表单并实时应用
//    到 body class / CSS 变量；全部持久化到 style-settings.json。
import type {Plugin} from "siyuan";
import {
    applyStyleSettingValues,
    collectStyleSettingSources,
    resolveStyleSettingValue,
    scanStyleSettingSources,
    settingSlotKey,
    type StyleSettingDef,
    type StyleSettingSection,
    type StyleSettingSource,
} from "./style-settings-scan";

const STORAGE_KEY = "style-settings.json";

export interface StyleVarDef {
    key: string;
    label: string;
    kind: "color" | "text";
    fallback: string;
    hint?: string;
}

// 只列影响面可控、在思源主题里普遍存在的变量;派生色(var(--b3-theme-primary-light)
// 等)由主题自己按主色生成,这里不逐个覆盖。
export const STYLE_VARS: StyleVarDef[] = [
    {key: "--b3-theme-primary", label: "主题主色", kind: "color", fallback: "#3575f0"},
    {key: "--b3-theme-background", label: "页面背景", kind: "color", fallback: "#ffffff"},
    {key: "--b3-theme-surface", label: "面板/卡片背景", kind: "color", fallback: "#f6f6f6"},
    {key: "--b3-theme-on-background", label: "正文文字", kind: "color", fallback: "#202124"},
    {key: "--b3-theme-on-surface", label: "次要文字", kind: "color", fallback: "#5f6368"},
    {key: "--b3-border-color", label: "边框颜色", kind: "color", fallback: "#e0e0e0"},
    {key: "--b3-list-hover", label: "列表悬停背景", kind: "color", fallback: "#eeeeee"},
    {key: "--b3-font-family", label: "正文字体", kind: "text", fallback: "var(--b3-font-family-protyle)", hint: "可填字体名或 var(...)"},
    {key: "--b3-font-size", label: "正文字号", kind: "text", fallback: "16px", hint: "例如 15px / 1rem"},
    {key: "--b3-line-height", label: "正文行高", kind: "text", fallback: "1.625", hint: "无单位倍数"},
    {key: "--b3-border-radius", label: "圆角", kind: "text", fallback: "4px", hint: "例如 4px / 8px"},
];

let values: Record<string, string> = {};
let customVars: Record<string, string> = {};
let applied = new Set<string>();
let saver: ((data: any) => Promise<void>) | null = null;
let pluginRef: Plugin | null = null;
let saveTimer: number | undefined;

// ===== CSS 片段 @settings =====
let cssValues: Record<string, string | boolean> = {};
let cssSections: StyleSettingSection[] = [];
let cssErrors: string[] = [];
let cssWarnings: string[] = [];
let cssSourceNames: string[] = [];
let cssApplyState: {classes: Set<string>; vars: Set<string>} = {classes: new Set(), vars: new Set()};

function applyOne(key: string, value: string): void {
    const root = document.documentElement;
    if (value) {
        root.style.setProperty(key, value);
        applied.add(key);
    } else {
        root.style.removeProperty(key);
        applied.delete(key);
    }
}

export function applyStyleSettings(): void {
    for (const def of STYLE_VARS) applyOne(def.key, values[def.key] || "");
    for (const [key, value] of Object.entries(customVars)) applyOne(key, value);
    applyCssStyleSettings();
}

/** 把当前 @settings 表单值应用到 body class / CSS 变量。 */
export function applyCssStyleSettings(): void {
    const next = applyStyleSettingValues(cssSections, cssValues, cssApplyState);
    cssApplyState = next;
}

export async function refreshCssStyleSettings(extraSources: StyleSettingSource[] = []): Promise<StyleSettingSection[]> {
    try {
        const sources = await collectStyleSettingSources(extraSources);
        const result = scanStyleSettingSources(sources);
        cssSections = result.sections;
        cssErrors = result.errors;
        cssWarnings = result.warnings || [];
        cssSourceNames = result.sources;
    } catch (e) {
        cssSections = [];
        cssErrors = [`扫描 @settings 失败：${(e as Error)?.message || e}`];
        cssWarnings = [];
        cssSourceNames = [];
    }
    applyCssStyleSettings();
    syncCssToggleCommands();
    return cssSections;
}

/** 为 class-toggle addCommand:true 的设置注册「切换 xxx」动态命令。 */
function syncCssToggleCommands(): void {
    const host: any = pluginRef;
    if (!host || !Array.isArray(host.commands)) return;
    for (let i = host.commands.length - 1; i >= 0; i--) {
        if (host.commands[i]?.__syfeStyleToggle) host.commands.splice(i, 1);
    }
    const seen = new Set<string>();
    for (const section of cssSections) {
        for (const def of section.settings) {
            if (def.type !== "class-toggle" || !def.addCommand) continue;
            const langKey = `syfeCssToggle:${section.id}:${def.id}`;
            if (seen.has(langKey)) continue;
            seen.add(langKey);
            try {
                host.addCommand({
                    langKey,
                    langText: `切换样式开关：${def.title}`,
                    hotkey: "",
                    callback: () => {
                        const current = getCssStyleSettingValue(def);
                        setCssStyleSettingValue(def, current !== true);
                    },
                });
                const added = Array.isArray(host.commands)
                    ? host.commands.filter((c: any) => c?.langKey === langKey).pop()
                    : null;
                if (added) added.__syfeStyleToggle = true;
            } catch (e) {
                console.warn("[syfe-style] 注册 class-toggle 命令失败:", e);
            }
        }
    }
}

export function getCssStyleSettingSections(): StyleSettingSection[] {
    return cssSections;
}

export function getCssStyleSettingMeta(): {errors: string[]; warnings: string[]; sources: string[]} {
    return {errors: [...cssErrors], warnings: [...cssWarnings], sources: [...cssSourceNames]};
}

export function getCssStyleSettingValue(def: StyleSettingDef, modifier?: "light" | "dark"): string | boolean {
    return resolveStyleSettingValue(def, cssValues, modifier);
}

export function setCssStyleSettingValue(def: StyleSettingDef, value: string | boolean, modifier?: "light" | "dark"): void {
    const baseKey = settingSlotKey(def);
    if (def.type === "class-toggle") {
        cssValues[baseKey] = value === true;
    } else if (def.type === "variable-themed-color") {
        const mode = modifier === "dark" ? "dark" : "light";
        cssValues[`${baseKey}::${mode}`] = String(value ?? "");
    } else {
        cssValues[baseKey] = String(value ?? "");
    }
    applyCssStyleSettings();
    scheduleSave();
}

/** 恢复单条设置默认值；themed color 可只重置浅色 / 深色通道。 */
export function resetCssStyleSettingValue(def: StyleSettingDef, modifier?: "light" | "dark"): void {
    const baseKey = settingSlotKey(def);
    if (def.type === "variable-themed-color") {
        if (modifier) delete cssValues[`${baseKey}::${modifier}`];
        else {
            delete cssValues[`${baseKey}::light`];
            delete cssValues[`${baseKey}::dark`];
        }
    } else {
        delete cssValues[baseKey];
    }
    applyCssStyleSettings();
    scheduleSave();
}

export function resetCssStyleSettingSection(sectionId: string): void {
    const prefix = `${sectionId}::`;
    for (const key of Object.keys(cssValues)) {
        if (key.startsWith(prefix)) delete cssValues[key];
    }
    applyCssStyleSettings();
    scheduleSave();
}

export function resetCssStyleSettings(): void {
    cssValues = {};
    applyCssStyleSettings();
    scheduleSave();
}

/** 导出当前 @settings 配置（JSON 对象，可直接复制 / 下载）。 */
export function exportCssStyleSettings(): Record<string, string | boolean> {
    return {...cssValues};
}

/** 导入配置：与现有设置合并（同名覆盖、新键追加），兼容 Obsidian 导出的 @@ 分隔键。 */
export function importCssStyleSettings(input: unknown): {imported: number; ignored: number} {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new Error("配置必须是 JSON 对象");
    }
    let imported = 0;
    let ignored = 0;
    for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
        if (!rawKey) {
            ignored++;
            continue;
        }
        let key = rawKey;
        if (!key.includes("::") && key.includes("@@")) {
            key = key.split("@@").join("::");
        }
        if (typeof rawValue === "boolean") {
            cssValues[key] = rawValue;
            imported++;
        } else if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
            cssValues[key] = String(rawValue);
            imported++;
        } else if (typeof rawValue === "string") {
            cssValues[key] = rawValue;
            imported++;
        } else {
            ignored++;
        }
    }
    applyCssStyleSettings();
    scheduleSave();
    return {imported, ignored};
}

export function getStyleValue(key: string): string {
    return values[key] || "";
}

export function getCustomStyleVars(): Array<{key: string; value: string}> {
    return Object.entries(customVars).map(([key, value]) => ({key, value}));
}

export function setStyleValue(key: string, value: string): void {
    const def = STYLE_VARS.find(v => v.key === key);
    if (!def) return;
    if (value.trim()) values[key] = value.trim();
    else delete values[key];
    applyOne(key, values[key] || "");
    scheduleSave();
}

// 自定义变量:任意 --b3-*/--自定义 CSS 变量,按 key: value 行录入。
// 固定变量的修改和自定义变量分开存;同名时自定义变量最后应用、覆盖固定值。
export function setCustomStyleVars(next: Record<string, string>): {applied: number; ignored: string[]} {
    for (const key of Object.keys(customVars)) applyOne(key, "");
    customVars = {};
    const ignored: string[] = [];
    for (const [rawKey, rawValue] of Object.entries(next)) {
        const key = rawKey.trim();
        const value = rawValue.trim();
        if (!/^--[^\s:;{}]+$/.test(key) || !value || /[\r\n;{}]/.test(value)) {
            ignored.push(rawKey);
            continue;
        }
        customVars[key] = value;
    }
    applyStyleSettings();
    scheduleSave();
    return {applied: Object.keys(customVars).length, ignored};
}

export function resetStyleSettings(): void {
    values = {};
    customVars = {};
    cssValues = {};
    for (const key of [...applied]) applyOne(key, "");
    applyCssStyleSettings();
    scheduleSave();
}

function scheduleSave(): void {
    if (!saver) return;
    if (saveTimer !== undefined) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
        saveTimer = undefined;
        void saver?.({version: 2, values, custom: customVars, cssSettings: cssValues});
    }, 400);
}

export async function initStyleSettings(plugin: Plugin): Promise<void> {
    pluginRef = plugin;
    saver = (data: any) => plugin.saveData(STORAGE_KEY, data);
    values = {};
    customVars = {};
    cssValues = {};
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (src?.values && typeof src.values === "object") {
            for (const def of STYLE_VARS) {
                const v = src.values[def.key];
                if (typeof v === "string" && v.trim()) values[def.key] = v.trim();
            }
        }
        if (src?.custom && typeof src.custom === "object") {
            for (const [key, value] of Object.entries(src.custom)) {
                if (typeof key === "string" && typeof value === "string" && key.trim() && value.trim()) {
                    customVars[key] = value;
                }
            }
        }
        if (src?.cssSettings && typeof src.cssSettings === "object") {
            for (const [key, value] of Object.entries(src.cssSettings)) {
                if (typeof key !== "string" || !key) continue;
                if (typeof value === "boolean") cssValues[key] = value;
                else if (typeof value === "string") cssValues[key] = value;
                else if (typeof value === "number") cssValues[key] = String(value);
            }
        }
    } catch {
        values = {};
        customVars = {};
        cssValues = {};
    }
    applyStyleSettings();
    await refreshCssStyleSettings();
}
