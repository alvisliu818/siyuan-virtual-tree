// Style Settings 的 @settings 解析与运行时应用。
// 从已启用的 CSS 片段（插件 CSS 片段管理器 + 思源内核 CSS 片段 + /data/snippets）里
// 扫描 /* @settings ... */ 注释块，解析成可渲染的表单模型并持久化用户选择的值。
// 兼容 Obsidian Style Settings：支持 variable-color 的 8 种输出格式与 alt-format/opacity、
// variable-themed-color 明暗双色、color-gradient 渐变变量、heading 折叠、info-text Markdown、
// 本地化 title.* / description.* 后缀，以及 class-toggle 的 addCommand 命令注册。
import {parse as parseYaml} from "yaml";
import {readDir, readTextFile, postJSON} from "../api/file";
import {getCssSnippets} from "../extensions/css-snippets";
import {joinPath} from "./path";

export type StyleColorFormat =
    | "hex" | "hsl" | "hsl-values" | "hsl-split" | "hsl-split-decimal"
    | "rgb" | "rgb-values" | "rgb-split";

export type StyleGradientFormat = "hex" | "hsl" | "rgb";

export type StyleSettingType =
    | "heading" | "info-text" | "class-toggle" | "class-select"
    | "variable-text" | "variable-number" | "variable-number-slider"
    | "variable-select" | "variable-color" | "variable-themed-color" | "color-gradient";

export interface StyleSettingOption {
    value: string;
    label: string;
}

export interface StyleSettingAltFormat {
    id: string;
    format: StyleColorFormat;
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
    /** variable-number / slider 的后缀（如 px）；variable-color / themed-color 的输出格式。 */
    format?: string;
    addCommand?: boolean;
    /** variable-text / variable-select 输出 CSS 变量时是否加单引号。 */
    quotes?: boolean;
    /** variable-color / variable-themed-color 是否允许透明度并输出 alpha。 */
    opacity?: boolean;
    altFormat: StyleSettingAltFormat[];
    /** variable-themed-color 的浅色 / 深色默认值。 */
    defaultLight?: string;
    defaultDark?: string;
    /** color-gradient 的起止颜色变量、步长与补零宽度。 */
    gradientFrom?: string;
    gradientTo?: string;
    gradientStep?: number;
    gradientPad?: number;
    sourceName: string;
}

export interface StyleSettingSection {
    id: string;
    name: string;
    settings: StyleSettingDef[];
    sourceName: string;
    collapsed?: boolean;
}

export interface StyleSettingSource {
    id: string;
    name: string;
    css: string;
}

export interface StyleSettingsScanResult {
    sections: StyleSettingSection[];
    errors: string[];
    warnings: string[];
    sources: string[];
}

const SETTING_TYPES = new Set<StyleSettingType>([
    "heading", "info-text", "class-toggle", "class-select",
    "variable-text", "variable-number", "variable-number-slider",
    "variable-select", "variable-color", "variable-themed-color", "color-gradient",
]);

const COLOR_FORMATS = new Set<StyleColorFormat>([
    "hex", "hsl", "hsl-values", "hsl-split", "hsl-split-decimal",
    "rgb", "rgb-values", "rgb-split",
]);

const GRADIENT_FORMATS = new Set<StyleGradientFormat>(["hex", "hsl", "rgb"]);

function normalizeColorFormat(raw: unknown): StyleColorFormat {
    const s = String(raw ?? "").trim() as StyleColorFormat;
    return COLOR_FORMATS.has(s) ? s : "hex";
}

function normalizeGradientFormat(raw: unknown): StyleGradientFormat {
    const s = String(raw ?? "").trim() as StyleGradientFormat;
    return GRADIENT_FORMATS.has(s) ? s : "hex";
}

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

function normalizeAltFormats(raw: any): StyleSettingAltFormat[] {
    if (!Array.isArray(raw)) return [];
    const out: StyleSettingAltFormat[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const id = String(item.id ?? "").trim();
        if (!id) continue;
        out.push({id, format: normalizeColorFormat(item.format)});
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

function finiteNumber(raw: any): number | undefined {
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim() !== "") {
        const n = Number(raw);
        if (Number.isFinite(n)) return n;
    }
    return undefined;
}

/** 当前思源界面语言对应的 Style Settings 本地化后缀。 */
function languageSuffixes(): string[] {
    const raw = String((window as any)?.siyuan?.config?.lang || "").trim();
    if (!raw) return [];
    const out = new Set<string>();
    out.add(raw);
    out.add(raw.replace(/_/g, "-"));
    const lower = raw.toLowerCase();
    if (lower.startsWith("zh")) {
        if (/cht|tw|hk|hant/.test(lower)) {
            out.add("zh-TW");
            out.add("zh_Hant");
        }
        out.add("zh");
        out.add("zh-CN");
        out.add("zh_CN");
    } else if (lower.startsWith("en")) {
        out.add("en");
    } else {
        out.add(raw.split(/[-_]/)[0]);
    }
    return [...out].filter(Boolean);
}

function localizedText(item: any, field: "title" | "description", fallback: string): string {
    for (const suffix of languageSuffixes()) {
        const value = item?.[`${field}.${suffix}`];
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return fallback;
}

/** 从单段 CSS 中提取 /* @settings ... * / 注释块的 YAML 文本。 */
export function extractStyleSettingsBlocks(css: string): string[] {
    const out: string[] = [];
    const re = /\/\*!?\s*@settings\b([\s\S]*?)\*\//g;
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
): {sections: StyleSettingSection[]; errors: string[]; warnings: string[]} {
    const sections: StyleSettingSection[] = [];
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const block of extractStyleSettingsBlocks(css)) {
        let parsed: any;
        try {
            parsed = parseYaml(block);
        } catch (e) {
            errors.push(`${sourceName}: @settings YAML 解析失败：${(e as Error)?.message || e}`);
            continue;
        }
        if (!parsed || typeof parsed !== "object") continue;
        const sectionName = localizedText(
            parsed,
            "title",
            String(parsed.title || parsed.name || parsed.id || sourceName).trim() || sourceName,
        );
        const sectionId = String(parsed.id || parsed.name || sectionName).trim() || sectionName;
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

            const titleFallback = String(item.title ?? item.name ?? id).trim() || id;
            const descFallback = String(item.description ?? "").trim();
            const title = localizedText(item, "title", titleFallback);
            const description = localizedText(item, "description", descFallback);
            const levelNum = finiteNumber(item.level);
            const def: StyleSettingDef = {
                id,
                title,
                description,
                type,
                sectionId,
                sectionName,
                defaultValue: "",
                options: normalizeOptions(item.options),
                min: finiteNumber(item.min),
                max: finiteNumber(item.max),
                step: finiteNumber(item.step),
                level: levelNum !== undefined ? Math.min(6, Math.max(1, Math.round(levelNum))) : undefined,
                collapsed: item.collapsed === true,
                markdown: item.markdown === true,
                allowEmpty: item.allowEmpty === true,
                format: typeof item.format === "string" ? item.format.trim() : undefined,
                addCommand: item.addCommand === true,
                quotes: item.quotes === true,
                opacity: item.opacity === true,
                altFormat: normalizeAltFormats(item["alt-format"]),
                defaultLight: item["default-light"] !== undefined ? stringDefault(item["default-light"]) : undefined,
                defaultDark: item["default-dark"] !== undefined ? stringDefault(item["default-dark"]) : undefined,
                gradientFrom: item.from !== undefined ? String(item.from).trim() : undefined,
                gradientTo: item.to !== undefined ? String(item.to).trim() : undefined,
                gradientStep: type === "color-gradient" && finiteNumber(item.step) !== undefined ? finiteNumber(item.step) : undefined,
                gradientPad: finiteNumber(item.pad) !== undefined ? Math.max(0, Math.min(6, Math.round(finiteNumber(item.pad)!))) : undefined,
                sourceName,
            };

            // 逐类型校验与归一化，尽量与上游 SettingsValidation 保持一致。
            switch (type) {
                case "heading": {
                    const rawLevel = finiteNumber(item.level);
                    if (rawLevel === undefined || !Number.isInteger(rawLevel) || rawLevel < 1 || rawLevel > 6) {
                        warnings.push(`${sourceName}: heading ${id} 的 level 需为 1–6，已归一化`);
                    }
                    def.level = rawLevel === undefined ? 1 : Math.min(6, Math.max(1, Math.round(rawLevel)));
                    break;
                }
                case "info-text":
                    def.defaultValue = "";
                    break;
                case "class-toggle": {
                    if (item.default !== undefined && typeof item.default !== "boolean") {
                        warnings.push(`${sourceName}: class-toggle ${id} 的 default 需为布尔值，已回退 false`);
                    }
                    def.defaultValue = item.default === true;
                    break;
                }
                case "class-select": {
                    if (item.allowEmpty === undefined) {
                        warnings.push(`${sourceName}: class-select ${id} 缺少 allowEmpty，已按 false 处理`);
                    }
                    def.defaultValue = stringDefault(item.default);
                    const allowed = def.options.map(o => o.value);
                    if (item.default !== undefined && !allowed.includes(String(item.default))) {
                        warnings.push(`${sourceName}: class-select ${id} 的 default 不在 options 中`);
                    }
                    break;
                }
                case "variable-text": {
                    if (item.default === undefined) {
                        warnings.push(`${sourceName}: variable-text ${id} 缺少 default，已按空字符串处理`);
                    }
                    def.defaultValue = stringDefault(item.default);
                    break;
                }
                case "variable-number": {
                    const n = finiteNumber(item.default);
                    if (n === undefined) warnings.push(`${sourceName}: variable-number ${id} 的 default 不是数字，已按 0 处理`);
                    def.defaultValue = String(n ?? 0);
                    break;
                }
                case "variable-number-slider": {
                    let min = finiteNumber(item.min) ?? 0;
                    let max = finiteNumber(item.max) ?? 100;
                    let step = finiteNumber(item.step) ?? 1;
                    let dv = finiteNumber(item.default);
                    if (dv === undefined || item.min === undefined || item.max === undefined || item.step === undefined) {
                        warnings.push(`${sourceName}: slider ${id} 字段缺失，已套用默认值`);
                    }
                    if (min > max) {
                        warnings.push(`${sourceName}: slider ${id} 的 min > max，已交换`);
                        [min, max] = [max, min];
                    }
                    if (step <= 0) {
                        warnings.push(`${sourceName}: slider ${id} 的 step 需大于 0，已回退 1`);
                        step = 1;
                    }
                    dv = dv === undefined ? min : Math.min(max, Math.max(min, dv));
                    def.min = min;
                    def.max = max;
                    def.step = step;
                    def.defaultValue = String(dv);
                    break;
                }
                case "variable-select": {
                    if (item.default === undefined) {
                        warnings.push(`${sourceName}: variable-select ${id} 缺少 default，已按空字符串处理`);
                    }
                    def.defaultValue = stringDefault(item.default);
                    const allowed = def.options.map(o => o.value);
                    if (item.default !== undefined && !allowed.includes(String(item.default))) {
                        warnings.push(`${sourceName}: variable-select ${id} 的 default 不在 options 中`);
                    }
                    break;
                }
                case "variable-color": {
                    const fmt = String(item.format || "").trim();
                    if (!fmt) {
                        warnings.push(`${sourceName}: variable-color ${id} 缺少 format，已按 hex 处理`);
                    } else if (!COLOR_FORMATS.has(fmt as StyleColorFormat)) {
                        warnings.push(`${sourceName}: variable-color ${id} 不支持格式 ${fmt}，已回退 hex`);
                    }
                    def.format = normalizeColorFormat(fmt);
                    def.defaultValue = stringDefault(item.default);
                    if (item.default !== undefined && !isValidStyleColor(def.defaultValue as string)) {
                        warnings.push(`${sourceName}: variable-color ${id} 的 default 不是合法颜色`);
                    }
                    break;
                }
                case "variable-themed-color": {
                    const fmt = String(item.format || "").trim();
                    if (!fmt) warnings.push(`${sourceName}: variable-themed-color ${id} 缺少 format，已按 hex 处理`);
                    else if (!COLOR_FORMATS.has(fmt as StyleColorFormat)) warnings.push(`${sourceName}: variable-themed-color ${id} 不支持格式 ${fmt}，已回退 hex`);
                    def.format = normalizeColorFormat(fmt);
                    if (def.defaultLight === undefined || def.defaultLight === "") {
                        warnings.push(`${sourceName}: variable-themed-color ${id} 缺少 default-light，已回退 #000000`);
                        def.defaultLight = "#000000";
                    }
                    if (def.defaultDark === undefined || def.defaultDark === "") {
                        warnings.push(`${sourceName}: variable-themed-color ${id} 缺少 default-dark，已回退 #000000`);
                        def.defaultDark = "#000000";
                    }
                    if (def.defaultLight && !isValidStyleColor(def.defaultLight)) warnings.push(`${sourceName}: variable-themed-color ${id} 的 default-light 不是合法颜色`);
                    if (def.defaultDark && !isValidStyleColor(def.defaultDark)) warnings.push(`${sourceName}: variable-themed-color ${id} 的 default-dark 不是合法颜色`);
                    def.defaultValue = def.defaultLight;
                    break;
                }
                case "color-gradient": {
                    const fmt = String(item.format || "").trim();
                    if (item.from === undefined || item.to === undefined || item.step === undefined || !fmt) {
                        warnings.push(`${sourceName}: color-gradient ${id} 字段缺失，已套用默认值`);
                    }
                    if (fmt && !GRADIENT_FORMATS.has(fmt as StyleGradientFormat)) {
                        warnings.push(`${sourceName}: color-gradient ${id} 不支持格式 ${fmt}，已回退 hex`);
                    }
                    def.format = normalizeGradientFormat(fmt);
                    def.gradientFrom = def.gradientFrom || "";
                    def.gradientTo = def.gradientTo || "";
                    const step = def.gradientStep;
                    if (step === undefined || step <= 0) {
                        if (step !== undefined) warnings.push(`${sourceName}: color-gradient ${id} 的 step 需大于 0，已回退 1`);
                        def.gradientStep = 1;
                    } else {
                        def.gradientStep = Math.round(step) || 1;
                    }
                    break;
                }
            }
            settings.push(def);
        }

        if (settings.length) {
            // 不同来源里重复的 section id 追加后缀，避免设置值互相覆盖
            let uniqueId = sectionId;
            let n = 2;
            while (sections.some((s) => s.id === uniqueId)) {
                uniqueId = `${sectionId}-${n++}`;
            }
            sections.push({
                id: uniqueId,
                name: sectionName,
                settings,
                sourceName,
                collapsed: parsed.collapsed === true,
            });
        }
    }
    return {sections, errors, warnings};
}

export function settingSlotKey(def: Pick<StyleSettingDef, "sectionId" | "id">): string {
    return `${def.sectionId}::${def.id}`;
}

/** 读取某条设置当前生效值；themed color 传 modifier 可读取 light/dark 单独通道。 */
export function resolveStyleSettingValue(
    def: StyleSettingDef,
    saved?: Record<string, string | boolean>,
    modifier?: "light" | "dark",
): string | boolean {
    if (def.type === "class-toggle") {
        const key = settingSlotKey(def);
        const stored = saved && Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] : undefined;
        if (typeof stored === "boolean") return stored;
        if (stored === "true") return true;
        if (stored === "false") return false;
        return def.defaultValue === true;
    }
    if (def.type === "variable-themed-color") {
        const mode = modifier === "light" ? "light" : modifier === "dark" ? "dark" : "light";
        const key = `${settingSlotKey(def)}::${mode}`;
        const stored = saved && Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] : undefined;
        if (stored !== undefined && stored !== null) return String(stored);
        return String(mode === "light" ? (def.defaultLight ?? def.defaultValue ?? "") : (def.defaultDark ?? ""));
    }
    const key = settingSlotKey(def);
    const stored = saved && Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] : undefined;
    if (stored !== undefined && stored !== null) return String(stored);
    return String(def.defaultValue ?? "");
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
    const warnings: string[] = [];
    for (const source of sources) {
        const res = parseStyleSettingsCss(source.css, source.name, source.id);
        sections.push(...res.sections);
        errors.push(...res.errors);
        warnings.push(...(res.warnings || []));
    }
    return {sections, errors, warnings, sources: sources.map((s) => s.name)};
}

function cssValueOk(value: string): boolean {
    return !/[\r\n;{}<>]/.test(value);
}

export function isValidStyleColor(color: string): boolean {
    return cssColorLooksValid(String(color || ""));
}

export function cssColorLooksValid(value: string): boolean {
    const v = String(value || "").trim();
    if (!v) return false;
    return /^#[0-9a-f]{3,8}$/i.test(v)
        || /^rgba?\([\d\s.,%]+\)$/i.test(v)
        || /^hsla?\([\d\s.,%deg/]+\)$/i.test(v)
        || /^[a-z]{3,20}$/i.test(v);
}

// ===== 颜色解析与格式化（等价于上游 chroma-js 的最小实现） =====

export interface StyleRgba {
    r: number; // 0..255
    g: number;
    b: number;
    a: number; // 0..1
}

function clampNum(n: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, Number.isFinite(n) ? n : min));
}

function roundTo(n: number, digits = 3): number {
    const f = Math.pow(10, digits);
    return Math.round(n * f) / f;
}

function hueToRgb(p: number, q: number, t: number): number {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
}

export function rgbaToHsl(c: StyleRgba): {h: number; s: number; l: number; a: number} {
    const r = c.r / 255;
    const g = c.g / 255;
    const b = c.b / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0;
    let s = 0;
    if (max !== min) {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
            case r: h = (g - b) / d + (g < b ? 6 : 0); break;
            case g: h = (b - r) / d + 2; break;
            default: h = (r - g) / d + 4; break;
        }
        h *= 60;
    }
    return {h: ((h % 360) + 360) % 360, s, l, a: c.a};
}

function hslToRgba(h: number, s: number, l: number, a: number): StyleRgba {
    const hh = (((h % 360) + 360) % 360) / 360;
    if (s === 0) {
        const v = Math.round(l * 255);
        return {r: v, g: v, b: v, a};
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return {
        r: Math.round(hueToRgb(p, q, hh + 1 / 3) * 255),
        g: Math.round(hueToRgb(p, q, hh) * 255),
        b: Math.round(hueToRgb(p, q, hh - 1 / 3) * 255),
        a,
    };
}

function parseAlpha(raw: string | undefined): number {
    if (raw === undefined) return 1;
    const t = raw.trim();
    if (t.endsWith("%")) return clampNum(Number(t.slice(0, -1)) / 100, 0, 1);
    return clampNum(Number(t), 0, 1);
}

/** 解析 #rgb/#rgba/#rrggbb/#rrggbbaa、rgb()/rgba()、hsl()/hsla() 与常见颜色名。 */
export function parseStyleColor(color: string): StyleRgba | null {
    const raw = String(color || "").trim();
    if (!raw) return null;
    if (/^#[0-9a-fA-F]{3,8}$/.test(raw)) {
        let hex = raw.slice(1);
        if (hex.length === 3 || hex.length === 4) {
            hex = hex.split("").map(ch => ch + ch).join("");
        }
        if (hex.length === 6) hex += "ff";
        if (hex.length !== 8) return null;
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        const a = parseInt(hex.slice(6, 8), 16) / 255;
        if ([r, g, b, a].some(n => Number.isNaN(n))) return null;
        return {r, g, b, a: roundTo(a, 4)};
    }
    const fn = /^(rgba?|hsla?)\(([^)]+)\)$/i.exec(raw);
    if (fn) {
        const kind = fn[1].toLowerCase();
        const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
        if (parts.length < 3) return null;
        if (kind.startsWith("rgb")) {
            const chan = (s: string) => s.endsWith("%") ? clampNum(Number(s.slice(0, -1)) * 2.55, 0, 255) : clampNum(Number(s), 0, 255);
            const r = chan(parts[0]);
            const g = chan(parts[1]);
            const b = chan(parts[2]);
            if ([r, g, b].some(n => Number.isNaN(n))) return null;
            return {r: Math.round(r), g: Math.round(g), b: Math.round(b), a: parseAlpha(parts[3])};
        }
        const hue = Number(String(parts[0]).replace(/deg$/i, ""));
        const sPct = clampNum(Number(String(parts[1]).replace(/%$/, "")) / 100, 0, 1);
        const lPct = clampNum(Number(String(parts[2]).replace(/%$/, "")) / 100, 0, 1);
        if ([hue, sPct, lPct].some(n => Number.isNaN(n))) return null;
        return hslToRgba(hue, sPct, lPct, parseAlpha(parts[3]));
    }
    const named: Record<string, string> = {
        black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff",
        yellow: "#ffff00", cyan: "#00ffff", magenta: "#ff00ff", gray: "#808080", grey: "#808080",
        orange: "#ffa500", purple: "#800080", pink: "#ffc0cb", transparent: "#00000000",
    };
    if (named[raw.toLowerCase()]) return parseStyleColor(named[raw.toLowerCase()]);
    return null;
}

function toHexPart(n: number): string {
    return Math.round(clampNum(n, 0, 255)).toString(16).padStart(2, "0");
}

function rgbaToHex(c: StyleRgba, withAlpha: boolean): string {
    const base = `#${toHexPart(c.r)}${toHexPart(c.g)}${toHexPart(c.b)}`;
    return withAlpha ? `${base}${toHexPart(Math.round(clampNum(c.a, 0, 1) * 255))}` : base;
}

export interface StyleVarKV {
    key: string;
    value: string;
}

/**
 * 按 Style Settings 的 8 种颜色格式输出 CSS 变量（含 alt-format 与 opacity）。
 * 对应上游 SettingsManager.generateColorVariables。
 */
export function generateColorVariables(
    key: string,
    format: StyleColorFormat,
    colorStr: string,
    opacity?: boolean,
    altFormats: StyleSettingAltFormat[] = [],
): StyleVarKV[] {
    const parsed = parseStyleColor(colorStr);
    if (!parsed) return [];
    const alts: StyleVarKV[] = [];
    for (const alt of altFormats) {
        alts.push(...generateColorVariables(alt.id, alt.format, colorStr, opacity));
    }
    const alpha = roundTo(clampNum(parsed.a, 0, 1), 3);
    const hsl = rgbaToHsl(parsed);
    switch (format) {
        case "hex": {
            const rawTrim = String(colorStr || "").trim();
            const wantAlpha = !!opacity || parsed.a < 1;
            let value: string;
            if (/^#[0-9a-f]{6}$/i.test(rawTrim) && !wantAlpha) value = rawTrim;
            else if (/^#[0-9a-f]{8}$/i.test(rawTrim) && wantAlpha) value = rawTrim;
            else if (/^#[0-9a-f]{3}$/i.test(rawTrim) && !wantAlpha) value = rawTrim;
            else value = rgbaToHex(parsed, wantAlpha);
            return [{key, value}, ...alts];
        }
        case "hsl": {
            const h = Math.round(hsl.h);
            const s = Math.round(hsl.s * 100);
            const l = Math.round(hsl.l * 100);
            const value = (opacity || parsed.a < 1)
                ? `hsla(${h}, ${s}%, ${l}%, ${alpha})`
                : `hsl(${h}, ${s}%, ${l}%)`;
            return [{key, value}, ...alts];
        }
        case "hsl-values": {
            const h = Math.round(hsl.h);
            const s = Math.round(hsl.s * 100);
            const l = Math.round(hsl.l * 100);
            const value = `${h}, ${s}%, ${l}%${opacity ? `, ${alpha}` : ""}`;
            return [{key, value}, ...alts];
        }
        case "hsl-split": {
            const out: StyleVarKV[] = [
                {key: `${key}-h`, value: String(Math.round(hsl.h))},
                {key: `${key}-s`, value: `${Math.round(hsl.s * 100)}%`},
                {key: `${key}-l`, value: `${Math.round(hsl.l * 100)}%`},
                ...alts,
            ];
            if (opacity) out.push({key: `${key}-a`, value: String(alpha)});
            return out;
        }
        case "hsl-split-decimal": {
            const out: StyleVarKV[] = [
                {key: `${key}-h`, value: String(Math.round(hsl.h))},
                {key: `${key}-s`, value: String(roundTo(hsl.s, 3))},
                {key: `${key}-l`, value: String(roundTo(hsl.l, 3))},
                ...alts,
            ];
            if (opacity) out.push({key: `${key}-a`, value: String(alpha)});
            return out;
        }
        case "rgb": {
            const value = (opacity || parsed.a < 1)
                ? `rgba(${Math.round(parsed.r)}, ${Math.round(parsed.g)}, ${Math.round(parsed.b)}, ${alpha})`
                : `rgb(${Math.round(parsed.r)}, ${Math.round(parsed.g)}, ${Math.round(parsed.b)})`;
            return [{key, value}, ...alts];
        }
        case "rgb-values": {
            const value = `${Math.round(parsed.r)}, ${Math.round(parsed.g)}, ${Math.round(parsed.b)}${opacity ? `, ${alpha}` : ""}`;
            return [{key, value}, ...alts];
        }
        case "rgb-split": {
            const out: StyleVarKV[] = [
                {key: `${key}-r`, value: String(Math.round(parsed.r))},
                {key: `${key}-g`, value: String(Math.round(parsed.g))},
                {key: `${key}-b`, value: String(Math.round(parsed.b))},
                ...alts,
            ];
            if (opacity) out.push({key: `${key}-a`, value: String(alpha)});
            return out;
        }
        default:
            return alts;
    }
}

function interpolateRgba(from: StyleRgba, to: StyleRgba, t: number): StyleRgba {
    return {
        r: from.r + (to.r - from.r) * t,
        g: from.g + (to.g - from.g) * t,
        b: from.b + (to.b - from.b) * t,
        a: from.a + (to.a - from.a) * t,
    };
}

function rgbaToCss(c: StyleRgba): string {
    return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${roundTo(clampNum(c.a, 0, 1), 4)})`;
}

function pushGradientColors(
    out: StyleVarKV[],
    id: string,
    from: string,
    to: string,
    format: StyleGradientFormat,
    step: number,
    pad: number,
): void {
    const fromRgba = parseStyleColor(from);
    const toRgba = parseStyleColor(to);
    if (!fromRgba || !toRgba) return;
    const safeStep = Math.max(1, Math.round(step || 1));
    for (let i = 0; i <= 100; i++) {
        if (i % safeStep !== 0) continue;
        const c = interpolateRgba(fromRgba, toRgba, i / 100);
        const key = `${id}-${String(i).padStart(Math.max(0, pad || 0), "0")}`;
        out.push(...generateColorVariables(key, format, rgbaToCss(c), c.a < 1));
    }
}

/**
 * 生成 @settings 运行时的 CSS 文本：普通变量、明暗变量与渐变变量。
 * 纯函数，便于测试；不依赖 DOM。
 */
export function buildStyleSettingCss(
    sections: StyleSettingSection[],
    saved: Record<string, string | boolean>,
    getCssVar?: (name: string) => string,
): {css: string; vars: StyleVarKV[]; themedLight: StyleVarKV[]; themedDark: StyleVarKV[]; varNames: string[]} {
    const vars: StyleVarKV[] = [];
    const themedLight: StyleVarKV[] = [];
    const themedDark: StyleVarKV[] = [];
    const gradientsBySection: Record<string, StyleSettingDef[]> = {};
    const plainCandidates: Record<string, string> = {};
    const lightCandidates: Record<string, string> = {};
    const darkCandidates: Record<string, string> = {};

    const addCandidates = (target: Record<string, string>, def: StyleSettingDef, color: string): void => {
        for (const kv of generateColorVariables(def.id, "rgb", color, def.opacity)) target[kv.key] = kv.value;
    };

    for (const section of sections) {
        const gradientDefs: StyleSettingDef[] = [];
        for (const def of section.settings) {
            switch (def.type) {
                case "variable-number":
                case "variable-number-slider": {
                    const raw = resolveStyleSettingValue(def, saved);
                    const suffix = typeof def.format === "string" ? def.format : "";
                    vars.push({key: def.id, value: `${String(raw)}${suffix}`});
                    break;
                }
                case "variable-text":
                case "variable-select": {
                    let text = String(resolveStyleSettingValue(def, saved) ?? "");
                    if (def.quotes) {
                        if (text === `""` || text === "") text = "";
                        else text = `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
                    }
                    vars.push({key: def.id, value: text});
                    break;
                }
                case "variable-color": {
                    const rawColor = String(resolveStyleSettingValue(def, saved) ?? "");
                    const color = isValidStyleColor(rawColor) ? rawColor.trim() : "";
                    if (color) {
                        const format = normalizeColorFormat(def.format);
                        vars.push(...generateColorVariables(def.id, format, color, def.opacity, def.altFormat));
                        addCandidates(plainCandidates, def, color);
                    }
                    break;
                }
                case "variable-themed-color": {
                    const format = normalizeColorFormat(def.format);
                    const rawLight = String(resolveStyleSettingValue(def, saved, "light") ?? "");
                    const rawDark = String(resolveStyleSettingValue(def, saved, "dark") ?? "");
                    if (isValidStyleColor(rawLight)) {
                        themedLight.push(...generateColorVariables(def.id, format, rawLight.trim(), def.opacity, def.altFormat));
                        addCandidates(lightCandidates, def, rawLight.trim());
                    }
                    if (isValidStyleColor(rawDark)) {
                        themedDark.push(...generateColorVariables(def.id, format, rawDark.trim(), def.opacity, def.altFormat));
                        addCandidates(darkCandidates, def, rawDark.trim());
                    }
                    break;
                }
                case "color-gradient":
                    gradientDefs.push(def);
                    break;
            }
        }
        if (gradientDefs.length) gradientsBySection[section.id] = gradientDefs;
    }

    for (const defs of Object.values(gradientsBySection)) {
        for (const def of defs) {
            const from = def.gradientFrom || "";
            const to = def.gradientTo || "";
            if (!from || !to) continue;
            const format = normalizeGradientFormat(def.format);
            const step = Math.max(1, Math.round(def.gradientStep || 1));
            const pad = def.gradientPad ?? 0;
            const fallbackTo = getCssVar ? getCssVar(to) : "";
            const fromPlain = plainCandidates[from];
            if (fromPlain) {
                const toPlain = plainCandidates[to] || fallbackTo;
                if (toPlain) pushGradientColors(vars, def.id, fromPlain, toPlain, format, step, pad);
            }
            const fromLight = lightCandidates[from];
            if (fromLight) {
                const toLight = lightCandidates[to] || plainCandidates[to] || fallbackTo;
                if (toLight) pushGradientColors(themedLight, def.id, fromLight, toLight, format, step, pad);
            }
            const fromDark = darkCandidates[from];
            if (fromDark) {
                const toDark = darkCandidates[to] || plainCandidates[to] || fallbackTo;
                if (toDark) pushGradientColors(themedDark, def.id, fromDark, toDark, format, step, pad);
            }
        }
    }

    const validVars = (list: StyleVarKV[]): StyleVarKV[] => {
        const seen = new Set<string>();
        return list.filter(item => {
            if (!item || !item.key || !cssValueOk(String(item.value))) return false;
            if (seen.has(item.key)) return false;
            seen.add(item.key);
            return true;
        });
    };
    const plain = validVars(vars);
    const light = validVars(themedLight);
    const dark = validVars(themedDark);

    const decls = (list: StyleVarKV[]) => list.map(v => `--${v.key.replace(/^--/, "")}: ${v.value};`).join(" ");
    const rules: string[] = [];
    if (plain.length) rules.push(`body.css-settings-manager { ${decls(plain)} }`);
    if (light.length) {
        rules.push(`body.theme-light.css-settings-manager, body[data-theme-mode="light"].css-settings-manager, html[data-theme-mode="light"] body.css-settings-manager { ${decls(light)} }`);
    }
    if (dark.length) {
        rules.push(`body.theme-dark.css-settings-manager, body[data-theme-mode="dark"].css-settings-manager, html[data-theme-mode="dark"] body.css-settings-manager { ${decls(dark)} }`);
    }
    const varNames = [...new Set([...plain, ...light, ...dark].map(v => `--${v.key.replace(/^--/, "")}`))];
    return {css: rules.join("\n"), vars: plain, themedLight: light, themedDark: dark, varNames};
}

function readComputedCssVar(name: string): string {
    if (typeof window === "undefined" || typeof document === "undefined") return "";
    const varName = name.startsWith("--") ? name : `--${name}`;
    try {
        const bodyVal = getComputedStyle(document.body).getPropertyValue(varName).trim();
        if (bodyVal) return bodyVal;
        return getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    } catch {
        return "";
    }
}

/**
 * 把 @settings 的值应用到页面：class-toggle/class-select 操作 body class，
 * variable-* / themed-color / color-gradient 通过动态 <style> 注入 CSS 变量
 * （明暗双色使用 html[data-theme-mode] 与 theme-light/theme-dark 双选择器）。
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
    const previousClasses = prevState?.classes || new Set<string>();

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
                if (selected && selected !== "none" && allowed.includes(selected)) {
                    body.classList.add(selected);
                    nextClasses.add(selected);
                }
            }
        }
    }
    for (const cls of previousClasses) {
        if (!nextClasses.has(cls)) body.classList.remove(cls);
    }

    const built = buildStyleSettingCss(sections, saved, readComputedCssVar);
    let styleEl = document.getElementById("syfe-style-settings-css") as HTMLStyleElement | null;
    if (built.css) {
        if (!styleEl) {
            styleEl = document.createElement("style");
            styleEl.id = "syfe-style-settings-css";
            document.head.appendChild(styleEl);
        }
        styleEl.textContent = built.css;
        body.classList.add("css-settings-manager");
    } else {
        if (styleEl) styleEl.textContent = "";
        body.classList.remove("css-settings-manager");
    }
    return {classes: nextClasses, vars: new Set(built.varNames)};
}