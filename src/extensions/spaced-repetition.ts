// 间隔重复（Spaced Repetition）：从 Obsidian spaced-repetition 模块按功能迁移。
// - 卡片语法：`问题::答案 #flashcards`、`问题:::答案`（双向）、多行块 `? / ?? / --- / :::`；
// - cloze 挖空（`==...==`、`**...**`、`{{...}}`）、标题上下文、层级牌组 `#flashcards/子牌组`；
// - 笔记复习队列 `#review`、Cram 自由复习（不改变排期）、按牌组筛选、今日/连续/近 7 天统计；
// - 简化 SM-2 调度（Again / Hard / Good / Easy），数据保存在 srs.json，向后兼容旧数据。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {readTextFile} from "../api/file";
import {walkFiles, collectScanRoots} from "../utils/wikilink";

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
    direction: "forward" | "reverse" | "note";
}

interface DayStats {
    again: number;
    hard: number;
    good: number;
    easy: number;
}

interface SrsState {
    cards: SrsCard[];
    lastScan: number;
    reviewsByDay: Record<string, DayStats>;
}

const STORAGE_KEY = "srs.json";
const DEFAULT_DECK = "flashcards";
let state: SrsState = {cards: [], lastScan: 0, reviewsByDay: {}};

function hashId(input: string): string {
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}

function normDay(ts: number): string {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function emptyDay(): DayStats {
    return {again: 0, hard: 0, good: 0, easy: 0};
}

export async function initSpacedRepetition(plugin: Plugin): Promise<void> {
    state = {cards: [], lastScan: 0, reviewsByDay: {}};
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        if (raw) {
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed?.cards)) {
                state.cards = parsed.cards.filter((c: any) => c && typeof c.id === "string").map((c: any) => ({
                    id: c.id,
                    path: String(c.path || ""),
                    question: String(c.question || ""),
                    answer: String(c.answer || ""),
                    due: Number(c.due) || Date.now(),
                    interval: Number(c.interval) || 0,
                    ease: Number(c.ease) || 2.5,
                    reps: Number(c.reps) || 0,
                    lapses: Number(c.lapses) || 0,
                    updatedAt: Number(c.updatedAt) || Date.now(),
                    deck: String(c.deck || DEFAULT_DECK),
                    context: String(c.context || ""),
                    direction: c.direction === "reverse" ? "reverse" : c.direction === "note" ? "note" : "forward",
                }));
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
        }
    } catch (e) {
        console.warn("[syfe-srs] 读取复习数据失败:", e);
        state = {cards: [], lastScan: 0, reviewsByDay: {}};
    }
}

async function saveState(plugin: Plugin): Promise<void> {
    await plugin.saveData(STORAGE_KEY, JSON.stringify(state));
}

function makeCard(
    path: string,
    question: string,
    answer: string,
    opts: {deck?: string; context?: string; direction?: SrsCard["direction"]; idPrefix?: string} = {},
): SrsCard {
    const q = question.trim();
    const a = answer.trim();
    const idKey = opts.idPrefix ? `${opts.idPrefix}\n${path}\n${q}\n${a}` : `${path}\n${q}\n${a}`;
    return {
        id: hashId(idKey),
        path,
        question: q,
        answer: a,
        due: Date.now(),
        interval: 0,
        ease: 2.5,
        reps: 0,
        lapses: 0,
        updatedAt: Date.now(),
        deck: String(opts.deck || DEFAULT_DECK).trim() || DEFAULT_DECK,
        context: String(opts.context || "").trim(),
        direction: opts.direction || "forward",
    };
}

const FLASHCARD_TAG_RE = /#flashcards?(?:\/[^\s#.,;:!?，。；：！？()（）[\]【】]+)?/i;
const CLOZE_TEST_RE = /\{\{[^{}\n]+\}\}|==[^=\n]+==|\*\*[^*\n]+\*\*/;

function stripCardTag(line: string): {text: string; tag: string} {
    const m = FLASHCARD_TAG_RE.exec(line);
    if (!m) return {text: line.trim(), tag: ""};
    const tag = (m[0] || "").toLowerCase();
    const text = (line.slice(0, m.index) + line.slice(m.index + m[0].length)).trim();
    return {text, tag};
}

function deckFromTag(tag: string, fallbackDeck: string): string {
    const raw = String(tag || "").replace(/^#/, "").trim();
    if (!raw) return fallbackDeck;
    const slash = raw.indexOf("/");
    if (slash >= 0) {
        const sub = raw.slice(slash + 1).replace(/\/+$/, "");
        if (sub) return `${raw.slice(0, slash).toLowerCase()}/${sub}`;
    }
    return fallbackDeck;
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

function expandClozes(text: string): {question: string; answer: string}[] {
    const out: {question: string; answer: string}[] = [];
    const re = /\{\{([^{}\n]+)\}\}|==([^=\n]+)==|\*\*([^*\n]+)\*\*/g;
    const matches = Array.from(text.matchAll(re));
    if (!matches.length) return out;
    const seen = new Set<string>();
    for (const m of matches) {
        const inner = m[1] || m[2] || m[3] || "";
        if (!inner.trim()) continue;
        const question = text.slice(0, m.index) + "[...]" + text.slice((m.index || 0) + m[0].length);
        if (seen.has(question + "\n" + inner)) continue;
        seen.add(question + "\n" + inner);
        out.push({question, answer: inner});
    }
    return out;
}

function parseCards(content: string, path: string): SrsCard[] {
    const {body, fmDeck} = parseFrontmatter(content);
    const lines = body.split(/\r?\n/);
    const cards: SrsCard[] = [];
    const seen = new Set<string>();
    let heading = "";
    const fallbackDeck = fmDeck || DEFAULT_DECK;
    const add = (
        q: string,
        a: string,
        deck: string,
        context: string,
        direction: SrsCard["direction"] = "forward",
        idPrefix = "",
    ) => {
        if (!q.trim() || !a.trim()) return;
        const card = makeCard(path, q, a, {deck, context, direction, idPrefix});
        if (seen.has(card.id)) return;
        seen.add(card.id);
        cards.push(card);
    };
    const addBidirectional = (q: string, a: string, deck: string, context: string) => {
        add(q, a, deck, context, "forward");
        add(a, q, deck, context, "reverse", "rev");
    };
    const addCloze = (text: string, deck: string, context: string) => {
        for (const item of expandClozes(text)) {
            add(item.question, item.answer, deck, context, "forward", "cloze");
        }
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const headingMatch = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
        if (headingMatch) heading = headingMatch[2].trim();
        if (!FLASHCARD_TAG_RE.test(line)) continue;
        const stripped = stripCardTag(line);
        const tagless = stripped.text.replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/, "").trim();
        const tag = stripped.tag;
        const deck = deckFromTag(tag, fallbackDeck);
        // 0) cloze：行内含挖空标记（== / ** / {{}}）
        if (CLOZE_TEST_RE.test(tagless)) {
            if (expandClozes(tagless).length) {
                addCloze(tagless, deck, heading);
                continue;
            }
        }
        // 1) 单行：问题::答案 或 问题:::答案（双向）
        const biInline = /^(.*?)\s*:::\s*(.+)$/.exec(tagless);
        if (biInline) {
            addBidirectional(biInline[1], biInline[2], deck, heading);
            continue;
        }
        const inline = /^(.*?)\s*::\s*(.+)$/.exec(tagless);
        if (inline) {
            add(inline[1], inline[2], deck, heading);
            continue;
        }
        // 2) 多行块：从 #flashcard 行到空行/下一个 #flashcard；问答用 ? / ?? / --- / :: / ::: 行分隔
        const block: string[] = [];
        if (tagless) block.push(tagless);
        let j = i + 1;
        while (j < lines.length && lines[j].trim() && !FLASHCARD_TAG_RE.test(lines[j])) {
            block.push(lines[j]);
            j++;
        }
        i = j - 1;
        if (block.length < 2) continue;
        let split = block.findIndex(l => /^\s*(?:\?\?|\?|---|:::|::)\s*$/.test(l));
        if (split < 0) split = 1;
        const marker = split >= 0 ? block[split].trim() : "";
        const q = block.slice(0, split).join("\n");
        const a = block.slice(split + 1).join("\n");
        if (marker === "??" || marker === ":::") addBidirectional(q, a, deck, heading);
        else add(q, a, deck, heading);
    }
    return cards;
}

function parseNoteReviewCard(content: string, path: string): SrsCard | null {
    const {body, fmDeck, reviewFlag} = parseFrontmatter(content);
    const hasReviewTag = /(^|\s)#review(?:\/[^\s#.,;:!?，。；：！？()（）[\]【】]+)?\b/i.test(body);
    if (!reviewFlag && !hasReviewTag) return null;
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
    const deck = fmDeck || "笔记复习";
    const card = makeCard(path, title, answer, {deck, context: "笔记复习", direction: "note", idPrefix: "note"});
    return card;
}

async function scanCards(): Promise<{cards: SrsCard[]; scannedPaths: Set<string>}> {
    const roots = collectScanRoots();
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    for (const root of roots) {
        await walkFiles(root, files, {exts: new Set([".md"]), maxBytes: 2 * 1024 * 1024, maxFiles: 5000, maxDirs: 8000});
    }
    const scannedPaths = new Set<string>();
    const cards: SrsCard[] = [];
    const BATCH = 16;
    for (let i = 0; i < files.length; i += BATCH) {
        const batch = files.slice(i, i + BATCH);
        const results = await Promise.all(batch.map(async f => {
            try {
                const content = await readTextFile(f.path);
                const flash = parseCards(content, f.path);
                const noteCard = parseNoteReviewCard(content, f.path);
                return {path: f.path, ok: true, cards: noteCard ? [...flash, noteCard] : flash};
            } catch {
                return {path: f.path, ok: false, cards: [] as SrsCard[]};
            }
        }));
        for (const result of results) {
            if (result.ok) scannedPaths.add(result.path);
            cards.push(...result.cards);
        }
    }
    return {cards, scannedPaths};
}

export async function refreshSpacedRepetition(plugin: Plugin): Promise<{total: number; due: number}> {
    const {cards, scannedPaths} = await scanCards();
    const existing = new Map(state.cards.map(c => [c.id, c]));
    const scanned = new Set(scannedPaths);
    const next = new Map<string, SrsCard>();
    // 扫描到的文件里已经删掉的卡片丢弃；没扫描到的文件保留原卡片（可能是配额/临时读取失败）
    for (const old of state.cards) {
        if (scanned.has(old.path)) continue;
        next.set(old.id, old);
    }
    for (const card of cards) {
        const old = existing.get(card.id) || next.get(card.id);
        next.set(card.id, old ? {
            ...old,
            path: card.path,
            question: card.question,
            answer: card.answer,
            deck: card.deck || old.deck || DEFAULT_DECK,
            context: card.context || old.context || "",
            direction: card.direction || old.direction || "forward",
        } : card);
    }
    // 扫描根可能重叠(如父目录与子目录同时挂载)，按 id 去重后写回
    state.cards = Array.from(next.values());
    state.lastScan = Date.now();
    await saveState(plugin);
    const now = Date.now();
    return {total: state.cards.length, due: state.cards.filter(c => c.due <= now).length};
}

function schedule(card: SrsCard, grade: "again" | "hard" | "good" | "easy"): void {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    if (grade === "again") {
        card.lapses++;
        card.reps = 0;
        card.interval = 0;
        card.ease = Math.max(1.3, card.ease - 0.2);
        card.due = now + 10 * 60 * 1000;
    } else if (grade === "hard") {
        card.interval = Math.max(1, (card.interval || 1) * 1.2);
        card.ease = Math.max(1.3, card.ease - 0.15);
        card.due = now + card.interval * day;
    } else if (grade === "good") {
        card.interval = card.reps === 0 ? 1 : Math.max(1, card.interval * card.ease);
        card.reps++;
        card.due = now + card.interval * day;
    } else {
        card.interval = card.reps === 0 ? 4 : Math.max(1, card.interval * card.ease * 1.3);
        card.reps++;
        card.ease += 0.15;
        card.due = now + card.interval * day;
    }
    card.updatedAt = now;
}

function fmtDue(ts: number): string {
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return "今天 " + d.toTimeString().slice(0, 5);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${d.toTimeString().slice(0, 5)}`;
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
    const today = state.reviewsByDay[normDay(Date.now())] || emptyDay();
    const todayTotal = today.again + today.hard + today.good + today.easy;
    const deckMap = new Map<string, {total: number; due: number}>();
    const now = Date.now();
    for (const c of state.cards) {
        const deck = c.deck || DEFAULT_DECK;
        const item = deckMap.get(deck) || {total: 0, due: 0};
        item.total++;
        if (c.due <= now) item.due++;
        deckMap.set(deck, item);
    }
    const deckRows = Array.from(deckMap.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-CN")).map(([deck, info]) =>
        `<div class="syfe-srs__statrow"><span>${esc(deck)}</span><span>到期 ${info.due} / 共 ${info.total}</span></div>`
    ).join("");
    const days: string[] = [];
    for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const key = normDay(d.getTime());
        const st = state.reviewsByDay[key] || emptyDay();
        const n = st.again + st.hard + st.good + st.easy;
        days.push(`<div class="syfe-srs__day" title="${key}：重来 ${st.again} / 困难 ${st.hard} / 良好 ${st.good} / 简单 ${st.easy}">
            <span class="syfe-srs__daybar" style="height:${Math.min(42, 4 + n * 6)}px"></span>
            <span class="syfe-srs__daylabel">${key.slice(5)}</span>
            <span class="syfe-srs__daynum">${n || ""}</span>
        </div>`);
    }
    return `<div class="syfe-srs__statsgrid">
        <div class="syfe-srs__statcard"><b>${state.cards.length}</b><span>卡片总数</span></div>
        <div class="syfe-srs__statcard"><b>${state.cards.filter(c => c.due <= now).length}</b><span>当前到期</span></div>
        <div class="syfe-srs__statcard"><b>${todayTotal}</b><span>今日复习</span></div>
        <div class="syfe-srs__statcard"><b>${streakDays()}</b><span>连续天数</span></div>
    </div>
    <div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">牌组</div>${deckRows || `<div class="syfe-srs__dim">暂无卡片</div>`}</div>
    <div class="syfe-srs__statblock"><div class="syfe-srs__statlabel">近 7 天复习</div><div class="syfe-srs__days">${days.join("")}</div></div>
    <div class="syfe-srs__dim">今日分布：重来 ${today.again} · 困难 ${today.hard} · 良好 ${today.good} · 简单 ${today.easy}</div>`;
}

export function openSpacedRepetitionDialog(plugin: Plugin): void {
    let queue: SrsCard[] = [];
    let current: SrsCard | null = null;
    let revealed = false;
    let activeDeck = "__all";
    let cram = false;
    let showStats = false;
    const dialog = new Dialog({
        title: "间隔重复",
        content: `<div class="b3-dialog__content syfe-srs">
            <div class="syfe-srs__bar">
                <button class="b3-button b3-button--outline" id="syfe-srs-scan">扫描卡片</button>
                <select class="b3-select syfe-srs__deck" id="syfe-srs-deck" title="按牌组筛选"><option value="__all">全部牌组</option></select>
                <label class="syfe-srs__cram" title="忽略到期时间，自由复习所选牌组，不改变排期"><input type="checkbox" id="syfe-srs-cram"> Cram 自由复习</label>
                <button class="b3-button b3-button--outline" id="syfe-srs-statsbtn">统计</button>
                <span class="syfe-srs__status" id="syfe-srs-status">准备扫描…</span>
            </div>
            <div class="syfe-srs__panel" id="syfe-srs-stats" hidden></div>
            <div class="syfe-srs__card" id="syfe-srs-card"></div>
            <div class="syfe-srs__hint" id="syfe-srs-hint">空格显示答案 · 1 重来 · 2 困难 · 3 良好 · 4 简单</div>
            <div class="syfe-srs__actions" id="syfe-srs-actions">
                <button class="b3-button b3-button--text" id="syfe-srs-reveal">显示答案</button>
                <button class="b3-button b3-button--outline syfe-srs__again" data-grade="again" disabled>重来</button>
                <button class="b3-button b3-button--outline" data-grade="hard" disabled>困难</button>
                <button class="b3-button b3-button--outline" data-grade="good" disabled>良好</button>
                <button class="b3-button b3-button--outline" data-grade="easy" disabled>简单</button>
            </div>
        </div>`,
        width: "780px",
        height: "620px",
    });
    const cardEl = dialog.element.querySelector("#syfe-srs-card") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-srs-status") as HTMLElement;
    const revealBtn = dialog.element.querySelector("#syfe-srs-reveal") as HTMLButtonElement;
    const gradeBtns = Array.from(dialog.element.querySelectorAll("[data-grade]")) as HTMLButtonElement[];
    const deckSelect = dialog.element.querySelector("#syfe-srs-deck") as HTMLSelectElement;
    const cramInput = dialog.element.querySelector("#syfe-srs-cram") as HTMLInputElement;
    const statsBtn = dialog.element.querySelector("#syfe-srs-statsbtn") as HTMLButtonElement;
    const statsEl = dialog.element.querySelector("#syfe-srs-stats") as HTMLElement;
    const hintEl = dialog.element.querySelector("#syfe-srs-hint") as HTMLElement;

    const renderDeckOptions = () => {
        const now = Date.now();
        const map = new Map<string, {total: number; due: number}>();
        for (const c of state.cards) {
            const deck = c.deck || DEFAULT_DECK;
            const item = map.get(deck) || {total: 0, due: 0};
            item.total++;
            if (c.due <= now) item.due++;
            map.set(deck, item);
        }
        const decks = Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-CN"));
        if (activeDeck !== "__all" && !map.has(activeDeck)) activeDeck = "__all";
        deckSelect.innerHTML = `<option value="__all">全部牌组 (${state.cards.length})</option>` +
            decks.map(([deck, info]) => `<option value="${esc(deck)}">${esc(deck)} (到期 ${info.due} / ${info.total})</option>`).join("");
        deckSelect.value = activeDeck;
    };

    const renderStats = () => {
        statsEl.hidden = !showStats;
        statsBtn.classList.toggle("is-active", showStats);
        if (showStats) statsEl.innerHTML = renderStatsHtml();
    };

    const render = () => {
        if (!current) {
            const now = Date.now();
            const deckPool = state.cards.filter(c => activeDeck === "__all" || c.deck === activeDeck);
            const due = deckPool.filter(c => c.due <= now).length;
            cardEl.innerHTML = `<div class="syfe-srs__empty">${cram
                ? `所选牌组没有卡片。点「扫描卡片」重新读取 #flashcards / #review。`
                : `这一轮没有到期卡片（${esc(activeDeck === "__all" ? "全部牌组" : activeDeck)} 到期 ${due} / 共 ${deckPool.length}）。<br>可切换牌组、勾选「Cram 自由复习」，或点「扫描卡片」重新读取。`}</div>`;
            revealBtn.disabled = true;
            for (const b of gradeBtns) b.disabled = true;
            return;
        }
        const kindBadge = current.direction === "reverse" ? `<span class="syfe-srs__badge">反向</span>`
            : current.direction === "note" ? `<span class="syfe-srs__badge">笔记</span>` : "";
        cardEl.innerHTML = `<div class="syfe-srs__meta"><span class="syfe-srs__deckbadge">${esc(current.deck || DEFAULT_DECK)}</span>${kindBadge}
            <span class="syfe-srs__due">${cram ? "Cram · 不改排期" : `到期 ${esc(fmtDue(current.due))}`}</span></div>` +
            (current.context ? `<div class="syfe-srs__context">${esc(current.context)}</div>` : "") +
            `<div class="syfe-srs__q">${esc(current.question).replace(/\n/g, "<br>")}</div>` +
            (revealed ? `<div class="syfe-srs__a">${esc(current.answer).replace(/\n/g, "<br>")}</div>` : "");
        revealBtn.disabled = revealed;
        for (const b of gradeBtns) b.disabled = !revealed;
    };

    const buildQueue = () => {
        const now = Date.now();
        const pool = state.cards.filter(c => activeDeck === "__all" || c.deck === activeDeck);
        if (cram) {
            queue = [...pool].sort(() => Math.random() - 0.5);
        } else {
            queue = pool.filter(c => c.due <= now).sort((a, b) => a.due - b.due);
        }
        current = null;
        nextCard();
    };

    const nextCard = () => {
        const now = Date.now();
        queue = queue.filter(c => state.cards.some(x => x.id === c.id));
        current = cram
            ? (queue[0] || null)
            : (queue.find(c => c.due <= now) || null);
        revealed = false;
        const pool = state.cards.filter(c => activeDeck === "__all" || c.deck === activeDeck);
        const due = pool.filter(c => c.due <= now).length;
        statusEl.textContent = current
            ? `${cram ? "Cram " : ""}本轮剩余 ${queue.length} 张 · 所选到期 ${due} / ${pool.length} · 全库 ${state.cards.length}`
            : `${cram ? "Cram 无卡片" : "没有到期卡片"} · 所选 ${pool.length} 张 · 全库 ${state.cards.length} 张`;
        renderDeckOptions();
        renderStats();
        render();
    };

    const scan = async () => {
        statusEl.textContent = "扫描挂载根…";
        try {
            const result = await refreshSpacedRepetition(plugin as any);
            buildQueue();
            statusEl.textContent = `共 ${result.total} 张，到期 ${result.due} 张 · ${statusEl.textContent}`;
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 4000, "error");
        }
    };

    const grade = (g: "again" | "hard" | "good" | "easy") => {
        if (!current || !revealed) return;
        const card = current;
        if (!cram) {
            schedule(card, g);
            const key = normDay(Date.now());
            const st = state.reviewsByDay[key] || (state.reviewsByDay[key] = emptyDay());
            st[g]++;
            void saveState(plugin as any).then(() => {
                queue = queue.filter(c => c.id !== card.id);
                nextCard();
            });
        } else {
            queue = queue.filter(c => c.id !== card.id);
            nextCard();
        }
    };

    revealBtn.addEventListener("click", () => {
        revealed = true;
        render();
    });
    for (const btn of gradeBtns) {
        btn.addEventListener("click", () => grade(btn.dataset.grade as "again" | "hard" | "good" | "easy"));
    }
    deckSelect.addEventListener("change", () => {
        activeDeck = deckSelect.value || "__all";
        buildQueue();
    });
    cramInput.addEventListener("change", () => {
        cram = cramInput.checked;
        hintEl.textContent = cram
            ? "Cram 模式：浏览所选牌组全部卡片，评分只移到下一张、不写入排期 · 空格显示答案 · 1-4 评分"
            : "空格显示答案 · 1 重来 · 2 困难 · 3 良好 · 4 简单";
        buildQueue();
    });
    statsBtn.addEventListener("click", () => {
        showStats = !showStats;
        renderStats();
    });
    (dialog.element.querySelector("#syfe-srs-scan") as HTMLButtonElement).addEventListener("click", () => void scan());
    dialog.element.addEventListener("keydown", (e) => {
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
        if (e.code === "Space" || e.key === " ") {
            if (!revealed && current) {
                e.preventDefault();
                revealed = true;
                render();
            }
        } else if (revealed && current && ["1", "2", "3", "4"].includes(e.key)) {
            e.preventDefault();
            grade((["again", "hard", "good", "easy"] as const)[Number(e.key) - 1]);
        }
    });
    render();
    void scan();
}