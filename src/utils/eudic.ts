// 欧路词典生词本同步(并入自 FleurDict 的欧路 OpenAPI 子集)。
//
// 只读写欧路官方的「生词本」接口:
//   GET  /studylist/category   分类列表(测试连通性)
//   GET  /studylist/words      分页拉取生词
//   POST /studylist/words      批量添加(每批 50)
// Token 由用户在欧路开放平台自行申请,存在插件数据 eudic.json,不随仓库/笔记同步。
//
// 纯函数(planEudicSync / normalizeEudicTerm)不依赖 plugin 与 DOM,可直接用 Node 跑用例。

export interface EudicConfig {
    token: string;
    language: string;
    categoryId: string;
}

export interface EudicWord {
    word: string;
    exp?: string;
    [key: string]: unknown;
}

export const EUDIC_API_BASE = "https://api.frdic.com/api/open/v1";
const PAGE_SIZE = 100;
const MAX_REMOTE = 5000;
const ADD_BATCH = 50;
const REQUEST_TIMEOUT = 15000;

export const DEFAULT_EUDIC_CONFIG: EudicConfig = {token: "", language: "en", categoryId: "0"};

/** 统一词条比较口径:小写、压空格、去首尾标点。 */
export function normalizeEudicTerm(raw: unknown): string {
    if (typeof raw !== "string") return "";
    return raw
        .replace(/[‘’]/g, "'")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
        .replace(/^[^\w]+|[^\w]+$/g, "");
}

/** 从接口返回里取出数组(兼容 data 数组 / data.list / data.words 几种形态)。 */
export function pickEudicArray(payload: unknown): unknown[] {
    const root = (payload as any)?.data ?? payload;
    if (Array.isArray(root)) return root;
    if (root && typeof root === "object") {
        for (const key of ["list", "words", "items", "data"]) {
            const v = (root as any)[key];
            if (Array.isArray(v)) return v;
        }
    }
    return [];
}

export function toEudicWords(payload: unknown): EudicWord[] {
    const out: EudicWord[] = [];
    for (const item of pickEudicArray(payload)) {
        if (typeof item === "string") {
            const word = item.trim();
            if (word) out.push({word});
            continue;
        }
        if (!item || typeof item !== "object") continue;
        const raw = (item as any).word ?? (item as any).name ?? (item as any).term;
        const word = typeof raw === "string" ? raw.trim() : "";
        if (!word) continue;
        const exp = [(item as any).exp, (item as any).explanation, (item as any).meaning]
            .find((v) => typeof v === "string" && v.trim());
        out.push({word, exp: exp ? String(exp).trim() : undefined});
    }
    return out;
}

export interface EudicSyncPlan {
    /** 本地有、欧路没有 → 需要上传 */
    toRemote: string[];
    /** 欧路有、本地没有 → 需要写进本地生词本 */
    toLocal: {word: string; exp?: string}[];
    remoteCount: number;
}

/** 双向差集。大小写不敏感,同一词只出现一次。 */
export function planEudicSync(
    local: {word: string}[],
    remote: {word: string; exp?: string}[],
): EudicSyncPlan {
    const localKeys = new Set<string>();
    for (const entry of local) {
        const key = normalizeEudicTerm(entry.word);
        if (key) localKeys.add(key);
    }
    const remoteKeys = new Set<string>();
    const toLocal: {word: string; exp?: string}[] = [];
    for (const entry of remote) {
        const key = normalizeEudicTerm(entry.word);
        if (!key || remoteKeys.has(key)) continue;
        remoteKeys.add(key);
        if (!localKeys.has(key)) toLocal.push({word: entry.word.trim(), exp: entry.exp});
    }
    const toRemote: string[] = [];
    const seen = new Set<string>();
    for (const entry of local) {
        const key = normalizeEudicTerm(entry.word);
        if (!key || seen.has(key) || remoteKeys.has(key)) continue;
        seen.add(key);
        toRemote.push(entry.word.trim());
    }
    return {toRemote, toLocal, remoteCount: remoteKeys.size};
}

async function eudicRequest<T>(
    cfg: EudicConfig,
    path: string,
    method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
    body?: unknown,
): Promise<T> {
    const token = String(cfg.token || "").trim();
    if (!token) throw new Error("还没有填欧路 API Token");
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
    try {
        const resp = await fetch(`${EUDIC_API_BASE}${path}`, {
            method,
            headers: {
                Authorization: `NIS ${token}`,
                "Content-Type": "application/json",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controller.signal,
        });
        if (resp.status === 204) return {} as T;
        const text = await resp.text();
        let parsed: any = null;
        try {
            parsed = text ? JSON.parse(text) : null;
        } catch {
            parsed = null;
        }
        if (!resp.ok) {
            const msg = parsed?.message || parsed?.msg || text || `HTTP ${resp.status}`;
            throw new Error(`欧路接口返回 ${resp.status}：${String(msg).slice(0, 200)}`);
        }
        return (parsed ?? {}) as T;
    } catch (e) {
        if ((e as Error)?.name === "AbortError") throw new Error("欧路接口超时(15 秒),检查网络或代理");
        throw e;
    } finally {
        globalThis.clearTimeout(timer);
    }
}

export async function testEudicConnection(cfg: EudicConfig): Promise<number> {
    const payload = await eudicRequest<unknown>(
        cfg,
        `/studylist/category?language=${encodeURIComponent(cfg.language || "en")}`,
    );
    return pickEudicArray(payload).length;
}

/** 分页拉全部生词;最多 5000 条,防止异常数据把对话框拖死。 */
export async function fetchEudicWords(cfg: EudicConfig): Promise<EudicWord[]> {
    const language = encodeURIComponent(cfg.language || "en");
    const category = encodeURIComponent(cfg.categoryId || "0");
    const all: EudicWord[] = [];
    for (let page = 0; page < 60; page++) {
        const payload = await eudicRequest<unknown>(
            cfg,
            `/studylist/words?language=${language}&category_id=${category}&page=${page}&page_size=${PAGE_SIZE}`,
        );
        const batch = toEudicWords(payload);
        all.push(...batch);
        if (batch.length < PAGE_SIZE || all.length >= MAX_REMOTE) break;
    }
    return all.slice(0, MAX_REMOTE);
}

export async function pushEudicWords(
    cfg: EudicConfig,
    words: string[],
    onProgress?: (done: number, total: number) => void,
): Promise<{added: number; failed: number}> {
    const list = words.map(w => w.trim()).filter(Boolean);
    let added = 0;
    let failed = 0;
    for (let i = 0; i < list.length; i += ADD_BATCH) {
        const batch = list.slice(i, i + ADD_BATCH);
        try {
            await eudicRequest(cfg, "/studylist/words", "POST", {
                category_id: cfg.categoryId || "0",
                language: cfg.language || "en",
                words: batch,
            });
            added += batch.length;
        } catch {
            failed += batch.length;
        }
        onProgress?.(Math.min(i + ADD_BATCH, list.length), list.length);
    }
    return {added, failed};
}

/** 简单的配置清洗:token 去空白,语言只留字母,分类 id 默认 0。 */
export function sanitizeEudicConfig(raw: unknown): EudicConfig {
    const src = (raw ?? {}) as Partial<EudicConfig>;
    const token = typeof src.token === "string" ? src.token.trim() : "";
    const language = typeof src.language === "string" && /^[a-z-]{2,8}$/i.test(src.language.trim())
        ? src.language.trim().toLowerCase()
        : "en";
    const categoryId = typeof src.categoryId === "string" && /^\d+$/.test(src.categoryId.trim())
        ? src.categoryId.trim()
        : "0";
    return {token, language, categoryId};
}
