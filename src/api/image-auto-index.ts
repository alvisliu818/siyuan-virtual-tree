// 后台自动图片索引：监听思源资源库的新图片，用默认识图模型生成搜索索引。
//
// 为什么同时用目录监听和 assets 表轮询：思源没有稳定的「资源已上传」插件事件，
// 拖入/粘贴/网页摘录/第三方插件上传的落点各不相同。桌面端 Node fs.watch 能立即
// 发现 data/assets 下的新文件；轮询 assets 表 + Node readdir 做兜底。只读 path
// 列/直接 readdir，代价远低于内核 readDir 对 5k 资源要 70s。
//
// 两种运行模式：
//   onlyNew = true  ：只处理本次启用后新出现的图片。首次启用时把当前图片全部
//                     记为基线，不追溯历史；基线落盘，重启后仍能发现关闭期间
//                     新增的图片。
//   onlyNew = false ：补齐资源库里所有还没有 AI 索引的图片（可能一次调用很多）。
//
// 白/黑名单复用 utils/index-filter 的规则语法（/正则/flags、裸正则、普通子串），
// 只作用于自动识图，手动识图不受影响。
import {isImageFile} from "../constants";
import type {EditorConfig} from "../types";
import {compileFilter, isPathIndexable} from "../utils/index-filter";
import {querySQL} from "./file";
import {analyzeImageStructured} from "./ai-vision";
import {loadImageIndexManifest, saveImageAiIndex, upsertImageIndexManifest} from "./image-index";
import {loadModelHub, toAiConfig, visionModel} from "./model-hub";

/** 自动识图基线（只存路径，不含图片内容） */
export const STORAGE_IMAGE_AUTO_BASELINE = "image-auto-index.json";
const BASELINE_VERSION = 2;

const POLL_MS = 10_000;
const START_DELAY_MS = 5_000;
/** 每轮最多处理多少张，避免一次设置后长时间占满接口 */
const MAX_BATCH = 20;
const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 2 * 60_000;
const RETRY_MAX_MS = 30 * 60_000;
/** 多窗口租约：只让一个窗口真正发识图请求，避免同一张图被所有窗口重复计费。 */
const LEADER_KEY = "syfe-image-auto-index-leader";
const LEADER_LEASE_MS = 20_000;
const LEADER_HEARTBEAT_MS = 5_000;
const INSTANCE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export interface ImageAutoIndexConfig {
    enabled: boolean;
    /** 只识别新加入的图片（默认 true） */
    onlyNew: boolean;
    /** 每行一条，留空不限制 */
    whitelist: string;
    /** 每行一条，命中即跳过 */
    blacklist: string;
}

export interface ImageAutoIndexStatus {
    enabled: boolean;
    running: boolean;
    pending: number;
    active: string;
    indexed: number;
    failed: number;
    lastScanAt: number;
    lastError: string;
}

interface Failure {
    attempts: number;
    until: number;
    message: string;
}

interface AutoController {
    plugin: any;
    config: ImageAutoIndexConfig;
    timer?: number;
    /** 多窗口租约心跳 */
    heartbeat?: number;
    leader: boolean;
    /** 桌面端 Node fs.watch；移动端/受限环境没有 */
    watcher?: {close: () => void};
    baselineLoaded: boolean;
    /** 本次启动强制把当前资源库记为基线（刚开启「只识别新图」） */
    forceBaseline: boolean;
    known: Set<string>;
    pending: string[];
    pendingSet: Set<string>;
    processed: Set<string>;
    failures: Map<string, Failure>;
    scanning: boolean;
    draining: boolean;
    active: string;
    indexed: number;
    lastScanAt: number;
    lastError: string;
    missingModelLogged: boolean;
}

let controller: AutoController | null = null;

/** 从插件配置取自动识图设置；老配置缺字段时使用安全默认值。 */
export function imageAutoIndexConfig(config: Partial<EditorConfig> | null | undefined): ImageAutoIndexConfig {
    return {
        enabled: config?.imageAutoIndex === true,
        onlyNew: config?.imageAutoIndexOnlyNew !== false,
        whitelist: String(config?.imageAutoIndexWhitelist || ""),
        blacklist: String(config?.imageAutoIndexBlacklist || ""),
    };
}

export function getImageAutoIndexStatus(): ImageAutoIndexStatus {
    const c = controller;
    return {
        enabled: !!c,
        running: !!c && (c.scanning || c.draining),
        pending: c?.pending.length || 0,
        active: c?.active || "",
        indexed: c?.indexed || 0,
        failed: c?.failures.size || 0,
        lastScanAt: c?.lastScanAt || 0,
        lastError: c?.lastError || "",
    };
}

function startsWithSameConfig(a: ImageAutoIndexConfig, b: ImageAutoIndexConfig): boolean {
    return a.enabled === b.enabled
        && a.onlyNew === b.onlyNew
        && a.whitelist === b.whitelist
        && a.blacklist === b.blacklist;
}

function assetPathOf(row: any): string {
    const raw = String(row?.path || "").trim().replace(/\\/g, "/");
    if (!raw) return "";
    if (raw.startsWith("/data/")) return raw;
    if (raw.startsWith("data/")) return `/${raw}`;
    return `/data/${raw.replace(/^\/+/, "")}`;
}

/** 桌面端直接列 assets 目录：Node readdir 比内核 /api/file/readDir 快几个数量级。 */
function listAssetImagesFromFs(): string[] | null {
    const req = (window as any).require;
    if (typeof req !== "function") return null;
    try {
        const fs = req("fs");
        const path = req("path");
        const ws = String((window as any).siyuan?.config?.system?.workspaceDir || "").replace(/[\\/]+$/, "");
        if (!ws) return null;
        const root = path.join(ws, "data", "assets");
        if (!fs.existsSync(root)) return [];
        const out: string[] = [];
        const walk = (dir: string, prefix: string): void => {
            if (out.length >= 20_000) return;
            const entries = fs.readdirSync(dir, {withFileTypes: true});
            for (const ent of entries) {
                const name = String(ent.name || "");
                if (!name) continue;
                if (ent.isDirectory()) {
                    walk(path.join(dir, name), `${prefix}${name}/`);
                } else if (ent.isFile() && isImageFile(name)) {
                    out.push(`/data/assets/${prefix}${name}`);
                }
            }
        };
        walk(root, "");
        return out;
    } catch {
        return null;
    }
}

/** 把绝对路径转成思源 /data 路径；不在 workspace/data 下返回空。 */
function absoluteToDataPath(filePath: string): string {
    const req = (window as any).require;
    if (typeof req !== "function") return "";
    try {
        const path = req("path");
        const fs = req("fs");
        const ws = String((window as any).siyuan?.config?.system?.workspaceDir || "").replace(/[\\/]+$/, "");
        if (!ws) return "";
        const dataRoot = path.join(ws, "data");
        const abs = path.resolve(filePath);
        const rel = path.relative(dataRoot, abs).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
        // 只处理真实存在的文件，避免 rename 删除事件把不存在的路径塞进队
        if (!fs.existsSync(abs)) return "";
        return `/data/${rel}`;
    } catch {
        return "";
    }
}

/** 监听 assets 目录；轮询仍是兜底，watcher 让新图片几乎立即进入队列。 */
function setupFileWatcher(c: AutoController): void {
    const req = (window as any).require;
    if (typeof req !== "function") return;
    try {
        const fs = req("fs");
        const path = req("path");
        const ws = String((window as any).siyuan?.config?.system?.workspaceDir || "").replace(/[\\/]+$/, "");
        if (!ws) return;
        const root = path.join(ws, "data", "assets");
        if (!fs.existsSync(root)) return;
        const filter = compileFilter(c.config.whitelist, c.config.blacklist);
        // recursive 在 Windows / macOS / Linux(Node 20+)均可用；不支持时 catch 后退回轮询
        const watcher = fs.watch(root, {recursive: true}, (_event: string, filename: string | Buffer) => {
            if (controller !== c || !filename) return;
            const pathText = String(filename);
            if (!pathText) return;
            const full = path.join(root, pathText);
            const dataPath = absoluteToDataPath(full);
            if (!dataPath || !isImageFile(dataPath)) return;
            if (!isPathIndexable(dataPath, false, filter)) return;
            if (c.config.onlyNew && c.known.has(dataPath)) return;
            enqueue(c, [dataPath]);
            // 事件先到、首次扫描还没建基线时，立即让 worker 处理；否则等 tick。
            if (c.leader && c.pending.length && !c.scanning && !c.draining) void drain(c);
        });
        watcher.on?.("error", (e: Error) => {
            c.lastError = e?.message || String(e);
            try { watcher.close(); } catch { /* ignore */ }
            c.watcher = undefined;
        });
        c.watcher = watcher;
    } catch (e) {
        console.warn("[syfe-image-auto] 文件监听不可用，退回轮询:", e);
    }
}

function setEquals(a: Set<string>, b: Set<string>): boolean {
    if (a.size !== b.size) return false;
    for (const item of a) if (!b.has(item)) return false;
    return true;
}

interface Baseline {
    version: number;
    source: "fs" | "sql";
    paths: Set<string>;
}

async function loadBaseline(plugin: any): Promise<Baseline | null> {
    try {
        const raw = await plugin?.loadData?.(STORAGE_IMAGE_AUTO_BASELINE);
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        const list = Array.isArray(parsed?.paths) ? parsed.paths : Array.isArray(parsed) ? parsed : null;
        if (!list) return null;
        return {
            version: Number(parsed?.version || 0),
            source: parsed?.source === "fs" ? "fs" : "sql",
            paths: new Set(list.map((path: unknown) => String(path || "")).filter(Boolean)),
        };
    } catch {
        return null;
    }
}

async function saveBaseline(plugin: any, paths: Set<string>, source: "fs" | "sql"): Promise<void> {
    try {
        await plugin?.saveData?.(STORAGE_IMAGE_AUTO_BASELINE, {
            version: BASELINE_VERSION,
            source,
            paths: Array.from(paths).sort(),
        });
    } catch (e) {
        console.warn("[syfe-image-auto] 保存自动识图基线失败:", e);
    }
}

let leaderStorageUsable: boolean | null = null;

function hasLeaderStorage(): boolean {
    if (leaderStorageUsable !== null) return leaderStorageUsable;
    try {
        const probe = `${LEADER_KEY}-probe`;
        localStorage.setItem(probe, "1");
        localStorage.removeItem(probe);
        leaderStorageUsable = true;
    } catch {
        leaderStorageUsable = false;
    }
    return leaderStorageUsable;
}

function readLeader(): {id: string; ts: number} | null {
    try {
        const raw = localStorage.getItem(LEADER_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed?.id) return null;
        return {id: String(parsed.id), ts: Number(parsed.ts || 0)};
    } catch {
        return null;
    }
}

function writeLeader(): boolean {
    try {
        localStorage.setItem(LEADER_KEY, JSON.stringify({id: INSTANCE_ID, ts: Date.now()}));
        return true;
    } catch {
        return false;
    }
}

function tryAcquireLeader(): boolean {
    // localStorage 不可用时退化为「每个窗口各自运行」，至少功能可用
    if (!hasLeaderStorage()) return true;
    try {
        const current = readLeader();
        if (!current || current.id === INSTANCE_ID || Date.now() - current.ts > LEADER_LEASE_MS) {
            return writeLeader();
        }
        return false;
    } catch {
        return true;
    }
}

function renewLeader(): boolean {
    if (!hasLeaderStorage()) return true;
    const current = readLeader();
    if (current && current.id !== INSTANCE_ID) return false;
    return writeLeader();
}

function releaseLeader(): void {
    if (!hasLeaderStorage()) return;
    try {
        const current = readLeader();
        if (current?.id === INSTANCE_ID) localStorage.removeItem(LEADER_KEY);
    } catch {
        // ignore
    }
}

function enqueue(c: AutoController, paths: Iterable<string>): void {
    const now = Date.now();
    for (const path of paths) {
        if (!path || c.processed.has(path) || c.pendingSet.has(path)) continue;
        const failure = c.failures.get(path);
        if (failure) {
            if (failure.attempts >= MAX_ATTEMPTS || failure.until > now) continue;
            c.failures.delete(path);
        }
        c.pending.push(path);
        c.pendingSet.add(path);
    }
}

function recordFailure(c: AutoController, path: string, message: string): void {
    const prev = c.failures.get(path);
    const attempts = (prev?.attempts || 0) + 1;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, Math.max(0, attempts - 1)));
    c.failures.set(path, {attempts, until: Date.now() + delay, message});
    c.lastError = message;
}

async function scanOnce(c: AutoController): Promise<void> {
    const rows = await querySQL("SELECT path FROM assets LIMIT 20000");
    if (controller !== c) return;
    const sqlImages = (Array.isArray(rows) ? rows : [])
        .map(assetPathOf)
        .filter(path => path && isImageFile(path));
    // 桌面端补上 assets 目录里的未引用图片（SQL assets 表只收录已被文档引用的资源）
    const fsImages = listAssetImagesFromFs();
    const source: "fs" | "sql" = fsImages ? "fs" : "sql";
    const allImages = Array.from(new Set([...sqlImages, ...(fsImages || [])]));
    const filter = compileFilter(c.config.whitelist, c.config.blacklist);
    const matching = allImages.filter(path => isPathIndexable(path, false, filter));
    c.lastScanAt = Date.now();

    if (c.config.onlyNew) {
        if (c.forceBaseline) {
            // 刚在设置里开启「只识别新图」：当前资源库全部算旧图，从这张图之后才算新。
            c.known = new Set(allImages);
            c.baselineLoaded = true;
            c.forceBaseline = false;
            await saveBaseline(c.plugin, c.known, source);
        }
        if (!c.baselineLoaded) {
            const saved = await loadBaseline(c.plugin);
            // 基线版本/扫描来源变化时重新取基线，避免升级后把整库当成新图片。
            const usable = !!saved && saved.version === BASELINE_VERSION && saved.source === source;
            // 第一次启用（没有基线）：当前图片全部视为旧图，只记基线不识别。
            c.known = usable ? saved!.paths : new Set(allImages);
            c.baselineLoaded = true;
            if (!usable) await saveBaseline(c.plugin, c.known, source);
        }
        const fresh = matching.filter(path => !c.known.has(path));
        // 基线始终跟随当前资源库，删掉再重新加入的图片会被视为新图片。
        const nextKnown = new Set(allImages);
        if (!setEquals(c.known, nextKnown)) {
            c.known = nextKnown;
            await saveBaseline(c.plugin, nextKnown, source);
        }
        enqueue(c, fresh);
        // 失败图片在退避到期后重试（基线里已有它，不会被 fresh 再次发现）。
        for (const [path, failure] of c.failures) {
            if (failure.attempts < MAX_ATTEMPTS && failure.until <= Date.now()) enqueue(c, [path]);
        }
    } else {
        const manifest = await loadImageIndexManifest(c.plugin);
        enqueue(c, matching.filter(path => !manifest.has(path)));
    }
}

/** 返回 true 表示队列可以继续；false 表示缺模型，保留队首等待下次重试。 */
async function indexOne(c: AutoController, path: string): Promise<boolean> {
    let model;
    try {
        const hub = await loadModelHub(c.plugin);
        model = visionModel(hub);
    } catch (e) {
        c.lastError = `读取识图模型失败: ${(e as Error)?.message || e}`;
        model = null;
    }
    if (!model) {
        c.lastError = "没有可用的识图模型，请在「AI 模型管理」里设置默认识图模型";
        if (!c.missingModelLogged) {
            c.missingModelLogged = true;
            console.warn("[syfe-image-auto] 自动识图暂停：没有可用的识图模型");
        }
        return false;
    }
    c.missingModelLogged = false;
    c.active = path;
    try {
        const {content} = await analyzeImageStructured(toAiConfig(model), path);
        if (controller !== c) return false;
        if (!content) throw new Error("模型没有返回可解析的 JSON");
        const saved = await saveImageAiIndex(path, content, {
            libVersion: c.plugin?.manifest?.version
                ? `siyuan-virtual-tree@${c.plugin.manifest.version}`
                : "siyuan-virtual-tree",
            provider: model.provider.name,
            model: model.model,
        });
        if (controller !== c) return false;
        try {
            await upsertImageIndexManifest(c.plugin, path, saved.index);
        } catch (e) {
            console.warn("[syfe-image-auto] 写入图片索引清单失败（侧车索引已保存）:", e);
        }
        c.processed.add(path);
        c.failures.delete(path);
        c.indexed++;
        return true;
    } catch (e) {
        if (controller !== c) return false;
        recordFailure(c, path, (e as Error)?.message || String(e));
        return true;
    } finally {
        c.active = "";
    }
}

async function drain(c: AutoController): Promise<void> {
    if (c.draining) return;
    c.draining = true;
    try {
        let count = 0;
        while (controller === c && c.leader && c.config.enabled && c.pending.length && count < MAX_BATCH) {
            const path = c.pending.shift()!;
            c.pendingSet.delete(path);
            count++;
            const canContinue = await indexOne(c, path);
            if (!canContinue) {
                // 缺模型 / 已被停用：把当前图片放回队首，等下一轮
                if (!c.processed.has(path) && !c.failures.has(path)) {
                    c.pending.unshift(path);
                    c.pendingSet.add(path);
                }
                break;
            }
        }
    } finally {
        c.draining = false;
    }
}

async function tick(c: AutoController): Promise<void> {
    if (controller !== c || !c.leader || c.scanning || c.draining) return;
    c.scanning = true;
    try {
        await scanOnce(c);
        if (controller === c && c.pending.length) await drain(c);
    } catch (e) {
        if (controller === c) c.lastError = (e as Error)?.message || String(e);
        console.warn("[syfe-image-auto] 扫描失败:", e);
    } finally {
        if (controller === c) c.scanning = false;
    }
}

export function stopImageAutoIndexer(): void {
    if (!controller) return;
    if (controller.timer !== undefined) window.clearInterval(controller.timer);
    if (controller.heartbeat !== undefined) window.clearInterval(controller.heartbeat);
    try {
        controller.watcher?.close();
    } catch {
        // ignore
    }
    if (controller.leader) releaseLeader();
    controller = null;
}

/**
 * 启动/更新后台自动识图。
 * resetBaseline=true：重新把当前图片作为「旧图」基线（刚开启只识别新图时用）。
 */
export function startImageAutoIndexer(
    plugin: any,
    config: ImageAutoIndexConfig,
    options: {resetBaseline?: boolean} = {},
): void {
    const next = {
        enabled: config.enabled === true,
        onlyNew: config.onlyNew !== false,
        whitelist: String(config.whitelist || ""),
        blacklist: String(config.blacklist || ""),
    };
    if (!next.enabled) {
        stopImageAutoIndexer();
        return;
    }
    if (controller && startsWithSameConfig(controller.config, next) && !options.resetBaseline) {
        controller.plugin = plugin;
        return;
    }
    stopImageAutoIndexer();
    const c: AutoController = {
        plugin,
        config: next,
        timer: undefined,
        heartbeat: undefined,
        leader: tryAcquireLeader(),
        watcher: undefined,
        baselineLoaded: false,
        forceBaseline: options.resetBaseline === true,
        known: new Set<string>(),
        pending: [],
        pendingSet: new Set(),
        processed: new Set(),
        failures: new Map(),
        scanning: false,
        draining: false,
        active: "",
        indexed: 0,
        lastScanAt: 0,
        lastError: "",
        missingModelLogged: false,
    };
    controller = c;
    setupFileWatcher(c);
    // 多窗口只允许一个 leader 真正扫描/发请求；leader 窗口关闭后租约过期，
    // 其他窗口下一次心跳接管。
    c.heartbeat = window.setInterval(() => {
        if (controller !== c) return;
        if (c.leader) {
            if (!renewLeader()) c.leader = false;
            return;
        }
        if (tryAcquireLeader()) {
            c.leader = true;
            c.lastError = "";
            void tick(c);
        }
    }, LEADER_HEARTBEAT_MS);
    c.timer = window.setInterval(() => {
        void tick(c);
    }, POLL_MS);
    window.setTimeout(() => {
        void tick(c);
    }, START_DELAY_MS);
}

export function clearImageAutoIndexCache(): void {
    stopImageAutoIndexer();
}
