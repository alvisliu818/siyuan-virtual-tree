// 外观变量(style-settings 的最小可用版)
// 不做主题 CSS 里的 @settings 解析,只提供一组常用思源 CSS 变量的可视化覆盖:
// 改动实时写到 documentElement 的内联样式,并持久化到 style-settings.json。
import type {Plugin} from "siyuan";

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
let applied = new Set<string>();
let saver: ((data: any) => Promise<void>) | null = null;
let saveTimer: number | undefined;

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
}

export function getStyleValue(key: string): string {
    return values[key] || "";
}

export function setStyleValue(key: string, value: string): void {
    const def = STYLE_VARS.find(v => v.key === key);
    if (!def) return;
    if (value.trim()) values[key] = value.trim();
    else delete values[key];
    applyOne(key, values[key] || "");
    scheduleSave();
}

export function resetStyleSettings(): void {
    values = {};
    for (const key of [...applied]) applyOne(key, "");
    scheduleSave();
}

function scheduleSave(): void {
    if (!saver) return;
    if (saveTimer !== undefined) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
        saveTimer = undefined;
        void saver?.({version: 1, values});
    }, 400);
}

export async function initStyleSettings(plugin: Plugin): Promise<void> {
    saver = (data: any) => plugin.saveData(STORAGE_KEY, data);
    values = {};
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (src?.values && typeof src.values === "object") {
            for (const def of STYLE_VARS) {
                const v = src.values[def.key];
                if (typeof v === "string" && v.trim()) values[def.key] = v.trim();
            }
        }
    } catch {
        values = {};
    }
    applyStyleSettings();
}
