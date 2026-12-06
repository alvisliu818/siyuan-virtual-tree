// 虚拟文件夹(abstract-folder 的思源轻量版)。
//
// 规则:Markdown frontmatter 的 parent/parents/up(或中文「父级」)指向父笔记,
// children/child(或「子级」)由父笔记反向声明子笔记。文件始终留在原目录,
// 这里只构建一棵可浏览的关系树;链接支持 [[wikilink]]、[md](link) 和裸文件名。
import {basename, dirname, normalizePath} from "./path";
import {readTextFile} from "../api/file";
import {collectScanRoots, walkFiles} from "./wikilink";
import {parsePropertyFields, splitFrontmatter, updatedTimeMs} from "./property-browser";

export interface VirtualFolderNode {
    path: string;
    title: string;
    fields: Record<string, string>;
    tags: string[];
    parents: string[];
    children: string[];
    updatedMs: number;
}

export interface VirtualFolderGraph {
    nodes: Map<string, VirtualFolderNode>;
    roots: string[];
    cycles: string[][];
    relations: number;
    scanned: number;
    skipped: number;
    truncated: boolean;
}

const PARENT_FIELDS = ["parent", "parents", "up", "父级"];
const CHILD_FIELDS = ["children", "child", "子级"];
const MAX_FILES = 3000;
const MAX_BYTES = 1024 * 1024;
const READ_CONCURRENCY = 8;

function stripMd(path: string): string {
    return path.replace(/\.md$/i, "");
}

function extractTargets(value: string): string[] {
    const out: string[] = [];
    const raw = String(value || "");
    // [[target|alias]] / [[target#heading]]；markdown [label](target)
    const wiki = /\[\[([^\]]+)\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = wiki.exec(raw))) {
        const target = m[1].split("|")[0].split("#")[0].trim();
        if (target) out.push(target);
    }
    const md = /\[[^\]]*\]\(([^)]+)\)/g;
    while ((m = md.exec(raw))) {
        const target = m[1].replace(/^<|>$/g, "").split("#")[0].trim();
        if (target && !/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) out.push(target);
    }
    if (!out.length) {
        for (const part of raw.split(/[,，;；]+/)) {
            const target = part.trim().replace(/^["']|["']$/g, "");
            if (target && target.toLowerCase() !== "hidden" && !/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) out.push(target);
        }
    }
    return out;
}

function fieldValues(fields: Record<string, string>, lists: Record<string, string[]>, names: string[]): string[] {
    const out: string[] = [];
    for (const name of names) {
        if (lists[name]?.length) out.push(...lists[name]);
        else if (fields[name]) out.push(fields[name]);
    }
    return out;
}

function parseTags(fields: Record<string, string>, lists: Record<string, string[]>): string[] {
    const raw = lists.tags || lists.tag || (fields.tags || fields.tag ? [fields.tags || fields.tag] : []);
    return raw.flatMap(v => String(v).split(/[,，;；\s]+/))
        .map(t => t.replace(/^#+/, "").trim())
        .filter(Boolean);
}

function noteTitle(path: string, fields: Record<string, string>): string {
    const title = String(fields.title || fields.aliases || "").trim();
    if (title) return title.split(/[,，]/)[0].trim() || title;
    return basename(path).replace(/\.md$/i, "");
}

async function readInChunks<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    for (let i = 0; i < items.length; i += size) {
        out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
    }
    return out;
}

export async function scanVirtualFolderGraph(): Promise<VirtualFolderGraph> {
    const scanRoots = ["/data", ...collectScanRoots()];
    const seenRoot = new Set<string>();
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    const ctx = {dirs: 0};
    for (const root of scanRoots) {
        const key = normalizePath(root);
        if (!key || seenRoot.has(key)) continue;
        if (key !== "/data" && key.startsWith("/data/")) continue;
        seenRoot.add(key);
        await walkFiles(root, files, {
            exts: new Set([".md"]),
            maxBytes: MAX_BYTES,
            maxFiles: MAX_FILES,
            maxDirs: 6000,
        }, false, 0, ctx);
        if (files.length >= MAX_FILES) break;
    }
    const unique = new Map<string, {path: string; name: string; size: number; updated: string}>();
    for (const file of files) unique.set(normalizePath(file.path), file);
    const list = [...unique.values()].sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
    let skipped = 0;
    const rawNotes = await readInChunks(list, READ_CONCURRENCY, async (file) => {
        try {
            const text = await readTextFile(file.path);
            const fm = splitFrontmatter(text);
            if (!fm) {
                return {
                    path: file.path,
                    title: basename(file.path).replace(/\.md$/i, ""),
                    fields: {} as Record<string, string>,
                    lists: {} as Record<string, string[]>,
                    updatedMs: updatedTimeMs(file.updated),
                };
            }
            const parsed = parsePropertyFields(fm.raw);
            return {
                path: file.path,
                title: noteTitle(file.path, parsed.fields),
                fields: parsed.fields,
                lists: parsed.lists,
                updatedMs: updatedTimeMs(file.updated),
            };
        } catch {
            skipped++;
            return null;
        }
    });
    const source = rawNotes.filter((n): n is NonNullable<typeof n> => !!n);
    const byPath = new Map<string, string>();
    const byName = new Map<string, string[]>();
    const byTitle = new Map<string, string[]>();
    for (const note of source) {
        const key = normalizePath(note.path).toLowerCase();
        byPath.set(key, note.path);
        byPath.set(stripMd(key), note.path);
        const base = basename(note.path).toLowerCase();
        const stem = base.replace(/\.md$/i, "");
        for (const name of [base, stem]) {
            byName.set(name, [...(byName.get(name) || []), note.path]);
        }
        byTitle.set(note.title.toLowerCase(), [...(byTitle.get(note.title.toLowerCase()) || []), note.path]);
    }

    const resolveTarget = (from: string, raw: string): string | null => {
        const target = String(raw || "").trim().replace(/^\[\[|\]\]$/g, "").split("|")[0].split("#")[0].trim();
        if (!target) return null;
        const normalized = target.replace(/\\/g, "/").replace(/^\.\//, "");
        const candidates = new Set<string>();
        const push = (p?: string) => { if (p) candidates.add(p); };
        push(byPath.get(normalized.toLowerCase()));
        push(byPath.get(stripMd(normalized).toLowerCase()));
        if (normalized.startsWith("/")) {
            push(byPath.get(normalized.toLowerCase()));
        } else {
            push(byPath.get(normalizePath(`${dirname(from)}/${normalized}`).toLowerCase()));
            push(byPath.get(normalizePath(`${dirname(from)}/${stripMd(normalized)}`).toLowerCase()));
        }
        const base = basename(normalized).toLowerCase();
        const stem = base.replace(/\.md$/i, "");
        for (const name of [base, stem]) {
            const hits = byName.get(name) || [];
            if (hits.length === 1) push(hits[0]);
            if (hits.length > 1) {
                const sameDir = hits.find(p => dirname(p) === dirname(from));
                if (sameDir) push(sameDir);
            }
        }
        const titleHits = byTitle.get(normalized.toLowerCase()) || [];
        if (titleHits.length === 1) push(titleHits[0]);
        return candidates.size ? [...candidates][0] : null;
    };

    const nodes = new Map<string, VirtualFolderNode>();
    for (const note of source) {
        nodes.set(note.path, {
            path: note.path,
            title: note.title,
            fields: note.fields,
            tags: parseTags(note.fields, note.lists),
            parents: [],
            children: [],
            updatedMs: note.updatedMs,
        });
    }
    let relations = 0;
    for (const note of source) {
        const child = nodes.get(note.path);
        if (!child) continue;
        for (const raw of fieldValues(note.fields, note.lists, PARENT_FIELDS)) {
            for (const target of extractTargets(raw)) {
                const parentPath = resolveTarget(note.path, target);
                if (!parentPath || parentPath === note.path) continue;
                const parent = nodes.get(parentPath);
                if (!parent) continue;
                if (!parent.children.includes(note.path)) parent.children.push(note.path);
                if (!child.parents.includes(parentPath)) child.parents.push(parentPath);
                relations++;
            }
        }
        for (const raw of fieldValues(note.fields, note.lists, CHILD_FIELDS)) {
            for (const target of extractTargets(raw)) {
                const childPath = resolveTarget(note.path, target);
                if (!childPath || childPath === note.path) continue;
                const targetNode = nodes.get(childPath);
                if (!targetNode) continue;
                if (!child.children.includes(childPath)) child.children.push(childPath);
                if (!targetNode.parents.includes(note.path)) targetNode.parents.push(note.path);
                relations++;
            }
        }
    }
    for (const node of nodes.values()) {
        node.children.sort((a, b) => (nodes.get(a)?.title || a).localeCompare(nodes.get(b)?.title || b, "zh-CN"));
        node.parents.sort((a, b) => (nodes.get(a)?.title || a).localeCompare(nodes.get(b)?.title || b, "zh-CN"));
    }
    relations = [...nodes.values()].reduce((n, node) => n + node.parents.length, 0);
    const roots = [...nodes.values()]
        .filter(n => n.parents.length === 0)
        .map(n => n.path)
        .sort((a, b) => (nodes.get(a)?.title || a).localeCompare(nodes.get(b)?.title || b, "zh-CN"));

    // 环检测:只在有父级的节点里 DFS,避免把普通根节点误报为环。
    const cycles: string[][] = [];
    const state = new Map<string, 1 | 2>();
    const stack: string[] = [];
    const visit = (path: string) => {
        if (state.get(path) === 2) return;
        if (state.get(path) === 1) {
            const start = stack.indexOf(path);
            if (start >= 0) cycles.push(stack.slice(start).concat(path));
            return;
        }
        state.set(path, 1);
        stack.push(path);
        const node = nodes.get(path);
        for (const parent of node?.parents || []) visit(parent);
        stack.pop();
        state.set(path, 2);
    };
    for (const node of nodes.values()) if (node.parents.length) visit(node.path);

    return {
        nodes,
        roots,
        cycles,
        relations,
        scanned: list.length,
        skipped,
        truncated: list.length >= MAX_FILES,
    };
}
