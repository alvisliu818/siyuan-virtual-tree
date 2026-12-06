// 库巡检的安全修复层:只处理三类可安全自动修的问题。
//   - broken-link:在来源笔记同目录补建缺失的 Markdown(带扩展名的目标跳过)
//   - empty-note / orphan-attachment:移动到 /data/trash/vault-lint/<时间>/files,
//     写 undo.json 清单,可整体撤销
// 所有移动/创建都记录在清单里;修复前必须由用户在面板勾选确认。
import {mkdir, readDir, readTextFile, removeFile, renameFile, writeFile} from "../api/file";
import {basename, dirname, extname} from "../utils/path";
import {normPath} from "../utils/wikilink";
import type {LintResult} from "./vault-lint";

export type FixKind = "broken-link" | "empty-note" | "orphan-attachment";

export interface UndoManifest {
    at: string;
    moves: Array<{from: string; to: string}>;
    created: string[];
}

const TRASH_ROOT = "/data/trash/vault-lint";

function stamp(): string {
    return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
}

async function ensureDir(dir: string): Promise<void> {
    const parts = dir.replace(/\\/g, "/").split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
        cur = cur ? `${cur}/${part}` : `/${part}`;
        try {
            await mkdir(cur);
        } catch {
            // 已存在
        }
    }
}

async function exists(path: string): Promise<boolean> {
    try {
        const entries = await readDir(dirname(path));
        return entries.some(e => e.name === basename(path));
    } catch {
        return false;
    }
}

function targetOf(source: string, link: string): string {
    let clean = link.trim().replace(/\\/g, "/").split("#")[0].split("|")[0].trim();
    if (!clean) return "";
    if (!extname(clean)) clean += ".md";
    if (clean.startsWith("/")) return clean;
    // 相对来源目录折叠 ./ ../
    const base = dirname(source).replace(/\\/g, "/").split("/").filter(Boolean);
    for (const part of clean.split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") base.pop();
        else base.push(part);
    }
    return "/" + base.join("/");
}

export async function applyLintFixes(result: LintResult, kinds: FixKind[]): Promise<{done: number; dir: string | null}> {
    if (!kinds.length) return {done: 0, dir: null};
    const at = new Date().toISOString();
    const dir = `${TRASH_ROOT}/${stamp()}`;
    const manifest: UndoManifest = {at, moves: [], created: []};
    let done = 0;

    const moveToTrash = async (path: string) => {
        if (!path.startsWith("/data/")) return;
        const rel = path.slice("/data/".length);
        const to = `${dir}/files/${rel}`;
        await ensureDir(dirname(to));
        try {
            await renameFile(path, to);
            manifest.moves.push({from: path, to});
            done++;
        } catch (e) {
            console.warn("[vault-lint] 移动失败", path, e);
        }
    };

    if (kinds.includes("empty-note")) {
        for (const issue of result.issues.filter(i => i.rule === "empty-note")) {
            await moveToTrash(issue.path);
        }
    }
    if (kinds.includes("orphan-attachment")) {
        for (const issue of result.issues.filter(i => i.rule === "orphan-attachment")) {
            await moveToTrash(issue.path);
        }
    }
    if (kinds.includes("broken-link")) {
        const seen = new Set<string>();
        for (const issue of result.issues.filter(i => i.rule === "broken-link")) {
            const target = issue.related?.[0]?.trim();
            if (!target) continue;
            // 图片/PDF 等带扩展名的目标不自动补建
            if (/\.[a-z0-9]{1,6}$/i.test(target)) continue;
            const path = targetOf(issue.path, target);
            if (!path || path === issue.path || seen.has(normPath(path))) continue;
            // 只允许在工作空间 /data 内补建,避免绝对路径链接把文件写到 /conf 等位置
            if (!path.startsWith("/data/")) continue;
            if (await exists(path)) continue;
            seen.add(normPath(path));
            try {
                await ensureDir(dirname(path));
                await writeFile(path, `# ${basename(path).replace(/\.md$/i, "")}\n\n`);
                manifest.created.push(path);
                done++;
            } catch (e) {
                console.warn("[vault-lint] 补建失败", path, e);
            }
        }
    }

    if (manifest.moves.length || manifest.created.length) {
        await ensureDir(dir);
        await writeFile(`${dir}/undo.json`, JSON.stringify(manifest, null, 2));
        return {done, dir};
    }
    return {done: 0, dir: null};
}

export async function undoLastLintFix(): Promise<{restored: number; removed: number} | null> {
    let dirs: {name: string; isDir: boolean}[] = [];
    try {
        dirs = await readDir(TRASH_ROOT);
    } catch {
        return null;
    }
    const candidates = dirs
        .filter(d => d.isDir)
        .map(d => d.name)
        .filter(Boolean)
        .sort()
        .reverse();
    for (const name of candidates) {
        const base = `${TRASH_ROOT}/${name}`;
        let raw: string;
        try {
            raw = await readTextFile(`${base}/undo.json`);
        } catch {
            continue;
        }
        let manifest: UndoManifest;
        try {
            manifest = JSON.parse(raw);
        } catch {
            continue;
        }
        let restored = 0;
        let removed = 0;
        for (const move of manifest.moves || []) {
            if (!(await exists(move.to))) continue;
            try {
                await ensureDir(dirname(move.from));
                await renameFile(move.to, move.from);
                restored++;
            } catch (e) {
                console.warn("[vault-lint] 还原失败", move.from, e);
            }
        }
        for (const path of manifest.created || []) {
            try {
                await removeFile(path);
                removed++;
            } catch (e) {
                console.warn("[vault-lint] 删除补建失败", path, e);
            }
        }
        // 标记已撤销,避免重复点
        try {
            await renameFile(`${base}/undo.json`, `${base}/undo.done.json`);
        } catch {
            // 忽略
        }
        return {restored, removed};
    }
    return null;
}
