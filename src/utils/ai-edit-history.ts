// AI 笔记编辑历史（llm-hub Edit History 按功能并入现有 AI 对话）。
// 每次 Vault 写工具成功落盘后记录修改前/后内容与统一差异，存库外运行态 ai-edit-history.json，
// 可在「AI 编辑历史」对话框查看 diff 并撤销/重做（含新建、编辑、删除、重命名）。
import {mkdir, readDir, readTextFile, removeFile, renameFile, writeFile} from "../api/file";
import {loadLocalStateJson, saveLocalStateJson} from "./local-state";

export type AiEditSource = "create" | "edit" | "delete" | "rename";

export interface AiEditInput {
    source: AiEditSource;
    path: string;
    newPath?: string;
    /** 修改前内容；null 表示当时文件不存在 */
    before: string | null;
    /** 修改后内容；null 表示文件已被删除 */
    after: string | null;
    model?: string;
    sessionTitle?: string;
}

export interface AiEditEntry {
    id: string;
    at: number;
    source: AiEditSource;
    path: string;
    newPath?: string;
    before: string | null;
    after: string | null;
    diff: string;
    additions: number;
    deletions: number;
    model?: string;
    sessionTitle?: string;
}

export interface AiEditStore {
    version: 1;
    entries: AiEditEntry[];
}

export const AI_EDIT_HISTORY_FILE = "ai-edit-history.json";
export const MAX_AI_EDIT_ENTRIES = 100;

export function emptyAiEditStore(): AiEditStore {
    return {version: 1, entries: []};
}

interface DiffOp {
    kind: "eq" | "add" | "del";
    text: string;
}

function splitLines(text: string): string[] {
    if (!text) return [];
    return text.replace(/\r\n/g, "\n").split("\n");
}

function buildDiffOps(before: string, after: string): DiffOp[] {
    const a = splitLines(before);
    const b = splitLines(after);
    const n = a.length;
    const m = b.length;
    if (n * m > 4_000_000) {
        // 超大文件退化为整段替换，避免分配过大的 DP 表
        return [...a.map(text => ({kind: "del" as const, text})), ...b.map(text => ({kind: "add" as const, text}))];
    }
    const dp: Uint32Array[] = Array.from({length: n + 1}, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const ops: DiffOp[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            ops.push({kind: "eq", text: a[i]});
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            ops.push({kind: "del", text: a[i]});
            i++;
        } else {
            ops.push({kind: "add", text: b[j]});
            j++;
        }
    }
    while (i < n) ops.push({kind: "del", text: a[i++]});
    while (j < m) ops.push({kind: "add", text: b[j++]});
    return ops;
}

/** 生成带上下文的统一差异（hunks + 行号），并统计增删行数。 */
export function createAiEditDiff(path: string, before: string, after: string, context = 3): {diff: string; additions: number; deletions: number} {
    const ops = buildDiffOps(before || "", after || "");
    let additions = 0;
    let deletions = 0;
    for (const op of ops) {
        if (op.kind === "add") additions++;
        else if (op.kind === "del") deletions++;
    }
    if (!additions && !deletions) return {diff: "", additions: 0, deletions: 0};

    const oldPos: number[] = [];
    const newPos: number[] = [];
    let oldLine = 1;
    let newLine = 1;
    for (const op of ops) {
        oldPos.push(oldLine);
        newPos.push(newLine);
        if (op.kind === "eq") {
            oldLine++;
            newLine++;
        } else if (op.kind === "del") {
            oldLine++;
        } else {
            newLine++;
        }
    }

    const ranges: Array<{start: number; end: number}> = [];
    for (let idx = 0; idx < ops.length; idx++) {
        if (ops[idx].kind === "eq") continue;
        const start = Math.max(0, idx - context);
        const end = Math.min(ops.length, idx + context + 1);
        const last = ranges[ranges.length - 1];
        if (last && start <= last.end) last.end = Math.max(last.end, end);
        else ranges.push({start, end});
    }

    const out: string[] = [`--- a${path}`, `+++ b${path}`];
    for (const range of ranges) {
        const slice = ops.slice(range.start, range.end);
        const oldStart = oldPos[range.start] ?? oldLine;
        const newStart = newPos[range.start] ?? newLine;
        const oldCount = slice.filter(op => op.kind !== "add").length;
        const newCount = slice.filter(op => op.kind !== "del").length;
        out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
        for (const op of slice) {
            out.push(`${op.kind === "eq" ? " " : op.kind === "add" ? "+" : "-"}${op.text}`);
        }
    }
    return {diff: out.join("\n"), additions, deletions};
}

function normalizeEntry(raw: any): AiEditEntry | null {
    if (!raw || typeof raw !== "object") return null;
    const source = raw.source === "create" || raw.source === "edit" || raw.source === "delete" || raw.source === "rename"
        ? raw.source as AiEditSource
        : null;
    const path = String(raw.path || "").trim();
    if (!source || !path) return null;
    const before = typeof raw.before === "string" ? raw.before : null;
    const after = typeof raw.after === "string" ? raw.after : null;
    return {
        id: String(raw.id || `edit-${Date.now().toString(36)}`),
        at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
        source,
        path,
        ...(typeof raw.newPath === "string" && raw.newPath.trim() ? {newPath: raw.newPath.trim()} : {}),
        before,
        after,
        diff: typeof raw.diff === "string" ? raw.diff : "",
        additions: Number.isFinite(Number(raw.additions)) ? Number(raw.additions) : 0,
        deletions: Number.isFinite(Number(raw.deletions)) ? Number(raw.deletions) : 0,
        ...(typeof raw.model === "string" && raw.model ? {model: raw.model} : {}),
        ...(typeof raw.sessionTitle === "string" && raw.sessionTitle ? {sessionTitle: raw.sessionTitle} : {}),
    };
}

export async function loadAiEditStore(_plugin?: any): Promise<AiEditStore> {
    try {
        const raw = await loadLocalStateJson<any>(AI_EDIT_HISTORY_FILE);
        const entries: AiEditEntry[] = [];
        for (const item of Array.isArray(raw?.entries) ? raw.entries : []) {
            const entry = normalizeEntry(item);
            if (entry) entries.push(entry);
            if (entries.length >= MAX_AI_EDIT_ENTRIES) break;
        }
        return {version: 1, entries};
    } catch {
        return emptyAiEditStore();
    }
}

export async function saveAiEditStore(_plugin: any, store: AiEditStore): Promise<void> {
    const entries = [...(store.entries || [])].slice(0, MAX_AI_EDIT_ENTRIES);
    await saveLocalStateJson(AI_EDIT_HISTORY_FILE, {version: 1, entries});
}

export async function recordAiEdit(plugin: any, input: AiEditInput): Promise<AiEditEntry> {
    const before = input.before ?? null;
    const after = input.after ?? null;
    const {diff, additions, deletions} = createAiEditDiff(input.path, before ?? "", after ?? "");
    const entry: AiEditEntry = {
        id: `edit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        at: Date.now(),
        source: input.source,
        path: input.path,
        ...(input.newPath ? {newPath: input.newPath} : {}),
        before,
        after,
        diff,
        additions,
        deletions,
        ...(input.model ? {model: input.model} : {}),
        ...(input.sessionTitle ? {sessionTitle: input.sessionTitle} : {}),
    };
    const store = await loadAiEditStore(plugin);
    store.entries.unshift(entry);
    store.entries = store.entries.slice(0, MAX_AI_EDIT_ENTRIES);
    await saveAiEditStore(plugin, store);
    return entry;
}

export async function clearAiEditHistory(plugin: any): Promise<void> {
    await saveAiEditStore(plugin, emptyAiEditStore());
}

async function fileExists(path: string): Promise<boolean> {
    const dir = path.slice(0, path.lastIndexOf("/")) || "/data";
    const name = path.slice(path.lastIndexOf("/") + 1);
    try {
        const entries = await readDir(dir);
        return entries.some(entry => !entry.isDir && entry.name === name);
    } catch {
        return false;
    }
}

async function writeAt(path: string, content: string): Promise<void> {
    const dir = path.slice(0, path.lastIndexOf("/")) || "/data";
    await mkdir(dir).catch(() => undefined);
    await writeFile(path, content);
}

async function readAt(path: string): Promise<string | null> {
    try {
        if (!(await fileExists(path))) return null;
        return String(await readTextFile(path) ?? "");
    } catch {
        return null;
    }
}

export interface AiEditActionResult {
    ok: boolean;
    message: string;
    entry?: AiEditEntry;
}

/** 撤销一次 AI 编辑：恢复到修改前状态（重命名则移回原路径）。 */
export async function undoAiEdit(plugin: any, entry: AiEditEntry): Promise<AiEditActionResult> {
    try {
        if (entry.source === "rename" && entry.newPath) {
            if (!(await fileExists(entry.newPath))) return {ok: false, message: `新路径不存在：${entry.newPath}`};
            const dir = entry.path.slice(0, entry.path.lastIndexOf("/")) || "/data";
            await mkdir(dir).catch(() => undefined);
            await renameFile(entry.newPath, entry.path);
            return {ok: true, message: `已移回 ${entry.path}`};
        }
        if (entry.before === null) {
            if (await fileExists(entry.path)) await removeFile(entry.path);
            return {ok: true, message: `已删除新建文件 ${entry.path}`};
        }
        await writeAt(entry.path, entry.before);
        return {ok: true, message: `已恢复到修改前：${entry.path}`};
    } catch (e) {
        return {ok: false, message: `撤销失败：${(e as Error)?.message || e}`};
    }
}

/** 重做一次 AI 编辑：重新应用修改后状态（重命名则移到新路径）。 */
export async function redoAiEdit(plugin: any, entry: AiEditEntry): Promise<AiEditActionResult> {
    try {
        if (entry.source === "rename" && entry.newPath) {
            if (!(await fileExists(entry.path))) return {ok: false, message: `原路径不存在：${entry.path}`};
            const dir = entry.newPath.slice(0, entry.newPath.lastIndexOf("/")) || "/data";
            await mkdir(dir).catch(() => undefined);
            await renameFile(entry.path, entry.newPath);
            return {ok: true, message: `已重新重命名为 ${entry.newPath}`};
        }
        if (entry.after === null) {
            if (await fileExists(entry.path)) await removeFile(entry.path);
            return {ok: true, message: `已重新删除 ${entry.path}`};
        }
        await writeAt(entry.path, entry.after);
        return {ok: true, message: `已重做修改：${entry.path}`};
    } catch (e) {
        return {ok: false, message: `重做失败：${(e as Error)?.message || e}`};
    }
}

/** 读取当前文件内容（供测试或调用方核对撤销结果）。 */
export async function readAiEditTarget(path: string): Promise<string | null> {
    return readAt(path);
}