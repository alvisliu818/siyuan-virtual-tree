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
export type ToolbarCompletionTrigger = "manual" | "auto";

export interface ToolbarPromptTemplate {
    id: string;
    name: string;
    prompt: string;
    icon?: string;
}

export interface ToolbarFrontmatterPromptSettings {
    mode: "auto" | "custom";
    properties: string;
    language: string;
    prompt: string;
}

export const DEFAULT_TOOLBAR_FRONTMATTER_PROPERTIES = [
    "title: concise, one-line note title",
    "summary: 1-3 sentence note summary",
    "tags: YAML list of relevant keywords",
    "created: YYYY-MM-DD date when appropriate",
    "category: broad content category",
].join("\n");

export const DEFAULT_TOOLBAR_FRONTMATTER_PROMPT = [
    "Generate YAML frontmatter for the current note using the requested properties below.",
    "",
    "Requested properties:",
    "{properties}",
    "",
    "Output language for generated values: {language}",
    "",
    "Rules:",
    "- Return only one complete YAML frontmatter block wrapped in --- delimiters.",
    "- Use the target text as the note content.",
    "- Follow current frontmatter conventions from context when provided.",
    "- Keep values concise, practical, and useful for filtering or browsing.",
    "- Do not add explanations or markdown fences outside the YAML block.",
].join("\n");

export function createDefaultToolbarFrontmatterPromptSettings(): ToolbarFrontmatterPromptSettings {
    return {
        mode: "auto",
        properties: DEFAULT_TOOLBAR_FRONTMATTER_PROPERTIES,
        language: "auto",
        prompt: DEFAULT_TOOLBAR_FRONTMATTER_PROMPT,
    };
}

export function defaultToolbarPromptTemplates(): ToolbarPromptTemplate[] {
    return [
        {
            id: "template-demo-variables",
            name: "📝 总结要点",
            prompt: "分析 {{file:content}} 的内容结构,重点关注:\n{{selection}}\n\n请提供:\n1. 内容概要\n2. 关键要点\n3. 改进建议",
            icon: "lucide-sparkles",
        },
        {
            id: "template-task-variables",
            name: "提炼任务",
            prompt: "当前日期{{date}}，从 {{file:content}} 中提取所有待办事项，重点关注:\n{{selection}}\n\n请严格按 Tasks 插件格式输出，每条任务单独一行：\n\n- [ ] 任务描述 ⏫/🔼/🔽/⏬ 优先级\n- [ ] 任务描述 📅 YYYY-MM-DD 截止日期\n- [ ] 任务描述 ⏰ YYYY-MM-DD HH:mm 提醒时间\n- [ ] 任务描述 🛫 YYYY-MM-DD 开始日期\n- [ ] 任务描述 🔁 every day/week/month 重复周期\n- [ ] 任务描述 #标签 #项目名\n\n提取规则：\n1. 如果原文提到\"紧急/马上/立即/今天\"，添加 ⏫（最高优先级）\n2. 如果提到\"明天/本周/尽快\"，添加 🔼（高优先级）\n3. 如果提到具体日期，转换为 📅 YYYY-MM-DD 格式\n4. 如果提到时间，转换为 ⏰ YYYY-MM-DD HH:mm 格式\n5. 如果提到周期性工作，添加 🔁 every week/month\n6. 为每个任务添加合适的标签（如 #工作 #会议 #跟进）\n\n示例输出：\n- [ ] 完成项目报告 ⏫ 📅 2026-04-25 #工作\n- [ ] 每周团队例会 🔁 every week on Monday ⏰ 09:00 #会议\n- [ ] 跟进客户需求 🔼 📅 2026-04-23 #跟进",
            icon: "lucide-sparkles",
        },
        {
            id: "template-dataview",
            name: "生成 Dataview",
            prompt: "根据我的需求,帮我生成一个 Dataview 查询代码块。要求:\n1. 使用 DataviewJS 或 DQL 语法\n2. 包含必要的字段筛选和排序\n3. 添加注释说明每个部分的作用\n4. 如果需要复杂逻辑,使用 DataviewJS\n\n我的需求:",
            icon: "lucide-database",
        },
        {
            id: "template-templater",
            name: "设计 Templater 模板",
            prompt: "帮我设计一个 Templater 模板。要求:\n1. 使用 Templater 语法 (<%  %>)\n2. 包含动态日期、时间等变量\n3. 支持用户输入提示\n4. 添加必要的条件判断和循环\n5. 注释说明每个部分的用途\n\n模板用途:",
            icon: "lucide-file-code",
        },
        {
            id: "template-mermaid",
            name: "绘制 Mermaid 图表",
            prompt: "根据我选中的文本内容 {{selection}},生成 Mermaid 图表代码。要求:\n1. 选择合适的图表类型(流程图/时序图/类图/甘特图等)\n2. 使用清晰的节点命名\n3. 添加必要的样式和注释\n4. 确保语法正确可渲染\n",
            icon: "lucide-workflow",
        },
        {
            id: "template-metadata",
            name: "设计 YAML",
            prompt: "根据当前笔记内容 {{file:content}},帮我设计一个适合当前笔记的 YAML Frontmatter 元数据结构。要求:\n1. 根据笔记内容推荐合适的字段\n2. 包含常用字段(tags, aliases, date等)\n3. 添加自定义字段建议\n4. 注释说明每个字段的用途\n\n笔记类型:",
            icon: "lucide-file-json",
        },
        {
            id: "template-callout",
            name: "使用Callout包装",
            prompt: "根据我选中的文本内容 {{selection}},帮我使用 Callout 块进行包装。要求:\n1. 选择合适的 callout 类型(note/tip/warning/danger等)\n2. 支持嵌套和折叠\n3. 包含标题和内容\n4. 可以包含代码块或列表\n\n内容需求:",
            icon: "lucide-message-square",
        },
    ];
}

export interface EditingToolbarConfig {
    version: 1;
    enabled: boolean;
    showAi: boolean;
    /** AI 改写（润色/精简/扩写/改写/更多/模板）总开关；关闭后仍可单独使用内联补全 */
    enableRewrite: boolean;
    /** AI 内联补全（点击按钮或自动触发）总开关 */
    enableInlineCompletion: boolean;
    /** 内联补全触发方式：manual 手动点击 / auto 输入停顿后自动触发 */
    completionTrigger: ToolbarCompletionTrigger;
    /** 自动补全触发延迟（ms，100–5000） */
    completionDelay: number;
    /** Frontmatter 生成提示词设置（auto 内置 / custom 自定义模板） */
    frontmatterPrompt: ToolbarFrontmatterPromptSettings;
    /** 最近使用的自定义改写指令（最多 10 条，最新在前） */
    customPromptHistory: string[];
    /** 自定义提示词模板（最多 9 个） */
    customPromptTemplates: ToolbarPromptTemplate[];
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
        enableRewrite: true,
        enableInlineCompletion: true,
        completionTrigger: "manual",
        completionDelay: 500,
        frontmatterPrompt: createDefaultToolbarFrontmatterPromptSettings(),
        customPromptHistory: [],
        customPromptTemplates: defaultToolbarPromptTemplates(),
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

export function newToolbarPromptTemplateId(): string {
    return newToolbarCommandId("tpl");
}

export function normalizeToolbarPromptTemplate(raw: any, index = 0): ToolbarPromptTemplate | null {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id ?? "").trim().replace(/\s+/g, "-") || newToolbarPromptTemplateId();
    const name = String(raw.name ?? "").trim() || `模板 ${index + 1}`;
    const prompt = String(raw.prompt ?? "").trim();
    if (!prompt) return null;
    return {
        id,
        name: name.slice(0, 80),
        prompt,
        ...(String(raw.icon ?? "").trim() ? {icon: String(raw.icon).trim().slice(0, 60)} : {}),
    };
}

export function normalizeToolbarPromptTemplates(raw: any): ToolbarPromptTemplate[] {
    if (!Array.isArray(raw)) return defaultToolbarPromptTemplates();
    const seen = new Set<string>();
    const out: ToolbarPromptTemplate[] = [];
    raw.slice(0, 9).forEach((item, index) => {
        const tpl = normalizeToolbarPromptTemplate(item, index);
        if (!tpl) return;
        if (seen.has(tpl.id)) tpl.id = `${tpl.id}-${index + 1}`;
        seen.add(tpl.id);
        out.push(tpl);
    });
    return out;
}

export function normalizeToolbarPromptHistory(raw: any): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of raw) {
        const text = String(entry ?? "").trim();
        if (!text || seen.has(text)) continue;
        seen.add(text);
        out.push(text);
        if (out.length >= 10) break;
    }
    return out;
}

export function addToolbarPromptHistory(history: string[], prompt: string): string[] {
    const text = String(prompt ?? "").trim();
    if (!text) return normalizeToolbarPromptHistory(history);
    return normalizeToolbarPromptHistory([text, ...(Array.isArray(history) ? history : [])]);
}

export function normalizeToolbarFrontmatterPrompt(raw: any): ToolbarFrontmatterPromptSettings {
    const base = createDefaultToolbarFrontmatterPromptSettings();
    if (!raw || typeof raw !== "object") return base;
    const properties = typeof raw.properties === "string" ? raw.properties.trim() : "";
    return {
        mode: raw.mode === "custom" ? "custom" : "auto",
        properties: properties || base.properties,
        language: String(raw.language ?? "").trim() || base.language,
        prompt: String(raw.prompt ?? "").trim() || base.prompt,
    };
}

export interface ToolbarPromptTemplateContext {
    selection: string;
    fileContent: string;
    filePath?: string;
    fileName?: string;
    vaultName?: string;
    date?: string;
    time?: string;
    datetime?: string;
}

/** 展开提示词模板变量（与参考 editing-toolbar 的 CustomPromptTemplate 变量保持一致）。 */
export function expandToolbarPromptTemplate(template: string, context: ToolbarPromptTemplateContext): string {
    const date = context.date || "";
    const time = context.time || "";
    const datetime = context.datetime || [date, time].filter(Boolean).join(" ");
    return String(template ?? "")
        .replace(/\{\{\s*selection\s*\}\}/gi, context.selection || "")
        .replace(/\{\{\s*file:content\s*\}\}/gi, context.fileContent || "")
        .replace(/\{\{\s*file:path\s*\}\}/gi, context.filePath || "")
        .replace(/\{\{\s*file:name(?::(?:base|basename|full))?\s*\}\}/gi, context.fileName || "")
        .replace(/\{\{\s*vault:name\s*\}\}/gi, context.vaultName || "")
        .replace(/\{\{\s*datetime\s*\}\}/gi, datetime)
        .replace(/\{\{\s*date\s*\}\}/gi, date)
        .replace(/\{\{\s*time\s*\}\}/gi, time);
}

/** 把 Frontmatter 自定义提示词中的 {properties}/{language}/{note} 替换为当前设置与上下文。 */
export function renderToolbarFrontmatterPrompt(settings: ToolbarFrontmatterPromptSettings): string {
    const normalized = normalizeToolbarFrontmatterPrompt(settings);
    const raw = normalized.prompt.trim() || DEFAULT_TOOLBAR_FRONTMATTER_PROMPT;
    return raw
        .replace(/\{properties\}/g, normalized.properties)
        .replace(/\{language\}/g, normalized.language)
        .replace(/\{note\}/g, "当前笔记");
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
    "enabled", "showAi", "enableRewrite", "enableInlineCompletion",
    "completionTrigger", "completionDelay", "frontmatterPrompt",
    "customPromptHistory", "customPromptTemplates",
    "useCurrentLineForRegex",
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
    // 兼容本插件导出的 {settings, customCommands} 与 Obsidian editing-toolbar 的 data.json（AI 配置在顶层 ai）
    const settings = value.settings && typeof value.settings === "object" ? value.settings : value;
    const aiSource = value.ai && typeof value.ai === "object"
        ? value.ai
        : settings.ai && typeof settings.ai === "object"
            ? settings.ai
            : {};
    const pick = (key: string) => settings[key] !== undefined ? settings[key] : aiSource[key];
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
    const frontmatterPrompt = normalizeToolbarFrontmatterPrompt(pick("frontmatterPrompt"));
    return {
        version: 1,
        enabled: asBool(settings.enabled, true),
        showAi: asBool(settings.showAi, true),
        enableRewrite: asBool(pick("enableRewrite"), true),
        enableInlineCompletion: asBool(pick("enableInlineCompletion"), true),
        completionTrigger: pick("completionTrigger") === "auto" ? "auto" : "manual",
        completionDelay: clamp(asInt(pick("completionDelay"), 500), 100, 5000),
        frontmatterPrompt,
        customPromptHistory: normalizeToolbarPromptHistory(pick("customPromptHistory")),
        customPromptTemplates: normalizeToolbarPromptTemplates(pick("customPromptTemplates")),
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

/** 记录一条自定义改写指令到历史（最多 10 条，最新在前），并写回 editing-toolbar.json。 */
export async function rememberToolbarPromptHistory(plugin: any, prompt: string): Promise<EditingToolbarConfig> {
    const current = await loadEditingToolbarConfig(plugin);
    const next = cloneEditingToolbarConfig(current);
    next.customPromptHistory = addToolbarPromptHistory(next.customPromptHistory, prompt);
    return saveEditingToolbarConfig(plugin, next);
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
            enableRewrite: clean.enableRewrite,
            enableInlineCompletion: clean.enableInlineCompletion,
            completionTrigger: clean.completionTrigger,
            completionDelay: clean.completionDelay,
            frontmatterPrompt: clean.frontmatterPrompt,
            customPromptHistory: clean.customPromptHistory,
            customPromptTemplates: clean.customPromptTemplates,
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
    const aiSource = parsed.ai && typeof parsed.ai === "object"
        ? parsed.ai
        : rawSettings.ai && typeof rawSettings.ai === "object"
            ? rawSettings.ai
            : {};
    const hasCommands = Array.isArray(parsed.customCommands)
        || (parsed.settings && Array.isArray(parsed.settings.customCommands));
    const hasSettings = !!parsed.settings || !!parsed.ai
        || SETTING_KEYS.some(key => key in rawSettings || key in parsed || key in aiSource);
    if (!hasCommands && !hasSettings) {
        throw new Error("未找到可导入的编辑工具条配置（需要 customCommands/settings 等字段）");
    }
    const incoming = normalizeEditingToolbarConfig(parsed);
    if (mode === "overwrite") {
        return incoming;
    }
    const next = cloneEditingToolbarConfig(current);
    const settings = parsed.settings && typeof parsed.settings === "object" ? parsed.settings : parsed;
    const has = (key: string) => key in settings || key in parsed || key in aiSource;
    if ("enabled" in settings) next.enabled = incoming.enabled;
    if ("showAi" in settings) next.showAi = incoming.showAi;
    if (has("enableRewrite")) next.enableRewrite = incoming.enableRewrite;
    if (has("enableInlineCompletion")) next.enableInlineCompletion = incoming.enableInlineCompletion;
    if (has("completionTrigger")) next.completionTrigger = incoming.completionTrigger;
    if (has("completionDelay")) next.completionDelay = incoming.completionDelay;
    if (has("frontmatterPrompt")) next.frontmatterPrompt = incoming.frontmatterPrompt;
    if (has("customPromptHistory")) next.customPromptHistory = incoming.customPromptHistory;
    if (has("customPromptTemplates")) next.customPromptTemplates = incoming.customPromptTemplates;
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