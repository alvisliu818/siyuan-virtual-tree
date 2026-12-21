// Kanban 看板编辑对话框：把带 kanban-plugin frontmatter 的 Markdown 笔记按泳道/卡片展示。
// 按功能整合 obsidian-kanban：泳道 WIP 上限 / 完成列、看板设置块、搜索筛选、
// 看板/列表/表格视图、日期时间令牌、卡片复制/归档/新建笔记、泳道排序与归档。
import {Dialog, showMessage} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {dirname, extname, normalizePath} from "../utils/path";
import {getVisibleMarkdownContent, openMarkdownTab, replaceVisibleMarkdown} from "../tabs/markdown-tab";
import {promptDialog} from "./file-tree";
import {resolveWikilink} from "../utils/wikilink";
import {listTemplatesForQuickAdd, renderTemplateForQuickAdd} from "../extensions/templates";
import {
    archiveDoneKanbanCards,
    archiveKanbanCard,
    collectKanbanCards,
    countKanbanCards,
    duplicateKanbanCard,
    ensureKanbanBoard,
    formatKanbanCardDisplay,
    formatKanbanDate,
    formatKanbanDateBadge,
    formatKanbanDateColorLines,
    formatKanbanTagColorLines,
    getKanbanSettings,
    insertKanbanCard,
    isKanbanArchiveLane,
    isKanbanCompleteMarker,
    isKanbanLaneComplete,
    isKanbanMarkdown,
    kanbanDateToneKey,
    matchesKanbanCardFilter,
    moveKanbanLane,
    parseKanbanBoard,
    parseKanbanCardDates,
    parseKanbanCardTags,
    parseKanbanDateColorLines,
    parseKanbanTagColorLines,
    resolveKanbanCardTriggers,
    resolveKanbanDateColor,
    resolveKanbanTagColor,
    serializeKanbanBoard,
    setKanbanCardDate,
    setKanbanCardTime,
    setKanbanLaneComplete,
    setKanbanSettings,
    stripKanbanCardDateTokens,
    stripKanbanCardTags,
    type KanbanBoard,
    type KanbanBoardSettings,
    type KanbanCard,
    type KanbanCardItem,
    type KanbanLane,
} from "../utils/kanban-board";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

const DEFAULT_LANES = ["待办", "进行中", "已完成"];
type KanbanViewMode = "board" | "list" | "table";
const VIEW_STORAGE_KEY = "syfe-kanban-view-v1";

function loadViewMode(path: string): KanbanViewMode {
    try {
        const map = JSON.parse(localStorage.getItem(VIEW_STORAGE_KEY) || "{}");
        const mode = map?.[path];
        return mode === "list" || mode === "table" ? mode : "board";
    } catch {
        return "board";
    }
}

function saveViewMode(path: string, mode: KanbanViewMode): void {
    try {
        const map = JSON.parse(localStorage.getItem(VIEW_STORAGE_KEY) || "{}") || {};
        map[path] = mode;
        localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify(map));
    } catch { /* ignore */ }
}

function frontmatterMap(text: string): Record<string, string> {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
    if (!m) return {};
    const out: Record<string, string> = {};
    for (const line of m[1].split(/\r?\n/)) {
        const mm = /^([A-Za-z0-9_\u4e00-\u9fa5.-]+)\s*:\s*(.*)$/.exec(line);
        if (!mm) continue;
        let value = mm[2].trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        if (value.startsWith("[") && value.endsWith("]")) {
            value = value.slice(1, -1).split(",").map(x => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean).join(", ");
        }
        out[mm[1]] = value;
    }
    return out;
}

function safeNoteTitle(cardText: string, settings: KanbanBoardSettings): string {
    let text = String(cardText || "");
    const {dateTrigger, timeTrigger} = settings;
    const escD = dateTrigger.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escT = timeTrigger.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`${escT}\\{[^}]+\\}|${escD}\\{[^}]+\\}|${escD}\\[\\[[^\\]]+\\]\\]`, "gi"), " ");
    text = text.replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target, label) => label || target);
    text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    text = text.replace(/[#*`>~\[\]()]/g, " ").replace(/\s+/g, " ").trim();
    if (!text) text = "未命名卡片";
    return text.slice(0, 60).replace(/[\\/:*?"<>|]/g, "_").trim() || "未命名卡片";
}

export type KanbanDialogAction = "add-lane" | "settings" | "archive" | "view-board" | "view-table" | "view-list";

/** 新建看板使用的标准 Markdown 看板模板（纯 .md，不涉及 .sy）。 */
export function createKanbanBoardTemplate(): string {
    const board = ensureKanbanBoard("");
    board.hasKanbanFrontmatter = true;
    board.lanes = DEFAULT_LANES.map(title => ({title, wipLimit: null, items: []}));
    return serializeKanbanBoard(board);
}

function formatKanbanStamp(date = new Date()): string {
    const p = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`;
}

/** 新建看板对话框：输入路径后写入标准 .md 看板并打开编辑对话框。 */
export function createKanbanBoardDialog(plugin: any): void {
    const defaultPath = `/data/看板-${formatKanbanStamp()}.md`;
    const dialog = new Dialog({
        title: "新建 Kanban 看板",
        width: "560px",
        content: `<div class="b3-dialog__content">
            <div class="syfe-kanban__hint">将创建一个带 kanban-plugin frontmatter 的 Markdown 文件（不修改 .sy 文档）。</div>
            <input class="b3-text-field fn__block" data-role="kanban-new-path" value="${esc(defaultPath)}" placeholder="/data/我的看板.md" />
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
            <button class="b3-button b3-button--text" data-act="confirm">创建看板</button>
        </div>`,
    });
    const root = dialog.element;
    const input = root.querySelector('[data-role="kanban-new-path"]') as HTMLInputElement;
    let busy = false;
    const confirm = async () => {
        if (busy) return;
        let path = normalizePath(String(input.value || "").trim());
        if (!path) {
            showMessage("请填写看板文件路径", 2200, "info");
            input.focus();
            return;
        }
        if (!extname(path)) path += ".md";
        if (!/\.md$/i.test(path)) {
            showMessage("看板文件请使用 .md 扩展名", 2400, "info");
            input.focus();
            return;
        }
        busy = true;
        try {
            let exists = false;
            try {
                await readTextFile(path);
                exists = true;
            } catch { /* 不存在 */ }
            if (exists) {
                showMessage("目标文件已存在，请换一个路径", 2800, "info");
                busy = false;
                return;
            }
            const dir = dirname(path);
            if (dir && dir !== "/" && path.startsWith("/data/")) {
                try { await mkdir(dir); } catch { /* 已存在 */ }
            }
            await writeFile(path, createKanbanBoardTemplate());
            dialog.destroy();
            openMarkdownTab(plugin, path);
            showMessage("已创建看板文件", 2200, "info");
            void openKanbanBoardDialog(plugin, path);
        } catch (e) {
            busy = false;
            showMessage(`创建看板失败：${(e as Error)?.message || e}`, 3800, "error");
        }
    };
    root.querySelector('[data-act="confirm"]')?.addEventListener("click", () => void confirm());
    root.querySelector('[data-act="cancel"]')?.addEventListener("click", () => dialog.destroy());
    input.addEventListener("keydown", e => {
        if (e.key === "Enter") {
            e.preventDefault();
            void confirm();
        }
    });
    window.setTimeout(() => { input.focus(); input.select(); }, 0);
}

/** 把当前空 Markdown 笔记转为 Kanban 看板（对应 Obsidian Kanban 的 Convert empty note）。 */
export async function convertActiveNoteToKanban(plugin: any): Promise<boolean> {
    const visible = getVisibleMarkdownContent(plugin);
    const path = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? normalizePath(visible.path) : "";
    if (!path) {
        showMessage("请先打开一篇空 Markdown 笔记", 2600, "info");
        return false;
    }
    const body = String(visible?.text || "").replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();
    if (body) {
        showMessage("当前笔记不是空笔记，不能直接转为看板", 2800, "info");
        return false;
    }
    const text = createKanbanBoardTemplate();
    try {
        await writeFile(path, text);
        replaceVisibleMarkdown(plugin, text);
        showMessage("已把空笔记转为 Kanban 看板", 2400, "info");
        await openKanbanBoardDialog(plugin, path);
        return true;
    } catch (e) {
        showMessage(`转为看板失败：${(e as Error)?.message || e}`, 3800, "error");
        return false;
    }
}

/** 归档当前看板所有已完成卡片（对应 Obsidian Kanban 的 Archive completed cards）。 */
export async function archiveActiveKanban(plugin: any): Promise<number> {
    const visible = getVisibleMarkdownContent(plugin);
    const path = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? normalizePath(visible.path) : "";
    if (!path || !visible?.text) {
        showMessage("请先打开一个 Kanban 看板笔记", 2600, "info");
        return 0;
    }
    if (!isKanbanMarkdown(visible.text)) {
        showMessage("当前笔记不是 Kanban 看板（缺少 kanban-plugin frontmatter）", 2800, "info");
        return 0;
    }
    const board = parseKanbanBoard(visible.text);
    const moved = archiveDoneKanbanCards(board);
    if (!moved) {
        showMessage("没有已完成卡片可归档", 2200, "info");
        return 0;
    }
    const text = serializeKanbanBoard(board);
    try {
        await writeFile(path, text);
        replaceVisibleMarkdown(plugin, text);
        showMessage(`已归档 ${moved} 张已完成卡片`, 2400, "info");
        return moved;
    } catch (e) {
        showMessage(`归档失败：${(e as Error)?.message || e}`, 3800, "error");
        return 0;
    }
}

export async function openKanbanBoardDialog(plugin: any, initialPath?: string, opts: {action?: KanbanDialogAction} = {}): Promise<void> {
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? normalizePath(visible.path) : "";
    let path = normalizePath(initialPath || visiblePath || "");
    if (!path) {
        showMessage("请先打开一个 Markdown 笔记，再以看板方式打开", 3200, "info");
        return;
    }

    let board: KanbanBoard = ensureKanbanBoard("");
    let dirty = false;
    let viewMode: KanbanViewMode = loadViewMode(path);
    let filterQuery = "";
    let renderSeq = 0;
    const metadataCache = new Map<string, Record<string, string>>();
    const cardKeys = new WeakMap<KanbanCard, string>();
    let keySeq = 0;
    const keyOf = (card: KanbanCard): string => {
        let key = cardKeys.get(card);
        if (!key) {
            key = `c${++keySeq}`;
            cardKeys.set(card, key);
        }
        return key;
    };

    const dialog = new Dialog({
        title: "Kanban 看板",
        width: "1040px",
        height: "760px",
        content: `<div class="b3-dialog__content syfe-kanban">
            <div class="syfe-kanban__bar">
                <input class="b3-text-field syfe-kanban__path" data-role="path" value="${esc(path)}" placeholder="/data/看板.md" />
                <button class="b3-button b3-button--outline" data-kanban-act="load">读取</button>
                <button class="b3-button b3-button--outline" data-kanban-act="add-lane">+ 分组</button>
                <select class="b3-select syfe-kanban__view" data-role="view" title="切换视图">
                    <option value="board"${viewMode === "board" ? " selected" : ""}>看板</option>
                    <option value="list"${viewMode === "list" ? " selected" : ""}>列表</option>
                    <option value="table"${viewMode === "table" ? " selected" : ""}>表格</option>
                </select>
                <input class="b3-text-field syfe-kanban__filter" data-role="filter" placeholder="筛选：#标签 is:done due:today -词" />
                <button class="b3-button b3-button--outline" data-kanban-act="settings">看板设置</button>
                <button class="b3-button b3-button--outline" data-kanban-act="archive">归档已完成</button>
                <button class="b3-button" data-kanban-act="save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-kanban-close">关闭</button>
            </div>
            <div class="syfe-kanban__status" data-role="status"></div>
            <div class="syfe-kanban__lanewrap" data-role="lanes"></div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const pathEl = q<HTMLInputElement>('[data-role="path"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const lanesEl = q<HTMLElement>('[data-role="lanes"]');
    const filterEl = q<HTMLInputElement>('[data-role="filter"]');
    const viewEl = q<HTMLSelectElement>('[data-role="view"]');

    const setStatus = (msg: string) => {
        statusEl.textContent = msg;
    };
    const settings = (): KanbanBoardSettings => getKanbanSettings(board);
    const stats = (): string => {
        const done = countKanbanCards(board, true);
        const total = countKanbanCards(board);
        const flag = board.hasKanbanFrontmatter ? "" : " · 保存时将写入 kanban-plugin: board";
        return `${board.lanes.length} 个分组 · ${total} 张卡片（已完成 ${done}）${dirty ? " · 未保存" : ""}${flag}`;
    };
    const markDirty = () => {
        dirty = true;
        setStatus(stats());
    };

    const load = async (nextPath?: string) => {
        const p = normalizePath(String(nextPath ?? pathEl.value).trim());
        if (!p) {
            showMessage("请填写看板文件路径", 2400, "info");
            return;
        }
        path = p;
        pathEl.value = p;
        viewMode = loadViewMode(path);
        viewEl.value = viewMode;
        metadataCache.clear();
        const vis = getVisibleMarkdownContent(plugin);
        try {
            let text = "";
            if (vis && normalizePath(vis.path) === p) {
                text = vis.text || "";
            } else {
                try {
                    text = await readTextFile(p);
                } catch {
                    text = "";
                }
            }
            board = ensureKanbanBoard(text);
            if (!board.lanes.length) {
                board.lanes = DEFAULT_LANES.map(title => ({title, items: []}));
            }
            dirty = false;
            keySeq = 0;
            setStatus(text.trim() ? stats() : `文件为空或不存在，将新建看板：${p}`);
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            setStatus(`读取失败：${msg}`);
            showMessage(`读取看板失败：${msg}`, 4200, "error");
            return;
        }
        renderBoard();
    };

    const locateCard = (key: string): {laneIndex: number; itemIndex: number; item: KanbanCardItem} | null => {
        for (let li = 0; li < board.lanes.length; li++) {
            const items = board.lanes[li].items;
            for (let ii = 0; ii < items.length; ii++) {
                const item = items[ii];
                if (item.kind === "card" && keyOf(item.card) === key) return {laneIndex: li, itemIndex: ii, item};
            }
        }
        return null;
    };

    const findLane = (el: HTMLElement | null): HTMLElement | null => {
        return (el?.closest(".syfe-kanban__lane") as HTMLElement | null) || null;
    };

    const hydrateMetadata = async (seq: number) => {
        const cfg = settings();
        if (!cfg.metadataKeys.length) return;
        const cards = Array.from(lanesEl.querySelectorAll<HTMLElement>("[data-card-key][data-card-text]"));
        for (const el of cards) {
            if (seq !== renderSeq) return;
            const rawText = el.dataset.cardText || "";
            const m = rawText.match(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/);
            if (!m) continue;
            const target = m[1].trim();
            if (!target || /^https?:/i.test(target)) continue;
            try {
                const resolved = await resolveWikilink(target, dirname(path));
                if (!resolved?.path) continue;
                let fm = metadataCache.get(resolved.path);
                if (!fm) {
                    const text = await readTextFile(resolved.path);
                    fm = frontmatterMap(text);
                    metadataCache.set(resolved.path, fm);
                }
                const parts: string[] = [];
                for (const mk of cfg.metadataKeys) {
                    const val = fm[mk.key];
                    if (val === undefined || val === "") continue;
                    parts.push(`${mk.hideLabel ? "" : `${mk.label || mk.key}: `}${val}`);
                }
                if (!parts.length) continue;
                const metaEl = el.querySelector(".syfe-kanban__meta") as HTMLElement | null;
                if (metaEl) {
                    metaEl.textContent = parts.join(" · ");
                    metaEl.hidden = false;
                }
            } catch {
                // 链接目标不可读时忽略元数据
            }
        }
    };

    const cardMatches = (card: KanbanCard, laneTitle: string, cfg: KanbanBoardSettings): boolean => {
        return matchesKanbanCardFilter(card, laneTitle, filterQuery, cfg);
    };

    const renderCardHtml = (card: KanbanCard, itemIndex: number, cfg: KanbanBoardSettings): string => {
        const key = keyOf(card);
        let display = formatKanbanCardDisplay(card.text, cfg);
        if (cfg.moveDates) display = stripKanbanCardDateTokens(card.text, cfg);
        if (cfg.moveTags) display = stripKanbanCardTags(display);
        if (!display.trim()) display = "";
        const sub = card.sublines?.length
            ? `<div class="syfe-kanban__sublines">${card.sublines.map(s => `<div>${esc(s.trim())}</div>`).join("")}</div>`
            : "";
        const dates = parseKanbanCardDates(card.text, cfg);
        const tags = cfg.moveTags ? parseKanbanCardTags(card.text) : [];
        const tagHtml = tags.length
            ? `<div class="syfe-kanban__tags">${tags.map(tag => {
                const hit = resolveKanbanTagColor(tag, cfg.tagColors);
                const style = [
                    hit?.color ? `color:${hit.color}` : "",
                    hit?.backgroundColor ? `background:${hit.backgroundColor}` : "",
                ].filter(Boolean).join(";");
                return `<button class="syfe-kanban__tag${hit ? " has-color" : ""}" data-kanban-act="filter-tag" data-tag="${esc(tag)}"${style ? ` style="${esc(style)}"` : ""} title="#${esc(tag)}（点击筛选）">#${esc(tag)}</button>`;
            }).join("")}</div>`
            : "";
        const dateBadge = (due?: string, time?: string): string => {
            if (!due && !time) return "";
            const label = formatKanbanDateBadge(due, time, cfg);
            if (!label) return "";
            const hit = resolveKanbanDateColor(due, time, cfg);
            const style = [
                hit?.color ? `color:${hit.color}` : "",
                hit?.backgroundColor ? `background:${hit.backgroundColor}` : "",
            ].filter(Boolean).join(";");
            const tone = due ? kanbanDateToneKey(due) : "time";
            return `<span class="syfe-kanban__date${hit ? " has-color" : ""}" data-date-kind="${esc(tone || "date")}"${style ? ` style="${esc(style)}"` : ""} title="${due ? `到期日 ${esc(due)}` : `时间 ${esc(time || "")}`}">${due ? "📅" : "⏱"} ${esc(label)}</span>`;
        };
        const dateHtml = cfg.moveDates && (dates.due || dates.time)
            ? `<div class="syfe-kanban__dates">${dateBadge(dates.due || undefined, dates.time || undefined)}</div>`
            : "";
        const metaHtml = `<div class="syfe-kanban__meta" hidden></div>`;
        const metaBody = cfg.inlineMetadataPosition === "body" ? metaHtml : "";
        const metaFooter = cfg.inlineMetadataPosition === "footer" ? metaHtml : "";
        return `<div class="syfe-kanban__card${card.done ? " is-done" : ""}" draggable="true" data-card-key="${esc(key)}" data-card-text="${esc(card.text)}" data-item-index="${itemIndex}">
            ${cfg.showCheckboxes ? `<input type="checkbox" class="syfe-kanban__check" data-kanban-act="toggle-card" ${card.done ? "checked" : ""} title="完成/取消完成" />` : ""}
            <div class="syfe-kanban__cardbody">
                <div class="syfe-kanban__cardtext" data-kanban-act="edit-card" title="双击编辑卡片">${esc(display)}</div>
                ${tagHtml}
                ${dateHtml}
                ${metaBody}
                ${sub}
                <div class="syfe-kanban__cardacts">
                    <button class="syfe-kanban__mini" data-kanban-act="edit-date" title="${dates.due ? `到期日 ${esc(dates.due)}（点击修改）` : "添加到期日"}">📅</button>
                    <button class="syfe-kanban__mini" data-kanban-act="edit-time" title="${dates.time ? `时间 ${esc(dates.time)}（点击修改）` : "添加时间"}">⏱</button>
                    <button class="syfe-kanban__mini" data-kanban-act="note-card" title="从卡片新建笔记">📝</button>
                    <button class="syfe-kanban__mini" data-kanban-act="duplicate-card" title="复制卡片">⧉</button>
                    <button class="syfe-kanban__mini" data-kanban-act="archive-card" title="归档卡片">🗄</button>
                </div>
                ${metaFooter}
            </div>
            <button class="b3-button b3-button--text syfe-kanban__del" data-kanban-act="del-card" title="删除卡片">×</button>
        </div>`;
    };

    const renderBoardHtml = (cfg: KanbanBoardSettings): string => {
        if (!board.lanes.length) {
            return `<div class="syfe-kanban__empty">还没有分组，点上方「+ 分组」添加一个泳道。</div>`;
        }
        return board.lanes.map((lane, li) => {
            const allCards = lane.items.filter(it => it.kind === "card") as KanbanCardItem[];
            const visibleCards = allCards.filter(it => cardMatches(it.card, lane.title, cfg));
            const complete = isKanbanLaneComplete(lane);
            const archiveLane = isKanbanArchiveLane(lane);
            const wip = Number(lane.wipLimit) > 0 ? Math.round(Number(lane.wipLimit)) : 0;
            const over = wip > 0 && allCards.length > wip;
            const collapsed = cfg.collapsedLanes[li] === true;
            const countText = cfg.hideCardCount && !wip ? "" : `${allCards.length}${wip ? `/${wip}` : ""}`;
            const itemsHtml = lane.items.map((item, ii) => {
                if (item.kind === "raw") {
                    const completeMarker = isKanbanCompleteMarker(item.text);
                    return `<div class="syfe-kanban__raw${completeMarker ? " is-complete" : ""}" data-item-index="${ii}">${completeMarker ? "完成标记" : esc(item.text)}</div>`;
                }
                if (!cardMatches(item.card, lane.title, cfg)) return "";
                return renderCardHtml(item.card, ii, cfg);
            }).join("");
            const emptyVisible = !visibleCards.length && !lane.items.some(it => it.kind === "raw");
            const laneClass = [
                "syfe-kanban__lane",
                complete ? "is-complete-lane" : "",
                archiveLane ? "is-archive-lane" : "",
                over ? "is-wip-exceeded" : "",
                collapsed ? "is-collapsed" : "",
            ].filter(Boolean).join(" ");
            return `<div class="${laneClass}" data-lane-index="${li}">
                <div class="syfe-kanban__lanehead">
                    <input class="syfe-kanban__lanetitle" data-kanban-act="lane-title" value="${esc(lane.title)}" title="修改分组名" />
                    <span class="syfe-kanban__lanecount${over ? " is-over" : ""}" title="${allCards.length} 张卡片${wip ? ` / WIP 上限 ${wip}` : ""}">${esc(countText)}</span>
                    <input class="syfe-kanban__wip" type="number" min="0" max="999" step="1" data-kanban-act="lane-wip" value="${wip || ""}" placeholder="WIP" title="WIP 上限（留空不限）" />
                    <button class="syfe-kanban__laneact${collapsed ? " is-active" : ""}" data-kanban-act="lane-collapse" title="${collapsed ? "展开分组" : "折叠分组"}">${collapsed ? "▸" : "▾"}</button>
                    <button class="syfe-kanban__laneact${complete ? " is-active" : ""}" data-kanban-act="lane-complete" title="完成列标记（**Complete**）">✓</button>
                    <button class="syfe-kanban__laneact" data-kanban-act="lane-left" title="左移分组" ${li === 0 ? "disabled" : ""}>‹</button>
                    <button class="syfe-kanban__laneact" data-kanban-act="lane-right" title="右移分组" ${li === board.lanes.length - 1 ? "disabled" : ""}>›</button>
                    <button class="b3-button b3-button--text syfe-kanban__del" data-kanban-act="del-lane" title="删除分组">×</button>
                </div>
                <div class="syfe-kanban__cards">${itemsHtml || (emptyVisible ? `<div class="syfe-kanban__empty">暂无卡片</div>` : "")}</div>
                ${collapsed ? `<div class="syfe-kanban__collapsed-hint">已折叠 · ${allCards.length} 张卡片</div>` : ""}
                <div class="syfe-kanban__add">
                    <input class="b3-text-field syfe-kanban__addinput" data-kanban-act="add-input" placeholder="${esc(`添加卡片，支持 ${cfg.dateTrigger}today / ${cfg.timeTrigger}14:30`)}" />
                    <button class="b3-button b3-button--text" data-kanban-act="add-card">+</button>
                </div>
            </div>`;
        }).join("");
    };

    const renderTableHtml = (cfg: KanbanBoardSettings): string => {
        const rows = collectKanbanCards(board).filter(loc => cardMatches(loc.item.card, loc.lane.title, cfg));
        if (!rows.length) return `<div class="syfe-kanban__empty">没有匹配的卡片</div>`;
        const body = rows.map(loc => {
            const key = keyOf(loc.item.card);
            const card = loc.item.card;
            const dates = parseKanbanCardDates(card.text, cfg);
            return `<tr data-card-key="${esc(key)}" data-card-text="${esc(card.text)}" class="${card.done ? "is-done" : ""}">
                <td>${esc(loc.lane.title)}</td>
                <td class="syfe-kanban__tablecard"><span>${esc(formatKanbanCardDisplay(card.text, cfg))}</span><div class="syfe-kanban__meta" hidden></div></td>
                <td>${esc(dates.due || "")}</td>
                <td>${esc(dates.time || "")}</td>
                <td><input type="checkbox" data-kanban-act="toggle-card" ${card.done ? "checked" : ""} /></td>
                <td class="syfe-kanban__tableacts">
                    <button class="syfe-kanban__mini" data-kanban-act="edit-card" title="编辑">✎</button>
                    <button class="syfe-kanban__mini" data-kanban-act="edit-date" title="到期日">📅</button>
                    <button class="syfe-kanban__mini" data-kanban-act="edit-time" title="时间">⏱</button>
                    <button class="syfe-kanban__mini" data-kanban-act="note-card" title="新建笔记">📝</button>
                    <button class="syfe-kanban__mini" data-kanban-act="archive-card" title="归档">🗄</button>
                    <button class="syfe-kanban__mini" data-kanban-act="del-card" title="删除">×</button>
                </td>
            </tr>`;
        }).join("");
        return `<table class="syfe-kanban__table"><thead><tr><th>分组</th><th>卡片</th><th>到期日</th><th>时间</th><th>完成</th><th>操作</th></tr></thead><tbody>${body}</tbody></table>`;
    };

    const renderBoard = () => {
        const seq = ++renderSeq;
        const cfg = settings();
        lanesEl.style.setProperty("--syfe-kanban-lane-width", `${cfg.laneWidth}px`);
        viewEl.value = viewMode;
        lanesEl.classList.toggle("is-list", viewMode === "list");
        lanesEl.classList.toggle("is-full-list", viewMode === "list" && cfg.fullListLaneWidth);
        lanesEl.classList.toggle("is-table", viewMode === "table");
        if (viewMode === "table") {
            lanesEl.innerHTML = renderTableHtml(cfg);
        } else {
            lanesEl.innerHTML = renderBoardHtml(cfg);
        }
        setStatus(stats());
        void hydrateMetadata(seq);
    };

    const addCard = (laneIndex: number, laneEl: HTMLElement | null) => {
        const input = laneEl?.querySelector(".syfe-kanban__addinput") as HTMLInputElement | null;
        const raw = input?.value.trim() || "";
        if (!raw) return;
        const cfg = settings();
        const text = resolveKanbanCardTriggers(raw, cfg).trim();
        const inserted = insertKanbanCard(board, laneIndex, text, {prepend: cfg.newCardInsertionMethod === "prepend"});
        if (!inserted) return;
        dirty = true;
        renderBoard();
        const nextInput = lanesEl.querySelector(`.syfe-kanban__lane[data-lane-index="${laneIndex}"] .syfe-kanban__addinput`) as HTMLInputElement | null;
        nextInput?.focus();
    };

    const createNoteFromCard = async (loc: {item: KanbanCardItem; laneIndex: number; itemIndex: number}) => {
        const cfg = settings();
        const card = loc.item.card;
        const title = safeNoteTitle(card.text, cfg);
        let folder = (cfg.newNoteFolder || "").trim();
        if (folder) {
            folder = normalizePath(folder.startsWith("/") ? folder : `/${folder}`);
        } else {
            const boardDir = dirname(path);
            folder = boardDir && boardDir !== "/" ? boardDir : "/data";
        }
        let notePath = "";
        for (let i = 1; i <= 999; i++) {
            const suffix = i === 1 ? "" : ` ${i}`;
            const candidate = normalizePath(`${folder}/${title}${suffix}.md`);
            try {
                await readTextFile(candidate);
                continue;
            } catch {
                notePath = candidate;
                break;
            }
        }
        if (!notePath) {
            showMessage("同名卡片笔记过多，无法创建", 3200, "error");
            return;
        }
        let content = "";
        const tpl = (cfg.newNoteTemplate || "").trim();
        if (tpl) {
            try {
                const tplPath = normalizePath(tpl.startsWith("/") ? tpl : `/${tpl}`);
                const raw = await readTextFile(tplPath);
                if (/<%|tp\./.test(raw)) {
                    content = await renderTemplateForQuickAdd(tplPath, plugin, notePath);
                } else {
                    content = raw
                        .replace(/\{\{\s*title\s*\}\}/gi, title)
                        .replace(/\{\{\s*date\s*\}\}/gi, formatKanbanDate("YYYY-MM-DD"))
                        .replace(/\{\{\s*time\s*\}\}/gi, formatKanbanDate("HH:mm"))
                        .replace(/\{\{\s*content\s*\}\}/gi, card.text);
                }
            } catch {
                content = "";
            }
        }
        if (!content) {
            content = `---\ntitle: "${title.replace(/"/g, "\\\"")}"\ncreated: ${formatKanbanDate("YYYY-MM-DD")}\n---\n\n# ${title}\n\n${card.text}\n`;
        }
        try {
            try { await mkdir(folder); } catch { /* 已存在 */ }
            await writeFile(notePath, content);
            card.text = `[[${notePath}|${title}]]`;
            dirty = true;
            renderBoard();
            showMessage(`已从卡片创建笔记：${notePath}`, 3200, "info");
        } catch (e) {
            showMessage(`创建笔记失败：${(e as Error)?.message || e}`, 4200, "error");
        }
    };

    const openSettingsDialog = () => {
        const cfg = settings();
        const dlg = new Dialog({
            title: "看板设置",
            width: "620px",
            content: `<div class="b3-dialog__content syfe-kanban__settings">
                <div class="syfe-kanban__settings-hint">设置保存在看板文件尾部 \`%% kanban:settings %%\` 块中；每个看板可独立覆盖。</div>
                <div class="syfe-kanban__settings-grid">
                    <label>泳道宽度 (px)<input class="b3-text-field" data-set="lane-width" type="number" min="180" max="600" value="${cfg.laneWidth}" /></label>
                    <label>新卡片位置<select class="b3-select" data-set="new-card-insertion-method"><option value="append"${cfg.newCardInsertionMethod === "append" ? " selected" : ""}>末尾追加</option><option value="prepend"${cfg.newCardInsertionMethod === "prepend" ? " selected" : ""}>开头插入</option></select></label>
                    <label class="syfe-kanban__check"><input type="checkbox" data-set="show-checkboxes"${cfg.showCheckboxes ? " checked" : ""} /> 显示卡片复选框</label>
                    <label class="syfe-kanban__check"><input type="checkbox" data-set="hide-card-count"${cfg.hideCardCount ? " checked" : ""} /> 隐藏卡片计数</label>
                    <label class="syfe-kanban__check"><input type="checkbox" data-set="show-relative-date"${cfg.showRelativeDate ? " checked" : ""} /> 显示相对日期（今天/明天/逾期）</label>
                    <label class="syfe-kanban__check"><input type="checkbox" data-set="link-date-to-daily-note"${cfg.linkDatesToDailyNote ? " checked" : ""} /> 日期链接到每日笔记</label>
                    <label>日期触发符<input class="b3-text-field" data-set="date-trigger" value="${esc(cfg.dateTrigger)}" /></label>
                    <label>时间触发符<input class="b3-text-field" data-set="time-trigger" value="${esc(cfg.timeTrigger)}" /></label>
                    <label>存储日期格式<input class="b3-text-field" data-set="date-format" value="${esc(cfg.dateFormat)}" /></label>
                    <label>存储时间格式<input class="b3-text-field" data-set="time-format" value="${esc(cfg.timeFormat)}" /></label>
                    <label>显示日期格式<input class="b3-text-field" data-set="date-display-format" value="${esc(cfg.dateDisplayFormat)}" /></label>
                    <label>日期时间显示格式<input class="b3-text-field" data-set="date-time-display-format" value="${esc(cfg.dateTimeDisplayFormat)}" /></label>
                    <label class="syfe-kanban__check"><input type="checkbox" data-set="move-dates"${cfg.moveDates ? " checked" : ""} /> 日期从卡片标题剥离为日期徽章</label>
                    <label class="syfe-kanban__check"><input type="checkbox" data-set="move-tags"${cfg.moveTags ? " checked" : ""} /> 标签从卡片标题剥离为独立标签行</label>
                    <label class="syfe-kanban__check"><input type="checkbox" data-set="full-list-lane-width"${cfg.fullListLaneWidth ? " checked" : ""} /> 列表视图泳道占满宽度</label>
                    <label>元数据位置<select class="b3-select" data-set="inline-metadata-position"><option value="body"${cfg.inlineMetadataPosition === "body" ? " selected" : ""}>卡片正文下方</option><option value="footer"${cfg.inlineMetadataPosition === "footer" ? " selected" : ""}>卡片操作栏下方</option></select></label>
                    <label>归档日期格式<input class="b3-text-field" data-set="archive-date-format" value="${esc(cfg.archiveDateFormat)}" /></label>
                    <label>归档日期分隔符<input class="b3-text-field" data-set="archive-date-separator" value="${esc(cfg.archiveDateSeparator)}" /></label>
                    <label>最大归档卡片数（0=不限）<input class="b3-text-field" data-set="max-archive-size" type="number" min="0" value="${cfg.maxArchiveSize}" /></label>
                    <label class="syfe-kanban__check"><input type="checkbox" data-set="archive-with-date"${cfg.archiveWithDate ? " checked" : ""} /> 归档时附加日期</label>
                    <label class="syfe-kanban__check"><input type="checkbox" data-set="append-archive-date"${cfg.appendArchiveDate ? " checked" : ""} /> 归档日期放在标题后</label>
                    <label>新建笔记目录（留空=看板同目录）<input class="b3-text-field" data-set="new-note-folder" value="${esc(cfg.newNoteFolder)}" placeholder="/data/卡片笔记" /></label>
                    <label>新建笔记模板路径<input class="b3-text-field" data-set="new-note-template" list="syfe-kanban-tpl" value="${esc(cfg.newNoteTemplate)}" placeholder="/data/templates/卡片.md" /></label>
                </div>
                <datalist id="syfe-kanban-tpl"></datalist>
                <label class="syfe-kanban__settings-wide">链接笔记属性（每行 \`key|显示名\`，卡片含 [[笔记]] 时显示属性）
                    <textarea class="b3-text-field" data-set="metadata-keys" rows="3" placeholder="status|状态&#10;priority|优先级">${esc(cfg.metadataKeys.map(m => `${m.key}|${m.label || ""}`).join("\n"))}</textarea>
                </label>
                <label class="syfe-kanban__settings-wide">标签颜色（每行 \`#标签 | 文字色 | 背景色\`，支持父标签继承与 CSS 颜色值）
                    <textarea class="b3-text-field" data-set="tag-colors" rows="3" placeholder="#project | #ffffff | #3575f0&#10;#urgent | #e03131 | #fff0f0">${esc(formatKanbanTagColorLines(cfg.tagColors))}</textarea>
                </label>
                <label class="syfe-kanban__settings-wide">日期颜色（每行 \`today / overdue / upcoming / YYYY-MM-DD [HH:mm] | 文字色 | 背景色\`）
                    <textarea class="b3-text-field" data-set="date-colors" rows="3" placeholder="today | #ffffff | #2f9e44&#10;overdue | #ffffff | #e03131&#10;upcoming | #1971c2 | #e7f5ff">${esc(formatKanbanDateColorLines(cfg.dateColors))}</textarea>
                </label>
                <div class="syfe-kanban__settings-actions">
                    <button class="b3-button" data-set-act="ok">保存设置</button>
                    <button class="b3-button b3-button--cancel" data-set-act="cancel">取消</button>
                </div>
            </div>`,
        });
        const dr = dlg.element;
        void listTemplatesForQuickAdd().then(items => {
            const dl = dr.querySelector("#syfe-kanban-tpl") as HTMLElement | null;
            if (dl) dl.innerHTML = items.map(t => `<option value="${esc(t.path)}">${esc(t.name)}</option>`).join("");
        }).catch(() => { /* ignore */ });
        const inputVal = (key: string): string => {
            const el = dr.querySelector(`[data-set="${key}"]`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
            return el ? String(el.value ?? "") : "";
        };
        const inputChecked = (key: string): boolean => Boolean((dr.querySelector(`[data-set="${key}"]`) as HTMLInputElement | null)?.checked);
        dr.addEventListener("click", (ev) => {
            const btn = (ev.target as HTMLElement).closest("[data-set-act]") as HTMLElement | null;
            if (!btn) return;
            const act = btn.dataset.setAct;
            if (act === "cancel") { dlg.destroy(); return; }
            if (act !== "ok") return;
            const metadataKeys = inputVal("metadata-keys").split(/\r?\n/).map(line => {
                const [keyPart, ...rest] = line.split("|");
                const key = keyPart.trim();
                const label = rest.join("|").trim();
                return key ? (label ? {metadataKey: key, label} : {metadataKey: key}) : null;
            }).filter(Boolean);
            const patch = {
                "lane-width": Math.max(180, Math.min(600, parseInt(inputVal("lane-width"), 10) || 272)),
                "new-card-insertion-method": inputVal("new-card-insertion-method") === "prepend" ? "prepend" : "append",
                "show-checkboxes": inputChecked("show-checkboxes"),
                "hide-card-count": inputChecked("hide-card-count"),
                "show-relative-date": inputChecked("show-relative-date"),
                "link-date-to-daily-note": inputChecked("link-date-to-daily-note"),
                "date-trigger": inputVal("date-trigger").trim() || "@",
                "time-trigger": inputVal("time-trigger").trim() || "@@",
                "date-format": inputVal("date-format").trim() || "YYYY-MM-DD",
                "time-format": inputVal("time-format").trim() || "HH:mm",
                "date-display-format": inputVal("date-display-format").trim() || "YYYY-MM-DD",
                "date-time-display-format": inputVal("date-time-display-format").trim() || "YYYY-MM-DD HH:mm",
                "move-dates": inputChecked("move-dates"),
                "move-tags": inputChecked("move-tags"),
                "full-list-lane-width": inputChecked("full-list-lane-width"),
                "inline-metadata-position": inputVal("inline-metadata-position") === "footer" ? "footer" : "body",
                "tag-colors": parseKanbanTagColorLines(inputVal("tag-colors")),
                "date-colors": parseKanbanDateColorLines(inputVal("date-colors")),
                "archive-date-format": inputVal("archive-date-format").trim() || "YYYY-MM-DD",
                "archive-date-separator": inputVal("archive-date-separator"),
                "max-archive-size": Math.max(0, parseInt(inputVal("max-archive-size"), 10) || 0),
                "archive-with-date": inputChecked("archive-with-date"),
                "append-archive-date": inputChecked("append-archive-date"),
                "new-note-folder": inputVal("new-note-folder").trim(),
                "new-note-template": inputVal("new-note-template").trim(),
                "metadata-keys": metadataKeys,
            };
            // 未变时仍写入归一化后的值；保留原 settings 里的未知字段
            setKanbanSettings(board, patch);
            dirty = true;
            dlg.destroy();
            renderBoard();
            showMessage("看板设置已更新，保存看板后写入文件", 2800, "info");
        });
    };

    lanesEl.addEventListener("click", async (ev) => {
        const target = ev.target as HTMLElement;
        const actEl = target.closest("[data-kanban-act]") as HTMLElement | null;
        if (!actEl) return;
        const act = actEl.dataset.kanbanAct;
        const laneEl = findLane(actEl);
        const laneIndex = Number(laneEl?.dataset.laneIndex ?? -1);
        const cardEl = actEl.closest("[data-card-key]") as HTMLElement | null;
        const cardKey = cardEl?.dataset.cardKey || "";
        const cardLoc = cardKey ? locateCard(cardKey) : null;
        if (act === "add-card" && laneIndex >= 0) {
            ev.preventDefault();
            addCard(laneIndex, laneEl);
        } else if (act === "filter-tag") {
            ev.preventDefault();
            const tag = actEl.dataset.tag || "";
            if (!tag) return;
            filterEl.value = `#${tag}`;
            filterQuery = filterEl.value;
            renderBoard();
        } else if (act === "lane-collapse" && laneIndex >= 0) {
            const cfg = settings();
            const next = board.lanes.map((_, idx) => idx === laneIndex ? !cfg.collapsedLanes[idx] : cfg.collapsedLanes[idx] === true);
            setKanbanSettings(board, { "list-collapse": next });
            dirty = true;
            renderBoard();
        } else if (act === "edit-card" && cardLoc) {
            const next = await promptDialog("编辑卡片", cardLoc.item.card.text);
            if (next === null) return;
            const clean = next.trim();
            if (!clean) return;
            cardLoc.item.card.text = clean;
            dirty = true;
            renderBoard();
        } else if (act === "edit-date" && cardLoc) {
            const cfg = settings();
            const cur = parseKanbanCardDates(cardLoc.item.card.text, cfg).due || "";
            const next = await promptDialog("设置到期日（today / tomorrow / YYYY-MM-DD，留空移除）", cur || formatKanbanDate("YYYY-MM-DD"));
            if (next === null) return;
            cardLoc.item.card.text = setKanbanCardDate(cardLoc.item.card.text, next.trim() || null, cfg);
            dirty = true;
            renderBoard();
        } else if (act === "edit-time" && cardLoc) {
            const cfg = settings();
            const cur = parseKanbanCardDates(cardLoc.item.card.text, cfg).time || "";
            const next = await promptDialog("设置时间（HH:mm，留空移除）", cur || "09:00");
            if (next === null) return;
            cardLoc.item.card.text = setKanbanCardTime(cardLoc.item.card.text, next.trim() || null, cfg);
            dirty = true;
            renderBoard();
        } else if (act === "duplicate-card" && cardLoc) {
            if (!duplicateKanbanCard(board, cardLoc.laneIndex, cardLoc.itemIndex)) return;
            dirty = true;
            renderBoard();
        } else if (act === "archive-card" && cardLoc) {
            if (!archiveKanbanCard(board, cardLoc.laneIndex, cardLoc.itemIndex)) {
                showMessage("归档泳道里的卡片不能再次归档", 2400, "info");
                return;
            }
            dirty = true;
            renderBoard();
            showMessage("已归档卡片", 2000, "info");
        } else if (act === "note-card" && cardLoc) {
            await createNoteFromCard(cardLoc);
        } else if (act === "del-card" && cardLoc) {
            ev.stopPropagation();
            if (!window.confirm(`删除卡片「${cardLoc.item.card.text}」？`)) return;
            board.lanes[cardLoc.laneIndex].items.splice(cardLoc.itemIndex, 1);
            dirty = true;
            renderBoard();
        } else if (act === "del-lane" && laneIndex >= 0) {
            ev.stopPropagation();
            const lane = board.lanes[laneIndex];
            const count = countKanbanCards({...board, lanes: [lane]});
            if (count > 0 && !window.confirm(`分组「${lane.title}」里还有 ${count} 张卡片，确定删除该分组及卡片？`)) return;
            board.lanes.splice(laneIndex, 1);
            const collapsedAfterDelete = board.lanes.map((_, idx) => settings().collapsedLanes[idx + (idx >= laneIndex ? 1 : 0)] === true);
            if (collapsedAfterDelete.some(Boolean)) setKanbanSettings(board, { "list-collapse": collapsedAfterDelete });
            dirty = true;
            renderBoard();
        } else if (act === "lane-complete" && laneIndex >= 0) {
            const lane = board.lanes[laneIndex];
            const next = !isKanbanLaneComplete(lane);
            setKanbanLaneComplete(board, laneIndex, next);
            if (next) {
                for (const it of lane.items) {
                    if (it.kind === "card") it.card.done = true;
                }
            }
            dirty = true;
            renderBoard();
        } else if (act === "lane-left" && laneIndex > 0) {
            const collapsed = [...settings().collapsedLanes];
            [collapsed[laneIndex - 1], collapsed[laneIndex]] = [collapsed[laneIndex] === true, collapsed[laneIndex - 1] === true];
            if (moveKanbanLane(board, laneIndex, laneIndex - 1)) {
                if (collapsed.some(Boolean)) setKanbanSettings(board, { "list-collapse": collapsed });
                dirty = true;
                renderBoard();
            }
        } else if (act === "lane-right" && laneIndex >= 0 && laneIndex < board.lanes.length - 1) {
            const collapsed = [...settings().collapsedLanes];
            [collapsed[laneIndex + 1], collapsed[laneIndex]] = [collapsed[laneIndex] === true, collapsed[laneIndex + 1] === true];
            if (moveKanbanLane(board, laneIndex, laneIndex + 1)) {
                if (collapsed.some(Boolean)) setKanbanSettings(board, { "list-collapse": collapsed });
                dirty = true;
                renderBoard();
            }
        }
    });

    lanesEl.addEventListener("keydown", (ev) => {
        const target = ev.target as HTMLElement;
        if (target.classList.contains("syfe-kanban__addinput") && ev.key === "Enter") {
            ev.preventDefault();
            const laneEl = findLane(target);
            addCard(Number(laneEl?.dataset.laneIndex ?? -1), laneEl);
        }
    });

    lanesEl.addEventListener("change", (ev) => {
        const target = ev.target as HTMLInputElement;
        const act = target.dataset.kanbanAct;
        if (act === "toggle-card") {
            const key = (target.closest("[data-card-key]") as HTMLElement | null)?.dataset.cardKey || "";
            const loc = locateCard(key);
            if (!loc) return;
            loc.item.card.done = target.checked;
            dirty = true;
            renderBoard();
        } else if (act === "lane-title") {
            const laneIndex = Number(findLane(target)?.dataset.laneIndex ?? -1);
            if (laneIndex < 0) return;
            const next = target.value.trim();
            if (!next) {
                target.value = board.lanes[laneIndex].title;
                return;
            }
            board.lanes[laneIndex].title = next;
            markDirty();
        } else if (act === "lane-wip") {
            const laneIndex = Number(findLane(target)?.dataset.laneIndex ?? -1);
            if (laneIndex < 0) return;
            const n = parseInt(target.value, 10);
            board.lanes[laneIndex].wipLimit = Number.isFinite(n) && n > 0 ? Math.min(999, Math.max(1, n)) : null;
            dirty = true;
            renderBoard();
        }
    });

    // 拖拽：把卡片移动到另一泳道/指定卡片之前
    let dragKey = "";
    lanesEl.addEventListener("dragstart", (ev) => {
        const cardEl = (ev.target as HTMLElement).closest("[data-card-key]") as HTMLElement | null;
        if (!cardEl) return;
        dragKey = cardEl.dataset.cardKey || "";
        cardEl.classList.add("is-dragging");
        ev.dataTransfer?.setData("text/plain", dragKey);
        if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
    });
    lanesEl.addEventListener("dragend", () => {
        dragKey = "";
        lanesEl.querySelectorAll(".is-dragging,.is-drop-target,.is-drag-over").forEach(el => el.classList.remove("is-dragging", "is-drop-target", "is-drag-over"));
    });
    lanesEl.addEventListener("dragover", (ev) => {
        const laneEl = findLane(ev.target as HTMLElement);
        if (!laneEl) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
        lanesEl.querySelectorAll(".is-drag-over").forEach(el => { if (el !== laneEl) el.classList.remove("is-drag-over"); });
        laneEl.classList.add("is-drag-over");
        const cardEl = (ev.target as HTMLElement).closest("[data-card-key]") as HTMLElement | null;
        lanesEl.querySelectorAll(".is-drop-target").forEach(el => { if (el !== cardEl) el.classList.remove("is-drop-target"); });
        cardEl?.classList.add("is-drop-target");
    });
    lanesEl.addEventListener("drop", (ev) => {
        const laneEl = findLane(ev.target as HTMLElement);
        if (!laneEl) return;
        ev.preventDefault();
        const key = dragKey || ev.dataTransfer?.getData("text/plain") || "";
        const src = locateCard(key);
        const targetLaneIndex = Number(laneEl.dataset.laneIndex ?? -1);
        if (!src || targetLaneIndex < 0) return;
        const targetCardEl = (ev.target as HTMLElement).closest("[data-card-key]") as HTMLElement | null;
        let targetItemIndex: number | undefined;
        if (targetCardEl) {
            const targetKey = targetCardEl.dataset.cardKey || "";
            const dst = locateCard(targetKey);
            if (dst && dst.laneIndex === targetLaneIndex) {
                if (dst.item === src.item) return;
                targetItemIndex = dst.itemIndex;
            }
        }
        const srcLane = board.lanes[src.laneIndex];
        board.lanes[src.laneIndex].items.splice(src.itemIndex, 1);
        if (targetItemIndex !== undefined && src.laneIndex === targetLaneIndex && src.itemIndex < targetItemIndex) {
            targetItemIndex -= 1;
        }
        const targetLane = board.lanes[targetLaneIndex];
        if (targetItemIndex === undefined) {
            for (let i = 0; i < targetLane.items.length; i++) {
                const it = targetLane.items[i];
                if (it.kind === "raw" && isKanbanCompleteMarker(it.text)) {
                    targetItemIndex = i;
                    break;
                }
            }
            if (targetItemIndex === undefined) targetItemIndex = targetLane.items.length;
        }
        targetLane.items.splice(Math.max(0, Math.min(targetLane.items.length, targetItemIndex)), 0, src.item);
        const targetComplete = isKanbanLaneComplete(targetLane);
        if (targetComplete || isKanbanArchiveLane(targetLane)) {
            src.item.card.done = true;
        } else if (srcLane !== targetLane && isKanbanLaneComplete(srcLane)) {
            src.item.card.done = false;
        }
        dirty = true;
        renderBoard();
    });

    const save = async () => {
        const p = normalizePath(pathEl.value.trim() || path);
        if (!p) {
            showMessage("请填写看板文件路径", 2400, "info");
            return;
        }
        path = p;
        const text = serializeKanbanBoard(board);
        try {
            const dir = dirname(p);
            if (dir && dir !== "/" && p.startsWith("/data/")) {
                try { await mkdir(dir); } catch { /* 已存在 */ }
            }
            await writeFile(p, text);
            const vis = getVisibleMarkdownContent(plugin);
            let synced = false;
            if (vis && normalizePath(vis.path) === p) synced = replaceVisibleMarkdown(plugin, text);
            dirty = false;
            board.hasKanbanFrontmatter = true;
            setStatus(`已保存 · ${stats()}${vis && normalizePath(vis.path) === p && !synced ? "（当前页签未同步，可重开页签查看）" : ""}`);
            showMessage(synced ? "看板已保存并同步当前页签" : "看板已保存", 2600, "info");
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            setStatus(`保存失败：${msg}`);
            showMessage(`保存看板失败：${msg}`, 4200, "error");
        }
    };

    root.querySelector(".syfe-kanban__bar")?.addEventListener("click", async (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-kanban-act]") as HTMLElement | null;
        if (!btn) return;
        const act = btn.dataset.kanbanAct;
        if (act === "save") {
            ev.preventDefault();
            await save();
        } else if (act === "load") {
            ev.preventDefault();
            await load();
        } else if (act === "add-lane") {
            ev.preventDefault();
            const name = await promptDialog("新增分组", "新分组");
            if (!name) return;
            const clean = name.trim();
            if (!clean) return;
            board.lanes.push({title: clean, wipLimit: null, items: []});
            dirty = true;
            renderBoard();
            const inputs = lanesEl.querySelectorAll<HTMLInputElement>(".syfe-kanban__lanetitle");
            inputs[inputs.length - 1]?.focus();
        } else if (act === "archive") {
            ev.preventDefault();
            const moved = archiveDoneKanbanCards(board);
            if (!moved) {
                showMessage("没有已完成卡片可归档", 2200, "info");
                return;
            }
            dirty = true;
            renderBoard();
            showMessage(`已归档 ${moved} 张已完成卡片`, 2400, "info");
        } else if (act === "settings") {
            ev.preventDefault();
            openSettingsDialog();
        }
    });
    root.querySelector(".syfe-kanban__bar")?.addEventListener("change", (ev) => {
        const target = ev.target as HTMLElement;
        if (target === viewEl) {
            viewMode = viewEl.value === "list" || viewEl.value === "table" ? viewEl.value : "board";
            saveViewMode(path, viewMode);
            renderBoard();
        }
    });
    filterEl.addEventListener("input", () => {
        filterQuery = filterEl.value || "";
        renderBoard();
    });
    root.querySelector("#syfe-kanban-close")?.addEventListener("click", () => dialog.destroy());
    root.addEventListener("keydown", (ev: KeyboardEvent) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
            ev.preventDefault();
            ev.stopPropagation();
            void save();
        }
    });

    await load(path);

    const action = opts.action;
    if (action === "view-board" || action === "view-table" || action === "view-list") {
        viewMode = action.slice(5) as KanbanViewMode;
        saveViewMode(path, viewMode);
        viewEl.value = viewMode;
        renderBoard();
        setStatus(`已切换为${viewMode === "table" ? "表格" : viewMode === "list" ? "列表" : "看板"}视图`);
    } else if (action === "add-lane") {
        const name = await promptDialog("新增分组", "新分组");
        if (name && name.trim()) {
            board.lanes.push({title: name.trim(), wipLimit: null, items: []});
            dirty = true;
            renderBoard();
            const inputs = lanesEl.querySelectorAll<HTMLInputElement>(".syfe-kanban__lanetitle");
            inputs[inputs.length - 1]?.focus();
        }
    } else if (action === "archive") {
        const moved = archiveDoneKanbanCards(board);
        if (!moved) {
            showMessage("没有已完成卡片可归档", 2200, "info");
        } else {
            dirty = true;
            renderBoard();
            showMessage(`已归档 ${moved} 张已完成卡片`, 2400, "info");
        }
    } else if (action === "settings") {
        openSettingsDialog();
    }
}