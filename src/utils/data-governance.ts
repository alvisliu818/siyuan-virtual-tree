// 插件级数据治理（参考 obsidian-my-obsidian diagnostics 模块补全）：
// - 扫描 storage/petal 下的模块数据文件，区分模块数据 / 可重建缓存 / 日志 / 备份残留 / 超大文件；
// - 导出全部模块数据为单个 JSON 备份（含跳过清单），支持从备份恢复（覆盖前自动保留 .bak-preimport）；
// - 单个数据文件的导出、导入、归档重置；
// - 生成工作空间 Diagnostics 目录下的备份文件与插件体检 Markdown 报告。
import type {Plugin} from "siyuan";
import {getNativeRequire} from "./native-require";

export const DATA_BACKUP_FORMAT = "siyuan-virtual-tree-data-backup";
export const DATA_FILE_FORMAT = "siyuan-virtual-tree-data-file";
export const DATA_BACKUP_VERSION = 1;
export const MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_BACKUP_TOTAL_BYTES = 60 * 1024 * 1024;
export const LARGE_DATA_FILE_BYTES = 2 * 1024 * 1024;

const CACHE_FILES = new Set([
    "index-cache.json",
    "lan-sync-baseline.json",
    "od-versions.json",
    "od-sync-index.json",
    "od-sync-runs.json",
    "installed-extensions",
    "obsidian-community-catalog.json",
    "siyuan-bazaar-catalog.json",
]);

export type PluginDataFileKind = "data" | "cache" | "log" | "backup" | "other";

export interface PluginDataFileInfo {
    name: string;
    size: number;
    mtimeMs: number;
    kind: PluginDataFileKind;
    exportable: boolean;
    reason?: string;
    keys: number | null;
}

export interface PluginDataDirInfo {
    name: string;
    files: number;
    bytes: number;
}

export interface PluginDataInventory {
    dir: string;
    files: PluginDataFileInfo[];
    directories: PluginDataDirInfo[];
    totalBytes: number;
    dataCount: number;
    dataBytes: number;
    exportableCount: number;
    exportableBytes: number;
    cacheCount: number;
    logCount: number;
    backupCount: number;
    oversizedCount: number;
    topFiles: PluginDataFileInfo[];
    concerns: PluginDataFileInfo[];
}

export interface PluginDataBackupFile {
    size: number;
    mtimeMs: number;
    encoding: "utf8" | "base64";
    content: string;
}

export interface PluginDataBackup {
    format: typeof DATA_BACKUP_FORMAT;
    version: number;
    exportedAt: string;
    pluginVersion: string;
    files: Record<string, PluginDataBackupFile>;
    skipped: Array<{name: string; size: number; reason: string}>;
    stats: {
        included: number;
        includedBytes: number;
        skipped: number;
        skippedBytes: number;
    };
}

interface NodeFs {
    existsSync(p: string): boolean;
    mkdirSync(p: string, opts?: any): void;
    readdirSync(p: string, opts?: any): any[];
    statSync(p: string): {size: number; mtimeMs: number; isFile(): boolean; isDirectory(): boolean};
    readFileSync(p: string, encoding?: any): any;
    writeFileSync(p: string, data: any, encoding?: any): void;
    copyFileSync?(src: string, dst: string): void;
    renameSync?(src: string, dst: string): void;
    unlinkSync?(p: string): void;
}

function getFs(): NodeFs {
    const req = getNativeRequire();
    if (!req) throw new Error("当前环境不支持 Node 原生模块，无法读写插件数据目录");
    return req("fs") as NodeFs;
}

function getPath(): {join: (...parts: string[]) => string; basename: (p: string) => string} {
    const req = getNativeRequire();
    if (!req) throw new Error("当前环境不支持 Node 原生模块");
    return req("path");
}

export function workspaceDirOf(): string {
    const sys = (window as any)?.siyuan?.config?.system || {};
    const dir = sys.workspaceDir || sys.workspace || "";
    return dir ? String(dir).replace(/\\/g, "/") : "";
}

export function pluginDataDir(plugin?: Plugin | null): string {
    const ws = workspaceDirOf();
    if (!ws) throw new Error("无法确定思源工作空间目录");
    const name = String((plugin as any)?.name || "siyuan-virtual-tree");
    return `${ws}/data/storage/petal/${name}`;
}

export function diagnosticsDir(plugin?: Plugin | null): string {
    const ws = workspaceDirOf();
    if (!ws) throw new Error("无法确定思源工作空间目录");
    return `${ws}/data/Diagnostics`;
}

export function dataStamp(date = new Date()): string {
    const p = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function sanitizeDataFileName(raw: unknown): string {
    const name = String(raw ?? "").trim();
    if (!name) throw new Error("数据文件名不能为空");
    if (name.length > 200) throw new Error("数据文件名过长");
    if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || /[\0\r\n]/.test(name)) {
        throw new Error("数据文件名不合法");
    }
    return name;
}

export function classifyPluginDataFile(name: string, size: number): {kind: PluginDataFileKind; exportable: boolean; reason?: string} {
    if (/\.(bak|logbak|logtestbak|old|orig)([-._].*)?$/i.test(name) || /bak$/i.test(name) || name.endsWith("~")) {
        return {kind: "backup", exportable: false, reason: "备份残留"};
    }
    if (/\.log$/i.test(name) || /\.jsonl$/i.test(name)) {
        return {kind: "log", exportable: false, reason: "日志/流式记录"};
    }
    if (CACHE_FILES.has(name) || /-catalog\.json$/i.test(name)) {
        return {kind: "cache", exportable: false, reason: "可重建缓存"};
    }
    if (size > MAX_BACKUP_FILE_BYTES) {
        return {kind: "data", exportable: false, reason: `超过 ${Math.round(MAX_BACKUP_FILE_BYTES / 1024 / 1024)}MB 单文件上限`};
    }
    return {kind: "data", exportable: true};
}

function countTopKeys(fs: NodeFs, filePath: string, name: string, size: number): number | null {
    if (!/\.json$/i.test(name) || size > 512 * 1024) return null;
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (Array.isArray(parsed)) return parsed.length;
        if (parsed && typeof parsed === "object") return Object.keys(parsed).length;
        return null;
    } catch {
        return null;
    }
}

function directorySummary(fs: NodeFs, dirPath: string, name: string): PluginDataDirInfo {
    let files = 0;
    let bytes = 0;
    let visited = 0;
    const walk = (p: string, depth: number) => {
        if (depth > 3 || visited > 4000) return;
        let entries: any[];
        try {
            entries = fs.readdirSync(p, {withFileTypes: true});
        } catch {
            return;
        }
        for (const ent of entries) {
            if (++visited > 4000) return;
            const full = `${p}/${ent.name}`;
            if (ent.isDirectory()) {
                walk(full, depth + 1);
            } else if (ent.isFile()) {
                try {
                    files++;
                    bytes += fs.statSync(full).size;
                } catch {
                    // ignore
                }
            }
        }
    };
    walk(dirPath, 0);
    return {name, files, bytes};
}

export async function readPluginDataInventory(plugin: Plugin): Promise<PluginDataInventory> {
    const fs = getFs();
    const dir = pluginDataDir(plugin);
    const files: PluginDataFileInfo[] = [];
    const directories: PluginDataDirInfo[] = [];
    if (!fs.existsSync(dir)) {
        return {
            dir, files, directories, totalBytes: 0,
            dataCount: 0, dataBytes: 0, exportableCount: 0, exportableBytes: 0,
            cacheCount: 0, logCount: 0, backupCount: 0, oversizedCount: 0,
            topFiles: [], concerns: [],
        };
    }
    let entries: any[] = [];
    try {
        entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch {
        entries = [];
    }
    for (const ent of entries) {
        const name = String(ent.name);
        const full = `${dir}/${name}`;
        if (ent.isDirectory()) {
            directories.push(directorySummary(fs, full, name));
            continue;
        }
        if (!ent.isFile()) continue;
        let st: {size: number; mtimeMs: number};
        try {
            st = fs.statSync(full);
        } catch {
            continue;
        }
        const cls = classifyPluginDataFile(name, st.size);
        files.push({
            name,
            size: st.size,
            mtimeMs: st.mtimeMs,
            kind: cls.kind,
            exportable: cls.exportable,
            reason: cls.reason,
            keys: cls.kind === "data" ? countTopKeys(fs, full, name, st.size) : null,
        });
    }
    files.sort((a, b) => b.size - a.size || a.name.localeCompare(b.name));
    directories.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
    const totalBytes = files.reduce((n, f) => n + f.size, 0);
    const dataFiles = files.filter(f => f.kind === "data");
    const exportable = dataFiles.filter(f => f.exportable);
    const cacheCount = files.filter(f => f.kind === "cache").length;
    const logCount = files.filter(f => f.kind === "log").length;
    const backupCount = files.filter(f => f.kind === "backup").length;
    const oversizedCount = files.filter(f => f.kind === "data" && !f.exportable).length;
    const dataBytes = dataFiles.reduce((n, f) => n + f.size, 0);
    const topFiles = files.slice(0, 8);
    const concerns = files.filter(f => f.kind !== "data" || !f.exportable || f.size >= LARGE_DATA_FILE_BYTES).slice(0, 16);
    return {
        dir,
        files,
        directories,
        totalBytes,
        dataCount: dataFiles.length,
        dataBytes,
        exportableCount: exportable.length,
        exportableBytes: exportable.reduce((n, f) => n + f.size, 0),
        cacheCount,
        logCount,
        backupCount,
        oversizedCount,
        topFiles,
        concerns,
    };
}

function fmtDataTime(ts: number): string {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtDataBytes(n: number): string {
    if (!Number.isFinite(n) || n < 0) return "—";
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function buildDataGovernanceMarkdown(inv: PluginDataInventory): string {
    const lines: string[] = [];
    lines.push("## 数据治理");
    lines.push("");
    lines.push(`- 插件数据目录：${inv.dir}`);
    lines.push(`- 顶层数据文件：${inv.files.length} 个（${fmtDataBytes(inv.totalBytes)}）`);
    lines.push(`- 模块数据：${inv.dataCount} 个（${fmtDataBytes(inv.dataBytes)}），可打包备份：${inv.exportableCount} 个（${fmtDataBytes(inv.exportableBytes)}）`);
    lines.push(`- 跳过项：缓存 ${inv.cacheCount} 个 · 日志 ${inv.logCount} 个 · 备份残留 ${inv.backupCount} 个 · 超大文件 ${inv.oversizedCount} 个`);
    if (inv.directories.length) {
        const dirs = inv.directories.slice(0, 8).map(d => `${d.name}/（${d.files} 文件，${fmtDataBytes(d.bytes)}）`).join("、");
        lines.push(`- 子目录：${dirs}${inv.directories.length > 8 ? ` 等 ${inv.directories.length} 个` : ""}`);
    }
    lines.push("");
    lines.push("### 数据文件 Top 8");
    lines.push("");
    lines.push("| 文件 | 大小 | 类型 | 修改时间 | 顶层键数 |");
    lines.push("| --- | --- | --- | --- | --- |");
    const kindLabel: Record<PluginDataFileKind, string> = {data: "模块数据", cache: "缓存", log: "日志", backup: "备份残留", other: "其他"};
    for (const f of inv.topFiles) {
        lines.push(`| ${f.name} | ${fmtDataBytes(f.size)} | ${kindLabel[f.kind]}${f.exportable ? "" : "（不导出）"} | ${fmtDataTime(f.mtimeMs)} | ${f.keys === null ? "-" : f.keys} |`);
    }
    if (!inv.topFiles.length) lines.push("| （无） | - | - | - | - |");
    lines.push("");
    if (inv.concerns.length) {
        lines.push("### 需要关注的数据文件");
        lines.push("");
        for (const f of inv.concerns) {
            const why = f.kind === "data" && f.exportable ? `体积 ≥ ${Math.round(LARGE_DATA_FILE_BYTES / 1024 / 1024)}MB` : (f.reason || kindLabel[f.kind]);
            lines.push(`- ${f.name}：${fmtDataBytes(f.size)} · ${why}${f.kind === "backup" ? "（可在诊断面板数据列表中归档清理）" : ""}`);
        }
        lines.push("");
    }
    return lines.join("\n");
}

function readFilePayload(fs: NodeFs, filePath: string): {encoding: "utf8" | "base64"; content: string; bytes: number} {
    const buf: Buffer = fs.readFileSync(filePath);
    let binary = false;
    const probe = Math.min(buf.length, 4096);
    for (let i = 0; i < probe; i++) {
        if (buf[i] === 0) {
            binary = true;
            break;
        }
    }
    if (binary) return {encoding: "base64", content: buf.toString("base64"), bytes: buf.length};
    return {encoding: "utf8", content: buf.toString("utf8"), bytes: buf.length};
}

function pluginVersionOf(plugin: Plugin, fs: NodeFs): string {
    const direct = String((plugin as any)?.version || "").trim();
    if (direct) return direct;
    try {
        const ws = workspaceDirOf();
        const name = String((plugin as any)?.name || "siyuan-virtual-tree");
        const manifest = ws ? `${ws}/data/plugins/${name}/plugin.json` : "";
        if (manifest && fs.existsSync(manifest)) {
            const parsed = JSON.parse(fs.readFileSync(manifest, "utf8"));
            return String(parsed?.version || "");
        }
    } catch {
        // 读取插件清单失败不阻断备份
    }
    return "";
}

export function createPluginDataBackup(plugin: Plugin): {backup: PluginDataBackup; text: string} {
    const fs = getFs();
    const dir = pluginDataDir(plugin);
    if (!fs.existsSync(dir)) throw new Error("插件数据目录不存在");
    const entries: any[] = fs.readdirSync(dir, {withFileTypes: true});
    const files: Record<string, PluginDataBackupFile> = {};
    const skipped: Array<{name: string; size: number; reason: string}> = [];
    let included = 0;
    let includedBytes = 0;
    let skippedBytes = 0;
    for (const ent of entries) {
        const name = String(ent.name);
        if (!ent.isFile()) continue;
        const full = `${dir}/${name}`;
        let size = 0;
        let mtimeMs = 0;
        try {
            const st = fs.statSync(full);
            size = st.size;
            mtimeMs = st.mtimeMs;
        } catch {
            continue;
        }
        const cls = classifyPluginDataFile(name, size);
        if (!cls.exportable) {
            skipped.push({name, size, reason: cls.reason || "已跳过"});
            skippedBytes += size;
            continue;
        }
        if (includedBytes + size > MAX_BACKUP_TOTAL_BYTES) {
            skipped.push({name, size, reason: "超过备份总大小上限"});
            skippedBytes += size;
            continue;
        }
        try {
            const payload = readFilePayload(fs, full);
            files[name] = {size, mtimeMs, encoding: payload.encoding, content: payload.content};
            included++;
            includedBytes += payload.bytes;
        } catch (e) {
            skipped.push({name, size, reason: `读取失败：${(e as Error)?.message || e}`});
            skippedBytes += size;
        }
    }
    const backup: PluginDataBackup = {
        format: DATA_BACKUP_FORMAT,
        version: DATA_BACKUP_VERSION,
        exportedAt: new Date().toISOString(),
        pluginVersion: pluginVersionOf(plugin, fs),
        files,
        skipped,
        stats: {included, includedBytes, skipped: skipped.length, skippedBytes},
    };
    return {backup, text: JSON.stringify(backup, null, 2)};
}

export function writeDiagnosticWorkspaceFile(plugin: Plugin, fileName: string, content: string): string {
    const fs = getFs();
    const path = getPath();
    const dir = diagnosticsDir(plugin);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
    const safeName = sanitizeDataFileName(fileName);
    const dot = safeName.lastIndexOf(".");
    const base = dot > 0 ? safeName.slice(0, dot) : safeName;
    const ext = dot > 0 ? safeName.slice(dot) : "";
    let target = path.join(dir, safeName);
    let n = 2;
    while (fs.existsSync(target)) {
        target = path.join(dir, `${base}-${n}${ext}`);
        n++;
    }
    fs.writeFileSync(target, content, "utf8");
    return target.replace(/\\/g, "/");
}

export function exportPluginDataBackup(plugin: Plugin): {path: string; backup: PluginDataBackup} {
    const {backup, text} = createPluginDataBackup(plugin);
    const target = writeDiagnosticWorkspaceFile(plugin, `模块数据-${dataStamp()}.json`, text);
    return {path: target, backup};
}

export function validatePluginDataBackup(raw: unknown): PluginDataBackup {
    let parsed: any = raw;
    if (typeof raw === "string") {
        const text = raw.replace(/^\uFEFF/, "").trim();
        if (!text) throw new Error("备份内容为空");
        try {
            parsed = JSON.parse(text);
        } catch (e) {
            throw new Error(`备份不是合法 JSON：${(e as Error)?.message || e}`);
        }
    }
    if (!parsed || typeof parsed !== "object") throw new Error("备份格式不正确");
    if (parsed.format !== DATA_BACKUP_FORMAT) throw new Error("不是本插件导出的数据备份（format 不匹配）");
    if (Number(parsed.version) !== DATA_BACKUP_VERSION) throw new Error(`不支持的备份版本：${parsed.version}`);
    if (!parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) throw new Error("备份缺少 files 数据");
    const files: Record<string, PluginDataBackupFile> = {};
    let total = 0;
    for (const [rawName, rawEntry] of Object.entries(parsed.files as Record<string, any>)) {
        const name = sanitizeDataFileName(rawName);
        if (!rawEntry || typeof rawEntry !== "object") throw new Error(`备份文件条目无效：${name}`);
        if (typeof rawEntry.content !== "string") throw new Error(`备份文件缺少内容：${name}`);
        const encoding = rawEntry.encoding === "base64" ? "base64" : "utf8";
        const bytes = encoding === "base64" ? Buffer.from(rawEntry.content, "base64").length : Buffer.byteLength(rawEntry.content, "utf8");
        if (bytes > 20 * 1024 * 1024) throw new Error(`备份文件过大：${name}`);
        total += bytes;
        if (total > 120 * 1024 * 1024) throw new Error("备份总大小超过 120MB 上限");
        files[name] = {
            size: Number(rawEntry.size) || bytes,
            mtimeMs: Number(rawEntry.mtimeMs) || Date.now(),
            encoding,
            content: rawEntry.content,
        };
    }
    if (!Object.keys(files).length) throw new Error("备份中没有可恢复的数据文件");
    const skipped = Array.isArray(parsed.skipped)
        ? parsed.skipped.filter((x: any) => x && typeof x === "object").map((x: any) => ({name: String(x.name || ""), size: Number(x.size) || 0, reason: String(x.reason || "")}))
        : [];
    return {
        format: DATA_BACKUP_FORMAT,
        version: DATA_BACKUP_VERSION,
        exportedAt: String(parsed.exportedAt || ""),
        pluginVersion: String(parsed.pluginVersion || ""),
        files,
        skipped,
        stats: {
            included: Object.keys(files).length,
            includedBytes: total,
            skipped: skipped.length,
            skippedBytes: skipped.reduce((n: number, x: {size: number}) => n + x.size, 0),
        },
    };
}

function ensureDataDir(fs: NodeFs, dir: string): void {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
}

function archiveExistingFile(fs: NodeFs, pathApi: {join: (...parts: string[]) => string}, dir: string, name: string, suffix: string): string | null {
    const src = pathApi.join(dir, name);
    if (!fs.existsSync(src)) return null;
    const dst = pathApi.join(dir, `${name}.${suffix}`);
    if (fs.renameSync) {
        try {
            fs.renameSync(src, dst);
            return dst.replace(/\\/g, "/");
        } catch {
            // 跨设备或权限受限时退回复制
        }
    }
    if (fs.copyFileSync) {
        fs.copyFileSync(src, dst);
        if (fs.unlinkSync) fs.unlinkSync(src);
        return dst.replace(/\\/g, "/");
    }
    return null;
}

export function importPluginDataBackup(plugin: Plugin, raw: unknown): {restored: string[]; preImportBackups: string[]; backup: PluginDataBackup} {
    const backup = validatePluginDataBackup(raw);
    const fs = getFs();
    const pathApi = getPath();
    const dir = pluginDataDir(plugin);
    ensureDataDir(fs, dir);
    const stamp = dataStamp();
    const restored: string[] = [];
    const preImportBackups: string[] = [];
    for (const [name, entry] of Object.entries(backup.files)) {
        const safeName = sanitizeDataFileName(name);
        const target = pathApi.join(dir, safeName);
        if (fs.existsSync(target)) {
            let archive = pathApi.join(dir, `${safeName}.bak-preimport-${stamp}`);
            let i = 2;
            while (fs.existsSync(archive)) archive = pathApi.join(dir, `${safeName}.bak-preimport-${stamp}-${i++}`);
            if (fs.copyFileSync) {
                fs.copyFileSync(target, archive);
                preImportBackups.push(archive.replace(/\\/g, "/"));
            }
        }
        const buffer = entry.encoding === "base64" ? Buffer.from(entry.content, "base64") : Buffer.from(entry.content, "utf8");
        fs.writeFileSync(target, buffer);
        restored.push(safeName);
    }
    return {restored, preImportBackups, backup};
}

export function exportPluginDataFile(plugin: Plugin, fileName: string): {path: string; size: number} {
    const name = sanitizeDataFileName(fileName);
    const fs = getFs();
    const pathApi = getPath();
    const dir = pluginDataDir(plugin);
    const src = pathApi.join(dir, name);
    if (!fs.existsSync(src)) throw new Error(`数据文件不存在：${name}`);
    const payload = readFilePayload(fs, src);
    const pkg = {
        format: DATA_FILE_FORMAT,
        version: DATA_BACKUP_VERSION,
        exportedAt: new Date().toISOString(),
        name,
        encoding: payload.encoding,
        content: payload.content,
    };
    const safe = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
    const target = writeDiagnosticWorkspaceFile(plugin, `数据-${safe}-${dataStamp()}.json`, JSON.stringify(pkg, null, 2));
    return {path: target, size: payload.bytes};
}

export function validatePluginDataFileBackup(raw: unknown, expectedName?: string): {name: string; encoding: "utf8" | "base64"; content: string} {
    let parsed: any = raw;
    if (typeof raw === "string") {
        try {
            parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
        } catch (e) {
            throw new Error(`单文件备份不是合法 JSON：${(e as Error)?.message || e}`);
        }
    }
    if (!parsed || typeof parsed !== "object") throw new Error("单文件备份格式不正确");
    if (parsed.format !== DATA_FILE_FORMAT) throw new Error("不是本插件导出的单文件数据备份");
    const name = sanitizeDataFileName(parsed.name);
    if (expectedName && name !== expectedName) throw new Error(`备份文件名不匹配：期望 ${expectedName}，实际 ${name}`);
    if (typeof parsed.content !== "string") throw new Error("单文件备份缺少内容");
    const encoding = parsed.encoding === "base64" ? "base64" : "utf8";
    const bytes = encoding === "base64" ? Buffer.from(parsed.content, "base64").length : Buffer.byteLength(parsed.content, "utf8");
    if (bytes > 20 * 1024 * 1024) throw new Error("单文件备份超过 20MB 上限");
    return {name, encoding, content: parsed.content};
}

export function importPluginDataFile(plugin: Plugin, fileName: string, raw: unknown): {restored: string; preImportBackup: string | null} {
    const expected = sanitizeDataFileName(fileName);
    const parsed = validatePluginDataFileBackup(raw, expected);
    const fs = getFs();
    const pathApi = getPath();
    const dir = pluginDataDir(plugin);
    ensureDataDir(fs, dir);
    const target = pathApi.join(dir, expected);
    let preImportBackup: string | null = null;
    if (fs.existsSync(target) && fs.copyFileSync) {
        const archive = pathApi.join(dir, `${expected}.bak-preimport-${dataStamp()}`);
        fs.copyFileSync(target, archive);
        preImportBackup = archive.replace(/\\/g, "/");
    }
    const buffer = parsed.encoding === "base64" ? Buffer.from(parsed.content, "base64") : Buffer.from(parsed.content, "utf8");
    fs.writeFileSync(target, buffer);
    return {restored: expected, preImportBackup};
}

export function resetPluginDataFile(plugin: Plugin, fileName: string): {archivedPath: string | null} {
    const name = sanitizeDataFileName(fileName);
    const fs = getFs();
    const pathApi = getPath();
    const dir = pluginDataDir(plugin);
    const src = pathApi.join(dir, name);
    if (!fs.existsSync(src)) throw new Error(`数据文件不存在：${name}`);
    const archiveDir = pathApi.join(diagnosticsDir(plugin), "reset-backups");
    if (!fs.existsSync(archiveDir)) fs.mkdirSync(archiveDir, {recursive: true});
    let dst = pathApi.join(archiveDir, `${name}.${dataStamp()}.bak`);
    let i = 2;
    while (fs.existsSync(dst)) dst = pathApi.join(archiveDir, `${name}.${dataStamp()}-${i++}.bak`);
    if (fs.renameSync) {
        try {
            fs.renameSync(src, dst);
            return {archivedPath: dst.replace(/\\/g, "/")};
        } catch {
            // fallback below
        }
    }
    if (fs.copyFileSync && fs.unlinkSync) {
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
        return {archivedPath: dst.replace(/\\/g, "/")};
    }
    throw new Error("当前环境不支持归档重置数据文件");
}