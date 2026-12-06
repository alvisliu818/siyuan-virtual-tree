// 重复附件扫描(attachment-manager 的 duplicate 检查最小版)。
// 只读:对附件做 SHA-256,按字节完全一致分组;不自动删除。
import {readDir, readBinaryFile} from "../api/file";
import {basename, joinPath} from "../utils/path";
import {isAttachmentFile} from "../extensions/attachment-sidecar";
import {getAttachmentAssetsDirPath} from "./attachment-location";

const MAX_FILES = 800;
const MAX_FILE_SIZE = 15 * 1024 * 1024;
const MAX_DEPTH = 2;
const SKIP_DIRS = new Set([".git", "node_modules", "plugins", "storage", "temp", "trash", "__pycache__", ".venv", "venv", "dist", "build"]);

export interface DuplicateGroup {
    hash: string;
    size: number;
    files: string[];
}

export interface DuplicateScanResult {
    groups: DuplicateGroup[];
    scanned: number;
    skippedLarge: number;
    truncated: boolean;
}

function rootsToScan(): string[] {
    const roots = new Set<string>(["/data/assets"]);
    const custom = getAttachmentAssetsDirPath();
    if (custom) roots.add("/data" + custom.replace(/\/+$/, ""));
    return Array.from(roots);
}

async function collectFiles(dir: string, depth: number, out: string[], state: {truncated: boolean}): Promise<void> {
    if (out.length >= MAX_FILES) {
        state.truncated = true;
        return;
    }
    let entries: any[];
    try {
        entries = await readDir(dir);
    } catch {
        return;
    }
    for (const entry of entries || []) {
        if (out.length >= MAX_FILES) {
            state.truncated = true;
            return;
        }
        if (entry?.isDir) {
            if (depth <= 0 || SKIP_DIRS.has(String(entry.name || ""))) continue;
            await collectFiles(joinPath(dir, entry.name), depth - 1, out, state);
            continue;
        }
        if (!isAttachmentFile(String(entry?.name || ""))) continue;
        out.push(joinPath(dir, entry.name));
    }
}

async function sha256(data: ArrayBuffer): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function scanDuplicateAttachments(): Promise<DuplicateScanResult> {
    const files: string[] = [];
    const state = {truncated: false};
    for (const root of rootsToScan()) {
        await collectFiles(root, MAX_DEPTH, files, state);
        if (files.length >= MAX_FILES) {
            state.truncated = true;
            break;
        }
    }
    const byHash = new Map<string, DuplicateGroup>();
    let scanned = 0;
    let skippedLarge = 0;
    let cursor = 0;
    const worker = async () => {
        while (true) {
            const index = cursor++;
            if (index >= files.length) return;
            const path = files[index];
            try {
                const data = await readBinaryFile(path);
                if (data.byteLength > MAX_FILE_SIZE) {
                    skippedLarge++;
                    continue;
                }
                const hash = await sha256(data);
                const old = byHash.get(hash);
                if (old) old.files.push(path);
                else byHash.set(hash, {hash, size: data.byteLength, files: [path]});
                scanned++;
            } catch {
                // 单个文件读失败/无权限不阻断整次扫描
            }
        }
    };
    await Promise.all(Array.from({length: 3}, worker));
    const groups = Array.from(byHash.values())
        .filter(g => g.files.length > 1)
        .sort((a, b) => (b.files.length - 1) * b.size - (a.files.length - 1) * a.size);
    return {groups, scanned, skippedLarge, truncated: state.truncated};
}

export function duplicateGroupTitle(group: DuplicateGroup): string {
    return basename(group.files[0] || "");
}
