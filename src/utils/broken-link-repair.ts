// 失效双链修复建议(external-rename-handler 的轻量版)。
//
// 文件在思源之外被改名/移动后,原来的裸名 [[旧名]] 会失效。这里按
// 「去扩展名 + 小写 + 去空格/连字符/下划线/标点」归一化后做精确匹配:
// 只有一个候选时才给建议,避免把同名笔记/图片猜错;审核后逐条写回,
// 写回前调用版本控制 recordVersion,可从事后历史恢复。
import {basename, normalizePath} from "./path";
import {readTextFile, writeFile} from "../api/file";
import {collectScanRoots, clearWikilinkIndex, walkFiles} from "./wikilink";
import {findBrokenWikilinks, type BrokenWikilink} from "./backlink";
import {recordVersion} from "../version-control/file-versions";

export interface BrokenLinkRepair extends BrokenWikilink {
    candidatePath: string;
    candidateName: string;
    newLink: string;
    sameDir: boolean;
}

export interface RepairScanResult {
    items: BrokenLinkRepair[];
    all: BrokenWikilink[];
    totalBroken: number;
    scannedFiles: number;
}

function stripMd(name: string): string {
    return String(name || "").replace(/\.md$/i, "");
}

function normalizeName(name: string): string {
    return String(name || "")
        .replace(/\.md$/i, "")
        .toLowerCase()
        .replace(/[\s\-_.,，。;；:：'"“”‘’()[\]{}<>《》【】]/g, "");
}

function anchorOf(link: string): string {
    const i = link.indexOf("#");
    return i >= 0 ? link.slice(i) : "";
}

function baseOf(link: string): string {
    return String(link || "").split("#")[0].trim();
}

function rankCandidate(path: string, fromDir: string): number {
    let score = 0;
    const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (normalizePath(dir) === normalizePath(fromDir)) score -= 1000;
    if (/\.md$/i.test(path)) score -= 100;
    return score;
}

export async function scanBrokenLinkRepairs(): Promise<RepairScanResult> {
    // 显式扫描时重建文件名索引：刚在外部改名/新建的文件不能被旧缓存误判为失效
    clearWikilinkIndex();
    const broken = await findBrokenWikilinks();
    if (!broken.length) return {items: [], all: [], totalBroken: 0, scannedFiles: 0};
    const roots = ["/data", ...collectScanRoots()];
    const seenRoot = new Set<string>();
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    const ctx = {dirs: 0};
    for (const root of roots) {
        const key = normalizePath(root);
        if (!key || seenRoot.has(key)) continue;
        if (key !== "/data" && key.startsWith("/data/")) continue;
        seenRoot.add(key);
        await walkFiles(root, files, {maxFiles: 20000, maxDirs: 12000}, false, 0, ctx);
        if (files.length >= 20000) break;
    }
    const candidates = new Map<string, string[]>();
    for (const file of files) {
        for (const key of new Set([normalizeName(file.name), normalizeName(stripMd(file.name))])) {
            if (!key) continue;
            const list = candidates.get(key) || [];
            list.push(file.path);
            candidates.set(key, list);
        }
    }
    const items: BrokenLinkRepair[] = [];
    for (const item of broken) {
        const base = baseOf(item.link);
        if (!base) continue;
        const hits = [...new Set(candidates.get(normalizeName(base)) || [])];
        if (!hits.length) continue;
        const fromDir = item.sourcePath.slice(0, Math.max(0, item.sourcePath.lastIndexOf("/")));
        hits.sort((a, b) => rankCandidate(a, fromDir) - rankCandidate(b, fromDir) || a.localeCompare(b));
        const best = hits[0];
        // 同分候选(例如同名 md 在两个目录且都不在来源目录)视为歧义,不给建议
        const bestScore = rankCandidate(best, fromDir);
        if (hits.slice(1).some(p => rankCandidate(p, fromDir) === bestScore)) continue;
        const candidateName = basename(best);
        const newLink = (candidateName.toLowerCase().endsWith(".md") ? stripMd(candidateName) : candidateName) + anchorOf(item.link);
        // 文本不变时没有修复意义（例如索引瞬时未刷新）
        if (newLink === item.link) continue;
        const candDir = best.slice(0, Math.max(0, best.lastIndexOf("/")));
        items.push({
            ...item,
            candidatePath: best,
            candidateName,
            newLink,
            sameDir: normalizePath(candDir) === normalizePath(fromDir),
        });
    }
    return {items, all: broken, totalBroken: broken.length, scannedFiles: files.length};
}

export async function applyBrokenLinkRepair(item: BrokenLinkRepair): Promise<boolean> {
    const text = await readTextFile(item.sourcePath);
    if (!text) return false;
    const crlf = text.includes("\r\n");
    const lines = text.split(/\r?\n/);
    const idx = item.lineNo - 1;
    if (idx < 0 || idx >= lines.length) return false;
    const needle = `[[${item.link}`;
    if (!lines[idx].includes(needle)) return false;
    lines[idx] = lines[idx].replace(needle, `[[${item.newLink}`);
    const next = lines.join(crlf ? "\r\n" : "\n");
    if (next === text) return false;
    // 写回前保存旧内容,用户可在「版本历史」里恢复
    recordVersion(item.sourcePath, text);
    await writeFile(item.sourcePath, next);
    return true;
}
