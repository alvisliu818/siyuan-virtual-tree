// Obsidian 社区插件市场（从 Obsidian plugin-community 模块迁移的查看/克隆能力）。
//
// 数据源与 Obsidian 官方市场一致：
//   community-plugins.json        id / name / author / description / repo
//   community-plugin-stats.json   downloads / updated
// 目录缓存 7 天，落在插件数据片，不进 config.json；断网时用旧缓存。
// 克隆使用本机 git CLI（execFile，不经 shell），只读地拉取 --depth=1。
import type {Plugin} from "siyuan";
import {cloneGitRepo, isGitLocalAvailable} from "./git-local";
import {getNativeRequire, isNodeModulesAvailable} from "../utils/native-require";

const CATALOG_URL = "https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json";
const STATS_URL = "https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugin-stats.json";
const CATALOG_KEY = "obsidian-community-catalog.json";
const SETTINGS_KEY = "obsidian-community.json";
const CATALOG_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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
    v: 1;
    fetchedAt: number;
    plugins: ObsidianCommunityPlugin[];
}

export interface CommunitySettings {
    cloneDir: string;
}

let memCatalog: ObsidianCommunityPlugin[] | null = null;
let memFetchedAt = 0;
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
        if (data?.v !== 1 || !Array.isArray(data.plugins) || !data.plugins.length) return null;
        return data.plugins.filter((p) =>
            p && typeof p.id === "string" && typeof p.name === "string" && typeof p.repo === "string"
        );
    } catch {
        return null;
    }
}

export async function loadCommunityCatalog(
    plugin: Plugin & { config: any },
    force = false,
    onStatus?: (msg: string) => void,
): Promise<ObsidianCommunityPlugin[]> {
    if (!force && memCatalog && Date.now() - memFetchedAt < CATALOG_TTL_MS) return memCatalog;
    if (loading) return loading;

    loading = (async () => {
        let cached: ObsidianCommunityPlugin[] | null = null;
        let cachedAt = 0;
        try {
            const raw = await plugin.loadData(CATALOG_KEY);
            const data: CatalogFile | null = typeof raw === "string" ? JSON.parse(raw) : raw;
            cached = parseCache(raw);
            cachedAt = Number(data?.fetchedAt) || 0;
        } catch {
            // 旧缓存坏了就当没有
        }
        if (!force && cached && Date.now() - cachedAt < CATALOG_TTL_MS) {
            memCatalog = cached;
            memFetchedAt = cachedAt;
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
            await plugin.saveData(CATALOG_KEY, {v: 1, fetchedAt, plugins} satisfies CatalogFile);
            return plugins;
        } catch (e) {
            if (cached?.length) {
                memCatalog = cached;
                memFetchedAt = cachedAt;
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
        if (data && typeof data.cloneDir === "string") return {cloneDir: data.cloneDir};
    } catch {
        // fallthrough
    }
    return {cloneDir: defaultCloneDir()};
}

export async function saveCommunitySettings(plugin: Plugin, settings: CommunitySettings): Promise<void> {
    await plugin.saveData(SETTINGS_KEY, settings);
}

export interface CloneResult {
    dir: string;
    already: boolean;
}

export async function cloneCommunityPlugin(
    plugin: Plugin,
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
