// 同步冲突副本扫描(time-machine 的 conflict scan 核心)
//
// 不依赖具体同步厂商:按文件名特征识别 Dropbox(`conflicted copy`)、
// Syncthing(`.sync-conflict-日期-时间-设备`)、iCloud(` 2`/` 3` 编号副本)和手动
// 「（冲突）」「-冲突-」「.conflict」「冲突副本」。只读扫描,冲突处理留给用户。
import {basename, dirname, joinPath} from "../utils/path";
import {collectScanRoots, normPath, walkFiles} from "../utils/wikilink";

export interface ConflictFile {
    path: string;
    name: string;
    /** 去掉冲突标记后的正本文件名(与冲突副本同目录) */
    originalPath: string;
    vendor: string;
    hint: string;
}

interface Pattern {
    vendor: string;
    re: RegExp;
    hint: string;
    restore: (base: string, m: RegExpMatchArray) => string;
}

const PATTERNS: Pattern[] = [
    {
        // Dropbox:「笔记 (conflicted copy 2026-11-02 12-30-00).md」
        vendor: "Dropbox",
        re: /\s*[\[(][^\])]*conflicted copy[^\])]*[\])]/i,
        hint: "Dropbox 在两边同时改同一文件时留的副本",
        restore: (base, m) => base.replace(m[0], ""),
    },
    {
        // Syncthing:「笔记.sync-conflict-20261102-123000-ABCDEF.md」
        vendor: "Syncthing",
        re: /\.sync-conflict-\d{8}-\d{6}(?:-[A-Z0-9]+)?/i,
        hint: "Syncthing 版本冲突副本",
        restore: (base, m) => base.replace(m[0], ""),
    },
    {
        // iCloud / macOS:「笔记 2.md」「笔记 (2).md」；扫描时还要求同目录存在正本
        vendor: "iCloud",
        re: /\s+\(?([2-9])\)?\s*$/,
        hint: "可能是系统/云盘的编号副本（同目录存在同名正本才算）",
        restore: (base, m) => base.replace(m[0], ""),
    },
    {
        // 中文/手动:「笔记（冲突）.md」「笔记-冲突-20261102.md」「笔记.conflict.md」「笔记 冲突副本.md」
        vendor: "手动",
        re: /(?:（冲突[^）]*）|\(冲突[^)]*\)|-冲突[\w-]*|\.conflict|\bconflicted\b|冲突副本|冲突文件|conflict copy)/i,
        hint: "文件名带冲突标记（可能是手动或第三方工具留下）",
        restore: (base, m) => base.replace(m[0], ""),
    },
];

/** 归档进回收站/时间机归档目录的副本不再算冲突，否则每合并一次就多一条。 */
function isArchivedConflictPath(path: string): boolean {
    const p = normPath(path);
    return /(^|\/)(?:_trash|\.trash)(\/|$)/i.test(p)
        || /^\/data\/trash(\/|$)/i.test(p)
        || /^\/data\/storage\/petal\/[^/]+\/trash(\/|$)/i.test(p);
}

export function conflictInfo(path: string): ConflictFile | null {
    const name = basename(path);
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (const p of PATTERNS) {
        const m = base.match(p.re);
        if (!m) continue;
        const restored = p.restore(base, m).trim().replace(/[\s._-]+$/, "");
        if (!restored || restored === base) continue;
        return {
            path,
            name,
            originalPath: restored + ext,
            vendor: p.vendor,
            hint: p.hint,
        };
    }
    return null;
}

export function isConflictIgnored(path: string, ignored: string[] | undefined): boolean {
    if (!ignored?.length) return false;
    const key = normPath(path);
    return ignored.some(p => normPath(String(p || "")) === key);
}

export async function scanConflicts(maxFiles = 20000, ignored: string[] = []): Promise<ConflictFile[]> {
    const roots = ["/data", ...collectScanRoots()];
    const seenRoots = new Set<string>();
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    for (const root of roots) {
        const key = normPath(root).replace(/\/+$/, "");
        if (!key || seenRoots.has(key)) continue;
        seenRoots.add(key);
        await walkFiles(root, files, {maxFiles, maxDirs: 12000});
        if (files.length >= maxFiles) break;
    }
    const pathSet = new Set(files.map(f => normPath(f.path)));
    const out: ConflictFile[] = [];
    const seen = new Set<string>();
    for (const f of files) {
        if (isArchivedConflictPath(f.path)) continue;
        const info = conflictInfo(f.path);
        if (!info) continue;
        const key = normPath(info.path);
        if (seen.has(key) || isConflictIgnored(info.path, ignored)) continue;
        // 编号副本（笔记 2.md）必须真有一个「笔记.md」在旁边，否则可能本来就是这个名字
        if (info.vendor === "iCloud") {
            const originalFull = joinPath(dirname(info.path), info.originalPath);
            if (!pathSet.has(normPath(originalFull))) continue;
        }
        seen.add(key);
        out.push(info);
    }
    return out;
}