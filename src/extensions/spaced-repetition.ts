// 间隔重复（Spaced Repetition）：从 Obsidian spaced-repetition 模块迁移的核心复习流程。
// - 扫描挂载根下 Markdown 里的 #flashcard 卡片；
// - 支持 `问题::答案 #flashcard` 与带 #flashcard 的多行块（用 ? / --- / :: 分隔问答）；
// - 用简化 SM-2 调度（Again / Hard / Good / Easy），数据保存在 srs.json。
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
}

interface SrsState {
    cards: SrsCard[];
    lastScan: number;
}

const STORAGE_KEY = "srs.json";
let state: SrsState = {cards: [], lastScan: 0};

function hashId(input: string): string {
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}

export async function initSpacedRepetition(plugin: Plugin): Promise<void> {
    state = {cards: [], lastScan: 0};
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
                }));
            }
            state.lastScan = Number(parsed?.lastScan) || 0;
        }
    } catch (e) {
        console.warn("[syfe-srs] 读取复习数据失败:", e);
        state = {cards: [], lastScan: 0};
    }
}

async function saveState(plugin: Plugin): Promise<void> {
    await plugin.saveData(STORAGE_KEY, JSON.stringify(state));
}

function makeCard(path: string, question: string, answer: string): SrsCard {
    const q = question.trim();
    const a = answer.trim();
    return {
        id: hashId(path + "\n" + q + "\n" + a),
        path,
        question: q,
        answer: a,
        due: Date.now(),
        interval: 0,
        ease: 2.5,
        reps: 0,
        lapses: 0,
        updatedAt: Date.now(),
    };
}

function parseCards(content: string, path: string): SrsCard[] {
    const lines = content.split(/\r?\n/);
    const cards: SrsCard[] = [];
    const seen = new Set<string>();
    const add = (q: string, a: string) => {
        if (!q.trim() || !a.trim()) return;
        const card = makeCard(path, q, a);
        if (seen.has(card.id)) return;
        seen.add(card.id);
        cards.push(card);
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!/#flashcard\b/i.test(line)) continue;
        const tagless = line.replace(/#flashcard\b/ig, "").trim();
        // 1) 单行：问题::答案 #flashcard
        const inline = /^(.*?)\s*::\s*(.+)$/.exec(tagless);
        if (inline) {
            add(inline[1], inline[2]);
            continue;
        }
        // 2) 多行块：从 #flashcard 行到空行/下一个 #flashcard；问答用 ? / --- / :: 行分隔
        const body: string[] = [];
        if (tagless) body.push(tagless);
        let j = i + 1;
        while (j < lines.length && lines[j].trim() && !/#flashcard\b/i.test(lines[j])) {
            body.push(lines[j]);
            j++;
        }
        i = j - 1;
        if (body.length < 2) continue;
        let split = body.findIndex(l => /^\s*(?:\?|---|:::?)\s*$/.test(l));
        if (split < 0) split = 1;
        const q = body.slice(0, split).join("\n");
        const a = body.slice(split + 1).join("\n");
        add(q, a);
    }
    return cards;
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
                return {path: f.path, ok: true, cards: parseCards(content, f.path)};
            } catch {
                return {path: f.path, ok: false, cards: [] as SrsCard[]};
            }
        }));
        for (const result of results) {
            // 成功读到的文件都算“已扫描”：原来有卡片、现在删掉卡片的文件也要清掉旧记录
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
    const next: SrsCard[] = [];
    // 扫描到的文件里已经删掉的卡片丢弃；没扫描到的文件保留原卡片（可能是配额/临时读取失败）
    for (const old of state.cards) {
        if (scanned.has(old.path)) continue;
        next.push(old);
    }
    for (const card of cards) {
        const old = existing.get(card.id);
        next.push(old ? {...old, path: card.path, question: card.question, answer: card.answer} : card);
    }
    state.cards = next;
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

export function openSpacedRepetitionDialog(plugin: Plugin): void {
    let queue: SrsCard[] = [];
    let current: SrsCard | null = null;
    let revealed = false;
    const dialog = new Dialog({
        title: "间隔重复",
        content: `<div class="b3-dialog__content syfe-srs">
            <div class="syfe-srs__bar">
                <button class="b3-button b3-button--outline" id="syfe-srs-scan">扫描卡片</button>
                <span class="syfe-srs__status" id="syfe-srs-status">准备扫描…</span>
            </div>
            <div class="syfe-srs__card" id="syfe-srs-card"></div>
            <div class="syfe-srs__actions" id="syfe-srs-actions">
                <button class="b3-button b3-button--text" id="syfe-srs-reveal">显示答案</button>
                <button class="b3-button b3-button--outline syfe-srs__again" data-grade="again" disabled>重来</button>
                <button class="b3-button b3-button--outline" data-grade="hard" disabled>困难</button>
                <button class="b3-button b3-button--outline" data-grade="good" disabled>良好</button>
                <button class="b3-button b3-button--outline" data-grade="easy" disabled>简单</button>
            </div>
        </div>`,
        width: "760px",
        height: "560px",
    });
    const cardEl = dialog.element.querySelector("#syfe-srs-card") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-srs-status") as HTMLElement;
    const revealBtn = dialog.element.querySelector("#syfe-srs-reveal") as HTMLButtonElement;
    const gradeBtns = Array.from(dialog.element.querySelectorAll("[data-grade]")) as HTMLButtonElement[];

    const render = () => {
        if (!current) {
            cardEl.innerHTML = `<div class="syfe-srs__empty">这一轮没有到期卡片。点「扫描卡片」重新读取 #flashcard。</div>`;
            revealBtn.disabled = true;
            for (const b of gradeBtns) b.disabled = true;
            return;
        }
        cardEl.innerHTML = `<div class="syfe-srs__q">${esc(current.question).replace(/\n/g, "<br>")}</div>` +
            (revealed ? `<div class="syfe-srs__a">${esc(current.answer).replace(/\n/g, "<br>")}</div>` : "");
        revealBtn.disabled = revealed;
        for (const b of gradeBtns) b.disabled = !revealed;
    };
    const nextCard = () => {
        const now = Date.now();
        queue = queue.filter(c => state.cards.some(x => x.id === c.id));
        current = queue.find(c => c.due <= now) || null;
        revealed = false;
        const due = state.cards.filter(c => c.due <= now).length;
        statusEl.textContent = current
            ? `本轮剩余 ${queue.filter(c => c.due <= now).length} 张 · 全库到期 ${due} / ${state.cards.length}`
            : `没有到期卡片 · 全库 ${state.cards.length} 张`;
        render();
    };
    const scan = async () => {
        statusEl.textContent = "扫描挂载根…";
        try {
            const result = await refreshSpacedRepetition(plugin as any);
            queue = state.cards.filter(c => c.due <= Date.now()).sort((a, b) => a.due - b.due);
            current = null;
            nextCard();
            statusEl.textContent = `共 ${result.total} 张，到期 ${result.due} 张`;
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 4000, "error");
        }
    };
    revealBtn.addEventListener("click", () => {
        revealed = true;
        render();
    });
    for (const btn of gradeBtns) {
        btn.addEventListener("click", () => {
            if (!current || !revealed) return;
            const grade = btn.dataset.grade as "again" | "hard" | "good" | "easy";
            schedule(current, grade);
            queue = queue.filter(c => c.id !== current!.id);
            void saveState(plugin as any).then(() => {
                nextCard();
            });
        });
    }
    (dialog.element.querySelector("#syfe-srs-scan") as HTMLButtonElement).addEventListener("click", () => void scan());
    render();
    void scan();
}
