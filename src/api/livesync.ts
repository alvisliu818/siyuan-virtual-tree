// Self-hosted LiveSync 远程同步引擎（参考 my obsidian 的 modules/livesync 核心能力）。
//
// 与局域网 lan-sync 互补：这里直接对接自建 CouchDB（CouchDB / Cloudant 兼容 REST），
// 把工作空间内的文件编码为文档，通过 _all_docs / PUT / 删除墓碑完成多设备双向同步。
// 功能包含：
//   - CouchDB 连接测试与自动建库；Basic / Bearer 认证；
//   - 双向 / 仅推送 / 仅拉取；按 includePaths / excludeRules / 扩展名 / 大小过滤；
//   - 端到端加密（AES-256-GCM，复用 lan-sync-crypto 的加密载荷格式，口令不落盘）；
//   - 冲突策略：keep-both（默认，留冲突副本）/ prefer-local / prefer-remote / manual（弹窗交互解决）；
//   - 文档历史：覆盖/删除前把旧版本保存在 livesync-history.json，可在弹窗中按条目恢复；
//   - Setup URI：导出/导入同步配置（可再用一次性口令加密）；
//   - 自动轮询 + 可选 fs.watch 实时触发；同步日志与诊断信息。
import {getNativeRequire} from "../utils/native-require";
import {getWorkspacePath} from "../utils/system-path";
import {loadLocalStateJson, saveLocalStateJson, removeLocalState} from "../utils/local-state";
import {encryptLanPayload, decryptLanPayload} from "./lan-sync-crypto";
import {decodeBase64} from "../utils/base64";

export type LivesyncDirection = "both" | "push" | "pull";
export type LivesyncConflictPolicy = "keep-both" | "prefer-local" | "prefer-remote" | "manual";
export type LivesyncAuthMode = "basic" | "bearer";
export type LivesyncChangesFeedMode = "poll" | "longpoll";

export interface LivesyncSettings {
    enabled: boolean;
    suspended?: boolean;
    remoteUrl: string;
    database: string;
    authMode: LivesyncAuthMode;
    username: string;
    password: string;
    token: string;
    /** 每行一条 "Name: value"；附加到全部 CouchDB 请求（反向代理 / Cloudflare Access 等自定义鉴权头） */
    customHeaders: string;
    e2ee: boolean;
    passphrase: string;
    direction: LivesyncDirection;
    conflictPolicy: LivesyncConflictPolicy;
    syncIntervalSec: number;
    liveWatch: boolean;
    /** 远端变更触发方式：poll=定时/本地监听轮询；longpoll=CouchDB _changes?feed=longpoll 长轮询 */
    changesFeedMode: LivesyncChangesFeedMode;
    syncHiddenFiles: boolean;
    includePaths: string;
    excludeRules: string;
    maxFileSizeMb: number;
    historyKeep: number;
    deviceName: string;
}

export interface LivesyncStateEntry {
    hash: string;
    size: number;
    mtimeMs: number;
    rev: string;
}

export interface LivesyncState {
    version: 1;
    identity: string;
    lastSyncAt: number;
    /** 最近一次成功同步时远端数据库 update_seq，用于 _changes?feed=longpoll 续接 */
    remoteSeq?: string | number;
    docs: Record<string, LivesyncStateEntry>;
}

export interface LivesyncHistoryMeta {
    id: string;
    path: string;
    savedAt: number;
    reason: string;
    hash: string;
    size: number;
}

interface LivesyncHistoryEntry extends LivesyncHistoryMeta {
    base64: string;
}

interface HistoryStore {
    version: 1;
    entries: LivesyncHistoryEntry[];
}

export interface LivesyncConflict {
    id: string;
    path: string;
    createdAt: number;
    localHash: string;
    remoteHash: string;
    remoteRev: string;
    localExists: boolean;
    remoteExists: boolean;
    reason: string;
}

interface ConflictStore {
    version: 1;
    conflicts: LivesyncConflict[];
}

export interface LivesyncLogEntry {
    at: number;
    level: "info" | "warn" | "error";
    message: string;
}

interface LogStore {
    version: 1;
    entries: LivesyncLogEntry[];
}

export interface LivesyncReportItem {
    path: string;
    action: "pushed" | "pulled" | "deleted-remote" | "deleted-local" | "conflict" | "conflict-resolved" | "skipped" | "unchanged";
    detail?: string;
}

export interface LivesyncReport {
    ok: boolean;
    error?: string;
    trigger?: string;
    identity: string;
    startedAt: number;
    finishedAt: number;
    scannedLocal: number;
    scannedRemote: number;
    pushed: number;
    pulled: number;
    deletedRemote: number;
    deletedLocal: number;
    conflicts: number;
    skipped: number;
    pendingConflicts: number;
    items: LivesyncReportItem[];
}

export interface LivesyncConnectionResult {
    ok: boolean;
    url?: string;
    database?: string;
    docCount?: number;
    updateSeq?: string | number;
    created?: boolean;
    error?: string;
}

interface RemoteFileDoc {
    path: string;
    hash: string;
    mtimeMs: number;
    size: number;
    contentBase64: string;
    encoding: string;
    rev: string;
    id: string;
}

interface LocalMeta {
    path: string;
    hash: string;
    mtimeMs: number;
    size: number;
}

const CONFIG_FILE = "livesync-config.json";
const STATE_FILE = "livesync-state.json";
const HISTORY_FILE = "livesync-history.json";
const CONFLICTS_FILE = "livesync-conflicts.json";
const LOG_FILE = "livesync-log.json";
const DOC_PREFIX = "syfe.live.";
const DOC_TYPE = "syfe-livesync";
const MAX_HISTORY_TOTAL = 400;
const MAX_LOG_ENTRIES = 120;

export const LIVESYNC_DEFAULT_SETTINGS: LivesyncSettings = {
    enabled: false,
    suspended: false,
    remoteUrl: "",
    database: "siyuan-virtual-tree",
    authMode: "basic",
    username: "",
    password: "",
    token: "",
    customHeaders: "",
    e2ee: false,
    passphrase: "",
    direction: "both",
    conflictPolicy: "keep-both",
    syncIntervalSec: 60,
    liveWatch: true,
    changesFeedMode: "poll",
    syncHiddenFiles: false,
    includePaths: "",
    excludeRules: "",
    maxFileSizeMb: 20,
    historyKeep: 20,
    deviceName: "",
};

const BUILTIN_EXCLUDED_DIRS = [
    "data/storage/",
    "data/temp/",
    "data/trash/",
    "data/history/",
    "data/widgets/",
    "data/emojis/",
    "data/external/",
    "data/plugins/",
    "data/.siyuan/",
    ".git/",
    ".svn/",
    ".hg/",
    "node_modules/",
    ".venv/",
    "venv/",
    ".tox/",
    ".nox/",
    "__pycache__/",
    ".pytest_cache/",
    ".mypy_cache/",
    ".ruff_cache/",
    ".ipynb_checkpoints/",
    ".siyuan/",
    "conf/conf.json.bak",
];
const HIDDEN_SYNC_PATHS = ["conf/conf.json", "conf/appearance"];
const LIVESYNC_FORBIDDEN_CUSTOM_HEADERS = new Set([
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "upgrade",
]);

/**
 * 解析每行一条的 "Name: value" 自定义请求头；忽略空行/#注释/非法名称/值/传输层保留头。
 * 同名（不区分大小写）后者覆盖前者。
 */
export function parseLivesyncCustomHeaders(raw: string): Record<string, string> {
    const picked = new Map<string, {name: string; value: string}>();
    const lines = String(raw ?? "").replace(/\r\n?/g, "\n").split("\n");
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const idx = trimmed.indexOf(":");
        if (idx <= 0) continue;
        const name = trimmed.slice(0, idx).trim();
        const value = trimmed.slice(idx + 1).trim();
        if (!value) continue;
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) continue;
        const lower = name.toLowerCase();
        if (LIVESYNC_FORBIDDEN_CUSTOM_HEADERS.has(lower)) continue;
        picked.delete(lower);
        picked.set(lower, {name, value});
    }
    const out: Record<string, string> = {};
    for (const {name, value} of picked.values()) out[name] = value;
    return out;
}

export function normalizeLivesyncCustomHeaders(raw: any): string {
    if (Array.isArray(raw)) {
        // 兼容参考仓库/旧配置的字符串数组形式
        return normalizeLivesyncCustomHeaders(raw.map(v => String(v ?? "")).join("\n"));
    }
    const parsed = parseLivesyncCustomHeaders(String(raw ?? ""));
    return Object.entries(parsed).map(([name, value]) => `${name}: ${value}`).join("\n");
}

function cloneSettings(settings: LivesyncSettings): LivesyncSettings {
    return {...settings};
}

export function normalizeLivesyncSettings(raw: any): LivesyncSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const customRaw = typeof src.customHeaders === "string"
        ? src.customHeaders
        : src.couchDB_CustomHeaders !== undefined
            ? src.couchDB_CustomHeaders
            : "";
    const base = {...LIVESYNC_DEFAULT_SETTINGS};
    const str = (key: keyof LivesyncSettings, fallback = ""): string => {
        const v = (src as any)[key];
        return typeof v === "string" ? v : typeof v === "number" ? String(v) : fallback;
    };
    const bool = (key: keyof LivesyncSettings, fallback: boolean): boolean => {
        const v = (src as any)[key];
        return typeof v === "boolean" ? v : fallback;
    };
    const num = (key: keyof LivesyncSettings, fallback: number, min: number, max: number): number => {
        const n = Number((src as any)[key]);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, Math.round(n)));
    };
    const direction = str("direction", base.direction);
    const policy = str("conflictPolicy", base.conflictPolicy);
    const authMode = str("authMode", base.authMode);
    const changesFeedMode = str("changesFeedMode", base.changesFeedMode);
    return {
        enabled: bool("enabled", base.enabled),
        suspended: bool("suspended", false),
        remoteUrl: str("remoteUrl", "").trim().replace(/\/+$/, ""),
        database: str("database", base.database).trim() || base.database,
        authMode: authMode === "bearer" ? "bearer" : "basic",
        username: str("username", ""),
        password: String((src as any).password ?? ""),
        token: str("token", ""),
        customHeaders: normalizeLivesyncCustomHeaders(customRaw),
        e2ee: bool("e2ee", false),
        passphrase: String((src as any).passphrase ?? ""),
        direction: direction === "push" || direction === "pull" ? direction : "both",
        conflictPolicy: policy === "prefer-local" || policy === "prefer-remote" || policy === "manual" ? policy : "keep-both",
        syncIntervalSec: num("syncIntervalSec", base.syncIntervalSec, 0, 86400),
        liveWatch: bool("liveWatch", base.liveWatch),
        changesFeedMode: changesFeedMode === "longpoll" ? "longpoll" : "poll",
        syncHiddenFiles: bool("syncHiddenFiles", false),
        includePaths: str("includePaths", ""),
        excludeRules: str("excludeRules", ""),
        maxFileSizeMb: num("maxFileSizeMb", base.maxFileSizeMb, 1, 500),
        historyKeep: num("historyKeep", base.historyKeep, 0, 200),
        deviceName: str("deviceName", "").trim(),
    };
}

export async function loadLivesyncConfig(): Promise<LivesyncSettings> {
    try {
        const raw = await loadLocalStateJson<any>(CONFIG_FILE);
        return normalizeLivesyncSettings(raw);
    } catch {
        return cloneSettings(LIVESYNC_DEFAULT_SETTINGS);
    }
}

export async function saveLivesyncConfig(input: any): Promise<LivesyncSettings> {
    const settings = normalizeLivesyncSettings(input);
    await saveLocalStateJson(CONFIG_FILE, settings);
    currentSettings = settings;
    return settings;
}

export function getLivesyncConfig(): LivesyncSettings {
    return cloneSettings(currentSettings);
}

export function setLivesyncConfigInMemory(settings: LivesyncSettings): void {
    currentSettings = cloneSettings(settings);
}

function stateIdentity(settings: LivesyncSettings): string {
    return `${normalizeRemoteUrl(settings.remoteUrl)}|${settings.database}`;
}

export function isLivesyncConfigured(settings: LivesyncSettings): boolean {
    return !!(normalizeRemoteUrl(settings.remoteUrl) && String(settings.database || "").trim());
}

// ---------------------------------------------------------------------------
// 原生 fs / 字节工具
// ---------------------------------------------------------------------------

function getFs(): any {
    const req = getNativeRequire();
    if (!req) throw new Error("LiveSync 需要思源桌面端（Node 文件系统不可用）");
    return req("fs");
}

function getPathMod(): any {
    const req = getNativeRequire();
    return req ? req("path") : null;
}

function getWorkspaceRootOrThrow(): string {
    const ws = getWorkspacePath();
    if (!ws) throw new Error("无法获取思源工作空间目录");
    return ws.replace(/[\\/]+$/, "");
}

function toSystemPath(rel: string): string {
    const ws = getWorkspaceRootOrThrow();
    const p = getPathMod();
    if (p) return p.join(ws, ...rel.split("/").filter(Boolean));
    return `${ws}/${rel}`;
}

function normalizeRel(rel: string): string {
    return String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
}

function bytesToBase64Chunked(bytes: Uint8Array): string {
    let out = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        out += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as any);
    }
    return btoa(out);
}

function utf8ToBase64(text: string): string {
    return bytesToBase64Chunked(new TextEncoder().encode(String(text ?? "")));
}

function base64ToUtf8(b64: string): string {
    return new TextDecoder().decode(decodeBase64(b64));
}

function toBase64Url(b64: string): string {
    return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(s: string): string {
    let out = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
    while (out.length % 4) out += "=";
    return out;
}

function encodeUtf8Base64Url(text: string): string {
    return toBase64Url(utf8ToBase64(text));
}

function decodeUtf8Base64Url(s: string): string {
    return base64ToUtf8(fromBase64Url(s));
}

function sha256Hex(bytes: Uint8Array): string {
    const req = getNativeRequire();
    if (!req) throw new Error("LiveSync 需要桌面端 Node 环境计算文件哈希");
    const crypto = req("crypto");
    return crypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}

async function readLocalBytes(rel: string): Promise<Uint8Array> {
    const fs = getFs();
    const buf = await fs.promises.readFile(toSystemPath(rel));
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function writeLocalBytes(rel: string, bytes: Uint8Array): Promise<void> {
    const fs = getFs();
    const p = getPathMod();
    const full = toSystemPath(rel);
    const dir = p ? p.dirname(full) : full.replace(/[\\/][^\\/]+$/, "");
    await fs.promises.mkdir(dir, {recursive: true});
    await fs.promises.writeFile(full, Buffer.from(bytes));
}

async function statLocal(rel: string): Promise<{size: number; mtimeMs: number} | null> {
    try {
        const fs = getFs();
        const st = await fs.promises.stat(toSystemPath(rel));
        if (!st.isFile()) return null;
        return {size: Number(st.size || 0), mtimeMs: Number(st.mtimeMs || 0)};
    } catch {
        return null;
    }
}

async function removeLocal(rel: string): Promise<boolean> {
    try {
        const fs = getFs();
        await fs.promises.unlink(toSystemPath(rel));
        return true;
    } catch {
        return false;
    }
}

async function localExists(rel: string): Promise<boolean> {
    return !!(await statLocal(rel));
}

// ---------------------------------------------------------------------------
// 过滤 / 扫描
// ---------------------------------------------------------------------------

function globToRegExp(pattern: string): RegExp {
    const p = normalizeRel(pattern.trim());
    let out = "^";
    for (let i = 0; i < p.length; i++) {
        const ch = p[i];
        if (ch === "*") {
            if (p[i + 1] === "*") {
                out += ".*";
                i++;
            } else {
                out += "[^/]*";
            }
        } else if (ch === "?") {
            out += "[^/]";
        } else {
            out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
    }
    out += "$";
    try {
        return new RegExp(out, "i");
    } catch {
        return /$^/;
    }
}

function splitPatterns(text: string): string[] {
    return String(text || "")
        .split(/[\n,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
}

function matchesInclude(rel: string, settings: LivesyncSettings): boolean {
    const patterns = splitPatterns(settings.includePaths);
    if (!patterns.length) return true;
    const norm = normalizeRel(rel);
    for (const raw of patterns) {
        const pat = normalizeRel(raw);
        if (!/[*?]/.test(pat)) {
            if (norm === pat || norm.startsWith(pat.endsWith("/") ? pat : `${pat}/`)) return true;
        } else if (globToRegExp(pat).test(norm)) {
            return true;
        }
    }
    return false;
}

function matchesExclude(rel: string, settings: LivesyncSettings): boolean {
    const norm = normalizeRel(rel);
    const rules = splitPatterns(settings.excludeRules);
    for (const rule of rules) {
        try {
            if (new RegExp(rule, "i").test(norm)) return true;
        } catch {
            if (norm.toLowerCase().includes(rule.toLowerCase())) return true;
        }
    }
    return false;
}

function isHiddenSegment(rel: string): boolean {
    return normalizeRel(rel).split("/").some((seg) => seg.startsWith(".") && seg !== "." && seg !== "..");
}

function isPathExcluded(rel: string, settings: LivesyncSettings): boolean {
    const norm = normalizeRel(rel);
    const lower = norm.toLowerCase();
    if (lower.endsWith(".sy")) return true;
    if (lower.endsWith(".tmp") || lower.endsWith(".part") || lower.endsWith(".lock")) return true;
    for (const dir of BUILTIN_EXCLUDED_DIRS) {
        if (norm === dir.replace(/\/$/, "") || norm.startsWith(dir)) return true;
    }
    if (!settings.syncHiddenFiles) {
        const configuredHidden = HIDDEN_SYNC_PATHS.some((p) => norm === p || norm.startsWith(`${p}/`));
        if (configuredHidden) return true;
        if (isHiddenSegment(norm)) return true;
    }
    if (matchesExclude(norm, settings)) return true;
    return false;
}

function isPathManaged(rel: string, settings: LivesyncSettings): boolean {
    return matchesInclude(rel, settings) && !isPathExcluded(rel, settings);
}

function isExcludedDirectory(relDir: string, settings: LivesyncSettings): boolean {
    const norm = normalizeRel(relDir);
    const withSlash = `${norm}/`;
    if (!norm) return false;
    for (const dir of BUILTIN_EXCLUDED_DIRS) {
        if (withSlash.startsWith(dir)) return true;
    }
    if (!settings.syncHiddenFiles) {
        if (isHiddenSegment(withSlash)) return true;
        if (HIDDEN_SYNC_PATHS.some((p) => p.startsWith(withSlash) || withSlash === `${p}/`)) {
            // 仍要进入显式隐藏同步根时由调用方直接以文件/目录作为 root；普通 data 扫描跳过
            if (!HIDDEN_SYNC_PATHS.some((p) => withSlash.startsWith(`${p}/`))) return true;
        }
    }
    if (matchesExclude(norm, settings) || matchesExclude(withSlash, settings)) return true;
    return false;
}

function staticIncludeRoots(settings: LivesyncSettings): string[] | null {
    const patterns = splitPatterns(settings.includePaths);
    if (!patterns.length) return null;
    const roots: string[] = [];
    for (const raw of patterns) {
        const pat = normalizeRel(raw);
        if (!pat || pat.startsWith("*") || pat.startsWith("?")) return null;
        const wildcard = pat.search(/[*?]/);
        const prefix = wildcard >= 0 ? pat.slice(0, wildcard) : pat;
        if (!prefix) return null;
        const slash = prefix.lastIndexOf("/");
        const dir = slash >= 0 ? prefix.slice(0, slash) : prefix;
        if (!dir) return null;
        roots.push(dir);
    }
    return Array.from(new Set(roots));
}

async function walkLocalDir(
    relDir: string,
    settings: LivesyncSettings,
    visited: Set<string>,
    state: LivesyncState,
    out: Map<string, LocalMeta>,
    skipped: LivesyncReportItem[],
): Promise<void> {
    const fs = getFs();
    const fullDir = toSystemPath(relDir);
    let entries: any[];
    try {
        entries = await fs.promises.readdir(fullDir, {withFileTypes: true});
    } catch {
        return;
    }
    for (const entry of entries) {
        const name = String(entry.name || "");
        const rel = normalizeRel(`${relDir}/${name}`);
        let isDir = !!entry.isDirectory();
        let isFile = !!entry.isFile();
        if (!isDir && !isFile) {
            try {
                const st = await fs.promises.stat(toSystemPath(rel));
                isDir = st.isDirectory();
                isFile = st.isFile();
            } catch {
                continue;
            }
        }
        if (isDir) {
            if (isExcludedDirectory(rel, settings)) continue;
            if (visited.has(rel)) continue;
            visited.add(rel);
            await walkLocalDir(rel, settings, visited, state, out, skipped);
            continue;
        }
        if (!isFile) continue;
        if (visited.has(rel)) continue;
        visited.add(rel);
        await addLocalFile(rel, settings, state, out, skipped);
    }
}

async function addLocalFile(
    rel: string,
    settings: LivesyncSettings,
    state: LivesyncState,
    out: Map<string, LocalMeta>,
    skipped: LivesyncReportItem[],
): Promise<void> {
    const norm = normalizeRel(rel);
    if (!isPathManaged(norm, settings)) return;
    const st = await statLocal(norm);
    if (!st) return;
    const maxBytes = settings.maxFileSizeMb * 1024 * 1024;
    if (st.size > maxBytes) {
        skipped.push({path: norm, action: "skipped", detail: `超过单文件上限 ${settings.maxFileSizeMb} MB`});
        return;
    }
    const prev = state.docs[norm];
    if (prev && prev.size === st.size && Math.abs(prev.mtimeMs - st.mtimeMs) < 1) {
        out.set(norm, {path: norm, hash: prev.hash, mtimeMs: st.mtimeMs, size: st.size});
        return;
    }
    try {
        const bytes = await readLocalBytes(norm);
        out.set(norm, {path: norm, hash: sha256Hex(bytes), mtimeMs: st.mtimeMs, size: st.size});
    } catch (e: any) {
        skipped.push({path: norm, action: "skipped", detail: e?.message || String(e)});
    }
}

async function scanLocalFiles(settings: LivesyncSettings, state: LivesyncState, report: LivesyncReport): Promise<Map<string, LocalMeta>> {
    const out = new Map<string, LocalMeta>();
    const visited = new Set<string>();
    const roots = staticIncludeRoots(settings);
    if (roots && roots.length) {
        for (const root of roots) {
            const st = await statLocal(root);
            if (st) {
                await addLocalFile(root, settings, state, out, report.items);
            } else {
                await walkLocalDir(root, settings, visited, state, out, report.items);
            }
        }
    } else {
        await walkLocalDir("data", settings, visited, state, out, report.items);
    }
    if (settings.syncHiddenFiles) {
        for (const hidden of HIDDEN_SYNC_PATHS) {
            if (roots && roots.length && !matchesInclude(hidden, settings)) continue;
            const st = await statLocal(hidden);
            if (st) {
                await addLocalFile(hidden, settings, state, out, report.items);
            } else {
                await walkLocalDir(hidden, settings, visited, state, out, report.items);
            }
        }
    }
    report.skipped = report.items.filter((i) => i.action === "skipped").length;
    return out;
}

// ---------------------------------------------------------------------------
// 配置 / 状态 / 历史 / 冲突 / 日志存储
// ---------------------------------------------------------------------------

let currentSettings: LivesyncSettings = cloneSettings(LIVESYNC_DEFAULT_SETTINGS);

function emptyState(identity: string): LivesyncState {
    return {version: 1, identity, lastSyncAt: 0, remoteSeq: 0, docs: {}};
}

async function loadState(settings: LivesyncSettings): Promise<LivesyncState> {
    const identity = stateIdentity(settings);
    try {
        const raw = await loadLocalStateJson<LivesyncState>(STATE_FILE);
        if (raw && raw.version === 1 && raw.identity === identity && raw.docs && typeof raw.docs === "object") {
            const state: LivesyncState = {version: 1, identity, lastSyncAt: Number(raw.lastSyncAt || 0), docs: raw.docs};
            if (raw.remoteSeq !== undefined && raw.remoteSeq !== null && raw.remoteSeq !== "") state.remoteSeq = raw.remoteSeq;
            return state;
        }
    } catch {
        // ignore
    }
    return emptyState(identity);
}

async function saveState(state: LivesyncState): Promise<void> {
    await saveLocalStateJson(STATE_FILE, state);
}

async function loadHistory(): Promise<HistoryStore> {
    try {
        const raw = await loadLocalStateJson<HistoryStore>(HISTORY_FILE);
        if (raw && Array.isArray(raw.entries)) return {version: 1, entries: raw.entries};
    } catch {
        // ignore
    }
    return {version: 1, entries: []};
}

async function saveHistory(store: HistoryStore): Promise<void> {
    await saveLocalStateJson(HISTORY_FILE, store);
}

function archiveHistory(
    store: HistoryStore,
    settings: LivesyncSettings,
    path: string,
    bytes: Uint8Array,
    reason: string,
): LivesyncHistoryEntry | null {
    const keep = settings.historyKeep;
    if (keep <= 0) return null;
    const entry: LivesyncHistoryEntry = {
        id: `hist-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        path: normalizeRel(path),
        savedAt: Date.now(),
        reason,
        hash: sha256Hex(bytes),
        size: bytes.length,
        base64: bytesToBase64Chunked(bytes),
    };
    store.entries.unshift(entry);
    const byPath = new Map<string, number>();
    const kept: LivesyncHistoryEntry[] = [];
    for (const e of store.entries) {
        const count = byPath.get(e.path) || 0;
        if (count >= keep) continue;
        byPath.set(e.path, count + 1);
        kept.push(e);
    }
    store.entries = kept.slice(0, Math.min(MAX_HISTORY_TOTAL, Math.max(1, keep * 20)));
    return entry;
}

async function loadConflicts(): Promise<ConflictStore> {
    try {
        const raw = await loadLocalStateJson<ConflictStore>(CONFLICTS_FILE);
        if (raw && Array.isArray(raw.conflicts)) return {version: 1, conflicts: raw.conflicts};
    } catch {
        // ignore
    }
    return {version: 1, conflicts: []};
}

async function saveConflicts(store: ConflictStore): Promise<void> {
    await saveLocalStateJson(CONFLICTS_FILE, store);
}

async function loadLog(): Promise<LogStore> {
    try {
        const raw = await loadLocalStateJson<LogStore>(LOG_FILE);
        if (raw && Array.isArray(raw.entries)) return {version: 1, entries: raw.entries};
    } catch {
        // ignore
    }
    return {version: 1, entries: []};
}

async function saveLog(store: LogStore): Promise<void> {
    store.entries = store.entries.slice(0, MAX_LOG_ENTRIES);
    try {
        await saveLocalStateJson(LOG_FILE, store);
    } catch {
        // 日志只是辅助信息，写失败不影响同步
    }
}

function pushLog(store: LogStore, level: LivesyncLogEntry["level"], message: string): void {
    store.entries.unshift({at: Date.now(), level, message});
}

export async function listLivesyncHistory(): Promise<LivesyncHistoryMeta[]> {
    const store = await loadHistory();
    return store.entries.map(({base64: _b64, ...meta}) => meta);
}

export async function listLivesyncConflicts(): Promise<LivesyncConflict[]> {
    const store = await loadConflicts();
    return store.conflicts.slice();
}

export async function listLivesyncLog(limit = 50): Promise<LivesyncLogEntry[]> {
    const store = await loadLog();
    return store.entries.slice(0, Math.max(1, limit));
}

export async function clearLivesyncState(): Promise<void> {
    await removeLocalState(STATE_FILE);
    await removeLocalState(CONFLICTS_FILE);
    runtimeFeedLastSeq = null;
}

// ---------------------------------------------------------------------------
// CouchDB REST 客户端
// ---------------------------------------------------------------------------

function normalizeRemoteUrl(url: string): string {
    return String(url || "").trim().replace(/\/+$/, "");
}

function authHeader(settings: LivesyncSettings): string {
    if (settings.authMode === "bearer") {
        return settings.token ? `Bearer ${settings.token}` : "";
    }
    if (!settings.username && !settings.password) return "";
    const raw = `${settings.username}:${settings.password}`;
    return `Basic ${utf8ToBase64(raw)}`;
}

async function couchRequest(
    settings: LivesyncSettings,
    method: string,
    path: string,
    body?: any,
    timeoutMs = 20000,
    externalSignal?: AbortSignal,
): Promise<{status: number; data: any; text: string}> {
    const base = normalizeRemoteUrl(settings.remoteUrl);
    if (!base) throw new Error("尚未配置 CouchDB 地址");
    const headers: Record<string, string> = {Accept: "application/json"};
    const auth = authHeader(settings);
    if (auth) headers.Authorization = auth;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    for (const [name, value] of Object.entries(parseLivesyncCustomHeaders(settings.customHeaders))) {
        for (const existing of Object.keys(headers)) {
            if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
        }
        headers[name] = value;
    }
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    const onExternalAbort = () => {
        try {
            ctrl?.abort();
        } catch {
            // ignore
        }
    };
    if (externalSignal) {
        if (externalSignal.aborted) onExternalAbort();
        else externalSignal.addEventListener("abort", onExternalAbort, {once: true});
    }
    let resp: Response;
    try {
        resp = await fetch(`${base}${path}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: ctrl ? ctrl.signal : undefined,
        });
    } catch (e: any) {
        if (timer) clearTimeout(timer);
        externalSignal?.removeEventListener("abort", onExternalAbort);
        if (externalSignal?.aborted) throw new Error("请求已取消");
        const msg = e?.name === "AbortError" ? "请求超时" : e?.message || String(e);
        throw new Error(`无法连接 CouchDB：${msg}`);
    }
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
    const text = await resp.text().catch(() => "");
    let data: any = null;
    if (text) {
        try {
            data = JSON.parse(text);
        } catch {
            data = null;
        }
    }
    return {status: resp.status, data, text};
}

function dbPath(settings: LivesyncSettings, suffix = ""): string {
    const db = encodeURIComponent(settings.database);
    return `/${db}${suffix}`;
}

/** CouchDB 长轮询服务端挂起时长（毫秒）；客户端超时再额外放宽 10 秒 */
export const LIVESYNC_CHANGES_FEED_TIMEOUT_MS = 25000;

export function normalizeLivesyncChangesFeedMode(raw: any): LivesyncChangesFeedMode {
    return raw === "longpoll" ? "longpoll" : "poll";
}

/** 构造 CouchDB _changes?feed=longpoll 请求路径（与上游 LiveSync 相同的长连接变更流接口） */
export function buildLivesyncChangesFeedPath(
    settings: Pick<LivesyncSettings, "database">,
    since: any,
    timeoutMs: number = LIVESYNC_CHANGES_FEED_TIMEOUT_MS,
): string {
    const seq = since === undefined || since === null || since === "" ? "0" : String(since);
    const hold = Math.max(1000, Math.round(Number(timeoutMs) || LIVESYNC_CHANGES_FEED_TIMEOUT_MS));
    return dbPath(settings as LivesyncSettings, `/_changes?feed=longpoll&since=${encodeURIComponent(seq)}&timeout=${hold}&include_docs=false`);
}

/** 解析长轮询响应：last_seq 用于下一轮续接，results 非空表示远端有变更 */
export function parseLivesyncChangesFeed(data: any, fallbackSeq: any = 0): {lastSeq: any; changed: boolean; resultCount: number} {
    const results: any[] = Array.isArray(data?.results) ? data.results : [];
    const rawLast = data?.last_seq;
    const lastSeq = rawLast !== undefined && rawLast !== null && rawLast !== "" ? rawLast : fallbackSeq;
    return {lastSeq, changed: results.length > 0, resultCount: results.length};
}

async function ensureRemoteDatabase(settings: LivesyncSettings): Promise<{created: boolean; info: any}> {
    if (!isLivesyncConfigured(settings)) throw new Error("请先填写 CouchDB 地址与数据库名");
    const get = await couchRequest(settings, "GET", dbPath(settings));
    if (get.status === 200) return {created: false, info: get.data || {}};
    if (get.status === 401 || get.status === 403) throw new Error("CouchDB 认证失败（401/403），请检查用户名/密码或令牌");
    if (get.status === 404) {
        const put = await couchRequest(settings, "PUT", dbPath(settings));
        if (put.status >= 200 && put.status < 300) return {created: true, info: put.data || {}};
        if (put.status === 401 || put.status === 403) throw new Error("CouchDB 认证失败，无法创建数据库");
        if (put.status === 412) return {created: false, info: {}};
        throw new Error(`创建 CouchDB 数据库失败：HTTP ${put.status} ${put.data?.reason || put.text.slice(0, 120)}`);
    }
    throw new Error(`连接 CouchDB 失败：HTTP ${get.status} ${get.data?.reason || get.text.slice(0, 120)}`);
}

export async function testLivesyncConnection(input?: any): Promise<LivesyncConnectionResult> {
    const settings = normalizeLivesyncSettings(input || currentSettings);
    const logStore = await loadLog();
    try {
        const ensure = await ensureRemoteDatabase(settings);
        const all = await couchRequest(settings, "GET", dbPath(settings, "/_all_docs"));
        if (all.status !== 200) {
            throw new Error(`读取数据库信息失败：HTTP ${all.status} ${all.data?.reason || all.text.slice(0, 120)}`);
        }
        const result: LivesyncConnectionResult = {
            ok: true,
            url: normalizeRemoteUrl(settings.remoteUrl),
            database: settings.database,
            docCount: Number(all.data?.total_rows ?? (Array.isArray(all.data?.rows) ? all.data.rows.length : 0)),
            updateSeq: all.data?.update_seq,
            created: ensure.created,
        };
        pushLog(logStore, "info", `连接测试成功：${result.database}（${result.docCount ?? 0} 个文档）`);
        await saveLog(logStore);
        return result;
    } catch (e: any) {
        const error = e?.message || String(e);
        pushLog(logStore, "error", `连接测试失败：${error}`);
        await saveLog(logStore);
        return {ok: false, error};
    }
}

function docIdForPath(path: string): string {
    return DOC_PREFIX + encodeUtf8Base64Url(normalizeRel(path));
}

async function putRemoteDoc(settings: LivesyncSettings, docId: string, doc: any): Promise<{id: string; rev: string}> {
    const resp = await couchRequest(settings, "PUT", dbPath(settings, `/${encodeURIComponent(docId)}`), doc);
    if (resp.status >= 200 && resp.status < 300) {
        return {id: String(resp.data?.id || docId), rev: String(resp.data?.rev || "")};
    }
    if (resp.status === 409) throw new Error("CONFLICT_REVISION");
    if (resp.status === 401 || resp.status === 403) throw new Error("CouchDB 认证失败（401/403）");
    throw new Error(`写入远端文档失败：HTTP ${resp.status} ${resp.data?.reason || resp.text.slice(0, 120)}`);
}

async function getRemoteDocById(settings: LivesyncSettings, docId: string): Promise<any | null> {
    const resp = await couchRequest(settings, "GET", dbPath(settings, `/${encodeURIComponent(docId)}`));
    if (resp.status === 404) return null;
    if (resp.status !== 200) throw new Error(`读取远端文档失败：HTTP ${resp.status} ${resp.data?.reason || resp.text.slice(0, 120)}`);
    return resp.data;
}

async function deleteRemoteDoc(settings: LivesyncSettings, docId: string, rev: string): Promise<boolean> {
    const resp = await couchRequest(settings, "PUT", dbPath(settings, `/${encodeURIComponent(docId)}`), {_id: docId, _rev: rev, _deleted: true});
    if (resp.status >= 200 && resp.status < 300) return true;
    if (resp.status === 404) return true;
    if (resp.status === 409) throw new Error("CONFLICT_REVISION");
    throw new Error(`删除远端文档失败：HTTP ${resp.status} ${resp.data?.reason || resp.text.slice(0, 120)}`);
}

async function fetchRemoteDocs(settings: LivesyncSettings): Promise<Map<string, RemoteFileDoc>> {
    await ensureRemoteDatabase(settings);
    const resp = await couchRequest(settings, "GET", dbPath(settings, "/_all_docs?include_docs=true"));
    if (resp.status !== 200) throw new Error(`读取 CouchDB 文档列表失败：HTTP ${resp.status} ${resp.data?.reason || resp.text.slice(0, 120)}`);
    const out = new Map<string, RemoteFileDoc>();
    const rows: any[] = Array.isArray(resp.data?.rows) ? resp.data.rows : [];
    for (const row of rows) {
        const doc = row?.doc;
        if (!doc || doc._deleted) continue;
        if (doc.type !== DOC_TYPE || typeof doc._id !== "string" || !doc._id.startsWith(DOC_PREFIX)) continue;
        const declaredPath = normalizeRel(String(doc.path || ""));
        if (declaredPath && !isPathManaged(declaredPath, settings)) continue;
        const decoded = await decodeRemoteDoc(doc, settings);
        out.set(decoded.path, decoded);
    }
    return out;
}

async function encodeRemoteDoc(
    settings: LivesyncSettings,
    path: string,
    bytes: Uint8Array,
    hash: string,
    mtimeMs: number,
    rev?: string,
): Promise<any> {
    const norm = normalizeRel(path);
    const doc: any = {
        _id: docIdForPath(norm),
        type: DOC_TYPE,
        path: norm,
        hash,
        mtimeMs,
        size: bytes.length,
    };
    if (rev) doc._rev = rev;
    if (settings.e2ee) {
        if (!settings.passphrase) throw new Error("已开启端到端加密，但未填写加密口令");
        doc.encoding = "e2ee";
        doc.envelope = await encryptLanPayload({
            path: norm,
            hash,
            mtimeMs,
            size: bytes.length,
            content: bytesToBase64Chunked(bytes),
        }, settings.passphrase);
    } else {
        doc.encoding = "base64";
        doc.content = bytesToBase64Chunked(bytes);
    }
    return doc;
}

async function decodeRemoteDoc(doc: any, settings: LivesyncSettings): Promise<RemoteFileDoc> {
    const path = normalizeRel(String(doc.path || ""));
    if (!path) throw new Error(`远端文档 ${doc._id || ""} 缺少 path`);
    if (doc.encoding === "e2ee") {
        if (!settings.passphrase) throw new Error(`远端文档 ${path} 使用端到端加密，请在设置中填写加密口令`);
        let payload: any;
        try {
            payload = await decryptLanPayload(doc.envelope, settings.passphrase);
        } catch {
            throw new Error(`无法解密远端文档 ${path}，口令可能不正确`);
        }
        const contentBase64 = String(payload?.content || "");
        const bytes = decodeBase64(contentBase64);
        return {
            path: normalizeRel(String(payload?.path || path)),
            hash: String(payload?.hash || doc.hash || sha256Hex(bytes)),
            mtimeMs: Number(payload?.mtimeMs ?? doc.mtimeMs ?? Date.now()),
            size: Number(payload?.size ?? doc.size ?? bytes.length),
            contentBase64,
            encoding: "e2ee",
            rev: String(doc._rev || ""),
            id: String(doc._id || docIdForPath(path)),
        };
    }
    const contentBase64 = String(doc.content || "");
    const bytes = decodeBase64(contentBase64);
    return {
        path,
        hash: String(doc.hash || sha256Hex(bytes)),
        mtimeMs: Number(doc.mtimeMs ?? Date.now()),
        size: Number(doc.size ?? bytes.length),
        contentBase64,
        encoding: "base64",
        rev: String(doc._rev || ""),
        id: String(doc._id || docIdForPath(path)),
    };
}

function remoteBytes(doc: RemoteFileDoc): Uint8Array {
    return decodeBase64(doc.contentBase64);
}

// ---------------------------------------------------------------------------
// 冲突副本 / 历史记录
// ---------------------------------------------------------------------------

function timestampForFile(ts = Date.now()): string {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function safeDeviceName(settings: LivesyncSettings): string {
    const name = settings.deviceName || (getNativeRequire()?.("os")?.hostname?.() || "device");
    return String(name || "device").replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "device";
}

function conflictCopyPath(path: string, settings: LivesyncSettings, index = 0): string {
    const norm = normalizeRel(path);
    const slash = norm.lastIndexOf("/");
    const dir = slash >= 0 ? norm.slice(0, slash + 1) : "";
    const base = slash >= 0 ? norm.slice(slash + 1) : norm;
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    const suffix = index > 0 ? `-${index}` : "";
    return `${dir}${stem}.sync-conflict-${timestampForFile()}-${safeDeviceName(settings)}${suffix}${ext}`;
}

async function nextConflictCopyPath(path: string, settings: LivesyncSettings): Promise<string> {
    for (let i = 0; i < 100; i++) {
        const candidate = conflictCopyPath(path, settings, i);
        if (!(await localExists(candidate))) return candidate;
    }
    return conflictCopyPath(path, settings, Date.now() % 1000);
}

export async function restoreLivesyncHistory(entryId: string): Promise<{ok: boolean; path?: string; error?: string}> {
    const settings = await loadLivesyncConfig();
    const store = await loadHistory();
    const entry = store.entries.find((e) => e.id === entryId);
    if (!entry) return {ok: false, error: "未找到该历史版本"};
    try {
        const bytes = decodeBase64(entry.base64);
        const current = await statLocal(entry.path);
        if (current) {
            try {
                const curBytes = await readLocalBytes(entry.path);
                archiveHistory(store, settings, entry.path, curBytes, "before-restore");
            } catch {
                // ignore
            }
        }
        await writeLocalBytes(entry.path, bytes);
        await saveHistory(store);
        const logStore = await loadLog();
        pushLog(logStore, "info", `已恢复历史版本：${entry.path}（${new Date(entry.savedAt).toLocaleString()} / ${entry.reason}）`);
        await saveLog(logStore);
        return {ok: true, path: entry.path};
    } catch (e: any) {
        return {ok: false, error: e?.message || String(e)};
    }
}

// ---------------------------------------------------------------------------
// 同步主流程
// ---------------------------------------------------------------------------

let activeSyncPromise: Promise<LivesyncReport> | null = null;
let runtimePending = false;
let runtimeTimer: any = null;
let runtimeWatcher: any = null;
let runtimePlugin: any = null;
let runtimeSyncing = false;
let runtimeLastReport: LivesyncReport | null = null;
let runtimeLastError = "";
let runtimeLastSyncAt = 0;
let runtimeStartedAt = 0;

// _changes?feed=longpoll 长轮询运行态
let runtimeFeedAbort: AbortController | null = null;
let runtimeFeedTimer: any = null;
let runtimeFeedWake: (() => void) | null = null;
let runtimeFeedToken = 0;
let runtimeFeedActive = false;
let runtimeFeedStopped = true;
let runtimeFeedIdentity = "";
let runtimeFeedLastSeq: any = null;
let runtimeFeedRequests = 0;
let runtimeFeedErrors = 0;
let runtimeFeedLastError = "";

function emptyReport(settings: LivesyncSettings, trigger = "manual"): LivesyncReport {
    const now = Date.now();
    return {
        ok: true,
        trigger,
        identity: stateIdentity(settings),
        startedAt: now,
        finishedAt: now,
        scannedLocal: 0,
        scannedRemote: 0,
        pushed: 0,
        pulled: 0,
        deletedRemote: 0,
        deletedLocal: 0,
        conflicts: 0,
        skipped: 0,
        pendingConflicts: 0,
        items: [],
    };
}

function addConflictRecord(store: ConflictStore, conflict: LivesyncConflict): void {
    const existing = store.conflicts.find((c) => c.path === conflict.path);
    if (existing) {
        Object.assign(existing, conflict, {id: existing.id, createdAt: existing.createdAt});
    } else {
        store.conflicts.push(conflict);
    }
}

async function runSyncInternal(settingsInput: any, trigger: string): Promise<LivesyncReport> {
    const settings = normalizeLivesyncSettings(settingsInput || currentSettings);
    currentSettings = settings;
    const report = emptyReport(settings, trigger);
    const state = await loadState(settings);
    const history = await loadHistory();
    const conflictStore = await loadConflicts();
    const logStore = await loadLog();
    const started = Date.now();
    const log = (level: LivesyncLogEntry["level"], message: string) => pushLog(logStore, level, message);
    try {
        if (!isLivesyncConfigured(settings)) throw new Error("尚未配置 CouchDB 地址与数据库名");
        if (settings.e2ee && !settings.passphrase) throw new Error("已开启端到端加密，但未填写加密口令");
        getWorkspaceRootOrThrow();
        const ensured = await ensureRemoteDatabase(settings);
        const remoteMap = await fetchRemoteDocs(settings);
        const localMap = await scanLocalFiles(settings, state, report);
        report.scannedLocal = localMap.size;
        report.scannedRemote = remoteMap.size;
        const paths = new Set<string>([...localMap.keys(), ...remoteMap.keys(), ...Object.keys(state.docs)]);
        const sorted = Array.from(paths).sort();

        const readLocalForPush = async (path: string, local: LocalMeta): Promise<{bytes: Uint8Array; hash: string}> => {
            const bytes = await readLocalBytes(path);
            const hash = sha256Hex(bytes);
            return {bytes, hash};
        };

        const pushFile = async (
            path: string,
            local: LocalMeta,
            remoteDoc: RemoteFileDoc | undefined,
            reason: string,
            options: {reload?: boolean} = {},
        ): Promise<boolean> => {
            let bytes: Uint8Array;
            let hash = local.hash;
            try {
                const fresh = await readLocalForPush(path, local);
                bytes = fresh.bytes;
                hash = fresh.hash;
            } catch (e: any) {
                report.items.push({path, action: "skipped", detail: e?.message || String(e)});
                report.skipped++;
                return false;
            }
            if (remoteDoc) {
                try {
                    archiveHistory(history, settings, path, remoteBytes(remoteDoc), "before-push");
                } catch {
                    // ignore archive failure
                }
            } else {
                const st = state.docs[path];
                if (st && st.hash !== hash) {
                    try {
                        archiveHistory(history, settings, path, bytes, reason);
                    } catch {
                        // ignore
                    }
                }
            }
            const doc = await encodeRemoteDoc(settings, path, bytes, hash, local.mtimeMs, remoteDoc?.rev);
            let put: {id: string; rev: string};
            try {
                put = await putRemoteDoc(settings, doc._id, doc);
            } catch (e: any) {
                if ((e?.message || "") === "CONFLICT_REVISION" && remoteDoc) {
                    const latest = await getRemoteDocById(settings, docIdForPath(path));
                    if (latest) {
                        const freshDoc = await encodeRemoteDoc(settings, path, bytes, hash, local.mtimeMs, String(latest._rev || ""));
                        put = await putRemoteDoc(settings, freshDoc._id, freshDoc);
                    } else {
                        const freshDoc = await encodeRemoteDoc(settings, path, bytes, hash, local.mtimeMs);
                        put = await putRemoteDoc(settings, freshDoc._id, freshDoc);
                    }
                } else {
                    throw e;
                }
            }
            state.docs[path] = {hash, size: bytes.length, mtimeMs: local.mtimeMs, rev: put.rev};
            report.pushed++;
            report.items.push({path, action: "pushed", detail: reason});
            return true;
        };

        const pullFile = async (path: string, remoteDoc: RemoteFileDoc, reason: string): Promise<void> => {
            const bytes = remoteBytes(remoteDoc);
            const oldStat = await statLocal(path);
            if (oldStat) {
                try {
                    const oldBytes = await readLocalBytes(path);
                    archiveHistory(history, settings, path, oldBytes, reason);
                } catch {
                    // ignore
                }
            }
            const hash = sha256Hex(bytes);
            await writeLocalBytes(path, bytes);
            const newStat = await statLocal(path);
            state.docs[path] = {
                hash,
                size: bytes.length,
                mtimeMs: newStat?.mtimeMs ?? Date.now(),
                rev: remoteDoc.rev,
            };
            report.pulled++;
            report.items.push({path, action: "pulled", detail: reason});
        };

        const deleteRemote = async (path: string, remoteDoc: RemoteFileDoc, reason: string): Promise<void> => {
            try {
                archiveHistory(history, settings, path, remoteBytes(remoteDoc), "before-remote-delete");
            } catch {
                // ignore
            }
            await deleteRemoteDoc(settings, remoteDoc.id || docIdForPath(path), remoteDoc.rev);
            delete state.docs[path];
            report.deletedRemote++;
            report.items.push({path, action: "deleted-remote", detail: reason});
        };

        const deleteLocal = async (path: string, reason: string): Promise<void> => {
            const st = await statLocal(path);
            if (st) {
                try {
                    const bytes = await readLocalBytes(path);
                    archiveHistory(history, settings, path, bytes, reason);
                } catch {
                    // ignore
                }
            }
            await removeLocal(path);
            delete state.docs[path];
            report.deletedLocal++;
            report.items.push({path, action: "deleted-local", detail: reason});
        };

        const relPath = (parent: string, child: string): string => {
            const slash = parent.lastIndexOf("/");
            return `${slash >= 0 ? parent.slice(0, slash + 1) : ""}${child}`;
        };

        const keepBoth = async (
            path: string,
            local: LocalMeta | null,
            remoteDoc: RemoteFileDoc | null,
            st: LivesyncStateEntry | undefined,
            reason: string,
        ): Promise<void> => {
            report.conflicts++;
            if (local && remoteDoc) {
                const remoteData = remoteBytes(remoteDoc);
                const copyPath = await nextConflictCopyPath(path, settings);
                await writeLocalBytes(copyPath, remoteData);
                const copyHash = sha256Hex(remoteData);
                const copyStat = await statLocal(copyPath);
                // 把远端版本落到冲突副本并同步到远端（作为新路径）
                const copyLocal: LocalMeta = {path: copyPath, hash: copyHash, mtimeMs: copyStat?.mtimeMs ?? Date.now(), size: remoteData.length};
                await pushFile(copyPath, copyLocal, undefined, "conflict-copy");
                // 本机版本继续作为正式路径并覆盖远端修订
                await pushFile(path, local, remoteDoc, "conflict-local-wins");
                // pushFile 已更新 state.docs[path]
                void st;
                report.items.push({path, action: "conflict", detail: `keep-both → ${copyPath}`});
                return;
            }
            if (local && !remoteDoc) {
                // 远端已删、本地有内容：保留本机并把它重新推回远端
                report.items.push({path, action: "conflict", detail: "remote-deleted/local-kept"});
                await pushFile(path, local, undefined, "conflict-resurrect");
                return;
            }
            if (!local && remoteDoc) {
                // 本地已删、远端仍有内容：把远端内容保存在冲突副本（本地+远端）后删除正式路径
                const remoteData = remoteBytes(remoteDoc);
                const copyPath = await nextConflictCopyPath(path, settings);
                await writeLocalBytes(copyPath, remoteData);
                const copyHash = sha256Hex(remoteData);
                const copyStat = await statLocal(copyPath);
                const copyLocal: LocalMeta = {path: copyPath, hash: copyHash, mtimeMs: copyStat?.mtimeMs ?? Date.now(), size: remoteData.length};
                await pushFile(copyPath, copyLocal, undefined, "conflict-copy");
                if (remoteDoc) await deleteRemote(path, remoteDoc, "conflict-local-delete");
                report.items.push({path, action: "conflict", detail: `keep-both → ${copyPath}`});
                return;
            }
            void reason;
            void relPath;
            delete state.docs[path];
        };

        const handleConflict = async (
            path: string,
            local: LocalMeta | null,
            remoteDoc: RemoteFileDoc | null,
            st: LivesyncStateEntry | undefined,
            reason: string,
        ): Promise<void> => {
            const policy = settings.conflictPolicy;
            if (policy === "manual") {
                report.conflicts++;
                addConflictRecord(conflictStore, {
                    id: `conf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                    path,
                    createdAt: Date.now(),
                    localHash: local?.hash || "",
                    remoteHash: remoteDoc?.hash || "",
                    remoteRev: remoteDoc?.rev || "",
                    localExists: !!local,
                    remoteExists: !!remoteDoc,
                    reason,
                });
                report.items.push({path, action: "conflict", detail: "等待手动解决"});
                return;
            }
            if (policy === "prefer-local") {
                report.conflicts++;
                if (local) {
                    await pushFile(path, local, remoteDoc || undefined, "conflict-prefer-local");
                } else if (remoteDoc) {
                    await deleteRemote(path, remoteDoc, "conflict-prefer-local-delete");
                } else {
                    delete state.docs[path];
                }
                report.items.push({path, action: "conflict-resolved", detail: "prefer-local"});
                return;
            }
            if (policy === "prefer-remote") {
                report.conflicts++;
                if (remoteDoc) {
                    await pullFile(path, remoteDoc, "before-pull-conflict");
                } else if (local) {
                    await deleteLocal(path, "conflict-prefer-remote-delete");
                } else {
                    delete state.docs[path];
                }
                report.items.push({path, action: "conflict-resolved", detail: "prefer-remote"});
                return;
            }
            await keepBoth(path, local, remoteDoc, st, reason);
        };

        for (const path of sorted) {
            if (!isPathManaged(path, settings)) continue;
            const local = localMap.get(path) || null;
            const remoteDoc = remoteMap.get(path) || null;
            const st = state.docs[path];
            const localChanged = !!local && (!st || st.hash !== local.hash);
            const remoteChanged = !!remoteDoc && (!st || st.rev !== remoteDoc.rev);
            const direction = settings.direction;

            if (direction === "push") {
                if (local) {
                    if (!remoteDoc || localChanged || remoteDoc.hash !== local.hash) {
                        await pushFile(path, local, remoteDoc || undefined, "push");
                    } else if (st && st.rev !== remoteDoc.rev) {
                        state.docs[path] = {hash: local.hash, size: local.size, mtimeMs: local.mtimeMs, rev: remoteDoc.rev};
                    }
                } else if (remoteDoc) {
                    if (st) await deleteRemote(path, remoteDoc, "push-local-deleted");
                } else if (st) {
                    delete state.docs[path];
                }
                continue;
            }

            if (direction === "pull") {
                if (remoteDoc) {
                    const needPull = !local || remoteChanged || local.hash !== remoteDoc.hash;
                    if (needPull) {
                        await pullFile(path, remoteDoc, "pull");
                    } else if (st && st.rev !== remoteDoc.rev) {
                        state.docs[path] = {hash: remoteDoc.hash, size: remoteDoc.size, mtimeMs: local.mtimeMs, rev: remoteDoc.rev};
                    }
                } else if (local) {
                    if (st) await deleteLocal(path, "pull-remote-deleted");
                } else if (st) {
                    delete state.docs[path];
                }
                continue;
            }

            // direction === "both"
            if (local && remoteDoc) {
                if (!st) {
                    if (local.hash === remoteDoc.hash) {
                        state.docs[path] = {hash: local.hash, size: local.size, mtimeMs: local.mtimeMs, rev: remoteDoc.rev};
                    } else {
                        await handleConflict(path, local, remoteDoc, st, "both-new-different");
                    }
                } else if (localChanged && remoteChanged) {
                    if (local.hash === remoteDoc.hash) {
                        state.docs[path] = {hash: local.hash, size: local.size, mtimeMs: local.mtimeMs, rev: remoteDoc.rev};
                    } else {
                        await handleConflict(path, local, remoteDoc, st, "both-modified");
                    }
                } else if (localChanged) {
                    if (local.hash === remoteDoc.hash) {
                        state.docs[path] = {hash: local.hash, size: local.size, mtimeMs: local.mtimeMs, rev: remoteDoc.rev};
                    } else {
                        await pushFile(path, local, remoteDoc, "local-modified");
                    }
                } else if (remoteChanged) {
                    if (remoteDoc.hash === local.hash) {
                        state.docs[path] = {hash: local.hash, size: local.size, mtimeMs: local.mtimeMs, rev: remoteDoc.rev};
                    } else {
                        await pullFile(path, remoteDoc, "before-pull");
                    }
                }
                continue;
            }

            if (local && !remoteDoc) {
                if (!st) {
                    await pushFile(path, local, undefined, "new-local");
                } else if (local.hash === st.hash) {
                    // 远端被删除，本地没有改过：跟随删除（保留历史版本）
                    await deleteLocal(path, "remote-deleted");
                } else {
                    await handleConflict(path, local, null, st, "remote-deleted-local-modified");
                }
                continue;
            }

            if (!local && remoteDoc) {
                if (!st) {
                    await pullFile(path, remoteDoc, "new-remote");
                } else if (remoteChanged) {
                    await handleConflict(path, null, remoteDoc, st, "local-deleted-remote-modified");
                } else {
                    // 本地删除，远端未改：删除远端
                    await deleteRemote(path, remoteDoc, "local-deleted");
                }
                continue;
            }

            if (!local && !remoteDoc && st) {
                delete state.docs[path];
            }
        }

        report.pendingConflicts = conflictStore.conflicts.length;
        report.ok = true;
        state.lastSyncAt = Date.now();
        const latestSeq = ensured?.info?.update_seq;
        if (latestSeq !== undefined && latestSeq !== null && latestSeq !== "") {
            state.remoteSeq = latestSeq;
            runtimeFeedLastSeq = latestSeq;
        }
        await saveState(state);
        await saveHistory(history);
        await saveConflicts(conflictStore);
        report.finishedAt = Date.now();
        const dur = report.finishedAt - started;
        log("info", `同步完成（${trigger}，${dur}ms）：推送 ${report.pushed}，拉取 ${report.pulled}，删远端 ${report.deletedRemote}，删本地 ${report.deletedLocal}，冲突 ${report.conflicts}`);
    } catch (e: any) {
        report.ok = false;
        report.error = e?.message || String(e);
        report.finishedAt = Date.now();
        log("error", `同步失败（${trigger}）：${report.error}`);
        // 即使失败也把已得到的中间状态（历史/冲突/日志）落盘
        try {
            await saveHistory(history);
            await saveConflicts(conflictStore);
        } catch {
            // ignore
        }
    }
    await saveLog(logStore);
    runtimeLastReport = report;
    runtimeLastError = report.ok ? "" : report.error || "";
    if (report.ok) runtimeLastSyncAt = report.finishedAt;
    return report;
}

export async function runLivesyncSync(options: {settings?: any; trigger?: string} = {}): Promise<LivesyncReport> {
    if (activeSyncPromise) {
        runtimePending = true;
        return activeSyncPromise;
    }
    const trigger = options.trigger || "manual";
    runtimeSyncing = true;
    activeSyncPromise = runSyncInternal(options.settings || currentSettings, trigger).finally(() => {
        activeSyncPromise = null;
        runtimeSyncing = false;
        if (runtimePending) {
            runtimePending = false;
            setTimeout(() => {
                if (currentSettings.enabled && !currentSettings.suspended) {
                    void runLivesyncSync({trigger: "pending"}).catch(() => undefined);
                }
            }, 200);
        }
    });
    return activeSyncPromise;
}

// ---------------------------------------------------------------------------
// 手动冲突解决
// ---------------------------------------------------------------------------

export async function resolveLivesyncConflict(
    conflictId: string,
    choice: "local" | "remote" | "both",
): Promise<{ok: boolean; error?: string; report?: LivesyncReport}> {
    const settings = await loadLivesyncConfig();
    const store = await loadConflicts();
    const idx = store.conflicts.findIndex((c) => c.id === conflictId);
    if (idx < 0) return {ok: false, error: "未找到待解决的冲突"};
    const conflict = store.conflicts[idx];
    const path = conflict.path;
    const report = emptyReport(settings, "resolve-conflict");
    const history = await loadHistory();
    const logStore = await loadLog();
    const state = await loadState(settings);
    try {
        getWorkspaceRootOrThrow();
        const localStat = await statLocal(path);
        const localBytes = localStat ? await readLocalBytes(path) : null;
        const localHash = localBytes ? sha256Hex(localBytes) : "";
        let remoteRaw: any = null;
        try {
            remoteRaw = await getRemoteDocById(settings, docIdForPath(path));
        } catch (e: any) {
            if (!/404/.test(e?.message || "")) throw e;
        }
        const remoteDoc = remoteRaw && !remoteRaw._deleted ? await decodeRemoteDoc(remoteRaw, settings) : null;

        const pushConflictLocal = async (): Promise<void> => {
            if (!localBytes) {
                if (remoteDoc) {
                    await deleteRemoteDoc(settings, remoteDoc.id, remoteDoc.rev);
                    delete state.docs[path];
                    report.deletedRemote++;
                }
                return;
            }
            if (remoteDoc) archiveHistory(history, settings, path, remoteBytes(remoteDoc), "before-conflict-resolve");
            const doc = await encodeRemoteDoc(settings, path, localBytes, localHash, localStat?.mtimeMs || Date.now(), remoteDoc?.rev);
            const put = await putRemoteDoc(settings, doc._id, doc);
            state.docs[path] = {hash: localHash, size: localBytes.length, mtimeMs: localStat?.mtimeMs || Date.now(), rev: put.rev};
            report.pushed++;
            report.items.push({path, action: "conflict-resolved", detail: choice});
        };

        const acceptConflictRemote = async (): Promise<void> => {
            if (!remoteDoc) {
                if (localBytes) {
                    archiveHistory(history, settings, path, localBytes, "before-conflict-resolve");
                    await removeLocal(path);
                    delete state.docs[path];
                    report.deletedLocal++;
                }
                return;
            }
            const bytes = remoteBytes(remoteDoc);
            if (localBytes) archiveHistory(history, settings, path, localBytes, "before-conflict-resolve");
            await writeLocalBytes(path, bytes);
            const st = await statLocal(path);
            state.docs[path] = {hash: sha256Hex(bytes), size: bytes.length, mtimeMs: st?.mtimeMs ?? Date.now(), rev: remoteDoc.rev};
            report.pulled++;
            report.items.push({path, action: "conflict-resolved", detail: "remote"});
        };

        if (choice === "local") {
            await pushConflictLocal();
        } else if (choice === "remote") {
            await acceptConflictRemote();
        } else {
            // both：有本机也有远端时，远端内容落冲突副本（本地+远端），正式路径保留本机版本
            if (localBytes && remoteDoc) {
                const copyPath = await nextConflictCopyPath(path, settings);
                const remoteData = remoteBytes(remoteDoc);
                await writeLocalBytes(copyPath, remoteData);
                const copyHash = sha256Hex(remoteData);
                const copyStat = await statLocal(copyPath);
                const copyDoc = await encodeRemoteDoc(settings, copyPath, remoteData, copyHash, copyStat?.mtimeMs || Date.now());
                const putCopy = await putRemoteDoc(settings, copyDoc._id, copyDoc);
                state.docs[copyPath] = {hash: copyHash, size: remoteData.length, mtimeMs: copyStat?.mtimeMs || Date.now(), rev: putCopy.rev};
                report.pushed++;
                report.items.push({path: copyPath, action: "pushed", detail: "conflict-copy"});
                archiveHistory(history, settings, path, remoteData, "before-conflict-resolve");
                const doc = await encodeRemoteDoc(settings, path, localBytes, localHash, localStat?.mtimeMs || Date.now(), remoteDoc.rev);
                const put = await putRemoteDoc(settings, doc._id, doc);
                state.docs[path] = {hash: localHash, size: localBytes.length, mtimeMs: localStat?.mtimeMs || Date.now(), rev: put.rev};
                report.pushed++;
                report.items.push({path, action: "conflict-resolved", detail: `both → ${copyPath}`});
            } else if (localBytes) {
                await pushConflictLocal();
            } else if (remoteDoc) {
                await acceptConflictRemote();
            }
        }
        store.conflicts.splice(idx, 1);
        await saveConflicts(store);
        await saveHistory(history);
        await saveState(state);
        report.pendingConflicts = store.conflicts.length;
        report.ok = true;
        report.finishedAt = Date.now();
        pushLog(logStore, "info", `已解决冲突：${path}（${choice}）`);
        await saveLog(logStore);
        runtimeLastReport = report;
        return {ok: true, report};
    } catch (e: any) {
        report.ok = false;
        report.error = e?.message || String(e);
        report.finishedAt = Date.now();
        pushLog(logStore, "error", `解决冲突失败：${path}（${report.error}）`);
        await saveLog(logStore);
        return {ok: false, error: report.error, report};
    }
}

// ---------------------------------------------------------------------------
// Setup URI 导入 / 导出
// ---------------------------------------------------------------------------

export async function buildLivesyncSetupUri(input?: any, setupPassphrase = ""): Promise<string> {
    const settings = normalizeLivesyncSettings(input || currentSettings);
    const json = JSON.stringify(settings);
    if (setupPassphrase) {
        const encrypted = await encryptLanPayload(settings, setupPassphrase);
        return `livesync://setup?v=1&enc=1&data=${encodeUtf8Base64Url(JSON.stringify(encrypted))}`;
    }
    return `livesync://setup?v=1&enc=0&data=${encodeUtf8Base64Url(json)}`;
}

export async function parseLivesyncSetupUri(uri: string, setupPassphrase = ""): Promise<LivesyncSettings> {
    const text = String(uri || "").trim();
    const m = /^livesync:\/\/setup\?([^#]+)$/i.exec(text);
    if (!m) throw new Error("不是有效的 livesync://setup URI");
    const params = new URLSearchParams(m[1]);
    const data = params.get("data") || "";
    if (!data) throw new Error("Setup URI 缺少 data 参数");
    let parsed: any;
    try {
        parsed = JSON.parse(decodeUtf8Base64Url(data));
    } catch {
        throw new Error("Setup URI 内容无法解析");
    }
    if (params.get("enc") === "1" || (parsed && parsed.v && parsed.iv && parsed.tag && parsed.data)) {
        if (!setupPassphrase) throw new Error("该 Setup URI 已加密，请输入导出时的一次性口令");
        try {
            parsed = await decryptLanPayload(parsed, setupPassphrase);
        } catch {
            throw new Error("Setup URI 解密失败，口令可能不正确");
        }
    }
    if (!parsed || typeof parsed !== "object") throw new Error("Setup URI 配置为空");
    return normalizeLivesyncSettings(parsed);
}

export async function importLivesyncSetupUri(uri: string, setupPassphrase = ""): Promise<LivesyncSettings> {
    const parsed = await parseLivesyncSetupUri(uri, setupPassphrase);
    const saved = await saveLivesyncConfig(parsed);
    restartLivesyncRuntime(runtimePlugin, saved);
    return saved;
}

// ---------------------------------------------------------------------------
// 运行态：自动轮询 + fs.watch + 挂起/恢复
// ---------------------------------------------------------------------------

function watchRelToWorkspacePath(filename: any): string | null {
    if (!filename) return null;
    return normalizeRel(String(filename));
}

function startLivesyncWatcher(settings: LivesyncSettings): void {
    if (runtimeWatcher) {
        try {
            runtimeWatcher.close();
        } catch {
            // ignore
        }
        runtimeWatcher = null;
    }
    if (!settings.enabled || settings.suspended || !settings.liveWatch || !isLivesyncConfigured(settings)) return;
    try {
        const fs = getFs();
        const ws = getWorkspaceRootOrThrow();
        let timer: any = null;
        const watcher = fs.watch(ws, {recursive: true}, (_event: string, filename: any) => {
            const rel = watchRelToWorkspacePath(filename);
            if (!rel) return;
            if (!/^data\/|^conf\//.test(rel)) return;
            if (rel.startsWith("data/storage/") || rel.startsWith("data/temp/") || rel.startsWith("data/trash/") || rel.startsWith("data/history/")) return;
            if (!isPathManaged(rel, currentSettings)) return;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                if (currentSettings.enabled && !currentSettings.suspended) {
                    void runLivesyncSync({trigger: "watch"}).catch(() => undefined);
                }
            }, 1500);
        });
        watcher.on("error", () => undefined);
        runtimeWatcher = {
            close: () => {
                if (timer) clearTimeout(timer);
                try {
                    watcher.close();
                } catch {
                    // ignore
                }
            },
        };
    } catch {
        runtimeWatcher = null;
    }
}

function feedSleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            if (runtimeFeedTimer === timer) runtimeFeedTimer = null;
            runtimeFeedWake = null;
            resolve();
        }, Math.max(1, ms));
        runtimeFeedTimer = timer;
        runtimeFeedWake = () => {
            clearTimeout(timer);
            if (runtimeFeedTimer === timer) runtimeFeedTimer = null;
            runtimeFeedWake = null;
            resolve();
        };
    });
}

function stopLivesyncChangesFeed(): void {
    runtimeFeedToken++;
    runtimeFeedStopped = true;
    runtimeFeedActive = false;
    if (runtimeFeedTimer) {
        clearTimeout(runtimeFeedTimer);
        runtimeFeedTimer = null;
    }
    const wake = runtimeFeedWake;
    runtimeFeedWake = null;
    if (wake) wake();
    const abort = runtimeFeedAbort;
    runtimeFeedAbort = null;
    try {
        abort?.abort();
    } catch {
        // ignore
    }
}

async function persistLivesyncRemoteSeq(settings: LivesyncSettings, seq: any): Promise<void> {
    try {
        const state = await loadState(settings);
        if (state.remoteSeq === seq) return;
        state.remoteSeq = seq;
        await saveState(state);
    } catch {
        // 记录 seq 失败不阻断长轮询
    }
}

async function livesyncChangesFeedLoop(settings: LivesyncSettings, token: number): Promise<void> {
    const stillActive = (): boolean => !runtimeFeedStopped
        && token === runtimeFeedToken
        && currentSettings.enabled
        && !currentSettings.suspended
        && currentSettings.changesFeedMode === "longpoll"
        && isLivesyncConfigured(currentSettings);
    while (stillActive()) {
        runtimeFeedActive = true;
        try {
            await ensureRemoteDatabase(settings);
            if (!stillActive()) break;
            let since = runtimeFeedLastSeq;
            if (since === undefined || since === null || since === "") {
                const state = await loadState(settings);
                since = state.remoteSeq ?? 0;
            }
            runtimeFeedLastSeq = since;
            const ctrl = new AbortController();
            runtimeFeedAbort = ctrl;
            runtimeFeedRequests++;
            const resp = await couchRequest(
                settings,
                "GET",
                buildLivesyncChangesFeedPath(settings, since),
                undefined,
                LIVESYNC_CHANGES_FEED_TIMEOUT_MS + 10000,
                ctrl.signal,
            );
            if (runtimeFeedAbort === ctrl) runtimeFeedAbort = null;
            if (!stillActive()) break;
            if (resp.status === 401 || resp.status === 403) throw new Error("CouchDB 认证失败（401/403）");
            if (resp.status !== 200) throw new Error(`_changes 长轮询失败：HTTP ${resp.status} ${resp.data?.reason || resp.text.slice(0, 120)}`);
            const parsed = parseLivesyncChangesFeed(resp.data, since);
            runtimeFeedLastSeq = parsed.lastSeq;
            runtimeFeedErrors = 0;
            runtimeFeedLastError = "";
            if (parsed.lastSeq !== since) void persistLivesyncRemoteSeq(settings, parsed.lastSeq);
            if (parsed.changed) {
                if (runtimeSyncing) runtimePending = true;
                else void runLivesyncSync({settings, trigger: "changes"}).catch(() => undefined);
            }
            if (!stillActive()) break;
            // 长轮询正常会挂起到有变更或超时；立即返回时做短暂退避，避免空转
            await feedSleep(parsed.changed ? 250 : 800);
        } catch (e: any) {
            runtimeFeedAbort = null;
            if (!stillActive()) break;
            runtimeFeedErrors++;
            runtimeFeedLastError = e?.message || String(e);
            const backoff = Math.min(30000, 2000 * Math.max(1, Math.min(runtimeFeedErrors, 15)));
            await feedSleep(backoff);
        }
    }
    if (token === runtimeFeedToken) runtimeFeedActive = false;
}

function startLivesyncChangesFeed(settings: LivesyncSettings): void {
    stopLivesyncChangesFeed();
    if (!settings.enabled || settings.suspended || settings.changesFeedMode !== "longpoll" || !isLivesyncConfigured(settings)) return;
    const identity = `${normalizeRemoteUrl(settings.remoteUrl)}|${settings.database}`;
    if (runtimeFeedIdentity !== identity) {
        runtimeFeedIdentity = identity;
        runtimeFeedLastSeq = null;
    }
    runtimeFeedStopped = false;
    runtimeFeedErrors = 0;
    runtimeFeedLastError = "";
    runtimeFeedActive = true;
    const token = ++runtimeFeedToken;
    void livesyncChangesFeedLoop(settings, token);
}

export function restartLivesyncRuntime(plugin?: any, settings?: LivesyncSettings): void {
    if (plugin) runtimePlugin = plugin;
    if (runtimeTimer) {
        clearInterval(runtimeTimer);
        runtimeTimer = null;
    }
    stopLivesyncChangesFeed();
    if (runtimeWatcher) {
        try {
            runtimeWatcher.close();
        } catch {
            // ignore
        }
        runtimeWatcher = null;
    }
    const next = settings ? normalizeLivesyncSettings(settings) : currentSettings;
    currentSettings = next;
    runtimeStartedAt = 0;
    if (!next.enabled || next.suspended || !isLivesyncConfigured(next)) return;
    runtimeStartedAt = Date.now();
    if (next.syncIntervalSec > 0) {
        runtimeTimer = setInterval(() => {
            if (!currentSettings.enabled || currentSettings.suspended || runtimeSyncing) return;
            void runLivesyncSync({trigger: "interval"}).catch(() => undefined);
        }, next.syncIntervalSec * 1000);
    }
    startLivesyncWatcher(next);
    startLivesyncChangesFeed(next);
    // 首次自动同步：延迟 3 秒，避开思源启动高峰
    setTimeout(() => {
        if (currentSettings.enabled && !currentSettings.suspended) {
            void runLivesyncSync({trigger: "startup"}).catch(() => undefined);
        }
    }, 3000);
}

export async function initLivesyncRuntime(plugin?: any): Promise<void> {
    if (plugin) runtimePlugin = plugin;
    const settings = await loadLivesyncConfig();
    currentSettings = settings;
    restartLivesyncRuntime(plugin, settings);
}

export function disposeLivesyncRuntime(): void {
    if (runtimeTimer) {
        clearInterval(runtimeTimer);
        runtimeTimer = null;
    }
    stopLivesyncChangesFeed();
    if (runtimeWatcher) {
        try {
            runtimeWatcher.close();
        } catch {
            // ignore
        }
        runtimeWatcher = null;
    }
    runtimeStartedAt = 0;
    runtimePending = false;
}

export async function setLivesyncSuspended(suspended: boolean): Promise<LivesyncSettings> {
    const next = normalizeLivesyncSettings({...currentSettings, suspended: !!suspended});
    return saveLivesyncConfig(next);
}

export async function toggleLivesyncEnabled(): Promise<LivesyncSettings> {
    const next = normalizeLivesyncSettings({...currentSettings, enabled: !currentSettings.enabled, suspended: false});
    const saved = await saveLivesyncConfig(next);
    restartLivesyncRuntime(runtimePlugin, saved);
    return saved;
}

export function getLivesyncRuntimeStatus(): Record<string, any> {
    const feeding = runtimeFeedActive || !!runtimeFeedAbort;
    return {
        enabled: currentSettings.enabled,
        suspended: !!currentSettings.suspended,
        configured: isLivesyncConfigured(currentSettings),
        running: !!runtimeTimer || !!runtimeWatcher || feeding,
        polling: !!runtimeTimer,
        watching: !!runtimeWatcher,
        feeding,
        changesFeedMode: currentSettings.changesFeedMode,
        changesFeedSeq: runtimeFeedLastSeq,
        changesFeedRequests: runtimeFeedRequests,
        changesFeedErrors: runtimeFeedErrors,
        changesFeedLastError: runtimeFeedLastError,
        syncing: runtimeSyncing,
        pending: runtimePending,
        startedAt: runtimeStartedAt,
        lastSyncAt: runtimeLastSyncAt,
        lastError: runtimeLastError,
        lastReport: runtimeLastReport,
        settings: maskLivesyncSettings(currentSettings),
    };
}

export function maskLivesyncSettings(settings: LivesyncSettings): Record<string, any> {
    const maskedHeaders = Object.keys(parseLivesyncCustomHeaders(settings.customHeaders))
        .map(name => `${name}: ***`)
        .join("\n");
    return {
        ...settings,
        customHeaders: maskedHeaders,
        password: settings.password ? "***" : "",
        token: settings.token ? "***" : "",
        passphrase: settings.passphrase ? "***" : "",
    };
}

export async function getLivesyncDiagnostics(): Promise<Record<string, any>> {
    let stateInfo: any = null;
    try {
        const raw = await loadLocalStateJson<LivesyncState>(STATE_FILE);
        stateInfo = raw ? {identity: raw.identity, lastSyncAt: raw.lastSyncAt, docCount: Object.keys(raw.docs || {}).length} : null;
    } catch {
        stateInfo = null;
    }
    const history = await listLivesyncHistory();
    const conflicts = await listLivesyncConflicts();
    const log = await listLivesyncLog(20);
    return {
        runtime: getLivesyncRuntimeStatus(),
        state: stateInfo,
        historyCount: history.length,
        conflicts,
        recentLog: log,
    };
}