// Hearth 扩展卡片：文件夹 / 书签 / 搜索 / 今日笔记 / 周期笔记 / 双链 / 目标 / 专注 /
// 日程 / 间隔重复 / Git / 词典 / 网页 / 文件预览 / 幻灯片 / 模板 / 宠物，以及外部数据源（天气/RSS/行情）。
import {Dialog, Menu, showMessage} from "siyuan";
import {mkdir, querySQL, readTextFile, writeFile, uploadAsset} from "../api/file";
import {exportDocMarkdown} from "../api/block-io";
import {openSiyuanDoc} from "../components/entry-menu";
import {showDocMenu} from "../components/doc-menu";
import {basename, dirname, joinPath, normalizePath} from "./path";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {cachedNoteIcon, iconFromIAL, rememberNoteIcon, noteIconHTML, readFileFrontmatterIcon, readFileFrontmatterTitle} from "./note-icons";
import {getRecentEntries, RECENTS_CHANGED_EVENT, type RecentEntry} from "../recent-files";
import {revealInSystemExplorer} from "./external-app";
import {buildGraphHTML, graphCardHTML, loadGraphCard} from "./graph-card";
import {sanitizeFilename} from "./heading-tools";
import {listTemplatesForQuickAdd, renderTemplateForQuickAdd} from "../extensions/templates";
import {openMarkdownTab} from "../tabs/markdown-tab";
import {openQuickAddDialog} from "../components/quickadd-dialog";
import {musicCardHTML, refreshMusicCard, handleMusicCardClick, handleMusicCardInput} from "./music-card";
import {
    findRepoRoot,
    gitLocalCommit,
    gitLocalDiff,
    gitLocalDiscard,
    gitLocalLog,
    gitLocalPull,
    gitLocalPushCurrent,
    gitLocalStage,
    gitLocalStatus,
    gitLocalSync,
    gitLocalUnstage,
    type GitStatus,
} from "../api/git-local";
import {lookupDictionary} from "./dictionary";
import {isExternalCallsDisabled} from "./privacy-settings";
import {addDays, dateKey, diffDays, formatHumanDuration, todayKey} from "../planner/dates";
import {getCountdowns, getData, getGoals, getTasks, getTimeLogs, addTask, completeTask, setTaskStatus, deleteTimeLog, isTaskBlockedOf} from "../planner/store";
import {openPlannerAskDialog, openTaskDialog} from "../planner/dialogs";
import {parseTaskQuickText} from "../planner/planner-ai";
import {goalProgress} from "../planner/stats";
import {bindTimerTarget, pauseTimer, resetTimer, startTimer, stopAndRecord, timerSnapshot} from "../planner/timer";
import {runDatacoreQuery, runDatacoreScript, dcListHTML, type DatacoreLanguage} from "./datacore-query";
import {runDataviewJs, queryResultHTML} from "./dataview-js";
import {runPropertyQuery} from "./property-query";
import {scanPropertyNotesCached, invalidatePropertyScan} from "./property-browser";
import {parse as parseYaml} from "yaml";
import {
    PET_ACHIEVEMENTS,
    PET_DAILY_GOALS,
    PET_FURS,
    PET_SHOP_ITEMS,
    addPetPetted,
    buyPetShopItem,
    claimPetQuest,
    petAchievementsView,
    petDailyQuests,
    petFurByKey,
    petFurUnlocked,
    petLevelFromXp,
    petShopItemById,
    petStarsFromXp,
    petXpProgress,
    sanitizePetGrowth,
    setPetFur,
    syncPetGrowth,
    unlockPetAchievements,
    usePetShopItem,
    type PetFurDef,
    type PetGrowthState,
} from "./vault-pet-growth";
import {getCommandHost, listPluginCommands, rankCommands, runPluginCommand} from "./command-registry";
import {resolveInstant, type InstantAnswer} from "./instant-answer";
import {normalizeTag, getNativeTags} from "./siyuan-tags";
import {dailyLogStreak, listDailyLogs} from "./daily-log";
import {refreshSpacedRepetition} from "../extensions/spaced-repetition";
import {
    fetchJiraIssues,
    jiraConfigured,
    loadJiraCache,
    loadJiraConfig,
    saveJiraCache,
    saveJiraConfig,
    type JiraConfig,
    type JiraIssue,
} from "./jira-card";
import {ensureSiyuanLute} from "./lute-guard";
import {getFolderBrowserOpenMode, openFolderBrowser, setFolderBrowserOpenMode} from "./folder-browser";
import {currentPreviewTheme, renderExcalidrawEmbed} from "./excalidraw-preview";
import {buildCanvasSVG, normalizeCanvas} from "../tabs/canvas-tab";
import {
    PET_DEFAULT_NAME,
    PET_MOOD_LABELS,
    PET_SPECIES,
    PET_SPECIES_LABELS,
    isPetNight,
    petMood,
    petResolvedColors,
    petSpriteHTML,
    type PetSpecies,
} from "./hearth-pet";
import {
    FEED_LS,
    icsCardInnerHTML,
    marketCardInnerHTML,
    refreshIcs,
    refreshMarket,
    refreshRss,
    refreshAllRss,
    markAllRssRead,
    openRssEntry,
    openRssReader,
    openRssNoteTemplateDialog,
    selectRssFeed,
    removeRssFeed,
    refreshTension,
    refreshWeather,
    rerenderMarketFromCache,
    rerenderTensionFromCache,
    rerenderWeatherFromCache,
    rssCardInnerHTML,
    tensionCardInnerHTML,
    toggleRssUnreadOnly,
    weatherAstroCardInnerHTML,
    weatherCardInnerHTML,
} from "./hearth-extra-feeds";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: unknown): string {
    return esc(s).replace(/'/g, "&#39;");
}

function readLS(key: string, fallback = ""): string {
    try {
        return localStorage.getItem(key) ?? fallback;
    } catch {
        return fallback;
    }
}

function writeLS(key: string, value: string): void {
    try {
        localStorage.setItem(key, value);
    } catch {
        // ignore
    }
}

function readJSON<T>(key: string, fallback: T): T {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) as T : fallback;
    } catch {
        return fallback;
    }
}

function writeJSON(key: string, value: any): void {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // ignore
    }
}

function allById(id: string): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(`[id="${id}"]`));
}

function setHTML(id: string, html: string): void {
    // 同一张卡片可能同时出现在看板、浮窗和右侧栏，按 id 同步写入所有副本，避免重复 ID 只更新第一个
    allById(id).forEach(el => { el.innerHTML = html; });
}

function runLangKey(plugin: any, langKey: string): void {
    try {
        (plugin?.commands || []).find((c: any) => c.langKey === langKey)?.callback?.();
    } catch (e) {
        showMessage(`打开失败：${(e as Error)?.message || e}`, 3000, "error");
    }
}

const LS = {
    search: "syfe-extra-search-v1",
    searchType: "syfe-extra-search-type-v1",
    searchStrict: "syfe-extra-search-strict-v1",
    searchOffTypes: "syfe-extra-search-off-types-v1",
    searchEngine: "syfe-extra-search-engine-v1",
    searchbarCfg: "syfe-extra-searchbar-cfg-v1",
    searchbarQuery: "syfe-extra-searchbar-query-v1",
    searchbarType: "syfe-extra-searchbar-type-v1",
    dailyFolder: "syfe-extra-daily-folder-v1",
    dict: "syfe-extra-dict-v1",
    webUrl: "syfe-extra-web-url-v1",
    webRefresh: "syfe-extra-web-refresh-v1",
    fileviewPath: "syfe-extra-fileview-path-v1",
    folderPath: "syfe-extra-folder-path-v1",
    embedPath: "syfe-extra-embed-path-v1",
    embedSection: "syfe-extra-embed-section-v1",
    embedShowHeading: "syfe-extra-embed-show-heading-v1",
    embedImgFit: "syfe-extra-embed-img-fit-v1",
    embedImgAnchor: "syfe-extra-embed-img-anchor-v1",
    embedZoom: "syfe-extra-embed-zoom-v1",
    launchpad: "syfe-extra-launchpad-v1",
    launchpadCols: "syfe-extra-launchpad-cols-v1",
    templateButtons: "syfe-extra-template-buttons-v1",
    heatMetric: "syfe-extra-heat-metric-v1",
    heatAttr: "syfe-extra-heat-attr-v1",
    heatTint: "syfe-extra-heat-tint-v1",
    gitRepo: "syfe-extra-git-repo-v1",
    gitMsg: "syfe-extra-git-msg-v1",
    slideshowPath: "syfe-extra-slideshow-path-v1",
    slideshowMode: "syfe-extra-slideshow-mode-v1",
    slideshowFolder: "syfe-extra-slideshow-folder-v1",
    slideshowNotesSubfolders: "syfe-extra-slideshow-notes-subfolders-v1",
    slideshowImages: "syfe-extra-slideshow-images-v1",
    slideshowInterval: "syfe-extra-slideshow-interval-v1",
    slideshowPlay: "syfe-extra-slideshow-play-v1",
    slideshowOrder: "syfe-extra-slideshow-order-v1",
    slideshowKen: "syfe-extra-slideshow-ken-v1",
    slideshowHover: "syfe-extra-slideshow-hover-v1",
    slideshowEveryDays: "syfe-extra-slideshow-everydays-v1",
    slideshowTransition: "syfe-extra-slideshow-transition-v1",
    recentCount: "syfe-extra-recent-count-v1",
    recentTitleProp: "syfe-extra-recent-title-prop-v1",
    recentSource: "syfe-extra-recent-source-v1",
    recentView: "syfe-extra-recent-view-v1",
    recentAuto: "syfe-extra-recent-auto-v1",
    recentTypes: "syfe-extra-recent-types-v1",
    bigcdLabel: "syfe-extra-bigcd-label-v1",
    bigcdTarget: "syfe-extra-bigcd-target-v1",
    bigcdStyle: "syfe-extra-bigcd-style-v1",
    bigcdFormat: "syfe-extra-bigcd-format-v1",
    bigcdShowTarget: "syfe-extra-bigcd-show-target-v1",
    datacoreLang: "syfe-extra-datacore-lang-v1",
    datacoreQuery: "syfe-extra-datacore-query-v1",
    datacorePageSize: "syfe-extra-datacore-page-v1",
    dataviewLang: "syfe-extra-dataview-lang-v1",
    dataviewQuery: "syfe-extra-dataview-query-v1",
    pluginViewType: "syfe-extra-pluginview-type-v1",
    pluginViewHideHeader: "syfe-extra-pluginview-hide-header-v1",
    leafView: "syfe-extra-leaf-view-v1",
    leafFile: "syfe-extra-leaf-file-v1",
    leafHideHeader: "syfe-extra-leaf-hide-header-v1",
    operonTab: "syfe-extra-operon-tab-v1",
    pet: "syfe-extra-pet-v1",
    petCfg: "syfe-extra-pet-cfg-v1",
    petMeta: "syfe-extra-pet-meta-v1",
    petGrowth: "syfe-vault-pet-growth-v1",
    basesPath: "syfe-extra-bases-path-v1",
    basesView: "syfe-extra-bases-view-v1",
    recordings: "syfe-extra-recordings-v1",
};

function defaultDailyPath(): string {
    const folder = normalizePath(readLS(LS.dailyFolder, "daily") || "daily");
    return joinPath(folder, `${todayKey()}.md`);
}

type PeriodicKind = "week" | "month" | "quarter" | "year";

function periodicPath(kind: PeriodicKind): string {
    const d = new Date();
    const y = d.getFullYear();
    const p = (n: number) => String(n).padStart(2, "0");
    if (kind === "month") return joinPath("periodic", `${y}-${p(d.getMonth() + 1)}.md`);
    if (kind === "quarter") return joinPath("periodic", `${y}-Q${Math.floor(d.getMonth() / 3) + 1}.md`);
    if (kind === "year") return joinPath("periodic", `${y}.md`);
    const start = new Date(y, d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
    return joinPath("periodic", `${start.getFullYear()}-${p(start.getMonth() + 1)}-${p(start.getDate())}.md`);
}

function periodicTitle(kind: PeriodicKind): string {
    const d = new Date();
    const y = d.getFullYear();
    const p = (n: number) => String(n).padStart(2, "0");
    if (kind === "month") return `${y} 年 ${d.getMonth() + 1} 月`;
    if (kind === "quarter") return `${y} 年第 ${Math.floor(d.getMonth() / 3) + 1} 季度`;
    if (kind === "year") return `${y} 年`;
    const start = new Date(y, d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
    return `${start.getFullYear()}-${p(start.getMonth() + 1)}-${p(start.getDate())} 当周`;
}

async function openOrCreateFile(plugin: any, path: string, title: string): Promise<void> {
    const clean = normalizePath(path);
    if (!clean) throw new Error("路径为空");
    let exists = true;
    try {
        await readTextFile(clean);
    } catch {
        exists = false;
    }
    if (!exists) {
        const dir = dirname(clean);
        if (dir) await mkdir(dir);
        await writeFile(clean, `# ${title}\n\n`);
    }
    plugin?.openFile?.(clean);
}

let gitRootCache = "";

function gitHTML(): string {
    const repo = readLS(LS.gitRepo, "");
    const msg = readLS(LS.gitMsg, "");
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="gitRepo" placeholder="仓库路径（留空 = 当前工作空间）" value="${escAttr(repo)}">
        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="git-refresh">刷新</button>
    </div>
    <div class="syfe-extra-inline syfe-extra-git-actions">
        <input class="b3-text-field fn__flex-1" data-extra-field="gitMsg" placeholder="提交信息…" value="${escAttr(msg)}">
        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="git-commit">提交</button>
        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="git-sync">同步</button>
        <button class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="git-push">推送</button>
        <button class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="git-pull">拉取</button>
        <button class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="git-stage-all">全部暂存</button>
    </div>
    <div id="syfe-extra-git" class="syfe-extra-git"><div class="syfe-start__dash-empty">检测 Git 仓库…</div></div>
    <div id="syfe-extra-git-diff" class="syfe-extra-git-diff"></div>`;
}

function foldersHTML(): string {
    const openMode = getFolderBrowserOpenMode();
    return `<div class="syfe-folder-cardbar">
        <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="folder-browser-open" title="在文件夹浏览器里查看：前进后退 / 列表或平铺预览 / 子文件夹折叠">🗂 文件夹浏览器</button>
        <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="folder-explorer-open" title="在系统文件资源管理器中打开当前笔记本目录">📂 资源管理器</button>
        <label class="syfe-folder-openmode"><span>打开方式</span><select class="b3-select" data-extra-field="folderOpenMode">
            <option value="dialog"${openMode === "dialog" ? " selected" : ""}>浮窗</option>
            <option value="tab"${openMode === "tab" ? " selected" : ""}>页签</option>
        </select></label>
    </div><div id="syfe-extra-folders" class="syfe-start__dash-list"><div class="syfe-start__dash-empty">扫描文件夹…</div></div>`;
}

function bookmarksHTML(plugin: any): string {
    let list: any[] = [];
    try {
        list = Array.isArray(plugin?.bookmarksStore?.list?.()) ? plugin.bookmarksStore.list() : [];
    } catch {
        list = [];
    }
    if (!list.length) return `<div class="syfe-start__dash-empty">还没有网页书签，在书签面板添加后会出现在这里。</div>`;
    const rows = list.slice(0, 6).map((b: any) => {
        let host = "";
        try {
            host = new URL(String(b.url || "")).hostname.replace(/^www\./, "");
        } catch {
            host = String(b.url || "").slice(0, 24);
        }
        return `<div class="syfe-start__dash-row syfe-extra-bookmark" data-extra-action="open-url" data-url="${escAttr(b.url || "")}" title="${escAttr(b.url || "")}">
            <span class="syfe-start__dash-doc">${esc(b.title || b.url || "未命名")}</span>
            <span class="syfe-start__dash-time">${esc(host)}</span>
        </div>`;
    }).join("");
    return `${rows}${list.length > 6 ? `<div class="syfe-start__dash-empty">共 ${list.length} 个书签</div>` : ""}`;
}

const SEARCH_TYPES: Array<{id: string; label: string}> = [
    {id: "all", label: "全部"},
    {id: "doc", label: "文档"},
    {id: "image", label: "图片"},
    {id: "video", label: "视频"},
    {id: "audio", label: "音频"},
    {id: "pdf", label: "PDF"},
    {id: "other", label: "其他"},
];

const SEARCH_ENGINES: Array<{id: string; label: string; url: string}> = [
    {id: "bing", label: "Bing", url: "https://www.bing.com/search?q="},
    {id: "baidu", label: "百度", url: "https://www.baidu.com/s?wd="},
    {id: "google", label: "Google", url: "https://www.google.com/search?q="},
    {id: "ddg", label: "DuckDuckGo", url: "https://duckduckgo.com/?q="},
];

export interface SearchbarConfig {
    placeholder: string;
    filters: boolean;
    button: "none" | "newNote" | "searchOnline";
    seamless: boolean;
    hiddenTypes: string[];
    hiddenInstant: string[];
}

export const SEARCHBAR_INSTANT_KINDS: Array<{id: string; label: string}> = [
    {id: "calc", label: "计算 / 单位换算"},
    {id: "currency", label: "汇率换算"},
    {id: "date", label: "日期"},
    {id: "time", label: "时间"},
    {id: "chance", label: "随机"},
];

function uniqueStrings(raw: any, allowed: Set<string>): string[] {
    const out: string[] = [];
    for (const item of Array.isArray(raw) ? raw : []) {
        const value = String(item ?? "").trim();
        if (!value || !allowed.has(value) || out.includes(value)) continue;
        out.push(value);
    }
    return out;
}

export function normalizeSearchbarConfig(raw: any): SearchbarConfig {
    const src = raw && typeof raw === "object" ? raw : {};
    const typeIds = new Set(SEARCH_TYPES.map(t => t.id).filter(id => id !== "all"));
    const instantIds = new Set(SEARCHBAR_INSTANT_KINDS.map(k => k.id));
    const buttonRaw = String(src.button || "none");
    const button = buttonRaw === "newNote" || buttonRaw === "searchOnline" ? buttonRaw : "none";
    return {
        placeholder: String(src.placeholder || "").trim().slice(0, 120),
        filters: src.filters === true,
        button,
        seamless: src.seamless === true,
        hiddenTypes: uniqueStrings(src.hiddenTypes, typeIds),
        hiddenInstant: uniqueStrings(src.hiddenInstant, instantIds),
    };
}

function readSearchbarConfig(): SearchbarConfig {
    return normalizeSearchbarConfig(readJSON(LS.searchbarCfg, {}));
}

function writeSearchbarConfig(next: SearchbarConfig): SearchbarConfig {
    const clean = normalizeSearchbarConfig(next);
    writeJSON(LS.searchbarCfg, clean);
    return clean;
}

function updateSearchbarConfig(patch: Partial<SearchbarConfig>): SearchbarConfig {
    return writeSearchbarConfig({...readSearchbarConfig(), ...patch});
}

function rerunSearchbar(root: Element | null): void {
    if (!root) return;
    const scope = root.closest(".syfe-start__dash-card, .syfe-dash-embed");
    void runSearch((window as any)?.syfePlugin, scope || root);
}

function syncSearchbarChips(root: HTMLElement, cfg: SearchbarConfig): void {
    const activeType = searchbarActiveType(cfg);
    if (readLS(LS.searchbarType, "all") !== activeType) writeLS(LS.searchbarType, activeType);
    root.querySelectorAll<HTMLElement>("[data-extra-action='searchbar-type']").forEach(btn => {
        const id = btn.dataset.type || "";
        btn.hidden = id !== "all" && cfg.hiddenTypes.includes(id);
        btn.classList.toggle("is-active", id === activeType);
    });
}

function searchbarVisibleTypes(cfg: SearchbarConfig): Array<{id: string; label: string}> {
    return SEARCH_TYPES.filter(t => t.id === "all" || !cfg.hiddenTypes.includes(t.id));
}

function searchbarActiveType(cfg: SearchbarConfig): string {
    const raw = readLS(LS.searchbarType, "all") || "all";
    if (raw === "all") return "all";
    if (!SEARCH_TYPES.some(t => t.id === raw)) return "all";
    return cfg.hiddenTypes.includes(raw) ? "all" : raw;
}

function searchbarButtonMarkup(button: SearchbarConfig["button"], hidden: boolean): string {
    const action = button === "newNote" ? "searchbar-new-note" : "searchbar-web";
    const glyph = button === "newNote" ? "＋" : "🌐";
    const title = button === "newNote" ? "新建笔记" : "网页搜索";
    return `<button type="button" class="b3-button b3-button--outline syfe-extra-searchbar-btn" data-extra-action="${action}" title="${title}" aria-label="${title}"${hidden ? " hidden" : ""}>${glyph}</button>`;
}

function assetCategory(name: string): string {
    const ext = (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "").toLowerCase();
    if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico", "heic"].includes(ext)) return "image";
    if (["mp4", "mov", "webm", "mkv", "avi", "m4v", "flv", "wmv"].includes(ext)) return "video";
    if (["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus", "wma"].includes(ext)) return "audio";
    if (ext === "pdf") return "pdf";
    return "other";
}

function assetIcon(category: string): string {
    if (category === "image") return "🖼";
    if (category === "video") return "🎬";
    if (category === "audio") return "🎵";
    if (category === "pdf") return "📕";
    return "📎";
}

const QUERY_MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const QUERY_MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatQueryVarDate(d: Date, fmt: string): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return fmt.replace(/YYYY|YY|MMMM|MMM|MM|M|DD|D|HH|H|mm|ss/g, tok => {
        switch (tok) {
            case "YYYY": return String(d.getFullYear());
            case "YY": return pad(d.getFullYear() % 100);
            case "MMMM": return QUERY_MONTH_NAMES[d.getMonth()] || "";
            case "MMM": return QUERY_MONTH_SHORT[d.getMonth()] || "";
            case "MM": return pad(d.getMonth() + 1);
            case "M": return String(d.getMonth() + 1);
            case "DD": return pad(d.getDate());
            case "D": return String(d.getDate());
            case "HH": return pad(d.getHours());
            case "H": return String(d.getHours());
            case "mm": return pad(d.getMinutes());
            case "ss": return pad(d.getSeconds());
            default: return tok;
        }
    });
}

/** 展开搜索框里的日期变量：{{today}} / {{yesterday}} / {{tomorrow}} / {{now}}，支持 |date:"YYYY-MM"。 */
export function fillSearchQueryVariables(raw: string): string {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const dayAt = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    return String(raw || "").replace(
        /\{\{\s*(today|yesterday|tomorrow|now)\s*(?:\|\s*date\s*:\s*(?:"([^"]*)"|'([^']*)'|([^}]*)))?\s*\}\}/gi,
        (whole, nameRaw, f1, f2, f3) => {
            const name = String(nameRaw || "").toLowerCase();
            const fmtRaw = f1 ?? f2 ?? f3;
            const base = name === "yesterday" ? dayAt(-1) : name === "tomorrow" ? dayAt(1) : name === "now" ? now : dayAt(0);
            if (fmtRaw !== undefined) return formatQueryVarDate(base, String(fmtRaw).trim());
            const date = `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}`;
            return name === "now" ? `${date} ${pad(base.getHours())}:${pad(base.getMinutes())}` : date;
        },
    );
}

function searchHTML(): string {
    const type = readLS(LS.searchType, "all") || "all";
    const engine = readLS(LS.searchEngine, "bing") || "bing";
    const strict = readLS(LS.searchStrict, "0") === "1";
    const off = new Set(readLS(LS.searchOffTypes, "").split(",").filter(Boolean));
    const allOn = SEARCH_TYPES.every(t => t.id === "all" || !off.has(t.id));
    const activeOf = (id: string) => {
        if (!strict) return id === type;
        if (id === "all") return allOn;
        return id !== "all" && !off.has(id);
    };
    return `<div class="syfe-extra-search">
        <input class="b3-text-field fn__flex-1" data-extra-field="search" placeholder="搜索文档；支持 #标签、key:value 属性、>命令、日期变量，以及 1+1、100 USD to CNY…" value="${escAttr(readLS(LS.search))}">
        <button class="b3-button b3-button--outline" data-extra-action="search-run">搜索</button>
    </div>
    <div class="syfe-extra-search__chips">
        ${SEARCH_TYPES.map(t => `<button type="button" class="syfe-extra-search__chip${activeOf(t.id) ? " is-active" : ""}" data-extra-action="search-type" data-type="${t.id}">${t.label}</button>`).join("")}
    </div>
    <label class="syfe-extra-inline syfe-extra-search__strict" title="开启后筛选芯片成为白名单：只搜索选中的类型，取消某个芯片即排除该类型"><input type="checkbox" data-extra-field="searchStrict"${strict ? " checked" : ""}><span>只搜索勾选类型</span><span class="syfe-start__dash-time">${strict ? "芯片可多选；点「全部」恢复全部类型" : "当前为单选筛选；勾选后可按类型白名单多选排除"}</span></label>
    <div class="syfe-extra-search__vars">
        <span class="syfe-start__dash-time">日期变量</span>
        <button type="button" class="syfe-extra-search__chip is-var" data-extra-action="search-insert-var" data-var="{{today}}" title="插入 {{today}}">今天</button>
        <button type="button" class="syfe-extra-search__chip is-var" data-extra-action="search-insert-var" data-var="{{yesterday}}" title="插入 {{yesterday}}">昨天</button>
        <button type="button" class="syfe-extra-search__chip is-var" data-extra-action="search-insert-var" data-var="{{tomorrow}}" title="插入 {{tomorrow}}">明天</button>
        <button type="button" class="syfe-extra-search__chip is-var" data-extra-action="search-insert-var" data-var="{{now}}" title="插入 {{now}}">此刻</button>
        <span class="syfe-start__dash-time">也可写 |date:"YYYY-MM"</span>
    </div>
    <div class="syfe-extra-search__expanded" id="syfe-extra-search-expanded" hidden></div>
    <div class="syfe-extra-search__tools">
        <select class="b3-select syfe-extra-search__engine" data-extra-field="searchEngine" title="网页搜索引擎">
            ${SEARCH_ENGINES.map(e => `<option value="${e.id}"${e.id === engine ? " selected" : ""}>${e.label}</option>`).join("")}
        </select>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="search-web">🌐 网页搜索</button>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="open-quickadd">＋ 新建笔记</button>
    </div>
    <div id="syfe-extra-search-results" class="syfe-start__dash-list"></div>`;
}

function searchbarHTML(): string {
    const cfg = readSearchbarConfig();
    const query = readLS(LS.searchbarQuery, "");
    const activeType = searchbarActiveType(cfg);
    const visibleTypes = searchbarVisibleTypes(cfg);
    const placeholder = cfg.placeholder || "搜索文档… 支持 #标签、key:value、>命令";
    const chips = visibleTypes.map(t => `<button type="button" class="syfe-extra-search__chip${t.id === activeType ? " is-active" : ""}" data-extra-action="searchbar-type" data-type="${escAttr(t.id)}">${esc(t.label)}</button>`).join("");
    const typeToggles = SEARCH_TYPES.filter(t => t.id !== "all").map(t =>
        `<label><input type="checkbox" data-extra-field="searchbarTypeToggle" data-type="${escAttr(t.id)}"${cfg.hiddenTypes.includes(t.id) ? "" : " checked"}> ${esc(t.label)}</label>`
    ).join("");
    const instantToggles = SEARCHBAR_INSTANT_KINDS.map(k =>
        `<label><input type="checkbox" data-extra-field="searchbarInstantToggle" data-kind="${escAttr(k.id)}"${cfg.hiddenInstant.includes(k.id) ? "" : " checked"}> ${esc(k.label)}</label>`
    ).join("");
    const buttonOptions: Array<[SearchbarConfig["button"], string]> = [["none", "无"], ["newNote", "新建笔记"], ["searchOnline", "网页搜索"]];
    return `<div class="syfe-extra-searchbar${cfg.seamless ? " is-seamless" : ""}">
        <div class="syfe-extra-searchbar-row">
            <input class="b3-text-field fn__flex-1" data-extra-field="searchbar" placeholder="${escAttr(placeholder)}" value="${escAttr(query)}" aria-label="${escAttr(placeholder)}">
            ${searchbarButtonMarkup(cfg.button, cfg.button === "none")}
        </div>
        <div class="syfe-extra-search__chips syfe-extra-searchbar-chips"${cfg.filters ? "" : " hidden"}>${chips}</div>
        <div class="syfe-extra-searchbar-results"></div>
        <details class="syfe-extra-searchbar-cfg">
            <summary>搜索栏设置</summary>
            <div class="syfe-extra-searchbar-cfg__grid">
                <label class="syfe-extra-searchbar__field">占位文字 <input class="b3-text-field" data-extra-field="searchbarPlaceholder" value="${escAttr(cfg.placeholder)}" placeholder="搜索文档…"></label>
                <label>快捷按钮 <select class="b3-select syfe-select--compact" data-extra-field="searchbarButton">${buttonOptions.map(([value, label]) => `<option value="${value}"${cfg.button === value ? " selected" : ""}>${label}</option>`).join("")}</select></label>
                <label class="syfe-extra-inline"><input type="checkbox" data-extra-field="searchbarFilters"${cfg.filters ? " checked" : ""}> 显示筛选芯片</label>
                <label class="syfe-extra-inline"><input type="checkbox" data-extra-field="searchbarSeamless"${cfg.seamless ? " checked" : ""}> 无边框</label>
            </div>
            <div class="syfe-extra-searchbar__group syfe-extra-searchbar__types"${cfg.filters ? "" : " hidden"}><span>显示的筛选芯片：</span>${typeToggles}</div>
            <div class="syfe-extra-searchbar__group syfe-extra-searchbar__instant"><span>即时答案：</span>${instantToggles}</div>
        </details>
    </div>`;
}

function dailyHTML(): string {
    const folder = readLS(LS.dailyFolder, "daily") || "daily";
    return `<div class="syfe-extra-inline">
        <span class="syfe-start__dash-time">目录</span>
        <input class="b3-text-field fn__flex-1" data-extra-field="dailyFolder" value="${escAttr(folder)}" placeholder="daily">
    </div>
    <div class="syfe-start__dash-row" data-extra-action="daily-open" title="打开或创建今日笔记">
        <span class="syfe-start__dash-doc">📝 ${esc(defaultDailyPath())}</span>
        <span class="syfe-start__dash-time">打开</span>
    </div>`;
}

function periodicHTML(): string {
    const kinds: Array<[PeriodicKind, string, string]> = [
        ["week", "🗓", "本周笔记"],
        ["month", "📅", "本月笔记"],
        ["quarter", "📊", "本季笔记"],
        ["year", "🎯", "本年笔记"],
    ];
    return `${kinds.map(([kind, icon, label]) => {
        const path = periodicPath(kind);
        return `<div class="syfe-start__dash-row" data-extra-action="periodic-open" data-kind="${kind}" title="${escAttr(path)}">
        <span class="syfe-start__dash-doc">${icon} ${label} · ${esc(periodicTitle(kind))}</span>
        <span class="syfe-start__dash-time">打开</span>
    </div>`;
    }).join("")}
    <div class="syfe-start__dash-empty">自动创建于 periodic/ 目录（周 / 月 / 季 / 年）</div>`;
}

function goalsHTML(): string {
    const goals = getGoals("active");
    if (!goals.length) return `<div class="syfe-start__dash-empty">还没有进行中的目标，可在规划器创建</div>`;
    return goals.slice(0, 5).map(g => {
        const p = goalProgress(g);
        return `<div class="syfe-extra-goal" data-dash-action="open-planner" title="${escAttr(g.title)} · ${escAttr(p.label)}">
            <div class="syfe-extra-goal-head"><span>${esc(g.icon || "🎯")} ${esc(g.title)}</span><b>${Math.round(p.ratio * 100)}%</b></div>
            <div class="syfe-extra-progress"><span style="width:${Math.round(p.ratio * 100)}%;background:${esc(g.color || "var(--b3-theme-primary)")}"></span></div>
        </div>`;
    }).join("") + `<div class="syfe-start__dash-empty" data-dash-action="open-planner">共 ${goals.length} 个进行中目标</div>`;
}

function focusHTML(): string {
    const data = getData();
    const today = todayKey();
    const start = addDays(today, -6);
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    const todaySec = sessions.filter(s => s.dateKey === today).reduce((n, s) => n + (s.seconds || 0), 0);
    const weekSec = sessions.filter(s => s.dateKey >= start && s.dateKey <= today).reduce((n, s) => n + (s.seconds || 0), 0);
    const tomatoes = sessions.filter(s => s.dateKey === today && s.mode === "pomodoro" && s.phase === "focus").length;
    return `<div class="syfe-extra-kvgrid">
        <div><b>${esc(formatHumanDuration(todaySec))}</b><span>今日专注</span></div>
        <div><b>${esc(formatHumanDuration(weekSec))}</b><span>本周专注</span></div>
        <div><b>${tomatoes}</b><span>今日番茄</span></div>
    </div>
    <div class="syfe-start__dash-empty" data-dash-action="open-planner">点击打开规划器计时器</div>`;
}

function scheduleHTML(): string {
    const today = todayKey();
    const tasks = getTasks().filter(t => t.status !== "done" && t.due === today);
    const specials = getCountdowns().filter(c => c.repeatYearly ? c.date.slice(5) === today.slice(5) : c.date === today);
    const rows: string[] = [];
    for (const t of tasks.slice(0, 5)) {
        rows.push(`<div class="syfe-start__dash-row" data-dash-action="open-planner" title="${escAttr(t.title)}">
            <span class="syfe-start__dash-doc">${t.priority >= 3 ? "🔴" : t.priority === 2 ? "🟠" : "☐"} ${esc(t.title)}</span>
            <span class="syfe-start__dash-time">${esc(t.dueTime || "今天")}</span>
        </div>`);
    }
    for (const c of specials.slice(0, 3)) {
        rows.push(`<div class="syfe-start__dash-row" data-dash-action="open-planner" title="${escAttr(c.note || c.title)}">
            <span class="syfe-start__dash-doc">${esc(c.icon || "📅")} ${esc(c.title)}</span>
            <span class="syfe-start__dash-time">${c.kind === "since" ? "纪念日" : "今日"}</span>
        </div>`);
    }
    return rows.length ? rows.join("") : `<div class="syfe-start__dash-empty">今天没有到期任务或纪念日</div>`;
}

function dictionaryHTML(): string {
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="dict" placeholder="输入英文单词…" value="${escAttr(readLS(LS.dict))}">
        <button class="b3-button b3-button--outline" data-extra-action="dict-lookup">查词</button>
    </div>
    <div id="syfe-extra-dict" class="syfe-extra-result"><div class="syfe-start__dash-empty">输入单词后点击查词</div></div>`;
}

const WEB_REFRESH_OPTIONS: Array<[number, string]> = [
    [0, "不自动刷新"],
    [30, "每 30 秒"],
    [60, "每 60 秒"],
    [300, "每 5 分钟"],
];
let webRefreshTimer: number | null = null;

function stopWebRefreshTimer(): void {
    if (webRefreshTimer != null) {
        window.clearInterval(webRefreshTimer);
        webRefreshTimer = null;
    }
}

function syncWebRefreshTimer(): void {
    stopWebRefreshTimer();
    if (isExternalCallsDisabled()) return;
    const url = readLS(LS.webUrl).trim();
    const sec = Number(readLS(LS.webRefresh, "0")) || 0;
    if (!url || sec <= 0) return;
    webRefreshTimer = window.setInterval(() => {
        document.querySelectorAll<HTMLElement>("#syfe-extra-web").forEach(host => {
            if (!host.offsetParent) return;
            const iframe = host.querySelector("iframe");
            if (iframe) iframe.src = url;
        });
    }, Math.max(10, sec) * 1000);
}

const HEAT_METRICS: Array<[string, string, string]> = [
    ["new", "新建文档", "篇"],
    ["updated", "更新文档", "篇"],
    ["chars", "内容字符", "字"],
    ["attrdate", "自定义属性 · 日期分布", "项"],
    ["attrnum", "自定义属性 · 求和（按更新日）", ""],
];
let heatAdvTimer: number | null = null;

function compactDate(d: Date): string {
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

function normalizeHeatTint(raw: string): string {
    const text = String(raw || "").trim().replace(/^#/, "");
    if (!text) return "";
    const full = text.length === 3 ? text.replace(/./g, c => c + c) : text;
    return /^[0-9a-fA-F]{6}$/.test(full) ? `#${full.toLowerCase()}` : "";
}

function applyHeatTint(host?: HTMLElement | null): void {
    const el = host || document.getElementById("syfe-extra-heatadv");
    if (!el) return;
    const tint = normalizeHeatTint(readLS(LS.heatTint, ""));
    if (tint) {
        el.classList.add("has-heat-tint");
        el.style.setProperty("--syfe-heat-tint", tint);
    } else {
        el.classList.remove("has-heat-tint");
        el.style.removeProperty("--syfe-heat-tint");
    }
}

function heatAdvHTML(): string {
    const metricRaw = readLS(LS.heatMetric, "new");
    const metric = HEAT_METRICS.some(([id]) => id === metricRaw) ? metricRaw : "new";
    const attr = readLS(LS.heatAttr, "");
    const tint = normalizeHeatTint(readLS(LS.heatTint, ""));
    return `<div class="syfe-extra-inline syfe-extra-heatadv-bar">
        <select class="b3-select" data-extra-field="heatMetric" title="热力图指标">
            ${HEAT_METRICS.map(([id, label]) => `<option value="${id}"${id === metric ? " selected" : ""}>${label}</option>`).join("")}
        </select>
        <input class="b3-text-field fn__flex-1" data-extra-field="heatAttr" placeholder="自定义属性名（如 custom-date / custom-score，仅自定义指标用）" value="${escAttr(attr)}">
        <label class="syfe-extra-heatadv-tint"><span>网格颜色</span><input type="color" data-extra-field="heatTint" value="${tint || "#3478f6"}" title="自定义热力图网格颜色"></label>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="heatadv-tint-reset" title="清除自定义颜色，跟随主题">跟随主题</button>
        <button class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="heatadv-load">应用</button>
    </div>
    <div id="syfe-extra-heatadv" class="syfe-extra-heatadv${tint ? " has-heat-tint" : ""}"${tint ? ` style="--syfe-heat-tint:${tint}"` : ""}><div class="syfe-start__dash-empty">加载热力图…</div></div>`;
}

function renderHeatAdv(map: Map<string, number>, metric: string, attr: string): void {
    const def = HEAT_METRICS.find(([id]) => id === metric) || HEAT_METRICS[0];
    const unit = def[2];
    const today = new Date();
    const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const start = new Date(end);
    start.setDate(start.getDate() - 364);
    const dow = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - dow);
    let max = 0;
    map.forEach(v => { if (v > max) max = v; });
    const cells: string[] = [];
    const cursor = new Date(start);
    while (cursor <= end) {
        const key = compactDate(cursor);
        const count = map.get(key) || 0;
        const level = count <= 0 ? 0 : Math.max(1, Math.min(3, Math.ceil((count / (max || 1)) * 3)));
        const label = `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)} · ${metric === "chars" ? count.toLocaleString() : count}${unit}`;
        cells.push(`<span class="syfe-start__heat syfe-start__heat--${level}" title="${esc(label)}"></span>`);
        cursor.setDate(cursor.getDate() + 1);
    }
    const hint = metric === "attrdate" || metric === "attrnum"
        ? (attr ? `属性：${attr}` : "请填写自定义属性名后点击应用")
        : `指标：${def[1]}`;
    setHTML("syfe-extra-heatadv", `<div class="syfe-start__heatmap">${cells.join("")}</div>
        <div class="syfe-start__heat-legend"><span>少</span><i class="syfe-start__heat syfe-start__heat--0"></i><i class="syfe-start__heat syfe-start__heat--1"></i><i class="syfe-start__heat syfe-start__heat--2"></i><i class="syfe-start__heat syfe-start__heat--3"></i><span>多</span><span class="syfe-start__dash-time syfe-extra-heatadv-hint">${esc(hint)}</span></div>`);
    applyHeatTint();
}

async function loadHeatAdv(): Promise<void> {
    const host = document.getElementById("syfe-extra-heatadv");
    if (!host) return;
    applyHeatTint(host);
    const metricRaw = readLS(LS.heatMetric, "new");
    const metric = HEAT_METRICS.some(([id]) => id === metricRaw) ? metricRaw : "new";
    const attr = readLS(LS.heatAttr, "").trim();
    const map = new Map<string, number>();
    const end = new Date();
    const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 364);
    const startStamp = compactDate(start);
    try {
        if (metric === "new" || metric === "updated") {
            const col = metric === "updated" ? "updated" : "created";
            const rows = await querySQL(`SELECT substr(${col}, 1, 8) AS day, COUNT(*) AS n FROM blocks WHERE type = 'd' AND ${col} >= '${startStamp}' GROUP BY day`);
            for (const r of rows || []) {
                const day = String(r?.day || "");
                const n = Number(r?.n) || 0;
                if (day && n > 0) map.set(day, n);
            }
        } else if (metric === "chars") {
            const rows = await querySQL(`SELECT substr(updated, 1, 8) AS day, SUM(length(content)) AS n FROM blocks WHERE updated >= '${startStamp}' GROUP BY day`);
            for (const r of rows || []) {
                const day = String(r?.day || "");
                const n = Number(r?.n) || 0;
                if (day && n > 0) map.set(day, n);
            }
        } else if (metric === "attrdate") {
            if (!attr) { setHTML("syfe-extra-heatadv", `<div class="syfe-start__dash-empty">请输入自定义属性名（如 custom-date）后点击应用</div>`); return; }
            const safe = attr.replace(/'/g, "''");
            const rows = await querySQL(`SELECT value FROM attributes WHERE name = '${safe}' LIMIT 8000`);
            const startKey = compactDate(start);
            for (const r of rows || []) {
                const m = /(\d{4})[-/.]?(\d{2})[-/.]?(\d{2})/.exec(String(r?.value || ""));
                if (!m) continue;
                const day = `${m[1]}${m[2]}${m[3]}`;
                if (day >= startKey && day <= compactDate(end)) map.set(day, (map.get(day) || 0) + 1);
            }
        } else if (metric === "attrnum") {
            if (!attr) { setHTML("syfe-extra-heatadv", `<div class="syfe-start__dash-empty">请输入自定义属性名（如 custom-score）后点击应用</div>`); return; }
            const safe = attr.replace(/'/g, "''");
            const rows = await querySQL(`SELECT a.value AS v, b.updated AS updated FROM attributes a JOIN blocks b ON b.id = a.block_id WHERE a.name = '${safe}' LIMIT 8000`);
            for (const r of rows || []) {
                const day = String(r?.updated || "").slice(0, 8);
                const n = Number(r?.v);
                if (day >= startStamp && Number.isFinite(n)) map.set(day, (map.get(day) || 0) + n);
            }
        }
        renderHeatAdv(map, metric, attr);
    } catch (e) {
        setHTML("syfe-extra-heatadv", `<div class="syfe-start__dash-empty">热力图读取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

async function loadVaultStats(plugin: any): Promise<void> {
    const host = document.getElementById("syfe-extra-vaultstats");
    if (!host) return;
    try {
        const [docCountRows, assetCountRows, pathRows, tags] = await Promise.all([
            querySQL("SELECT COUNT(*) AS n FROM blocks WHERE type = 'd'"),
            querySQL("SELECT COUNT(*) AS n FROM assets"),
            querySQL("SELECT hpath FROM blocks WHERE type = 'd' LIMIT 8000"),
            getNativeTags().catch(() => []),
        ]);
        const notes = Number(docCountRows?.[0]?.n) || 0;
        const attachments = Number(assetCountRows?.[0]?.n) || 0;
        const folders = new Set<string>();
        for (const r of pathRows || []) {
            const segs = String(r?.hpath || "").split("/").filter(Boolean);
            for (let i = 1; i < segs.length; i++) folders.add(segs.slice(0, i).join("/"));
        }
        let streak = 0;
        try {
            if (plugin) streak = dailyLogStreak(await listDailyLogs(plugin));
        } catch {
            streak = 0;
        }
        setHTML("syfe-extra-vaultstats", `<div class="syfe-extra-kvgrid syfe-extra-vaultstats-grid">
            <div><b id="syfe-vs-notes">${notes}</b><span>笔记</span></div>
            <div><b id="syfe-vs-assets">${attachments}</b><span>附件</span></div>
            <div><b id="syfe-vs-folders">${folders.size}</b><span>文件夹</span></div>
            <div><b id="syfe-vs-tags">${Array.isArray(tags) ? tags.length : 0}</b><span>标签</span></div>
            <div><b id="syfe-vs-streak">${streak}</b><span>每日记录连续</span></div>
        </div>`);
    } catch (e) {
        setHTML("syfe-extra-vaultstats", `<div class="syfe-start__dash-empty">库统计读取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

function webFrameHTML(url: string, emptyText: string): string {
    if (!url) return `<div class="syfe-start__dash-empty">${esc(emptyText)}</div>`;
    if (isExternalCallsDisabled()) {
        return `<div class="syfe-start__dash-empty">已禁用外部网络调用，网页嵌入已关闭（可在起始页外观设置中开启）</div>`;
    }
    return `<iframe src="${escAttr(url)}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" referrerpolicy="no-referrer"></iframe>`;
}

function webHTML(): string {
    const url = readLS(LS.webUrl);
    const refresh = Number(readLS(LS.webRefresh, "0")) || 0;
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="webUrl" placeholder="https://example.com" value="${escAttr(url)}">
        <select class="b3-select syfe-extra-web-refresh" data-extra-field="webRefresh" title="自动刷新间隔">
            ${WEB_REFRESH_OPTIONS.map(([sec, label]) => `<option value="${sec}"${sec === refresh ? " selected" : ""}>${label}</option>`).join("")}
        </select>
        <button class="b3-button b3-button--outline" data-extra-action="web-load">加载</button>
        <button class="b3-button b3-button--text" data-extra-action="open-url" data-url="${escAttr(url)}">打开</button>
    </div>
    <div id="syfe-extra-web" class="syfe-extra-web">${webFrameHTML(url, "输入网址后点击加载嵌入网页")}</div>`;
}

type LaunchpadKind = "link" | "note" | "command" | "folder";
interface LaunchpadItem {
    id: string;
    label: string;
    kind: LaunchpadKind;
    value: string;
    color: string;
    colSpan: number;
    rowSpan: number;
}
const LAUNCHPAD_KINDS: Array<[LaunchpadKind, string]> = [
    ["link", "链接"],
    ["note", "笔记"],
    ["command", "命令"],
    ["folder", "文件夹"],
];
const LAUNCHPAD_COLORS: Array<[string, string]> = [
    ["default", "默认"],
    ["blue", "蓝色"],
    ["green", "绿色"],
    ["orange", "橙色"],
    ["purple", "紫色"],
    ["red", "红色"],
];
const LAUNCHPAD_COLS = [3, 4, 6];
let launchpadEditingId = "";

function readLaunchpadItems(): LaunchpadItem[] {
    try {
        const raw = JSON.parse(readLS(LS.launchpad, "[]") || "[]");
        if (!Array.isArray(raw)) return [];
        return raw.filter((x: any) => x && typeof x === "object" && x.value).map((x: any, i: number) => ({
            id: String(x.id || `lp-${i}`),
            label: String(x.label || x.value || "入口"),
            kind: (["link", "note", "command", "folder"].includes(x.kind) ? x.kind : "link") as LaunchpadKind,
            value: String(x.value || ""),
            color: LAUNCHPAD_COLORS.some(([c]) => c === x.color) ? String(x.color) : "default",
            colSpan: Math.max(1, Math.min(4, Number(x.colSpan) || 1)),
            rowSpan: Math.max(1, Math.min(2, Number(x.rowSpan) || 1)),
        }));
    } catch {
        return [];
    }
}

function writeLaunchpadItems(items: LaunchpadItem[]): void {
    writeLS(LS.launchpad, JSON.stringify(items));
}

function launchpadInnerHTML(editingItem?: LaunchpadItem): string {
    const items = readLaunchpadItems();
    const colsRaw = Number(readLS(LS.launchpadCols, "4"));
    const cols = LAUNCHPAD_COLS.includes(colsRaw) ? colsRaw : 4;
    const formOpen = !!editingItem;
    const commands = listPluginCommands(getCommandHost());
    const kindIcon = (kind: string) => kind === "link" ? "🔗" : kind === "command" ? "⌘" : kind === "folder" ? "📁" : "📝";
    const grid = items.length
        ? items.map(it => `<div class="syfe-extra-lp-item syfe-extra-lp-item--${escAttr(it.color)}" style="grid-column:span ${it.colSpan};grid-row:span ${it.rowSpan}" data-lp-item="${escAttr(it.id)}" title="${escAttr(it.value)}">
            <button type="button" class="syfe-extra-lp-main" data-extra-action="launchpad-run" data-id="${escAttr(it.id)}">
                <span class="syfe-extra-lp-icon">${kindIcon(it.kind)}</span>
                <span class="syfe-extra-lp-label">${esc(it.label || it.value)}</span>
            </button>
            <span class="syfe-extra-lp-ops">
                <button type="button" class="syfe-extra-lp-op" data-extra-action="launchpad-edit" data-id="${escAttr(it.id)}" title="编辑">✎</button>
                <button type="button" class="syfe-extra-lp-op" data-extra-action="launchpad-delete" data-id="${escAttr(it.id)}" title="删除">×</button>
            </span>
        </div>`).join("")
        : `<div class="syfe-start__dash-empty syfe-extra-lp-empty">还没有快捷入口，点击「＋ 添加入口」创建链接、笔记、命令或文件夹。</div>`;
    const edit = editingItem;
    return `<div class="syfe-extra-lp-bar">
        <span class="syfe-start__dash-time">${items.length} 个入口</span>
        <span class="fn__flex-1"></span>
        <label class="syfe-extra-lp-cols">网格列数
            <select class="b3-select syfe-select--compact-sm" data-extra-field="launchpadCols">${LAUNCHPAD_COLS.map(n => `<option value="${n}"${n === cols ? " selected" : ""}>${n} 列</option>`).join("")}</select>
        </label>
        <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="launchpad-add-toggle">${formOpen ? "收起表单" : "＋ 添加入口"}</button>
    </div>
    <div class="syfe-extra-lp-form" id="syfe-extra-lp-form"${formOpen ? "" : " hidden"}>
        <input class="b3-text-field" data-extra-field="lpLabel" placeholder="显示标签（留空用目标值）" value="${escAttr(edit?.label || "")}">
        <select class="b3-select syfe-select--compact-sm" data-extra-field="lpKind">${LAUNCHPAD_KINDS.map(([id, label]) => `<option value="${id}"${edit?.kind === id ? " selected" : ""}>${label}</option>`).join("")}</select>
        <input class="b3-text-field fn__flex-1" data-extra-field="lpValue" list="syfe-extra-lp-cmdlist" placeholder="URL / 笔记路径或块 ID / 命令 langKey（可从下拉选） / 文件夹路径" value="${escAttr(edit?.value || "")}">
        <select class="b3-select syfe-select--compact-sm" data-extra-field="lpColor">${LAUNCHPAD_COLORS.map(([id, label]) => `<option value="${id}"${(edit?.color || "default") === id ? " selected" : ""}>${label}</option>`).join("")}</select>
        <label>列宽 <select class="b3-select syfe-select--compact-sm" data-extra-field="lpColSpan">${[1, 2, 3, 4].map(n => `<option value="${n}"${(edit?.colSpan || 1) === n ? " selected" : ""}>${n}</option>`).join("")}</select></label>
        <label>行高 <select class="b3-select syfe-select--compact-sm" data-extra-field="lpRowSpan">${[1, 2].map(n => `<option value="${n}"${(edit?.rowSpan || 1) === n ? " selected" : ""}>${n}</option>`).join("")}</select></label>
        <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="launchpad-save">${edit ? "保存修改" : "保存入口"}</button>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="launchpad-cancel">取消</button>
    </div>
    <datalist id="syfe-extra-lp-cmdlist">${commands.map(c => `<option value="${escAttr(c.langKey)}">${esc(c.name)}</option>`).join("")}</datalist>
    <div class="syfe-extra-lp-grid" style="--lp-cols:${cols}">${grid}</div>`;
}

function launchpadHTML(): string {
    return `<div id="syfe-extra-launchpad" class="syfe-extra-launchpad">${launchpadInnerHTML()}</div>`;
}

function rerenderLaunchpadCard(plugin: any): void {
    void plugin;
    const editing = launchpadEditingId ? readLaunchpadItems().find(it => it.id === launchpadEditingId) : undefined;
    setHTML("syfe-extra-launchpad", launchpadInnerHTML(editing));
}

function fileviewHTML(): string {
    const path = readLS(LS.fileviewPath);
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="fileviewPath" placeholder="文档路径，如 notes/demo.md" value="${escAttr(path)}">
        <button class="b3-button b3-button--outline" data-extra-action="fileview-load">预览</button>
        <button class="b3-button b3-button--text" data-extra-action="fileview-open">打开</button>
    </div>
    <div id="syfe-extra-fileview" class="syfe-extra-result"><div class="syfe-start__dash-empty">输入路径后点击预览</div></div>`;
}

function embedHTML(): string {
    const path = readLS(LS.embedPath);
    const section = readLS(LS.embedSection);
    const showHeading = readLS(LS.embedShowHeading, "1") !== "0";
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="embedPath" placeholder="任意文件：notes/a.md、assets/a.png、canvas/a.canvas、a.excalidraw、a.pdf…" value="${escAttr(path)}">
        <input class="b3-text-field syfe-extra-embed-section-input" data-extra-field="embedSection" placeholder="节（可选）：#标题 或 #^块" value="${escAttr(section)}">
        <button class="b3-button b3-button--outline" data-extra-action="embed-load">嵌入预览</button>
        <button class="b3-button b3-button--text" data-extra-action="embed-open">打开</button>
    </div>
    <label class="syfe-extra-inline syfe-extra-embed-showhead"><input type="checkbox" data-extra-field="embedShowHeading"${showHeading ? " checked" : ""}><span>显示节标题</span><span class="syfe-start__dash-time">仅 Markdown 笔记；写入如 #Today、## 计划、![[Note#Today]] 或 #^block</span></label>
    <div id="syfe-extra-embed" class="syfe-extra-result syfe-extra-embed"><div class="syfe-start__dash-empty">支持笔记 / 图片 / Canvas / Excalidraw / PDF / 音视频 / 文本</div></div>`;
}

const RECENT_TYPE_GROUPS: Array<[string, string]> = [
    ["doc", "思源文档"], ["md", "Markdown"], ["image", "图片"], ["pdf", "PDF"], ["canvas", "画布"], ["other", "其他文件"],
];

function recentSource(): "modified" | "opened" {
    return readLS(LS.recentSource, "modified") === "opened" ? "opened" : "modified";
}

function recentViewMode(): "list" | "tiles" {
    return readLS(LS.recentView, "list") === "tiles" ? "tiles" : "list";
}

function recentSelectedTypes(): string[] {
    try {
        const raw = readLS(LS.recentTypes, "");
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const valid = new Set(RECENT_TYPE_GROUPS.map(g => g[0]));
        return parsed.filter((id: any) => typeof id === "string" && valid.has(id));
    } catch {
        return [];
    }
}

function recentFilePathExists(path: string): boolean {
    try {
        if (!path) return false;
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) && !/^[A-Za-z]:[\\/]/.test(path)) return true;
        const full = path.startsWith("/") ? toSystemPath(path) : path;
        const fs = (window as any)?.require?.("fs");
        if (!fs?.existsSync) return true;
        return !!fs.existsSync(full);
    } catch {
        return true;
    }
}

function recentTypeOf(entry: RecentEntry): string {
    if (entry.kind === "doc") return "doc";
    const path = String(entry.path || "").split(/[?#]/)[0];
    const ext = (path.split(".").pop() || "").toLowerCase();
    if (ext === "md" || ext === "markdown") return "md";
    if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "tif", "tiff"].includes(ext)) return "image";
    if (ext === "pdf") return "pdf";
    if (ext === "canvas") return "canvas";
    return "other";
}

function recentFileFallbackIcon(path: string): string {
    const type = recentTypeOf({kind: "file", path, ts: 0});
    if (type === "md") return "📝";
    if (type === "image") return "🖼️";
    if (type === "pdf") return "📕";
    if (type === "canvas") return "🗺️";
    return "📄";
}

function recentChipsHTML(): string {
    const selected = new Set(recentSelectedTypes());
    const all = selected.size === 0;
    return RECENT_TYPE_GROUPS.map(([id, label]) => {
        const on = all || selected.has(id);
        return `<button type="button" class="syfe-extra-search__chip${on ? " is-active" : ""}" data-extra-action="recent-type" data-type="${id}" aria-pressed="${on}" title="点击筛选最近打开的类型；全部取消恢复全部">${label}</button>`;
    }).join("") + `<span class="syfe-start__dash-time" data-recent-types-hint>${all ? "全部类型" : `已选 ${selected.size} 类`}</span>`;
}

function recentHTML(): string {
    const count = Math.max(1, Math.min(50, Math.round(Number(readLS(LS.recentCount, "8")) || 8)));
    const prop = readLS(LS.recentTitleProp, "");
    const source = recentSource();
    const view = recentViewMode();
    const auto = readLS(LS.recentAuto, "") === "1";
    return `<div class="syfe-extra-recent">
        <div class="syfe-extra-inline syfe-extra-recent__cfg">
            <select class="b3-select syfe-extra-recent__sel syfe-select--compact" data-extra-field="recentSource" title="列表来源">
                <option value="modified"${source === "modified" ? " selected" : ""}>最近修改</option>
                <option value="opened"${source === "opened" ? " selected" : ""}>最近打开</option>
            </select>
            <select class="b3-select syfe-extra-recent__sel syfe-select--compact" data-extra-field="recentView" title="显示方式">
                <option value="list"${view === "list" ? " selected" : ""}>列表</option>
                <option value="tiles"${view === "tiles" ? " selected" : ""}>平铺</option>
            </select>
            <label class="syfe-extra-slide-interval" data-recent-count-wrap${auto ? ' style="display:none;"' : ""}>数量 <input type="number" class="b3-text-field" min="1" max="50" data-extra-field="recentCount" value="${count}"></label>
            <label class="syfe-extra-inline syfe-extra-recent__auto" title="按卡片高度自动显示尽可能多的条目（固定高度 / 自由画布卡片最明显）"><input type="checkbox" data-extra-field="recentAuto"${auto ? " checked" : ""}><span>适应高度</span></label>
            <input class="b3-text-field fn__flex-1" data-extra-field="recentTitleProp" placeholder="标题属性（可选，如 aliases / 自定义属性名）" value="${escAttr(prop)}">
            <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="recent-refresh">刷新</button>
        </div>
        <div class="syfe-extra-search__chips syfe-extra-recent__types" data-recent-types-row${source === "opened" ? "" : ' style="display:none;"'}>${recentChipsHTML()}</div>
        <div id="syfe-extra-recent-list" class="syfe-start__dash-list${view === "tiles" ? " syfe-extra-recent__tiles" : ""}"><div class="syfe-start__dash-empty">读取中…</div></div>
    </div>`;
}

function syncRecentCfgDom(): void {
    const auto = readLS(LS.recentAuto, "") === "1";
    const opened = recentSource() === "opened";
    document.querySelectorAll<HTMLElement>(".syfe-extra-recent").forEach(wrap => {
        wrap.querySelectorAll<HTMLElement>("[data-recent-count-wrap]").forEach(el => { el.style.display = auto ? "none" : ""; });
        wrap.querySelectorAll<HTMLElement>("[data-recent-types-row]").forEach(el => { el.style.display = opened ? "" : "none"; });
    });
    paintRecentTypeChips();
}

function paintRecentTypeChips(): void {
    const selected = new Set(recentSelectedTypes());
    const all = selected.size === 0;
    document.querySelectorAll<HTMLElement>('[data-extra-action="recent-type"]').forEach(btn => {
        const id = btn.dataset.type || "";
        const on = all || selected.has(id);
        btn.classList.toggle("is-active", on);
        btn.setAttribute("aria-pressed", String(on));
    });
    document.querySelectorAll<HTMLElement>("[data-recent-types-hint]").forEach(el => {
        el.textContent = all ? "全部类型" : `已选 ${selected.size} 类`;
    });
}

function fitRecentLists(): void {
    const auto = readLS(LS.recentAuto, "") === "1";
    document.querySelectorAll<HTMLElement>(".syfe-extra-recent").forEach(wrap => {
        const list = wrap.querySelector<HTMLElement>("#syfe-extra-recent-list");
        if (!list) return;
        if (!auto) {
            list.style.maxHeight = "";
            list.classList.remove("syfe-extra-recent__fit");
            return;
        }
        const card = wrap.closest(".syfe-start__dash-card") as HTMLElement | null;
        if (!card || !card.isConnected) return;
        const cardRect = card.getBoundingClientRect();
        const listRect = list.getBoundingClientRect();
        const avail = cardRect.bottom - listRect.top - 12;
        // 仅在卡片高度受限（自由画布 / 显式固定高度 / 弹窗限高）时裁切；普通流式卡片保持完整列表
        if (cardRect.height > 0 && list.scrollHeight > avail + 4) {
            list.style.maxHeight = `${Math.max(0, Math.floor(avail))}px`;
            list.classList.add("syfe-extra-recent__fit");
        } else {
            list.style.maxHeight = "";
            list.classList.remove("syfe-extra-recent__fit");
        }
    });
}

let recentListenersBound = false;

function bindRecentListeners(): void {
    if (recentListenersBound) return;
    recentListenersBound = true;
    window.addEventListener(RECENTS_CHANGED_EVENT, () => {
        if (recentSource() === "opened" && document.querySelector("#syfe-extra-recent-list")) void loadRecent();
    });
    window.addEventListener("resize", () => fitRecentLists());
    window.addEventListener("focus", () => {
        if (document.querySelector("#syfe-extra-recent-list")) scheduleRecentReload();
    });
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden && document.querySelector("#syfe-extra-recent-list")) scheduleRecentReload();
    });
}

function recentItemHTML(cfg: {title: string; icon: string; fallback: string; time: string; titleAttr: string; attrs: string; tiles: boolean}): string {
    if (cfg.tiles) {
        return `<div class="syfe-extra-recent__tile" ${cfg.attrs} title="${escAttr(cfg.titleAttr)}">
            <span class="syfe-extra-recent__tile-icon">${noteIconHTML(cfg.icon, cfg.fallback)}</span>
            <span class="syfe-extra-recent__tile-title">${esc(cfg.title)}</span>
            <span class="syfe-start__dash-time">${esc(cfg.time)}</span>
        </div>`;
    }
    return `<div class="syfe-start__dash-row syfe-extra-recent__row" ${cfg.attrs} title="${escAttr(cfg.titleAttr)}">
        <span class="syfe-start__dash-doc">${noteIconHTML(cfg.icon, cfg.fallback)} ${esc(cfg.title)}</span>
        <span class="syfe-start__dash-time">${esc(cfg.time)}</span>
    </div>`;
}

function recentUpdatedParts(raw: unknown): {text: string; full: string} {
    const s = String(raw ?? "").trim();
    let d: Date | null = null;
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?$/.exec(s);
    if (m) d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
    else if (s) {
        const t = Date.parse(s);
        if (Number.isFinite(t)) d = new Date(t);
    }
    if (!d || Number.isNaN(d.getTime())) return {text: "", full: s};
    const pad = (n: number) => String(n).padStart(2, "0");
    const full = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const diff = Date.now() - d.getTime();
    if (diff >= 0 && diff < 60_000) return {text: "刚刚", full};
    if (diff >= 0 && diff < 3_600_000) return {text: `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`, full};
    if (diff >= 0 && diff < 86_400_000) return {text: `${Math.max(1, Math.floor(diff / 3_600_000))} 小时前`, full};
    if (diff >= 0 && diff < 86_400_000 * 7) return {text: `${Math.max(1, Math.floor(diff / 86_400_000))} 天前`, full};
    return {text: full.slice(0, 10), full};
}

function recentPropTitle(raw: string): string {
    let value = String(raw || "").trim();
    if (!value) return "";
    try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) value = String(parsed[0] ?? "");
        else if (parsed && typeof parsed === "object") value = String((parsed as any).value ?? "");
        else value = String(parsed ?? "");
    } catch {
        // 普通字符串属性
    }
    return value.replace(/^["']+|["']+$/g, "").trim();
}

async function loadRecent(): Promise<void> {
    bindRecentListeners();
    const host = "syfe-extra-recent-list";
    const auto = readLS(LS.recentAuto, "") === "1";
    const count = Math.max(1, Math.min(50, Math.round(Number(readLS(LS.recentCount, "8")) || 8)));
    const limitCount = auto ? 50 : count;
    const tiles = recentViewMode() === "tiles";
    document.querySelectorAll<HTMLElement>(`[id="${host}"]`).forEach(el => el.classList.toggle("syfe-extra-recent__tiles", tiles));
    if (recentSource() === "opened") {
        try {
            const allEntries = (getRecentEntries() || []).filter(e => e.kind === "doc" || recentFilePathExists(String(e.path || "")));
            const selected = new Set(recentSelectedTypes());
            const filtered = allEntries.filter(e => selected.size === 0 || selected.has(recentTypeOf(e)));
            const shown = filtered.slice(0, limitCount);
            if (!shown.length) {
                setHTML(host, `<div class="syfe-start__dash-empty">${allEntries.length ? "没有符合类型筛选的最近打开条目" : "还没有最近打开的文件或文档"}</div>`);
                fitRecentLists();
                return;
            }
            const propRaw = readLS(LS.recentTitleProp, "").trim().replace(/^custom-/i, "");
            const titleMap = new Map<string, string>();
            const iconMap = new Map<string, string>();
            const docEntries = shown.filter((e): e is Extract<RecentEntry, {kind: "doc"}> => e.kind === "doc");
            const docIds = docEntries.map(e => `'${String(e.id || "").replace(/'/g, "''")}'`).join(",");
            if (docEntries.length && docIds) {
                try {
                    const attrs = await querySQL(`SELECT block_id, name, value FROM attributes WHERE lower(name) IN ('icon','iconize','emoji','custom-icon','custom-iconize') AND block_id IN (${docIds}) LIMIT 120`);
                    for (const a of attrs || []) {
                        const id = String(a?.block_id || "");
                        if (!id || iconMap.has(id)) continue;
                        const icon = rememberNoteIcon("doc", id, recentPropTitle(String(a?.value || "")));
                        if (icon) iconMap.set(id, icon);
                    }
                } catch {
                    // 属性图标读取失败时回退到 IAL / 缓存
                }
                try {
                    const rows = await querySQL(`SELECT id, substr(ial, 1, 800) AS ial FROM blocks WHERE id IN (${docIds}) LIMIT 100`);
                    for (const r of rows || []) {
                        const id = String(r?.id || "");
                        const ialIcon = iconFromIAL(r?.ial);
                        if (id && ialIcon) {
                            rememberNoteIcon("doc", id, ialIcon);
                            if (!iconMap.has(id)) iconMap.set(id, ialIcon);
                        }
                    }
                } catch {
                    // IAL 读取失败时回退缓存
                }
                if (propRaw) {
                    const prop = propRaw.replace(/'/g, "''").toLowerCase();
                    try {
                        const attrs = await querySQL(`SELECT block_id, value FROM attributes WHERE lower(name) IN ('${prop}', 'custom-${prop}') AND block_id IN (${docIds}) LIMIT 200`);
                        for (const a of attrs || []) {
                            const id = String(a?.block_id || "");
                            const title = recentPropTitle(String(a?.value || ""));
                            if (id && title && !titleMap.has(`doc:${id}`)) titleMap.set(`doc:${id}`, title);
                        }
                    } catch {
                        // 属性读取失败时回退存储的文档标题
                    }
                }
            }
            const fileEntries = shown.filter((e): e is Extract<RecentEntry, {kind: "file"}> => e.kind === "file");
            await Promise.all(fileEntries.map(async e => {
                const path = String(e.path || "");
                if (!path) return;
                const key = `file:${path}`;
                try {
                    const icon = await readFileFrontmatterIcon(path);
                    if (icon) iconMap.set(key, icon);
                } catch {
                    // 忽略单个文件图标读取失败
                }
                if (propRaw) {
                    try {
                        const title = await readFileFrontmatterTitle(path, propRaw);
                        if (title) titleMap.set(key, title);
                    } catch {
                        // 忽略单个文件标题属性读取失败
                    }
                }
            }));
            const html = shown.map(e => {
                const when = recentUpdatedParts(new Date(Number(e.ts) || Date.now()).toISOString());
                if (e.kind === "doc") {
                    const id = String(e.id || "");
                    if (!id) return "";
                    const fallback = String(e.title || "未命名").replace(/\s+/g, " ").trim() || "未命名";
                    const title = titleMap.get(`doc:${id}`) || fallback;
                    const icon = iconMap.get(id) || cachedNoteIcon("doc", id);
                    const titleAttr = `${e.hpath || title}${when.full ? ` · ${when.full}` : ""}`;
                    return recentItemHTML({
                        title, icon, fallback: "📄", time: when.text, titleAttr, tiles,
                        attrs: `data-extra-action="recent-open" data-recent-kind="doc" data-recent-id="${escAttr(id)}"`,
                    });
                }
                const path = String(e.path || "");
                if (!path) return "";
                const base = basename(path) || path;
                const title = titleMap.get(`file:${path}`) || base;
                const icon = iconMap.get(`file:${path}`) || cachedNoteIcon("file", path);
                const titleAttr = `${path}${when.full ? ` · ${when.full}` : ""}`;
                return recentItemHTML({
                    title, icon, fallback: recentFileFallbackIcon(path), time: when.text, titleAttr, tiles,
                    attrs: `data-extra-action="recent-open" data-recent-kind="file" data-recent-path="${escAttr(path)}"`,
                });
            }).filter(Boolean);
            setHTML(host, html.length ? html.join("") : `<div class="syfe-start__dash-empty">没有可显示的最近打开条目</div>`);
            fitRecentLists();
        } catch (e) {
            setHTML(host, `<div class="syfe-start__dash-empty">最近打开读取失败：${esc((e as Error)?.message || e)}</div>`);
        }
        return;
    }
    try {
        const rows = await querySQL(`SELECT id, content, hpath, updated, substr(ial, 1, 800) AS ial FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT ${limitCount}`);
        const list = rows || [];
        const titleMap = new Map<string, string>();
        const iconMap = new Map<string, string>();
        const ids = list.map(r => `'${String(r?.id || "").replace(/'/g, "''")}'`).join(",");
        if (list.length && ids) {
            try {
                const attrs = await querySQL(`SELECT block_id, name, value FROM attributes WHERE lower(name) IN ('icon','iconize','emoji','custom-icon','custom-iconize') AND block_id IN (${ids}) LIMIT 120`);
                for (const a of attrs || []) {
                    const id = String(a?.block_id || "");
                    const val = recentPropTitle(String(a?.value || ""));
                    if (id && val && !iconMap.has(id)) {
                        const icon = rememberNoteIcon("doc", id, val);
                        if (icon) iconMap.set(id, icon);
                    }
                }
            } catch {
                // 属性图标读取失败时回退到 IAL icon
            }
        }
        for (const r of list) {
            const id = String(r?.id || "");
            const ialIcon = iconFromIAL(r?.ial);
            if (id && ialIcon) {
                rememberNoteIcon("doc", id, ialIcon);
                if (!iconMap.has(id)) iconMap.set(id, ialIcon);
            }
        }
        const propRaw = readLS(LS.recentTitleProp, "").trim().replace(/^custom-/i, "");
        if (propRaw && list.length) {
            const prop = propRaw.replace(/'/g, "''").toLowerCase();
            try {
                const attrs = await querySQL(`SELECT block_id, value FROM attributes WHERE lower(name) IN ('${prop}', 'custom-${prop}') AND block_id IN (${ids}) LIMIT 200`);
                for (const a of attrs || []) {
                    const id = String(a?.block_id || "");
                    const title = recentPropTitle(String(a?.value || ""));
                    if (id && title && !titleMap.has(id)) titleMap.set(id, title);
                }
            } catch {
                // 属性读取失败时回退到文档标题
            }
        }
        const html = list.map(r => {
            const id = String(r?.id || "");
            if (!id) return "";
            const fallback = String(r?.content || "未命名").replace(/\s+/g, " ").trim() || "未命名";
            const title = titleMap.get(id) || fallback;
            const hpath = String(r?.hpath || "");
            const when = recentUpdatedParts(r?.updated);
            return recentItemHTML({
                title, icon: iconMap.get(id) || "", fallback: "📄",
                time: when.text || (hpath.split("/").slice(-2, -1)[0] || ""),
                titleAttr: `${hpath}${when.full ? ` · ${when.full}` : ""}`,
                attrs: `data-dash-doc="${escAttr(id)}"`,
                tiles,
            });
        }).filter(Boolean);
        setHTML(host, html.length ? html.join("") : `<div class="syfe-start__dash-empty">还没有文档</div>`);
        fitRecentLists();
    } catch (e) {
        setHTML(host, `<div class="syfe-start__dash-empty">最近修改读取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

function tcTimeRange(t: any): {start: string; end: string} {
    const start = String(t?.scheduledTime || "").trim();
    if (!start) return {start: "", end: ""};
    let end = String(t?.endTime || "").trim();
    if (!end) {
        const mins = Math.max(1, Number(t?.estimatedMinutes) || 60);
        const m = /^(\d{1,2}):(\d{2})$/.exec(start);
        if (m) {
            const total = Number(m[1]) * 60 + Number(m[2]) + mins;
            end = `${String(Math.floor((total % 1440) / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
        }
    }
    return {start, end};
}

function loadTaskChuteCards(): void {
    const today = todayKey();
    let tasks: any[] = [];
    let logs: any[] = [];
    try {
        tasks = getTasks() || [];
        logs = getTimeLogs() || [];
    } catch {
        tasks = [];
        logs = [];
    }
    const todayHosts = allById("syfe-extra-tc-today");
    if (todayHosts.length) {
        const active = tasks.filter(t => {
            if (t.status === "done") {
                return typeof t.doneAt === "number" && dateKey(new Date(t.doneAt)) === today;
            }
            return t.due === today || (!t.due && (t.scheduledTime || t.status === "doing"));
        }).sort((a, b) => {
            const ta = tcTimeRange(a).start || "24:00";
            const tb = tcTimeRange(b).start || "24:00";
            return ta.localeCompare(tb) || (b.status === "doing" ? 1 : 0) - (a.status === "doing" ? 1 : 0);
        });
        const doneCount = active.filter(t => t.status === "done").length;
        const spentToday = logs.filter(l => l?.date === today).reduce((sum, l) => sum + (Number(l?.duration) || 0), 0);
        const summary = `<div class="syfe-tc-summary"><span>${active.length} 项安排</span><span>${doneCount} 已完成</span><span>投入 ${Math.round(spentToday / 60)} 分钟</span></div>`;
        const todayHTML = summary + (active.length ? active.map(t => {
            const range = tcTimeRange(t);
            const timeLabel = range.start ? `${range.start}${range.end ? `–${range.end}` : ""}` : "全天";
            const doing = t.status === "doing" ? `<span class="syfe-tc-tag is-doing">进行中</span>` : "";
            const done = t.status === "done" ? " is-done" : "";
            return `<div class="syfe-tc-row syfe-tc-today-row${done}" data-extra-action="taskchute-task" data-task-id="${escAttr(t.id)}" title="${escAttr(t.title || "")}">
                <span class="syfe-tc-time">${esc(timeLabel)}</span>
                <span class="syfe-tc-title">${esc(t.title || "未命名任务")}</span>
                ${doing}
            </div>`;
        }).join("") : `<div class="syfe-start__dash-empty">今天还没有时间块安排；在任务里设置「计划开始」或截止日</div>`);
        todayHosts.forEach(h => { h.innerHTML = todayHTML; });
    }
    const futureHosts = allById("syfe-extra-tc-future");
    if (futureHosts.length) {
        const end = addDays(today, 7);
        const overdue = tasks.filter(t => t.status !== "done" && t.due && t.due < today);
        const byDay = new Map<string, any[]>();
        for (const t of tasks) {
            if (t.status === "done" || !t.due || t.due < today || t.due > end) continue;
            if (!byDay.has(t.due)) byDay.set(t.due, []);
            byDay.get(t.due)!.push(t);
        }
        const days = Array.from(byDay.keys()).sort();
        const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
        const head = `<div class="syfe-tc-summary"><span>未来 7 天 ${days.reduce((n, d) => n + (byDay.get(d)?.length || 0), 0)} 项</span>${overdue.length ? `<span class="syfe-tc-overdue">已逾期 ${overdue.length}</span>` : ""}</div>`;
        const body = days.length ? days.map(day => {
            const list = (byDay.get(day) || []).sort((a, b) => (tcTimeRange(a).start || "24:00").localeCompare(tcTimeRange(b).start || "24:00"));
            const d = new Date(`${day}T00:00:00`);
            const label = `${day.slice(5)} 周${weekdays[d.getDay()]}`;
            const dayName = day === today ? "今天" : day === addDays(today, 1) ? "明天" : label;
            return `<div class="syfe-tc-day"><div class="syfe-tc-dayhead"><b>${esc(dayName)}</b><span>${list.length} 项</span></div>
                ${list.map(t => {
                    const range = tcTimeRange(t);
                    return `<div class="syfe-tc-row" data-extra-action="taskchute-task" data-task-id="${escAttr(t.id)}" title="${escAttr(t.title || "")}">
                        <span class="syfe-tc-time">${esc(range.start || "全天")}</span><span class="syfe-tc-title">${esc(t.title || "未命名任务")}</span>
                    </div>`;
                }).join("")}</div>`;
        }).join("") : `<div class="syfe-start__dash-empty">未来 7 天没有排期任务</div>`;
        futureHosts.forEach(h => { h.innerHTML = head + body; });
    }
    const heatHosts = allById("syfe-extra-tc-heat");
    if (heatHosts.length) {
        const minutesByDate = new Map<string, number>();
        for (const l of logs) {
            const day = String(l?.date || "");
            if (!day) continue;
            minutesByDate.set(day, (minutesByDate.get(day) || 0) + Math.round((Number(l?.duration) || 0) / 60));
        }
        const weeks = 10;
        const startDay = addDays(today, -(weeks * 7 - 1));
        const maxMin = Math.max(30, ...Array.from(minutesByDate.values()));
        const cells: string[] = [];
        for (let i = 0; i < weeks * 7; i++) {
            const day = addDays(startDay, i);
            const mins = minutesByDate.get(day) || 0;
            const level = mins <= 0 ? 0 : Math.min(4, Math.ceil((mins / maxMin) * 4));
            cells.push(`<span class="syfe-tc-cell is-l${level}" data-extra-action="taskchute-heat-day" data-day="${day}" title="${day} · ${mins} 分钟"></span>`);
        }
        const todayMin = minutesByDate.get(today) || 0;
        const totalMin = Array.from({length: weeks * 7}, (_, i) => minutesByDate.get(addDays(startDay, i)) || 0).reduce((a, b) => a + b, 0);
        heatHosts.forEach(h => {
            h.innerHTML = `<div class="syfe-tc-summary"><span>今日 ${todayMin} 分钟</span><span>近 ${weeks} 周 ${totalMin} 分钟</span></div>
            <div class="syfe-tc-heat">${cells.join("")}</div>
            <div class="syfe-tc-heat-legend"><span>少</span><i class="syfe-tc-cell is-l0"></i><i class="syfe-tc-cell is-l1"></i><i class="syfe-tc-cell is-l2"></i><i class="syfe-tc-cell is-l3"></i><i class="syfe-tc-cell is-l4"></i><span>多</span></div>`;
        });
    }
}

function taskchuteTodayHTML(): string {
    return `<div class="syfe-tc"><div id="syfe-extra-tc-today" class="syfe-tc-list"><div class="syfe-start__dash-empty">读取任务中…</div></div></div>`;
}
function taskchuteFutureHTML(): string {
    return `<div class="syfe-tc"><div id="syfe-extra-tc-future" class="syfe-tc-list"><div class="syfe-start__dash-empty">读取未来安排…</div></div></div>`;
}
function taskchuteHeatHTML(): string {
    return `<div class="syfe-tc"><div id="syfe-extra-tc-heat" class="syfe-tc-list"><div class="syfe-start__dash-empty">汇总任务时间…</div></div></div>`;
}

const BIGCD_FORMATS: Array<[string, string]> = [
    ["auto", "自动（最大单位）"],
    ["md", "月 + 日"],
    ["dh", "天 + 时"],
    ["dhm", "天 + 时 + 分"],
    ["dhms", "天 + 时 + 分 + 秒"],
];
const BIGCD_STYLES: Array<[string, string]> = [
    ["big", "大数字"],
    ["blocks", "翻块"],
    ["calendar", "日历页"],
    ["line", "单行"],
];
let bigCdCycle = 0;
let bigCdTimer: number | null = null;

function defaultBigCountdownTarget(): string {
    const d = new Date();
    d.setDate(d.getDate() + 7);
    d.setHours(0, 0, 0, 0);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function readBigCountdownCfg(): {label: string; targetRaw: string; target: Date | null; style: string; format: string; showTarget: boolean} {
    const label = readLS(LS.bigcdLabel, "目标倒计时") || "目标倒计时";
    const targetRaw = readLS(LS.bigcdTarget, defaultBigCountdownTarget());
    const parsed = targetRaw ? new Date(targetRaw) : null;
    const target = parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
    const styleRaw = readLS(LS.bigcdStyle, "big");
    const style = BIGCD_STYLES.some(([id]) => id === styleRaw) ? styleRaw : "big";
    const formatRaw = readLS(LS.bigcdFormat, "auto");
    const format = BIGCD_FORMATS.some(([id]) => id === formatRaw) ? formatRaw : "auto";
    return {label, targetRaw, target, style, format, showTarget: readLS(LS.bigcdShowTarget, "1") !== "0"};
}

function computeBigCountdownParts(target: Date, format: string): {past: boolean; reach: boolean; parts: Array<{value: number; unit: string}>} {
    const now = new Date();
    const future = target.getTime() >= now.getTime();
    const start = future ? now : target;
    const end = future ? target : now;
    const totalSec = Math.floor(Math.max(0, end.getTime() - start.getTime()) / 1000);
    if (totalSec < 1) return {past: false, reach: true, parts: [{value: 0, unit: "秒"}]};
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    let months = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
    const addMonthsClamped = (base: Date, add: number): Date => {
        const next = new Date(base.getTime());
        const day = next.getDate();
        next.setDate(1);
        next.setMonth(next.getMonth() + add);
        const last = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
        next.setDate(Math.min(day, last));
        return next;
    };
    let anchor = addMonthsClamped(start, Math.max(0, months));
    if (months > 0 && anchor.getTime() > end.getTime()) {
        months -= 1;
        anchor = addMonthsClamped(start, Math.max(0, months));
    }
    months = Math.max(0, months);
    const mdDays = Math.max(0, Math.floor((end.getTime() - anchor.getTime()) / 86400000));
    const past = !future;
    if (format === "md") return {past, reach: false, parts: [{value: months, unit: "个月"}, {value: mdDays, unit: "天"}]};
    if (format === "dh") return {past, reach: false, parts: [{value: days, unit: "天"}, {value: hours, unit: "小时"}]};
    if (format === "dhm") return {past, reach: false, parts: [{value: days, unit: "天"}, {value: hours, unit: "小时"}, {value: minutes, unit: "分钟"}]};
    if (format === "dhms") return {past, reach: false, parts: [{value: days, unit: "天"}, {value: hours, unit: "小时"}, {value: minutes, unit: "分钟"}, {value: seconds, unit: "秒"}]};
    if (months >= 1) return {past, reach: false, parts: [{value: months, unit: "个月"}]};
    if (days >= 1) return {past, reach: false, parts: [{value: days, unit: "天"}]};
    if (hours >= 1) return {past, reach: false, parts: [{value: hours, unit: "小时"}]};
    if (minutes >= 1) return {past, reach: false, parts: [{value: minutes, unit: "分钟"}]};
    return {past, reach: false, parts: [{value: seconds, unit: "秒"}]};
}

function bigCountdownInnerHTML(): string {
    const cfg = readBigCountdownCfg();
    const target = cfg.target;
    if (!target) {
        return `<div class="syfe-extra-bigcd__empty">请在下方「设置目标」填写目标日期与时间</div>`;
    }
    const baseIdx = Math.max(0, BIGCD_FORMATS.findIndex(([id]) => id === cfg.format));
    const format = BIGCD_FORMATS[(baseIdx + bigCdCycle) % BIGCD_FORMATS.length][0];
    const info = computeBigCountdownParts(target, format);
    const parts = info.parts;
    const prefix = info.reach ? "已到达" : info.past ? "已过去" : "";
    const pad = (n: number) => String(n).padStart(2, "0");
    const targetText = `${target.getFullYear()}年${target.getMonth() + 1}月${target.getDate()}日 ${pad(target.getHours())}:${pad(target.getMinutes())}`;
    const targetLine = cfg.showTarget ? `<div class="syfe-extra-bigcd__target">目标：${esc(targetText)}</div>` : "";
    const labelHtml = `<div class="syfe-extra-bigcd__label">${esc(cfg.label)}${prefix ? ` <span class="syfe-extra-bigcd__tag">${prefix}</span>` : ""}</div>`;
    if (cfg.style === "calendar") {
        return `<div class="syfe-extra-bigcd__inner syfe-extra-bigcd__inner--calendar${info.past ? " is-past" : ""}" data-bigcd-format="${format}">
            <div class="syfe-extra-bigcd__cal-page"><span>${target.getMonth() + 1} 月</span><b>${target.getDate()}</b><small>${target.getFullYear()}</small></div>
            <div class="syfe-extra-bigcd__cal-info">${labelHtml}
                <div class="syfe-extra-bigcd__cal-count">${info.reach ? "就是现在" : `${esc(prefix ? prefix + " " : "")}${parts.map(p => `${p.value} ${p.unit}`).join(" ")}`}</div>
                ${targetLine}
            </div>
            <div class="syfe-extra-bigcd__hint">点击切换显示格式</div>
        </div>`;
    }
    if (cfg.style === "blocks") {
        return `<div class="syfe-extra-bigcd__inner syfe-extra-bigcd__inner--blocks${info.past ? " is-past" : ""}" data-bigcd-format="${format}">
            ${labelHtml}
            <div class="syfe-extra-bigcd__blocks">${info.reach
                ? `<div class="syfe-extra-bigcd__block"><b>0</b><span>已到达</span></div>`
                : parts.map(p => `<div class="syfe-extra-bigcd__block"><b>${p.value}</b><span>${p.unit}</span></div>`).join("")}</div>
            ${targetLine}
            <div class="syfe-extra-bigcd__hint">点击切换显示格式</div>
        </div>`;
    }
    if (cfg.style === "line") {
        const text = info.reach ? "就是现在" : `${prefix ? prefix + " " : ""}${parts.map(p => `${p.value} ${p.unit}`).join(" ")}`;
        return `<div class="syfe-extra-bigcd__inner syfe-extra-bigcd__inner--line${info.past ? " is-past" : ""}" data-bigcd-format="${format}">
            <div class="syfe-extra-bigcd__line">${labelHtml}<b>${esc(text)}</b></div>
            ${targetLine}
            <div class="syfe-extra-bigcd__hint">点击切换显示格式</div>
        </div>`;
    }
    const primary = parts[0] || {value: 0, unit: "秒"};
    const rest = parts.slice(1);
    return `<div class="syfe-extra-bigcd__inner syfe-extra-bigcd__inner--big${info.past ? " is-past" : ""}" data-bigcd-format="${format}">
        ${labelHtml}
        <div class="syfe-extra-bigcd__value"><b class="syfe-extra-bigcd__num">${info.reach ? 0 : primary.value}</b><span class="syfe-extra-bigcd__unit">${info.reach ? "已到达" : primary.unit}</span></div>
        ${rest.length && !info.reach ? `<div class="syfe-extra-bigcd__sub">${rest.map(p => `${p.value} ${p.unit}`).join(" · ")}</div>` : ""}
        ${targetLine}
        <div class="syfe-extra-bigcd__hint">点击切换显示格式</div>
    </div>`;
}

function refreshBigCountdownDom(): void {
    document.querySelectorAll<HTMLElement>("[data-bigcd-live]").forEach(host => {
        host.innerHTML = bigCountdownInnerHTML();
    });
}

function ensureBigCountdownTicker(): void {
    const has = !!document.querySelector("[data-bigcd-live]");
    if (!has) {
        if (bigCdTimer != null) {
            window.clearInterval(bigCdTimer);
            bigCdTimer = null;
        }
        return;
    }
    refreshBigCountdownDom();
    if (bigCdTimer != null) return;
    let lastSecond = Math.floor(Date.now() / 1000);
    bigCdTimer = window.setInterval(() => {
        if (!document.querySelector("[data-bigcd-live]")) {
            if (bigCdTimer != null) window.clearInterval(bigCdTimer);
            bigCdTimer = null;
            return;
        }
        const sec = Math.floor(Date.now() / 1000);
        if (sec === lastSecond) return;
        lastSecond = sec;
        refreshBigCountdownDom();
    }, 1000);
}

function bigcountdownHTML(): string {
    const cfg = readBigCountdownCfg();
    const targetValue = cfg.target
        ? `${cfg.target.getFullYear()}-${String(cfg.target.getMonth() + 1).padStart(2, "0")}-${String(cfg.target.getDate()).padStart(2, "0")}T${String(cfg.target.getHours()).padStart(2, "0")}:${String(cfg.target.getMinutes()).padStart(2, "0")}`
        : cfg.targetRaw;
    return `<div class="syfe-extra-bigcd">
        <div class="syfe-extra-bigcd__display" data-extra-action="bigcd-cycle" title="点击切换显示格式">
            <div data-bigcd-live>${bigCountdownInnerHTML()}</div>
        </div>
        <details class="syfe-extra-bigcd__settings">
            <summary>设置目标</summary>
            <div class="syfe-extra-bigcd__cfg">
                <label>名称 <input class="b3-text-field" data-extra-field="bigcdLabel" value="${escAttr(cfg.label)}" maxlength="40"></label>
                <label>目标时间 <input type="datetime-local" class="b3-text-field" data-extra-field="bigcdTarget" value="${escAttr(targetValue)}"></label>
                <label>样式 <select class="b3-select" data-extra-field="bigcdStyle">${BIGCD_STYLES.map(([id, label]) => `<option value="${id}"${cfg.style === id ? " selected" : ""}>${label}</option>`).join("")}</select></label>
                <label>格式 <select class="b3-select" data-extra-field="bigcdFormat">${BIGCD_FORMATS.map(([id, label]) => `<option value="${id}"${cfg.format === id ? " selected" : ""}>${label}</option>`).join("")}</select></label>
                <label class="syfe-extra-slide-check"><input type="checkbox" data-extra-field="bigcdShowTarget"${cfg.showTarget ? " checked" : ""}> 显示目标日期</label>
            </div>
        </details>
    </div>`;
}

function slideshowHTML(): string {
    const path = readLS(LS.slideshowPath);
    const modeRaw = readLS(LS.slideshowMode, "md");
    const mode = modeRaw === "images" || modeRaw === "notes" ? modeRaw : "md";
    const folder = readLS(LS.slideshowFolder, "");
    const notesSub = readLS(LS.slideshowNotesSubfolders, "1") !== "0";
    const images = readLS(LS.slideshowImages);
    const play = readLS(LS.slideshowPlay, "auto");
    const order = readLS(LS.slideshowOrder, "path");
    const interval = readLS(LS.slideshowInterval, "5");
    const ken = readLS(LS.slideshowKen, "0") === "1";
    const hover = readLS(LS.slideshowHover, "0") === "1";
    const everyDays = readLS(LS.slideshowEveryDays, "1");
    const transition = readLS(LS.slideshowTransition, "fade");
    return `<div class="syfe-extra-slideshow-cfg">
        <select class="b3-select" data-extra-field="slideshowMode">
            <option value="md"${mode === "md" ? " selected" : ""}>Markdown 演示</option>
            <option value="images"${mode === "images" ? " selected" : ""}>图片轮播</option>
            <option value="notes"${mode === "notes" ? " selected" : ""}>笔记文件夹轮播</option>
        </select>
        <select class="b3-select" data-extra-field="slideshowPlay">
            <option value="auto"${play === "auto" ? " selected" : ""}>定时轮播</option>
            <option value="manual"${play === "manual" ? " selected" : ""}>手动翻页</option>
            <option value="daily"${play === "daily" ? " selected" : ""}>每日轮换</option>
        </select>
        <select class="b3-select" data-extra-field="slideshowOrder">
            <option value="path"${order === "path" ? " selected" : ""}>按路径排序</option>
            <option value="name"${order === "name" ? " selected" : ""}>按文件名排序</option>
            <option value="updated"${order === "updated" ? " selected" : ""}>按修改时间排序</option>
            <option value="random"${order === "random" ? " selected" : ""}>随机顺序</option>
        </select>
        <select class="b3-select" data-extra-field="slideshowTransition">
            <option value="fade"${transition === "fade" ? " selected" : ""}>淡入</option>
            <option value="slide"${transition === "slide" ? " selected" : ""}>横向滑动</option>
            <option value="zoom"${transition === "zoom" ? " selected" : ""}>缩放</option>
        </select>
        <label class="syfe-extra-slide-interval">间隔 <input type="number" class="b3-text-field" min="2" max="120" data-extra-field="slideshowInterval" value="${escAttr(interval)}"> 秒</label>
        <label class="syfe-extra-slide-interval">每 <input type="number" class="b3-text-field" min="1" max="30" data-extra-field="slideshowEveryDays" value="${escAttr(everyDays)}"> 天换一张</label>
        <label class="syfe-extra-slide-check"><input type="checkbox" data-extra-field="slideshowKen"${ken ? " checked" : ""}> 缓慢推近（Ken Burns）</label>
        <label class="syfe-extra-slide-check"><input type="checkbox" data-extra-field="slideshowHover"${hover ? " checked" : ""}> 仅悬停显示控制条</label>
    </div>
    <div class="syfe-extra-inline" data-slideshow-row="md" style="${mode === "md" ? "" : "display:none"}">
        <input class="b3-text-field fn__flex-1" data-extra-field="slideshowPath" placeholder="Markdown 路径（用 --- 或 # 标题分页）" value="${escAttr(path)}">
    </div>
    <div class="syfe-extra-inline" data-slideshow-row="notes" style="${mode === "notes" ? "" : "display:none"}">
        <input class="b3-text-field fn__flex-1" data-extra-field="slideshowFolder" placeholder="文档文件夹路径（留空 = 全部文档，按路径逐篇轮播）" value="${escAttr(folder)}">
        <label class="syfe-extra-slide-check"><input type="checkbox" data-extra-field="slideshowNotesSubfolders"${notesSub ? " checked" : ""}> 包含子文件夹</label>
    </div>
    <div data-slideshow-row="images" style="${mode === "images" ? "" : "display:none"}">
        <textarea class="b3-text-field syfe-extra-slideshow-images" data-extra-field="slideshowImages" rows="3" placeholder="每行一个图片路径/URL，支持「路径 | 说明文字」或写 assets/文件夹/ 自动收集图片">${esc(images)}</textarea>
    </div>
    <div class="syfe-extra-inline">
        <button class="b3-button b3-button--outline" data-extra-action="slideshow-start">开始演示 / 轮播</button>
        <span class="syfe-start__dash-empty">Markdown 按 <code>---</code> 或 <code># / ##</code> 分页；图片支持文件夹与 URL；笔记文件夹逐篇轮播；页码可点击输入跳转，← → 切换、Esc 退出</span>
    </div>`;
}

interface TemplateButtonCfg {
    id: string;
    label: string;
    template: string;
    folder: string;
    pattern: string;
}

function readTemplateButtons(): TemplateButtonCfg[] {
    const raw = readJSON<any[]>(LS.templateButtons, []);
    if (!Array.isArray(raw)) return [];
    const out: TemplateButtonCfg[] = [];
    for (const item of raw) {
        const template = String(item?.template || "").trim();
        if (!template) continue;
        const pattern = String(item?.pattern || "").trim() || "{{date}}";
        const label = String(item?.label || "").trim() || basename(template).replace(/\.md$/i, "") || "新建笔记";
        out.push({
            id: String(item?.id || `tpl-${out.length + 1}`),
            label: label.slice(0, 40),
            template,
            folder: String(item?.folder || "").trim() || "inbox",
            pattern: pattern.slice(0, 120),
        });
        if (out.length >= 24) break;
    }
    return out;
}

function writeTemplateButtons(list: TemplateButtonCfg[]): void {
    writeJSON(LS.templateButtons, list.slice(0, 24));
}

function formatTplDate(d: Date, pattern: string): string {
    const p = (n: number) => String(n).padStart(2, "0");
    const map: Record<string, string> = {
        YYYY: String(d.getFullYear()),
        YY: String(d.getFullYear()).slice(-2),
        MM: p(d.getMonth() + 1),
        M: String(d.getMonth() + 1),
        DD: p(d.getDate()),
        D: String(d.getDate()),
        HH: p(d.getHours()),
        H: String(d.getHours()),
        mm: p(d.getMinutes()),
        ss: p(d.getSeconds()),
    };
    return String(pattern || "").replace(/YYYY|YY|MM|M|DD|D|HH|H|mm|ss/g, t => map[t] ?? t);
}

function expandTemplatePattern(pattern: string, label: string): string {
    const now = new Date();
    const dateOf = (offset: number) => {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const time = `${String(now.getHours()).padStart(2, "0")}-${String(now.getMinutes()).padStart(2, "0")}`;
    return String(pattern || "")
        .replace(/\{\{\s*date\s*:\s*([^}]+?)\s*\}\}/gi, (_m, fmt: string) => formatTplDate(now, fmt))
        .replace(/\{\{\s*time\s*:\s*([^}]+?)\s*\}\}/gi, (_m, fmt: string) => formatTplDate(now, fmt))
        .replace(/\{\{\s*date\s*\}\}/gi, dateOf(0))
        .replace(/\{\{\s*time\s*\}\}/gi, time)
        .replace(/\{\{\s*datetime\s*\}\}/gi, `${dateOf(0)} ${time}`)
        .replace(/\{\{\s*yesterday\s*\}\}/gi, dateOf(-1))
        .replace(/\{\{\s*tomorrow\s*\}\}/gi, dateOf(1))
        .replace(/\{\{\s*title\s*\}\}/gi, label);
}

async function templateTargetExists(path: string): Promise<boolean> {
    try {
        const text = await readTextFile(path);
        return !/^\s*\{\s*"code"\s*:\s*404\b/.test(text);
    } catch {
        return false;
    }
}

async function runTemplateButton(plugin: any, idx: number): Promise<void> {
    const cfg = readTemplateButtons()[idx];
    if (!cfg) {
        showMessage("模板按钮不存在，请重新配置", 3000, "error");
        return;
    }
    try {
        const title = expandTemplatePattern(cfg.pattern || "{{date}}", cfg.label).trim() || cfg.label || "新笔记";
        const folder = normalizePath(cfg.folder || "inbox");
        try { await mkdir(folder); } catch { /* 文件夹已存在 */ }
        const base = sanitizeFilename(title) || "新笔记";
        let path = joinPath(folder, `${base}.md`);
        for (let n = 2; n <= 99 && await templateTargetExists(path); n++) {
            path = joinPath(folder, `${base} ${n}.md`);
        }
        const templatePath = normalizePath(cfg.template);
        let text = await renderTemplateForQuickAdd(templatePath, plugin, path);
        if (!text.trim()) text = `# ${title}\n`;
        if (!text.endsWith("\n")) text += "\n";
        await writeFile(path, text);
        plugin?.refreshFileTrees?.();
        showMessage(`已按模板「${cfg.label}」新建：${path}`, 4000, "info");
        try { openMarkdownTab(plugin, path); } catch { plugin?.openFile?.(path); }
    } catch (e) {
        showMessage(`按模板新建失败：${(e as Error)?.message || e}`, 6000, "error");
    }
}

async function openTemplateButtonsDialog(plugin: any): Promise<void> {
    let templates: Array<{path: string; name: string}> = [];
    try { templates = await listTemplatesForQuickAdd(); } catch { templates = []; }
    let draft = readTemplateButtons().map(x => ({...x}));
    if (!draft.length) draft = [{id: "tpl-1", label: "", template: "", folder: "inbox", pattern: "{{date}}"}];
    const dlg = new Dialog({
        title: "配置模板按钮（从模板新建）",
        width: "720px",
        height: "70vh",
        content: `<div class="b3-dialog__content syfe-extra-tplcfg">
            <div class="syfe-vscode-pick__hint">每个按钮 = 模板文件 + 目标文件夹 + 文件名模式。支持 {{date}}、{{date:YYYY-MM-DD}}、{{time}}、{{yesterday}}、{{tomorrow}}、{{title}}；同一个模板可添加多个按钮指向不同文件夹。</div>
            <datalist id="syfe-tpl-datalist">${templates.map(t => `<option value="${escAttr(t.path)}">${esc(t.name)}</option>`).join("")}</datalist>
            <div class="syfe-extra-tplcfg__head"><span>按钮名</span><span>模板文件</span><span>目标文件夹</span><span>文件名模式</span><span></span></div>
            <div id="syfe-extra-tplcfg-rows" class="syfe-extra-tplcfg__rows"></div>
            <div class="syfe-extra-tplcfg__actions">
                <button class="b3-button b3-button--outline" id="syfe-extra-tplcfg-add" type="button">＋ 添加按钮</button>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-extra-tplcfg-save" type="button">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-extra-tplcfg-cancel" type="button">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const rowsEl = root.querySelector("#syfe-extra-tplcfg-rows") as HTMLElement;
    const renderRows = () => {
        rowsEl.innerHTML = draft.map((row, i) => `<div class="syfe-extra-tplcfg__row" data-row="${i}">
            <input class="b3-text-field" data-f="label" placeholder="如 日记" value="${escAttr(row.label)}">
            <input class="b3-text-field" data-f="template" list="syfe-tpl-datalist" placeholder="/data/templates/daily.md" value="${escAttr(row.template)}">
            <input class="b3-text-field" data-f="folder" placeholder="inbox" value="${escAttr(row.folder)}">
            <input class="b3-text-field" data-f="pattern" placeholder="{{date}}" value="${escAttr(row.pattern)}">
            <button class="b3-button b3-button--text syfe-extra-tplcfg__del" data-del="${i}" type="button" title="删除此按钮">×</button>
        </div>`).join("");
    };
    const collect = () => {
        const out: TemplateButtonCfg[] = [];
        root.querySelectorAll<HTMLElement>(".syfe-extra-tplcfg__row").forEach((rowEl, i) => {
            const val = (f: string) => (rowEl.querySelector(`[data-f="${f}"]`) as HTMLInputElement)?.value.trim() || "";
            const template = val("template");
            if (!template) return;
            out.push({
                id: draft[i]?.id || `tpl-${Date.now()}-${i}`,
                label: val("label") || basename(template).replace(/\.md$/i, "") || "新建笔记",
                template,
                folder: val("folder") || "inbox",
                pattern: val("pattern") || "{{date}}",
            });
        });
        return out;
    };
    renderRows();
    rowsEl.addEventListener("click", (ev: MouseEvent) => {
        const del = (ev.target as HTMLElement).closest("[data-del]") as HTMLElement | null;
        if (!del) return;
        draft = collect();
        draft.splice(Number(del.dataset.del), 1);
        if (!draft.length) draft = [{id: `tpl-${Date.now()}`, label: "", template: "", folder: "inbox", pattern: "{{date}}"}];
        renderRows();
    });
    root.querySelector("#syfe-extra-tplcfg-add")?.addEventListener("click", () => {
        draft = collect();
        draft.push({id: `tpl-${Date.now()}-${draft.length}`, label: "", template: "", folder: "inbox", pattern: "{{date}}"});
        renderRows();
    });
    root.querySelector("#syfe-extra-tplcfg-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-extra-tplcfg-save")?.addEventListener("click", () => {
        const next = collect();
        writeTemplateButtons(next);
        setHTML("syfe-extra-templates", templatesHTML());
        dlg.destroy();
        showMessage(next.length ? `已保存 ${next.length} 个模板按钮` : "已清空模板按钮", 3000, "info");
    });
}

function templatesHTML(): string {
    const btns = readTemplateButtons();
    const quick = btns.length
        ? `<div class="syfe-start__dash-actions syfe-extra-tpl-buttons">${btns.map((b, i) => `<button type="button" class="b3-button b3-button--outline syfe-extra-tpl-btn" data-extra-action="tpl-run" data-idx="${i}" title="模板：${escAttr(b.template)} → ${escAttr(b.folder)}/${escAttr(b.pattern)}">＋ ${esc(b.label)}</button>`).join("")}</div>`
        : `<div class="syfe-start__dash-empty">可把常用模板配成按钮：同一个模板能指向不同文件夹与文件名模式。</div>`;
    return `<div id="syfe-extra-templates">${quick}
        <div class="syfe-start__dash-actions">
            <button type="button" class="b3-button b3-button--outline" data-extra-action="tpl-buttons-edit">配置模板按钮</button>
            <button type="button" class="b3-button b3-button--outline" data-extra-action="open-templates">模板库</button>
            <button type="button" class="b3-button b3-button--outline" data-extra-action="open-quickadd">快速添加</button>
            <button type="button" class="b3-button b3-button--outline" data-extra-action="open-command">命令面板</button>
        </div>
    </div>`;
}

interface PetStoredState {lastPetted: number; pets: number; pettedDay?: string; pettedToday?: number}
type PetAccessoryId = "none" | "hat" | "bow" | "scarf" | "crown";
interface PetStoredCfg {
    name: string;
    species: PetSpecies;
    bodyColor?: string;
    accentColor?: string;
    nightEnabled?: boolean;
    nightStart?: string;
    nightEnd?: string;
    accessory?: PetAccessoryId;
}
interface PetMetaStored {seen: string[]; claimed: Record<string, boolean>}
const PET_ACCESSORIES: Array<{id: PetAccessoryId; label: string; emoji: string; minLevel: number}> = [
    {id: "none", label: "不佩戴", emoji: "", minLevel: 1},
    {id: "hat", label: "小礼帽", emoji: "🎩", minLevel: 1},
    {id: "bow", label: "蝴蝶结", emoji: "🎀", minLevel: 2},
    {id: "scarf", label: "围巾", emoji: "🧣", minLevel: 3},
    {id: "crown", label: "小皇冠", emoji: "👑", minLevel: 5},
];
let petPulseCache: {today: number; sinceLastMs: number | null; streak: number; loaded: boolean} = {
    today: 0, sinceLastMs: null, streak: 0, loaded: false,
};

function validPetHex(v: unknown): string | undefined {
    return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : undefined;
}

function validClock(v: unknown, fallback: string): string {
    return typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : fallback;
}

function petCfg(): PetStoredCfg {
    const raw = readJSON<any>(LS.petCfg, null);
    const species = PET_SPECIES.includes(raw?.species) ? raw.species as PetSpecies : "cat";
    const accessory = PET_ACCESSORIES.some(a => a.id === raw?.accessory) ? raw.accessory as PetAccessoryId : "none";
    return {
        name: String(raw?.name || PET_DEFAULT_NAME),
        species,
        bodyColor: validPetHex(raw?.bodyColor),
        accentColor: validPetHex(raw?.accentColor),
        nightEnabled: raw?.nightEnabled === true,
        nightStart: validClock(raw?.nightStart, "22:00"),
        nightEnd: validClock(raw?.nightEnd, "07:00"),
        accessory,
    };
}

function petState(): PetStoredState {
    const raw = readJSON<any>(LS.pet, null);
    return {
        lastPetted: Number(raw?.lastPetted) || 0,
        pets: Number(raw?.pets) || 0,
        pettedDay: typeof raw?.pettedDay === "string" ? raw.pettedDay : undefined,
        pettedToday: Number(raw?.pettedToday) || 0,
    };
}

function petMeta(): PetMetaStored {
    const raw = readJSON<any>(LS.petMeta, null);
    const seen = Array.isArray(raw?.seen) ? raw.seen.filter((s: any) => PET_SPECIES.includes(s)) : [];
    const claimed = raw?.claimed && typeof raw.claimed === "object" ? raw.claimed : {};
    return {seen: Array.from(new Set(seen)) as string[], claimed};
}

function recordPetSpecies(species: PetSpecies): PetMetaStored {
    const meta = petMeta();
    if (!meta.seen.includes(species)) {
        meta.seen.push(species);
        writeJSON(LS.petMeta, meta);
    }
    return meta;
}

function petGrowthState(): PetGrowthState {
    return sanitizePetGrowth(readJSON<any>(LS.petGrowth, null));
}

function savePetGrowth(st: PetGrowthState): void {
    writeJSON(LS.petGrowth, st);
}

/** 当前宠物显示颜色：若已装备且解锁了毛色则用毛色，否则用自定义颜色 / 物种默认色 */
function petGrowthColors(cfg: PetStoredCfg, g: PetGrowthState) {
    const fur = g.fur ? petFurByKey(g.fur) : undefined;
    if (fur && petFurUnlocked(g, fur)) return petResolvedColors(cfg.species, {body: fur.body, accent: fur.accent});
    return petResolvedColors(cfg.species, {body: cfg.bodyColor, accent: cfg.accentColor});
}

function petGrowthLevel(g: PetGrowthState): number {
    return petLevelFromXp(g.xp);
}

function petAccessoryHTML(cfg: PetStoredCfg, level: number): string {
    const acc = PET_ACCESSORIES.find(a => a.id === (cfg.accessory || "none"));
    if (!acc || acc.id === "none" || level < acc.minLevel) return "";
    return `<span class="syfe-extra-pet-accessory" title="${escAttr(acc.label)}">${acc.emoji}</span>`;
}

function parseSiyuanTime(s: unknown): number | null {
    const text = String(s || "").replace(/\D/g, "");
    if (text.length < 8) return null;
    const y = Number(text.slice(0, 4));
    const mo = Number(text.slice(4, 6));
    const d = Number(text.slice(6, 8));
    const h = Number(text.slice(8, 10) || 0);
    const mi = Number(text.slice(10, 12) || 0);
    const se = Number(text.slice(12, 14) || 0);
    const ms = new Date(y, mo - 1, d, h, mi, se).getTime();
    return Number.isFinite(ms) ? ms : null;
}

function petHTML(): string {
    const cfg = petCfg();
    const st = petState();
    const g = petGrowthState();
    const p = petPulseCache;
    const night = isPetNight(cfg);
    const mood = petMood({
        today: p.today,
        sinceLastMs: p.loaded ? p.sinceLastMs : 0,
        pettedMsAgo: st.lastPetted ? Date.now() - st.lastPetted : null,
        night,
    });
    const displayName = cfg.name.trim() || PET_SPECIES_LABELS[cfg.species];
    const prog = petXpProgress(g.xp);
    const level = prog.level;
    const colors = petGrowthColors(cfg, g);
    const meta = p.loaded
        ? `今日活跃 ${p.today} 篇 · 连续 ${p.streak} 天${night ? " · 夜间模式" : ""}`
        : "正在感知文档活跃度…";
    const goalPct = Math.min(100, Math.round(g.charsToday / Math.max(1, g.dailyGoal) * 100));
    const starBadge = prog.maxed ? " ✨" + prog.stars : "";
    const xpText = prog.maxed ? `★ ${prog.stars} · ${prog.into}/${prog.need} XP` : `${prog.into}/${prog.need} XP`;
    return `<div id="syfe-extra-pet" class="syfe-extra-pet">
        <div class="syfe-extra-pet-avatar">${petSpriteHTML(cfg.species, mood, colors)}${petAccessoryHTML(cfg, level)}</div>
        <div class="syfe-extra-pet-info">
            <div class="syfe-extra-pet-head"><b>${esc(displayName)}</b><span>Lv.${level}${starBadge} · ${PET_MOOD_LABELS[mood]}${night ? " · 夜间" : ""} · 🪙 ${g.coins}</span></div>
            <div class="syfe-extra-pet-xp" title="${escAttr(prog.maxed ? `星级 ${prog.stars}，下一颗星还需 ${prog.need - prog.into} XP` : `经验 ${prog.into}/${prog.need}`)}"><span style="width:${prog.pct}%"></span></div>
            <div class="syfe-extra-pet-goal" title="每日书写目标 ${g.dailyGoal} 字：达标 +100 金币 +50 XP"><span>今日 ${g.charsToday}/${g.dailyGoal} 字</span><i class="syfe-extra-pet-goalbar"><em style="width:${goalPct}%"></em></i></div>
            <div class="syfe-extra-pet-meta">${esc(meta)}${g.streak > 0 ? ` · 签到 ${g.signDays} 天` : ""}</div>
            <div class="syfe-extra-pet-actions">
                <button class="b3-button b3-button--outline" data-extra-action="pet-pet">摸摸</button>
                <button class="b3-button b3-button--outline" data-extra-action="pet-house">宠物小屋</button>
                <button class="b3-button b3-button--text" data-extra-action="pet-config">设置</button>
                <span class="syfe-start__dash-time">${esc(xpText)}</span>
            </div>
        </div>
    </div>`;
}

async function petTodaySnapshot(day: string, activeDocs: number): Promise<{day: string; charsToday: number; tasksDoneToday: number; focusMinToday: number; activeDocs: number}> {
    const compact = day.replace(/-/g, "");
    let charsToday = 0;
    try {
        const rows = await querySQL(`SELECT COALESCE(SUM(LENGTH(content)), 0) AS n FROM blocks WHERE type IN ('p','h') AND substr(created, 1, 8) = '${compact}'`);
        charsToday = Number(rows?.[0]?.n) || 0;
    } catch { charsToday = 0; }
    let tasksDoneToday = 0;
    try {
        for (const t of getTasks()) {
            if (t.status !== "done") continue;
            const raw = (t as any).doneAt;
            let dk = "";
            if (typeof raw === "number" && raw > 0) dk = dateKey(new Date(raw));
            else if (typeof raw === "string") dk = raw.slice(0, 10);
            if (dk === day) tasksDoneToday++;
        }
    } catch { tasksDoneToday = 0; }
    let focusMinToday = 0;
    try {
        const data: any = getData();
        const sessions = Array.isArray(data.sessions) ? data.sessions : [];
        focusMinToday += sessions.filter((s: any) => s.dateKey === day).reduce((n: number, s: any) => n + (Number(s.seconds) || 0), 0) / 60;
        const logs = getTimeLogs() || [];
        focusMinToday += logs.filter((l: any) => String(l.date || "").slice(0, 10) === day).reduce((n: number, l: any) => n + (Number(l.duration) || 0), 0) / 60;
    } catch { /* ignore */ }
    return {day, charsToday, tasksDoneToday, focusMinToday: Math.round(focusMinToday), activeDocs};
}

async function refreshPet(): Promise<void> {
    try {
        const now = new Date();
        const day = todayKey().replace(/-/g, "");
        const cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 120);
        const cutoff = `${cutoffDate.getFullYear()}${String(cutoffDate.getMonth() + 1).padStart(2, "0")}${String(cutoffDate.getDate()).padStart(2, "0")}`;
        const [todayRows, lastRows, dayRows] = await Promise.all([
            querySQL(`SELECT COUNT(*) AS n FROM blocks WHERE type = 'd' AND (substr(created, 1, 8) = '${day}' OR substr(updated, 1, 8) = '${day}')`),
            querySQL("SELECT MAX(updated) AS m FROM blocks WHERE type = 'd'"),
            querySQL(`SELECT DISTINCT substr(updated, 1, 8) AS day FROM blocks WHERE type = 'd' AND substr(updated, 1, 8) >= '${cutoff}'`),
        ]);
        const today = Number(todayRows?.[0]?.n) || 0;
        const lastMs = parseSiyuanTime(lastRows?.[0]?.m);
        const activeDays = new Set<string>();
        for (const r of dayRows || []) {
            const key = String(r?.day || "");
            if (/^\d{8}$/.test(key)) activeDays.add(`${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}`);
        }
        const cursor = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const keyOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        if (!activeDays.has(keyOf(cursor))) cursor.setDate(cursor.getDate() - 1);
        let streak = 0;
        for (let i = 0; i < 3660; i++) {
            if (!activeDays.has(keyOf(cursor))) break;
            streak++;
            cursor.setDate(cursor.getDate() - 1);
        }
        petPulseCache = {
            today,
            sinceLastMs: lastMs == null ? null : Math.max(0, Date.now() - lastMs),
            streak,
            loaded: true,
        };
        // 同步 Vault Pet 成长状态（字数 / 任务 / 专注 / 每日目标 / 签到 / 成就）
        try {
            const snap = await petTodaySnapshot(todayKey(), today);
            const prev = petGrowthState();
            const res = syncPetGrowth(prev, snap);
            if (res.changed) savePetGrowth(res.state);
            if (res.levelUp) showMessage(`🎉 宠物升到了 Lv.${res.toLevel}！`, 2600, "info");
            if (res.goalJustMet) showMessage(`🎯 今日书写目标 ${res.state.dailyGoal} 字已达成：+50 XP · +100 金币`, 2600, "info");
            if (res.streakMilestone) showMessage(`🔥 连续活跃 ${res.streakMilestone} 天：+${res.gainedCoins} 金币`, 2600, "info");
            if (res.gainedXp || res.gainedCoins) {
                const parts = [`+${res.gainedXp} XP`, `+${res.gainedCoins} 金币`];
                if (res.newAchievements.length) parts.push(`解锁 ${res.newAchievements.length} 个成就`);
                showMessage(`Vault Pet 成长：${parts.join(" · ")}`, 2400, "info");
            }
        } catch { /* 成长同步失败不影响宠物显示 */ }
    } catch {
        petPulseCache = {...petPulseCache, loaded: false};
    }
    recordPetSpecies(petCfg().species);
    allById("syfe-extra-pet").forEach(el => { el.outerHTML = petHTML(); });
}

function petQuestList(): Array<{id: string; title: string; cur: number; target: number; xp: number; coins: number; claimed: boolean; done: boolean}> {
    const g = petGrowthState();
    const st = petState();
    const today = todayKey();
    const pettedToday = st.pettedDay === today ? (st.pettedToday || 0) : 0;
    return petDailyQuests(g, today, {pettedToday});
}

function petHouseTabsHTML(active: string, tabs: Array<{id: string; label: string}>): string {
    return `<div class="syfe-pet-house__tabs">${tabs.map(t => `<button class="b3-button b3-button--text${t.id === active ? " is-active" : ""}" data-pet-house-tab="${t.id}">${t.label}</button>`).join("")}<button class="b3-button b3-button--text syfe-pet-house__close" data-pet-house-close>关闭</button></div>`;
}

function petShopHTML(g: PetGrowthState, day: string): string {
    const ownedTotal = PET_SHOP_ITEMS.reduce((n, it) => n + (g.owned[it.id] || 0), 0);
    return `<div class="syfe-pet-shop__head"><b>🪙 ${g.coins} 金币</b><span>已拥有 ${ownedTotal} 件 · 每日书写前 5000 字每 5 字 1 币，之后每 25 字 1 币</span></div>
        <div class="syfe-pet-shop__grid">${PET_SHOP_ITEMS.map(it => {
            const owned = g.owned[it.id] || 0;
            const fur = it.kind === "fur" ? petFurByKey(it.fur || "") : undefined;
            const furHave = it.kind === "fur" && fur && petFurUnlocked(g, fur);
            const priceLabel = it.kind === "fur" && furHave ? "已解锁" : `${it.price} 币`;
            const actions: string[] = [];
            if (it.kind === "fur") {
                if (furHave && owned > 0) actions.push(`<button class="b3-button b3-button--outline" data-pet-fur="${escAttr(it.fur || "")}">装备</button>`);
                else actions.push(`<button class="b3-button b3-button--outline" data-pet-shop-buy="${it.id}"${furHave || g.coins < it.price ? " disabled" : ""}>购买</button>`);
            } else {
                actions.push(`<button class="b3-button b3-button--outline" data-pet-shop-buy="${it.id}"${g.coins < it.price ? " disabled" : ""}>购买</button>`);
                if (owned > 0) actions.push(`<button class="b3-button b3-button--text" data-pet-shop-use="${it.id}">${it.kind === "food" ? "喂食" : "逗它玩"}</button>`);
            }
            return `<div class="syfe-pet-shop__item${owned > 0 ? " is-owned" : ""}">
                <div class="syfe-pet-shop__icon">${it.icon}</div>
                <div class="syfe-pet-shop__info"><b>${esc(it.name)}${owned > 0 && it.kind !== "fur" ? ` <em>×${owned}</em>` : ""}</b><span>${esc(it.desc)}</span><small>${priceLabel}</small></div>
                <div class="syfe-pet-shop__actions">${actions.join("")}</div>
            </div>`;
        }).join("")}</div>`;
}

function openPetHouseDialog(): void {
    const dlg = new Dialog({
        title: "宠物小屋 · Vault Pet",
        width: "720px",
        content: `<div class="b3-dialog__content syfe-pet-house"><div data-pet-house-nav></div><div data-pet-house-body></div></div>`,
    });
    const root = dlg.element;
    const navEl = root.querySelector("[data-pet-house-nav]") as HTMLElement;
    const bodyEl = root.querySelector("[data-pet-house-body]") as HTMLElement;
    const tabs: Array<{id: string; label: string}> = [
        {id: "overview", label: "概况"}, {id: "quests", label: "任务"},
        {id: "shop", label: "商店"}, {id: "dex", label: "图鉴"},
        {id: "badges", label: "徽章"}, {id: "wardrobe", label: "衣橱"},
        {id: "stats", label: "统计"},
    ];
    let tab = "overview";
    const render = () => {
        const cfg = petCfg();
        const st = petState();
        const meta = petMeta();
        const g = petGrowthState();
        const today = todayKey();
        const p = petPulseCache;
        const night = isPetNight(cfg);
        const mood = petMood({
            today: p.today, sinceLastMs: p.loaded ? p.sinceLastMs : 0,
            pettedMsAgo: st.lastPetted ? Date.now() - st.lastPetted : null, night,
        });
        const prog = petXpProgress(g.xp);
        const level = prog.level;
        const colors = petGrowthColors(cfg, g);
        const displayName = cfg.name.trim() || PET_SPECIES_LABELS[cfg.species];
        const pettedToday = st.pettedDay === today ? (st.pettedToday || 0) : 0;
        const achView = petAchievementsView(g);
        const achDone = achView.filter(a => a.done).length;
        navEl.innerHTML = petHouseTabsHTML(tab, tabs);
        let body = "";
        if (tab === "overview") {
            const goalPct = Math.min(100, Math.round(g.charsToday / Math.max(1, g.dailyGoal) * 100));
            const starText = prog.maxed ? ` ✨ ${prog.stars} 星` : "";
            body = `<div class="syfe-pet-house__overview">
                <div class="syfe-pet-house__avatar">${petSpriteHTML(cfg.species, mood, colors)}${petAccessoryHTML(cfg, level)}</div>
                <div class="syfe-pet-house__card">
                    <div class="syfe-pet-house__name">${esc(displayName)} <span>Lv.${level}${starText} · ${PET_MOOD_LABELS[mood]}${night ? " · 夜间" : ""}</span></div>
                    <div class="syfe-extra-pet-xp"><span style="width:${prog.pct}%"></span></div>
                    <div class="syfe-start__dash-empty">${prog.maxed ? `★ ${prog.stars} · 下一颗星 ${prog.into}/${prog.need} XP` : `经验 ${prog.into}/${prog.need} XP`} · 🪙 ${g.coins} 金币 · 连续 ${p.loaded ? p.streak : "…"} 天</div>
                    <div class="syfe-pet-house__goal"><span>今日目标 ${g.charsToday}/${g.dailyGoal} 字</span><div class="syfe-extra-progress"><span style="width:${goalPct}%"></span></div></div>
                    <div class="syfe-start__dash-empty">今日：完成 ${g.tasksToday} 个任务 · 专注 ${g.focusToday} 分钟 · 活跃 ${g.docsToday} 篇 · 互动 ${pettedToday} 次 · 成就 ${g.achievements.length}/${PET_ACHIEVEMENTS.length}</div>
                    <div class="syfe-extra-inline">
                        <button class="b3-button b3-button--outline" data-pet-house-pet>摸摸</button>
                        <button class="b3-button b3-button--outline" data-pet-house-tab="shop">去商店</button>
                        <button class="b3-button b3-button--text" data-extra-action="pet-config">宠物设置</button>
                        <button class="b3-button b3-button--text" data-extra-action="open-planner">打开规划器</button>
                    </div>
                </div>
            </div>`;
        } else if (tab === "quests") {
            const quests = petQuestList();
            const allDone = quests.every(x => x.claimed);
            body = `<div class="syfe-pet-house__quests">${quests.map(q => {
                return `<div class="syfe-pet-house__quest${q.claimed ? " is-claimed" : ""}${q.done ? " is-done" : ""}">
                    <div><b>${esc(q.title)}</b><span>${q.cur}/${q.target} · 奖励 +${q.xp} XP · +${q.coins} 金币</span></div>
                    <div class="syfe-extra-progress"><span style="width:${Math.round(q.cur / q.target * 100)}%"></span></div>
                    <button class="b3-button b3-button--outline" data-pet-growth-quest="${q.id}"${q.claimed || !q.done ? " disabled" : ""}>${q.claimed ? "已领取" : q.done ? "领取奖励" : "进行中"}</button>
                </div>`;
            }).join("")}</div>
            <div class="syfe-start__dash-empty">每日 0 点刷新 3 个任务（从字数 / 专注 / 任务 / 文档 / 互动中抽取），三个全部领取额外 +100 XP +50 金币。${allDone ? " 今日已全部完成 🎉" : ""}</div>`;
        } else if (tab === "shop") {
            body = petShopHTML(g, today);
        } else if (tab === "dex") {
            body = `<div class="syfe-pet-house__dex">${PET_SPECIES.map(sp => {
                const seen = meta.seen.includes(sp);
                const c = sp === cfg.species ? colors : petResolvedColors(sp, null);
                return `<div class="syfe-pet-house__dexcard${seen ? "" : " is-locked"}">
                    <div class="syfe-pet-house__dexavatar">${petSpriteHTML(sp, seen ? "content" : "sleepy", c)}</div>
                    <b>${PET_SPECIES_LABELS[sp]}</b>
                    <span>${seen ? "已解锁" : "未遇见"}</span>
                </div>`;
            }).join("")}</div><div class="syfe-start__dash-empty">切换物种并保存即可在图鉴中解锁。</div>`;
        } else if (tab === "badges") {
            body = `<div class="syfe-start__dash-empty">已解锁 ${g.achievements.length}/${PET_ACHIEVEMENTS.length} · 达成即自动解锁并发放金币 / XP</div>
                <div class="syfe-pet-house__badges">${achView.map(a => `<div class="syfe-pet-house__badge${a.done ? "" : " is-locked"}" title="${escAttr(a.desc)} · 奖励 ${a.coins} 金币${a.xp ? ` + ${a.xp} XP` : ""}">
                    <i>${a.icon}</i><b>${esc(a.title)}</b><span>${esc(a.desc)}</span>
                    <div class="syfe-extra-progress"><span style="width:${a.pct}%"></span></div>
                    <small>${a.curValue}/${a.target}${a.claimed ? " · 已领取" : a.done ? " · 已解锁" : ""}</small>
                </div>`).join("")}</div>`;
        } else if (tab === "wardrobe") {
            const furCards = PET_FURS.map(f => {
                const unlocked = petFurUnlocked(g, f);
                const active = (g.fur || "") === f.key;
                const req = f.level ? `Lv.${f.level} 解锁` : `${f.stars} 星 / 商店购买`;
                return `<button class="syfe-pet-house__wear syfe-pet-fur${active ? " is-active" : ""}${unlocked ? "" : " is-locked"}" data-pet-fur="${f.key}"${unlocked && !active ? "" : " disabled"} title="${escAttr(f.name)}">
                    <i class="syfe-pet-fur__swatch" style="background:${f.body};border-color:${f.accent}"></i><b>${esc(f.name)}</b><span>${active ? "穿着中" : unlocked ? "点击更换" : req}</span>
                </button>`;
            }).join("");
            body = `<div class="syfe-start__dash-empty">毛色随等级解锁（最高 Lv.80 彩虹），满级后可用金币购买极光 / 霓虹 / 全息毛；自定义颜色可在「宠物设置」中调整。</div>
                <div class="syfe-pet-house__wardrobe">${furCards}</div>
                <div class="syfe-start__dash-empty">配饰</div>
                <div class="syfe-pet-house__wardrobe">${PET_ACCESSORIES.map(a => {
                const locked = level < a.minLevel;
                const active = (cfg.accessory || "none") === a.id;
                return `<button class="syfe-pet-house__wear${active ? " is-active" : ""}${locked ? " is-locked" : ""}" data-pet-accessory="${a.id}"${locked ? " disabled" : ""}>
                    <i>${a.emoji || "∅"}</i><b>${a.label}</b><span>${locked ? `Lv.${a.minLevel} 解锁` : active ? "佩戴中" : "点击佩戴"}</span>
                </button>`;
            }).join("")}</div>`;
        } else {
            const fur = g.fur ? petFurByKey(g.fur) : undefined;
            const shopOwned = PET_SHOP_ITEMS.reduce((n, it) => n + (g.owned[it.id] || 0), 0);
            body = `<div class="syfe-extra-kvgrid syfe-pet-house__stats">
                <div><b>Lv.${level}${prog.maxed ? ` ✨${prog.stars}` : ""}</b><span>等级</span></div>
                <div><b>${prog.maxed ? `${prog.into}/${prog.need}` : `${prog.into}/${prog.need}`}</b><span>当前经验</span></div>
                <div><b>${g.xp}</b><span>累计经验</span></div>
                <div><b>🪙 ${g.coins}</b><span>金币</span></div>
                <div><b>${g.charsTotal}</b><span>累计书写字数</span></div>
                <div><b>${g.charsToday}/${g.dailyGoal}</b><span>今日字数 / 目标</span></div>
                <div><b>${g.goalDays}（连续 ${g.goalStreak} · 最佳 ${g.goalBestStreak}）</b><span>目标达成</span></div>
                <div><b>${g.streak} 天</b><span>连续签到（累计 ${g.signDays} 天）</span></div>
                <div><b>${g.tasksTotal}（今日 ${g.tasksToday}）</b><span>完成任务</span></div>
                <div><b>${g.focusTotal} 分钟（今日 ${g.focusToday}）</b><span>专注时长</span></div>
                <div><b>${g.pettedTotal}</b><span>互动次数</span></div>
                <div><b>${g.achievements.length}/${PET_ACHIEVEMENTS.length}</b><span>成就</span></div>
                <div><b>${shopOwned}</b><span>商店物品</span></div>
                <div><b>${fur ? esc(fur.name) : "默认"}</b><span>当前毛色</span></div>
                <div><b>${p.loaded ? p.today : "…"}</b><span>今日活跃文档</span></div>
                <div><b>${p.loaded ? p.streak : "…"}</b><span>连续活跃天数</span></div>
                <div><b>${meta.seen.length}/${PET_SPECIES.length}</b><span>图鉴解锁</span></div>
                <div><b>${cfg.nightEnabled ? `${cfg.nightStart}-${cfg.nightEnd}` : "关闭"}</b><span>夜间时段</span></div>
            </div>`;
        }
        bodyEl.innerHTML = body;
    };
    root.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        const tabBtn = t.closest("[data-pet-house-tab]") as HTMLElement | null;
        if (tabBtn) { tab = tabBtn.dataset.petHouseTab || "overview"; render(); return; }
        if (t.closest("[data-pet-house-close]")) { dlg.destroy(); return; }
        const refreshPetDom = () => {
            allById("syfe-extra-pet").forEach(el => { el.outerHTML = petHTML(); });
        };
        if (t.closest("[data-pet-house-pet]")) {
            const st = petState();
            const today = todayKey();
            if (st.pettedDay !== today) { st.pettedDay = today; st.pettedToday = 0; }
            st.lastPetted = Date.now();
            st.pets += 1;
            st.pettedToday = (st.pettedToday || 0) + 1;
            writeJSON(LS.pet, st);
            const g = addPetPetted(readJSON(LS.petGrowth, null), 1);
            savePetGrowth(g);
            refreshPetDom();
            render();
            return;
        }
        const questBtn = t.closest("[data-pet-growth-quest]") as HTMLButtonElement | null;
        if (questBtn) {
            const g = petGrowthState();
            const st = petState();
            const today = todayKey();
            const pettedToday = st.pettedDay === today ? (st.pettedToday || 0) : 0;
            const res = claimPetQuest(g, questBtn.dataset.petGrowthQuest || "", today, {pettedToday});
            if (res.ok) {
                savePetGrowth(g);
                showMessage(res.msg, 2400, "info");
                refreshPetDom();
            } else if (res.msg) {
                showMessage(res.msg, 2000, "info");
            }
            render();
            return;
        }
        const buyBtn = t.closest("[data-pet-shop-buy]") as HTMLButtonElement | null;
        if (buyBtn) {
            const g = petGrowthState();
            const res = buyPetShopItem(g, buyBtn.dataset.petShopBuy || "");
            if (res.ok) savePetGrowth(g);
            showMessage(res.msg, 2200, res.ok ? "info" : "error");
            render();
            return;
        }
        const useBtn = t.closest("[data-pet-shop-use]") as HTMLButtonElement | null;
        if (useBtn) {
            const g = petGrowthState();
            const res = usePetShopItem(g, useBtn.dataset.petShopUse || "", todayKey());
            if (res.ok) savePetGrowth(g);
            showMessage(res.msg, 2200, res.ok ? "info" : "error");
            refreshPetDom();
            render();
            return;
        }
        const furBtn = t.closest("[data-pet-fur]") as HTMLButtonElement | null;
        if (furBtn && !furBtn.disabled) {
            const g = petGrowthState();
            const res = setPetFur(g, furBtn.dataset.petFur || "");
            if (res.ok) savePetGrowth(g);
            showMessage(res.msg, 2000, res.ok ? "info" : "error");
            refreshPetDom();
            render();
            return;
        }
        const wearBtn = t.closest("[data-pet-accessory]") as HTMLButtonElement | null;
        if (wearBtn && !wearBtn.disabled) {
            const id = wearBtn.dataset.petAccessory as PetAccessoryId;
            if (!PET_ACCESSORIES.some(a => a.id === id)) return;
            const cfgRaw = readJSON<any>(LS.petCfg, {});
            writeJSON(LS.petCfg, {...cfgRaw, ...petCfg(), accessory: id});
            refreshPetDom();
            render();
        }
    });
    render();
}

function openPetConfigDialog(): void {
    const cur = petCfg();
    const colors = petResolvedColors(cur.species, {body: cur.bodyColor, accent: cur.accentColor});
    const dlg = new Dialog({
        title: "宠物设置",
        width: "460px",
        content: `<div class="b3-dialog__content syfe-pet-dialog">
            <label class="syfe-jira-row"><span>名字</span><input class="b3-text-field fn__flex-1" id="syfe-pet-name" value="${escAttr(cur.name)}" placeholder="${escAttr(PET_DEFAULT_NAME)}" /></label>
            <label class="syfe-jira-row"><span>物种</span><select class="b3-select" id="syfe-pet-species">${PET_SPECIES.map(sp => `<option value="${sp}"${sp === cur.species ? " selected" : ""}>${PET_SPECIES_LABELS[sp]}</option>`).join("")}</select></label>
            <label class="syfe-jira-row"><span>主体颜色</span><input type="color" id="syfe-pet-color-body" value="${escAttr(colors.body)}"></label>
            <label class="syfe-jira-row"><span>点缀颜色</span><input type="color" id="syfe-pet-color-accent" value="${escAttr(colors.accent)}"></label>
            <label class="syfe-jira-row"><span>配饰</span><select class="b3-select" id="syfe-pet-accessory">${PET_ACCESSORIES.map(a => `<option value="${a.id}"${a.id === (cur.accessory || "none") ? " selected" : ""}>${a.emoji} ${a.label}${a.minLevel > 1 ? `（Lv.${a.minLevel} 解锁）` : ""}</option>`).join("")}</select></label>
            <label class="syfe-jira-row"><span>夜间时段</span><span class="syfe-extra-inline"><input type="checkbox" id="syfe-pet-night-on"${cur.nightEnabled ? " checked" : ""}><input type="time" class="b3-text-field" id="syfe-pet-night-start" value="${escAttr(cur.nightStart || "22:00")}"><span>至</span><input type="time" class="b3-text-field" id="syfe-pet-night-end" value="${escAttr(cur.nightEnd || "07:00")}"></span></label>
            <div class="syfe-start__dash-empty">宠物心情由今日文档活跃度与最近一次文档改动时间派生：0 篇无聊、1 篇满足、2 篇开心、3 篇以上超兴奋；超过 6 小时没有改动或处于夜间时段会犯困；「摸摸」可让宠物保持开心 30 分钟。支持自定义配色、夜间时段、配饰，以及宠物小屋的日常任务 / 商店 / 图鉴 / 徽章 / 衣橱 / 统计；书写字数、完成任务、专注时长会自动换算经验与金币，可在商店购买食物、玩具与满级毛色。</div>
            <div class="syfe-jira-bar">
                <button class="b3-button b3-button--outline" id="syfe-pet-save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-pet-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    root.querySelector("#syfe-pet-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-pet-save")?.addEventListener("click", () => {
        const name = (root.querySelector("#syfe-pet-name") as HTMLInputElement).value.trim() || PET_DEFAULT_NAME;
        const species = (root.querySelector("#syfe-pet-species") as HTMLSelectElement).value as PetSpecies;
        const bodyColor = (root.querySelector("#syfe-pet-color-body") as HTMLInputElement).value;
        const accentColor = (root.querySelector("#syfe-pet-color-accent") as HTMLInputElement).value;
        const accessory = (root.querySelector("#syfe-pet-accessory") as HTMLSelectElement).value as PetAccessoryId;
        const nightEnabled = (root.querySelector("#syfe-pet-night-on") as HTMLInputElement).checked;
        const nightStart = (root.querySelector("#syfe-pet-night-start") as HTMLInputElement).value || "22:00";
        const nightEnd = (root.querySelector("#syfe-pet-night-end") as HTMLInputElement).value || "07:00";
        const next: PetStoredCfg = {
            name, species: PET_SPECIES.includes(species) ? species : "cat",
            bodyColor: validPetHex(bodyColor), accentColor: validPetHex(accentColor),
            accessory: PET_ACCESSORIES.some(a => a.id === accessory) ? accessory : "none",
            nightEnabled, nightStart: validClock(nightStart, "22:00"), nightEnd: validClock(nightEnd, "07:00"),
        };
        writeJSON(LS.petCfg, next);
        recordPetSpecies(next.species);
        dlg.destroy();
                allById("syfe-extra-pet").forEach(el => { el.outerHTML = petHTML(); });
        void refreshPet();
    });
}

// —— Dataview 卡片（Hearth「Dataview query」卡：DQL / DataviewJS，用本插件 Dataview 运行时渲染） ——

// —— 思源宿主桥接卡：Bases / TaskNotes / 录音 ——

function kernelDataPath(raw: string): string {
    const s = String(raw || "").trim().replace(/\\/g, "/");
    if (!s) return "";
    if (/^(?:\/data\/|\/conf\/|\/temp\/|\/storage\/)/.test(s)) return s;
    if (s.startsWith("/")) return `/data${s}`;
    return `/data/${s.replace(/^\.\/+/, "")}`;
}

function baseNoteValue(note: any, rawProp: string): any {
    const prop = String(rawProp || "").trim();
    const key = prop.replace(/^(?:note|formula)\./, "");
    if (prop === "file.name") return basename(String(note?.path || ""));
    if (prop === "file.basename") return basename(String(note?.path || "")).replace(/\.[^.]+$/, "");
    if (prop === "file.ext") return (String(note?.path || "").match(/\.([^.]+)$/)?.[1] || "").toLowerCase();
    if (prop === "file.folder") return dirname(String(note?.path || ""));
    if (prop === "file.path") return String(note?.path || "");
    if (prop === "file.tags" || prop === "tags") return Array.isArray(note?.tags) ? note.tags : [];
    if (prop === "file.mtime" || prop === "file.ctime" || prop === "file.size") return Number(note?.updatedMs || 0);
    const fields = note?.fields || {};
    const hit = Object.keys(fields).find(k => k.toLowerCase() === key.toLowerCase());
    if (hit) return fields[hit];
    const lhit = Object.keys(note?.lists || {}).find(k => k.toLowerCase() === key.toLowerCase());
    if (lhit) return note.lists[lhit];
    return "";
}

function baseValueText(v: any): string {
    if (v === null || v === undefined) return "";
    if (Array.isArray(v)) return v.join(", ");
    if (typeof v === "number" && v > 1e11) {
        try { return new Date(v).toLocaleDateString(); } catch { return String(v); }
    }
    return String(v);
}

function baseCompareValue(lhs: any, op: string, rhs: any): boolean {
    const arr = Array.isArray(lhs) ? lhs.map(String) : null;
    const a = baseValueText(lhs);
    const b = baseValueText(rhs);
    const numA = Number(a);
    const numB = Number(b);
    const numeric = a.trim() !== "" && b.trim() !== "" && Number.isFinite(numA) && Number.isFinite(numB);
    switch (op) {
        case "contains": return arr ? arr.includes(b) : a.toLowerCase().includes(b.toLowerCase());
        case "==": return numeric ? numA === numB : a.toLowerCase() === b.toLowerCase();
        case "!=": return numeric ? numA !== numB : a.toLowerCase() !== b.toLowerCase();
        case ">": return numeric ? numA > numB : a.localeCompare(b, "zh-CN") > 0;
        case ">=": return numeric ? numA >= numB : a.localeCompare(b, "zh-CN") >= 0;
        case "<": return numeric ? numA < numB : a.localeCompare(b, "zh-CN") < 0;
        case "<=": return numeric ? numA <= numB : a.localeCompare(b, "zh-CN") <= 0;
        default: return true;
    }
}

function baseEvalFilter(expr: any, note: any): boolean {
    if (expr === null || expr === undefined || expr === "") return true;
    if (typeof expr === "boolean") return expr;
    if (typeof expr === "string") {
        const s = expr.trim();
        const fnTag = /^file\.hasTag\(\s*["']?([^"')]+)["']?\s*\)$/i.exec(s);
        if (fnTag) {
            const want = fnTag[1].replace(/^#/, "").toLowerCase();
            return (note.tags || []).some((t: string) => String(t).replace(/^#/, "").toLowerCase() === want);
        }
        const fnFolder = /^file\.inFolder\(\s*["']([^"']+)["']\s*\)$/i.exec(s);
        if (fnFolder) return String(note.path || "").startsWith(fnFolder[1]);
        const m = /^(.*?)\s*(contains|==|!=|>=|<=|>|<)\s*(.+)$/i.exec(s);
        if (!m) return true;
        const lhs = baseNoteValue(note, m[1].trim());
        let rhs: string = m[3].trim();
        if ((rhs.startsWith("\"") && rhs.endsWith("\"")) || (rhs.startsWith("'") && rhs.endsWith("'"))) rhs = rhs.slice(1, -1);
        const op = m[2] === "contains" ? "contains" : m[2];
        return baseCompareValue(lhs, op, rhs);
    }
    if (Array.isArray(expr)) return expr.every(item => baseEvalFilter(item, note));
    if (typeof expr === "object") {
        if (Array.isArray((expr as any).and)) return (expr as any).and.every((e: any) => baseEvalFilter(e, note));
        if (Array.isArray((expr as any).or)) return (expr as any).or.some((e: any) => baseEvalFilter(e, note));
        if ((expr as any).not !== undefined) {
            const not = (expr as any).not;
            return Array.isArray(not) ? not.every((e: any) => !baseEvalFilter(e, note)) : !baseEvalFilter(not, note);
        }
        const entries = Object.entries(expr);
        return entries.length ? entries.every(([k, v]) => {
            if (k.includes(".")) return baseCompareValue(baseNoteValue(note, k), "==", v);
            const direct = baseNoteValue(note, k);
            return baseCompareValue(direct, "==", v);
        }) : true;
    }
    return true;
}

function baseColumnLabel(prop: string): string {
    const map: Record<string, string> = {
        "file.name": "文档", "file.basename": "名称", "file.ext": "类型", "file.folder": "目录",
        "file.path": "路径", "file.tags": "标签", "file.mtime": "修改时间", "file.ctime": "创建时间",
    };
    return map[prop] || prop.replace(/^(?:note|formula)\./, "");
}

function basesInnerHTML(notes: any[], parsed: any, activeView: string, path: string): string {
    const rawViews = parsed?.views;
    const viewList: Array<{name: string; view: any}> = [];
    if (Array.isArray(rawViews)) {
        rawViews.forEach((v: any, i: number) => viewList.push({name: String(v?.name || `视图 ${i + 1}`), view: v || {}}));
    } else if (rawViews && typeof rawViews === "object") {
        Object.entries(rawViews).forEach(([name, v]: any) => viewList.push({name, view: v || {}}));
    }
    if (!viewList.length) viewList.push({name: "默认视图", view: {}});
    const picked = viewList.find(v => v.name === activeView) || viewList[0];
    const view = picked.view || {};
    const filters = [parsed?.filters, view?.filters].filter(Boolean);
    let rows = notes.filter(n => filters.every((f: any) => baseEvalFilter(f, n)));
    const sortSpecs = Array.isArray(view?.sort) ? view.sort : [];
    if (sortSpecs.length) {
        rows = rows.slice().sort((a, b) => {
            for (const s of sortSpecs) {
                const prop = typeof s === "string" ? s : String(s?.property || "");
                const desc = String(s?.direction || "").toLowerCase() === "desc";
                const c = baseCompareValue(baseNoteValue(a, prop), "<", baseNoteValue(b, prop)) ? -1
                    : baseCompareValue(baseNoteValue(a, prop), ">", baseNoteValue(b, prop)) ? 1 : 0;
                if (c !== 0) return desc ? -c : c;
            }
            return String(a.path || "").localeCompare(String(b.path || ""), "zh-CN");
        });
    }
    const limit = Math.max(1, Math.min(1000, Number(view?.limit) || 200));
    rows = rows.slice(0, limit);
    const order = Array.isArray(view?.order) && view.order.length ? view.order.map(String) : null;
    let columns: string[] = order || ["file.name", "file.tags", "file.mtime"];
    if (view?.type === "cards" && columns.length > 3) columns = columns.slice(0, 3);
    const tabs = viewList.length > 1 ? `<div class="syfe-extra-base-tabs">${viewList.map(v =>
        `<button type="button" class="syfe-extra-search__chip${v.name === picked.name ? " is-active" : ""}" data-extra-action="bases-view" data-view="${escAttr(v.name)}">${esc(v.name)}</button>`
    ).join("")}</div>` : "";
    const head = columns.map(c => `<th>${esc(baseColumnLabel(c))}</th>`).join("");
    const body = rows.map(note => `<tr>${columns.map((c, ci) => {
        const val = baseNoteValue(note, c);
        if (ci === 0 || c === "file.name") {
            return `<td><button type="button" class="syfe-extra-base-link" data-extra-action="open-doc-path" data-path="${escAttr(note.path || "")}">${esc(baseValueText(val) || note.title || "未命名")}</button></td>`;
        }
        return `<td>${esc(baseValueText(val))}</td>`;
    }).join("")}</tr>`).join("");
    const type = String(view?.type || "table");
    return `${tabs}
        <div class="syfe-extra-base-summary">${esc(path)} · ${esc(type)} · ${rows.length}/${notes.length} 条</div>
        <div class="syfe-extra-base-wrap"><table class="syfe-extra-base-table"><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${columns.length}">没有匹配视图过滤条件的笔记</td></tr>`}</tbody></table></div>`;
}

function basesHTML(): string {
    const path = readLS(LS.basesPath, "bases/任务.base") || "bases/任务.base";
    return `<div class="syfe-extra-inline syfe-extra-bases__cfg">
        <input class="b3-text-field fn__flex-1" data-extra-field="basesPath" placeholder="Bases 文件路径，例如 bases/任务.base" value="${escAttr(path)}">
        <button type="button" class="b3-button b3-button--outline" data-extra-action="bases-run">刷新</button>
    </div>
    <div id="syfe-extra-bases" class="syfe-extra-bases"><div class="syfe-start__dash-empty">读取中…</div></div>`;
}

async function loadBases(): Promise<void> {
    const host = document.getElementById("syfe-extra-bases");
    if (!host) return;
    const path = (readLS(LS.basesPath, "bases/任务.base") || "bases/任务.base").trim();
    try {
        const raw = await readTextFile(kernelDataPath(path));
        if (!raw || !String(raw).trim()) throw new Error("文件为空");
        const parsed = parseYaml(String(raw)) || {};
        const scanned = await scanPropertyNotesCached();
        const notes = scanned.notes.filter(n => Object.keys(n.fields || {}).length > 0);
        host.innerHTML = basesInnerHTML(notes, parsed, readLS(LS.basesView, ""), path);
    } catch (e) {
        host.innerHTML = `<div class="syfe-start__dash-empty">Bases 读取失败：${esc((e as Error)?.message || e)}（路径 ${esc(path)}；支持 .base YAML 的 filters / views / order / sort / limit）</div>`;
    }
}

function taskNoteInfo(note: any): {status: string; done: boolean; due: string; priority: string; tags: string[]} | null {
    const f = note?.fields || {};
    const lowerKeys = Object.keys(f);
    const pick = (...names: string[]) => {
        for (const name of names) {
            const k = lowerKeys.find(x => x.toLowerCase() === name.toLowerCase());
            if (k && String(f[k] ?? "").trim() !== "") return String(f[k]).trim();
        }
        return "";
    };
    const type = pick("type", "kind", "noteType", "taskType");
    const explicitStatus = pick("task_status", "taskStatus", "task-status");
    const status = pick("status", "state", "task_status", "taskStatus", "task-status");
    const due = pick("due", "dueDate", "due_date", "deadline");
    const priority = pick("priority", "pri");
    const pathHint = String(note?.path || "");
    const looksTask = /(?:^|\/)(?:TaskNotes|tasks?)\//i.test(pathHint);
    if (!/task/i.test(type) && !explicitStatus && !looksTask && !(status && due && priority)) return null;
    const s = status.toLowerCase();
    const done = /(?:^|[-_ ])(?:done|complete|completed|x|cancelled|canceled|archived)(?:$|[-_ ])/.test(s) || /^(?:done|completed|x)$/i.test(s) || s === "true";
    return {status: status || (done ? "done" : "todo"), done, due, priority, tags: note.tags || []};
}

function taskNotesInnerHTML(notes: any[]): string {
    const rows = notes.map(note => ({note, info: taskNoteInfo(note)!}))
        .filter(x => x.info)
        .sort((a, b) => Number(a.info.done) - Number(b.info.done) || String(a.info.due || "9999").localeCompare(String(b.info.due || "9999")) || String(a.note.title || "").localeCompare(String(b.note.title || ""), "zh-CN"));
    if (!rows.length) return `<div class="syfe-start__dash-empty">没有检测到任务笔记（frontmatter 可用 type: task 或 task_status / status + due + priority）</div>`;
    return `${rows.slice(0, 60).map(({note, info}) => `<div class="syfe-extra-tasknote${info.done ? " is-done" : ""}">
        <button type="button" class="syfe-extra-tasknote__check" title="切换完成状态" data-extra-action="tasknotes-toggle" data-path="${escAttr(note.path || "")}">${info.done ? "☑" : "☐"}</button>
        <button type="button" class="syfe-start__dash-doc syfe-extra-tasknote__title" data-extra-action="open-doc-path" data-path="${escAttr(note.path || "")}">${esc(note.title || basename(String(note.path || "")))}</button>
        <span class="syfe-start__dash-time">${esc([info.due, info.priority, info.status].filter(Boolean).join(" · "))}</span>
    </div>`).join("")}${rows.length > 60 ? `<div class="syfe-start__dash-empty">共 ${rows.length} 条任务笔记</div>` : ""}`;
}

function taskNotesHTML(): string {
    return `<div id="syfe-extra-tasknotes" class="syfe-extra-tasknotes"><div class="syfe-start__dash-empty">扫描任务笔记中…</div></div>`;
}

async function loadTaskNotes(): Promise<void> {
    const host = document.getElementById("syfe-extra-tasknotes");
    if (!host) return;
    try {
        const scanned = await scanPropertyNotesCached();
        host.innerHTML = taskNotesInnerHTML(scanned.notes);
    } catch (e) {
        host.innerHTML = `<div class="syfe-start__dash-empty">任务笔记扫描失败：${esc((e as Error)?.message || e)}</div>`;
    }
}

async function toggleTaskNote(path: string): Promise<boolean> {
    const kp = kernelDataPath(path);
    const text = await readTextFile(kp);
    if (!text) return false;
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!fm) return false;
    const body = fm[1];
    const statusLine = /^(\s*(?:status|task_status|taskStatus|task-status)\s*:\s*)(["']?)([^\r\n"']*)(\2)\s*$/im.exec(body);
    const current = (statusLine?.[3] || "").trim().toLowerCase();
    const isDone = /^(?:done|complete|completed|x|cancelled|canceled)$/.test(current);
    const nextVal = isDone ? "todo" : "done";
    let nextBody = body;
    if (statusLine) nextBody = body.replace(statusLine[0], `${statusLine[1]}${statusLine[2]}${nextVal}${statusLine[4]}`);
    else nextBody = `status: ${nextVal}\n${body}`;
    const nextText = text.replace(fm[0], `---\n${nextBody}\n---`);
    await writeFile(kp, nextText);
    invalidatePropertyScan();
    return !isDone;
}

let recorderState: {recorder: MediaRecorder | null; stream: MediaStream | null; chunks: Blob[]; starting: boolean; startedAt: number} = {
    recorder: null, stream: null, chunks: [], starting: false, startedAt: 0,
};

function readRecordings(): Array<{name: string; path: string; at: number; mime: string}> {
    const raw = readJSON<any[]>(LS.recordings, []);
    return Array.isArray(raw) ? raw.filter(r => r && r.path).slice(0, 20) : [];
}

function recorderInnerHTML(): string {
    const items = readRecordings();
    const recording = !!recorderState.recorder && recorderState.recorder.state === "recording";
    const label = recorderState.starting ? "请求麦克风…" : recording ? "停止录音" : "开始录音";
    const list = items.length ? items.map((r, idx) => `<div class="syfe-extra-recording">
        <div class="syfe-extra-recording__head"><span>${esc(r.name || "录音")}</span><span class="syfe-start__dash-time">${esc(new Date(r.at || Date.now()).toLocaleString())}</span></div>
        <audio controls preload="none" src="${escAttr(mediaSrcForPath(r.path))}"></audio>
        <div class="syfe-extra-recording__ops">
            <button type="button" class="b3-button b3-button--text" data-extra-action="recorder-open" data-path="${escAttr(r.path)}">打开资源</button>
            <button type="button" class="b3-button b3-button--text" data-extra-action="recorder-delete" data-idx="${idx}">移除</button>
        </div>
    </div>`).join("") : `<div class="syfe-start__dash-empty">还没有录音，点击开始后会保存到思源 assets。</div>`;
    return `<div class="syfe-extra-inline syfe-extra-recorder__bar">
        <button type="button" class="b3-button ${recording ? "b3-button--cancel" : "b3-button--outline"}" data-extra-action="recorder-toggle">${label}</button>
        <span class="syfe-start__dash-time">${recording ? `录音中 · ${Math.max(0, Math.round((Date.now() - recorderState.startedAt) / 1000))}s` : "MediaRecorder → 思源 assets"}</span>
    </div>
    <div class="syfe-extra-recording-list">${list}</div>`;
}

function recorderHTML(): string {
    return `<div id="syfe-extra-recorder" class="syfe-extra-recorder">${recorderInnerHTML()}</div>`;
}

function paintRecorder(): void {
    const host = document.getElementById("syfe-extra-recorder");
    if (host) host.innerHTML = recorderInnerHTML();
}

async function toggleRecorder(): Promise<void> {
    if (recorderState.recorder && recorderState.recorder.state === "recording") {
        recorderState.recorder.stop();
        return;
    }
    if (recorderState.starting || recorderState.recorder) return;
    recorderState.starting = true;
    paintRecorder();
    try {
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("当前环境不支持麦克风录音");
        const stream = await navigator.mediaDevices.getUserMedia({audio: true});
        const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find(m => MediaRecorder.isTypeSupported?.(m)) || "";
        const rec = mime ? new MediaRecorder(stream, {mimeType: mime}) : new MediaRecorder(stream);
        recorderState = {recorder: rec, stream, chunks: [], starting: false, startedAt: Date.now()};
        rec.ondataavailable = ev => { if (ev.data && ev.data.size) recorderState.chunks.push(ev.data); };
        rec.onstop = () => {
            const chunks = recorderState.chunks.slice();
            const mimeOut = rec.mimeType || mime || "audio/webm";
            const startedAt = recorderState.startedAt || Date.now();
            try { recorderState.stream?.getTracks().forEach(t => t.stop()); } catch { /* ignore */ }
            recorderState = {recorder: null, stream: null, chunks: [], starting: false, startedAt: 0};
            void (async () => {
                try {
                    if (!chunks.length) throw new Error("没有录到音频数据");
                    const ext = /ogg/i.test(mimeOut) ? "ogg" : "webm";
                    const name = `recording-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "")}.${ext}`;
                    const blob = new Blob(chunks, {type: mimeOut.split(";")[0]});
                    const uploaded = await uploadAsset(name, blob);
                    const list = readRecordings();
                    list.unshift({name, path: uploaded, at: Date.now(), mime: mimeOut});
                    writeJSON(LS.recordings, list.slice(0, 20));
                    showMessage(`录音已保存到思源资源：${uploaded}`, 2600, "info");
                } catch (e) {
                    showMessage(`录音保存失败：${(e as Error)?.message || e}`, 3600, "error");
                }
                paintRecorder();
            })();
            paintRecorder();
        };
        rec.start(1000);
    } catch (e) {
        recorderState = {recorder: null, stream: null, chunks: [], starting: false, startedAt: 0};
        showMessage(`无法开始录音：${(e as Error)?.message || e}`, 3200, "error");
    }
    paintRecorder();
}

function dataviewCardHTML(): string {
    const lang = readLS(LS.dataviewLang, "query") === "js" ? "js" : "query";
    const query = readLS(LS.dataviewQuery, "");
    const placeholder = lang === "js"
        ? "dv.pages(\"#project\")\n  .sort(p => p.file.mtime, \"desc\")\n  .limit(10)"
        : "TABLE file.mtime AS 修改时间 FROM #project SORT file.mtime DESC LIMIT 10";
    return `<div class="syfe-dc-card syfe-dvw-card">
        <div class="syfe-extra-inline syfe-dc-bar">
            <select class="b3-select" data-extra-field="dataviewLang">
                <option value="query"${lang === "query" ? " selected" : ""}>DQL 查询</option>
                <option value="js"${lang === "js" ? " selected" : ""}>DataviewJS</option>
            </select>
            <button class="b3-button b3-button--outline" data-extra-action="dataview-run">运行</button>
        </div>
        <textarea class="b3-text-field syfe-dc-input" data-extra-field="dataviewQuery" rows="3" spellcheck="false" placeholder="${escAttr(placeholder)}">${esc(query)}</textarea>
        <div id="syfe-extra-dataview" class="syfe-dc-result syfe-dvw-result"><div class="syfe-start__dash-empty">输入 DQL 或 DataviewJS 后点击运行（Ctrl+Enter 快速运行）</div></div>
    </div>`;
}

async function runDataviewCard(plugin: any, auto = false): Promise<void> {
    const langEl = document.querySelector("[data-extra-field='dataviewLang']") as HTMLSelectElement | null;
    const inputEl = document.querySelector("[data-extra-field='dataviewQuery']") as HTMLTextAreaElement | null;
    const lang = langEl?.value === "js" ? "js" : (inputEl ? "query" : readLS(LS.dataviewLang, "query") === "js" ? "js" : "query");
    const source = (inputEl?.value ?? readLS(LS.dataviewQuery, "")).trim();
    if (inputEl) writeLS(LS.dataviewQuery, inputEl.value);
    writeLS(LS.dataviewLang, lang);
    const hosts = allById("syfe-extra-dataview");
    if (!hosts.length) return;
    const paint = (html: string) => hosts.forEach(h => { if (h.isConnected) h.innerHTML = html; });
    if (!source) {
        paint(`<div class="syfe-start__dash-empty">请输入 DQL 或 DataviewJS</div>`);
        return;
    }
    if (!plugin || typeof plugin.scanProperties !== "function") {
        paint(`<div class="syfe-start__dash-empty">属性索引服务不可用</div>`);
        return;
    }
    if (!auto) paint(`<div class="syfe-start__dash-empty">运行中…</div>`);
    try {
        const scan = await plugin.scanProperties();
        const scanned = Number(scan?.notes?.length) || 0;
        if (lang === "js") {
            const res = await runDataviewJs(source, scan, {timeoutMs: 8000});
            const logs = res.logs?.length
                ? `<details class="syfe-dwg-logs"><summary>控制台输出（${res.logs.length}）</summary><pre class="syfe-extra-pre">${esc(res.logs.join("\n"))}</pre></details>`
                : "";
            paint(`<div class="syfe-dc-meta">DataviewJS · 扫描 ${scanned} 篇</div>${res.html}${logs}`);
            return;
        }
        const res = runPropertyQuery(source, scan);
        const footer = `<div class="syfe-dc-meta">命中 ${Number(res?.matched) || 0} 条 · 扫描 ${scanned} 篇${res?.truncated ? " · 已截断" : ""}</div>`;
        paint(`${footer}${queryResultHTML(res)}`);
    } catch (e) {
        paint(`<div class="syfe-dc-error">Dataview 运行失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

// —— 插件视图卡片（Hearth「Plugin view」：把任意侧栏 Dock 插件视图嵌入卡片） ——

interface PluginViewInfo {
    type: string;
    title: string;
}

function collectPluginViews(): PluginViewInfo[] {
    const out: PluginViewInfo[] = [];
    const seen = new Set<string>();
    const push = (type: string, title: string) => {
        const t = String(type || "").trim();
        if (!t || seen.has(t)) return;
        seen.add(t);
        out.push({type: t, title: title || t});
    };
    try {
        // 优先列出本插件注册、可在卡片里实时挂载的 Dock 视图（带 init）。
        const configs = ((window as any)?.syfePlugin?.__syfeDockConfigs || {}) as Record<string, any>;
        for (const [type, cfg] of Object.entries(configs)) {
            if (cfg && typeof cfg.init === "function") push(type, String(cfg.config?.title || cfg.title || type));
        }
    } catch { /* ignore */ }
    try {
        document.querySelectorAll<HTMLElement>(".dock__item[data-type]").forEach(item => {
            const type = item.dataset.type || "";
            const label = item.getAttribute("aria-label") || item.getAttribute("data-title")
                || item.getAttribute("title") || item.querySelector("[aria-label]")?.getAttribute("aria-label")
                || type;
            push(type, label);
        });
    } catch { /* DOM 不可用 */ }
    return out;
}

function pluginViewHTML(): string {
    const saved = readLS(LS.pluginViewType, "");
    const hide = readLS(LS.pluginViewHideHeader) === "1";
    const views = collectPluginViews();
    const opts = views.length
        ? views.map(v => `<option value="${escAttr(v.type)}"${v.type === saved ? " selected" : ""}>${esc(v.title)}（${esc(v.type)}）</option>`).join("")
        : `<option value="">暂无可用插件视图</option>`;
    return `<div class="syfe-extra-leaf syfe-pview-card">
        <div class="syfe-extra-inline syfe-leaf-cfg">
            <select class="b3-select" data-extra-field="pluginViewType">${opts}</select>
            <label class="syfe-extra-slide-interval"><input type="checkbox" data-extra-field="pluginViewHideHeader"${hide ? " checked" : ""}> 隐藏标题栏</label>
            <button class="b3-button b3-button--outline" data-extra-action="pluginview-refresh">嵌入</button>
            <button class="b3-button b3-button--outline" data-extra-action="pluginview-open">在侧栏打开</button>
        </div>
        <div id="syfe-extra-pluginview" class="syfe-pview-host"><div class="syfe-start__dash-empty">选择插件视图后点击「嵌入」</div></div>
    </div>`;
}

function findDockPanelElement(type: string): HTMLElement | null {
    if (!type) return null;
    let best: HTMLElement | null = null;
    let bestScore = -1;
    try {
        document.querySelectorAll<HTMLElement>(`[data-type="${CSS.escape(type)}"]`).forEach(el => {
            if (el.classList.contains("dock__item")) return;
            if (el.closest(".syfe-extra-leaf") || el.closest("#syfe-start")) return;
            const html = el.innerHTML || "";
            if (!html.trim()) return;
            const rect = el.getBoundingClientRect();
            const score = html.length + (rect.width > 0 && rect.height > 0 ? 100000 : 0);
            if (score > bestScore) { bestScore = score; best = el; }
        });
    } catch { /* ignore */ }
    return best;
}

function loadPluginView(): void {
    const hosts = allById("syfe-extra-pluginview");
    if (!hosts.length) return;
    const sel = document.querySelector("[data-extra-field='pluginViewType']") as HTMLSelectElement | null;
    const type = (sel?.value || readLS(LS.pluginViewType, "") || "").trim();
    const hide = readLS(LS.pluginViewHideHeader) === "1";
    const host = hosts[0];
    // 卸载上一次挂载的嵌入式插件视图实例。
    try {
        const prev = (host as any).__syfePvInst;
        if (prev?.cfg?.destroy) prev.cfg.destroy.call(prev.inst);
    } catch { /* ignore */ }
    (host as any).__syfePvInst = null;
    if (!type) { host.innerHTML = `<div class="syfe-start__dash-empty">没有可嵌入的插件视图（侧栏 Dock 尚未注册）</div>`; return; }
    const configs = ((window as any)?.syfePlugin?.__syfeDockConfigs || {}) as Record<string, any>;
    const cfg = configs[type];
    if (cfg && typeof cfg.init === "function") {
        const mount = document.createElement("div");
        mount.className = "syfe-pview-embed fn__flex-column fn__flex-1";
        mount.dataset.pluginviewType = type;
        host.innerHTML = "";
        host.appendChild(mount);
        const inst: any = {
            element: mount,
            data: cfg.data && typeof cfg.data === "object" ? {...cfg.data} : {},
            config: cfg.config || {},
            type,
            plugin: (window as any).syfePlugin,
        };
        try {
            cfg.init.call(inst);
            (host as any).__syfePvInst = {cfg, inst};
            if (hide) {
                const head = mount.querySelector(".block__icons, .syfe-leaf-head");
                if (head && mount.children.length > 1) head.remove();
            }
        } catch (e) {
            host.innerHTML = `<div class="syfe-dc-error">挂载插件视图失败：${esc((e as Error)?.message || e)}</div>`;
            return;
        }
        hosts.forEach(h => { if (h.isConnected && h !== host) h.innerHTML = host.innerHTML; });
        return;
    }
    const panel = findDockPanelElement(type);
    if (panel) {
        let html = panel.innerHTML || "";
        if (hide) {
            try {
                const tmp = document.createElement("div");
                tmp.innerHTML = html;
                const head = tmp.querySelector(".block__icons, .syfe-leaf-head, .syfe-recent__toolbar");
                if (head && tmp.children.length > 1) head.remove();
                html = tmp.innerHTML;
            } catch { /* 保留原样 */ }
        }
        hosts.forEach(h => { if (h.isConnected) h.innerHTML = `<div class="syfe-pview-embed" data-pluginview-type="${escAttr(type)}">${html}</div>`; });
        return;
    }
    hosts.forEach(h => {
        if (!h.isConnected) return;
        h.innerHTML = `<div class="syfe-start__dash-empty">该视图由外部插件/思源内置提供，无法直接挂载；点击「在侧栏打开」切到该面板，或选择本插件提供的视图（可实时嵌入）。</div>`;
    });
}

// —— Datacore 卡片 ——

function datacoreHTML(): string {
    const lang = readLS(LS.datacoreLang, "query");
    const query = readLS(LS.datacoreQuery, "@page");
    const pageSize = readLS(LS.datacorePageSize, "0");
    const langs: Array<[string, string]> = [["query", "查询"], ["js", "JS 脚本"], ["jsx", "JSX 脚本"], ["ts", "TS 脚本"], ["tsx", "TSX 脚本"]];
    return `<div class="syfe-dc-card">
        <div class="syfe-extra-inline syfe-dc-bar">
            <select class="b3-select" data-extra-field="datacoreLang">${langs.map(([v, label]) => `<option value="${v}"${v === lang ? " selected" : ""}>${label}</option>`).join("")}</select>
            <label class="syfe-extra-slide-interval">分页 <input type="number" class="b3-text-field" min="0" max="500" data-extra-field="datacorePageSize" value="${escAttr(pageSize)}"></label>
            <button class="b3-button b3-button--outline" data-extra-action="datacore-run">运行</button>
        </div>
        <textarea class="b3-text-field syfe-dc-input" data-extra-field="datacoreQuery" rows="3" spellcheck="false" placeholder="@page and #project / @task and !$completed；脚本可用 dc.useQuery、dc.useFullQuery、dc.List、dc.Table、dc.Link 与 JSX/TSX（如 const rows = dc.useQuery(&quot;@page&quot;); return &lt;dc.Table rows={rows} /&gt;）">${esc(query)}</textarea>
        <div id="syfe-extra-datacore" class="syfe-dc-result"><div class="syfe-start__dash-empty">输入 Datacore 查询或脚本后点击运行</div></div>
    </div>`;
}

async function runDatacoreCard(plugin: any, auto = false): Promise<void> {
    const langEl = document.querySelector("[data-extra-field='datacoreLang']") as HTMLSelectElement | null;
    const inputEl = document.querySelector("[data-extra-field='datacoreQuery']") as HTMLTextAreaElement | null;
    const pageEl = document.querySelector("[data-extra-field='datacorePageSize']") as HTMLInputElement | null;
    const lang = (langEl?.value || readLS(LS.datacoreLang, "query")) as DatacoreLanguage;
    const source = (inputEl?.value ?? readLS(LS.datacoreQuery, "")).trim();
    const pageSize = Math.max(0, Math.min(500, Number(pageEl?.value ?? readLS(LS.datacorePageSize, "0")) || 0));
    if (inputEl) writeLS(LS.datacoreQuery, inputEl.value);
    writeLS(LS.datacoreLang, lang);
    writeLS(LS.datacorePageSize, String(pageSize));
    const hosts = allById("syfe-extra-datacore");
    if (!hosts.length) return;
    const paint = (html: string) => hosts.forEach(h => { if (h.isConnected) h.innerHTML = html; });
    if (!source) {
        paint(`<div class="syfe-start__dash-empty">请输入 Datacore 查询或脚本</div>`);
        return;
    }
    if (!plugin || typeof plugin.scanProperties !== "function") {
        paint(`<div class="syfe-start__dash-empty">属性索引服务不可用</div>`);
        return;
    }
    if (!auto) paint(`<div class="syfe-start__dash-empty">运行中…</div>`);
    try {
        const scanned = await plugin.scanProperties();
        const notes = Array.isArray(scanned?.notes) ? scanned.notes : [];
        if (lang === "query") {
            const res = runDatacoreQuery(source, notes);
            if (res.error) {
                paint(`<div class="syfe-dc-error">查询解析失败：${esc(res.error)}</div><pre class="syfe-extra-pre">${esc(source)}</pre>`);
                return;
            }
            paint(`<div class="syfe-dc-meta">命中 ${res.rows.length} 条 · 扫描 ${notes.length} 篇</div>${dcListHTML(res.rows, {paging: pageSize > 0 ? pageSize : false})}`);
            return;
        }
        const res = await runDatacoreScript(source, lang, notes);
        if (res.error) {
            paint(`<div class="syfe-dc-error">脚本运行失败：${esc(res.error)}</div>`);
            return;
        }
        paint(`<div class="syfe-dc-meta">${lang.toUpperCase()} 脚本 · 扫描 ${notes.length} 篇</div><div class="syfe-dc-out">${res.html}</div>`);
    } catch (e) {
        paint(`<div class="syfe-dc-error">运行失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

// —— Operon 工作台（任务 / 看板 / 日程 / 计时器） ——

function operonFmtClock(sec: number): string {
    const total = Math.max(0, Math.floor(sec));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function operonPriorityIcon(p: number): string {
    return p >= 3 ? "🔴" : p === 2 ? "🟠" : p === 1 ? "🟡" : "⚪";
}

const OPERON_TABS: Array<{id: string; label: string}> = [
    {id: "todo", label: "任务"}, {id: "board", label: "看板"}, {id: "schedule", label: "日程"}, {id: "timer", label: "计时器"},
];

function operonTabsHTML(active: string): string {
    return `<div class="syfe-operon-tabs">${OPERON_TABS.map(t => `<button class="b3-button b3-button--text${t.id === active ? " is-active" : ""}" data-extra-action="operon-tab" data-tab="${t.id}">${t.label}</button>`).join("")}<span class="fn__flex-1"></span><button class="b3-button b3-button--text" data-extra-action="operon-ask" title="基于任务/习惯/收支等规划器数据向 AI 提问">问 AI</button><button class="b3-button b3-button--text" data-extra-action="operon-planner">打开规划器</button></div>`;
}

function operonRecurLabel(rule: any): string {
    if (!rule) return "";
    const every = Math.max(1, Number(rule.every) || 1);
    const wdNames = ["日", "一", "二", "三", "四", "五", "六"];
    if (rule.unit === "day") return every === 1 ? "每天" : `每 ${every} 天`;
    if (rule.unit === "week") {
        const wds = Array.isArray(rule.weekdays) && rule.weekdays.length
            ? rule.weekdays.slice().sort((a: number, b: number) => a - b).map((n: number) => wdNames[n] || "?").join("")
            : "";
        if (wds) return every === 1 ? `每周${wds}` : `每 ${every} 周 ${wds}`;
        return every === 1 ? "每周" : `每 ${every} 周`;
    }
    if (rule.unit === "month") return every === 1 ? "每月" : `每 ${every} 个月`;
    if (rule.unit === "year") return every === 1 ? "每年" : `每 ${every} 年`;
    return "";
}

function operonTaskRowHTML(t: any, opts: {checkbox?: boolean; move?: boolean; all?: any[]} = {}): string {
    const tasks = opts.all || getTasks();
    const subs = Array.isArray(t.subtasks) ? t.subtasks : [];
    const subDone = subs.filter((s: any) => s.done).length;
    const blocked = t.status !== "done" && isTaskBlockedOf(t, tasks);
    const recurLabel = operonRecurLabel(t.recur);
    const spent = Number(t.spentSec) || 0;
    const tags = Array.isArray(t.tags) ? t.tags : [];
    const meta = [
        t.due ? `📅 ${t.due}${t.dueTime ? " " + t.dueTime : ""}` : "",
        Number(t.priority) > 0 ? operonPriorityIcon(Number(t.priority)) : "",
        recurLabel ? `🔁 ${recurLabel}` : "",
        subs.length ? `☑ ${subDone}/${subs.length}` : "",
        spent > 0 ? `⏱ ${formatHumanDuration(spent)}` : "",
        Number(t.remindBefore) > 0 ? `⏰ 提前${t.remindBefore}分` : "",
        blocked ? `<span class="syfe-operon-blocked" title="依赖的任务尚未完成">⛔ 阻塞</span>` : "",
        tags.map((x: string) => `<span class="syfe-operon-tag">#${esc(x)}</span>`).join(" "),
    ].filter(Boolean).join(" ");
    const check = opts.checkbox ? `<button class="syfe-operon-check" data-extra-action="operon-toggle" data-task-id="${escAttr(t.id)}" title="${t.status === "done" ? "标记未完成" : blocked ? "依赖未完成（仍可强制完成）" : "标记完成"}">${t.status === "done" ? "☑" : "☐"}</button>` : "";
    let move = "";
    if (opts.move) {
        const idx = ["todo", "doing", "done"].indexOf(t.status);
        move = `<span class="syfe-operon-move">
            ${idx > 0 ? `<button class="syfe-operon-mini" data-extra-action="operon-move" data-task-id="${escAttr(t.id)}" data-status="${["todo", "doing", "done"][idx - 1]}" title="移到上一列">←</button>` : ""}
            ${idx < 2 ? `<button class="syfe-operon-mini" data-extra-action="operon-move" data-task-id="${escAttr(t.id)}" data-status="${["todo", "doing", "done"][idx + 1]}" title="移到下一列">→</button>` : ""}
        </span>`;
    }
    return `<div class="syfe-operon-task${t.status === "done" ? " is-done" : ""}${blocked ? " is-blocked" : ""}">${check}<button class="syfe-operon-task__open" data-extra-action="operon-open" data-task-id="${escAttr(t.id)}" title="点击快速编辑任务">${esc(t.title)}</button>${meta ? `<span class="syfe-operon-task__meta">${meta}</span>` : ""}${move}</div>`;
}

function operonInnerHTML(tab: string): string {
    const tasks = getTasks();
    const today = todayKey();
    if (tab === "board") {
        const cols: Array<{id: string; label: string}> = [{id: "todo", label: "待办"}, {id: "doing", label: "进行中"}, {id: "done", label: "已完成"}];
        const add = `<div class="syfe-extra-inline syfe-operon-add"><input class="b3-text-field fn__flex-1" data-operon-input placeholder="添加任务，如「明天下午3点 写报告 !high」「每天 跑步 #健康」「每周一三五 复盘」"><button class="b3-button b3-button--outline" data-extra-action="operon-add">＋ 新建</button></div>`;
        return `${add}<div class="syfe-operon-board">${cols.map(c => {
            const list = tasks.filter(t => t.status === c.id).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
            const shown = c.id === "done" ? list.slice(0, 8) : list.slice(0, 20);
            return `<div class="syfe-operon-col" data-status="${c.id}"><div class="syfe-operon-col__head"><b>${c.label}</b><span>${list.length}</span></div>
                ${shown.map(t => operonTaskRowHTML(t, {move: true})).join("") || `<div class="syfe-start__dash-empty">空</div>`}</div>`;
        }).join("")}</div>`;
    }
    if (tab === "schedule") {
        const overdue = tasks.filter(t => t.status !== "done" && t.due && t.due < today).slice(0, 6);
        const days = [0, 1, 2, 3].map(offset => {
            const key = addDays(today, offset);
            const dayTasks = tasks.filter(t => t.status !== "done" && t.due === key);
            const specials = getCountdowns().filter(c => (c.repeatYearly ? c.date.slice(5) === key.slice(5) : c.date === key));
            return `<div class="syfe-operon-day"><div class="syfe-operon-day__head"><b>${offset === 0 ? "今天" : offset === 1 ? "明天" : key.slice(5)}</b><span>${key}</span></div>
                ${dayTasks.map(t => operonTaskRowHTML(t, {checkbox: true})).join("")}
                ${specials.map(c => `<div class="syfe-operon-task"><span class="syfe-operon-task__title">${esc(c.icon || "📅")} ${esc(c.title)}</span></div>`).join("")}
                ${!dayTasks.length && !specials.length ? `<div class="syfe-start__dash-empty">无安排</div>` : ""}</div>`;
        }).join("");
        return `${overdue.length ? `<div class="syfe-operon-overdue"><b>已逾期</b>${overdue.map(t => operonTaskRowHTML(t, {checkbox: true})).join("")}</div>` : ""}<div class="syfe-operon-schedule">${days}</div>`;
    }
    if (tab === "timer") {
        const snap = timerSnapshot();
        const clock = operonFmtClock(snap.mode === "stopwatch" ? snap.elapsed : snap.remaining);
        const task = snap.taskId ? tasks.find(t => t.id === snap.taskId) : null;
        const modeLabel = snap.mode === "pomodoro" ? (snap.phase === "focus" ? "番茄专注" : "番茄休息") : snap.mode === "countdown" ? "倒计时" : "正计时";
        const data = getData();
        const today = todayKey();
        const todaySec = (Array.isArray(data.sessions) ? data.sessions : []).filter(s => s.dateKey === today).reduce((n, s) => n + (s.seconds || 0), 0);
        return `<div class="syfe-operon-timer">
            <div class="syfe-operon-timer__label">${esc(modeLabel)}${snap.running ? " · 运行中" : " · 已暂停"}</div>
            <div class="syfe-operon-timer__clock" id="syfe-extra-operon-clock">${clock}</div>
            <div class="syfe-start__dash-time">${task ? `绑定任务：${esc(task.title)}` : "未绑定任务"} · 今日专注 ${esc(formatHumanDuration(todaySec))}</div>
            <div class="syfe-extra-inline">
                <button class="b3-button b3-button--outline" data-extra-action="operon-timer-toggle">${snap.running ? "暂停" : "开始"}</button>
                <button class="b3-button b3-button--outline" data-extra-action="operon-timer-reset">重置</button>
                <button class="b3-button b3-button--text" data-extra-action="operon-timer-stop">结束并记录</button>
            </div>
            <div class="syfe-extra-inline">
                <select class="b3-select fn__flex-1" id="syfe-operon-task-select">
                    <option value="">选择要绑定的任务…</option>
                    ${tasks.filter(t => t.status !== "done").map(t => `<option value="${escAttr(t.id)}"${snap.taskId === t.id ? " selected" : ""}>${esc(t.title)}</option>`).join("")}
                </select>
                <button class="b3-button b3-button--outline" data-extra-action="operon-bind">绑定</button>
            </div>
        </div>
        <div class="syfe-operon-logs">
            <div class="syfe-operon-logs__head"><b>时间会话记录</b><span>${esc(formatHumanDuration((getTimeLogs() || []).reduce((n, l) => n + (Number(l.duration) || 0), 0)))} · ${(getTimeLogs() || []).length} 条</span></div>
            ${(getTimeLogs() || []).slice().sort((a, b) => b.startTime - a.startTime).slice(0, 12).map(l => {
                const st = new Date(l.startTime);
                const hhmm = `${String(st.getHours()).padStart(2, "0")}:${String(st.getMinutes()).padStart(2, "0")}`;
                return `<div class="syfe-operon-log"><span class="syfe-operon-log__date">${esc(l.date)} ${hhmm}</span><span class="syfe-operon-log__title">${esc(l.taskTitle || "未命名任务")}</span><span class="syfe-operon-log__dur">${esc(formatHumanDuration(l.duration || 0))}</span><button class="syfe-operon-mini" data-extra-action="operon-log-del" data-log-id="${escAttr(l.id)}" title="删除这条时间记录">✕</button></div>`;
            }).join("") || `<div class="syfe-start__dash-empty">还没有时间会话记录：绑定任务后点「结束并记录」</div>`}
        </div>`;
    }
    const open = tasks.filter(t => t.status !== "done");
    const sorted = open.slice().sort((a, b) => {
        const ad = a.due || "9999-99-99";
        const bd = b.due || "9999-99-99";
        if (ad !== bd) return ad < bd ? -1 : 1;
        return (Number(b.priority) || 0) - (Number(a.priority) || 0);
    }).slice(0, 18);
    return `<div class="syfe-extra-inline syfe-operon-add"><input class="b3-text-field fn__flex-1" data-operon-input placeholder="添加任务，如「明天下午3点 写报告 !high」「每天 跑步 #健康」「每周一三五 复盘」"><button class="b3-button b3-button--outline" data-extra-action="operon-add">＋ 新建</button></div>
        <div class="syfe-operon-list">${sorted.map(t => operonTaskRowHTML(t, {checkbox: true})).join("") || `<div class="syfe-start__dash-empty">没有未完成任务，写一条开始吧</div>`}</div>
        ${open.length > sorted.length ? `<div class="syfe-start__dash-empty">还有 ${open.length - sorted.length} 条，打开规划器查看全部</div>` : ""}`;
}

function operonCardHTML(): string {
    const tab = readLS(LS.operonTab, "todo");
    const active = OPERON_TABS.some(t => t.id === tab) ? tab : "todo";
    return `<div id="syfe-extra-operon" class="syfe-operon" data-tab="${active}">${operonTabsHTML(active)}<div data-operon-body>${operonInnerHTML(active)}</div></div>`;
}

function rerenderOperon(): void {
    const root = document.getElementById("syfe-extra-operon");
    if (!root) return;
    const tab = OPERON_TABS.some(t => t.id === root.dataset.tab) ? root.dataset.tab || "todo" : "todo";
    root.dataset.tab = tab;
    root.innerHTML = `${operonTabsHTML(tab)}<div data-operon-body>${operonInnerHTML(tab)}</div>`;
}

let operonTicker: number | null = null;
function ensureOperonTicker(): void {
    if (operonTicker != null) return;
    operonTicker = window.setInterval(() => {
        const clockEl = document.getElementById("syfe-extra-operon-clock");
        if (!clockEl) {
            if (operonTicker != null) { window.clearInterval(operonTicker); operonTicker = null; }
            return;
        }
        const snap = timerSnapshot();
        clockEl.textContent = operonFmtClock(snap.mode === "stopwatch" ? snap.elapsed : snap.remaining);
        const label = clockEl.previousElementSibling as HTMLElement | null;
        if (label && label.classList.contains("syfe-operon-timer__label")) {
            const modeLabel = snap.mode === "pomodoro" ? (snap.phase === "focus" ? "番茄专注" : "番茄休息") : snap.mode === "countdown" ? "倒计时" : "正计时";
            label.textContent = `${modeLabel}${snap.running ? " · 运行中" : " · 已暂停"}`;
        }
    }, 1000);
}

// —— 视图嵌入（Leaf） ——

const LEAF_VIEWS: Array<[string, string]> = [
    ["folders", "文件夹"], ["document", "文档预览"], ["outline", "文档大纲"], ["links", "双链统计"], ["tasks", "未完成任务"], ["graph", "关系图谱"],
];

function leafHTML(): string {
    const view = readLS(LS.leafView, "folders");
    const file = readLS(LS.leafFile);
    const hide = readLS(LS.leafHideHeader) === "1";
    return `<div class="syfe-extra-leaf">
        <div class="syfe-extra-inline syfe-leaf-cfg">
            <select class="b3-select" data-extra-field="leafView">${LEAF_VIEWS.map(([v, label]) => `<option value="${v}"${v === view ? " selected" : ""}>${label}</option>`).join("")}</select>
            <input class="b3-text-field fn__flex-1" data-extra-field="leafFile" placeholder="文档路径（如 /data/notes/demo.md）" value="${escAttr(file)}">
            <label class="syfe-extra-slide-interval"><input type="checkbox" data-extra-field="leafHideHeader"${hide ? " checked" : ""}> 隐藏标题栏</label>
            <button class="b3-button b3-button--outline" data-extra-action="leaf-refresh">刷新</button>
        </div>
        <div id="syfe-extra-leaf" class="syfe-leaf-host"><div class="syfe-start__dash-empty">正在加载视图…</div></div>
    </div>`;
}

async function loadLeafView(): Promise<void> {
    const hosts = allById("syfe-extra-leaf");
    if (!hosts.length) return;
    const paint = (html: string) => hosts.forEach(h => { if (h.isConnected) h.innerHTML = html; });
    const view = readLS(LS.leafView, "folders");
    const path = readLS(LS.leafFile).trim();
    const hide = readLS(LS.leafHideHeader) === "1";
    const head = (title: string) => hide ? "" : `<div class="syfe-leaf-head"><b>${esc(title)}</b></div>`;
    paint(`<div class="syfe-start__dash-empty">加载中…</div>`);
    try {
        if (view === "document") {
            if (!path) { paint(`<div class="syfe-start__dash-empty">填写文档路径后点击刷新，例如 notes/demo.md</div>`); return; }
            const text = await readTextFile(path);
            let html = `<pre class="syfe-extra-pre">${esc(text.slice(0, 4000))}</pre>`;
            try {
                await ensureSiyuanLute();
                const next = luteMarkdownToHTML(text);
                if (next) html = next;
            } catch { /* fallback pre */ }
            paint(`${head(basename(path))}<div class="syfe-leaf-doc" data-extra-action="leaf-open" data-path="${escAttr(path)}">${html}</div>
                <div class="syfe-start__dash-empty">点击文档内容在标签页打开：${esc(path)}</div>`);
            return;
        }
        if (view === "outline") {
            if (!path) { paint(`<div class="syfe-start__dash-empty">填写文档路径后点击刷新以提取大纲</div>`); return; }
            const text = await readTextFile(path);
            const rows: string[] = [];
            text.split(/\r?\n/).forEach((line, i) => {
                const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
                if (m) rows.push(`<div class="syfe-start__dash-row" data-extra-action="leaf-open" data-path="${escAttr(path)}" data-line="${i + 1}" style="padding-left:${(m[1].length - 1) * 14}px"><span class="syfe-start__dash-doc">${esc(m[2])}</span><span class="syfe-start__dash-time">H${m[1].length}</span></div>`);
            });
            paint(`${head(`大纲 · ${basename(path)}`)}${rows.join("") || `<div class="syfe-start__dash-empty">没有 Markdown 标题</div>`}`);
            return;
        }
        if (view === "links") {
            const [counts, tops] = await Promise.all([
                querySQL("SELECT COUNT(*) AS n FROM refs"),
                querySQL("SELECT b.id AS id, b.content AS content, b.hpath AS hpath, COUNT(*) AS n FROM refs r JOIN blocks b ON b.id = r.root_id GROUP BY r.root_id ORDER BY n DESC LIMIT 10"),
            ]);
            const total = Number(counts?.[0]?.n) || 0;
            const rows = (tops || []).map((r: any) => `<div class="syfe-start__dash-row" data-extra-action="folder-open" data-doc-id="${escAttr(String(r.id || ""))}"><span class="syfe-start__dash-doc">${esc(String(r.content || r.hpath || r.id || "").slice(0, 60))}</span><span class="syfe-start__dash-time">${Number(r.n) || 0} 次</span></div>`).join("");
            paint(`${head("双链统计")}<div class="syfe-extra-kvgrid"><div><b>${total}</b><span>引用总数</span></div><div><b>${(tops || []).length}</b><span>热门文档</span></div></div>${rows || `<div class="syfe-start__dash-empty">暂无引用</div>`}`);
            return;
        }
        if (view === "graph") {
            const html = await buildGraphHTML();
            paint(`${head("关系图谱")}<div class="syfe-extra-graph__canvas">${html}</div>`);
            return;
        }
        if (view === "tasks") {
            const tasks = getTasks().filter(t => t.status !== "done").slice(0, 20);
            paint(`${head("未完成任务")}${tasks.map(t => operonTaskRowHTML(t, {checkbox: true})).join("") || `<div class="syfe-start__dash-empty">没有未完成任务</div>`}`);
            return;
        }
        const rows = await querySQL("SELECT id, content, hpath FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 600");
        const map = new Map<string, {count: number; docId: string; title: string}>();
        for (const r of rows || []) {
            const hpath = String(r?.hpath || "");
            const segs = hpath.split("/").filter(Boolean);
            const folder = segs.length > 1 ? segs[0] : "根目录";
            if (!map.has(folder)) map.set(folder, {count: 0, docId: String(r?.id || ""), title: String(r?.content || "")});
            map.get(folder)!.count++;
        }
        const list = Array.from(map.entries()).sort((a, b) => b[1].count - a[1].count).slice(0, 12);
        paint(`${head("文件夹")}${list.map(([name, info]) => `<div class="syfe-start__dash-row" data-extra-action="folder-open" data-doc-id="${escAttr(info.docId)}" title="${escAttr(info.title)}"><span class="syfe-start__dash-doc">📁 ${esc(name)}</span><span class="syfe-start__dash-time">${info.count} 篇</span></div>`).join("") || `<div class="syfe-start__dash-empty">还没有文档</div>`}`);
    } catch (e) {
        paint(`<div class="syfe-start__dash-empty">视图加载失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

export function extraCardHTML(key: string, plugin: any): string {
    switch (key) {
        case "folders": return foldersHTML();
        case "bookmarks": return bookmarksHTML(plugin);
        case "search": return searchHTML();
        case "searchbar": return searchbarHTML();
        case "daily": return dailyHTML();
        case "periodic": return periodicHTML();
        case "links": return `<div id="syfe-extra-links" class="syfe-extra-kvgrid"><div><b>…</b><span>统计中</span></div></div>`;
        case "goals": return goalsHTML();
        case "focus": return focusHTML();
        case "schedule": return scheduleHTML();
        case "srs": return `<div id="syfe-extra-srs" class="syfe-extra-srs"><div class="syfe-start__dash-empty">正在统计 #flashcard…</div></div>
            <div class="syfe-start__dash-empty" data-extra-action="open-srs">点击打开间隔重复复习</div>`;
        case "git": return gitHTML();
        case "dictionary": return dictionaryHTML();
        case "weather": return weatherCardInnerHTML();
        case "weatherastro": return weatherAstroCardInnerHTML();
        case "rss": return rssCardInnerHTML();
        case "market": return marketCardInnerHTML();
        case "ics": return icsCardInnerHTML();
        case "tension": return tensionCardInnerHTML();
        case "jira": return jiraCardInnerHTML();
        case "web": return webHTML();
        case "fileview": return fileviewHTML();
        case "launchpad": return launchpadHTML();
        case "vaultstats": return `<div id="syfe-extra-vaultstats" class="syfe-extra-vaultstats"><div class="syfe-start__dash-empty">统计中…</div></div>`;
        case "heatadv": return heatAdvHTML();
        case "embed": return embedHTML();
        case "slideshow": return slideshowHTML();
        case "recent": return recentHTML();
        case "bigcountdown": return bigcountdownHTML();
        case "music": return musicCardHTML();
        case "templates": return templatesHTML();
        case "pet": return petHTML();
        case "dataview": return dataviewCardHTML();
        case "datacore": return datacoreHTML();
        case "pluginview": return pluginViewHTML();
        case "operon": return operonCardHTML();
        case "leafview": return leafHTML();
        case "graph": return graphCardHTML();
        case "taskchuteToday": return taskchuteTodayHTML();
        case "taskchuteFuture": return taskchuteFutureHTML();
        case "taskchuteHeat": return taskchuteHeatHTML();
        case "bases": return basesHTML();
        case "tasknotes": return taskNotesHTML();
        case "recorder": return recorderHTML();
        default: return "";
    }
}

// —— 异步加载 ——

function renderFolders(rows: any[]): void {
    const all = (rows || []).map(r => ({
        id: String(r?.id || ""),
        title: String(r?.content || ""),
        box: String(r?.box || ""),
        segs: String(r?.hpath || "").split("/").filter(Boolean),
        icon: iconFromIAL(r?.ial),
    }));
    for (const d of all) {
        if (d.id && d.icon) rememberNoteIcon("doc", d.id, d.icon);
    }
    const pathToDoc = new Map<string, {id: string; box: string; title: string}>();
    for (const d of all) {
        if (d.id) pathToDoc.set(d.segs.join("/"), {id: d.id, box: d.box, title: d.title});
    }
    const rawCurrent = String(readLS(LS.folderPath) || "").replace(/^\/+|\/+$/g, "");
    const curSegs = rawCurrent ? rawCurrent.split("/").filter(Boolean) : [];
    const prefixOk = (segs: string[]) => curSegs.every((s, i) => segs[i] === s);
    const folderPaths = new Set<string>();
    for (const d of all) {
        for (let i = 1; i < d.segs.length; i++) folderPaths.add(d.segs.slice(0, i).join("/"));
    }
    const subMap = new Map<string, {count: number}>();
    const files: Array<{id: string; title: string; icon: string}> = [];
    for (const d of all) {
        if (!prefixOk(d.segs)) continue;
        const rem = d.segs.slice(curSegs.length);
        if (!rem.length) {
            // 当前路径本身也是一篇文档（SiYuan 父文档）：作为可打开文档列出
            files.push({id: d.id, title: d.title, icon: d.icon});
            continue;
        }
        if (rem.length === 1) {
            const fullPath = curSegs.concat(rem[0]).join("/");
            if (folderPaths.has(fullPath)) {
                if (!subMap.has(rem[0])) subMap.set(rem[0], {count: 0});
                subMap.get(rem[0])!.count++;
            } else {
                files.push({id: d.id, title: d.title, icon: d.icon});
            }
        } else {
            const name = rem[0];
            if (!subMap.has(name)) subMap.set(name, {count: 0});
            subMap.get(name)!.count++;
        }
    }
    const crumbs = [`<button class="syfe-folder-crumb${curSegs.length === 0 ? " is-current" : ""}" data-extra-action="folder-enter" data-folder="">🏠 全部</button>`];
    curSegs.forEach((seg, i) => {
        const path = curSegs.slice(0, i + 1).join("/");
        const folderDoc = pathToDoc.get(path);
        crumbs.push(`<span class="syfe-folder-sep">/</span><button class="syfe-folder-crumb${i === curSegs.length - 1 ? " is-current" : ""}" data-extra-action="folder-enter" data-folder="${escAttr(path)}" data-folder-doc-id="${escAttr(folderDoc?.id || "")}" data-folder-name="${escAttr(seg)}">${esc(seg)}</button>`);
    });
    const up = curSegs.length
        ? `<button class="syfe-folder-up" data-extra-action="folder-enter" data-folder="${escAttr(curSegs.slice(0, -1).join("/"))}" title="返回上一级">↑ 上一级</button>`
        : "";
    const nav = `<div class="syfe-folder-nav">${crumbs.join("")}<span class="fn__flex-1"></span>${up}</div>`;
    const subs = Array.from(subMap.entries()).sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0], "zh-CN"));
    const subRows = subs.slice(0, 12).map(([name, info]) => {
        const path = curSegs.concat(name).join("/");
        const folderDoc = pathToDoc.get(path);
        return `<div class="syfe-start__dash-row syfe-folder-row" data-extra-action="folder-enter" data-folder="${escAttr(path)}" data-folder-doc-id="${escAttr(folderDoc?.id || "")}" data-folder-name="${escAttr(name)}" title="进入 ${escAttr(name)}">
            <span class="syfe-start__dash-doc">📁 ${esc(name)}</span>
            <span class="syfe-start__dash-time">${info.count} 篇</span>
        </div>`;
    }).join("");
    const fileRows = files.slice(0, 30).map(d => `<div class="syfe-start__dash-row syfe-folder-file" data-extra-action="folder-open" data-doc-id="${escAttr(d.id)}" title="${escAttr(d.title)}">
        <span class="syfe-start__dash-doc">${noteIconHTML(d.icon || "", "📄")} ${esc(d.title || "未命名")}</span>
    </div>`).join("");
    const moreSubs = subs.length > 12 ? `<div class="syfe-start__dash-empty">还有 ${subs.length - 12} 个子文件夹</div>` : "";
    const moreFiles = files.length > 30 ? `<div class="syfe-start__dash-empty">还有 ${files.length - 30} 篇文档，可在文件树或搜索中查看</div>` : "";
    const empty = !subRows && !fileRows
        ? `<div class="syfe-start__dash-empty">${curSegs.length ? "这个文件夹下没有文档" : "还没有文档"}</div>`
        : "";
    setHTML("syfe-extra-folders", `${nav}${subRows}${moreSubs}${fileRows}${moreFiles}${empty}`);
}

async function loadFolders(): Promise<void> {
    try {
        const rows = await querySQL("SELECT id, content, hpath, box, substr(ial, 1, 800) AS ial FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 800");
        renderFolders(rows || []);
    } catch (e) {
        setHTML("syfe-extra-folders", `<div class="syfe-start__dash-empty">文件夹读取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

async function loadSrs(plugin: any): Promise<void> {
    try {
        const info = await refreshSpacedRepetition(plugin);
        setHTML("syfe-extra-srs", `<div class="syfe-extra-kvgrid">
            <div><b>${info.due}</b><span>今日到期</span></div>
            <div><b>${info.total}</b><span>卡片总数</span></div>
        </div>`);
    } catch (e) {
        setHTML("syfe-extra-srs", `<div class="syfe-start__dash-empty">统计失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

async function resolveGitRoot(): Promise<string | null> {
    const input = document.querySelector("[data-extra-field='gitRepo']") as HTMLInputElement | null;
    const custom = (input?.value || readLS(LS.gitRepo, "") || "").trim();
    if (custom) {
        try {
            const root = await findRepoRoot(custom);
            if (root) return root;
        } catch {
            return null;
        }
        return null;
    }
    try {
        return await findRepoRoot(getWorkspacePath());
    } catch {
        return null;
    }
}

function gitEntryState(e: any): string {
    if (e.conflicted) return "冲突";
    if (e.untracked) return "未跟踪";
    if (e.staged && e.unstaged) return "已暂存+改动";
    if (e.staged) return "已暂存";
    return "已修改";
}

function renderGitStatus(st: GitStatus, root: string, log: any[], keepDiff: boolean): void {
    const entries = st.entries || [];
    const rows = entries.slice(0, 20).map((e: any) => {
        const code = `${e.index || " "}${e.worktree || " "}`;
        const path = String(e.path || "");
        const diffBtn = `<button type="button" class="syfe-extra-git-op" data-extra-action="git-diff" data-path="${escAttr(path)}" data-staged="${e.staged ? "1" : "0"}" data-untracked="${e.untracked ? "1" : "0"}">差异</button>`;
        const stageBtn = e.staged
            ? `<button type="button" class="syfe-extra-git-op" data-extra-action="git-unstage" data-path="${escAttr(path)}">取消暂存</button>`
            : `<button type="button" class="syfe-extra-git-op" data-extra-action="git-stage" data-path="${escAttr(path)}">暂存</button>`;
        const discardBtn = (!e.staged && (e.unstaged || e.untracked))
            ? `<button type="button" class="syfe-extra-git-op syfe-extra-git-op--danger" data-extra-action="git-discard" data-path="${escAttr(path)}" data-untracked="${e.untracked ? "1" : "0"}">丢弃</button>`
            : "";
        return `<div class="syfe-extra-git-row" data-git-path="${escAttr(path)}">
            <span class="syfe-extra-git-code">${esc(code)}</span>
            <span class="syfe-extra-git-path" title="${escAttr(path)}">${esc(path)}</span>
            <span class="syfe-extra-git-state">${esc(gitEntryState(e))}</span>
            <span class="syfe-extra-git-ops">${diffBtn}${stageBtn}${discardBtn}</span>
        </div>`;
    }).join("");
    const logHTML = (log || []).slice(0, 5).map((l: any) => `<div class="syfe-start__dash-row syfe-extra-git-logrow">
        <span class="syfe-start__dash-doc"><code>${esc(l.short || "")}</code> ${esc(l.subject || "")}</span>
        <span class="syfe-start__dash-time">${esc(String(l.date || "").slice(0, 10))}</span>
    </div>`).join("");
    setHTML("syfe-extra-git", `<div class="syfe-extra-kvgrid">
            <div><b id="syfe-git-branch">${esc(st.branch || (st.detached ? "detached" : "HEAD"))}</b><span>当前分支</span></div>
            <div><b id="syfe-git-entries">${entries.length}</b><span>待提交改动</span></div>
            <div><b id="syfe-git-ahead">${st.ahead || 0}</b><span>领先</span></div>
            <div><b id="syfe-git-behind">${st.behind || 0}</b><span>落后</span></div>
        </div>
        <div class="syfe-start__dash-time">仓库：${esc(basename(root))}${st.upstream ? ` · 上游 ${esc(st.upstream)}` : ""}</div>
        ${entries.length ? `<div class="syfe-extra-git-list">${rows}${entries.length > 20 ? `<div class="syfe-start__dash-empty">还有 ${entries.length - 20} 个改动</div>` : ""}</div>` : `<div class="syfe-start__dash-empty">工作区干净</div>`}
        ${logHTML ? `<div class="syfe-start__dash-time syfe-extra-git-logtitle">最近提交</div>${logHTML}` : ""}`);
    if (!keepDiff) setHTML("syfe-extra-git-diff", "");
}

async function loadGit(keepDiff = false): Promise<void> {
    const host = document.getElementById("syfe-extra-git");
    if (!host) return;
    try {
        const root = await resolveGitRoot();
        if (!root) {
            gitRootCache = "";
            setHTML("syfe-extra-git", `<div class="syfe-start__dash-empty">当前工作空间不在 Git 仓库中（可在上方填写仓库路径）</div>`);
            if (!keepDiff) setHTML("syfe-extra-git-diff", "");
            return;
        }
        gitRootCache = root;
        const st = await gitLocalStatus(root);
        const log = await gitLocalLog(root, {limit: 5}).catch(() => []);
        renderGitStatus(st, root, log, keepDiff);
    } catch (e) {
        setHTML("syfe-extra-git", `<div class="syfe-start__dash-empty">Git 状态读取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

async function runGitAction(action: string, el: HTMLElement): Promise<boolean> {
    const root = gitRootCache || await resolveGitRoot();
    if (!root) {
        showMessage("请先填写有效的 Git 仓库路径", 2500, "info");
        return true;
    }
    try {
        if (action === "git-stage") {
            const path = el.dataset.path || "";
            if (path) await gitLocalStage(root, [path]);
            await loadGit();
        } else if (action === "git-unstage") {
            const path = el.dataset.path || "";
            if (path) await gitLocalUnstage(root, [path]);
            await loadGit();
        } else if (action === "git-stage-all") {
            const st = await gitLocalStatus(root);
            const paths = st.entries.filter((e: any) => !e.staged).map((e: any) => e.path).filter(Boolean);
            if (!paths.length) {
                showMessage("没有可暂存的改动", 1800, "info");
            } else {
                await gitLocalStage(root, paths);
                await loadGit();
            }
        } else if (action === "git-discard") {
            const path = el.dataset.path || "";
            const untracked = el.dataset.untracked === "1";
            if (path && window.confirm(`确定丢弃「${path}」的${untracked ? "未跟踪文件" : "工作区改动"}？此操作不可撤销。`)) {
                await gitLocalDiscard(root, [path], untracked);
                await loadGit();
            }
        } else if (action === "git-diff") {
            const path = el.dataset.path || "";
            const staged = el.dataset.staged === "1";
            const untracked = el.dataset.untracked === "1";
            setHTML("syfe-extra-git-diff", `<div class="syfe-start__dash-empty">读取差异…</div>`);
            const diff = await gitLocalDiff(root, {path, staged, untracked});
            setHTML("syfe-extra-git-diff", `<div class="syfe-extra-git-diff-head"><b>${esc(path)}</b><span>${staged ? "暂存区" : "工作区"}</span><span class="fn__flex-1"></span><button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="git-diff-close">关闭</button></div>
                <pre class="syfe-extra-git-diff-pre">${esc(diff || "（无差异）")}</pre>`);
        } else if (action === "git-diff-close") {
            setHTML("syfe-extra-git-diff", "");
        } else if (action === "git-commit") {
            const input = document.querySelector("[data-extra-field='gitMsg']") as HTMLInputElement | null;
            const msg = (input?.value || readLS(LS.gitMsg, "") || "").trim();
            if (!msg) {
                showMessage("请填写提交信息", 2200, "info");
                return true;
            }
            writeLS(LS.gitMsg, msg);
            await gitLocalCommit(root, msg);
            writeLS(LS.gitMsg, "");
            if (input) input.value = "";
            showMessage("已提交", 1800, "info");
            await loadGit();
        } else if (action === "git-push") {
            await gitLocalPushCurrent(root);
            showMessage("已推送", 1800, "info");
            await loadGit();
        } else if (action === "git-pull") {
            await gitLocalPull(root);
            showMessage("已拉取", 1800, "info");
            await loadGit();
        } else if (action === "git-sync") {
            await gitLocalSync(root);
            showMessage("同步完成", 1800, "info");
            await loadGit();
        }
    } catch (e) {
        showMessage(`Git 操作失败：${(e as Error)?.message || e}`, 4000, "error");
    }
    return true;
}

async function loadLinks(): Promise<void> {
    try {
        const [refs, roots] = await Promise.all([
            querySQL("SELECT COUNT(*) AS n FROM refs"),
            querySQL("SELECT COUNT(DISTINCT root_id) AS n FROM refs"),
        ]);
        const total = Number(refs?.[0]?.n) || 0;
        const docs = Number(roots?.[0]?.n) || 0;
        setHTML("syfe-extra-links", `<div><b>${total}</b><span>引用总数</span></div><div><b>${docs}</b><span>含引用文档</span></div>`);
    } catch {
        setHTML("syfe-extra-links", `<div class="syfe-start__dash-empty">双链统计失败</div>`);
    }
}

async function loadFileView(): Promise<void> {
    const path = readLS(LS.fileviewPath).trim();
    if (!path) {
        setHTML("syfe-extra-fileview", `<div class="syfe-start__dash-empty">输入路径后点击预览</div>`);
        return;
    }
    setHTML("syfe-extra-fileview", `<div class="syfe-start__dash-empty">读取 ${esc(path)}…</div>`);
    try {
        const text = await readTextFile(path);
        let html = "";
        try {
            await ensureSiyuanLute();
            html = luteMarkdownToHTML(text.slice(0, 4000));
        } catch {
            // fallback
        }
        if (!html) html = `<pre class="syfe-extra-pre">${esc(text.slice(0, 1200))}</pre>`;
        setHTML("syfe-extra-fileview", `<div class="syfe-extra-md">${html}</div><div class="syfe-start__dash-empty" data-extra-action="fileview-open">点击打开完整文件</div>`);
    } catch (e) {
        setHTML("syfe-extra-fileview", `<div class="syfe-start__dash-empty">读取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

function toKernelPath(raw: string): string {
    const p = String(raw || "").replace(/\\/g, "/").trim();
    if (!p) return "";
    if (p.startsWith("/") || /^[A-Za-z]:\//.test(p) || p.startsWith("//")) return p;
    return `/data/${p.replace(/^\.\/+/, "")}`;
}

/** SiYuan 的 Lute JS API：需要 Lute.New() 实例上的 Md2HTML（window.Lute.Md2HTML 并不存在）。 */
function luteMarkdownToHTML(md: string): string {
    try {
        const Lute = (window as any).Lute;
        if (!Lute) return "";
        const inst = typeof Lute.New === "function" ? Lute.New() : Lute;
        if (inst && typeof inst.Md2HTML === "function") return String(inst.Md2HTML(md) || "");
        if (typeof Lute.Md2HTML === "function") return String(Lute.Md2HTML(md) || "");
    } catch {
        // fallback
    }
    return "";
}

interface EmbedViewState {scale: number; x: number; y: number}
const embedViewStates = new Map<string, EmbedViewState>();

function embedState(key: string): EmbedViewState {
    return embedViewStates.get(key) || {scale: 1, x: 0, y: 0};
}

function embedApplyView(host: HTMLElement, key: string): void {
    const st = embedState(key);
    const pan = host.querySelector("[data-embed-pan]") as HTMLElement | null;
    if (pan) pan.style.transform = `translate(${st.x}px, ${st.y}px) scale(${st.scale})`;
    const label = host.querySelector("[data-embed-scale]");
    if (label) label.textContent = `${Math.round(st.scale * 100)}%`;
}

function embedPanZoomHTML(key: string, body: string, label: string): string {
    const st = embedState(key);
    return `<div class="syfe-extra-embed-tools">
        <span class="syfe-extra-embed-title">${esc(label)}</span>
        <span class="fn__flex-1"></span>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="embed-view-zoom-out" title="缩小">−</button>
        <span class="syfe-extra-embed-zoom" data-embed-scale>${Math.round(st.scale * 100)}%</span>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="embed-view-zoom-in" title="放大">+</button>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="embed-view-reset" title="重置缩放与平移">重置视图</button>
        <span class="syfe-extra-embed-hint">拖拽平移 · 滚轮缩放</span>
    </div>
    <div class="syfe-extra-embed-viewport" data-embed-viewport data-embed-path="${escAttr(key)}">
        <div class="syfe-extra-embed-pan" data-embed-pan style="transform:translate(${st.x}px,${st.y}px) scale(${st.scale})">${body}</div>
    </div>`;
}

function adjustEmbedView(host: HTMLElement, action: string): void {
    const vp = host.querySelector("[data-embed-viewport]") as HTMLElement | null;
    if (!vp) return;
    const key = vp.dataset.embedPath || "";
    const st = embedState(key);
    if (action === "embed-view-reset") {
        embedViewStates.set(key, {scale: 1, x: 0, y: 0});
    } else {
        const factor = action === "embed-view-zoom-in" ? 1.15 : 1 / 1.15;
        embedViewStates.set(key, {...st, scale: Math.max(0.3, Math.min(3, st.scale * factor))});
    }
    embedApplyView(host, key);
}

function bindEmbedPanZoom(host: HTMLElement | null): void {
    if (!host) return;
    const vp = host.querySelector("[data-embed-viewport]") as HTMLElement | null;
    if (!vp) return;
    const key = vp.dataset.embedPath || "";
    let drag: {sx: number; sy: number; x: number; y: number} | null = null;
    vp.addEventListener("pointerdown", (ev) => {
        if ((ev.target as HTMLElement).closest("button")) return;
        const st = embedState(key);
        drag = {sx: ev.clientX, sy: ev.clientY, x: st.x, y: st.y};
        vp.classList.add("is-dragging");
        try { vp.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    });
    vp.addEventListener("pointermove", (ev) => {
        if (!drag) return;
        const st = embedState(key);
        embedViewStates.set(key, {...st, x: drag.x + (ev.clientX - drag.sx), y: drag.y + (ev.clientY - drag.sy)});
        embedApplyView(host, key);
    });
    const endDrag = (ev: PointerEvent) => {
        if (!drag) return;
        drag = null;
        vp.classList.remove("is-dragging");
        try { vp.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
    };
    vp.addEventListener("pointerup", endDrag);
    vp.addEventListener("pointercancel", endDrag);
    vp.addEventListener("wheel", (ev) => {
        ev.preventDefault();
        const st = embedState(key);
        const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
        embedViewStates.set(key, {...st, scale: Math.max(0.3, Math.min(3, st.scale * factor))});
        embedApplyView(host, key);
    }, {passive: false});
}

let embedEditingPath = "";

const EMBED_FITS: Array<[string, string]> = [
    ["contain", "适应（完整显示）"],
    ["cover", "裁剪填充"],
    ["fill", "拉伸铺满"],
    ["none", "原始大小（滚动）"],
];
const EMBED_ANCHORS: Array<[string, string]> = [
    ["center", "居中"],
    ["top left", "左上"],
    ["top center", "上中"],
    ["top right", "右上"],
    ["center left", "左中"],
    ["center right", "右中"],
    ["bottom left", "左下"],
    ["bottom center", "下中"],
    ["bottom right", "右下"],
];

function embedZoom(): number {
    const n = Number.parseInt(readLS(LS.embedZoom, "100"), 10);
    return Math.max(70, Math.min(160, Number.isFinite(n) ? n : 100));
}

function embedImageHTML(path: string, name: string): string {
    const fitRaw = readLS(LS.embedImgFit, "contain");
    const fit = EMBED_FITS.some(([v]) => v === fitRaw) ? fitRaw : "contain";
    const anchorRaw = readLS(LS.embedImgAnchor, "center");
    const anchor = EMBED_ANCHORS.some(([v]) => v === anchorRaw) ? anchorRaw : "center";
    const anchorAttr = anchor.replace(/\s+/g, "-");
    const url = encodeURI(path);
    return `<div class="syfe-extra-embed-tools">
        <label>图片适应
            <select class="b3-select" data-extra-field="embedImgFit">${EMBED_FITS.map(([v, label]) =>
                `<option value="${v}"${v === fit ? " selected" : ""}>${label}</option>`).join("")}</select>
        </label>
        <label>对齐锚点
            <select class="b3-select" data-extra-field="embedImgAnchor">${EMBED_ANCHORS.map(([v, label]) =>
                `<option value="${v}"${v === anchor ? " selected" : ""}>${label}</option>`).join("")}</select>
        </label>
    </div>
    <div class="syfe-extra-embed-media syfe-extra-embed-img" data-fit="${escAttr(fit)}" data-anchor="${escAttr(anchorAttr)}">
        <img src="${escAttr(url)}" alt="${escAttr(name)}" loading="lazy">
    </div>`;
}

function embedNoteToolsHTML(zoom: number, editing: boolean, sectionMode = false): string {
    return `<div class="syfe-extra-embed-tools">
        <button type="button" class="b3-button b3-button--text" data-extra-action="embed-zoom-out" title="缩小嵌入笔记字号">A−</button>
        <span class="syfe-extra-embed-zoom">${zoom}%</span>
        <button type="button" class="b3-button b3-button--text" data-extra-action="embed-zoom-in" title="放大嵌入笔记字号">A+</button>
        <button type="button" class="b3-button b3-button--text" data-extra-action="embed-zoom-reset" title="恢复 100%">重置</button>
        <span class="fn__flex-1"></span>
        ${sectionMode
            ? `<span class="syfe-start__dash-time">节模式（只读）· 点击下方可打开原文</span>`
            : `<button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="embed-edit-toggle">${editing ? "退出编辑" : "编辑源文"}</button>`}
    </div>`;
}

function normalizeEmbedSection(raw: string): string | null {
    let s = String(raw || "").trim();
    if (!s) return null;
    s = s.replace(/^!?\[\[/, "").replace(/\]\]$/, "");
    const pipe = s.indexOf("|");
    if (pipe >= 0) s = s.slice(0, pipe);
    if (!s.startsWith("#")) {
        const hash = s.indexOf("#");
        s = hash >= 0 ? s.slice(hash) : `#${s}`;
    }
    const body = s.replace(/^#+/, "").trim();
    return body ? `#${body}` : null;
}

function resolveEmbedSection(text: string, raw: string, hideHeading: boolean): {text: string; heading: boolean; anchor: number; subpath: string} | null {
    const subpath = normalizeEmbedSection(raw);
    if (!subpath) return null;
    const body = subpath.slice(1);
    const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
    if (body.startsWith("^")) {
        const id = body.slice(1).trim();
        if (!id) return null;
        const re = new RegExp(`(^|[ \\t])\\^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
        let end = -1;
        for (let i = 0; i < rawLines.length; i++) {
            if (re.test(rawLines[i])) { end = i; break; }
        }
        if (end < 0) return null;
        let start = end;
        while (start > 0 && rawLines[start - 1].trim() && !/^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/.test(rawLines[start - 1])) {
            start--;
        }
        const lines = rawLines.slice(start, end + 1);
        lines[lines.length - 1] = lines[lines.length - 1].replace(re, "");
        let from = 0;
        let to = lines.length - 1;
        while (from <= to && !lines[from].trim()) from++;
        while (to >= from && !lines[to].trim()) to--;
        return {subpath, anchor: end, heading: false, text: from > to ? "" : lines.slice(from, to + 1).join("\n")};
    }
    const headings: {level: number; title: string; line: number}[] = [];
    for (let i = 0; i < rawLines.length; i++) {
        const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(rawLines[i]);
        if (m) headings.push({level: m[1].length, title: m[2].trim(), line: i});
    }
    const idx = headings.findIndex(h => h.title.toLowerCase() === body.toLowerCase());
    if (idx < 0) return null;
    const target = headings[idx];
    const next = headings.slice(idx + 1).find(h => h.level <= target.level);
    const end = next ? next.line - 1 : rawLines.length - 1;
    let from = hideHeading ? target.line + 1 : target.line;
    let to = end;
    while (from <= to && !rawLines[from].trim()) from++;
    while (to >= from && !rawLines[to].trim()) to--;
    return {
        subpath,
        anchor: target.line,
        heading: true,
        text: from > to ? "" : rawLines.slice(from, to + 1).join("\n"),
    };
}

async function loadEmbed(): Promise<void> {
    const raw = readLS(LS.embedPath).trim();
    if (!raw) {
        setHTML("syfe-extra-embed", `<div class="syfe-start__dash-empty">输入文件路径后点击嵌入预览</div>`);
        return;
    }
    const hashAt = raw.indexOf("#");
    const inlineSection = hashAt > 0 && /\.(md|markdown)$/i.test(raw.slice(0, hashAt)) ? raw.slice(hashAt) : "";
    const path = toKernelPath(inlineSection ? raw.slice(0, hashAt) : raw);
    const name = basename(path);
    const lower = name.toLowerCase();
    const ext = lower.includes(".") ? lower.split(".").pop() || "" : "";
    const external = /^[A-Za-z]:\//.test(path) || path.startsWith("//");
    if (external) {
        setHTML("syfe-extra-embed", `<div class="syfe-start__dash-empty">外部路径无法内嵌预览：${esc(raw)}，可点击「打开」用系统/插件打开</div>`);
        return;
    }
    setHTML("syfe-extra-embed", `<div class="syfe-start__dash-empty">加载 ${esc(name)}…</div>`);
    try {
        const imgExts = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"]);
        const audioExts = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac"]);
        const videoExts = new Set(["mp4", "webm", "ogv", "mov", "m4v"]);
        if (imgExts.has(ext)) {
            setHTML("syfe-extra-embed", embedImageHTML(path, name));
            return;
        }
        if (audioExts.has(ext)) {
            const url = encodeURI(path);
            setHTML("syfe-extra-embed", `<div class="syfe-extra-embed-media"><audio controls src="${escAttr(url)}"></audio></div>`);
            return;
        }
        if (videoExts.has(ext)) {
            const url = encodeURI(path);
            setHTML("syfe-extra-embed", `<div class="syfe-extra-embed-media"><video controls src="${escAttr(url)}"></video></div>`);
            return;
        }
        if (ext === "pdf") {
            const url = encodeURI(path);
            setHTML("syfe-extra-embed", `<iframe class="syfe-extra-embed-frame" src="${escAttr(url)}" title="${escAttr(name)}"></iframe>`);
            return;
        }
        if (ext === "canvas") {
            const text = await readTextFile(path);
            let data: any = null;
            try { data = JSON.parse(text); } catch { data = null; }
            const nodes: any[] = Array.isArray(data?.nodes) ? data.nodes : [];
            const edges: any[] = Array.isArray(data?.edges) ? data.edges : [];
            if (data && nodes.length) {
                try {
                    const svg = buildCanvasSVG(normalizeCanvas(data).data);
                    if (svg) {
                        const key = raw.trim();
                        setHTML("syfe-extra-embed", embedPanZoomHTML(key, svg, `Canvas · ${nodes.length} 节点 / ${edges.length} 连线`));
                        const host = document.getElementById("syfe-extra-embed");
                        bindEmbedPanZoom(host);
                        return;
                    }
                } catch {
                    // 回退到文本节点摘要
                }
            }
            const labels = nodes.slice(0, 30).map((n: any) => {
                const label = n.text || n.file || n.label || n.url || n.type || "未命名节点";
                return `<span class="syfe-extra-embed-chip">${esc(String(label).slice(0, 40))}</span>`;
            }).join("");
            setHTML("syfe-extra-embed", `<div class="syfe-extra-kvgrid">
                <div><b>${nodes.length}</b><span>Canvas 节点</span></div>
                <div><b>${edges.length}</b><span>连线</span></div>
            </div>
            <div class="syfe-extra-embed-chips">${labels || `<span class="syfe-start__dash-empty">空画布</span>`}</div>
            <div class="syfe-start__dash-empty" data-extra-action="embed-open">点击打开 Canvas 画布</div>`);
            return;
        }
        if (ext === "excalidraw") {
            const text = await readTextFile(path);
            let elements: any[] = [];
            try {
                const parsed = JSON.parse(text);
                elements = Array.isArray(parsed?.elements) ? parsed.elements : [];
            } catch {
                elements = [];
            }
            if (elements.length) {
                try {
                    const dataUrl = await renderExcalidrawEmbed(text, path, currentPreviewTheme());
                    const key = raw.trim();
                    setHTML("syfe-extra-embed", embedPanZoomHTML(key, `<img class="syfe-extra-embed-drawing" src="${escAttr(dataUrl)}" alt="${escAttr(name)}">`, `Excalidraw · ${elements.length} 元素`));
                    bindEmbedPanZoom(document.getElementById("syfe-extra-embed"));
                    return;
                } catch {
                    // 回退到元素统计
                }
            }
            const counts = elements.reduce((acc: Record<string, number>, el: any) => {
                const k = String(el?.type || "unknown");
                acc[k] = (acc[k] || 0) + 1;
                return acc;
            }, {});
            const chips = Object.entries(counts).slice(0, 12).map(([k, v]) => `<span class="syfe-extra-embed-chip">${esc(k)} × ${v}</span>`).join("");
            setHTML("syfe-extra-embed", `<div class="syfe-extra-kvgrid"><div><b>${elements.length}</b><span>Excalidraw 元素</span></div></div>
                <div class="syfe-extra-embed-chips">${chips || `<span class="syfe-start__dash-empty">空绘图</span>`}</div>
                <div class="syfe-start__dash-empty" data-extra-action="embed-open">点击打开 Excalidraw 绘图</div>`);
            return;
        }
        const text = await readTextFile(path);
        if (lower.endsWith(".excalidraw.md")) {
            try {
                const dataUrl = await renderExcalidrawEmbed(text, path, currentPreviewTheme());
                const key = raw.trim();
                setHTML("syfe-extra-embed", embedPanZoomHTML(key, `<img class="syfe-extra-embed-drawing" src="${escAttr(dataUrl)}" alt="${escAttr(name)}">`, `Excalidraw · ${name}`));
                bindEmbedPanZoom(document.getElementById("syfe-extra-embed"));
                return;
            } catch {
                // 回退到 Markdown 渲染
            }
        }
        if (ext === "md" || ext === "markdown" || lower.endsWith(".excalidraw.md")) {
            const zoom = embedZoom();
            const sectionRaw = (readLS(LS.embedSection) || inlineSection || "").trim();
            const showHeading = readLS(LS.embedShowHeading, "1") !== "0";
            let displayText = text;
            let section: {text: string; heading: boolean; anchor: number; subpath: string} | null = null;
            if (sectionRaw) {
                section = resolveEmbedSection(text, sectionRaw, !showHeading);
                if (!section) {
                    setHTML("syfe-extra-embed", `<div class="syfe-start__dash-empty">未找到节：${esc(sectionRaw)}（标题可能已重命名或块 ID 不存在）</div>`);
                    return;
                }
                displayText = section.text;
            }
            const editing = !section && embedEditingPath === raw;
            if (editing) {
                setHTML("syfe-extra-embed", `${embedNoteToolsHTML(zoom, true)}
                    <textarea class="b3-text-field syfe-extra-embed-editor" id="syfe-extra-embed-editor" rows="14" spellcheck="false">${esc(text)}</textarea>
                    <div class="syfe-extra-inline">
                        <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" data-extra-action="embed-edit-save">保存</button>
                        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="embed-edit-cancel">取消</button>
                        <span class="syfe-start__dash-empty">直接编辑 Markdown 源文，保存写回文件</span>
                    </div>`);
                return;
            }
            let html = "";
            try {
                await ensureSiyuanLute();
                html = luteMarkdownToHTML(displayText.slice(0, 8000));
            } catch {
                // fallback
            }
            if (!html) html = `<pre class="syfe-extra-pre">${esc(displayText.slice(0, 2000))}</pre>`;
            setHTML("syfe-extra-embed", `${embedNoteToolsHTML(zoom, false, !!section)}
                <div class="syfe-extra-md syfe-extra-embed-zoom" style="font-size:${Math.round(14 * zoom / 100)}px">${html || `<div class="syfe-start__dash-empty">这一节没有内容</div>`}</div>
                <div class="syfe-start__dash-empty" data-extra-action="embed-open">${section ? `节 ${esc(section.subpath)} · ` : ""}点击打开完整文件</div>`);
            return;
        }
        // 其余文本 / JSON / CSV / 代码等：展示前 2000 字
        setHTML("syfe-extra-embed", `<pre class="syfe-extra-pre">${esc(text.slice(0, 2000))}${text.length > 2000 ? "\n…" : ""}</pre>
            <div class="syfe-start__dash-empty" data-extra-action="embed-open">点击打开文件：${esc(name)}</div>`);
    } catch (e) {
        setHTML("syfe-extra-embed", `<div class="syfe-start__dash-empty">嵌入失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

export async function refreshHearthExtraCards(plugin: any): Promise<void> {
    void loadFolders();
    void loadLinks();
    if (document.querySelector("[data-music-card]")) void refreshMusicCard();
    document.querySelectorAll<HTMLElement>("[data-dash-card='search']").forEach(card => {
        if (card.querySelector("[data-extra-field='search']")) void runSearch(plugin, card);
    });
    document.querySelectorAll<HTMLElement>("[data-dash-card='searchbar']").forEach(card => {
        if (card.querySelector("[data-extra-field='searchbar']")) void runSearch(plugin, card);
    });
    if (document.querySelector("#syfe-extra-jira")) void refreshJira(false);
    if (document.querySelector("#syfe-extra-pet")) void refreshPet();
    if (document.querySelector("#syfe-extra-leaf")) void loadLeafView();
    if (document.querySelector("#syfe-extra-datacore") && readLS(LS.datacoreQuery, "").trim()) {
        const host = document.getElementById("syfe-extra-datacore");
        if (host && host.dataset.autorun !== "1") {
            host.dataset.autorun = "1";
            void runDatacoreCard(plugin, true);
        }
    }
    if (document.querySelector("#syfe-extra-dataview") && readLS(LS.dataviewQuery, "").trim()) {
        const host = document.getElementById("syfe-extra-dataview");
        if (host && host.dataset.autorun !== "1") {
            host.dataset.autorun = "1";
            void runDataviewCard(plugin, true);
        }
    }
    if (document.querySelector("#syfe-extra-pluginview") && readLS(LS.pluginViewType, "").trim()) {
        const host = document.getElementById("syfe-extra-pluginview");
        if (host && host.dataset.autorun !== "1") {
            host.dataset.autorun = "1";
            loadPluginView();
        }
    }
    if (document.querySelector("#syfe-extra-operon")) ensureOperonTicker();
    if (document.querySelector("[data-bigcd-live]")) ensureBigCountdownTicker();
    else if (bigCdTimer != null) {
        window.clearInterval(bigCdTimer);
        bigCdTimer = null;
    }
    if (document.querySelector("#syfe-extra-graph")) void loadGraphCard();
    if (document.querySelector("#syfe-extra-tc-today, #syfe-extra-tc-future, #syfe-extra-tc-heat")) loadTaskChuteCards();
    if (document.querySelector("#syfe-extra-recent-list")) void loadRecent();
    if (document.querySelector("#syfe-extra-bases")) void loadBases();
    if (document.querySelector("#syfe-extra-tasknotes")) void loadTaskNotes();
    if (document.querySelector("#syfe-extra-recorder")) paintRecorder();
    if (document.querySelector("#syfe-extra-web")) syncWebRefreshTimer();
    if (document.querySelector("#syfe-extra-vaultstats")) void loadVaultStats(plugin);
    if (document.querySelector("#syfe-extra-heatadv")) void loadHeatAdv();
    if (plugin) {
        void loadSrs(plugin);
        void loadGit();
        if (readLS(LS.fileviewPath).trim()) void loadFileView();
        if (readLS(LS.embedPath).trim()) void loadEmbed();
    }
}

// —— 交互 ——

async function handleDictLookup(): Promise<void> {
    const input = document.querySelector("[data-extra-field='dict']") as HTMLInputElement | null;
    const word = (input?.value || "").trim();
    if (!word) {
        setHTML("syfe-extra-dict", `<div class="syfe-start__dash-empty">请输入英文单词</div>`);
        return;
    }
    writeLS(LS.dict, word);
    setHTML("syfe-extra-dict", `<div class="syfe-start__dash-empty">查询中…</div>`);
    try {
        const res = await lookupDictionary(word);
        const meaning = res.meanings?.[0];
        const def = meaning?.definitions?.[0]?.definition || "";
        const more = res.meanings?.slice(0, 2).map(m => `${m.partOfSpeech}: ${m.definitions?.[0]?.definition || ""}`).join("\n") || "";
        setHTML("syfe-extra-dict", `<div class="syfe-extra-dict"><b>${esc(res.word)}</b>${res.phonetic ? ` <span class="syfe-start__dash-time">${esc(res.phonetic)}</span>` : ""}
            <div class="syfe-extra-dict-def">${esc(def)}</div>
            ${res.meanings?.length > 1 ? `<details><summary>更多释义</summary><pre class="syfe-extra-pre">${esc(more)}</pre></details>` : ""}
            ${!meaning ? `<div class="syfe-start__dash-empty">没有找到释义</div>` : ""}</div>`);
    } catch (e) {
        setHTML("syfe-extra-dict", `<div class="syfe-start__dash-empty">查询失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

function renderDocRows(rows: any[]): string[] {
    const seen = new Set<string>();
    const html: string[] = [];
    for (const r of rows || []) {
        const docId = String(r.type === "d" ? r.id : (r.root_id || r.id) || "");
        const text = String(r.content || r.hpath || "").replace(/\s+/g, " ").slice(0, 80);
        const key = `${docId}|${text}`;
        if (!docId || seen.has(key)) continue;
        seen.add(key);
        html.push(`<div class="syfe-start__dash-row" data-dash-doc="${escAttr(docId)}" title="${escAttr(r.hpath || "")}">
            <span class="syfe-start__dash-doc">${esc(text)}</span>
            <span class="syfe-start__dash-time">${esc(String(r.hpath || "").split("/").slice(-2, -1)[0] || "")}</span>
        </div>`);
    }
    return html;
}

function renderAssetRows(rows: any[], typeFilter: string, allowedCats?: Set<string>): string[] {
    const out: string[] = [];
    for (const r of rows || []) {
        const path = String(r.path || "");
        const name = String(r.title || r.name || path.split("/").pop() || "未命名");
        const cat = assetCategory(String(r.name || path));
        if (allowedCats && !allowedCats.has(cat)) continue;
        if (typeFilter !== "all" && typeFilter !== "doc" && cat !== typeFilter) continue;
        const url = location.origin && location.origin !== "null" ? `${location.origin}/${path.replace(/^\/+/, "")}` : `/${path.replace(/^\/+/, "")}`;
        const catLabel = {image: "图片", video: "视频", audio: "音频", pdf: "PDF", other: "文件"}[cat as "image" | "video" | "audio" | "pdf" | "other"] || "文件";
        out.push(`<div class="syfe-start__dash-row" data-extra-action="open-url" data-url="${escAttr(url)}" title="${escAttr(path)}">
            <span class="syfe-start__dash-doc">${assetIcon(cat)} ${esc(name)}</span>
            <span class="syfe-start__dash-time">${catLabel}</span>
        </div>`);
        if (out.length >= 12) break;
    }
    return out;
}

async function searchAssets(keyword: string, typeFilter: string, allowedCats?: Set<string>): Promise<string[]> {
    const safe = keyword.replace(/'/g, "''").toLowerCase().slice(0, 80);
    const where = safe ? `WHERE lower(name) LIKE '%${safe}%' OR lower(title) LIKE '%${safe}%'` : "";
    const rows = await querySQL(`SELECT name, path, title, id FROM assets ${where} ORDER BY id DESC LIMIT 120`);
    return renderAssetRows(rows || [], typeFilter, allowedCats);
}

function instantHTML(answer: InstantAnswer): string {
    return `<div class="syfe-extra-instant" data-instant-kind="${escAttr(answer.kind)}">
        <div class="syfe-extra-instant__label">⚡ ${esc(answer.label)}
            <button type="button" class="b3-button b3-button--text syfe-extra-instant__copy" data-extra-action="instant-copy" data-value="${escAttr(answer.value)}" title="复制结果">复制</button>
        </div>
        <div class="syfe-extra-instant__value">${esc(answer.value)}</div>
        ${answer.detail ? `<div class="syfe-extra-instant__detail">${esc(answer.detail)}</div>` : ""}
    </div>`;
}

let searchbarDebounceTimer: number | null = null;

async function runSearch(plugin?: any, scope?: Element | null): Promise<void> {
    // 独立搜索栏卡与主搜索卡共用检索管线：scope 指定卡片容器时只读写该卡片内的输入与结果。
    let barRoot: HTMLElement | null = null;
    if (scope) {
        barRoot = (scope.matches?.(".syfe-extra-searchbar") ? scope : scope.querySelector(".syfe-extra-searchbar")) as HTMLElement | null;
    } else if (!document.querySelector("[data-extra-field='search']")) {
        barRoot = document.querySelector("[data-extra-field='searchbar']")?.closest(".syfe-extra-searchbar") as HTMLElement | null;
    }
    const searchRoot = scope || document;
    const input = (barRoot
        ? barRoot.querySelector("[data-extra-field='searchbar']")
        : searchRoot.querySelector("[data-extra-field='search']")) as HTMLInputElement | null;
    const rawKw = (input?.value || "").trim();
    if (barRoot) writeLS(LS.searchbarQuery, rawKw);
    else writeLS(LS.search, rawKw);
    const kw = fillSearchQueryVariables(rawKw);
    const expandedEl = (scope || document).querySelector(".syfe-extra-search__expanded") as HTMLElement | null;
    if (expandedEl) {
        const expanded = kw !== rawKw && kw !== "";
        expandedEl.hidden = !expanded;
        expandedEl.textContent = expanded ? `已代入变量：${kw}` : "";
    }
    const barCfg = barRoot ? readSearchbarConfig() : null;
    const strict = barRoot ? false : readLS(LS.searchStrict, "0") === "1";
    const offTypes = new Set(barRoot ? [] : readLS(LS.searchOffTypes, "").split(",").filter(Boolean));
    const rawType = barRoot ? searchbarActiveType(barCfg!) : (readLS(LS.searchType, "all") || "all");
    const type = strict ? "all" : rawType;
    const allowType = (id: string) => !strict || !offTypes.has(id);
    const allowDoc = strict ? allowType("doc") : (type === "all" || type === "doc");
    const assetCats = strict
        ? new Set(SEARCH_TYPES.map(t => t.id).filter(id => id !== "all" && id !== "doc" && allowType(id)))
        : undefined;
    const allowAssets = strict ? assetCats!.size > 0 : (type === "all" || type !== "doc");
    const resultsHosts: HTMLElement[] = barRoot
        ? [barRoot.querySelector(".syfe-extra-searchbar-results") as HTMLElement].filter(Boolean)
        : (scope ? Array.from(scope.querySelectorAll<HTMLElement>("#syfe-extra-search-results")) : allById("syfe-extra-search-results"));
    const paint = (html: string) => resultsHosts.forEach(el => { el.innerHTML = html; });
    // 独立搜索栏初始保持单行紧凑：空查询且未聚焦时不铺开最近文档，聚焦或清空后再展示最近条目。
    if (barRoot && !kw && !input?.matches?.(":focus")) {
        paint("");
        return;
    }
    paint(`<div class="syfe-start__dash-empty">搜索中…</div>`);
    try {
        // 1) 空查询：显示最近修改或最近文件
        if (!kw) {
            if (allowDoc) {
                const rows = await querySQL("SELECT id, content, hpath, updated FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 8");
                const html = renderDocRows(rows || []);
                const assetHtml = strict && allowAssets ? await searchAssets("", "all", assetCats) : [];
                paint( html.length || assetHtml.length
                    ? `<div class="syfe-start__dash-empty">最近修改</div>${html.join("")}${assetHtml.slice(0, 8).join("")}`
                    : `<div class="syfe-start__dash-empty">还没有文档；输入关键词搜索，或点上方「新建笔记」</div>`);
            } else if (allowAssets) {
                const html = await searchAssets("", type, assetCats);
                paint( html.length ? `<div class="syfe-start__dash-empty">最近文件</div>${html.join("")}` : `<div class="syfe-start__dash-empty">没有该类型的文件</div>`);
            } else {
                paint( `<div class="syfe-start__dash-empty">当前筛选下没有可搜索的类型（全部已关闭）</div>`);
            }
            return;
        }
        // 2) >命令：搜索并执行本插件命令
        if (kw.startsWith(">") && allowDoc) {
            const q = kw.slice(1).trim();
            const cmdList = plugin ? listPluginCommands(plugin) : [];
            const matched = q ? rankCommands(cmdList, q).slice(0, 10) : cmdList.slice(0, 10);
            if (!matched.length) {
                paint( `<div class="syfe-start__dash-empty">没有匹配「${esc(q)}」的命令</div>`);
                return;
            }
            const html = matched.map((c: any) => `<div class="syfe-start__dash-row syfe-extra-search__cmd" data-extra-action="search-command" data-cmd="${escAttr(c.langKey)}" title="执行命令">
                <span class="syfe-start__dash-doc">⌘ ${esc(c.name)}</span>
                <span class="syfe-start__dash-time">${esc(c.hotkey || "")}</span>
            </div>`);
            paint( `<div class="syfe-start__dash-empty">命令 · 点击或回车执行</div>${html.join("")}`);
            return;
        }
        // 2.5) Hearth Instant Answers：数学/单位/汇率/日期/世界时间/随机
        let instant = allowDoc ? await resolveInstant(kw) : null;
        if (barCfg && instant && barCfg.hiddenInstant.includes(instant.kind)) instant = null;
        const instantBlock = instant ? instantHTML(instant) : "";
        if (instant && type === "doc") {
            // 文档类型下仍继续搜正文，把即时答案放在最上方
        }
        // 3) #标签：按思源原生标签查找文档
        const tagMatch = /^#([^\s#]+)$/.exec(kw);
        if (tagMatch && allowDoc) {
            const tag = normalizeTag(tagMatch[1]).replace(/'/g, "''");
            const likeTag = `%#${tag.replace(/%/g, "\\%").replace(/_/g, "\\_")}#%`;
            // 思源原生标签不是独立块类型（blocks.type='t' 是表格块），而是块正文里的 `#标签#`
            const tagRows = await querySQL(`SELECT DISTINCT root_id FROM blocks WHERE content LIKE '${likeTag}' ESCAPE '\\' LIMIT 300`);
            const ids = Array.from(new Set((tagRows || []).map(r => String(r.root_id || "")).filter(Boolean))).slice(0, 30);
            if (!ids.length) {
                paint( `<div class="syfe-start__dash-empty">没有找到标签 #${esc(tagMatch[1])} 关联的文档</div>`);
                return;
            }
            const inList = ids.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
            const docs = await querySQL(`SELECT id, content, hpath, type FROM blocks WHERE type = 'd' AND id IN (${inList}) LIMIT 30`);
            const html = renderDocRows(docs || []);
            paint( html.length ? `<div class="syfe-start__dash-empty">标签 #${esc(tagMatch[1])} · ${html.length} 篇文档</div>${html.join("")}` : `<div class="syfe-start__dash-empty">没有匹配标签的文档</div>`);
            return;
        }
        // 4) key:value：按文档自定义属性查找（支持 custom- 前缀）
        const propMatch = /^([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*):(.*)$/.exec(kw);
        if (propMatch && !kw.includes("://") && allowDoc && !["http", "https"].includes(propMatch[1].toLowerCase())) {
            const key = propMatch[1].toLowerCase().replace(/'/g, "''");
            const val = propMatch[2].trim().replace(/'/g, "''").toLowerCase();
            const rows = await querySQL(`SELECT DISTINCT b.id, b.content, b.hpath, b.type FROM attributes a JOIN blocks b ON b.id = a.block_id WHERE b.type = 'd' AND lower(a.name) IN ('custom-${key}', '${key}') AND lower(a.value) LIKE '%${val}%' LIMIT 20`);
            const html = renderDocRows(rows || []);
            paint( html.length
                ? `<div class="syfe-start__dash-empty">属性 ${esc(propMatch[1])}：${esc(propMatch[2].trim())} · ${html.length} 篇</div>${html.join("")}`
                : `<div class="syfe-start__dash-empty">没有找到属性 ${esc(propMatch[1])} 包含「${esc(propMatch[2].trim())}」的文档</div>`);
            return;
        }
        // 5) 特定文件类型（非严格模式）
        if (!strict && type !== "all" && type !== "doc") {
            const html = await searchAssets(kw, type);
            paint( html.length ? html.join("") : `<div class="syfe-start__dash-empty">没有匹配「${esc(kw)}」的${esc(SEARCH_TYPES.find(t => t.id === type)?.label || "文件")}</div>`);
            return;
        }
        if (!allowDoc) {
            if (allowAssets) {
                const html = await searchAssets(kw, "all", assetCats);
                paint( html.length ? html.join("") : `<div class="syfe-start__dash-empty">没有匹配「${esc(kw)}」的文件</div>`);
            } else {
                paint( `<div class="syfe-start__dash-empty">当前筛选下没有可搜索的类型（全部已关闭）</div>`);
            }
            return;
        }
        // 6) 普通全文搜索（文档标题/内容）
        const safe = kw.replace(/'/g, "''").slice(0, 80);
        const rows = await querySQL(`SELECT id, root_id, type, content, hpath FROM blocks WHERE instr(content, '${safe}') > 0 OR instr(hpath, '${safe}') > 0 ORDER BY updated DESC LIMIT 10`);
        const html = renderDocRows(rows || []);
        if (allowAssets) {
            const assetHtml = await searchAssets(kw, "all", assetCats);
            html.push(...assetHtml.slice(0, strict ? 8 : 4));
        }
        const bodyHtml = html.length ? html.join("") : `<div class="syfe-start__dash-empty">没有匹配「${esc(kw)}」的内容</div>`;
        paint( `${instantBlock}${bodyHtml}`);
    } catch (e) {
        paint( `<div class="syfe-start__dash-empty">搜索失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

let slideshowTimer: number | null = null;
let slideshowKeyHandler: ((ev: KeyboardEvent) => void) | null = null;

function closeSlideshow(): void {
    if (slideshowTimer != null) {
        window.clearInterval(slideshowTimer);
        slideshowTimer = null;
    }
    if (slideshowKeyHandler) {
        window.removeEventListener("keydown", slideshowKeyHandler, true);
        slideshowKeyHandler = null;
    }
    document.querySelectorAll(".syfe-hearth-slideshow").forEach(el => el.remove());
}

function isImageFile(name: string): boolean {
    return /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(String(name || "").split(/[?#]/)[0] || "");
}

function mediaSrcForPath(raw: string): string {
    const value = String(raw || "").trim();
    if (/^(https?:|data:|blob:)/i.test(value)) return value;
    let p = value.replace(/\\/g, "/").replace(/^\/+/, "");
    if (p.startsWith("data/")) p = p.slice(5);
    return `${window.location.origin}/${p.split("/").map(seg => encodeURIComponent(seg)).join("/")}`;
}

async function collectImageSlides(raw: string): Promise<Array<{src: string; caption: string}>> {
    const rawLines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const lines = rawLines.length === 1 && rawLines[0].includes(",") && !/%2C/i.test(rawLines[0])
        ? rawLines[0].split(",").map(s => s.trim()).filter(Boolean)
        : rawLines;
    const out: Array<{src: string; caption: string}> = [];
    const seen = new Set<string>();
    const add = (src: string, caption: string) => {
        if (!src || seen.has(src)) return;
        seen.add(src);
        out.push({src, caption});
    };
    for (const line of lines) {
        const bar = line.indexOf("|");
        const subject = (bar >= 0 ? line.slice(0, bar) : line).trim();
        const customCaption = bar >= 0 ? line.slice(bar + 1).trim() : "";
        if (!subject) continue;
        if (/^https?:\/\//i.test(subject) || /^data:/i.test(subject)) {
            const clean = subject.split(/[?#]/)[0];
            add(subject, customCaption || basename(clean) || subject);
            continue;
        }
        if (isImageFile(subject)) {
            const p = toKernelPath(subject);
            add(mediaSrcForPath(p), customCaption || basename(p));
            continue;
        }
        // 文件夹：从思源 assets 表收集图片
        const folder = subject.replace(/^folder:/i, "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/^data\//, "").replace(/\/+$/, "");
        if (!folder) continue;
        const safe = folder.replace(/'/g, "''");
        try {
            const rows = await querySQL(`SELECT path, name FROM assets WHERE path LIKE '${safe}/%' ORDER BY path LIMIT 500`);
            for (const r of rows || []) {
                const path = String(r?.path || "");
                if (!isImageFile(path)) continue;
                const name = String(r?.name || basename(path));
                add(mediaSrcForPath(path), customCaption ? `${customCaption} · ${name}` : name);
            }
        } catch {
            // 单个文件夹失败不影响其余条目
        }
    }
    return out;
}

function splitSlides(text: string): string[] {
    const raw = text.replace(/\r\n/g, "\n");
    if (/\n---+\n/.test(raw)) return raw.split(/\n---+\n/).map(s => s.trim()).filter(Boolean);
    const matches = Array.from(raw.matchAll(/^#{1,2}\s+.+$/gm));
    if (matches.length >= 2) {
        const out: string[] = [];
        for (let i = 0; i < matches.length; i++) {
            const start = matches[i].index || 0;
            const end = i + 1 < matches.length ? matches[i + 1].index || raw.length : raw.length;
            out.push(raw.slice(start, end).trim());
        }
        return out.filter(Boolean);
    }
    return [raw.trim()];
}

async function startImageSlideshow(): Promise<void> {
    const modeEl = document.querySelector("[data-extra-field='slideshowImages']") as HTMLTextAreaElement | null;
    const raw = ((modeEl?.value ?? readLS(LS.slideshowImages)) || "").trim();
    writeLS(LS.slideshowImages, raw);
    if (!raw) {
        showMessage("请先填写图片路径、URL 或 assets 文件夹", 2500, "info");
        return;
    }
    let slides = await collectImageSlides(raw);
    if (!slides.length) {
        showMessage("没有找到图片：请填写图片路径、URL，或 assets 下的文件夹路径", 4000, "error");
        return;
    }
    const playSel = document.querySelector("[data-extra-field='slideshowPlay']") as HTMLSelectElement | null;
    const orderSel = document.querySelector("[data-extra-field='slideshowOrder']") as HTMLSelectElement | null;
    const intervalEl = document.querySelector("[data-extra-field='slideshowInterval']") as HTMLInputElement | null;
    const play = playSel?.value || readLS(LS.slideshowPlay, "auto");
    const order = orderSel?.value || readLS(LS.slideshowOrder, "path");
    const intervalSec = Math.max(2, Math.min(120, Number(intervalEl?.value || readLS(LS.slideshowInterval, "5")) || 5));
    const kenEl = document.querySelector("[data-extra-field='slideshowKen']") as HTMLInputElement | null;
    const hoverEl = document.querySelector("[data-extra-field='slideshowHover']") as HTMLInputElement | null;
    const everyEl = document.querySelector("[data-extra-field='slideshowEveryDays']") as HTMLInputElement | null;
    const transEl = document.querySelector("[data-extra-field='slideshowTransition']") as HTMLSelectElement | null;
    const kenOn = kenEl ? kenEl.checked : readLS(LS.slideshowKen, "0") === "1";
    const hoverOn = hoverEl ? hoverEl.checked : readLS(LS.slideshowHover, "0") === "1";
    const everyDays = Math.max(1, Math.min(30, Math.round(Number(everyEl?.value || readLS(LS.slideshowEveryDays, "1")) || 1)));
    const transRaw = transEl?.value || readLS(LS.slideshowTransition, "fade");
    const transition = transRaw === "slide" || transRaw === "zoom" ? transRaw : "fade";
    writeLS(LS.slideshowPlay, play);
    writeLS(LS.slideshowOrder, order);
    writeLS(LS.slideshowInterval, String(intervalSec));
    writeLS(LS.slideshowKen, kenOn ? "1" : "0");
    writeLS(LS.slideshowHover, hoverOn ? "1" : "0");
    writeLS(LS.slideshowEveryDays, String(everyDays));
    writeLS(LS.slideshowTransition, transition);
    if (order === "name") slides = slides.slice().sort((a, b) => a.caption.localeCompare(b.caption, "zh-CN"));
    else if (order === "random") {
        slides = slides.slice();
        for (let i = slides.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [slides[i], slides[j]] = [slides[j], slides[i]];
        }
    } else slides = slides.slice().sort((a, b) => a.src.localeCompare(b.src));
    const now = new Date();
    const dayOfYear = Math.floor((now.getTime() - new Date(now.getFullYear(), 0, 0).getTime()) / 86400000);
    let index = play === "daily" ? (Math.floor(dayOfYear / everyDays) % slides.length + slides.length) % slides.length : 0;
    let playing = play === "auto";
    closeSlideshow();
    const overlay = document.createElement("div");
    overlay.className = `syfe-hearth-slideshow syfe-hearth-slideshow--images${kenOn ? " is-kenburns" : ""}${hoverOn ? " is-hover-controls" : ""}`;
    overlay.innerHTML = `<div class="syfe-hearth-slideshow__stage syfe-hearth-slideshow__stage--image">
        <img class="syfe-hearth-slideshow__img" data-slide-img alt="">
        <div class="syfe-hearth-slideshow__caption" data-slide-caption></div>
        <button class="syfe-hearth-slideshow__nav is-prev" data-slide-prev title="上一张">‹</button>
        <button class="syfe-hearth-slideshow__nav is-next" data-slide-next title="下一张">›</button>
        <div class="syfe-hearth-slideshow__bar">
            <button class="b3-button b3-button--text" data-slide-prev>← 上一张</button>
            <span class="syfe-hearth-slideshow__jumpwrap"><input class="syfe-hearth-slideshow__jump" data-slide-jump type="text" inputmode="numeric" value="1" aria-label="当前页码"> / <span data-slide-total>${slides.length}</span></span>
            <button class="b3-button b3-button--text" data-slide-next>下一张 →</button>
            <button class="b3-button b3-button--text" data-slide-play></button>
            <button class="b3-button b3-button--text" data-slide-close>退出 (Esc)</button>
        </div>
    </div>`;
    document.body.appendChild(overlay);
    const img = overlay.querySelector("[data-slide-img]") as HTMLImageElement;
    const caption = overlay.querySelector("[data-slide-caption]") as HTMLElement;
    const jumpEl = overlay.querySelector("[data-slide-jump]") as HTMLInputElement;
    const playBtn = overlay.querySelector("[data-slide-play]") as HTMLElement;
    const stopAuto = () => {
        if (slideshowTimer != null) {
            window.clearInterval(slideshowTimer);
            slideshowTimer = null;
        }
    };
    const syncJump = () => {
        if (document.activeElement !== jumpEl) jumpEl.value = String(index + 1);
    };
    const draw = () => {
        const item = slides[index];
        img.src = item.src;
        img.alt = item.caption;
        caption.textContent = item.caption;
        caption.style.display = item.caption ? "" : "none";
        syncJump();
        playBtn.textContent = playing ? "暂停" : "播放";
        overlay.classList.remove("is-fade", "is-slide", "is-zoom");
        void overlay.offsetWidth;
        overlay.classList.add(`is-${transition}`);
    };
    const go = (delta: number) => {
        index = (index + delta + slides.length) % slides.length;
        draw();
    };
    const syncPlay = () => {
        if (playing) {
            stopAuto();
            slideshowTimer = window.setInterval(() => go(1), intervalSec * 1000);
        } else stopAuto();
        playBtn.textContent = playing ? "暂停" : "播放";
    };
    const jumpTo = (raw: string) => {
        const n = Math.round(Number(raw));
        if (!Number.isFinite(n) || n <= 0) return false;
        index = ((n - 1) % slides.length + slides.length) % slides.length;
        return true;
    };
    jumpEl.addEventListener("click", ev => ev.stopPropagation());
    jumpEl.addEventListener("focus", () => {
        jumpEl.select();
        stopAuto();
    });
    jumpEl.addEventListener("blur", () => {
        jumpEl.value = String(index + 1);
        if (playing) syncPlay();
    });
    jumpEl.addEventListener("keydown", (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") {
            ev.preventDefault();
            if (jumpTo(jumpEl.value)) draw();
            jumpEl.value = String(index + 1);
            jumpEl.blur();
        } else if (ev.key === "Escape") {
            ev.preventDefault();
            jumpEl.value = String(index + 1);
            jumpEl.blur();
        }
    });
    const onKey = (ev: KeyboardEvent) => {
        if ((ev.target as HTMLElement | null)?.matches?.("[data-slide-jump]")) return;
        if (ev.key === "Escape") closeSlideshow();
        else if (ev.key === "ArrowRight" || ev.key === "PageDown") { ev.preventDefault(); go(1); }
        else if (ev.key === "ArrowLeft" || ev.key === "PageUp") { ev.preventDefault(); go(-1); }
        else if (ev.key === " ") { ev.preventDefault(); playing = !playing; syncPlay(); }
    };
    slideshowKeyHandler = onKey;
    window.addEventListener("keydown", onKey, true);
    overlay.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.closest("[data-slide-prev]")) go(-1);
        else if (t.closest("[data-slide-next]")) go(1);
        else if (t.closest("[data-slide-play]")) { playing = !playing; syncPlay(); }
        else if (t.closest("[data-slide-close]") || t === overlay) closeSlideshow();
    });
    draw();
    syncPlay();
}

async function startNotesSlideshow(): Promise<void> {
    const folderInput = document.querySelector("[data-extra-field='slideshowFolder']") as HTMLInputElement | null;
    const folder = ((folderInput?.value ?? readLS(LS.slideshowFolder)) || "").trim();
    writeLS(LS.slideshowFolder, folder);
    const subEl = document.querySelector("[data-extra-field='slideshowNotesSubfolders']") as HTMLInputElement | null;
    const includeSub = subEl ? subEl.checked : readLS(LS.slideshowNotesSubfolders, "1") !== "0";
    writeLS(LS.slideshowNotesSubfolders, includeSub ? "1" : "0");
    let rows: any[] = [];
    try {
        rows = await querySQL("SELECT id, content, hpath, updated FROM blocks WHERE type = 'd' ORDER BY hpath LIMIT 800");
    } catch (e) {
        showMessage(`读取文档失败：${(e as Error)?.message || e}`, 4000, "error");
        return;
    }
    const norm = (s: unknown) => String(s || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const prefix = norm(folder);
    let slides: Array<{id: string; title: string; hpath: string; updated: string}> = [];
    for (const r of rows || []) {
        const hpath = norm(r?.hpath);
        const id = String(r?.id || "");
        if (!id || !hpath) continue;
        if (prefix) {
            if (!(hpath === prefix || hpath.startsWith(`${prefix}/`))) continue;
            if (!includeSub) {
                const parent = hpath.split("/").slice(0, -1).join("/");
                if (parent !== prefix) continue;
            }
        }
        slides.push({id, title: String(r?.content || "未命名文档"), hpath, updated: String(r?.updated || "")});
    }
    if (!slides.length) {
        showMessage(prefix ? `文件夹「${folder}」下没有文档` : "当前没有可轮播的文档", 3500, "info");
        return;
    }
    const playSel = document.querySelector("[data-extra-field='slideshowPlay']") as HTMLSelectElement | null;
    const orderSel = document.querySelector("[data-extra-field='slideshowOrder']") as HTMLSelectElement | null;
    const intervalEl = document.querySelector("[data-extra-field='slideshowInterval']") as HTMLInputElement | null;
    const everyEl = document.querySelector("[data-extra-field='slideshowEveryDays']") as HTMLInputElement | null;
    const play = playSel?.value || readLS(LS.slideshowPlay, "auto");
    const order = orderSel?.value || readLS(LS.slideshowOrder, "path");
    const intervalSec = Math.max(2, Math.min(120, Number(intervalEl?.value || readLS(LS.slideshowInterval, "5")) || 5));
    const everyDays = Math.max(1, Math.min(30, Math.round(Number(everyEl?.value || readLS(LS.slideshowEveryDays, "1")) || 1)));
    writeLS(LS.slideshowPlay, play);
    writeLS(LS.slideshowOrder, order);
    writeLS(LS.slideshowInterval, String(intervalSec));
    writeLS(LS.slideshowEveryDays, String(everyDays));
    if (order === "name") slides = slides.slice().sort((a, b) => a.title.localeCompare(b.title, "zh-CN") || a.hpath.localeCompare(b.hpath, "zh-CN"));
    else if (order === "updated") slides = slides.slice().sort((a, b) => b.updated.localeCompare(a.updated) || a.hpath.localeCompare(b.hpath, "zh-CN"));
    else if (order === "random") {
        slides = slides.slice();
        for (let i = slides.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [slides[i], slides[j]] = [slides[j], slides[i]];
        }
    } else slides = slides.slice().sort((a, b) => a.hpath.localeCompare(b.hpath, "zh-CN"));
    const now = new Date();
    const dayOfYear = Math.floor((now.getTime() - new Date(now.getFullYear(), 0, 0).getTime()) / 86400000);
    let index = play === "daily" ? (Math.floor(dayOfYear / everyDays) % slides.length + slides.length) % slides.length : 0;
    let playing = play === "auto";
    let Lute: any = null;
    try {
        await ensureSiyuanLute();
        Lute = (window as any).Lute || null;
    } catch {
        Lute = null;
    }
    const renderMd = (md: string): string => {
        const html = Lute ? luteMarkdownToHTML(md) : "";
        return html || `<pre class="syfe-extra-pre">${esc(md)}</pre>`;
    };
    const transRaw = readLS(LS.slideshowTransition, "fade");
    const transition = transRaw === "slide" || transRaw === "zoom" ? transRaw : "fade";
    closeSlideshow();
    const overlay = document.createElement("div");
    overlay.className = "syfe-hearth-slideshow syfe-hearth-slideshow--md syfe-hearth-slideshow--notes";
    overlay.innerHTML = `<div class="syfe-hearth-slideshow__stage">
        <div class="syfe-hearth-slideshow__note-head"><span class="syfe-hearth-slideshow__caption" data-slide-caption></span></div>
        <div class="syfe-hearth-slideshow__content" data-slide-content></div>
        <div class="syfe-hearth-slideshow__bar">
            <button class="b3-button b3-button--text" data-slide-prev>← 上一篇</button>
            <span class="syfe-hearth-slideshow__jumpwrap"><input class="syfe-hearth-slideshow__jump" data-slide-jump type="text" inputmode="numeric" value="1" aria-label="当前页码"> / <span data-slide-total>${slides.length}</span></span>
            <button class="b3-button b3-button--text" data-slide-next>下一篇 →</button>
            <button class="b3-button b3-button--text" data-slide-play></button>
            <button class="b3-button b3-button--text" data-slide-close>退出 (Esc)</button>
        </div>
    </div>`;
    document.body.appendChild(overlay);
    const contentEl = overlay.querySelector("[data-slide-content]") as HTMLElement;
    const captionEl = overlay.querySelector("[data-slide-caption]") as HTMLElement;
    const jumpEl = overlay.querySelector("[data-slide-jump]") as HTMLInputElement;
    const playBtn = overlay.querySelector("[data-slide-play]") as HTMLElement;
    const mdCache = new Map<string, string>();
    let drawSeq = 0;
    const stopAuto = () => {
        if (slideshowTimer != null) {
            window.clearInterval(slideshowTimer);
            slideshowTimer = null;
        }
    };
    const syncJump = () => {
        if (document.activeElement !== jumpEl) jumpEl.value = String(index + 1);
    };
    const draw = () => {
        const item = slides[index];
        const seq = ++drawSeq;
        syncJump();
        captionEl.textContent = `${item.title} · ${item.hpath}`;
        playBtn.textContent = playing ? "暂停" : "播放";
        contentEl.scrollTop = 0;
        contentEl.innerHTML = `<div class="syfe-start__dash-empty">加载中…</div>`;
        overlay.classList.remove("is-fade", "is-slide", "is-zoom");
        void overlay.offsetWidth;
        overlay.classList.add(`is-${transition}`);
        void (async () => {
            let md = mdCache.get(item.id);
            if (md === undefined) {
                try {
                    const doc = await exportDocMarkdown(item.id);
                    md = String(doc?.content || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
                } catch {
                    md = "";
                }
                mdCache.set(item.id, md);
            }
            if (seq !== drawSeq) return;
            contentEl.innerHTML = md.trim() ? renderMd(md) : `<div class="syfe-start__dash-empty">（空白笔记）</div>`;
            contentEl.scrollTop = 0;
        })();
    };
    const go = (delta: number) => {
        index = (index + delta + slides.length) % slides.length;
        draw();
    };
    const syncPlay = () => {
        if (playing) {
            stopAuto();
            slideshowTimer = window.setInterval(() => go(1), intervalSec * 1000);
        } else stopAuto();
        playBtn.textContent = playing ? "暂停" : "播放";
    };
    const jumpTo = (raw: string) => {
        const n = Math.round(Number(raw));
        if (!Number.isFinite(n) || n <= 0) return false;
        index = ((n - 1) % slides.length + slides.length) % slides.length;
        return true;
    };
    jumpEl.addEventListener("click", ev => ev.stopPropagation());
    jumpEl.addEventListener("focus", () => {
        jumpEl.select();
        stopAuto();
    });
    jumpEl.addEventListener("blur", () => {
        jumpEl.value = String(index + 1);
        if (playing) syncPlay();
    });
    jumpEl.addEventListener("keydown", (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") {
            ev.preventDefault();
            if (jumpTo(jumpEl.value)) draw();
            jumpEl.value = String(index + 1);
            jumpEl.blur();
        } else if (ev.key === "Escape") {
            ev.preventDefault();
            jumpEl.value = String(index + 1);
            jumpEl.blur();
        }
    });
    const onKey = (ev: KeyboardEvent) => {
        if ((ev.target as HTMLElement | null)?.matches?.("[data-slide-jump]")) return;
        if (ev.key === "Escape") {
            closeSlideshow();
        } else if (ev.key === "ArrowRight" || ev.key === "PageDown" || ev.key === " ") {
            ev.preventDefault();
            if (ev.key === " ") { playing = !playing; syncPlay(); }
            else go(1);
        } else if (ev.key === "ArrowLeft" || ev.key === "PageUp") {
            ev.preventDefault();
            go(-1);
        }
    };
    slideshowKeyHandler = onKey;
    window.addEventListener("keydown", onKey, true);
    overlay.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.closest("[data-slide-prev]")) go(-1);
        else if (t.closest("[data-slide-next]")) go(1);
        else if (t.closest("[data-slide-play]")) { playing = !playing; syncPlay(); }
        else if (t.closest("[data-slide-close]") || t === overlay) closeSlideshow();
    });
    draw();
    syncPlay();
}

async function startSlideshow(): Promise<void> {
    const modeEl = document.querySelector("[data-extra-field='slideshowMode']") as HTMLSelectElement | null;
    const modeRaw = modeEl?.value || readLS(LS.slideshowMode, "md");
    const mode = modeRaw === "images" || modeRaw === "notes" ? modeRaw : "md";
    writeLS(LS.slideshowMode, mode);
    if (mode === "images") {
        await startImageSlideshow();
        return;
    }
    if (mode === "notes") {
        await startNotesSlideshow();
        return;
    }
    const input = document.querySelector("[data-extra-field='slideshowPath']") as HTMLInputElement | null;
    const path = (input?.value || readLS(LS.slideshowPath) || "").trim();
    if (!path) {
        showMessage("请先填写 Markdown 路径", 2500, "info");
        return;
    }
    writeLS(LS.slideshowPath, path);
    let text = "";
    try {
        text = await readTextFile(path);
    } catch (e) {
        showMessage(`读取失败：${(e as Error)?.message || e}`, 4000, "error");
        return;
    }
    const slides = splitSlides(text);
    if (!slides.length) {
        showMessage("文件内容为空", 2500, "info");
        return;
    }
    let index = 0;
    let Lute: any = null;
    try {
        await ensureSiyuanLute();
        Lute = (window as any).Lute || null;
    } catch {
        Lute = null;
    }
    const renderMd = (md: string): string => {
        const html = Lute ? luteMarkdownToHTML(md) : "";
        return html || `<pre class="syfe-extra-pre">${esc(md)}</pre>`;
    };
    const mdTransRaw = readLS(LS.slideshowTransition, "fade");
    const mdTransition = mdTransRaw === "slide" || mdTransRaw === "zoom" ? mdTransRaw : "fade";
    closeSlideshow();
    const overlay = document.createElement("div");
    overlay.className = "syfe-hearth-slideshow syfe-hearth-slideshow--md";
    overlay.innerHTML = `<div class="syfe-hearth-slideshow__stage"><div class="syfe-hearth-slideshow__content"></div>
        <div class="syfe-hearth-slideshow__bar"><button class="b3-button b3-button--text" data-slide-prev>← 上一页</button>
        <span class="syfe-hearth-slideshow__jumpwrap"><input class="syfe-hearth-slideshow__jump" data-slide-jump type="text" inputmode="numeric" value="1" aria-label="当前页码"> / <span data-slide-total>${slides.length}</span></span>
        <button class="b3-button b3-button--text" data-slide-next>下一页 →</button>
        <button class="b3-button b3-button--text" data-slide-close>退出 (Esc)</button></div></div>`;
    document.body.appendChild(overlay);
    const contentEl = overlay.querySelector(".syfe-hearth-slideshow__content") as HTMLElement;
    const jumpEl = overlay.querySelector("[data-slide-jump]") as HTMLInputElement;
    const syncJump = () => {
        if (document.activeElement !== jumpEl) jumpEl.value = String(index + 1);
    };
    const draw = () => {
        syncJump();
        contentEl.innerHTML = renderMd(slides[index]);
        contentEl.scrollTop = 0;
        overlay.classList.remove("is-fade", "is-slide", "is-zoom");
        void overlay.offsetWidth;
        overlay.classList.add(`is-${mdTransition}`);
    };
    const go = (delta: number) => {
        index = Math.max(0, Math.min(slides.length - 1, index + delta));
        draw();
    };
    const jumpTo = (raw: string) => {
        const n = Math.round(Number(raw));
        if (!Number.isFinite(n) || n <= 0) return false;
        index = Math.max(0, Math.min(slides.length - 1, n - 1));
        return true;
    };
    jumpEl.addEventListener("click", ev => ev.stopPropagation());
    jumpEl.addEventListener("focus", () => jumpEl.select());
    jumpEl.addEventListener("blur", () => {
        jumpEl.value = String(index + 1);
    });
    jumpEl.addEventListener("keydown", (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") {
            ev.preventDefault();
            if (jumpTo(jumpEl.value)) draw();
            jumpEl.value = String(index + 1);
            jumpEl.blur();
        } else if (ev.key === "Escape") {
            ev.preventDefault();
            jumpEl.value = String(index + 1);
            jumpEl.blur();
        }
    });
    const onKey = (ev: KeyboardEvent) => {
        if ((ev.target as HTMLElement | null)?.matches?.("[data-slide-jump]")) return;
        if (ev.key === "Escape") {
            closeSlideshow();
        } else if (ev.key === "ArrowRight" || ev.key === "PageDown" || ev.key === " ") {
            ev.preventDefault();
            go(1);
        } else if (ev.key === "ArrowLeft" || ev.key === "PageUp") {
            ev.preventDefault();
            go(-1);
        }
    };
    slideshowKeyHandler = onKey;
    window.addEventListener("keydown", onKey, true);
    overlay.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.closest("[data-slide-prev]")) go(-1);
        else if (t.closest("[data-slide-next]")) go(1);
        else if (t.closest("[data-slide-close]") || t === overlay) closeSlideshow();
    });
    draw();
}

let recentReloadTimer: number | null = null;

function scheduleRecentReload(): void {
    if (recentReloadTimer != null) window.clearTimeout(recentReloadTimer);
    recentReloadTimer = window.setTimeout(() => {
        recentReloadTimer = null;
        void loadRecent();
    }, 300);
}

export function handleHearthExtraInput(target: HTMLElement): boolean {
    if (handleMusicCardInput(target)) return true;
    const field = target?.closest?.("[data-extra-field]") as HTMLInputElement | null;
    if (!field) return false;
    const key = field.dataset.extraField || "";
    if (key === "search") writeLS(LS.search, field.value);
    else if (key === "searchbar") {
        writeLS(LS.searchbarQuery, field.value);
        const scope = field.closest(".syfe-start__dash-card, .syfe-dash-embed");
        if (searchbarDebounceTimer != null) window.clearTimeout(searchbarDebounceTimer);
        searchbarDebounceTimer = window.setTimeout(() => {
            searchbarDebounceTimer = null;
            void runSearch((window as any)?.syfePlugin, scope);
        }, 180);
    }
    else if (key === "searchbarPlaceholder") {
        const cfg = updateSearchbarConfig({placeholder: field.value});
        const input = field.closest(".syfe-extra-searchbar")?.querySelector("[data-extra-field='searchbar']") as HTMLInputElement | null;
        if (input) {
            const placeholder = cfg.placeholder || "搜索文档… 支持 #标签、key:value、>命令";
            input.placeholder = placeholder;
            input.setAttribute("aria-label", placeholder);
        }
    }
    else if (key === "searchbarButton") {
        const raw = field.value;
        const button = raw === "newNote" || raw === "searchOnline" ? raw : "none";
        updateSearchbarConfig({button});
        const root = field.closest(".syfe-extra-searchbar");
        const oldBtn = root?.querySelector(".syfe-extra-searchbar-btn");
        if (oldBtn) oldBtn.outerHTML = searchbarButtonMarkup(button, button === "none");
    }
    else if (key === "searchbarFilters") {
        const cfg = updateSearchbarConfig({filters: field.checked});
        const root = field.closest(".syfe-extra-searchbar") as HTMLElement | null;
        if (root) {
            const chips = root.querySelector(".syfe-extra-searchbar-chips") as HTMLElement | null;
            const types = root.querySelector(".syfe-extra-searchbar__types") as HTMLElement | null;
            if (chips) chips.hidden = !cfg.filters;
            if (types) types.hidden = !cfg.filters;
            syncSearchbarChips(root, cfg);
            rerunSearchbar(root);
        }
    }
    else if (key === "searchbarSeamless") {
        const cfg = updateSearchbarConfig({seamless: field.checked});
        field.closest(".syfe-extra-searchbar")?.classList.toggle("is-seamless", cfg.seamless);
    }
    else if (key === "searchbarTypeToggle") {
        const root = field.closest(".syfe-extra-searchbar") as HTMLElement | null;
        if (root) {
            const hiddenTypes = Array.from(root.querySelectorAll<HTMLInputElement>("[data-extra-field='searchbarTypeToggle']"))
                .filter(x => !x.checked).map(x => x.dataset.type || "").filter(Boolean);
            const cfg = updateSearchbarConfig({hiddenTypes});
            syncSearchbarChips(root, cfg);
            rerunSearchbar(root);
        }
    }
    else if (key === "searchbarInstantToggle") {
        const root = field.closest(".syfe-extra-searchbar") as HTMLElement | null;
        if (root) {
            const hiddenInstant = Array.from(root.querySelectorAll<HTMLInputElement>("[data-extra-field='searchbarInstantToggle']"))
                .filter(x => !x.checked).map(x => x.dataset.kind || "").filter(Boolean);
            updateSearchbarConfig({hiddenInstant});
            rerunSearchbar(root);
        }
    }
    else if (key === "searchStrict") {
        writeLS(LS.searchStrict, field.checked ? "1" : "0");
        if (field.checked) writeLS(LS.searchOffTypes, "");
        const scope = field.closest(".syfe-start__dash-card, .syfe-dash-embed");
        const root = scope || document;
        const chips = root.querySelectorAll<HTMLElement>("[data-extra-action='search-type']");
        chips.forEach(btn => btn.classList.toggle("is-active", field.checked || btn.dataset.type === (readLS(LS.searchType, "all") || "all")));
        void runSearch((window as any)?.syfePlugin, scope);
    }
    else if (key === "recentCount") {
        const n = Math.max(1, Math.min(50, Math.round(Number(field.value) || 8)));
        writeLS(LS.recentCount, String(n));
        scheduleRecentReload();
    }
    else if (key === "recentTitleProp") {
        writeLS(LS.recentTitleProp, field.value);
        scheduleRecentReload();
    }
    else if (key === "recentSource") {
        writeLS(LS.recentSource, field.value === "opened" ? "opened" : "modified");
        syncRecentCfgDom();
        scheduleRecentReload();
    }
    else if (key === "recentView") {
        writeLS(LS.recentView, field.value === "tiles" ? "tiles" : "list");
        document.querySelectorAll<HTMLElement>('[id="syfe-extra-recent-list"]').forEach(el => el.classList.toggle("syfe-extra-recent__tiles", field.value === "tiles"));
        scheduleRecentReload();
    }
    else if (key === "recentAuto") {
        writeLS(LS.recentAuto, field.checked ? "1" : "");
        syncRecentCfgDom();
        scheduleRecentReload();
    }
    else if (key === "graphLimit") {
        try { localStorage.setItem("syfe-graph-card-limit-v1", field.value || "18"); } catch { /* ignore */ }
        void loadGraphCard();
    }
    else if (key === "bigcdLabel") {
        writeLS(LS.bigcdLabel, field.value);
        refreshBigCountdownDom();
    }
    else if (key === "bigcdTarget") {
        writeLS(LS.bigcdTarget, field.value);
        bigCdCycle = 0;
        refreshBigCountdownDom();
    }
    else if (key === "bigcdStyle") {
        writeLS(LS.bigcdStyle, field.value);
        refreshBigCountdownDom();
    }
    else if (key === "bigcdFormat") {
        writeLS(LS.bigcdFormat, field.value);
        bigCdCycle = 0;
        refreshBigCountdownDom();
    }
    else if (key === "bigcdShowTarget") {
        writeLS(LS.bigcdShowTarget, field.checked ? "1" : "0");
        refreshBigCountdownDom();
    }
    else if (key === "slideshowFolder") writeLS(LS.slideshowFolder, field.value);
    else if (key === "slideshowNotesSubfolders") writeLS(LS.slideshowNotesSubfolders, field.checked ? "1" : "0");
    else if (key === "slideshowKen") writeLS(LS.slideshowKen, field.checked ? "1" : "0");
    else if (key === "slideshowHover") writeLS(LS.slideshowHover, field.checked ? "1" : "0");
    else if (key === "slideshowEveryDays") writeLS(LS.slideshowEveryDays, field.value);
    else if (key === "slideshowTransition") writeLS(LS.slideshowTransition, field.value);
    else if (key === "searchEngine") writeLS(LS.searchEngine, field.value);
    else if (key === "dailyFolder") writeLS(LS.dailyFolder, field.value);
    else if (key === "dict") writeLS(LS.dict, field.value);
    else if (key === "weatherCity") writeLS(FEED_LS.weatherCity, field.value);
    else if (key === "weatherStyle") { writeLS(FEED_LS.weatherStyle, field.value); rerenderWeatherFromCache(); }
    else if (key === "rssUrl") writeLS(FEED_LS.rssUrl, field.value);
    else if (key === "rssOpenMode") writeLS(FEED_LS.rssOpenMode, field.value);
    else if (key === "rssImages") writeLS(FEED_LS.rssImages, field.value);
    else if (key === "marketSymbols") writeLS(FEED_LS.marketSymbols, field.value);
    else if (key === "marketView") { writeLS(FEED_LS.marketView, field.value); rerenderMarketFromCache(); }
    else if (key === "marketColorMode") { writeLS(FEED_LS.marketColorMode, field.value); rerenderMarketFromCache(); }
    else if (key === "marketQuery") { writeLS(FEED_LS.marketQuery, field.value); rerenderMarketFromCache(); }
    else if (key === "marketHoldings") { writeLS(FEED_LS.marketHoldings, field.value); rerenderMarketFromCache(); }
    else if (key === "tensionMode") { writeLS(FEED_LS.tensionMode, field.value); rerenderTensionFromCache(); }
    else if (key === "tensionShowExtra") { writeLS(FEED_LS.tensionShowExtra, field.checked ? "1" : "0"); rerenderTensionFromCache(); }
    else if (key === "heatMetric") { writeLS(LS.heatMetric, field.value); void loadHeatAdv(); }
    else if (key === "heatTint") {
        writeLS(LS.heatTint, field.value);
        applyHeatTint();
    }
    else if (key === "heatAttr") {
        writeLS(LS.heatAttr, field.value);
        if (heatAdvTimer != null) window.clearTimeout(heatAdvTimer);
        heatAdvTimer = window.setTimeout(() => { heatAdvTimer = null; void loadHeatAdv(); }, 450);
    }
    else if (key === "launchpadCols") {
        writeLS(LS.launchpadCols, field.value);
        const grid = document.querySelector("#syfe-extra-launchpad .syfe-extra-lp-grid") as HTMLElement | null;
        if (grid) grid.style.setProperty("--lp-cols", field.value);
    }
    else if (key === "icsUrl") writeLS(FEED_LS.icsUrl, field.value);
    else if (key === "gitRepo") writeLS(LS.gitRepo, field.value);
    else if (key === "gitMsg") writeLS(LS.gitMsg, field.value);
    else if (key === "webUrl") writeLS(LS.webUrl, field.value);
    else if (key === "webRefresh") { writeLS(LS.webRefresh, field.value); syncWebRefreshTimer(); }
    else if (key === "fileviewPath") writeLS(LS.fileviewPath, field.value);
    else if (key === "embedPath") {
        writeLS(LS.embedPath, field.value);
        if (embedEditingPath && embedEditingPath !== field.value.trim()) embedEditingPath = "";
    }
    else if (key === "embedSection") writeLS(LS.embedSection, field.value);
    else if (key === "embedShowHeading") writeLS(LS.embedShowHeading, field.checked ? "1" : "0");
    else if (key === "embedImgFit") { writeLS(LS.embedImgFit, field.value); void loadEmbed(); }
    else if (key === "embedImgAnchor") { writeLS(LS.embedImgAnchor, field.value); void loadEmbed(); }
    else if (key === "slideshowPath") writeLS(LS.slideshowPath, field.value);
    else if (key === "slideshowImages") writeLS(LS.slideshowImages, field.value);
    else if (key === "slideshowInterval") writeLS(LS.slideshowInterval, field.value);
    else if (key === "slideshowPlay") writeLS(LS.slideshowPlay, field.value);
    else if (key === "slideshowOrder") writeLS(LS.slideshowOrder, field.value);
    else if (key === "slideshowMode") {
        const rawMode = field.value;
        const mode = rawMode === "images" || rawMode === "notes" ? rawMode : "md";
        writeLS(LS.slideshowMode, mode);
        document.querySelectorAll<HTMLElement>("[data-slideshow-row]").forEach(row => {
            row.style.display = row.dataset.slideshowRow === mode ? "" : "none";
        });
    }
    else if (key === "datacoreLang") writeLS(LS.datacoreLang, field.value);
    else if (key === "datacoreQuery") writeLS(LS.datacoreQuery, field.value);
    else if (key === "datacorePageSize") writeLS(LS.datacorePageSize, field.value);
    else if (key === "dataviewLang") writeLS(LS.dataviewLang, field.value);
    else if (key === "dataviewQuery") writeLS(LS.dataviewQuery, field.value);
    else if (key === "pluginViewType") writeLS(LS.pluginViewType, field.value);
    else if (key === "pluginViewHideHeader") { writeLS(LS.pluginViewHideHeader, (field as HTMLInputElement).checked ? "1" : ""); if (document.querySelector("#syfe-extra-pluginview")) loadPluginView(); }
    else if (key === "leafView") { writeLS(LS.leafView, field.value); if (document.querySelector("#syfe-extra-leaf")) void loadLeafView(); }
    else if (key === "leafFile") writeLS(LS.leafFile, field.value);
    else if (key === "leafHideHeader") { writeLS(LS.leafHideHeader, (field as HTMLInputElement).checked ? "1" : ""); if (document.querySelector("#syfe-extra-leaf")) void loadLeafView(); }
    return true;
}

export function handleHearthExtraKeydown(e: KeyboardEvent, plugin?: any): boolean {
    const target = e.target as HTMLElement | null;
    if (e.key !== "Enter") return false;
    if (target?.matches?.("[data-extra-field='search'], [data-extra-field='searchbar']")) {
        e.preventDefault();
        const input = target as HTMLInputElement;
        const raw = (input.value || "").trim();
        const isBar = target.matches("[data-extra-field='searchbar']");
        if (isBar) writeLS(LS.searchbarQuery, raw);
        if (raw.startsWith(">") && plugin) {
            const q = raw.slice(1).trim();
            const cmdList = listPluginCommands(plugin);
            const matched = q ? rankCommands(cmdList, q) : cmdList;
            if (matched[0]) {
                void Promise.resolve(runPluginCommand(plugin, matched[0].langKey)).then(ok => {
                    if (!ok) showMessage(`命令「${matched[0].name}」不可执行`, 3000, "error");
                });
                return true;
            }
        }
        if (isBar && searchbarDebounceTimer != null) {
            window.clearTimeout(searchbarDebounceTimer);
            searchbarDebounceTimer = null;
        }
        void runSearch(plugin, input.closest(".syfe-start__dash-card, .syfe-dash-embed"));
        return true;
    }
    if (target?.matches?.("[data-extra-field='dict']")) {
        e.preventDefault();
        void handleDictLookup();
        return true;
    }
    if (target?.matches?.("[data-extra-field='weatherCity']")) {
        e.preventDefault();
        void refreshWeather();
        return true;
    }
    if (target?.matches?.("[data-extra-field='rssUrl']")) {
        e.preventDefault();
        void refreshRss();
        return true;
    }
    if (target?.matches?.("[data-extra-field='icsUrl']")) {
        e.preventDefault();
        void refreshIcs();
        return true;
    }
    if (target?.matches?.("[data-extra-field='embedPath']") || target?.matches?.("[data-extra-field='embedSection']")) {
        e.preventDefault();
        void loadEmbed();
        return true;
    }
    if (target?.matches?.("[data-operon-input]")) {
        e.preventDefault();
        operonAddTask(plugin);
        return true;
    }
    if (target?.matches?.("[data-extra-field='leafFile']")) {
        e.preventDefault();
        void loadLeafView();
        return true;
    }
    if (target?.matches?.("[data-extra-field='recentTitleProp'], [data-extra-field='recentCount']")) {
        e.preventDefault();
        if (recentReloadTimer != null) {
            window.clearTimeout(recentReloadTimer);
            recentReloadTimer = null;
        }
        void loadRecent();
        return true;
    }
    if (target?.matches?.("[data-extra-field='datacoreQuery']") && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void runDatacoreCard(plugin);
        return true;
    }
    if (target?.matches?.("[data-extra-field='dataviewQuery']") && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void runDataviewCard(plugin);
        return true;
    }
    return false;
}

function operonAddTask(plugin: any): void {
    const input = document.querySelector("[data-operon-input]") as HTMLInputElement | null;
    const raw = (input?.value || "").trim();
    if (!raw) return;
    if (!plugin) {
        showMessage("规划器服务不可用", 2500, "error");
        return;
    }
    try {
        const parsed = parseTaskQuickText(raw, todayKey());
        const patch: any = {title: parsed.title};
        if (parsed.explicitDue || parsed.scheduledTime || parsed.recur) patch.due = parsed.due;
        if (parsed.priority) patch.priority = parsed.priority;
        if (parsed.recur) patch.recur = parsed.recur;
        if (parsed.tags?.length) patch.tags = parsed.tags;
        if (parsed.scheduledTime) {
            patch.dueTime = parsed.scheduledTime;
            patch.scheduledTime = parsed.scheduledTime;
        }
        if (parsed.estimatedMinutes) patch.estimatedMinutes = parsed.estimatedMinutes;
        addTask(plugin, patch);
        if (input) input.value = "";
        rerenderOperon();
    } catch (e) {
        showMessage(`新建任务失败：${(e as Error)?.message || e}`, 3000, "error");
    }
}

// Folder 卡片文件/文件夹行与面包屑的右键菜单（对应 Hearth 3.5 explorer 菜单）：
// 有对应思源文档的节点复用 showDocMenu（打开/新建子文档/复制/导出/导入/重命名/移动/删除/固定/收藏），
// 文件夹节点额外提供「进入文件夹」；无底层文档的虚拟路径至少提供进入。
export function handleHearthExtraContextMenu(e: MouseEvent, plugin: any): boolean {
    const target = e.target as HTMLElement | null;
    const row = target?.closest?.(".syfe-folder-file, .syfe-folder-row, .syfe-folder-crumb") as HTMLElement | null;
    if (!row) return false;
    const isFolder = !row.classList.contains("syfe-folder-file");
    const docId = row.dataset.docId || row.dataset.folderDocId || "";
    const folderPath = row.dataset.folder || "";
    if (!docId && !folderPath) return false;
    e.preventDefault();
    e.stopPropagation();
    const name = row.dataset.folderName || row.getAttribute("title") || (row.textContent || "").replace(/^📁\s*/, "").trim();
    const enter = () => { writeLS(LS.folderPath, folderPath); void loadFolders(); };
    if (docId) {
        showDocMenu({
            x: e.clientX,
            y: e.clientY,
            plugin,
            docId,
            name,
            extra: isFolder ? [{icon: "iconFolder", label: "进入文件夹", click: enter}] : undefined,
            onAfter: () => { void loadFolders(); },
        });
    } else if (isFolder) {
        const menu = new Menu();
        menu.addItem({icon: "iconFolder", label: "进入文件夹", click: enter});
        menu.open({x: e.clientX, y: e.clientY});
    }
    return true;
}

export function handleHearthExtraClick(e: MouseEvent, plugin: any): boolean {
    if (handleMusicCardClick(e, plugin)) return true;
    const el = (e.target as HTMLElement)?.closest?.("[data-extra-action]") as HTMLElement | null;
    if (!el) return false;
    const action = el.dataset.extraAction || "";
    if (action === "bases-run") {
        const card = el.closest(".syfe-start__dash-card, .syfe-dash-embed");
        const input = card?.querySelector('[data-extra-field="basesPath"]') as HTMLInputElement | null;
        if (input) writeLS(LS.basesPath, input.value.trim());
        writeLS(LS.basesView, "");
        void loadBases();
        return true;
    }
    if (action === "bases-view") {
        writeLS(LS.basesView, el.dataset.view || "");
        void loadBases();
        return true;
    }
    if (action === "open-doc-path") {
        const path = el.dataset.path || "";
        if (path) void plugin?.openFile?.(path);
        return true;
    }
    if (action === "tasknotes-toggle") {
        const path = el.dataset.path || "";
        if (!path) return true;
        void toggleTaskNote(path).then(done => {
            showMessage(done ? "已标记完成" : "已恢复待办", 1600, "info");
            void loadTaskNotes();
        }).catch(e => showMessage(`更新任务笔记失败：${(e as Error)?.message || e}`, 3000, "error"));
        return true;
    }
    if (action === "recorder-toggle") {
        void toggleRecorder();
        return true;
    }
    if (action === "recorder-open") {
        const path = el.dataset.path || "";
        if (path) void plugin?.openFile?.(path);
        return true;
    }
    if (action === "recorder-delete") {
        const idx = Number(el.dataset.idx);
        const list = readRecordings();
        if (Number.isFinite(idx) && idx >= 0 && idx < list.length) {
            list.splice(idx, 1);
            writeJSON(LS.recordings, list);
            paintRecorder();
        }
        return true;
    }
    if (action.startsWith("git-") && action !== "git-refresh") { void runGitAction(action, el); return true; }
    if (action === "open-url") {
        const url = el.dataset.url || "";
        if (!url) return true;
        try {
            if (typeof plugin?.openUrl === "function") plugin.openUrl(url);
            else window.open(url, "_blank", "noopener");
        } catch {
            window.open(url, "_blank", "noopener");
        }
        return true;
    }
    if (action === "graph-open") {
        const id = el.dataset.docId || "";
        if (id) void openSiyuanDoc(id, plugin?.app);
        return true;
    }
    if (action === "graph-refresh") {
        void loadGraphCard();
        return true;
    }
    if (action === "taskchute-task") {
        const id = el.dataset.taskId || "";
        const task = getTasks().find(t => t.id === id);
        if (task) openTaskDialog(plugin, task, () => loadTaskChuteCards());
        return true;
    }
    if (action === "folder-open") {
        const id = el.dataset.docId || "";
        if (id) void openSiyuanDoc(id, plugin?.app);
        return true;
    }
    if (action === "folder-enter") {
        writeLS(LS.folderPath, el.dataset.folder || "");
        void loadFolders();
        return true;
    }
    if (action === "folder-explorer-open") {
        void (async () => {
            let box = "";
            const folder = String(readLS(LS.folderPath, "") || "").replace(/'/g, "''");
            try {
                const rows = folder
                    ? await querySQL(`SELECT box FROM blocks WHERE type = 'd' AND hpath LIKE '${folder}/%' LIMIT 1`)
                    : [];
                box = String(rows?.[0]?.box || "");
                if (!box) {
                    const any = await querySQL("SELECT box FROM blocks WHERE type = 'd' LIMIT 1");
                    box = String(any?.[0]?.box || "");
                }
            } catch {
                box = "";
            }
            try {
                await revealInSystemExplorer(box ? `/data/${box}` : "/data", true);
            } catch (e) {
                showMessage(`无法打开系统资源管理器：${(e as Error)?.message || e}`, 3000, "error");
            }
        })();
        return true;
    }
    if (action === "folder-browser-open") {
        const card = el.closest(".syfe-start__dash-card") as HTMLElement | null;
        const sel = card?.querySelector('[data-extra-field="folderOpenMode"]') as HTMLSelectElement | null;
        const mode = sel?.value === "tab" ? "tab" : "dialog";
        openFolderBrowser(plugin, readLS(LS.folderPath, ""), {openIn: mode});
        return true;
    }
    if (action === "searchbar-type") {
        const root = el.closest(".syfe-extra-searchbar") as HTMLElement | null;
        const nextType = el.dataset.type || "all";
        writeLS(LS.searchbarType, nextType);
        if (root) {
            root.querySelectorAll<HTMLElement>("[data-extra-action='searchbar-type']").forEach(btn => {
                btn.classList.toggle("is-active", (btn.dataset.type || "all") === nextType);
            });
            rerunSearchbar(root);
        }
        return true;
    }
    if (action === "searchbar-web") {
        const root = el.closest(".syfe-extra-searchbar");
        const input = root?.querySelector("[data-extra-field='searchbar']") as HTMLInputElement | null;
        const raw = (input?.value || "").trim();
        if (!raw) {
            showMessage("请先输入要搜索的关键词", 2000, "info");
            return true;
        }
        const kw = fillSearchQueryVariables(raw) || raw;
        const engineId = readLS(LS.searchEngine, "bing");
        const engine = SEARCH_ENGINES.find(e => e.id === engineId) || SEARCH_ENGINES[0];
        const url = engine.url + encodeURIComponent(kw);
        try {
            if (typeof plugin?.openUrl === "function") plugin.openUrl(url);
            else window.open(url, "_blank", "noopener");
        } catch {
            window.open(url, "_blank", "noopener");
        }
        return true;
    }
    if (action === "searchbar-new-note") {
        const root = el.closest(".syfe-extra-searchbar");
        const input = root?.querySelector("[data-extra-field='searchbar']") as HTMLInputElement | null;
        const queryText = (input?.value || "").trim();
        const isFilterQuery = !queryText || /^[#>\-]/.test(queryText) || /^[A-Za-z_][\w-]*:/.test(queryText) || /^[a-z]+:\/\//i.test(queryText);
        if (queryText && !isFilterQuery) {
            const title = sanitizeFilename(queryText.replace(/[\\/:*?"<>|]/g, " "));
            void openQuickAddDialog(plugin, {mode: "new", title});
            return true;
        }
        runLangKey(plugin, "openQuickAdd");
        return true;
    }
    if (action === "search-run") {
        void runSearch(plugin, el.closest(".syfe-start__dash-card, .syfe-dash-embed"));
        return true;
    }
    if (action === "search-insert-var") {
        const scope = el.closest(".syfe-start__dash-card, .syfe-dash-embed") || document;
        const input = scope.querySelector("[data-extra-field='search']") as HTMLInputElement | null;
        const token = el.dataset.var || "";
        if (input && token) {
            const start = input.selectionStart ?? input.value.length;
            const end = input.selectionEnd ?? input.value.length;
            input.value = input.value.slice(0, start) + token + input.value.slice(end);
            writeLS(LS.search, input.value);
            input.focus();
            const pos = start + token.length;
            try {
                input.setSelectionRange(pos, pos);
            } catch {
                // ignore
            }
        }
        return true;
    }
    if (action === "instant-copy") {
        const text = el.dataset.value || "";
        if (!text) return true;
        const fallback = () => {
            try {
                const ta = document.createElement("textarea");
                ta.value = text;
                ta.style.position = "fixed";
                ta.style.opacity = "0";
                document.body.appendChild(ta);
                ta.select();
                const ok = document.execCommand("copy");
                ta.remove();
                showMessage(ok ? "已复制" : "复制失败", 1800, ok ? "info" : "error");
            } catch {
                showMessage("复制失败", 1800, "error");
            }
        };
        try {
            if (navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(text).then(() => showMessage("已复制", 1800, "info")).catch(fallback);
            } else fallback();
        } catch {
            fallback();
        }
        return true;
    }
    if (action === "recent-type") {
        const type = el.dataset.type || "";
        if (!type) return true;
        const cur = recentSelectedTypes();
        let next: string[];
        if (cur.length === 0) next = [type];
        else if (cur.includes(type)) next = cur.filter(x => x !== type);
        else next = [...cur, type];
        writeLS(LS.recentTypes, next.length ? JSON.stringify(next) : "");
        paintRecentTypeChips();
        void loadRecent();
        return true;
    }
    if (action === "recent-open") {
        const kind = el.dataset.recentKind || "";
        if (kind === "doc") {
            const id = el.dataset.recentId || "";
            if (id) void openSiyuanDoc(id, plugin?.app);
        } else {
            const path = el.dataset.recentPath || "";
            if (path) {
                try {
                    void plugin?.openFile?.(path);
                } catch (err) {
                    showMessage(`打开失败：${(err as Error)?.message || err}`, 3000, "error");
                }
            }
        }
        return true;
    }
    if (action === "recent-refresh") {
        void loadRecent();
        return true;
    }
    if (action === "bigcd-cycle") {
        bigCdCycle = (bigCdCycle + 1) % BIGCD_FORMATS.length;
        refreshBigCountdownDom();
        return true;
    }
    if (action === "search-type") {
        const scope = el.closest(".syfe-start__dash-card, .syfe-dash-embed");
        const root = scope || document;
        const nextType = el.dataset.type || "all";
        const strict = readLS(LS.searchStrict, "0") === "1";
        if (strict) {
            const off = new Set(readLS(LS.searchOffTypes, "").split(",").filter(Boolean));
            if (nextType === "all") {
                off.clear();
            } else if (off.has(nextType)) {
                off.delete(nextType);
            } else {
                off.add(nextType);
            }
            writeLS(LS.searchOffTypes, Array.from(off).join(","));
            const allOn = SEARCH_TYPES.every(t => t.id === "all" || !off.has(t.id));
            root.querySelectorAll<HTMLElement>("[data-extra-action='search-type']").forEach(btn => {
                const id = btn.dataset.type || "";
                btn.classList.toggle("is-active", id === "all" ? allOn : id !== "all" && !off.has(id));
            });
        } else {
            writeLS(LS.searchType, nextType);
            root.querySelectorAll("[data-extra-action='search-type']").forEach(btn => {
                btn.classList.toggle("is-active", (btn as HTMLElement).dataset.type === nextType);
            });
        }
        void runSearch(plugin, scope);
        return true;
    }
    if (action === "search-command") {
        const langKey = el.dataset.cmd || "";
        if (!langKey || !plugin) return true;
        void Promise.resolve(runPluginCommand(plugin, langKey)).then(ok => {
            if (!ok) showMessage("命令不可执行", 3000, "error");
        });
        return true;
    }
    if (action === "search-web") {
        const scope = el.closest(".syfe-start__dash-card, .syfe-dash-embed") || document;
        const input = scope.querySelector("[data-extra-field='search']") as HTMLInputElement | null;
        const raw = (input?.value || "").trim();
        if (!raw) {
            showMessage("请先输入要搜索的关键词", 2000, "info");
            return true;
        }
        const kw = fillSearchQueryVariables(raw) || raw;
        const sel = scope.querySelector("[data-extra-field='searchEngine']") as HTMLSelectElement | null;
        const engineId = sel?.value || readLS(LS.searchEngine, "bing");
        const engine = SEARCH_ENGINES.find(e => e.id === engineId) || SEARCH_ENGINES[0];
        const url = engine.url + encodeURIComponent(kw);
        try {
            if (typeof plugin?.openUrl === "function") plugin.openUrl(url);
            else window.open(url, "_blank", "noopener");
        } catch {
            window.open(url, "_blank", "noopener");
        }
        return true;
    }
    if (action === "daily-open") {
        const path = defaultDailyPath();
        void openOrCreateFile(plugin, path, todayKey()).catch(err => showMessage(`打开今日笔记失败：${(err as Error).message}`, 4000, "error"));
        return true;
    }
    if (action === "periodic-open") {
        const rawKind = el.dataset.kind || "";
        const kind: PeriodicKind = rawKind === "month" || rawKind === "quarter" || rawKind === "year" ? rawKind : "week";
        const path = periodicPath(kind);
        void openOrCreateFile(plugin, path, periodicTitle(kind)).catch(err => showMessage(`打开周期笔记失败：${(err as Error).message}`, 4000, "error"));
        return true;
    }
    if (action === "open-srs") {
        runLangKey(plugin, "openSpacedRepetition");
        return true;
    }
    if (action === "git-refresh") {
        setHTML("syfe-extra-git", `<div class="syfe-start__dash-empty">检测 Git 仓库…</div>`);
        void loadGit();
        return true;
    }
    if (action === "dict-lookup") {
        void handleDictLookup();
        return true;
    }
    if (action === "weather-refresh") {
        void refreshWeather();
        return true;
    }
    if (action === "rss-refresh") {
        void refreshRss();
        return true;
    }
    if (action === "rss-refresh-all") {
        void refreshAllRss();
        return true;
    }
    if (action === "rss-open-reader") {
        openRssReader(plugin);
        return true;
    }
    if (action === "rss-select-feed") {
        const feedId = el.dataset.feedId || "";
        if (feedId) selectRssFeed(feedId);
        return true;
    }
    if (action === "rss-remove-feed") {
        const feedId = el.dataset.feedId || "";
        if (feedId) removeRssFeed(feedId);
        return true;
    }
    if (action === "rss-note-template") {
        openRssNoteTemplateDialog(plugin);
        return true;
    }
    if (action === "rss-open") {
        const id = el.dataset.rssId || "";
        if (id) openRssEntry(plugin, id);
        return true;
    }
    if (action === "rss-toggle-unread") {
        toggleRssUnreadOnly();
        return true;
    }
    if (action === "rss-mark-all") {
        markAllRssRead();
        return true;
    }
    if (action === "market-refresh") {
        void refreshMarket();
        return true;
    }
    if (action === "ics-refresh") {
        void refreshIcs();
        return true;
    }
    if (action === "tension-refresh") {
        void refreshTension();
        return true;
    }
    if (action === "tension-open") {
        window.open("https://kite.kagi.com/?view=chaos", "_blank");
        return true;
    }
    if (action === "jira-settings") {
        openJiraSettingsDialog();
        return true;
    }
    if (action === "jira-refresh") {
        void refreshJira(true);
        return true;
    }
    if (action === "heatadv-load") {
        void loadHeatAdv();
        return true;
    }
    if (action === "heatadv-tint-reset") {
        try { localStorage.removeItem(LS.heatTint); } catch { /* ignore */ }
        const picker = document.querySelector("[data-extra-field='heatTint']") as HTMLInputElement | null;
        if (picker) picker.value = "#3478f6";
        applyHeatTint();
        showMessage("已恢复跟随主题色", 1800, "info");
        return true;
    }
    if (action === "web-load") {
        const input = document.querySelector("[data-extra-field='webUrl']") as HTMLInputElement | null;
        let url = (input?.value || "").trim();
        if (!url) {
            setHTML("syfe-extra-web", `<div class="syfe-start__dash-empty">请先输入网址</div>`);
            return true;
        }
        if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
        writeLS(LS.webUrl, url);
        if (input) input.value = url;
        setHTML("syfe-extra-web", webFrameHTML(url, "请先输入网址"));
        syncWebRefreshTimer();
        return true;
    }
    if (action === "fileview-load") {
        void loadFileView();
        return true;
    }
    if (action === "fileview-open") {
        const path = readLS(LS.fileviewPath).trim();
        if (path) {
            try {
                plugin?.openFile?.(path);
            } catch (err) {
                showMessage(`打开失败：${(err as Error).message}`, 3000, "error");
            }
        }
        return true;
    }
    if (action === "slideshow-start") {
        void startSlideshow();
        return true;
    }
    if (action === "launchpad-add-toggle") {
        const form = document.getElementById("syfe-extra-lp-form") as HTMLElement | null;
        const isOpen = !!form && !form.hidden;
        if (!isOpen) {
            launchpadEditingId = "";
            rerenderLaunchpadCard(plugin);
            const f2 = document.getElementById("syfe-extra-lp-form") as HTMLElement | null;
            if (f2) {
                f2.hidden = false;
                const btn = document.querySelector("#syfe-extra-launchpad [data-extra-action=launchpad-add-toggle]");
                if (btn) btn.textContent = "收起表单";
                const labelInput = f2.querySelector("[data-extra-field=lpLabel]") as HTMLInputElement | null;
                labelInput?.focus();
            }
        } else {
            launchpadEditingId = "";
            form.hidden = true;
            const btn = document.querySelector("#syfe-extra-launchpad [data-extra-action=launchpad-add-toggle]");
            if (btn) btn.textContent = "＋ 添加入口";
        }
        return true;
    }
    if (action === "launchpad-cancel") {
        launchpadEditingId = "";
        rerenderLaunchpadCard(plugin);
        return true;
    }
    if (action === "launchpad-edit") {
        const id = el.dataset.id || "";
        if (id) {
            launchpadEditingId = id;
            rerenderLaunchpadCard(plugin);
        }
        return true;
    }
    if (action === "launchpad-delete") {
        const id = el.dataset.id || "";
        if (id) {
            writeLaunchpadItems(readLaunchpadItems().filter(it => it.id !== id));
            if (launchpadEditingId === id) launchpadEditingId = "";
            rerenderLaunchpadCard(plugin);
        }
        return true;
    }
    if (action === "launchpad-save") {
        const root = document.getElementById("syfe-extra-lp-form");
        if (!root) return true;
        const val = (name: string) => {
            const f = root.querySelector(`[data-extra-field="${name}"]`) as HTMLInputElement | HTMLSelectElement | null;
            return (f?.value || "").trim();
        };
        const value = val("lpValue");
        if (!value) {
            showMessage("请填写入口目标（URL / 笔记路径 / 命令 / 文件夹）", 2500, "info");
            return true;
        }
        const items = readLaunchpadItems();
        const prev = launchpadEditingId ? items.find(it => it.id === launchpadEditingId) : undefined;
        const kind = (["link", "note", "command", "folder"].includes(val("lpKind")) ? val("lpKind") : "link") as LaunchpadKind;
        let label = val("lpLabel");
        if (!label && kind === "command") {
            const cmd = listPluginCommands(plugin).find(c => c.langKey === value);
            if (cmd) label = cmd.name;
        }
        const item: LaunchpadItem = {
            id: prev?.id || `lp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            label: label || value,
            kind,
            value,
            color: LAUNCHPAD_COLORS.some(([c]) => c === val("lpColor")) ? val("lpColor") : "default",
            colSpan: Math.max(1, Math.min(4, Number(val("lpColSpan")) || 1)),
            rowSpan: Math.max(1, Math.min(2, Number(val("lpRowSpan")) || 1)),
        };
        if (prev) Object.assign(prev, item);
        else items.push(item);
        writeLaunchpadItems(items);
        launchpadEditingId = "";
        rerenderLaunchpadCard(plugin);
        showMessage(prev ? "已保存快捷入口" : "已添加快捷入口", 1600, "info");
        return true;
    }
    if (action === "launchpad-run") {
        const id = el.dataset.id || "";
        const item = readLaunchpadItems().find(it => it.id === id);
        if (!item) return true;
        try {
            if (item.kind === "link") {
                let url = item.value;
                if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
                if (typeof plugin?.openUrl === "function") plugin.openUrl(url);
                else window.open(url, "_blank", "noopener");
            } else if (item.kind === "command") {
                void Promise.resolve(runPluginCommand(plugin, item.value)).then(ok => {
                    if (!ok) showMessage(`命令「${item.label}」不可执行`, 3000, "error");
                });
            } else {
                if (typeof plugin?.openFile === "function") plugin.openFile(item.value);
                else showMessage(`无法打开：${item.value}`, 2500, "error");
            }
        } catch (err) {
            showMessage(`打开失败：${(err as Error)?.message || err}`, 3000, "error");
        }
        return true;
    }
    if (action === "embed-load") {
        embedEditingPath = "";
        void loadEmbed();
        return true;
    }
    if (action === "embed-view-zoom-in" || action === "embed-view-zoom-out" || action === "embed-view-reset") {
        const host = document.getElementById("syfe-extra-embed");
        if (host) adjustEmbedView(host, action);
        return true;
    }
    if (action === "embed-zoom-out" || action === "embed-zoom-in" || action === "embed-zoom-reset") {
        const cur = embedZoom();
        const next = action === "embed-zoom-reset" ? 100 : Math.max(70, Math.min(160, cur + (action === "embed-zoom-in" ? 10 : -10)));
        writeLS(LS.embedZoom, String(next));
        void loadEmbed();
        return true;
    }
    if (action === "embed-edit-toggle") {
        const raw = (readLS(LS.embedPath) || "").trim();
        if (!raw) {
            showMessage("请先填写要嵌入的笔记路径", 2000, "info");
            return true;
        }
        embedEditingPath = embedEditingPath === raw ? "" : raw;
        void loadEmbed();
        return true;
    }
    if (action === "embed-edit-cancel") {
        embedEditingPath = "";
        void loadEmbed();
        return true;
    }
    if (action === "embed-edit-save") {
        const raw = (readLS(LS.embedPath) || "").trim();
        const editor = document.getElementById("syfe-extra-embed-editor") as HTMLTextAreaElement | null;
        if (!raw || !editor) return true;
        void (async () => {
            try {
                await writeFile(toKernelPath(raw), editor.value);
                embedEditingPath = "";
                showMessage("已保存嵌入笔记", 1800, "info");
                await loadEmbed();
            } catch (err) {
                showMessage(`保存失败：${(err as Error)?.message || err}`, 3500, "error");
            }
        })();
        return true;
    }
    if (action === "embed-open") {
        const input = document.querySelector("[data-extra-field='embedPath']") as HTMLInputElement | null;
        const raw = (input?.value || readLS(LS.embedPath) || "").trim();
        if (raw) {
            const hashAt = raw.indexOf("#");
            const openRaw = hashAt > 0 && /\.(md|markdown)$/i.test(raw.slice(0, hashAt)) ? raw.slice(0, hashAt) : raw;
            const path = toKernelPath(openRaw);
            try {
                plugin?.openFile?.(path);
            } catch (err) {
                showMessage(`打开失败：${(err as Error).message}`, 3000, "error");
            }
        }
        return true;
    }
    if (action === "tpl-run") {
        void runTemplateButton(plugin, Number(el.dataset.idx));
        return true;
    }
    if (action === "tpl-buttons-edit") {
        void openTemplateButtonsDialog(plugin);
        return true;
    }
    if (action === "open-templates") {
        runLangKey(plugin, "openTemplates");
        return true;
    }
    if (action === "open-quickadd") {
        const card = el.closest(".syfe-start__dash-card, .syfe-dash-embed");
        const searchField = (card?.querySelector("[data-extra-field='search']") || card?.querySelector("[data-extra-field='searchbar']")) as HTMLInputElement | null;
        const queryText = (searchField?.value || "").trim();
        const isFilterQuery = !queryText || /^[#>\-]/.test(queryText) || /^[A-Za-z_][\w-]*:/.test(queryText) || /^[a-z]+:\/\//i.test(queryText);
        if (queryText && !isFilterQuery) {
            const title = sanitizeFilename(queryText.replace(/[\\/:*?"<>|]/g, " "));
            void openQuickAddDialog(plugin, {mode: "new", title});
            return true;
        }
        runLangKey(plugin, "openQuickAdd");
        return true;
    }
    if (action === "open-command") {
        runLangKey(plugin, "openCommandPalette");
        return true;
    }
    if (action === "pet-pet") {
        const st = petState();
        const today = todayKey();
        if (st.pettedDay !== today) { st.pettedDay = today; st.pettedToday = 0; }
        st.lastPetted = Date.now();
        st.pets += 1;
        st.pettedToday = (st.pettedToday || 0) + 1;
        writeJSON(LS.pet, st);
        const g0 = petGrowthState();
        const before = petLevelFromXp(g0.xp);
        const g = addPetPetted(readJSON(LS.petGrowth, null), 1);
        const extra = unlockPetAchievements(g);
        savePetGrowth(g);
        const after = petLevelFromXp(g.xp);
        const cfg = petCfg();
        if (after > before) showMessage(`${cfg.name || PET_SPECIES_LABELS[cfg.species]} 升到了 Lv.${after}！`, 2500, "info");
        else if (extra.length) showMessage(`解锁成就：${extra.map(id => PET_ACHIEVEMENTS.find(a => a.id === id)?.title || id).join("、")}`, 2500, "info");
                allById("syfe-extra-pet").forEach(el => { el.outerHTML = petHTML(); });
        return true;
    }
    if (action === "pet-config") {
        openPetConfigDialog();
        return true;
    }
    if (action === "pet-house") {
        openPetHouseDialog();
        return true;
    }
    if (action === "datacore-run") {
        void runDatacoreCard(plugin);
        return true;
    }
    if (action === "dataview-run") {
        void runDataviewCard(plugin);
        return true;
    }
    if (action === "pluginview-refresh") {
        const sel = document.querySelector("[data-extra-field='pluginViewType']") as HTMLSelectElement | null;
        if (sel) writeLS(LS.pluginViewType, sel.value);
        loadPluginView();
        return true;
    }
    if (action === "pluginview-open") {
        const sel = document.querySelector("[data-extra-field='pluginViewType']") as HTMLSelectElement | null;
        const type = (sel?.value || readLS(LS.pluginViewType, "") || "").trim();
        if (type) {
            writeLS(LS.pluginViewType, type);
            const item = document.querySelector(`.dock__item[data-type="${CSS.escape(type)}"]`) as HTMLElement | null;
            if (item) item.click();
            else showMessage(`未找到 Dock 项：${type}`, 2500, "error");
        }
        return true;
    }
    if (action === "datacore-open") {
        const path = el.dataset.path || "";
        const line = Number(el.dataset.line) || 0;
        if (path) {
            try {
                if (line && typeof plugin?.openFileAtLine === "function") plugin.openFileAtLine(path, line);
                else void plugin?.openFile?.(path);
            } catch (err) {
                showMessage(`打开失败：${(err as Error)?.message || err}`, 3000, "error");
            }
        }
        return true;
    }
    if (action === "operon-tab") {
        const tab = el.dataset.tab || "todo";
        writeLS(LS.operonTab, tab);
        const root = document.getElementById("syfe-extra-operon");
        if (root) root.dataset.tab = tab;
        rerenderOperon();
        return true;
    }
    if (action === "operon-add") {
        operonAddTask(plugin);
        return true;
    }
    if (action === "operon-open") {
        const id = el.dataset.taskId || "";
        const task = getTasks().find(t => t.id === id);
        if (task && plugin) {
            openTaskDialog(plugin, task, () => rerenderOperon());
        }
        return true;
    }
    if (action === "operon-toggle") {
        const id = el.dataset.taskId || "";
        const task = getTasks().find(t => t.id === id);
        if (task && plugin) {
            try {
                if (task.status === "done") setTaskStatus(plugin, id, "todo");
                else {
                    if (isTaskBlockedOf(task) && !window.confirm(`「${task.title}」依赖的任务尚未完成，仍要标记完成吗？`)) return true;
                    completeTask(plugin, id, true);
                }
                rerenderOperon();
            } catch (e) {
                showMessage(`更新任务失败：${(e as Error)?.message || e}`, 3000, "error");
            }
        }
        return true;
    }
    if (action === "operon-log-del") {
        const logId = el.dataset.logId || "";
        if (logId && plugin) {
            try {
                deleteTimeLog(plugin, logId);
                rerenderOperon();
            } catch (e) {
                showMessage(`删除时间记录失败：${(e as Error)?.message || e}`, 3000, "error");
            }
        }
        return true;
    }
    if (action === "operon-move") {
        const id = el.dataset.taskId || "";
        const status = el.dataset.status;
        if (id && status && ["todo", "doing", "done"].includes(status) && plugin) {
            try {
                setTaskStatus(plugin, id, status as any);
                rerenderOperon();
            } catch (e) {
                showMessage(`移动任务失败：${(e as Error)?.message || e}`, 3000, "error");
            }
        }
        return true;
    }
    if (action === "operon-timer-toggle") {
        const snap = timerSnapshot();
        if (snap.running) pauseTimer();
        else startTimer();
        rerenderOperon();
        return true;
    }
    if (action === "operon-timer-reset") {
        resetTimer();
        rerenderOperon();
        return true;
    }
    if (action === "operon-timer-stop") {
        stopAndRecord();
        rerenderOperon();
        return true;
    }
    if (action === "operon-bind") {
        const sel = document.querySelector("#syfe-operon-task-select") as HTMLSelectElement | null;
        if (sel?.value) {
            bindTimerTarget({taskId: sel.value});
            rerenderOperon();
        }
        return true;
    }
    if (action === "operon-planner") {
        runLangKey(plugin, "openPlanner");
        return true;
    }
    if (action === "operon-ask") {
        if (plugin?.openPlannerAskDialog) plugin.openPlannerAskDialog();
        else openPlannerAskDialog(plugin);
        return true;
    }
    if (action === "leaf-refresh") {
        void loadLeafView();
        return true;
    }
    if (action === "leaf-open") {
        const path = el.dataset.path || "";
        const line = Number(el.dataset.line) || 0;
        if (path) {
            try {
                if (line && typeof plugin?.openFileAtLine === "function") plugin.openFileAtLine(path, line);
                else void plugin?.openFile?.(path);
            } catch (err) {
                showMessage(`打开失败：${(err as Error)?.message || err}`, 3000, "error");
            }
        }
        return true;
    }
    return false;
}
// —— Hearth Jira 待办卡 ——

let jiraBusy = false;

function jiraRowHTML(issue: JiraIssue): string {
    const cat = issue.statusCategory === "done" ? " is-done" : issue.statusCategory === "indeterminate" ? " is-doing" : "";
    return `<div class="syfe-start__dash-row syfe-extra-jira-row" data-extra-action="open-url" data-url="${escAttr(issue.url)}" title="${escAttr(`${issue.key} · ${issue.summary}`)}">
        <span class="syfe-extra-jira-key">${esc(issue.key)}</span>
        <span class="syfe-start__dash-doc syfe-extra-jira-summary">${esc(issue.summary || "(无标题)")}</span>
        ${issue.status ? `<span class="syfe-extra-jira-status${cat}">${esc(issue.status)}</span>` : ""}
    </div>`;
}

function jiraListHTML(issues: JiraIssue[]): string {
    if (!issues.length) return `<div class="syfe-start__dash-empty">当前 JQL 没有匹配的 Jira 事项</div>`;
    return `<div class="syfe-extra-jira-list">${issues.slice(0, 20).map(jiraRowHTML).join("")}</div>`;
}

function jiraCardInnerHTML(): string {
    const cfg = loadJiraConfig();
    if (!jiraConfigured(cfg)) {
        return `<div id="syfe-extra-jira" class="syfe-extra-jira">
            <div class="syfe-start__dash-empty">尚未配置 Jira：填写站点地址、账号与 Token 后显示待办事项</div>
            <button class="b3-button b3-button--outline syfe-extra-jira-btn" data-extra-action="jira-settings">配置 Jira</button>
        </div>`;
    }
    const cache = loadJiraCache();
    return `<div id="syfe-extra-jira" class="syfe-extra-jira">
        <div class="syfe-extra-jira-head">
            <span class="syfe-start__dash-time">JQL · ${esc(cfg.jql.length > 48 ? cfg.jql.slice(0, 48) + "…" : cfg.jql)}</span>
            <span class="fn__flex-1"></span>
            <button class="syfe-extra-jira-link" data-extra-action="jira-refresh" title="刷新 Jira 待办">刷新</button>
            <button class="syfe-extra-jira-link" data-extra-action="jira-settings" title="修改 Jira 配置">设置</button>
        </div>
        <div id="syfe-extra-jira-list">${cache ? jiraListHTML(cache.issues) : `<div class="syfe-start__dash-empty">正在读取 Jira…</div>`}</div>
    </div>`;
}

async function refreshJira(force: boolean): Promise<void> {
    const cfg = loadJiraConfig();
    if (!jiraConfigured(cfg)) {
        const root = document.getElementById("syfe-extra-jira");
        if (root) root.outerHTML = jiraCardInnerHTML();
        return;
    }
    const cache = loadJiraCache();
    if (!force && cache && Date.now() - cache.time < 5 * 60 * 1000) {
        setHTML("syfe-extra-jira-list", jiraListHTML(cache.issues));
        return;
    }
    if (jiraBusy) return;
    jiraBusy = true;
    setHTML("syfe-extra-jira-list", `<div class="syfe-start__dash-empty">正在查询 Jira…</div>`);
    try {
        const issues = await fetchJiraIssues(cfg);
        saveJiraCache(issues);
        setHTML("syfe-extra-jira-list", jiraListHTML(issues));
    } catch (e) {
        setHTML("syfe-extra-jira-list", `<div class="syfe-start__dash-empty">Jira 查询失败：${esc((e as Error)?.message || e)}</div>
            <button class="b3-button b3-button--outline syfe-extra-jira-btn" data-extra-action="jira-settings">修改 Jira 配置</button>`);
    } finally {
        jiraBusy = false;
    }
}

function openJiraSettingsDialog(): void {
    const cur = loadJiraConfig();
    const dialog = new Dialog({
        title: "配置 Jira 待办卡",
        width: "560px",
        height: "520px",
        content: `<div class="b3-dialog__content syfe-jira-dialog">
            <div class="syfe-orphan__hint">按 JQL 查询 Jira 事项并显示在今日概览；配置与 Token 只保存在本机浏览器存储中。</div>
            <label class="syfe-jira-row"><span>站点地址</span><input class="b3-text-field fn__flex-1" id="syfe-jira-host" placeholder="https://your-team.atlassian.net" value="${escAttr(cur.host)}" /></label>
            <label class="syfe-jira-row"><span>认证方式</span><select class="b3-select fn__flex-1" id="syfe-jira-auth">
                <option value="cloud"${cur.authMode === "cloud" ? " selected" : ""}>Jira Cloud（邮箱 + API Token，Basic）</option>
                <option value="pat"${cur.authMode === "pat" ? " selected" : ""}>Jira Server / DC（Personal Access Token，Bearer）</option>
            </select></label>
            <label class="syfe-jira-row"><span>邮箱 / 账号</span><input class="b3-text-field fn__flex-1" id="syfe-jira-email" placeholder="Cloud 必填，如 you@example.com" value="${escAttr(cur.email)}" /></label>
            <label class="syfe-jira-row"><span>Token</span><input type="password" class="b3-text-field fn__flex-1" id="syfe-jira-token" autocomplete="off" placeholder="API Token 或 PAT" value="${escAttr(cur.token)}" /></label>
            <label class="syfe-jira-row syfe-jira-row--top"><span>JQL</span><textarea class="b3-text-field fn__flex-1" id="syfe-jira-jql" rows="3">${esc(cur.jql)}</textarea></label>
            <label class="syfe-jira-row"><span>最多条数</span><input type="number" min="1" max="50" class="b3-text-field" style="width:90px" id="syfe-jira-max" value="${cur.maxResults}" /></label>
            <div class="syfe-jira-bar"><span class="syfe-orphan__status" id="syfe-jira-status">保存后会立即按 JQL 查询</span><span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-jira-save">保存并刷新</button>
            </div>
        </div>`,
    });
    const hostEl = dialog.element.querySelector("#syfe-jira-host") as HTMLInputElement;
    const authEl = dialog.element.querySelector("#syfe-jira-auth") as HTMLSelectElement;
    const emailEl = dialog.element.querySelector("#syfe-jira-email") as HTMLInputElement;
    const tokenEl = dialog.element.querySelector("#syfe-jira-token") as HTMLInputElement;
    const jqlEl = dialog.element.querySelector("#syfe-jira-jql") as HTMLTextAreaElement;
    const maxEl = dialog.element.querySelector("#syfe-jira-max") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-jira-status") as HTMLElement;
    dialog.element.querySelector("#syfe-jira-save")?.addEventListener("click", () => {
        const cfg: JiraConfig = {
            host: hostEl.value.trim(),
            authMode: authEl.value === "pat" ? "pat" : "cloud",
            email: emailEl.value.trim(),
            token: tokenEl.value.trim(),
            jql: jqlEl.value.trim(),
            maxResults: Number(maxEl.value) || 12,
        };
        if (!cfg.host) {
            statusEl.textContent = "请填写 Jira 站点地址";
            return;
        }
        if (!cfg.token) {
            statusEl.textContent = "请填写 API Token 或 PAT";
            return;
        }
        if (cfg.authMode === "cloud" && !cfg.email) {
            statusEl.textContent = "Jira Cloud 需要填写邮箱";
            return;
        }
        saveJiraConfig(cfg);
        try {
            localStorage.removeItem("syfe-jira-cache-v1");
        } catch {
            // ignore
        }
        const root = document.getElementById("syfe-extra-jira");
        if (root) root.outerHTML = jiraCardInnerHTML();
        dialog.destroy();
        void refreshJira(true);
        showMessage("Jira 配置已保存，正在刷新待办", 2200, "info");
    });
}
