// 日志流共享视图：侧边栏 Dock / 独立页签 / 移动端浮层都用这一份。
//
// 交互对齐 Logseq Journals 的核心习惯：
//   - 按日期分段的连续流，最新在前（可切换正序）；
//   - 今天 / 补写某天：直接创建对应的思源文档；
//   - 每段可跳到思源原生文档编辑，不在插件里造第二套编辑器；
//   - 滚动到哪一段才加载哪一段的正文，避免一次拉几十篇文档拖慢面板。
import {Dialog, showMessage} from "siyuan";
import {getDocBlockDOM, sanitizeProtyleDOM} from "../api/block-io";
import {openSiyuanDoc} from "../components/entry-menu";
import {
    ensureJournalDoc,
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
    destroy(): void;
}

const PAGE_SIZE = 40;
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
                <div class="syfe-journal-backfill__hint">选择一个日期，创建或打开对应的思源日志文档。</div>
                <input class="b3-text-field fn__block" type="date" id="syfe-journal-backfill-date" value="${today}" />
                <div class="syfe-journal-backfill__path" id="syfe-journal-backfill-path"></div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-journal-backfill-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-journal-backfill-ok">创建并打开</button>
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
            const doc = await ensureJournalDoc(target, dateKey);
            close();
            await view.refresh();
            openSiyuanDoc(doc.id, plugin.app);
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
                <button class="syfe-journal__icon-btn" data-journal-action="sort" title="切换时间顺序" aria-label="切换时间顺序">
                    <span class="syfe-journal__sort-label">倒序 ${sortDot(true)}</span>
                </button>
                <button class="syfe-journal__icon-btn" data-journal-action="refresh" title="刷新日志" aria-label="刷新日志">
                    <svg><use xlink:href="#iconRefresh"></use></svg>
                </button>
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
    let renderedDocs = new Map<string, JournalDoc>();

    const setBusy = (busy: boolean) => {
        state.busy = busy;
        host.classList.toggle("syfe-journal--busy", busy);
        host.querySelectorAll("[data-journal-action]").forEach(el => {
            (el as HTMLButtonElement).disabled = busy;
        });
    };

    const loadEntry = async (docId: string, bodyEl: HTMLElement) => {
        if (!alive || bodyEl.dataset.journalState === "loading" || bodyEl.dataset.journalState === "done") return;
        const cached = contentCache.get(docId);
        if (cached !== undefined) {
            bodyEl.innerHTML = cached;
            bodyEl.dataset.journalState = "done";
            return;
        }
        bodyEl.dataset.journalState = "loading";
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

        // 缓存命中时直接填充，不等 Observer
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
        contentCache.clear();
        state.visibleCount = PAGE_SIZE;
        void reload(true);
    };
    window.addEventListener(JOURNALS_CONFIG_CHANGED_EVENT, onConfigChanged);

    const scrollToToday = async () => {
        if (!state.target) return;
        state.today = localDateKey();
        const doc = state.docs.find(d => d.date === state.today);
        if (!doc) return;
        const idx = [...state.docs].sort((a, b) =>
            state.newestFirst ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date))
            .findIndex(d => d.date === state.today);
        if (idx >= state.visibleCount) {
            state.visibleCount = Math.ceil((idx + 1) / PAGE_SIZE) * PAGE_SIZE;
            renderList();
        }
        requestAnimationFrame(() => {
            const entry = listEl.querySelector(`[data-journal-entry="${doc.id}"]`) as HTMLElement | null;
            if (!entry) return;
            entry.scrollIntoView({block: "start", behavior: "smooth"});
            entry.classList.add("syfe-journal__entry--flash");
            setTimeout(() => entry.classList.remove("syfe-journal__entry--flash"), 1200);
        });
    };

    const createToday = async (openAfter: boolean) => {
        if (state.busy || !alive) return;
        state.today = localDateKey();
        const target = state.target || await resolveJournalTarget(plugin.config);
        if (!target) {
            showMessage("没有已打开的笔记本，无法创建日志", 3500, "error");
            return;
        }
        setBusy(true);
        try {
            const doc = await ensureJournalDoc(target, state.today);
            await reload(true);
            if (openAfter) {
                openSiyuanDoc(doc.id, plugin.app);
                return;
            }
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
            if (!state.docs.some(d => d.date === state.today)) void createToday(true);
            else void scrollToToday();
        } else if (action === "today-create") {
            void createToday(true);
        } else if (action === "backfill") {
            if (state.target) mountBackfillDialog(plugin, handle, state.target);
        } else if (action === "sort") {
            state.newestFirst = !state.newestFirst;
            sortLabel.textContent = `${state.newestFirst ? "倒序" : "正序"} ${sortDot(state.newestFirst)}`;
            state.visibleCount = PAGE_SIZE;
            renderList();
            scrollEl.scrollTop = 0;
        } else if (action === "refresh") {
            contentCache.clear();
            void reload(true);
        } else if (action === "more") {
            state.visibleCount += PAGE_SIZE;
            renderList(true);
        } else if (action === "settings") {
            if (typeof plugin.openSettingsPage === "function") plugin.openSettingsPage("virtualTree");
            else showMessage("请到 设置 → 虚拟文档树 配置日志流", 3500, "info");
        }
    };
    host.addEventListener("click", actionHandler);

    const handle: JournalViewHandle = {
        refresh: () => reload(true),
        scrollToToday,
        destroy() {
            alive = false;
            state.generation++;
            observer?.disconnect();
            observer = null;
            window.removeEventListener(JOURNALS_CONFIG_CHANGED_EVENT, onConfigChanged);
            host.removeEventListener("click", actionHandler);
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
