// 今日概览外部数据源卡片：天气 / RSS / 行情。只在用户点击刷新时请求，结果缓存到 localStorage。
import {httpRequest} from "../api/http";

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
    weatherCache: "syfe-extra-weather-cache-v1",
    rssUrl: "syfe-extra-rss-url-v1",
    rssCache: "syfe-extra-rss-cache-v1",
    marketSymbols: "syfe-extra-market-symbols-v1",
    marketCache: "syfe-extra-market-cache-v1",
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

function moonPhaseInfo(date: Date): {name: string; emoji: string; illumination: number} {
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
    return `<div class="syfe-extra-weather-main">
            <span class="syfe-extra-weather-temp">${esc(weatherIcon(Number(cur.weather_code ?? 0)))} ${Math.round(Number(cur.temperature_2m))}°</span>
            <div><b>${esc(weatherText(Number(cur.weather_code)))}</b><div class="syfe-start__dash-time">${esc(data.city || "")} · 湿度 ${cur.relative_humidity_2m ?? "—"}% · 风速 ${cur.wind_speed_10m ?? "—"} km/h</div></div>
        </div>
        <div class="syfe-extra-weather-details">${detailItems.map(([k, v]) => `<span>${k} <b>${esc(v)}</b></span>`).join("")}</div>
        <div class="syfe-extra-weather-days syfe-extra-weather-days--7">${days.map((d: any) => `<span title="${esc(weatherText(d.code))}">
            <em>${esc(d.day)}</em><b>${esc(weatherIcon(d.code))}</b><span>${Math.round(Number(d.min))}~${Math.round(Number(d.max))}°</span>${d.rain > 0 ? `<small>💧${d.rain}%</small>` : ""}
        </span>`).join("")}</div>
        ${hourlyHTML ? `<div class="syfe-extra-weather-sub">今日逐小时</div>${hourlyHTML}` : ""}
        <div class="syfe-extra-weather-astro">${astroParts.join(" · ")}</div>
        ${updated ? `<div class="syfe-start__dash-time">更新于 ${updated}</div>` : ""}`;
}

function rssResultHTML(items: any[], title?: string): string {
    if (!items.length) return `<div class="syfe-start__dash-empty">订阅源里没有条目</div>`;
    return `<div class="syfe-extra-rss-head">${esc(title || "订阅更新")} · ${items.length} 条</div>` + items.slice(0, 8).map(it => `<div class="syfe-start__dash-row syfe-extra-rss-row" data-extra-action="open-url" data-url="${escAttr(it.link || "")}" title="${escAttr(it.link || "")}">
        <span class="syfe-start__dash-doc">${esc(it.title || "未命名")}</span>
        <span class="syfe-start__dash-time">${esc(String(it.date || "").slice(0, 10))}</span>
    </div>`).join("");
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

function marketResultHTML(items: any[], time?: number): string {
    if (!items.length) return `<div class="syfe-start__dash-empty">没有行情数据</div>`;
    const updated = time ? new Date(time).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"}) : "";
    return items.map(it => {
        const pct = Number(it.changePct) || 0;
        const cls = pct > 0 ? "is-up" : pct < 0 ? "is-down" : "";
        const sign = pct > 0 ? "+" : "";
        const quoteUrl = `https://finance.yahoo.com/quote/${encodeURIComponent(String(it.symbol || ""))}`;
        const spark = Array.isArray(it.spark) ? sparklineSVG(it.spark.map(Number), pct >= 0) : "";
        return `<div class="syfe-start__dash-row syfe-extra-market-row" data-extra-action="open-url" data-url="${escAttr(quoteUrl)}" title="在 Yahoo Finance 查看 ${escAttr(it.symbol || "")}">
            <span class="syfe-start__dash-doc"><b>${esc(it.symbol)}</b> ${esc(it.name || "")}</span>
            <span class="syfe-extra-market-right">${spark}<span class="syfe-start__dash-time ${cls}">${it.price !== undefined ? Number(it.price).toFixed(2) : "—"} · ${sign}${pct.toFixed(2)}%</span></span>
        </div>`;
    }).join("") + (updated ? `<div class="syfe-start__dash-time">更新于 ${updated}</div>` : "");
}

export function weatherCardInnerHTML(): string {
    const city = readLS(FEED_LS.weatherCity, "深圳") || "深圳";
    const cache = readJSON<any>(FEED_LS.weatherCache, null);
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="weatherCity" placeholder="城市（如 深圳 / Beijing）" value="${escAttr(city)}">
        <button class="b3-button b3-button--outline" data-extra-action="weather-refresh">刷新</button>
    </div>
    <div id="syfe-extra-weather" class="syfe-extra-result">${cache && cache.data ? weatherResultHTML(cache.data, cache.time) : `<div class="syfe-start__dash-empty">点击刷新获取天气（Open-Meteo 免费接口）</div>`}</div>`;
}

export function rssCardInnerHTML(): string {
    const url = readLS(FEED_LS.rssUrl);
    const cache = readJSON<any>(FEED_LS.rssCache, null);
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="rssUrl" placeholder="RSS / Atom 订阅链接…" value="${escAttr(url)}">
        <button class="b3-button b3-button--outline" data-extra-action="rss-refresh">刷新</button>
    </div>
    <div id="syfe-extra-rss" class="syfe-extra-result">${cache && cache.items ? rssResultHTML(cache.items, cache.title) : `<div class="syfe-start__dash-empty">输入订阅链接后点击刷新</div>`}</div>`;
}

export function marketCardInnerHTML(): string {
    const symbols = readLS(FEED_LS.marketSymbols, "AAPL,MSFT,^GSPC") || "AAPL,MSFT,^GSPC";
    const cache = readJSON<any>(FEED_LS.marketCache, null);
    return `<div class="syfe-extra-inline">
        <input class="b3-text-field fn__flex-1" data-extra-field="marketSymbols" placeholder="代码逗号分隔：AAPL,600519.SS,0700.HK,BTC-USD,CNY=X" value="${escAttr(symbols)}">
        <button class="b3-button b3-button--outline" data-extra-action="market-refresh">刷新</button>
    </div>
    <div id="syfe-extra-market" class="syfe-extra-result">${cache && cache.items ? marketResultHTML(cache.items, cache.time) : `<div class="syfe-start__dash-empty">输入行情代码后点击刷新（Yahoo Finance，支持股票/指数/ETF/汇率/加密货币）</div>`}</div>`;
}

export async function refreshWeather(): Promise<void> {
    const input = document.querySelector("[data-extra-field='weatherCity']") as HTMLInputElement | null;
    const city = (input?.value || readLS(FEED_LS.weatherCity, "深圳") || "深圳").trim();
    writeLS(FEED_LS.weatherCity, city);
    setHTML("syfe-extra-weather", `<div class="syfe-start__dash-empty">正在获取 ${esc(city)} 天气…</div>`);
    try {
        const geoResp = await httpRequest(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`, {method: "GET", timeoutMs: 12000});
        if (geoResp.status < 200 || geoResp.status >= 300) throw new Error(`地理编码失败 HTTP ${geoResp.status}`);
        const geo = JSON.parse(new TextDecoder().decode(geoResp.bytes));
        const loc = geo?.results?.[0];
        if (!loc) throw new Error(`找不到城市：${city}`);
        const forecastUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}`
            + `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m,wind_direction_10m,pressure_msl`
            + `&hourly=temperature_2m,weather_code,precipitation_probability`
            + `&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max,uv_index_max`
            + `&timezone=auto&forecast_days=7`;
        const fResp = await httpRequest(forecastUrl, {method: "GET", timeoutMs: 12000});
        if (fResp.status < 200 || fResp.status >= 300) throw new Error(`天气请求失败 HTTP ${fResp.status}`);
        const data = JSON.parse(new TextDecoder().decode(fResp.bytes));
        data.city = loc.name || city;
        const time = Date.now();
        writeJSON(FEED_LS.weatherCache, {time, data});
        setHTML("syfe-extra-weather", weatherResultHTML(data, time));
    } catch (e) {
        setHTML("syfe-extra-weather", `<div class="syfe-start__dash-empty">天气获取失败：${esc((e as Error)?.message || e)}</div>`);
    }
}

export async function refreshRss(): Promise<void> {
    const input = document.querySelector("[data-extra-field='rssUrl']") as HTMLInputElement | null;
    const url = (input?.value || readLS(FEED_LS.rssUrl) || "").trim();
    if (!url) {
        setHTML("syfe-extra-rss", `<div class="syfe-start__dash-empty">请先填写 RSS / Atom 链接</div>`);
        return;
    }
    writeLS(FEED_LS.rssUrl, url);
    setHTML("syfe-extra-rss", `<div class="syfe-start__dash-empty">正在拉取订阅源…</div>`);
    try {
        const resp = await httpRequest(url, {method: "GET", timeoutMs: 15000});
        if (resp.status < 200 || resp.status >= 300) throw new Error(`请求失败 HTTP ${resp.status}`);
        const xml = new TextDecoder().decode(resp.bytes);
        const doc = new DOMParser().parseFromString(xml, "application/xml");
        if (doc.querySelector("parsererror")) throw new Error("不是有效的 RSS / Atom XML");
        const title = doc.querySelector("channel > title, feed > title")?.textContent || "";
        const nodes = Array.from(doc.querySelectorAll("item, feed > entry")).slice(0, 12);
        const items = nodes.map(node => {
            const itemTitle = node.querySelector("title")?.textContent || "";
            let link = node.querySelector("link")?.textContent || "";
            const linkEl = node.querySelector("link[href]");
            if (linkEl && !link) link = linkEl.getAttribute("href") || "";
            const date = node.querySelector("pubDate, updated, published")?.textContent || "";
            return {title: itemTitle.trim(), link: link.trim(), date: date ? new Date(date).toLocaleDateString("zh-CN") : ""};
        }).filter(it => it.title);
        writeJSON(FEED_LS.rssCache, {time: Date.now(), title, items});
        setHTML("syfe-extra-rss", rssResultHTML(items, title || url));
    } catch (e) {
        setHTML("syfe-extra-rss", `<div class="syfe-start__dash-empty">订阅获取失败：${esc((e as Error)?.message || e)}</div>`);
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
            const resp = await httpRequest(url, {method: "GET", headers: {"User-Agent": "Mozilla/5.0"}, timeoutMs: 12000});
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