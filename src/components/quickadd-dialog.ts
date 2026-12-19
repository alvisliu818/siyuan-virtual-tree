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

export type QuickAddAction = "daily" | "note" | "new" | "template" | "task" | "selection" | "command" | "wait" | "macro" | "ai";

export interface QuickAddStep {
    id: string;
    action: QuickAddAction;
    content?: string;
    title?: string;
    folder?: string;
    path?: string;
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

interface QuickAddPrefs {
    mode?: string;
    dailyFolder?: string;
    targetPath?: string;
    newFolder?: string;
    appendMode?: "append" | "prepend";
    templateFolder?: string;
    templatePath?: string;
    macros?: QuickAddMacro[];
    multiChoices?: QuickAddMultiChoice[];
}

const QUICKADD_ACTIONS: {id: QuickAddAction; label: string}[] = [
    {id: "daily", label: "追加到每日笔记"},
    {id: "note", label: "追加/前置到指定笔记"},
    {id: "new", label: "新建笔记"},
    {id: "template", label: "按模板新建笔记"},
    {id: "task", label: "加入待办收集箱"},
    {id: "selection", label: "捕获当前选区到笔记/当前笔记"},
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
    return {...src, macros, multiChoices};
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

function parseQuickAddDefaultDate(raw: string, now = new Date()): Date | null {
    const s = raw.trim().toLowerCase();
    if (!s || s === "today") return new Date(now.getTime());
    if (s === "tomorrow") return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    if (s === "yesterday") return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const rel = /^(next|last)\s+(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/i.exec(s);
    if (rel) {
        const map: Record<string, number> = {sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6};
        const target = map[rel[2].toLowerCase().slice(0, 3)];
        let diff = target - now.getDay();
        if (rel[1].toLowerCase() === "next") {
            if (diff <= 0) diff += 7;
        } else if (diff >= 0) diff -= 7;
        return new Date(now.getFullYear(), now.getMonth(), now.getDate() + diff);
    }
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s);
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
    let clipboard = ctx.clipboard;
    const readClipboard = async () => {
        if (clipboard !== undefined) return clipboard ?? "";
        try { clipboard = await (navigator.clipboard?.readText?.() ?? ""); }
        catch { clipboard = ""; }
        return clipboard ?? "";
    };
    const resolveValueToken = async (spec: string, mods: Record<string, string>, flags: Set<string>): Promise<string> => {
        const label = mods.label || spec || "输入值";
        const optional = flags.has("optional");
        const cacheKey = mods.name || spec || "";
        if (cacheKey && !spec.includes(",") && variables.has(cacheKey)) {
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
        if (cacheKey && v !== "") variables.set(cacheKey, v);
        return v;
    };
    const resolveFileToken = async (folderArg: string, mods: Record<string, string>, flags: Set<string>): Promise<string> => {
        let folder = folderArg.trim();
        if (!folder) folder = "/data";
        else if (!folder.startsWith("/data/") && folder !== "/data") folder = joinPath("/data", folder.replace(/^\/+/, ""));
        const out: {path: string; name: string; size: number; updated: string}[] = [];
        try { await walkFiles(normalizePath(folder), out, {maxDirs: 200, maxFiles: 1200, exts: new Set(["md"])}); } catch { /* ignore */ }
        const candidates = out.filter(f => !f.path.includes("/.siyuan/"));
        const labels = candidates.map(f => f.path.replace(/^\/data\/?/, ""));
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
        const list = Array.isArray(picked) ? picked : [picked];
        const converted = list.map((p: string) => {
            const norm = normalizePath(String(p).startsWith("/data/") ? String(p) : joinPath("/data", String(p)));
            if (flags.has("link")) {
                const name = basename(norm).replace(/\.md$/i, "");
                return flags.has("alias") ? `[[${norm.replace(/^\/data\/?/, "")}|${name}]]` : `[[${norm.replace(/^\/data\/?/, "")}]]`;
            }
            if (flags.has("path")) return norm.replace(/^\/data\/?/, "");
            return norm;
        });
        return converted.join(mods.join || (flags.has("multi") ? "\n" : ""));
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
            return resolveValueToken(spec, mods, flags);
        }
        if (command === "VDATE" || command === "DATE_VARIABLE") {
            const comma = arg.indexOf(",");
            const varName = (comma >= 0 ? arg.slice(0, comma) : arg).trim() || "date";
            const fmt = (comma >= 0 ? arg.slice(comma + 1) : "").trim() || "YYYY-MM-DD";
            const cacheKey = mods.name || varName;
            if (variables.has(cacheKey)) return variables.get(cacheKey) || "";
            let defaultDate: Date | null = null;
            if (flags.has("today")) defaultDate = new Date(now.getTime());
            else if (mods.default) defaultDate = parseQuickAddDefaultDate(mods.default, now) || new Date(now.getTime());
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
                value = await resolveValueToken("", {label: key, ...mods}, flags);
            }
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
    };
}

/** 执行一个快速添加动作（常规模式与宏步骤共用）。 */
export async function runQuickAddStep(plugin: Plugin | any, step: QuickAddStep, prefs: QuickAddPrefs): Promise<QuickAddRunResult> {
    return runQuickAddStepInternal(plugin, step, prefs, {vars: new Map(), macroStack: []});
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
    return runQuickAddStepsInternal(plugin, steps, prefs, onProgress);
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
                <div class="syfe-quickadd__hint">读取设置「模板」里配置的模板文件夹，按目标路径渲染 Templater 变量/用户脚本（<code>tp.file.title</code>、<code>tp.date.now()</code> 等）。</div>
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
                    <button class="b3-button" data-act="macro-run">运行</button>
                </div>
                <div class="syfe-quickadd__hint">宏 = 按顺序执行多个快速添加动作；组合选择 = 提供一组选项，运行时挑选其中一个动作组执行。所有步骤均会展开 <code>{{date}}</code> 等变量。</div>
                <div class="syfe-quickadd__macro-status" data-role="macro-status"></div>
                <div class="syfe-quickadd__macro-editor" data-role="macro-editor"></div>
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
        contentWrap.hidden = mode === "task" || mode === "template" || mode === "macro";
        copyPreviewBtn.hidden = mode === "task" || mode === "template" || mode === "macro";
        const contentLabel = contentWrap.querySelector(".syfe-quickadd__label");
        if (contentLabel) {
            contentLabel.textContent = mode === "ai"
                ? "AI 提示词（支持 {{DATE}} / {{TITLE}} / {{SELECTION}} / {{VALUE}} 等变量）"
                : "内容（支持 {{DATE}} / {{TIME}} / {{TITLE}} / {{VALUE}} / {{VALUE:选项1,选项2}} / {{VDATE:名称,YYYY-MM-DD}} / {{RANDOM:1,10}} / {{SELECTION}} / {{CLIPBOARD}} / {{FILE:文件夹}} / {{FIELD:字段}} 与 |case:lower 等修饰符）";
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
                const expandedTitle = await expandQuickAddVarsAsync(titleValue, {plugin, title: titleValue});
                const path = joinPath(folder, `${sanitizeFilename(expandedTitle)}.md`);
                let text = "";
                try {
                    text = await renderTemplateForQuickAdd(templatePath, plugin, path);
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
                const fmtCtx: QuickAddFormatContext = {
                    plugin,
                    selection,
                    title: getVisibleMarkdownContent(plugin)?.path ? basename(getVisibleMarkdownContent(plugin)!.path).replace(/\.md$/i, "") : "",
                    activePath: getVisibleMarkdownContent(plugin)?.path || "",
                    activeText: getVisibleMarkdownContent(plugin)?.text || "",
                };
                let content = await expandQuickAddVarsAsync(rawTemplate, fmtCtx);
                if (!content.trim()) content = selection;
                const targetRaw = q<HTMLInputElement>('[data-role="sel-path"]').value.trim();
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
            const visibleNow = getVisibleMarkdownContent(plugin);
            const noteTitle = basename(notePathEl.value.trim()).replace(/\.[^.]+$/, "");
            const content = await expandQuickAddVarsAsync(contentEl.value, {
                plugin,
                title: title || noteTitle || "笔记",
                activePath: visibleNow?.path || "",
                activeText: visibleNow?.text || "",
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
            const expandedNewTitle = await expandQuickAddVarsAsync(titleValue, {plugin, title: titleValue});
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
            text = await expandQuickAddVarsAsync(contentEl.value, {
                plugin,
                title: title || noteTitle || "笔记",
                activePath: visibleNow?.path || "",
                activeText: visibleNow?.text || "",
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