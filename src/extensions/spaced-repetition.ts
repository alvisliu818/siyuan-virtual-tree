// 间隔重复（Spaced Repetition）：从 Obsidian spaced-repetition 模块按功能迁移。
// - 卡片语法：`问题::答案 #flashcards`、`问题:::答案`（双向）、多行块 `? / ??` / 结束标记与自定义分隔符；
// - cloze 挖空（可配置 `==高亮==` / `**粗体**` / `{{大括号}}` 与自定义模式、编号/提示）、标题上下文；
// - 层级牌组（标签子牌组 / frontmatter deck / 可选的文件夹转牌组）、忽略标签与目录、#review 笔记复习；
// - 笔记复习 OSR：按 review 标签分牌组、链接图谱 PageRank 权重与最大链接贡献系数、笔记队列/下一篇笔记/自动下一笔记；
// - 调度算法：SM-2（可配 baseEase / lapse / easyBonus / 负载均衡 / 最大间隔）、FSRS 与笔记 OSR（可起始日 startOfDay）；
// - 复习体验：卡片排序、Cram、跳过（今日不再出现）、延后、重置、撤销、编辑/删除卡片、来源跳转、卡片信息、下次间隔预览；
// - 统计：牌组树、状态/间隔/掌握度/成熟度分布、近 7 天历史、14 天到期预测、笔记统计；复习提醒（周期 / 启动检查 / 通知 / 声音 / 自动打开）；
// - 数据保存在 srs.json，兼容旧版本 srs.json（含删除墓碑与编辑覆盖）。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {createEmptyCard, fsrs, Rating, State, type Card as FsrsCard, type CardInput, type FSRS, type Grade as FsrsGrade} from "ts-fsrs";
import {readTextFile} from "../api/file";
import {walkFiles, collectScanRoots} from "../utils/wikilink";

type SrsDirection = "forward" | "reverse" | "note";
type SrsGrade = "again" | "hard" | "good" | "easy";
type SrsCardOrder = "due-first" | "due-first-random" | "new-first" | "random";
type SrsDeckOrder = "sequential" | "random";

interface SrsSettings {
    algorithm: "sm2" | "fsrs";
    flashcardTags: string[];
    flashcardTagsToIgnore: string[];
    convertFoldersToDecks: boolean;
    burySiblingCards: boolean;
    cardOrder: SrsCardOrder;
    deckOrder: SrsDeckOrder;
    showContext: boolean;
    showIntervalInButtons: boolean;
    convertHighlightsToClozes: boolean;
    convertBoldTextToClozes: boolean;
    convertCurlyBracketsToClozes: boolean;
    convertClozePatternsToInputs: boolean;
    clozePatterns: string[];
    singleLineSeparator: string;
    singleLineReversedSeparator: string;
    multilineSeparator: string;
    multilineReversedSeparator: string;
    multilineCardEndMarker: string;
    tagsToReview: string[];
    noteTagsToIgnore: string[];
    noteFoldersToIgnore: string[];
    openRandomNote: boolean;
    autoNextNote: boolean;
    maxNDaysNotesReviewQueue: number;
    ignoreFolders: string[];
    baseEase: number;
    lapsesIntervalChange: number;
    easyBonus: number;
    loadBalance: boolean;
    maximumInterval: number;
    maxLinkFactor: number;
    fsrsDesiredRetention: number;
    startOfDay: string;
    initiallyExpandAllSubdecksInTree: boolean;
    flashcardWidthPercentage: number;
    flashcardHeightPercentage: number;
    flashcardAgainText: string;
    flashcardHardText: string;
    flashcardGoodText: string;
    flashcardEasyText: string;
    showDeleteButtonInCardView: boolean;
    enableReviewReminders: boolean;
    reviewReminderIntervalMinutes: number;
    reviewReminderCheckOnStartup: boolean;
    reviewReminderMessage: string;
    reviewReminderAutoOpen: boolean;
    reviewReminderShowNotice: boolean;
    reviewReminderPlaySound: boolean;
}

interface SrsCard {
    id: string;
    path: string;
    question: string;
    answer: string;
    due: number;
    interval: number;
    ease: number;
    reps: number;
    lapses: number;
    updatedAt: number;
    deck: string;
    context: string;
    direction: SrsDirection;
    // FSRS 状态与调度字段（旧数据缺省时按 SM-2 兼容迁移）
    state?: number;
    stability?: number;
    difficulty?: number;
    lastReview?: number;
    scheduledDays?: number;
    elapsedDays?: number;
    learningSteps?: number;
    group?: string;
    cloze?: boolean;
}

interface DayStats {
    again: number;
    hard: number;
    good: number;
    easy: number;
}

interface SrsOverride {
    question: string;
    answer: string;
    deck: string;
    context: string;
}

interface SrsState {
    cards: SrsCard[];
    lastScan: number;
    reviewsByDay: Record<string, DayStats>;
    settings: SrsSettings;
    overrides: Record<string, SrsOverride>;
    deletedIds: Record<string, string>;
    postponedDay: string;
    postponedIds: string[];
}

interface NoteGraphData {
    paths: Set<string>;
    outgoing: Map<string, Map<string, number>>;
    incoming: Map<string, Map<string, number>>;
    ranks: Map<string, number>;
}

interface ParseContext {
    settings: SrsSettings;
    flashRe: RegExp;
    flashIgnoreRe: RegExp | null;
    noteRe: RegExp;
    noteIgnoreRe: RegExp | null;
    clozePatterns: RegExp[];
}

interface ClozeMatch {
    start: number;
    end: number;
    number: string;
    answer: string;
    hint: string;
}

interface SrsOpenOptions {
    cram?: boolean;
    notesOnly?: boolean;
    showStats?: boolean;
    showSettings?: boolean;
}

const STORAGE_KEY = "srs.json";
const DEFAULT_DECK = "flashcards";
const NOTE_DECK = "笔记复习";
const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_SETTINGS: SrsSettings = {
    algorithm: "sm2",
    flashcardTags: ["#flashcards", "#flashcard"],
    flashcardTagsToIgnore: [],
    convertFoldersToDecks: false,
    burySiblingCards: false,
    cardOrder: "due-first",
    deckOrder: "sequential",
    showContext: true,
    showIntervalInButtons: true,
    convertHighlightsToClozes: true,
    convertBoldTextToClozes: true,
    convertCurlyBracketsToClozes: true,
    convertClozePatternsToInputs: false,
    clozePatterns: [],
    singleLineSeparator: "::",
    singleLineReversedSeparator: ":::",
    multilineSeparator: "?",
    multilineReversedSeparator: "??",
    multilineCardEndMarker: "",
    tagsToReview: ["#review"],
    noteTagsToIgnore: [],
    noteFoldersToIgnore: ["**/*.excalidraw.md"],
    openRandomNote: false,
    autoNextNote: false,
    maxNDaysNotesReviewQueue: 365,
    ignoreFolders: [],
    baseEase: 250,
    lapsesIntervalChange: 0.5,
    easyBonus: 1.3,
    loadBalance: true,
    maximumInterval: 36525,
    maxLinkFactor: 1,
    fsrsDesiredRetention: 0.9,
    startOfDay: "00:00:00",
    initiallyExpandAllSubdecksInTree: true,
    flashcardWidthPercentage: 60,
    flashcardHeightPercentage: 60,
    flashcardAgainText: "重来",
    flashcardHardText: "困难",
    flashcardGoodText: "良好",
    flashcardEasyText: "简单",
    showDeleteButtonInCardView: false,
    enableReviewReminders: false,
    reviewReminderIntervalMinutes: 5,
    reviewReminderCheckOnStartup: false,
    reviewReminderMessage: "",
    reviewReminderAutoOpen: true,
    reviewReminderShowNotice: true,
    reviewReminderPlaySound: true,
};

let state: SrsState = {
    cards: [],
    lastScan: 0,
    reviewsByDay: {},
    settings: {...DEFAULT_SETTINGS},
    overrides: {},
    deletedIds: {},
    postponedDay: "",
    postponedIds: [],
};
let noteGraph: NoteGraphData = {
    paths: new Set(),
    outgoing: new Map(),
    incoming: new Map(),
    ranks: new Map(),
};
let lastSelectedNoteDeck = "";
let reminderTimer: number | null = null;
let startupReminderTimer: number | null = null;
let srsDialogOpen = false;

function cloneDay(day: DayStats): DayStats {
    return {again: day.again, hard: day.hard, good: day.good, easy: day.easy};
}

function cloneCard(card: SrsCard): SrsCard {
    return {...card};
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function startOfDayParts(): {h: number; m: number; s: number} {
    const raw = String(state.settings?.startOfDay || "00:00:00").trim();
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
    if (!m) return {h: 0, m: 0, s: 0};
    return {
        h: clamp(Math.floor(Number(m[1])), 0, 23),
        m: clamp(Math.floor(Number(m[2])), 0, 59),
        s: clamp(Math.floor(Number(m[3] || 0)), 0, 59),
    };
}

// 逻辑日边界：按 startOfDay 计算某时刻所属的“今天”起点（00:00:00 时等价本地午夜）
function logicalDayStart(ts: number): number {
    const {h, m, s} = startOfDayParts();
    const d = new Date(ts);
    const boundary = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, s, 0).getTime();
    return ts < boundary ? boundary - DAY_MS : boundary;
}

function nextLogicalDayStart(ts: number): number {
    const start = new Date(logicalDayStart(ts));
    const {h, m, s} = startOfDayParts();
    const next = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1, h, m, s, 0);
    return next.getTime();
}

function hashId(input: string): string {
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}


function normDay(ts: number): string {
    const d = new Date(logicalDayStart(ts));
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function emptyDay(): DayStats {
    return {again: 0, hard: 0, good: 0, easy: 0};
}

function parseList(raw: unknown): string[] {
    if (Array.isArray(raw)) return raw.map(x => String(x).trim()).filter(Boolean);
    if (typeof raw !== "string") return [];
    return raw.split(/[\n,，]+/).map(x => x.trim()).filter(Boolean);
}

function parseTagTokens(raw: unknown): string[] {
    const items = Array.isArray(raw) ? raw.map(x => String(x)) : typeof raw === "string" ? [raw] : [];
    return items.flatMap(s => s.split(/[\s,，]+/)).map(x => x.trim()).filter(Boolean);
}

function normalizeTags(raw: unknown): string[] {
    const list = parseTagTokens(raw).map(tag => tag.startsWith("#") ? tag : `#${tag}`);
    return Array.from(new Set(list));
}

function normalizeSettings(raw: any): SrsSettings {
    const s = raw && typeof raw === "object" ? raw : {};
    const bool = (key: keyof SrsSettings) => (typeof s[key] === "boolean" ? s[key] : DEFAULT_SETTINGS[key]) as boolean;
    const num = (key: keyof SrsSettings, min: number, max: number) => {
        const v = Number(s[key]);
        return Number.isFinite(v) ? clamp(v, min, max) : Number(DEFAULT_SETTINGS[key]);
    };
    const tags = (key: keyof SrsSettings, fallback: string[]) => {
        if (!Array.isArray(s[key])) return [...fallback];
        const list = normalizeTags(s[key]);
        return list.length ? list : [...fallback];
    };
    const list = (key: keyof SrsSettings) => Array.isArray(s[key]) ? parseList(s[key]) : parseList(s[key] ?? "");
    const listDefault = (key: keyof SrsSettings) => {
        if (s[key] === undefined || s[key] === null) return [...(DEFAULT_SETTINGS[key] as string[])];
        return list(key);
    };
    const order = ["due-first", "due-first-random", "new-first", "random"].includes(String(s.cardOrder)) ? String(s.cardOrder) as SrsCardOrder : DEFAULT_SETTINGS.cardOrder;
    const deckOrder: SrsDeckOrder = s.deckOrder === "random" ? "random" : "sequential";
    const sep = (key: keyof SrsSettings) => {
        const v = typeof s[key] === "string" ? s[key].trim() : "";
        return v || String(DEFAULT_SETTINGS[key]);
    };
    const label = (key: keyof SrsSettings) => {
        const v = typeof s[key] === "string" ? s[key].trim() : "";
        return v || String(DEFAULT_SETTINGS[key]);
    };
    const startOfDayRaw = typeof s.startOfDay === "string" ? s.startOfDay.trim() : "";
    const startOfDay = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.test(startOfDayRaw) ? startOfDayRaw : DEFAULT_SETTINGS.startOfDay;
    return {
        algorithm: s.algorithm === "fsrs" ? "fsrs" : "sm2",
        flashcardTags: tags("flashcardTags", DEFAULT_SETTINGS.flashcardTags),
        flashcardTagsToIgnore: normalizeTags(s.flashcardTagsToIgnore),
        convertFoldersToDecks: bool("convertFoldersToDecks"),
        burySiblingCards: bool("burySiblingCards"),
        cardOrder: order,
        deckOrder,
        showContext: bool("showContext"),
        showIntervalInButtons: bool("showIntervalInButtons"),
        convertHighlightsToClozes: bool("convertHighlightsToClozes"),
        convertBoldTextToClozes: bool("convertBoldTextToClozes"),
        convertCurlyBracketsToClozes: bool("convertCurlyBracketsToClozes"),
        convertClozePatternsToInputs: bool("convertClozePatternsToInputs"),
        clozePatterns: parseList(s.clozePatterns),
        singleLineSeparator: sep("singleLineSeparator"),
        singleLineReversedSeparator: sep("singleLineReversedSeparator"),
        multilineSeparator: sep("multilineSeparator"),
        multilineReversedSeparator: sep("multilineReversedSeparator"),
        multilineCardEndMarker: typeof s.multilineCardEndMarker === "string" ? s.multilineCardEndMarker.trim() : "",
        tagsToReview: tags("tagsToReview", DEFAULT_SETTINGS.tagsToReview),
        noteTagsToIgnore: normalizeTags(s.noteTagsToIgnore),
        noteFoldersToIgnore: listDefault("noteFoldersToIgnore"),
        openRandomNote: bool("openRandomNote"),
        autoNextNote: bool("autoNextNote"),
        maxNDaysNotesReviewQueue: Math.round(num("maxNDaysNotesReviewQueue", 1, 3650)),
        ignoreFolders: list("ignoreFolders"),
        baseEase: num("baseEase", 130, 370),
        lapsesIntervalChange: num("lapsesIntervalChange", 0.1, 1),
        easyBonus: num("easyBonus", 1, 3),
        loadBalance: bool("loadBalance"),
        maximumInterval: Math.round(num("maximumInterval", 1, 36525)),
        maxLinkFactor: num("maxLinkFactor", 0, 1),
        fsrsDesiredRetention: num("fsrsDesiredRetention", 0.7, 0.99),
        startOfDay,
        initiallyExpandAllSubdecksInTree: bool("initiallyExpandAllSubdecksInTree"),
        flashcardWidthPercentage: Math.round(num("flashcardWidthPercentage", 20, 100)),
        flashcardHeightPercentage: Math.round(num("flashcardHeightPercentage", 20, 100)),
        flashcardAgainText: label("flashcardAgainText"),
        flashcardHardText: label("flashcardHardText"),
        flashcardGoodText: label("flashcardGoodText"),
        flashcardEasyText: label("flashcardEasyText"),
        showDeleteButtonInCardView: bool("showDeleteButtonInCardView"),
        enableReviewReminders: bool("enableReviewReminders"),
        reviewReminderIntervalMinutes: Math.round(num("reviewReminderIntervalMinutes", 1, 1440)),
        reviewReminderCheckOnStartup: bool("reviewReminderCheckOnStartup"),
        reviewReminderMessage: typeof s.reviewReminderMessage === "string" ? s.reviewReminderMessage : "",
        reviewReminderAutoOpen: bool("reviewReminderAutoOpen"),
        reviewReminderShowNotice: bool("reviewReminderShowNotice"),
        reviewReminderPlaySound: bool("reviewReminderPlaySound"),
    };
}

export async function initSpacedRepetition(plugin: Plugin): Promise<void> {
    state = {
        cards: [],
        lastScan: 0,
        reviewsByDay: {},
        settings: {...DEFAULT_SETTINGS},
        overrides: {},
        deletedIds: {},
        postponedDay: "",
        postponedIds: [],
    };
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        if (raw) {
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed?.cards)) {
                state.cards = parsed.cards.filter((c: any) => c && typeof c.id === "string").map((c: any) => {
                    const direction: SrsDirection = c.direction === "reverse" ? "reverse" : c.direction === "note" ? "note" : "forward";
                    const rawEase = Number(c.ease) || (direction === "note" ? Number(DEFAULT_SETTINGS.baseEase) : 2.5);
                    // 旧笔记卡按 SM-2 倍数保存 ease，迁移为 OSR 百分比
                    const ease = direction === "note" && rawEase < 10 ? rawEase * 100 : rawEase;
                    return {
                        id: c.id,
                        path: String(c.path || ""),
                        question: String(c.question || ""),
                        answer: String(c.answer || ""),
                        due: Number(c.due) || Date.now(),
                        interval: Number(c.interval) || 0,
                        ease,
                        reps: Number(c.reps) || 0,
                        lapses: Number(c.lapses) || 0,
                        updatedAt: Number(c.updatedAt) || Date.now(),
                        deck: String(c.deck || DEFAULT_DECK),
                        context: String(c.context || ""),
                        direction,
                        state: Number.isFinite(Number(c.state)) ? Number(c.state) : undefined,
                        stability: Number.isFinite(Number(c.stability)) ? Number(c.stability) : undefined,
                        difficulty: Number.isFinite(Number(c.difficulty)) ? Number(c.difficulty) : undefined,
                        lastReview: Number(c.lastReview) || undefined,
                        scheduledDays: Number.isFinite(Number(c.scheduledDays)) ? Number(c.scheduledDays) : undefined,
                        elapsedDays: Number.isFinite(Number(c.elapsedDays)) ? Number(c.elapsedDays) : undefined,
                        learningSteps: Number.isFinite(Number(c.learningSteps)) ? Number(c.learningSteps) : undefined,
                        group: typeof c.group === "string" ? c.group : undefined,
                        cloze: c.cloze === true ? true : undefined,
                    } as SrsCard;
                });
            }
            state.lastScan = Number(parsed?.lastScan) || 0;
            if (parsed?.reviewsByDay && typeof parsed.reviewsByDay === "object") {
                for (const [day, rawStats] of Object.entries(parsed.reviewsByDay as Record<string, any>)) {
                    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !rawStats) continue;
                    state.reviewsByDay[day] = {
                        again: Number(rawStats.again) || 0,
                        hard: Number(rawStats.hard) || 0,
                        good: Number(rawStats.good) || 0,
                        easy: Number(rawStats.easy) || 0,
                    };
                }
            }
            if (parsed?.overrides && typeof parsed.overrides === "object") {
                for (const [id, rawOverride] of Object.entries(parsed.overrides as Record<string, any>)) {
                    if (!rawOverride || typeof rawOverride !== "object") continue;
                    state.overrides[id] = {
                        question: String(rawOverride.question || ""),
                        answer: String(rawOverride.answer || ""),
                        deck: String(rawOverride.deck || ""),
                        context: String(rawOverride.context || ""),
                    };
                }
            }
            if (parsed?.deletedIds && typeof parsed.deletedIds === "object") {
                for (const [id, rawHash] of Object.entries(parsed.deletedIds as Record<string, any>)) {
                    if (typeof rawHash === "string") state.deletedIds[id] = rawHash;
                }
            }
            state.postponedDay = typeof parsed?.postponedDay === "string" ? parsed.postponedDay : "";
            if (Array.isArray(parsed?.postponedIds)) {
                state.postponedIds = parsed.postponedIds.map((x: any) => String(x)).filter(Boolean);
            }
            state.settings = normalizeSettings(parsed?.settings);
        }
    } catch (e) {
        console.warn("[syfe-srs] 读取复习数据失败:", e);
        state = {
            cards: [],
            lastScan: 0,
            reviewsByDay: {},
            settings: {...DEFAULT_SETTINGS},
            overrides: {},
            deletedIds: {},
            postponedDay: "",
            postponedIds: [],
        };
    }
    ensurePostponedFresh();
    scheduleReviewReminders(plugin);
}

async function saveState(plugin: Plugin): Promise<void> {
    await plugin.saveData(STORAGE_KEY, JSON.stringify(state));
}

function cardContentHash(card: {question: string; answer: string}): string {
    return hashId(`${card.question}\n${card.answer}`);
}

function makeCard(
    path: string,
    question: string,
    answer: string,
    opts: {deck?: string; context?: string; direction?: SrsDirection; idPrefix?: string; group?: string; stableKey?: string; cloze?: boolean} = {},
): SrsCard {
    const q = question.trim();
    const a = answer.trim();
    const direction = opts.direction || "forward";
    const idKey = opts.stableKey || `${opts.idPrefix ? opts.idPrefix + "\n" : ""}${path}\n${q}\n${direction}`;
    return {
        id: hashId(idKey),
        path,
        question: q,
        answer: a,
        due: Date.now(),
        interval: 0,
        ease: direction === "note" ? Number(DEFAULT_SETTINGS.baseEase) : 2.5,
        reps: 0,
        lapses: 0,
        updatedAt: Date.now(),
        deck: String(opts.deck || DEFAULT_DECK).trim() || DEFAULT_DECK,
        context: String(opts.context || "").trim(),
        direction,
        group: opts.group || `${path}|${q}`,
        cloze: opts.cloze === true ? true : undefined,
    };
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeTagRegex(tags: string[]): RegExp {
    const alts = tags.map(t => escapeRegExp(t.replace(/^#/, ""))).filter(Boolean).sort((a, b) => b.length - a.length);
    if (!alts.length) return /$^/;
    return new RegExp(`#(?:${alts.join("|")})(?![\\w-])(?:\\/[^\\s#.,;:!?，。；：！？()（）[\\]【】]+)?`, "i");
}

function globToRegExp(pattern: string): RegExp {
    const pat = pattern.replace(/\\/g, "/").replace(/^\.?\//, "");
    let out = "";
    for (let i = 0; i < pat.length; i++) {
        const ch = pat[i];
        if (ch === "*") {
            if (pat[i + 1] === "*") {
                out += ".*";
                i++;
            } else {
                out += "[^/]*";
            }
        } else if (ch === "?") {
            out += "[^/]";
        } else {
            out += escapeRegExp(ch);
        }
    }
    return new RegExp(out, "i");
}

function shouldIgnorePath(path: string, patterns: string[]): boolean {
    if (!patterns.length) return false;
    const p = path.replace(/\\/g, "/").replace(/^\/+/, "");
    for (const raw of patterns) {
        const pat = raw.trim().replace(/\\/g, "/").replace(/^\.?\//, "");
        if (!pat) continue;
        if (pat.endsWith("/")) {
            const dir = pat.replace(/\/+$/, "");
            if (p === dir || p.startsWith(`${dir}/`) || p.includes(`/${dir}/`)) return true;
            continue;
        }
        if (pat.includes("*") || pat.includes("?")) {
            const re = globToRegExp(pat);
            if (re.test(p) || new RegExp(`(^|/)${re.source}($|/)`, "i").test(p)) return true;
        } else if (p === pat || p.startsWith(`${pat}/`) || p.includes(`/${pat}/`) || p.endsWith(`/${pat}`)) {
            return true;
        }
    }
    return false;
}

const DEFAULT_CLOZE_PATTERNS: {source: string; prefix: string; suffix: string; sep: string}[] = [
    {source: "==(?:(c?\\d+)?;;)?([^=\\n]+?)(?:;;([^=\\n]+))?==", prefix: "==", suffix: "==", sep: ";;"},
    {source: "\\*\\*(?:(c?\\d+)?;;)?([^*\\n]+?)(?:;;([^*\\n]+))?\\*\\*", prefix: "**", suffix: "**", sep: ";;"},
    {source: "\\{\\{(?:(c?\\d+)?::)?([^{}\\n]+?)(?:::([^{}\\n]+))?\\}\\}", prefix: "{{", suffix: "}}", sep: "::"},
];

function customClozePattern(pattern: string): {source: string; prefix: string; suffix: string; sep: string} | null {
    const m = /^(.*?)\[([^\]]*?)(;;|::)\](?:answer)?\[(;;|::)hint\](.*)$/.exec(pattern.trim());
    if (!m) return null;
    const prefix = m[1];
    const sep = m[3];
    const suffix = m[5];
    if (!prefix || !suffix) return null;
    const sepEsc = escapeRegExp(sep);
    return {
        source: `${escapeRegExp(prefix)}(?:(c?\\d+)?${sepEsc})?(.+?)(?:${sepEsc}(.*?))?${escapeRegExp(suffix)}`,
        prefix,
        suffix,
        sep,
    };
}

function buildClozePatterns(settings: SrsSettings): RegExp[] {
    const specs: {source: string; key: string}[] = [];
    const push = (source: string, key: string) => {
        if (!specs.some(x => x.key === key)) specs.push({source, key});
    };
    if (settings.convertHighlightsToClozes) push(DEFAULT_CLOZE_PATTERNS[0].source, "highlight");
    if (settings.convertBoldTextToClozes) push(DEFAULT_CLOZE_PATTERNS[1].source, "bold");
    if (settings.convertCurlyBracketsToClozes) push(DEFAULT_CLOZE_PATTERNS[2].source, "curly");
    for (const raw of settings.clozePatterns) {
        const parsed = customClozePattern(raw);
        if (!parsed) continue;
        push(parsed.source, `custom:${parsed.source}`);
    }
    return specs.map(spec => new RegExp(spec.source, "g"));
}

function makeParseContext(settings: SrsSettings): ParseContext {
    const flashIgnore = settings.flashcardTagsToIgnore.length ? makeTagRegex(settings.flashcardTagsToIgnore) : null;
    const noteIgnore = settings.noteTagsToIgnore.length ? makeTagRegex(settings.noteTagsToIgnore) : null;
    return {
        settings,
        flashRe: makeTagRegex(settings.flashcardTags),
        flashIgnoreRe: flashIgnore,
        noteRe: makeTagRegex(settings.tagsToReview),
        noteIgnoreRe: noteIgnore,
        clozePatterns: buildClozePatterns(settings),
    };
}

function parseFrontmatter(content: string): {body: string; bodyStartLine: number; fmDeck: string; reviewFlag: boolean} {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
    if (!m) return {body: content, bodyStartLine: 0, fmDeck: "", reviewFlag: false};
    const fm = m[1];
    const bodyStartLine = m[0].split(/\r?\n/).length - (m[0].endsWith("\n") ? 1 : 0);
    const deckMatch = /^\s*(?:deck|cards-deck|牌组)\s*:\s*(.+?)\s*$/im.exec(fm);
    const reviewMatch = /^\s*(?:review|note-review)\s*:\s*(true|yes|1)\s*$/im.exec(fm);
    return {
        body: content.slice(m[0].length),
        bodyStartLine,
        fmDeck: deckMatch ? deckMatch[1].replace(/^["']|["']$/g, "").trim() : "",
        reviewFlag: !!reviewMatch,
    };
}

function stripCardTag(line: string, re: RegExp): {text: string; tag: string} {
    const m = re.exec(line);
    if (!m) return {text: line.trim(), tag: ""};
    const tag = (m[0] || "").toLowerCase();
    const text = (line.slice(0, m.index) + line.slice(m.index + m[0].length)).trim();
    return {text, tag};
}

function deckFromTag(tag: string, fmDeck: string): string {
    const raw = String(tag || "").replace(/^#/, "").trim();
    if (!raw) return fmDeck || DEFAULT_DECK;
    if (raw.includes("/")) return raw.replace(/\/+$/, "");
    return fmDeck || raw || DEFAULT_DECK;
}

function folderDeck(path: string, settings: SrsSettings): string {
    if (!settings.convertFoldersToDecks) return "";
    const parts = path.replace(/\\/g, "/").replace(/^\/+/, "").split("/").filter(Boolean);
    if (parts.length) parts.pop();
    if (parts[0] === "data") parts.shift();
    const dir = parts.join("/");
    return dir || "";
}

function renderClozeText(text: string, matches: ClozeMatch[], hide: Set<ClozeMatch>): string {
    let out = "";
    let pos = 0;
    for (const m of matches) {
        out += text.slice(pos, m.start);
        out += hide.has(m) ? `[${m.hint || "..."}]` : m.answer;
        pos = m.end;
    }
    out += text.slice(pos);
    return out;
}

function renderClozeQuestionHtml(question: string, asInput: boolean): string {
    if (!asInput) return esc(question).replace(/\n/g, "<br>");
    let out = "";
    let pos = 0;
    let idx = 0;
    const re = /\[([^\]\n]*)\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(question))) {
        out += esc(question.slice(pos, m.index)).replace(/\n/g, "<br>");
        const hint = m[1];
        out += `<input class="b3-text-field syfe-srs__clozeinput" type="text" size="8" data-srs-cloze="${idx++}" aria-label="填写挖空答案" autocomplete="off">`;
        if (hint && hint !== "...") out += `<span class="syfe-srs__clozehint">[${esc(hint)}]</span>`;
        pos = m.index + m[0].length;
    }
    out += esc(question.slice(pos)).replace(/\n/g, "<br>");
    return out;
}

function expandClozes(text: string, ctx: ParseContext): {question: string; answer: string}[] {
    const matches: ClozeMatch[] = [];
    for (const re of ctx.clozePatterns) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
            if (!m[0]) {
                re.lastIndex++;
                continue;
            }
            const number = String(m[1] || "").replace(/^c/i, "");
            const answer = String(m[2] || "").trim();
            const hint = String(m[3] || "").trim();
            const start = m.index;
            const end = m.index + m[0].length;
            if (!answer) continue;
            if (matches.some(x => start < x.end && end > x.start)) continue;
            matches.push({start, end, number, answer, hint});
        }
    }
    if (!matches.length) return [];
    matches.sort((a, b) => a.start - b.start);
    const groups = new Map<string, ClozeMatch[]>();
    matches.forEach((m, idx) => {
        const key = m.number || `unique:${idx}`;
        const list = groups.get(key) || [];
        list.push(m);
        groups.set(key, list);
    });
    const answerText = renderClozeText(text, matches, new Set());
    const out: {question: string; answer: string}[] = [];
    const seen = new Set<string>();
    for (const group of groups.values()) {
        const question = renderClozeText(text, matches, new Set(group));
        const key = `${question}\n${answerText}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({question, answer: answerText});
    }
    return out;
}

function hasCloze(text: string, ctx: ParseContext): boolean {
    for (const re of ctx.clozePatterns) {
        re.lastIndex = 0;
        if (re.test(text)) return true;
    }
    return false;
}

function splitInline(text: string, separator: string): [string, string] | null {
    if (!separator) return null;
    const idx = text.indexOf(separator);
    if (idx <= 0) return null;
    const q = text.slice(0, idx).trim();
    const a = text.slice(idx + separator.length).trim();
    if (!q || !a) return null;
    return [q, a];
}

function parseCards(content: string, path: string, ctx: ParseContext): SrsCard[] {
    const {body, fmDeck} = parseFrontmatter(content);
    const lines = body.split(/\r?\n/);
    const cards: SrsCard[] = [];
    const seen = new Set<string>();
    const settings = ctx.settings;
    const folder = folderDeck(path, settings);
    let heading = "";
    let inFence = false;
    const add = (
        q: string,
        a: string,
        deck: string,
        context: string,
        direction: SrsDirection = "forward",
        idPrefix = "",
        group = "",
        cloze = false,
    ) => {
        if (!q.trim() || !a.trim()) return;
        const card = makeCard(path, q, a, {deck, context, direction, idPrefix, group, cloze});
        if (seen.has(card.id)) return;
        seen.add(card.id);
        cards.push(card);
    };
    const addBidirectional = (q: string, a: string, deck: string, context: string, group: string) => {
        add(q, a, deck, context, "forward", "", group);
        add(a, q, deck, context, "reverse", "rev", group);
    };
    const addCloze = (text: string, deck: string, context: string, group: string) => {
        for (const item of expandClozes(text, ctx)) {
            add(item.question, item.answer, deck, context, "forward", "cloze", group, true);
        }
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*(```|~~~)/.test(line)) {
            inFence = !inFence;
            continue;
        }
        if (inFence) continue;
        const headingMatch = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
        if (headingMatch) heading = headingMatch[2].trim();
        if (ctx.flashIgnoreRe && ctx.flashIgnoreRe.test(line)) continue;
        if (!ctx.flashRe.test(line)) continue;
        const stripped = stripCardTag(line, ctx.flashRe);
        const tagless = stripped.text.replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/, "").trim();
        const tag = stripped.tag;
        const deck = folder || deckFromTag(tag, fmDeck);
        const group = `${path}|line:${i}`;
        // 0) cloze：行内含配置的挖空标记
        if (hasCloze(tagless, ctx)) {
            if (expandClozes(tagless, ctx).length) {
                addCloze(tagless, deck, heading, group);
                continue;
            }
        }
        // 1) 单行：问题:::答案（双向，先匹配更长分隔符） / 问题::答案
        const reversedSep = settings.singleLineReversedSeparator;
        const basicSep = settings.singleLineSeparator;
        if (reversedSep && reversedSep !== basicSep) {
            const biInline = splitInline(tagless, reversedSep);
            if (biInline) {
                addBidirectional(biInline[0], biInline[1], deck, heading, group);
                continue;
            }
        }
        if (basicSep) {
            const inline = splitInline(tagless, basicSep);
            if (inline) {
                add(inline[0], inline[1], deck, heading, "forward", "", group);
                continue;
            }
        }
        // 2) 多行块：从 #flashcard 行到空行 / 结束标记 / 下一个 #flashcard；问答用配置分隔符（兼容 ? / ?? / --- / :: / :::）
        const block: string[] = [];
        const endMarker = settings.multilineCardEndMarker.trim();
        if (tagless) block.push(tagless);
        let j = i + 1;
        let endMarkerAt = -1;
        while (j < lines.length && lines[j].trim() && !ctx.flashRe.test(lines[j])) {
            if (endMarker && lines[j].trim() === endMarker) {
                endMarkerAt = j;
                break;
            }
            block.push(lines[j]);
            j++;
        }
        i = endMarkerAt >= 0 ? endMarkerAt : j - 1;
        if (block.length < 2) continue;
        const multiBasic = settings.multilineSeparator;
        const multiReversed = settings.multilineReversedSeparator;
        const markerSet = new Set<string>([multiBasic, multiReversed, "?", "??", "---", "::", ":::"].filter(Boolean));
        let split = block.findIndex(l => markerSet.has(l.trim()));
        if (split < 0) split = 1;
        const marker = block[split] ? block[split].trim() : "";
        const q = block.slice(0, split).join("\n");
        const a = block.slice(split + 1).join("\n");
        if (marker === multiReversed || marker === "??" || marker === ":::") addBidirectional(q, a, deck, heading, group);
        else add(q, a, deck, heading, "forward", "", group);
    }
    return cards;
}

function parseNoteReviewCards(content: string, path: string, ctx: ParseContext): SrsCard[] {
    const {body, fmDeck, reviewFlag} = parseFrontmatter(content);
    if (ctx.noteIgnoreRe && ctx.noteIgnoreRe.test(body)) return [];
    const tagMatcher = new RegExp(ctx.noteRe.source, "gi");
    const matchedTags = Array.from(new Set((body.match(tagMatcher) || []).map(t => t.toLowerCase())));
    const hasReviewTag = matchedTags.length > 0;
    if (!reviewFlag && !hasReviewTag) return [];
    const titleMatch = /^\s{0,3}#\s+(.+?)\s*#*\s*$/m.exec(body);
    const fileName = path.split("/").pop() || path;
    const title = (titleMatch ? titleMatch[1] : fileName.replace(/\.md$/i, "")).trim();
    const plain = body
        .replace(/^---[\s\S]*?---\s*/m, "")
        .replace(/^\s{0,3}#{1,6}\s+/gm, "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/!?\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, "$1")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[*_`>#]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    const answer = plain.slice(0, 600) || "（空笔记）";
    const decks = hasReviewTag
        ? matchedTags.map(tag => tag.replace(/^#/, "").replace(/\/+$/, "")).filter(Boolean)
        : [fmDeck || "review"];
    const uniqueDecks = Array.from(new Set(decks.length ? decks : ["review"]));
    return uniqueDecks.map(deck => makeCard(path, title, answer, {
        deck,
        context: `#${deck}`,
        direction: "note",
        idPrefix: "note",
        group: `${path}|note`,
        stableKey: `note\n${path}\n${deck}`,
    }));
}

function extractLinkTargets(content: string): string[] {
    const clean = content.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ").replace(/`[^`\n]*`/g, " ");
    const targets: string[] = [];
    const wikiRe = /!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]+)?\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = wikiRe.exec(clean))) {
        const raw = String(m[1] || "").trim();
        if (raw) targets.push(raw);
    }
    const mdRe = /!?\[[^\]\n]*\]\(\s*(?:<([^()<>\n]*)>|([^()<>\n\s]+))(?:\s+"[^"]*")?\s*\)/g;
    while ((m = mdRe.exec(clean))) {
        const raw = String(m[1] || m[2] || "").trim();
        if (!raw || /^(https?:|mailto:|data:|javascript:)/i.test(raw)) continue;
        const noHash = raw.split("#")[0];
        if (!noHash || !/\.md$/i.test(noHash)) continue;
        targets.push(noHash);
    }
    return targets;
}

function normalizePosixPath(input: string): string {
    const out: string[] = [];
    for (const part of input.replace(/\\/g, "/").split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") out.pop();
        else out.push(part);
    }
    return out.join("/");
}

function buildNoteGraph(linkTargets: Map<string, string[]>, paths: string[]): NoteGraphData {
    const pathSet = new Set(paths);
    const basename = new Map<string, string[]>();
    for (const p of paths) {
        const key = (p.split("/").pop() || p).replace(/\.md$/i, "").toLowerCase();
        const list = basename.get(key) || [];
        list.push(p);
        basename.set(key, list);
    }
    const outgoing = new Map<string, Map<string, number>>();
    const incoming = new Map<string, Map<string, number>>();
    for (const p of paths) {
        outgoing.set(p, new Map());
        incoming.set(p, new Map());
    }
    const resolveTarget = (fromPath: string, rawTarget: string): string | null => {
        let target = rawTarget.trim().split("#")[0].trim();
        if (!target) return null;
        try {
            target = decodeURIComponent(target);
        } catch { /* ignore */ }
        target = target.replace(/\\/g, "/").replace(/^\.?\//, "");
        if (!/\.md$/i.test(target)) target += ".md";
        if (pathSet.has(target)) return target;
        if (target.includes("/")) {
            const dir = fromPath.split("/").slice(0, -1).join("/");
            const relative = normalizePosixPath(`${dir}/${target}`);
            if (pathSet.has(relative)) return relative;
            const suffix = "/" + normalizePosixPath(target);
            const suffixHit = paths.find(p => p.endsWith(suffix));
            if (suffixHit) return suffixHit;
        }
        const key = (target.split("/").pop() || target).replace(/\.md$/i, "").toLowerCase();
        const candidates = basename.get(key) || [];
        if (!candidates.length) return null;
        const fromDir = fromPath.split("/").slice(0, -1).join("/");
        return candidates.find(p => p.startsWith(`${fromDir}/`)) || candidates[0];
    };
    for (const [fromPath, targets] of linkTargets) {
        if (!pathSet.has(fromPath)) continue;
        for (const raw of targets) {
            const toPath = resolveTarget(fromPath, raw);
            if (!toPath || toPath === fromPath) continue;
            const out = outgoing.get(fromPath)!;
            out.set(toPath, (out.get(toPath) || 0) + 1);
            const inc = incoming.get(toPath)!;
            inc.set(fromPath, (inc.get(fromPath) || 0) + 1);
        }
    }
    const N = Math.max(1, paths.length);
    const ranks = new Map<string, number>();
    for (const p of paths) ranks.set(p, 1 / N);
    const damping = 0.85;
    for (let iter = 0; iter < 24; iter++) {
        const next = new Map<string, number>();
        for (const p of paths) next.set(p, (1 - damping) / N);
        for (const p of paths) {
            const out = outgoing.get(p);
            if (!out || !out.size) continue;
            let totalWeight = 0;
            for (const count of out.values()) totalWeight += count;
            if (!totalWeight) continue;
            const share = damping * (ranks.get(p) || 0);
            for (const [toPath, count] of out) {
                next.set(toPath, (next.get(toPath) || 0) + share * (count / totalWeight));
            }
        }
        for (const p of paths) ranks.set(p, next.get(p) || 0);
    }
    for (const p of paths) ranks.set(p, (ranks.get(p) || 0) * 10000);
    return {paths: pathSet, outgoing, incoming, ranks};
}

function avgFlashcardEasePercent(path: string): number | null {
    const list = state.cards.filter(c => c.path === path && c.direction !== "note" && ((c.reps || 0) > 0 || (c.interval || 0) > 0));
    if (!list.length) return null;
    const values = list.map(c => (c.ease || 2.5) <= 10 ? (c.ease || 2.5) * 100 : (c.ease || 2.5));
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function computeNoteInitialEase(path: string, settings: SrsSettings, graph: NoteGraphData = noteGraph): number {
    const baseEase = clamp(settings.baseEase, 130, 370);
    const outMap = graph.outgoing.get(path);
    const inMap = graph.incoming.get(path);
    let totalLinkCount = 0;
    let weightSum = 0;
    let weightedEaseSum = 0;
    const accumulate = (node: string, count: number) => {
        totalLinkCount += count;
        const rank = graph.ranks.get(node) ?? 1;
        const weight = count * Math.max(rank, 0.0001);
        const ease = avgFlashcardEasePercent(node) ?? baseEase;
        weightedEaseSum += weight * ease;
        weightSum += weight;
    };
    if (inMap) for (const [src, count] of inMap) accumulate(src, count);
    if (outMap) for (const [dst, count] of outMap) accumulate(dst, count);
    const linkContribution = totalLinkCount > 0
        ? clamp(settings.maxLinkFactor, 0, 1) * Math.min(1, Math.log(totalLinkCount + 0.5) / Math.log(64))
        : 0;
    const linkEase = weightSum > 0 ? weightedEaseSum / weightSum : baseEase;
    let ease = (1 - linkContribution) * baseEase + linkContribution * linkEase;
    const flashAvg = avgFlashcardEasePercent(path);
    if (flashAvg !== null) ease = (ease + flashAvg) / 2;
    return Math.round(clamp(ease, 130, 370));
}

function ensurePostponedFresh(): void {
    const today = normDay(Date.now());
    if (state.postponedDay !== today) {
        state.postponedDay = today;
        state.postponedIds = [];
    }
}

function isPostponed(card: SrsCard): boolean {
    ensurePostponedFresh();
    return state.postponedIds.includes(card.id);
}

async function scanCards(settings: SrsSettings): Promise<{cards: SrsCard[]; scannedPaths: Set<string>; graph: NoteGraphData}> {
    const ctx = makeParseContext(settings);
    const roots = collectScanRoots();
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    for (const root of roots) {
        await walkFiles(root, files, {exts: new Set([".md"]), maxBytes: 2 * 1024 * 1024, maxFiles: 5000, maxDirs: 8000});
    }
    const scannedPaths = new Set<string>();
    const cards: SrsCard[] = [];
    const linkTargets = new Map<string, string[]>();
    const BATCH = 16;
    for (let i = 0; i < files.length; i += BATCH) {
        const batch = files.slice(i, i + BATCH);
        const results = await Promise.all(batch.map(async f => {
            if (shouldIgnorePath(f.path, settings.ignoreFolders)) return {path: f.path, ok: true, cards: [] as SrsCard[], targets: [] as string[]};
            const noteIgnored = shouldIgnorePath(f.path, settings.noteFoldersToIgnore);
            try {
                const content = await readTextFile(f.path);
                const flash = parseCards(content, f.path, ctx);
                const noteCards = noteIgnored ? [] : parseNoteReviewCards(content, f.path, ctx);
                return {
                    path: f.path,
                    ok: true,
                    cards: noteCards.length ? [...flash, ...noteCards] : flash,
                    targets: extractLinkTargets(content),
                };
            } catch {
                return {path: f.path, ok: false, cards: [] as SrsCard[], targets: [] as string[]};
            }
        }));
        for (const result of results) {
            if (result.ok) {
                scannedPaths.add(result.path);
                linkTargets.set(result.path, result.targets);
            }
            cards.push(...result.cards);
        }
    }
    const graph = buildNoteGraph(linkTargets, Array.from(scannedPaths));
    for (const card of cards) {
        if (card.direction === "note") {
            card.ease = computeNoteInitialEase(card.path, settings, graph);
            card.interval = 0;
        }
    }
    return {cards, scannedPaths, graph};
}

export async function refreshSpacedRepetition(plugin: Plugin): Promise<{total: number; due: number; newCount: number; noteDue: number}> {
    const {cards, scannedPaths, graph} = await scanCards(state.settings);
    noteGraph = graph;
    ensurePostponedFresh();
    const existing = new Map(state.cards.map(c => [c.id, c]));
    const oldByLegacy = new Map<string, SrsCard>();
    const oldNoteByPath = new Map<string, SrsCard>();
    const legacyIdsFor = (path: string, question: string, answer: string) => [
        hashId(`${path}\n${question}\n${answer}`),
        hashId(`cloze\n${path}\n${question}\n${answer}`),
        hashId(`note\n${path}\n${question}\n${answer}`),
        hashId(`rev\n${path}\n${question}\n${answer}`),
    ];
    for (const old of state.cards) {
        for (const legacyId of legacyIdsFor(old.path, old.question, old.answer)) {
            oldByLegacy.set(legacyId, old);
        }
        if (old.direction === "note" && !oldNoteByPath.has(old.path)) {
            oldNoteByPath.set(old.path, old);
        }
    }
    const scanned = new Set(scannedPaths);
    const next = new Map<string, SrsCard>();
    // 扫描到的文件里已经删掉的卡片丢弃；没扫描到的文件保留原卡片（可能是配额/临时读取失败）
    for (const old of state.cards) {
        if (scanned.has(old.path)) continue;
        next.set(old.id, old);
    }
    for (const card of cards) {
        const deletedHash = state.deletedIds[card.id];
        if (deletedHash && deletedHash === cardContentHash(card)) continue;
        let old = existing.get(card.id) || next.get(card.id);
        if (!old) {
            for (const legacyId of legacyIdsFor(card.path, card.question, card.answer)) {
                old = oldByLegacy.get(legacyId);
                if (old) break;
            }
        }
        if (!old && card.direction === "note") old = oldNoteByPath.get(card.path);
        let merged: SrsCard = old ? {
            ...old,
            id: card.id,
            path: card.path,
            question: card.question,
            answer: card.answer,
            deck: card.deck || old.deck || DEFAULT_DECK,
            context: card.context || old.context || "",
            direction: card.direction || old.direction || "forward",
            group: card.group || old.group || `${card.path}|${card.question}`,
            cloze: card.cloze === true || old.cloze === true ? true : undefined,
            ease: card.direction === "note" ? ((old.ease || 0) < 10 ? (old.ease || 2.5) * 100 : old.ease) : old.ease,
        } : card;
        const override = state.overrides[card.id];
        if (override) {
            merged = {
                ...merged,
                question: override.question || merged.question,
                answer: override.answer || merged.answer,
                deck: override.deck || merged.deck,
                context: override.context !== undefined ? override.context : merged.context,
            };
        }
        next.set(card.id, merged);
    }
    // 扫描根可能重叠(如父目录与子目录同时挂载)，按 id 去重后写回
    state.cards = Array.from(next.values());
    state.lastScan = Date.now();
    await saveState(plugin);
    const now = Date.now();
    return {
        total: state.cards.length,
        due: state.cards.filter(c => c.due <= now).length,
        newCount: state.cards.filter(c => cardState(c) === 0).length,
        noteDue: state.cards.filter(c => c.direction === "note" && c.due <= now).length,
    };
}

function toFsrsRating(grade: SrsGrade): FsrsGrade {
    if (grade === "again") return Rating.Again as FsrsGrade;
    if (grade === "hard") return Rating.Hard as FsrsGrade;
    if (grade === "good") return Rating.Good as FsrsGrade;
    return Rating.Easy as FsrsGrade;
}

function makeFsrsScheduler(settings: SrsSettings): FSRS {
    return fsrs({
        request_retention: clamp(settings.fsrsDesiredRetention, 0.7, 0.99),
        maximum_interval: Math.max(1, Math.round(settings.maximumInterval)),
        enable_short_term: true,
    });
}

function easeToDifficulty(ease: number): number {
    const clamped = clamp(ease || 2.5, 1.3, 3.7);
    const normalized = (clamped - 1.3) / (3.7 - 1.3);
    return clamp(10 - normalized * 9, 1, 10);
}

function difficultyToEase(difficulty: number): number {
    const clamped = clamp(difficulty || 5.5, 1, 10);
    return 1.3 + ((10 - clamped) / 9) * 2.4;
}

function cardState(card: SrsCard): number {
    if (Number.isFinite(card.state) && card.state !== undefined) return card.state;
    if (card.reps <= 0) return card.lapses > 0 ? 3 : 0;
    if ((card.interval || 0) < 1) return 1;
    return 2;
}

function srsCardToFsrsInput(card: SrsCard, now: Date): CardInput {
    const nowMs = now.getTime();
    const stateVal = cardState(card);
    if (card.stability && card.stability > 0 && card.lastReview && card.lastReview > 0) {
        const due = new Date(card.due || nowMs);
        const last = new Date(Math.min(card.lastReview, nowMs));
        return {
            due,
            stability: card.stability,
            difficulty: card.difficulty ?? easeToDifficulty(card.ease),
            elapsed_days: Math.max(0, Math.floor((nowMs - last.getTime()) / DAY_MS)),
            scheduled_days: Math.max(0, Math.round(card.scheduledDays ?? card.interval ?? 0)),
            learning_steps: Math.max(0, Math.round(card.learningSteps ?? 0)),
            reps: Math.max(0, Math.round(card.reps || 0)),
            lapses: Math.max(0, Math.round(card.lapses || 0)),
            state: stateVal as State,
            last_review: last,
        };
    }
    if (card.reps > 0 || card.lapses > 0 || (card.interval || 0) > 0) {
        const interval = Math.max(1, Math.round(card.interval || 1));
        const due = new Date(card.due || nowMs);
        const last = new Date(Math.max(0, Math.min(nowMs, (card.updatedAt || nowMs) - interval * DAY_MS)));
        return {
            due,
            stability: Math.max(0.1, interval),
            difficulty: easeToDifficulty(card.ease),
            elapsed_days: Math.max(0, Math.floor((nowMs - last.getTime()) / DAY_MS)),
            scheduled_days: interval,
            learning_steps: 0,
            reps: Math.max(1, Math.round(card.reps || 1)),
            lapses: Math.max(0, Math.round(card.lapses || 0)),
            state: State.Review,
            last_review: last,
        };
    }
    const empty = createEmptyCard(now);
    return {...empty, due: new Date(card.due || nowMs)};
}

function fsrsCardToFields(card: SrsCard, fc: FsrsCard, nowMs: number): void {
    card.due = fc.due.getTime();
    card.stability = fc.stability;
    card.difficulty = fc.difficulty;
    card.elapsedDays = fc.elapsed_days;
    card.scheduledDays = fc.scheduled_days;
    card.learningSteps = fc.learning_steps;
    card.reps = fc.reps;
    card.lapses = fc.lapses;
    card.state = fc.state;
    card.lastReview = fc.last_review ? fc.last_review.getTime() : nowMs;
    card.interval = Math.max(0, Math.round((fc.scheduled_days || 0) * 10) / 10);
    card.ease = difficultyToEase(fc.difficulty);
    card.updatedAt = nowMs;
}

function dueDayHistogram(excludeId?: string): Map<string, number> {
    const counts = new Map<string, number>();
    for (const c of state.cards) {
        if (excludeId && c.id === excludeId) continue;
        const key = normDay(c.due);
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
}

function balancedInterval(baseInterval: number, now: number, excludeId: string): number {
    const rounded = Math.round(baseInterval);
    if (rounded <= 7) return baseInterval;
    let fuzz: number;
    if (rounded <= 21) fuzz = 1;
    else if (rounded <= 180) fuzz = Math.min(3, Math.floor(rounded * 0.05));
    else fuzz = Math.min(7, Math.floor(rounded * 0.025));
    if (fuzz <= 0) return baseInterval;
    const counts = dueDayHistogram(excludeId);
    let best = rounded;
    let bestCount = Number.MAX_SAFE_INTEGER;
    for (let delta = -fuzz; delta <= fuzz; delta++) {
        const candidate = Math.max(1, rounded + delta);
        const count = counts.get(normDay(now + candidate * DAY_MS)) || 0;
        if (count < bestCount || (count === bestCount && Math.abs(delta) < Math.abs(best - rounded))) {
            best = candidate;
            bestCount = count;
        }
    }
    return best;
}

function nextDayStart(nowMs: number): number {
    return nextLogicalDayStart(nowMs);
}

function noteDueHistogram(excludePath: string, now: number): Map<number, number> {
    const counts = new Map<number, number>();
    const base = logicalDayStart(now);
    for (const c of state.cards) {
        if (c.direction !== "note" || c.path === excludePath) continue;
        if ((c.reps || 0) <= 0 && (c.interval || 0) <= 0) continue;
        const days = Math.max(0, Math.ceil((c.due - base) / DAY_MS));
        counts.set(days, (counts.get(days) || 0) + 1);
    }
    return counts;
}

function leastUsedNoteInterval(interval: number, fuzz: number, counts: Map<number, number>): number {
    if (!counts.has(interval)) return interval;
    let best = interval;
    let bestCount = counts.get(interval) || 0;
    outer: for (let i = 1; i <= fuzz; i++) {
        for (const candidate of [interval - i, interval + i]) {
            if (candidate < 1) continue;
            if (!counts.has(candidate)) {
                best = candidate;
                break outer;
            }
            const count = counts.get(candidate) || 0;
            if (count < bestCount) {
                best = candidate;
                bestCount = count;
            }
        }
    }
    return best;
}

// 笔记复习 OSR：按链接图谱/闪卡平均掌握度计算初始 ease，之后按区间/难度/延迟更新
function noteOsrNext(card: SrsCard, grade: SrsGrade, settings: SrsSettings, now: number, initial: boolean): {
    interval: number; ease: number; due: number; reps: number; lapses: number; state: number;
    lastReview: number; updatedAt: number; scheduledDays: number; elapsedDays: number;
} {
    const originalInterval = initial ? 1 : Math.max(1, card.interval || 1);
    let ease = initial
        ? computeNoteInitialEase(card.path, settings)
        : clamp((card.ease || settings.baseEase) > 10 ? card.ease : (card.ease || 2.5) * 100, 130, 370);
    const delayedDays = initial ? 0 : Math.max(0, Math.floor((now - (card.due || now)) / DAY_MS));
    let interval = originalInterval;
    let lapses = card.lapses || 0;
    if (grade === "easy") {
        ease += 20;
        interval = ((interval + delayedDays) * ease) / 100 * settings.easyBonus;
    } else if (grade === "good") {
        interval = ((interval + delayedDays / 2) * ease) / 100;
    } else if (grade === "hard") {
        ease = Math.max(130, ease - 20);
        interval = Math.max(1, (interval + delayedDays / 4) * settings.lapsesIntervalChange);
    } else {
        ease = Math.max(130, ease - 20);
        interval = 0;
        lapses += 1;
    }
    const rounded = Math.round(interval);
    if (settings.loadBalance && rounded > 7) {
        const fuzz = rounded <= 21 ? 1 : rounded <= 180 ? Math.min(3, Math.floor(rounded * 0.05)) : Math.min(7, Math.floor(rounded * 0.025));
        if (fuzz > 0) interval = leastUsedNoteInterval(rounded, fuzz, noteDueHistogram(card.path, now));
    }
    interval = Math.min(settings.maximumInterval, Math.max(0, interval));
    interval = Math.round(interval * 10) / 10;
    const dayZero = logicalDayStart(now);
    const due = interval <= 0 ? now + 10 * 60 * 1000 : dayZero + interval * DAY_MS;
    ease = Math.round(clamp(ease, 130, 370));
    return {
        interval,
        ease,
        due,
        reps: (card.reps || 0) + 1,
        lapses,
        state: grade === "again" ? 1 : 2,
        lastReview: now,
        updatedAt: now,
        scheduledDays: interval,
        elapsedDays: Math.max(0, Math.floor((now - (card.lastReview || now)) / DAY_MS)),
    };
}

function scheduleNote(card: SrsCard, grade: SrsGrade, settings: SrsSettings): void {
    const now = Date.now();
    const initial = !(card.reps > 0) && !(card.interval > 0) && !card.lastReview;
    const next = noteOsrNext(card, grade, settings, now, initial);
    // 同一笔记出现在多个 review 标签牌组时共享排期
    for (const sibling of state.cards) {
        if (sibling.direction !== "note" || sibling.path !== card.path) continue;
        Object.assign(sibling, next);
    }
    Object.assign(card, next);
}

function sm2Next(card: SrsCard, grade: SrsGrade, now: number, settings: SrsSettings, applyBalance: boolean): Partial<SrsCard> {
    const baseEase = clamp(settings.baseEase, 130, 370) / 100;
    let ease = card.ease || baseEase;
    let interval = card.interval || 0;
    let reps = card.reps || 0;
    let lapses = card.lapses || 0;
    let due = now;
    let nextState = cardState(card);
    const maxInterval = Math.max(1, settings.maximumInterval);
    if (grade === "again") {
        lapses++;
        reps = 0;
        interval = 0;
        ease = Math.max(1.3, ease - 0.2);
        due = now + 10 * 60 * 1000;
        nextState = 1;
    } else if (grade === "hard") {
        ease = Math.max(1.3, ease - 0.2);
        interval = Math.max(1, Math.round(Math.max(1, interval) * settings.lapsesIntervalChange));
        reps++;
        nextState = 1;
    } else if (grade === "good") {
        interval = reps === 0 ? 1 : Math.max(1, interval * ease);
        reps++;
        nextState = 2;
    } else {
        ease += 0.15;
        interval = reps === 0 ? 4 : Math.max(1, interval * ease * settings.easyBonus);
        reps++;
        nextState = 2;
    }
    if (grade !== "again") {
        interval = Math.min(interval, maxInterval);
        if (applyBalance && settings.loadBalance && interval > 7) {
            interval = balancedInterval(interval, now, card.id);
        }
        interval = Math.round(Math.min(interval, maxInterval) * 10) / 10;
        due = now + interval * DAY_MS;
    }
    return {ease, interval, reps, lapses, due, state: nextState, updatedAt: now};
}

function schedule(card: SrsCard, grade: SrsGrade, settings: SrsSettings): void {
    if (card.direction === "note") {
        scheduleNote(card, grade, settings);
        return;
    }
    const now = Date.now();
    if (settings.algorithm === "fsrs") {
        try {
            const scheduler = makeFsrsScheduler(settings);
            const nowDate = new Date(now);
            const input = srsCardToFsrsInput(card, nowDate);
            const item = scheduler.next(input, nowDate, toFsrsRating(grade));
            fsrsCardToFields(card, item.card, now);
            return;
        } catch (e) {
            console.warn("[syfe-srs] FSRS 计算失败，回退 SM-2:", e);
        }
    }
    Object.assign(card, sm2Next(card, grade, now, settings, true));
}

function previewDue(card: SrsCard, grade: SrsGrade, settings: SrsSettings, nowMs = Date.now()): number | null {
    try {
        if (card.direction === "note") {
            const initial = !(card.reps > 0) && !(card.interval > 0) && !card.lastReview;
            return noteOsrNext(card, grade, settings, nowMs, initial).due;
        }
        if (settings.algorithm === "fsrs") {
            const scheduler = makeFsrsScheduler(settings);
            const nowDate = new Date(nowMs);
            const preview = scheduler.repeat(srsCardToFsrsInput(card, nowDate), nowDate);
            const item = preview[toFsrsRating(grade)];
            return item?.card?.due ? item.card.due.getTime() : null;
        }
        const next = sm2Next(card, grade, nowMs, settings, true);
        return typeof next.due === "number" ? next.due : null;
    } catch {
        return null;
    }
}

function fsrsRetrievability(card: SrsCard, nowMs = Date.now()): number | null {
    if (card.direction === "note" || state.settings.algorithm !== "fsrs" || !card.stability || !card.lastReview) return null;
    try {
        const scheduler = makeFsrsScheduler(state.settings);
        return scheduler.get_retrievability(srsCardToFsrsInput(card, new Date(nowMs)), new Date(nowMs), false);
    } catch {
        return null;
    }
}

function fmtDue(ts: number): string {
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return "今天 " + d.toTimeString().slice(0, 5);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${d.toTimeString().slice(0, 5)}`;
}

function formatInterval(dueMs: number, nowMs = Date.now()): string {
    const diff = dueMs - nowMs;
    if (diff <= 60 * 1000) return "现在";
    const minutes = diff / (60 * 1000);
    if (minutes < 60) return `${Math.max(1, Math.round(minutes))}分钟`;
    const hours = minutes / 60;
    if (hours < 24) return `${Math.round(hours * 10) / 10}小时`;
    const days = hours / 24;
    if (days < 30) return `${Math.round(days * 10) / 10}天`;
    const months = days / 30.4375;
    if (months < 12) return `${Math.round(months * 10) / 10}个月`;
    return `${Math.round((days / 365.25) * 10) / 10}年`;
}

function stateLabel(card: SrsCard): string {
    const st = cardState(card);
    return ["新卡片", "学习中", "复习中", "重学中"][st] || "新卡片";
}

function esc(s: string): string {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function streakDays(): number {
    let streak = 0;
    const cur = new Date();
    const has = (d: Date) => {
        const st = state.reviewsByDay[normDay(d.getTime())];
        return !!st && (st.again + st.hard + st.good + st.easy) > 0;
    };
    if (!has(cur)) cur.setDate(cur.getDate() - 1);
    while (has(cur)) {
        streak++;
        cur.setDate(cur.getDate() - 1);
    }
    return streak;
}

function renderStatsHtml(): string {
    const now = Date.now();
    const today = state.reviewsByDay[normDay(now)] || emptyDay();
    const todayTotal = today.again + today.hard + today.good + today.easy;
    const deckMap = new Map<string, {total: number; due: number; newCount: number}>();
    const stateCounts = [0, 0, 0, 0];
    for (const c of state.cards) {
        const deck = c.deck || DEFAULT_DECK;
        const item = deckMap.get(deck) || {total: 0, due: 0, newCount: 0};
        item.total++;
        if (c.due <= now) item.due++;
        if (cardState(c) === 0) item.newCount++;
        deckMap.set(deck, item);
        const st = cardState(c);
        stateCounts[clamp(st, 0, 3)]++;
    }
    const deckEntryRow = (deck: string, info: {total: number; due: number; newCount: number}, sub = false) =>
        `<div class="syfe-srs__statrow${sub ? " syfe-srs__subrow" : ""}"${sub ? ` style="padding-left:${Math.max(0, deck.split("/").length - 1) * 12}px"` : ""}><span>${esc(deck)}</span><span>到期 ${info.due} / 新 ${info.newCount} / 共 ${info.total}</span></div>`;
    const sortedDecks = Array.from(deckMap.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-CN"));
    const topDeckGroups = new Map<string, [string, {total: number; due: number; newCount: number}][]>();
    for (const entry of sortedDecks) {
        const top = entry[0].split("/")[0] || entry[0];
        const group = topDeckGroups.get(top) || [];
        group.push(entry);
        topDeckGroups.set(top, group);
    }
    const hasDeckTree = sortedDecks.some(([deck]) => deck.includes("/")) || topDeckGroups.size < sortedDecks.length;
    const deckRows = sortedDecks.length ? (hasDeckTree
        ? Array.from(topDeckGroups.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-CN")).map(([top, entries]) => {
            if (entries.length === 1 && entries[0][0] === top) return deckEntryRow(top, entries[0][1]);
            const sum = entries.reduce((acc, [, info]) => ({
                total: acc.total + info.total,
                due: acc.due + info.due,
                newCount: acc.newCount + info.newCount,
            }), {total: 0, due: 0, newCount: 0});
            const openAttr = state.settings.initiallyExpandAllSubdecksInTree ? " open" : "";
            return `<details class="syfe-srs__deckgroup"${openAttr}><summary class="syfe-srs__statrow syfe-srs__decksummary"><span>${esc(top)}</span><span>到期 ${sum.due} / 新 ${sum.newCount} / 共 ${sum.total}</span></summary>${entries.map(([deck, info]) => deckEntryRow(deck, info, true)).join("")}</details>`;
        }).join("")
        : sortedDecks.map(([deck, info]) => deckEntryRow(deck, info)).join("")) : "";
    const days: string[] = [];
    for (let i = 6; i >= 0; i--) {
        const d = new Date(now - i * DAY_MS);
        const key = normDay(d.getTime());
        const st = state.reviewsByDay[key] || emptyDay();
        const n = st.again + st.hard + st.good + st.easy;
        days.push(`<div class="syfe-srs__day" title="${key}：重来 ${st.again} / 困难 ${st.hard} / 良好 ${st.good} / 简单 ${st.easy}">
            <span class="syfe-srs__daybar" style="height:${Math.min(42, 4 + n * 6)}px"></span>
            <span class="syfe-srs__daylabel">${key.slice(5)}</span>
            <span class="syfe-srs__daynum">${n || ""}</span>
        </div>`);
    }
    const forecastCounts = new Map<string, number>();
    for (const c of state.cards) {
        const key = normDay(Math.max(c.due, now));
        forecastCounts.set(key, (forecastCounts.get(key) || 0) + 1);
    }
    const forecast: string[] = [];
    for (let i = 0; i < 14; i++) {
        const d = new Date(now);
        d.setHours(0, 0, 0, 0);
        d.setDate(d.getDate() + i);
        const key = normDay(d.getTime());
        const n = forecastCounts.get(key) || 0;
        forecast.push(`<div class="syfe-srs__day syfe-srs__forecastday" title="${key}：${n} 张到期">
            <span class="syfe-srs__daybar" style="height:${Math.min(42, 4 + n * 6)}px;background:var(--b3-theme-primary)"></span>
            <span class="syfe-srs__daylabel">${i === 0 ? "今天" : key.slice(5)}</span>
            <span class="syfe-srs__daynum">${n || ""}</span>
        </div>`);
    }
    const flashCards = state.cards.filter(c => c.direction !== "note");
    const scheduledCards = state.cards.filter(c => (c.interval || 0) > 0);
    const intervalBuckets: [string, number][] = [
        ["≤1天", scheduledCards.filter(c => c.interval <= 1).length],
        ["2-7天", scheduledCards.filter(c => c.interval > 1 && c.interval <= 7).length],
        ["8-30天", scheduledCards.filter(c => c.interval > 7 && c.interval <= 30).length],
        ["31-90天", scheduledCards.filter(c => c.interval > 30 && c.interval <= 90).length],
        ["91-180天", scheduledCards.filter(c => c.interval > 90 && c.interval <= 180).length],
        [">180天", scheduledCards.filter(c => c.interval > 180).length],
    ];
    const avgInterval = scheduledCards.length ? scheduledCards.reduce((sum, c) => sum + c.interval, 0) / scheduledCards.length : 0;
    const longestInterval = scheduledCards.reduce((max, c) => Math.max(max, c.interval), 0);
    const intervalRows = intervalBuckets.map(([label, count]) =>
        `<div class="syfe-srs__statrow"><span>${label}</span><span>${count}</span></div>`).join("") +
        `<div class="syfe-srs__dim">平均间隔 ${Math.round(avgInterval * 10) / 10} 天 · 最长间隔 ${Math.round(longestInterval * 10) / 10} 天</div>`;
    const scheduledFlash = flashCards.filter(c => (c.reps || 0) > 0);
    const flashEaseValues = scheduledFlash.map(c => (c.ease || 2.5) <= 10 ? (c.ease || 2.5) : (c.ease || 2.5) / 100);
    const easeBuckets: [string, number][] = [
        ["<1.8", flashEaseValues.filter(v => v < 1.8).length],
        ["1.8-2.2", flashEaseValues.filter(v => v >= 1.8 && v < 2.2).length],
        ["2.2-2.6", flashEaseValues.filter(v => v >= 2.2 && v < 2.6).length],
        ["2.6-3.0", flashEaseValues.filter(v => v >= 2.6 && v < 3.0).length],
        ["≥3.0", flashEaseValues.filter(v => v >= 3.0).length],
    ];
    const avgEase = flashEaseValues.length ? flashEaseValues.reduce((sum, v) => sum + v, 0) / flashEaseValues.length : state.settings.baseEase / 100;
    const easeRows = easeBuckets.map(([label, count]) =>
        `<div class="syfe-srs__statrow"><span>${label}</span><span>${count}</span></div>`).join("") +
        `<div class="syfe-srs__dim">平均掌握度 ${avgEase.toFixed(2)}</div>`;
    const maturity = {
        newCount: flashCards.filter(c => (c.reps || 0) <= 0).length,
        young: flashCards.filter(c => (c.reps || 0) > 0 && (c.interval || 0) < 21).length,
        mature: flashCards.filter(c => (c.reps || 0) > 0 && (c.interval || 0) >= 21).length,
    };
    const noteCards = state.cards.filter(c => c.direction === "note").sort((a, b) => a.due - b.due || a.question.localeCompare(b.question, "zh-CN"));
    const noteDue = noteCards.filter(c => c.due <= now).length;
    const noteNew = noteCards.filter(c => cardState(c) === 0).length;
    const noteRows = noteCards.slice(0, 80).map(c => {
        const easePct = Math.round((c.ease || 0) > 10 ? c.ease : (c.ease || 2.5) * 100);
        return `<div class="syfe-srs__notestatrow" data-note-open="${esc(c.path)}" title="点击打开笔记">
            <span class="syfe-srs__notedeck">${esc(c.deck || "review")}</span>
            <span class="syfe-srs__notetitle">${esc(c.question)}</span>
            <span class="syfe-srs__notemeta">${easePct}% · ${Math.round((c.interval || 0) * 10) / 10}天</span>
            <span class="syfe-srs__notemeta">${c.due <= now ? (cardState(c) === 0 ? "新笔记" : "已到期") : fmtDue(c.due)}</span>
        </div>`;
    }).join("");
    const noteStatsHtml = `<div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">笔记复习统计（到期 ${noteDue} / 新 ${noteNew} / 共 ${noteCards.length}）</div>${noteRows || `<div class="syfe-srs__dim">暂无 #review 笔记</div>`}${noteCards.length > 80 ? `<div class="syfe-srs__dim">仅显示前 80 条</div>` : ""}</div>`;
    const fsrsLine = state.settings.algorithm === "fsrs" ? (() => {
        const fsrsCards = state.cards.filter(c => (c.stability || 0) > 0);
        const avgStability = fsrsCards.length ? fsrsCards.reduce((sum, c) => sum + (c.stability || 0), 0) / fsrsCards.length : 0;
        const avgDifficulty = fsrsCards.length ? fsrsCards.reduce((sum, c) => sum + (c.difficulty || 0), 0) / fsrsCards.length : 0;
        return `<div class="syfe-srs__dim">FSRS：目标保留率 ${Math.round(state.settings.fsrsDesiredRetention * 100)}% · 平均稳定度 ${avgStability.toFixed(2)} 天 · 平均难度 ${avgDifficulty.toFixed(2)}</div>`;
    })() : `<div class="syfe-srs__dim">SM-2：基础掌握度 ${state.settings.baseEase}% · 困难系数 ${state.settings.lapsesIntervalChange} · 简单奖励 ${state.settings.easyBonus}</div>`;
    const todayGood = today.good + today.easy;
    const accuracy = todayTotal ? Math.round((todayGood / todayTotal) * 100) : 0;
    return `<div class="syfe-srs__statsgrid">
        <div class="syfe-srs__statcard"><b>${state.cards.length}</b><span>卡片总数</span></div>
        <div class="syfe-srs__statcard"><b>${state.cards.filter(c => c.due <= now).length}</b><span>当前到期</span></div>
        <div class="syfe-srs__statcard"><b>${todayTotal}</b><span>今日复习</span></div>
        <div class="syfe-srs__statcard"><b>${streakDays()}</b><span>连续天数</span></div>
    </div>
    <div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">状态分布</div><div class="syfe-srs__statrow"><span>新卡片</span><span>${stateCounts[0]}</span></div><div class="syfe-srs__statrow"><span>学习中</span><span>${stateCounts[1]}</span></div><div class="syfe-srs__statrow"><span>复习中</span><span>${stateCounts[2]}</span></div><div class="syfe-srs__statrow"><span>重学中</span><span>${stateCounts[3]}</span></div></div>
    <div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">牌组</div>${deckRows || `<div class="syfe-srs__dim">暂无卡片</div>`}</div>
    <div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">闪卡成熟度（新 / 学习中 &lt;21天 / 成熟 ≥21天）</div><div class="syfe-srs__statrow"><span>新卡片</span><span>${maturity.newCount}</span></div><div class="syfe-srs__statrow"><span>学习中</span><span>${maturity.young}</span></div><div class="syfe-srs__statrow"><span>成熟卡片</span><span>${maturity.mature}</span></div></div>
    <div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">间隔分布</div>${intervalRows}</div>
    <div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">掌握度分布（ease）</div>${easeRows}</div>
    <div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">近 7 天复习</div><div class="syfe-srs__days">${days.join("")}</div></div>
    <div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">未来 14 天到期预测</div><div class="syfe-srs__days syfe-srs__forecast">${forecast.join("")}</div></div>
    ${noteStatsHtml}
    <div class="syfe-srs__dim">今日分布：重来 ${today.again} · 困难 ${today.hard} · 良好 ${today.good} · 简单 ${today.easy} · 记住率 ${accuracy}% · 笔记到期 ${noteDue}</div>
    ${fsrsLine}`;
}

function beep(): void {
    try {
        const AudioCtor = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!AudioCtor) return;
        const ctx = new AudioCtor();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = 880;
        gain.gain.value = 0.08;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        window.setTimeout(() => {
            try {
                osc.stop();
                void ctx.close();
            } catch { /* ignore */ }
        }, 180);
    } catch { /* ignore */ }
}

function scheduleReviewReminders(plugin: Plugin): void {
    if (reminderTimer !== null) {
        window.clearInterval(reminderTimer);
        reminderTimer = null;
    }
    if (startupReminderTimer !== null) {
        window.clearTimeout(startupReminderTimer);
        startupReminderTimer = null;
    }
    const settings = state.settings;
    if (!settings.enableReviewReminders) return;
    const intervalMs = Math.max(1, Math.min(1440, Math.round(settings.reviewReminderIntervalMinutes))) * 60 * 1000;
    const check = () => {
        const now = Date.now();
        const due = state.cards.filter(c => c.due <= now).length;
        if (!due) return;
        const msg = settings.reviewReminderMessage.trim() || `间隔重复：有 ${due} 张卡片到期`;
        if (settings.reviewReminderShowNotice) showMessage(msg, 5000, "info");
        if (settings.reviewReminderPlaySound) beep();
        if (settings.reviewReminderAutoOpen && !srsDialogOpen) openSpacedRepetitionDialog(plugin);
    };
    if (settings.reviewReminderCheckOnStartup) {
        startupReminderTimer = window.setTimeout(check, 2500);
    }
    reminderTimer = window.setInterval(check, intervalMs);
}

function setInputValue(root: HTMLElement, id: string, value: string | number): void {
    const el = root.querySelector(`#${id}`) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
    if (el) el.value = String(value);
}

function setInputChecked(root: HTMLElement, id: string, checked: boolean): void {
    const el = root.querySelector(`#${id}`) as HTMLInputElement | null;
    if (el) el.checked = checked;
}

function renderSettingsHtml(root: HTMLElement): void {
    const s = state.settings;
    root.innerHTML = `<div class="syfe-srs__setgrid">
        <label class="syfe-srs__setfield">调度算法<select class="b3-select" id="syfe-srs-set-algorithm"><option value="sm2">SM-2</option><option value="fsrs">FSRS（闪卡）</option></select></label>
        <label class="syfe-srs__setfield">FSRS 目标保留率（0.70–0.99）<input class="b3-text-field" id="syfe-srs-set-retention" type="number" min="0.7" max="0.99" step="0.01"></label>
        <label class="syfe-srs__setfield">最大间隔（天）<input class="b3-text-field" id="syfe-srs-set-maxinterval" type="number" min="1" max="36525"></label>
        <label class="syfe-srs__setfield">SM-2 基础掌握度（130–370）<input class="b3-text-field" id="syfe-srs-set-baseease" type="number" min="130" max="370"></label>
        <label class="syfe-srs__setfield">困难间隔系数（0.1–1）<input class="b3-text-field" id="syfe-srs-set-lapse" type="number" min="0.1" max="1" step="0.05"></label>
        <label class="syfe-srs__setfield">简单奖励（1–3）<input class="b3-text-field" id="syfe-srs-set-easybonus" type="number" min="1" max="3" step="0.05"></label>
        <label class="syfe-srs__setfield">笔记最大链接贡献（0–1）<input class="b3-text-field" id="syfe-srs-set-maxlinkfactor" type="number" min="0" max="1" step="0.05"></label>
        <label class="syfe-srs__setfield">每日起始时间（HH:MM:SS）<input class="b3-text-field" id="syfe-srs-set-startofday" type="text" placeholder="00:00:00"></label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-loadbalance"> 启用负载均衡</label>
        <label class="syfe-srs__setfield">复习顺序<select class="b3-select" id="syfe-srs-set-order"><option value="due-first">到期优先（顺序）</option><option value="due-first-random">到期优先（乱序）</option><option value="new-first">新卡片优先</option><option value="random">全部乱序</option></select></label>
        <label class="syfe-srs__setfield">牌组顺序<select class="b3-select" id="syfe-srs-set-deckorder"><option value="sequential">按牌组顺序完成</option><option value="random">每个牌组完成后随机下一组</option></select></label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-context"> 显示卡片上下文</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-intervals"> 评分按钮显示下次间隔</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-folders"> 将文件夹转换为牌组</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-bury"> 评分后隐藏同组卡片至次日</label>
        <label class="syfe-srs__setfield">闪卡标签（空格/换行分隔）<textarea class="b3-text-field syfe-srs__settext" id="syfe-srs-set-tags" rows="2"></textarea></label>
        <label class="syfe-srs__setfield">忽略的闪卡标签<textarea class="b3-text-field syfe-srs__settext" id="syfe-srs-set-ignoretags" rows="2"></textarea></label>
        <label class="syfe-srs__setfield">笔记复习标签<textarea class="b3-text-field syfe-srs__settext" id="syfe-srs-set-notetags" rows="2"></textarea></label>
        <label class="syfe-srs__setfield">忽略的笔记标签<textarea class="b3-text-field syfe-srs__settext" id="syfe-srs-set-noteignore" rows="2"></textarea></label>
        <label class="syfe-srs__setfield">忽略的目录/glob（每行一个）<textarea class="b3-text-field syfe-srs__settext" id="syfe-srs-set-foldersignore" rows="2"></textarea></label>
        <label class="syfe-srs__setfield">忽略的笔记目录/glob（每行一个）<textarea class="b3-text-field syfe-srs__settext" id="syfe-srs-set-notefoldersignore" rows="2"></textarea></label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-openrandomnote"> 笔记复习随机打开</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-autonextnote"> 评分笔记后自动打开下一篇</label>
        <label class="syfe-srs__setfield">笔记队列显示未来天数（1–3650）<input class="b3-text-field" id="syfe-srs-set-maxnotedays" type="number" min="1" max="3650"></label>
        <label class="syfe-srs__setfield">单行分隔符<input class="b3-text-field" id="syfe-srs-set-sep-basic" type="text"></label>
        <label class="syfe-srs__setfield">单行双向分隔符<input class="b3-text-field" id="syfe-srs-set-sep-rev" type="text"></label>
        <label class="syfe-srs__setfield">多行分隔符<input class="b3-text-field" id="syfe-srs-set-msep-basic" type="text"></label>
        <label class="syfe-srs__setfield">多行双向分隔符<input class="b3-text-field" id="syfe-srs-set-msep-rev" type="text"></label>
        <label class="syfe-srs__setfield">多行卡片结束标记（留空=空行结束）<input class="b3-text-field" id="syfe-srs-set-msep-end" type="text"></label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-highlight"> 将 ==高亮== 转为挖空</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-bold"> 将 **粗体** 转为挖空</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-curly"> 将 {{大括号}} 转为挖空</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-clozeinput"> 挖空卡正面显示输入框</label>
        <label class="syfe-srs__setfield">自定义挖空模式（每行一个，如 {{[c123::]answer[::hint]}}）<textarea class="b3-text-field syfe-srs__settext" id="syfe-srs-set-cloze" rows="2"></textarea></label>
        <label class="syfe-srs__setfield">卡片宽度（% 窗口宽，20–100）<input class="b3-text-field" id="syfe-srs-set-width" type="number" min="20" max="100"></label>
        <label class="syfe-srs__setfield">卡片高度（% 窗口高，20–100）<input class="b3-text-field" id="syfe-srs-set-height" type="number" min="20" max="100"></label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-expandsubdecks"> 初始展开子牌组树</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-showdelete"> 在卡片视图中显示删除按钮</label>
        <label class="syfe-srs__setfield">「重来」按钮文案<input class="b3-text-field" id="syfe-srs-set-label-again" type="text"></label>
        <label class="syfe-srs__setfield">「困难」按钮文案<input class="b3-text-field" id="syfe-srs-set-label-hard" type="text"></label>
        <label class="syfe-srs__setfield">「良好」按钮文案<input class="b3-text-field" id="syfe-srs-set-label-good" type="text"></label>
        <label class="syfe-srs__setfield">「简单」按钮文案<input class="b3-text-field" id="syfe-srs-set-label-easy" type="text"></label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-remind"> 启用复习提醒</label>
        <label class="syfe-srs__setfield">提醒间隔（分钟，1–1440）<input class="b3-text-field" id="syfe-srs-set-remind-interval" type="number" min="1" max="1440"></label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-remind-startup"> 启动后立即检查</label>
        <label class="syfe-srs__setfield">提醒文案（留空用默认）<input class="b3-text-field" id="syfe-srs-set-remind-message" type="text"></label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-remind-open"> 提醒时自动打开复习</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-remind-notice"> 提醒时显示通知</label>
        <label class="syfe-srs__setfield syfe-srs__setcheck"><input type="checkbox" id="syfe-srs-set-remind-sound"> 提醒时播放提示音</label>
    </div>
    <div class="syfe-srs__setactions">
        <button class="b3-button b3-button--outline syfe-srs__danger" id="syfe-srs-set-clearall">清空全部复习进度</button>
        <button class="b3-button b3-button--outline" id="syfe-srs-set-save">保存设置</button>
        <button class="b3-button b3-button--text" id="syfe-srs-set-default">恢复默认</button>
    </div>`;
    setInputValue(root, "syfe-srs-set-algorithm", s.algorithm);
    setInputValue(root, "syfe-srs-set-retention", s.fsrsDesiredRetention);
    setInputValue(root, "syfe-srs-set-maxinterval", s.maximumInterval);
    setInputValue(root, "syfe-srs-set-baseease", s.baseEase);
    setInputValue(root, "syfe-srs-set-lapse", s.lapsesIntervalChange);
    setInputValue(root, "syfe-srs-set-easybonus", s.easyBonus);
    setInputValue(root, "syfe-srs-set-maxlinkfactor", s.maxLinkFactor);
    setInputValue(root, "syfe-srs-set-startofday", s.startOfDay);
    setInputChecked(root, "syfe-srs-set-loadbalance", s.loadBalance);
    setInputValue(root, "syfe-srs-set-order", s.cardOrder);
    setInputValue(root, "syfe-srs-set-deckorder", s.deckOrder);
    setInputChecked(root, "syfe-srs-set-context", s.showContext);
    setInputChecked(root, "syfe-srs-set-intervals", s.showIntervalInButtons);
    setInputChecked(root, "syfe-srs-set-folders", s.convertFoldersToDecks);
    setInputChecked(root, "syfe-srs-set-bury", s.burySiblingCards);
    setInputValue(root, "syfe-srs-set-tags", s.flashcardTags.join(" "));
    setInputValue(root, "syfe-srs-set-ignoretags", s.flashcardTagsToIgnore.join(" "));
    setInputValue(root, "syfe-srs-set-notetags", s.tagsToReview.join(" "));
    setInputValue(root, "syfe-srs-set-noteignore", s.noteTagsToIgnore.join(" "));
    setInputValue(root, "syfe-srs-set-foldersignore", s.ignoreFolders.join("\n"));
    setInputValue(root, "syfe-srs-set-notefoldersignore", s.noteFoldersToIgnore.join("\n"));
    setInputChecked(root, "syfe-srs-set-openrandomnote", s.openRandomNote);
    setInputChecked(root, "syfe-srs-set-autonextnote", s.autoNextNote);
    setInputValue(root, "syfe-srs-set-maxnotedays", s.maxNDaysNotesReviewQueue);
    setInputValue(root, "syfe-srs-set-sep-basic", s.singleLineSeparator);
    setInputValue(root, "syfe-srs-set-sep-rev", s.singleLineReversedSeparator);
    setInputValue(root, "syfe-srs-set-msep-basic", s.multilineSeparator);
    setInputValue(root, "syfe-srs-set-msep-rev", s.multilineReversedSeparator);
    setInputValue(root, "syfe-srs-set-msep-end", s.multilineCardEndMarker);
    setInputChecked(root, "syfe-srs-set-highlight", s.convertHighlightsToClozes);
    setInputChecked(root, "syfe-srs-set-bold", s.convertBoldTextToClozes);
    setInputChecked(root, "syfe-srs-set-curly", s.convertCurlyBracketsToClozes);
    setInputChecked(root, "syfe-srs-set-clozeinput", s.convertClozePatternsToInputs);
    setInputValue(root, "syfe-srs-set-cloze", s.clozePatterns.join("\n"));
    setInputValue(root, "syfe-srs-set-width", s.flashcardWidthPercentage);
    setInputValue(root, "syfe-srs-set-height", s.flashcardHeightPercentage);
    setInputChecked(root, "syfe-srs-set-expandsubdecks", s.initiallyExpandAllSubdecksInTree);
    setInputChecked(root, "syfe-srs-set-showdelete", s.showDeleteButtonInCardView);
    setInputValue(root, "syfe-srs-set-label-again", s.flashcardAgainText);
    setInputValue(root, "syfe-srs-set-label-hard", s.flashcardHardText);
    setInputValue(root, "syfe-srs-set-label-good", s.flashcardGoodText);
    setInputValue(root, "syfe-srs-set-label-easy", s.flashcardEasyText);
    setInputChecked(root, "syfe-srs-set-remind", s.enableReviewReminders);
    setInputValue(root, "syfe-srs-set-remind-interval", s.reviewReminderIntervalMinutes);
    setInputChecked(root, "syfe-srs-set-remind-startup", s.reviewReminderCheckOnStartup);
    setInputValue(root, "syfe-srs-set-remind-message", s.reviewReminderMessage);
    setInputChecked(root, "syfe-srs-set-remind-open", s.reviewReminderAutoOpen);
    setInputChecked(root, "syfe-srs-set-remind-notice", s.reviewReminderShowNotice);
    setInputChecked(root, "syfe-srs-set-remind-sound", s.reviewReminderPlaySound);
}

function collectSettingsForm(root: HTMLElement): SrsSettings {
    const val = (id: string) => (root.querySelector(`#${id}`) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null)?.value ?? "";
    const chk = (id: string) => !!(root.querySelector(`#${id}`) as HTMLInputElement | null)?.checked;
    return normalizeSettings({
        algorithm: val("syfe-srs-set-algorithm") === "fsrs" ? "fsrs" : "sm2",
        fsrsDesiredRetention: Number(val("syfe-srs-set-retention")),
        maximumInterval: Number(val("syfe-srs-set-maxinterval")),
        baseEase: Number(val("syfe-srs-set-baseease")),
        lapsesIntervalChange: Number(val("syfe-srs-set-lapse")),
        easyBonus: Number(val("syfe-srs-set-easybonus")),
        maxLinkFactor: Number(val("syfe-srs-set-maxlinkfactor")),
        startOfDay: val("syfe-srs-set-startofday"),
        loadBalance: chk("syfe-srs-set-loadbalance"),
        cardOrder: val("syfe-srs-set-order"),
        deckOrder: val("syfe-srs-set-deckorder") === "random" ? "random" : "sequential",
        showContext: chk("syfe-srs-set-context"),
        showIntervalInButtons: chk("syfe-srs-set-intervals"),
        convertFoldersToDecks: chk("syfe-srs-set-folders"),
        burySiblingCards: chk("syfe-srs-set-bury"),
        flashcardTags: parseTagTokens(val("syfe-srs-set-tags")),
        flashcardTagsToIgnore: parseTagTokens(val("syfe-srs-set-ignoretags")),
        tagsToReview: parseTagTokens(val("syfe-srs-set-notetags")),
        noteTagsToIgnore: parseTagTokens(val("syfe-srs-set-noteignore")),
        ignoreFolders: parseList(val("syfe-srs-set-foldersignore")),
        noteFoldersToIgnore: parseList(val("syfe-srs-set-notefoldersignore")),
        openRandomNote: chk("syfe-srs-set-openrandomnote"),
        autoNextNote: chk("syfe-srs-set-autonextnote"),
        maxNDaysNotesReviewQueue: Number(val("syfe-srs-set-maxnotedays")),
        singleLineSeparator: val("syfe-srs-set-sep-basic"),
        singleLineReversedSeparator: val("syfe-srs-set-sep-rev"),
        multilineSeparator: val("syfe-srs-set-msep-basic"),
        multilineReversedSeparator: val("syfe-srs-set-msep-rev"),
        multilineCardEndMarker: val("syfe-srs-set-msep-end"),
        convertHighlightsToClozes: chk("syfe-srs-set-highlight"),
        convertBoldTextToClozes: chk("syfe-srs-set-bold"),
        convertCurlyBracketsToClozes: chk("syfe-srs-set-curly"),
        convertClozePatternsToInputs: chk("syfe-srs-set-clozeinput"),
        clozePatterns: parseList(val("syfe-srs-set-cloze")),
        flashcardWidthPercentage: Number(val("syfe-srs-set-width")),
        flashcardHeightPercentage: Number(val("syfe-srs-set-height")),
        initiallyExpandAllSubdecksInTree: chk("syfe-srs-set-expandsubdecks"),
        showDeleteButtonInCardView: chk("syfe-srs-set-showdelete"),
        flashcardAgainText: val("syfe-srs-set-label-again"),
        flashcardHardText: val("syfe-srs-set-label-hard"),
        flashcardGoodText: val("syfe-srs-set-label-good"),
        flashcardEasyText: val("syfe-srs-set-label-easy"),
        enableReviewReminders: chk("syfe-srs-set-remind"),
        reviewReminderIntervalMinutes: Number(val("syfe-srs-set-remind-interval")),
        reviewReminderCheckOnStartup: chk("syfe-srs-set-remind-startup"),
        reviewReminderMessage: val("syfe-srs-set-remind-message"),
        reviewReminderAutoOpen: chk("syfe-srs-set-remind-open"),
        reviewReminderShowNotice: chk("syfe-srs-set-remind-notice"),
        reviewReminderPlaySound: chk("syfe-srs-set-remind-sound"),
    });
}

function settingsNeedRescan(a: SrsSettings, b: SrsSettings): boolean {
    const keys: (keyof SrsSettings)[] = [
        "flashcardTags", "flashcardTagsToIgnore", "convertFoldersToDecks",
        "singleLineSeparator", "singleLineReversedSeparator", "multilineSeparator", "multilineReversedSeparator",
        "multilineCardEndMarker", "convertHighlightsToClozes", "convertBoldTextToClozes", "convertCurlyBracketsToClozes", "clozePatterns",
        "tagsToReview", "noteTagsToIgnore", "ignoreFolders", "noteFoldersToIgnore",
    ];
    return keys.some(key => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}

function resetAllProgress(): void {
    const now = Date.now();
    for (const card of state.cards) {
        card.due = now;
        card.interval = 0;
        card.ease = card.direction === "note" ? Number(state.settings.baseEase) : 2.5;
        card.reps = 0;
        card.lapses = 0;
        card.state = 0;
        card.stability = 0;
        card.difficulty = 0;
        card.lastReview = 0;
        card.scheduledDays = 0;
        card.elapsedDays = 0;
        card.learningSteps = 0;
        card.updatedAt = now;
    }
    state.reviewsByDay = {};
    state.overrides = {};
    state.deletedIds = {};
    state.postponedIds = [];
    state.postponedDay = normDay(now);
}

function noteRank(path: string): number {
    return noteGraph.ranks.get(path) || 0;
}

// 下一篇笔记：优先已调度且到期，其次新笔记；同一天内按链接 PageRank 排序
function pickNextNoteCard(deckFilter?: string): SrsCard | null {
    ensurePostponedFresh();
    const all = state.cards.filter(c => c.direction === "note" && !isPostponed(c));
    if (!all.length) return null;
    const now = Date.now();
    const candidates = (pool: SrsCard[]): SrsCard[] => {
        const due = pool
            .filter(c => cardState(c) !== 0 && c.due <= now)
            .sort((a, b) => a.due - b.due || noteRank(b.path) - noteRank(a.path));
        const fresh = pool
            .filter(c => cardState(c) === 0)
            .sort((a, b) => noteRank(b.path) - noteRank(a.path) || a.due - b.due);
        return due.length ? due : fresh;
    };
    const choose = (list: SrsCard[]): SrsCard | null => {
        if (!list.length) return null;
        const chosen = state.settings.openRandomNote ? list[Math.floor(Math.random() * list.length)] : list[0];
        lastSelectedNoteDeck = chosen.deck;
        return chosen;
    };
    if (deckFilter) {
        return choose(candidates(all.filter(c => c.deck === deckFilter)));
    }
    const decks = Array.from(new Set(all.map(c => c.deck || "review"))).sort((a, b) => a.localeCompare(b, "zh-CN"));
    if (!decks.length) return null;
    const preferred = lastSelectedNoteDeck && decks.includes(lastSelectedNoteDeck) ? lastSelectedNoteDeck : "";
    const ordered = preferred ? [preferred, ...decks.filter(d => d !== preferred)] : decks;
    for (const deck of ordered) {
        const chosen = choose(candidates(all.filter(c => c.deck === deck)));
        if (chosen) return chosen;
    }
    return null;
}

function openNoteCard(plugin: any, card: SrsCard | null): boolean {
    if (!card) {
        showMessage("没有待复习的笔记（到期或新笔记）", 2500);
        return false;
    }
    try {
        plugin.openFile?.(card.path);
        showMessage(`打开笔记复习：${card.question}（#${card.deck}）`, 2500);
        return true;
    } catch (e) {
        showMessage(`打开笔记失败：${(e as Error)?.message || e}`, 3000, "error");
        return false;
    }
}

export async function openNextNoteReview(plugin: Plugin): Promise<void> {
    try {
        await refreshSpacedRepetition(plugin);
    } catch (e) {
        console.warn("[syfe-srs] 笔记队列扫描失败:", e);
    }
    const card = pickNextNoteCard();
    openNoteCard(plugin, card);
}

export function openSpacedRepetitionDialog(plugin: Plugin, opts: SrsOpenOptions = {}): void {
    srsDialogOpen = true;
    ensurePostponedFresh();
    let queue: SrsCard[] = [];
    let current: SrsCard | null = null;
    let revealed = false;
    let activeDeck = "__all";
    let cram = !!opts.cram;
    let notesOnly = !!opts.notesOnly;
    let showStats = !!opts.showStats;
    let showSettings = !!opts.showSettings;
    let showNotes = false;
    let showInfo = false;
    let editing = false;
    let deleteArmed = false;
    let lastUndo: {cards: SrsCard[]; gradedId: string; dayKey: string; dayBefore: DayStats} | null = null;
    const dialogWidth = Math.round(clamp((window.innerWidth || 1440) * state.settings.flashcardWidthPercentage / 100, 520, 1600));
    const dialogHeight = Math.round(clamp((window.innerHeight || 900) * state.settings.flashcardHeightPercentage / 100, 480, 1200));
    const dialog = new Dialog({
        title: "间隔重复",
        content: `<div class="b3-dialog__content syfe-srs">
            <div class="syfe-srs__bar">
                <button class="b3-button b3-button--outline" id="syfe-srs-scan">扫描卡片</button>
                <select class="b3-select syfe-srs__deck" id="syfe-srs-deck" title="按牌组筛选"><option value="__all">全部牌组</option></select>
                <label class="syfe-srs__cram" title="忽略到期时间，自由复习所选牌组，不改变排期"><input type="checkbox" id="syfe-srs-cram"> Cram</label>
                <label class="syfe-srs__cram" title="只复习笔记复习队列（#review）"><input type="checkbox" id="syfe-srs-notesonly"> 仅笔记</label>
                <button class="b3-button b3-button--outline" id="syfe-srs-notesbtn">笔记队列</button>
                <button class="b3-button b3-button--outline" id="syfe-srs-nextnote">下一篇笔记</button>
                <button class="b3-button b3-button--outline" id="syfe-srs-statsbtn">统计</button>
                <button class="b3-button b3-button--outline" id="syfe-srs-settingsbtn">设置</button>
                <button class="b3-button b3-button--text" id="syfe-srs-undo" disabled>撤销</button>
                <span class="syfe-srs__status" id="syfe-srs-status">准备扫描…</span>
            </div>
            <div class="syfe-srs__panel" id="syfe-srs-notes" hidden></div>
            <div class="syfe-srs__panel" id="syfe-srs-stats" hidden></div>
            <div class="syfe-srs__panel syfe-srs__settings" id="syfe-srs-settings" hidden></div>
            <div class="syfe-srs__card" id="syfe-srs-card"></div>
            <div class="syfe-srs__hint" id="syfe-srs-hint">空格显示答案 · 1 重来 · 2 困难 · 3 良好 · 4 简单 · S 跳过 · P 延后 · U 撤销 · E 编辑</div>
            <div class="syfe-srs__actions" id="syfe-srs-actions">
                <button class="b3-button b3-button--text" id="syfe-srs-reveal">显示答案</button>
                <button class="b3-button b3-button--outline syfe-srs__again" data-grade="again" disabled>重来</button>
                <button class="b3-button b3-button--outline" data-grade="hard" disabled>困难</button>
                <button class="b3-button b3-button--outline" data-grade="good" disabled>良好</button>
                <button class="b3-button b3-button--outline" data-grade="easy" disabled>简单</button>
            </div>
            <div class="syfe-srs__actions syfe-srs__secondary">
                <button class="b3-button b3-button--text" id="syfe-srs-skip">跳过</button>
                <button class="b3-button b3-button--text" id="syfe-srs-postpone">延后 1 天</button>
                <button class="b3-button b3-button--text" id="syfe-srs-reset">重置进度</button>
                <button class="b3-button b3-button--text" id="syfe-srs-edit">编辑卡片</button>
                <button class="b3-button b3-button--text" id="syfe-srs-delete" hidden>删除卡片</button>
                <button class="b3-button b3-button--text" id="syfe-srs-source">打开来源</button>
                <button class="b3-button b3-button--text" id="syfe-srs-info">卡片信息</button>
            </div>
        </div>`,
        width: `${dialogWidth}px`,
        height: `${dialogHeight}px`,
        destroyCallback: () => {
            srsDialogOpen = false;
        },
    });
    const cardEl = dialog.element.querySelector("#syfe-srs-card") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-srs-status") as HTMLElement;
    const revealBtn = dialog.element.querySelector("#syfe-srs-reveal") as HTMLButtonElement;
    const gradeBtns = Array.from(dialog.element.querySelectorAll("[data-grade]")) as HTMLButtonElement[];
    const deckSelect = dialog.element.querySelector("#syfe-srs-deck") as HTMLSelectElement;
    const cramInput = dialog.element.querySelector("#syfe-srs-cram") as HTMLInputElement;
    const notesOnlyInput = dialog.element.querySelector("#syfe-srs-notesonly") as HTMLInputElement;
    const statsBtn = dialog.element.querySelector("#syfe-srs-statsbtn") as HTMLButtonElement;
    const settingsBtn = dialog.element.querySelector("#syfe-srs-settingsbtn") as HTMLButtonElement;
    const notesBtn = dialog.element.querySelector("#syfe-srs-notesbtn") as HTMLButtonElement;
    const nextNoteBtn = dialog.element.querySelector("#syfe-srs-nextnote") as HTMLButtonElement;
    const undoBtn = dialog.element.querySelector("#syfe-srs-undo") as HTMLButtonElement;
    const notesEl = dialog.element.querySelector("#syfe-srs-notes") as HTMLElement;
    const statsEl = dialog.element.querySelector("#syfe-srs-stats") as HTMLElement;
    const settingsEl = dialog.element.querySelector("#syfe-srs-settings") as HTMLElement;
    const hintEl = dialog.element.querySelector("#syfe-srs-hint") as HTMLElement;
    const skipBtn = dialog.element.querySelector("#syfe-srs-skip") as HTMLButtonElement;
    const postponeBtn = dialog.element.querySelector("#syfe-srs-postpone") as HTMLButtonElement;
    const resetBtn = dialog.element.querySelector("#syfe-srs-reset") as HTMLButtonElement;
    const editBtn = dialog.element.querySelector("#syfe-srs-edit") as HTMLButtonElement;
    const deleteBtn = dialog.element.querySelector("#syfe-srs-delete") as HTMLButtonElement;
    const sourceBtn = dialog.element.querySelector("#syfe-srs-source") as HTMLButtonElement;
    const infoBtn = dialog.element.querySelector("#syfe-srs-info") as HTMLButtonElement;
    cramInput.checked = cram;
    notesOnlyInput.checked = notesOnly;

    const gradeLabels = (): Record<SrsGrade, string> => ({
        again: state.settings.flashcardAgainText || "重来",
        hard: state.settings.flashcardHardText || "困难",
        good: state.settings.flashcardGoodText || "良好",
        easy: state.settings.flashcardEasyText || "简单",
    });

    const refreshHint = () => {
        const l = gradeLabels();
        hintEl.textContent = cram
            ? "Cram 模式：浏览所选范围全部卡片，评分只移到下一张、不写入排期 · 空格显示答案 · 1-4 评分"
            : `空格显示答案 · 1 ${l.again} · 2 ${l.hard} · 3 ${l.good} · 4 ${l.easy} · S 跳过 · P 延后 · U 撤销 · E 编辑`;
    };
    refreshHint();

    const poolForMode = (): SrsCard[] => state.cards.filter(c => (!notesOnly || c.direction === "note") && !isPostponed(c));

    const renderDeckOptions = () => {
        const now = Date.now();
        const map = new Map<string, {total: number; due: number}>();
        for (const c of poolForMode()) {
            const deck = c.deck || DEFAULT_DECK;
            const item = map.get(deck) || {total: 0, due: 0};
            item.total++;
            if (c.due <= now) item.due++;
            map.set(deck, item);
        }
        const decks = Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-CN"));
        if (activeDeck !== "__all" && !map.has(activeDeck)) activeDeck = "__all";
        deckSelect.innerHTML = `<option value="__all">全部牌组 (${poolForMode().length})</option>` +
            decks.map(([deck, info]) => `<option value="${esc(deck)}">${esc(deck)} (到期 ${info.due} / ${info.total})</option>`).join("");
        deckSelect.value = activeDeck;
    };

    const renderStats = () => {
        statsEl.hidden = !showStats;
        statsBtn.classList.toggle("is-active", showStats);
        if (showStats) statsEl.innerHTML = renderStatsHtml();
    };

    const renderSettings = () => {
        settingsEl.hidden = !showSettings;
        settingsBtn.classList.toggle("is-active", showSettings);
        if (showSettings) renderSettingsHtml(settingsEl);
    };

    const renderNotesQueue = () => {
        notesEl.hidden = !showNotes;
        notesBtn.classList.toggle("is-active", showNotes);
        if (!showNotes) return;
        const now = Date.now();
        const horizonDays = state.settings.maxNDaysNotesReviewQueue;
        const horizonEnd = now + horizonDays * DAY_MS;
        const notes = state.cards.filter(c => c.direction === "note");
        const byDeck = new Map<string, {fresh: SrsCard[]; due: SrsCard[]; upcoming: SrsCard[]; later: number}>();
        for (const c of notes) {
            const deck = c.deck || "review";
            const item = byDeck.get(deck) || {fresh: [], due: [], upcoming: [], later: 0};
            if (isPostponed(c)) {
                item.later++;
            } else if (cardState(c) === 0) {
                item.fresh.push(c);
            } else if (c.due <= now) {
                item.due.push(c);
            } else if (c.due <= horizonEnd) {
                item.upcoming.push(c);
            } else {
                item.later++;
            }
            byDeck.set(deck, item);
        }
        const row = (c: SrsCard, tag: string, tagClass: string) =>
            `<div class="syfe-srs__noterow" data-note-open="${esc(c.path)}" title="点击打开笔记 ${esc(c.path)}">
                <span class="syfe-srs__notetag ${tagClass}">${tag}</span>
                <span class="syfe-srs__notetitle">${esc(c.question)}</span>
                <span class="syfe-srs__notemeta">${Math.round((c.ease || 0) > 10 ? c.ease : (c.ease || 2.5) * 100)}%</span>
                <span class="syfe-srs__notemeta">${c.due <= now ? (cardState(c) === 0 ? "新笔记" : "已到期") : esc(fmtDue(c.due))}</span>
            </div>`;
        const decks = Array.from(byDeck.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-CN"));
        const html = decks.length ? decks.map(([deck, info]) => {
            const sortByDue = (list: SrsCard[]) => [...list].sort((a, b) => a.due - b.due || noteRank(b.path) - noteRank(a.path));
            const sortFresh = (list: SrsCard[]) => [...list].sort((a, b) => noteRank(b.path) - noteRank(a.path) || a.question.localeCompare(b.question, "zh-CN"));
            return `<div class="syfe-srs__notedeckgroup">
                <div class="syfe-srs__notedeckhead">#${esc(deck)} <span class="syfe-srs__notemeta">新 ${info.fresh.length} / 到期 ${info.due.length} / 未来 ${horizonDays} 天内 ${info.upcoming.length}${info.later ? ` / 更晚或已跳过 ${info.later}` : ""}</span></div>
                ${sortFresh(info.fresh).map(c => row(c, "新", "is-new")).join("")}
                ${sortByDue(info.due).map(c => row(c, "到期", "is-due")).join("")}
                ${sortByDue(info.upcoming).map(c => row(c, fmtDue(c.due), "is-upcoming")).join("")}
            </div>`;
        }).join("") : `<div class="syfe-srs__dim">暂无笔记复习（给笔记加上 #review 标签）</div>`;
        notesEl.innerHTML = `<div class="syfe-srs__noteshead">笔记复习队列 · 最多显示未来 ${horizonDays} 天内到期 · 点击条目打开笔记</div>${html}`;
    };

    const updateGradeButtons = () => {
        const labels = gradeLabels();
        for (const btn of gradeBtns) {
            const g = btn.dataset.grade as SrsGrade;
            let text = labels[g];
            if (current && state.settings.showIntervalInButtons && !cram) {
                const due = previewDue(current, g, state.settings);
                if (due !== null) text += ` (${formatInterval(due)})`;
            }
            btn.textContent = text;
            btn.disabled = editing || !revealed || !current;
        }
    };

    const render = () => {
        deleteBtn.hidden = !state.settings.showDeleteButtonInCardView;
        if (!current) {
            const now = Date.now();
            const deckPool = poolForMode().filter(c => activeDeck === "__all" || c.deck === activeDeck);
            const due = deckPool.filter(c => c.due <= now).length;
            cardEl.innerHTML = `<div class="syfe-srs__empty">${cram
                ? `所选范围没有卡片。点「扫描卡片」重新读取 #flashcards / #review。`
                : `这一轮没有到期卡片（${esc(activeDeck === "__all" ? (notesOnly ? "全部笔记" : "全部牌组") : activeDeck)} 到期 ${due} / 共 ${deckPool.length}）。<br>可切换牌组、勾选「Cram」或「仅笔记」，或点「扫描卡片」重新读取。`}</div>`;
            revealBtn.disabled = true;
            editBtn.textContent = "编辑卡片";
            editBtn.disabled = true;
            deleteBtn.textContent = "删除卡片";
            deleteBtn.disabled = true;
            updateGradeButtons();
            undoBtn.disabled = !lastUndo;
            for (const btn of [skipBtn, postponeBtn, resetBtn, sourceBtn, infoBtn]) btn.disabled = true;
            return;
        }
        if (editing) {
            cardEl.innerHTML = `<div class="syfe-srs__editor">
                <div class="syfe-srs__editortitle">编辑卡片 <span class="syfe-srs__dim">${esc(current.path)}</span></div>
                <label class="syfe-srs__editfield">问题 / 正面<textarea class="b3-text-field" id="syfe-srs-edit-q" rows="4">${esc(current.question)}</textarea></label>
                <label class="syfe-srs__editfield">答案 / 背面<textarea class="b3-text-field" id="syfe-srs-edit-a" rows="4">${esc(current.answer)}</textarea></label>
                <div class="syfe-srs__editrow">
                    <label class="syfe-srs__editfield">牌组<input class="b3-text-field" id="syfe-srs-edit-deck" type="text" value="${esc(current.deck || DEFAULT_DECK)}"></label>
                    <label class="syfe-srs__editfield">上下文<input class="b3-text-field" id="syfe-srs-edit-context" type="text" value="${esc(current.context || "")}"></label>
                </div>
                <div class="syfe-srs__editactions">
                    <button class="b3-button b3-button--outline" data-srs-act="edit-save">保存</button>
                    <button class="b3-button b3-button--text" data-srs-act="edit-cancel">取消</button>
                </div>
            </div>`;
            revealBtn.disabled = true;
            editBtn.textContent = "取消编辑";
            editBtn.disabled = false;
            deleteBtn.disabled = true;
            updateGradeButtons();
            undoBtn.disabled = !lastUndo;
            for (const btn of [skipBtn, postponeBtn, resetBtn, sourceBtn, infoBtn]) btn.disabled = true;
            return;
        }
        const isNote = current.direction === "note";
        const kindBadge = current.direction === "reverse" ? `<span class="syfe-srs__badge">反向</span>`
            : isNote ? `<span class="syfe-srs__badge">笔记</span>` : "";
        const algoBadge = `<span class="syfe-srs__badge">${isNote ? "OSR" : state.settings.algorithm === "fsrs" ? "FSRS" : "SM-2"}</span>`;
        const easeDisplay = isNote
            ? `${Math.round((current.ease || 0) > 10 ? current.ease : (current.ease || 2.5) * 100)}%`
            : (current.ease || 0).toFixed(2);
        const infoHtml = showInfo ? (() => {
            const retrieval = fsrsRetrievability(current);
            const rows: [string, string][] = [
                ["状态", stateLabel(current)],
                ["牌组", current.deck || DEFAULT_DECK],
                ["来源", current.path],
                ["方向", isNote ? "笔记" : current.direction === "reverse" ? "反向" : "正向"],
                ["间隔", `${current.interval || 0} 天`],
                ["重复/遗忘", `${current.reps || 0} / ${current.lapses || 0}`],
                ["掌握度 ease", easeDisplay],
                ["上次复习", current.lastReview ? fmtDue(current.lastReview) : "尚未复习"],
                ...(isNote ? [["链接 PageRank", String(Math.round(noteRank(current.path)))]] as [string, string][] : []),
                ...(!isNote && state.settings.algorithm === "fsrs" ? [
                    ["稳定度 stability", current.stability ? current.stability.toFixed(2) : "-"],
                    ["难度 difficulty", current.difficulty ? current.difficulty.toFixed(2) : "-"],
                    ["可提取性", retrieval !== null ? `${Math.round(retrieval * 100)}%` : "-"],
                ] as [string, string][] : []),
            ];
            return `<div class="syfe-srs__infobox">${rows.map(([k, v]) =>
                `<div class="syfe-srs__inforow"><span>${esc(k)}</span><span title="${esc(v)}">${esc(v)}</span></div>`).join("")}</div>`;
        })() : "";
        cardEl.innerHTML = `<div class="syfe-srs__meta"><span class="syfe-srs__deckbadge">${esc(current.deck || DEFAULT_DECK)}</span>${kindBadge}${algoBadge}
            <span class="syfe-srs__due">${cram ? "Cram · 不改排期" : `到期 ${esc(fmtDue(current.due))}`}</span></div>` +
            (state.settings.showContext && current.context ? `<div class="syfe-srs__context">${esc(current.context)}</div>` : "") +
            `<div class="syfe-srs__q">${renderClozeQuestionHtml(current.question, !revealed && current.cloze === true && state.settings.convertClozePatternsToInputs)}</div>` +
            (revealed ? `<div class="syfe-srs__a">${esc(current.answer).replace(/\n/g, "<br>")}</div>` : "") +
            infoHtml;
        revealBtn.disabled = revealed || editing;
        editBtn.textContent = "编辑卡片";
        editBtn.disabled = false;
        deleteBtn.textContent = deleteArmed ? "确认删除？" : "删除卡片";
        deleteBtn.disabled = false;
        updateGradeButtons();
        undoBtn.disabled = !lastUndo;
        for (const btn of [skipBtn, postponeBtn, resetBtn, sourceBtn, infoBtn]) btn.disabled = false;
    };

    const shuffle = <T,>(items: T[]): T[] => {
        const arr = [...items];
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
    };

    const buildQueue = () => {
        ensurePostponedFresh();
        const now = Date.now();
        const pool = poolForMode().filter(c => activeDeck === "__all" || c.deck === activeDeck);
        if (cram) {
            queue = shuffle(pool);
        } else {
            const due = pool.filter(c => c.due <= now);
            const seenNote = new Set<string>();
            const dedup = due.filter(c => {
                if (c.direction !== "note" || activeDeck !== "__all") return true;
                if (seenNote.has(c.path)) return false;
                seenNote.add(c.path);
                return true;
            });
            const order = state.settings.cardOrder;
            const orderCards = (cards: SrsCard[]): SrsCard[] => {
                if (order === "due-first-random") return shuffle(cards);
                if (order === "new-first") {
                    return [...cards].sort((a, b) => {
                        const na = cardState(a) === 0 ? 0 : 1;
                        const nb = cardState(b) === 0 ? 0 : 1;
                        return na - nb || a.due - b.due;
                    });
                }
                return [...cards].sort((a, b) => a.due - b.due);
            };
            if (order === "random") {
                // EveryCardRandomDeckAndCard：按卡片数量加权随机牌组并随机卡片，等价于全池均匀打乱
                queue = shuffle(dedup);
            } else {
                const byDeck = new Map<string, SrsCard[]>();
                for (const card of dedup) {
                    const key = card.deck || DEFAULT_DECK;
                    const list = byDeck.get(key) || [];
                    list.push(card);
                    byDeck.set(key, list);
                }
                let decks = Array.from(byDeck.keys()).sort((a, b) => a.localeCompare(b, "zh-CN"));
                // PrevDeckComplete_Random：当前牌组完成后从剩余牌组中均匀随机选下一组（等价随机排列）
                if (state.settings.deckOrder === "random") decks = shuffle(decks);
                queue = decks.flatMap(deck => orderCards(byDeck.get(deck) || []));
            }
        }
        editing = false;
        deleteArmed = false;
        current = null;
        nextCard();
    };

    const nextCard = () => {
        ensurePostponedFresh();
        const now = Date.now();
        queue = queue.filter(c => {
            const live = state.cards.find(x => x.id === c.id);
            return !!live && !isPostponed(live) && (cram || live.due <= now);
        });
        const candidates = cram ? queue : queue.filter(c => c.due <= now);
        let picked: SrsCard | null = null;
        const seenNotes = new Set<string>();
        for (const c of candidates) {
            if (c.direction === "note" && activeDeck === "__all") {
                if (seenNotes.has(c.path)) continue;
                seenNotes.add(c.path);
            }
            picked = c;
            break;
        }
        current = picked;
        revealed = false;
        editing = false;
        deleteArmed = false;
        showInfo = false;
        const pool = poolForMode().filter(c => activeDeck === "__all" || c.deck === activeDeck);
        const due = pool.filter(c => c.due <= now).length;
        const skipped = state.postponedIds.length;
        statusEl.textContent = current
            ? `${cram ? "Cram " : ""}本轮剩余 ${queue.length} 张 · 所选到期 ${due} / ${pool.length} · 全库 ${state.cards.length}${skipped ? ` · 今日已跳过 ${skipped}` : ""}`
            : `${cram ? "Cram 无卡片" : "没有到期卡片"} · 所选 ${pool.length} 张 · 全库 ${state.cards.length} 张${skipped ? ` · 今日已跳过 ${skipped}` : ""}`;
        renderDeckOptions();
        renderStats();
        if (showNotes) renderNotesQueue();
        render();
    };

    const scan = async () => {
        statusEl.textContent = "扫描挂载根…";
        try {
            const result = await refreshSpacedRepetition(plugin as any);
            ensurePostponedFresh();
            buildQueue();
            statusEl.textContent = `共 ${result.total} 张，到期 ${result.due} 张（笔记到期 ${result.noteDue}） · ${statusEl.textContent}`;
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 4000, "error");
        }
    };

    const relatedCards = (card: SrsCard): SrsCard[] =>
        card.direction === "note"
            ? state.cards.filter(c => c.direction === "note" && c.path === card.path)
            : [card];

    const grade = (g: SrsGrade) => {
        if (!current || !revealed || editing) return;
        const card = current;
        const beforeCards = relatedCards(card).map(cloneCard);
        const dayKey = normDay(Date.now());
        const dayBefore = cloneDay(state.reviewsByDay[dayKey] || emptyDay());
        if (!cram) {
            schedule(card, g, state.settings);
            const st = state.reviewsByDay[dayKey] || (state.reviewsByDay[dayKey] = emptyDay());
            st[g]++;
            if (state.settings.burySiblingCards && card.direction !== "note" && card.group) {
                const buryUntil = nextDayStart(Date.now());
                const now = Date.now();
                for (const sibling of state.cards) {
                    if (sibling.id === card.id || sibling.group !== card.group) continue;
                    if (sibling.due <= now) {
                        sibling.due = buryUntil;
                        sibling.updatedAt = now;
                    }
                }
            }
            lastUndo = {cards: beforeCards, gradedId: card.id, dayKey, dayBefore};
            void saveState(plugin as any);
        }
        if (card.direction === "note") {
            queue = queue.filter(c => !(c.direction === "note" && c.path === card.path));
        } else {
            queue = queue.filter(c => c.id !== card.id);
        }
        const reviewDeck = card.deck;
        nextCard();
        if (!cram && card.direction === "note" && state.settings.autoNextNote) {
            const nextNote = pickNextNoteCard(reviewDeck || undefined);
            if (nextNote) openNoteCard(plugin, nextNote);
        }
    };

    const undo = () => {
        if (!lastUndo) return;
        const snap = lastUndo;
        lastUndo = null;
        for (const before of snap.cards) {
            const idx = state.cards.findIndex(c => c.id === before.id);
            if (idx >= 0) state.cards[idx] = cloneCard(before);
            else state.cards.push(cloneCard(before));
        }
        const day = state.reviewsByDay[snap.dayKey];
        if (day) state.reviewsByDay[snap.dayKey] = cloneDay(snap.dayBefore);
        void saveState(plugin as any);
        if (!cram) {
            const restored = state.cards.find(c => c.id === snap.gradedId) || cloneCard(snap.cards[0]);
            if (restored.direction === "note") {
                queue = queue.filter(c => !(c.direction === "note" && c.path === restored.path));
            } else {
                queue = queue.filter(c => c.id !== restored.id);
            }
            current = restored;
            revealed = true;
            editing = false;
            deleteArmed = false;
            queue = [restored, ...queue];
            renderDeckOptions();
            renderStats();
            if (showNotes) renderNotesQueue();
            render();
            statusEl.textContent = `已撤销上一张评分 · 本轮剩余 ${queue.length} 张 · 全库 ${state.cards.length}`;
        } else {
            nextCard();
        }
    };

    const skip = () => {
        if (!current || editing) return;
        const card = current;
        state.postponedDay = normDay(Date.now());
        const ids = new Set(state.cards.filter(c =>
            card.direction === "note"
                ? (c.direction === "note" && c.path === card.path)
                : (c.id === card.id || (!!card.group && c.direction !== "note" && c.group === card.group))
        ).map(c => c.id));
        for (const id of ids) {
            if (!state.postponedIds.includes(id)) state.postponedIds.push(id);
        }
        queue = queue.filter(c => !ids.has(c.id));
        editing = false;
        deleteArmed = false;
        void saveState(plugin as any);
        nextCard();
    };

    const postpone = () => {
        if (!current || editing) return;
        const card = current;
        const targets = relatedCards(card);
        const until = Math.max(Date.now(), card.due || 0) + DAY_MS;
        for (const t of targets) {
            t.due = until;
            t.updatedAt = Date.now();
        }
        const targetIds = new Set(targets.map(t => t.id));
        queue = queue.filter(c => !targetIds.has(c.id));
        editing = false;
        deleteArmed = false;
        void saveState(plugin as any);
        nextCard();
    };

    const resetCurrent = () => {
        if (!current || editing) return;
        const card = current;
        const beforeCards = relatedCards(card).map(cloneCard);
        const dayKey = normDay(Date.now());
        const dayBefore = cloneDay(state.reviewsByDay[dayKey] || emptyDay());
        const targets = relatedCards(card);
        const noteBaseEase = clamp(state.settings.baseEase, 130, 370);
        for (const t of targets) {
            t.due = Date.now();
            t.interval = 0;
            t.ease = t.direction === "note" ? noteBaseEase : 2.5;
            t.reps = 0;
            t.lapses = 0;
            t.state = 0;
            t.stability = 0;
            t.difficulty = 0;
            t.lastReview = 0;
            t.scheduledDays = 0;
            t.elapsedDays = 0;
            t.learningSteps = 0;
            t.updatedAt = Date.now();
        }
        lastUndo = {cards: beforeCards, gradedId: card.id, dayKey, dayBefore};
        if (card.direction === "note") {
            queue = queue.filter(c => !(c.direction === "note" && c.path === card.path));
        } else {
            queue = queue.filter(c => c.id !== card.id);
        }
        queue.unshift(card);
        editing = false;
        deleteArmed = false;
        revealed = false;
        void saveState(plugin as any);
        renderDeckOptions();
        renderStats();
        if (showNotes) renderNotesQueue();
        render();
    };

    const saveEdit = () => {
        if (!current) return;
        const qEl = cardEl.querySelector("#syfe-srs-edit-q") as HTMLTextAreaElement | null;
        const aEl = cardEl.querySelector("#syfe-srs-edit-a") as HTMLTextAreaElement | null;
        const dEl = cardEl.querySelector("#syfe-srs-edit-deck") as HTMLInputElement | null;
        const cEl = cardEl.querySelector("#syfe-srs-edit-context") as HTMLInputElement | null;
        const question = (qEl?.value || "").trim();
        const answer = (aEl?.value || "").trim();
        const deck = (dEl?.value || "").trim() || DEFAULT_DECK;
        const context = (cEl?.value || "").trim();
        if (!question || !answer) {
            showMessage("问题与答案不能为空", 2500, "error");
            return;
        }
        const card = current;
        const oldDeck = card.deck;
        card.question = question;
        card.answer = answer;
        card.deck = deck;
        card.context = context;
        card.updatedAt = Date.now();
        state.overrides[card.id] = {question, answer, deck, context};
        if (card.direction === "note") {
            for (const sibling of state.cards) {
                if (sibling.id === card.id || sibling.direction !== "note" || sibling.path !== card.path) continue;
                sibling.question = question;
                sibling.answer = answer;
                sibling.context = context;
                sibling.updatedAt = Date.now();
                const prev = state.overrides[sibling.id];
                state.overrides[sibling.id] = {question, answer, deck: prev?.deck || sibling.deck, context};
            }
        }
        editing = false;
        deleteArmed = false;
        if (oldDeck !== deck) {
            if (activeDeck !== "__all" && activeDeck === oldDeck) activeDeck = "__all";
            renderDeckOptions();
        }
        void saveState(plugin as any);
        renderStats();
        if (showNotes) renderNotesQueue();
        render();
        showMessage("卡片已编辑，覆盖内容按卡片 id 持久化（源文件未改动）", 2400);
    };

    const deleteCurrent = () => {
        if (!current || editing) return;
        if (!deleteArmed) {
            deleteArmed = true;
            render();
            return;
        }
        const card = current;
        const targets = relatedCards(card);
        const ids = new Set(targets.map(t => t.id));
        for (const t of targets) {
            state.deletedIds[t.id] = cardContentHash(t);
            delete state.overrides[t.id];
        }
        state.cards = state.cards.filter(c => !ids.has(c.id));
        queue = queue.filter(c => !ids.has(c.id));
        lastUndo = null;
        deleteArmed = false;
        editing = false;
        void saveState(plugin as any);
        renderDeckOptions();
        renderStats();
        if (showNotes) renderNotesQueue();
        nextCard();
        showMessage(`已删除 ${targets.length} 张卡片（源文件未改动；重新扫描时不再出现，仅当源卡片内容变化才会重新加入）`, 3200);
    };

    const openNotePath = (path: string) => {
        if (!path) return;
        try {
            (plugin as any).openFile?.(path);
        } catch (e) {
            showMessage(`打开笔记失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    };

    const openNextNoteLocal = () => {
        if (activeDeck !== "__all") lastSelectedNoteDeck = activeDeck;
        const card = pickNextNoteCard();
        openNoteCard(plugin, card);
        if (showNotes) renderNotesQueue();
    };

    const openSource = () => {
        if (!current) return;
        try {
            (plugin as any).openFile?.(current.path);
        } catch (e) {
            showMessage(`打开来源失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    };

    revealBtn.addEventListener("click", () => {
        if (editing) return;
        revealed = true;
        render();
    });
    for (const btn of gradeBtns) {
        btn.addEventListener("click", () => grade(btn.dataset.grade as SrsGrade));
    }
    cardEl.addEventListener("click", (e) => {
        const act = (e.target as HTMLElement).closest("[data-srs-act]") as HTMLElement | null;
        if (!act) return;
        if (act.dataset.srsAct === "edit-save") {
            saveEdit();
        } else if (act.dataset.srsAct === "edit-cancel") {
            editing = false;
            deleteArmed = false;
            render();
        }
    });
    cardEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            saveEdit();
        }
    });
    editBtn.addEventListener("click", () => {
        if (!current) return;
        editing = !editing;
        deleteArmed = false;
        showInfo = false;
        render();
    });
    deleteBtn.addEventListener("click", deleteCurrent);
    skipBtn.addEventListener("click", skip);
    postponeBtn.addEventListener("click", postpone);
    resetBtn.addEventListener("click", resetCurrent);
    sourceBtn.addEventListener("click", openSource);
    infoBtn.addEventListener("click", () => {
        if (editing) return;
        showInfo = !showInfo;
        render();
    });
    undoBtn.addEventListener("click", undo);
    deckSelect.addEventListener("change", () => {
        activeDeck = deckSelect.value || "__all";
        buildQueue();
    });
    cramInput.addEventListener("change", () => {
        cram = cramInput.checked;
        refreshHint();
        buildQueue();
    });
    notesOnlyInput.addEventListener("change", () => {
        notesOnly = notesOnlyInput.checked;
        if (notesOnly && activeDeck !== "__all") activeDeck = "__all";
        buildQueue();
    });
    notesBtn.addEventListener("click", () => {
        showNotes = !showNotes;
        if (showNotes) {
            showStats = false;
            renderStats();
        }
        renderNotesQueue();
    });
    nextNoteBtn.addEventListener("click", openNextNoteLocal);
    notesEl.addEventListener("click", (e) => {
        const row = (e.target as HTMLElement).closest("[data-note-open]") as HTMLElement | null;
        if (row) openNotePath(row.dataset.noteOpen || "");
    });
    statsEl.addEventListener("click", (e) => {
        const row = (e.target as HTMLElement).closest("[data-note-open]") as HTMLElement | null;
        if (row) openNotePath(row.dataset.noteOpen || "");
    });
    statsBtn.addEventListener("click", () => {
        showStats = !showStats;
        if (showStats) {
            showNotes = false;
            renderNotesQueue();
        }
        renderStats();
    });
    settingsBtn.addEventListener("click", () => {
        showSettings = !showSettings;
        renderSettings();
    });
    settingsEl.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        if (target.closest("#syfe-srs-set-save")) {
            const oldSettings = {...state.settings, flashcardTags: [...state.settings.flashcardTags], flashcardTagsToIgnore: [...state.settings.flashcardTagsToIgnore], clozePatterns: [...state.settings.clozePatterns], tagsToReview: [...state.settings.tagsToReview], noteTagsToIgnore: [...state.settings.noteTagsToIgnore], ignoreFolders: [...state.settings.ignoreFolders], noteFoldersToIgnore: [...state.settings.noteFoldersToIgnore]};
            const next = collectSettingsForm(settingsEl);
            state.settings = next;
            void saveState(plugin as any);
            scheduleReviewReminders(plugin);
            showSettings = false;
            renderSettings();
            refreshHint();
            if (settingsNeedRescan(oldSettings, next)) {
                void scan();
            } else {
                buildQueue();
            }
            showMessage("间隔重复设置已保存", 2000);
        } else if (target.closest("#syfe-srs-set-default")) {
            state.settings = {...DEFAULT_SETTINGS, flashcardTags: [...DEFAULT_SETTINGS.flashcardTags], flashcardTagsToIgnore: [...DEFAULT_SETTINGS.flashcardTagsToIgnore], clozePatterns: [...DEFAULT_SETTINGS.clozePatterns], tagsToReview: [...DEFAULT_SETTINGS.tagsToReview], noteTagsToIgnore: [...DEFAULT_SETTINGS.noteTagsToIgnore], ignoreFolders: [...DEFAULT_SETTINGS.ignoreFolders], noteFoldersToIgnore: [...DEFAULT_SETTINGS.noteFoldersToIgnore]};
            void saveState(plugin as any);
            scheduleReviewReminders(plugin);
            renderSettingsHtml(settingsEl);
            refreshHint();
            buildQueue();
            showMessage("已恢复默认设置", 2000);
        } else if (target.closest("#syfe-srs-set-clearall")) {
            const btn = target.closest("#syfe-srs-set-clearall") as HTMLButtonElement;
            if (btn.dataset.confirm !== "1") {
                btn.dataset.confirm = "1";
                btn.textContent = "确认清空全部进度？";
                btn.classList.add("syfe-srs__danger");
                return;
            }
            resetAllProgress();
            lastUndo = null;
            void saveState(plugin as any);
            showSettings = false;
            renderSettings();
            buildQueue();
            showMessage("已清空全部复习进度（卡片与笔记内容保留）", 3000);
        }
    });
    (dialog.element.querySelector("#syfe-srs-scan") as HTMLButtonElement).addEventListener("click", () => void scan());
    dialog.element.addEventListener("keydown", (e) => {
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
        const key = e.key.toLowerCase();
        if (e.code === "Space" || e.key === " ") {
            if (!revealed && current && !editing) {
                e.preventDefault();
                revealed = true;
                render();
            }
        } else if (revealed && current && !editing && ["1", "2", "3", "4"].includes(key)) {
            e.preventDefault();
            grade((["again", "hard", "good", "easy"] as const)[Number(key) - 1]);
        } else if (key === "u") {
            e.preventDefault();
            undo();
        } else if (key === "s") {
            e.preventDefault();
            skip();
        } else if (key === "p") {
            e.preventDefault();
            postpone();
        } else if (key === "r") {
            e.preventDefault();
            resetCurrent();
        } else if (key === "e") {
            if (current && !editing) {
                e.preventDefault();
                editing = true;
                deleteArmed = false;
                render();
            }
        } else if (key === "n") {
            e.preventDefault();
            openNextNoteLocal();
        }
    });
    renderDeckOptions();
    renderStats();
    if (showSettings) renderSettings();
    if (showNotes) renderNotesQueue();
    render();
    if (showSettings) renderSettings();
    void scan();
}