// 同步冲突副本扫描(time-machine 的 conflict scan 核心)
//
// 不依赖具体同步厂商:按文件名特征识别 Dropbox(`conflicted copy`)、
// Syncthing(`.sync-conflict-日期-时间`)、iCloud(` 2`/` 3` 副本)和手动
// 「冲突副本」。只读扫描,冲突处理留给用户。
import {basename} from "../utils/path";
import {collectScanRoots, normPath, walkFiles} from "../utils/wikilink";

export interface ConflictFile {
    path: string;
    name: string;
    originalPath: string;
    vendor: string;
    hint: string;
}

interface Pattern {
    vendor: string;
    re: RegExp;
    hint: string;
}

const PATTERNS: Pattern[] = [
    {vendor: "Syncthing", re: /\.sync-conflict-\d{8}-\d{6}/i, hint: "Syncthing 冲突副本"},
    {vendor: "Dropbox", re: /\s*\([^)]*conflicted copy[^)]*\)/i, hint: "Dropbox 冲突副本"},
    // iCloud 重复副本:保留扩展名在 originalPath 里(合并/定位目标文件需要它)
    {vendor: "iCloud", re: /\s+[2-9](?=\.[^.]+$|$)/, hint: "iCloud 重复副本"},
    {vendor: "手动", re: /冲突副本|conflict copy|冲突文件/i, hint: "手动/第三方同步冲突"},
    {vendor: "通用", re: /\bconflict\b/i, hint: "文件名含 conflict"},
];

function stripSuffix(name: string, matched: string): string {
    return name.replace(matched, "").replace(/[\s._-]+$/, "");
}

export function conflictInfo(path: string): ConflictFile | null {
    const name = basename(path);
    for (const p of PATTERNS) {
        const m = p.re.exec(name);
        if (!m) continue;
        return {
            path,
            name,
            originalPath: stripSuffix(name, m[0]) || name,
            vendor: p.vendor,
            hint: p.hint,
        };
    }
    return null;
}

export async function scanConflicts(maxFiles = 20000): Promise<ConflictFile[]> {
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
    const out: ConflictFile[] = [];
    const seen = new Set<string>();
    for (const f of files) {
        const info = conflictInfo(f.path);
        if (!info) continue;
        const key = normPath(info.path);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(info);
    }
    return out;
}
