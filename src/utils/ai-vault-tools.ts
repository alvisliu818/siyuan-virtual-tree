// AI Vault 工具调用（llm-hub Function Calling 按功能并入）。
//
// 读工具直接执行；写工具（新建/编辑/删除/重命名）一律先通过确认对话框，
// 用户点「应用」才会落盘，对齐参考仓库的 Safe Editing。
// 仅允许操作笔记目录（/data 与已挂载扫描根），拒绝 .. 和配置/插件/缓存目录。
import {mkdir, readDir, readTextFile, removeFile, renameFile, writeFile} from "../api/file";
import type {AiToolDef} from "../api/ai";
import {listMarkdownFiles, searchNotes} from "./ai-rag";
import {collectScanRoots} from "./wikilink";

export type VaultToolMode = "off" | "read" | "all";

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

export interface VaultToolContext {
    plugin: any;
    mode: VaultToolMode;
    activeInfo?: () => ActiveNoteInfo | null;
    confirm: (req: {title: string; path: string; detail: string}) => Promise<boolean>;
    openPath?: (path: string) => Promise<void> | void;
    /** 写工具成功落盘后回调（AI 编辑历史记录） */
    onEdit?: (edit: VaultToolEditEvent) => void | Promise<void>;
}

const MAX_READ_CHARS = 20000;
const MAX_WRITE_CHARS = 200000;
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
        if (/(^|\/)(\.git|node_modules|\.obsidian|plugins)(\/|$)/i.test(path.slice(root.length))) return false;
        if (mode === "write" && !WRITE_EXT_RE.test(path)) return false;
        return true;
    }
    return false;
}

export function vaultToolDefinitions(mode: VaultToolMode): AiToolDef[] {
    if (mode === "off") return [];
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
                        limit: {type: "integer", description: "最多返回条数，默认 100，最大 300"},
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
    ];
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
                const files = (await listMarkdownFiles(600)).filter(p => isUnder(p, folder));
                if (!files.length) return `目录 ${folder} 下没有 Markdown 笔记`;
                return files.slice(0, limit).map(p => p).join("\n") + (files.length > limit ? `\n…共 ${files.length} 个` : "");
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
            default:
                return `错误：未知工具 ${name}`;
        }
    } catch (e) {
        return `错误：${(e as Error)?.message || e}`;
    }
}