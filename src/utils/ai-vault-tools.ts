// AI Vault 工具调用（llm-hub Function Calling 按功能并入）。
//
// 读工具直接执行；写工具（新建/编辑/删除/重命名/批量操作）一律先通过确认对话框，
// 用户点「应用」才会落盘，对齐参考仓库的 Safe Editing。
// 仅允许操作笔记目录（/data 与已挂载扫描根），拒绝 .. 和配置/插件/缓存目录。
import {mkdir, readDir, readTextFile, removeFile, renameFile, writeFile} from "../api/file";
import type {AiToolDef} from "../api/ai";
import {listMarkdownFiles, searchNotes} from "./ai-rag";
import {collectScanRoots} from "./wikilink";

export type VaultToolMode = "off" | "read" | "no-search" | "all";

export interface ActiveNoteInfo {
    path: string;
    text: string;
}

export interface VaultToolEditEvent {
    source: "create" | "edit" | "delete" | "rename";
    path: string;
    newPath?: string;
    before: string | null;
    after: string | null;
}

export interface VaultBulkConfirmItem {
    id: string;
    label: string;
    detail?: string;
}

export interface VaultBulkConfirmRequest {
    title: string;
    message?: string;
    items: VaultBulkConfirmItem[];
    okText?: string;
    danger?: boolean;
}

export interface VaultToolContext {
    plugin: any;
    mode: VaultToolMode;
    activeInfo?: () => ActiveNoteInfo | null;
    confirm: (req: {title: string; path: string; detail: string}) => Promise<boolean>;
    /** 批量工具的勾选确认；缺省时回退为普通确认（确认即全选）。 */
    selectConfirm?: (req: VaultBulkConfirmRequest) => Promise<string[] | null>;
    openPath?: (path: string) => Promise<void> | void;
    /** 写工具成功落盘后回调（AI 编辑历史记录） */
    onEdit?: (edit: VaultToolEditEvent) => void | Promise<void>;
}

const MAX_READ_CHARS = 20000;
const MAX_WRITE_CHARS = 200000;
const MAX_BULK_OPS = 50;
const MAX_LIST_FOLDERS = 500;
const MAX_FOLDER_SCAN = 4000;
const WRITE_EXT_RE = /\.(md|markdown|txt)$/i;
const FORBIDDEN_DATA_DIRS = new Set([
    "storage", "temp", "plugins", "widgets", "emojis", "assets", "history",
    "backups", "snippets", "templates", "appearance", "conf", "sync", ".siyuan",
]);

export function normalizeVaultPath(raw: string): string {
    let p = String(raw || "").trim().replace(/\\/g, "/");
    if (!p) return "";
    if (!p.startsWith("/")) p = `/${p}`;
    p = p.replace(/\/{2,}/g, "/");
    const parts: string[] = [];
    for (const seg of p.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") return "";
        parts.push(seg);
    }
    return `/${parts.join("/")}`;
}

function isUnder(path: string, root: string): boolean {
    const r = root.replace(/\/+$/, "");
    return path === r || path.startsWith(`${r}/`);
}

function isAllowedScanRootChild(path: string, root: string): boolean {
    return !/(^|\/)(\.git|node_modules|\.obsidian|plugins)(\/|$)/i.test(path.slice(root.length));
}

export function isAllowedVaultPath(raw: string, mode: "read" | "write" = "read"): boolean {
    const path = normalizeVaultPath(raw);
    if (!path) return false;
    if (path === "/data" || path.startsWith("/data/")) {
        const first = path.split("/")[2] || "";
        if (FORBIDDEN_DATA_DIRS.has(first.toLowerCase())) return false;
        if (mode === "write" && !WRITE_EXT_RE.test(path)) return false;
        return mode === "read" ? /\.(md|markdown|txt|json|ya?ml|html?|css|js|ts)$/i.test(path) : true;
    }
    const roots = collectScanRoots().map(r => normalizeVaultPath(r)).filter(Boolean);
    for (const root of roots) {
        if (!isUnder(path, root)) continue;
        if (!isAllowedScanRootChild(path, root)) return false;
        if (mode === "write" && !WRITE_EXT_RE.test(path)) return false;
        return true;
    }
    return false;
}

/** 文件夹路径是否允许 AI 访问/创建（不受写扩展名限制）。 */
export function isAllowedVaultFolder(raw: string): boolean {
    const path = normalizeVaultPath(raw);
    if (!path) return false;
    if (path === "/data") return true;
    if (path.startsWith("/data/")) {
        const first = path.split("/")[2] || "";
        if (!first) return false;
        return !FORBIDDEN_DATA_DIRS.has(first.toLowerCase());
    }
    const roots = collectScanRoots().map(r => normalizeVaultPath(r)).filter(Boolean);
    for (const root of roots) {
        if (!isUnder(path, root)) continue;
        return isAllowedScanRootChild(path, root);
    }
    return false;
}

function ensureMarkdownExtIfMissing(path: string): string {
    if (!path || WRITE_EXT_RE.test(path)) return path;
    const last = path.slice(path.lastIndexOf("/") + 1);
    return last.includes(".") ? path : `${path}.md`;
}

export function vaultToolDefinitions(mode: VaultToolMode): AiToolDef[] {
    if (mode === "off") return [];
    const searchAllowed = mode !== "no-search";
    const tools: AiToolDef[] = [
        {
            type: "function",
            function: {
                name: "read_note",
                description: "读取笔记或文本文件的正文，可按行号范围读取。返回内容带路径和总行数。",
                parameters: {
                    type: "object",
                    properties: {
                        path: {type: "string", description: "文件路径，如 /data/Notes/示例.md"},
                        startLine: {type: "integer", description: "可选，起始行号（从 1 开始，包含）"},
                        endLine: {type: "integer", description: "可选，结束行号（包含）"},
                    },
                    required: ["path"],
                },
            },
        },
        {
            type: "function",
            function: {
                name: "read_note_context",
                description: "在文本笔记中按字面量（忽略大小写）查找关键词，返回每处命中前后若干行并合并重叠区间。",
                parameters: {
                    type: "object",
                    properties: {
                        path: {type: "string", description: "文件路径；省略时读取当前页签"},
                        activeNote: {type: "boolean", description: "为 true 时搜索当前页签，忽略 path"},
                        searchTerm: {type: "string", description: "要查找的字面量文本（忽略大小写）"},
                        linesBefore: {type: "integer", description: "命中前显示行数，默认 2，最大 50"},
                        linesAfter: {type: "integer", description: "命中后显示行数，默认 2，最大 50"},
                    },
                    required: ["searchTerm"],
                },
            },
        },
    ];
    if (searchAllowed) {
        tools.push(
            {
                type: "function",
                function: {
                    name: "search_notes",
                    description: "按关键词搜索笔记库的 Markdown 文件，返回最相关的路径和片段。",
                    parameters: {
                        type: "object",
                        properties: {
                            query: {type: "string", description: "搜索关键词或问题"},
                            limit: {type: "integer", description: "返回条数，1-20，默认 6"},
                        },
                        required: ["query"],
                    },
                },
            },
            {
                type: "function",
                function: {
                    name: "list_notes",
                    description: "列出指定目录下的 Markdown 笔记路径。",
                    parameters: {
                        type: "object",
                        properties: {
                            folder: {type: "string", description: "目录路径，默认 /data"},
                            recursive: {type: "boolean", description: "是否包含子目录，默认 true"},
                            limit: {type: "integer", description: "最多返回条数，默认 100，最大 300"},
                        },
                    },
                },
            },
        );
    }
    tools.push(
        {
            type: "function",
            function: {
                name: "list_folders",
                description: "列出笔记库中允许访问的文件夹路径，可按父目录筛选。",
                parameters: {
                    type: "object",
                    properties: {
                        parentFolder: {type: "string", description: "父目录路径；省略时列出全部允许目录及其子目录"},
                        limit: {type: "integer", description: "最多返回条数，默认 200，最大 500"},
                    },
                },
            },
        },
        {
            type: "function",
            function: {
                name: "get_active_note_info",
                description: "获取当前编辑页签的路径、字数和开头内容。",
                parameters: {type: "object", properties: {}},
            },
        },
    );
    if (mode === "all") {
        tools.push(
            {
                type: "function",
                function: {
                    name: "create_note",
                    description: "新建一个笔记文件（.md/.txt）。写入前会请求用户确认。",
                    parameters: {
                        type: "object",
                        properties: {
                            path: {type: "string", description: "目标路径，如 /data/ai-notes/总结.md"},
                            content: {type: "string", description: "完整正文"},
                            overwrite: {type: "boolean", description: "文件已存在时是否覆盖，默认 false"},
                        },
                        required: ["path", "content"],
                    },
                },
            },
            {
                type: "function",
                function: {
                    name: "create_folder",
                    description: "在允许范围内新建文件夹。执行前会请求用户确认。",
                    parameters: {
                        type: "object",
                        properties: {
                            path: {type: "string", description: "要创建的文件夹路径，如 /data/ai-notes"},
                        },
                        required: ["path"],
                    },
                },
            },
            {
                type: "function",
                function: {
                    name: "propose_edit",
                    description: "修改已有笔记：把唯一的 oldText 替换为 newText。会先展示修改预览并请求用户确认。",
                    parameters: {
                        type: "object",
                        properties: {
                            path: {type: "string", description: "文件路径"},
                            oldText: {type: "string", description: "要被替换的原始文本，必须在文件中唯一出现"},
                            newText: {type: "string", description: "替换后的新文本"},
                        },
                        required: ["path", "oldText", "newText"],
                    },
                },
            },
            {
                type: "function",
                function: {
                    name: "propose_delete",
                    description: "删除一个笔记文件。删除前会请求用户确认。",
                    parameters: {
                        type: "object",
                        properties: {path: {type: "string", description: "要删除的文件路径"}},
                        required: ["path"],
                    },
                },
            },
            {
                type: "function",
                function: {
                    name: "rename_note",
                    description: "重命名或移动笔记本内的文件。执行前会请求用户确认。",
                    parameters: {
                        type: "object",
                        properties: {
                            path: {type: "string", description: "原路径"},
                            newPath: {type: "string", description: "新路径"},
                        },
                        required: ["path", "newPath"],
                    },
                },
            },
            {
                type: "function",
                function: {
                    name: "bulk_propose_edit",
                    description: "批量修改多个笔记文件（整篇替换 replace / 末尾追加 append / 开头前置 prepend），确认对话框列出各文件差异并可勾选应用。",
                    parameters: {
                        type: "object",
                        properties: {
                            edits: {
                                type: "array",
                                description: "编辑操作列表，最多 50 项",
                                items: {
                                    type: "object",
                                    properties: {
                                        path: {type: "string", description: "文件路径"},
                                        content: {type: "string", description: "替换正文或追加/前置内容"},
                                        mode: {type: "string", enum: ["replace", "append", "prepend"], description: "编辑模式，默认 replace"},
                                    },
                                    required: ["path", "content"],
                                },
                            },
                        },
                        required: ["edits"],
                    },
                },
            },
            {
                type: "function",
                function: {
                    name: "bulk_propose_rename",
                    description: "批量重命名或移动多个笔记文件，确认对话框列出各重命名项并可勾选应用。",
                    parameters: {
                        type: "object",
                        properties: {
                            renames: {
                                type: "array",
                                description: "重命名操作列表，最多 50 项",
                                items: {
                                    type: "object",
                                    properties: {
                                        oldPath: {type: "string", description: "原路径"},
                                        newPath: {type: "string", description: "新路径"},
                                    },
                                    required: ["oldPath", "newPath"],
                                },
                            },
                        },
                        required: ["renames"],
                    },
                },
            },
            {
                type: "function",
                function: {
                    name: "bulk_propose_delete",
                    description: "批量删除多个笔记文件，确认对话框列出各文件并可勾选删除。",
                    parameters: {
                        type: "object",
                        properties: {
                            fileNames: {
                                type: "array",
                                description: "要删除的文件路径列表，最多 50 项",
                                items: {type: "string"},
                            },
                        },
                        required: ["fileNames"],
                    },
                },
            },
        );
    }
    return tools;
}

function previewText(text: string, max = 800): string {
    const s = String(text || "");
    return s.length > max ? `${s.slice(0, max)}\n…（共 ${s.length} 字）` : s;
}

function findChangedPreview(oldText: string, newText: string): string {
    const oldLines = oldText.split(/\r?\n/);
    const newLines = newText.split(/\r?\n/);
    const out: string[] = [];
    const max = Math.max(oldLines.length, newLines.length);
    let shown = 0;
    for (let i = 0; i < max && shown < 60; i++) {
        const a = oldLines[i];
        const b = newLines[i];
        if (a === b) continue;
        if (a !== undefined) { out.push(`- ${a}`); shown++; }
        if (b !== undefined) { out.push(`+ ${b}`); shown++; }
    }
    return out.join("\n") || "（无文本差异）";
}

function parseArgs(raw: any): Record<string, any> {
    if (raw && typeof raw === "object") return raw;
    const text = String(raw || "").trim();
    if (!text) return {};
    try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        throw new Error("工具参数不是有效 JSON");
    }
}

/** 从文本中查找关键词前后上下文并合并重叠/相邻行窗口（与参考 findTextContexts 行为一致）。 */
export function findVaultTextContexts(
    text: string,
    searchTerm: string,
    linesBefore = 2,
    linesAfter = 2,
): Array<{startLine: number; endLine: number; content: string}> {
    const needle = String(searchTerm || "").toLocaleLowerCase();
    if (!needle) return [];
    const before = Math.max(0, Math.min(50, Number.isFinite(Number(linesBefore)) ? Math.trunc(Number(linesBefore)) : 2));
    const after = Math.max(0, Math.min(50, Number.isFinite(Number(linesAfter)) ? Math.trunc(Number(linesAfter)) : 2));
    const lines = String(text ?? "").split(/\r?\n/);
    const ranges: Array<{start: number; end: number}> = [];
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLocaleLowerCase().includes(needle)) {
            ranges.push({start: Math.max(0, i - before), end: Math.min(lines.length - 1, i + after)});
        }
    }
    const merged: Array<{start: number; end: number}> = [];
    for (const range of ranges) {
        const prev = merged[merged.length - 1];
        if (prev && range.start <= prev.end + 1) prev.end = Math.max(prev.end, range.end);
        else merged.push({...range});
    }
    return merged.map(range => ({
        startLine: range.start + 1,
        endLine: range.end + 1,
        content: lines.slice(range.start, range.end + 1).join("\n"),
    }));
}

function normalizeBulkEditMode(raw: any): "replace" | "append" | "prepend" | null {
    if (raw === undefined || raw === null || raw === "") return "replace";
    const mode = String(raw).trim().toLowerCase();
    return mode === "replace" || mode === "append" || mode === "prepend" ? mode : null;
}

/** 执行一次工具调用并返回给模型的文本结果；业务失败以「错误：」文本返回让模型自纠。 */
// 思源 /api/file/getFile 对不存在的文件返回 HTTP 202 + JSON 错误体（fetch 仍视为 ok），
// 直接用 readTextFile 会把错误 JSON 当成正文。读取前先判存，读取后识别错误体。
async function vaultFileExists(path: string): Promise<boolean> {
    const dir = path.slice(0, path.lastIndexOf("/")) || "/data";
    const name = path.slice(path.lastIndexOf("/") + 1);
    try {
        const entries = await readDir(dir);
        return entries.some(e => !e.isDir && e.name === name);
    } catch {
        return false;
    }
}

async function vaultEntryExistsInParent(path: string): Promise<boolean> {
    const dir = path.slice(0, path.lastIndexOf("/")) || "/data";
    const name = path.slice(path.lastIndexOf("/") + 1);
    try {
        const entries = await readDir(dir);
        return entries.some(e => e.name === name);
    } catch {
        return false;
    }
}

async function readVaultText(path: string): Promise<string> {
    if (!(await vaultFileExists(path))) throw new Error(`文件不存在：${path}`);
    const text = await readTextFile(path);
    const trimmed = String(text ?? "").trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed.code === "number" && parsed.code !== 0 && parsed.data === null && parsed.msg) {
                throw new Error(`无法读取文件：${path}（${parsed.msg}）`);
            }
        } catch (e) {
            if (e instanceof Error && e.message.startsWith("无法读取文件")) throw e;
        }
    }
    return String(text ?? "");
}

async function confirmBulkSelection(ctx: VaultToolContext, req: VaultBulkConfirmRequest): Promise<string[] | null> {
    if (ctx.selectConfirm) return ctx.selectConfirm(req);
    const detail = req.items.map(item => `• ${item.label}${item.detail ? `\n${item.detail}` : ""}`).join("\n\n");
    const ok = await ctx.confirm({
        title: req.title,
        path: `${req.items.length} 个文件`,
        detail,
    });
    return ok ? req.items.map(item => item.id) : null;
}

function summarizeBulk(action: string, applied: string[], failed: string[], skipped: string[]): string {
    const head = `${action} ${applied.length} 项${failed.length ? `，失败 ${failed.length} 项` : ""}${skipped.length ? `，跳过 ${skipped.length} 项` : ""}。`;
    const lines = [head];
    if (applied.length) lines.push(`已处理：\n${applied.map(p => `- ${p}`).join("\n")}`);
    if (failed.length) lines.push(`失败：\n${failed.map(p => `- ${p}`).join("\n")}`);
    if (skipped.length) lines.push(`跳过：\n${skipped.map(p => `- ${p}`).join("\n")}`);
    return lines.join("\n");
}

async function listVaultFolders(parentRaw: string, limitRaw: any): Promise<{folders: string[]; truncated: boolean}> {
    const limit = Math.max(1, Math.min(MAX_LIST_FOLDERS, Number(limitRaw) || 200));
    const roots = new Set<string>(["/data"]);
    for (const r of collectScanRoots()) {
        const n = normalizeVaultPath(r);
        if (n && isAllowedVaultFolder(n)) roots.add(n);
    }
    const parent = parentRaw ? normalizeVaultPath(parentRaw) : "";
    const queue: string[] = [];
    if (parent) {
        queue.push(parent);
    } else {
        queue.push(...roots);
    }
    const visited = new Set<string>();
    const folders: string[] = [];
    let scanned = 0;
    while (queue.length && folders.length < limit && scanned < MAX_FOLDER_SCAN) {
        const batch: string[] = [];
        while (queue.length && batch.length < 8 && folders.length + batch.length < limit) {
            const next = queue.shift()!;
            if (visited.has(next)) continue;
            visited.add(next);
            batch.push(next);
        }
        if (!batch.length) break;
        scanned += batch.length;
        const results = await Promise.all(batch.map(async current => {
            try {
                return {current, entries: await readDir(current)};
            } catch {
                return {current, entries: [] as Awaited<ReturnType<typeof readDir>>};
            }
        }));
        for (const {current, entries} of results) {
            const dirs = entries.filter(e => e.isDir && !e.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of dirs) {
                const child = normalizeVaultPath(`${current}/${entry.name}`);
                if (!child || !isAllowedVaultFolder(child)) continue;
                if (parent && !isUnder(child, parent)) continue;
                folders.push(child);
                if (folders.length >= limit) break;
                queue.push(child);
            }
            if (folders.length >= limit) break;
        }
    }
    return {folders, truncated: queue.length > 0};
}

export async function executeVaultTool(name: string, rawArgs: any, ctx: VaultToolContext): Promise<string> {
    let args: Record<string, any>;
    try {
        args = parseArgs(rawArgs);
    } catch (e) {
        return `错误：${(e as Error)?.message || e}`;
    }
    const allowed = new Set(vaultToolDefinitions(ctx.mode).map(t => t.function.name));
    if (!allowed.has(name)) return `错误：当前 Vault 模式下不可用工具 ${name}`;

    try {
        switch (name) {
            case "read_note": {
                const path = normalizeVaultPath(String(args.path || ""));
                if (!isAllowedVaultPath(path, "read")) return `错误：路径不允许读取：${args.path}`;
                let text = await readVaultText(path);
                text = text.replace(/\r/g, "");
                const lines = text.split("\n");
                const start = Math.max(1, Number.isFinite(Number(args.startLine)) ? Number(args.startLine) : 1);
                const end = Math.min(lines.length, Number.isFinite(Number(args.endLine)) ? Number(args.endLine) : lines.length);
                if (start > end || start > lines.length) return `错误：行号范围无效（共 ${lines.length} 行）`;
                let body = lines.slice(start - 1, end).join("\n");
                if (body.length > MAX_READ_CHARS) body = `${body.slice(0, MAX_READ_CHARS)}\n…（已截断，共 ${text.length} 字）`;
                return `文件：${path}\n行 ${start}-${end} / 共 ${lines.length} 行\n\n${body}`;
            }
            case "read_note_context": {
                const searchTerm = String(args.searchTerm ?? "");
                if (!searchTerm) return "错误：searchTerm 不能为空";
                let path = normalizeVaultPath(String(args.path ?? args.fileName ?? ""));
                if (args.activeNote || !path) {
                    const info = ctx.activeInfo?.();
                    if (!info || !info.path) return "错误：当前没有打开可读取的页签，请提供 path";
                    path = normalizeVaultPath(info.path);
                }
                if (!isAllowedVaultPath(path, "read")) return `错误：路径不允许读取：${args.path ?? path}`;
                let text: string;
                try {
                    text = await readVaultText(path);
                } catch {
                    return `错误：读取文件失败：${path}`;
                }
                const matches = findVaultTextContexts(text, searchTerm, Number(args.linesBefore ?? 2), Number(args.linesAfter ?? 2));
                if (!matches.length) return `在 ${path} 中未找到「${searchTerm}」`;
                return `文件：${path}\n搜索词：「${searchTerm}」（${matches.length} 处上下文）\n\n${matches.map(m => `[行 ${m.startLine}-${m.endLine}]\n${m.content}`).join("\n\n")}`;
            }
            case "search_notes": {
                const query = String(args.query || "").trim();
                if (!query) return "错误：query 不能为空";
                const limit = Math.max(1, Math.min(20, Number(args.limit) || 6));
                const hits = await searchNotes(query, {limit, minScore: 2});
                if (!hits.length) return `未找到与「${query}」相关的笔记`;
                return hits.map((h, i) => `${i + 1}. ${h.path}（相关度 ${h.score}）\n${h.snippet}`).join("\n\n");
            }
            case "list_notes": {
                const folderRaw = String(args.folder || "/data").trim() || "/data";
                const folder = normalizeVaultPath(folderRaw);
                if (!folder || !isAllowedVaultPath(folder.endsWith("/") ? `${folder}x.md` : `${folder}/x.md`, "read")) {
                    if (!isAllowedVaultPath(folder, "read")) return `错误：目录不允许访问：${args.folder}`;
                }
                const limit = Math.max(1, Math.min(300, Number(args.limit) || 100));
                const recursive = args.recursive === undefined ? true : !!args.recursive;
                const files = (await listMarkdownFiles(600)).filter(p => {
                    if (!isUnder(p, folder)) return false;
                    if (recursive) return true;
                    return !p.slice(folder === "/data" ? "/data/".length : folder.length + 1).includes("/");
                });
                if (!files.length) return `目录 ${folder} 下没有 Markdown 笔记`;
                return files.slice(0, limit).map(p => p).join("\n") + (files.length > limit ? `\n…共 ${files.length} 个` : "");
            }
            case "list_folders": {
                const parentRaw = String(args.parentFolder || "").trim();
                const parent = parentRaw ? normalizeVaultPath(parentRaw) : "";
                if (parentRaw && (!parent || !isAllowedVaultFolder(parent))) return `错误：目录不允许访问：${parentRaw}`;
                const {folders, truncated} = await listVaultFolders(parent, args.limit);
                if (!folders.length) return `目录 ${parent || "/data"} 下没有可访问的子文件夹`;
                return folders.join("\n") + (truncated ? `\n…（结果已按上限截断）` : "");
            }
            case "get_active_note_info": {
                const info = ctx.activeInfo?.();
                if (!info || !info.path) return "当前没有打开可读取的页签";
                return JSON.stringify({
                    path: info.path,
                    chars: info.text.length,
                    preview: previewText(info.text, 500),
                }, null, 2);
            }
            case "create_note": {
                const path = normalizeVaultPath(String(args.path || ""));
                if (!isAllowedVaultPath(path, "write")) return `错误：路径不允许写入（需为笔记目录下的 .md/.txt）：${args.path}`;
                const content = String(args.content ?? "");
                if (content.length > MAX_WRITE_CHARS) return "错误：内容过长，超过 20 万字限制";
                const overwrite = !!args.overwrite;
                const existed = await vaultFileExists(path);
                if (existed && !overwrite) return `错误：文件已存在：${path}。如需覆盖请传 overwrite: true，或改用 propose_edit。`;
                const ok = await ctx.confirm({
                    title: existed ? "AI 请求覆盖笔记" : "AI 请求新建笔记",
                    path,
                    detail: previewText(content, 1200),
                });
                if (!ok) return "用户取消了写入，文件未修改。";
                const before = existed ? await readVaultText(path).catch(() => null) : null;
                const dir = path.slice(0, path.lastIndexOf("/")) || "/data";
                await mkdir(dir).catch(() => undefined);
                await writeFile(path, content);
                await ctx.onEdit?.({source: "create", path, before, after: content});
                return `已写入 ${path}（${content.length} 字）`;
            }
            case "create_folder": {
                const path = normalizeVaultPath(String(args.path || ""));
                if (!path || !isAllowedVaultFolder(path)) return `错误：路径不允许创建文件夹：${args.path}`;
                if (path === "/data" || await vaultFolderExists(path)) return `文件夹已存在：${path}`;
                if (await vaultEntryExistsInParent(path)) return `错误：同名文件已存在：${path}`;
                const ok = await ctx.confirm({
                    title: "AI 请求新建文件夹",
                    path,
                    detail: "将在允许范围内创建该文件夹。",
                });
                if (!ok) return "用户取消了新建文件夹，未做修改。";
                await mkdir(path);
                return `已创建文件夹 ${path}`;
            }
            case "propose_edit": {
                const path = normalizeVaultPath(String(args.path || ""));
                if (!isAllowedVaultPath(path, "write")) return `错误：路径不允许写入：${args.path}`;
                const oldText = String(args.oldText ?? "");
                const newText = String(args.newText ?? "");
                if (!oldText) return "错误：oldText 不能为空";
                let text: string;
                try {
                    text = await readVaultText(path);
                } catch {
                    return `错误：读取文件失败：${path}`;
                }
                const first = text.indexOf(oldText);
                if (first < 0) return `错误：文件中没有找到 oldText，请先 read_note 确认原文。`;
                if (text.indexOf(oldText, first + oldText.length) >= 0) {
                    return "错误：oldText 在文件中出现多次，请提供更长的唯一片段。";
                }
                const next = text.slice(0, first) + newText + text.slice(first + oldText.length);
                if (next.length > MAX_WRITE_CHARS) return "错误：修改后内容过长";
                const ok = await ctx.confirm({
                    title: "AI 请求编辑笔记",
                    path,
                    detail: findChangedPreview(oldText, newText),
                });
                if (!ok) return "用户取消了编辑，文件未修改。";
                await writeFile(path, next);
                await ctx.onEdit?.({source: "edit", path, before: text, after: next});
                return `已更新 ${path}`;
            }
            case "propose_delete": {
                const path = normalizeVaultPath(String(args.path || ""));
                if (!isAllowedVaultPath(path, "write")) return `错误：路径不允许删除：${args.path}`;
                if (!(await vaultFileExists(path))) return `错误：文件不存在：${path}`;
                const ok = await ctx.confirm({
                    title: "AI 请求删除笔记",
                    path,
                    detail: "此操作会删除该文件，请确认是否继续。",
                });
                if (!ok) return "用户取消了删除，文件未修改。";
                const beforeDelete = await readVaultText(path).catch(() => null);
                await removeFile(path);
                await ctx.onEdit?.({source: "delete", path, before: beforeDelete, after: null});
                return `已删除 ${path}`;
            }
            case "rename_note": {
                const path = normalizeVaultPath(String(args.path || ""));
                const newPath = normalizeVaultPath(String(args.newPath || ""));
                if (!isAllowedVaultPath(path, "write") || !isAllowedVaultPath(newPath, "write")) {
                    return `错误：路径不允许重命名：${args.path} -> ${args.newPath}`;
                }
                if (!(await vaultFileExists(path))) return `错误：文件不存在：${path}`;
                const ok = await ctx.confirm({
                    title: "AI 请求重命名笔记",
                    path,
                    detail: `→ ${newPath}`,
                });
                if (!ok) return "用户取消了重命名，文件未修改。";
                const beforeRename = await readVaultText(path).catch(() => null);
                const dir = newPath.slice(0, newPath.lastIndexOf("/")) || "/data";
                await mkdir(dir).catch(() => undefined);
                await renameFile(path, newPath);
                await ctx.onEdit?.({source: "rename", path, newPath, before: beforeRename, after: beforeRename});
                return `已重命名为 ${newPath}`;
            }
            case "bulk_propose_edit": {
                const rawEdits = Array.isArray(args.edits) ? args.edits : [];
                if (!rawEdits.length) return "错误：edits 不能为空";
                if (rawEdits.length > MAX_BULK_OPS) return `错误：单次最多批量编辑 ${MAX_BULK_OPS} 个文件`;
                const skipped: string[] = [];
                const items: Array<{id: string; path: string; before: string; after: string; detail: string}> = [];
                const seen = new Set<string>();
                for (const raw of rawEdits) {
                    const rawPath = String(raw?.path ?? raw?.fileName ?? "");
                    const path = normalizeVaultPath(rawPath);
                    if (!path || !isAllowedVaultPath(path, "write")) {
                        skipped.push(`${rawPath || "?"}：路径不允许写入`);
                        continue;
                    }
                    if (seen.has(path)) {
                        skipped.push(`${path}：重复项`);
                        continue;
                    }
                    let before: string;
                    try {
                        before = await readVaultText(path);
                    } catch {
                        skipped.push(`${path}：文件不存在或读取失败`);
                        continue;
                    }
                    const content = String(raw?.content ?? raw?.newContent ?? "");
                    const mode = normalizeBulkEditMode(raw?.mode);
                    if (!mode) {
                        skipped.push(`${path}：不支持的编辑模式`);
                        continue;
                    }
                    let after = content;
                    if (mode === "append") after = `${before}\n${content}`;
                    else if (mode === "prepend") after = `${content}\n${before}`;
                    if (after.length > MAX_WRITE_CHARS) {
                        skipped.push(`${path}：修改后内容过长`);
                        continue;
                    }
                    if (after === before) {
                        skipped.push(`${path}：内容没有变化`);
                        continue;
                    }
                    seen.add(path);
                    items.push({id: path, path, before, after, detail: previewText(findChangedPreview(before, after), 1000)});
                }
                if (!items.length) return `错误：没有可应用的编辑${skipped.length ? `：${skipped.join("；")}` : ""}`;
                const selected = await confirmBulkSelection(ctx, {
                    title: "AI 请求批量编辑笔记",
                    message: `共 ${items.length} 个文件，可勾选要应用的项目。`,
                    items: items.map(item => ({id: item.id, label: item.path, detail: item.detail})),
                    okText: "应用勾选项",
                });
                if (selected === null) return `用户取消了批量编辑，文件未修改。${skipped.length ? `（跳过 ${skipped.length} 项）` : ""}`;
                if (!selected.length) return "用户未勾选任何文件，文件未修改。";
                const picked = new Set(selected);
                const applied: string[] = [];
                const failed: string[] = [];
                for (const item of items) {
                    if (!picked.has(item.id)) continue;
                    try {
                        const current = await readVaultText(item.path);
                        if (current !== item.before) {
                            failed.push(`${item.path}（确认期间文件已变化）`);
                            continue;
                        }
                        await writeFile(item.path, item.after);
                        await ctx.onEdit?.({source: "edit", path: item.path, before: item.before, after: item.after});
                        applied.push(item.path);
                    } catch (e) {
                        failed.push(`${item.path}（${(e as Error)?.message || e}）`);
                    }
                }
                return summarizeBulk("已批量编辑", applied, failed, skipped);
            }
            case "bulk_propose_delete": {
                const rawNames = Array.isArray(args.fileNames) ? args.fileNames : (Array.isArray(args.paths) ? args.paths : []);
                if (!rawNames.length) return "错误：fileNames 不能为空";
                if (rawNames.length > MAX_BULK_OPS) return `错误：单次最多批量删除 ${MAX_BULK_OPS} 个文件`;
                const skipped: string[] = [];
                const items: Array<{id: string; path: string; before: string; detail: string}> = [];
                const seen = new Set<string>();
                for (const rawPath of rawNames) {
                    const path = normalizeVaultPath(String(rawPath || ""));
                    if (!path || !isAllowedVaultPath(path, "write")) {
                        skipped.push(`${String(rawPath || "?")}：路径不允许删除`);
                        continue;
                    }
                    if (seen.has(path)) {
                        skipped.push(`${path}：重复项`);
                        continue;
                    }
                    let before: string;
                    try {
                        before = await readVaultText(path);
                    } catch {
                        skipped.push(`${path}：文件不存在或读取失败`);
                        continue;
                    }
                    seen.add(path);
                    items.push({id: path, path, before, detail: `将删除该文件（${before.length} 字）。`});
                }
                if (!items.length) return `错误：没有可删除的文件${skipped.length ? `：${skipped.join("；")}` : ""}`;
                const selected = await confirmBulkSelection(ctx, {
                    title: "AI 请求批量删除笔记",
                    message: `共 ${items.length} 个文件，可勾选要删除的项目。`,
                    items: items.map(item => ({id: item.id, label: item.path, detail: item.detail})),
                    okText: "删除勾选项",
                    danger: true,
                });
                if (selected === null) return `用户取消了批量删除，文件未修改。${skipped.length ? `（跳过 ${skipped.length} 项）` : ""}`;
                if (!selected.length) return "用户未勾选任何文件，文件未修改。";
                const picked = new Set(selected);
                const applied: string[] = [];
                const failed: string[] = [];
                for (const item of items) {
                    if (!picked.has(item.id)) continue;
                    try {
                        if (!(await vaultFileExists(item.path))) {
                            failed.push(`${item.path}（文件不存在）`);
                            continue;
                        }
                        await removeFile(item.path);
                        await ctx.onEdit?.({source: "delete", path: item.path, before: item.before, after: null});
                        applied.push(item.path);
                    } catch (e) {
                        failed.push(`${item.path}（${(e as Error)?.message || e}）`);
                    }
                }
                return summarizeBulk("已批量删除", applied, failed, skipped);
            }
            case "bulk_propose_rename": {
                const rawRenames = Array.isArray(args.renames) ? args.renames : [];
                if (!rawRenames.length) return "错误：renames 不能为空";
                if (rawRenames.length > MAX_BULK_OPS) return `错误：单次最多批量重命名 ${MAX_BULK_OPS} 个文件`;
                const skipped: string[] = [];
                const items: Array<{id: string; path: string; newPath: string; before: string}> = [];
                const seenOld = new Set<string>();
                const seenNew = new Set<string>();
                for (const raw of rawRenames) {
                    const oldRaw = String(raw?.oldPath ?? raw?.path ?? "");
                    const newRaw = String(raw?.newPath ?? "");
                    const path = normalizeVaultPath(oldRaw);
                    const newPath = ensureMarkdownExtIfMissing(normalizeVaultPath(newRaw));
                    if (!path || !isAllowedVaultPath(path, "write") || !newPath || !isAllowedVaultPath(newPath, "write")) {
                        skipped.push(`${oldRaw || "?"} → ${newRaw || "?"}：路径不允许重命名`);
                        continue;
                    }
                    if (path === newPath) {
                        skipped.push(`${path}：新旧路径相同`);
                        continue;
                    }
                    if (seenOld.has(path) || seenNew.has(newPath)) {
                        skipped.push(`${path} → ${newPath}：批量内路径冲突`);
                        continue;
                    }
                    let before: string;
                    try {
                        before = await readVaultText(path);
                    } catch {
                        skipped.push(`${path}：文件不存在或读取失败`);
                        continue;
                    }
                    if (await vaultEntryExistsInParent(newPath)) {
                        skipped.push(`${path} → ${newPath}：目标已存在`);
                        continue;
                    }
                    seenOld.add(path);
                    seenNew.add(newPath);
                    items.push({id: path, path, newPath, before});
                }
                if (!items.length) return `错误：没有可重命名的文件${skipped.length ? `：${skipped.join("；")}` : ""}`;
                const selected = await confirmBulkSelection(ctx, {
                    title: "AI 请求批量重命名笔记",
                    message: `共 ${items.length} 个文件，可勾选要重命名/移动的项目。`,
                    items: items.map(item => ({id: item.id, label: item.path, detail: `→ ${item.newPath}`})),
                    okText: "应用勾选项",
                });
                if (selected === null) return `用户取消了批量重命名，文件未修改。${skipped.length ? `（跳过 ${skipped.length} 项）` : ""}`;
                if (!selected.length) return "用户未勾选任何文件，文件未修改。";
                const picked = new Set(selected);
                const applied: string[] = [];
                const failed: string[] = [];
                for (const item of items) {
                    if (!picked.has(item.id)) continue;
                    try {
                        if (!(await vaultFileExists(item.path))) {
                            failed.push(`${item.path}（文件不存在）`);
                            continue;
                        }
                        if (await vaultEntryExistsInParent(item.newPath)) {
                            failed.push(`${item.path}（目标已存在：${item.newPath}）`);
                            continue;
                        }
                        const dir = item.newPath.slice(0, item.newPath.lastIndexOf("/")) || "/data";
                        await mkdir(dir).catch(() => undefined);
                        await renameFile(item.path, item.newPath);
                        await ctx.onEdit?.({source: "rename", path: item.path, newPath: item.newPath, before: item.before, after: item.before});
                        applied.push(`${item.path} → ${item.newPath}`);
                    } catch (e) {
                        failed.push(`${item.path}（${(e as Error)?.message || e}）`);
                    }
                }
                return summarizeBulk("已批量重命名", applied, failed, skipped);
            }
            default:
                return `错误：未知工具 ${name}`;
        }
    } catch (e) {
        return `错误：${(e as Error)?.message || e}`;
    }
}

async function vaultFolderExists(path: string): Promise<boolean> {
    if (!path || path === "/data") return true;
    try {
        await readDir(path);
        return true;
    } catch {
        return false;
    }
}