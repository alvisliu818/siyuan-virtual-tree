// Hearth 扩展卡片：文件夹 / 书签 / 搜索 / 今日笔记 / 周期笔记 / 双链 / 目标 / 专注 /
// 日程 / 间隔重复 / Git / 词典 / 网页 / 文件预览 / 幻灯片 / 模板 / 宠物，以及外部数据源（天气/RSS/行情）。
import {showMessage} from "siyuan";
import {mkdir, querySQL, readTextFile, writeFile} from "../api/file";
import {openSiyuanDoc} from "../components/entry-menu";
import {basename, dirname, joinPath, normalizePath} from "./path";
import {getWorkspacePath} from "./system-path";
import {findRepoRoot, gitLocalStatus} from "../api/git-local";
import {lookupDictionary} from "./dictionary";
import {addDays, formatHumanDuration, todayKey} from "../planner/dates";
import {getCountdowns, getData, getGoals, getTasks} from "../planner/store";
import {goalProgress} from "../planner/stats";
import {refreshSpacedRepetition} from "../extensions/spaced-repetition";
import {ensureSiyuanLute} from "./lute-guard";
import {
    FEED_LS,
    marketCardInnerHTML,
    refreshMarket,
    refreshRss,
    refreshWeather,
    rssCardInnerHTML,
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
    dailyFolder: "syfe-extra-daily-folder-v1",
    dict: "syfe-extra-dict-v1",
    webUrl: "syfe-extra-web-url-v1",
    fileviewPath: "syfe-extra-fileview-path-v1",
    slideshowPath: "syfe-extra-slideshow-path-v1",
    pet: "syfe-extra-pet-v1",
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

function searchHTML(): string {
    return `<div class="syfe-extra-search">
        <input class="b3-text-field fn__flex-1" data-extra-field="search" placeholder="搜索文档标题 / 内容…" value="${escAttr(readLS(LS.search))}">
        <button class="b3-button b3-button--outline" data-extra-action="search-run">搜索</button>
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

function petState(): {name: string; exp: number; hunger: number; happy: number; feeds: number} {
    const raw = readJSON<any>(LS.pet, null);
    return {
        name: String(raw?.name || "豆豆"),
        exp: Number(raw?.exp) || 0,
        hunger: Math.max(0, Math.min(100, raw?.hunger === undefined ? 70 : Number(raw.hunger))),
        happy: Math.max(0, Math.min(100, raw?.happy === undefined ? 70 : Number(raw.happy))),
        feeds: Number(raw?.feeds) || 0,
    };
}

function petHTML(): string {
    const st = petState();
    const level = Math.floor(st.exp / 100) + 1;
    const mood = st.hunger < 25 ? "🥺" : st.happy > 80 ? "😸" : st.hunger > 70 ? "😺" : "🐱";
    return `<div id="syfe-extra-pet" class="syfe-extra-pet">
        <div class="syfe-extra-pet-avatar">${mood}</div>
        <div class="syfe-extra-pet-info">
            <div class="syfe-extra-pet-head"><b>${esc(st.name)}</b><span>Lv.${level}</span></div>
            <div class="syfe-extra-pet-bar"><span>饱食 ${Math.round(st.hunger)}%</span><i style="width:${st.hunger}%"></i></div>
            <div class="syfe-extra-pet-bar is-happy"><span>心情 ${Math.round(st.happy)}%</span><i style="width:${st.happy}%"></i></div>
            <div class="syfe-extra-pet-actions">
                <button class="b3-button b3-button--outline" data-extra-action="pet-feed">投喂 +10 EXP</button>
                <span class="syfe-start__dash-time">已投喂 ${st.feeds} 次</span>
            </div>
        </div>
    </div>`;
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
        case "web": return webHTML();
        case "fileview": return fileviewHTML();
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

export async function refreshHearthExtraCards(plugin: any): Promise<void> {
    void loadFolders();
    void loadLinks();
    if (plugin) {
        void loadSrs(plugin);
        void loadGit();
        if (readLS(LS.fileviewPath).trim()) void loadFileView();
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

async function runSearch(): Promise<void> {
    const input = document.querySelector("[data-extra-field='search']") as HTMLInputElement | null;
    const kw = (input?.value || "").trim();
    writeLS(LS.search, kw);
    if (!kw) {
        setHTML("syfe-extra-search-results", "");
        return;
    }
    setHTML("syfe-extra-search-results", `<div class="syfe-start__dash-empty">搜索中…</div>`);
    try {
        const safe = kw.replace(/'/g, "''").slice(0, 80);
        const rows = await querySQL(`SELECT id, root_id, type, content, hpath FROM blocks WHERE instr(content, '${safe}') > 0 OR instr(hpath, '${safe}') > 0 ORDER BY updated DESC LIMIT 8`);
        if (!rows?.length) {
            setHTML("syfe-extra-search-results", `<div class="syfe-start__dash-empty">没有匹配「${esc(kw)}」的内容</div>`);
            return;
        }
        const seen = new Set<string>();
        const html: string[] = [];
        for (const r of rows) {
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
        setHTML("syfe-extra-search-results", html.join("") || `<div class="syfe-start__dash-empty">没有匹配「${esc(kw)}」的内容</div>`);
    } catch (e) {
        setHTML("syfe-extra-search-results", `<div class="syfe-start__dash-empty">搜索失败：${esc((e as Error)?.message || e)}</div>`);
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
    else if (key === "dailyFolder") writeLS(LS.dailyFolder, field.value);
    else if (key === "dict") writeLS(LS.dict, field.value);
    else if (key === "weatherCity") writeLS(FEED_LS.weatherCity, field.value);
    else if (key === "rssUrl") writeLS(FEED_LS.rssUrl, field.value);
    else if (key === "marketSymbols") writeLS(FEED_LS.marketSymbols, field.value);
    else if (key === "webUrl") writeLS(LS.webUrl, field.value);
    else if (key === "fileviewPath") writeLS(LS.fileviewPath, field.value);
    else if (key === "slideshowPath") writeLS(LS.slideshowPath, field.value);
    return true;
}

export function handleHearthExtraKeydown(e: KeyboardEvent): boolean {
    const target = e.target as HTMLElement | null;
    if (e.key !== "Enter") return false;
    if (target?.matches?.("[data-extra-field='search']")) {
        e.preventDefault();
        void runSearch();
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
        void runSearch();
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
    if (action === "pet-feed") {
        const st = petState();
        const before = Math.floor(st.exp / 100) + 1;
        st.exp += 10;
        st.hunger = Math.min(100, st.hunger + 12);
        st.happy = Math.min(100, st.happy + 10);
        st.feeds += 1;
        writeJSON(LS.pet, st);
        const after = Math.floor(st.exp / 100) + 1;
        if (after > before) showMessage(`${st.name} 升到了 Lv.${after}！`, 2500, "info");
        const host = document.getElementById("syfe-extra-pet");
        if (host) host.outerHTML = petHTML();
        return true;
    }
    return false;
}