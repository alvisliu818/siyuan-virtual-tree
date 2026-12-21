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
    wipLimit?: number | null;
}

export interface KanbanBoard {
    frontmatter: string;
    hasKanbanFrontmatter: boolean;
    preamble: string[];
    lanes: KanbanLane[];
    trailing: string;
}

export interface KanbanMetadataKey {
    key: string;
    label?: string;
    hideLabel?: boolean;
}

export interface KanbanTagColor {
    tagKey: string;
    color: string;
    backgroundColor: string;
}

export interface KanbanDateColor {
    key: string;
    color: string;
    backgroundColor: string;
}

export interface KanbanBoardSettings {
    laneWidth: number;
    hideCardCount: boolean;
    showCheckboxes: boolean;
    newCardInsertionMethod: "append" | "prepend";
    dateTrigger: string;
    timeTrigger: string;
    dateFormat: string;
    timeFormat: string;
    dateDisplayFormat: string;
    dateTimeDisplayFormat: string;
    linkDatesToDailyNote: boolean;
    showRelativeDate: boolean;
    archiveWithDate: boolean;
    appendArchiveDate: boolean;
    archiveDateFormat: string;
    archiveDateSeparator: string;
    maxArchiveSize: number;
    newNoteFolder: string;
    newNoteTemplate: string;
    metadataKeys: KanbanMetadataKey[];
    moveDates: boolean;
    moveTags: boolean;
    tagColors: KanbanTagColor[];
    dateColors: KanbanDateColor[];
    collapsedLanes: boolean[];
    inlineMetadataPosition: "body" | "footer";
    fullListLaneWidth: boolean;
}

export const DEFAULT_KANBAN_SETTINGS: KanbanBoardSettings = {
    laneWidth: 272,
    hideCardCount: false,
    showCheckboxes: true,
    newCardInsertionMethod: "append",
    dateTrigger: "@",
    timeTrigger: "@@",
    dateFormat: "YYYY-MM-DD",
    timeFormat: "HH:mm",
    dateDisplayFormat: "YYYY-MM-DD",
    dateTimeDisplayFormat: "YYYY-MM-DD HH:mm",
    linkDatesToDailyNote: false,
    showRelativeDate: false,
    archiveWithDate: false,
    appendArchiveDate: false,
    archiveDateFormat: "YYYY-MM-DD",
    archiveDateSeparator: " ",
    maxArchiveSize: 0,
    newNoteFolder: "",
    newNoteTemplate: "",
    metadataKeys: [],
    moveDates: true,
    moveTags: true,
    tagColors: [],
    dateColors: [],
    collapsedLanes: [],
    inlineMetadataPosition: "body",
    fullListLaneWidth: false,
};

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const LANE_RE = /^##\s+(.+?)\s*#*\s*$/;
const CARD_RE = /^(\s*)([-*+]|\d+[.)])\s+\[([ xX])\]\s?(.*)$/;
export const KANBAN_COMPLETE_RE = /^\s*\*\*complete\*\*\s*$/i;
const THEMATIC_BREAK_RE = /^\s*(?:\*\s*){3,}\s*$/;

function escapeRegExp(value: string): string {
    return String(value ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 泳道标题后缀 `(N)` 即 Obsidian Kanban 的 WIP 上限。 */
export function parseKanbanLaneTitle(raw: string): {title: string; wipLimit: number | null} {
    const clean = String(raw ?? "").trim();
    const m = clean.match(/^(.*?)\s*\((\d+)\)$/);
    if (!m) return {title: clean, wipLimit: null};
    const limit = parseInt(m[2], 10);
    if (!Number.isFinite(limit) || limit <= 0) return {title: clean, wipLimit: null};
    return {title: (m[1] || clean).trim(), wipLimit: limit};
}

export function formatKanbanLaneTitle(title: string, wipLimit?: number | null): string {
    const clean = String(title ?? "").trim() || "未命名";
    const limit = Number(wipLimit);
    return Number.isFinite(limit) && limit > 0 ? `${clean} (${Math.round(limit)})` : clean;
}

export function isKanbanCompleteMarker(text: string): boolean {
    return KANBAN_COMPLETE_RE.test(String(text ?? ""));
}

export function isKanbanArchiveLane(lane: Pick<KanbanLane, "title">): boolean {
    return /^(archive|归档)$/i.test(String(lane?.title ?? "").trim());
}

export function isKanbanLaneComplete(lane: KanbanLane): boolean {
    return lane.items.some(it => it.kind === "raw" && isKanbanCompleteMarker(it.text));
}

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
            const parsed = parseKanbanLaneTitle(laneMatch[1]);
            currentLane = {title: parsed.title, wipLimit: parsed.wipLimit, items: []};
            lanes.push(currentLane);
            currentCard = null;
            continue;
        }
        if (!currentLane) {
            if (rawLine.trim()) preamble.push(rawLine);
            continue;
        }
        // 只把顶格 checkbox 当看板卡片；缩进更深的 checkbox 保留为上一张卡片的子行
        const cardMatch = CARD_RE.exec(rawLine);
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
        if (THEMATIC_BREAK_RE.test(rawLine)) {
            currentLane.items.push({kind: "raw", text: rawLine.replace(/\s+$/, "")});
            currentCard = null;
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
        out.push("", `## ${formatKanbanLaneTitle(lane.title, lane.wipLimit)}`, "");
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

/** 解析 settings 块里的原始 JSON（保留未知字段）。 */
export function parseKanbanSettingsRaw(trailing: string): Record<string, any> {
    const raw = String(trailing ?? "");
    if (!raw.trim()) return {};
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : "";
    if (!candidate) return {};
    try {
        const parsed = JSON.parse(candidate);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function boolSetting(raw: Record<string, any>, key: string, fallback: boolean): boolean {
    if (typeof raw[key] === "boolean") return raw[key];
    return fallback;
}

function stringSetting(raw: Record<string, any>, key: string, fallback: string): string {
    if (typeof raw[key] === "string") return raw[key];
    return fallback;
}

function numberSetting(raw: Record<string, any>, key: string, fallback: number, min: number, max: number): number {
    const n = Number(raw[key]);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function sanitizeKanbanColor(raw: unknown): string {
    const value = String(raw ?? "").trim();
    if (!value) return "";
    if (/^#[0-9a-fA-F]{3,8}$/.test(value)) return value;
    if (/^(?:rgb|rgba|hsl|hsla)\(\s*[-0-9.%,\s/]+\)$/i.test(value)) return value;
    if (/^[a-zA-Z]{3,20}$/.test(value)) return value;
    return "";
}

export function normalizeKanbanTagKey(raw: unknown): string {
    return String(raw ?? "").trim().replace(/^#+/, "").replace(/[。，、；：！？…·"'“”‘’（）()\[\]【】《》〈〉「」『』.,;:!?]+$/u, "").toLocaleLowerCase();
}

function normalizeKanbanTagColors(raw: unknown): KanbanTagColor[] {
    if (!Array.isArray(raw)) return [];
    const out: KanbanTagColor[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const tagKey = normalizeKanbanTagKey((item as any).tagKey ?? (item as any).tag ?? (item as any).key ?? "");
        if (!tagKey || seen.has(tagKey)) continue;
        const color = sanitizeKanbanColor((item as any).color ?? (item as any).textColor);
        const backgroundColor = sanitizeKanbanColor((item as any).backgroundColor ?? (item as any).background ?? (item as any).bg);
        if (!color && !backgroundColor) continue;
        seen.add(tagKey);
        out.push({tagKey, color, backgroundColor});
    }
    return out;
}

function normalizeKanbanDateColors(raw: unknown): KanbanDateColor[] {
    if (!Array.isArray(raw)) return [];
    const out: KanbanDateColor[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, any>;
        let key = String(obj.key ?? obj.match ?? obj.value ?? "").trim().toLocaleLowerCase();
        if (!key) {
            if (obj.isToday === true) key = "today";
            else if (obj.isBefore === true) key = "overdue";
            else if (obj.isAfter === true) key = "upcoming";
            else if (obj.direction === "before") key = "overdue";
            else if (obj.direction === "after") key = "upcoming";
        }
        if (!key) continue;
        if (/^\d{4}-\d{2}-\d{2}$/.test(key) === false) {
            if (key === "before" || key === "past" || key === "expired" || key === "late") key = "overdue";
            else if (key === "after" || key === "future") key = "upcoming";
        }
        const color = sanitizeKanbanColor(obj.color ?? obj.textColor);
        const backgroundColor = sanitizeKanbanColor(obj.backgroundColor ?? obj.background ?? obj.bg);
        if (!color && !backgroundColor) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({key, color, backgroundColor});
    }
    return out;
}

function normalizeKanbanCollapsedLanes(raw: unknown): boolean[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((v) => v === true || v === "true" || v === 1);
}

function splitKanbanColorLine(line: string): [string, string, string] {
    const parts = line.split(/[|｜]/).map((p) => p.trim());
    const name = parts[0] || "";
    if (parts.length >= 3) return [name, parts[1] || "", parts[2] || ""];
    if (parts.length === 2) return [name, "", parts[1] || ""];
    return [name, "", ""];
}

export function parseKanbanTagColorLines(text: string): KanbanTagColor[] {
    const raw = String(text ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("//"))
        .map((line) => {
            const [tag, color, backgroundColor] = splitKanbanColorLine(line);
            return {tagKey: tag, color, backgroundColor};
        });
    return normalizeKanbanTagColors(raw);
}

export function formatKanbanTagColorLines(colors: KanbanTagColor[]): string {
    return (colors || []).map((c) => `#${c.tagKey} | ${c.color} | ${c.backgroundColor}`).join("\n");
}

export function parseKanbanDateColorLines(text: string): KanbanDateColor[] {
    const raw = String(text ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("//"))
        .map((line) => {
            const [key, color, backgroundColor] = splitKanbanColorLine(line);
            return {key, color, backgroundColor};
        });
    return normalizeKanbanDateColors(raw);
}

export function formatKanbanDateColorLines(colors: KanbanDateColor[]): string {
    return (colors || []).map((c) => `${c.key} | ${c.color} | ${c.backgroundColor}`).join("\n");
}

export function normalizeKanbanSettings(rawInput: Record<string, any>): KanbanBoardSettings {
    const raw = rawInput && typeof rawInput === "object" ? rawInput : {};
    const def = DEFAULT_KANBAN_SETTINGS;
    let insertion: "append" | "prepend" = raw["new-card-insertion-method"] === "prepend" ? "prepend" : "append";
    if (raw["new-card-insertion-method"] === "prepend-compact") insertion = "prepend";
    const metadataKeys: KanbanMetadataKey[] = [];
    if (Array.isArray(raw["metadata-keys"])) {
        for (const item of raw["metadata-keys"]) {
            if (!item) continue;
            if (typeof item === "string") {
                const key = item.trim();
                if (key) metadataKeys.push({key});
                continue;
            }
            const key = String(item.metadataKey || item.key || "").trim();
            if (!key) continue;
            metadataKeys.push({
                key,
                label: String(item.label || "").trim() || undefined,
                hideLabel: item.hideLabel === true,
            });
        }
    }
    return {
        laneWidth: numberSetting(raw, "lane-width", def.laneWidth, 180, 600),
        hideCardCount: boolSetting(raw, "hide-card-count", def.hideCardCount),
        showCheckboxes: boolSetting(raw, "show-checkboxes", def.showCheckboxes),
        newCardInsertionMethod: insertion,
        dateTrigger: stringSetting(raw, "date-trigger", def.dateTrigger) || def.dateTrigger,
        timeTrigger: stringSetting(raw, "time-trigger", def.timeTrigger) || def.timeTrigger,
        dateFormat: stringSetting(raw, "date-format", def.dateFormat) || def.dateFormat,
        timeFormat: stringSetting(raw, "time-format", def.timeFormat) || def.timeFormat,
        dateDisplayFormat: stringSetting(raw, "date-display-format", def.dateDisplayFormat) || def.dateDisplayFormat,
        dateTimeDisplayFormat: stringSetting(raw, "date-time-display-format", def.dateTimeDisplayFormat) || def.dateTimeDisplayFormat,
        linkDatesToDailyNote: boolSetting(raw, "link-date-to-daily-note", def.linkDatesToDailyNote),
        showRelativeDate: boolSetting(raw, "show-relative-date", def.showRelativeDate),
        archiveWithDate: boolSetting(raw, "archive-with-date", def.archiveWithDate),
        appendArchiveDate: boolSetting(raw, "append-archive-date", def.appendArchiveDate),
        archiveDateFormat: stringSetting(raw, "archive-date-format", def.archiveDateFormat) || def.archiveDateFormat,
        archiveDateSeparator: stringSetting(raw, "archive-date-separator", def.archiveDateSeparator),
        maxArchiveSize: numberSetting(raw, "max-archive-size", def.maxArchiveSize, 0, 100000),
        newNoteFolder: stringSetting(raw, "new-note-folder", def.newNoteFolder),
        newNoteTemplate: stringSetting(raw, "new-note-template", def.newNoteTemplate),
        metadataKeys,
        moveDates: boolSetting(raw, "move-dates", def.moveDates),
        moveTags: boolSetting(raw, "move-tags", def.moveTags),
        tagColors: normalizeKanbanTagColors(raw["tag-colors"]),
        dateColors: normalizeKanbanDateColors(raw["date-colors"]),
        collapsedLanes: normalizeKanbanCollapsedLanes(raw["list-collapse"]),
        inlineMetadataPosition: raw["inline-metadata-position"] === "footer" ? "footer" : "body",
        fullListLaneWidth: boolSetting(raw, "full-list-lane-width", def.fullListLaneWidth),
    };
}

/** 兼容旧版/prepend-archive-date 字段名。 */
export function normalizeKanbanSettingsCompat(rawInput: Record<string, any>): KanbanBoardSettings {
    const out = normalizeKanbanSettings(rawInput);
    if (typeof rawInput?.["append-archive-date"] !== "boolean" && typeof rawInput?.["prepend-archive-date"] === "boolean") {
        out.appendArchiveDate = !rawInput["prepend-archive-date"];
    }
    return out;
}

export function getKanbanSettings(board: KanbanBoard): KanbanBoardSettings {
    return normalizeKanbanSettingsCompat(parseKanbanSettingsRaw(board.trailing));
}

export function setKanbanSettings(board: KanbanBoard, patch: Record<string, any>): KanbanBoard {
    const current = parseKanbanSettingsRaw(board.trailing);
    const merged = {...current, ...patch};
    if (!merged["kanban-plugin"]) merged["kanban-plugin"] = "board";
    board.trailing = `%% kanban:settings\n\`\`\`\n${JSON.stringify(merged)}\n\`\`\`\n%%`;
    return board;
}

function formatTwo(n: number): string {
    return String(n).padStart(2, "0");
}

/** 轻量 moment 风格格式化（YYYY/YY/MM/M/DD/D/HH/H/mm/m/ss/s）。 */
export function formatKanbanDate(pattern: string, date: Date = new Date()): string {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const map: Record<string, string> = {
        YYYY: String(d.getFullYear()),
        YY: String(d.getFullYear()).slice(-2),
        MM: formatTwo(d.getMonth() + 1),
        M: String(d.getMonth() + 1),
        DD: formatTwo(d.getDate()),
        D: String(d.getDate()),
        HH: formatTwo(d.getHours()),
        H: String(d.getHours()),
        mm: formatTwo(d.getMinutes()),
        m: String(d.getMinutes()),
        ss: formatTwo(d.getSeconds()),
        s: String(d.getSeconds()),
    };
    return String(pattern || "YYYY-MM-DD").replace(/YYYY|YY|MM|M|DD|D|HH|H|mm|m|ss|s/g, token => map[token] ?? token);
}

function normalizeDateInput(value: string): string | null {
    const clean = String(value ?? "").trim();
    if (!clean) return null;
    const rel = clean.toLowerCase();
    if (rel === "today" || rel === "今天") return formatKanbanDate("YYYY-MM-DD", new Date());
    if (rel === "tomorrow" || rel === "明天") {
        const d = new Date();
        d.setDate(d.getDate() + 1);
        return formatKanbanDate("YYYY-MM-DD", d);
    }
    if (rel === "yesterday" || rel === "昨天") {
        const d = new Date();
        d.setDate(d.getDate() - 1);
        return formatKanbanDate("YYYY-MM-DD", d);
    }
    const plus = rel.match(/^([+-])\s*(\d+)\s*d?$/);
    if (plus) {
        const d = new Date();
        d.setDate(d.getDate() + (plus[1] === "-" ? -1 : 1) * parseInt(plus[2], 10));
        return formatKanbanDate("YYYY-MM-DD", d);
    }
    const iso = clean.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (iso) return `${iso[1]}-${formatTwo(parseInt(iso[2], 10))}-${formatTwo(parseInt(iso[3], 10))}`;
    return null;
}

function normalizeTimeInput(value: string): string | null {
    const clean = String(value ?? "").trim();
    const m = clean.match(/^(\d{1,2})(?::(\d{1,2}))?$/);
    if (!m) return null;
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2] || "0", 10);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return `${formatTwo(h)}:${formatTwo(min)}`;
}

export interface KanbanCardDates {
    due: string | null;
    time: string | null;
}

export function parseKanbanCardDates(text: string, settings: Pick<KanbanBoardSettings, "dateTrigger" | "timeTrigger"> = DEFAULT_KANBAN_SETTINGS): KanbanCardDates {
    const raw = String(text ?? "");
    let due: string | null = null;
    let time: string | null = null;
    const timeTrigger = settings.timeTrigger || "@@";
    const dateTrigger = settings.dateTrigger || "@";
    const timePatterns = [
        new RegExp(`${escapeRegExp(timeTrigger)}\\{([^}]+)\\}`, "i"),
        new RegExp(`${escapeRegExp(timeTrigger)}\\[\\[([^\\]]+)\\]\\]`, "i"),
    ];
    for (const re of timePatterns) {
        const m = raw.match(re);
        if (m) { time = normalizeTimeInput(m[1]) || m[1].trim(); break; }
    }
    if (!time) {
        const emojiTime = raw.match(/[⏰🕒🕘]\s*(\d{1,2}:\d{2})/);
        if (emojiTime) time = normalizeTimeInput(emojiTime[1]);
    }
    const datePatterns = [
        new RegExp(`${escapeRegExp(dateTrigger)}\\{([^}]+)\\}`, "i"),
        new RegExp(`${escapeRegExp(dateTrigger)}\\[\\[([^\\]]+)\\]\\]`, "i"),
    ];
    for (const re of datePatterns) {
        const m = raw.match(re);
        if (m) { due = normalizeDateInput(m[1]) || m[1].trim(); break; }
    }
    if (!due) {
        const emojiDate = raw.match(/[📅📆🗓]\s*(\d{4}-\d{2}-\d{2})/);
        if (emojiDate) due = emojiDate[1];
    }
    return {due, time};
}

function removeDateTokens(text: string, settings: Pick<KanbanBoardSettings, "dateTrigger" | "timeTrigger">): string {
    const dateTrigger = escapeRegExp(settings.dateTrigger || "@");
    const timeTrigger = escapeRegExp(settings.timeTrigger || "@@");
    return String(text ?? "")
        .replace(new RegExp(`\\s*${timeTrigger}\\{[^}]+\\}`, "gi"), "")
        .replace(new RegExp(`\\s*${timeTrigger}\\[\\[[^\\]]+\\]\\]`, "gi"), "")
        .replace(new RegExp(`\\s*${dateTrigger}\\{[^}]+\\}`, "gi"), "")
        .replace(new RegExp(`\\s*${dateTrigger}\\[\\[[^\\]]+\\]\\]`, "gi"), "")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}

export function setKanbanCardDate(
    text: string,
    dateValue: string | null,
    settings: Pick<KanbanBoardSettings, "dateTrigger" | "timeTrigger" | "dateFormat" | "linkDatesToDailyNote">,
): string {
    let next = removeDateTokens(text, settings);
    const raw = String(dateValue ?? "").trim();
    if (!raw) return next;
    const iso = normalizeDateInput(raw) || raw;
    const formatted = /^\d{4}-\d{2}-\d{2}$/.test(iso)
        ? formatKanbanDate(settings.dateFormat || "YYYY-MM-DD", new Date(`${iso}T00:00:00`))
        : iso;
    const token = settings.linkDatesToDailyNote
        ? `${settings.dateTrigger}[[${formatted}]]`
        : `${settings.dateTrigger}{${formatted}}`;
    next = next ? `${next} ${token}` : token;
    return next;
}

export function setKanbanCardTime(
    text: string,
    timeValue: string | null,
    settings: Pick<KanbanBoardSettings, "dateTrigger" | "timeTrigger" | "timeFormat">,
): string {
    let next = removeDateTokens(text, settings);
    const raw = String(timeValue ?? "").trim();
    if (!raw) return next;
    const norm = normalizeTimeInput(raw) || raw;
    const [h, m] = norm.split(":");
    const formatted = /^\d{1,2}:\d{2}$/.test(norm)
        ? formatKanbanDate(settings.timeFormat || "HH:mm", new Date(2020, 0, 1, parseInt(h || "0", 10), parseInt(m || "0", 10)))
        : norm;
    const token = `${settings.timeTrigger}{${formatted}}`;
    next = next ? `${next} ${token}` : token;
    return next;
}

/** 把输入框里的 @today / @2026-12-31 / @@14:30 等简写解析为看板规范令牌。 */
export function resolveKanbanCardTriggers(
    text: string,
    settings: Pick<KanbanBoardSettings, "dateTrigger" | "timeTrigger" | "dateFormat" | "timeFormat" | "linkDatesToDailyNote">,
    now: Date = new Date(),
): string {
    let out = String(text ?? "");
    const dTrigger = settings.dateTrigger || "@";
    const tTrigger = settings.timeTrigger || "@@";
    const timeRe = new RegExp(`(^|[\\s(])${escapeRegExp(tTrigger)}\\s*(\\d{1,2}:\\d{1,2})(?![}\\w])`, "g");
    out = out.replace(timeRe, (_m, prefix: string, hm: string) => {
        const norm = normalizeTimeInput(hm) || hm;
        return `${prefix}${tTrigger}{${norm}}`;
    });
    const relPattern = "(today|tomorrow|yesterday|今天|明天|昨天|[+-]\\d+d?|\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2})";
    const afterGuard = tTrigger.startsWith(dTrigger) && tTrigger.length > dTrigger.length
        ? `(?!${escapeRegExp(tTrigger.charAt(dTrigger.length))})`
        : "";
    const dateRe = new RegExp(`(^|[\\s(，,；;。])${escapeRegExp(dTrigger)}${afterGuard}${relPattern}(?!\\{|[\\w])`, "gi");
    out = out.replace(dateRe, (_m, prefix: string, value: string) => {
        const iso = normalizeDateInput(value);
        if (!iso) return `${prefix}${dTrigger}${value}`;
        const target = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T00:00:00`) : now;
        const formatted = formatKanbanDate(settings.dateFormat || "YYYY-MM-DD", target);
        const token = settings.linkDatesToDailyNote
            ? `${dTrigger}[[${formatted}]]`
            : `${dTrigger}{${formatted}}`;
        return `${prefix}${token}`;
    });
    return out;
}

export function kanbanCardRelativeDateLabel(due: string, now: Date = new Date()): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(due || ""));
    if (!m) return "";
    const target = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const diff = Math.round((target.getTime() - today.getTime()) / 86400000);
    if (diff === 0) return "今天";
    if (diff === 1) return "明天";
    if (diff === -1) return "昨天";
    if (diff < -1) return `逾期 ${Math.abs(diff)} 天`;
    return `${diff} 天后`;
}

/** 卡片在 UI 中的展示文本：日期/时间令牌替换为可读的徽章文本。 */
export function formatKanbanCardDisplay(
    text: string,
    settings: Pick<KanbanBoardSettings, "dateTrigger" | "timeTrigger" | "dateDisplayFormat" | "timeFormat" | "showRelativeDate">,
    now: Date = new Date(),
): string {
    let out = String(text ?? "");
    const dates = parseKanbanCardDates(out, settings);
    const tTrigger = settings.timeTrigger || "@@";
    const dTrigger = settings.dateTrigger || "@";
    if (dates.time) {
        out = out
            .replace(new RegExp(`${escapeRegExp(tTrigger)}\\{[^}]+\\}`, "gi"), `⏱ ${dates.time}`)
            .replace(new RegExp(`${escapeRegExp(tTrigger)}\\[\\[[^\\]]+\\]\\]`, "gi"), `⏱ ${dates.time}`);
    }
    if (dates.due) {
        let shown = dates.due;
        if (/^\d{4}-\d{2}-\d{2}$/.test(dates.due)) {
            shown = formatKanbanDate(settings.dateDisplayFormat || "YYYY-MM-DD", new Date(`${dates.due}T00:00:00`));
        }
        let label = `📅 ${shown}`;
        if (settings.showRelativeDate && /^\d{4}-\d{2}-\d{2}$/.test(dates.due)) {
            const rel = kanbanCardRelativeDateLabel(dates.due, now);
            if (rel) label += `（${rel}）`;
        }
        out = out
            .replace(new RegExp(`${escapeRegExp(dTrigger)}\\{[^}]+\\}`, "gi"), label)
            .replace(new RegExp(`${escapeRegExp(dTrigger)}\\[\\[[^\\]]+\\]\\]`, "gi"), label);
    }
    return out;
}

const KANBAN_TAG_RE = /(^|[\s([{>"'，。；：！？、])#([\p{L}\p{N}_\-/]+)/gu;

function mapKanbanTagsOutsideInlineCode(text: string, fn: (match: string, prefix: string, rawTag: string) => string): string {
    const source = String(text ?? "");
    let out = "";
    let i = 0;
    let inCode = false;
    while (i < source.length) {
        if (source[i] === "`") {
            let j = i;
            while (j < source.length && source[j] === "`") j++;
            out += source.slice(i, j);
            inCode = !inCode;
            i = j;
            continue;
        }
        let j = i;
        while (j < source.length && source[j] !== "`") j++;
        const segment = source.slice(i, j);
        if (inCode) {
            out += segment;
        } else {
            out += segment.replace(KANBAN_TAG_RE, (match, prefix: string, rawTag: string, offset: number) => {
                // `[文字](#foo)` 是链接目标，不是标签
                if (prefix === "(" && segment[Math.max(0, offset - 1)] === "]") return match;
                return fn(match, prefix, rawTag);
            });
        }
        i = j;
    }
    return out;
}

/** 提取卡片正文中反引号外的 `#标签`（保留原顺序、去重）。 */
export function parseKanbanCardTags(text: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    mapKanbanTagsOutsideInlineCode(text, (match, _prefix, rawTag) => {
        const key = normalizeKanbanTagKey(rawTag);
        if (key && !seen.has(key)) {
            seen.add(key);
            out.push(key);
        }
        return match;
    });
    return out;
}

/** 从卡片显示标题中移除 `#标签`（标签改由彩色标签行展示）。 */
export function stripKanbanCardTags(text: string): string {
    const replaced = mapKanbanTagsOutsideInlineCode(text, (_match, prefix) => prefix);
    return replaced.replace(/[ \t]{2,}/g, " ").replace(/ +$/gm, "").trim();
}

/** 从卡片显示标题中移除日期/时间令牌（日期改由独立徽章展示）。 */
export function stripKanbanCardDateTokens(
    text: string,
    settings: Pick<KanbanBoardSettings, "dateTrigger" | "timeTrigger">,
): string {
    const dTrigger = escapeRegExp(settings.dateTrigger || "@");
    const tTrigger = escapeRegExp(settings.timeTrigger || "@@");
    let out = String(text ?? "");
    out = out.replace(new RegExp(`${tTrigger}(?:\\{[^}]+\\}|\\[\\[[^\\]]+\\]\\])`, "gi"), " ");
    out = out.replace(new RegExp(`${dTrigger}(?:\\{[^}]+\\}|\\[\\[[^\\]]+\\]\\])`, "gi"), " ");
    return out.replace(/[ \t]{2,}/g, " ").replace(/ +$/gm, "").trim();
}

/** 按 tag-colors 查找标签颜色：先精确匹配，再逐级回退到父标签。 */
export function resolveKanbanTagColor(tag: string, colors: KanbanTagColor[]): KanbanTagColor | null {
    let key = normalizeKanbanTagKey(tag);
    while (key) {
        const hit = (colors || []).find((c) => c.tagKey === key);
        if (hit) return hit;
        const slash = key.lastIndexOf("/");
        if (slash < 0) break;
        key = key.slice(0, slash);
    }
    return null;
}

/** 日期徽章使用的语义键：today / overdue / upcoming 或精确日期。 */
export function kanbanDateToneKey(due: string | undefined, now: Date = new Date()): string {
    const value = String(due || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
    const today = formatKanbanDate("YYYY-MM-DD", now);
    if (value === today) return "today";
    return value < today ? "overdue" : "upcoming";
}

/** 按 date-colors 查找日期颜色：精确日期(及日期时间)优先，其次今天/逾期/即将到期。 */
export function resolveKanbanDateColor(
    due: string | undefined,
    time: string | undefined,
    settings: Pick<KanbanBoardSettings, "dateColors">,
    now: Date = new Date(),
): KanbanDateColor | null {
    const rules = settings.dateColors || [];
    if (!rules.length) return null;
    const date = String(due || "").trim();
    const clock = String(time || "").trim();
    const exactKeys = [date && clock ? `${date} ${clock}` : "", date, clock].filter(Boolean);
    for (const key of exactKeys) {
        const hit = rules.find((r) => r.key === key.toLocaleLowerCase());
        if (hit) return hit;
    }
    const tone = kanbanDateToneKey(date, now);
    return tone ? rules.find((r) => r.key === tone) || null : null;
}

/** 日期/时间徽章的显示文本（同时存在日期与时间时使用 date-time-display-format）。 */
export function formatKanbanDateBadge(
    due: string | undefined,
    time: string | undefined,
    settings: Pick<KanbanBoardSettings, "dateDisplayFormat" | "dateTimeDisplayFormat" | "showRelativeDate">,
    now: Date = new Date(),
): string {
    const date = String(due || "").trim();
    const clock = String(time || "").trim();
    if (!date && !clock) return "";
    if (date && clock) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}/.test(clock)) {
            const d = new Date(`${date}T${clock.slice(0, 5)}:00`);
            if (!Number.isNaN(d.getTime())) {
                return formatKanbanDate(settings.dateTimeDisplayFormat || "YYYY-MM-DD HH:mm", d);
            }
        }
        return `${date} ${clock}`;
    }
    if (clock) return clock;
    let label = date;
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        label = formatKanbanDate(settings.dateDisplayFormat || "YYYY-MM-DD", new Date(`${date}T00:00:00`));
        if (settings.showRelativeDate) {
            const rel = kanbanCardRelativeDateLabel(date, now);
            if (rel) label += `（${rel}）`;
        }
    }
    return label;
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

export interface KanbanCardLocation {
    laneIndex: number;
    itemIndex: number;
    lane: KanbanLane;
    item: KanbanCardItem;
}

export function collectKanbanCards(board: KanbanBoard): KanbanCardLocation[] {
    const out: KanbanCardLocation[] = [];
    for (let li = 0; li < board.lanes.length; li++) {
        const lane = board.lanes[li];
        for (let ii = 0; ii < lane.items.length; ii++) {
            const item = lane.items[ii];
            if (item.kind === "card") out.push({laneIndex: li, itemIndex: ii, lane, item});
        }
    }
    return out;
}

export interface KanbanInsertOptions {
    beforeItemIndex?: number;
    prepend?: boolean;
    complete?: boolean;
}

/** 在指定泳道插入卡片；默认插在 **Complete** 标记之前，避免新卡片掉进已完成区。 */
export function insertKanbanCard(
    board: KanbanBoard,
    laneIndex: number,
    text: string,
    beforeItemIndex?: number | KanbanInsertOptions,
): KanbanCardItem | null {
    const lane = board.lanes[laneIndex];
    const clean = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!lane || !clean) return null;
    const opts: KanbanInsertOptions = typeof beforeItemIndex === "object" && beforeItemIndex !== null
        ? beforeItemIndex
        : {beforeItemIndex};
    const complete = opts.complete ?? isKanbanLaneComplete(lane);
    const item: KanbanCardItem = {kind: "card", card: {text: clean, done: complete, sublines: []}};
    let idx = opts.beforeItemIndex;
    if (idx === undefined || idx < 0 || idx > lane.items.length) {
        if (opts.prepend) {
            idx = 0;
        } else {
            const completeIdx = lane.items.findIndex(it => it.kind === "raw" && isKanbanCompleteMarker(it.text));
            idx = completeIdx >= 0 ? completeIdx : lane.items.length;
        }
    }
    lane.items.splice(idx, 0, item);
    return item;
}

/** 切换泳道 Complete 标记；返回新状态。 */
export function setKanbanLaneComplete(board: KanbanBoard, laneIndex: number, complete: boolean): boolean {
    const lane = board.lanes[laneIndex];
    if (!lane) return false;
    const existing = lane.items.filter(it => it.kind === "raw" && isKanbanCompleteMarker(it.text));
    if (complete && !existing.length) {
        lane.items.push({kind: "raw", text: "**Complete**"});
    } else if (!complete && existing.length) {
        lane.items = lane.items.filter(it => !(it.kind === "raw" && isKanbanCompleteMarker(it.text)));
    }
    return complete;
}

export function moveKanbanLane(board: KanbanBoard, fromIndex: number, toIndex: number): boolean {
    if (fromIndex < 0 || fromIndex >= board.lanes.length) return false;
    if (toIndex < 0 || toIndex >= board.lanes.length || fromIndex === toIndex) return false;
    const [lane] = board.lanes.splice(fromIndex, 1);
    board.lanes.splice(toIndex, 0, lane);
    return true;
}

export function duplicateKanbanCard(board: KanbanBoard, laneIndex: number, itemIndex: number): KanbanCardItem | null {
    const lane = board.lanes[laneIndex];
    const item = lane?.items[itemIndex];
    if (!lane || !item || item.kind !== "card") return null;
    const copy: KanbanCardItem = {
        kind: "card",
        card: {
            text: item.card.text,
            done: item.card.done,
            sublines: [...item.card.sublines],
        },
    };
    lane.items.splice(itemIndex + 1, 0, copy);
    return copy;
}

function archiveTargetLane(board: KanbanBoard): KanbanLane {
    let archive = board.lanes.find(l => isKanbanArchiveLane(l));
    if (!archive) {
        archive = {title: "Archive", items: []};
        board.lanes.push(archive);
    }
    return archive;
}

function decorateArchivedText(text: string, settings: KanbanBoardSettings, now: Date): string {
    const raw = String(text ?? "").trim();
    if (!settings.archiveWithDate) return raw;
    const stamp = formatKanbanDate(settings.archiveDateFormat || "YYYY-MM-DD", now);
    const sep = settings.archiveDateSeparator ?? " ";
    return settings.appendArchiveDate ? `${raw}${sep}${stamp}` : `${stamp}${sep}${raw}`;
}

function trimArchiveLane(archive: KanbanLane, maxSize: number): void {
    if (!maxSize || maxSize <= 0) return;
    const cardIndexes: number[] = [];
    for (let i = 0; i < archive.items.length; i++) {
        if (archive.items[i].kind === "card") cardIndexes.push(i);
    }
    const remove = cardIndexes.length - maxSize;
    if (remove <= 0) return;
    const removeSet = new Set(cardIndexes.slice(0, remove));
    archive.items = archive.items.filter((_it, idx) => !removeSet.has(idx));
}

function pushArchivedItem(archive: KanbanLane, item: KanbanCardItem, settings: KanbanBoardSettings, now: Date): void {
    const card: KanbanCard = {
        text: decorateArchivedText(item.card.text, settings, now),
        done: true,
        sublines: [...item.card.sublines],
    };
    archive.items.push({kind: "card", card});
}

/** 归档单张卡片到 Archive 泳道（支持归档日期与最大归档数量）。 */
export function archiveKanbanCard(board: KanbanBoard, laneIndex: number, itemIndex: number, now: Date = new Date()): boolean {
    const lane = board.lanes[laneIndex];
    const item = lane?.items[itemIndex];
    if (!lane || !item || item.kind !== "card" || isKanbanArchiveLane(lane)) return false;
    const settings = getKanbanSettings(board);
    lane.items.splice(itemIndex, 1);
    const archive = archiveTargetLane(board);
    pushArchivedItem(archive, item, settings, now);
    trimArchiveLane(archive, settings.maxArchiveSize);
    return true;
}

/** 归档某泳道的全部卡片（保留泳道本身）。 */
export function archiveKanbanLaneItems(board: KanbanBoard, laneIndex: number, now: Date = new Date()): number {
    const lane = board.lanes[laneIndex];
    if (!lane || isKanbanArchiveLane(lane)) return 0;
    const settings = getKanbanSettings(board);
    const moved: KanbanCardItem[] = [];
    const remain: KanbanListItem[] = [];
    for (const item of lane.items) {
        if (item.kind === "card") moved.push(item);
        else remain.push(item);
    }
    if (!moved.length) return 0;
    lane.items = remain;
    const archive = archiveTargetLane(board);
    for (const item of moved) pushArchivedItem(archive, item, settings, now);
    trimArchiveLane(archive, settings.maxArchiveSize);
    return moved.length;
}

/** 把全部已完成卡片移到 Archive 泳道（没有该泳道时创建）。 */
export function archiveDoneKanbanCards(board: KanbanBoard, now: Date = new Date()): number {
    const existingArchive = board.lanes.find(l => isKanbanArchiveLane(l));
    const moved: KanbanCardItem[] = [];
    for (const lane of board.lanes) {
        if (lane === existingArchive || isKanbanArchiveLane(lane)) continue;
        const remain: KanbanListItem[] = [];
        for (const item of lane.items) {
            if (item.kind === "card" && item.card.done) moved.push(item);
            else remain.push(item);
        }
        lane.items = remain;
    }
    if (!moved.length) return 0;
    const settings = getKanbanSettings(board);
    const archive = archiveTargetLane(board);
    for (const item of moved) pushArchivedItem(archive, item, settings, now);
    trimArchiveLane(archive, settings.maxArchiveSize);
    return moved.length;
}

export interface KanbanFilterContext {
    today?: Date;
}

/** 支持 `#标签`、`is:done`、`is:open`、`has:date`、`no:date`、`due:today|overdue|upcoming`、`-排除词` 的看板筛选。 */
export function matchesKanbanCardFilter(
    card: Pick<KanbanCard, "text" | "done" | "sublines">,
    laneTitle: string,
    query: string,
    settings: Pick<KanbanBoardSettings, "dateTrigger" | "timeTrigger"> = DEFAULT_KANBAN_SETTINGS,
    ctx: KanbanFilterContext = {},
): boolean {
    const rawQuery = String(query ?? "").trim();
    if (!rawQuery) return true;
    const haystack = `${laneTitle} ${card.text} ${(card.sublines || []).join(" ")}`.toLowerCase();
    const dates = parseKanbanCardDates(card.text, settings);
    const now = ctx.today || new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const terms = rawQuery.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
    for (const tokenRaw of terms) {
        let token = tokenRaw.replace(/^"|"$/g, "");
        if (!token) continue;
        let negate = false;
        if (token.startsWith("-") && token.length > 1) {
            negate = true;
            token = token.slice(1);
        }
        const lower = token.toLowerCase();
        let matched = true;
        if (lower === "is:done" || lower === "done") {
            matched = card.done === true;
        } else if (lower === "is:open" || lower === "is:todo" || lower === "open") {
            matched = card.done !== true;
        } else if (lower === "has:date") {
            matched = !!dates.due;
        } else if (lower === "no:date") {
            matched = !dates.due;
        } else if (lower.startsWith("due:")) {
            const target = lower.slice(4);
            if (!dates.due || !/^\d{4}-\d{2}-\d{2}$/.test(dates.due)) {
                matched = false;
            } else {
                const dueDate = new Date(`${dates.due}T00:00:00`);
                const diff = Math.round((dueDate.getTime() - today.getTime()) / 86400000);
                if (target === "today") matched = diff === 0;
                else if (target === "overdue") matched = diff < 0 && !card.done;
                else if (target === "upcoming") matched = diff > 0 && diff <= 7;
                else matched = dates.due.includes(target);
            }
        } else {
            matched = haystack.includes(lower);
        }
        if (negate) matched = !matched;
        if (!matched) return false;
    }
    return true;
}