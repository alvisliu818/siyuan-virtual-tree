// 食物搜索：Open Food Facts 公共接口（免 key）。
// 优先走思源内核的 /api/network/forwardProxy（避开浏览器 CORS），失败再直连；
// 主接口用 search.openfoodfacts.org（Search-a-licious），旧 CGI 接口部分环境会返回 503。
export interface FoodSearchResult {
    name: string;
    brand: string;
    /** 每 100g 热量 kcal */
    cal100: number;
    protein100: number;
    carbs100: number;
}

interface OffProduct {
    product_name?: string;
    product_name_zh?: string;
    generic_name?: string;
    brands?: string | string[];
    nutriments?: Record<string, string | number | undefined>;
}

async function fetchViaKernelProxy(url: string, timeoutMs: number): Promise<unknown> {
    const res = await fetch("/api/network/forwardProxy", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({url, method: "GET", timeout: timeoutMs, contentType: "application/json"}),
    });
    if (!res.ok) throw new Error(`proxy HTTP ${res.status}`);
    const wrapper = await res.json() as {code?: number; msg?: string; data?: {status?: number; body?: string}};
    if (wrapper.code !== 0) throw new Error(wrapper.msg || "proxy error");
    const status = wrapper.data?.status || 0;
    if (status < 200 || status >= 300) throw new Error(`proxy upstream HTTP ${status}`);
    return JSON.parse(wrapper.data?.body || "{}");
}

async function fetchDirect(url: string, timeoutMs: number): Promise<unknown> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(url, {signal: ctrl.signal});
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

function parseProducts(data: unknown): FoodSearchResult[] {
    const d = data as {hits?: OffProduct[]; products?: OffProduct[]} | null;
    const list = Array.isArray(d?.hits) ? d!.hits : (Array.isArray(d?.products) ? d!.products : []);
    return list.map(p => {
        const n = p.nutriments || {};
        let kcal = Number(n["energy-kcal_100g"] ?? n["energy-kcal"] ?? 0);
        if (!kcal || !Number.isFinite(kcal)) {
            const kj = Number(n["energy-kj_100g"] ?? n["energy_100g"] ?? 0);
            kcal = kj > 0 ? Math.round(kj / 4.184) : 0;
        }
        const protein = Number(n["proteins_100g"] ?? 0) || 0;
        const carbs = Number(n["carbohydrates_100g"] ?? 0) || 0;
        const rawBrand = Array.isArray(p.brands) ? p.brands[0] || "" : String(p.brands || "");
        const brand = rawBrand.split(",")[0].replace(/^[a-z]{2}:/i, "").trim();
        return {
            name: String(p.product_name_zh || p.product_name || p.generic_name || "").trim(),
            brand,
            cal100: Math.round(kcal),
            protein100: Math.round(protein * 10) / 10,
            carbs100: Math.round(carbs * 10) / 10,
        };
    }).filter(x => x.name).slice(0, 8);
}

export async function searchFoods(query: string, timeoutMs = 8000): Promise<FoodSearchResult[]> {
    const q = query.trim();
    if (!q) return [];
    const newUrl = `https://search.openfoodfacts.org/search?q=${encodeURIComponent(q)}&page_size=8&fields=product_name,product_name_zh,generic_name,brands,nutriments`;
    let lastErr: unknown = null;
    try {
        return parseProducts(await fetchViaKernelProxy(newUrl, timeoutMs));
    } catch (e) {
        lastErr = e;
    }
    try {
        return parseProducts(await fetchDirect(newUrl, timeoutMs));
    } catch (e) {
        lastErr = e;
    }
    try {
        const legacy = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&action=process&json=1&page_size=8&fields=product_name,product_name_zh,generic_name,brands,nutriments`;
        return parseProducts(await fetchViaKernelProxy(legacy, timeoutMs));
    } catch (e) {
        lastErr = e;
    }
    throw lastErr instanceof Error ? lastErr : new Error("food search failed");
}