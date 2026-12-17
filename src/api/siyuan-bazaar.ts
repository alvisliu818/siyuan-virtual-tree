// 思源集市（Community Bazaar）插件目录：浏览/搜索/克隆源码。
//
// 数据源为思源官方集市索引 stage/plugins.json（GitHub Actions 每次构建更新）：
//   repos[].package.name/displayName/description/author/version/keywords/url + stars/updated/installSize
// 目录缓存 7 天，落在插件数据片，不进 config.json；断网时用旧缓存。
// 克隆复用本机 git CLI（只读 --depth 1），与 Obsidian 社区插件市场共享同一套体验。
import type {Plugin} from "siyuan";
import {cloneGitRepo, isGitLocalAvailable, pullGitRepo} from "./git-local";
import {getNativeRequire, isNodeModulesAvailable} from "../utils/native-require";
import {
    CommunitySettings,
    DEFAULT_TEMPLATE,
    renderCommunityTemplate,
    isCommunityPluginCloned,
    type CloneResult,
} from "./obsidian-community";

const CATALOG_URLS = [
    "https://cdn.jsdelivr.net/gh/siyuan-note/bazaar@main/stage/plugins.json",
    "https://raw.githubusercontent.com/siyuan-note/bazaar/main/stage/plugins.json",
];
const CATALOG_KEY = "siyuan-bazaar-catalog.json";
const SETTINGS_KEY = "siyuan-bazaar.json";
const CATALOG_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CATALOG_VERSION = 1;

export interface SiYuanBazaarPlugin {
    id: string;
    name: string;
    author: string;
    description: string;
    repo: string;
    version: string;
    keywords: string[];
    url: string;
    stars?: number;
    updated?: number;
    installSize?: number;
    minAppVersion?: string;
}

interface CatalogFile {
    v: 1;
    fetchedAt: number;
    plugins: SiYuanBazaarPlugin[];
}

let memCatalog: SiYuanBazaarPlugin[] | null = null;
let memFetchedAt = 0;
let loading: Promise<SiYuanBazaarPlugin[]> | null = null;

function normRepo(value: string): string {
    const s = String(value || "").trim();
    const m = /github\.com\/([^/]+)\/([^/?#]+)/i.exec(s);
    const repo = m ? `${m[1]}/${m[2]}` : s.split(/[?#]/)[0];
    return repo.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
}

function localized(value: any, lang = "zh_CN"): string {
    if (!value) return "";
    if (typeof value === "string") return value;
    if (typeof value === "object") {
        return String(value[lang] ?? value.zh_CN ?? value["zh-CN"] ?? value.default ?? "");
    }
    return "";
}

function decodeEntities(value: string): string {
    return String(value || "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, "\"")
        .replace(/&#39;/g, "'");
}

function parseEntry(raw: any): SiYuanBazaarPlugin | null {
    if (!raw || typeof raw !== "object") return null;
    const pkg = raw.package || raw;
    const name = String(pkg.name || "").trim();
    const display = localized(pkg.displayName) || localized(pkg.displayName, "default") || name;
    const desc = decodeEntities(localized(pkg.description) || localized(pkg.description, "default"));
    const repo = normRepo(String(pkg.url || raw.url || ""));
    if (!name || !repo) return null;
    const updatedRaw = raw.updated ? Date.parse(String(raw.updated)) : NaN;
    const updated = Number.isFinite(updatedRaw) ? updatedRaw : Number(raw.updated) || undefined;
    const keywords = Array.isArray(pkg.keywords)
        ? pkg.keywords.map((k: any) => String(k || "").trim()).filter(Boolean)
        : [];
    return {
        id: name,
        name: display,
        author: String(pkg.author || ""),
        description: desc,
        repo,
        version: String(pkg.version || ""),
        keywords,
        url: String(pkg.url || `https://github.com/${repo}`),
        ...(typeof raw.stars === "number" ? {stars: raw.stars} : {}),
        ...(updated ? {updated} : {}),
        ...(typeof raw.installSize === "number" ? {installSize: raw.installSize} : {}),
        ...(pkg.minAppVersion ? {minAppVersion: String(pkg.minAppVersion)} : {}),
    };
}

function parseCache(raw: any): SiYuanBazaarPlugin[] | null {
    if (!raw) return null;
    try {
        const data: CatalogFile = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (data?.v !== CATALOG_VERSION || !Array.isArray(data.plugins) || !data.plugins.length) return null;
        return data.plugins.filter((p) => p && typeof p.id === "string" && typeof p.name === "string" && typeof p.repo === "string");
    } catch {
        return null;
    }
}

async function fetchJSON(url: string, timeout = 45_000): Promise<any> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
        const res = await fetch(url, {cache: "no-store", signal: ctl.signal});
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

export async function loadBazaarCatalog(
    plugin: Plugin & {config: any},
    force = false,
    onStatus?: (msg: string) => void,
): Promise<SiYuanBazaarPlugin[]> {
    if (!force && memCatalog && Date.now() - memFetchedAt < CATALOG_TTL_MS) return memCatalog;
    if (loading) return loading;

    loading = (async () => {
        let cached: SiYuanBazaarPlugin[] | null = null;
        let cachedAt = 0;
        let cacheVersion = 0;
        try {
            const raw = await plugin.loadData(CATALOG_KEY);
            const data: CatalogFile | null = typeof raw === "string" ? JSON.parse(raw) : raw;
            cached = parseCache(data);
            cachedAt = Number(data?.fetchedAt) || 0;
            cacheVersion = Number(data?.v) || 0;
        } catch {
            // 旧缓存坏了就当没有
        }
        if (!force && cacheVersion === CATALOG_VERSION && cached && Date.now() - cachedAt < CATALOG_TTL_MS) {
            memCatalog = cached;
            memFetchedAt = cachedAt;
            return cached;
        }
        onStatus?.("正在拉取思源集市目录…");
        try {
            let raw: any = null;
            let lastErr: any = null;
            for (const url of CATALOG_URLS) {
                try {
                    raw = await fetchJSON(url, 25_000);
                    if (raw) break;
                } catch (err) {
                    lastErr = err;
                }
            }
            if (!raw) throw lastErr || new Error("无法获取索引");
            const repos = Array.isArray(raw?.repos) ? raw.repos : Array.isArray(raw) ? raw : [];
            const plugins = repos.map(parseEntry).filter((p: SiYuanBazaarPlugin | null): p is SiYuanBazaarPlugin => !!p);
            if (!plugins.length) throw new Error("思源集市目录为空");
            const fetchedAt = Date.now();
            memCatalog = plugins;
            memFetchedAt = fetchedAt;
            await plugin.saveData(CATALOG_KEY, {v: CATALOG_VERSION, fetchedAt, plugins} satisfies CatalogFile);
            return plugins;
        } catch (e) {
            if (cached?.length) {
                memCatalog = cached;
                memFetchedAt = cachedAt;
                onStatus?.(`拉取失败，使用 ${cachedAt ? new Date(cachedAt).toLocaleDateString() : "旧"} 缓存`);
                return cached;
            }
            throw new Error(`拉取思源集市目录失败: ${(e as Error)?.message || e}`);
        }
    })().finally(() => {
        loading = null;
    });
    return loading;
}

export function defaultBazaarCloneDir(): string {
    if (!isNodeModulesAvailable()) return "";
    try {
        const req = getNativeRequire()!;
        const os = req("os");
        const path = req("path");
        return path.join(os.homedir(), "siyuan-plugins");
    } catch {
        return "";
    }
}

export async function loadBazaarSettings(plugin: Plugin): Promise<CommunitySettings> {
    try {
        const raw = await plugin.loadData(SETTINGS_KEY);
        const data = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (data && typeof data === "object") {
            return {
                cloneDir: typeof data.cloneDir === "string" ? data.cloneDir : defaultBazaarCloneDir(),
                template: typeof data.template === "string" && data.template.trim() ? data.template.trim() : DEFAULT_TEMPLATE,
                activeTag: typeof data.activeTag === "string" && data.activeTag ? data.activeTag : undefined,
                reviews: data.reviews && typeof data.reviews === "object" ? data.reviews : {},
            };
        }
    } catch {
        // fallthrough
    }
    return {cloneDir: defaultBazaarCloneDir(), template: DEFAULT_TEMPLATE, reviews: {}};
}

export async function saveBazaarSettings(plugin: Plugin, settings: CommunitySettings): Promise<void> {
    await plugin.saveData(SETTINGS_KEY, settings);
}

export function bazaarCloneTarget(cloneDir: string, entry: {repo: string}): string {
    const root = String(cloneDir || "").trim();
    const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(normRepo(entry.repo));
    if (!root || !m || !isNodeModulesAvailable()) return "";
    try {
        const pathMod = getNativeRequire()!("path");
        return pathMod.join(root, m[2]);
    } catch {
        return "";
    }
}

export function isBazaarPluginCloned(dir: string): boolean {
    return isCommunityPluginCloned(dir);
}

export function renderBazaarTemplate(template: string, entry: {repo: string; id: string}, dir: string): string {
    return renderCommunityTemplate(template, entry as any, dir);
}

export async function cloneBazaarPlugin(entry: {repo: string}, cloneDir: string): Promise<CloneResult> {
    const repo = normRepo(entry.repo);
    const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repo);
    if (!m) throw new Error(`仓库地址不合法: ${entry.repo}`);
    const root = String(cloneDir || "").trim();
    if (!root) throw new Error("请先设置克隆目录");
    if (!isNodeModulesAvailable()) throw new Error("克隆源码需要思源桌面端");
    if (!(await isGitLocalAvailable())) throw new Error("找不到 git 命令，请安装 Git 并加入 PATH");

    const req = getNativeRequire()!;
    const fs = req("fs");
    const pathMod = req("path");
    const dest = pathMod.join(root, m[2]);
    if (fs.existsSync(dest)) return {dir: dest, already: true};
    await cloneGitRepo(`https://github.com/${repo}.git`, dest);
    return {dir: dest, already: false};
}

export async function updateBazaarClone(dir: string): Promise<void> {
    if (!isBazaarPluginCloned(dir)) throw new Error(`不是 Git 仓库: ${dir}`);
    if (!(await isGitLocalAvailable())) throw new Error("找不到 git 命令，请安装 Git 并加入 PATH");
    await pullGitRepo(dir);
}

export function formatSize(bytes: number | undefined): string {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "—";
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
}