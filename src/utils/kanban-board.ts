// Kanban 看板（Obsidian kanban 插件的按功能整合）。
//
// 直接读写 kanban-plugin 的 Markdown 看板文件格式：
//   ---
//   kanban-plugin: board
//   ---
//   ## 待办
//   - [ ] 卡片
//   ## 已完成
//   **Complete**
//   - [x] 已完成的卡片
//   %% kanban:settings ... %%
//
// 不引入独立看板文件：未知行、卡片缩进子行、frontmatter 与 settings 块原样保留。

export type KanbanRawItem = {kind: "raw"; text: string};

export interface KanbanCard {
    text: string;
    done: boolean;
    sublines: string[];
}

export type KanbanListItem = KanbanCardItem | KanbanRawItem;

export interface KanbanCardItem {
    kind: "card";
    card: KanbanCard;
}

export interface KanbanLane {
    title: string;
    items: KanbanListItem[];
}

export interface KanbanBoard {
    frontmatter: string;
    hasKanbanFrontmatter: boolean;
    preamble: string[];
    lanes: KanbanLane[];
    trailing: string;
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const LANE_RE = /^##\s+(.+?)\s*#*\s*$/;
const CARD_RE = /^(\s*)([-*+]|\d+[.)])\s+\[([ xX])\]\s?(.*)$/;
const COMPLETE_RE = /^\s*\*\*complete\*\*\s*$/i;

export function isKanbanMarkdown(text: string): boolean {
    const m = FRONTMATTER_RE.exec(String(text ?? "").replace(/\r\n?/g, "\n"));
    return !!m && /^kanban-plugin\s*:/m.test(m[1]);
}

export function parseKanbanBoard(input: string): KanbanBoard {
    const text = String(input ?? "").replace(/\r\n?/g, "\n");
    let frontmatter = "";
    let hasKanbanFrontmatter = false;
    let rest = text;
    const fm = FRONTMATTER_RE.exec(text);
    if (fm) {
        frontmatter = fm[0].replace(/\n$/, "");
        hasKanbanFrontmatter = /^kanban-plugin\s*:/m.test(fm[1]);
        rest = text.slice(fm[0].length);
    }

    // 尾部 %% kanban:settings ... %% 原样保留
    let trailing = "";
    const lines = rest.split("\n");
    let settingsStart = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (/^%%\s*kanban:settings\b/.test(lines[i])) {
            settingsStart = i;
            break;
        }
    }
    if (settingsStart >= 0) {
        const tail = lines.slice(settingsStart).join("\n");
        if (/%%\s*$/.test(tail.trim())) {
            trailing = tail.replace(/\s+$/, "");
            lines.length = settingsStart;
            while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
        }
    }

    const preamble: string[] = [];
    const lanes: KanbanLane[] = [];
    let currentLane: KanbanLane | null = null;
    let currentCard: KanbanCard | null = null;
    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        // 代码围栏内的内容保持原文整块保留，不解析成看板标题/卡片（Hearth #400）
        const fenceOpen = /^\s{0,3}(`{3,}|~{3,})/.exec(rawLine);
        if (fenceOpen) {
            const fenceChar = fenceOpen[1][0];
            const fenceLen = fenceOpen[1].length;
            const block: string[] = [rawLine.replace(/\s+$/, "")];
            while (++i < lines.length) {
                const nextLine = lines[i];
                block.push(nextLine.replace(/\s+$/, ""));
                const close = /^\s{0,3}(`{3,}|~{3,})[ \t]*$/.exec(nextLine);
                if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) break;
            }
            const blockText = block.join("\n");
            if (currentLane) currentLane.items.push({kind: "raw", text: blockText});
            else preamble.push(blockText);
            currentCard = null;
            continue;
        }
        const laneMatch = LANE_RE.exec(rawLine);
        if (laneMatch && !/^\s/.test(rawLine)) {
            currentLane = {title: laneMatch[1].trim(), items: []};
            lanes.push(currentLane);
            currentCard = null;
            continue;
        }
        if (!currentLane) {
            if (rawLine.trim()) preamble.push(rawLine);
            continue;
        }
        const cardMatch = CARD_RE.exec(rawLine);
        // 只把顶格 checkbox 当看板卡片；缩进更深的 checkbox 保留为上一张卡片的子行
        if (cardMatch && cardMatch[1].length <= 1) {
            const card: KanbanCard = {
                text: cardMatch[4].trim(),
                done: cardMatch[3].toLowerCase() === "x",
                sublines: [],
            };
            currentLane.items.push({kind: "card", card});
            currentCard = card;
            continue;
        }
        if (currentCard && /^\s+/.test(rawLine) && rawLine.trim()) {
            currentCard.sublines.push(rawLine);
            continue;
        }
        if (!rawLine.trim()) {
            // 空行只用于可读分隔，序列化时会重建
            continue;
        }
        currentLane.items.push({kind: "raw", text: rawLine.replace(/\s+$/, "")});
        currentCard = null;
    }

    return {frontmatter, hasKanbanFrontmatter, preamble, lanes, trailing};
}

function normalizeCard(card: KanbanCard): KanbanCard {
    return {
        text: String(card.text ?? "").replace(/\s+/g, " ").trim(),
        done: card.done === true,
        sublines: Array.isArray(card.sublines) ? card.sublines.map(x => String(x).replace(/\s+$/, "")) : [],
    };
}

export function serializeKanbanBoard(board: KanbanBoard): string {
    const fm = board.frontmatter
        ? board.frontmatter.replace(/\s+$/, "")
        : "---\nkanban-plugin: board\n---";
    const out: string[] = [fm];
    if (board.preamble.length) {
        out.push("", ...board.preamble);
    }
    for (const lane of board.lanes) {
        out.push("", `## ${String(lane.title || "").trim() || "未命名"}`, "");
        let prevWasRaw = false;
        for (let i = 0; i < lane.items.length; i++) {
            const item = lane.items[i];
            if (item.kind === "raw") {
                const text = String(item.text ?? "").replace(/\s+$/, "");
                if (out.length && out[out.length - 1] !== "") out.push("");
                out.push(text);
                if (i < lane.items.length - 1) out.push("");
                prevWasRaw = true;
                continue;
            }
            if (prevWasRaw && out.length && out[out.length - 1] !== "") out.push("");
            const card = normalizeCard(item.card);
            out.push(`- [${card.done ? "x" : " "}] ${card.text}`);
            if (card.sublines.length) out.push(...card.sublines);
            prevWasRaw = false;
        }
    }
    if (board.trailing.trim()) {
        if (out.length && out[out.length - 1] !== "") out.push("");
        out.push(board.trailing.replace(/\s+$/, ""));
    }
    return `${out.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
}

/** 确保文档带有 kanban-plugin frontmatter；已有则保留其余字段。 */
export function ensureKanbanBoard(input: string): KanbanBoard {
    const text = String(input ?? "").replace(/\r\n?/g, "\n");
    const board = parseKanbanBoard(text);
    if (!board.hasKanbanFrontmatter) {
        if (board.frontmatter) {
            const lines = board.frontmatter.split("\n");
            const close = lines[lines.length - 1];
            lines.splice(lines.length - 1, 0, "kanban-plugin: board");
            board.frontmatter = [...lines, close].join("\n");
        } else {
            board.frontmatter = "---\nkanban-plugin: board\n---";
        }
        board.hasKanbanFrontmatter = true;
    }
    return board;
}

export function countKanbanCards(board: KanbanBoard, done?: boolean): number {
    let n = 0;
    for (const lane of board.lanes) {
        for (const item of lane.items) {
            if (item.kind !== "card") continue;
            if (done === undefined || item.card.done === done) n++;
        }
    }
    return n;
}

/** 在指定泳道插入卡片；默认插在 **Complete** 标记之前，避免新卡片掉进已完成区。 */
export function insertKanbanCard(board: KanbanBoard, laneIndex: number, text: string, beforeItemIndex?: number): KanbanCardItem | null {
    const lane = board.lanes[laneIndex];
    const clean = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!lane || !clean) return null;
    const item: KanbanCardItem = {kind: "card", card: {text: clean, done: false, sublines: []}};
    let idx = beforeItemIndex;
    if (idx === undefined || idx < 0 || idx > lane.items.length) {
        const completeIdx = lane.items.findIndex(it => it.kind === "raw" && COMPLETE_RE.test(it.text));
        idx = completeIdx >= 0 ? completeIdx : lane.items.length;
    }
    lane.items.splice(idx, 0, item);
    return item;
}

/** 把全部已完成卡片移到 Archive 泳道（没有该泳道时创建）。 */
export function archiveDoneKanbanCards(board: KanbanBoard): number {
    let archive = board.lanes.find(l => /^(archive|归档)$/i.test(l.title.trim()));
    const moved: KanbanCardItem[] = [];
    for (const lane of board.lanes) {
        if (lane === archive) continue;
        const remain: KanbanListItem[] = [];
        for (const item of lane.items) {
            if (item.kind === "card" && item.card.done) moved.push(item);
            else remain.push(item);
        }
        lane.items = remain;
    }
    if (!moved.length) return 0;
    if (!archive) {
        archive = {title: "Archive", items: []};
        board.lanes.push(archive);
    }
    for (const item of moved) {
        if (!archive.items.includes(item)) archive.items.push(item);
    }
    return moved.length;
}