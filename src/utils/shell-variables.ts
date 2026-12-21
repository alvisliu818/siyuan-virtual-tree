// Shell 命令变量解析：尽量对齐 Obsidian Shell Commands 的变量名与转义行为。
// 支持 {{variable}}（按 Shell 转义）与 {{!variable}}（原样），以及 :参数 形式。
import type {Plugin} from "siyuan";
import {readTextFile, querySQL, postJSON} from "../api/file";
import {getVisibleMarkdownContent} from "../tabs/markdown-tab";
import {getActiveNativeDocContext} from "./active-doc";
import {getWorkspacePath, toSystemPath, toFileLink} from "./system-path";
import {basename, dirname, extname} from "./path";
import {getNativeRequire} from "./native-require";
import {
    currentPlatform,
    getCustomVariables,
    getShellSettings,
    platformLabel,
    resolveShellId,
    type ShellCommandDef,
    type ShellFlavor,
    type ShellPlatform,
} from "./shell-model";

export interface ShellCaretInfo {
    text: string;
    line: number;
    column: number;
    offset: number;
}

export interface ShellEventData {
    type?: string;
    file?: string;
    title?: string;
    oldFile?: string;
    oldPath?: string;
    oldTitle?: string;
    folder?: string;
    folderName?: string;
    oldFolder?: string;
    oldFolderName?: string;
    tags?: string;
    [key: string]: any;
}

export interface ShellVariableOptions {
    file?: string;
    selection?: string;
    caret?: ShellCaretInfo;
    eventType?: string;
    eventData?: ShellEventData;
    promptValues?: Record<string, string>;
    output?: string;
    commandText?: string;
}

export interface ShellVariableContext {
    plugin: Plugin | null;
    file: string;
    fileSystemPath: string;
    text: string;
    selection: string;
    caret: ShellCaretInfo | null;
    eventType: string;
    eventData: ShellEventData;
    promptValues: Record<string, string>;
    /** 原生思源文档标题；为空时退回文件名 */
    title?: string;
    /** 原生思源文档所属笔记本名；为空时退回目录名 */
    folderName?: string;
    output: string;
    commandText: string;
    workspace: string;
    custom: Record<string, string>;
    settings: ReturnType<typeof getShellSettings>;
    cache: Map<string, string>;
    defaults: Record<string, string>;
}

function normalizeSlashes(p: string): string {
    return p.replace(/\\/g, "/");
}

function relativePath(fromDir: string, target: string): string {
    const from = normalizeSlashes(fromDir).replace(/\/+$/, "").split("/");
    const to = normalizeSlashes(target).split("/");
    let i = 0;
    while (i < from.length && i < to.length && from[i] === to[i]) i++;
    const up = new Array(Math.max(0, from.length - i)).fill("..");
    return [...up, ...to.slice(i)].join("/") || ".";
}

function splitFrontmatter(text: string): {yaml: string; body: string} {
    const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!m) return {yaml: "", body: text};
    return {yaml: m[1] || "", body: text.slice(m[0].length)};
}

interface YamlNode {[key: string]: any}

/** 极简 YAML：对象、数组、标量；满足 frontmatter 的常见查询。 */
function parseSimpleYaml(yaml: string): YamlNode {
    const root: YamlNode = {};
    const lines = yaml.split(/\r?\n/);
    const stack: Array<{indent: number; node: any}> = [{indent: -1, node: root}];
    for (const rawLine of lines) {
        if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
        const indent = rawLine.match(/^\s*/)?.[0].length || 0;
        const line = rawLine.trim();
        while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
        const parent = stack[stack.length - 1].node;
        if (line.startsWith("- ")) {
            if (!Array.isArray(parent)) continue;
            const val = line.slice(2).trim();
            parent.push(parseYamlScalar(val));
            continue;
        }
        const m = /^([^:]+):(.*)$/.exec(line);
        if (!m) continue;
        const key = m[1].trim().replace(/^["']|["']$/g, "");
        const rest = m[2].trim();
        if (!rest) {
            const child: any = {};
            parent[key] = child;
            stack.push({indent, node: child});
        } else if (rest === "[]") {
            parent[key] = [];
        } else if (rest.startsWith("[") && rest.endsWith("]")) {
            parent[key] = rest.slice(1, -1).split(",").map(x => parseYamlScalar(x.trim())).filter(Boolean);
        } else {
            parent[key] = parseYamlScalar(rest);
        }
    }
    return root;
}

function parseYamlScalar(value: string): any {
    if (value === "null" || value === "~") return null;
    if (value === "true") return true;
    if (value === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        return value.slice(1, -1).replace(/\\n/g, "\n");
    }
    return value;
}

function yamlLookup(node: any, path: string): any {
    const parts = path.split(".").filter(Boolean);
    let cur = node;
    for (const part of parts) {
        if (cur == null) return undefined;
        if (Array.isArray(cur) && /^\d+$/.test(part)) cur = cur[Number(part)];
        else if (typeof cur === "object") cur = cur[part];
        else return undefined;
    }
    return cur;
}

function yamlString(value: any): string {
    if (value == null) return "";
    if (Array.isArray(value)) return value.map(yamlString).join(",");
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
}

function extractTags(text: string, yaml: string): string[] {
    const tags = new Set<string>();
    try {
        const y = parseSimpleYaml(yaml);
        const raw = y.tags ?? y.tag;
        if (Array.isArray(raw)) raw.forEach(x => tags.add(String(x).replace(/^#/, "")));
        else if (typeof raw === "string") raw.split(/[,\s]+/).forEach(x => x && tags.add(x.replace(/^#/, "")));
    } catch {
        // 忽略 YAML 解析失败
    }
    const body = splitFrontmatter(text).body;
    const re = /(^|[^\w#])#([\p{L}\p{N}_/-]+)/gu;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body))) tags.add(m[2]);
    return [...tags];
}

/** 空格补齐的日期格式；支持常用 moment/dayjs token。 */
export function formatDate(date: Date, format: string): string {
    const pad = (n: number, len = 2) => String(n).padStart(len, "0");
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const monthsShort = months.map(m => m.slice(0, 3));
    const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const daysShort = days.map(d => d.slice(0, 3));
    const map: Record<string, string> = {
        YYYY: String(date.getFullYear()),
        YY: String(date.getFullYear()).slice(-2),
        MMMM: months[date.getMonth()],
        MMM: monthsShort[date.getMonth()],
        MM: pad(date.getMonth() + 1),
        M: String(date.getMonth() + 1),
        DD: pad(date.getDate()),
        D: String(date.getDate()),
        dddd: days[date.getDay()],
        ddd: daysShort[date.getDay()],
        HH: pad(date.getHours()),
        H: String(date.getHours()),
        hh: pad((date.getHours() % 12) || 12),
        h: String((date.getHours() % 12) || 12),
        mm: pad(date.getMinutes()),
        m: String(date.getMinutes()),
        ss: pad(date.getSeconds()),
        s: String(date.getSeconds()),
        SSS: pad(date.getMilliseconds(), 3),
        A: date.getHours() < 12 ? "AM" : "PM",
        a: date.getHours() < 12 ? "am" : "pm",
        Z: `${date.getTimezoneOffset() <= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(date.getTimezoneOffset()) / 60))}:${pad(Math.abs(date.getTimezoneOffset()) % 60)}`,
        ZZ: `${date.getTimezoneOffset() <= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(date.getTimezoneOffset()) / 60))}${pad(Math.abs(date.getTimezoneOffset()) % 60)}`,
        X: String(Math.floor(date.getTime() / 1000)),
        x: String(date.getTime()),
    };
    const tokenRe = /\[([^\]]*)]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|m|ss|s|SSS|A|a|ZZ|Z|X|x/g;
    return format.replace(tokenRe, (token, literal) => literal !== undefined ? literal : (map[token] ?? token));
}

function nodeEnv(name: string): string {
    try {
        const req = getNativeRequire();
        if (!req) return "";
        return String(req("process")?.env?.[name] ?? "");
    } catch {
        return "";
    }
}

function monacoSelection(tab: any): {selection: string; caret: ShellCaretInfo | null} {
    try {
        const editor = tab?._editor;
        const model = tab?._model;
        if (!editor || !model) return {selection: "", caret: null};
        const sel = editor.getSelection?.();
        const selection = sel && model.getValueInRange ? model.getValueInRange(sel) : "";
        const pos = editor.getPosition?.();
        let caret: ShellCaretInfo | null = null;
        if (pos && model.getLineContent) {
            const text = model.getLineContent(pos.lineNumber) || "";
            caret = {text, line: pos.lineNumber, column: pos.column, offset: model.getOffsetAt ? model.getOffsetAt(pos) : 0};
        }
        return {selection, caret};
    } catch {
        return {selection: "", caret: null};
    }
}

function cm6Selection(tab: any): {selection: string; caret: ShellCaretInfo | null} {
    try {
        const cm6 = tab?._cm6;
        if (!cm6) return {selection: "", caret: null};
        return {
            selection: typeof cm6.getSelection === "function" ? cm6.getSelection() : "",
            caret: typeof cm6.getCaret === "function" ? cm6.getCaret() : null,
        };
    } catch {
        return {selection: "", caret: null};
    }
}

function structuredSelection(tab: any): {selection: string; caret: ShellCaretInfo | null} {
    try {
        const structured = tab?._structured;
        if (!structured) return {selection: "", caret: null};
        let selection = "";
        try { selection = structured.selectionMarkdown?.() || ""; } catch { /* ignore */ }
        let caret: ShellCaretInfo | null = null;
        const view = structured.view;
        if (view?.state) {
            const sel = view.state.selection;
            const pos = sel?.head ?? sel?.from ?? 0;
            const line = view.state.doc.lineAt(pos);
            caret = {text: line.text, line: line.number, column: pos - line.from + 1, offset: pos};
        }
        return {selection, caret};
    } catch {
        return {selection: "", caret: null};
    }
}

export async function createShellVariableContext(plugin: Plugin | null, opts: ShellVariableOptions = {}): Promise<ShellVariableContext> {
    const visible = plugin ? getVisibleMarkdownContent(plugin as any) : null;
    let file = opts.file || visible?.path || "";
    let text = visible?.text || "";
    let selection = opts.selection ?? "";
    let caret = opts.caret ?? null;
    let nativeTitle = "";
    let nativeFolderName = "";
    // 原生思源文档：Markdown 页签不存在时，从当前 .protyle 读取文档路径/导出正文/选区。
    if (!visible) {
        try {
            const native = await getActiveNativeDocContext();
            if (native) {
                const sameNative = !opts.file || opts.file === native.filePath;
                if (!file) file = native.filePath;
                if (!text && sameNative) text = native.text;
                if (!selection && sameNative) selection = native.selection;
                if (!caret && sameNative) caret = native.caret;
                if (sameNative) nativeTitle = native.title;
                if (sameNative) nativeFolderName = native.folderName;
            }
        } catch {
            // 原生文档上下文读取失败时退化为仅使用传入的 file
        }
    }
    if (!text && file && /\.(md|markdown|txt)$/i.test(file)) {
        text = await readTextFile(file).catch(() => "");
    }
    if (!selection && !caret && visible?.tab) {
        const tab: any = visible.tab;
        const fromCm6 = cm6Selection(tab);
        selection = fromCm6.selection;
        caret = fromCm6.caret;
        if (!selection && !caret) {
            const fromStructured = structuredSelection(tab);
            selection = fromStructured.selection;
            caret = fromStructured.caret;
        }
        if (!selection && !caret) {
            const fromMonaco = monacoSelection(tab);
            selection = fromMonaco.selection;
            caret = fromMonaco.caret;
        }
    }
    const workspace = getWorkspacePath();
    const custom: Record<string, string> = {};
    for (const v of getCustomVariables()) if (v.name) custom[v.name] = v.value;
    const settings = getShellSettings();
    const defaults = {...settings.variableDefaults, ...(opts.promptValues ? {} : {})};
    return {
        plugin,
        file,
        fileSystemPath: file ? toSystemPath(file, workspace) : "",
        text,
        selection,
        caret,
        eventType: opts.eventType || "",
        eventData: opts.eventData || {},
        promptValues: opts.promptValues || {},
        title: nativeTitle,
        folderName: nativeFolderName,
        output: opts.output || "",
        commandText: opts.commandText || "",
        workspace,
        custom,
        settings,
        cache: new Map(),
        defaults: {...defaults, ...(opts.promptValues || {})},
    };
}

function stripExtension(name: string): string {
    return name ? basename(name).replace(/\.[^.]+$/, "") : "";
}

function getNewNoteFolderKernelPath(): string {
    const fileTree: any = (window as any)?.siyuan?.config?.fileTree || {};
    const box = String(fileTree.docCreateSaveBox || "").trim();
    if (!box) return "";
    let savePath = String(fileTree.docCreateSavePath || "").trim();
    if (!savePath || savePath === "/") savePath = "";
    if (savePath && !savePath.startsWith("/")) savePath = `/${savePath}`;
    return `/data/${box}${savePath}`;
}

async function eventFileText(ctx: ShellVariableContext): Promise<string> {
    if (typeof ctx.eventData?.content === "string") return ctx.eventData.content;
    const file = String(ctx.eventData?.file || ctx.eventData?.path || "");
    if (!file) return "";
    if (ctx.file && file === ctx.file && ctx.text) return ctx.text;
    const key = `event_file_content:${file}`;
    if (ctx.cache.has(key)) return ctx.cache.get(key) || "";
    const content = await readTextFile(file).catch(() => "");
    ctx.cache.set(key, content);
    return content;
}

async function resolveEventYaml(ctx: ShellVariableContext, name: string, args: string[]): Promise<string> {
    const text = await eventFileText(ctx);
    const y = parseSimpleYaml(splitFrontmatter(text).yaml);
    const key = args[0] || "";
    const value = yamlLookup(y, key);
    if (name === "event_yaml_content") return splitFrontmatter(text).yaml;
    if (name === "event_yaml_values") {
        const sep = args[1] ?? ",";
        return Array.isArray(value) ? value.map(yamlString).join(sep) : yamlString(value);
    }
    return yamlString(value);
}

async function getEventVariable(ctx: ShellVariableContext, name: string): Promise<string | undefined> {
    const data = ctx.eventData || {};
    const file = String(data.file || data.path || "");
    const oldFile = String(data.oldFile || data.oldPath || "");
    const folder = String(data.folder || "");
    const oldFolder = String(data.oldFolder || "");
    switch (name) {
        case "event_type":
            return ctx.eventType;
        case "event_file_path":
            return file;
        case "event_file_uri":
            return file ? (toFileLink(file) || file) : "";
        case "event_file_name":
            return file ? basename(file) : "";
        case "event_file_extension":
            return file ? extname(file).replace(/^\./, "") : "";
        case "event_file_dir":
            return file ? dirname(file) : "";
        case "event_title":
            return String(data.title || stripExtension(file));
        case "event_folder_name":
            return String(data.folderName || (folder ? basename(folder) : ""));
        case "event_folder_path":
            return folder;
        case "event_old_path":
            return oldFile;
        case "event_old_file_path":
            return oldFile;
        case "event_old_file_name":
            return oldFile ? basename(oldFile) : "";
        case "event_old_title":
            return String(data.oldTitle || stripExtension(oldFile));
        case "event_old_folder_path":
            return oldFolder;
        case "event_old_folder_name":
            return String(data.oldFolderName || (oldFolder ? basename(oldFolder) : ""));
        case "event_tags":
            if (data.tags !== undefined) return String(data.tags || "");
            {
                const eventText = await eventFileText(ctx);
                if (!eventText) return "";
                const split = splitFrontmatter(eventText);
                return extractTags(eventText, split.yaml).join(",");
            }
        case "event_file_content":
        case "event_note_content":
            return await eventFileText(ctx);
        default:
            return undefined;
    }
}

async function resolveOne(ctx: ShellVariableContext, name: string, args: string[]): Promise<string | undefined> {
    const arg0 = args[0] || "";
    const now = new Date();
    switch (name) {
        case "workspace":
        case "vault_path":
            return ctx.workspace;
        case "data":
            return ctx.workspace ? toSystemPath("/data", ctx.workspace) : "/data";
        case "file":
        case "file_path":
            if (!ctx.file) return "";
            return arg0 === "relative" ? relativePath(ctx.workspace, ctx.fileSystemPath || ctx.file) : (ctx.fileSystemPath || ctx.file);
        case "file_dir":
        case "folder_path": {
            if (!ctx.file) return "";
            const dir = dirname(ctx.fileSystemPath || ctx.file);
            return arg0 === "relative" ? relativePath(ctx.workspace, dir) : dir;
        }
        case "new_note_folder_name": {
            const kernelPath = getNewNoteFolderKernelPath();
            if (!kernelPath) return "";
            const savePath = String((window as any)?.siyuan?.config?.fileTree?.docCreateSavePath || "").trim();
            return !savePath || savePath === "/" ? "." : basename(savePath);
        }
        case "new_note_folder_path": {
            const kernelPath = getNewNoteFolderKernelPath();
            if (!kernelPath) return "";
            if (arg0 === "relative") return kernelPath;
            return toSystemPath(kernelPath, ctx.workspace) || kernelPath;
        }
        case "file_name":
            return ctx.file ? basename(ctx.file) : "";
        case "file_extension":
            return ctx.file ? extname(ctx.file).replace(/^\./, "") : "";
        case "folder_name":
            return ctx.folderName || (ctx.file ? basename(dirname(ctx.file)) : "");
        case "title":
            return ctx.title || (ctx.file ? basename(ctx.file).replace(/\.[^.]+$/, "") : "");
        case "file_uri":
            return ctx.file ? (toFileLink(ctx.file) || ctx.file) : "";
        case "file_content":
        case "note_content":
            if (ctx.text) return ctx.text;
            if (ctx.cache.has("file_content")) return ctx.cache.get("file_content");
            if (!ctx.file) return "";
            {
                const content = await readTextFile(ctx.file).catch(() => "");
                ctx.cache.set("file_content", content);
                return content;
            }
        case "yaml_content":
            return splitFrontmatter(ctx.text).yaml;
        case "yaml_value": {
            const y = parseSimpleYaml(splitFrontmatter(ctx.text).yaml);
            return yamlString(yamlLookup(y, arg0));
        }
        case "yaml_values": {
            const y = parseSimpleYaml(splitFrontmatter(ctx.text).yaml);
            const value = yamlLookup(y, arg0);
            const sep = args[1] ?? ",";
            return Array.isArray(value) ? value.map(yamlString).join(sep) : yamlString(value);
        }
        case "tags": {
            const sep = arg0 || ",";
            return extractTags(ctx.text, splitFrontmatter(ctx.text).yaml).join(sep);
        }
        case "selection":
            return ctx.selection;
        case "caret_position":
            return ctx.caret ? `${ctx.caret.line}:${ctx.caret.column}` : "";
        case "caret_paragraph":
            return ctx.caret?.text || "";
        case "clipboard":
            try {
                return await navigator.clipboard.readText();
            } catch {
                return "";
            }
        case "date":
            return formatDate(now, arg0 || "YYYY-MM-DD");
        case "time":
            return formatDate(now, arg0 || "HH:mm:ss");
        case "environment":
            return arg0 ? nodeEnv(arg0) : "";
        case "operating_system":
            return platformLabel(currentPlatform());
        case "newline":
            return "\n";
        case "output":
            return ctx.output;
        case "shell_command_content":
            return ctx.commandText;
        case "obsidian_api_version":
            return String((window as any)?.siyuan?.config?.system?.kernelVersion || "");
        case "shell_commands_plugin_version":
            return String((ctx.plugin as any)?.manifest?.version || "");
        default:
            if (name.startsWith("event_")) {
                return await getEventVariable(ctx, name);
            }
            if (name in ctx.promptValues) return ctx.promptValues[name];
            if (name in ctx.custom) return ctx.custom[name];
            if (name in ctx.defaults) return ctx.defaults[name];
            return undefined;
    }
}

function escapeShellValue(value: string, shellId: ShellFlavor): string {
    const id = String(shellId || "");
    if (id === "cmd") return value; // CMD 原插件也不做转义
    if (id === "powershell" || id === "pwsh") {
        // PowerShell 反引号转义所有非字母数字下划线字符
        return value.replace(/[^\w]/gu, ch => "`" + ch);
    }
    // POSIX：反斜杠转义所有非字母数字下划线字符；换行需保留为字面换行
    return value.replace(/[^\w]/gu, ch => ch === "\n" ? "\\\n" : "\\" + ch);
}

export async function expandShellCommand(
    command: string,
    ctx: ShellVariableContext,
    shellId: ShellFlavor = "auto",
    escapeValues = true,
): Promise<string> {
    const re = /\{\{(!?)([^{}]+?)\}\}/g;
    let result = "";
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(command))) {
        result += command.slice(last, m.index);
        last = m.index + m[0].length;
        const raw = !escapeValues || m[1] === "!";
        const body = m[2].trim();
        const colon = body.indexOf(":");
        const name = (colon >= 0 ? body.slice(0, colon) : body).trim();
        const argText = colon >= 0 ? body.slice(colon + 1) : "";
        const args = argText ? argText.split(",").map(x => x.trim()) : [];
        let value: string | undefined;
        if (name === "passthrough") {
            // 原样回传参数，便于调试变量转义（保留冒号与逗号）
            value = ctx.settings.debug ? argText : undefined;
        } else if (name === "event_yaml_content" || name === "event_yaml_value" || name === "event_yaml_values") {
            value = await resolveEventYaml(ctx, name, args);
        } else {
            value = await resolveOne(ctx, name, args);
        }
        if (value === undefined || value === null || (value === "" && ctx.defaults[name] !== undefined)) {
            if (ctx.defaults[name] !== undefined) value = ctx.defaults[name];
        }
        if (value === undefined || value === null) {
            // 未知变量保留原样，避免把命令改成不可预期的内容
            result += m[0];
            continue;
        }
        const text = String(value);
        result += raw ? text : escapeShellValue(text, shellId);
    }
    result += command.slice(last);
    return result;
}

/** 供 UI 预览变量时使用：不执行命令，只展开文本。 */
export async function previewShellCommand(plugin: Plugin, def: ShellCommandDef, text: string): Promise<string> {
    const ctx = await createShellVariableContext(plugin, {commandText: text});
    return expandShellCommand(text, ctx, resolveShellId(def));
}

export const BUILTIN_VARIABLE_DOCS: Array<{name: string; description: string; example: string}> = [
    {name: "workspace", description: "思源工作空间绝对路径", example: "E:\\HOME\\SiYuan"},
    {name: "data", description: "工作空间下的 data 目录", example: "E:\\HOME\\SiYuan\\data"},
    {name: "file", description: "当前文件路径；可加 :relative", example: "/data/notes/a.md"},
    {name: "file_path", description: "同 file；支持 :absolute / :relative", example: "E:\\HOME\\SiYuan\\data\\notes\\a.md"},
    {name: "file_name", description: "文件名（含扩展名）", example: "a.md"},
    {name: "file_extension", description: "扩展名（不含点）", example: "md"},
    {name: "file_dir", description: "文件所在目录；可加 :relative", example: "/data/notes"},
    {name: "folder_name", description: "文件所在文件夹名", example: "notes"},
    {name: "folder_path", description: "文件夹路径；支持 :absolute / :relative", example: "/data/notes"},
    {name: "new_note_folder_name", description: "新建文档默认保存位置文件夹名（根目录为 .）", example: "notes"},
    {name: "new_note_folder_path", description: "新建文档默认保存位置路径；支持 :absolute / :relative", example: "{{new_note_folder_path:relative}}"},
    {name: "title", description: "文档标题（无标题时取文件名）", example: "a"},
    {name: "file_uri", description: "file:// 链接", example: "file:///E:/HOME/SiYuan/data/notes/a.md"},
    {name: "file_content", description: "当前文件完整内容", example: "（文件文本）"},
    {name: "note_content", description: "当前可见笔记文本", example: "（编辑器文本）"},
    {name: "yaml_content", description: "frontmatter 原文", example: "tags: [demo]"},
    {name: "yaml_value:key", description: "frontmatter 中某个键的值", example: "{{yaml_value:title}}"},
    {name: "yaml_values:key,sep", description: "frontmatter 数组值按分隔符连接", example: "{{yaml_values:tags, | }}"},
    {name: "tags:sep", description: "frontmatter 与正文中的标签", example: "{{tags:,}}"},
    {name: "selection", description: "当前编辑器选中文本", example: "选中的内容"},
    {name: "caret_position", description: "光标位置（行:列）", example: "12:8"},
    {name: "caret_paragraph", description: "光标所在行文本", example: "当前行"},
    {name: "clipboard", description: "系统剪贴板文本", example: "（剪贴板）"},
    {name: "date", description: "当前日期；可加格式", example: "{{date:YYYY-MM-DD}}"},
    {name: "time", description: "当前时间；可加格式", example: "{{time:HH:mm:ss}}"},
    {name: "environment:VAR", description: "环境变量", example: "{{environment:PATH}}"},
    {name: "operating_system", description: "当前操作系统", example: "Windows"},
    {name: "newline", description: "换行符", example: "\\n"},
    {name: "output", description: "上一条输出（输出包装器/变量场景）", example: "（输出）"},
    {name: "shell_command_content", description: "当前命令原文", example: "dir"},
    {name: "obsidian_api_version", description: "思源内核版本", example: "3.1.21"},
    {name: "shell_commands_plugin_version", description: "本插件版本", example: "0.5.84"},
    {name: "event_type", description: "事件类型（事件命令中可用）", example: "file-modified"},
    {name: "event_file_path", description: "事件文件路径", example: "/data/a.md"},
    {name: "event_file_uri", description: "事件文件的 file:// 链接", example: "file:///data/a.md"},
    {name: "event_file_name", description: "事件文件名", example: "a.md"},
    {name: "event_file_extension", description: "事件文件扩展名", example: "md"},
    {name: "event_file_dir", description: "事件文件所在目录", example: "/data"},
    {name: "event_title", description: "事件文件标题", example: "a"},
    {name: "event_folder_path", description: "事件文件夹路径", example: "/data/notes"},
    {name: "event_folder_name", description: "事件文件夹名", example: "notes"},
    {name: "event_old_path", description: "移动/重命名前的路径", example: "/data/old.md"},
    {name: "event_old_file_path", description: "移动/重命名前的文件路径", example: "/data/old.md"},
    {name: "event_old_file_name", description: "移动/重命名前的文件名", example: "old.md"},
    {name: "event_old_title", description: "移动/重命名前的标题", example: "old"},
    {name: "event_old_folder_path", description: "移动/重命名前的文件夹路径", example: "/data/old"},
    {name: "event_old_folder_name", description: "移动/重命名前的文件夹名", example: "old"},
    {name: "event_tags", description: "事件文件的标签", example: "demo"},
    {name: "event_file_content", description: "事件文件完整内容", example: "（文件文本）"},
    {name: "event_yaml_content", description: "事件文件 frontmatter 原文", example: "tags: [demo]"},
    {name: "event_yaml_value:key", description: "事件文件 frontmatter 中某个键的值", example: "{{event_yaml_value:title}}"},
    {name: "event_yaml_values:key,sep", description: "事件文件 frontmatter 数组值按分隔符连接", example: "{{event_yaml_values:tags, | }}"},
    {name: "passthrough:value", description: "原样回传参数（仅调试模式），用于测试特殊字符转义", example: "{{passthrough:a:b,c}}"},
];
