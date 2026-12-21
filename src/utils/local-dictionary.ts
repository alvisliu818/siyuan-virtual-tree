// 本地词典与词典偏好存储（参考 FleurDict 的本地词典 / 多源聚合 / 缓存 / 自动收录）。
//
// 支持导入 JSON / CSV / TSV / TXT 文本词典（MDX 为二进制压缩格式，暂不解析）；
// 数据保存在插件数据目录 local-dictionary.json，包含：
// - dictionaries: 导入的本地词典（按最近导入优先查询）
// - settings: 本地优先、在线源、持久化缓存、自动收录生词本等偏好
// - cache: 在线查词缓存（受 cacheEnabled / cacheDays 控制）
// - lookupCounts: 每个词头被查询次数（用于自动收录阈值）
import type {Plugin} from "siyuan";
import {parseStoredData} from "./stored-data";

export const LOCAL_DICTIONARY_STORAGE_KEY = "local-dictionary.json";
export const DEFAULT_DICTIONARY_CATEGORY = "未分类";

export type LocalDictionaryFormat = "json" | "csv" | "tsv" | "txt";
export type OnlineDictionarySource = "youdao" | "free-dict" | "both";

export interface DictionarySettings {
    preferLocal: boolean;
    onlineSource: OnlineDictionarySource;
    cacheEnabled: boolean;
    cacheDays: number;
    autoAddToWordbook: boolean;
    autoAddThreshold: number;
    defaultCategory: string;
    /** 阅读模式划词右键菜单（双击查词不受此开关影响） */
    readingModeContextMenu: boolean;
    /** 阅读模式生词本高亮 */
    highlightEnabled: boolean;
    /** PDF 双击查词 */
    pdfLookupEnabled: boolean;
    /** PDF 选区右键菜单 */
    pdfContextMenu: boolean;
    /** PDF 生词本高亮 */
    pdfHighlightEnabled: boolean;
    /** 每次复习会话最多抽取的生词数；0 表示不限制 */
    dailyReviewLimit: number;
    /** 「AI 详解」自定义系统提示词；支持 {word} 占位符；留空使用内置提示词 */
    aiDetailPrompt: string;
}

export interface LocalDictionaryEntry {
    word: string;
    phonetic?: string;
    definition: string;
    partOfSpeech?: string;
    example?: string;
}

export interface LocalDictionarySummary {
    id: string;
    name: string;
    format: LocalDictionaryFormat;
    importedAt: number;
    entryCount: number;
}

export interface LocalDictionaryRecord extends LocalDictionarySummary {
    entries: Record<string, LocalDictionaryEntry[]>;
}

export interface LocalDictionarySense extends LocalDictionaryEntry {
    sourceName: string;
    sourceId: string;
}

export interface LocalLookupResult {
    word: string;
    phonetic?: string;
    senses: LocalDictionarySense[];
    sourceNames: string[];
}

interface DictionaryCacheEntry {
    at: number;
    result: any;
}

interface LocalDictionaryStoreData {
    version: 1;
    settings: DictionarySettings;
    dictionaries: LocalDictionaryRecord[];
    cache: Record<string, DictionaryCacheEntry>;
    lookupCounts: Record<string, number>;
}

export const DEFAULT_DICTIONARY_SETTINGS: DictionarySettings = {
    preferLocal: true,
    onlineSource: "both",
    cacheEnabled: true,
    cacheDays: 7,
    autoAddToWordbook: true,
    autoAddThreshold: 3,
    defaultCategory: DEFAULT_DICTIONARY_CATEGORY,
    readingModeContextMenu: false,
    highlightEnabled: true,
    pdfLookupEnabled: true,
    pdfContextMenu: true,
    pdfHighlightEnabled: true,
    dailyReviewLimit: 200,
    aiDetailPrompt: "",
};

const MAX_DICTIONARIES = 50;
const MAX_ENTRIES_PER_IMPORT = 100000;
const MAX_TEXT_CHARS = 20 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 200;
const MAX_LOOKUP_COUNTS = 5000;

let plugin: Plugin | null = null;
let data: LocalDictionaryStoreData = emptyStore();
let saveTimer: number | undefined;

function emptyStore(): LocalDictionaryStoreData {
    return {
        version: 1,
        settings: {...DEFAULT_DICTIONARY_SETTINGS},
        dictionaries: [],
        cache: {},
        lookupCounts: {},
    };
}

export function normalizeDictionaryWord(raw: unknown): string {
    if (typeof raw !== "string") return "";
    return raw
        .replace(/[‘’]/g, "'")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^[^\w]+|[^\w]+$/g, "")
        .slice(0, 64);
}

function cleanText(raw: unknown, max = 2000): string {
    if (typeof raw === "number" && Number.isFinite(raw)) raw = String(raw);
    if (typeof raw !== "string") return "";
    return raw.replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanMultiline(raw: unknown, max = 1200): string {
    if (typeof raw !== "string") return "";
    return raw.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim().slice(0, max);
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeSettings(raw: any): DictionarySettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const online = src.onlineSource === "youdao" || src.onlineSource === "free-dict" || src.onlineSource === "both"
        ? src.onlineSource
        : DEFAULT_DICTIONARY_SETTINGS.onlineSource;
    return {
        preferLocal: typeof src.preferLocal === "boolean" ? src.preferLocal : DEFAULT_DICTIONARY_SETTINGS.preferLocal,
        onlineSource: online,
        cacheEnabled: typeof src.cacheEnabled === "boolean" ? src.cacheEnabled : DEFAULT_DICTIONARY_SETTINGS.cacheEnabled,
        cacheDays: clampInt(src.cacheDays, DEFAULT_DICTIONARY_SETTINGS.cacheDays, 1, 365),
        autoAddToWordbook: typeof src.autoAddToWordbook === "boolean" ? src.autoAddToWordbook : DEFAULT_DICTIONARY_SETTINGS.autoAddToWordbook,
        autoAddThreshold: clampInt(src.autoAddThreshold, DEFAULT_DICTIONARY_SETTINGS.autoAddThreshold, 1, 99),
        defaultCategory: cleanText(src.defaultCategory, 40) || DEFAULT_DICTIONARY_CATEGORY,
        readingModeContextMenu: typeof src.readingModeContextMenu === "boolean" ? src.readingModeContextMenu : DEFAULT_DICTIONARY_SETTINGS.readingModeContextMenu,
        highlightEnabled: typeof src.highlightEnabled === "boolean" ? src.highlightEnabled : DEFAULT_DICTIONARY_SETTINGS.highlightEnabled,
        pdfLookupEnabled: typeof src.pdfLookupEnabled === "boolean" ? src.pdfLookupEnabled : DEFAULT_DICTIONARY_SETTINGS.pdfLookupEnabled,
        pdfContextMenu: typeof src.pdfContextMenu === "boolean" ? src.pdfContextMenu : DEFAULT_DICTIONARY_SETTINGS.pdfContextMenu,
        pdfHighlightEnabled: typeof src.pdfHighlightEnabled === "boolean" ? src.pdfHighlightEnabled : DEFAULT_DICTIONARY_SETTINGS.pdfHighlightEnabled,
        dailyReviewLimit: clampInt(src.dailyReviewLimit, DEFAULT_DICTIONARY_SETTINGS.dailyReviewLimit, 0, 9999),
        aiDetailPrompt: cleanMultiline(src.aiDetailPrompt, 2000),
    };
}

function sanitizeEntry(raw: any, fallbackWord = ""): LocalDictionaryEntry | null {
    if (!raw || typeof raw !== "object") {
        const word = normalizeDictionaryWord(fallbackWord);
        const def = cleanText(raw);
        return word && def ? {word, definition: def} : null;
    }
    const word = normalizeDictionaryWord(raw.word || raw.term || raw.headword || fallbackWord);
    const definition = cleanText(raw.definition || raw.meaning || raw.translation || raw.trans || raw.def, 2000);
    if (!word || !definition) return null;
    const entry: LocalDictionaryEntry = {word, definition};
    const phonetic = cleanText(raw.phonetic || raw.phonetics || raw.pronunciation || raw.ipa, 80);
    const pos = cleanText(raw.partOfSpeech || raw.pos || raw.type, 40);
    const example = cleanMultiline(raw.example || raw.examples || raw.sentence, 800);
    if (phonetic) entry.phonetic = phonetic;
    if (pos) entry.partOfSpeech = pos;
    if (example) entry.example = example;
    return entry;
}

function sanitizeRecord(raw: any): LocalDictionaryRecord | null {
    if (!raw || typeof raw !== "object") return null;
    const name = cleanText(raw.name, 120);
    if (!name) return null;
    const format: LocalDictionaryFormat = raw.format === "csv" || raw.format === "tsv" || raw.format === "txt" ? raw.format : "json";
    const entries: Record<string, LocalDictionaryEntry[]> = {};
    let count = 0;
    if (raw.entries && typeof raw.entries === "object" && !Array.isArray(raw.entries)) {
        for (const key of Object.keys(raw.entries).slice(0, MAX_ENTRIES_PER_IMPORT)) {
            const list = Array.isArray(raw.entries[key]) ? raw.entries[key] : [];
            const out: LocalDictionaryEntry[] = [];
            for (const item of list) {
                const entry = sanitizeEntry(item, key);
                if (entry) out.push(entry);
            }
            const normKey = normalizeDictionaryWord(key).toLowerCase();
            if (normKey && out.length) {
                entries[normKey] = out.slice(0, 20);
                count += 1;
            }
        }
    }
    return {
        id: typeof raw.id === "string" && raw.id ? raw.id : `dict-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        name,
        format,
        importedAt: typeof raw.importedAt === "number" && Number.isFinite(raw.importedAt) ? raw.importedAt : Date.now(),
        entryCount: count || (typeof raw.entryCount === "number" && Number.isFinite(raw.entryCount) ? Math.max(0, Math.floor(raw.entryCount)) : 0),
        entries,
    };
}

function sanitizeStore(raw: any): LocalDictionaryStoreData {
    const src = raw && typeof raw === "object" ? raw : {};
    const store = emptyStore();
    store.settings = sanitizeSettings(src.settings);
    if (Array.isArray(src.dictionaries)) {
        for (const item of src.dictionaries) {
            const rec = sanitizeRecord(item);
            if (rec) store.dictionaries.push(rec);
            if (store.dictionaries.length >= MAX_DICTIONARIES) break;
        }
    }
    if (src.cache && typeof src.cache === "object" && !Array.isArray(src.cache)) {
        const keys = Object.keys(src.cache);
        for (const key of keys.slice(-MAX_CACHE_ENTRIES)) {
            const hit = src.cache[key];
            if (hit && typeof hit === "object" && hit.result && typeof hit.at === "number" && Number.isFinite(hit.at)) {
                store.cache[key] = {at: hit.at, result: hit.result};
            }
        }
    }
    if (src.lookupCounts && typeof src.lookupCounts === "object" && !Array.isArray(src.lookupCounts)) {
        for (const key of Object.keys(src.lookupCounts).slice(-MAX_LOOKUP_COUNTS)) {
            const n = Number(src.lookupCounts[key]);
            if (Number.isFinite(n) && n > 0) store.lookupCounts[key] = Math.min(99999, Math.floor(n));
        }
    }
    return store;
}

function scheduleSave(): void {
    if (!plugin || saveTimer !== undefined) return;
    saveTimer = window.setTimeout(() => {
        saveTimer = undefined;
        if (plugin) void plugin.saveData(LOCAL_DICTIONARY_STORAGE_KEY, data);
    }, 250);
}

export async function flushLocalDictionary(): Promise<void> {
    if (saveTimer !== undefined) {
        window.clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    if (plugin) await plugin.saveData(LOCAL_DICTIONARY_STORAGE_KEY, data);
}

export function initLocalDictionary(p: Plugin): Promise<void> {
    plugin = p;
    if (saveTimer !== undefined) {
        window.clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    return (async () => {
        try {
            data = sanitizeStore(parseStoredData(await p.loadData(LOCAL_DICTIONARY_STORAGE_KEY)));
        } catch {
            data = emptyStore();
        }
    })();
}

export function disposeLocalDictionary(): void {
    if (saveTimer !== undefined) {
        window.clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    if (plugin) void plugin.saveData(LOCAL_DICTIONARY_STORAGE_KEY, data);
    plugin = null;
}

/** 重新从磁盘加载（测试接口与外部修改后刷新用）。 */
export async function reloadLocalDictionary(): Promise<void> {
    if (!plugin) return;
    data = sanitizeStore(parseStoredData(await plugin.loadData(LOCAL_DICTIONARY_STORAGE_KEY)));
}

export function getDictionarySettings(): DictionarySettings {
    return {...data.settings};
}

export function updateDictionarySettings(patch: Partial<DictionarySettings>): DictionarySettings {
    data.settings = sanitizeSettings({...data.settings, ...patch});
    scheduleSave();
    try {
        window.dispatchEvent(new CustomEvent("syfe:dict-settings-changed"));
    } catch { /* ignore */ }
    return getDictionarySettings();
}

export function listLocalDictionaries(): LocalDictionarySummary[] {
    return data.dictionaries.map(({id, name, format, importedAt, entryCount}) => ({id, name, format, importedAt, entryCount}));
}

export function removeLocalDictionary(id: string): boolean {
    const idx = data.dictionaries.findIndex(d => d.id === id);
    if (idx < 0) return false;
    data.dictionaries.splice(idx, 1);
    scheduleSave();
    return true;
}

export function clearLocalDictionaries(): void {
    data.dictionaries = [];
    scheduleSave();
}

export function resetDictionaryStoreForTest(): void {
    data = emptyStore();
    scheduleSave();
}

export function clearDictionaryLookupCounts(): void {
    data.lookupCounts = {};
    scheduleSave();
}

export function getDictionaryLookupCount(word: string): number {
    return data.lookupCounts[normalizeDictionaryWord(word).toLowerCase()] || 0;
}

export function incrementDictionaryLookupCount(word: string): number {
    const key = normalizeDictionaryWord(word).toLowerCase();
    if (!key) return 0;
    const next = Math.min(99999, (data.lookupCounts[key] || 0) + 1);
    data.lookupCounts[key] = next;
    const keys = Object.keys(data.lookupCounts);
    if (keys.length > MAX_LOOKUP_COUNTS) {
        const sorted = keys.sort((a, b) => (data.lookupCounts[a] || 0) - (data.lookupCounts[b] || 0));
        for (const old of sorted.slice(0, keys.length - MAX_LOOKUP_COUNTS)) delete data.lookupCounts[old];
    }
    scheduleSave();
    return next;
}

export function getCachedDictionaryResult(key: string, now = Date.now()): any | null {
    if (!data.settings.cacheEnabled) return null;
    const hit = data.cache[key.toLowerCase()];
    if (!hit) return null;
    const ttlMs = data.settings.cacheDays * 86400000;
    if (now - hit.at > ttlMs) {
        delete data.cache[key.toLowerCase()];
        scheduleSave();
        return null;
    }
    return hit.result;
}

export function setCachedDictionaryResult(key: string, result: any): void {
    if (!data.settings.cacheEnabled) return;
    const k = key.toLowerCase();
    data.cache[k] = {at: Date.now(), result};
    const keys = Object.keys(data.cache);
    if (keys.length > MAX_CACHE_ENTRIES) {
        const sorted = keys.sort((a, b) => data.cache[a].at - data.cache[b].at);
        for (const old of sorted.slice(0, keys.length - MAX_CACHE_ENTRIES)) delete data.cache[old];
    }
    scheduleSave();
}

export function clearPersistedDictionaryCache(): void {
    data.cache = {};
    scheduleSave();
}

// ===== 本地词典文本解析 =====

export interface ParsedLocalDictionary {
    format: LocalDictionaryFormat;
    entries: LocalDictionaryEntry[];
    skipped: number;
}

export function detectLocalDictionaryFormat(name: string, text: string): LocalDictionaryFormat {
    const lower = String(name || "").toLowerCase();
    if (/\.mdx(?:\.\w+)?$/.test(lower)) {
        throw new Error("暂不支持 MDX 二进制词典，请先转换为 JSON / CSV / TSV / TXT 文本词典");
    }
    if (/\.json$/.test(lower)) return "json";
    if (/\.csv$/.test(lower)) return "csv";
    if (/\.tsv$/.test(lower)) return "tsv";
    if (/\.txt$/.test(lower)) return "txt";
    const trimmed = String(text || "").replace(/^\uFEFF/, "").trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return "json";
    const firstLine = trimmed.split(/\r?\n/, 1)[0] || "";
    if (firstLine.includes("\t")) return "tsv";
    if (firstLine.includes(",")) return "csv";
    return "txt";
}

const WORD_HEADERS = new Set(["word", "words", "term", "headword", "vocabulary", "vocab", "key", "phrase", "单词", "词条", "词汇", "词头"]);
const DEF_HEADERS = new Set(["definition", "meaning", "translation", "trans", "def", "explain", "explanation", "释义", "解释", "翻译", "中文"]);
const PHONETIC_HEADERS = new Set(["phonetic", "phonetics", "pronunciation", "ipa", "音标", "发音"]);
const POS_HEADERS = new Set(["pos", "partofspeech", "part_of_speech", "type", "词性"]);
const EXAMPLE_HEADERS = new Set(["example", "examples", "sentence", "例句"]);

function headerKey(cell: string): string {
    return String(cell || "").trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/^_+|_+$/g, "");
}

function parseDelimitedRows(text: string, delimiter: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let inQuotes = false;
    let i = 0;
    const s = String(text || "").replace(/^\uFEFF/, "");
    while (i < s.length) {
        const ch = s[i];
        if (inQuotes) {
            if (ch === '"') {
                if (s[i + 1] === '"') {
                    cell += '"';
                    i += 2;
                    continue;
                }
                inQuotes = false;
                i += 1;
                continue;
            }
            cell += ch;
            i += 1;
            continue;
        }
        if (ch === '"' && cell === "") {
            inQuotes = true;
            i += 1;
            continue;
        }
        if (ch === delimiter) {
            row.push(cell);
            cell = "";
            i += 1;
            continue;
        }
        if (ch === "\r" || ch === "\n") {
            row.push(cell);
            rows.push(row);
            row = [];
            cell = "";
            if (ch === "\r" && s[i + 1] === "\n") i += 2;
            else i += 1;
            continue;
        }
        cell += ch;
        i += 1;
    }
    if (cell.length || row.length) {
        row.push(cell);
        rows.push(row);
    }
    return rows;
}

interface ColumnMap {
    word: number;
    definition: number;
    phonetic: number;
    pos: number;
    example: number;
}

function detectColumnMap(header: string[]): ColumnMap | null {
    const map: ColumnMap = {word: -1, definition: -1, phonetic: -1, pos: -1, example: -1};
    header.forEach((cell, idx) => {
        const k = headerKey(cell);
        if (map.word < 0 && WORD_HEADERS.has(k)) map.word = idx;
        else if (map.definition < 0 && DEF_HEADERS.has(k)) map.definition = idx;
        else if (map.phonetic < 0 && PHONETIC_HEADERS.has(k)) map.phonetic = idx;
        else if (map.pos < 0 && POS_HEADERS.has(k)) map.pos = idx;
        else if (map.example < 0 && EXAMPLE_HEADERS.has(k)) map.example = idx;
    });
    return map.word >= 0 && map.definition >= 0 ? map : null;
}

function rowsToEntries(rows: string[][]): {entries: LocalDictionaryEntry[]; skipped: number} {
    const entries: LocalDictionaryEntry[] = [];
    let skipped = 0;
    const cleaned = rows.filter(r => Array.isArray(r) && r.some(c => String(c ?? "").trim() !== ""));
    if (!cleaned.length) return {entries, skipped};
    let map = detectColumnMap(cleaned[0]);
    let start = 0;
    if (map) {
        start = 1;
    } else {
        map = {word: 0, definition: 1, phonetic: 2, pos: 3, example: 4};
    }
    for (let r = start; r < cleaned.length; r++) {
        const row = cleaned[r];
        const rawWord = String(row[map.word] ?? "");
        const rawDef = String(row[map.definition] ?? "");
        const entry = sanitizeEntry({
            word: rawWord,
            definition: rawDef,
            phonetic: row[map.phonetic],
            pos: row[map.pos],
            example: row[map.example],
        });
        if (entry) entries.push(entry);
        else skipped += 1;
    }
    return {entries, skipped};
}

function jsonValueToEntries(word: string, raw: any): LocalDictionaryEntry[] {
    const out: LocalDictionaryEntry[] = [];
    const baseWord = normalizeDictionaryWord(word);
    if (!baseWord || raw === null || raw === undefined) return out;
    if (typeof raw === "string" || typeof raw === "number") {
        const def = cleanText(raw);
        if (def) out.push({word: baseWord, definition: def});
        return out;
    }
    if (Array.isArray(raw)) {
        for (const item of raw.slice(0, 30)) {
            if (typeof item === "string" || typeof item === "number") {
                const def = cleanText(item);
                if (def) out.push({word: baseWord, definition: def});
            } else if (item && typeof item === "object") {
                out.push(...jsonValueToEntries(String((item as any).word || baseWord), item));
            }
        }
        return out;
    }
    if (typeof raw !== "object") return out;
    const obj = raw as Record<string, any>;
    const entryWord = normalizeDictionaryWord(obj.word || obj.term || obj.headword || baseWord) || baseWord;
    const pos = cleanText(obj.pos || obj.partOfSpeech || obj.part_of_speech || obj.type, 40) || undefined;
    const phonetic = cleanText(obj.phonetic || obj.phonetics || obj.pronunciation || obj.ipa || obj.usphone || obj.ukphone, 80) || undefined;
    const example = cleanMultiline(obj.example || (Array.isArray(obj.examples) ? obj.examples[0] : obj.examples) || obj.sentence, 800) || undefined;
    const nested = obj.definitions || obj.senses || obj.entries;
    if (Array.isArray(nested) && nested.length && !obj.definition && !obj.meaning && !obj.translation) {
        for (const item of nested.slice(0, 30)) {
            if (typeof item === "string") {
                const def = cleanText(item);
                if (def) out.push({word: entryWord, definition: def, phonetic, partOfSpeech: pos, example});
            } else if (item && typeof item === "object") {
                const merged = {...item};
                if (!merged.phonetic && phonetic) merged.phonetic = phonetic;
                if (!(merged.pos || merged.partOfSpeech) && pos) merged.pos = pos;
                if (!merged.example && example) merged.example = example;
                out.push(...jsonValueToEntries(entryWord, merged));
            }
        }
        return out;
    }
    let defRaw = obj.definition ?? obj.meaning ?? obj.translation ?? obj.trans ?? obj.def ?? obj.sense ?? obj.explain ?? obj.explanation ?? obj.zh ?? obj.cn;
    if (Array.isArray(defRaw)) defRaw = defRaw.map((x: any) => typeof x === "string" ? x : (x?.definition || x?.meaning || x?.translation || "")).filter(Boolean).join("；");
    let def = cleanText(defRaw, 2000);
    if (!def) {
        // 形如 { "n": "释义", "v": "释义" } 的词性映射
        const parts: string[] = [];
        for (const k of Object.keys(obj)) {
            if (/^(n|v|vt|vi|adj|adv|prep|conj|pron|int|interj|det|art|aux)\.?$/i.test(k) && typeof obj[k] === "string") {
                parts.push(`[${k}] ${cleanText(obj[k], 500)}`);
            }
        }
        def = cleanText(parts.join("；"), 2000);
    }
    if (def) out.push({word: entryWord, definition: def, ...(phonetic ? {phonetic} : {}), ...(pos ? {partOfSpeech: pos} : {}), ...(example ? {example} : {})});
    return out;
}

function extractJsonEntries(root: any): LocalDictionaryEntry[] {
    const out: LocalDictionaryEntry[] = [];
    const visitContainer = (node: any, depth: number): void => {
        if (!node || depth > 4) return;
        if (Array.isArray(node)) {
            for (const item of node.slice(0, MAX_ENTRIES_PER_IMPORT)) {
                if (!item || typeof item !== "object") continue;
                const word = item.word || item.term || item.headword;
                if (word) out.push(...jsonValueToEntries(String(word), item));
                else visitContainer(item, depth + 1);
            }
            return;
        }
        if (typeof node !== "object") return;
        const obj = node as Record<string, any>;
        if (obj.word && (obj.definition || obj.meaning || obj.translation || obj.definitions || obj.senses)) {
            out.push(...jsonValueToEntries(String(obj.word), obj));
            return;
        }
        for (const containerKey of ["entries", "words", "dict", "data", "items"]) {
            if (obj[containerKey] && typeof obj[containerKey] === "object") {
                visitContainer(obj[containerKey], depth + 1);
                if (out.length) return;
            }
        }
        for (const key of Object.keys(obj)) {
            if (out.length >= MAX_ENTRIES_PER_IMPORT) break;
            if (/^[_$]/.test(key) || /^(version|name|description|author|format|count)$/i.test(key) && typeof obj[key] !== "string") continue;
            out.push(...jsonValueToEntries(key, obj[key]));
        }
    };
    visitContainer(root, 0);
    return out;
}

function parseTxtEntries(text: string): {entries: LocalDictionaryEntry[]; skipped: number} {
    const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
    const contentLines = lines.filter(line => line.trim() && !/^\s*(#|\/\/)/.test(line));
    // 整份都是制表符分隔时按 TSV 表格（可能带表头）解析
    if (contentLines.length && contentLines.every(line => line.includes("\t"))) {
        return rowsToEntries(parseDelimitedRows(text, "\t"));
    }
    const entries: LocalDictionaryEntry[] = [];
    let skipped = 0;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || line.startsWith("//")) continue;
        if (line.includes("\t")) {
            const cells = line.split("\t");
            const entry = sanitizeEntry({
                word: cells[0],
                definition: cells[1],
                phonetic: cells[2],
                pos: cells[3],
                example: cells[4],
            });
            if (entry) entries.push(entry);
            else skipped += 1;
            continue;
        }
        let word = "";
        let definition = "";
        const delim = line.match(/^(.*?)\s*(?:=>|::|=|\||:|：)\s*(.+)$/);
        if (delim) {
            word = delim[1];
            definition = delim[2];
        } else {
            const multiSpace = line.match(/^(\S+(?:\s+\S+){0,3}?)\s{2,}(.+)$/);
            if (multiSpace) {
                word = multiSpace[1];
                definition = multiSpace[2];
            } else {
                const single = line.match(/^([A-Za-z][A-Za-z'-]*)\s+(.+)$/);
                if (single) {
                    word = single[1];
                    definition = single[2];
                }
            }
        }
        const entry = sanitizeEntry({word, definition});
        if (entry) entries.push(entry);
        else skipped += 1;
    }
    return {entries, skipped};
}

export function parseLocalDictionaryText(text: string, format?: LocalDictionaryFormat, name = "dictionary.txt"): ParsedLocalDictionary {
    if (typeof text !== "string") throw new Error("词典内容为空");
    if (text.length > MAX_TEXT_CHARS) throw new Error("词典文件过大（上限 20MB 文本）");
    const fmt = format || detectLocalDictionaryFormat(name, text);
    const clean = text.replace(/^\uFEFF/, "");
    let entries: LocalDictionaryEntry[] = [];
    let skipped = 0;
    if (fmt === "json") {
        let parsed: any;
        try {
            parsed = JSON.parse(clean);
        } catch (e: any) {
            throw new Error(`JSON 词典解析失败：${e?.message || e}`);
        }
        entries = extractJsonEntries(parsed);
    } else if (fmt === "csv" || fmt === "tsv") {
        const res = rowsToEntries(parseDelimitedRows(clean, fmt === "csv" ? "," : "\t"));
        entries = res.entries;
        skipped = res.skipped;
    } else {
        const res = parseTxtEntries(clean);
        entries = res.entries;
        skipped = res.skipped;
    }
    // 同一词头、同释义、同词性去重
    const seen = new Set<string>();
    const unique: LocalDictionaryEntry[] = [];
    for (const entry of entries) {
        const key = `${entry.word.toLowerCase()}\u0000${entry.definition}\u0000${entry.partOfSpeech || ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(entry);
        if (unique.length >= MAX_ENTRIES_PER_IMPORT) break;
    }
    return {format: fmt, entries: unique, skipped};
}

export function importLocalDictionaryFromText(name: string, text: string, format?: LocalDictionaryFormat): LocalDictionarySummary {
    const cleanName = cleanText(name, 120);
    if (!cleanName) throw new Error("请填写词典名称");
    const parsed = parseLocalDictionaryText(text, format, cleanName);
    if (!parsed.entries.length) {
        throw new Error("没有解析到有效词条（支持 JSON / CSV / TSV / TXT，需包含词头与释义）");
    }
    const grouped: Record<string, LocalDictionaryEntry[]> = {};
    for (const entry of parsed.entries) {
        const key = normalizeDictionaryWord(entry.word).toLowerCase();
        if (!key) continue;
        const list = grouped[key] || (grouped[key] = []);
        if (list.length < 20) list.push(entry);
    }
    const keyCount = Object.keys(grouped).length;
    if (!keyCount) throw new Error("没有解析到有效词条");
    const lowerName = cleanName.toLowerCase();
    data.dictionaries = data.dictionaries.filter(d => d.name.toLowerCase() !== lowerName);
    const record: LocalDictionaryRecord = {
        id: `dict-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        name: cleanName,
        format: parsed.format,
        importedAt: Date.now(),
        entryCount: keyCount,
        entries: grouped,
    };
    data.dictionaries.unshift(record);
    if (data.dictionaries.length > MAX_DICTIONARIES) data.dictionaries.length = MAX_DICTIONARIES;
    scheduleSave();
    return {id: record.id, name: record.name, format: record.format, importedAt: record.importedAt, entryCount: record.entryCount};
}

export function lookupLocalDictionary(raw: string): LocalLookupResult | null {
    if (!data.settings.preferLocal) return null;
    const word = normalizeDictionaryWord(raw);
    if (!word) return null;
    const key = word.toLowerCase();
    const senses: LocalDictionarySense[] = [];
    const sourceNames: string[] = [];
    let phonetic = "";
    for (const dict of data.dictionaries) {
        const list = dict.entries[key];
        if (!list || !list.length) continue;
        if (!sourceNames.includes(dict.name)) sourceNames.push(dict.name);
        for (const entry of list) {
            if (!phonetic && entry.phonetic) phonetic = entry.phonetic;
            senses.push({...entry, sourceName: dict.name, sourceId: dict.id});
        }
    }
    if (!senses.length) return null;
    return {
        word: senses[0]?.word || word,
        phonetic: phonetic || undefined,
        senses,
        sourceNames,
    };
}