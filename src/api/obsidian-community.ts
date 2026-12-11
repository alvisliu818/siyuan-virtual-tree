// Obsidian 社区插件市场（从 Obsidian plugin-community 模块迁移的查看/克隆能力）。
//
// 数据源与 Obsidian 官方市场一致：
//   community-plugins.json        id / name / author / description / repo
//   community-plugin-stats.json   downloads / updated
// 目录缓存 7 天，落在插件数据片，不进 config.json；断网时用旧缓存。
// 克隆使用本机 git CLI（execFile，不经 shell），只读地拉取 --depth=1。
import type {Plugin} from "siyuan";
import {cloneGitRepo, isGitLocalAvailable, pullGitRepo} from "./git-local";
import {getNativeRequire, isNodeModulesAvailable} from "../utils/native-require";

const CATALOG_URL = "https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json";
const STATS_URL = "https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugin-stats.json";
const CATALOG_KEY = "obsidian-community-catalog.json";
const SETTINGS_KEY = "obsidian-community.json";
const CATALOG_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// v1 的旧缓存可能没有 description；升到 v2 后首次打开会重新拉取一次。
const CATALOG_VERSION = 2;

export interface ObsidianCommunityPlugin {
    id: string;
    name: string;
    author: string;
    description: string;
    repo: string;
    downloads?: number;
    updated?: number;
}

interface CatalogFile {
    v: 1 | 2;
    fetchedAt: number;
    plugins: ObsidianCommunityPlugin[];
}

export interface CommunityReview {
    /** 文字备注；空 = 无 */
    note?: string;
    /** 标签（保序去重；UI 不改大小写） */
    tags?: string[];
    updatedAt?: number;
}

export interface CommunitySettings {
    cloneDir: string;
    /** 克隆后「复制」按钮的模板：{dir}/{repo}/{name}/{id} */
    template: string;
    /** 当前标签筛选；空 = 不过滤 */
    activeTag?: string;
    reviews: Record<string, CommunityReview>;
}

export const DEFAULT_TEMPLATE = "{dir}";
const NOTE_MAX = 2000;
const TAG_MAX = 24;

let memCatalog: ObsidianCommunityPlugin[] | null = null;
let memFetchedAt = 0;
let memCatalogVersion = 0;
let loading: Promise<ObsidianCommunityPlugin[]> | null = null;

function normRepo(value: string): string {
    const s = String(value || "").trim();
    const m = /github\.com\/([^/]+)\/([^/?#]+)/i.exec(s);
    const repo = m ? `${m[1]}/${m[2]}` : s.split(/[?#]/)[0];
    return repo.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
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

function mergeStats(plugins: ObsidianCommunityPlugin[], stats: any): ObsidianCommunityPlugin[] {
    if (!stats || typeof stats !== "object") return plugins;
    for (const p of plugins) {
        const s = stats[p.id];
        if (!s || typeof s !== "object") continue;
        if (typeof s.downloads === "number") p.downloads = s.downloads;
        if (typeof s.updated === "number") p.updated = s.updated;
    }
    return plugins;
}

function parseCache(raw: any): ObsidianCommunityPlugin[] | null {
    if (!raw) return null;
    try {
        const data: CatalogFile = typeof raw === "string" ? JSON.parse(raw) : raw;
        if ((data?.v !== 1 && data?.v !== CATALOG_VERSION) || !Array.isArray(data.plugins) || !data.plugins.length) return null;
        return data.plugins
            .filter((p) =>
                p && typeof p.id === "string" && typeof p.name === "string" && typeof p.repo === "string"
            )
            .map((p) => ({...p, description: String((p as any).description || "")}));
    } catch {
        return null;
    }
}

export async function loadCommunityCatalog(
    plugin: Plugin & { config: any },
    force = false,
    onStatus?: (msg: string) => void,
): Promise<ObsidianCommunityPlugin[]> {
    if (!force && memCatalog && memCatalogVersion === CATALOG_VERSION && Date.now() - memFetchedAt < CATALOG_TTL_MS) return memCatalog;
    if (loading) return loading;

    loading = (async () => {
        let cached: ObsidianCommunityPlugin[] | null = null;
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
        // v1 缓存可能是旧版本写入的，没有 description，不能直接当作新缓存。
        if (!force && cacheVersion === CATALOG_VERSION && cached && Date.now() - cachedAt < CATALOG_TTL_MS) {
            memCatalog = cached;
            memFetchedAt = cachedAt;
            memCatalogVersion = CATALOG_VERSION;
            return cached;
        }
        onStatus?.("正在拉取官方社区插件目录…");
        try {
            const [catalogRaw, statsRaw] = await Promise.all([
                fetchJSON(CATALOG_URL),
                fetchJSON(STATS_URL).catch(() => null),
            ]);
            if (!Array.isArray(catalogRaw) || !catalogRaw.length) throw new Error("官方目录为空");
            const plugins: ObsidianCommunityPlugin[] = catalogRaw
                .filter((e: any) => e && typeof e.id === "string" && typeof e.name === "string")
                .map((e: any) => ({
                    id: e.id,
                    name: e.name,
                    author: String(e.author || ""),
                    description: String(e.description || ""),
                    repo: normRepo(String(e.repo || "")),
                    ...(typeof e.downloads === "number" ? {downloads: e.downloads} : {}),
                    ...(typeof e.updated === "number" ? {updated: e.updated} : {}),
                }))
                .filter((e) => !!e.repo);
            mergeStats(plugins, statsRaw);
            const fetchedAt = Date.now();
            memCatalog = plugins;
            memFetchedAt = fetchedAt;
            memCatalogVersion = CATALOG_VERSION;
            await plugin.saveData(CATALOG_KEY, {v: CATALOG_VERSION, fetchedAt, plugins} satisfies CatalogFile);
            return plugins;
        } catch (e) {
            if (cached?.length) {
                memCatalog = cached;
                memFetchedAt = cachedAt;
                memCatalogVersion = cacheVersion;
                onStatus?.(`拉取失败，使用 ${cachedAt ? new Date(cachedAt).toLocaleDateString() : "旧"} 缓存`);
                return cached;
            }
            throw new Error(`拉取 Obsidian 社区插件目录失败: ${(e as Error)?.message || e}`);
        }
    })().finally(() => {
        loading = null;
    });
    return loading;
}

export function defaultCloneDir(): string {
    if (!isNodeModulesAvailable()) return "";
    try {
        const req = getNativeRequire()!;
        const os = req("os");
        const path = req("path");
        return path.join(os.homedir(), "obsidian-plugins");
    } catch {
        return "";
    }
}

export async function loadCommunitySettings(plugin: Plugin): Promise<CommunitySettings> {
    try {
        const raw = await plugin.loadData(SETTINGS_KEY);
        const data = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (data && typeof data === "object") {
            return {
                cloneDir: typeof data.cloneDir === "string" ? data.cloneDir : defaultCloneDir(),
                template: typeof data.template === "string" && data.template.trim() ? data.template.trim() : DEFAULT_TEMPLATE,
                activeTag: typeof data.activeTag === "string" && data.activeTag ? data.activeTag : undefined,
                reviews: data.reviews && typeof data.reviews === "object" ? data.reviews : {},
            };
        }
    } catch {
        // fallthrough
    }
    return {cloneDir: defaultCloneDir(), template: DEFAULT_TEMPLATE, reviews: {}};
}

export async function saveCommunitySettings(plugin: Plugin, settings: CommunitySettings): Promise<void> {
    await plugin.saveData(SETTINGS_KEY, settings);
}

export interface CloneResult {
    dir: string;
    already: boolean;
}

/** 把标签规范成单行、去首尾空白、限长；空串表示无效。 */
export function normalizeCommunityTag(value: string): string {
    return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, TAG_MAX);
}

/** 备注写入（空备注且无标签时删除该条，避免 reviews 膨胀）。 */
export function setCommunityNote(settings: CommunitySettings, id: string, note: string): void {
    const text = String(note ?? "").replace(/\r\n/g, "\n").slice(0, NOTE_MAX);
    const rec: CommunityReview = {...(settings.reviews[id] || {})};
    if (text.trim()) rec.note = text;
    else delete rec.note;
    if (!rec.note && !rec.tags?.length) delete settings.reviews[id];
    else {
        rec.updatedAt = Date.now();
        settings.reviews[id] = rec;
    }
}

export function addCommunityTag(settings: CommunitySettings, id: string, tag: string): string | null {
    const clean = normalizeCommunityTag(tag);
    if (!clean) return null;
    const rec: CommunityReview = {...(settings.reviews[id] || {})};
    const tags = rec.tags ? [...rec.tags] : [];
    if (!tags.some((t) => t.toLowerCase() === clean.toLowerCase())) tags.push(clean);
    rec.tags = tags;
    rec.updatedAt = Date.now();
    settings.reviews[id] = rec;
    return clean;
}

export function removeCommunityTag(settings: CommunitySettings, id: string, tag: string): void {
    const rec = settings.reviews[id];
    if (!rec?.tags) return;
    const tags = rec.tags.filter((t) => t !== tag);
    if (tags.length) rec.tags = tags;
    else delete rec.tags;
    if (!rec.note && !rec.tags?.length) delete settings.reviews[id];
    else {
        rec.updatedAt = Date.now();
        settings.reviews[id] = rec;
    }
    if (settings.activeTag && !allCommunityTags(settings).includes(settings.activeTag)) {
        settings.activeTag = undefined;
    }
}

/** 全部标签，按使用次数降序，同频按名称排序。 */
export function allCommunityTags(settings: CommunitySettings): string[] {
    const count = new Map<string, number>();
    for (const rec of Object.values(settings.reviews)) {
        for (const tag of rec.tags || []) count.set(tag, (count.get(tag) || 0) + 1);
    }
    return [...count.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))
        .map(([tag]) => tag);
}

/** 克隆目标目录：<cloneDir>/<repoName>；无法计算时返回空串。 */
export function communityCloneTarget(cloneDir: string, entry: ObsidianCommunityPlugin): string {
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

/** 目录里已有 .git 才视为已克隆；只存在同名目录不算。 */
export function isCommunityPluginCloned(dir: string): boolean {
    if (!dir || !isNodeModulesAvailable()) return false;
    try {
        const req = getNativeRequire()!;
        const fs = req("fs");
        const pathMod = req("path");
        return fs.existsSync(pathMod.join(dir, ".git"));
    } catch {
        return false;
    }
}

/** 渲染「复制」模板；未知占位符原样保留。 */
export function renderCommunityTemplate(
    template: string,
    entry: ObsidianCommunityPlugin,
    dir: string,
): string {
    const repo = normRepo(entry.repo);
    const name = repo.split("/")[1] || repo;
    return String(template || DEFAULT_TEMPLATE)
        .replace(/\{dir\}/g, dir)
        .replace(/\{repo\}/g, repo)
        .replace(/\{name\}/g, name)
        .replace(/\{id\}/g, entry.id);
}

export async function cloneCommunityPlugin(
    entry: ObsidianCommunityPlugin,
    cloneDir: string,
): Promise<CloneResult> {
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

/** 快进更新已克隆的社区插件源码。 */
export async function updateCommunityClone(dir: string): Promise<void> {
    if (!isCommunityPluginCloned(dir)) throw new Error(`不是 Git 仓库: ${dir}`);
    if (!(await isGitLocalAvailable())) throw new Error("找不到 git 命令，请安装 Git 并加入 PATH");
    await pullGitRepo(dir);
}

/** 打开克隆目录（系统资源管理器）。 */
export async function openCloneDir(dir: string): Promise<void> {
    const {openWithExternalApp} = await import("../utils/external-app");
    await openWithExternalApp(dir);
}

export function formatDownloads(n: number | undefined): string {
    if (typeof n !== "number" || !Number.isFinite(n)) return "—";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
}

export function formatUpdated(ts: number | undefined): string {
    if (!ts || !Number.isFinite(ts)) return "—";
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
