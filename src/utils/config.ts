import {EditorConfig, DEFAULT_CONFIG, CustomMenuItem} from "../types";
import {STORAGE_CONFIG} from "../constants";
import type {Plugin} from "siyuan";
import {compileFilter, IndexFilter, isPathIndexable} from "./index-filter";
import {normalizeSyncProfiles, normalizeSyncScope, resolveSyncProfile} from "./sync-scope";

// 内存里的配置缓存:供**无 plugin 参数**的深层模块读取设置
// (如 components/file-tree.ts 的导入流程,拿不到 plugin 实例)
let configCache: EditorConfig | null = null;

export function isImportMdSourceAssetEnabled(): boolean {
    return configCache?.importMdSourceAsset === true;
}

// 删除 Markdown 笔记后是否询问清理独占附件(默认开)
export function isDeleteCleanupEnabled(): boolean {
    return configCache?.deleteCleanup !== false;
}

// 重命名/删除处理器的路径范围过滤(include 留空=全部，exclude 优先；支持子串 / 正则 / 逗号换行分隔)
let renameDeleteScopeCache: {include: string; exclude: string; rules: IndexFilter} | null = null;

function splitScopeRules(raw: string): string {
    return String(raw || "").split(/[\n,，;；]+/).map(s => s.trim()).filter(Boolean).join("\n");
}

export function getRenameDeleteScopeFilter(): IndexFilter {
    const include = configCache?.renameDeleteScopeInclude ?? DEFAULT_CONFIG.renameDeleteScopeInclude ?? "";
    const exclude = configCache?.renameDeleteScopeExclude ?? DEFAULT_CONFIG.renameDeleteScopeExclude ?? "";
    if (!renameDeleteScopeCache || renameDeleteScopeCache.include !== include || renameDeleteScopeCache.exclude !== exclude) {
        renameDeleteScopeCache = {
            include,
            exclude,
            rules: compileFilter(splitScopeRules(include), splitScopeRules(exclude)),
        };
    }
    return renameDeleteScopeCache.rules;
}

/** 路径是否在重命名/删除处理器的范围之外（插件对范围内路径才更新引用/清理附件） */
export function isRenameDeletePathIgnored(path: string): boolean {
    const clean = String(path || "").replace(/\\/g, "/").trim();
    if (!clean) return false;
    return !isPathIndexable(clean, false, getRenameDeleteScopeFilter());
}

function splitConfigList(raw: string): string[] {
    const out: string[] = [];
    for (const part of String(raw || "").split(/[\n,，;；]+/)) {
        const v = part.trim().toLowerCase();
        if (v && !out.includes(v)) out.push(v);
    }
    return out;
}

/** 删除清理中按附件对待的 Markdown 结尾（默认 .excalidraw.md） */
export function getDeleteCleanupAttachmentEndings(): string[] {
    const raw = configCache?.deleteCleanupAttachmentEndings ?? DEFAULT_CONFIG.deleteCleanupAttachmentEndings ?? "";
    return splitConfigList(raw).map(s => s.replace(/^\*+/, "")).map(s => (s.startsWith(".") ? s : "." + s));
}

/** 删除清理中 frontmatter 含这些属性名时按附件对待（默认 excalidraw-plugin） */
export function getDeleteCleanupAttachmentProperties(): string[] {
    const raw = configCache?.deleteCleanupAttachmentProperties ?? DEFAULT_CONFIG.deleteCleanupAttachmentProperties ?? "";
    return splitConfigList(raw);
}

/** time-machine：git 可执行文件覆盖值；空 = 目标原有自动探测（PATH / 注册表 / 常见目录） */
export function getTimeMachineGitPath(): string {
    return String(configCache?.timeMachineGitPath ?? DEFAULT_CONFIG.timeMachineGitPath ?? "").trim();
}

/** time-machine：已忽略的冲突副本路径列表 */
export function getIgnoredConflicts(): string[] {
    const raw = configCache?.timeMachineIgnoredConflicts;
    if (!Array.isArray(raw)) return [];
    return raw.filter(p => typeof p === "string" && p.trim()).map(p => p.trim());
}

/** 保存当前配置，同时更新内存缓存（忽略冲突等即时操作复用） */
export async function persistConfig(plugin: Plugin, patch: Partial<EditorConfig>): Promise<EditorConfig> {
    const current = configCache || {...DEFAULT_CONFIG};
    const next: EditorConfig = {...current, ...(patch as any)};
    await saveConfig(plugin, next);
    return next;
}

/** time-machine：把冲突副本加入忽略列表（持久化到主配置） */
export async function addIgnoredConflict(plugin: Plugin, path: string): Promise<string[]> {
    const clean = String(path || "").trim();
    if (!clean) return getIgnoredConflicts();
    const next = [...new Set([...getIgnoredConflicts(), clean])];
    const cfg = {...((plugin as any)?.config || configCache || DEFAULT_CONFIG), timeMachineIgnoredConflicts: next};
    if (plugin) (plugin as any).config = cfg;
    await saveConfig(plugin, cfg);
    return next;
}

/** time-machine：从忽略列表移出冲突副本（恢复显示） */
export async function removeIgnoredConflict(plugin: Plugin, path: string): Promise<string[]> {
    const clean = String(path || "").trim();
    const next = getIgnoredConflicts().filter(p => p !== clean);
    const cfg = {...((plugin as any)?.config || configCache || DEFAULT_CONFIG), timeMachineIgnoredConflicts: next};
    if (plugin) (plugin as any).config = cfg;
    await saveConfig(plugin, cfg);
    return next;
}

/** 是否为空文件夹处理行为（advanced-rename-and-delete-handler 的 EmptyFolderBehavior） */
export function getEmptyFolderBehavior(): "keep" | "delete" | "delete-with-parents" {
    const v = configCache?.emptyFolderBehavior ?? DEFAULT_CONFIG.emptyFolderBehavior;
    return v === "keep" || v === "delete" || v === "delete-with-parents" ? v : "delete-with-parents";
}

/** 空文件夹处理是否包含笔记自身所在目录（默认开，保持本插件原有行为） */
export function shouldDeleteEmptyNoteFolders(): boolean {
    return configCache?.deleteEmptyNoteFolders !== false;
}

/** 重命名/移动笔记时是否让独占附件跟随到新附件目录（默认开） */
export function shouldRenameAttachmentFolder(): boolean {
    return configCache?.shouldRenameAttachmentFolder !== false;
}

/** 重命名/移动笔记时是否同步重命名随迁附件文件（默认关） */
export function shouldRenameAttachmentFiles(): boolean {
    return configCache?.shouldRenameAttachmentFiles === true;
}

/** 重命名笔记时是否同步更新链接显示文字（与旧文件名/去扩展名相同的部分；默认开） */
export function shouldUpdateFileNameAliases(): boolean {
    return configCache?.shouldUpdateFileNameAliases !== false;
}

/** 随迁附件撞名时是否把目标同名文件移入回收站并替换（默认关=自动加后缀） */
export function shouldDeleteConflictingAttachments(): boolean {
    return configCache?.shouldDeleteConflictingAttachments === true;
}

/** 是否把删除后仍被其他笔记引用的共享附件转交给仍在引用它的笔记 */
export function shouldRescueSharedAttachments(): boolean {
    return configCache?.shouldRescueSharedAttachments === true;
}

/** 共享附件多个候选、优先级列表无法选出唯一赢家时的处理方式 */
export function getRescueSharedAttachmentMode(): "prompt" | "skip" {
    return configCache?.rescueSharedAttachmentMode === "skip" ? "skip" : "prompt";
}

/** Draw.io 导出 PNG 的倍率（1–4，默认 2） */
export function getDrawioPngExportScale(): number {
    const raw = Number(configCache?.drawioPngExportScale ?? DEFAULT_CONFIG.drawioPngExportScale ?? 2);
    return Math.max(1, Math.min(4, Math.round(Number.isFinite(raw) ? raw : 2)));
}

/** Draw.io 编辑器来源（参考 Obsidian Drawio 设置：Online / Custom URL；离线内置 webapp 未随包分发） */
export function getDrawioEditorSource(): "online" | "custom" {
    return configCache?.drawioEditorSource === "custom" ? "custom" : "online";
}

/** 自定义 Draw.io 嵌入地址（仅接受 http/https，非法或留空时回退在线 embed.diagrams.net） */
export function getDrawioCustomUrl(): string {
    return String(configCache?.drawioCustomUrl ?? "").trim();
}

/** 当前实际使用的 Draw.io 嵌入基础地址 */
export function getDrawioEmbedBaseUrl(): string {
    if (getDrawioEditorSource() === "custom") {
        const custom = getDrawioCustomUrl();
        if (custom) {
            try {
                const u = new URL(custom);
                if (u.protocol === "https:" || u.protocol === "http:") return custom;
            } catch {
                // 非法地址回退在线源
            }
        }
    }
    return "https://embed.diagrams.net/";
}

/** 思源当前是否为深色主题（body/html 的 theme-dark 或 data-theme-mode=dark） */
export function isSiyuanDarkTheme(): boolean {
    if (typeof document === "undefined") return false;
    const body = document.body;
    const html = document.documentElement;
    return !!body?.classList.contains("theme-dark")
        || body?.getAttribute("data-theme-mode") === "dark"
        || !!html?.classList.contains("theme-dark")
        || html?.getAttribute("data-theme-mode") === "dark";
}

/** Draw.io 是否应使用深色界面 */
export function shouldDrawioUseDarkTheme(): boolean {
    return configCache?.drawioFollowTheme !== false && isSiyuanDarkTheme();
}

/** Draw.io 编辑器是否显示形状库 */
export function shouldDrawioShowLibraries(): boolean {
    return configCache?.drawioShowLibraries !== false;
}

/** Draw.io 预览对齐方式 */
export function getDrawioPreviewAlignment(): "center" | "left" {
    return configCache?.drawioPreviewAlignment === "left" ? "left" : "center";
}

/** .drawio/.dio/.drawio.svg/.drawio.png 文件页签是否默认以只读预览打开 */
export function getDrawioReadonlyFileView(): boolean {
    return configCache?.drawioReadonlyFileView === true;
}

/** 预览器/内嵌的「编辑」按钮动作 */
export function getDrawioEditButtonAction(): "editor" | "defaultApp" {
    return configCache?.drawioEditButtonAction === "defaultApp" ? "defaultApp" : "editor";
}

/** 点击 Draw.io 内嵌预览图时的动作（兼容旧值 viewer） */
export function getDrawioPreviewClickAction(): "editor" | "defaultApp" | "viewer" | "none" {
    const v = configCache?.drawioPreviewClickAction;
    return v === "defaultApp" || v === "viewer" || v === "none" ? v : "editor";
}

/** 组装 Draw.io embed URL（embed/proto/spin/configure、形状库、深色主题） */
export function buildDrawioEmbedUrl(): string {
    const base = getDrawioEmbedBaseUrl();
    const params = new URLSearchParams({
        embed: "1",
        proto: "json",
        spin: "1",
        configure: "1",
        noSaveBtn: "0",
        noExitBtn: "1",
        lang: "zh",
    });
    try {
        const u = new URL(base);
        u.searchParams.set("embed", "1");
        u.searchParams.set("proto", "json");
        u.searchParams.set("spin", "1");
        u.searchParams.set("configure", "1");
        if (!u.searchParams.has("noSaveBtn")) u.searchParams.set("noSaveBtn", "0");
        if (!u.searchParams.has("noExitBtn")) u.searchParams.set("noExitBtn", "1");
        if (!u.searchParams.has("lang")) u.searchParams.set("lang", "zh");
        if (shouldDrawioShowLibraries()) u.searchParams.set("libraries", "1");
        else u.searchParams.delete("libraries");
        if (shouldDrawioUseDarkTheme()) u.searchParams.set("dark", "1");
        else u.searchParams.delete("dark");
        return u.toString();
    } catch {
        const query = params.toString();
        return `${base}${base.includes("?") ? "&" : "?"}${query}`;
    }
}

/** 共享附件转交用的笔记优先级条目（每行一条，去掉空行） */
export function getNotePriorities(): string[] {
    const raw = configCache?.notePriorities ?? DEFAULT_CONFIG.notePriorities ?? "";
    return String(raw || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

/** 判断 Markdown 文本的 YAML frontmatter 是否含给定属性名之一 */
export function frontmatterHasAnyProperty(content: string, properties: string[]): boolean {
    if (!content || !properties?.length) return false;
    const lines = String(content).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
    if (lines[0]?.trim() !== "---") return false;
    let end = -1;
    for (let i = 1; i < Math.min(lines.length, 300); i++) {
        if (lines[i]?.trim() === "---") { end = i; break; }
    }
    if (end < 0) return false;
    const wanted = new Set(properties.map(p => p.toLowerCase()));
    for (let i = 1; i < end; i++) {
        const line = lines[i] || "";
        if (/^\s/.test(line)) continue; // 只看顶层键，忽略嵌套字段
        const m = /^\s*(?:"([^"]+)"|'([^']+)'|([^:#]+?))\s*:/.exec(line);
        if (!m) continue;
        const key = (m[1] || m[2] || m[3] || "").trim().toLowerCase();
        if (key && wanted.has(key)) return true;
    }
    return false;
}

// 文件树右键菜单追加的自定义命令项(默认空)
export function getCustomMenuItems(): CustomMenuItem[] {
    const list = configCache?.customMenuItems;
    return Array.isArray(list) ? list.filter(item => item && typeof item.command === "string" && item.command) : [];
}

// 双链扫描是否把所有文本文件当链接源(默认开;关=仅 Markdown,回退旧性能)
export function isBacklinkScanAllTextEnabled(): boolean {
    return configCache?.filesBacklinkScanAllText !== false;
}

// Office 标注文档建在哪个笔记本;空 = 第一个未关闭的笔记本(复用「新建思源文档」目标设置)
export function getOfficeAnnotationNotebook(): string {
    return configCache?.newDocNotebook || "";
}

// 插件库「取消同步」时对已绑定 Git 远端的处理方式
export function getLibraryUnlinkMode(): "push" | "keep" | "deleteRemote" {
    return configCache?.libraryUnlinkMode || DEFAULT_CONFIG.libraryUnlinkMode;
}

// 索引白/黑名单(按规则文本缓存编译结果;保存设置后 saveConfig 更新 configCache,
// 文本一变自动重编译,无需手动失效)
let indexFilterCache: {white: string; black: string; rules: IndexFilter} | null = null;

export function getIndexFilter(): IndexFilter {
    const white = configCache?.indexWhitelist ?? DEFAULT_CONFIG.indexWhitelist;
    const black = configCache?.indexBlacklist ?? DEFAULT_CONFIG.indexBlacklist;
    if (!indexFilterCache || indexFilterCache.white !== white || indexFilterCache.black !== black) {
        indexFilterCache = {white, black, rules: compileFilter(white, black)};
    }
    return indexFilterCache.rules;
}

/** 原始规则文本：后台 daemon 自己编译过滤器时用（编译结果不可序列化）。 */
export function getIndexFilterText(): {white: string; black: string} {
    return {
        white: configCache?.indexWhitelist ?? DEFAULT_CONFIG.indexWhitelist,
        black: configCache?.indexBlacklist ?? DEFAULT_CONFIG.indexBlacklist,
    };
}

// 双链扫描独立白/黑名单(缓存模式同 getIndexFilter)
let backlinkScanFilterCache: {white: string; black: string; rules: IndexFilter} | null = null;

export function getBacklinkScanFilter(): IndexFilter {
    const white = configCache?.backlinkScanWhitelist ?? DEFAULT_CONFIG.backlinkScanWhitelist;
    const black = configCache?.backlinkScanBlacklist ?? DEFAULT_CONFIG.backlinkScanBlacklist;
    if (!backlinkScanFilterCache || backlinkScanFilterCache.white !== white || backlinkScanFilterCache.black !== black) {
        backlinkScanFilterCache = {white, black, rules: compileFilter(white, black)};
    }
    return backlinkScanFilterCache.rules;
}

// 把没有 scopeId 的旧任务钉到默认同步内容配置，避免以后改默认配置时老任务跟着漂移。
function pinDefaultScopeId(raw: string, defaultId: string): string {
    if (!raw || !raw.trim() || !defaultId) return raw;
    try {
        const tasks = JSON.parse(raw);
        if (!Array.isArray(tasks)) return raw;
        let changed = false;
        for (const task of tasks) {
            // 旧任务自带 scope 的继续用它自己的范围；只有完全没范围信息的才钉默认配置。
            if (task && typeof task === "object" && !task.scopeId && !task.scope) {
                task.scopeId = defaultId;
                changed = true;
            }
        }
        return changed ? JSON.stringify(tasks) : raw;
    } catch {
        return raw;
    }
}

// 加载配置(合并默认值)
export async function loadConfig(plugin: Plugin): Promise<EditorConfig> {
    try {
        const data = await plugin.loadData(STORAGE_CONFIG);
        if (data) {
            const parsed = typeof data === "string" ? JSON.parse(data) : data;
            const merged: EditorConfig = {...DEFAULT_CONFIG, ...parsed};
            // 旧版同步内容勾选在 OneDrive 任务里;升级到全局共用配置时取所有任务的并集,
            // 避免用户原来勾选的 conf/插件数据在升级后突然不同步。
            if (!parsed.syncContentScope && typeof parsed.odSyncTasks === "string" && parsed.odSyncTasks.trim()) {
                try {
                    const legacy: Record<string, boolean> = {};
                    const tasks = JSON.parse(parsed.odSyncTasks);
                    if (Array.isArray(tasks)) {
                        for (const task of tasks) {
                            for (const [key, value] of Object.entries(task?.scope || {})) {
                                if (value === true) legacy[key] = true;
                            }
                        }
                    }
                    merged.syncContentScope = normalizeSyncScope(legacy);
                } catch {
                    // 旧任务 JSON 损坏时保持默认(全部不勾选)
                }
            }
            merged.syncContentScope = normalizeSyncScope(merged.syncContentScope);
            // 单份范围升级为多份命名配置：首次加载生成 id=default 的“默认”配置；
            // 旧任务没有 scopeId 且没有任务级 scope 时落到默认配置，有任务级 scope 的保持原范围。
            // 注意不能直接用 merged.syncContentProfiles：DEFAULT_CONFIG 自带一份空配置，
            // 会把旧版 syncContentScope 盖掉，必须看磁盘配置里是否真的有多份配置。
            const savedProfiles = Array.isArray(parsed.syncContentProfiles) && parsed.syncContentProfiles.length > 0
                ? merged.syncContentProfiles
                : undefined;
            merged.syncContentProfiles = normalizeSyncProfiles(savedProfiles, merged.syncContentScope);
            merged.syncContentDefaultId = resolveSyncProfile(merged.syncContentProfiles, merged.syncContentDefaultId).id;
            merged.syncContentScope = resolveSyncProfile(merged.syncContentProfiles, merged.syncContentDefaultId).scope;
            merged.odSyncTasks = pinDefaultScopeId(merged.odSyncTasks, merged.syncContentDefaultId);
            merged.lanSyncTasks = pinDefaultScopeId(merged.lanSyncTasks, merged.syncContentDefaultId);
            // 兼容旧配置:旧版"所见即所得"(wysiwyg)已并入"实时预览"(live)
            if ((merged.markdownDefaultMode as string) === "wysiwyg") {
                merged.markdownDefaultMode = "live";
            }
            // Markdown 编辑器/阅读引擎现仅保留 CM6;vditor / structured 已废弃,
            // 老配置里的这两个值自动迁移到 cm6
            if (merged.markdownEditor !== "cm6") merged.markdownEditor = "cm6";
            if (merged.markdownReadingEngine !== "cm6") merged.markdownReadingEngine = "cm6";
            // 内嵌双链面板与侧边 dock 的入链/出链重合:老配置升级时默认隐藏一次
            if (!merged.backlinkPanelHiddenMigrated) {
                merged.backlinkPanelHidden = true;
                merged.backlinkPanelHiddenMigrated = true;
            }
            configCache = merged;
            return merged;
        }
    } catch {
        // 忽略读取失败
    }
    const fallback = {...DEFAULT_CONFIG};
    configCache = fallback;
    return fallback;
}

// 保存配置
export async function saveConfig(plugin: Plugin, config: EditorConfig): Promise<void> {
    configCache = config;
    try {
        await plugin.saveData(STORAGE_CONFIG, JSON.stringify(config));
    } catch (e) {
        console.error("[siyuan-file-editor] 保存配置失败:", e);
    }
}
