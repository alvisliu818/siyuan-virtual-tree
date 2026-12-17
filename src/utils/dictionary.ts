// 在线词典查询(FleurDict 词典源的最小实现)。
//
// 使用免费 Free Dictionary API,不要求 API Key;只在用户主动查词时请求。
// 查询结果缓存在内存中,不做持久化,避免把学习内容写进插件数据目录。
import {assertExternalCallsAllowed} from "./privacy-settings";
export interface DictionaryDefinition {
    definition: string;
    example?: string;
}

export interface DictionaryMeaning {
    partOfSpeech: string;
    definitions: DictionaryDefinition[];
}

export interface DictionaryResult {
    word: string;
    phonetic?: string;
    audio?: string;
    meanings: DictionaryMeaning[];
    source: string;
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
    if (typeof raw !== "string") return "";
    return raw.replace(/\s+/g, " ").trim().slice(0, max);
}

export async function lookupDictionary(raw: string): Promise<DictionaryResult> {
    const word = normalizeWord(raw);
    if (!word) throw new Error("请输入要查询的单词");
    if (/\s/.test(word)) throw new Error("在线词典目前只支持单个单词;短语可先加入生词本,或使用 AI 对话翻译");
    const key = word.toLowerCase();
    const hit = cache.get(key);
    if (hit) return hit;
    assertExternalCallsAllowed();

    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), 15000);
    let res: Response;
    try {
        res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(key)}`, {
            headers: {Accept: "application/json"},
            signal: controller.signal,
        });
    } catch (err: any) {
        if (err?.name === "AbortError") throw new Error("词典请求超时，请检查网络后重试");
        throw new Error("词典请求失败，请检查网络或稍后重试");
    } finally {
        globalThis.clearTimeout(timer);
    }
    if (res.status === 404) throw new Error(`没有查到「${word}」,请检查拼写`);
    if (!res.ok) throw new Error(`词典请求失败(HTTP ${res.status})`);
    let rawData: any;
    try {
        rawData = await res.json();
    } catch {
        throw new Error("词典返回格式异常，请稍后重试");
    }
    const list = Array.isArray(rawData) ? rawData : [];
    const first = list.find((item: any) => item && Array.isArray(item.meanings)) || list[0];
    if (!first) throw new Error(`没有查到「${word}」`);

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
    if (!meanings.length) throw new Error(`「${word}」没有可用的释义`);
    const result: DictionaryResult = {
        word: cleanText(first.word, 80) || word,
        phonetic: phonetic || undefined,
        audio: audio || undefined,
        meanings,
        source: "Free Dictionary API",
    };
    cache.set(key, result);
    return result;
}

export function clearDictionaryCache(): void {
    cache.clear();
}
