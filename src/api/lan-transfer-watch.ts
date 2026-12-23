// 侧栏「局域网收发」面板的文件监控与发送记录。
//
// 用户添加文件或文件夹后，面板会周期性扫描这些路径：
// - 用 mtimeMs + size 作为文件版本(revision)，与上次扫描结果比较可感知文件是否被修改；
// - 以文件绝对路径为键记录「是否发送过 / 发给了谁 / 发送时的版本」；
// - 发送后文件再次被修改，则状态变为「已修改·待重发」。
// 数据保存在插件数据文件 lan-transfer-watch.json 中（按工作空间隔离）。
import type {Plugin} from "siyuan";
import {getNativeRequire} from "../utils/native-require";

export const LAN_TRANSFER_STATE_FILE = "lan-transfer-watch.json";
const MAX_SCAN_FILES = 5000;

export interface LanTransferSource {
    id: string;
    path: string;
    addedAt: number;
}

export interface LanTransferSeen {
    revision: string;
    size: number;
    mtimeMs: number;
    seenAt: number;
}

export interface LanTransferSentRecord {
    revision: string;
    size: number;
    mtimeMs: number;
    sentAt: number;
    deviceName: string;
    deviceUrl: string;
    transferId: string;
}

export interface LanTransferConnection {
    /** peer: 发现的附近设备（按 deviceId 匹配）；manual: 手动粘贴连接码 */
    kind: "peer" | "manual";
    peerId?: string;
    name: string;
    baseUrl: string;
    token: string;
    updatedAt: number;
}

export interface LanTransferTrackState {
    sources: LanTransferSource[];
    /** fileKey -> 发送记录（保留最近一次成功发送） */
    sent: Record<string, LanTransferSentRecord>;
    /** fileKey -> 上次扫描看到的版本 */
    seen: Record<string, LanTransferSeen>;
    /** fileKey -> 上次检测到修改的时间（发送成功后清除） */
    changed: Record<string, number>;
    /** 上一次选择/连接的发送目标，面板重开或插件重启后恢复 */
    connection: LanTransferConnection | null;
}

export type LanTransferFileStatus = "unsent" | "sent" | "modified";

export interface LanTransferFileView {
    /** 文件唯一标识：绝对路径（目录 + 文件名）；只要路径和文件名相同即视为同一个文件 */
    path: string;
    sourceId: string;
    sourcePath: string;
    /** 文件名（不含目录） */
    fileName: string;
    /** 所在目录 */
    dirPath: string;
    /** 文件类型标签，如 TXT 文件 */
    kind: string;
    rel: string;
    size: number;
    mtimeMs: number;
    revision: string;
    status: LanTransferFileStatus;
    /** 是否曾经发送成功过（用于区分「修改后待重发」和「未发送」） */
    sentBefore: boolean;
    sentAt: number;
    sentDeviceName: string;
    sentDeviceUrl: string;
    changedAt: number;
}

export interface LanTransferScanResult {
    files: LanTransferFileView[];
    errors: Array<{sourceId: string; path: string; error: string}>;
    /** 本轮新检测到修改的文件数 */
    changedCount: number;
    /** 是否有需要落盘的状态变化 */
    dirty: boolean;
}

export interface LanTransferSentMeta {
    deviceName: string;
    deviceUrl: string;
    transferId: string;
    sentAt?: number;
}

export function emptyLanTransferState(): LanTransferTrackState {
    return {sources: [], sent: {}, seen: {}, changed: {}, connection: null};
}

export function normalizeLanTransferConnection(raw: any): LanTransferConnection | null {
    if (!raw || typeof raw !== "object") return null;
    const baseUrl = String(raw.baseUrl || "").trim().replace(/\/+$/, "");
    const token = String(raw.token || "").trim();
    if (!baseUrl || !token) return null;
    const peerId = String(raw.peerId || "").trim();
    const kind: LanTransferConnection["kind"] = raw.kind === "peer" && peerId ? "peer" : "manual";
    const fallbackName = kind === "manual"
        ? `手动 ${baseUrl.replace(/^https?:\/\//, "")}`
        : "局域网设备";
    return {
        kind,
        peerId: kind === "peer" ? peerId : undefined,
        name: String(raw.name || "").trim() || fallbackName,
        baseUrl,
        token,
        updatedAt: Number(raw.updatedAt) || Date.now(),
    };
}

function asRecord<T>(value: any): Record<string, T> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value as Record<string, T>;
}

export async function loadLanTransferState(plugin: Plugin): Promise<LanTransferTrackState> {
    const state = emptyLanTransferState();
    try {
        const raw = await plugin.loadData(LAN_TRANSFER_STATE_FILE);
        if (!raw || typeof raw !== "object") return state;
        if (Array.isArray(raw.sources)) {
            for (const item of raw.sources) {
                if (!item || typeof item.path !== "string" || !item.path.trim()) continue;
                const id = String(item.id || "").trim() || `src${state.sources.length + 1}`;
                if (state.sources.some(s => s.path === item.path || s.id === id)) continue;
                state.sources.push({id, path: String(item.path), addedAt: Number(item.addedAt) || Date.now()});
            }
        }
        state.sent = asRecord<LanTransferSentRecord>(raw.sent);
        state.seen = asRecord<LanTransferSeen>(raw.seen);
        state.changed = asRecord<number>(raw.changed);
        state.connection = normalizeLanTransferConnection((raw as any).connection);
    } catch {
        // 数据文件不存在或损坏时从空状态开始
    }
    return state;
}

export async function saveLanTransferState(plugin: Plugin, state: LanTransferTrackState): Promise<void> {
    try {
        await plugin.saveData(LAN_TRANSFER_STATE_FILE, {
            sources: state.sources,
            sent: state.sent,
            seen: state.seen,
            changed: state.changed,
            connection: state.connection || null,
        });
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 保存局域网收发记录失败:", e);
    }
}

export function readNodeFsPath(): {fs: any; path: any} {
    const req = getNativeRequire();
    if (!req) throw new Error("局域网收发面板的文件扫描需要思源桌面端");
    return {fs: req("fs"), path: req("path")};
}

export function normalizeSourcePath(raw: string): string {
    let s = String(raw || "").trim();
    if (!s) return "";
    if ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'"))) {
        s = s.slice(1, -1).trim();
    }
    const {path: pathMod} = readNodeFsPath();
    return pathMod.resolve(s);
}

function sourceBasename(p: string): string {
    try {
        const {path: pathMod} = readNodeFsPath();
        return pathMod.basename(p) || p;
    } catch {
        return p;
    }
}

function isUnderSource(filePath: string, sourcePath: string): boolean {
    if (filePath === sourcePath) return true;
    let sep = "\\";
    try {
        const {path: pathMod} = readNodeFsPath();
        sep = pathMod.sep || sep;
    } catch { /* 忽略 */ }
    return filePath.startsWith(sourcePath.endsWith(sep) ? sourcePath : sourcePath + sep);
}

export async function addLanTransferSource(plugin: Plugin, state: LanTransferTrackState, rawPath: string): Promise<LanTransferSource> {
    const path = normalizeSourcePath(rawPath);
    if (!path) throw new Error("请填写文件或文件夹路径");
    const {fs} = readNodeFsPath();
    let st: any;
    try {
        st = fs.statSync(path);
    } catch {
        throw new Error(`路径不存在：${path}`);
    }
    if (!st.isFile() && !st.isDirectory()) throw new Error(`不是文件或文件夹：${path}`);
    const existing = state.sources.find(s => s.path === path);
    if (existing) return existing;
    // 单文件若已包含在某个文件夹来源中，按「路径+文件名」视为同一个文件，不重复添加来源
    if (st.isFile()) {
        for (const s of state.sources) {
            if (!isUnderSource(path, s.path)) continue;
            try {
                if (fs.statSync(s.path).isDirectory()) return s;
            } catch { /* 忽略损坏来源 */ }
        }
    }
    const src: LanTransferSource = {
        id: "src" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        path,
        addedAt: Date.now(),
    };
    state.sources.push(src);
    await saveLanTransferState(plugin, state);
    return src;
}

export async function removeLanTransferSource(plugin: Plugin, state: LanTransferTrackState, id: string): Promise<boolean> {
    const idx = state.sources.findIndex(s => s.id === id);
    if (idx < 0) return false;
    const src = state.sources[idx];
    state.sources.splice(idx, 1);
    // 文件身份是「路径+文件名」：同一文件若仍被其它来源（如上层文件夹）覆盖，保留它的发送记录与版本。
    const stillCovered = (key: string): boolean => state.sources.some(s => isUnderSource(key, s.path));
    for (const key of Object.keys(state.sent)) {
        if (isUnderSource(key, src.path) && !stillCovered(key)) delete state.sent[key];
    }
    for (const key of Object.keys(state.seen)) {
        if (isUnderSource(key, src.path) && !stillCovered(key)) delete state.seen[key];
    }
    for (const key of Object.keys(state.changed)) {
        if (isUnderSource(key, src.path) && !stillCovered(key)) delete state.changed[key];
    }
    await saveLanTransferState(plugin, state);
    return true;
}

function walkSourceDir(
    fs: any,
    pathMod: any,
    dir: string,
    root: string,
    out: Array<{path: string; rel: string; size: number; mtimeMs: number}>,
    depth: number,
): void {
    if (depth > 32) return;
    const entries = fs.readdirSync(dir, {withFileTypes: true});
    for (const e of entries) {
        const name = String(e?.name || "");
        if (!name || name.includes(".syfe-temp-") || name.includes(".lansync-part-") || name.includes(".lansync-upload-")) continue;
        const abs = pathMod.join(dir, name);
        if (e.isDirectory()) {
            walkSourceDir(fs, pathMod, abs, root, out, depth + 1);
        } else if (e.isFile()) {
            const st = fs.statSync(abs);
            out.push({
                path: pathMod.resolve(abs),
                rel: pathMod.relative(root, abs).replace(/\\/g, "/") || name,
                size: Number(st.size) || 0,
                mtimeMs: Number(st.mtimeMs) || 0,
            });
            if (out.length > MAX_SCAN_FILES) throw new Error(`文件数超过上限 ${MAX_SCAN_FILES}`);
        }
    }
}

function scanOneSource(
    fs: any,
    pathMod: any,
    source: LanTransferSource,
): Array<{path: string; rel: string; size: number; mtimeMs: number}> {
    const out: Array<{path: string; rel: string; size: number; mtimeMs: number}> = [];
    const st = fs.statSync(source.path);
    if (st.isDirectory()) {
        walkSourceDir(fs, pathMod, source.path, source.path, out, 0);
    } else if (st.isFile()) {
        out.push({
            path: pathMod.resolve(source.path),
            rel: pathMod.basename(source.path),
            size: Number(st.size) || 0,
            mtimeMs: Number(st.mtimeMs) || 0,
        });
    }
    return out;
}

function revisionOf(size: number, mtimeMs: number): string {
    return `${size}:${Number(mtimeMs).toFixed(3)}`;
}

/**
 * 扫描全部已添加的文件/文件夹，更新「是否修改」与发送状态。
 * 同步扫描（面板在桌面端使用），单次最多 5000 个文件。
 */
export function scanLanTransferFiles(state: LanTransferTrackState): LanTransferScanResult {
    const now = Date.now();
    const files: LanTransferFileView[] = [];
    const errors: Array<{sourceId: string; path: string; error: string}> = [];
    let dirty = false;
    let changedCount = 0;
    const {fs, path: pathMod} = readNodeFsPath();
    const order = new Map<string, number>();
    state.sources.forEach((s, i) => order.set(s.id, i));
    // 同一文件可能同时被「文件夹来源」和「单文件来源」覆盖；按绝对路径（目录+文件名）去重，
    // 路径和文件名相同即视为同一个文件，只显示/发送一次、共用同一份发送记录。
    const emitted = new Set<string>();

    for (const source of state.sources) {
        let found: Array<{path: string; rel: string; size: number; mtimeMs: number}>;
        try {
            found = scanOneSource(fs, pathMod, source);
        } catch (e) {
            errors.push({sourceId: source.id, path: source.path, error: (e as Error)?.message || String(e)});
            continue;
        }
        for (const f of found) {
            if (emitted.has(f.path)) continue;
            emitted.add(f.path);
            const revision = revisionOf(f.size, f.mtimeMs);
            const prev = state.seen[f.path];
            if (!prev) {
                state.seen[f.path] = {revision, size: f.size, mtimeMs: f.mtimeMs, seenAt: now};
                dirty = true;
            } else if (prev.revision !== revision) {
                state.seen[f.path] = {revision, size: f.size, mtimeMs: f.mtimeMs, seenAt: now};
                state.changed[f.path] = now;
                changedCount++;
                dirty = true;
            }
            const sent = state.sent[f.path];
            if (sent && sent.revision === revision && state.changed[f.path]) {
                delete state.changed[f.path];
                dirty = true;
            }
            let status: LanTransferFileStatus = "unsent";
            if (sent) status = sent.revision === revision ? "sent" : "modified";
            else if (state.changed[f.path]) status = "modified";
            const fileName = pathMod.basename(f.path) || f.rel;
            const ext = pathMod.extname(fileName).replace(/^\./, "").toUpperCase();
            files.push({
                path: f.path,
                sourceId: source.id,
                sourcePath: source.path,
                fileName,
                dirPath: pathMod.dirname(f.path),
                kind: ext ? `${ext} 文件` : "文件",
                rel: f.rel,
                size: f.size,
                mtimeMs: f.mtimeMs,
                revision,
                status,
                sentBefore: !!sent,
                sentAt: Number(sent?.sentAt) || 0,
                sentDeviceName: String(sent?.deviceName || ""),
                sentDeviceUrl: String(sent?.deviceUrl || ""),
                changedAt: Number(state.changed[f.path]) || 0,
            });
        }
    }
    files.sort((a, b) => {
        const d = (order.get(a.sourceId) ?? 0) - (order.get(b.sourceId) ?? 0);
        return d !== 0 ? d : a.rel.localeCompare(b.rel, "zh-CN");
    });
    return {files, errors, changedCount, dirty};
}

/** 记录若干本地文件已成功发送（按当前扫描到的版本落发送记录并清掉修改标记）。 */
export function recordLanTransferSent(state: LanTransferTrackState, rawPaths: string[], meta: LanTransferSentMeta): number {
    let count = 0;
    let pathMod: any = null;
    try {
        pathMod = readNodeFsPath().path;
    } catch { /* 忽略 */ }
    const sentAt = Number(meta.sentAt) || Date.now();
    for (const raw of rawPaths || []) {
        if (!String(raw || "").trim()) continue;
        let key = String(raw);
        try {
            if (pathMod) key = pathMod.resolve(key);
        } catch { /* 忽略 */ }
        const seen = state.seen[key];
        if (!seen) continue;
        state.sent[key] = {
            revision: seen.revision,
            size: seen.size,
            mtimeMs: seen.mtimeMs,
            sentAt,
            deviceName: String(meta.deviceName || ""),
            deviceUrl: String(meta.deviceUrl || ""),
            transferId: String(meta.transferId || ""),
        };
        delete state.changed[key];
        count++;
    }
    return count;
}

export function formatLanTransferSize(n: number): string {
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function sourceDisplayName(p: string): string {
    return sourceBasename(p);
}