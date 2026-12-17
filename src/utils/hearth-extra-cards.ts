// Hearth 扩展卡片：文件夹 / 书签 / 搜索 / 今日笔记 / 周期笔记 / 双链 / 目标 / 专注 /
// 日程 / 间隔重复 / Git / 词典 / 网页 / 文件预览 / 幻灯片 / 模板 / 宠物，以及外部数据源（天气/RSS/行情）。
import {Dialog, showMessage} from "siyuan";
import {mkdir, querySQL, readTextFile, writeFile} from "../api/file";
import {openSiyuanDoc} from "../components/entry-menu";
import {basename, dirname, joinPath, normalizePath} from "./path";
import {getWorkspacePath} from "./system-path";
import {findRepoRoot, gitLocalStatus} from "../api/git-local";
import {lookupDictionary} from "./dictionary";
import {addDays, formatHumanDuration, todayKey} from "../planner/dates";
import {getCountdowns, getData, getGoals, getTasks} from "../planner/store";
import {goalProgress} from "../planner/stats";
import {listPluginCommands, rankCommands, runPluginCommand} from "./command-registry";
import {resolveInstant, type InstantAnswer} from "./instant-answer";
import {normalizeTag} from "./siyuan-tags";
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
import {
    PET_DEFAULT_NAME,
    PET_MOOD_LABELS,
    PET_SPECIES,
    PET_SPECIES_LABELS,
    petMood,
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
    refreshTension,
    refreshWeather,
    rssCardInnerHTML,
    tensionCardInnerHTML,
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

function setHTML(id: string, html: string): void {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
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
    searchEngine: "syfe-extra-search-engine-v1",
    dailyFolder: "syfe-extra-daily-folder-v1",
    dict: "syfe-extra-dict-v1",
    webUrl: "syfe-extra-web-url-v1",
    fileviewPath: "syfe-extra-fileview-path-v1",
    embedPath: "syfe-extra-embed-path-v1",
    slideshowPath: "syfe-extra-slideshow-path-v1",
    pet: "syfe-extra-pet-v1",
    petCfg: "syfe-extra-pet-cfg-v1",
};

function defaultDailyPath(): string {
    const folder = normalizePath(readLS(LS.dailyFolder, "daily") || "daily");
    return joinPath(folder, `${todayKey()}.md`);
}

function periodicPath(kind: "week" | "month"): string {
    const d = new Date();
    const y = d.getFullYear();
    const p = (n: number) => String(n).padStart(2, "0");
    if (kind === "month") return joinPath("periodic", `${y}-${p(d.getMonth() + 1)}.md`);
    const start = new Date(y, d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
    return joinPath("periodic", `${start.getFullYear()}-${p(start.getMonth() + 1)}-${p(start.getDate())}.md`);
}

function periodicTitle(kind: "week" | "month"): string {
    const d = new Date();
    const y = d.getFullYear();
    const p = (n: number) => String(n).padStart(2, "0");
    if (kind === "month") return `${y} 年 ${d.getMonth() + 1} 月`;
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

function foldersHTML(): string {
    return `<div id="syfe-extra-folders" class="syfe-start__dash-list"><div class="syfe-start__dash-empty">扫描文件夹…</div></div>`;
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

function searchHTML(): string {
    const type = readLS(LS.searchType, "all") || "all";
    const engine = readLS(LS.searchEngine, "bing") || "bing";
    return `<div class="syfe-extra-search">
        <input class="b3-text-field fn__flex-1" data-extra-field="search" placeholder="搜索文档；支持 #标签、key:value 属性、>命令，以及 1+1、100 USD to CNY、time in Tokyo…" value="${escAttr(readLS(LS.search))}">
        <button class="b3-button b3-button--outline" data-extra-action="search-run">搜索</button>
    </div>
    <div class="syfe-extra-search__chips">
        ${SEARCH_TYPES.map(t => `<button type="button" class="syfe-extra-search__chip${t.id === type ? " is-active" : ""}" data-extra-action="search-type" data-type="${t.id}">${t.label}</button>`).join("")}
    </div>
    <div class="syfe-extra-search__tools">
        <select class="b3-select syfe-extra-search__engine" data-extra-field="searchEngine" title="网页搜索引擎">
            ${SEARCH_ENGINES.map(e => `<option value="${e.id}"${e.id === engine ? " selected" : ""}>${e.label}</option>`).join("")}
        </select>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="search-web">🌐 网页搜索</button>
        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="open-quickadd">＋ 新建笔记</button>
    </div>
    <div id="syfe-extra-search-results" class="syfe-start__dash-list"></div>`;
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
    const week = periodicPath("week");
    const month = periodicPath("month");
    return `<div class="syfe-start__dash-row" data-extra-action="periodic-open" data-kind="week" title="${escAttr(week)}">
        <span class="syfe-start__dash-doc">🗓 本周笔记 · ${esc(periodicTitle("week"))}</span>
        <span class="syfe-start__dash-time">打开</span>
    </div>
    <div class="syfe-start__dash-row" data-extra-action="periodic-open" data-kind="month" title="${escAttr(month)}">
        <span class="syfe-start__dash-doc">📅 本月笔记 · ${esc(periodicTitle("month"))}</span>
        <span class="syfe-start__dash-time">打开</span>
    </div>
    <div class="syfe-start__dash-empty">自动创建于 periodic/ 目录</div>`;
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

function webHTML(): string {
    const url = readLS(LS.webUrl);
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="webUrl" placeholder="https://example.com" value="${escAttr(url)}">
        <button class="b3-button b3-button--outline" data-extra-action="web-load">加载</button>
        <button class="b3-button b3-button--text" data-extra-action="open-url" data-url="${escAttr(url)}">打开</button>
    </div>
    <div id="syfe-extra-web" class="syfe-extra-web">${url ? `<iframe src="${escAttr(url)}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" referrerpolicy="no-referrer"></iframe>` : `<div class="syfe-start__dash-empty">输入网址后点击加载嵌入网页</div>`}</div>`;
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
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="embedPath" placeholder="任意文件：notes/a.md、assets/a.png、canvas/a.canvas、a.excalidraw、a.pdf…" value="${escAttr(path)}">
        <button class="b3-button b3-button--outline" data-extra-action="embed-load">嵌入预览</button>
        <button class="b3-button b3-button--text" data-extra-action="embed-open">打开</button>
    </div>
    <div id="syfe-extra-embed" class="syfe-extra-result syfe-extra-embed"><div class="syfe-start__dash-empty">支持笔记 / 图片 / Canvas / Excalidraw / PDF / 音视频 / 文本</div></div>`;
}

function slideshowHTML(): string {
    const path = readLS(LS.slideshowPath);
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="slideshowPath" placeholder="Markdown 路径（用 --- 或 # 标题分页）" value="${escAttr(path)}">
        <button class="b3-button b3-button--outline" data-extra-action="slideshow-start">开始演示</button>
    </div>
    <div class="syfe-start__dash-empty">按 <code>---</code> 或 <code># / ##</code> 标题拆分为幻灯片，支持 ← → 与 Esc</div>`;
}

function templatesHTML(): string {
    return `<div class="syfe-start__dash-actions">
        <button class="b3-button b3-button--outline" data-extra-action="open-templates">模板库</button>
        <button class="b3-button b3-button--outline" data-extra-action="open-quickadd">快速添加</button>
        <button class="b3-button b3-button--outline" data-extra-action="open-command">命令面板</button>
    </div>`;
}

interface PetStoredState {lastPetted: number; pets: number}
interface PetStoredCfg {name: string; species: PetSpecies}
let petPulseCache: {today: number; sinceLastMs: number | null; streak: number; loaded: boolean} = {
    today: 0, sinceLastMs: null, streak: 0, loaded: false,
};

function petCfg(): PetStoredCfg {
    const raw = readJSON<any>(LS.petCfg, null);
    const species = PET_SPECIES.includes(raw?.species) ? raw.species as PetSpecies : "cat";
    return {name: String(raw?.name || PET_DEFAULT_NAME), species};
}

function petState(): PetStoredState {
    const raw = readJSON<any>(LS.pet, null);
    return {
        lastPetted: Number(raw?.lastPetted) || 0,
        pets: Number(raw?.pets) || 0,
    };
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
    const p = petPulseCache;
    const mood = petMood({
        today: p.today,
        sinceLastMs: p.loaded ? p.sinceLastMs : 0,
        pettedMsAgo: st.lastPetted ? Date.now() - st.lastPetted : null,
    });
    const displayName = cfg.name.trim() || PET_SPECIES_LABELS[cfg.species];
    const level = Math.floor(st.pets / 10) + 1;
    const meta = p.loaded
        ? `今日活跃 ${p.today} 篇 · 连续 ${p.streak} 天`
        : "正在感知文档活跃度…";
    return `<div id="syfe-extra-pet" class="syfe-extra-pet">
        <div class="syfe-extra-pet-avatar">${petSpriteHTML(cfg.species, mood)}</div>
        <div class="syfe-extra-pet-info">
            <div class="syfe-extra-pet-head"><b>${esc(displayName)}</b><span>Lv.${level} · ${PET_MOOD_LABELS[mood]}</span></div>
            <div class="syfe-extra-pet-meta">${esc(meta)}</div>
            <div class="syfe-extra-pet-actions">
                <button class="b3-button b3-button--outline" data-extra-action="pet-pet">摸摸</button>
                <button class="b3-button b3-button--text" data-extra-action="pet-config">换宠物</button>
                <span class="syfe-start__dash-time">已互动 ${st.pets} 次</span>
            </div>
        </div>
    </div>`;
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
    } catch {
        petPulseCache = {...petPulseCache, loaded: false};
    }
    const host = document.getElementById("syfe-extra-pet");
    if (host) host.outerHTML = petHTML();
}

function openPetConfigDialog(): void {
    const cur = petCfg();
    const dlg = new Dialog({
        title: "宠物设置",
        width: "420px",
        content: `<div class="b3-dialog__content syfe-pet-dialog">
            <label class="syfe-jira-row"><span>名字</span><input class="b3-text-field fn__flex-1" id="syfe-pet-name" value="${escAttr(cur.name)}" placeholder="${escAttr(PET_DEFAULT_NAME)}" /></label>
            <label class="syfe-jira-row"><span>物种</span><select class="b3-select" id="syfe-pet-species">${PET_SPECIES.map(sp => `<option value="${sp}"${sp === cur.species ? " selected" : ""}>${PET_SPECIES_LABELS[sp]}</option>`).join("")}</select></label>
            <div class="syfe-start__dash-empty">宠物心情由今日文档活跃度与最近一次文档改动时间派生：0 篇无聊、1 篇满足、2 篇开心、3 篇以上超兴奋；超过 6 小时没有改动会犯困；「摸摸」可让宠物保持开心 30 分钟。</div>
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
        writeJSON(LS.petCfg, {name, species: PET_SPECIES.includes(species) ? species : "cat"});
        dlg.destroy();
        const host = document.getElementById("syfe-extra-pet");
        if (host) host.outerHTML = petHTML();
        void refreshPet();
    });
}

export function extraCardHTML(key: string, plugin: any): string {
    switch (key) {
        case "folders": return foldersHTML();
        case "bookmarks": return bookmarksHTML(plugin);
        case "search": return searchHTML();
        case "daily": return dailyHTML();
        case "periodic": return periodicHTML();
        case "links": return `<div id="syfe-extra-links" class="syfe-extra-kvgrid"><div><b>…</b><span>统计中</span></div></div>`;
        case "goals": return goalsHTML();
        case "focus": return focusHTML();
        case "schedule": return scheduleHTML();
        case "srs": return `<div id="syfe-extra-srs" class="syfe-extra-srs"><div class="syfe-start__dash-empty">正在统计 #flashcard…</div></div>
            <div class="syfe-start__dash-empty" data-extra-action="open-srs">点击打开间隔重复复习</div>`;
        case "git": return `<div id="syfe-extra-git" class="syfe-extra-git"><div class="syfe-start__dash-empty">检测 Git 仓库…</div></div>
            <div class="syfe-start__dash-empty" data-extra-action="git-refresh">点击刷新 Git 状态</div>`;
        case "dictionary": return dictionaryHTML();
        case "weather": return weatherCardInnerHTML();
        case "rss": return rssCardInnerHTML();
        case "market": return marketCardInnerHTML();
        case "ics": return icsCardInnerHTML();
        case "tension": return tensionCardInnerHTML();
        case "jira": return jiraCardInnerHTML();
        case "web": return webHTML();
        case "fileview": return fileviewHTML();
        case "embed": return embedHTML();
        case "slideshow": return slideshowHTML();
        case "templates": return templatesHTML();
        case "pet": return petHTML();
        default: return "";
    }
}

// —— 异步加载 ——

function renderFolders(rows: any[]): void {
    const map = new Map<string, {count: number; docId: string; title: string}>();
    for (const r of rows || []) {
        const hpath = String(r?.hpath || "");
        const segs = hpath.split("/").filter(Boolean);
        const folder = segs.length > 1 ? segs[0] : "根目录";
        if (!map.has(folder)) map.set(folder, {count: 0, docId: String(r?.id || ""), title: String(r?.content || "")});
        map.get(folder)!.count++;
    }
    const folders = Array.from(map.entries()).sort((a, b) => b[1].count - a[1].count).slice(0, 6);
    if (!folders.length) {
        setHTML("syfe-extra-folders", `<div class="syfe-start__dash-empty">还没有文档</div>`);
        return;
    }
    setHTML("syfe-extra-folders", folders.map(([name, info]) => `<div class="syfe-start__dash-row" data-extra-action="folder-open" data-doc-id="${escAttr(info.docId)}" title="${escAttr(info.title)}">
        <span class="syfe-start__dash-doc">📁 ${esc(name)}</span>
        <span class="syfe-start__dash-time">${info.count} 篇</span>
    </div>`).join(""));
}

async function loadFolders(): Promise<void> {
    try {
        const rows = await querySQL("SELECT id, content, hpath FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 800");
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

async function loadGit(): Promise<void> {
    try {
        const ws = getWorkspacePath();
        const root = await findRepoRoot(ws);
        if (!root) {
            setHTML("syfe-extra-git", `<div class="syfe-start__dash-empty">当前工作空间不在 Git 仓库中</div>`);
            return;
        }
        const status = await gitLocalStatus(root);
        const entries = Array.isArray(status.entries) ? status.entries.length : 0;
        const branch = (status as any).current || (status as any).branch || "HEAD";
        const ahead = (status as any).ahead || 0;
        const behind = (status as any).behind || 0;
        setHTML("syfe-extra-git", `<div class="syfe-extra-kvgrid">
            <div><b>${esc(branch)}</b><span>当前分支</span></div>
            <div><b>${entries}</b><span>待提交改动</span></div>
        </div>
        <div class="syfe-start__dash-time">仓库：${esc(basename(root))}${ahead ? ` · 领先 ${ahead}` : ""}${behind ? ` · 落后 ${behind}` : ""}</div>`);
    } catch (e) {
        setHTML("syfe-extra-git", `<div class="syfe-start__dash-empty">Git 状态读取失败：${esc((e as Error)?.message || e)}</div>`);
    }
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
            const Lute = (window as any).Lute;
            if (Lute && typeof Lute.Md2HTML === "function") html = String(Lute.Md2HTML(text.slice(0, 4000)) || "");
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

async function loadEmbed(): Promise<void> {
    const raw = readLS(LS.embedPath).trim();
    if (!raw) {
        setHTML("syfe-extra-embed", `<div class="syfe-start__dash-empty">输入文件路径后点击嵌入预览</div>`);
        return;
    }
    const path = toKernelPath(raw);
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
            const url = encodeURI(path);
            setHTML("syfe-extra-embed", `<div class="syfe-extra-embed-media"><img src="${escAttr(url)}" alt="${escAttr(name)}" loading="lazy"></div>`);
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
        if (ext === "md" || ext === "markdown" || lower.endsWith(".excalidraw.md")) {
            let html = "";
            try {
                await ensureSiyuanLute();
                const Lute = (window as any).Lute;
                if (Lute && typeof Lute.Md2HTML === "function") html = String(Lute.Md2HTML(text.slice(0, 4000)) || "");
            } catch {
                // fallback
            }
            if (!html) html = `<pre class="syfe-extra-pre">${esc(text.slice(0, 2000))}</pre>`;
            setHTML("syfe-extra-embed", `<div class="syfe-extra-md">${html}</div><div class="syfe-start__dash-empty" data-extra-action="embed-open">点击打开完整文件</div>`);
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
    if (document.querySelector("[data-extra-field='search']")) void runSearch(plugin);
    if (document.querySelector("#syfe-extra-jira")) void refreshJira(false);
    if (document.querySelector("#syfe-extra-pet")) void refreshPet();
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

function renderAssetRows(rows: any[], typeFilter: string): string[] {
    const out: string[] = [];
    for (const r of rows || []) {
        const path = String(r.path || "");
        const name = String(r.title || r.name || path.split("/").pop() || "未命名");
        const cat = assetCategory(String(r.name || path));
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

async function searchAssets(keyword: string, typeFilter: string): Promise<string[]> {
    const safe = keyword.replace(/'/g, "''").toLowerCase().slice(0, 80);
    const where = safe ? `WHERE lower(name) LIKE '%${safe}%' OR lower(title) LIKE '%${safe}%'` : "";
    const rows = await querySQL(`SELECT name, path, title, id FROM assets ${where} ORDER BY id DESC LIMIT 120`);
    return renderAssetRows(rows || [], typeFilter);
}

function instantHTML(answer: InstantAnswer): string {
    return `<div class="syfe-extra-instant" data-instant-kind="${escAttr(answer.kind)}">
        <div class="syfe-extra-instant__label">⚡ ${esc(answer.label)}</div>
        <div class="syfe-extra-instant__value">${esc(answer.value)}</div>
        ${answer.detail ? `<div class="syfe-extra-instant__detail">${esc(answer.detail)}</div>` : ""}
    </div>`;
}

async function runSearch(plugin?: any): Promise<void> {
    const input = document.querySelector("[data-extra-field='search']") as HTMLInputElement | null;
    const kw = (input?.value || "").trim();
    writeLS(LS.search, kw);
    const type = readLS(LS.searchType, "all") || "all";
    const host = "syfe-extra-search-results";
    setHTML(host, `<div class="syfe-start__dash-empty">搜索中…</div>`);
    try {
        // 1) 空查询：显示最近修改或最近文件
        if (!kw) {
            if (type === "all" || type === "doc") {
                const rows = await querySQL("SELECT id, content, hpath, updated FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 8");
                const html = renderDocRows(rows || []);
                setHTML(host, html.length
                    ? `<div class="syfe-start__dash-empty">最近修改</div>${html.join("")}`
                    : `<div class="syfe-start__dash-empty">还没有文档；输入关键词搜索，或点上方「新建笔记」</div>`);
            } else {
                const html = await searchAssets("", type);
                setHTML(host, html.length ? `<div class="syfe-start__dash-empty">最近文件</div>${html.join("")}` : `<div class="syfe-start__dash-empty">没有该类型的文件</div>`);
            }
            return;
        }
        // 2) >命令：搜索并执行本插件命令
        if (kw.startsWith(">") && (type === "all" || type === "doc")) {
            const q = kw.slice(1).trim();
            const cmdList = plugin ? listPluginCommands(plugin) : [];
            const matched = q ? rankCommands(cmdList, q).slice(0, 10) : cmdList.slice(0, 10);
            if (!matched.length) {
                setHTML(host, `<div class="syfe-start__dash-empty">没有匹配「${esc(q)}」的命令</div>`);
                return;
            }
            const html = matched.map((c: any) => `<div class="syfe-start__dash-row syfe-extra-search__cmd" data-extra-action="search-command" data-cmd="${escAttr(c.langKey)}" title="执行命令">
                <span class="syfe-start__dash-doc">⌘ ${esc(c.name)}</span>
                <span class="syfe-start__dash-time">${esc(c.hotkey || "")}</span>
            </div>`);
            setHTML(host, `<div class="syfe-start__dash-empty">命令 · 点击或回车执行</div>${html.join("")}`);
            return;
        }
        // 2.5) Hearth Instant Answers：数学/单位/汇率/日期/世界时间/随机
        const instant = type === "all" || type === "doc" ? await resolveInstant(kw) : null;
        const instantBlock = instant ? instantHTML(instant) : "";
        if (instant && type === "doc") {
            // 文档类型下仍继续搜正文，把即时答案放在最上方
        }
        // 3) #标签：按思源原生标签查找文档
        const tagMatch = /^#([^\s#]+)$/.exec(kw);
        if (tagMatch && (type === "all" || type === "doc")) {
            const tag = normalizeTag(tagMatch[1]).replace(/'/g, "''");
            const tagRows = await querySQL(`SELECT DISTINCT root_id, content FROM blocks WHERE type = 't' AND lower(content) LIKE '%${tag.toLowerCase()}%' LIMIT 300`);
            const ids = Array.from(new Set((tagRows || []).map(r => String(r.root_id || "")).filter(Boolean))).slice(0, 30);
            if (!ids.length) {
                setHTML(host, `<div class="syfe-start__dash-empty">没有找到标签 #${esc(tagMatch[1])} 关联的文档</div>`);
                return;
            }
            const inList = ids.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
            const docs = await querySQL(`SELECT id, content, hpath, type FROM blocks WHERE type = 'd' AND id IN (${inList}) LIMIT 30`);
            const html = renderDocRows(docs || []);
            setHTML(host, html.length ? `<div class="syfe-start__dash-empty">标签 #${esc(tagMatch[1])} · ${html.length} 篇文档</div>${html.join("")}` : `<div class="syfe-start__dash-empty">没有匹配标签的文档</div>`);
            return;
        }
        // 4) key:value：按文档自定义属性查找（支持 custom- 前缀）
        const propMatch = /^([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*):(.*)$/.exec(kw);
        if (propMatch && !kw.includes("://") && (type === "all" || type === "doc") && !["http", "https"].includes(propMatch[1].toLowerCase())) {
            const key = propMatch[1].toLowerCase().replace(/'/g, "''");
            const val = propMatch[2].trim().replace(/'/g, "''").toLowerCase();
            const rows = await querySQL(`SELECT DISTINCT b.id, b.content, b.hpath, b.type FROM attributes a JOIN blocks b ON b.id = a.block_id WHERE b.type = 'd' AND lower(a.name) IN ('custom-${key}', '${key}') AND lower(a.value) LIKE '%${val}%' LIMIT 20`);
            const html = renderDocRows(rows || []);
            setHTML(host, html.length
                ? `<div class="syfe-start__dash-empty">属性 ${esc(propMatch[1])}：${esc(propMatch[2].trim())} · ${html.length} 篇</div>${html.join("")}`
                : `<div class="syfe-start__dash-empty">没有找到属性 ${esc(propMatch[1])} 包含「${esc(propMatch[2].trim())}」的文档</div>`);
            return;
        }
        // 5) 特定文件类型
        if (type !== "all" && type !== "doc") {
            const html = await searchAssets(kw, type);
            setHTML(host, html.length ? html.join("") : `<div class="syfe-start__dash-empty">没有匹配「${esc(kw)}」的${esc(SEARCH_TYPES.find(t => t.id === type)?.label || "文件")}</div>`);
            return;
        }
        // 6) 普通全文搜索（文档标题/内容）
        const safe = kw.replace(/'/g, "''").slice(0, 80);
        const rows = await querySQL(`SELECT id, root_id, type, content, hpath FROM blocks WHERE instr(content, '${safe}') > 0 OR instr(hpath, '${safe}') > 0 ORDER BY updated DESC LIMIT 10`);
        const html = renderDocRows(rows || []);
        if (type === "all") {
            const assetHtml = await searchAssets(kw, "all");
            html.push(...assetHtml.slice(0, 4));
        }
        const bodyHtml = html.length ? html.join("") : `<div class="syfe-start__dash-empty">没有匹配「${esc(kw)}」的内容</div>`;
        setHTML(host, `${instantBlock}${bodyHtml}`);
    } catch (e) {
        setHTML(host, `<div class="syfe-start__dash-empty">搜索失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

function closeSlideshow(): void {
    document.querySelectorAll(".syfe-hearth-slideshow").forEach(el => el.remove());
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

async function startSlideshow(): Promise<void> {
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
        if (Lute && typeof Lute.Md2HTML === "function") {
            try {
                return String(Lute.Md2HTML(md) || "");
            } catch {
                // fallback
            }
        }
        return `<pre class="syfe-extra-pre">${esc(md)}</pre>`;
    };
    closeSlideshow();
    const overlay = document.createElement("div");
    overlay.className = "syfe-hearth-slideshow";
    overlay.innerHTML = `<div class="syfe-hearth-slideshow__stage"><div class="syfe-hearth-slideshow__content"></div>
        <div class="syfe-hearth-slideshow__bar"><button class="b3-button b3-button--text" data-slide-prev>← 上一页</button>
        <span data-slide-count></span><button class="b3-button b3-button--text" data-slide-next>下一页 →</button>
        <button class="b3-button b3-button--text" data-slide-close>退出 (Esc)</button></div></div>`;
    document.body.appendChild(overlay);
    const contentEl = overlay.querySelector(".syfe-hearth-slideshow__content") as HTMLElement;
    const countEl = overlay.querySelector("[data-slide-count]") as HTMLElement;
    const draw = () => {
        countEl.textContent = `${index + 1} / ${slides.length}`;
        contentEl.innerHTML = renderMd(slides[index]);
        contentEl.scrollTop = 0;
    };
    const go = (delta: number) => {
        index = Math.max(0, Math.min(slides.length - 1, index + delta));
        draw();
    };
    const onKey = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
            closeSlideshow();
            window.removeEventListener("keydown", onKey, true);
        } else if (ev.key === "ArrowRight" || ev.key === "PageDown" || ev.key === " ") {
            ev.preventDefault();
            go(1);
        } else if (ev.key === "ArrowLeft" || ev.key === "PageUp") {
            ev.preventDefault();
            go(-1);
        }
    };
    window.addEventListener("keydown", onKey, true);
    overlay.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.closest("[data-slide-prev]")) go(-1);
        else if (t.closest("[data-slide-next]")) go(1);
        else if (t.closest("[data-slide-close]") || t === overlay) {
            closeSlideshow();
            window.removeEventListener("keydown", onKey, true);
        }
    });
    draw();
}

export function handleHearthExtraInput(target: HTMLElement): boolean {
    const field = target?.closest?.("[data-extra-field]") as HTMLInputElement | null;
    if (!field) return false;
    const key = field.dataset.extraField || "";
    if (key === "search") writeLS(LS.search, field.value);
    else if (key === "searchEngine") writeLS(LS.searchEngine, field.value);
    else if (key === "dailyFolder") writeLS(LS.dailyFolder, field.value);
    else if (key === "dict") writeLS(LS.dict, field.value);
    else if (key === "weatherCity") writeLS(FEED_LS.weatherCity, field.value);
    else if (key === "rssUrl") writeLS(FEED_LS.rssUrl, field.value);
    else if (key === "marketSymbols") writeLS(FEED_LS.marketSymbols, field.value);
    else if (key === "icsUrl") writeLS(FEED_LS.icsUrl, field.value);
    else if (key === "webUrl") writeLS(LS.webUrl, field.value);
    else if (key === "fileviewPath") writeLS(LS.fileviewPath, field.value);
    else if (key === "embedPath") writeLS(LS.embedPath, field.value);
    else if (key === "slideshowPath") writeLS(LS.slideshowPath, field.value);
    return true;
}

export function handleHearthExtraKeydown(e: KeyboardEvent, plugin?: any): boolean {
    const target = e.target as HTMLElement | null;
    if (e.key !== "Enter") return false;
    if (target?.matches?.("[data-extra-field='search']")) {
        e.preventDefault();
        const input = target as HTMLInputElement;
        const raw = (input.value || "").trim();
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
        void runSearch(plugin);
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
    if (target?.matches?.("[data-extra-field='embedPath']")) {
        e.preventDefault();
        void loadEmbed();
        return true;
    }
    return false;
}

export function handleHearthExtraClick(e: MouseEvent, plugin: any): boolean {
    const el = (e.target as HTMLElement)?.closest?.("[data-extra-action]") as HTMLElement | null;
    if (!el) return false;
    const action = el.dataset.extraAction || "";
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
    if (action === "folder-open") {
        const id = el.dataset.docId || "";
        if (id) void openSiyuanDoc(id, plugin?.app);
        return true;
    }
    if (action === "search-run") {
        void runSearch(plugin);
        return true;
    }
    if (action === "search-type") {
        const nextType = el.dataset.type || "all";
        writeLS(LS.searchType, nextType);
        document.querySelectorAll("[data-extra-action='search-type']").forEach(btn => {
            btn.classList.toggle("is-active", (btn as HTMLElement).dataset.type === nextType);
        });
        void runSearch(plugin);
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
        const input = document.querySelector("[data-extra-field='search']") as HTMLInputElement | null;
        const raw = (input?.value || "").trim();
        if (!raw) {
            showMessage("请先输入要搜索的关键词", 2000, "info");
            return true;
        }
        const sel = document.querySelector("[data-extra-field='searchEngine']") as HTMLSelectElement | null;
        const engineId = sel?.value || readLS(LS.searchEngine, "bing");
        const engine = SEARCH_ENGINES.find(e => e.id === engineId) || SEARCH_ENGINES[0];
        const url = engine.url + encodeURIComponent(raw);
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
        const kind = el.dataset.kind === "month" ? "month" : "week";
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
        setHTML("syfe-extra-web", `<iframe src="${escAttr(url)}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" referrerpolicy="no-referrer"></iframe>`);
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
    if (action === "embed-load") {
        void loadEmbed();
        return true;
    }
    if (action === "embed-open") {
        const input = document.querySelector("[data-extra-field='embedPath']") as HTMLInputElement | null;
        const raw = (input?.value || readLS(LS.embedPath) || "").trim();
        if (raw) {
            const path = toKernelPath(raw);
            try {
                plugin?.openFile?.(path);
            } catch (err) {
                showMessage(`打开失败：${(err as Error).message}`, 3000, "error");
            }
        }
        return true;
    }
    if (action === "open-templates") {
        runLangKey(plugin, "openTemplates");
        return true;
    }
    if (action === "open-quickadd") {
        runLangKey(plugin, "openQuickAdd");
        return true;
    }
    if (action === "open-command") {
        runLangKey(plugin, "openCommandPalette");
        return true;
    }
    if (action === "pet-pet") {
        const st = petState();
        const before = Math.floor(st.pets / 10) + 1;
        st.lastPetted = Date.now();
        st.pets += 1;
        writeJSON(LS.pet, st);
        const after = Math.floor(st.pets / 10) + 1;
        const cfg = petCfg();
        if (after > before) showMessage(`${cfg.name || PET_SPECIES_LABELS[cfg.species]} 升到了 Lv.${after}！`, 2500, "info");
        const host = document.getElementById("syfe-extra-pet");
        if (host) host.outerHTML = petHTML();
        return true;
    }
    if (action === "pet-config") {
        openPetConfigDialog();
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
