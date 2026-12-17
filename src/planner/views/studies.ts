// 「学习」视图：Momentum Studies 按功能并入规划器。
// 主题分组 + 可自定义状态列（最多 5 列，done 列保护）+ 看板/列表切换 + 卡片增删改与拖拽排序。
import {confirm, showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    addStudyCard,
    addStudyColumn,
    addStudyTopic,
    deleteStudyCard,
    deleteStudyColumn,
    deleteStudyTopic,
    getStudies,
    moveStudyCard,
    moveStudyColumn,
    setStudyCardStatus,
    updateStudyCard,
    updateStudyColumn,
    updateStudyTopic,
} from "../store";
import {emptyState, escapeHTML} from "../ui-common";
import {StudyCard, StudyColumn, StudyTopic} from "../types";
import {ringProgressSVG} from "../../utils/charts";

let studyTopicFilter = "all";
let studyMode: "kanban" | "list" = "kanban";
let studyDraft: {id: string | null; status: string; topic: string} | null = null;
let studyTopicForm: {mode: "add"} | {mode: "rename"; oldName: string} | null = null;
let studyColForm: {mode: "add"} | {mode: "rename"; id: string} | null = null;

const COL_COLORS = ["#7c3aed", "#3b82f6", "#16a34a", "#f59e0b", "#ef4444"];

function cleanLabel(s: string): string {
    return s.replace(/^[^\p{L}\p{N}]+/u, "").trim() || s;
}

function splitEmoji(name: string): {emoji: string; text: string} {
    const m = name.match(/^([^\p{L}\p{N}]+)\s*(.*)$/u);
    return m ? {emoji: m[1].trim(), text: m[2] || name} : {emoji: "", text: name};
}

function effectiveTopics(studies: ReturnType<typeof getStudies>): StudyTopic[] {
    const out: StudyTopic[] = studies.topics.slice();
    for (const c of studies.cards) {
        if (c.topic && !out.some(t => t.name === c.topic)) {
            out.push({id: c.topic.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name: c.topic, emoji: "📚"});
        }
    }
    return out;
}

function doneCol(columns: StudyColumn[]): string {
    return columns.some(c => c.id === "done") ? "done" : columns[columns.length - 1].id;
}

function effStatus(card: StudyCard, columns: StudyColumn[]): string {
    return columns.some(c => c.id === card.status) ? card.status : columns[0].id;
}

function cardsForColumn(cards: StudyCard[], colId: string, columns: StudyColumn[]): StudyCard[] {
    return cards
        .filter(c => effStatus(c, columns) === colId)
        .sort((a, b) => (a.order - b.order) || b.modified - a.modified);
}

export function renderStudies(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const studies = getStudies();
    const columns = studies.columns;
    const topics = effectiveTopics(studies);
    if (studyTopicFilter !== "all" && !topics.some(t => t.name === studyTopicFilter)) studyTopicFilter = "all";
    const filtered = studies.cards.filter(c => studyTopicFilter === "all" || c.topic === studyTopicFilter);
    const doneId = doneCol(columns);
    const doneCount = filtered.filter(c => effStatus(c, columns) === doneId).length;
    const total = filtered.length;
    const activeTopic = topics.find(t => t.name === studyTopicFilter);

    const topicOptions = topics.length ? topics.map(t => t.name) : ["General"];

    const statsHTML = columns.slice(0, 3).map((col, i) => {
        const cnt = filtered.filter(c => effStatus(c, columns) === col.id).length;
        const pct = total ? Math.round((cnt / total) * 100) : 0;
        return `<div class="syfe-study__stat">
            ${ringProgressSVG(cnt, {size: 64, thickness: 7, max: Math.max(1, total), color: COL_COLORS[i % COL_COLORS.length], label: String(cnt), sub: `${pct}%`})}
            <span>${escapeHTML(cleanLabel(col.name))}</span>
        </div>`;
    }).join("");

    const draftHTML = studyDraft ? (() => {
        const card = studyDraft.id ? studies.cards.find(c => c.id === studyDraft!.id) : null;
        const rawTopic = card?.topic || studyDraft.topic || (studyTopicFilter !== "all" ? studyTopicFilter : "");
        const statusVal = card?.status || studyDraft.status || columns[0].id;
        const safeTopic = rawTopic || topicOptions[0];
        return `<div class="syfe-study__panel syfe-study__draft" id="study-draft">
            <div class="syfe-study__panelhead"><span>${card ? "编辑学习卡片" : "新建学习卡片"}</span><span class="syfe-pl__small">${card ? escapeHTML(card.id) : ""}</span></div>
            <div class="syfe-study__formrow">
                <input class="b3-text-field syfe-study__flex" id="study-f-title" placeholder="卡片标题" value="${escapeHTML(card?.title || "")}">
                <input class="b3-text-field" id="study-f-topic" list="study-topic-list" placeholder="主题" value="${escapeHTML(safeTopic)}">
                <datalist id="study-topic-list">${topicOptions.map(t => `<option value="${escapeHTML(t)}"></option>`).join("")}</datalist>
                <input class="b3-text-field" id="study-f-subtopic" placeholder="子主题（可选）" value="${escapeHTML(card?.subtopic || "")}">
                <select class="b3-select" id="study-f-status">
                    ${columns.map(c => `<option value="${escapeHTML(c.id)}"${c.id === statusVal ? " selected" : ""}>${escapeHTML(c.name)}</option>`).join("")}
                </select>
                <input class="b3-text-field syfe-study__flex" id="study-f-url" placeholder="链接 URL（可选）" value="${escapeHTML(card?.url || "")}">
            </div>
            <div class="syfe-study__formrow">
                <button class="b3-button b3-button--outline" id="study-f-save">${card ? "保存修改" : "创建卡片"}</button>
                <button class="b3-button b3-button--text" id="study-f-cancel">取消</button>
            </div>
        </div>`;
    })() : "";

    const topicFormHTML = studyTopicForm ? (() => {
        const form = studyTopicForm!;
        const renaming = form.mode === "rename" ? topics.find(t => t.name === form.oldName) : null;
        const parts = renaming ? splitEmoji(renaming.name) : {emoji: "📚", text: ""};
        return `<div class="syfe-study__inlineform">
            <input class="b3-text-field syfe-study__emoji" id="study-t-emoji" placeholder="📚" value="${escapeHTML(renaming?.emoji || parts.emoji || "📚")}">
            <input class="b3-text-field" id="study-t-name" placeholder="主题名称" value="${escapeHTML(renaming ? parts.text : "")}">
            <button class="b3-button b3-button--outline" id="study-t-save">${renaming ? "保存主题" : "创建主题"}</button>
            <button class="b3-button b3-button--text" id="study-t-cancel">取消</button>
        </div>`;
    })() : "";

    const colFormHTML = studyColForm ? (() => {
        const form = studyColForm!;
        const renaming = form.mode === "rename" ? columns.find(c => c.id === form.id) : null;
        const parts = renaming ? splitEmoji(renaming.name) : {emoji: "", text: ""};
        return `<div class="syfe-study__inlineform">
            <input class="b3-text-field syfe-study__emoji" id="study-col-emoji" placeholder="🔄" value="${escapeHTML(parts.emoji)}">
            <input class="b3-text-field" id="study-col-name" placeholder="状态列名称（最多 5 列）" value="${escapeHTML(renaming ? parts.text : "")}">
            <button class="b3-button b3-button--outline" id="study-col-save">${renaming ? "保存列" : "添加列"}</button>
            <button class="b3-button b3-button--text" id="study-col-cancel">取消</button>
        </div>`;
    })() : "";

    let bodyHTML = "";
    if (studyMode === "kanban") {
        bodyHTML = `<div class="syfe-study__board">
            ${columns.map((col, i) => {
        const colCards = cardsForColumn(filtered, col.id, columns);
        const color = COL_COLORS[i % COL_COLORS.length];
        const isDone = col.id === doneId;
        const visible = isDone && colCards.length > 7 ? colCards.slice(0, 7) : colCards;
        const more = isDone && colCards.length > 7 ? colCards.slice(7) : [];
        const cardHTML = (c: StudyCard) => `<div class="syfe-study__card${isDone ? " is-done" : ""}" draggable="true" data-study-card="${escapeHTML(c.id)}">
                    <div class="syfe-study__cardtop">
                        <span class="syfe-study__badge">${escapeHTML((c.subtopic || c.topic || "").toUpperCase())}</span>
                        <span class="syfe-study__cardacts">
                            ${c.url ? `<button type="button" class="syfe-study__iconbtn" data-study-open="${escapeHTML(c.id)}" title="打开链接">↗</button>` : ""}
                            <button type="button" class="syfe-study__iconbtn" data-study-edit="${escapeHTML(c.id)}" title="编辑">✎</button>
                            <button type="button" class="syfe-study__iconbtn" data-study-del="${escapeHTML(c.id)}" title="删除">🗑</button>
                            <button type="button" class="syfe-study__togglebtn" data-study-toggle="${escapeHTML(c.id)}" title="${isDone ? "恢复未完成" : "标记完成"}">${isDone ? "↺" : "○"}</button>
                        </span>
                    </div>
                    <div class="syfe-study__cardtitle">${escapeHTML(c.title)}</div>
                    <div class="syfe-study__cardmeta"><span>📅 ${escapeHTML(c.date.slice(5))}</span>${c.url ? `<span>🔗</span>` : ""}</div>
                </div>`;
        return `<div class="syfe-study__col" data-study-col="${escapeHTML(col.id)}" style="--study-col:${color}">
                    <div class="syfe-study__colhead">
                        <span class="syfe-study__coltitle" style="color:${color}">${escapeHTML(col.name)}</span>
                        <span class="syfe-study__colcount" style="background:${color}">${colCards.length}</span>
                        <span class="syfe-study__coltools">
                            ${i > 0 ? `<button type="button" class="syfe-study__iconbtn" data-study-col-move="${escapeHTML(col.id)}" data-dir="-1" title="左移列">◀</button>` : ""}
                            ${i < columns.length - 1 ? `<button type="button" class="syfe-study__iconbtn" data-study-col-move="${escapeHTML(col.id)}" data-dir="1" title="右移列">▶</button>` : ""}
                            ${!isDone ? `<button type="button" class="syfe-study__iconbtn" data-study-col-rename="${escapeHTML(col.id)}" title="重命名列">✎</button>
                            <button type="button" class="syfe-study__iconbtn" data-study-col-del="${escapeHTML(col.id)}" title="删除列">×</button>` : ""}
                        </span>
                    </div>
                    <div class="syfe-study__colbody" data-study-colbody="${escapeHTML(col.id)}">
                        ${visible.map(cardHTML).join("")}
                        ${more.length ? `<details class="syfe-study__more"><summary>显示其余 ${more.length} 张</summary>${more.map(cardHTML).join("")}</details>` : ""}
                    </div>
                    <button type="button" class="syfe-study__addcard" data-study-add-card="${escapeHTML(col.id)}">+ 添加卡片</button>
                </div>`;
    }).join("")}
        </div>`;
    } else {
        // 列表视图：按主题分组，已完成折叠
        const groups = new Map<string, StudyCard[]>();
        for (const c of filtered) {
            const key = c.topic || "未分类";
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key)!.push(c);
        }
        const rowHTML = (c: StudyCard, done: boolean) => {
            const col = columns.find(x => x.id === effStatus(c, columns));
            return `<div class="syfe-study__listitem${done ? " is-done" : ""}" data-study-card="${escapeHTML(c.id)}">
                <span class="syfe-study__circle${done ? " on" : ""}" data-study-toggle="${escapeHTML(c.id)}" title="${done ? "恢复未完成" : "标记完成"}">${done ? "●" : "○"}</span>
                <div class="syfe-study__listmain">
                    <div class="syfe-study__listtitle" data-study-open-title="${escapeHTML(c.id)}">${escapeHTML(c.title)}</div>
                    <div class="syfe-pl__small">${escapeHTML(col?.name || "")}${c.subtopic ? ` · ${escapeHTML(c.subtopic)}` : ""}${c.url ? " · 🔗" : ""}</div>
                </div>
                <button type="button" class="syfe-study__iconbtn" data-study-edit="${escapeHTML(c.id)}" title="编辑">✎</button>
                <button type="button" class="syfe-study__iconbtn" data-study-del="${escapeHTML(c.id)}" title="删除">🗑</button>
            </div>`;
        };
        bodyHTML = groups.size
            ? `<div class="syfe-study__lists">${Array.from(groups.entries()).map(([topicName, cards]) => {
                const open = cards.filter(c => effStatus(c, columns) !== doneId);
                const doneCards = cards.filter(c => effStatus(c, columns) === doneId);
                return `<div class="syfe-study__listcard">
                    <div class="syfe-study__listcardhead"><b>${escapeHTML(topicName)}</b><span class="syfe-pl__small">${cards.length} 张</span>
                        <span class="fn__flex-1"></span>
                        <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-study-add-topic="${escapeHTML(topicName)}">+ 添加卡片</button>
                    </div>
                    ${open.map(c => rowHTML(c, false)).join("") || `<div class="syfe-pl__small">没有进行中的卡片</div>`}
                    ${doneCards.length ? `<details class="syfe-study__more"><summary>已完成 (${doneCards.length})</summary>${doneCards.map(c => rowHTML(c, true)).join("")}</details>` : ""}
                </div>`;
            }).join("")}</div>`
            : emptyState("还没有学习卡片", "点「+ 添加卡片」创建，按主题和状态列组织学习计划");
    }

    container.innerHTML = `<div class="syfe-study">
        <div class="syfe-study__header">
            <div>
                <div class="syfe-study__title">📚 学习看板</div>
                <div class="syfe-pl__small">主题分组 · 状态列可自定义 · 看板 / 列表切换</div>
            </div>
            <div class="syfe-study__modes">
                <button type="button" class="b3-button syfe-study__modebtn${studyMode === "kanban" ? " is-active" : ""}" data-study-mode="kanban">📋 看板</button>
                <button type="button" class="b3-button syfe-study__modebtn${studyMode === "list" ? " is-active" : ""}" data-study-mode="list">📃 列表</button>
            </div>
            <div class="syfe-study__stats">${statsHTML}</div>
        </div>

        <div class="syfe-study__tabs">
            <button type="button" class="syfe-study__tab${studyTopicFilter === "all" ? " is-active" : ""}" data-study-topic="all">📚 全部</button>
            ${topics.map(t => `<button type="button" class="syfe-study__tab${studyTopicFilter === t.name ? " is-active" : ""}" data-study-topic="${escapeHTML(t.name)}">${escapeHTML(t.emoji)} ${escapeHTML(t.name)}</button>`).join("")}
            <button type="button" class="syfe-study__tab syfe-study__tab--add" id="study-topic-add">+ 主题</button>
        </div>
        ${topicFormHTML}
        ${studyMode === "kanban" ? `<div class="syfe-study__boardbar">
            <span class="syfe-study__boardtitle">${activeTopic ? `${escapeHTML(activeTopic.emoji)} ${escapeHTML(activeTopic.name)}` : "📚 全部主题"}</span>
            <span class="fn__flex-1"></span>
            ${activeTopic ? `<button type="button" class="b3-button b3-button--text syfe-pl__minibtn" id="study-topic-rename">重命名主题</button>
            <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" id="study-topic-delete">删除主题</button>` : ""}
            <button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="study-col-add">+ 状态列</button>
        </div>` : ""}
        ${colFormHTML}
        ${draftHTML}
        ${bodyHTML}
    </div>`;

    bindStudiesEvents(ctx);
}

function bindStudiesEvents(ctx: ViewCtx): void {
    const {plugin, container} = ctx;
    const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
    const refresh = () => renderStudies(ctx);

    container.querySelectorAll("[data-study-mode]").forEach(btn => {
        btn.addEventListener("click", () => {
            studyMode = (btn as HTMLElement).dataset.studyMode === "list" ? "list" : "kanban";
            refresh();
        });
    });
    container.querySelectorAll("[data-study-topic]").forEach(btn => {
        btn.addEventListener("click", () => {
            studyTopicFilter = (btn as HTMLElement).dataset.studyTopic || "all";
            studyDraft = null;
            refresh();
        });
    });

    q("#study-topic-add")?.addEventListener("click", () => {
        studyTopicForm = {mode: "add"};
        refresh();
    });
    q("#study-topic-rename")?.addEventListener("click", () => {
        if (studyTopicFilter !== "all") {
            studyTopicForm = {mode: "rename", oldName: studyTopicFilter};
            refresh();
        }
    });
    q("#study-topic-delete")?.addEventListener("click", () => {
        const name = studyTopicFilter;
        if (name === "all") return;
        confirm("删除主题", `删除主题「${name}」？（卡片保留，主题标签仍显示在全部中）`, () => {
            deleteStudyTopic(plugin, name);
            studyTopicFilter = "all";
            refresh();
        });
    });
    q("#study-t-cancel")?.addEventListener("click", () => {
        studyTopicForm = null;
        refresh();
    });
    q("#study-t-save")?.addEventListener("click", () => {
        const form = studyTopicForm;
        if (!form) return;
        const emoji = (q("#study-t-emoji") as HTMLInputElement | null)?.value.trim() || "📚";
        const name = (q("#study-t-name") as HTMLInputElement | null)?.value.trim() || "";
        if (!name) {
            showMessage("请输入主题名称", 1800, "error");
            return;
        }
        if (form.mode === "add") {
            const t = addStudyTopic(plugin, {name, emoji});
            if (t) studyTopicFilter = t.name;
        } else {
            updateStudyTopic(plugin, form.oldName, {name, emoji});
            if (studyTopicFilter === form.oldName) studyTopicFilter = name;
        }
        studyTopicForm = null;
        refresh();
    });

    q("#study-col-add")?.addEventListener("click", () => {
        if (getStudies().columns.length >= 5) {
            showMessage("最多 5 个状态列", 2000, "error");
            return;
        }
        studyColForm = {mode: "add"};
        refresh();
    });
    container.querySelectorAll("[data-study-col-rename]").forEach(btn => {
        btn.addEventListener("click", () => {
            studyColForm = {mode: "rename", id: (btn as HTMLElement).dataset.studyColRename || ""};
            refresh();
        });
    });
    q("#study-col-cancel")?.addEventListener("click", () => {
        studyColForm = null;
        refresh();
    });
    q("#study-col-save")?.addEventListener("click", () => {
        const form = studyColForm;
        if (!form) return;
        const emoji = (q("#study-col-emoji") as HTMLInputElement | null)?.value.trim() || "";
        const name = (q("#study-col-name") as HTMLInputElement | null)?.value.trim() || "";
        if (!name) {
            showMessage("请输入状态列名称", 1800, "error");
            return;
        }
        if (form.mode === "add") {
            const col = addStudyColumn(plugin, {name, emoji});
            if (!col) showMessage("添加失败（名称重复或列数已满）", 2200, "error");
        } else {
            updateStudyColumn(plugin, form.id, {name, emoji});
        }
        studyColForm = null;
        refresh();
    });

    container.querySelectorAll("[data-study-col-move]").forEach(btn => {
        btn.addEventListener("click", () => {
            const el = btn as HTMLElement;
            moveStudyColumn(plugin, el.dataset.studyColMove || "", Number(el.dataset.dir) === -1 ? -1 : 1);
            refresh();
        });
    });
    container.querySelectorAll("[data-study-col-del]").forEach(btn => {
        btn.addEventListener("click", () => {
            const id = (btn as HTMLElement).dataset.studyColDel || "";
            const col = getStudies().columns.find(c => c.id === id);
            if (!col) return;
            if (id === "done") {
                showMessage("完成列不能删除", 1800, "error");
                return;
            }
            confirm("删除状态列", `删除列「${cleanLabel(col.name)}」？卡片会移到第一列。`, () => {
                deleteStudyColumn(plugin, id);
                refresh();
            });
        });
    });

    container.querySelectorAll("[data-study-add-card]").forEach(btn => {
        btn.addEventListener("click", () => {
            const status = (btn as HTMLElement).dataset.studyAddCard || getStudies().columns[0].id;
            const topics = effectiveTopics(getStudies());
            const topic = studyTopicFilter !== "all" ? studyTopicFilter : (topics[0]?.name || "General");
            studyDraft = {id: null, status, topic};
            refresh();
        });
    });
    container.querySelectorAll("[data-study-add-topic]").forEach(btn => {
        btn.addEventListener("click", () => {
            const topic = (btn as HTMLElement).dataset.studyAddTopic || "";
            studyDraft = {id: null, status: getStudies().columns[0].id, topic: topic === "未分类" ? "" : topic};
            refresh();
        });
    });
    q("#study-f-cancel")?.addEventListener("click", () => {
        studyDraft = null;
        refresh();
    });
    q("#study-f-save")?.addEventListener("click", () => {
        const draft = studyDraft;
        if (!draft) return;
        const title = (q("#study-f-title") as HTMLInputElement | null)?.value.trim() || "";
        if (!title) {
            showMessage("请输入卡片标题", 1800, "error");
            return;
        }
        const topic = (q("#study-f-topic") as HTMLInputElement | null)?.value.trim() || "General";
        const subtopic = (q("#study-f-subtopic") as HTMLInputElement | null)?.value.trim() || "";
        const status = (q("#study-f-status") as HTMLSelectElement | null)?.value || draft.status;
        const url = (q("#study-f-url") as HTMLInputElement | null)?.value.trim() || "";
        if (draft.id) {
            updateStudyCard(plugin, draft.id, {title, topic, subtopic, status, url});
        } else {
            addStudyCard(plugin, {title, topic, subtopic, status, url});
        }
        studyDraft = null;
        refresh();
    });

    // 卡片操作（事件委托）
    container.querySelector(".syfe-study")?.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const edit = target.closest("[data-study-edit]") as HTMLElement | null;
        if (edit) {
            const id = edit.dataset.studyEdit || "";
            const card = getStudies().cards.find(c => c.id === id);
            if (card) {
                studyDraft = {id: card.id, status: card.status, topic: card.topic};
                refresh();
            }
            return;
        }
        const del = target.closest("[data-study-del]") as HTMLElement | null;
        if (del) {
            const id = del.dataset.studyDel || "";
            const card = getStudies().cards.find(c => c.id === id);
            if (!card) return;
            confirm("删除学习卡片", `删除卡片「${card.title}」？`, () => {
                deleteStudyCard(plugin, id);
                refresh();
            });
            return;
        }
        const toggle = target.closest("[data-study-toggle]") as HTMLElement | null;
        if (toggle) {
            const id = toggle.dataset.studyToggle || "";
            const card = getStudies().cards.find(c => c.id === id);
            if (!card) return;
            const cols = getStudies().columns;
            const doneId = doneCol(cols);
            setStudyCardStatus(plugin, id, effStatus(card, cols) === doneId ? cols[0].id : doneId);
            refresh();
            return;
        }
        const openBtn = target.closest("[data-study-open]") as HTMLElement | null;
        if (openBtn) {
            const card = getStudies().cards.find(c => c.id === openBtn.dataset.studyOpen);
            if (card?.url) window.open(card.url, "_blank");
            return;
        }
        const titleBtn = target.closest("[data-study-open-title]") as HTMLElement | null;
        if (titleBtn) {
            const id = titleBtn.dataset.studyOpenTitle || "";
            const card = getStudies().cards.find(c => c.id === id);
            if (!card) return;
            if (card.url) window.open(card.url, "_blank");
            else {
                studyDraft = {id: card.id, status: card.status, topic: card.topic};
                refresh();
            }
        }
    });

    // 看板拖拽
    container.querySelectorAll(".syfe-study__colbody").forEach(body => {
        const colId = (body as HTMLElement).dataset.studyColbody || "";
        body.addEventListener("dragover", (ev) => {
            ev.preventDefault();
            body.classList.add("is-drop");
        });
        body.addEventListener("dragleave", () => body.classList.remove("is-drop"));
        body.addEventListener("drop", (ev) => {
            ev.preventDefault();
            body.classList.remove("is-drop");
            const dt = (ev as DragEvent).dataTransfer;
            const id = dt?.getData("text/plain") || "";
            if (!id) return;
            const y = (ev as DragEvent).clientY;
            const cards = Array.from(body.querySelectorAll(".syfe-study__card:not(.is-dragging)")) as HTMLElement[];
            let afterId: string | null = null;
            let closestOffset = -Infinity;
            for (const el of cards) {
                const box = el.getBoundingClientRect();
                const offset = y - box.top - box.height / 2;
                if (offset < 0 && offset > closestOffset) {
                    closestOffset = offset;
                    afterId = el.dataset.studyCard || null;
                }
            }
            moveStudyCard(plugin, id, colId, afterId);
            refresh();
        });
    });
    container.querySelectorAll(".syfe-study__card[draggable=true]").forEach(card => {
        card.addEventListener("dragstart", (ev) => {
            const id = (card as HTMLElement).dataset.studyCard || "";
            (ev as DragEvent).dataTransfer?.setData("text/plain", id);
            card.classList.add("is-dragging");
        });
        card.addEventListener("dragend", () => card.classList.remove("is-dragging"));
    });
}