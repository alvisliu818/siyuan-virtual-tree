// Style Settings 的 @settings 解析与运行时应用。
// 从已启用的 CSS 片段（插件 CSS 片段管理器 + 思源内核 CSS 片段 + /data/snippets）里
// 扫描 /* @settings ... */ 注释块，解析成可渲染的表单模型并持久化用户选择的值。
import {parse as parseYaml} from "yaml";
import {readDir, readTextFile, postJSON} from "../api/file";
import {getCssSnippets} from "../extensions/css-snippets";
import {joinPath} from "./path";

export type StyleSettingType =
    | "heading" | "info-text" | "class-toggle" | "class-select"
    | "variable-text" | "variable-number" | "variable-number-slider"
    | "variable-select" | "variable-color";

export interface StyleSettingOption {
    value: string;
    label: string;
}

export interface StyleSettingDef {
    id: string;
    title: string;
    description: string;
    type: StyleSettingType;
    sectionId: string;
    sectionName: string;
    defaultValue: string | boolean;
    options: StyleSettingOption[];
    min?: number;
    max?: number;
    step?: number;
    level?: number;
    collapsed?: boolean;
    markdown?: boolean;
    allowEmpty?: boolean;
    format?: string;
    addCommand?: boolean;
    sourceName: string;
}

export interface StyleSettingSection {
    id: string;
    name: string;
    settings: StyleSettingDef[];
    sourceName: string;
}

export interface StyleSettingSource {
    id: string;
    name: string;
    css: string;
}

export interface StyleSettingsScanResult {
    sections: StyleSettingSection[];
    errors: string[];
    sources: string[];
}

const SETTING_TYPES = new Set<StyleSettingType>([
    "heading", "info-text", "class-toggle", "class-select",
    "variable-text", "variable-number", "variable-number-slider",
    "variable-select", "variable-color",
]);

function normalizeOptions(raw: any): StyleSettingOption[] {
    if (!Array.isArray(raw)) return [];
    const out: StyleSettingOption[] = [];
    for (const item of raw) {
        if (typeof item === "string") {
            if (item.trim()) out.push({value: item.trim(), label: item.trim()});
            continue;
        }
        if (!item || typeof item !== "object") continue;
        const value = String(item.value ?? item.label ?? item.name ?? "").trim();
        if (!value) continue;
        const label = String(item.label ?? item.name ?? item.value ?? value).trim() || value;
        out.push({value, label});
    }
    return out;
}

function stringDefault(raw: any): string {
    if (typeof raw === "string") return raw;
    if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
    if (raw === null || raw === undefined) return "";
    try {
        return JSON.stringify(raw);
    } catch {
        return String(raw);
    }
}

/** 从单段 CSS 中提取 /* @settings ... * / 注释块的 YAML 文本。 */
export function extractStyleSettingsBlocks(css: string): string[] {
    const out: string[] = [];
    const re = /\/\*\s*@settings\b([\s\S]*?)\*\//g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(String(css || ""))) !== null) {
        const body = m[1].replace(/^\s*\n/, "").replace(/^\s*\* ?/gm, "");
        if (body.trim()) out.push(body);
    }
    return out;
}

/** 解析 CSS 文本里的全部 @settings 段。 */
export function parseStyleSettingsCss(
    css: string,
    sourceName: string,
    sourceId = sourceName,
): {sections: StyleSettingSection[]; errors: string[]} {
    const sections: StyleSettingSection[] = [];
    const errors: string[] = [];
    for (const block of extractStyleSettingsBlocks(css)) {
        let parsed: any;
        try {
            parsed = parseYaml(block);
        } catch (e) {
            errors.push(`${sourceName}: @settings YAML 解析失败：${(e as Error)?.message || e}`);
            continue;
        }
        if (!parsed || typeof parsed !== "object") continue;
        const sectionName = String(parsed.name || parsed.id || sourceName).trim() || sourceName;
        const sectionId = String(parsed.id || sectionName).trim() || sectionName;
        const rawSettings = Array.isArray(parsed.settings) ? parsed.settings : [];
        const settings: StyleSettingDef[] = [];
        for (const item of rawSettings) {
            if (!item || typeof item !== "object") continue;
            const type = String(item.type || "").trim() as StyleSettingType;
            const id = String(item.id || "").trim();
            if (!SETTING_TYPES.has(type)) {
                errors.push(`${sourceName}: 不支持的 @settings 类型 ${type || "(空)"}${id ? `（${id}）` : ""}`);
                continue;
            }
            if (!id) {
                errors.push(`${sourceName}: @settings 缺少 id`);
                continue;
            }
            const def: StyleSettingDef = {
                id,
                title: String(item.title ?? item.name ?? id).trim() || id,
                description: String(item.description ?? "").trim(),
                type,
                sectionId,
                sectionName,
                defaultValue: type === "class-toggle" ? item.default === true : stringDefault(item.default),
                options: normalizeOptions(item.options),
                min: typeof item.min === "number" ? item.min : undefined,
                max: typeof item.max === "number" ? item.max : undefined,
                step: typeof item.step === "number" ? item.step : undefined,
                level: typeof item.level === "number" ? Math.min(6, Math.max(1, Math.round(item.level))) : undefined,
                collapsed: item.collapsed === true,
                markdown: item.markdown === true,
                allowEmpty: item.allowEmpty === true,
                format: typeof item.format === "string" ? item.format : undefined,
                addCommand: item.addCommand === true,
                sourceName,
            };
            settings.push(def);
        }
        if (settings.length) {
            // 同一来源里重复的 section id 追加后缀避免互相覆盖
            let uniqueId = sectionId;
            let n = 2;
            while (sections.some((s) => `${s.sourceName}:${s.id}` === `${sourceName}:${uniqueId}`)) {
                uniqueId = `${sectionId}-${n++}`;
            }
            sections.push({id: uniqueId, name: sectionName, settings, sourceName});
        }
    }
    return {sections, errors};
}

export function settingSlotKey(def: StyleSettingDef): string {
    return `${def.sectionId}::${def.id}`;
}

/** 从本地声明粗提取所有可用的 CSS 设置源（不联网）。 */
export async function collectStyleSettingSources(extraSources: StyleSettingSource[] = []): Promise<StyleSettingSource[]> {
    const sources: StyleSettingSource[] = [...extraSources];
    const seen = new Set<string>();
    const add = (id: string, name: string, css: string) => {
        const text = String(css || "");
        if (!text.trim() || seen.has(id)) return;
        seen.add(id);
        sources.push({id, name, css: text});
    };
    // 1) 插件内建 CSS 片段管理器
    for (const snippet of getCssSnippets()) {
        if (!snippet.enabled) continue;
        add(`plugin-css:${snippet.id}`, snippet.name || snippet.id, snippet.code);
    }
    // 2) 思源内核 CSS 片段（/api/snippet/getSnippet；接口不存在时静默跳过）
    try {
        const data: any = await postJSON("/api/snippet/getSnippet", {type: "all", enabled: 2});
        const list = Array.isArray(data?.snippets) ? data.snippets : Array.isArray(data) ? data : [];
        for (const sn of list) {
            if (!sn || sn.type === "js" || String(sn.type || "").toLowerCase() === "js") continue;
            if (sn.enabled === false || sn.enabled === 0) continue;
            add(`kernel-snippet:${sn.id || sn.name}`, String(sn.name || sn.id || "思源 CSS 片段"), String(sn.css || ""));
        }
    } catch {
        // 内核版本不支持该接口或没有片段
    }
    // 3) /data/snippets 下的普通 CSS 文件
    try {
        const entries = await readDir("/data/snippets");
        for (const entry of entries) {
            if (entry.isDir || !/\.css$/i.test(entry.name)) continue;
            try {
                const cssPath = entry.path || joinPath("/data/snippets", entry.name);
                const css = await readTextFile(cssPath);
                add(`snippet-file:${cssPath}`, entry.name.replace(/\.css$/i, ""), css);
            } catch {
                // 单个文件失败忽略
            }
        }
    } catch {
        // 目录不存在
    }
    return sources;
}

/** 扫描来源并解析。 */
export function scanStyleSettingSources(sources: StyleSettingSource[]): StyleSettingsScanResult {
    const sections: StyleSettingSection[] = [];
    const errors: string[] = [];
    for (const source of sources) {
        const res = parseStyleSettingsCss(source.css, source.name, source.id);
        sections.push(...res.sections);
        errors.push(...res.errors);
    }
    return {sections, errors, sources: sources.map((s) => s.name)};
}

/**
 * 从持久化的槽位值解析实际生效值；未设置时回退声明里的 default。
 * 持久化键为 `${sectionId}::${settingId}`。
 */
export function resolveStyleSettingValue(
    def: StyleSettingDef,
    saved?: Record<string, string | boolean>,
): string | boolean {
    const key = settingSlotKey(def);
    const stored = saved && Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] : undefined;
    if (def.type === "class-toggle") {
        if (typeof stored === "boolean") return stored;
        if (stored === "true") return true;
        if (stored === "false") return false;
        return def.defaultValue === true;
    }
    if (stored !== undefined && stored !== null) return String(stored);
    return String(def.defaultValue ?? "");
}

function cssValueOk(value: string): boolean {
    return !/[\r\n;{}<>]/.test(value);
}

/**
 * 把 @settings 的值应用到页面：class-toggle/class-select 操作 body class，
 * variable-* 设置 body 上的 CSS 变量。
 */
export function applyStyleSettingValues(
    sections: StyleSettingSection[],
    saved: Record<string, string | boolean>,
    prevState?: {classes: Set<string>; vars: Set<string>},
): {classes: Set<string>; vars: Set<string>} {
    if (typeof document === "undefined") {
        return prevState || {classes: new Set(), vars: new Set()};
    }
    const body = document.body;
    const nextClasses = new Set<string>();
    const nextVars = new Set<string>();
    const previousClasses = prevState?.classes || new Set<string>();
    const previousVars = prevState?.vars || new Set<string>();

    for (const section of sections) {
        for (const def of section.settings) {
            const value = resolveStyleSettingValue(def, saved);
            if (def.type === "class-toggle") {
                if (value === true) {
                    body.classList.add(def.id);
                    nextClasses.add(def.id);
                }
            } else if (def.type === "class-select") {
                const selected = String(value || "");
                const allowed = def.options.map((o) => o.value);
                for (const option of allowed) {
                    if (option && option !== selected) body.classList.remove(option);
                }
                if (selected && allowed.includes(selected)) {
                    body.classList.add(selected);
                    nextClasses.add(selected);
                }
            } else if (def.type.startsWith("variable-")) {
                const raw = String(value ?? "").trim();
                const varName = def.id.startsWith("--") ? def.id : `--${def.id}`;
                if (raw && cssValueOk(raw)) {
                    body.style.setProperty(varName, raw);
                    nextVars.add(varName);
                }
            }
        }
    }
    // 清理上一次由 @settings 添加、这次不再需要的 class / 变量
    for (const cls of previousClasses) {
        if (!nextClasses.has(cls)) body.classList.remove(cls);
    }
    for (const varName of previousVars) {
        if (!nextVars.has(varName)) body.style.removeProperty(varName);
    }
    return {classes: nextClasses, vars: nextVars};
}

export function cssColorLooksValid(value: string): boolean {
    const v = String(value || "").trim();
    if (!v) return false;
    return /^#[0-9a-f]{3,8}$/i.test(v)
        || /^rgba?\([\d\s.,%]+\)$/i.test(v)
        || /^hsla?\([\d\s.,%deg]+\)$/i.test(v)
        || /^[a-z]{3,20}$/i.test(v);
}