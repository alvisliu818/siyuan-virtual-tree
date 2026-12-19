// 词典查询（并入自 FleurDict 的多源能力）。
//
// 查询顺序：本地词典（离线优先，可多本聚合）→ 持久化缓存 → 在线源（有道 / Free Dictionary，可配置回退）。
// 只在用户主动查词时请求网络；查词成功次数会用于「自动加入生词本」（可在词典管理里关闭）。
import {httpRequest} from "../api/http";
import {assertExternalCallsAllowed} from "./privacy-settings";
import {
    getCachedDictionaryResult,
    getDictionaryLookupCount,
    getDictionarySettings,
    incrementDictionaryLookupCount,
    lookupLocalDictionary,
    setCachedDictionaryResult,
    clearPersistedDictionaryCache,
    type LocalLookupResult,
} from "./local-dictionary";
import {addWordbookEntry, findWordbookEntry} from "./wordbook";

export interface DictionaryDefinition {
    definition: string;
    example?: string;
}

export interface DictionaryMeaning {
    partOfSpeech: string;
    definitions: DictionaryDefinition[];
    /** 本地词典聚合时标记该组释义来自哪本词典 */
    source?: string;
}

export interface DictionaryResult {
    word: string;
    phonetic?: string;
    audio?: string;
    meanings: DictionaryMeaning[];
    source: string;
    /** 多本地词典聚合时列出全部来源名称 */
    sources?: string[];
    /** 本次查询是否触发自动收录进生词本 */
    autoAdded?: boolean;
}

const cache = new Map<string, DictionaryResult>();

export function normalizeWord(raw: string): string {
    return String(raw || "")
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

function resultSummary(result: DictionaryResult): string {
    const first = result.meanings[0];
    if (!first) return "";
    const pos = first.partOfSpeech && first.partOfSpeech !== "—" ? `[${first.partOfSpeech}] ` : "";
    return `${pos}${first.definitions[0]?.definition || ""}`.trim();
}

/** 查词成功后累计次数；达到阈值且启用了自动收录时写入生词本。 */
function noteLookup(result: DictionaryResult, context?: string): DictionaryResult {
    const settings = getDictionarySettings();
    const word = normalizeWord(result.word);
    if (!word) return result;
    const count = incrementDictionaryLookupCount(word);
    if (settings.autoAddToWordbook && count >= settings.autoAddThreshold && !findWordbookEntry(word)) {
        const added = addWordbookEntry({
            word,
            phonetic: result.phonetic,
            definition: resultSummary(result) || "(没有保存释义)",
            context,
            category: settings.defaultCategory,
        });
        if (added) result.autoAdded = true;
    }
    return result;
}

function fromLocal(local: LocalLookupResult): DictionaryResult {
    const meanings: DictionaryMeaning[] = local.senses.map(sense => {
        const pos = sense.partOfSpeech || "—";
        return {
            partOfSpeech: pos,
            source: sense.sourceName,
            definitions: [{definition: sense.definition, ...(sense.example ? {example: sense.example} : {})}],
        };
    });
    const names = local.sourceNames;
    return {
        word: local.word,
        phonetic: local.phonetic,
        meanings,
        source: names.length ? `本地词典：${names.join("、")}` : "本地词典",
        sources: names,
    };
}

/** 多本地词典或多来源聚合：按词性合并并去重释义。 */
export function mergeDictionaryResults(primary: DictionaryResult, extra: DictionaryResult): DictionaryResult {
    const meanings = primary.meanings.map(m => ({...m, definitions: m.definitions.slice()}));
    for (const meaning of extra.meanings) {
        let target = meanings.find(m => m.partOfSpeech === meaning.partOfSpeech && (m.source || "") === (meaning.source || ""));
        if (!target) {
            target = {partOfSpeech: meaning.partOfSpeech, source: meaning.source, definitions: []};
            meanings.push(target);
        }
        const seen = new Set(target.definitions.map(d => d.definition));
        for (const def of meaning.definitions) {
            if (seen.has(def.definition)) continue;
            seen.add(def.definition);
            target.definitions.push({...def});
        }
    }
    const sources = Array.from(new Set([...(primary.sources || [primary.source]), ...(extra.sources || [extra.source])].filter(Boolean)));
    return {
        word: extra.word || primary.word,
        phonetic: primary.phonetic || extra.phonetic,
        audio: primary.audio || extra.audio,
        meanings,
        source: sources.join(" + "),
        sources,
    };
}

export function parseFreeDictionaryPayload(inputWord: string, rawData: any): DictionaryResult | null {
    const list = Array.isArray(rawData) ? rawData : [];
    const first = list.find((item: any) => item && Array.isArray(item.meanings)) || list[0];
    if (!first) return null;
    const phonetics = Array.isArray(first.phonetics) ? first.phonetics : [];
    const phonetic = cleanText(first.phonetic, 80) || cleanText(phonetics.find((p: any) => p?.text)?.text, 80);
    const audio = cleanText(phonetics.find((p: any) => p?.audio)?.audio, 500);
    const meanings: DictionaryMeaning[] = [];
    for (const meaning of Array.isArray(first.meanings) ? first.meanings : []) {
        if (!meaning || !Array.isArray(meaning.definitions)) continue;
        const definitions = meaning.definitions
            .filter((d: any) => d && typeof d.definition === "string" && d.definition.trim())
            .slice(0, 6)
            .map((d: any) => ({
                definition: cleanText(d.definition),
                example: cleanText(d.example, 500) || undefined,
            }));
        if (!definitions.length) continue;
        meanings.push({
            partOfSpeech: cleanText(meaning.partOfSpeech, 40) || "—",
            definitions,
        });
        if (meanings.length >= 6) break;
    }
    if (!meanings.length) return null;
    return {
        word: cleanText(first.word, 80) || inputWord,
        phonetic: phonetic || undefined,
        audio: audio || undefined,
        meanings,
        source: "Free Dictionary API",
    };
}

function normalizeYoudaoPos(raw: string): string {
    const map: Record<string, string> = {
        "n.": "noun", "v.": "verb", "vt.": "verb", "vi.": "verb", "adj.": "adjective",
        "adv.": "adverb", "prep.": "preposition", "conj.": "conjunction", "pron.": "pronoun",
        "int.": "interjection", "interj.": "interjection", "det.": "determiner",
        "art.": "article", "aux.": "auxiliary", "abbr.": "abbreviation", "num.": "numeral",
    };
    const key = cleanText(raw, 20).toLowerCase();
    return map[key] || cleanText(raw, 40);
}

/** 解析有道 jsonapi 响应；字段结构按 FleurDict 同款接口处理。 */
export function parseYoudaoPayload(inputWord: string, rawData: any): DictionaryResult | null {
    const ec = rawData?.ec;
    const wordData = Array.isArray(ec?.word) ? ec.word[0] : null;
    const meanings: DictionaryMeaning[] = [];
    let displayWord = inputWord;
    if (wordData) {
        const rp = wordData["return-phrase"];
        if (typeof rp === "string" && rp.trim()) displayWord = rp.trim();
        else if (rp?.l?.i) displayWord = Array.isArray(rp.l.i) ? rp.l.i.join("") : String(rp.l.i);
        const posMap = new Map<string, DictionaryMeaning>();
        const trs = Array.isArray(wordData.trs) ? wordData.trs : [];
        for (const tr of trs) {
            const items = Array.isArray(tr?.tr) ? tr.tr : [];
            for (const item of items) {
                const l = item?.l;
                if (!l) continue;
                let rawDef = "";
                if (Array.isArray(l.i)) rawDef = l.i.join("");
                else if (typeof l.i === "string") rawDef = l.i;
                else continue;
                rawDef = cleanText(rawDef, 2000);
                if (!rawDef) continue;
                const m = rawDef.match(/^([a-z]+\.)\s*(.+)$/i);
                const pos = m ? normalizeYoudaoPos(m[1]) : "";
                const body = m ? m[2] : rawDef;
                const posKey = pos || "";
                let group = posMap.get(posKey);
                if (!group) {
                    group = {partOfSpeech: pos || "—", definitions: []};
                    posMap.set(posKey, group);
                    meanings.push(group);
                }
                for (const piece of body.split(/[；;]/).map(s => cleanText(s, 1000)).filter(Boolean)) {
                    if (!group.definitions.some(d => d.definition === piece)) {
                        group.definitions.push({definition: piece});
                    }
                }
            }
        }
        if (meanings.length >= 8) meanings.length = 8;
    }
    if (!meanings.length) {
        const tran = cleanText(rawData?.fanyi?.tran, 2000);
        if (tran) meanings.push({partOfSpeech: "—", definitions: [{definition: tran}]});
    }
    if (!meanings.length) return null;
    const us = cleanText(wordData?.usphone, 80);
    const uk = cleanText(wordData?.ukphone, 80);
    const phonetic = us ? `美 /${us}/` : uk ? `英 /${uk}/` : undefined;
    const audio = us || uk
        ? `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(displayWord)}&type=${us ? 2 : 1}`
        : undefined;
    return {
        word: cleanText(displayWord, 80) || inputWord,
        phonetic,
        audio,
        meanings,
        source: "有道词典",
    };
}

async function requestJson(url: string, timeoutMs = 15000): Promise<{status: number; data: any}> {
    let resp: Awaited<ReturnType<typeof httpRequest>>;
    try {
        resp = await httpRequest(url, {
            headers: {Accept: "application/json", "User-Agent": "siyuan-virtual-tree"},
            timeoutMs,
        });
    } catch (err: any) {
        if (err?.name === "AbortError") throw new Error("词典请求超时，请检查网络后重试");
        if (err?.code === "ETIMEDOUT" || /timeout|超时/i.test(String(err?.message || ""))) {
            throw new Error("词典请求超时，请检查网络后重试");
        }
        throw new Error("词典请求失败，请检查网络或稍后重试");
    }
    const text = new TextDecoder("utf-8").decode(resp.bytes);
    let data: any = null;
    try {
        data = JSON.parse(text);
    } catch {
        if (resp.status >= 200 && resp.status < 300) throw new Error("词典返回格式异常，请稍后重试");
    }
    return {status: resp.status, data};
}

async function fetchYoudao(word: string): Promise<DictionaryResult | null> {
    const dicts = encodeURIComponent(JSON.stringify({count: 99, dicts: [["ec"]]}));
    const {status, data} = await requestJson(`https://dict.youdao.com/jsonapi?q=${encodeURIComponent(word)}&dicts=${dicts}`);
    if (status === 404) return null;
    if (status < 200 || status >= 300) throw new Error(`有道词典请求失败(HTTP ${status})`);
    return parseYoudaoPayload(word, data);
}

async function fetchFreeDictionary(word: string): Promise<DictionaryResult | null> {
    if (/\s/.test(word)) throw new Error("Free Dictionary API 只支持单个英文单词；短语请切换到有道词典或导入本地词典");
    const {status, data} = await requestJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`);
    if (status === 404) return null;
    if (status < 200 || status >= 300) throw new Error(`Free Dictionary 请求失败(HTTP ${status})`);
    return parseFreeDictionaryPayload(word, data);
}

async function lookupOnline(word: string): Promise<DictionaryResult> {
    const settings = getDictionarySettings();
    const source = settings.onlineSource;
    const failures: string[] = [];
    const tryYoudao = source === "youdao" || source === "both";
    const tryFree = source === "free-dict" || source === "both";
    if (tryYoudao) {
        try {
            const result = await fetchYoudao(word);
            if (result) return result;
        } catch (err: any) {
            failures.push(String(err?.message || err));
        }
    }
    if (tryFree) {
        if (/\s/.test(word) && source === "free-dict") {
            throw new Error("Free Dictionary API 只支持单个英文单词；短语请切换到有道词典或导入本地词典");
        }
        if (!/\s/.test(word)) {
            try {
                const result = await fetchFreeDictionary(word);
                if (result) return result;
            } catch (err: any) {
                failures.push(String(err?.message || err));
            }
        }
    }
    if (failures.length) throw new Error(failures[0]);
    throw new Error(`没有查到「${word}」，请检查拼写或换一个有收录的词典源`);
}

export async function lookupDictionary(raw: string, context?: string): Promise<DictionaryResult> {
    const word = normalizeWord(raw);
    if (!word) throw new Error("请输入要查询的单词或短语");
    const key = word.toLowerCase();

    // 1. 本地词典离线优先（即使关闭外部调用也能用）
    const settings = getDictionarySettings();
    if (settings.preferLocal) {
        const local = lookupLocalDictionary(word);
        if (local) {
            const result = noteLookup(fromLocal(local), context);
            return result;
        }
    }

    // 2. 持久化缓存 + 内存缓存
    const persisted = getCachedDictionaryResult(key);
    const hit = cache.get(key) || (persisted ? persisted as DictionaryResult : null);
    if (hit) {
        if (!cache.has(key)) cache.set(key, hit);
        return noteLookup({...hit, autoAdded: undefined}, context);
    }

    // 3. 在线源
    assertExternalCallsAllowed();
    const result = await lookupOnline(word);
    cache.set(key, result);
    setCachedDictionaryResult(key, result);
    return noteLookup(result, context);
}

export function clearDictionaryCache(): void {
    cache.clear();
    clearPersistedDictionaryCache();
}

/** 测试/诊断：返回当前已记录的查询次数。 */
export function getDictionaryLookupCountForDisplay(word: string): number {
    return getDictionaryLookupCount(word);
}