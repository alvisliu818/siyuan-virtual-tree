// 日志流共享视图：侧边栏 Dock / 独立页签 / 移动端浮层都用这一份。
//
// 交互对齐 Logseq Journals 的核心习惯：
//   - 按日期分段的连续流，最新在前（可切换正序）；
//   - 今天 / 补写某天：直接创建对应的思源文档；
//   - 每段内嵌思源原生 Protyle 编辑器，可直接在日志流里输入；
//   - 仍保留「在思源中打开」入口，需要完整文档操作时可跳原生页签；
//   - 滚动到哪一段才加载哪一段的正文，避免一次拉几十篇文档拖慢面板。
import {Dialog, Protyle, showMessage} from "siyuan";
import {getDocBlockDOM, sanitizeProtyleDOM} from "../api/block-io";
import {insertBlockAtDocTop} from "../api/file";
import {openSiyuanDoc} from "../components/entry-menu";
import {
    ensureJournalDoc,
    findJournalDoc,
    JournalDoc,
    JournalTarget,
    journalDateLabel,
    journalDocHPath,
    journalMonthLabel,
    journalWeekday,
    listJournalDocs,
    localDateKey,
    resolveJournalTarget,
} from "./core";
import {CHECKIN_QUESTIONS, listDailyLogs, saveDailyLog, type CheckinKey} from "../utils/daily-log";
import {BUILTIN_JOURNAL_TEMPLATES, findJournalTemplate, renderJournalTemplateBody} from "../utils/journal-template";

export interface IPluginForJournals {
    app: any;
    name: string;
    config: any;
    openSettingsPage?(id: string): void;
}

interface JournalViewState {
    target: JournalTarget | null;
    docs: JournalDoc[];
    visibleCount: number;
    newestFirst: boolean;
    today: string;
    busy: boolean;
    generation: number;
}

export interface JournalViewHandle {
    refresh(): Promise<void>;
    scrollToToday(): Promise<void>;
    scrollToDate(dateKey: string): Promise<void>;
    destroy(): void;
}

const PAGE_SIZE = 40;
const WIDE_MODE_KEY = "syfe-journal-wide";
// 同时挂载的 Protyle 实例上限。日志流是连续文档，全部实例常驻会拖慢滚动；
// 超出时优先回收已经滚出视口、且不在编辑焦点的实例，滚回来再按需重建。
const MAX_MOUNTED_EDITORS = 8;
export const JOURNALS_CONFIG_CHANGED_EVENT = "syfe-journals-config-changed";

function escapeHTML(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function sortDot(newestFirst: boolean): string {
    return newestFirst ? "↓" : "↑";
}

function renderEntry(doc: JournalDoc, today: string): string {
    const isToday = doc.date === today;
    return `
        <article class="syfe-journal__entry${isToday ? " syfe-journal__entry--today" : ""}" data-journal-entry="${escapeHTML(doc.id)}">
            <div class="syfe-journal__entry-head">
                <button class="syfe-journal__date" data-journal-open="${escapeHTML(doc.id)}" title="在思源中打开这篇日志">
                    <span class="syfe-journal__date-main">${escapeHTML(journalDateLabel(doc.date))}</span>
                    <span class="syfe-journal__date-meta">${escapeHTML(journalWeekday(doc.date))}${isToday ? " · 今天" : ""}</span>
                </button>
                <span class="syfe-journal__path" title="${escapeHTML(doc.hpath)}">${escapeHTML(doc.hpath)}</span>
                <button class="syfe-journal__open" data-journal-open="${escapeHTML(doc.id)}" title="在思源中打开" aria-label="在思源中打开">
                    <svg><use xlink:href="#iconOpen"></use></svg>
                </button>
            </div>
            <div class="syfe-journal__body" data-journal-body="${escapeHTML(doc.id)}">
                <div class="syfe-journal__loading">滚动到此处加载…</div>
            </div>
        </article>`;
}

function mountBackfillDialog(plugin: IPluginForJournals, view: JournalViewHandle, target: JournalTarget): void {
    const today = localDateKey();
    const dialog = new Dialog({
        title: "补写日志",
        width: "420px",
        content: `
            <div class="b3-dialog__content syfe-journal-backfill">
                <div class="syfe-journal-backfill__hint">选择一个日期，创建或定位对应的思源日志文档；正文可在日志流内直接编辑。</div>
                <input class="b3-text-field fn__block" type="date" id="syfe-journal-backfill-date" value="${today}" />
                <div class="syfe-journal-backfill__path" id="syfe-journal-backfill-path"></div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-journal-backfill-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-journal-backfill-ok">创建并定位</button>
            </div>`,
    });
    const input = dialog.element.querySelector("#syfe-journal-backfill-date") as HTMLInputElement;
    const pathEl = dialog.element.querySelector("#syfe-journal-backfill-path") as HTMLElement;
    const syncPath = () => {
        const key = String(input.value || today);
        pathEl.textContent = journalDocHPath(target, key);
    };
    syncPath();
    input.addEventListener("input", syncPath);
    const close = () => dialog.destroy();
    const submit = async () => {
        const dateKey = String(input.value || "").trim() || today;
        const ok = dialog.element.querySelector("#syfe-journal-backfill-ok") as HTMLButtonElement;
        ok.disabled = true;
        try {
            await ensureJournalDoc(target, dateKey);
            close();
            await view.refresh();
            await view.scrollToDate(dateKey);
        } catch (e) {
            ok.disabled = false;
            showMessage(`创建日志失败：${e}`, 4000, "error");
        }
    };
    dialog.element.querySelector("#syfe-journal-backfill-ok")!.addEventListener("click", () => void submit());
    dialog.element.querySelector("#syfe-journal-backfill-cancel")!.addEventListener("click", close);
    input.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            e.preventDefault();
            void submit();
        }
    });
    input.focus();
}

function mountJournalTemplateDialog(plugin: IPluginForJournals, view: JournalViewHandle, target: JournalTarget): void {
    const today = localDateKey();
    let selectedTemplateId = BUILTIN_JOURNAL_TEMPLATES[0]?.id || "five-minute";
    const answers: Partial<Record<CheckinKey, string>> = {};
    const dialog = new Dialog({
        title: "用模板写日志",
        width: "640px",
        content: `
            <div class="b3-dialog__content syfe-journal-tpl">
                <div class="syfe-journal-tpl__date">
                    <label>日期 <input class="b3-text-field" type="date" id="syfe-journal-tpl-date" value="${today}"></label>
                    <span class="syfe-journal-tpl__path" id="syfe-journal-tpl-path"></span>
                </div>
                <div class="syfe-journal-tpl__section">选择模板</div>
                <div class="syfe-journal-tpl__grid" id="syfe-journal-tpl-grid">
                    ${BUILTIN_JOURNAL_TEMPLATES.map(t => `<button type="button" class="syfe-journal-tpl__card${t.id === selectedTemplateId ? " is-active" : ""}" data-tpl-id="${escapeHTML(t.id)}">
                        <span class="syfe-journal-tpl__emoji">${t.emoji}</span>
                        <span class="syfe-journal-tpl__name">${escapeHTML(t.name)}</span>
                        <span class="syfe-journal-tpl__desc">${escapeHTML(t.description)}</span>
                    </button>`).join("")}
                </div>
                <div class="syfe-journal-tpl__section">快速打卡（可选）</div>
                <div class="syfe-journal-tpl__checkin" id="syfe-journal-tpl-checkin">
                    ${CHECKIN_QUESTIONS.map(q => `<div class="syfe-journal-tpl__qrow">
                        <span class="syfe-journal-tpl__qlabel">${escapeHTML(q.name)}</span>
                        <span class="syfe-journal-tpl__qopts">${q.options.map(o => `<button type="button" class="syfe-journal-tpl__chip" data-tpl-key="${q.key}" data-tpl-val="${escapeHTML(o.value)}" style="--chip-color:${o.color}" title="${escapeHTML(q.name)}：${escapeHTML(o.label)}">${o.emoji} ${escapeHTML(o.label)}</button>`).join("")}</span>
                    </div>`).join("")}
                </div>
                <div class="syfe-journal-tpl__hint">新建日志会按所选模板生成正文并保存打卡；如果该日期已有日志，只定位、不覆盖已有正文。</div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-journal-tpl-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-journal-tpl-ok">创建并定位</button>
            </div>`,
    });
    const root = dialog.element;
    const dateInput = root.querySelector("#syfe-journal-tpl-date") as HTMLInputElement;
    const pathEl = root.querySelector("#syfe-journal-tpl-path") as HTMLElement;
    const gridEl = root.querySelector("#syfe-journal-tpl-grid") as HTMLElement;
    const checkinEl = root.querySelector("#syfe-journal-tpl-checkin") as HTMLElement;
    const syncPath = () => {
        pathEl.textContent = journalDocHPath(target, String(dateInput.value || today));
    };
    syncPath();
    dateInput.addEventListener("input", syncPath);
    gridEl.addEventListener("click", (ev) => {
        const card = (ev.target as HTMLElement).closest("[data-tpl-id]") as HTMLElement | null;
        if (!card?.dataset.tplId) return;
        selectedTemplateId = card.dataset.tplId;
        gridEl.querySelectorAll("[data-tpl-id]").forEach(el => el.classList.toggle("is-active", (el as HTMLElement).dataset.tplId === selectedTemplateId));
    });
    checkinEl.addEventListener("click", (ev) => {
        const chip = (ev.target as HTMLElement).closest("[data-tpl-key]") as HTMLElement | null;
        if (!chip) return;
        const key = chip.dataset.tplKey as CheckinKey;
        const value = chip.dataset.tplVal || "";
        if (!key || !value) return;
        answers[key] = answers[key] === value ? undefined : value;
        checkinEl.querySelectorAll(`[data-tpl-key="${key}"]`).forEach(el => {
            el.classList.toggle("is-active", (el as HTMLElement).dataset.tplVal === (answers[key] || ""));
        });
    });
    const close = () => dialog.destroy();
    const submit = async () => {
        const dateKey = String(dateInput.value || "").trim() || today;
        const ok = root.querySelector("#syfe-journal-tpl-ok") as HTMLButtonElement;
        ok.disabled = true;
        try {
            const existed = !!(await findJournalDoc(target, dateKey));
            const doc = await ensureJournalDoc(target, dateKey);
            const tpl = findJournalTemplate(selectedTemplateId) || BUILTIN_JOURNAL_TEMPLATES[0];
            if (!existed && tpl) {
                await insertBlockAtDocTop(doc.id, renderJournalTemplateBody(tpl, dateKey, answers));
            }
            const logs = await listDailyLogs(plugin as any);
            const existing = logs.find(e => e.date === dateKey);
            const hasAnswers = Object.values(answers).some(Boolean);
            if (hasAnswers || existing) {
                const picked: Partial<Record<CheckinKey, string>> = {};
                for (const q of CHECKIN_QUESTIONS) {
                    const value = answers[q.key] || (existing as any)?.[q.key];
                    if (value) picked[q.key] = value;
                }
                await saveDailyLog(plugin as any, {
                    ...(existing || {date: dateKey}),
                    date: dateKey,
                    ...picked,
                    template: existed ? existing?.template : selectedTemplateId,
                });
            }
            close();
            await view.refresh();
            await view.scrollToDate(dateKey);
            showMessage(existed ? "已定位到当天已有日志（未覆盖正文）" : `已创建日志：${tpl?.name || selectedTemplateId}`, 2600, "info");
        } catch (e) {
            ok.disabled = false;
            showMessage(`创建模板日志失败：${e}`, 4000, "error");
        }
    };
    root.querySelector("#syfe-journal-tpl-ok")!.addEventListener("click", () => void submit());
    root.querySelector("#syfe-journal-tpl-cancel")!.addEventListener("click", close);
    dateInput.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            e.preventDefault();
            void submit();
        }
    });
}

/**
 * 把日志流挂到 host。返回句柄供页签/Dock 在 destroy 时释放监听与 Observer。
 */
export function mountJournalsView(
    plugin: IPluginForJournals,
    host: HTMLElement,
    opts: {mode: "tab" | "dock" | "dialog"},
): JournalViewHandle {
    const mode = opts.mode;
    const today = localDateKey();
    const state: JournalViewState = {
        target: null,
        docs: [],
        visibleCount: PAGE_SIZE,
        newestFirst: true,
        today,
        busy: false,
        generation: 0,
    };

    host.classList.add("syfe-journal");
    if (mode !== "tab") host.classList.add("syfe-journal--" + mode);
    // 宽屏模式只对独立页签有意义（Dock 只有 340px，对话框本身 960px）。
    // 第一次打开默认铺满页签，用户可在工具栏切回 920px 居中窄屏。
    const canWide = mode === "tab";
    let wide = false;
    if (canWide) {
        try {
            const saved = localStorage.getItem(WIDE_MODE_KEY);
            wide = saved === null ? true : saved === "1";
        } catch {
            wide = true;
        }
    }
    host.classList.toggle("syfe-journal--wide", wide);
    host.innerHTML = `
        <div class="syfe-journal__top">
            <div class="syfe-journal__brand">
                <svg class="syfe-journal__brand-icon"><use xlink:href="#iconCalendar"></use></svg>
                <span class="syfe-journal__title">日志流</span>
                <span class="syfe-journal__target" data-journal-target>加载中…</span>
            </div>
            <div class="syfe-journal__actions">
                <button class="b3-button b3-button--text syfe-journal__btn" data-journal-action="today" title="创建或定位今天">
                    <svg><use xlink:href="#iconCalendar"></use></svg>今天
                </button>
                <button class="b3-button b3-button--text syfe-journal__btn" data-journal-action="backfill" title="补写某一天">
                    <svg><use xlink:href="#iconAdd"></use></svg>补写
                </button>
                <button class="b3-button b3-button--text syfe-journal__btn syfe-journal__btn--tpl" data-journal-action="template" title="用模板写日志（含快速打卡）">
                    <svg><use xlink:href="#iconEdit"></use></svg>模板
                </button>
                <button class="syfe-journal__icon-btn syfe-journal__sort-btn" data-journal-action="sort" title="切换时间顺序" aria-label="切换时间顺序">
                    <span class="syfe-journal__sort-label">倒序 ${sortDot(true)}</span>
                </button>
                <button class="syfe-journal__icon-btn" data-journal-action="refresh" title="刷新日志" aria-label="刷新日志">
                    <svg><use xlink:href="#iconRefresh"></use></svg>
                </button>
                ${canWide ? `<button class="syfe-journal__icon-btn" data-journal-action="wide" title="${wide ? "切换到居中窄屏" : "切换到宽屏模式"}" aria-label="切换宽屏模式" aria-pressed="${wide}">
                    <svg><use xlink:href="#${wide ? "iconContract" : "iconExpand"}"></use></svg>
                </button>` : ""}
                <button class="syfe-journal__icon-btn" data-journal-action="settings" title="日志流设置" aria-label="日志流设置">
                    <svg><use xlink:href="#iconSettings"></use></svg>
                </button>
            </div>
        </div>
        <div class="syfe-journal__scroll">
            <div class="syfe-journal__list"></div>
            <div class="syfe-journal__footer"></div>
        </div>`;

    const scrollEl = host.querySelector(".syfe-journal__scroll") as HTMLElement;
    const listEl = host.querySelector(".syfe-journal__list") as HTMLElement;
    const footerEl = host.querySelector(".syfe-journal__footer") as HTMLElement;
    const targetEl = host.querySelector("[data-journal-target]") as HTMLElement;
    const sortLabel = host.querySelector(".syfe-journal__sort-label") as HTMLElement;

    let alive = true;
    let observer: IntersectionObserver | null = null;
    const contentCache = new Map<string, string>();
    // docId -> 已挂载的 Protyle。日志流直接复用宿主编辑器：输入即写入原生文档，
    // 不再拿 getDocBlockDOM 的只读 HTML 做静态预览。
    const editors = new Map<string, Protyle>();
    let renderedDocs = new Map<string, JournalDoc>();

    const setBusy = (busy: boolean) => {
        state.busy = busy;
        host.classList.toggle("syfe-journal--busy", busy);
        host.querySelectorAll("[data-journal-action]").forEach(el => {
            (el as HTMLButtonElement).disabled = busy;
        });
    };

    // 块图标(gutter)是 position:fixed,只由 Protyle 在鼠标移入时定位一次。
    // 日志流的滚动发生在我们的外层容器里,Protyle 收不到滚动事件,图标就会
    // 停在旧位置、跟着内容拖影(滚动越快越明显)。按思源文档的表现处理:
    // 滚动期间先不显示,停下 120ms 后补发一次同坐标 mousemove,让 Protyle
    // 按当前悬停的块重新定位,再恢复显示。
    let scrollIdleTimer: number | null = null;
    let pointer: {x: number; y: number} | null = null;
    const onPointerTrack = (e: PointerEvent) => {
        pointer = {x: e.clientX, y: e.clientY};
    };
    const onScrollGutters = () => {
        if (!host.classList.contains("syfe-journal--scrolling")) {
            host.classList.add("syfe-journal--scrolling");
        }
        if (scrollIdleTimer) window.clearTimeout(scrollIdleTimer);
        scrollIdleTimer = window.setTimeout(() => {
            scrollIdleTimer = null;
            host.classList.remove("syfe-journal--scrolling");
            // 光标停在日志区且滚完没动过鼠标时,主动告知 Protyle 重新定位块图标
            if (!pointer) return;
            const under = document.elementFromPoint(pointer.x, pointer.y);
            if (!under || !host.contains(under)) return;
            under.dispatchEvent(new MouseEvent("mousemove", {
                bubbles: true,
                clientX: pointer.x,
                clientY: pointer.y,
            }));
        }, 120);
    };
    scrollEl.addEventListener("scroll", onScrollGutters, {passive: true});
    host.addEventListener("pointermove", onPointerTrack, {passive: true});

    const entryBody = (docId: string): HTMLElement | null =>
        listEl.querySelector(`[data-journal-body="${docId}"]`) as HTMLElement | null;

    const isEditingBody = (docId: string): boolean => {
        const body = entryBody(docId);
        const active = document.activeElement;
        return !!(body && active && body.contains(active));
    };

    const destroyEditor = (docId: string, resetBody = true) => {
        const editor = editors.get(docId);
        if (!editor) return;
        editors.delete(docId);
        try {
            // 销毁前把尚未落盘的事务刷出去，避免最后几个字丢在内存里。
            (editor as any).flushPendingTransactions?.();
            editor.destroy();
        } catch { /* 已销毁/内核断开时忽略 */ }
        if (!resetBody) return;
        const body = entryBody(docId);
        if (body && body.isConnected) {
            body.dataset.journalState = "";
            body.innerHTML = `<div class="syfe-journal__loading">滚动到此处加载…</div>`;
        }
    };

    const destroyAllEditors = () => {
        for (const id of [...editors.keys()]) destroyEditor(id, false);
    };

    // 日志流可以很长；只保留视口附近有限个 Protyle，回收滚出视口且没有焦点的实例。
    const reclaimEditors = (keepId: string) => {
        if (editors.size <= MAX_MOUNTED_EDITORS) return;
        const viewport = scrollEl.getBoundingClientRect();
        for (const id of [...editors.keys()]) {
            if (editors.size <= MAX_MOUNTED_EDITORS) break;
            if (id === keepId || isEditingBody(id)) continue;
            const body = entryBody(id);
            if (body && body.isConnected) {
                const rect = body.getBoundingClientRect();
                if (rect.bottom > viewport.top && rect.top < viewport.bottom) continue;
            }
            destroyEditor(id);
        }
    };

    const loadEntry = async (docId: string, bodyEl: HTMLElement) => {
        if (!alive || bodyEl.dataset.journalState === "loading" || bodyEl.dataset.journalState === "done") return;
        const doc = renderedDocs.get(docId);
        if (!doc) return;
        bodyEl.dataset.journalState = "loading";
        bodyEl.innerHTML = `<div class="syfe-journal__loading">加载日志编辑器…</div>`;
        try {
            if (typeof Protyle !== "function") throw new Error("宿主未导出 Protyle");
            // Protyle 构造器会接管传入元素的 class，因此用稳定的外层 + 内层编辑器节点，
            // 外层留给日志流的布局/间距样式。
            const shell = document.createElement("div");
            shell.className = "syfe-journal__editor";
            const editorHost = document.createElement("div");
            shell.appendChild(editorHost);
            bodyEl.innerHTML = "";
            bodyEl.appendChild(shell);

            const editor = new Protyle(plugin.app, editorHost, {
                blockId: doc.id,
                rootId: doc.id,
                notebookId: state.target?.notebook,
                mode: "wysiwyg",
                render: {
                    background: false,
                    title: false,
                    gutter: true,
                    breadcrumb: false,
                    scroll: true,
                },
            });
            if (!alive || !bodyEl.isConnected) {
                try { editor.destroy(); } catch { /* ignore */ }
                return;
            }
            editors.set(docId, editor);
            bodyEl.dataset.journalState = "done";
            reclaimEditors(docId);
        } catch (e) {
            if (!alive) return;
            // 极老版本/移动端宿主没有 Protyle 时退回只读预览，至少不让日志流空白。
            try {
                const dom = await getDocBlockDOM(docId);
                if (!alive || !bodyEl.isConnected) return;
                const safe = sanitizeProtyleDOM(dom || "");
                const html = safe.trim()
                    ? `<div class="syfe-journal__protyle protyle"><div class="protyle-wysiwyg">${safe}</div></div>`
                    : `<div class="syfe-journal__empty-doc">空白日志。点击右上角「在思源中打开」开始写。</div>`;
                contentCache.set(docId, html);
                bodyEl.innerHTML = html;
                bodyEl.dataset.journalState = "done";
            } catch {
                if (!alive) return;
                bodyEl.dataset.journalState = "";
                bodyEl.innerHTML = `<div class="syfe-journal__error">加载失败，点击刷新重试</div>`;
            }
        }
    };

    const observeEntries = () => {
        observer?.disconnect();
        observer = new IntersectionObserver((entries) => {
            for (const en of entries) {
                if (!en.isIntersecting) continue;
                const body = en.target as HTMLElement;
                const id = body.dataset.journalBody || "";
                if (id) void loadEntry(id, body);
            }
        }, {root: scrollEl, rootMargin: "300px 0px"});
        listEl.querySelectorAll("[data-journal-body]").forEach(el => observer!.observe(el));
    };

    const renderList = (keepScroll = false) => {
        const oldTop = scrollEl.scrollTop;
        destroyAllEditors();
        renderedDocs = new Map<string, JournalDoc>();
        const docs = [...state.docs].sort((a, b) =>
            state.newestFirst ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date));
        const visible = docs.slice(0, state.visibleCount);
        visible.forEach(d => renderedDocs.set(d.id, d));

        const hasToday = state.docs.some(d => d.date === state.today);
        let html = "";
        if (!hasToday && docs.length > 0) {
            html += `
                <div class="syfe-journal__today-banner">
                    <span>今天（${journalDateLabel(state.today)}）还没有日志</span>
                    <button class="b3-button b3-button--text" data-journal-action="today-create">创建今天日志</button>
                </div>`;
        }
        if (visible.length === 0) {
            html += `
                <div class="syfe-journal__empty">
                    <div class="syfe-journal__empty-icon">✦</div>
                    <div class="syfe-journal__empty-title">还没有日志文档</div>
                    <div class="syfe-journal__empty-sub">日志会以普通思源文档的形式保存在 ${escapeHTML(state.target ? journalDocHPath(state.target, state.today) : "/journals")}。</div>
                    <button class="b3-button b3-button--outline" data-journal-action="today-create">创建今天日志</button>
                </div>`;
        } else {
            let lastMonth = "";
            for (const doc of visible) {
                const month = journalMonthLabel(doc.date);
                if (month !== lastMonth) {
                    lastMonth = month;
                    html += `<div class="syfe-journal__month">${escapeHTML(month)}</div>`;
                }
                html += renderEntry(doc, state.today);
            }
        }
        listEl.innerHTML = html;
        if (keepScroll) scrollEl.scrollTop = oldTop;

        // 只读兜底缓存命中时直接填充，不等 Observer（正常路径走 Protyle，不写缓存）
        listEl.querySelectorAll("[data-journal-body]").forEach(el => {
            const body = el as HTMLElement;
            const id = body.dataset.journalBody || "";
            const cached = contentCache.get(id);
            if (cached !== undefined) {
                body.innerHTML = cached;
                body.dataset.journalState = "done";
            }
        });
        observeEntries();

        const more = state.docs.length > state.visibleCount;
        footerEl.innerHTML = more
            ? `<button class="b3-button b3-button--text syfe-journal__more" data-journal-action="more">加载更早（剩余 ${state.docs.length - state.visibleCount} 天）</button>`
            : `<div class="syfe-journal__end">${state.docs.length ? "已经到底了" : ""}</div>`;
    };

    const reload = async (keepScroll = false) => {
        if (!alive) return;
        const gen = ++state.generation;
        setBusy(true);
        try {
            const target = await resolveJournalTarget(plugin.config);
            if (gen !== state.generation || !alive) return;
            state.target = target;
            if (!target) {
                targetEl.textContent = "没有已打开的笔记本";
                state.docs = [];
                renderList(keepScroll);
                return;
            }
            const targetPath = target.subPath.includes("{{") ? "/" + target.subPath : target.folderHPath;
            targetEl.textContent = `${target.notebookName} · ${targetPath}`;
            targetEl.title = `${target.notebookName} ${targetPath}`;
            // Dock/页签可能跨午夜常驻，每次刷新按当前本地日期重新判定「今天」
            state.today = localDateKey();
            state.docs = await listJournalDocs(target);
            if (gen !== state.generation || !alive) return;
            if (state.visibleCount < PAGE_SIZE) state.visibleCount = PAGE_SIZE;
            renderList(keepScroll);
        } catch (e) {
            if (!alive || gen !== state.generation) return;
            listEl.innerHTML = `<div class="syfe-journal__error">读取日志失败：${escapeHTML(String(e))}</div>`;
            footerEl.innerHTML = "";
        } finally {
            if (gen === state.generation) setBusy(false);
        }
    };

    // 设置里改了目标笔记本/目录/日期格式后，已经打开的页签和 Dock 立即跟着刷新；
    // 否则它们会一直停留在旧目标上，直到用户手动点刷新。
    const onConfigChanged = () => {
        if (!alive) return;
        destroyAllEditors();
        contentCache.clear();
        state.visibleCount = PAGE_SIZE;
        void reload(true);
    };
    window.addEventListener(JOURNALS_CONFIG_CHANGED_EVENT, onConfigChanged);

    const scrollToDate = async (dateKey: string) => {
        if (!state.target) return;
        const doc = state.docs.find(d => d.date === dateKey);
        if (!doc) return;
        const idx = [...state.docs].sort((a, b) =>
            state.newestFirst ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date))
            .findIndex(d => d.date === dateKey);
        if (idx >= state.visibleCount) {
            state.visibleCount = Math.ceil((idx + 1) / PAGE_SIZE) * PAGE_SIZE;
            renderList();
        }
        const scrollToEntry = (behavior: ScrollBehavior) => {
            const entry = listEl.querySelector(`[data-journal-entry="${doc.id}"]`) as HTMLElement | null;
            if (!entry) return;
            const delta = entry.getBoundingClientRect().top
                - scrollEl.getBoundingClientRect().top
                + scrollEl.scrollTop;
            scrollEl.scrollTo({top: Math.max(0, delta - 6), behavior});
            entry.classList.add("syfe-journal__entry--flash");
            setTimeout(() => entry.classList.remove("syfe-journal__entry--flash"), 1200);
        };
        requestAnimationFrame(() => scrollToEntry("smooth"));
        // Protyle 挂载会改变上方条目高度，延后再校正一次，保证目标日期真的滚到顶部。
        setTimeout(() => scrollToEntry("auto"), 450);
    };

    const scrollToToday = async () => {
        state.today = localDateKey();
        await scrollToDate(state.today);
    };

    const createToday = async () => {
        if (state.busy || !alive) return;
        state.today = localDateKey();
        const target = state.target || await resolveJournalTarget(plugin.config);
        if (!target) {
            showMessage("没有已打开的笔记本，无法创建日志", 3500, "error");
            return;
        }
        setBusy(true);
        try {
            await ensureJournalDoc(target, state.today);
            await reload(true);
            await scrollToToday();
        } catch (e) {
            showMessage(`创建今天日志失败：${e}`, 4000, "error");
        } finally {
            setBusy(false);
        }
    };

    const actionHandler = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        const openEl = target.closest("[data-journal-open]") as HTMLElement | null;
        if (openEl) {
            e.preventDefault();
            const id = openEl.dataset.journalOpen || "";
            if (id) openSiyuanDoc(id, plugin.app);
            return;
        }
        const el = target.closest("[data-journal-action]") as HTMLElement | null;
        if (!el) return;
        const action = el.dataset.journalAction || "";
        if (action === "today") {
            state.today = localDateKey();
            if (!state.docs.some(d => d.date === state.today)) void createToday();
            else void scrollToToday();
        } else if (action === "today-create") {
            void createToday();
        } else if (action === "backfill") {
            if (state.target) mountBackfillDialog(plugin, handle, state.target);
        } else if (action === "template") {
            if (state.target) mountJournalTemplateDialog(plugin, handle, state.target);
        } else if (action === "sort") {
            state.newestFirst = !state.newestFirst;
            sortLabel.textContent = `${state.newestFirst ? "倒序" : "正序"} ${sortDot(state.newestFirst)}`;
            state.visibleCount = PAGE_SIZE;
            renderList();
            scrollEl.scrollTop = 0;
        } else if (action === "refresh") {
            destroyAllEditors();
            contentCache.clear();
            void reload(true);
        } else if (action === "more") {
            state.visibleCount += PAGE_SIZE;
            renderList(true);
        } else if (action === "wide") {
            wide = !host.classList.contains("syfe-journal--wide");
            host.classList.toggle("syfe-journal--wide", wide);
            try {
                localStorage.setItem(WIDE_MODE_KEY, wide ? "1" : "0");
            } catch {
                // localStorage 不可用时只在本次会话生效
            }
            el.title = wide ? "切换到居中窄屏" : "切换到宽屏模式";
            el.setAttribute("aria-pressed", wide ? "true" : "false");
            el.innerHTML = `<svg><use xlink:href="#${wide ? "iconContract" : "iconExpand"}"></use></svg>`;
        } else if (action === "settings") {
            if (typeof plugin.openSettingsPage === "function") plugin.openSettingsPage("virtualTree");
            else showMessage("请到 设置 → 虚拟文档树 配置日志流", 3500, "info");
        }
    };
    host.addEventListener("click", actionHandler);

    const handle: JournalViewHandle = {
        refresh: () => reload(true),
        scrollToToday,
        scrollToDate,
        destroy() {
            alive = false;
            state.generation++;
            observer?.disconnect();
            observer = null;
            destroyAllEditors();
            window.removeEventListener(JOURNALS_CONFIG_CHANGED_EVENT, onConfigChanged);
            host.removeEventListener("click", actionHandler);
            scrollEl.removeEventListener("scroll", onScrollGutters);
            host.removeEventListener("pointermove", onPointerTrack);
            if (scrollIdleTimer) {
                window.clearTimeout(scrollIdleTimer);
                scrollIdleTimer = null;
            }
            host.classList.remove("syfe-journal--scrolling");
            contentCache.clear();
            renderedDocs.clear();
        },
    };

    void reload(false);
    return handle;
}

/** 移动端没有自定义页签：把同一套视图装进 Dialog */
export function openJournalsDialog(plugin: IPluginForJournals): void {
    const dialog = new Dialog({
        title: "日志流",
        width: "min(960px, 96vw)",
        content: `<div class="syfe-journal-dialog__host"></div>`,
    });
    const host = dialog.element.querySelector(".syfe-journal-dialog__host") as HTMLElement;
    const view = mountJournalsView(plugin, host, {mode: "dialog"});
    (dialog as any).__journalView = view;
    dialog.element.addEventListener("click", (e) => {
        // 兜底：Dialog 内点击关闭按钮时离开
        const t = e.target as HTMLElement;
        if (t.closest(".b3-dialog__close")) view.destroy();
    });
}
