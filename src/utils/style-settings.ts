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
let saveTimer: number | undefined;

// ===== CSS 片段 @settings =====
let cssValues: Record<string, string | boolean> = {};
let cssSections: StyleSettingSection[] = [];
let cssErrors: string[] = [];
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
        cssSourceNames = result.sources;
    } catch (e) {
        cssSections = [];
        cssErrors = [`扫描 @settings 失败：${(e as Error)?.message || e}`];
        cssSourceNames = [];
    }
    applyCssStyleSettings();
    return cssSections;
}

export function getCssStyleSettingSections(): StyleSettingSection[] {
    return cssSections;
}

export function getCssStyleSettingMeta(): {errors: string[]; sources: string[]} {
    return {errors: [...cssErrors], sources: [...cssSourceNames]};
}

export function getCssStyleSettingValue(def: StyleSettingDef): string | boolean {
    return resolveStyleSettingValue(def, cssValues);
}

export function setCssStyleSettingValue(def: StyleSettingDef, value: string | boolean): void {
    const key = settingSlotKey(def);
    if (def.type === "class-toggle") {
        cssValues[key] = value === true;
    } else {
        cssValues[key] = String(value ?? "");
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
