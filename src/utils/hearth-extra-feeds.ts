// 今日概览外部数据源卡片：天气 / RSS / 行情。只在用户点击刷新时请求，结果缓存到 localStorage。
import {httpRequest} from "../api/http";
import {createDocWithMd, lsNotebooks, readTextFile} from "../api/file";
import {assertExternalCallsAllowed, isExternalCallsDisabled} from "./privacy-settings";
import {Dialog, Menu, showMessage} from "siyuan";
import {ensureSiyuanLute} from "./lute-guard";
import {sanitizeFilename} from "./heading-tools";
import {openSiyuanDoc} from "../components/entry-menu";

async function netRequest(url: string, opts: any): Promise<any> {
    assertExternalCallsAllowed();
    return await httpRequest(url, opts);
}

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

export const FEED_LS = {
    weatherCity: "syfe-extra-weather-city-v1",
    weatherStyle: "syfe-extra-weather-style-v1",
    weatherCache: "syfe-extra-weather-cache-v1",
    rssUrl: "syfe-extra-rss-url-v1",
    rssCache: "syfe-extra-rss-cache-v1",
    rssFeeds: "syfe-extra-rss-feeds-v1",
    rssActiveFeed: "syfe-extra-rss-active-feed-v1",
    rssNoteTemplate: "syfe-extra-rss-note-template-v1",
    rssOpenMode: "syfe-extra-rss-open-mode-v1",
    rssRead: "syfe-extra-rss-read-v1",
    rssUnreadOnly: "syfe-extra-rss-unread-only-v1",
    rssImages: "syfe-extra-rss-images-v1",
    marketSymbols: "syfe-extra-market-symbols-v1",
    marketView: "syfe-extra-market-view-v1",
    marketHoldings: "syfe-extra-market-holdings-v1",
    marketCache: "syfe-extra-market-cache-v1",
    marketColorMode: "syfe-extra-market-color-mode-v1",
    marketQuery: "syfe-extra-market-query-v1",
    icsUrl: "syfe-extra-ics-url-v1",
    icsCache: "syfe-extra-ics-cache-v1",
    tensionCache: "syfe-extra-tension-cache-v1",
    tensionMode: "syfe-extra-tension-mode-v1",
    tensionShowExtra: "syfe-extra-tension-extra-v1",
};

function weatherIcon(code: number): string {
    if (code === 0) return "☀️";
    if (code <= 2) return "🌤️";
    if (code === 3) return "☁️";
    if (code === 45 || code === 48) return "🌫️";
    if (code >= 51 && code <= 57) return "🌦️";
    if (code >= 61 && code <= 67) return "🌧️";
    if (code >= 71 && code <= 77) return "❄️";
    if (code >= 80 && code <= 82) return "🌧️";
    if (code >= 95) return "⛈️";
    return "🌤️";
}

function weatherText(code: number): string {
    const map: Record<number, string> = {
        0: "晴", 1: "大致晴朗", 2: "多云", 3: "阴", 45: "雾", 48: "雾凇",
        51: "毛毛雨", 53: "小雨", 55: "中雨", 61: "小雨", 63: "中雨", 65: "大雨",
        71: "小雪", 73: "中雪", 75: "大雪", 80: "阵雨", 81: "强阵雨", 82: "暴雨",
        95: "雷雨", 96: "雷雨伴冰雹", 99: "强雷雨",
    };
    return map[code] || `天气代码 ${code}`;
}

export function moonPhaseInfo(date: Date): {name: string; emoji: string; illumination: number} {
    const synodic = 29.530588853;
    const newMoon = Date.UTC(2000, 0, 6, 18, 14);
    const days = (date.getTime() - newMoon) / 86400000;
    const age = ((days % synodic) + synodic) % synodic;
    const phase = age / synodic;
    const illumination = Math.round(((1 - Math.cos(2 * Math.PI * phase)) / 2) * 100);
    if (phase < 0.03 || phase > 0.97) return {name: "新月", emoji: "🌑", illumination};
    if (phase < 0.22) return {name: "蛾眉月", emoji: "🌒", illumination};
    if (phase < 0.28) return {name: "上弦月", emoji: "🌓", illumination};
    if (phase < 0.47) return {name: "盈凸月", emoji: "🌔", illumination};
    if (phase < 0.53) return {name: "满月", emoji: "🌕", illumination};
    if (phase < 0.72) return {name: "亏凸月", emoji: "🌖", illumination};
    if (phase < 0.78) return {name: "下弦月", emoji: "🌗", illumination};
    return {name: "残月", emoji: "🌘", illumination};
}

function clockOfIso(iso: unknown): string {
    const s = String(iso || "");
    const m = /T(\d{2}:\d{2})/.exec(s);
    return m ? m[1] : "";
}

function windDirText(deg: unknown): string {
    const n = Number(deg);
    if (!Number.isFinite(n)) return "—";
    const dirs = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"];
    return dirs[Math.round(((n % 360) + 360) % 360 / 45) % 8];
}

function weatherResultHTML(data: any, time?: number): string {
    const cur = data.current || {};
    const daily = data.daily || {};
    const hourly = data.hourly || {};
    const dayNames = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    const days = (daily.time || []).slice(0, 7).map((d: string, i: number) => {
        const dt = new Date(`${d}T00:00:00`);
        const label = i === 0 ? "今天" : i === 1 ? "明天" : dayNames[dt.getDay()] || d.slice(5);
        return {
            day: label,
            date: d,
            code: Number(daily.weather_code?.[i] ?? 0),
            min: daily.temperature_2m_min?.[i],
            max: daily.temperature_2m_max?.[i],
            rain: daily.precipitation_probability_max?.[i],
        };
    });
    const updated = time ? new Date(time).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"}) : "";
    const sunrise = clockOfIso(daily.sunrise?.[0]);
    const sunset = clockOfIso(daily.sunset?.[0]);
    const moon = moonPhaseInfo(new Date());
    // 当天逐小时（温度 + 天气 + 降水概率）
    const todayStr = String(daily.time?.[0] || "");
    const hourlyIdx: number[] = [];
    if (Array.isArray(hourly.time)) {
        for (let i = 0; i < hourly.time.length; i++) {
            if (String(hourly.time[i]).slice(0, 10) === todayStr) hourlyIdx.push(i);
        }
    }
    const hourlyHTML = hourlyIdx.length
        ? `<div class="syfe-extra-weather-hourly">${hourlyIdx.map(i => {
            const hh = clockOfIso(hourly.time[i]) || String(hourly.time[i]).slice(11, 16);
            const t = Math.round(Number(hourly.temperature_2m?.[i]));
            const code = Number(hourly.weather_code?.[i] ?? cur.weather_code ?? 0);
            const rain = Number(hourly.precipitation_probability?.[i] ?? 0);
            return `<div class="syfe-extra-weather-hour" title="${esc(weatherText(code))} · ${t}°C${rain ? ` · 降水 ${rain}%` : ""}">
                <span>${esc(hh)}</span><b>${esc(weatherIcon(code))}</b><span>${t}°</span>${rain > 0 ? `<em>${rain}%</em>` : ""}
            </div>`;
        }).join("")}</div>`
        : "";
    const astroParts: string[] = [];
    if (sunrise) astroParts.push(`🌅 日出 ${esc(sunrise)}`);
    if (sunset) astroParts.push(`🌇 日落 ${esc(sunset)}`);
    astroParts.push(`${moon.emoji} ${esc(moon.name)} ${moon.illumination}%`);
    const uv = daily.uv_index_max?.[0];
    const detailItems: Array<[string, string]> = [
        ["💧 湿度", `${cur.relative_humidity_2m ?? "—"}%`],
        ["🌡️ 体感", cur.apparent_temperature !== undefined ? `${Math.round(Number(cur.apparent_temperature))}°` : "—"],
        ["🌬️ 风速", `${cur.wind_speed_10m ?? "—"} km/h ${windDirText(cur.wind_direction_10m)}`],
        ["🌧️ 降水概率", daily.precipitation_probability_max?.[0] !== undefined ? `${daily.precipitation_probability_max[0]}%` : "—"],
        ["☀️ 紫外线", uv !== undefined ? String(uv) : "—"],
        ["🧭 气压", cur.pressure_msl !== undefined ? `${Math.round(Number(cur.pressure_msl))} hPa` : "—"],
    ];
    const styleRaw = readLS(FEED_LS.weatherStyle, "classic");
    const style = ["classic", "compact", "forecast", "clock", "moon", "daylight", "horizon"].includes(styleRaw) ? styleRaw : "classic";
    const updatedHTML = updated ? `<div class="syfe-start__dash-time">更新于 ${updated}</div>` : "";
    const mainHeader = `<div class="syfe-extra-weather-main">
            <span class="syfe-extra-weather-temp">${esc(weatherIcon(Number(cur.weather_code ?? 0)))} ${Math.round(Number(cur.temperature_2m))}°</span>
            <div><b>${esc(weatherText(Number(cur.weather_code)))}</b><div class="syfe-start__dash-time">${esc(data.city || "")} · 湿度 ${cur.relative_humidity_2m ?? "—"}% · 风速 ${cur.wind_speed_10m ?? "—"} km/h</div></div>
        </div>`;
    const detailsHTML = `<div class="syfe-extra-weather-details">${detailItems.map(([k, v]) => `<span>${k} <b>${esc(v)}</b></span>`).join("")}</div>`;
    const daysHTML = `<div class="syfe-extra-weather-days syfe-extra-weather-days--7">${days.map((d: any) => `<span title="${esc(weatherText(d.code))}">
            <em>${esc(d.day)}</em><b>${esc(weatherIcon(d.code))}</b><span>${Math.round(Number(d.min))}~${Math.round(Number(d.max))}°</span>${d.rain > 0 ? `<small>💧${d.rain}%</small>` : ""}
        </span>`).join("")}</div>`;
    const hourlyBlock = hourlyHTML ? `<div class="syfe-extra-weather-sub">今日逐小时</div>${hourlyHTML}` : "";
    const astroHTML = `<div class="syfe-extra-weather-astro">${astroParts.join(" · ")}</div>`;
    const isDay = cur.is_day === 1 || cur.is_day === true || (sunrise && sunset && new Date().getHours() >= 6 && new Date().getHours() < 18);
    let body = "";
    if (style === "compact") {
        body = `<div class="syfe-extra-wx-compact">
            <span class="syfe-extra-wx-compact__icon">${esc(weatherIcon(Number(cur.weather_code ?? 0)))}</span>
            <b class="syfe-extra-wx-compact__temp">${Math.round(Number(cur.temperature_2m))}°</b>
            <div class="syfe-extra-wx-compact__meta"><b>${esc(weatherText(Number(cur.weather_code)))}</b><span>${esc(data.city || "")} · 体感 ${cur.apparent_temperature !== undefined ? Math.round(Number(cur.apparent_temperature)) + "°" : "—"} · ${cur.relative_humidity_2m ?? "—"}%</span></div>
            <span class="fn__flex-1"></span>
            <span class="syfe-start__dash-time">${updated ? esc(updated) : ""}</span>
        </div>
        <div class="syfe-extra-weather-details">${detailItems.slice(0, 4).map(([k, v]) => `<span>${k} <b>${esc(v)}</b></span>`).join("")}</div>`;
    } else if (style === "forecast") {
        body = `${mainHeader}${daysHTML}${hourlyBlock}${astroHTML}${updatedHTML}`;
    } else if (style === "clock") {
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, "0");
        const mm = String(now.getMinutes()).padStart(2, "0");
        const dateTxt = now.toLocaleDateString("zh-CN", {month: "long", day: "numeric", weekday: "short"});
        body = `<div class="syfe-extra-wx-clock">
            <div class="syfe-extra-wx-clock__time">${hh}:${mm}</div>
            <div class="syfe-extra-wx-clock__date">${esc(dateTxt)} · ${esc(data.city || "")}</div>
            <div class="syfe-extra-wx-clock__now">${esc(weatherIcon(Number(cur.weather_code ?? 0)))} <b>${Math.round(Number(cur.temperature_2m))}°</b> ${esc(weatherText(Number(cur.weather_code)))}</div>
        </div>${daysHTML}${updatedHTML}`;
    } else if (style === "moon") {
        body = `${mainHeader}<div class="syfe-extra-wx-astro-inline">${weatherAstroInnerHTML(data, time)}</div>`;
    } else if (style === "daylight") {
        const curPeriod = astroParts.join(" · ");
        body = `<div class="syfe-extra-wx-daylight-head">${esc(weatherIcon(Number(cur.weather_code ?? 0)))} <b>${Math.round(Number(cur.temperature_2m))}°</b> <span>${esc(data.city || "")} · ${esc(weatherText(Number(cur.weather_code)))}</span></div>
            <div class="syfe-extra-wx-astro-inline">${weatherAstroInnerHTML(data, time)}</div>
            <div class="syfe-extra-weather-astro">${curPeriod}</div>`;
    } else if (style === "horizon") {
        const today = days[0] || {};
        const skyCls = isDay ? ((Number(cur.weather_code ?? 0) >= 51) ? "is-day is-rain" : "is-day") : "is-night";
        body = `<div class="syfe-extra-wx-horizon ${skyCls}">
            <div class="syfe-extra-wx-horizon__sky">
                <div class="syfe-extra-wx-horizon__city">${esc(data.city || "")}${updated ? ` · ${esc(updated)}` : ""}</div>
                <div class="syfe-extra-wx-horizon__temp">${esc(weatherIcon(Number(cur.weather_code ?? 0)))} ${Math.round(Number(cur.temperature_2m))}°</div>
                <div class="syfe-extra-wx-horizon__cond">${esc(weatherText(Number(cur.weather_code)))} · 最高 ${today.max !== undefined ? Math.round(Number(today.max)) + "°" : "—"} / 最低 ${today.min !== undefined ? Math.round(Number(today.min)) + "°" : "—"}</div>
            </div>
            <div class="syfe-extra-wx-horizon__foot">${astroParts.join(" · ")}</div>
        </div>${daysHTML}${detailsHTML}`;
    } else {
        body = `${mainHeader}${detailsHTML}${daysHTML}${hourlyBlock}${astroHTML}${updatedHTML}`;
    }
    return `<div class="syfe-extra-weather-sc syfe-extra-weather-sc--${esc(style)}">${body}</div>`;
}

export interface RssItem {
    id: string;
    title: string;
    link: string;
    date: string;
    author?: string;
    categories?: string[];
    content?: string;
    excerpt?: string;
}

function rssHash(s: string): string {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}

function rssHasHttpLink(link: string): boolean {
    return /^https?:\/\//i.test(String(link || "").trim());
}

export function normalizeRssItem(raw: any): RssItem {
    const title = String(raw?.title || "").trim();
    const link = String(raw?.link || "").trim();
    const date = String(raw?.date || "");
    const id = String(raw?.id || rssHash(`${link}|${title}|${date}`));
    const content = String(raw?.content || "");
    const excerpt = String(raw?.excerpt || content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180));
    const categories = Array.isArray(raw?.categories) ? raw.categories.map((x: any) => String(x || "")).filter(Boolean) : [];
    return {id, title, link, date, author: raw?.author ? String(raw.author) : "", categories, content, excerpt};
}

export interface RssFeed {
    id: string;
    url: string;
    title?: string;
}

interface RssFeedCache {
    time: number;
    title: string;
    url: string;
    items: RssItem[];
}

interface RssCacheStore {
    time: number;
    activeId?: string;
    feeds: Record<string, RssFeedCache>;
    /** 兼容早期单订阅源读取方（只保留最近一次刷新源） */
    title?: string;
    url?: string;
    items?: RssItem[];
}

function rssFeedIdForUrl(url: string): string {
    return "f" + rssHash(url.trim());
}

function readRssFeeds(): RssFeed[] {
    try {
        const raw = localStorage.getItem(FEED_LS.rssFeeds);
        if (raw !== null) {
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return [];
            const seen = new Set<string>();
            const out: RssFeed[] = [];
            for (const f of arr) {
                const url = String(f?.url || "").trim();
                if (!url) continue;
                const id = String(f?.id || rssFeedIdForUrl(url));
                if (seen.has(id)) continue;
                seen.add(id);
                out.push({id, url, ...(f?.title ? {title: String(f.title)} : {})});
            }
            return out;
        }
    } catch {
        // fall through to legacy migration
    }
    const legacyUrl = readLS(FEED_LS.rssUrl, "").trim();
    if (!legacyUrl) return [];
    const cache = readJSON<any>(FEED_LS.rssCache, null);
    const title = cache?.url === legacyUrl ? String(cache?.title || "") : "";
    return [{id: rssFeedIdForUrl(legacyUrl), url: legacyUrl, ...(title ? {title} : {})}];
}

function writeRssFeeds(feeds: RssFeed[]): void {
    writeJSON(FEED_LS.rssFeeds, feeds.map(f => ({id: f.id, url: f.url, ...(f.title ? {title: f.title} : {})})));
}

function upsertRssFeed(feed: RssFeed): {feeds: RssFeed[]; added: boolean} {
    const feeds = readRssFeeds();
    const idx = feeds.findIndex(f => f.id === feed.id || f.url === feed.url);
    if (idx >= 0) {
        feeds[idx] = {...feeds[idx], ...(feed.title ? {title: feed.title} : {})};
        writeRssFeeds(feeds);
        return {feeds, added: false};
    }
    feeds.push(feed);
    writeRssFeeds(feeds);
    return {feeds, added: true};
}

function readRssStore(): RssCacheStore {
    const cache = readJSON<any>(FEED_LS.rssCache, null);
    if (cache && cache.feeds && typeof cache.feeds === "object" && !Array.isArray(cache.feeds)) {
        const feeds: Record<string, RssFeedCache> = {};
        for (const id of Object.keys(cache.feeds)) {
            const c = cache.feeds[id];
            if (!c || typeof c !== "object") continue;
            feeds[id] = {
                time: Number(c.time) || 0,
                title: String(c.title || ""),
                url: String(c.url || ""),
                items: Array.isArray(c.items) ? c.items.map(normalizeRssItem) : [],
            };
        }
        return {time: Number(cache.time) || 0, activeId: String(cache.activeId || ""), feeds};
    }
    // 旧版单源缓存 → 多源结构
    if (cache && Array.isArray(cache.items)) {
        const url = String(cache.url || readLS(FEED_LS.rssUrl, "") || "").trim();
        const id = url ? rssFeedIdForUrl(url) : "legacy";
        return {
            time: Number(cache.time) || 0,
            activeId: id,
            feeds: {[id]: {time: Number(cache.time) || 0, title: String(cache.title || ""), url, items: cache.items.map(normalizeRssItem)}},
        };
    }
    return {time: 0, activeId: "", feeds: {}};
}

function writeRssStore(store: RssCacheStore): void {
    const feeds = readRssFeeds();
    let activeId = store.activeId && store.feeds[store.activeId] ? store.activeId : "";
    if (!activeId) activeId = readRssActiveId(feeds);
    const active = store.feeds[activeId] || null;
    writeJSON(FEED_LS.rssCache, {
        time: store.time || Date.now(),
        activeId,
        feeds: store.feeds,
        ...(active ? {title: active.title, url: active.url, items: active.items} : {}),
    });
}

function readRssActiveId(feeds: RssFeed[] = readRssFeeds()): string {
    const saved = readLS(FEED_LS.rssActiveFeed, "");
    if (saved && feeds.some(f => f.id === saved)) return saved;
    const store = readRssStore();
    if (store.activeId && feeds.some(f => f.id === store.activeId)) return store.activeId;
    return feeds[0]?.id || "";
}

function activeRssFeedContext(): {feed: RssFeed | null; cache: RssFeedCache | null; feeds: RssFeed[]} {
    const feeds = readRssFeeds();
    const store = readRssStore();
    const activeId = readRssActiveId(feeds);
    const feed = feeds.find(f => f.id === activeId) || feeds[0] || null;
    const cache = feed ? (store.feeds[feed.id] || null) : null;
    return {feed, cache, feeds};
}

function rssFeedDisplayName(feed: RssFeed, cache?: RssFeedCache | null): string {
    if (feed.title) return feed.title;
    if (cache?.title) return cache.title;
    try {
        return new URL(feed.url).hostname.replace(/^www\./, "");
    } catch {
        return feed.url.slice(0, 32) || "订阅源";
    }
}

function readRssCacheItems(feedId?: string): RssItem[] {
    const feeds = readRssFeeds();
    const store = readRssStore();
    const id = feedId || readRssActiveId(feeds);
    let cache = id ? store.feeds[id] : null;
    // 兼容没有 URL 记录的历史缓存：仅在完全没有选中源时取第一个缓存
    if (!cache && !feedId) cache = Object.values(store.feeds)[0] || null;
    return cache && Array.isArray(cache.items) ? cache.items : [];
}

function readRssReadSet(): Set<string> {
    const arr = readJSON<any>(FEED_LS.rssRead, []);
    return new Set(Array.isArray(arr) ? arr.map((x: any) => String(x)) : []);
}

function writeRssReadSet(set: Set<string>): void {
    const arr = Array.from(set).slice(-3000);
    if (!arr.length) {
        try { localStorage.removeItem(FEED_LS.rssRead); } catch { /* ignore */ }
    } else {
        writeJSON(FEED_LS.rssRead, arr);
    }
}

function markRssRead(id: string, read: boolean): void {
    if (!id) return;
    const set = readRssReadSet();
    if (read) set.add(id); else set.delete(id);
    writeRssReadSet(set);
    rerenderRssFromCache();
}

function rssFeedTabsHTML(): string {
    const feeds = readRssFeeds();
    if (!feeds.length) return `<span class="syfe-rss-feed-empty">还没有订阅源，填写链接后点「刷新」添加</span>`;
    const store = readRssStore();
    const activeId = readRssActiveId(feeds);
    const readSet = readRssReadSet();
    return feeds.map(f => {
        const cache = store.feeds[f.id] || null;
        const items = cache ? cache.items : [];
        const unread = items.filter(it => !readSet.has(it.id)).length;
        return `<span class="syfe-rss-feed${f.id === activeId ? " is-active" : ""}" data-extra-action="rss-select-feed" data-feed-id="${escAttr(f.id)}" title="${escAttr(f.url)}">
            <span class="syfe-rss-feed-name">${esc(rssFeedDisplayName(f, cache))}</span>
            ${unread ? `<em class="syfe-rss-feed-unread">${unread}</em>` : ""}
            <button type="button" class="syfe-rss-feed-remove" data-extra-action="rss-remove-feed" data-feed-id="${escAttr(f.id)}" title="移除这个订阅源">×</button>
        </span>`;
    }).join("");
}

function syncRssUrlInputs(url: string): void {
    document.querySelectorAll("[data-extra-field='rssUrl']").forEach(el => {
        const input = el as HTMLInputElement;
        if (input.value !== url) input.value = url;
    });
}

export function rerenderRssFromCache(): void {
    setHTML("syfe-extra-rss-feeds", rssFeedTabsHTML());
    const {feed, cache} = activeRssFeedContext();
    if (cache && Array.isArray(cache.items)) {
        setHTML("syfe-extra-rss", rssResultHTML(cache.items, cache.title || feed?.url || "订阅更新"));
    } else {
        setHTML("syfe-extra-rss", `<div class="syfe-start__dash-empty">${feed ? "点击刷新获取订阅源内容" : "输入订阅链接后点击刷新"}</div>`);
    }
}

export function selectRssFeed(feedId: string): void {
    const feeds = readRssFeeds();
    const feed = feeds.find(f => f.id === feedId);
    if (!feed) return;
    writeLS(FEED_LS.rssActiveFeed, feed.id);
    writeLS(FEED_LS.rssUrl, feed.url);
    const store = readRssStore();
    store.activeId = feed.id;
    writeRssStore(store);
    syncRssUrlInputs(feed.url);
    rerenderRssFromCache();
}

export function removeRssFeed(feedId: string): void {
    if (!feedId) return;
    const feeds = readRssFeeds();
    const removed = feeds.find(f => f.id === feedId);
    const rest = feeds.filter(f => f.id !== feedId);
    writeRssFeeds(rest);
    const store = readRssStore();
    delete store.feeds[feedId];
    if (store.activeId === feedId || !store.feeds[store.activeId || ""]) store.activeId = rest[0]?.id || "";
    writeRssStore(store);
    if (readLS(FEED_LS.rssActiveFeed, "") === feedId) writeLS(FEED_LS.rssActiveFeed, store.activeId || "");
    if (removed && readLS(FEED_LS.rssUrl, "") === removed.url) writeLS(FEED_LS.rssUrl, rest[0]?.url || "");
    syncRssUrlInputs(rest[0]?.url || "");
    rerenderRssFromCache();
}

function rssResultHTML(items: any[], title?: string): string {
    const norm = items.map(normalizeRssItem);
    if (!norm.length) return `<div class="syfe-start__dash-empty">订阅源里没有条目</div>`;
    const readSet = readRssReadSet();
    const unreadOnly = readLS(FEED_LS.rssUnreadOnly, "0") === "1";
    const unread = norm.filter(it => !readSet.has(it.id)).length;
    const shown = unreadOnly ? norm.filter(it => !readSet.has(it.id)) : norm;
    const rows = shown.slice(0, 12).map(it => `<div class="syfe-start__dash-row syfe-extra-rss-row${readSet.has(it.id) ? " is-read" : ""}" data-extra-action="rss-open" data-rss-id="${escAttr(it.id)}" title="${escAttr(it.excerpt || it.link || it.title)}">
        <span class="syfe-rss-dot${readSet.has(it.id) ? " is-read" : ""}"></span>
        <span class="syfe-start__dash-doc">${esc(it.title || "未命名")}</span>
        <span class="syfe-start__dash-time">${esc(String(it.date || "").slice(0, 16))}</span>
    </div>`).join("");
    return `<div class="syfe-extra-rss-head">${esc(title || "订阅更新")} · ${norm.length} 条 · ${unread} 未读${unreadOnly ? "（仅未读）" : ""}</div>${rows || `<div class="syfe-start__dash-empty">${unreadOnly ? "没有未读条目" : "订阅源里没有条目"}</div>`}`;
}

function sparklineSVG(values: number[], up: boolean): string {
    const nums = values.filter(v => Number.isFinite(v));
    if (nums.length < 2) return "";
    const w = 64, h = 18;
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    const span = max - min || 1;
    const pts = nums.map((v, i) => `${(i / (nums.length - 1) * w).toFixed(1)},${(h - 1 - (v - min) / span * (h - 2)).toFixed(1)}`).join(" ");
    return `<svg class="syfe-extra-market-spark ${up ? "is-up" : "is-down"}" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><polyline fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" points="${pts}"/></svg>`;
}

const MARKET_VIEWS: Array<[string, string]> = [
    ["list", "列表"],
    ["spotlight", "焦点图表"],
    ["edge", "全宽图表"],
    ["tiles", "磁贴"],
    ["ticker", "行情条"],
    ["portfolio", "持仓组合"],
];
const MARKET_COLOR_MODES: Array<[string, string]> = [
    ["green", "绿涨红跌"],
    ["red", "红涨绿跌"],
];

interface MarketHolding {qty: number; cost?: number}

function parseMarketHoldings(raw: string): Record<string, MarketHolding> {
    const out: Record<string, MarketHolding> = {};
    for (const part of String(raw || "").split(/[,，;\n]+/).map(s => s.trim()).filter(Boolean)) {
        const segs = part.split(/[:：]/).map(s => s.trim());
        const symbol = (segs[0] || "").toUpperCase();
        const qty = Number(segs[1]);
        if (!symbol || !Number.isFinite(qty)) continue;
        const cost = segs[2] !== undefined && segs[2] !== "" ? Number(segs[2]) : undefined;
        out[symbol] = {qty, cost: cost !== undefined && Number.isFinite(cost) ? cost : undefined};
    }
    return out;
}

function marketPctClass(pct: number): string {
    return pct > 0 ? "is-up" : pct < 0 ? "is-down" : "";
}

function marketPctText(pct: number): string {
    return `${pct > 0 ? "+" : ""}${pct.toFixed(2)}%`;
}

function marketEdgeChartSVG(values: number[], up: boolean): string {
    const pts = values.filter(v => Number.isFinite(v));
    if (pts.length < 2) return `<div class="syfe-start__dash-empty">暂无走势数据</div>`;
    const w = 320;
    const h = 100;
    const pad = 6;
    const min = Math.min(...pts);
    const max = Math.max(...pts);
    const span = max - min || 1;
    const coords = pts.map((v, i) => {
        const x = (i / (pts.length - 1)) * (w - pad * 2) + pad;
        const y = h - pad - ((v - min) / span) * (h - pad * 2);
        return [x, y] as const;
    });
    const poly = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
    const area = `${coords[0][0].toFixed(1)},${h} ${poly} ${coords[coords.length - 1][0].toFixed(1)},${h}`;
    const color = up ? "#16a34a" : "#dc2626";
    return `<svg class="syfe-extra-market-edge__svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-label="近期走势">
        <path d="M ${area} Z" fill="${color}" opacity="0.14"></path>
        <polyline fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${poly}"></polyline>
    </svg>`;
}

function marketResultHTML(items: any[], time?: number): string {
    if (!items.length) return `<div class="syfe-start__dash-empty">没有行情数据</div>`;
    const updated = time ? new Date(time).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"}) : "";
    const updatedHTML = updated ? `<div class="syfe-start__dash-time">更新于 ${updated}</div>` : "";
    const viewRaw = readLS(FEED_LS.marketView, "list");
    const view = MARKET_VIEWS.some(([id]) => id === viewRaw) ? viewRaw : "list";
    const colorMode = readLS(FEED_LS.marketColorMode, "green") === "red" ? "red" : "green";
    const wrap = (html: string) => `<div class="syfe-extra-market-root${colorMode === "red" ? " is-red-up" : ""}" data-market-color="${colorMode}">${html}</div>`;
    const query = readLS(FEED_LS.marketQuery, "").trim().toLowerCase();
    const filtered = query ? items.filter(it => `${it.symbol || ""} ${it.name || ""}`.toLowerCase().includes(query)) : items;
    if (!filtered.length) return wrap(`<div class="syfe-start__dash-empty">没有匹配「${esc(query)}」的标的</div>`);
    const rows = filtered.map(it => {
        const pct = Number(it.changePct) || 0;
        const cls = marketPctClass(pct);
        const quoteUrl = `https://finance.yahoo.com/quote/${encodeURIComponent(String(it.symbol || ""))}`;
        const spark = Array.isArray(it.spark) ? sparklineSVG(it.spark.map(Number), pct >= 0) : "";
        const price = it.price !== undefined && Number.isFinite(Number(it.price)) ? Number(it.price).toFixed(2) : "—";
        return {it, pct, cls, quoteUrl, spark, price};
    });
    if (view === "tiles") {
        return wrap(`<div class="syfe-extra-market-tiles">${rows.map(r => `<div class="syfe-extra-market-tile" data-extra-action="open-url" data-url="${escAttr(r.quoteUrl)}" title="${escAttr(r.it.name || r.it.symbol || "")}">
            <div class="syfe-extra-market-tile__head"><b>${esc(r.it.symbol)}</b><span class="syfe-extra-market-tile__name">${esc(r.it.name || "")}</span></div>
            <div class="syfe-extra-market-tile__price">${r.price}</div>
            <div class="syfe-extra-market-tile__row"><span class="${r.cls}">${r.pct > 0 ? "+" : ""}${r.pct.toFixed(2)}%</span>${r.spark}</div>
        </div>`).join("")}</div>${updatedHTML}`);
    }
    if (view === "edge") {
        const hero = rows[0];
        const chart = marketEdgeChartSVG(Array.isArray(hero.it.spark) ? hero.it.spark.map(Number) : [], hero.pct >= 0);
        return wrap(`<div class="syfe-extra-market-edge" data-extra-action="open-url" data-url="${escAttr(hero.quoteUrl)}">
            <div class="syfe-extra-market-edge__head"><b>${esc(hero.it.symbol)}</b><span>${esc(hero.it.name || "")}</span><span class="fn__flex-1"></span><span class="${hero.cls}">${hero.pct > 0 ? "+" : ""}${hero.pct.toFixed(2)}%</span></div>
            <div class="syfe-extra-market-edge__price">${hero.price}</div>
            <div class="syfe-extra-market-edge__chart">${chart}</div>
            ${rows.length > 1 ? `<div class="syfe-extra-market-edge__strip">${rows.slice(1).map(r => `<span class="syfe-extra-market-edge__chip" data-extra-action="open-url" data-url="${escAttr(r.quoteUrl)}"><b>${esc(r.it.symbol)}</b> ${r.price} <em class="${r.cls}">${r.pct > 0 ? "+" : ""}${r.pct.toFixed(2)}%</em></span>`).join("")}</div>` : ""}
        </div>${updatedHTML}`);
    }
    if (view === "spotlight") {
        const hero = rows[0];
        return wrap(`<div class="syfe-extra-market-hero" data-extra-action="open-url" data-url="${escAttr(hero.quoteUrl)}">
            <div class="syfe-extra-market-hero__head"><b>${esc(hero.it.symbol)}</b> <span>${esc(hero.it.name || "")}</span></div>
            <div class="syfe-extra-market-hero__price">${hero.price}</div>
            <div class="syfe-extra-market-hero__pct ${hero.cls}">${hero.pct > 0 ? "+" : ""}${hero.pct.toFixed(2)}%</div>
            <div class="syfe-extra-market-hero__spark">${hero.spark}</div>
        </div>
        <div class="syfe-extra-market-rest">${rows.slice(1).map(r => `<div class="syfe-start__dash-row syfe-extra-market-row" data-extra-action="open-url" data-url="${escAttr(r.quoteUrl)}">
            <span class="syfe-start__dash-doc"><b>${esc(r.it.symbol)}</b> ${esc(r.it.name || "")}</span>
            <span class="syfe-extra-market-right">${r.spark}<span class="syfe-start__dash-time ${r.cls}">${r.price} · ${r.pct > 0 ? "+" : ""}${r.pct.toFixed(2)}%</span></span>
        </div>`).join("")}</div>${updatedHTML}`);
    }
    if (view === "ticker") {
        return wrap(`<div class="syfe-extra-market-ticker">${rows.map(r => `<span class="syfe-extra-market-tick" data-extra-action="open-url" data-url="${escAttr(r.quoteUrl)}" title="${escAttr(r.it.name || r.it.symbol || "")}"><b>${esc(r.it.symbol)}</b> ${r.price} <em class="${r.cls}">${r.pct > 0 ? "+" : ""}${r.pct.toFixed(2)}%</em></span>`).join("")}</div>${updatedHTML}`);
    }
    if (view === "portfolio") {
        const holdings = parseMarketHoldings(readLS(FEED_LS.marketHoldings, ""));
        const matched = rows.map(r => {
            const h = holdings[String(r.it.symbol || "").toUpperCase()];
            return h ? {...r, h} : null;
        }).filter(Boolean) as Array<typeof rows[number] & {h: MarketHolding}>;
        if (!matched.length) {
            return wrap(`<div class="syfe-start__dash-empty">持仓组合：在下方持仓框按「代码:数量[:成本价]」填写，如 AAPL:10:180,MSFT:5。当前行情代码中没有匹配项。</div>${updatedHTML}`);
        }
        let totalValue = 0, knownCost = 0, knownValue = 0;
        const portfolioRows = matched.map(r => {
            const price = Number(r.it.price) || 0;
            const value = price * r.h.qty;
            totalValue += value;
            let gainHTML = `<span class="syfe-start__dash-time">—</span>`;
            if (r.h.cost !== undefined) {
                const cost = r.h.cost * r.h.qty;
                const gain = value - cost;
                const gp = cost ? (gain / cost) * 100 : 0;
                knownCost += cost;
                knownValue += value;
                gainHTML = `<span class="syfe-start__dash-time ${marketPctClass(gain)}">${gain >= 0 ? "+" : ""}${gain.toFixed(2)} (${marketPctText(gp)})</span>`;
            }
            return `<div class="syfe-start__dash-row syfe-extra-market-row" data-extra-action="open-url" data-url="${escAttr(r.quoteUrl)}">
                <span class="syfe-start__dash-doc"><b>${esc(r.it.symbol)}</b> <span class="syfe-start__dash-time">${r.h.qty} 股 × ${r.price}</span></span>
                <span class="syfe-extra-market-right">${gainHTML}<span class="syfe-start__dash-time">市值 ${value.toFixed(2)}</span></span>
            </div>`;
        }).join("");
        const knownGain = knownValue - knownCost;
        const knownPct = knownCost ? (knownGain / knownCost) * 100 : 0;
        const summary = `<div class="syfe-extra-market-portfolio">
            <div><span>总市值</span><b>${totalValue.toFixed(2)}</b></div>
            <div><span>已知成本</span><b>${knownCost ? knownCost.toFixed(2) : "—"}</b></div>
            <div><span>浮动盈亏</span><b class="${marketPctClass(knownGain)}">${knownCost ? `${knownGain >= 0 ? "+" : ""}${knownGain.toFixed(2)} (${marketPctText(knownPct)})` : "—"}</b></div>
        </div>`;
        return wrap(`${summary}${portfolioRows}${updatedHTML}`);
    }
    return wrap(rows.map(r => `<div class="syfe-start__dash-row syfe-extra-market-row" data-extra-action="open-url" data-url="${escAttr(r.quoteUrl)}" title="在 Yahoo Finance 查看 ${escAttr(r.it.symbol || "")}">
            <span class="syfe-start__dash-doc"><b>${esc(r.it.symbol)}</b> ${esc(r.it.name || "")}</span>
            <span class="syfe-extra-market-right">${r.spark}<span class="syfe-start__dash-time ${r.cls}">${r.price} · ${r.pct > 0 ? "+" : ""}${r.pct.toFixed(2)}%</span></span>
        </div>`).join("") + updatedHTML);
}

const WEATHER_STYLES: Array<[string, string]> = [
    ["classic", "经典完整"],
    ["compact", "紧凑"],
    ["forecast", "七日元预报"],
    ["clock", "时钟"],
    ["moon", "月相"],
    ["daylight", "日光轨迹"],
    ["horizon", "天际"],
];

export function rerenderWeatherFromCache(): void {
    const cache = readJSON<any>(FEED_LS.weatherCache, null);
    if (cache && cache.data) setHTML("syfe-extra-weather", weatherResultHTML(cache.data, cache.time));
}

export function weatherCardInnerHTML(): string {
    const city = readLS(FEED_LS.weatherCity, "深圳") || "深圳";
    const style = readLS(FEED_LS.weatherStyle, "classic") || "classic";
    const cache = readJSON<any>(FEED_LS.weatherCache, null);
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="weatherCity" placeholder="城市（如 深圳 / Beijing）" value="${escAttr(city)}">
        <select class="b3-select syfe-extra-wx-style" data-extra-field="weatherStyle" title="天气卡片样式">
            ${WEATHER_STYLES.map(([id, label]) => `<option value="${id}"${id === style ? " selected" : ""}>${label}</option>`).join("")}
        </select>
        <button class="b3-button b3-button--outline" data-extra-action="weather-refresh">刷新</button>
    </div>
    <div id="syfe-extra-weather" class="syfe-extra-result">${cache && cache.data ? weatherResultHTML(cache.data, cache.time) : `<div class="syfe-start__dash-empty">点击刷新获取天气（Open-Meteo 免费接口）</div>`}</div>`;
}

export function rssCardInnerHTML(): string {
    const {feed, cache} = activeRssFeedContext();
    const url = readLS(FEED_LS.rssUrl, feed?.url || "") || feed?.url || "";
    const openMode = readLS(FEED_LS.rssOpenMode, "browser") === "reader" ? "reader" : "browser";
    const unreadOnly = readLS(FEED_LS.rssUnreadOnly, "0") === "1";
    const imgPolicy = readLS(FEED_LS.rssImages, "ask");
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="rssUrl" placeholder="RSS / Atom 订阅链接…" value="${escAttr(url)}">
        <button class="b3-button b3-button--outline" data-extra-action="rss-refresh">刷新</button>
        <button class="b3-button b3-button--outline" data-extra-action="rss-refresh-all" title="刷新全部订阅源">刷新全部</button>
        <button class="b3-button b3-button--outline" data-extra-action="rss-open-reader" title="在阅读器中打开订阅条目">阅读器</button>
    </div>
    <div id="syfe-extra-rss-feeds" class="syfe-rss-feeds">${rssFeedTabsHTML()}</div>
    <div class="syfe-extra-inline syfe-extra-rss-tools">
        <select class="b3-select" data-extra-field="rssOpenMode" title="点击订阅条目时的打开方式">
            <option value="browser"${openMode === "browser" ? " selected" : ""}>点击：浏览器</option>
            <option value="reader"${openMode === "reader" ? " selected" : ""}>点击：阅读器</option>
        </select>
        <button class="b3-button b3-button--outline${unreadOnly ? " is-active" : ""}" data-extra-action="rss-toggle-unread">仅未读</button>
        <button class="b3-button b3-button--outline" data-extra-action="rss-mark-all">全部已读</button>
        <select class="b3-select" data-extra-field="rssImages" title="阅读器图片策略">
            <option value="ask"${imgPolicy === "ask" ? " selected" : ""}>图片：询问</option>
            <option value="always"${imgPolicy === "always" ? " selected" : ""}>图片：始终加载</option>
            <option value="never"${imgPolicy === "never" ? " selected" : ""}>图片：从不加载</option>
        </select>
        <button class="b3-button b3-button--outline" data-extra-action="rss-note-template" title="编辑保存为笔记的模板（文件名、属性、正文）">笔记模板</button>
    </div>
    <div id="syfe-extra-rss" class="syfe-extra-result">${cache && Array.isArray(cache.items) ? rssResultHTML(cache.items, cache.title || cache.url || "订阅更新") : `<div class="syfe-start__dash-empty">${feed ? "点击刷新获取订阅源内容" : "输入订阅链接后点击刷新"}</div>`}</div>`;
}

export function toggleRssUnreadOnly(): void {
    const next = readLS(FEED_LS.rssUnreadOnly, "0") !== "1";
    writeLS(FEED_LS.rssUnreadOnly, next ? "1" : "0");
    document.querySelectorAll("[data-extra-action='rss-toggle-unread']").forEach(btn => btn.classList.toggle("is-active", next));
    rerenderRssFromCache();
}

export function markAllRssRead(): void {
    const store = readRssStore();
    const set = readRssReadSet();
    let any = false;
    for (const cache of Object.values(store.feeds)) {
        for (const it of cache.items || []) { set.add(it.id); any = true; }
    }
    if (!any) return;
    writeRssReadSet(set);
    rerenderRssFromCache();
}

function openExternalRssUrl(plugin: any, url: string): void {
    if (!rssHasHttpLink(url)) return;
    try {
        if (typeof plugin?.openUrl === "function") plugin.openUrl(url);
        else window.open(url, "_blank", "noopener");
    } catch {
        window.open(url, "_blank", "noopener");
    }
}

async function copyRssText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand("copy");
            ta.remove();
            return ok;
        } catch {
            return false;
        }
    }
}

interface RssSanitized {
    html: string;
    blockedImages: number;
}

// Feed 正文在惰性 template 中清理：脚本/框架/表单/样式全部丢弃，属性白名单，
// 外链补 noopener，图片按策略惰性加载、去 referrer、去掉追踪像素。
function sanitizeRssContent(rawHtml: string, allowImages: boolean): RssSanitized {
    const tpl = document.createElement("template");
    tpl.innerHTML = String(rawHtml || "");
    const dropTags = new Set(["SCRIPT", "STYLE", "IFRAME", "FRAME", "FRAMESET", "FORM", "INPUT", "BUTTON", "SELECT", "TEXTAREA", "OBJECT", "EMBED", "LINK", "META", "BASE", "NOSCRIPT"]);
    let blockedImages = 0;
    tpl.content.querySelectorAll("*").forEach(el => {
        if (dropTags.has(el.tagName)) { el.remove(); return; }
        const rawW = Number(el.getAttribute("width") || 0);
        const rawH = Number(el.getAttribute("height") || 0);
        Array.from(el.attributes).forEach(attr => {
            const name = attr.name.toLowerCase();
            if (name.startsWith("on") || name === "srcdoc") {
                el.removeAttribute(attr.name);
                return;
            }
            const keep = el.tagName === "IMG"
                ? (name === "src" || name === "alt" || name === "title")
                : el.tagName === "A"
                    ? (name === "href" || name === "title")
                    : ["title", "colspan", "rowspan", "start", "datetime"].includes(name);
            if (!keep) el.removeAttribute(attr.name);
        });
        if (el.tagName === "A") {
            const href = (el.getAttribute("href") || "").trim();
            if (rssHasHttpLink(href)) {
                el.setAttribute("target", "_blank");
                el.setAttribute("rel", "noopener noreferrer");
            } else {
                el.removeAttribute("href");
            }
        } else if (el.tagName === "IMG") {
            const src = (el.getAttribute("src") || "").trim();
            const tracking = (rawW > 0 && rawW <= 1 && rawH > 0 && rawH <= 1) || /(?:^|\/)(?:pixel|spacer|tracking)(?:\.|$)/i.test(src);
            if (!src || tracking || !/^(?:https?:|data:image\/)/i.test(src) || !allowImages) {
                el.remove();
                if (!tracking) blockedImages++;
            } else {
                el.setAttribute("loading", "lazy");
                el.setAttribute("referrerpolicy", "no-referrer");
            }
        }
    });
    return {html: tpl.innerHTML, blockedImages};
}

interface RssNoteField {
    name: string;
    type: "text" | "list" | "number" | "checkbox" | "date" | "datetime";
    value: string;
}

interface RssNoteTemplate {
    name: string;
    folder: string;
    fields: RssNoteField[];
    body: string;
}

const RSS_FIELD_TYPES: Array<[RssNoteField["type"], string]> = [
    ["text", "文本"],
    ["list", "列表"],
    ["number", "数字"],
    ["checkbox", "复选框"],
    ["date", "日期"],
    ["datetime", "日期时间"],
];

function defaultRssNoteTemplate(): RssNoteTemplate {
    return {
        name: "{{title|truncate:70}}",
        folder: "rss",
        fields: [
            {name: "source", type: "text", value: "{{link}}"},
            {name: "author", type: "text", value: "{{author}}"},
            {name: "published", type: "date", value: "{{published|date:\"YYYY-MM-DD\"}}"},
            {name: "tags", type: "list", value: "{{categories}}"},
        ],
        body: "{{content}}",
    };
}

function normalizeRssNoteField(raw: any): RssNoteField | null {
    if (!raw || typeof raw !== "object") return null;
    const name = String(raw.name || "").trim().slice(0, 60);
    if (!name) return null;
    const types = RSS_FIELD_TYPES.map(x => x[0]);
    const type = types.includes(raw.type) ? raw.type as RssNoteField["type"] : "text";
    return {name, type, value: String(raw.value ?? "")};
}

function normalizeRssNoteTemplate(raw: any): RssNoteTemplate {
    const def = defaultRssNoteTemplate();
    if (!raw || typeof raw !== "object") return def;
    const fields = Array.isArray(raw.fields) ? raw.fields.map(normalizeRssNoteField).filter(Boolean) as RssNoteField[] : def.fields;
    return {
        name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : def.name,
        folder: typeof raw.folder === "string" ? raw.folder.trim() : def.folder,
        fields,
        body: typeof raw.body === "string" && raw.body.trim() ? raw.body : def.body,
    };
}

function readRssNoteTemplate(): RssNoteTemplate {
    return normalizeRssNoteTemplate(readJSON<any>(FEED_LS.rssNoteTemplate, null));
}

function splitRssTemplateParts(expr: string): string[] {
    const parts: string[] = [];
    let cur = "";
    let quote = "";
    for (let i = 0; i < expr.length; i++) {
        const ch = expr[i];
        if (quote) {
            cur += ch;
            if (ch === quote) quote = "";
        } else if (ch === "\"" || ch === "'") {
            quote = ch;
            cur += ch;
        } else if (ch === "|") {
            parts.push(cur.trim());
            cur = "";
        } else {
            cur += ch;
        }
    }
    parts.push(cur.trim());
    return parts.filter(Boolean);
}

function formatRssDate(raw: string, fmt: string): string {
    const s = String(raw || "").trim();
    if (!s) return "";
    const d = new Date(s.replace(/\//g, "-"));
    if (Number.isNaN(d.getTime())) return s;
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const p2 = (n: number) => String(n).padStart(2, "0");
    const tokens: Record<string, string> = {
        YYYY: String(d.getFullYear()),
        YY: String(d.getFullYear()).slice(-2),
        MMMM: months[d.getMonth()],
        MMM: shortMonths[d.getMonth()],
        MM: p2(d.getMonth() + 1),
        DD: p2(d.getDate()),
        D: String(d.getDate()),
        HH: p2(d.getHours()),
        mm: p2(d.getMinutes()),
        ss: p2(d.getSeconds()),
    };
    return fmt.replace(/YYYY|YY|MMMM|MMM|MM|DD|D|HH|mm|ss/g, tok => tokens[tok] ?? tok);
}

function applyRssFilter(value: string | string[], rawFilter: string): string | string[] {
    const colon = rawFilter.indexOf(":");
    const name = (colon >= 0 ? rawFilter.slice(0, colon) : rawFilter).trim().toLowerCase();
    let arg = colon >= 0 ? rawFilter.slice(colon + 1).trim() : "";
    if ((arg.startsWith("\"") && arg.endsWith("\"")) || (arg.startsWith("'") && arg.endsWith("'"))) arg = arg.slice(1, -1);
    if (Array.isArray(value)) {
        if (name === "join") return value.join(arg || ", ");
        return value.map(v => String(applyRssFilter(String(v), rawFilter)));
    }
    const v = String(value ?? "");
    switch (name) {
        case "lower": return v.toLowerCase();
        case "upper": return v.toUpperCase();
        case "trim": return v.trim();
        case "truncate": {
            const n = Math.max(1, Number(arg) || 40);
            return v.length > n ? v.slice(0, n).trimEnd() + "…" : v;
        }
        case "date": return formatRssDate(v, arg || "YYYY-MM-DD");
        case "wikilink": return `[[${v}]]`;
        case "join": return v;
        default: return v;
    }
}

function rssTemplateVars(item: RssItem, feedTitle: string, feedUrl: string, contentMd: string): Record<string, string | string[]> {
    return {
        title: item.title || "",
        link: item.link || "",
        author: item.author || "",
        published: item.date || "",
        date: item.date || "",
        categories: item.categories || [],
        content: contentMd || item.excerpt || "",
        excerpt: item.excerpt || "",
        feedTitle: feedTitle || "",
        feedUrl: feedUrl || "",
    };
}

function renderRssTemplateString(tpl: string, vars: Record<string, string | string[]>): string {
    return String(tpl || "").replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_m, expr: string) => {
        const parts = splitRssTemplateParts(expr);
        if (!parts.length) return "";
        const key = parts[0].trim();
        let value: string | string[] = vars[key] ?? "";
        for (const filter of parts.slice(1)) value = applyRssFilter(value, filter);
        return Array.isArray(value) ? value.join(", ") : String(value ?? "");
    });
}

function yamlQuote(s: string): string {
    return JSON.stringify(String(s ?? ""));
}

function buildRssNoteContent(tpl: RssNoteTemplate, item: RssItem, feedTitle: string, feedUrl: string, contentMd: string): {name: string; folder: string; markdown: string} {
    const vars = rssTemplateVars(item, feedTitle, feedUrl, contentMd);
    const nameRaw = renderRssTemplateString(tpl.name || "{{title}}", vars).trim() || item.title || "RSS 剪藏";
    const name = sanitizeFilename(nameRaw).slice(0, 90) || "RSS 剪藏";
    const folderRaw = renderRssTemplateString(tpl.folder || "", vars).trim();
    const folder = folderRaw.split("/").map(seg => sanitizeFilename(seg).replace(/^\.+$/, "")).filter(Boolean).join("/");
    const lines: string[] = [];
    for (const field of tpl.fields) {
        const key = String(field.name || "").trim().replace(/[^\w\u4e00-\u9fa5.-]+/g, "_");
        if (!key) continue;
        const rendered = renderRssTemplateString(field.value || "", vars).trim();
        if (field.type === "checkbox") {
            const truthy = /^(1|true|yes|on|是|y)$/i.test(rendered);
            lines.push(`${key}: ${truthy ? "true" : "false"}`);
            continue;
        }
        if (!rendered) continue;
        if (field.type === "number") {
            const n = Number(rendered);
            lines.push(`${key}: ${Number.isFinite(n) ? n : yamlQuote(rendered)}`);
        } else if (field.type === "list") {
            const items = rendered.split(/[,，\n]+/).map(s => s.trim()).filter(Boolean);
            if (!items.length) continue;
            lines.push(`${key}:`);
            for (const it of items) lines.push(`  - ${yamlQuote(it)}`);
        } else {
            lines.push(`${key}: ${yamlQuote(rendered)}`);
        }
    }
    let body = renderRssTemplateString(tpl.body || "{{content}}", vars).trim();
    if (!body) body = contentMd || item.excerpt || item.title || "";
    const fm = lines.length ? `---\n${lines.join("\n")}\n---\n\n` : "";
    return {name, folder, markdown: `${fm}${body}`};
}

function rssHtmlNodeToMd(node: Node, inPre = false): string {
    if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent || "";
        return inPre ? text : text.replace(/[ \t\r\n]+/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    const inner = () => Array.from(el.childNodes).map(ch => rssHtmlNodeToMd(ch, inPre)).join("");
    switch (tag) {
        case "br": return "  \n";
        case "hr": return "\n\n---\n\n";
        case "strong": case "b": {
            const t = inner().trim();
            return t ? `**${t}**` : "";
        }
        case "em": case "i": {
            const t = inner().trim();
            return t ? `*${t}*` : "";
        }
        case "del": case "s": {
            const t = inner().trim();
            return t ? `~~${t}~~` : "";
        }
        case "code": {
            const t = el.textContent || "";
            if (!t) return "";
            return t.includes("`") ? `\`\` ${t} \`\`` : `\`${t}\``;
        }
        case "pre": {
            const raw = (el.textContent || "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
            const lang = el.querySelector("code")?.className?.match(/language-([\w-]+)/)?.[1] || "";
            return `\n\n\`\`\`${lang}\n${raw}\n\`\`\`\n\n`;
        }
        case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": {
            const t = inner().trim();
            return t ? `\n\n${"#".repeat(Number(tag[1]))} ${t}\n\n` : "";
        }
        case "p": {
            const t = inner().trim();
            return t ? `${t}\n\n` : "";
        }
        case "a": {
            const t = inner().trim();
            const href = (el.getAttribute("href") || "").trim();
            if (!href) return t;
            return `[${t || href}](${href})`;
        }
        case "img": {
            const src = (el.getAttribute("src") || "").trim();
            const alt = (el.getAttribute("alt") || "").replace(/]/g, "\\]");
            return src ? `![${alt}](${src})` : "";
        }
        case "blockquote": {
            const t = inner().trim();
            if (!t) return "";
            return `\n\n${t.split("\n").map(line => `> ${line}`.trimEnd()).join("\n")}\n\n`;
        }
        case "ul": case "ol": {
            const ordered = tag === "ol";
            const start = Number(el.getAttribute("start") || 1) || 1;
            const lines: string[] = [];
            let idx = 0;
            Array.from(el.children).forEach(ch => {
                if (ch.tagName.toLowerCase() !== "li") return;
                const body = Array.from(ch.childNodes).map(x => rssHtmlNodeToMd(x, inPre)).join("").trim();
                if (!body) return;
                const prefix = ordered ? `${start + idx}. ` : "- ";
                idx++;
                const indented = body.split("\n").map((line, i) => i === 0 ? prefix + line : " ".repeat(prefix.length) + line).join("\n");
                lines.push(indented);
            });
            return lines.length ? `\n\n${lines.join("\n")}\n\n` : "";
        }
        case "table": {
            const rows: string[] = [];
            Array.from(el.querySelectorAll("tr")).forEach(tr => {
                const cells = Array.from(tr.children).map(td => innerOf(td));
                if (cells.some(c => c)) rows.push(`| ${cells.join(" | ")} |`);
            });
            return rows.length ? `\n\n${rows.join("\n")}\n\n` : "";
        }
        case "script": case "style": return "";
        default: return inner();
    }
    function innerOf(n: Element): string {
        return Array.from(n.childNodes).map(ch => rssHtmlNodeToMd(ch, inPre)).join("").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
    }
}

function rssHtmlToMarkdown(html: string): string {
    const tpl = document.createElement("template");
    tpl.innerHTML = html || "";
    const md = Array.from(tpl.content.childNodes).map(ch => rssHtmlNodeToMd(ch, false)).join("");
    return md.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function getRssContentMarkdown(item: RssItem): Promise<string> {
    const clean = sanitizeRssContent(item.content || item.excerpt || "", true).html;
    let md = "";
    try {
        await ensureSiyuanLute();
        const Lute = (window as any).Lute;
        if (Lute && typeof Lute.Html2Md === "function") md = String(Lute.Html2Md(clean) || "");
    } catch { /* fallback below */ }
    if (!md.trim()) md = rssHtmlToMarkdown(clean);
    if (!md.trim()) md = (item.excerpt || item.title || "").trim();
    return md;
}

function rssFeedContextForItem(item: RssItem): {feedTitle: string; feedUrl: string} {
    const feeds = readRssFeeds();
    const store = readRssStore();
    for (const feed of feeds) {
        const cache = store.feeds[feed.id];
        if (cache && cache.items.some(it => it.id === item.id)) {
            return {feedTitle: rssFeedDisplayName(feed, cache), feedUrl: cache.url || feed.url};
        }
    }
    const {feed, cache} = activeRssFeedContext();
    return {feedTitle: feed ? rssFeedDisplayName(feed, cache) : "", feedUrl: cache?.url || feed?.url || ""};
}

async function saveRssItemAsNote(plugin: any, item: RssItem): Promise<void> {
    try {
        const contentMd = await getRssContentMarkdown(item);
        const tpl = readRssNoteTemplate();
        const ctx = rssFeedContextForItem(item);
        const built = buildRssNoteContent(tpl, item, ctx.feedTitle, ctx.feedUrl, contentMd);
        const notebooks = await lsNotebooks();
        const open = (notebooks || []).filter(nb => !nb?.closed);
        const picked = open.find(nb => nb?.id === plugin?.config?.newDocNotebook) || open[0];
        if (!picked?.id) throw new Error("没有已打开的笔记本");
        const docPath = `/${built.folder ? built.folder + "/" : ""}${built.name}`;
        const docId = await createDocWithMd(picked.id, docPath, built.markdown);
        showMessage(`已保存到笔记「${built.name}」`, 2500, "info");
        if (docId) void openSiyuanDoc(docId, plugin?.app);
    } catch (e) {
        showMessage(`保存笔记失败：${(e as Error)?.message || e}`, 3500, "error");
    }
}

export function openRssNoteTemplateDialog(plugin: any): void {
    let sampleItem = readRssCacheItems()[0] || null;
    let sampleCtx = sampleItem ? rssFeedContextForItem(sampleItem) : {feedTitle: "", feedUrl: ""};
    if (!sampleItem) {
        const feeds = readRssFeeds();
        const store = readRssStore();
        for (const f of feeds) {
            const c = store.feeds[f.id];
            if (c && c.items.length) {
                sampleItem = c.items[0];
                sampleCtx = {feedTitle: rssFeedDisplayName(f, c), feedUrl: c.url || f.url};
                break;
            }
        }
    }
    const tpl = readRssNoteTemplate();
    const fieldRowHTML = (f: RssNoteField) => `<div class="syfe-rt-fieldrow">
        <input class="b3-text-field syfe-rt-fieldname" placeholder="属性名" value="${escAttr(f.name)}">
        <select class="b3-select syfe-rt-fieldtype">${RSS_FIELD_TYPES.map(([val, label]) => `<option value="${val}"${f.type === val ? " selected" : ""}>${label}</option>`).join("")}</select>
        <input class="b3-text-field syfe-rt-fieldvalue" placeholder="值 / 模板变量" value="${escAttr(f.value)}">
        <button type="button" class="b3-button b3-button--text syfe-rt-remove" data-rt-remove title="移除属性">×</button>
    </div>`;
    const varButtons = [
        ["title", "标题"], ["link", "链接"], ["author", "作者"], ["published", "发布日期"],
        ["categories", "分类"], ["content", "正文"], ["excerpt", "摘要"], ["feedTitle", "订阅源名称"], ["feedUrl", "订阅源链接"],
    ].map(([k, label]) => `<button type="button" class="syfe-rt-chip" data-rt-var="{{${k}}}" title="插入 {{${k}}}">${label}</button>`).join("");
    const dlg = new Dialog({
        title: "RSS 笔记模板",
        width: "760px",
        height: "82vh",
        content: `<div class="syfe-rss-tpl-dialog syfe-rt">
            <div class="syfe-rt-scroll">
                <div class="syfe-rt-hint">保存条目时按模板生成思源笔记：笔记名称、目标文件夹、frontmatter 属性与正文都支持 <code>{{变量}}</code> 和过滤器。可用变量：</div>
                <div class="syfe-rt-chips">${varButtons}</div>
                <div class="syfe-rt-hint">过滤器：<code>|lower</code> <code>|upper</code> <code>|trim</code> <code>|truncate:40</code> <code>|wikilink</code> <code>|join</code> <code>|date:"YYYY-MM-DD"</code> <code>|date:"D MMMM YYYY"</code>（点击变量会插入到最近聚焦的输入框）</div>
                <div class="syfe-rt-grid2">
                    <label class="syfe-rt-label"><span>笔记名称</span><input class="b3-text-field" id="syfe-rt-name" value="${escAttr(tpl.name)}"></label>
                    <label class="syfe-rt-label"><span>目标文件夹（留空 = 根目录）</span><input class="b3-text-field" id="syfe-rt-folder" value="${escAttr(tpl.folder)}"></label>
                </div>
                <div class="syfe-rt-sectionhead"><b>属性（frontmatter）</b><button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-rt-addfield">+ 添加属性</button></div>
                <div id="syfe-rt-fields">${tpl.fields.map(fieldRowHTML).join("")}</div>
                <label class="syfe-rt-label"><span>正文模板</span><textarea class="b3-text-field syfe-rt-body" id="syfe-rt-body" rows="5">${esc(tpl.body)}</textarea></label>
                <div class="syfe-rt-sectionhead"><b>预览</b><span class="syfe-rt-previewmeta">${sampleItem ? `最新条目：${esc(sampleItem.title || "未命名")}` : "刷新 RSS 后可在下方预览"}</span><span class="fn__flex-1"></span><button type="button" class="b3-button b3-button--text syfe-pl__minibtn" id="syfe-rt-previewbtn">刷新预览</button></div>
                <pre class="syfe-rt-preview" id="syfe-rt-preview">${sampleItem ? "正在生成预览…" : "（暂无条目，保存模板后下次刷新订阅即可使用）"}</pre>
                <div class="syfe-rt-actions">
                    <button type="button" class="b3-button b3-button--outline" id="syfe-rt-reset">恢复默认模板</button>
                    <span class="fn__flex-1"></span>
                    <button type="button" class="b3-button b3-button--cancel" id="syfe-rt-cancel">取消</button>
                    <button type="button" class="b3-button b3-button--text" id="syfe-rt-save">保存模板</button>
                </div>
            </div>
        </div>`,
    });
    const root = dlg.element.querySelector(".syfe-rt") as HTMLElement | null;
    if (!root) return;
    const fieldsEl = root.querySelector("#syfe-rt-fields") as HTMLElement;
    const nameEl = root.querySelector("#syfe-rt-name") as HTMLInputElement;
    const folderEl = root.querySelector("#syfe-rt-folder") as HTMLInputElement;
    const bodyEl = root.querySelector("#syfe-rt-body") as HTMLTextAreaElement;
    const previewEl = root.querySelector("#syfe-rt-preview") as HTMLElement;
    let lastFocused: HTMLInputElement | HTMLTextAreaElement = bodyEl;
    let previewTimer = 0;
    let previewSeq = 0;

    const collect = (): RssNoteTemplate => {
        const fields: RssNoteField[] = [];
        root.querySelectorAll(".syfe-rt-fieldrow").forEach(row => {
            const name = (row.querySelector(".syfe-rt-fieldname") as HTMLInputElement | null)?.value.trim() || "";
            if (!name) return;
            const type = ((row.querySelector(".syfe-rt-fieldtype") as HTMLSelectElement | null)?.value || "text") as RssNoteField["type"];
            const value = (row.querySelector(".syfe-rt-fieldvalue") as HTMLInputElement | null)?.value || "";
            fields.push({name, type, value});
        });
        return normalizeRssNoteTemplate({name: nameEl.value, folder: folderEl.value, fields, body: bodyEl.value});
    };
    const fill = (next: RssNoteTemplate) => {
        nameEl.value = next.name;
        folderEl.value = next.folder;
        bodyEl.value = next.body;
        fieldsEl.innerHTML = next.fields.map(fieldRowHTML).join("");
        schedulePreview();
    };
    const refreshPreview = async () => {
        if (!sampleItem) {
            previewEl.textContent = "（暂无条目，保存模板后下次刷新订阅即可使用）";
            return;
        }
        const seq = ++previewSeq;
        try {
            const md = await getRssContentMarkdown(sampleItem);
            if (seq !== previewSeq) return;
            const built = buildRssNoteContent(collect(), sampleItem, sampleCtx.feedTitle, sampleCtx.feedUrl, md);
            const full = `${built.folder ? `文件夹：${built.folder}` : "文件夹：根目录"}\n笔记名称：${built.name}\n\n${built.markdown}`;
            previewEl.textContent = full.slice(0, 2600);
        } catch (e) {
            previewEl.textContent = `预览失败：${(e as Error)?.message || e}`;
        }
    };
    const schedulePreview = () => {
        if (previewTimer) window.clearTimeout(previewTimer);
        previewTimer = window.setTimeout(() => { previewTimer = 0; void refreshPreview(); }, 220);
    };
    root.addEventListener("focusin", (e) => {
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA") && t !== nameEl && t !== folderEl && !(t as HTMLInputElement).classList.contains("syfe-rt-fieldname") && !(t as HTMLInputElement).classList.contains("syfe-rt-fieldvalue")) {
            lastFocused = t as HTMLInputElement | HTMLTextAreaElement;
        } else if (t && ((t as HTMLInputElement).classList.contains("syfe-rt-fieldname") || (t as HTMLInputElement).classList.contains("syfe-rt-fieldvalue") || t === nameEl || t === folderEl || t === bodyEl)) {
            lastFocused = t as HTMLInputElement | HTMLTextAreaElement;
        }
    });
    root.addEventListener("click", (e) => {
        const target = e.target as HTMLElement | null;
        const varBtn = target?.closest?.("[data-rt-var]") as HTMLElement | null;
        if (varBtn) {
            const token = varBtn.dataset.rtVar || "";
            const box = lastFocused && root.contains(lastFocused) ? lastFocused : bodyEl;
            const start = box.selectionStart ?? box.value.length;
            const end = box.selectionEnd ?? start;
            box.value = box.value.slice(0, start) + token + box.value.slice(end);
            box.selectionStart = box.selectionEnd = start + token.length;
            box.focus();
            schedulePreview();
            return;
        }
        const rm = target?.closest?.("[data-rt-remove]") as HTMLElement | null;
        if (rm) {
            rm.closest(".syfe-rt-fieldrow")?.remove();
            schedulePreview();
            return;
        }
        if (target?.closest?.("#syfe-rt-addfield")) {
            fieldsEl.insertAdjacentHTML("beforeend", fieldRowHTML({name: "", type: "text", value: ""}));
            schedulePreview();
            return;
        }
        if (target?.closest?.("#syfe-rt-reset")) {
            fill(defaultRssNoteTemplate());
            return;
        }
        if (target?.closest?.("#syfe-rt-previewbtn")) {
            void refreshPreview();
            return;
        }
        if (target?.closest?.("#syfe-rt-cancel")) {
            dlg.destroy();
            return;
        }
        if (target?.closest?.("#syfe-rt-save")) {
            const saved = collect();
            writeJSON(FEED_LS.rssNoteTemplate, saved);
            showMessage("RSS 笔记模板已保存", 2200, "info");
            dlg.destroy();
        }
    });
    root.addEventListener("input", (e) => {
        const t = e.target as HTMLElement | null;
        if (t?.closest?.("#syfe-rt-preview")) return;
        schedulePreview();
    });
    root.addEventListener("change", (e) => {
        const t = e.target as HTMLElement | null;
        if (t?.closest?.(".syfe-rt-fieldtype")) schedulePreview();
    });
    void refreshPreview();
}

export function openRssReader(plugin: any, startId?: string): void {
    const initialFeeds = readRssFeeds();
    const initialStore = readRssStore();
    const startFeedId = startId
        ? Object.keys(initialStore.feeds).find(fid => initialStore.feeds[fid].items.some(it => it.id === startId)) || ""
        : "";
    let activeFeedId = startFeedId || readRssActiveId(initialFeeds);
    if (!initialFeeds.some(f => f.id === activeFeedId)) activeFeedId = initialFeeds[0]?.id || "";
    let items = readRssCacheItems(activeFeedId);
    if (!items.length) {
        for (const f of initialFeeds) {
            const its = readRssCacheItems(f.id);
            if (its.length) { activeFeedId = f.id; items = its; break; }
        }
    }
    if (!items.length) {
        showMessage("请先刷新 RSS 订阅", 2500, "info");
        return;
    }
    const activeFeedCache = initialStore.feeds[activeFeedId] || null;
    let curIndex = startId ? items.findIndex(it => it.id === startId) : items.findIndex(it => !readRssReadSet().has(it.id));
    if (curIndex < 0) curIndex = 0;
    let allowedImagesFor = "";
    let imagePolicy = readLS(FEED_LS.rssImages, "ask");
    if (!["ask", "always", "never"].includes(imagePolicy)) imagePolicy = "ask";
    const dlg = new Dialog({
        title: `RSS 阅读器 · ${activeFeedCache?.title || activeFeedCache?.url || "订阅"}`,
        width: "960px",
        height: "78vh",
        content: `<div class="syfe-rssreader">
            <div class="syfe-rssreader__feeds" id="syfe-rssreader-feeds"></div>
            <div class="syfe-rssreader__bar">
                <button class="b3-button b3-button--outline" data-rss-act="prev" title="上一篇（↑ / k）">↑ 上一篇</button>
                <button class="b3-button b3-button--outline" data-rss-act="next" title="下一篇（↓ / j）">↓ 下一篇</button>
                <select class="b3-select" data-rss-field="images" title="图片加载策略">
                    <option value="ask">图片：询问</option>
                    <option value="always">图片：始终加载</option>
                    <option value="never">图片：从不加载</option>
                </select>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" data-rss-act="open" title="在浏览器打开（o）">浏览器打开</button>
                <button class="b3-button b3-button--outline" data-rss-act="unread" title="切换已读/未读（u）">标记未读</button>
                <button class="b3-button b3-button--outline" data-rss-act="copy" title="复制链接（l）">复制链接</button>
                <button class="b3-button b3-button--outline" data-rss-act="template" title="编辑保存为笔记的模板">笔记模板</button>
                <button class="b3-button b3-button--outline" data-rss-act="save" title="保存为思源笔记（s）">保存笔记</button>
            </div>
            <div class="syfe-rssreader__main">
                <div class="syfe-rssreader__list" id="syfe-rssreader-list"></div>
                <div class="syfe-rssreader__view" id="syfe-rssreader-view"></div>
            </div>
        </div>`,
    });
    const root = dlg.element as HTMLElement;
    root.setAttribute("tabindex", "0");
    const listEl = root.querySelector("#syfe-rssreader-list") as HTMLElement;
    const viewEl = root.querySelector("#syfe-rssreader-view") as HTMLElement;
    const feedsEl = root.querySelector("#syfe-rssreader-feeds") as HTMLElement;
    const prevBtn = root.querySelector('[data-rss-act="prev"]') as HTMLButtonElement;
    const nextBtn = root.querySelector('[data-rss-act="next"]') as HTMLButtonElement;
    const unreadBtn = root.querySelector('[data-rss-act="unread"]') as HTMLButtonElement;

    const paintFeeds = () => {
        if (!feedsEl) return;
        const feeds = readRssFeeds();
        const store = readRssStore();
        const readSet = readRssReadSet();
        feedsEl.innerHTML = feeds.map((f, i) => {
            const c = store.feeds[f.id];
            const list = c?.items || [];
            const unread = list.filter(it => !readSet.has(it.id)).length;
            return `<button type="button" class="syfe-rssreader__feedtab${f.id === activeFeedId ? " is-active" : ""}" data-rss-feed-idx="${i}" title="${escAttr(f.url)}">
                <span>${esc(rssFeedDisplayName(f, c))}</span>${unread ? `<em>${unread}</em>` : ""}
            </button>`;
        }).join("");
    };
    const selectFeedByIndex = (feedIdx: number) => {
        const feeds = readRssFeeds();
        const f = feeds[feedIdx];
        if (!f) return;
        activeFeedId = f.id;
        writeLS(FEED_LS.rssActiveFeed, f.id);
        writeLS(FEED_LS.rssUrl, f.url);
        const store = readRssStore();
        store.activeId = f.id;
        writeRssStore(store);
        syncRssUrlInputs(f.url);
        items = readRssCacheItems(f.id);
        curIndex = items.findIndex(it => !readRssReadSet().has(it.id));
        if (curIndex < 0) curIndex = items.length ? 0 : -1;
        const it = items[curIndex];
        if (it) markRssRead(it.id, true);
        paintFeeds();
        paintList();
        paintView();
    };
    const paintList = () => {
        const readSet = readRssReadSet();
        listEl.innerHTML = items.map((it, i) => `<div class="syfe-rssreader__entry${i === curIndex ? " is-active" : ""}${readSet.has(it.id) ? " is-read" : ""}" data-rss-idx="${i}">
            <span class="syfe-rss-dot${readSet.has(it.id) ? " is-read" : ""}"></span>
            <span class="syfe-rssreader__entrytitle">${esc(it.title || "未命名")}</span>
            <span class="syfe-rssreader__entrydate">${esc(String(it.date || "").slice(0, 10))}</span>
        </div>`).join("") || `<div class="syfe-start__dash-empty">没有条目</div>`;
    };
    const paintView = () => {
        const it = items[curIndex];
        if (!it) {
            if (prevBtn) prevBtn.disabled = true;
            if (nextBtn) nextBtn.disabled = true;
            if (unreadBtn) unreadBtn.disabled = true;
            viewEl.innerHTML = `<div class="syfe-start__dash-empty" style="padding:24px 8px">该订阅源暂无条目，点击卡片里的「刷新」获取内容</div>`;
            return;
        }
        if (unreadBtn) unreadBtn.disabled = false;
        const readSet = readRssReadSet();
        if (prevBtn) prevBtn.disabled = curIndex <= 0;
        if (nextBtn) nextBtn.disabled = curIndex >= items.length - 1;
        if (unreadBtn) unreadBtn.textContent = readSet.has(it.id) ? "标记未读" : "标记已读";
        const extOff = isExternalCallsDisabled();
        const allowImgs = !extOff && (imagePolicy === "always" || (imagePolicy === "ask" && allowedImagesFor === it.id));
        const clean = sanitizeRssContent(it.content || "", allowImgs);
        const meta: string[] = [];
        if (it.author) meta.push(esc(it.author));
        if (it.date) meta.push(esc(it.date));
        if (it.categories?.length) meta.push(it.categories.map(c => `#${esc(c)}`).join(" "));
        const body = clean.html || `<p>${esc(it.excerpt || "该条目没有正文内容")}</p>`;
        viewEl.innerHTML = `<article class="syfe-rssreader__article">
            <h2 class="syfe-rssreader__title">${esc(it.title || "未命名")}</h2>
            <div class="syfe-rssreader__meta">${meta.join(" · ")}</div>
            ${it.link ? `<div class="syfe-rssreader__linkline"><a href="${escAttr(it.link)}" target="_blank" rel="noopener noreferrer">${esc(it.link)}</a></div>` : ""}
            ${imagePolicy === "ask" && clean.blockedImages > 0 ? `<div class="syfe-rssreader__imgbar">此条目含 ${clean.blockedImages} 张图片 <button class="b3-button b3-button--outline" data-rss-act="load-images">加载图片</button>${extOff ? "（外部网络调用已禁用）" : ""}</div>` : ""}
            <div class="syfe-rssreader__body">${body}</div>
        </article>`;
        viewEl.scrollTop = 0;
    };
    const selectIndex = (idx: number, markRead = true) => {
        if (idx < 0 || idx >= items.length) return;
        curIndex = idx;
        const it = items[curIndex];
        if (markRead && it) markRssRead(it.id, true);
        paintFeeds();
        paintList();
        paintView();
    };
    const curItem = () => items[curIndex];

    root.addEventListener("click", (e) => {
        const el = (e.target as HTMLElement | null)?.closest?.("[data-rss-act], [data-rss-idx], [data-rss-feed-idx]") as HTMLElement | null;
        if (!el) return;
        const feedIdxAttr = el.dataset.rssFeedIdx;
        if (feedIdxAttr !== undefined) {
            const fi = Number(feedIdxAttr);
            if (Number.isFinite(fi)) selectFeedByIndex(fi);
            return;
        }
        const idxAttr = el.dataset.rssIdx;
        if (idxAttr !== undefined) {
            const idx = Number(idxAttr);
            if (Number.isFinite(idx)) selectIndex(idx);
            return;
        }
        const act = el.dataset.rssAct || "";
        if (act === "template") {
            openRssNoteTemplateDialog(plugin);
            return;
        }
        const it = curItem();
        if (!it) return;
        if (act === "prev") selectIndex(curIndex - 1);
        else if (act === "next") selectIndex(curIndex + 1);
        else if (act === "open") {
            if (rssHasHttpLink(it.link)) openExternalRssUrl(plugin, it.link);
            else showMessage("该条目没有可打开的链接", 2000, "info");
        } else if (act === "unread") {
            const read = readRssReadSet().has(it.id);
            markRssRead(it.id, !read);
            paintFeeds();
            paintList();
            paintView();
        } else if (act === "copy") {
            if (!it.link) { showMessage("该条目没有链接", 2000, "info"); return; }
            void copyRssText(it.link).then(ok => showMessage(ok ? "链接已复制" : "复制失败", 2000, ok ? "info" : "error"));
        } else if (act === "save") {
            void saveRssItemAsNote(plugin, it);
        } else if (act === "load-images") {
            if (isExternalCallsDisabled()) {
                showMessage("已禁用外部网络调用，无法加载图片", 2500, "info");
                return;
            }
            allowedImagesFor = it.id;
            paintView();
        }
    });
    root.addEventListener("change", (e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest?.('[data-rss-field="images"]')) {
            const val = (target as HTMLSelectElement).value;
            imagePolicy = ["ask", "always", "never"].includes(val) ? val : "ask";
            writeLS(FEED_LS.rssImages, imagePolicy);
            allowedImagesFor = "";
            paintView();
        }
    });
    const switchFeedByDelta = (delta: number) => {
        const feeds = readRssFeeds();
        if (feeds.length < 2) return;
        const cur = feeds.findIndex(f => f.id === activeFeedId);
        if (cur < 0) return;
        selectFeedByIndex((cur + delta + feeds.length) % feeds.length);
    };
    root.addEventListener("keydown", (e: KeyboardEvent) => {
        const target = e.target as HTMLElement | null;
        if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
        const key = e.key;
        if (key === "[") { e.preventDefault(); switchFeedByDelta(-1); }
        else if (key === "]") { e.preventDefault(); switchFeedByDelta(1); }
        else if (key === "ArrowUp" || key === "k") { e.preventDefault(); selectIndex(curIndex - 1); }
        else if (key === "ArrowDown" || key === "j") { e.preventDefault(); selectIndex(curIndex + 1); }
        else if (key === "o") { const it = curItem(); if (it && rssHasHttpLink(it.link)) openExternalRssUrl(plugin, it.link); }
        else if (key === "u") { const it = curItem(); if (it) { markRssRead(it.id, !readRssReadSet().has(it.id)); paintFeeds(); paintList(); paintView(); } }
        else if (key === "s") { const it = curItem(); if (it) void saveRssItemAsNote(plugin, it); }
        else if (key === "t") { openRssNoteTemplateDialog(plugin); }
        else if (key === "l") {
            const it = curItem();
            if (it?.link) void copyRssText(it.link).then(ok => showMessage(ok ? "链接已复制" : "复制失败", 2000, ok ? "info" : "error"));
        }
    });
    imagePolicy = readLS(FEED_LS.rssImages, "ask");
    if (!["ask", "always", "never"].includes(imagePolicy)) imagePolicy = "ask";
    const imgSelInit = root.querySelector('[data-rss-field="images"]') as HTMLSelectElement | null;
    if (imgSelInit) imgSelInit.value = imagePolicy;
    paintFeeds();
    selectIndex(curIndex);
    window.setTimeout(() => root.focus(), 60);
}

export function openRssEntry(plugin: any, id: string): void {
    let item: RssItem | undefined;
    const store = readRssStore();
    for (const cache of Object.values(store.feeds)) {
        item = cache.items.find(it => it.id === id);
        if (item) break;
    }
    if (!item) return;
    const mode = readLS(FEED_LS.rssOpenMode, "browser") === "reader" ? "reader" : "browser";
    if (mode === "reader" || !rssHasHttpLink(item.link)) {
        openRssReader(plugin, item.id);
        return;
    }
    markRssRead(item.id, true);
    openExternalRssUrl(plugin, item.link);
}

export function handleHearthRssContextMenu(e: MouseEvent, plugin: any): boolean {
    const row = (e.target as HTMLElement | null)?.closest?.(".syfe-extra-rss-row") as HTMLElement | null;
    if (!row) return false;
    const id = row.dataset.rssId || "";
    let item: RssItem | undefined;
    for (const cache of Object.values(readRssStore().feeds)) {
        item = cache.items.find(it => it.id === id);
        if (item) break;
    }
    if (!item) return false;
    e.preventDefault();
    e.stopPropagation();
    const isRead = readRssReadSet().has(item.id);
    const menu = new Menu();
    menu.addItem({icon: "iconFile", label: "在阅读器打开", click: () => openRssReader(plugin, item.id)});
    if (rssHasHttpLink(item.link)) {
        menu.addItem({icon: "iconOpen", label: "在浏览器打开", click: () => openExternalRssUrl(plugin, item.link)});
    }
    menu.addSeparator();
    menu.addItem({icon: isRead ? "iconUncheck" : "iconCheck", label: isRead ? "标记未读" : "标记已读", click: () => markRssRead(item.id, !isRead)});
    if (item.link) {
        menu.addItem({icon: "iconLink", label: "复制链接", click: () => void copyRssText(item.link).then(ok => showMessage(ok ? "链接已复制" : "复制失败", 2000, ok ? "info" : "error"))});
    }
    menu.addItem({icon: "iconSave", label: "保存为思源笔记", click: () => void saveRssItemAsNote(plugin, item)});
    menu.open({x: e.clientX, y: e.clientY});
    return true;
}

export function rerenderMarketFromCache(): void {
    const cache = readJSON<any>(FEED_LS.marketCache, null);
    if (cache && cache.items) setHTML("syfe-extra-market", marketResultHTML(cache.items, cache.time));
}

export function marketCardInnerHTML(): string {
    const symbols = readLS(FEED_LS.marketSymbols, "AAPL,MSFT,^GSPC") || "AAPL,MSFT,^GSPC";
    const view = readLS(FEED_LS.marketView, "list") || "list";
    const holdings = readLS(FEED_LS.marketHoldings, "");
    const colorMode = readLS(FEED_LS.marketColorMode, "green") === "red" ? "red" : "green";
    const query = readLS(FEED_LS.marketQuery, "");
    const cache = readJSON<any>(FEED_LS.marketCache, null);
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="marketSymbols" placeholder="代码逗号分隔：AAPL,600519.SS,0700.HK,BTC-USD,CNY=X" value="${escAttr(symbols)}">
        <select class="b3-select syfe-extra-market-view" data-extra-field="marketView" title="行情卡片视图">
            ${MARKET_VIEWS.map(([id, label]) => `<option value="${id}"${id === view ? " selected" : ""}>${label}</option>`).join("")}
        </select>
        <select class="b3-select syfe-extra-market-view" data-extra-field="marketColorMode" title="涨跌配色">
            ${MARKET_COLOR_MODES.map(([id, label]) => `<option value="${id}"${id === colorMode ? " selected" : ""}>${label}</option>`).join("")}
        </select>
        <button class="b3-button b3-button--outline" data-extra-action="market-refresh">刷新</button>
    </div>
    <div class="syfe-extra-inline syfe-extra-market-search">
        <input class="b3-text-field fn__flex-1" data-extra-field="marketQuery" placeholder="筛选代码或名称（实时过滤当前行情）" value="${escAttr(query)}">
    </div>
    <div class="syfe-extra-inline syfe-extra-market-holdings">
        <input class="b3-text-field fn__flex-1" data-extra-field="marketHoldings" placeholder="持仓（持仓组合视图用）：代码:数量[:成本价]，如 AAPL:10:180,MSFT:5" value="${escAttr(holdings)}">
    </div>
    <div id="syfe-extra-market" class="syfe-extra-result">${cache && cache.items ? marketResultHTML(cache.items, cache.time) : `<div class="syfe-start__dash-empty">输入行情代码后点击刷新（Yahoo Finance，支持股票/指数/ETF/汇率/加密货币）</div>`}</div>`;
}

export interface IcsEvent {
    start: number;
    end: number;
    allDay: boolean;
    summary: string;
    location: string;
}

/** 读取最近一次 ICS 刷新的缓存事件（供 Mini 日历等卡片复用）。 */
export function cachedIcsEvents(): IcsEvent[] {
    const cache = readJSON<any>(FEED_LS.icsCache, null);
    if (!cache || !Array.isArray(cache.items)) return [];
    return cache.items.filter((e: any) => e && Number.isFinite(Number(e.start))).map((e: any) => ({
        start: Number(e.start),
        end: Number(e.end) || Number(e.start),
        allDay: !!e.allDay,
        summary: String(e.summary || "日程"),
        location: String(e.location || ""),
    }));
}

function unescapeIcs(s: string): string {
    return String(s || "")
        .replace(/\\n/gi, "\n")
        .replace(/\\,/g, ",")
        .replace(/\\;/g, ";")
        .replace(/\\\\/g, "\\")
        .trim();
}

function parseIcsDate(raw: string): {time: number; allDay: boolean} | null {
    const s = String(raw || "").trim();
    if (!s) return null;
    let m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
    if (m) {
        return {time: new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime(), allDay: true};
    }
    m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(s);
    if (m) {
        const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
        const h = Number(m[4]), mi = Number(m[5]), sec = Number(m[6] || 0);
        return {
            time: m[7] ? Date.UTC(y, mo, d, h, mi, sec) : new Date(y, mo, d, h, mi, sec).getTime(),
            allDay: false,
        };
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? {time: parsed, allDay: false} : null;
}

function parseIcsEvents(xml: string, fromMs: number, toMs: number): IcsEvent[] {
    const lines = String(xml || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n[ \t]/g, "").split("\n");
    const events: IcsEvent[] = [];
    let cur: Record<string, string> | null = null;
    for (const line of lines) {
        if (/^BEGIN:VEVENT/i.test(line)) {
            cur = {};
            continue;
        }
        if (/^END:VEVENT/i.test(line)) {
            if (cur) {
                const start = parseIcsDate(cur.DTSTART || "");
                const end = parseIcsDate(cur.DTEND || "") || start;
                if (start) {
                    const summary = unescapeIcs(cur.SUMMARY || "（未命名日程）");
                    const location = unescapeIcs(cur.LOCATION || "");
                    const duration = Math.max(0, (end?.time || start.time) - start.time);
                    const base: IcsEvent = {
                        start: start.time,
                        end: end?.time || start.time + (start.allDay ? 86400000 : 3600000),
                        allDay: start.allDay,
                        summary,
                        location,
                    };
                    // 简单展开 DAILY / WEEKLY 重复日程（覆盖未来窗口即可；复杂 RRULE 仅取首次）
                    const rrule = cur.RRULE || "";
                    const freq = /FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)/i.exec(rrule)?.[1]?.toUpperCase();
                    if (freq) {
                        const interval = Math.max(1, Number(/INTERVAL=(\d+)/i.exec(rrule)?.[1] || 1));
                        const count = Number(/COUNT=(\d+)/i.exec(rrule)?.[1] || 0) || 400;
                        let t = start.time;
                        let n = 0;
                        while (t <= toMs && n < count) {
                            const evEnd = t + duration;
                            if (t >= fromMs || evEnd >= fromMs) {
                                events.push({...base, start: t, end: evEnd, allDay: start.allDay});
                            }
                            const step = new Date(t);
                            if (freq === "DAILY") step.setDate(step.getDate() + interval);
                            else if (freq === "WEEKLY") step.setDate(step.getDate() + 7 * interval);
                            else if (freq === "MONTHLY") step.setMonth(step.getMonth() + interval);
                            else step.setFullYear(step.getFullYear() + interval);
                            const next = step.getTime();
                            if (next <= t) break;
                            t = next;
                            n++;
                        }
                    } else if (base.end >= fromMs && base.start <= toMs) {
                        events.push(base);
                    }
                }
            }
            cur = null;
            continue;
        }
        if (!cur) continue;
        const idx = line.indexOf(":");
        if (idx <= 0) continue;
        const key = line.slice(0, idx).split(";")[0].trim().toUpperCase();
        cur[key] = line.slice(idx + 1).trim();
    }
    events.sort((a, b) => a.start - b.start);
    return events.slice(0, 40);
}

function icsResultHTML(items: IcsEvent[], time?: number): string {
    if (!items.length) return `<div class="syfe-start__dash-empty">未来 7 天没有日程</div>`;
    const now = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const dayKey = (d: Date) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    const todayKey = dayKey(now);
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const tomorrowKey = dayKey(tomorrow);
    const rows = items.map(ev => {
        const d = new Date(ev.start);
        const dk = dayKey(d);
        const dayLabel = dk === todayKey ? "今天" : dk === tomorrowKey ? "明天" : `${d.getMonth() + 1}/${d.getDate()}`;
        const timeLabel = ev.allDay ? "全天" : `${p(d.getHours())}:${p(d.getMinutes())}`;
        return `<div class="syfe-start__dash-row syfe-extra-ics-row">
            <span class="syfe-start__dash-doc"><b>${esc(dayLabel)} ${esc(timeLabel)}</b> ${esc(ev.summary)}${ev.location ? ` <span class="syfe-start__dash-time">@ ${esc(ev.location)}</span>` : ""}</span>
        </div>`;
    }).join("");
    const updated = time ? new Date(time).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"}) : "";
    return rows + (updated ? `<div class="syfe-start__dash-time">更新于 ${updated}</div>` : "");
}

export function icsCardInnerHTML(): string {
    const url = readLS(FEED_LS.icsUrl);
    const cache = readJSON<any>(FEED_LS.icsCache, null);
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="icsUrl" placeholder="ICS 订阅链接，或本地 .ics 路径…" value="${escAttr(url)}">
        <button class="b3-button b3-button--outline" data-extra-action="ics-refresh">刷新</button>
    </div>
    <div id="syfe-extra-ics" class="syfe-extra-result">${cache && Array.isArray(cache.items) ? icsResultHTML(cache.items, cache.time) : `<div class="syfe-start__dash-empty">输入 ICS 订阅链接或本地 .ics 路径后点击刷新（显示未来 7 天日程，支持简单重复规则）</div>`}</div>`;
}

export async function refreshIcs(): Promise<void> {
    const input = document.querySelector("[data-extra-field='icsUrl']") as HTMLInputElement | null;
    const url = (input?.value || readLS(FEED_LS.icsUrl) || "").trim();
    if (!url) {
        setHTML("syfe-extra-ics", `<div class="syfe-start__dash-empty">请先填写 ICS 订阅链接或本地 .ics 路径</div>`);
        return;
    }
    writeLS(FEED_LS.icsUrl, url);
    setHTML("syfe-extra-ics", `<div class="syfe-start__dash-empty">正在获取日程…</div>`);
    try {
        let text = "";
        if (/^https?:\/\//i.test(url)) {
            const resp = await netRequest(url, {method: "GET", timeoutMs: 15000});
            if (resp.status < 200 || resp.status >= 300) throw new Error(`请求失败 HTTP ${resp.status}`);
            text = new TextDecoder().decode(resp.bytes);
        } else {
            const localPath = /^([A-Za-z]:[\\/]|\\\\|\/)/.test(url) ? url : `/${url}`;
            text = await readTextFile(localPath);
        }
        if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("不是有效的 ICS 日历");
        const dayStart = new Date();
        dayStart.setHours(0, 0, 0, 0);
        const from = dayStart.getTime();
        const to = from + 7 * 86400000;
        const items = parseIcsEvents(text, from, to);
        writeJSON(FEED_LS.icsCache, {time: Date.now(), items});
        setHTML("syfe-extra-ics", icsResultHTML(items, Date.now()));
    } catch (e) {
        setHTML("syfe-extra-ics", `<div class="syfe-start__dash-empty">日程获取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

export async function refreshWeather(): Promise<void> {
    const input = document.querySelector("[data-extra-field='weatherCity']") as HTMLInputElement | null;
    const city = (input?.value || readLS(FEED_LS.weatherCity, "深圳") || "深圳").trim();
    writeLS(FEED_LS.weatherCity, city);
    setHTML("syfe-extra-weather", `<div class="syfe-start__dash-empty">正在获取 ${esc(city)} 天气…</div>`);
    try {
        const geoResp = await netRequest(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`, {method: "GET", timeoutMs: 12000});
        if (geoResp.status < 200 || geoResp.status >= 300) throw new Error(`地理编码失败 HTTP ${geoResp.status}`);
        const geo = JSON.parse(new TextDecoder().decode(geoResp.bytes));
        const loc = geo?.results?.[0];
        if (!loc) throw new Error(`找不到城市：${city}`);
        const forecastUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}`
            + `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,is_day,wind_speed_10m,wind_direction_10m,pressure_msl`
            + `&hourly=temperature_2m,weather_code,precipitation_probability`
            + `&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max,uv_index_max`
            + `&timezone=auto&forecast_days=7`;
        const fResp = await netRequest(forecastUrl, {method: "GET", timeoutMs: 12000});
        if (fResp.status < 200 || fResp.status >= 300) throw new Error(`天气请求失败 HTTP ${fResp.status}`);
        const data = JSON.parse(new TextDecoder().decode(fResp.bytes));
        data.city = loc.name || city;
        const time = Date.now();
        writeJSON(FEED_LS.weatherCache, {time, data});
        setHTML("syfe-extra-weather", weatherResultHTML(data, time));
        const astroEl = document.getElementById("syfe-extra-weather-astro");
        if (astroEl) astroEl.innerHTML = weatherAstroInnerHTML(data, time);
    } catch (e) {
        setHTML("syfe-extra-weather", `<div class="syfe-start__dash-empty">天气获取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

async function fetchRssFeed(url: string): Promise<{title: string; url: string; items: RssItem[]}> {
    const resp = await netRequest(url, {method: "GET", timeoutMs: 15000});
    if (resp.status < 200 || resp.status >= 300) throw new Error(`请求失败 HTTP ${resp.status}`);
    const xml = new TextDecoder().decode(resp.bytes);
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw new Error("不是有效的 RSS / Atom XML");
    const title = doc.querySelector("channel > title, feed > title")?.textContent || "";
    const nodes = Array.from(doc.querySelectorAll("item, feed > entry")).slice(0, 20);
    const findChild = (node: Element, names: string[]): Element | null => {
        for (const ch of Array.from(node.children || [])) {
            if (names.includes(ch.nodeName.toLowerCase())) return ch;
        }
        return null;
    };
    const items = nodes.map(node => {
        const itemTitle = (findChild(node, ["title"])?.textContent || "").trim();
        const linkEls = Array.from(node.getElementsByTagName("link"));
        const primaryLink = linkEls.find(l => !l.getAttribute("rel") || l.getAttribute("rel") === "alternate") || linkEls.find(l => !!l.getAttribute("href"));
        let link = (findChild(node, ["link"])?.textContent || "").trim() || primaryLink?.getAttribute("href")?.trim() || "";
        const guid = (findChild(node, ["guid", "id"])?.textContent || "").trim();
        if (!link && /^https?:\/\//i.test(guid)) link = guid;
        const rawDate = (findChild(node, ["pubdate", "updated", "published", "date"])?.textContent || "").trim();
        let date = "";
        if (rawDate) {
            const d = new Date(rawDate);
            date = Number.isNaN(d.getTime()) ? rawDate.slice(0, 10) : d.toLocaleString("zh-CN", {year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"});
        }
        const contentEl = findChild(node, ["content:encoded", "content", "description", "summary"]);
        let content = "";
        if (contentEl) {
            const type = (contentEl.getAttribute("type") || "").toLowerCase();
            content = (type === "xhtml" || contentEl.children.length > 0) ? contentEl.innerHTML : (contentEl.textContent || "");
        }
        const authorEl = findChild(node, ["author", "dc:creator", "creator"]);
        const author = (authorEl?.textContent || "").trim().slice(0, 120);
        const categories = Array.from(node.getElementsByTagName("category"))
            .map(el => (el.getAttribute("term") || el.textContent || "").trim())
            .filter(Boolean);
        const excerpt = content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
        const id = guid ? rssHash(guid) : rssHash(`${link}|${itemTitle}|${date}`);
        return {id, title: itemTitle, link, date, author, categories, content, excerpt} as RssItem;
    }).filter(it => it.title);
    return {title, url, items};
}

function storeRssFeedResult(store: RssCacheStore, feedId: string, url: string, data: {title: string; url: string; items: RssItem[]}): void {
    const now = Date.now();
    store.time = now;
    store.feeds[feedId] = {time: now, title: data.title, url: data.url || url, items: data.items};
    const feeds = readRssFeeds();
    const target = feeds.find(f => f.id === feedId);
    if (target && data.title && target.title !== data.title) {
        target.title = data.title;
        writeRssFeeds(feeds);
    }
}

export async function refreshRss(): Promise<void> {
    const input = document.querySelector("[data-extra-field='rssUrl']") as HTMLInputElement | null;
    const url = (input?.value || readLS(FEED_LS.rssUrl) || "").trim();
    if (!url) {
        setHTML("syfe-extra-rss", `<div class="syfe-start__dash-empty">请先填写 RSS / Atom 链接</div>`);
        return;
    }
    const feedId = rssFeedIdForUrl(url);
    upsertRssFeed({id: feedId, url});
    writeLS(FEED_LS.rssUrl, url);
    writeLS(FEED_LS.rssActiveFeed, feedId);
    const store0 = readRssStore();
    store0.activeId = feedId;
    writeRssStore(store0);
    setHTML("syfe-extra-rss-feeds", rssFeedTabsHTML());
    setHTML("syfe-extra-rss", `<div class="syfe-start__dash-empty">正在拉取订阅源…</div>`);
    try {
        const data = await fetchRssFeed(url);
        const store = readRssStore();
        store.activeId = feedId;
        storeRssFeedResult(store, feedId, url, data);
        writeRssStore(store);
        rerenderRssFromCache();
    } catch (e) {
        setHTML("syfe-extra-rss-feeds", rssFeedTabsHTML());
        setHTML("syfe-extra-rss", `<div class="syfe-start__dash-empty">订阅获取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

export async function refreshAllRss(): Promise<void> {
    const feeds = readRssFeeds();
    if (!feeds.length) {
        showMessage("还没有订阅源，先填写链接并刷新", 2500, "info");
        return;
    }
    setHTML("syfe-extra-rss", `<div class="syfe-start__dash-empty">正在刷新全部 ${feeds.length} 个订阅源…</div>`);
    let ok = 0;
    let failed = 0;
    let firstErr = "";
    for (const feed of feeds) {
        try {
            const data = await fetchRssFeed(feed.url);
            const store = readRssStore();
            storeRssFeedResult(store, feed.id, feed.url, data);
            writeRssStore(store);
            ok++;
        } catch (e) {
            failed++;
            if (!firstErr) firstErr = `${rssFeedDisplayName(feed)}：${(e as Error)?.message || e}`;
        }
    }
    const store = readRssStore();
    store.time = Date.now();
    writeRssStore(store);
    rerenderRssFromCache();
    if (failed) showMessage(`已刷新 ${ok} 个订阅源，${failed} 个失败（${firstErr}）`, 3600, ok ? "info" : "error");
    else showMessage(`已刷新全部 ${ok} 个订阅源`, 2200, "info");
}

interface TensionReading {
    score: number;
    summary: string;
    updated: number | null;
}

interface TensionPoint {
    date: string;
    score: number;
    summary?: string;
}

function tensionBand(score: number): {label: string; color: string} {
    if (score <= 20) return {label: "平静", color: "#2f9e44"};
    if (score <= 40) return {label: "温和", color: "#74b816"};
    if (score <= 60) return {label: "升温", color: "#f08c00"};
    if (score <= 80) return {label: "紧张", color: "#e8590c"};
    return {label: "炽热", color: "#c92a2a"};
}

function tensionSparkHTML(history: TensionPoint[]): string {
    const pts = (history || []).filter(p => Number.isFinite(Number(p.score))).slice(-14);
    if (pts.length < 2) return "";
    const w = 220;
    const h = 42;
    const coords = pts.map((p, i) => {
        const x = pts.length === 1 ? w / 2 : (i / (pts.length - 1)) * (w - 6) + 3;
        const y = h - 4 - (Math.max(0, Math.min(100, Number(p.score))) / 100) * (h - 8);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const last = pts[pts.length - 1];
    const band = tensionBand(Number(last.score));
    const firstDate = pts[0].date?.slice(0, 10) || "";
    const lastDate = last.date?.slice(0, 10) || "";
    return `<div class="syfe-extra-tension__spark">
        <svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none" aria-label="近 ${pts.length} 天趋势">
            <polyline fill="none" stroke="${band.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${coords.join(" ")}"></polyline>
        </svg>
        <div class="syfe-start__dash-time">${esc(firstDate)} → ${esc(lastDate)} · 历史 ${pts.length} 天</div>
    </div>`;
}

function hexToRgb(hex: string): [number, number, number] {
    const h = hex.replace("#", "");
    const full = h.length === 3 ? h.split("").map(c => c + c).join("") : h;
    const n = parseInt(full, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function lerpColor(a: string, b: string, t: number): string {
    const ca = hexToRgb(a);
    const cb = hexToRgb(b);
    const k = Math.max(0, Math.min(1, t));
    const mix = ca.map((v, i) => Math.round(v + (cb[i] - v) * k));
    return `rgb(${mix[0]},${mix[1]},${mix[2]})`;
}

function tensionDioramaHTML(score: number, band: {label: string; color: string}): string {
    const t = Math.max(0, Math.min(1, score / 100));
    const skyTop = lerpColor("#8ecae6", "#35121a", t);
    const skyBot = lerpColor("#eef7ff", "#c9492b", t);
    const ground = lerpColor("#63ad63", "#4a2b23", t);
    const far = lerpColor("#80c784", "#5c3128", t);
    const fireOp = (Math.max(0, t - 0.45) * 1.8).toFixed(2);
    const smokeOp = (Math.max(0, t - 0.15) * 1.1).toFixed(2);
    const glowOp = (t * 0.55).toFixed(2);
    const houses = [1, 2, 3, 4, 5].map(i => `<span class="syfe-td-house syfe-td-house--${i}"><i class="syfe-td-roof"></i><i class="syfe-td-win"></i></span>`).join("");
    const house = lerpColor("#deb85b", "#5c3a2e", t);
    const roof = lerpColor("#a5593b", "#3a211c", t);
    const win = lerpColor("#ffd866", "#ff7b3a", t);
    return `<div class="syfe-extra-tension-diorama" style="--td-sky1:${skyTop};--td-sky2:${skyBot};--td-ground:${ground};--td-far:${far};--td-house:${house};--td-roof:${roof};--td-win:${win};--td-fire:${fireOp};--td-smoke:${smokeOp};--td-glow:${glowOp}" data-score="${score}">
        <div class="syfe-td-sky"></div>
        <div class="syfe-td-sun"></div>
        <div class="syfe-td-cloud syfe-td-cloud--a"></div>
        <div class="syfe-td-cloud syfe-td-cloud--b"></div>
        <div class="syfe-td-far"></div>
        <div class="syfe-td-ground"></div>
        <div class="syfe-td-village">
            ${houses}
            <span class="syfe-td-tree syfe-td-tree--1"></span>
            <span class="syfe-td-tree syfe-td-tree--2"></span>
            <span class="syfe-td-smoke syfe-td-smoke--1"></span>
            <span class="syfe-td-smoke syfe-td-smoke--2"></span>
            <span class="syfe-td-smoke syfe-td-smoke--3"></span>
            <span class="syfe-td-fire syfe-td-fire--1"></span>
            <span class="syfe-td-fire syfe-td-fire--2"></span>
        </div>
        <div class="syfe-td-badge"><b style="color:${band.color}">${score}</b><span style="color:${band.color}">${band.label}</span></div>
    </div>`;
}

function tensionResultHTML(data: {now: TensionReading; history?: TensionPoint[]}, time: number): string {
    const now = data.now;
    const band = tensionBand(now.score);
    const when = now.updated ? new Date(now.updated).toLocaleString("zh-CN", {hour12: false}) : "";
    const fetched = time ? new Date(time).toLocaleTimeString("zh-CN", {hour12: false}) : "";
    const mode = readLS(FEED_LS.tensionMode, "minimal") === "diorama" ? "diorama" : "minimal";
    const showExtra = readLS(FEED_LS.tensionShowExtra, "1") !== "0";
    const history = data.history || [];
    const prevPoint = history.length ? history[history.length - 1] : null;
    const prevScore = prevPoint ? Number(prevPoint.score) : NaN;
    const delta = Number.isFinite(prevScore) ? Math.round(now.score - prevScore) : NaN;
    const deltaHTML = showExtra && Number.isFinite(delta)
        ? `<span class="syfe-extra-tension__delta ${delta > 0 ? "is-up" : delta < 0 ? "is-down" : ""}">${delta === 0 ? "较昨日持平" : `较昨日 ${delta > 0 ? "+" : ""}${delta}`}</span>`
        : "";
    const head = `<div class="syfe-extra-tension__head">
            <b style="color:${band.color}">${now.score}</b>
            <span class="syfe-extra-tension__band" style="color:${band.color}">${band.label}</span>
            ${deltaHTML}
            <span class="fn__flex-1"></span>
            <button class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="tension-open">Kagi News ↗</button>
        </div>`;
    const footer = `<div class="syfe-start__dash-time">${when ? `Kagi 更新于 ${esc(when)}` : ""}${when && fetched ? " · " : ""}${fetched ? `抓取 ${esc(fetched)}` : ""} · 模型对新闻的解读，非测量数据</div>`;
    if (mode === "diorama") {
        return `<div class="syfe-extra-tension syfe-extra-tension--diorama">
            ${tensionDioramaHTML(now.score, band)}
            ${head}
            ${showExtra && now.summary ? `<div class="syfe-extra-tension__summary">${esc(now.summary)}</div>` : ""}
            ${showExtra ? tensionSparkHTML(history) : ""}
            ${footer}
        </div>`;
    }
    return `<div class="syfe-extra-tension">
        ${head}
        <div class="syfe-extra-tension__bar"><span style="width:${Math.max(0, Math.min(100, now.score))}%;background:${band.color}"></span></div>
        ${showExtra && now.summary ? `<div class="syfe-extra-tension__summary">${esc(now.summary)}</div>` : ""}
        ${showExtra ? tensionSparkHTML(history) : ""}
        ${footer}
    </div>`;
}

export function rerenderTensionFromCache(): void {
    const cache = readJSON<any>(FEED_LS.tensionCache, null);
    if (cache && cache.now) setHTML("syfe-extra-tension", tensionResultHTML(cache, cache.time));
}

export function tensionCardInnerHTML(): string {
    const cache = readJSON<any>(FEED_LS.tensionCache, null);
    const mode = readLS(FEED_LS.tensionMode, "minimal") === "diorama" ? "diorama" : "minimal";
    const showExtra = readLS(FEED_LS.tensionShowExtra, "1") !== "0";
    return `<div class="syfe-extra-inline">
        <span class="syfe-start__dash-time">Kagi News World Tension（0–100）</span>
        <select class="b3-select syfe-extra-tension-mode" data-extra-field="tensionMode" title="世界紧张指数样式">
            <option value="minimal"${mode === "minimal" ? " selected" : ""}>极简读数</option>
            <option value="diorama"${mode === "diorama" ? " selected" : ""}>村庄立体模型</option>
        </select>
        <label class="syfe-extra-tension-toggle"><input type="checkbox" data-extra-field="tensionShowExtra"${showExtra ? " checked" : ""}> 说明与趋势</label>
        <button class="b3-button b3-button--outline" data-extra-action="tension-refresh">刷新</button>
    </div>
    <div id="syfe-extra-tension" class="syfe-extra-result">${cache && cache.now ? tensionResultHTML(cache, cache.time) : `<div class="syfe-start__dash-empty">点击刷新获取世界紧张指数（Kagi News 免费接口，无需 Key）</div>`}</div>`;
}

export async function refreshTension(): Promise<void> {
    setHTML("syfe-extra-tension", `<div class="syfe-start__dash-empty">正在获取世界紧张指数…</div>`);
    try {
        const api = "https://kite.kagi.com/api";
        const latestResp = await netRequest(`${api}/batches/latest/chaos?lang=en`, {method: "GET", timeoutMs: 15000});
        if (latestResp.status < 200 || latestResp.status >= 300) throw new Error(`HTTP ${latestResp.status}`);
        const latest = JSON.parse(new TextDecoder().decode(latestResp.bytes));
        const score = Number(latest?.chaosIndex ?? latest?.score);
        if (!Number.isFinite(score)) throw new Error("接口没有返回指数");
        const updatedRaw = latest?.chaosLastUpdated ?? latest?.lastUpdated ?? latest?.date;
        const updatedMs = updatedRaw ? Date.parse(String(updatedRaw)) : NaN;
        const now: TensionReading = {
            score: Math.max(0, Math.min(100, Math.round(score))),
            summary: String(latest?.chaosDescription ?? latest?.summary ?? "").trim(),
            updated: Number.isFinite(updatedMs) ? updatedMs : null,
        };
        let history: TensionPoint[] = [];
        try {
            const histResp = await netRequest(`${api}/chaos/history?lang=en&days=14`, {method: "GET", timeoutMs: 15000});
            if (histResp.status >= 200 && histResp.status < 300) {
                const hist = JSON.parse(new TextDecoder().decode(histResp.bytes));
                if (Array.isArray(hist)) {
                    history = hist.map((p: any) => ({
                        date: String(p?.date ?? ""),
                        score: Number(p?.score),
                        summary: String(p?.summary ?? ""),
                    })).filter(p => Number.isFinite(p.score));
                }
            }
        } catch {
            // 历史接口失败不影响当前指数
        }
        const time = Date.now();
        const data = {time, now, history};
        writeJSON(FEED_LS.tensionCache, data);
        setHTML("syfe-extra-tension", tensionResultHTML(data, time));
    } catch (e) {
        const cache = readJSON<any>(FEED_LS.tensionCache, null);
        if (cache && cache.now) {
            setHTML("syfe-extra-tension", `<div class="syfe-start__dash-empty">刷新失败，显示上次结果：${esc((e as Error)?.message || e)}</div>${tensionResultHTML(cache, cache.time)}`);
        } else {
            setHTML("syfe-extra-tension", `<div class="syfe-start__dash-empty">世界紧张指数获取失败：${esc((e as Error)?.message || e)}</div>`);
        }
    }
}

export async function refreshMarket(): Promise<void> {
    const input = document.querySelector("[data-extra-field='marketSymbols']") as HTMLInputElement | null;
    const raw = (input?.value || readLS(FEED_LS.marketSymbols, "AAPL,MSFT,^GSPC") || "").trim();
    writeLS(FEED_LS.marketSymbols, raw);
    const symbols = raw.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean).slice(0, 6);
    if (!symbols.length) {
        setHTML("syfe-extra-market", `<div class="syfe-start__dash-empty">请填写至少一个代码</div>`);
        return;
    }
    setHTML("syfe-extra-market", `<div class="syfe-start__dash-empty">正在获取行情…</div>`);
    const items: any[] = [];
    let lastErr = "";
    for (const sym of symbols) {
        try {
            const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5d&interval=1d`;
            const resp = await netRequest(url, {method: "GET", headers: {"User-Agent": "Mozilla/5.0"}, timeoutMs: 12000});
            if (resp.status < 200 || resp.status >= 300) throw new Error(`HTTP ${resp.status}`);
            const data = JSON.parse(new TextDecoder().decode(resp.bytes));
            const result = data?.chart?.result?.[0];
            const meta = result?.meta;
            if (!meta) throw new Error("无结果");
            const price = meta.regularMarketPrice;
            const prev = meta.chartPreviousClose ?? meta.previousClose ?? price;
            const pct = prev ? ((price - prev) / prev) * 100 : 0;
            const closes: any[] = result?.indicators?.quote?.[0]?.close || [];
            const spark = closes.map((v: any) => Number(v)).filter((v: number) => Number.isFinite(v)).slice(-10);
            items.push({symbol: sym, name: meta.shortName || meta.longName || "", price, changePct: pct, spark});
        } catch (e) {
            lastErr = (e as Error)?.message || String(e);
        }
    }
    if (!items.length) {
        setHTML("syfe-extra-market", `<div class="syfe-start__dash-empty">行情获取失败：${esc(lastErr || "网络不可用")}</div>`);
        return;
    }
    const time = Date.now();
    writeJSON(FEED_LS.marketCache, {time, items});
    setHTML("syfe-extra-market", marketResultHTML(items, time));
}

function moonAge(date: Date): number {
    const synodic = 29.530588853;
    const newMoon = Date.UTC(2000, 0, 6, 18, 14);
    const days = (date.getTime() - newMoon) / 86400000;
    return ((days % synodic) + synodic) % synodic;
}

function clockMinutes(hhmm: string): number | null {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
}

function fmtDuration(min: number): string {
    const n = Math.max(0, Math.round(min));
    return `${Math.floor(n / 60)}小时${n % 60}分`;
}

export function weatherAstroInnerHTML(dataOverride?: any, timeOverride?: number): string {
    const cache = readJSON<any>(FEED_LS.weatherCache, null);
    const data = dataOverride || cache?.data;
    const time = timeOverride || cache?.time || Date.now();
    if (!data) {
        return `<div class="syfe-extra-inline">
            <span class="syfe-start__dash-time fn__flex-1">先在天气卡选择城市并刷新，这里会显示日月轨迹</span>
            <button class="b3-button b3-button--outline" data-extra-action="weather-refresh">刷新</button>
        </div>
        <div class="syfe-start__dash-empty">暂无天文数据（需要天气缓存）</div>`;
    }
    const cur = data.current || {};
    const daily = data.daily || {};
    const sunrise = clockOfIso(daily.sunrise?.[0]);
    const sunset = clockOfIso(daily.sunset?.[0]);
    const srMin = clockMinutes(sunrise);
    const ssMin = clockMinutes(sunset);
    const now = new Date(time);
    const nowMin = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
    const isDay = cur.is_day === 1 || cur.is_day === true || (srMin !== null && ssMin !== null && nowMin >= srMin && nowMin < ssMin);
    let progress = 0.5;
    if (srMin !== null && ssMin !== null && ssMin > srMin) {
        progress = Math.max(0, Math.min(1, (nowMin - srMin) / (ssMin - srMin)));
    }
    const dayLen = srMin !== null && ssMin !== null && ssMin > srMin ? ssMin - srMin : 0;
    const phase = moonPhaseInfo(now);
    const age = moonAge(now);
    const synodic = 29.530588853;
    const fullIn = ((14.7653 - age) % synodic + synodic) % synodic;
    const newIn = ((synodic - age) % synodic + synodic) % synodic;
    const code = Number(cur.weather_code ?? 0);
    const raining = (code >= 51) || !isDay;
    const skyTop = isDay ? (raining ? "#7b8aa6" : "#74b9ff") : "#0f172a";
    const skyBottom = isDay ? (raining ? "#cbd5e1" : "#dbeafe") : "#312e81";
    // 二次贝塞尔弧线：(24,98) 控制点 (130,-32) (236,98)
    const arcPoint = (t: number) => {
        const x = (1 - t) * (1 - t) * 24 + 2 * (1 - t) * t * 130 + t * t * 236;
        const y = (1 - t) * (1 - t) * 98 + 2 * (1 - t) * t * (-32) + t * t * 98;
        return {x, y};
    };
    const sunPos = arcPoint(progress);
    const moonT = ((nowMin / 1440) + 0.5) % 1;
    const moonPos = arcPoint(moonT);
    const sunEl = isDay
        ? `<circle cx="${sunPos.x.toFixed(1)}" cy="${sunPos.y.toFixed(1)}" r="9" fill="#fbbf24" stroke="#fff7cc" stroke-width="2"/><circle cx="${sunPos.x.toFixed(1)}" cy="${sunPos.y.toFixed(1)}" r="15" fill="#fbbf24" opacity="0.18"/>`
        : `<circle cx="${sunPos.x.toFixed(1)}" cy="108" r="7" fill="#64748b" opacity="0.65"/>`;
    const moonEl = isDay
        ? `<circle cx="${moonPos.x.toFixed(1)}" cy="${moonPos.y.toFixed(1)}" r="6" fill="#f8fafc" opacity="0.45"/>`
        : `<circle cx="${moonPos.x.toFixed(1)}" cy="${moonPos.y.toFixed(1)}" r="9" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1.5"/><circle cx="${(moonPos.x + 3).toFixed(1)}" cy="${(moonPos.y - 2).toFixed(1)}" r="7" fill="${skyTop}" opacity="0.45"/>`;
    const stars = isDay ? "" : [[30,22],[70,36],[110,16],[165,40],[205,26],[220,58],[55,64],[180,70]].map(([x, y], i) =>
        `<circle cx="${x}" cy="${y}" r="${i % 3 === 0 ? 1.3 : 1}" fill="#f8fafc" opacity="${0.45 + (i % 4) * 0.12}"/>`).join("");
    const svg = `<svg class="syfe-astro-svg" viewBox="0 0 260 118" width="100%" height="118" role="img" aria-label="日月轨迹">
        <defs><linearGradient id="syfe-astro-sky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${skyTop}"/><stop offset="100%" stop-color="${skyBottom}"/>
        </linearGradient></defs>
        <rect x="0" y="0" width="260" height="118" rx="12" fill="url(#syfe-astro-sky)"/>
        ${stars}
        <path d="M24 98 Q130 -32 236 98" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="1.4" stroke-dasharray="4 4"/>
        <line x1="8" y1="98" x2="252" y2="98" stroke="rgba(255,255,255,0.45)" stroke-width="1"/>
        <text x="10" y="112" font-size="9" fill="rgba(255,255,255,0.8)">${esc(sunrise || "--:--")}</text>
        <text x="228" y="112" font-size="9" fill="rgba(255,255,255,0.8)">${esc(sunset || "--:--")}</text>
        ${sunEl}${moonEl}
    </svg>`;
    const period = isDay ? (ssMin !== null ? `白天 · 距日落 ${fmtDuration(ssMin - nowMin)}` : "白天") : (srMin !== null ? `夜晚 · 距日出 ${fmtDuration((1440 - nowMin) + srMin)}` : "夜晚");
    const updated = time ? new Date(time).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"}) : "";
    const stats: Array<[string, string]> = [
        ["🌅 日出", sunrise || "—"],
        ["🌇 日落", sunset || "—"],
        ["⏳ 昼长", dayLen ? fmtDuration(dayLen) : "—"],
        ["🕒 当前", period],
        [`${phase.emoji} 月相`, `${phase.name} · 照亮 ${phase.illumination}%`],
        ["🌕 下次满月", `${fullIn.toFixed(1)} 天后`],
        ["🌑 下次新月", `${newIn.toFixed(1)} 天后`],
        ["📍 城市", String(data.city || "")],
    ];
    return `${svg}
        <div class="syfe-astro-stats">${stats.map(([k, v]) => `<span>${k} <b>${esc(v)}</b></span>`).join("")}</div>
        <div class="syfe-start__dash-time">${updated ? `更新于 ${updated} · ` : ""}月龄 ${age.toFixed(1)} 天 · 数据来自天气缓存（Open-Meteo）</div>`;
}

export function weatherAstroCardInnerHTML(): string {
    return `<div class="syfe-astro-head"><span class="syfe-start__dash-time">日月轨迹 · 日出日落 · 月相</span><button class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="weather-refresh">刷新</button></div>
        <div id="syfe-extra-weather-astro" class="syfe-extra-weather-astro">${weatherAstroInnerHTML()}</div>`;
}
