// 快速添加（Obsidian quickadd 的思源移植）。
// 四种捕获：追加/前置到每日笔记或指定笔记、按标题新建笔记、加入 planner 待办收集箱。
import {Dialog, showMessage, type Plugin} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {basename, dirname, joinPath, normalizePath} from "../utils/path";
import {parseStoredData} from "../utils/stored-data";
import {getVisibleMarkdownContent, getVisibleMarkdownSelection, insertMarkdownIntoVisibleTab, openMarkdownTab} from "../tabs/markdown-tab";
import {sanitizeFilename} from "../utils/heading-tools";
import {addTask, isLoaded as plannerLoaded} from "../planner/store";
import {formatMomentDate, listTemplatesForQuickAdd, renderTemplateForQuickAdd, openSuggesterModal, createNoteFromTemplateInteractive} from "../extensions/templates";
import {listPluginCommands, runPluginCommand} from "../utils/command-registry";
import {chatCompletion} from "../api/ai";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {walkFiles} from "../utils/wikilink";

const STORAGE_KEY = "quickadd.json";

export type QuickAddAction = "daily" | "note" | "new" | "template" | "task" | "selection" | "command" | "wait" | "macro" | "ai" | "canvas";
export type QuickAddOnePageInputMode = "" | "always" | "never";

export interface QuickAddStep {
    id: string;
    action: QuickAddAction;
    content?: string;
    title?: string;
    folder?: string;
    path?: string;
    canvasNodeId?: string;
    prepend?: boolean;
    templatePath?: string;
    due?: string;
    priority?: number;
    command?: string;
    delay?: number;
    macroId?: string;
    systemPrompt?: string;
    aiOutput?: "append" | "new" | "clipboard" | "insert";
    aiAction?: "generate" | "summarize" | "rewrite" | "continue" | "custom";
    /** 单页输入覆盖：空 = 跟随全局，always / never 单独覆盖。 */
    onePageInput?: QuickAddOnePageInputMode;
}

export interface QuickAddMacro {
    id: string;
    name: string;
    steps: QuickAddStep[];
}

export interface QuickAddMultiOption {
    id: string;
    label: string;
    steps: QuickAddStep[];
}

export interface QuickAddMultiChoice {
    id: string;
    name: string;
    options: QuickAddMultiOption[];
}

export interface QuickAddPrefs {
    mode?: string;
    dailyFolder?: string;
    targetPath?: string;
    newFolder?: string;
    appendMode?: "append" | "prepend";
    templateFolder?: string;
    templatePath?: string;
    macros?: QuickAddMacro[];
    multiChoices?: QuickAddMultiChoice[];
    globalVariables?: Record<string, string>;
    dateAliases?: Record<string, string>;
    /** 单页收集输入：把一个动作/宏里的所有交互变量集中到一个表单中。 */
    onePageInputEnabled?: boolean;
}

/** 与上游 QuickAdd 一致的默认日期别名（VDATE 默认值 / 自然语言日期解析使用）。 */
export const DEFAULT_QUICKADD_DATE_ALIASES: Record<string, string> = {
    t: "today",
    tm: "tomorrow",
    yd: "yesterday",
    nw: "next week",
    nm: "next month",
    ny: "next year",
    lw: "last week",
    lm: "last month",
    ly: "last year",
};

/** 解析「名称 = 值」多行配置（# 注释、空行忽略、名称小写、后出现覆盖先出现）。 */
export function parseQuickAddKeyValueLines(raw: unknown, lowerKeys = false): Record<string, string> {
    const out: Record<string, string> = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
            const key = String(k ?? "").trim();
            if (!key) continue;
            const name = lowerKeys ? key.toLowerCase() : key;
            out[name] = String(v ?? "");
        }
        return out;
    }
    for (const line of String(raw ?? "").split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith("#")) continue;
        const i = t.indexOf("=");
        if (i < 0) continue;
        const key = t.slice(0, i).trim();
        if (!key) continue;
        out[lowerKeys ? key.toLowerCase() : key] = t.slice(i + 1).trim();
    }
    return out;
}

export function formatQuickAddKeyValueLines(map: Record<string, string> | undefined): string {
    return Object.entries(map || {}).filter(([k, v]) => k && v).map(([k, v]) => `${k} = ${v}`).join("\n");
}

const QUICKADD_ACTIONS: {id: QuickAddAction; label: string}[] = [
    {id: "daily", label: "追加到每日笔记"},
    {id: "note", label: "追加/前置到指定笔记"},
    {id: "new", label: "新建笔记"},
    {id: "template", label: "按模板新建笔记"},
    {id: "task", label: "加入待办收集箱"},
    {id: "selection", label: "捕获当前选区到笔记/当前笔记"},
    {id: "canvas", label: "捕获到 Canvas 节点"},
    {id: "command", label: "执行插件命令"},
    {id: "wait", label: "等待（毫秒）"},
    {id: "macro", label: "执行已保存的宏"},
    {id: "ai", label: "AI 助手（默认对话模型）"},
];

function newId(prefix: string): string {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeStep(raw: any): QuickAddStep | null {
    if (!raw || typeof raw !== "object") return null;
    const action = QUICKADD_ACTIONS.some(a => a.id === raw.action) ? raw.action as QuickAddAction : "daily";
    const step: QuickAddStep = {
        id: typeof raw.id === "string" && raw.id ? raw.id : newId("step"),
        action,
        content: typeof raw.content === "string" ? raw.content : "",
        title: typeof raw.title === "string" ? raw.title : "",
        folder: typeof raw.folder === "string" ? raw.folder : "",
        path: typeof raw.path === "string" ? raw.path : "",
        canvasNodeId: typeof raw.canvasNodeId === "string" ? raw.canvasNodeId : "",
        prepend: raw.prepend === true,
        templatePath: typeof raw.templatePath === "string" ? raw.templatePath : "",
        due: typeof raw.due === "string" ? raw.due : "",
        priority: Number(raw.priority) || 0,
        command: typeof raw.command === "string" ? raw.command : "",
        delay: Math.max(0, Number(raw.delay) || 0),
        macroId: typeof raw.macroId === "string" ? raw.macroId : "",
        systemPrompt: typeof raw.systemPrompt === "string" ? raw.systemPrompt : "",
        aiOutput: raw.aiOutput === "new" || raw.aiOutput === "clipboard" || raw.aiOutput === "insert" ? raw.aiOutput : "append",
        aiAction: raw.aiAction === "summarize" || raw.aiAction === "rewrite" || raw.aiAction === "continue" || raw.aiAction === "custom" ? raw.aiAction : "generate",
        onePageInput: raw.onePageInput === "always" || raw.onePageInput === "never" ? raw.onePageInput : "",
    };
    return step;
}

function normalizeSteps(raw: any): QuickAddStep[] {
    return Array.isArray(raw) ? raw.map(normalizeStep).filter((x): x is QuickAddStep => !!x) : [];
}

function normalizeQuickAddPrefs(raw: any): QuickAddPrefs {
    const src = raw && typeof raw === "object" ? raw : {};
    const macros: QuickAddMacro[] = Array.isArray(src.macros)
        ? src.macros.filter((m: any) => m && typeof m === "object").map((m: any) => ({
            id: typeof m.id === "string" && m.id ? m.id : newId("macro"),
            name: String(m.name || "未命名宏"),
            steps: normalizeSteps(m.steps),
        }))
        : [];
    const multiChoices: QuickAddMultiChoice[] = Array.isArray(src.multiChoices)
        ? src.multiChoices.filter((m: any) => m && typeof m === "object").map((m: any) => ({
            id: typeof m.id === "string" && m.id ? m.id : newId("multi"),
            name: String(m.name || "未命名组合"),
            options: Array.isArray(m.options)
                ? m.options.filter((o: any) => o && typeof o === "object").map((o: any) => ({
                    id: typeof o.id === "string" && o.id ? o.id : newId("option"),
                    label: String(o.label || "选项"),
                    steps: normalizeSteps(o.steps),
                }))
                : [],
        }))
        : [];
    const globalVariables = parseQuickAddKeyValueLines(src.globalVariables, false);
    const customAliases = parseQuickAddKeyValueLines(src.dateAliases, true);
    const dateAliases: Record<string, string> = {...DEFAULT_QUICKADD_DATE_ALIASES};
    for (const [k, v] of Object.entries(customAliases)) {
        if (v) dateAliases[k] = v;
    }
    return {...src, onePageInputEnabled: src.onePageInputEnabled === true, macros, multiChoices, globalVariables, dateAliases};
}

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function todayKey(d = new Date()): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

function timeKey(d = new Date()): string {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatDatePattern(d: Date, pattern: string): string {
    return formatMomentDate(pattern, d);
}

export function expandQuickAddVars(text: string, title = ""): string {
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    return String(text || "")
        .replace(/\{\{\s*date\s*:\s*([^}]+?)\s*\}\}/gi, (_m, fmt: string) => formatDatePattern(now, fmt))
        .replace(/\{\{\s*time\s*:\s*([^}]+?)\s*\}\}/gi, (_m, fmt: string) => formatDatePattern(now, fmt))
        .replace(/\{\{\s*date\s*\}\}/gi, todayKey(now))
        .replace(/\{\{\s*time\s*\}\}/gi, timeKey(now))
        .replace(/\{\{\s*datetime\s*\}\}/gi, `${todayKey(now)} ${timeKey(now)}`)
        .replace(/\{\{\s*yesterday\s*\}\}/gi, todayKey(yesterday))
        .replace(/\{\{\s*tomorrow\s*\}\}/gi, todayKey(tomorrow))
        .replace(/\{\{\s*title\s*\}\}/gi, title);
}

export interface QuickAddFormatContext {
    plugin?: any;
    title?: string;
    activePath?: string;
    activeText?: string;
    selection?: string;
    clipboard?: string | null;
    variables?: Map<string, string>;
    macros?: QuickAddMacro[];
    globalVariables?: Record<string, string>;
    dateAliases?: Record<string, string>;
    templateFolder?: string;
    /** 内部递归展开栈（GLOBAL_VAR / TEMPLATE / MACRO），避免循环引用。 */
    _stack?: string[];
}

function splitQuickAddModifiers(inner: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let cur = "";
    for (const ch of inner) {
        if (ch === "(" || ch === "[") depth++;
        else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
        if (ch === "|" && depth === 0) {
            parts.push(cur);
            cur = "";
        } else {
            cur += ch;
        }
    }
    parts.push(cur);
    return parts;
}

function splitTopLevelComma(text: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let cur = "";
    for (const ch of text) {
        if (ch === "(" || ch === "[") depth++;
        else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
        if (ch === "," && depth === 0) {
            parts.push(cur);
            cur = "";
        } else cur += ch;
    }
    parts.push(cur);
    return parts.map(x => x.trim()).filter(Boolean);
}

function applyQuickAddCase(value: string, mode: string): string {
    const m = mode.toLowerCase();
    if (m === "lower") return value.toLowerCase();
    if (m === "upper") return value.toUpperCase();
    if (m === "title") return value.replace(/\b\w/g, ch => ch.toUpperCase());
    if (m === "kebab") return value.trim().replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/[\s_]+/g, "-").toLowerCase();
    if (m === "snake") return value.trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[\s-]+/g, "_").toLowerCase();
    if (m === "camel") {
        const words = value.trim().split(/[\s_\-]+/).filter(Boolean);
        return words.map((w, i) => i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1)).join("");
    }
    return value;
}

function startOfQuickAddPeriod(d: Date, period: string): Date {
    const out = new Date(d.getTime());
    const p = period.toLowerCase();
    if (p === "year") return new Date(out.getFullYear(), 0, 1, 0, 0, 0, 0);
    if (p === "quarter") return new Date(out.getFullYear(), Math.floor(out.getMonth() / 3) * 3, 1, 0, 0, 0, 0);
    if (p === "month") return new Date(out.getFullYear(), out.getMonth(), 1, 0, 0, 0, 0);
    if (p === "week") {
        const day = out.getDay() || 7;
        out.setDate(out.getDate() - (day - 1));
        out.setHours(0, 0, 0, 0);
        return out;
    }
    out.setHours(0, 0, 0, 0);
    return out;
}

function endOfQuickAddPeriod(d: Date, period: string): Date {
    const start = startOfQuickAddPeriod(d, period);
    const p = period.toLowerCase();
    if (p === "year") return new Date(start.getFullYear(), 11, 31, 23, 59, 59, 999);
    if (p === "quarter") return new Date(start.getFullYear(), start.getMonth() + 3, 0, 23, 59, 59, 999);
    if (p === "month") return new Date(start.getFullYear(), start.getMonth() + 1, 0, 23, 59, 59, 999);
    if (p === "week") return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6, 23, 59, 59, 999);
    return new Date(start.getFullYear(), start.getMonth(), start.getDate(), 23, 59, 59, 999);
}

/** 按别名表展开日期短语（短名优先，其次首词别名，最多 5 层防止循环）。 */
export function expandQuickAddDateAlias(raw: string, aliases: Record<string, string> = DEFAULT_QUICKADD_DATE_ALIASES): string {
    let s = String(raw ?? "").trim();
    const table = aliases && typeof aliases === "object" ? aliases : DEFAULT_QUICKADD_DATE_ALIASES;
    const lookup = (key: string): string | undefined => {
        const lower = key.toLowerCase();
        if (Object.prototype.hasOwnProperty.call(table, lower)) return table[lower];
        const actual = Object.keys(table).find(k => k.toLowerCase() === lower);
        return actual ? table[actual] : undefined;
    };
    for (let depth = 0; depth < 5; depth++) {
        if (!s) break;
        const direct = lookup(s);
        if (direct && direct.trim() !== s) { s = direct.trim(); continue; }
        const parts = s.split(/\s+/);
        if (parts.length > 1) {
            const head = lookup(parts[0]);
            if (head) {
                const merged = [head, ...parts.slice(1)].join(" ").trim();
                if (merged !== s) { s = merged; continue; }
            }
        }
        break;
    }
    return s;
}

/** 解析 VDATE 默认值 / 自然语言日期（支持别名与 next/last/in N/ago 等常见形式）。 */
export function parseQuickAddDefaultDate(raw: string, now = new Date(), aliases?: Record<string, string>): Date | null {
    const s = expandQuickAddDateAlias(raw, aliases || DEFAULT_QUICKADD_DATE_ALIASES).trim().toLowerCase();
    if (!s || s === "today" || s === "now") return new Date(now.getTime());
    if (s === "tomorrow") return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    if (s === "yesterday") return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const shift = (unit: string, n: number): Date => {
        const d = new Date(now.getTime());
        if (unit === "day") d.setDate(d.getDate() + n);
        else if (unit === "week") d.setDate(d.getDate() + n * 7);
        else if (unit === "month") {
            const day = d.getDate();
            d.setDate(1);
            d.setMonth(d.getMonth() + n);
            const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
            d.setDate(Math.min(day, last));
        } else if (unit === "year") {
            const day = d.getDate();
            d.setDate(1);
            d.setFullYear(d.getFullYear() + n);
            const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
            d.setDate(Math.min(day, last));
        }
        return d;
    };
    let m = /^(next|last|this)\s+(day|week|month|year)$/.exec(s);
    if (m) return shift(m[2], m[1] === "next" ? 1 : m[1] === "last" ? -1 : 0);
    m = /^in\s+(\d+)\s+(day|week|month|year)s?$/.exec(s);
    if (m) return shift(m[2], Number(m[1]));
    m = /^(\d+)\s+(day|week|month|year)s?\s+ago$/.exec(s);
    if (m) return shift(m[2], -Number(m[1]));
    const rel = /^(next|last)\s+(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.exec(s);
    if (rel) {
        const map: Record<string, number> = {sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6};
        const target = map[rel[2].toLowerCase().slice(0, 3)];
        let diff = target - now.getDay();
        if (rel[1].toLowerCase() === "next") {
            if (diff <= 0) diff += 7;
        } else if (diff >= 0) diff -= 7;
        return new Date(now.getFullYear(), now.getMonth(), now.getDate() + diff);
    }
    m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return null;
}

function openQuickAddPromptModal(label: string, defaultValue = "", multiLine = false): Promise<string | null> {
    return new Promise(resolve => {
        let settled = false;
        const dlg = new Dialog({
            title: label || "输入",
            width: "440px",
            content: `<div class="b3-dialog__content syfe-quickadd-prompt">
                ${multiLine
                    ? `<textarea class="b3-text-field" id="syfe-qa-prompt-input" rows="5"></textarea>`
                    : `<input class="b3-text-field" id="syfe-qa-prompt-input" type="text" autocomplete="off" />`}
                <div class="syfe-quickadd-modal__actions">
                    <button type="button" class="b3-button b3-button--outline" id="syfe-qa-prompt-cancel">取消</button>
                    <button type="button" class="b3-button" id="syfe-qa-prompt-ok">确定</button>
                </div>
            </div>`,
        });
        const input = dlg.element.querySelector("#syfe-qa-prompt-input") as HTMLInputElement | HTMLTextAreaElement;
        input.value = defaultValue;
        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            const v = input.value;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(ok ? v : null);
        };
        dlg.element.querySelector("#syfe-qa-prompt-ok")?.addEventListener("click", () => finish(true));
        dlg.element.querySelector("#syfe-qa-prompt-cancel")?.addEventListener("click", () => finish(false));
        (input as HTMLElement).addEventListener("keydown", (ev) => {
            const e = ev as KeyboardEvent;
            if (e.key === "Escape") { e.preventDefault(); finish(false); }
            else if (e.key === "Enter" && (!multiLine || e.ctrlKey || e.metaKey)) { e.preventDefault(); finish(true); }
        });
        const origDestroy = dlg.destroy?.bind(dlg);
        if (origDestroy) {
            (dlg as any).destroy = () => {
                if (!settled) { settled = true; resolve(null); }
                origDestroy();
            };
        }
        window.setTimeout(() => { input.focus(); input.select?.(); }, 30);
    });
}

function openQuickAddDateModal(label: string, defaultDate: Date | null, optional: boolean): Promise<Date | null> {
    return new Promise(resolve => {
        let settled = false;
        const d = defaultDate || new Date();
        const def = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        const dlg = new Dialog({
            title: label || "选择日期",
            width: "380px",
            content: `<div class="b3-dialog__content syfe-quickadd-date">
                <input class="b3-text-field" id="syfe-qa-date-input" type="date" value="${def}">
                <div class="syfe-quickadd-modal__actions">
                    ${optional ? `<button type="button" class="b3-button b3-button--outline" id="syfe-qa-date-clear">留空</button>` : ""}
                    <button type="button" class="b3-button b3-button--outline" id="syfe-qa-date-cancel">取消</button>
                    <button type="button" class="b3-button" id="syfe-qa-date-ok">确定</button>
                </div>
            </div>`,
        });
        const input = dlg.element.querySelector("#syfe-qa-date-input") as HTMLInputElement;
        const finish = (ok: boolean, val: Date | null = null) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(ok ? val : null);
        };
        const parseInput = (raw: string): Date | null => {
            const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw || "");
            if (!m) return null;
            return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        };
        dlg.element.querySelector("#syfe-qa-date-ok")?.addEventListener("click", () => {
            if (optional && !input.value) finish(true, null);
            else finish(true, parseInput(input.value));
        });
        dlg.element.querySelector("#syfe-qa-date-cancel")?.addEventListener("click", () => finish(false));
        dlg.element.querySelector("#syfe-qa-date-clear")?.addEventListener("click", () => finish(true, null));
        input.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") { ev.preventDefault(); finish(false); }
            else if (ev.key === "Enter") { ev.preventDefault(); finish(true, parseInput(input.value)); }
        });
        const origDestroy = dlg.destroy?.bind(dlg);
        if (origDestroy) {
            (dlg as any).destroy = () => {
                if (!settled) { settled = true; resolve(null); }
                origDestroy();
            };
        }
        window.setTimeout(() => input.focus(), 30);
    });
}

function openQuickAddChoiceModal(
    label: string,
    options: string[],
    opts: {custom?: boolean; multi?: boolean; defaultValue?: string; placeholder?: string} = {},
): Promise<string | string[] | null> {
    return new Promise(resolve => {
        let settled = false;
        const selected = new Set<string>();
        if (opts.defaultValue !== undefined && opts.defaultValue !== "" && !opts.multi) selected.add(opts.defaultValue);
        const dlg = new Dialog({
            title: label || "请选择",
            width: "440px",
            content: `<div class="b3-dialog__content syfe-quickadd-choice">
                <div class="syfe-quickadd-choice__list" id="syfe-qa-choice-list"></div>
                ${opts.custom ? `<input class="b3-text-field syfe-quickadd-choice__custom" id="syfe-qa-choice-custom" placeholder="${esc(opts.placeholder || "自定义输入（可留空）")}" autocomplete="off">` : ""}
                <div class="syfe-quickadd-modal__actions">
                    <button type="button" class="b3-button b3-button--outline" id="syfe-qa-choice-cancel">取消</button>
                    <button type="button" class="b3-button" id="syfe-qa-choice-ok">确定</button>
                </div>
            </div>`,
        });
        const listEl = dlg.element.querySelector("#syfe-qa-choice-list") as HTMLElement;
        const customEl = dlg.element.querySelector("#syfe-qa-choice-custom") as HTMLInputElement | null;
        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            let value: string | string[] | null = null;
            if (ok) {
                const chosen = options.filter(o => selected.has(o));
                if (opts.multi) {
                    const custom = customEl?.value.trim();
                    if (custom) chosen.push(...custom.split(/\n|,/).map(x => x.trim()).filter(Boolean));
                    value = chosen;
                } else {
                    value = customEl?.value.trim() || chosen[0] || options.find(o => o === opts.defaultValue) || "";
                }
            }
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const render = () => {
            listEl.innerHTML = options.map((opt, i) =>
                `<button type="button" class="syfe-quickadd-choice__item${selected.has(opt) ? " is-active" : ""}" data-i="${i}">
                    ${opts.multi ? `<span>${selected.has(opt) ? "☑" : "☐"}</span>` : ""}${esc(opt)}
                </button>`,
            ).join("");
            listEl.querySelectorAll<HTMLElement>("[data-i]").forEach(btn => {
                btn.addEventListener("click", () => {
                    const value = options[Number(btn.dataset.i)];
                    if (opts.multi) {
                        if (selected.has(value)) selected.delete(value);
                        else selected.add(value);
                        render();
                    } else {
                        selected.clear();
                        selected.add(value);
                        render();
                    }
                });
            });
        };
        render();
        dlg.element.querySelector("#syfe-qa-choice-ok")?.addEventListener("click", () => finish(true));
        dlg.element.querySelector("#syfe-qa-choice-cancel")?.addEventListener("click", () => finish(false));
        customEl?.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") { ev.preventDefault(); finish(true); }
            else if (ev.key === "Escape") { ev.preventDefault(); finish(false); }
        });
        const origDestroy = dlg.destroy?.bind(dlg);
        if (origDestroy) {
            (dlg as any).destroy = () => {
                if (!settled) { settled = true; resolve(null); }
                origDestroy();
            };
        }
    });
}

export type QuickAddOnePageFieldType =
    | "text" | "textarea" | "number" | "slider" | "checkbox"
    | "select" | "multiselect" | "date" | "file";

export interface QuickAddOnePageField {
    id: string;
    label: string;
    description?: string;
    type: QuickAddOnePageFieldType;
    defaultValue?: string;
    placeholder?: string;
    optional?: boolean;
    options?: string[];
    displayOptions?: string[];
    allowCustomInput?: boolean;
    multi?: boolean;
    min?: number;
    max?: number;
    step?: number;
    dateFormat?: string;
    process?: "value" | "date" | "file" | "field";
    trim?: boolean;
    caseStyle?: string;
    join?: string;
    flags?: string[];
    token?: string;
}

interface QuickAddTokenParts {
    command: string;
    arg: string;
    mods: Record<string, string>;
    flags: Set<string>;
    inner: string;
}

function parseQuickAddTokenParts(inner: string): QuickAddTokenParts {
    const chunks = splitQuickAddModifiers(inner);
    const headRaw = (chunks.shift() || "").trim();
    const colon = headRaw.indexOf(":");
    const command = (colon >= 0 ? headRaw.slice(0, colon).trim() : headRaw.trim()).toUpperCase();
    const arg = colon >= 0 ? headRaw.slice(colon + 1) : "";
    const mods: Record<string, string> = {};
    const flags = new Set<string>();
    for (const mod of chunks) {
        const t = mod.trim();
        if (!t) continue;
        const ci = t.indexOf(":");
        if (ci >= 0) mods[t.slice(0, ci).trim().toLowerCase()] = t.slice(ci + 1).trim();
        else flags.add(t.toLowerCase());
    }
    return {command, arg, mods, flags, inner};
}

function formatLocalIsoDay(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function parseOptionalFiniteNumber(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined;
    const s = String(raw).trim();
    if (!s) return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
}

async function readQuickAddTemplateForScan(rel: string, templateFolder: string): Promise<{path: string; text: string} | null> {
    const trimmed = String(rel || "").trim();
    if (!trimmed) return null;
    const candidates: string[] = [];
    if (/^\/data\//.test(trimmed)) candidates.push(normalizePath(trimmed));
    else {
        if (templateFolder) candidates.push(normalizePath(joinPath(normalizePath(templateFolder), trimmed)));
        candidates.push(normalizePath(joinPath("/data", trimmed)));
    }
    for (const candidate of candidates) {
        try {
            const data = await readTextFile(candidate);
            if (data === undefined || data === null || /^\s*\{\s*"code"\s*:\s*404\b/.test(String(data))) continue;
            return {path: candidate, text: String(data)};
        } catch { /* try next */ }
    }
    return null;
}

/** 按当前已有变量过滤单页输入字段（供测试与设置预览）。 */
export class QuickAddOnePageScanner {
    readonly fields: QuickAddOnePageField[] = [];
    private seen = new Set<string>();
    private activeSources = new Set<string>();

    constructor(
        private prefs: QuickAddPrefs,
        private options: {
            title?: string;
            activeText?: string;
            activePath?: string;
            templateFolder?: string;
            dateAliases?: Record<string, string>;
            existingVars?: Map<string, string>;
        } = {},
        private now = new Date(),
    ) {}

    private alreadyProvided(id: string): boolean {
        return this.options.existingVars?.has(id) ?? false;
    }

    private addField(field: QuickAddOnePageField): void {
        if (!field.id || this.seen.has(field.id) || this.alreadyProvided(field.id)) return;
        this.seen.add(field.id);
        this.fields.push(field);
    }

    async scanSteps(steps: QuickAddStep[], inheritedEnabled: boolean, macroStack: string[] = []): Promise<void> {
        for (const step of steps) {
            const enabled = step.onePageInput === "always"
                ? true
                : step.onePageInput === "never"
                    ? false
                    : inheritedEnabled;
            if (!enabled) continue;
            for (const raw of [step.title, step.content, step.folder, step.path, step.due, step.command, step.systemPrompt]) {
                if (raw) await this.scanText(String(raw));
            }
            if (step.action === "template") {
                const rel = String(step.templatePath || this.prefs.templatePath || "").trim();
                if (rel) {
                    const found = await readQuickAddTemplateForScan(rel, this.options.templateFolder ?? String(this.prefs.templateFolder || ""));
                    if (found) await this.scanText(found.text, 0, `tpl:${found.path}`);
                }
            }
            if (step.action === "macro") {
                const key = String(step.macroId || step.path || "").trim();
                const macro = (this.prefs.macros || []).find(m => m.id === key || m.name === key);
                if (macro && !macroStack.includes(macro.id)) {
                    await this.scanSteps(macro.steps, enabled, [...macroStack, macro.id]);
                }
            }
        }
    }

    async scanText(text: string, depth = 0, sourceKey = ""): Promise<void> {
        const input = String(text || "");
        if (!input || depth > 10) return;
        if (sourceKey) {
            if (this.activeSources.has(sourceKey)) return;
            this.activeSources.add(sourceKey);
        }
        try {
            const tokenRe = /\{\{\s*([^{}]+?)\s*\}\}/g;
            let m: RegExpExecArray | null;
            while ((m = tokenRe.exec(input))) {
                await this.scanToken(m[1], depth);
            }
        } finally {
            if (sourceKey) this.activeSources.delete(sourceKey);
        }
    }

    private async scanToken(inner: string, depth: number): Promise<void> {
        const parts = parseQuickAddTokenParts(inner);
        const {command, arg, mods, flags} = parts;
        if (command === "VALUE") {
            if (arg.startsWith("date:") || arg.startsWith("time:")) return;
            const spec = arg.trim();
            const hasOptions = spec.includes(",");
            const options = hasOptions ? splitTopLevelComma(spec) : [];
            const id = mods.name || spec || `__VALUE__:${inner}`;
            if (this.alreadyProvided(id)) return;
            const optional = flags.has("optional");
            const label = mods.label || (hasOptions ? (mods.name || "请选择") : (spec || "输入值"));
            const defaultValue = mods.default;
            const placeholder = mods.placeholder || (mods.custom && !["true", "false"].includes(mods.custom.toLowerCase()) ? mods.custom : undefined);
            if (hasOptions && options.length > 1) {
                const multi = flags.has("multi");
                const allowCustom = flags.has("custom") || flags.has("other");
                const displayRaw = mods.text;
                let displayOptions: string[] | undefined;
                if (displayRaw !== undefined) {
                    const parsed = splitTopLevelComma(displayRaw);
                    if (parsed.length === options.length && new Set(parsed).size === parsed.length) displayOptions = parsed;
                }
                this.addField({
                    id, label, type: multi ? "multiselect" : "select",
                    defaultValue,
                    placeholder,
                    optional,
                    options,
                    displayOptions,
                    allowCustomInput: allowCustom,
                    multi,
                    trim: flags.has("trim"),
                    caseStyle: mods.case,
                    join: mods.join || (multi ? "\n" : ""),
                    process: "value",
                    token: `{{${inner}}}`,
                });
                return;
            }
            const requestedType = (mods.type || ["multiline", "number", "slider", "checkbox", "boolean", "textarea"].find(t => flags.has(t)) || "").toLowerCase();
            let type: QuickAddOnePageFieldType = "text";
            if (requestedType === "multiline" || requestedType === "textarea" || flags.has("multiline")) type = "textarea";
            else if (requestedType === "number") type = "number";
            else if (requestedType === "slider") type = "slider";
            else if (requestedType === "checkbox" || requestedType === "boolean") type = "checkbox";
            let min = parseOptionalFiniteNumber(mods.min);
            let max = parseOptionalFiniteNumber(mods.max);
            let step = parseOptionalFiniteNumber(mods.step);
            if (min !== undefined && max !== undefined && max < min) {
                min = undefined;
                max = undefined;
            }
            if (type === "slider") {
                if (min === undefined || max === undefined || max <= min) type = "number";
                else if (step === undefined || step <= 0) step = 1;
            } else if (step !== undefined && step <= 0) {
                step = undefined;
            }
            this.addField({
                id,
                label,
                type,
                defaultValue,
                placeholder,
                optional,
                min,
                max,
                step,
                trim: flags.has("trim"),
                caseStyle: mods.case,
                process: "value",
                token: `{{${inner}}}`,
            });
            return;
        }
        if (command === "VDATE" || command === "DATE_VARIABLE") {
            const comma = arg.indexOf(",");
            const varName = (comma >= 0 ? arg.slice(0, comma) : arg).trim() || "date";
            const fmt = (comma >= 0 ? arg.slice(comma + 1) : "").trim() || "YYYY-MM-DD";
            const id = mods.name || varName;
            if (this.alreadyProvided(id)) return;
            const optional = flags.has("optional");
            let defaultDate: Date | null = null;
            if (flags.has("today")) defaultDate = new Date(this.now.getTime());
            else if (mods.default) defaultDate = parseQuickAddDefaultDate(mods.default, this.now, this.options.dateAliases) || new Date(this.now.getTime());
            else defaultDate = new Date(this.now.getTime());
            const defaultValue = optional && !mods.default && !flags.has("today") ? "" : formatLocalIsoDay(defaultDate);
            this.addField({
                id,
                label: mods.label || varName,
                type: "date",
                defaultValue,
                optional,
                dateFormat: fmt,
                caseStyle: mods.case,
                process: "date",
                token: `{{${inner}}}`,
            });
            return;
        }
        if (command === "FIELD") {
            const key = (arg || mods.key || "").trim();
            if (!key) return;
            const activeText = String(this.options.activeText || "");
            if (quickAddFrontmatterField(activeText, key)) return;
            if (!flags.has("custom") && !flags.has("other")) return;
            const id = mods.name || key;
            if (this.alreadyProvided(id)) return;
            this.addField({
                id,
                label: mods.label || key,
                type: "text",
                defaultValue: mods.default || "",
                placeholder: mods.placeholder || (mods.custom && !["true", "false"].includes(mods.custom.toLowerCase()) ? mods.custom : undefined),
                optional: flags.has("optional"),
                process: "field",
                trim: flags.has("trim"),
                caseStyle: mods.case,
                token: `{{${inner}}}`,
            });
            return;
        }
        if (command === "FILE" || command === "FILEPATH") {
            if (command === "FILEPATH" && !arg.trim()) return;
            const folderArg = arg.trim();
            const id = mods.name || `FILE:${folderArg}`;
            if (this.alreadyProvided(id)) return;
            const labels = await collectQuickAddFileLabels(folderArg);
            const allowCustom = flags.has("custom") || flags.has("other");
            const multi = flags.has("multi");
            if (!labels.length && !allowCustom) return;
            const optional = flags.has("optional");
            const type: QuickAddOnePageFieldType = labels.length
                ? (multi ? "multiselect" : "select")
                : "text";
            const defaultVal = mods.default || (labels.length && !optional && !multi ? labels[0] : undefined);
            const fileFlags = ["link", "alias", "path", "multi", "custom", "other"].filter(f => flags.has(f));
            this.addField({
                id,
                label: mods.label || "选择文件",
                type,
                defaultValue: defaultVal,
                placeholder: mods.placeholder || "自定义路径",
                optional,
                options: labels.length ? labels : undefined,
                displayOptions: labels.length ? labels : undefined,
                allowCustomInput: allowCustom || !labels.length,
                multi,
                join: mods.join || (multi ? "\n" : ""),
                process: "file",
                flags: fileFlags,
                token: `{{${inner}}}`,
            });
            return;
        }
        if (command === "GLOBAL_VAR") {
            const name = arg.trim();
            if (!name || depth >= 10) return;
            const globals = this.prefs.globalVariables || {};
            const key = Object.prototype.hasOwnProperty.call(globals, name)
                ? name
                : Object.keys(globals).find(k => k.toLowerCase() === name.toLowerCase()) || "";
            if (!key) return;
            await this.scanText(String(globals[key] ?? ""), depth + 1, `gv:${key}`);
            return;
        }
        if (command === "TEMPLATE") {
            const rel = arg.trim();
            if (!rel || depth >= 10) return;
            const found = await readQuickAddTemplateForScan(rel, this.options.templateFolder ?? String(this.prefs.templateFolder || ""));
            if (found) await this.scanText(found.text, depth + 1, `tpl:${found.path}`);
            return;
        }
        if (command === "MACRO") {
            const key = arg.trim();
            if (!key || depth >= 10) return;
            const macro = (this.prefs.macros || []).find(m => m.name === key) || (this.prefs.macros || []).find(m => m.id === key)
                || (this.prefs.macros || []).find(m => m.name.toLowerCase() === key.toLowerCase());
            if (!macro) return;
            const sourceKey = `macro:${macro.id}`;
            if (this.activeSources.has(sourceKey)) return;
            this.activeSources.add(sourceKey);
            try {
                await this.scanSteps(macro.steps, true, [macro.id]);
            } finally {
                this.activeSources.delete(sourceKey);
            }
        }
    }
}

function defaultListValues(field: QuickAddOnePageField): string[] {
    const raw = String(field.defaultValue || "").trim();
    if (!raw) return [];
    if (field.join && field.join !== "\n") return raw.split(field.join).map(x => x.trim()).filter(Boolean);
    return raw.split(/[\n,]/).map(x => x.trim()).filter(Boolean);
}

function renderQuickAddOnePageFieldHTML(field: QuickAddOnePageField, index: number): string {
    const label = `<div class="syfe-quickadd-onepage__label"><span class="syfe-quickadd-onepage__name">${esc(field.label)}</span>${field.optional ? `<span class="syfe-quickadd-onepage__optional">可留空</span>` : ""}${field.token ? `<code class="syfe-quickadd-onepage__token">${esc(field.token)}</code>` : ""}</div>`;
    let control = "";
    const placeholder = esc(field.placeholder || "");
    if (field.type === "textarea") {
        control = `<textarea class="b3-text-field syfe-quickadd-onepage__textarea" data-fi="${index}" rows="3" placeholder="${placeholder}">${esc(field.defaultValue || "")}</textarea>`;
    } else if (field.type === "number") {
        const attrs = `${field.min !== undefined ? ` min="${field.min}"` : ""}${field.max !== undefined ? ` max="${field.max}"` : ""}${field.step !== undefined ? ` step="${field.step}"` : " step=\"any\""}`;
        control = `<input class="b3-text-field" type="number" data-fi="${index}"${attrs} value="${esc(field.defaultValue || "")}" placeholder="${placeholder}">`;
    } else if (field.type === "slider") {
        const min = field.min ?? 0;
        const max = field.max ?? 100;
        const step = field.step ?? 1;
        const def = field.defaultValue || (field.optional ? "" : String(min));
        control = `<div class="syfe-quickadd-onepage__slider">
            <input type="range" data-slider-range="${index}" min="${min}" max="${max}" step="${step}" value="${esc(def || String(min))}">
            <input class="b3-text-field" type="number" data-fi="${index}" data-slider-num="${index}" min="${min}" max="${max}" step="${step}" value="${esc(def)}" placeholder="${placeholder}">
        </div>`;
    } else if (field.type === "checkbox") {
        const checked = field.defaultValue === "true" || field.defaultValue === "1";
        control = `<label class="syfe-quickadd-onepage__check"><input type="checkbox" data-fi="${index}" ${checked ? "checked" : ""}> ${esc(field.placeholder || "勾选后为 true，否则为 false")}</label>`;
    } else if (field.type === "date") {
        control = `<input class="b3-text-field" type="text" data-fi="${index}" value="${esc(field.defaultValue || "")}" placeholder="today / tomorrow / 2026-12-25" autocomplete="off">
            <div class="syfe-quickadd-onepage__subhint">支持自然语言日期、日期别名或 YYYY-MM-DD</div>`;
    } else if (field.type === "select") {
        const options = field.options || [];
        const displays = field.displayOptions || options;
        let def = field.defaultValue || "";
        if (!options.includes(def)) def = field.optional ? "" : (options[0] || "");
        const optionHTML = [
            field.optional ? `<option value="" ${def === "" ? "selected" : ""}>（留空）</option>` : "",
            ...options.map((opt, oi) => `<option value="${esc(opt)}" ${opt === def ? "selected" : ""}>${esc(displays[oi] ?? opt)}</option>`),
        ].join("");
        control = `<select class="b3-select" data-fi="${index}">${optionHTML}</select>
            ${field.allowCustomInput ? `<input class="b3-text-field syfe-quickadd-onepage__custom" data-custom="${index}" value="${esc(!options.includes(field.defaultValue || "") ? field.defaultValue || "" : "")}" placeholder="${placeholder || "自定义输入（可留空）"}" autocomplete="off">` : ""}`;
    } else if (field.type === "multiselect") {
        const options = field.options || [];
        const displays = field.displayOptions || options;
        const defs = defaultListValues(field);
        if (options.length > 8) {
            const optionHTML = options.map((opt, oi) => `<option value="${esc(opt)}" ${defs.includes(opt) ? "selected" : ""}>${esc(displays[oi] ?? opt)}</option>`).join("");
            control = `<select class="b3-select syfe-quickadd-onepage__multiselect" multiple size="6" data-fi="${index}">${optionHTML}</select>
                ${field.allowCustomInput ? `<input class="b3-text-field syfe-quickadd-onepage__custom" data-custom="${index}" placeholder="${placeholder || "自定义值（逗号或换行分隔）"}" autocomplete="off">` : ""}`;
        } else {
            const items = options.map((opt, oi) =>
                `<label class="syfe-quickadd-onepage__choice"><input type="checkbox" data-fi="${index}" data-opt="${esc(opt)}" ${defs.includes(opt) ? "checked" : ""}> ${esc(displays[oi] ?? opt)}</label>`,
            ).join("");
            control = `<div class="syfe-quickadd-onepage__choices">${items}</div>
                ${field.allowCustomInput ? `<input class="b3-text-field syfe-quickadd-onepage__custom" data-custom="${index}" placeholder="${placeholder || "自定义值（逗号或换行分隔）"}" autocomplete="off">` : ""}`;
        }
    } else if (field.type === "file") {
        control = `<input class="b3-text-field" type="text" data-fi="${index}" value="${esc(field.defaultValue || "")}" placeholder="${placeholder || "文件路径"}" autocomplete="off">`;
    } else {
        control = `<input class="b3-text-field" type="text" data-fi="${index}" value="${esc(field.defaultValue || "")}" placeholder="${placeholder}" autocomplete="off">`;
    }
    return `<div class="syfe-quickadd-onepage__field" data-row="${index}" data-field-id="${esc(field.id)}" data-field-type="${esc(field.type)}">
        ${label}
        ${control}
        ${field.description ? `<div class="syfe-quickadd-onepage__subhint">${esc(field.description)}</div>` : ""}
        <div class="syfe-quickadd-onepage__error" data-error="${index}"></div>
    </div>`;
}

function openQuickAddOnePageModal(
    fields: QuickAddOnePageField[],
    dateAliases?: Record<string, string>,
): Promise<Record<string, string | string[]> | null> {
    return new Promise(resolve => {
        let settled = false;
        const rows = fields.map((field, index) => renderQuickAddOnePageFieldHTML(field, index)).join("");
        const dlg = new Dialog({
            title: `QuickAdd 单页输入（${fields.length} 项）`,
            width: "620px",
            height: "640px",
            content: `<div class="b3-dialog__content syfe-quickadd-onepage">
                <div class="syfe-quickadd-onepage__hint">一次填写以下全部变量，确认后按顺序执行；Esc 取消。</div>
                <div class="syfe-quickadd-onepage__fields">${rows}</div>
                <div class="syfe-quickadd-onepage__actions">
                    <button type="button" class="b3-button b3-button--outline" id="syfe-qa-onepage-cancel">取消</button>
                    <button type="button" class="b3-button" id="syfe-qa-onepage-ok">确定并执行</button>
                </div>
            </div>`,
        });
        const root = dlg.element;
        const finish = (ok: boolean, values: Record<string, string | string[]> | null = null) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(ok ? values : null);
        };
        const clearErrors = () => {
            root.querySelectorAll<HTMLElement>("[data-error]").forEach(el => { el.textContent = ""; });
            root.querySelectorAll<HTMLElement>(".syfe-quickadd-onepage__field--error").forEach(el => el.classList.remove("syfe-quickadd-onepage__field--error"));
        };
        const setError = (index: number, message: string) => {
            const el = root.querySelector<HTMLElement>(`[data-error="${index}"]`);
            if (el) el.textContent = message;
            root.querySelector<HTMLElement>(`[data-row="${index}"]`)?.classList.add("syfe-quickadd-onepage__field--error");
        };
        fields.forEach((field, index) => {
            if (field.type !== "slider") return;
            const range = root.querySelector<HTMLInputElement>(`[data-slider-range="${index}"]`);
            const num = root.querySelector<HTMLInputElement>(`[data-slider-num="${index}"]`);
            if (!range || !num) return;
            range.addEventListener("input", () => { num.value = range.value; });
            num.addEventListener("input", () => {
                const n = Number(num.value);
                if (Number.isFinite(n)) range.value = String(n);
            });
        });
        const collect = (): Record<string, string | string[]> | null => {
            clearErrors();
            const out: Record<string, string | string[]> = {};
            let valid = true;
            for (let index = 0; index < fields.length; index++) {
                const field = fields[index];
                const row = root.querySelector<HTMLElement>(`[data-row="${index}"]`);
                const customEl = root.querySelector<HTMLInputElement>(`[data-custom="${index}"]`);
                let value: string | string[] = "";
                if (field.type === "checkbox") {
                    const el = row?.querySelector<HTMLInputElement>(`[data-fi="${index}"]`);
                    value = el?.checked ? "true" : "false";
                } else if (field.type === "multiselect") {
                    const list: string[] = [];
                    const selectEl = row?.querySelector<HTMLSelectElement>(`select[data-fi="${index}"]`);
                    if (selectEl) {
                        for (const opt of Array.from(selectEl.options)) if (opt.selected && opt.value) list.push(opt.value);
                    } else {
                        row?.querySelectorAll<HTMLInputElement>(`input[type="checkbox"][data-fi="${index}"]`).forEach(el => {
                            if (el.checked) list.push(el.dataset.opt || "");
                        });
                    }
                    if (customEl?.value.trim()) {
                        list.push(...customEl.value.split(/[\r\n,]/).map(x => x.trim()).filter(Boolean));
                    }
                    value = list.filter(Boolean);
                    if (!field.optional && !(value as string[]).length) {
                        setError(index, "请至少选择或填写一项");
                        valid = false;
                        continue;
                    }
                } else if (field.type === "select") {
                    const sel = row?.querySelector<HTMLSelectElement>(`select[data-fi="${index}"]`);
                    const custom = customEl?.value.trim() || "";
                    value = custom || sel?.value || "";
                    if (!field.optional && !value) {
                        setError(index, "请选择一项");
                        valid = false;
                        continue;
                    }
                } else if (field.type === "date") {
                    const el = row?.querySelector<HTMLInputElement>(`input[data-fi="${index}"]`);
                    const raw = el?.value.trim() || "";
                    if (!raw) {
                        if (!field.optional) {
                            setError(index, "请填写日期");
                            valid = false;
                            continue;
                        }
                        value = "";
                    } else {
                        const parsed = parseQuickAddDefaultDate(raw, new Date(), dateAliases);
                        if (!parsed) {
                            setError(index, "无法解析日期，请使用 today / tomorrow / YYYY-MM-DD 等");
                            valid = false;
                            continue;
                        }
                        value = formatLocalIsoDay(parsed);
                    }
                } else if (field.type === "number" || field.type === "slider") {
                    const el = root.querySelector<HTMLInputElement>(`[data-fi="${index}"]`);
                    const raw = el?.value.trim() || "";
                    if (!raw) {
                        if (!field.optional) {
                            setError(index, "请填写数字");
                            valid = false;
                            continue;
                        }
                        value = "";
                    } else {
                        let n = Number(raw);
                        if (!Number.isFinite(n)) {
                            setError(index, "请输入有效数字");
                            valid = false;
                            continue;
                        }
                        if (field.min !== undefined) n = Math.max(field.min, n);
                        if (field.max !== undefined) n = Math.min(field.max, n);
                        if (field.step !== undefined && field.step > 0) {
                            const base = field.min ?? 0;
                            n = base + Math.round((n - base) / field.step) * field.step;
                            if (field.min !== undefined) n = Math.max(field.min, n);
                            if (field.max !== undefined) n = Math.min(field.max, n);
                        }
                        value = String(n);
                        if (el) el.value = value;
                        if (field.type === "slider") {
                            const range = root.querySelector<HTMLInputElement>(`[data-slider-range="${index}"]`);
                            if (range) range.value = value;
                        }
                    }
                } else {
                    const el = row?.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-fi="${index}"]`);
                    value = el?.value ?? "";
                }
                out[field.id] = value;
            }
            return valid ? out : null;
        };
        root.querySelector("#syfe-qa-onepage-ok")?.addEventListener("click", () => {
            const values = collect();
            if (values) finish(true, values);
        });
        root.querySelector("#syfe-qa-onepage-cancel")?.addEventListener("click", () => finish(false));
        root.addEventListener("keydown", (ev) => {
            if ((ev as KeyboardEvent).key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                finish(false);
            }
        });
        const origDestroy = dlg.destroy?.bind(dlg);
        if (origDestroy) {
            (dlg as any).destroy = () => {
                if (!settled) { settled = true; resolve(null); }
                origDestroy();
            };
        }
        window.setTimeout(() => {
            const first = root.querySelector<HTMLElement>("input:not([type=checkbox]), textarea, select");
            first?.focus();
        }, 30);
    });
}

function applyQuickAddOnePageValues(
    fields: QuickAddOnePageField[],
    rawValues: Record<string, string | string[]>,
    dateAliases?: Record<string, string>,
): Map<string, string> {
    const out = new Map<string, string>();
    for (const field of fields) {
        const raw = rawValues[field.id];
        let value = "";
        if (field.process === "file") {
            const list = Array.isArray(raw) ? raw.map(x => String(x)) : (raw ? [String(raw)] : []);
            const flagSet = new Set(field.flags || []);
            if (field.multi) flagSet.add("multi");
            value = convertQuickAddFileSelections(list, {join: field.join || (field.multi ? "\n" : "")}, flagSet);
        } else if (field.process === "date") {
            const rawText = Array.isArray(raw) ? raw.join(",") : String(raw ?? "").trim();
            if (rawText) {
                const d = parseQuickAddDefaultDate(rawText, new Date(), dateAliases);
                if (d) {
                    value = formatMomentDate(field.dateFormat || "YYYY-MM-DD", d);
                    if (field.caseStyle) value = applyQuickAddCase(value, field.caseStyle);
                }
            }
        } else {
            value = Array.isArray(raw) ? raw.join(field.join || (field.multi ? "\n" : "")) : String(raw ?? "");
            if (field.process !== "field") {
                if (field.trim) value = value.trim();
                if (field.caseStyle) value = applyQuickAddCase(value, field.caseStyle);
            }
        }
        out.set(field.id, value);
    }
    return out;
}

/** 收集文本里的 QuickAdd 单页输入字段（模板/文本模式与测试共用）。 */
export async function collectQuickAddOnePageFields(
    prefs: QuickAddPrefs,
    opts: {
        texts?: string[];
        steps?: QuickAddStep[];
        inheritedEnabled?: boolean;
        title?: string;
        activeText?: string;
        activePath?: string;
        templateFolder?: string;
        existingVars?: Map<string, string>;
    } = {},
): Promise<QuickAddOnePageField[]> {
    const scanner = new QuickAddOnePageScanner(prefs, {
        title: opts.title,
        activeText: opts.activeText,
        activePath: opts.activePath,
        templateFolder: opts.templateFolder ?? prefs.templateFolder,
        dateAliases: prefs.dateAliases || DEFAULT_QUICKADD_DATE_ALIASES,
        existingVars: opts.existingVars,
    });
    if (opts.steps) await scanner.scanSteps(opts.steps, opts.inheritedEnabled ?? prefs.onePageInputEnabled === true);
    for (const text of opts.texts || []) await scanner.scanText(String(text || ""));
    return scanner.fields;
}

/** 执行单页 preflight：有交互字段时弹一次表单并把结果写入共享变量表；取消时抛错。 */
export async function preflightQuickAddOnePage(
    prefs: QuickAddPrefs,
    vars: Map<string, string>,
    opts: {
        texts?: string[];
        steps?: QuickAddStep[];
        inheritedEnabled?: boolean;
        title?: string;
        activeText?: string;
        activePath?: string;
        templateFolder?: string;
    } = {},
): Promise<boolean> {
    const enabledBySetting = opts.inheritedEnabled ?? prefs.onePageInputEnabled === true;
    const hasAlwaysStep = (opts.steps || []).some(step => step.onePageInput === "always");
    if (!enabledBySetting && !hasAlwaysStep) return false;
    const fields = await collectQuickAddOnePageFields(prefs, {
        texts: opts.texts,
        steps: opts.steps,
        inheritedEnabled: enabledBySetting,
        title: opts.title,
        activeText: opts.activeText,
        activePath: opts.activePath,
        templateFolder: opts.templateFolder ?? prefs.templateFolder,
        existingVars: vars,
    });
    if (!fields.length) return false;
    const aliases = prefs.dateAliases || DEFAULT_QUICKADD_DATE_ALIASES;
    const rawValues = await openQuickAddOnePageModal(fields, aliases);
    if (!rawValues) throw new Error("用户取消了输入");
    const processed = applyQuickAddOnePageValues(fields, rawValues, aliases);
    for (const [id, value] of processed) vars.set(id, value);
    return true;
}

function quickAddFrontmatterField(text: string, key: string): string {
    const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text || ""));
    if (!m) return "";
    const lineRe = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*(.*)$`, "m");
    const found = lineRe.exec(m[1]);
    if (!found) return "";
    let val = found[1].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (val.startsWith("[") && val.endsWith("]")) {
        return val.slice(1, -1).split(",").map(x => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean).join(", ");
    }
    return val;
}

function normalizeQuickAddFileFolder(folderArg: string): string {
    let folder = folderArg.trim();
    if (!folder) folder = "/data";
    else if (!folder.startsWith("/data/") && folder !== "/data") folder = joinPath("/data", folder.replace(/^\/+/, ""));
    return normalizePath(folder);
}

async function collectQuickAddFileLabels(folderArg: string): Promise<string[]> {
    const folder = normalizeQuickAddFileFolder(folderArg);
    const out: {path: string; name: string; size: number; updated: string}[] = [];
    try { await walkFiles(folder, out, {maxDirs: 200, maxFiles: 1200, exts: new Set([".md"])}); } catch { /* ignore */ }
    return out.filter(f => !f.path.includes("/.siyuan/")).map(f => f.path.replace(/^\/data\/?/, ""));
}

function convertQuickAddFileSelections(
    picked: string | string[],
    mods: Record<string, string>,
    flags: Set<string>,
): string {
    const list = Array.isArray(picked) ? picked : [picked];
    const converted = list.filter(p => String(p ?? "").trim() !== "").map((p: string) => {
        const raw = String(p).trim();
        const norm = normalizePath(raw.startsWith("/data/") ? raw : joinPath("/data", raw.replace(/^\/+/, "")));
        if (flags.has("link")) {
            const name = basename(norm).replace(/\.md$/i, "");
            return flags.has("alias") ? `[[${norm.replace(/^\/data\/?/, "")}|${name}]]` : `[[${norm.replace(/^\/data\/?/, "")}]]`;
        }
        if (flags.has("path")) return norm.replace(/^\/data\/?/, "");
        return norm;
    });
    return converted.join(mods.join || (flags.has("multi") ? "\n" : ""));
}

/** QuickAdd 上游格式变量异步解析：支持 DATE/TIME/VDATE/VALUE/RANDOM/FIELD/SELECTION/CLIPBOARD/FILE 及修饰符。 */
export async function expandQuickAddVarsAsync(text: string, ctx: QuickAddFormatContext = {}): Promise<string> {
    const now = new Date();
    const variables = ctx.variables || new Map<string, string>();
    if (!ctx.variables) ctx.variables = variables;
    const title = ctx.title ?? "";
    const activePath = ctx.activePath || "";
    const activeName = activePath ? basename(activePath) : "";
    const activeTitle = activeName ? activeName.replace(/\.[^.]+$/, "") : "";
    const rawText = ctx.activeText ?? "";
    const selection = ctx.selection ?? (ctx.plugin ? getVisibleMarkdownSelection(ctx.plugin) : "");
    let globalVariables = ctx.globalVariables;
    let dateAliases = ctx.dateAliases;
    let templateFolder = ctx.templateFolder;
    let macros = ctx.macros;
    let fallbackPrefs: QuickAddPrefs | null = null;
    if (ctx.plugin && (globalVariables === undefined || dateAliases === undefined || macros === undefined || templateFolder === undefined)) {
        try {
            fallbackPrefs = await loadPrefs(ctx.plugin);
            if (globalVariables === undefined) globalVariables = fallbackPrefs.globalVariables || {};
            if (dateAliases === undefined) dateAliases = fallbackPrefs.dateAliases || DEFAULT_QUICKADD_DATE_ALIASES;
            if (macros === undefined) macros = fallbackPrefs.macros || [];
            if (templateFolder === undefined) templateFolder = fallbackPrefs.templateFolder || "";
        } catch { /* ignore */ }
    }
    globalVariables = globalVariables || {};
    dateAliases = dateAliases || DEFAULT_QUICKADD_DATE_ALIASES;
    macros = macros || [];
    const expandStack = ctx._stack || [];
    const makeChildCtx = (extraStack: string): QuickAddFormatContext => ({
        ...ctx,
        globalVariables,
        dateAliases,
        templateFolder,
        macros,
        _stack: [...expandStack, extraStack],
    });
    let clipboard = ctx.clipboard;
    const readClipboard = async () => {
        if (clipboard !== undefined) return clipboard ?? "";
        try { clipboard = await (navigator.clipboard?.readText?.() ?? ""); }
        catch { clipboard = ""; }
        return clipboard ?? "";
    };
    const resolveValueToken = async (spec: string, mods: Record<string, string>, flags: Set<string>, tokenKey = ""): Promise<string> => {
        const label = mods.label || spec || "输入值";
        const optional = flags.has("optional");
        const cacheKey = mods.name || spec || (tokenKey ? `__VALUE__:${tokenKey}` : "__VALUE__");
        const hadCached = cacheKey ? variables.has(cacheKey) : false;
        if (hadCached) {
            return variables.get(cacheKey) || "";
        }
        let value: string | null = null;
        if (spec.includes(",")) {
            const options = splitTopLevelComma(spec);
            const result = await openQuickAddChoiceModal(label, options, {
                custom: flags.has("custom") || flags.has("other"),
                multi: flags.has("multi"),
                defaultValue: mods.default,
                placeholder: mods.custom || "自定义输入（可留空）",
            });
            if (result == null) {
                if (optional) value = "";
                else throw new Error("用户取消了输入");
            } else value = Array.isArray(result) ? result.join(mods.join || "\n") : result;
        } else {
            const inputValue = await openQuickAddPromptModal(label, mods.default || "", flags.has("multiline"));
            if (inputValue == null) {
                if (optional) value = "";
                else throw new Error("用户取消了输入");
            } else value = inputValue;
        }
        let v = String(value ?? "");
        if (flags.has("trim")) v = v.trim();
        if (mods.case) v = applyQuickAddCase(v, mods.case);
        const canPersist = !!mods.name || (!!spec && !spec.includes(","));
        if (cacheKey && v !== "" && (hadCached || canPersist)) variables.set(cacheKey, v);
        return v;
    };
    const resolveFileToken = async (folderArg: string, mods: Record<string, string>, flags: Set<string>): Promise<string> => {
        const cacheKey = mods.name || `FILE:${folderArg.trim()}`;
        if (variables.has(cacheKey)) return variables.get(cacheKey) || "";
        const labels = await collectQuickAddFileLabels(folderArg);
        if (!labels.length) return "";
        const picked: any = await openQuickAddChoiceModal("选择文件", labels, {
            custom: flags.has("custom"),
            multi: flags.has("multi"),
            defaultValue: mods.default,
            placeholder: "自定义路径",
        });
        if (picked == null) {
            if (flags.has("optional")) return "";
            throw new Error("用户取消了选择");
        }
        return convertQuickAddFileSelections(picked, mods, flags);
    };
    const resolveToken = async (inner: string): Promise<string> => {
        const chunks = splitQuickAddModifiers(inner);
        const headRaw = (chunks.shift() || "").trim();
        if (!headRaw) return "";
        const colon = headRaw.indexOf(":");
        const commandRaw = colon >= 0 ? headRaw.slice(0, colon).trim() : headRaw.trim();
        let arg = colon >= 0 ? headRaw.slice(colon + 1) : "";
        const command = commandRaw.toUpperCase();
        const mods: Record<string, string> = {};
        const flags = new Set<string>();
        for (const mod of chunks) {
            const t = mod.trim();
            if (!t) continue;
            const ci = t.indexOf(":");
            if (ci >= 0) mods[t.slice(0, ci).trim().toLowerCase()] = t.slice(ci + 1).trim();
            else flags.add(t.toLowerCase());
        }
        if (command === "DATE" || command === "TIME" || command === "NOW") {
            let d = new Date(now.getTime());
            if (flags.has("utc")) {
                d = new Date(d.getTime() + d.getTimezoneOffset() * 60000);
            } else if (flags.has("local")) {
                // 本地时间（默认）
            }
            if (mods.startof) d = startOfQuickAddPeriod(d, mods.startof);
            if (mods.endof) d = endOfQuickAddPeriod(d, mods.endof);
            if (mods.offset) {
                const om = /^([+-]?\d+(?:\.\d+)?)\s*(y|year|years|M|month|months|w|week|weeks|d|day|days|h|hour|hours|m|minute|minutes|s|second|seconds)?$/.exec(mods.offset.trim());
                if (om) {
                    const n = Number(om[1]);
                    const unit = (om[2] || "d").toLowerCase();
                    if (unit.startsWith("y")) d.setFullYear(d.getFullYear() + n);
                    else if (unit.startsWith("mo") || unit === "m" && mods.offset.includes("month")) d.setMonth(d.getMonth() + n);
                    else if (unit === "m") d.setMinutes(d.getMinutes() + n);
                    else if (unit.startsWith("w")) d.setDate(d.getDate() + n * 7);
                    else if (unit.startsWith("d")) d.setDate(d.getDate() + n);
                    else if (unit.startsWith("h")) d.setHours(d.getHours() + n);
                    else if (unit.startsWith("s")) d.setSeconds(d.getSeconds() + n);
                }
            }
            const fmt = arg || (command === "TIME" ? "HH:mm" : "YYYY-MM-DD");
            let value = formatMomentDate(fmt, d);
            if (mods.case) value = applyQuickAddCase(value, mods.case);
            return value;
        }
        if (command === "DAILY" || command === "WEEKLY" || command === "MONTHLY" || command === "QUARTERLY" || command === "YEARLY") {
            const d = new Date(now.getTime());
            const defaults: Record<string, string> = {
                DAILY: "YYYY-MM-DD",
                WEEKLY: "GGGG-[W]WW",
                MONTHLY: "YYYY-MM",
                QUARTERLY: "YYYY-[Q]Q",
                YEARLY: "YYYY",
            };
            let value = formatMomentDate(arg || defaults[command], d);
            if (mods.case) value = applyQuickAddCase(value, mods.case);
            return value;
        }
        if (command === "YESTERDAY" || command === "TOMORROW") {
            const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (command === "TOMORROW" ? 1 : -1));
            return formatMomentDate(arg || "YYYY-MM-DD", d);
        }
        if (command === "GLOBAL_VAR") {
            const name = arg.trim();
            if (!name) return "";
            const key = Object.prototype.hasOwnProperty.call(globalVariables, name)
                ? name
                : Object.keys(globalVariables).find(k => k.toLowerCase() === name.toLowerCase()) || "";
            if (!key) return `{{${inner}}}`;
            const stackKey = `gv:${key}`;
            if (expandStack.includes(stackKey) || expandStack.length >= 10) {
                return `[QuickAdd: global variable cycle detected at "${name}"]`;
            }
            const rawValue = String(globalVariables[key] ?? "");
            const expanded = await expandQuickAddVarsAsync(rawValue, makeChildCtx(stackKey));
            return mods.case ? applyQuickAddCase(expanded, mods.case) : expanded;
        }
        if (command === "TEMPLATE") {
            const rel = arg.trim();
            if (!rel) return "";
            const candidates: string[] = [];
            if (/^\/data\//.test(rel)) candidates.push(normalizePath(rel));
            else {
                if (templateFolder) candidates.push(normalizePath(joinPath(normalizePath(templateFolder), rel)));
                candidates.push(normalizePath(joinPath("/data", rel)));
            }
            let rawTpl = "";
            let resolved = "";
            for (const candidate of candidates) {
                try {
                    const data = await readTextFile(candidate);
                    if (data === undefined || data === null || /^\s*\{\s*"code"\s*:\s*404\b/.test(String(data))) continue;
                    rawTpl = String(data);
                    resolved = candidate;
                    break;
                } catch { /* try next */ }
            }
            if (!resolved) return `[QuickAdd: template not found: ${rel}]`;
            const stackKey = `tpl:${resolved}`;
            if (expandStack.includes(stackKey) || expandStack.length >= 10) {
                return `[QuickAdd: template inclusion cycle detected at "${rel}"]`;
            }
            const expanded = await expandQuickAddVarsAsync(rawTpl, makeChildCtx(stackKey));
            return mods.case ? applyQuickAddCase(expanded, mods.case) : expanded;
        }
        if (command === "MACRO") {
            const key = arg.trim();
            if (!key) return "";
            const macro = macros.find(m => m.name === key) || macros.find(m => m.id === key)
                || macros.find(m => m.name.toLowerCase() === key.toLowerCase());
            if (!macro || !ctx.plugin) return `{{${inner}}}`;
            const stackKey = `macro:${macro.id}`;
            if (expandStack.includes(stackKey)) return `[QuickAdd: macro recursion detected at "${macro.name}"]`;
            if (expandStack.length >= 10) return `[QuickAdd: macro expansion depth exceeded at "${macro.name}"]`;
            const prefsForMacro: QuickAddPrefs = fallbackPrefs || {
                macros,
                globalVariables,
                dateAliases,
                templateFolder,
            };
            const macroAncestors = expandStack.filter(s => s.startsWith("macro:")).map(s => s.slice(6));
            const sub = await runQuickAddStepsInternal(ctx.plugin, macro.steps, prefsForMacro, undefined, {
                vars: variables,
                macroStack: [...macroAncestors, macro.id],
            });
            if (!sub.ok) throw new Error(sub.error || `宏「${macro.name}」执行失败`);
            return "";
        }
        if (command === "MVALUE") {
            const v = variables.get("MVALUE") || "";
            return mods.case ? applyQuickAddCase(v, mods.case) : v;
        }
        if (command === "PROPERTY") {
            const key = arg.trim() || "PROPERTY";
            let value = variables.get(key) || "";
            if (!value && rawText) value = quickAddFrontmatterField(rawText, key);
            if (mods.case) value = applyQuickAddCase(value, mods.case);
            return value;
        }
        if (command === "VALUE") {
            if (arg.startsWith("date:") && !flags.has("text")) {
                // QuickAdd 旧写法 {{VALUE:date:format}}
                const fmt = arg.slice(5).trim() || "YYYY-MM-DD";
                return formatMomentDate(fmt, now);
            }
            if (arg.startsWith("time:")) {
                const fmt = arg.slice(5).trim() || "HH:mm";
                return formatMomentDate(fmt, now);
            }
            // 无参数：直接弹输入；带值：变量名或选项列表，由 resolveValueToken 判断逗号
            let spec = arg.trim();
            if (!spec && !flags.has("label")) spec = "";
            return resolveValueToken(spec, mods, flags, inner);
        }
        if (command === "VDATE" || command === "DATE_VARIABLE") {
            const comma = arg.indexOf(",");
            const varName = (comma >= 0 ? arg.slice(0, comma) : arg).trim() || "date";
            const fmt = (comma >= 0 ? arg.slice(comma + 1) : "").trim() || "YYYY-MM-DD";
            const cacheKey = mods.name || varName;
            if (variables.has(cacheKey)) return variables.get(cacheKey) || "";
            let defaultDate: Date | null = null;
            if (flags.has("today")) defaultDate = new Date(now.getTime());
            else if (mods.default) defaultDate = parseQuickAddDefaultDate(mods.default, now, dateAliases) || new Date(now.getTime());
            else defaultDate = new Date(now.getTime());
            const picked = await openQuickAddDateModal(mods.label || varName, defaultDate, flags.has("optional"));
            if (picked === null) {
                if (flags.has("optional")) return "";
                throw new Error("用户取消了日期选择");
            }
            let value = picked ? formatMomentDate(fmt, picked) : "";
            if (mods.case) value = applyQuickAddCase(value, mods.case);
            if (value) variables.set(cacheKey, value);
            return value;
        }
        if (command === "RANDOM") {
            const spec = arg.trim();
            if (spec.includes(",")) {
                const [a, b] = spec.split(",").map(x => Number(x.trim()));
                const min = Number.isFinite(a) ? a : 0;
                const max = Number.isFinite(b) && b >= min ? b : min + 100;
                return String(Math.floor(Math.random() * (max - min + 1)) + min);
            }
            const digits = Math.max(1, Math.min(18, Number(spec) || 6));
            let out = String(Math.floor(Math.random() * 9) + 1);
            for (let i = 1; i < digits; i++) out += String(Math.floor(Math.random() * 10));
            return out;
        }
        if (command === "FIELD") {
            const key = (arg || mods.key || "").trim();
            if (!key) return "";
            let value = quickAddFrontmatterField(rawText, key);
            if (flags.has("custom") && !value) {
                const fieldMods = {...mods};
                delete fieldMods.case;
                const fieldFlags = new Set(flags);
                fieldFlags.delete("trim");
                value = await resolveValueToken(key, {label: key, ...fieldMods, name: mods.name || key}, fieldFlags);
            }
            if (flags.has("trim")) value = value.trim();
            if (mods.case) value = applyQuickAddCase(value, mods.case);
            return value;
        }
        if (command === "SELECTION" || command === "SELECTED") {
            let value = selection;
            if (flags.has("trim")) value = value.trim();
            if (mods.case) value = applyQuickAddCase(value, mods.case);
            return value;
        }
        if (command === "CLIPBOARD") {
            let value = await readClipboard();
            if (flags.has("trim")) value = value.trim();
            if (mods.case) value = applyQuickAddCase(value, mods.case);
            return value;
        }
        if (command === "TITLE") {
            let value = title || activeTitle || "Untitled";
            if (mods.case) value = applyQuickAddCase(value, mods.case);
            return value;
        }
        if (command === "NAME") {
            let value = title || activeTitle || "Untitled";
            if (mods.case) value = applyQuickAddCase(value, mods.case);
            return value;
        }
        if (command === "FILE" || command === "FILEPATH") {
            if (command === "FILEPATH" && !arg.trim()) return activePath.replace(/^\/data\/?/, "");
            return resolveFileToken(arg, mods, flags);
        }
        if (command === "FILENAMECURRENT" || command === "FILENAME") {
            return activeName || title;
        }
        if (command === "FOLDERCURRENT" || command === "FOLDER") {
            const folder = dirname(activePath || "");
            return folder.replace(/^\/data\/?/, "");
        }
        if (command === "LINKCURRENT" || command === "LINK") {
            const target = activePath ? activePath.replace(/^\/data\/?/, "") : (title || activeTitle);
            const name = basename(target || "").replace(/\.md$/i, "");
            return `[[${target || name}${name && target ? `|${name}` : ""}]]`;
        }
        if (command === "CURSOR") return "\uE000SYFE_CURSOR\uE000";
        // 小写 date/time/datetime/title 兼容旧 quickadd 模板
        if (command === "DATETIME") return `${todayKey(now)} ${timeKey(now)}`;
        return `{{${inner}}}`;
    };
    const input = String(text || "");
    const tokenRe = /\{\{\s*([^{}]+?)\s*\}\}/g;
    let out = "";
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(input))) {
        out += input.slice(last, m.index);
        const inner = m[1];
        const head = (splitQuickAddModifiers(inner)[0] || "").trim();
        const cmd = (head.includes(":") ? head.slice(0, head.indexOf(":")).trim() : head).toUpperCase();
        if (cmd === "TITLE" && !head.includes(":")) {
            out += title;
        } else if (cmd === "DATE" && !head.includes(":")) {
            out += todayKey(now);
        } else if (cmd === "TIME" && !head.includes(":")) {
            out += timeKey(now);
        } else if (cmd === "DATETIME" && !head.includes(":")) {
            out += `${todayKey(now)} ${timeKey(now)}`;
        } else {
            try {
                out += await resolveToken(inner);
            } catch (e) {
                if ((e as Error)?.message?.includes("取消")) throw e;
                out += m[0];
            }
        }
        last = tokenRe.lastIndex;
    }
    out += input.slice(last);
    return out;
}

async function loadPrefs(plugin: Plugin | any): Promise<QuickAddPrefs> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const data = parseStoredData(raw);
        return normalizeQuickAddPrefs(data && typeof data === "object" ? data : {});
    } catch {
        return {};
    }
}

/** 命令面板等外部入口：读取快速添加已保存的宏 / 组合选择与配置。 */
export async function loadQuickAddPrefs(plugin: Plugin | any): Promise<QuickAddPrefs> {
    return loadPrefs(plugin);
}

export interface QuickAddPackageItem {
    kind: "macro" | "multi";
    choice: any;
    pathHint: string[];
    parentChoiceId: string | null;
}

export interface QuickAddPackage {
    schemaVersion: number;
    quickAddVersion: string;
    createdAt: string;
    rootChoiceIds: string[];
    choices: QuickAddPackageItem[];
    assets: any[];
    globalVariables: Record<string, string>;
    dateAliases: Record<string, string>;
    onePageInputEnabled?: boolean;
}

/** 把当前快速添加配置打包成可移植的 `.quickadd.json` 包（宏/组合选择/全局变量/日期别名）。 */
export function buildQuickAddPackage(prefs: QuickAddPrefs, quickAddVersion = ""): QuickAddPackage {
    const choices: QuickAddPackageItem[] = [];
    const rootChoiceIds: string[] = [];
    for (const macro of prefs.macros || []) {
        choices.push({kind: "macro", choice: JSON.parse(JSON.stringify(macro)), pathHint: ["macros", macro.name], parentChoiceId: null});
        rootChoiceIds.push(macro.id);
    }
    for (const multi of prefs.multiChoices || []) {
        choices.push({kind: "multi", choice: JSON.parse(JSON.stringify(multi)), pathHint: ["multiChoices", multi.name], parentChoiceId: null});
        rootChoiceIds.push(multi.id);
    }
    const customAliases: Record<string, string> = {};
    for (const [k, v] of Object.entries(prefs.dateAliases || {})) {
        if (DEFAULT_QUICKADD_DATE_ALIASES[k] !== v) customAliases[k] = v;
    }
    return {
        schemaVersion: 1,
        quickAddVersion,
        createdAt: new Date().toISOString(),
        rootChoiceIds,
        choices,
        assets: [],
        globalVariables: {...(prefs.globalVariables || {})},
        dateAliases: customAliases,
        onePageInputEnabled: prefs.onePageInputEnabled === true,
    };
}

/** 校验并解析快速添加包；非法 JSON/结构/重复 id 抛出明确错误。 */
export function parseQuickAddPackage(input: string | QuickAddPackage): QuickAddPackage {
    let pkg: any;
    if (typeof input === "string") {
        try {
            pkg = JSON.parse(input);
        } catch (e) {
            throw new Error(`包内容不是有效 JSON：${(e as Error)?.message || e}`);
        }
    } else {
        pkg = input;
    }
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error("不是有效的 QuickAdd 包");
    if (!Number.isInteger(pkg.schemaVersion) || pkg.schemaVersion < 1) throw new Error("包缺少有效的 schemaVersion");
    if (pkg.schemaVersion > 1) throw new Error(`包 schemaVersion ${pkg.schemaVersion} 高于当前支持的版本（1）`);
    if (!Array.isArray(pkg.choices)) throw new Error("包缺少 choices 数组");
    const seen = new Set<string>();
    const choices: QuickAddPackageItem[] = [];
    for (const raw of pkg.choices) {
        if (!raw || typeof raw !== "object") throw new Error("包内包含无效的 choice 条目");
        const kind = raw.kind;
        if (kind !== "macro" && kind !== "multi") throw new Error(`不支持的 choice 类型：${String(kind)}`);
        const choice = raw.choice;
        if (!choice || typeof choice !== "object" || typeof choice.id !== "string" || !choice.id) {
            throw new Error("包内 choice 缺少 id");
        }
        if (seen.has(choice.id)) throw new Error(`包内存在重复的 choice id：${choice.id}`);
        seen.add(choice.id);
        choices.push({
            kind,
            choice,
            pathHint: Array.isArray(raw.pathHint) ? raw.pathHint.map((x: any) => String(x)) : [],
            parentChoiceId: typeof raw.parentChoiceId === "string" ? raw.parentChoiceId : null,
        });
    }
    const rootChoiceIds = Array.isArray(pkg.rootChoiceIds)
        ? pkg.rootChoiceIds.map((x: any) => String(x)).filter((id: string) => seen.has(id))
        : [];
    const assets = Array.isArray(pkg.assets) ? pkg.assets : [];
    return {
        schemaVersion: pkg.schemaVersion,
        quickAddVersion: String(pkg.quickAddVersion || ""),
        createdAt: String(pkg.createdAt || new Date().toISOString()),
        rootChoiceIds,
        choices,
        assets,
        globalVariables: parseQuickAddKeyValueLines(pkg.globalVariables, false),
        dateAliases: parseQuickAddKeyValueLines(pkg.dateAliases, true),
        onePageInputEnabled: typeof pkg.onePageInputEnabled === "boolean" ? pkg.onePageInputEnabled : undefined,
    };
}

export interface QuickAddPackageMergeResult {
    prefs: QuickAddPrefs;
    macrosAdded: number;
    macrosUpdated: number;
    multisAdded: number;
    multisUpdated: number;
    globalVariables: number;
    dateAliases: number;
}

/** 按 id 合并包内容：同 id 覆盖，新 id 追加；全局变量与日期别名按名称覆盖。 */
export function mergeQuickAddPackage(prefs: QuickAddPrefs, pkgInput: string | QuickAddPackage): QuickAddPackageMergeResult {
    const pkg = typeof pkgInput === "string" ? parseQuickAddPackage(pkgInput) : pkgInput;
    const macros = (prefs.macros || []).slice();
    const multis = (prefs.multiChoices || []).slice();
    const globalVariables = {...(prefs.globalVariables || {})};
    const dateAliases: Record<string, string> = {...DEFAULT_QUICKADD_DATE_ALIASES, ...(prefs.dateAliases || {})};
    let macrosAdded = 0, macrosUpdated = 0, multisAdded = 0, multisUpdated = 0;
    for (const item of pkg.choices) {
        if (item.kind === "macro") {
            const macro: QuickAddMacro = {
                id: String(item.choice.id),
                name: String(item.choice.name || "未命名宏"),
                steps: normalizeSteps(item.choice.steps),
            };
            const idx = macros.findIndex(m => m.id === macro.id);
            if (idx >= 0) { macros[idx] = macro; macrosUpdated++; }
            else { macros.push(macro); macrosAdded++; }
        } else {
            const multi: QuickAddMultiChoice = {
                id: String(item.choice.id),
                name: String(item.choice.name || "未命名组合"),
                options: Array.isArray(item.choice.options)
                    ? item.choice.options.filter((o: any) => o && typeof o === "object").map((o: any) => ({
                        id: typeof o.id === "string" && o.id ? o.id : newId("option"),
                        label: String(o.label || "选项"),
                        steps: normalizeSteps(o.steps),
                    }))
                    : [],
            };
            const idx = multis.findIndex(m => m.id === multi.id);
            if (idx >= 0) { multis[idx] = multi; multisUpdated++; }
            else { multis.push(multi); multisAdded++; }
        }
    }
    let globalVariablesCount = 0;
    for (const [k, v] of Object.entries(pkg.globalVariables)) {
        if (!k) continue;
        globalVariables[k] = v;
        globalVariablesCount++;
    }
    let dateAliasesCount = 0;
    for (const [k, v] of Object.entries(pkg.dateAliases)) {
        if (!k || !v) continue;
        dateAliases[k.toLowerCase()] = v;
        dateAliasesCount++;
    }
    return {
        prefs: {
            ...prefs,
            macros,
            multiChoices: multis,
            globalVariables,
            dateAliases,
            onePageInputEnabled: typeof pkg.onePageInputEnabled === "boolean" ? pkg.onePageInputEnabled : prefs.onePageInputEnabled,
        },
        macrosAdded,
        macrosUpdated,
        multisAdded,
        multisUpdated,
        globalVariables: globalVariablesCount,
        dateAliases: dateAliasesCount,
    };
}

/** 导出包并写入 `/data/QuickAdd Packages/quickadd-package-<时间>.quickadd.json`。 */
export async function exportQuickAddPackageToFile(prefs: QuickAddPrefs, quickAddVersion = ""): Promise<{path: string; pkg: QuickAddPackage; json: string}> {
    const pkg = buildQuickAddPackage(prefs, quickAddVersion);
    const json = JSON.stringify(pkg, null, 2);
    const folder = "/data/QuickAdd Packages";
    await ensureFolder(folder);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const path = joinPath(folder, `quickadd-package-${stamp}.quickadd.json`);
    await writeFile(path, json);
    return {path, pkg, json};
}

async function savePrefs(plugin: Plugin | any, prefs: QuickAddPrefs): Promise<void> {
    try {
        await plugin.saveData(STORAGE_KEY, JSON.stringify(prefs));
    } catch {
        // 偏好保存失败不阻断本次添加
    }
}

async function ensureFolder(path: string): Promise<void> {
    try {
        await mkdir(path);
    } catch {
        // 已存在时内核可能返回错误，交给后续 writeFile 判断
    }
}

async function appendContent(path: string, content: string, prepend: boolean, createHeader = ""): Promise<void> {
    let existing = "";
    try {
        existing = await readTextFile(path);
    } catch {
        existing = "";
    }
    // 思源 /api/file/getFile 对不存在的文件返回 HTTP 200 + {"code":404,...} 文本
    if (/^\s*\{\s*"code"\s*:\s*404\b/.test(existing)) existing = "";
    const block = content.trim();
    if (!block) return;
    let next = "";
    if (!existing.trim()) {
        next = `${createHeader}${block}\n`;
    } else if (prepend) {
        const m = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(existing);
        if (m) next = `${m[0]}\n${block}\n\n${existing.slice(m[0].length).replace(/^\n+/, "")}`;
        else next = `${block}\n\n${existing}`;
    } else {
        next = `${existing.replace(/\s+$/, "")}\n\n${block}\n`;
    }
    const dir = dirname(path);
    if (dir && /^\/data\//.test(path)) await ensureFolder(dir);
    await writeFile(path, next);
}

export interface QuickAddRunResult {
    summary: string;
    createdPath?: string;
}

/** 读取当前可见 Canvas 页签里选中的节点（只返回唯一选中节点；用于捕获到 Canvas 节点）。 */
function activeQuickAddCanvasSelection(): {path: string; nodeId: string; count: number} | null {
    try {
        const tabs = Array.from(document.querySelectorAll<HTMLElement>(".syfe-canvas-tab"));
        for (const tab of tabs) {
            if (!tab.getClientRects().length) continue;
            const path = String(tab.dataset.syfePath || "");
            if (!path) continue;
            const selected = Array.from(tab.querySelectorAll<HTMLElement>(".syfe-canvas__node.is-selected"));
            const nodeId = selected[0]?.dataset.nodeId || "";
            return {path, nodeId, count: selected.length};
        }
    } catch { /* ignore */ }
    return null;
}

async function captureQuickAddToCanvas(
    plugin: Plugin | any,
    step: QuickAddStep,
    content: string,
    rawCanvasPath: string,
): Promise<{canvasPath: string; nodeId: string; targetPath?: string}> {
    const active = activeQuickAddCanvasSelection();
    let canvasPath = rawCanvasPath ? normalizePath(rawCanvasPath) : (active?.path || "");
    if (!canvasPath) throw new Error("没有打开的 Canvas 页签，请填写 Canvas 文件路径");
    if (!/\.canvas$/i.test(canvasPath)) canvasPath += ".canvas";
    const explicitNodeId = String(step.canvasNodeId || "").trim();
    if (!explicitNodeId && active && active.path === canvasPath && active.count > 1) {
        throw new Error("当前 Canvas 选中了多个节点，请只选中一个节点或填写节点 id");
    }
    const nodeId = explicitNodeId || (active && active.path === canvasPath ? active.nodeId : "");
    if (!nodeId) throw new Error("请先在 Canvas 中选中一个节点，或填写节点 id");
    let raw = "";
    try {
        raw = await readTextFile(canvasPath);
    } catch {
        raw = "";
    }
    if (!raw || /^\s*\{\s*"code"\s*:\s*404\b/.test(raw)) throw new Error(`找不到 Canvas 文件：${canvasPath}`);
    let root: any;
    try {
        root = JSON.parse(raw);
    } catch {
        throw new Error(`Canvas 文件不是有效 JSON：${canvasPath}`);
    }
    if (!root || !Array.isArray(root.nodes)) throw new Error(`Canvas 文件缺少 nodes：${canvasPath}`);
    const node = root.nodes.find((n: any) => n && String(n.id) === nodeId);
    if (!node) throw new Error(`Canvas 中找不到节点：${nodeId}`);
    const text = content.trim();
    if (!text) throw new Error("捕获内容为空");
    const prepend = step.prepend === true;
    if (node.type === "text") {
        const old = String(node.text ?? "");
        node.text = !old.trim()
            ? text
            : prepend ? `${text}\n\n${old}` : `${old.replace(/\s+$/, "")}\n\n${text}`;
        await writeFile(canvasPath, JSON.stringify(root, null, 2));
        try {
            window.dispatchEvent(new CustomEvent("syfe:canvas-external-mutate", {
                detail: {path: canvasPath, nodeId, text: node.text},
            }));
        } catch { /* ignore */ }
        return {canvasPath, nodeId};
    }
    if (node.type === "file") {
        const fileRel = String(node.file || "").trim();
        if (!fileRel || !/\.md$/i.test(fileRel)) throw new Error("Canvas 文件节点仅支持 Markdown 文件");
        if (/^[a-z]+:\/\//i.test(fileRel)) throw new Error("Canvas 文件节点不支持远程地址");
        const targetPath = fileRel.startsWith("/data/")
            ? normalizePath(fileRel)
            : normalizePath(joinPath(dirname(canvasPath), fileRel));
        await appendContent(targetPath, text, prepend);
        plugin?.refreshFileTrees?.();
        return {canvasPath, nodeId, targetPath};
    }
    throw new Error("Canvas 捕获目前仅支持文本卡片与 Markdown 文件卡片");
}

interface QuickAddExecContext {
    vars: Map<string, string>;
    macroStack: string[];
}

function currentQuickAddFormatContext(
    plugin: Plugin | any,
    prefs: QuickAddPrefs,
    exec: QuickAddExecContext,
    titleOverride?: string,
): QuickAddFormatContext {
    let activePath = "";
    let activeText = "";
    try {
        const visible = getVisibleMarkdownContent(plugin);
        activePath = visible?.path || "";
        activeText = visible?.text || "";
    } catch { /* ignore */ }
    const activeTitle = activePath ? basename(activePath).replace(/\.[^.]+$/, "") : "";
    return {
        plugin,
        title: titleOverride !== undefined ? titleOverride : activeTitle,
        activePath,
        activeText,
        selection: getVisibleMarkdownSelection(plugin),
        variables: exec.vars,
        macros: prefs.macros,
        globalVariables: prefs.globalVariables,
        dateAliases: prefs.dateAliases,
        templateFolder: prefs.templateFolder,
        _stack: (exec.macroStack || []).map(id => `macro:${id}`),
    };
}

/** 执行一个快速添加动作（常规模式与宏步骤共用）。 */
export async function runQuickAddStep(plugin: Plugin | any, step: QuickAddStep, prefs: QuickAddPrefs): Promise<QuickAddRunResult> {
    const exec: QuickAddExecContext = {vars: new Map(), macroStack: []};
    const visible = getVisibleMarkdownContent(plugin);
    await preflightQuickAddOnePage(prefs, exec.vars, {
        steps: [step],
        inheritedEnabled: prefs.onePageInputEnabled === true,
        activeText: visible?.text || "",
        activePath: visible?.path || "",
        templateFolder: prefs.templateFolder,
    });
    return runQuickAddStepInternal(plugin, step, prefs, exec);
}

async function runQuickAddStepInternal(
    plugin: Plugin | any,
    step: QuickAddStep,
    prefs: QuickAddPrefs,
    exec: QuickAddExecContext,
): Promise<QuickAddRunResult> {
    const today = todayKey();
    const action = step.action;
    const rawTitle = String(step.title || "").trim();
    const titleCtx = currentQuickAddFormatContext(plugin, prefs, exec);
    const expandedTitle = rawTitle ? await expandQuickAddVarsAsync(rawTitle, titleCtx) : "";
    const contentTitle = expandedTitle || today;
    const fmtCtx = currentQuickAddFormatContext(plugin, prefs, exec, contentTitle);
    const stepContent = await expandQuickAddVarsAsync(String(step.content || ""), fmtCtx);
    if (action === "ai") {
        const aiAction = step.aiAction || "generate";
        const selection = String(fmtCtx.selection || "").trim();
        const visible = getVisibleMarkdownContent(plugin);
        const visibleText = String(visible?.text || fmtCtx.activeText || "").trim();
        let userPrompt = stepContent.trim();
        if (aiAction === "summarize") {
            const source = selection || visibleText || userPrompt;
            if (!source) throw new Error("没有可总结的内容（请填写提示词或打开/选中笔记）");
            userPrompt = `${userPrompt ? `${userPrompt}\n\n` : ""}请总结以下内容：\n\n${source}`;
        } else if (aiAction === "rewrite") {
            const source = selection || userPrompt;
            if (!source) throw new Error("没有可改写的内容（请填写提示词或选中文本）");
            userPrompt = `${selection && userPrompt ? `${userPrompt}\n\n` : ""}请改写以下内容：\n\n${source}`;
        } else if (aiAction === "continue") {
            if (!visibleText && !userPrompt) throw new Error("没有可续写的内容（请打开笔记或填写提示词）");
            if (visibleText) userPrompt = `${userPrompt ? `${userPrompt}\n\n` : ""}请续写以下内容：\n\n${visibleText.slice(-6000)}`;
        }
        if (!userPrompt) throw new Error("AI 提示词为空");
        const systemRaw = String(step.systemPrompt || "").trim();
        const systemPrompt = systemRaw
            ? await expandQuickAddVarsAsync(systemRaw, fmtCtx)
            : "你是笔记助手，请直接输出可粘贴到笔记中的 Markdown 内容，不要附加解释。";
        const state = await loadModelHub(plugin);
        const model = chatModel(state);
        if (!model) throw new Error("未配置可用的对话模型，请先在模型管理中配置");
        const cfg = toAiConfig(model);
        const messages: {role: "system" | "user"; content: string}[] = [];
        if (systemPrompt.trim()) messages.push({role: "system", content: systemPrompt.trim()});
        messages.push({role: "user", content: userPrompt});
        let output = "";
        try {
            output = (await chatCompletion(cfg, messages, {temperature: 0.7})).trim();
        } catch (e) {
            throw new Error(`AI 请求失败：${(e as Error)?.message || e}`);
        }
        if (!output) throw new Error("模型没有返回内容");
        const outputMode = step.aiOutput === "new" || step.aiOutput === "clipboard" || step.aiOutput === "insert"
            ? step.aiOutput
            : "append";
        if (outputMode === "clipboard") {
            try {
                await navigator.clipboard.writeText(output);
            } catch {
                const ta = document.createElement("textarea");
                ta.value = output;
                ta.style.position = "fixed";
                ta.style.opacity = "0";
                document.body.appendChild(ta);
                ta.select();
                document.execCommand("copy");
                ta.remove();
            }
            return {summary: `AI 已生成并复制到剪贴板（${output.length} 字）`};
        }
        if (outputMode === "insert") {
            if (!insertMarkdownIntoVisibleTab(plugin, output)) throw new Error("没有可见的编辑区可插入 AI 内容");
            return {summary: `AI 内容已插入当前笔记（${output.length} 字）`};
        }
        if (outputMode === "new") {
            const rawFolder = String(step.folder || prefs.newFolder || "inbox").trim() || "inbox";
            const folder = normalizePath(await expandQuickAddVarsAsync(rawFolder, fmtCtx));
            if (/^\/data\//.test(folder)) await ensureFolder(folder);
            const firstLine = userPrompt.split(/\r?\n/).find(x => x.trim()) || "AI 生成";
            const title = expandedTitle || `${firstLine.slice(0, 24).replace(/[\\/:*?"<>|]/g, "")} - AI`;
            const path = joinPath(folder, `${sanitizeFilename(title)}.md`);
            const body = `# ${title}\n\n${output}\n`;
            await writeFile(path, body);
            plugin.refreshFileTrees?.();
            return {summary: `AI 已生成新笔记：${path}`, createdPath: path};
        }
        const rawPath = String(step.path || prefs.targetPath || (visible?.path || "")).trim();
        if (!rawPath) throw new Error("缺少目标笔记路径（请打开笔记或在 AI 模式填写目标路径）");
        const path = normalizePath(await expandQuickAddVarsAsync(rawPath, fmtCtx));
        const prepend = step.prepend ?? prefs.appendMode === "prepend";
        await appendContent(path, output, prepend);
        return {summary: `AI 内容已${prepend ? "前置" : "追加"}到：${path}`};
    }
    if (action === "task") {
        const taskTitle = (expandedTitle || stepContent.trim());
        if (!taskTitle) throw new Error("缺少任务标题");
        if (!plannerLoaded()) throw new Error("planner 尚未加载，请先打开一次计划面板或重启插件");
        let due = String(step.due || "").trim();
        if (/^today$/i.test(due)) due = today;
        else if (/^tomorrow$/i.test(due)) {
            const d = new Date();
            d.setDate(d.getDate() + 1);
            due = todayKey(d);
        } else if (due) {
            due = await expandQuickAddVarsAsync(due, currentQuickAddFormatContext(plugin, prefs, exec, taskTitle));
        }
        const priority = Number(step.priority) || 0;
        addTask(plugin, {title: taskTitle, due: due || undefined, priority: priority as any, tags: ["quickadd"]});
        return {summary: `已加入待办：${taskTitle}`};
    }
    if (action === "wait") {
        const delay = Math.max(0, Math.min(600000, Number(step.delay) || 500));
        await new Promise<void>(resolve => window.setTimeout(resolve, delay));
        return {summary: `已等待 ${delay} ms`};
    }
    if (action === "command") {
        const rawCommand = String(step.command || "").trim();
        if (!rawCommand) throw new Error("缺少要执行的命令");
        const expandedCommand = (await expandQuickAddVarsAsync(rawCommand, fmtCtx)).trim();
        const commands = listPluginCommands(plugin);
        const info = commands.find(c => c.langKey === expandedCommand)
            || commands.find(c => c.name === expandedCommand)
            || commands.find(c => c.name.toLowerCase() === expandedCommand.toLowerCase());
        const langKey = info?.langKey || expandedCommand;
        if (!info) throw new Error(`未找到命令：${expandedCommand}`);
        const ok = await runPluginCommand(plugin, langKey);
        if (!ok) throw new Error(`命令执行失败：${info.name || expandedCommand}`);
        return {summary: `已执行命令：${info.name || langKey}`};
    }
    if (action === "macro") {
        const key = String(step.macroId || step.path || "").trim();
        if (!key) throw new Error("缺少要执行的宏");
        const macro = (prefs.macros || []).find(m => m.id === key || m.name === key);
        if (!macro) throw new Error(`找不到宏：${key}`);
        if (exec.macroStack.includes(macro.id)) throw new Error(`宏递归调用已阻止：${macro.name}`);
        if (exec.macroStack.length >= 3) throw new Error("宏嵌套过深（最多 3 层）");
        exec.macroStack.push(macro.id);
        try {
            const sub = await runQuickAddStepsInternal(plugin, macro.steps, prefs, undefined, exec);
            if (!sub.ok) throw new Error(sub.error || "宏执行失败");
            return {summary: `已执行宏「${macro.name}」${sub.summaries.length ? `：${sub.summaries.join("；")}` : ""}`, createdPath: sub.createdPath};
        } finally {
            exec.macroStack.pop();
        }
    }
    if (action === "selection") {
        const selection = getVisibleMarkdownSelection(plugin);
        if (!selection.trim()) throw new Error("当前笔记没有选中的文本");
        const selCtx = {...currentQuickAddFormatContext(plugin, prefs, exec, contentTitle), selection};
        let content = String(step.content || "").trim();
        if (!content) content = "> {{SELECTION}}";
        content = await expandQuickAddVarsAsync(content, selCtx);
        if (!content.trim()) content = selection;
        const targetRaw = String(step.path || "").trim();
        const prepend = step.prepend ?? prefs.appendMode === "prepend";
        if (targetRaw) {
            const path = normalizePath(await expandQuickAddVarsAsync(targetRaw, selCtx));
            await appendContent(path, content, prepend);
            return {summary: `已捕获选区到：${path}`};
        }
        if (insertMarkdownIntoVisibleTab(plugin, content)) {
            return {summary: "已捕获选区到当前笔记"};
        }
        const visible = getVisibleMarkdownContent(plugin);
        if (visible?.path) {
            await appendContent(visible.path, content, prepend);
            return {summary: `已捕获选区到当前笔记：${visible.path}`};
        }
        throw new Error("没有可见的当前笔记，请填写目标笔记路径");
    }
    if (action === "canvas") {
        const rawPath = String(step.path || "").trim();
        const expandedPath = rawPath ? await expandQuickAddVarsAsync(rawPath, fmtCtx) : "";
        const captured = await captureQuickAddToCanvas(plugin, step, stepContent, expandedPath);
        const targetNote = captured.targetPath ? `（文件卡片写入：${captured.targetPath}）` : "";
        return {summary: `已捕获到 Canvas 节点：${captured.canvasPath}#${captured.nodeId}${targetNote}`};
    }
    if (action === "template") {
        const rawTemplatePath = String(step.templatePath || prefs.templatePath || "").trim();
        if (!rawTemplatePath) throw new Error("没有选择模板（先在「模板」设置里配置模板文件夹）");
        const templatePath = await expandQuickAddVarsAsync(rawTemplatePath, fmtCtx);
        if (!expandedTitle) throw new Error("缺少笔记标题");
        const rawFolder = String(step.folder || prefs.templateFolder || prefs.newFolder || "inbox").trim() || "inbox";
        const folder = normalizePath(await expandQuickAddVarsAsync(rawFolder, fmtCtx));
        if (/^\/data\//.test(folder)) await ensureFolder(folder);
        const path = joinPath(folder, `${sanitizeFilename(expandedTitle)}.md`);
        let text = "";
        try {
            text = await renderTemplateForQuickAdd(templatePath, plugin, path);
            if (text.trim()) {
                text = await expandQuickAddVarsAsync(text, {...fmtCtx, title: expandedTitle, activePath: path, activeText: text});
            }
        } catch (e) {
            throw new Error(`模板读取/渲染失败：${(e as Error)?.message || e}`);
        }
        if (!text.trim()) text = `# ${expandedTitle}\n`;
        if (!text.endsWith("\n")) text += "\n";
        await writeFile(path, text);
        plugin.refreshFileTrees?.();
        return {summary: `已按模板新建：${path}`, createdPath: path};
    }
    if (action === "new") {
        if (!expandedTitle) throw new Error("缺少笔记标题");
        const rawFolder = String(step.folder || prefs.newFolder || "inbox").trim() || "inbox";
        const folder = normalizePath(await expandQuickAddVarsAsync(rawFolder, fmtCtx));
        if (/^\/data\//.test(folder)) await ensureFolder(folder);
        const path = joinPath(folder, `${sanitizeFilename(expandedTitle)}.md`);
        const body = stepContent.trim() ? `${stepContent.trim()}\n` : `# ${expandedTitle}\n`;
        await writeFile(path, body);
        plugin.refreshFileTrees?.();
        return {summary: `已新建笔记：${path}`, createdPath: path};
    }
    if (action === "daily") {
        const rawFolder = String(step.folder || prefs.dailyFolder || "daily").trim() || "daily";
        const folder = normalizePath(await expandQuickAddVarsAsync(rawFolder, fmtCtx));
        if (!stepContent.trim()) throw new Error("正文为空");
        const path = joinPath(folder, `${today}.md`);
        await appendContent(path, stepContent, false, `# ${today}\n\n`);
        return {summary: `已追加到今日笔记：${path}`, createdPath: path};
    }
    if (action === "note") {
        const rawPath = String(step.path || prefs.targetPath || "").trim();
        if (!rawPath) throw new Error("缺少目标笔记路径");
        const path = normalizePath(await expandQuickAddVarsAsync(rawPath, fmtCtx));
        if (!stepContent.trim()) throw new Error("正文为空");
        const prepend = step.prepend ?? prefs.appendMode === "prepend";
        await appendContent(path, stepContent, prepend);
        return {summary: `已${prepend ? "前置" : "追加"}到：${path}`};
    }
    throw new Error(`未知动作：${String(action)}`);
}

export interface QuickAddRunAllResult {
    ok: boolean;
    summaries: string[];
    createdPath?: string;
    error?: string;
}

async function runQuickAddStepsInternal(
    plugin: Plugin | any,
    steps: QuickAddStep[],
    prefs: QuickAddPrefs,
    onProgress?: (message: string) => void,
    sharedExec?: QuickAddExecContext,
): Promise<QuickAddRunAllResult> {
    const exec = sharedExec || {vars: new Map(), macroStack: []};
    const summaries: string[] = [];
    let createdPath = "";
    for (let i = 0; i < steps.length; i++) {
        const label = QUICKADD_ACTIONS.find(a => a.id === steps[i].action)?.label || steps[i].action;
        onProgress?.(`正在执行 ${i + 1}/${steps.length}：${label}…`);
        try {
            const res = await runQuickAddStepInternal(plugin, steps[i], prefs, exec);
            summaries.push(res.summary);
            if (res.createdPath) createdPath = res.createdPath;
        } catch (e) {
            return {
                ok: false,
                summaries,
                createdPath: createdPath || undefined,
                error: `第 ${i + 1} 步（${label}）失败：${(e as Error)?.message || e}`,
            };
        }
    }
    return {ok: true, summaries, createdPath: createdPath || undefined};
}

async function runQuickAddSteps(
    plugin: Plugin | any,
    steps: QuickAddStep[],
    prefs: QuickAddPrefs,
    onProgress?: (message: string) => void,
): Promise<QuickAddRunAllResult> {
    const exec: QuickAddExecContext = {vars: new Map(), macroStack: []};
    const visible = getVisibleMarkdownContent(plugin);
    try {
        await preflightQuickAddOnePage(prefs, exec.vars, {
            steps,
            inheritedEnabled: prefs.onePageInputEnabled === true,
            activeText: visible?.text || "",
            activePath: visible?.path || "",
            templateFolder: prefs.templateFolder,
        });
    } catch (e) {
        return {ok: false, summaries: [], error: `单页输入：${(e as Error)?.message || e}`};
    }
    return runQuickAddStepsInternal(plugin, steps, prefs, onProgress, exec);
}

/** 命令面板：选择已保存的宏 / 组合选择并直接运行（对应上游 runQuickAdd 的已配置 choice 入口）。 */
export async function runQuickAddSavedChoice(plugin: Plugin | any): Promise<void> {
    const prefs = await loadPrefs(plugin);
    const macros = prefs.macros || [];
    const multis = prefs.multiChoices || [];
    interface SavedChoice { kind: "macro" | "multi"; id: string; name: string; }
    const items: SavedChoice[] = [
        ...macros.map(m => ({kind: "macro" as const, id: m.id, name: m.name || "未命名宏"})),
        ...multis.map(m => ({kind: "multi" as const, id: m.id, name: m.name || "未命名组合"})),
    ];
    if (!items.length) {
        showMessage("还没有保存的快速添加宏或组合选择；先在「快速添加 → 宏 / 组合选择」里创建", 3800, "info");
        return;
    }
    const runSteps = async (steps: QuickAddStep[], label: string): Promise<void> => {
        if (!steps.length) {
            showMessage(`${label}：没有可执行的步骤`, 2800, "info");
            return;
        }
        const res = await runQuickAddSteps(plugin, steps, prefs);
        await savePrefs(plugin, prefs);
        if (!res.ok) {
            showMessage(res.error || `${label} 执行失败`, 4500, "error");
            return;
        }
        if (res.createdPath) {
            try { openMarkdownTab(plugin, res.createdPath); } catch { /* 新笔记已写入，打开失败不影响结果 */ }
        }
        showMessage(`${label} 执行完成（${res.summaries.length} 步：${res.summaries.join("；")}）`, 3600, "info");
    };
    try {
        const labels = items.map(i => `${i.kind === "macro" ? "宏" : "组合"}：${i.name}`);
        const picked = await openSuggesterModal(labels, items, false, "运行已保存的快速添加", undefined) as SavedChoice | null;
        if (!picked) return;
        if (picked.kind === "macro") {
            const macro = macros.find(m => m.id === picked.id);
            if (!macro) {
                showMessage("找不到该宏，可能已被删除", 3000, "info");
                return;
            }
            await runSteps(macro.steps, `宏「${macro.name}」`);
            return;
        }
        const multi = multis.find(m => m.id === picked.id);
        if (!multi) {
            showMessage("找不到该组合选择，可能已被删除", 3000, "info");
            return;
        }
        if (!multi.options.length) {
            showMessage(`组合「${multi.name}」还没有配置选项`, 3000, "info");
            return;
        }
        let option = multi.options[0];
        if (multi.options.length > 1) {
            const pickedOpt = await openSuggesterModal(
                multi.options.map(o => o.label || "选项"),
                multi.options,
                false,
                `组合：${multi.name}（选择要执行的动作）`,
                undefined,
            );
            if (!pickedOpt) return;
            option = pickedOpt;
        }
        await runSteps(option.steps, `组合「${multi.name}」/ ${option.label}`);
    } catch (e: any) {
        if (String(e?.message || e).includes("取消")) return;
        showMessage(`快速添加执行失败：${e?.message || e}`, 4000, "error");
    }
}

/** 命令面板：从已配置的模板文件夹选择模板并新建笔记（对应上游 runTemplateFromFolder）。 */
export async function runQuickAddFromTemplateFolder(plugin: Plugin | any): Promise<void> {
    try {
        const items = await listTemplatesForQuickAdd();
        if (!items.length) {
            showMessage("先在「模板」设置里配置模板文件夹并添加 .md 模板", 3600, "info");
            return;
        }
        const picked = await openSuggesterModal(items.map(t => t.name), items, false, "从模板文件夹新建笔记", undefined) as {path?: string} | null;
        const tplPath = picked && typeof picked === "object" ? String(picked.path || "") : String(picked || "");
        if (!tplPath) return;
        await createNoteFromTemplateInteractive(plugin, tplPath);
    } catch (e: any) {
        if (String(e?.message || e).includes("取消")) return;
        showMessage(`从模板新建失败：${e?.message || e}`, 4000, "error");
    }
}

export async function openQuickAddDialog(plugin: Plugin | any, opts?: {mode?: QuickAddAction; title?: string}): Promise<void> {
    const prefs = await loadPrefs(plugin);
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    const initialMode = opts?.mode || prefs.mode || (visiblePath ? "note" : "daily");

    const dialog = new Dialog({
        title: "快速添加",
        width: "720px",
        height: "600px",
        content: `<div class="b3-dialog__content syfe-quickadd">
            <div class="syfe-quickadd__modes">
                <button class="b3-button b3-button--outline" data-mode="daily">每日笔记</button>
                <button class="b3-button b3-button--outline" data-mode="note">指定笔记</button>
                <button class="b3-button b3-button--outline" data-mode="new">新建笔记</button>
                <button class="b3-button b3-button--outline" data-mode="template">模板新建</button>
                <button class="b3-button b3-button--outline" data-mode="selection">捕获选区</button>
                <button class="b3-button b3-button--outline" data-mode="task">加入待办</button>
                <button class="b3-button b3-button--outline" data-mode="ai">AI 助手</button>
                <button class="b3-button b3-button--outline" data-mode="macro">宏 / 组合选择</button>
                <button class="b3-button b3-button--outline" data-mode="vars">变量与别名</button>
            </div>

            <div class="syfe-quickadd__panel" data-panel="daily">
                <label class="syfe-quickadd__row"><span>每日笔记目录</span>
                    <input class="b3-text-field fn__flex-1" data-role="daily-folder" value="${esc(prefs.dailyFolder || "daily")}" placeholder="daily" />
                </label>
                <div class="syfe-quickadd__hint">今天的笔记：<code data-role="daily-file"></code>；不存在时自动创建。</div>
            </div>

            <div class="syfe-quickadd__panel" data-panel="note" hidden>
                <label class="syfe-quickadd__row"><span>目标笔记</span>
                    <input class="b3-text-field fn__flex-1" data-role="note-path" value="${esc(visiblePath || prefs.targetPath || "")}" placeholder="Markdown 文件路径" />
                </label>
                <label class="syfe-quickadd__row"><span>写入位置</span>
                    <select class="b3-select" data-role="append-mode">
                        <option value="append" ${prefs.appendMode !== "prepend" ? "selected" : ""}>追加到文末</option>
                        <option value="prepend" ${prefs.appendMode === "prepend" ? "selected" : ""}>插入到正文开头</option>
                    </select>
                </label>
            </div>

            <div class="syfe-quickadd__panel" data-panel="new" hidden>
                <label class="syfe-quickadd__row"><span>保存目录</span>
                    <input class="b3-text-field fn__flex-1" data-role="new-folder" value="${esc(prefs.newFolder || dirname(visiblePath) || "inbox")}" placeholder="inbox" />
                </label>
                <label class="syfe-quickadd__row"><span>笔记标题</span>
                    <input class="b3-text-field fn__flex-1" data-role="new-title" placeholder="例如：会议记录 2026-12-17" />
                </label>
            </div>

            <div class="syfe-quickadd__panel" data-panel="template" hidden>
                <label class="syfe-quickadd__row"><span>模板</span>
                    <select class="b3-select syfe-quickadd__tplselect" data-role="tpl-select"><option value="">加载中…</option></select>
                </label>
                <label class="syfe-quickadd__row"><span>保存目录</span>
                    <input class="b3-text-field fn__flex-1" data-role="tpl-folder" value="${esc(prefs.templateFolder || prefs.newFolder || dirname(visiblePath) || "inbox")}" placeholder="inbox" />
                </label>
                <label class="syfe-quickadd__row"><span>笔记标题</span>
                    <input class="b3-text-field fn__flex-1" data-role="tpl-title" placeholder="例如：周报 2026-12-17" />
                </label>
                <div class="syfe-quickadd__hint">读取设置「模板」里配置的模板文件夹，按目标路径渲染 Templater 变量/用户脚本（<code>tp.file.title</code>、<code>tp.date.now()</code> 等），并继续展开模板正文里的 QuickAdd 格式变量（<code>{{VALUE}}</code>、<code>{{VDATE}}</code> 等）。</div>
            </div>

            <div class="syfe-quickadd__panel" data-panel="selection" hidden>
                <label class="syfe-quickadd__row"><span>目标笔记路径</span>
                    <input class="b3-text-field fn__flex-1" data-role="sel-path" value="${esc(prefs.targetPath || "")}" placeholder="留空 = 插入当前笔记光标处" />
                </label>
                <div class="syfe-quickadd__hint">捕获当前笔记中选中的文本；下方内容即捕获模板，支持 <code>{{SELECTION}}</code>、<code>{{DATE}}</code>、<code>{{VALUE}}</code> 等变量，留空默认引用块 <code>&gt; {{SELECTION}}</code>。</div>
            </div>

            <div class="syfe-quickadd__panel" data-panel="task" hidden>
                <label class="syfe-quickadd__row"><span>任务标题</span>
                    <input class="b3-text-field fn__flex-1" data-role="task-title" placeholder="要做什么？" />
                </label>
                <div class="syfe-quickadd__grid">
                    <label class="syfe-quickadd__field"><span>截止日期</span><input type="date" class="b3-text-field" data-role="task-due"></label>
                    <label class="syfe-quickadd__field"><span>优先级</span><select class="b3-select" data-role="task-priority">
                        <option value="0">普通</option>
                        <option value="1">低</option>
                        <option value="2">中</option>
                        <option value="3">高</option>
                    </select></label>
                </div>
            </div>

            <div class="syfe-quickadd__panel" data-panel="ai" hidden>
                <div class="syfe-quickadd__grid">
                    <label class="syfe-quickadd__field"><span>AI 动作</span>
                        <select class="b3-select" data-role="ai-action">
                            <option value="generate">自定义提示词生成</option>
                            <option value="summarize">总结当前笔记 / 选区</option>
                            <option value="rewrite">改写当前选区 / 提示词</option>
                            <option value="continue">续写当前笔记</option>
                        </select>
                    </label>
                    <label class="syfe-quickadd__field"><span>输出方式</span>
                        <select class="b3-select" data-role="ai-output">
                            <option value="append">追加 / 前置到目标笔记</option>
                            <option value="insert">插入当前笔记光标处</option>
                            <option value="new">生成新笔记</option>
                            <option value="clipboard">仅复制到剪贴板</option>
                        </select>
                    </label>
                </div>
                <div class="syfe-quickadd__grid">
                    <label class="syfe-quickadd__field"><span>目标笔记路径（追加时）</span>
                        <input class="b3-text-field" data-role="ai-path" value="${esc(visiblePath || prefs.targetPath || "")}" placeholder="/data/笔记.md，留空=当前笔记" />
                    </label>
                    <label class="syfe-quickadd__field"><span>新建目录 / 标题（新建时）</span>
                        <input class="b3-text-field" data-role="ai-folder" value="${esc(prefs.newFolder || dirname(visiblePath) || "inbox")}" placeholder="inbox" />
                    </label>
                </div>
                <div class="syfe-quickadd__grid">
                    <label class="syfe-quickadd__field"><span>新建笔记标题（可选）</span>
                        <input class="b3-text-field" data-role="ai-title" placeholder="留空按提示词自动命名" />
                    </label>
                    <label class="syfe-quickadd__field"><span>写入位置（追加时）</span>
                        <select class="b3-select" data-role="ai-append-mode">
                            <option value="append" ${prefs.appendMode !== "prepend" ? "selected" : ""}>追加到文末</option>
                            <option value="prepend" ${prefs.appendMode === "prepend" ? "selected" : ""}>插入到正文开头</option>
                        </select>
                    </label>
                </div>
                <label class="syfe-quickadd__row"><span>系统提示词（可选）</span>
                    <input class="b3-text-field fn__flex-1" data-role="ai-system" placeholder="留空使用默认笔记助手提示词，支持 {{DATE}} 等变量" />
                </label>
                <div class="syfe-quickadd__hint">使用模型管理里配置的默认对话模型；下方「内容」即提示词，支持 {{DATE}} / {{SELECTION}} / {{VALUE}} 等变量。总结/改写/续写会自动读取当前选区或笔记内容。</div>
            </div>

            <div class="syfe-quickadd__panel" data-panel="macro" hidden>
                <div class="syfe-quickadd__macrobar">
                    <label class="syfe-quickadd__row"><span>已保存</span>
                        <select class="b3-select syfe-quickadd__macroselect" data-role="macro-select"></select>
                    </label>
                    <button class="b3-button b3-button--outline" data-act="macro-new">新建宏</button>
                    <button class="b3-button b3-button--outline" data-act="multi-new">新建组合选择</button>
                    <button class="b3-button b3-button--outline" data-act="macro-delete">删除</button>
                    <button class="b3-button b3-button--outline" data-act="package-export" title="把宏、组合选择、全局变量与日期别名导出为 .quickadd.json">导出包</button>
                    <button class="b3-button b3-button--outline" data-act="package-import" title="粘贴 .quickadd.json 包内容并合并">导入包</button>
                    <button class="b3-button" data-act="macro-run">运行</button>
                </div>
                <div class="syfe-quickadd__hint">宏 = 按顺序执行多个快速添加动作；组合选择 = 提供一组选项，运行时挑选其中一个动作组执行。所有步骤均会展开 <code>{{date}}</code> 等变量。包文件保存在 <code>/data/QuickAdd Packages/</code>。</div>
                <div class="syfe-quickadd__macro-status" data-role="macro-status"></div>
                <div class="syfe-quickadd__macro-editor" data-role="macro-editor"></div>
            </div>

            <div class="syfe-quickadd__panel" data-panel="vars" hidden>
                <label class="syfe-quickadd__fieldblock"><span>全局变量（每行 名称 = 值；值可继续引用其他变量，用 <code>{{GLOBAL_VAR:名称}}</code> 插入）</span>
                    <textarea class="b3-text-field syfe-quickadd__varsarea" data-role="global-vars" rows="6" placeholder="signature = —— {{TITLE}}，{{DATE}}"></textarea></label>
                <label class="syfe-quickadd__fieldblock"><span>日期别名（每行 别名 = 短语；用于 <code>VDATE</code> 的 <code>|default:别名</code> 与自然语言日期）</span>
                    <textarea class="b3-text-field syfe-quickadd__varsarea" data-role="date-aliases" rows="7" placeholder="t = today&#10;tm = tomorrow"></textarea></label>
                <label class="syfe-quickadd__check"><input type="checkbox" data-role="one-page-input" ${prefs.onePageInputEnabled ? "checked" : ""}> <span>单页收集输入（One-Page Input）：把一次动作/宏中的 <code>{{VALUE}}</code>、<code>{{VALUE:选项1,选项2}}</code>、<code>{{VDATE}}</code>、<code>{{FIELD:字段|custom}}</code>、<code>{{FILE}}</code> 集中到一个表单中一次填写；步骤里可单独覆盖。</span></label>
                <div class="syfe-quickadd__hint">支持 next week / last month / in 3 days / 2 weeks ago / next monday / YYYY-MM-DD 等；内置 <code>t</code>、<code>tm</code>、<code>yd</code>、<code>nw</code>、<code>nm</code>、<code>ny</code>、<code>lw</code>、<code>lm</code>、<code>ly</code>。</div>
            </div>

            <div class="syfe-quickadd__content-wrap" data-role="content-wrap">
                <div class="syfe-quickadd__label">内容（支持 {{DATE}} / {{TIME}} / {{TITLE}} / {{VALUE}} / {{VALUE:选项1,选项2}} / {{VDATE:名称,YYYY-MM-DD}} / {{RANDOM:1,10}} / {{SELECTION}} / {{CLIPBOARD}} / {{FILE:文件夹}} / {{FIELD:字段}} 与 |case:lower 等修饰符）</div>
                <textarea class="b3-text-field syfe-quickadd__textarea" data-role="content" placeholder="输入要添加的内容…"></textarea>
            </div>
            <div class="syfe-quickadd__actions">
                <button class="b3-button" data-act="submit">添加</button>
                <button class="b3-button b3-button--text" data-act="copy-preview">复制展开后内容</button>
                <span class="syfe-quickadd__status" data-role="status"></span>
            </div>
        </div>`,
    });

    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    let mode = initialMode;
    const dailyFolderEl = q<HTMLInputElement>('[data-role="daily-folder"]');
    const dailyFileEl = q<HTMLElement>('[data-role="daily-file"]');
    const notePathEl = q<HTMLInputElement>('[data-role="note-path"]');
    const newFolderEl = q<HTMLInputElement>('[data-role="new-folder"]');
    const newTitleEl = q<HTMLInputElement>('[data-role="new-title"]');
    const taskTitleEl = q<HTMLInputElement>('[data-role="task-title"]');
    const tplSelectEl = q<HTMLSelectElement>('[data-role="tpl-select"]');
    const tplFolderEl = q<HTMLInputElement>('[data-role="tpl-folder"]');
    const tplTitleEl = q<HTMLInputElement>('[data-role="tpl-title"]');
    const contentWrap = q<HTMLElement>('[data-role="content-wrap"]');
    const contentEl = q<HTMLTextAreaElement>('[data-role="content"]');
    const aiActionEl = q<HTMLSelectElement>('[data-role="ai-action"]');
    const aiOutputEl = q<HTMLSelectElement>('[data-role="ai-output"]');
    const aiPathEl = q<HTMLInputElement>('[data-role="ai-path"]');
    const aiFolderEl = q<HTMLInputElement>('[data-role="ai-folder"]');
    const aiTitleEl = q<HTMLInputElement>('[data-role="ai-title"]');
    const aiSystemEl = q<HTMLInputElement>('[data-role="ai-system"]');
    const aiAppendModeEl = q<HTMLSelectElement>('[data-role="ai-append-mode"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const copyPreviewBtn = q<HTMLButtonElement>('[data-act="copy-preview"]');
    const globalVarsEl = q<HTMLTextAreaElement>('[data-role="global-vars"]');
    const dateAliasesEl = q<HTMLTextAreaElement>('[data-role="date-aliases"]');
    const onePageInputEl = q<HTMLInputElement>('[data-role="one-page-input"]');
    globalVarsEl.value = formatQuickAddKeyValueLines(prefs.globalVariables);
    dateAliasesEl.value = formatQuickAddKeyValueLines(prefs.dateAliases);
    const prefsFormatBase = () => ({
        plugin,
        globalVariables: prefs.globalVariables,
        dateAliases: prefs.dateAliases,
        templateFolder: prefs.templateFolder,
        macros: prefs.macros,
    });

    let varsSaveTimer = 0;
    const scheduleVarsSave = () => {
        window.clearTimeout(varsSaveTimer);
        varsSaveTimer = window.setTimeout(() => { void savePrefs(plugin, {...prefs, mode}); }, 350);
    };
    globalVarsEl.addEventListener("input", () => {
        prefs.globalVariables = parseQuickAddKeyValueLines(globalVarsEl.value, false);
        scheduleVarsSave();
    });
    dateAliasesEl.addEventListener("input", () => {
        prefs.dateAliases = parseQuickAddKeyValueLines(dateAliasesEl.value, true);
        scheduleVarsSave();
    });
    onePageInputEl.addEventListener("change", () => {
        prefs.onePageInputEnabled = onePageInputEl.checked;
        void savePrefs(plugin, {...prefs, mode});
    });

    let templateItems: {path: string; name: string}[] = [];
    const refreshTemplates = async () => {
        try {
            templateItems = await listTemplatesForQuickAdd();
        } catch {
            templateItems = [];
        }
        if (!templateItems.length) {
            tplSelectEl.innerHTML = `<option value="">（请先在「模板」设置里配置模板文件夹）</option>`;
            return;
        }
        tplSelectEl.innerHTML = templateItems.map(t => `<option value="${esc(t.path)}">${esc(t.name)}</option>`).join("");
        if (prefs.templatePath && templateItems.some(t => t.path === prefs.templatePath)) {
            tplSelectEl.value = prefs.templatePath;
        }
    };

    const refreshDailyFile = () => {
        const folder = normalizePath(dailyFolderEl.value.trim() || "daily");
        dailyFileEl.textContent = joinPath(folder, `${todayKey()}.md`);
    };
    const refreshMode = () => {
        root.querySelectorAll<HTMLElement>("[data-mode]").forEach(btn => {
            btn.classList.toggle("syfe-quickadd__mode--active", btn.dataset.mode === mode);
        });
        root.querySelectorAll<HTMLElement>("[data-panel]").forEach(panel => {
            panel.hidden = panel.dataset.panel !== mode;
        });
        contentWrap.hidden = mode === "task" || mode === "template" || mode === "macro" || mode === "vars";
        copyPreviewBtn.hidden = mode === "task" || mode === "template" || mode === "macro" || mode === "vars";
        const contentLabel = contentWrap.querySelector(".syfe-quickadd__label");
        if (contentLabel) {
            contentLabel.textContent = mode === "ai"
                ? "AI 提示词（支持 {{DATE}} / {{TITLE}} / {{SELECTION}} / {{VALUE}} / {{GLOBAL_VAR:名称}} / {{TEMPLATE:路径}} / {{MACRO:名称}} 等变量）"
                : "内容（支持 {{DATE}} / {{TIME}} / {{TITLE}} / {{VALUE}} / {{VALUE:选项1,选项2}} / {{VDATE:名称,YYYY-MM-DD}} / {{RANDOM:1,10}} / {{SELECTION}} / {{CLIPBOARD}} / {{FILE:文件夹}} / {{FIELD:字段}} / {{GLOBAL_VAR:名称}} / {{TEMPLATE:路径}} / {{MACRO:名称}} 与 |case:lower 等修饰符）";
        }
    };
    root.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach(btn => {
        btn.addEventListener("click", () => {
            mode = btn.dataset.mode || "daily";
            if (mode === "macro") {
                renderMacroSelect();
                renderMacroEditor();
            }
            refreshMode();
        });
    });
    dailyFolderEl.addEventListener("input", refreshDailyFile);

    q<HTMLButtonElement>('[data-act="submit"]').addEventListener("click", async () => {
        statusEl.textContent = "处理中…";
        try {
            const today = todayKey();
            const visibleNow = getVisibleMarkdownContent(plugin);
            const onePageVars = new Map<string, string>();
            const preflightTexts = async (texts: string[], titleForScan = "", templatePath = ""): Promise<void> => {
                if (!prefs.onePageInputEnabled) return;
                const scanTexts = texts.filter(x => x && String(x).trim()).map(String);
                if (templatePath) {
                    const found = await readQuickAddTemplateForScan(templatePath, prefs.templateFolder || "");
                    if (found) scanTexts.push(found.text);
                }
                await preflightQuickAddOnePage(prefs, onePageVars, {
                    texts: scanTexts,
                    inheritedEnabled: true,
                    title: titleForScan,
                    activeText: visibleNow?.text || "",
                    activePath: visibleNow?.path || "",
                    templateFolder: prefs.templateFolder,
                });
            };
            if (mode === "ai") {
                const aiAction = aiActionEl.value as QuickAddStep["aiAction"];
                if (!contentEl.value.trim() && aiAction === "generate") {
                    showMessage("先输入 AI 提示词", 3000, "info");
                    statusEl.textContent = "";
                    return;
                }
                const step: QuickAddStep = {
                    id: newId("ai"),
                    action: "ai",
                    content: contentEl.value,
                    systemPrompt: aiSystemEl.value.trim(),
                    aiAction,
                    aiOutput: aiOutputEl.value as QuickAddStep["aiOutput"],
                    path: aiPathEl.value.trim(),
                    folder: aiFolderEl.value.trim(),
                    title: aiTitleEl.value.trim(),
                    prepend: aiAppendModeEl.value === "prepend",
                };
                const res = await runQuickAddStep(plugin, step, prefs);
                await savePrefs(plugin, {
                    ...prefs,
                    mode,
                    targetPath: step.path || prefs.targetPath,
                    newFolder: step.folder || prefs.newFolder,
                    appendMode: step.prepend ? "prepend" : "append",
                });
                if (res.createdPath) openMarkdownTab(plugin, res.createdPath);
                dialog.destroy();
                showMessage(res.summary, 3500, "info");
                return;
            }
            if (mode === "template") {
                const templatePath = tplSelectEl.value.trim();
                const titleValue = tplTitleEl.value.trim();
                if (!templatePath) {
                    showMessage("先在「模板」设置里配置模板文件夹并添加模板", 3600, "info");
                    statusEl.textContent = "";
                    return;
                }
                if (!titleValue) {
                    showMessage("先填写笔记标题", 3000, "info");
                    statusEl.textContent = "";
                    return;
                }
                const folder = normalizePath(tplFolderEl.value.trim() || "inbox");
                if (/^\/data\//.test(folder)) await ensureFolder(folder);
                await preflightTexts([titleValue], titleValue, templatePath);
                const expandedTitle = await expandQuickAddVarsAsync(titleValue, {...prefsFormatBase(), title: titleValue, variables: onePageVars});
                const path = joinPath(folder, `${sanitizeFilename(expandedTitle)}.md`);
                let text = "";
                try {
                    text = await renderTemplateForQuickAdd(templatePath, plugin, path);
                    if (text.trim()) {
                        text = await expandQuickAddVarsAsync(text, {
                            ...prefsFormatBase(),
                            title: expandedTitle,
                            activePath: path,
                            activeText: text,
                            variables: onePageVars,
                        });
                    }
                } catch (e) {
                    // 模板缺失时内核可能返回空内容（HTTP 202），给出明确提示
                    throw new Error(`模板读取/渲染失败：${(e as Error)?.message || e}`);
                }
                if (!text.trim()) text = `# ${expandedTitle}\n`;
                if (!text.endsWith("\n")) text += "\n";
                await writeFile(path, text);
                await savePrefs(plugin, {
                    ...prefs,
                    mode,
                    templateFolder: tplFolderEl.value.trim() || "inbox",
                    templatePath,
                });
                plugin.refreshFileTrees?.();
                openMarkdownTab(plugin, path);
                dialog.destroy();
                showMessage(`已按模板新建笔记：${path}`, 3500, "info");
                return;
            }
            if (mode === "task") {
                const title = taskTitleEl.value.trim();
                if (!title) {
                    showMessage("先填写任务标题", 3000, "info");
                    statusEl.textContent = "";
                    return;
                }
                if (!plannerLoaded()) {
                    showMessage("planner 尚未加载，请先打开一次计划面板或重启插件", 4000, "error");
                    statusEl.textContent = "planner 未加载";
                    return;
                }
                const due = q<HTMLInputElement>('[data-role="task-due"]').value || undefined;
                const priority = Number(q<HTMLSelectElement>('[data-role="task-priority"]').value) || 0;
                addTask(plugin, {title, due, priority: priority as any, tags: ["quickadd"]});
                await savePrefs(plugin, {...prefs, mode});
                dialog.destroy();
                showMessage(`已加入待办收集箱：${title}`, 3000, "info");
                return;
            }
            if (mode === "selection") {
                const selection = getVisibleMarkdownSelection(plugin);
                if (!selection.trim()) {
                    showMessage("当前笔记没有选中的文本，请先在编辑器里选中内容", 3500, "info");
                    statusEl.textContent = "";
                    return;
                }
                const rawTemplate = contentEl.value.trim() || "> {{SELECTION}}";
                const targetRaw = q<HTMLInputElement>('[data-role="sel-path"]').value.trim();
                await preflightTexts([rawTemplate, targetRaw], visibleNow?.path ? basename(visibleNow.path).replace(/\.md$/i, "") : "");
                const fmtCtx: QuickAddFormatContext = {
                    ...prefsFormatBase(),
                    selection,
                    title: visibleNow?.path ? basename(visibleNow.path).replace(/\.md$/i, "") : "",
                    activePath: visibleNow?.path || "",
                    activeText: visibleNow?.text || "",
                    variables: onePageVars,
                };
                let content = await expandQuickAddVarsAsync(rawTemplate, fmtCtx);
                if (!content.trim()) content = selection;
                if (targetRaw) {
                    const path = normalizePath(await expandQuickAddVarsAsync(targetRaw, fmtCtx));
                    await appendContent(path, content, false);
                    await savePrefs(plugin, {...prefs, mode: "selection", targetPath: targetRaw});
                    dialog.destroy();
                    showMessage(`已捕获选区到：${path}`, 3500, "info");
                    return;
                }
                if (insertMarkdownIntoVisibleTab(plugin, content)) {
                    await savePrefs(plugin, {...prefs, mode: "selection", targetPath: ""});
                    dialog.destroy();
                    showMessage("已捕获选区到当前笔记", 3000, "info");
                    return;
                }
                const visible = getVisibleMarkdownContent(plugin);
                if (visible?.path) {
                    await appendContent(visible.path, content, false);
                    await savePrefs(plugin, {...prefs, mode: "selection", targetPath: ""});
                    dialog.destroy();
                    showMessage(`已捕获选区到当前笔记：${visible.path}`, 3500, "info");
                    return;
                }
                throw new Error("没有可见的当前笔记，请填写目标笔记路径");
            }
            const title = mode === "new" ? newTitleEl.value.trim() : mode === "daily" ? today : "";
            const noteTitle = basename(notePathEl.value.trim()).replace(/\.[^.]+$/, "");
            await preflightTexts([contentEl.value, mode === "new" ? title : ""], title || noteTitle || "笔记");
            const content = await expandQuickAddVarsAsync(contentEl.value, {
                ...prefsFormatBase(),
                title: title || noteTitle || "笔记",
                activePath: visibleNow?.path || "",
                activeText: visibleNow?.text || "",
                variables: onePageVars,
            });
            if (!content.trim()) {
                showMessage("先输入要添加的内容", 3000, "info");
                statusEl.textContent = "";
                return;
            }
            if (mode === "daily") {
                const folder = normalizePath(dailyFolderEl.value.trim() || "daily");
                const path = joinPath(folder, `${today}.md`);
                await appendContent(path, content, false, `# ${today}\n\n`);
                await savePrefs(plugin, {...prefs, mode, dailyFolder: dailyFolderEl.value.trim() || "daily"});
                dialog.destroy();
                showMessage(`已追加到今日笔记：${path}`, 3500, "info");
                return;
            }
            if (mode === "note") {
                const path = normalizePath(notePathEl.value.trim());
                if (!path) {
                    showMessage("先填写目标笔记路径", 3000, "info");
                    statusEl.textContent = "";
                    return;
                }
                const prepend = q<HTMLSelectElement>('[data-role="append-mode"]').value === "prepend";
                await appendContent(path, content, prepend);
                await savePrefs(plugin, {...prefs, mode, targetPath: notePathEl.value.trim(), appendMode: prepend ? "prepend" : "append"});
                dialog.destroy();
                showMessage(`已${prepend ? "前置" : "追加"}到：${path}`, 3500, "info");
                return;
            }
            // 新建笔记
            const titleValue = newTitleEl.value.trim();
            if (!titleValue) {
                showMessage("先填写笔记标题", 3000, "info");
                statusEl.textContent = "";
                return;
            }
            const folder = normalizePath(newFolderEl.value.trim() || "inbox");
            if (/^\/data\//.test(folder)) await ensureFolder(folder);
            const expandedNewTitle = await expandQuickAddVarsAsync(titleValue, {...prefsFormatBase(), title: titleValue, variables: onePageVars});
            const fileName = `${sanitizeFilename(expandedNewTitle)}.md`;
            const path = joinPath(folder, fileName);
            await writeFile(path, `${content.trim()}\n`);
            await savePrefs(plugin, {...prefs, mode, newFolder: newFolderEl.value.trim() || "inbox"});
            plugin.refreshFileTrees?.();
            openMarkdownTab(plugin, path);
            dialog.destroy();
            showMessage(`已新建笔记：${path}`, 3500, "info");
        } catch (e) {
            statusEl.textContent = `添加失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
        }
    });
    q<HTMLButtonElement>('[data-act="copy-preview"]').addEventListener("click", async () => {
        const title = mode === "new" ? newTitleEl.value.trim() : mode === "daily" ? todayKey() : "";
        const visibleNow = getVisibleMarkdownContent(plugin);
        const noteTitle = mode === "note" ? basename(notePathEl.value.trim()).replace(/\.[^.]+$/, "") : "";
        let text = "";
        try {
            const previewVars = new Map<string, string>();
            await preflightQuickAddOnePage(prefs, previewVars, {
                texts: [contentEl.value, mode === "new" ? title : ""].filter(Boolean),
                inheritedEnabled: prefs.onePageInputEnabled === true,
                title: title || noteTitle || "笔记",
                activeText: visibleNow?.text || "",
                activePath: visibleNow?.path || "",
                templateFolder: prefs.templateFolder,
            });
            text = await expandQuickAddVarsAsync(contentEl.value, {
                ...prefsFormatBase(),
                title: title || noteTitle || "笔记",
                activePath: visibleNow?.path || "",
                activeText: visibleNow?.text || "",
                variables: previewVars,
            });
        } catch (e) {
            statusEl.textContent = `展开失败：${(e as Error)?.message || e}`;
            return;
        }
        if (!text.trim()) {
            showMessage("没有可复制的内容", 2500, "info");
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            statusEl.textContent = "已复制展开后的内容";
        } catch {
            statusEl.textContent = "复制失败，请手动选择复制";
        }
    });

    // ===== 宏 / 组合选择 =====
    const macroSelectEl = q<HTMLSelectElement>('[data-role="macro-select"]');
    const macroEditorEl = q<HTMLElement>('[data-role="macro-editor"]');
    const macroStatusEl = q<HTMLElement>('[data-role="macro-status"]');
    let selectedMacroKey = "";
    let macroSaveTimer = 0;
    const scheduleMacroSave = () => {
        window.clearTimeout(macroSaveTimer);
        macroSaveTimer = window.setTimeout(() => { void savePrefs(plugin, {...prefs, mode}); }, 350);
    };
    const actionOptionsHTML = (current: QuickAddAction): string =>
        QUICKADD_ACTIONS.map(a => `<option value="${a.id}" ${a.id === current ? "selected" : ""}>${esc(a.label)}</option>`).join("");
    const templateOptionsHTML = (current: string): string => {
        if (!templateItems.length) return `<option value="">（请先在「模板」设置里配置模板文件夹）</option>`;
        return templateItems.map(t => `<option value="${esc(t.path)}" ${t.path === current ? "selected" : ""}>${esc(t.name)}</option>`).join("");
    };
    const renderStepFields = (body: HTMLElement, step: QuickAddStep) => {
        if (step.action === "daily") {
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>追加内容（支持 {{date}} / {{time}} / {{title}}）</span>
                <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>
                <label class="syfe-quickadd__fieldblock"><span>每日笔记目录（留空用快速添加面板里的每日目录）</span>
                <input class="b3-text-field" data-field="folder" value="${esc(step.folder || "")}" placeholder="daily" /></label>`;
        } else if (step.action === "note") {
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>目标笔记路径</span>
                <input class="b3-text-field" data-field="path" value="${esc(step.path || "")}" placeholder="/data/笔记.md" /></label>
                <div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>写入位置</span>
                        <select class="b3-select" data-field="prepend">
                            <option value="false" ${step.prepend ? "" : "selected"}>追加到文末</option>
                            <option value="true" ${step.prepend ? "selected" : ""}>插入到正文开头</option>
                        </select></label>
                </div>
                <label class="syfe-quickadd__fieldblock"><span>内容（支持 {{date}} 等变量）</span>
                <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>`;
        } else if (step.action === "new") {
            body.innerHTML = `<div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>保存目录</span>
                        <input class="b3-text-field" data-field="folder" value="${esc(step.folder || "")}" placeholder="inbox" /></label>
                    <label class="syfe-quickadd__fieldblock"><span>笔记标题</span>
                        <input class="b3-text-field" data-field="title" value="${esc(step.title || "")}" placeholder="新笔记" /></label>
                </div>
                <label class="syfe-quickadd__fieldblock"><span>正文（留空则写入标题）</span>
                    <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>`;
        } else if (step.action === "template") {
            body.innerHTML = `<div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>模板</span>
                        <select class="b3-select" data-field="templatePath">${templateOptionsHTML(step.templatePath || "")}</select></label>
                    <label class="syfe-quickadd__fieldblock"><span>保存目录</span>
                        <input class="b3-text-field" data-field="folder" value="${esc(step.folder || "")}" placeholder="inbox" /></label>
                </div>
                <label class="syfe-quickadd__fieldblock"><span>笔记标题</span>
                    <input class="b3-text-field" data-field="title" value="${esc(step.title || "")}" placeholder="模板笔记标题" /></label>`;
        } else if (step.action === "selection") {
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>目标笔记路径（留空则插入当前笔记光标处）</span>
                <input class="b3-text-field" data-field="path" value="${esc(step.path || "")}" placeholder="/data/笔记.md" /></label>
                <label class="syfe-quickadd__fieldblock"><span>写入位置</span>
                    <select class="b3-select" data-field="prepend">
                        <option value="false" ${step.prepend ? "" : "selected"}>追加到文末</option>
                        <option value="true" ${step.prepend ? "selected" : ""}>插入到正文开头</option>
                    </select></label>
                <label class="syfe-quickadd__fieldblock"><span>捕获模板（留空默认 &gt; {{SELECTION}}；支持 {{SELECTION}} / {{DATE}} / {{VALUE}} 等）</span>
                <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>`;
        } else if (step.action === "canvas") {
            body.innerHTML = `<div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>Canvas 文件路径（留空 = 当前打开的 Canvas 页签）</span>
                        <input class="b3-text-field" data-field="path" value="${esc(step.path || "")}" placeholder="/data/board.canvas" /></label>
                    <label class="syfe-quickadd__fieldblock"><span>节点 id（留空 = 当前选中的唯一节点）</span>
                        <input class="b3-text-field" data-field="canvasNodeId" value="${esc(step.canvasNodeId || "")}" placeholder="可选" /></label>
                </div>
                <label class="syfe-quickadd__fieldblock"><span>写入位置</span>
                    <select class="b3-select" data-field="prepend">
                        <option value="false" ${step.prepend ? "" : "selected"}>追加到节点末尾</option>
                        <option value="true" ${step.prepend ? "selected" : ""}>插入到节点开头</option>
                    </select></label>
                <label class="syfe-quickadd__fieldblock"><span>捕获内容（支持 {{DATE}} / {{VALUE}} / {{SELECTION}} 等变量）</span>
                    <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>`;
        } else if (step.action === "command") {
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>插件命令（langKey 或命令名，可在命令面板中查看）</span>
                <input class="b3-text-field" data-field="command" value="${esc(step.command || "")}" placeholder="例如 openQuickAdd 或 打开快速添加" /></label>`;
        } else if (step.action === "wait") {
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>等待毫秒数（默认 500）</span>
                <input class="b3-text-field" type="number" min="0" step="100" data-field="delay" value="${esc(String(step.delay ?? ""))}" placeholder="500" /></label>`;
        } else if (step.action === "macro") {
            const macroOptions = [`<option value="">（选择宏）</option>`]
                .concat((prefs.macros || []).map(m => `<option value="${esc(m.id)}" ${m.id === step.macroId ? "selected" : ""}>${esc(m.name)}</option>`));
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>要执行的宏（最多嵌套 3 层，禁止循环引用）</span>
                <select class="b3-select" data-field="macroId">${macroOptions.join("")}</select></label>`;
        } else if (step.action === "ai") {
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>AI 动作</span>
                    <select class="b3-select" data-field="aiAction">
                        <option value="generate" ${step.aiAction === "generate" || !step.aiAction ? "selected" : ""}>自定义提示词生成</option>
                        <option value="summarize" ${step.aiAction === "summarize" ? "selected" : ""}>总结当前笔记 / 选区</option>
                        <option value="rewrite" ${step.aiAction === "rewrite" ? "selected" : ""}>改写当前选区 / 提示词</option>
                        <option value="continue" ${step.aiAction === "continue" ? "selected" : ""}>续写当前笔记</option>
                    </select></label>
                <div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>输出方式</span>
                        <select class="b3-select" data-field="aiOutput">
                            <option value="append" ${step.aiOutput === "append" || !step.aiOutput ? "selected" : ""}>追加 / 前置到目标笔记</option>
                            <option value="insert" ${step.aiOutput === "insert" ? "selected" : ""}>插入当前笔记光标处</option>
                            <option value="new" ${step.aiOutput === "new" ? "selected" : ""}>生成新笔记</option>
                            <option value="clipboard" ${step.aiOutput === "clipboard" ? "selected" : ""}>仅复制到剪贴板</option>
                        </select></label>
                    <label class="syfe-quickadd__fieldblock"><span>写入位置（追加时）</span>
                        <select class="b3-select" data-field="prepend">
                            <option value="false" ${step.prepend ? "" : "selected"}>追加到文末</option>
                            <option value="true" ${step.prepend ? "selected" : ""}>插入到正文开头</option>
                        </select></label>
                </div>
                <div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>目标笔记路径（追加时）</span>
                        <input class="b3-text-field" data-field="path" value="${esc(step.path || "")}" placeholder="留空 = 当前笔记" /></label>
                    <label class="syfe-quickadd__fieldblock"><span>新建目录 / 标题（新建时）</span>
                        <input class="b3-text-field" data-field="folder" value="${esc(step.folder || "")}" placeholder="inbox" /></label>
                </div>
                <label class="syfe-quickadd__fieldblock"><span>新建笔记标题（可选）</span>
                    <input class="b3-text-field" data-field="title" value="${esc(step.title || "")}" placeholder="留空按提示词自动命名" /></label>
                <label class="syfe-quickadd__fieldblock"><span>系统提示词（可选）</span>
                    <input class="b3-text-field" data-field="systemPrompt" value="${esc(step.systemPrompt || "")}" placeholder="留空使用默认笔记助手提示词" /></label>
                <label class="syfe-quickadd__fieldblock"><span>提示词（支持 {{date}} / {{selection}} 等变量）</span>
                    <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>`;
        } else if (step.action === "task") {
            body.innerHTML = `<div class="syfe-quickadd__stepgrid">
                    <label class="syfe-quickadd__fieldblock"><span>任务标题</span>
                        <input class="b3-text-field" data-field="title" value="${esc(step.title || "")}" placeholder="要做什么？" /></label>
                    <label class="syfe-quickadd__fieldblock"><span>截止日期（YYYY-MM-DD / today / tomorrow）</span>
                        <input class="b3-text-field" data-field="due" value="${esc(step.due || "")}" placeholder="可留空" /></label>
                    <label class="syfe-quickadd__fieldblock"><span>优先级</span>
                        <select class="b3-select" data-field="priority">
                            <option value="0" ${!step.priority ? "selected" : ""}>普通</option>
                            <option value="1" ${step.priority === 1 ? "selected" : ""}>低</option>
                            <option value="2" ${step.priority === 2 ? "selected" : ""}>中</option>
                            <option value="3" ${step.priority === 3 ? "selected" : ""}>高</option>
                        </select></label>
                </div>`;
        } else {
            body.innerHTML = `<label class="syfe-quickadd__fieldblock"><span>备注内容（可选）</span>
                <textarea class="b3-text-field" data-field="content" rows="2">${esc(step.content || "")}</textarea></label>`;
        }
        body.querySelectorAll<HTMLElement>("[data-field]").forEach(el => {
            const field = el.dataset.field as keyof QuickAddStep;
            const evt = el.tagName === "SELECT" ? "change" : "input";
            el.addEventListener(evt, () => {
                const input = el as HTMLInputElement;
                let value: any = input.value;
                if (field === "priority") value = Number(value) || 0;
                if (field === "delay") value = Math.max(0, Number(value) || 0);
                if (field === "prepend") value = value === "true";
                (step as any)[field] = value;
                scheduleMacroSave();
            });
        });
    };
    const renderSteps = (container: HTMLElement, steps: QuickAddStep[], refresh: () => void) => {
        for (let idx = 0; idx < steps.length; idx++) {
            const step = steps[idx];
            const card = document.createElement("div");
            card.className = "syfe-quickadd__step";
            card.innerHTML = `<div class="syfe-quickadd__step-head">
                <span class="syfe-quickadd__stepno">步骤 ${idx + 1}</span>
                <select class="b3-select syfe-quickadd__stepaction">${actionOptionsHTML(step.action)}</select>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" data-step-act="up" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
                <button class="b3-button b3-button--text" data-step-act="down" ${idx === steps.length - 1 ? "disabled" : ""} title="下移">↓</button>
                <button class="b3-button b3-button--text" data-step-act="remove" title="删除步骤">删除</button>
            </div>
            <div class="syfe-quickadd__step-body"></div>`;
            const actionSel = card.querySelector(".syfe-quickadd__stepaction") as HTMLSelectElement;
            actionSel.addEventListener("change", () => {
                step.action = actionSel.value as QuickAddAction;
                scheduleMacroSave();
                refresh();
            });
            card.querySelector('[data-step-act="up"]')?.addEventListener("click", () => {
                if (idx <= 0) return;
                [steps[idx - 1], steps[idx]] = [steps[idx], steps[idx - 1]];
                scheduleMacroSave();
                refresh();
            });
            card.querySelector('[data-step-act="down"]')?.addEventListener("click", () => {
                if (idx >= steps.length - 1) return;
                [steps[idx + 1], steps[idx]] = [steps[idx], steps[idx + 1]];
                scheduleMacroSave();
                refresh();
            });
            card.querySelector('[data-step-act="remove"]')?.addEventListener("click", () => {
                steps.splice(idx, 1);
                scheduleMacroSave();
                refresh();
            });
            renderStepFields(card.querySelector(".syfe-quickadd__step-body") as HTMLElement, step);
            const onePageRow = document.createElement("div");
            onePageRow.className = "syfe-quickadd__step-onepage";
            onePageRow.innerHTML = `<label class="syfe-quickadd__row"><span>单页输入</span>
                <select class="b3-select" data-role="step-one-page">
                    <option value="" ${!step.onePageInput ? "selected" : ""}>跟随全局设置</option>
                    <option value="always" ${step.onePageInput === "always" ? "selected" : ""}>总是单页收集</option>
                    <option value="never" ${step.onePageInput === "never" ? "selected" : ""}>从不单页（逐项询问）</option>
                </select></label>`;
            const onePageSel = onePageRow.querySelector('[data-role="step-one-page"]') as HTMLSelectElement;
            onePageSel.addEventListener("change", () => {
                step.onePageInput = onePageSel.value === "always" || onePageSel.value === "never" ? onePageSel.value : "";
                scheduleMacroSave();
            });
            card.querySelector(".syfe-quickadd__step-body")?.appendChild(onePageRow);
            container.appendChild(card);
        }
        const addBtn = document.createElement("button");
        addBtn.className = "b3-button b3-button--outline syfe-quickadd__stepadd";
        addBtn.textContent = "＋ 添加步骤";
        addBtn.addEventListener("click", () => {
            steps.push({id: newId("step"), action: "daily", content: ""});
            scheduleMacroSave();
            refresh();
        });
        container.appendChild(addBtn);
    };
    const renderMacroSelect = () => {
        const macros = prefs.macros || [];
        const multis = prefs.multiChoices || [];
        const parts: string[] = [`<option value="">（选择宏或组合）</option>`];
        if (macros.length) {
            parts.push(`<optgroup label="宏">${macros.map(m => `<option value="macro:${esc(m.id)}">${esc(m.name)}</option>`).join("")}</optgroup>`);
        }
        if (multis.length) {
            parts.push(`<optgroup label="组合选择">${multis.map(m => `<option value="multi:${esc(m.id)}">${esc(m.name)}</option>`).join("")}</optgroup>`);
        }
        macroSelectEl.innerHTML = parts.join("");
        const valid = selectedMacroKey && (macros.some(m => `macro:${m.id}` === selectedMacroKey) || multis.some(m => `multi:${m.id}` === selectedMacroKey));
        if (!valid) {
            selectedMacroKey = macros.length ? `macro:${macros[0].id}` : multis.length ? `multi:${multis[0].id}` : "";
        }
        macroSelectEl.value = selectedMacroKey;
    };
    const runStepList = async (steps: QuickAddStep[], label: string) => {
        if (!steps.length) {
            macroStatusEl.textContent = `${label}：没有可执行的步骤`;
            return;
        }
        macroStatusEl.textContent = `${label} · 准备执行…`;
        const res = await runQuickAddSteps(plugin, steps, prefs, msg => {
            macroStatusEl.textContent = `${label} · ${msg}`;
        });
        await savePrefs(plugin, {...prefs, mode});
        if (!res.ok) {
            macroStatusEl.textContent = `${label} · ${res.error || "执行失败"}`;
            showMessage(res.error || "宏执行失败", 5000, "error");
            return;
        }
        if (res.createdPath) openMarkdownTab(plugin, res.createdPath);
        macroStatusEl.textContent = `${label} · ${res.summaries.join("；")}`;
        showMessage(`${label} 执行完成（${res.summaries.length} 步）`, 3200, "info");
    };
    const renderMacroEditor = () => {
        macroEditorEl.innerHTML = "";
        if (!selectedMacroKey) {
            macroEditorEl.innerHTML = `<div class="syfe-quickadd__empty">还没有宏或组合选择。点上方「新建宏」或「新建组合选择」开始配置。</div>`;
            return;
        }
        const sep = selectedMacroKey.indexOf(":");
        const kind = selectedMacroKey.slice(0, sep);
        const id = selectedMacroKey.slice(sep + 1);
        if (kind === "macro") {
            const macro = (prefs.macros || []).find(m => m.id === id);
            if (!macro) { selectedMacroKey = ""; renderMacroSelect(); renderMacroEditor(); return; }
            macroEditorEl.innerHTML = `<label class="syfe-quickadd__row"><span>宏名称</span>
                    <input class="b3-text-field fn__flex-1" data-role="macro-name" value="${esc(macro.name)}" /></label>
                <div class="syfe-quickadd__steps" data-role="macro-steps"></div>`;
            const nameEl = macroEditorEl.querySelector('[data-role="macro-name"]') as HTMLInputElement;
            nameEl.addEventListener("input", () => { macro.name = nameEl.value; scheduleMacroSave(); });
            nameEl.addEventListener("change", () => {
                macro.name = nameEl.value.trim() || "未命名宏";
                nameEl.value = macro.name;
                scheduleMacroSave();
                renderMacroSelect();
            });
            renderSteps(macroEditorEl.querySelector('[data-role="macro-steps"]') as HTMLElement, macro.steps, renderMacroEditor);
            return;
        }
        const multi = (prefs.multiChoices || []).find(m => m.id === id);
        if (!multi) { selectedMacroKey = ""; renderMacroSelect(); renderMacroEditor(); return; }
        macroEditorEl.innerHTML = `<label class="syfe-quickadd__row"><span>组合名称</span>
                <input class="b3-text-field fn__flex-1" data-role="multi-name" value="${esc(multi.name)}" /></label>
            <div class="syfe-quickadd__hint">组合选择：运行时挑选下方某个选项，只执行该选项里的步骤。</div>
            <div data-role="multi-options"></div>
            <button class="b3-button b3-button--outline syfe-quickadd__stepadd" data-act="multi-option-add">＋ 添加选项</button>`;
        const multiNameEl = macroEditorEl.querySelector('[data-role="multi-name"]') as HTMLInputElement;
        multiNameEl.addEventListener("input", () => { multi.name = multiNameEl.value; scheduleMacroSave(); });
        multiNameEl.addEventListener("change", () => {
            multi.name = multiNameEl.value.trim() || "未命名组合";
            multiNameEl.value = multi.name;
            scheduleMacroSave();
            renderMacroSelect();
        });
        const optionsEl = macroEditorEl.querySelector('[data-role="multi-options"]') as HTMLElement;
        multi.options.forEach((opt, oi) => {
            const card = document.createElement("div");
            card.className = "syfe-quickadd__option";
            card.innerHTML = `<div class="syfe-quickadd__option-head">
                <span class="syfe-quickadd__stepno">选项 ${oi + 1}</span>
                <input class="b3-text-field fn__flex-1" data-role="option-label" value="${esc(opt.label)}" placeholder="选项名称" />
                <button class="b3-button" data-option-act="run">▶ 运行</button>
                <button class="b3-button b3-button--text" data-option-act="up" ${oi === 0 ? "disabled" : ""}>↑</button>
                <button class="b3-button b3-button--text" data-option-act="down" ${oi === multi.options.length - 1 ? "disabled" : ""}>↓</button>
                <button class="b3-button b3-button--text" data-option-act="remove">删除</button>
            </div>
            <div class="syfe-quickadd__steps" data-role="option-steps"></div>`;
            const labelEl = card.querySelector('[data-role="option-label"]') as HTMLInputElement;
            labelEl.addEventListener("input", () => { opt.label = labelEl.value; scheduleMacroSave(); });
            labelEl.addEventListener("change", () => {
                opt.label = labelEl.value.trim() || "选项";
                labelEl.value = opt.label;
                scheduleMacroSave();
            });
            card.querySelector('[data-option-act="run"]')?.addEventListener("click", () => {
                opt.label = labelEl.value.trim() || opt.label;
                void runStepList(opt.steps, `组合「${multi.name}」/ ${opt.label}`);
            });
            card.querySelector('[data-option-act="up"]')?.addEventListener("click", () => {
                if (oi <= 0) return;
                [multi.options[oi - 1], multi.options[oi]] = [multi.options[oi], multi.options[oi - 1]];
                scheduleMacroSave();
                renderMacroEditor();
            });
            card.querySelector('[data-option-act="down"]')?.addEventListener("click", () => {
                if (oi >= multi.options.length - 1) return;
                [multi.options[oi + 1], multi.options[oi]] = [multi.options[oi], multi.options[oi + 1]];
                scheduleMacroSave();
                renderMacroEditor();
            });
            card.querySelector('[data-option-act="remove"]')?.addEventListener("click", () => {
                multi.options.splice(oi, 1);
                scheduleMacroSave();
                renderMacroEditor();
            });
            renderSteps(card.querySelector('[data-role="option-steps"]') as HTMLElement, opt.steps, renderMacroEditor);
            optionsEl.appendChild(card);
        });
        macroEditorEl.querySelector('[data-act="multi-option-add"]')?.addEventListener("click", () => {
            multi.options.push({
                id: newId("option"),
                label: `选项 ${multi.options.length + 1}`,
                steps: [{id: newId("step"), action: "daily", content: ""}],
            });
            scheduleMacroSave();
            renderMacroEditor();
        });
    };
    macroSelectEl.addEventListener("change", () => {
        selectedMacroKey = macroSelectEl.value;
        macroStatusEl.textContent = "";
        renderMacroEditor();
    });
    root.querySelector('[data-act="macro-new"]')?.addEventListener("click", () => {
        if (!prefs.macros) prefs.macros = [];
        const macro: QuickAddMacro = {
            id: newId("macro"),
            name: `宏 ${prefs.macros.length + 1}`,
            steps: [{id: newId("step"), action: "daily", content: ""}],
        };
        prefs.macros.push(macro);
        selectedMacroKey = `macro:${macro.id}`;
        scheduleMacroSave();
        renderMacroSelect();
        renderMacroEditor();
    });
    root.querySelector('[data-act="multi-new"]')?.addEventListener("click", () => {
        if (!prefs.multiChoices) prefs.multiChoices = [];
        const multi: QuickAddMultiChoice = {
            id: newId("multi"),
            name: `组合选择 ${prefs.multiChoices.length + 1}`,
            options: [{
                id: newId("option"),
                label: "选项 1",
                steps: [{id: newId("step"), action: "daily", content: ""}],
            }],
        };
        prefs.multiChoices.push(multi);
        selectedMacroKey = `multi:${multi.id}`;
        scheduleMacroSave();
        renderMacroSelect();
        renderMacroEditor();
    });
    root.querySelector('[data-act="macro-delete"]')?.addEventListener("click", () => {
        if (!selectedMacroKey) return;
        const [kind, id] = selectedMacroKey.split(":");
        if (kind === "macro") prefs.macros = (prefs.macros || []).filter(m => m.id !== id);
        else prefs.multiChoices = (prefs.multiChoices || []).filter(m => m.id !== id);
        selectedMacroKey = "";
        macroStatusEl.textContent = "已删除";
        scheduleMacroSave();
        renderMacroSelect();
        renderMacroEditor();
    });
    root.querySelector('[data-act="macro-run"]')?.addEventListener("click", () => {
        if (!selectedMacroKey) {
            showMessage("先选择或新建一个宏", 2600, "info");
            return;
        }
        const [kind, id] = selectedMacroKey.split(":");
        if (kind === "macro") {
            const macro = (prefs.macros || []).find(m => m.id === id);
            if (macro) void runStepList(macro.steps, `宏「${macro.name}」`);
            return;
        }
        const multi = (prefs.multiChoices || []).find(m => m.id === id);
        if (!multi) return;
        if (multi.options.length === 1) {
            const opt = multi.options[0];
            void runStepList(opt.steps, `组合「${multi.name}」/ ${opt.label}`);
        } else {
            macroStatusEl.textContent = "组合选择包含多个选项，请点下方某个选项的「▶ 运行」";
            showMessage("请在下方选项里点「运行」选择要执行的动作", 3000, "info");
        }
    });

    // ===== 包导入导出 =====
    root.querySelector('[data-act="package-export"]')?.addEventListener("click", async () => {
        try {
            const out = await exportQuickAddPackageToFile(prefs, String(plugin?.manifest?.version || ""));
            macroStatusEl.textContent = `已导出包：${out.path}（${out.pkg.choices.length} 项）`;
            plugin?.refreshFileTrees?.();
            showMessage(`已导出快速添加包：${out.path}`, 4200, "info");
        } catch (e) {
            macroStatusEl.textContent = `导出失败：${(e as Error)?.message || e}`;
            showMessage(macroStatusEl.textContent, 4500, "error");
        }
    });
    root.querySelector('[data-act="package-import"]')?.addEventListener("click", () => {
        let settled = false;
        const dlg = new Dialog({
            title: "导入 QuickAdd 包",
            width: "580px",
            content: `<div class="b3-dialog__content syfe-quickadd__pkgimport">
                <div class="syfe-quickadd__hint">粘贴 <code>.quickadd.json</code> 包内容。同 id 的宏 / 组合选择会覆盖，新 id 追加；全局变量与日期别名按名称合并。</div>
                <textarea class="b3-text-field syfe-quickadd__varsarea" id="syfe-qa-pkg-input" rows="12" placeholder="粘贴包 JSON…"></textarea>
                <div class="syfe-quickadd-modal__actions">
                    <button type="button" class="b3-button b3-button--outline" id="syfe-qa-pkg-cancel">取消</button>
                    <button type="button" class="b3-button" id="syfe-qa-pkg-ok">导入</button>
                </div>
            </div>`,
        });
        const input = dlg.element.querySelector("#syfe-qa-pkg-input") as HTMLTextAreaElement;
        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            let merged: QuickAddPackageMergeResult | null = null;
            if (ok) {
                try {
                    merged = mergeQuickAddPackage(prefs, input.value);
                } catch (e) {
                    showMessage(`导入失败：${(e as Error)?.message || e}`, 4500, "error");
                    settled = false;
                    return;
                }
            }
            try { dlg.destroy(); } catch { /* ignore */ }
            if (!merged) return;
            prefs.macros = merged.prefs.macros;
            prefs.multiChoices = merged.prefs.multiChoices;
            prefs.globalVariables = merged.prefs.globalVariables;
            prefs.dateAliases = merged.prefs.dateAliases;
            globalVarsEl.value = formatQuickAddKeyValueLines(prefs.globalVariables);
            dateAliasesEl.value = formatQuickAddKeyValueLines(prefs.dateAliases);
            void savePrefs(plugin, {...prefs, mode});
            renderMacroSelect();
            renderMacroEditor();
            const summary = `宏 +${merged.macrosAdded}/改${merged.macrosUpdated}，组合 +${merged.multisAdded}/改${merged.multisUpdated}，全局变量 ${merged.globalVariables}，日期别名 ${merged.dateAliases}`;
            macroStatusEl.textContent = `已导入：${summary}`;
            showMessage(`已导入快速添加包：${summary}`, 4200, "info");
        };
        dlg.element.querySelector("#syfe-qa-pkg-ok")?.addEventListener("click", () => finish(true));
        dlg.element.querySelector("#syfe-qa-pkg-cancel")?.addEventListener("click", () => finish(false));
        input.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") { ev.preventDefault(); finish(false); }
            else if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); finish(true); }
        });
        window.setTimeout(() => input.focus(), 30);
    });

    if (opts?.title) {
        newTitleEl.value = opts.title;
        tplTitleEl.value = opts.title;
    }
    refreshDailyFile();
    renderMacroSelect();
    renderMacroEditor();
    refreshMode();
    void refreshTemplates().then(() => {
        if (mode === "macro") renderMacroEditor();
    });
}