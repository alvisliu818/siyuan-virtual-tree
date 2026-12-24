// 思源文档属性:侧边 dock 与文档标题下面板共用的渲染/编辑组件。
//
// 一份数据(getBlockAttrs)、一份渲染,两处挂载互相同步:任一处改完写内核后广播
// DOC_PROPERTIES_CHANGED_EVENT,另一处刷新;自己写的带 source uid,跳过以免重建
// DOM 打断正在输入的光标。
import {Menu, showMessage} from "siyuan";
import {
    BUILTIN_PROPS, PROP_TYPE_LABELS, PropEntry, customKey, isValidPropName, loadEntries,
    parseListValue, parseSchema, removeEntry, saveEntry, schemaFor, serializeListValue,
    suggestNames, suggestValues, DOC_PROPERTIES_CHANGED_EVENT,
} from "./store";
import {
    LinkSegment, attachLinkAutocomplete, linkViewHTML, normalizeLinkValue, openLinkContextMenu,
    openSiyuanLink, parsePropValue, searchLinkTargets,
} from "./link";

let panelSeq = 0;

const INLINE_COLLAPSED_KEY = "syfe-doc-properties-inline-collapsed";
let inlineCollapsed = false;
try {
    inlineCollapsed = window.localStorage.getItem(INLINE_COLLAPSED_KEY) === "1";
} catch {
    // localStorage 不可用时仅保留当前会话内的折叠状态
}

export interface DocPropertiesPanelHandle {
    element: HTMLElement;
    refresh(): void;
    dispose(): void;
}

export interface DocPropertiesPanelOptions {
    plugin: any;
    /** 每次刷新现读:焦点所在块优先,无焦点块时回退当前文档(块 id 同样适用于 getBlockAttrs) */
    getDocId: () => string | null;
    /** 外部宿主元素;不传则自己建一个 div */
    host?: HTMLElement;
    /** 面板标题(如「块属性」/「文档属性」),让使用者知道当前正在看谁的属性 */
    getLabel?: () => string;
    /** full = 侧边 dock 完整表格;/ inline = 页面名下方、与子文档同款的紧凑可编辑面板 */
    variant?: "full" | "inline";
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function toDateTimeInput(v: string): string {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) ? v.slice(0, 16) : "";
}

function isListType(type: string): boolean {
    return type === "list" || type === "tags";
}

function chipHTML(value: string, idx: number, key: string, type: string): string {
    const linked = linkViewHTML(value);
    const body = linked || `<span class="syfe-dp__plain">${esc(value)}</span>`;
    const title = type === "tags" ? "点击名称打开 · 右键链接 · 点 × 移除" : "右键链接可编辑 · 点 × 移除";
    return `<span class="syfe-dp__chip" data-idx="${idx}" title="${esc(title)}">
        <span class="syfe-dp__chip-body">${body}</span>
        <button class="syfe-dp__chip-del" data-act="chip-del" data-key="${esc(key)}" data-idx="${idx}" title="移除该值">×</button>
    </span>`;
}

function controlHTML(e: PropEntry, listId: string): string {
    const v = esc(e.value);
    const attr = `data-key="${esc(e.key)}" data-type="${e.type}"`;
    switch (e.type) {
        case "checkbox":
            return `<input type="checkbox" class="syfe-dp__check" ${attr} ${e.value === "true" ? "checked" : ""}>`;
        case "number":
            return `<input type="number" class="b3-text-field syfe-dp__input" ${attr} value="${v}">`;
        case "date":
            return `<input type="date" class="b3-text-field syfe-dp__input" ${attr} value="${v}">`;
        case "datetime":
            return `<input type="datetime-local" class="b3-text-field syfe-dp__input" ${attr} value="${esc(toDateTimeInput(e.value))}">`;
        case "select":
            return `<input type="text" class="b3-text-field syfe-dp__input" ${attr} list="${listId}" value="${v}">
                <datalist id="${listId}">${e.options.map(o => `<option value="${esc(o)}"></option>`).join("")}</datalist>`;
        case "text":
            return `<span class="syfe-dp__linkfield" ${attr}>
                <input type="text" class="b3-text-field syfe-dp__input syfe-dp__linkinput" ${attr}
                    list="${listId}" autocomplete="off" spellcheck="false" value="${v}">
                <span class="syfe-dp__linkview"></span>
                <datalist id="${listId}"></datalist>
            </span>`;
        case "link":
            return `<span class="syfe-dp__linkfield" ${attr}>
                <input type="text" class="b3-text-field syfe-dp__input syfe-dp__linkinput" ${attr}
                    autocomplete="off" spellcheck="false" value="${v}">
                <span class="syfe-dp__linkview"></span>
            </span>`;
        case "list":
        case "tags": {
            const values = parseListValue(e.value);
            return `<span class="syfe-dp__listfield" ${attr}>
                <span class="syfe-dp__chips">${values.map((val, idx) => chipHTML(val, idx, e.key, e.type)).join("")}</span>
                <button type="button" class="syfe-dp__listadd" data-act="list-add" title="添加值">+</button>
                <input type="text" class="b3-text-field syfe-dp__input syfe-dp__listinput" ${attr}
                    list="${listId}" autocomplete="off" spellcheck="false">
                <datalist id="${listId}"></datalist>
            </span>`;
        }
        default:
            return `<input type="text" class="b3-text-field syfe-dp__input" ${attr} list="${listId}" value="${v}">
                <datalist id="${listId}"></datalist>`;
    }
}

export function createDocPropertiesPanel(opts: DocPropertiesPanelOptions): DocPropertiesPanelHandle {
    const uid = ++panelSeq;
    const isInline = opts.variant === "inline";
    const element = opts.host || document.createElement("div");
    element.classList.add("syfe-dp");
    element.classList.toggle("syfe-dp--inline", isInline);
    const nameListId = `syfe-dp-names-${uid}`;
    let docId: string | null = null;
    let entries: PropEntry[] = [];
    let pending: string[] = [];     // 已新增但还没写过值的属性(空值内核不落库)
    let disposed = false;
    let loadSeq = 0;
    const timers = new Map<string, number>();
    const autoHandles: Array<() => void> = [];

    const schemas = () => parseSchema(opts.plugin.config?.docPropertiesSchema || "");

    function hiddenSet(): Set<string> {
        const raw = String(opts.plugin.config?.docPropertiesHiddenInPage || "");
        return new Set(raw.split(/[\s,，;；]+/)
            .map(s => s.trim().toLowerCase().replace(/^custom-/, ""))
            .filter(Boolean));
    }

    function isHiddenInline(e: PropEntry): boolean {
        if (!isInline) return false;
        if (e.readonly) return true;   // 内核只读属性只在侧边「文档属性」面板展示
        const hidden = hiddenSet();
        const key = e.key.toLowerCase();
        const keyBare = key.replace(/^custom-/, "");
        return hidden.has(key) || hidden.has(keyBare) || hidden.has(e.name.toLowerCase());
    }

    const emit = () => window.dispatchEvent(new CustomEvent(DOC_PROPERTIES_CHANGED_EVENT, {
        detail: {source: uid},
    }));

    function clearAuto(): void {
        for (const destroy of autoHandles.splice(0)) {
            try {
                destroy();
            } catch {
                // 输入框已被重建时销毁浮层失败不影响面板
            }
        }
    }

    function entryByKey(key: string): PropEntry | undefined {
        return entries.find(e => e.key === key);
    }

    function syncLinkField(field: HTMLElement): void {
        const input = field.querySelector<HTMLInputElement>(".syfe-dp__linkinput");
        const view = field.querySelector<HTMLElement>(".syfe-dp__linkview");
        if (!input || !view) return;
        const html = linkViewHTML(input.value);
        view.innerHTML = html;
        const hasLinks = !!html;
        field.classList.toggle("has-links", hasLinks);
        if (!hasLinks) field.classList.add("is-editing");
    }

    function applyFieldValue(field: HTMLElement, next: string): void {
        const input = field.querySelector<HTMLInputElement>(".syfe-dp__linkinput");
        if (!input) return;
        input.value = next;
        input.dispatchEvent(new Event("input", {bubbles: true}));
        syncLinkField(field);
        if (!field.contains(document.activeElement)) field.classList.remove("is-editing");
    }

    function startLinkEdit(field: HTMLElement): void {
        const input = field.querySelector<HTMLInputElement>(".syfe-dp__linkinput");
        if (!input) return;
        field.classList.add("is-editing");
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end);
    }

    function firstLinkOf(field: HTMLElement): HTMLElement | null {
        return field.querySelector<HTMLElement>(".syfe-dp__link");
    }

    /** 点击链接：直接打开对应文档/块；手写的 [[名称]] / ((内容)) 先按名称解析一次。 */
    async function openLinkElement(linkEl: HTMLElement): Promise<void> {
        const id = linkEl.dataset.id || "";
        if (id) {
            openSiyuanLink(id, opts.plugin?.app);
            return;
        }
        const label = String(linkEl.dataset.label || linkEl.textContent || "").trim();
        if (!label) return;
        const hits = await searchLinkTargets("any", label, 30);
        const exact = hits.find(hit => hit.label === label);
        const target = exact || (hits.length === 1 ? hits[0] : null);
        if (!target) {
            showMessage("链接尚未解析，右键可编辑", 2600, "info");
            return;
        }
        linkEl.dataset.id = target.id;
        linkEl.classList.remove("is-unresolved");
        linkEl.title = "点击打开 · 右键编辑";
        openSiyuanLink(target.id, opts.plugin?.app);
    }

    function renderChips(field: HTMLElement, values: string[]): void {
        const chips = field.querySelector<HTMLElement>(".syfe-dp__chips");
        if (!chips) return;
        const key = field.dataset.key || "";
        const type = field.dataset.type || "list";
        chips.innerHTML = values.map((val, idx) => chipHTML(val, idx, key, type)).join("");
    }

    function setListValues(field: HTMLElement, values: string[]): void {
        const key = field.dataset.key || "";
        if (!key) return;
        const clean = values.map(v => String(v ?? "").trim()).filter(Boolean);
        const entry = entryByKey(key);
        const serialized = serializeListValue(clean);
        if (entry) entry.value = serialized;
        renderChips(field, clean);
        scheduleSave(key, serialized);
    }

    function addListItems(field: HTMLElement, raw: string): void {
        const additions = parseListValue(raw);
        if (!additions.length) return;
        const key = field.dataset.key || "";
        const entry = entryByKey(key);
        const current = parseListValue(entry?.value || "");
        for (const item of additions) {
            if (!current.includes(item)) current.push(item);
        }
        setListValues(field, current);
    }

    function updateListItem(field: HTMLElement, idx: number, next: string): void {
        const key = field.dataset.key || "";
        const entry = entryByKey(key);
        const values = parseListValue(entry?.value || "");
        if (idx < 0 || idx >= values.length) return;
        values[idx] = next;
        setListValues(field, values);
    }

    function wireLinkFields(): void {
        element.querySelectorAll<HTMLElement>(".syfe-dp__linkfield").forEach(field => {
            const input = field.querySelector<HTMLInputElement>(".syfe-dp__linkinput");
            if (!input) return;
            syncLinkField(field);
            if (field.classList.contains("has-links")) field.classList.remove("is-editing");
            else field.classList.add("is-editing");
            autoHandles.push(attachLinkAutocomplete(input, {
                onInsert: () => {
                    syncLinkField(field);
                    // 选中一个完整链接后直接回到「只显示名称」；点击名称打开，右键编辑
                    input.blur();
                    if (field.classList.contains("has-links")) field.classList.remove("is-editing");
                },
            }));
        });
    }

    function wireListFields(): void {
        element.querySelectorAll<HTMLElement>(".syfe-dp__listfield").forEach(field => {
            const input = field.querySelector<HTMLInputElement>(".syfe-dp__listinput");
            if (!input) return;
            autoHandles.push(attachLinkAutocomplete(input, {
                onInsert: () => {
                    const raw = input.value.trim();
                    input.value = "";
                    if (raw) addListItems(field, raw);
                    input.focus();
                },
            }));
        });
    }

    function rowHTML(e: PropEntry, i: number): string {
        const listId = `syfe-dp-val-${uid}-${i}`;
        if (isInline) {
            if (e.readonly) {
                return `<span class="syfe-dp__row syfe-dp__row--inline syfe-dp__row--ro" data-row-key="${esc(e.key)}">
                    <span class="syfe-dp__name" title="只读内核属性 · ${esc(e.name)}">${esc(e.name)}</span>
                    <span class="syfe-dp__ctrl"><span class="syfe-dp__ro" title="${esc(e.value)}">${esc(e.value) || "—"}</span></span>
                </span>`;
            }
            return `<span class="syfe-dp__row syfe-dp__row--inline" data-row-key="${esc(e.key)}">
                <span class="syfe-dp__name" title="${esc(e.name)} · ${PROP_TYPE_LABELS[e.type]}">${esc(e.name)}</span>
                <span class="syfe-dp__ctrl">${controlHTML(e, listId)}</span>
            </span>`;
        }
        if (e.readonly) {
            return `<div class="syfe-dp__row syfe-dp__row--ro" data-row-key="${esc(e.key)}">
                <span class="syfe-dp__name" title="${esc(e.key)}">${esc(e.name)}</span>
                <span class="syfe-dp__type" title="内核属性,只读">只读</span>
                <span class="syfe-dp__ctrl"><span class="syfe-dp__ro" title="${esc(e.value)}">${esc(e.value) || "—"}</span></span>
                <span class="syfe-dp__del syfe-dp__del--none"></span>
            </div>`;
        }
        return `<div class="syfe-dp__row" data-row-key="${esc(e.key)}">
            <span class="syfe-dp__name" title="${esc(e.name)}">${esc(e.name)}</span>
            <span class="syfe-dp__type" title="类型在「设置 → 文档属性」里按名称配置">${PROP_TYPE_LABELS[e.type]}</span>
            <span class="syfe-dp__ctrl">${controlHTML(e, listId)}</span>
            <span class="syfe-dp__del syfe-dp__del--none"></span>
        </div>`;
    }

    function render(): void {
        clearAuto();
        if (isInline) {
            const visible = entries.map((e, i) => ({e, i})).filter(({e}) => !isHiddenInline(e));
            element.innerHTML = `<div class="syfe-dp__inline-section syfe-docpanel${inlineCollapsed ? " is-collapsed" : ""}">
                <button type="button" class="syfe-dp__inline-head syfe-docpanel__head" data-act="toggle-inline"
                        aria-expanded="${!inlineCollapsed}"
                        title="页面属性 · 点击折叠/展开；可直接编辑，在「设置 → 文档属性」配置类型与隐藏属性">
                    <span class="syfe-dp__inline-title syfe-docpanel__title">页面属性</span>
                    <span class="syfe-dp__inline-count syfe-docpanel__count">${visible.length}</span>
                </button>
                <div class="syfe-dp__inline-content syfe-docpanel__body">
                    ${visible.length
                        ? visible.map(({e, i}) => rowHTML(e, i)).join("")
                        : `<span class="syfe-dp__empty syfe-dp__empty--inline">暂无属性</span>`}
                    <span class="syfe-dp__add syfe-dp__add--inline">
                        <button type="button" class="syfe-dp__addbtn" data-act="add-inline" title="添加属性">+</button>
                        <input class="b3-text-field syfe-dp__addinput" list="${nameListId}"
                               autocomplete="off" spellcheck="false" />
                        <datalist id="${nameListId}"></datalist>
                    </span>
                </div>
            </div>`;
        } else {
            const label = opts.getLabel?.() || "文档属性";
            element.innerHTML = `
                <div class="syfe-dp__head" title="${esc(docId || "")}">
                    <span class="syfe-dp__title${label === "块属性" ? " is-block" : ""}">${esc(label)}</span>
                    <span class="syfe-dp__count">${entries.length}</span>
                    <span class="fn__flex-1"></span>
                    <button class="syfe-dp__icon" data-act="refresh" title="重新读取">⟳</button>
                </div>
                <div class="syfe-dp__list">${entries.length
                    ? entries.map(rowHTML).join("")
                    : `<div class="syfe-dp__empty">暂无属性,在下方添加</div>`}</div>
                <div class="syfe-dp__add">
                    <input class="b3-text-field syfe-dp__addinput" list="${nameListId}"
                           placeholder="+ 添加属性(输入名称后回车)" />
                    <datalist id="${nameListId}"></datalist>
                </div>`;
        }
        wireLinkFields();
        wireListFields();
    }

    /** 异步补候选:属性名(全库 + schema)与每行的值(按类型),并行查询。 */
    async function fillSuggestions(seq: number): Promise<void> {
        const names = await suggestNames(schemas(), entries.filter(e => !e.readonly).map(e => e.name));
        if (disposed || seq !== loadSeq) return;
        const nameDl = element.querySelector(`#${nameListId}`);
        if (nameDl) nameDl.innerHTML = names.map(n => `<option value="${esc(n)}"></option>`).join("");
        await Promise.all(entries.map(async (e, i) => {
            if (e.readonly || e.type === "select" || e.type === "link" || isHiddenInline(e)) return;
            const vals = await suggestValues(e);
            if (disposed || seq !== loadSeq) return;
            const dl = element.querySelector(`#syfe-dp-val-${uid}-${i}`);
            if (dl) dl.innerHTML = vals.map(v => `<option value="${esc(v)}"></option>`).join("");
        }));
    }

    async function refresh(): Promise<void> {
        if (disposed) return;
        const seq = ++loadSeq;
        docId = opts.getDocId();
        if (!docId) {
            entries = [];
            render();
            return;
        }
        try {
            const list = await loadEntries(docId, schemas());
            if (disposed || seq !== loadSeq) return;
            const defs = schemas();
            for (const n of pending) {
                if (list.some(e => e.key === customKey(n))) continue;
                const s = schemaFor(defs, n);
                list.push({key: customKey(n), name: n, type: s?.type || "text",
                    value: "", options: s?.options || [], builtin: false});
            }
            entries = list;
            render();
            void fillSuggestions(seq);
        } catch (err) {
            if (disposed || seq !== loadSeq) return;
            element.innerHTML = `<div class="syfe-dp__empty">读取文档属性失败:${esc(String(err))}</div>`;
        }
    }

    function scheduleSave(key: string, value: string): void {
        window.clearTimeout(timers.get(key));
        timers.set(key, window.setTimeout(async () => {
            timers.delete(key);
            if (!docId || disposed) return;
            try {
                const entry = entryByKey(key);
                const targetDocId = docId;
                let normalized = value;
                if (entry && isListType(entry.type)) {
                    const items: string[] = [];
                    for (const item of parseListValue(value)) {
                        const n = (await normalizeLinkValue(item)).trim();
                        if (n) items.push(n);
                    }
                    normalized = serializeListValue(items);
                    entry.value = normalized;
                    const field = element.querySelector<HTMLElement>(
                        `.syfe-dp__listfield[data-key="${key}"]`);
                    if (field) renderChips(field, items);
                } else {
                    normalized = await normalizeLinkValue(value);
                    const field = element.querySelector<HTMLElement>(
                        `.syfe-dp__linkfield[data-key="${key}"]`);
                    const input = field?.querySelector<HTMLInputElement>(".syfe-dp__linkinput");
                    if (field && input && input.value !== normalized) {
                        input.value = normalized;
                        syncLinkField(field);
                    }
                }
                if (disposed || !targetDocId) return;
                await saveEntry(targetDocId, key, normalized);
                pending = pending.filter(n => customKey(n) !== key);
                emit();
            } catch (err) {
                console.warn("[syfe-dp] 保存属性失败:", err);
            }
        }, 350));
    }

    const onValueChange = (ev: Event) => {
        const el = (ev.target as HTMLElement).closest("[data-key]") as HTMLInputElement | null;
        if (!el || !el.matches("input")) return;
        if (el.classList.contains("syfe-dp__listinput")) return;   // 多值输入按回车/失焦另走芯片保存
        const key = el.dataset.key || "";
        if (!key) return;
        const value = el.dataset.type === "checkbox" ? String(el.checked) : el.value;
        const field = el.closest(".syfe-dp__linkfield") as HTMLElement | null;
        if (field) syncLinkField(field);
        scheduleSave(key, value);
    };

    const onClick = (ev: MouseEvent) => {
        const target = ev.target as HTMLElement;
        const linkEl = target.closest(".syfe-dp__link") as HTMLElement | null;
        if (linkEl) {
            ev.preventDefault();
            void openLinkElement(linkEl);
            return;
        }
        // 链接值的空白处也按“点击打开”处理，不再切到输入框；编辑统一走右键。
        const field = target.closest(".syfe-dp__linkfield") as HTMLElement | null;
        if (field && !target.closest("input") && !field.classList.contains("is-editing")) {
            const hit = firstLinkOf(field);
            if (hit) {
                ev.preventDefault();
                void openLinkElement(hit);
                return;
            }
        }
        const btn = target.closest("[data-act]") as HTMLElement | null;
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === "list-add") {
            const listField = btn.closest(".syfe-dp__listfield") as HTMLElement | null;
            const input = listField?.querySelector<HTMLInputElement>(".syfe-dp__listinput");
            if (!listField || !input) return;
            listField.classList.add("is-editing");
            input.focus();
            return;
        }
        if (act === "add-inline") {
            const wrap = btn.closest(".syfe-dp__add--inline") as HTMLElement | null;
            const input = wrap?.querySelector<HTMLInputElement>(".syfe-dp__addinput");
            if (!wrap || !input) return;
            wrap.classList.add("is-editing");
            input.focus();
            return;
        }
        if (act === "toggle-inline") {
            inlineCollapsed = !inlineCollapsed;
            try {
                window.localStorage.setItem(INLINE_COLLAPSED_KEY, inlineCollapsed ? "1" : "0");
            } catch {
                // ignore
            }
            const section = btn.closest(".syfe-dp__inline-section");
            section?.classList.toggle("is-collapsed", inlineCollapsed);
            btn.setAttribute("aria-expanded", String(!inlineCollapsed));
            return;
        }
        if (act === "refresh") {
            void refresh();
        } else if (act === "chip-del" && btn.dataset.key) {
            const listField = btn.closest(".syfe-dp__listfield") as HTMLElement | null;
            const entry = entryByKey(btn.dataset.key);
            if (!listField || !entry) return;
            const values = parseListValue(entry.value);
            const idx = Number(btn.dataset.idx);
            if (idx < 0 || idx >= values.length) return;
            values.splice(idx, 1);
            setListValues(listField, values);
        } else if (act === "del" && btn.dataset.key) {
            deleteProperty(btn.dataset.key);
        }
    };

    const deleteProperty = (key: string) => {
        if (!docId || !key) return;
        void (async () => {
            try {
                await removeEntry(docId!, key);
                pending = pending.filter(n => customKey(n) !== key);
                emit();
                void refresh();
            } catch (err) {
                console.warn("[syfe-dp] 删除属性失败:", err);
            }
        })();
    };

    const onContextMenu = (ev: MouseEvent) => {
        const target = ev.target as HTMLElement;
        // 删除属性只从属性名右键菜单进入，面板行内不显示删除按钮
        const nameEl = target.closest(".syfe-dp__name") as HTMLElement | null;
        if (nameEl) {
            const row = nameEl.closest(".syfe-dp__row") as HTMLElement | null;
            const key = row?.dataset.rowKey || "";
            const entry = key ? entryByKey(key) : undefined;
            if (entry && !entry.builtin && !entry.readonly && docId) {
                ev.preventDefault();
                ev.stopPropagation();
                const menu = new Menu("syfe-dp-prop-menu");
                menu.addItem({
                    icon: "iconTrashcan",
                    label: "删除属性",
                    click: () => deleteProperty(key),
                });
                menu.open({x: ev.clientX, y: ev.clientY});
                return;
            }
        }
        // 多值芯片里的链接:右键编辑/打开/复制/移除单个值
        const listField = target.closest(".syfe-dp__listfield") as HTMLElement | null;
        if (listField && !target.closest("input")) {
            const chip = target.closest(".syfe-dp__chip") as HTMLElement | null;
            const linkEl = target.closest(".syfe-dp__link") as HTMLElement | null;
            if (!chip || !linkEl) return;
            const key = listField.dataset.key || "";
            const entry = entryByKey(key);
            const idx = Number(chip.dataset.idx);
            const values = parseListValue(entry?.value || "");
            const item = values[idx];
            if (!item) return;
            const start = Number(linkEl.dataset.start || -1);
            const end = Number(linkEl.dataset.end || -1);
            const segment: LinkSegment | undefined = parsePropValue(item).segments.find(
                s => s.link && s.start === start && s.end === end);
            if (!segment) return;
            ev.preventDefault();
            ev.stopPropagation();
            openLinkContextMenu({
                ev,
                value: item,
                segment,
                app: opts.plugin?.app,
                replace: next => updateListItem(listField, idx, next),
                notify: message => showMessage(message, 2200, "info"),
            });
            return;
        }
        const field = target.closest(".syfe-dp__linkfield") as HTMLElement | null;
        if (!field || target.closest("input")) return;
        const linkEl = (target.closest(".syfe-dp__link") as HTMLElement | null) || firstLinkOf(field);
        if (!linkEl) {
            // 没有链接时右键直接进入原始值编辑。
            ev.preventDefault();
            startLinkEdit(field);
            return;
        }
        const input = field.querySelector<HTMLInputElement>(".syfe-dp__linkinput");
        if (!input) return;
        const start = Number(linkEl.dataset.start || -1);
        const end = Number(linkEl.dataset.end || -1);
        const segment: LinkSegment | undefined = parsePropValue(input.value).segments.find(
            s => s.link && s.start === start && s.end === end);
        if (!segment) return;
        ev.preventDefault();
        ev.stopPropagation();
        openLinkContextMenu({
            ev,
            value: input.value,
            segment,
            app: opts.plugin?.app,
            replace: next => applyFieldValue(field, next),
            notify: message => showMessage(message, 2200, "info"),
        });
    };

    const onFocusIn = (ev: FocusEvent) => {
        const input = (ev.target as HTMLElement).closest(".syfe-dp__linkinput") as HTMLElement | null;
        input?.closest(".syfe-dp__linkfield")?.classList.add("is-editing");
    };

    const onFocusOut = (ev: FocusEvent) => {
        const target = ev.target as HTMLElement;
        const addInput = target.closest(".syfe-dp__addinput") as HTMLInputElement | null;
        if (addInput) {
            const wrap = addInput.closest(".syfe-dp__add--inline") as HTMLElement | null;
            if (wrap) {
                window.setTimeout(() => {
                    if (!wrap.isConnected || wrap.contains(document.activeElement)) return;
                    if (!addInput.value.trim()) wrap.classList.remove("is-editing");
                }, 120);
            }
        }
        const listInput = target.closest(".syfe-dp__listinput") as HTMLInputElement | null;
        if (listInput) {
            window.setTimeout(() => {
                if (!listInput.isConnected) return;
                const listField = listInput.closest(".syfe-dp__listfield") as HTMLElement | null;
                const raw = listInput.value.trim();
                if (raw) {
                    listInput.value = "";
                    if (listField) addListItems(listField, raw);
                }
                if (listField && !listField.contains(document.activeElement)) {
                    listField.classList.remove("is-editing");
                }
            }, 120);
        }
        const field = target.closest(".syfe-dp__linkfield") as HTMLElement | null;
        if (!field) return;
        window.setTimeout(() => {
            if (!field.isConnected || field.contains(document.activeElement)) return;
            syncLinkField(field);
            if (field.classList.contains("has-links")) field.classList.remove("is-editing");
        }, 120);
    };

    function focusRowInput(key: string): void {
        const rows = Array.from(element.querySelectorAll<HTMLElement>(".syfe-dp__row"));
        const row = rows.find(r => r.querySelector(`[data-key="${key}"]`));
        (row?.querySelector("input") as HTMLInputElement | null)?.focus();
    }

    const onKeydown = (ev: KeyboardEvent) => {
        if (ev.isComposing) return;
        const input = ev.target as HTMLInputElement;
        if (input.classList?.contains("syfe-dp__listinput")) {
            const field = input.closest(".syfe-dp__listfield") as HTMLElement | null;
            if (!field) return;
            if (ev.key === "Enter") {
                ev.preventDefault();
                const raw = input.value.trim();
                if (!raw) return;
                input.value = "";
                addListItems(field, raw);
                return;
            }
            if (ev.key === "Escape") {
                ev.preventDefault();
                input.value = "";
                field.classList.remove("is-editing");
                input.blur();
                return;
            }
            if (ev.key === "Backspace" && !input.value) {
                const entry = entryByKey(field.dataset.key || "");
                const values = parseListValue(entry?.value || "");
                if (values.length) {
                    ev.preventDefault();
                    values.pop();
                    setListValues(field, values);
                }
            }
            return;
        }
        if (input.classList?.contains("syfe-dp__addinput") && input.closest(".syfe-dp__add--inline") && ev.key === "Escape") {
            ev.preventDefault();
            input.value = "";
            input.closest(".syfe-dp__add--inline")?.classList.remove("is-editing");
            input.blur();
            return;
        }
        if (ev.key !== "Enter") return;
        if (!input.classList?.contains("syfe-dp__addinput")) return;
        ev.preventDefault();
        const raw = input.value.trim();
        if (!raw) return;
        const builtin = BUILTIN_PROPS.find(b => b.name === raw);
        if (builtin) {
            focusRowInput(builtin.key);
            return;
        }
        const clean = raw.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40);
        if (!isValidPropName(clean)) {
            showMessage("属性名只能用小写英文字母、数字和连字符,且以字母开头(思源内核限制)", 4000, "error");
            return;
        }
        if (entries.some(e => e.key === customKey(clean))) {
            focusRowInput(customKey(clean));
            return;
        }
        const s = schemaFor(schemas(), clean);
        entries.push({key: customKey(clean), name: clean, type: s?.type || "text",
            value: "", options: s?.options || [], builtin: false});
        pending.push(clean);
        render();
        void fillSuggestions(loadSeq);
        focusRowInput(customKey(clean));
    };

    const onExternal = (ev: Event) => {
        if ((ev as CustomEvent).detail?.source === uid) return;
        void refresh();
    };

    element.addEventListener("input", onValueChange);
    element.addEventListener("change", onValueChange);
    element.addEventListener("click", onClick);
    element.addEventListener("contextmenu", onContextMenu);
    element.addEventListener("focusin", onFocusIn);
    element.addEventListener("focusout", onFocusOut);
    element.addEventListener("keydown", onKeydown);
    window.addEventListener(DOC_PROPERTIES_CHANGED_EVENT, onExternal);
    void refresh();

    return {
        element,
        refresh: () => void refresh(),
        dispose() {
            disposed = true;
            clearAuto();
            for (const t of timers.values()) window.clearTimeout(t);
            timers.clear();
            element.removeEventListener("input", onValueChange);
            element.removeEventListener("change", onValueChange);
            element.removeEventListener("click", onClick);
            element.removeEventListener("contextmenu", onContextMenu);
            element.removeEventListener("focusin", onFocusIn);
            element.removeEventListener("focusout", onFocusOut);
            element.removeEventListener("keydown", onKeydown);
            window.removeEventListener(DOC_PROPERTIES_CHANGED_EVENT, onExternal);
        },
    };
}