// 文档属性里的双链值：解析、格式化、候选搜索、选择器与输入提示。
//
// 属性值仍是纯字符串；双链按思源文档里的外部引用格式保存：
//   [显示名](siyuan://blocks/<块 id>)
// 这样既能在属性面板里还原成“只显示名称”的链接，也能被反链扫描器识别。
import {Dialog, Menu, openTab} from "siyuan";
import {lsNotebooks, querySQL} from "../api/file";
import {isMobileFrontend} from "../utils/platform";
import {searchBlocksForRef} from "../utils/backlink";

export type LinkTargetKind = "doc" | "block";

export interface LinkTarget {
    id: string;
    label: string;
    kind: LinkTargetKind;
    detail: string;
}

export interface LinkSegment {
    start: number;
    end: number;
    raw: string;
    text: string;
    link: boolean;
    id?: string;
    label?: string;
}

export interface ParsedLinkValue {
    segments: LinkSegment[];
    hasLinks: boolean;
}

const BLOCK_ID_RE = /^[0-9]{14}-[a-z0-9]{7}$/i;
const LINK_OPEN = "siyuan://blocks/";

function escapeHTML(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function sqlStr(s: string): string {
    return s.replace(/'/g, "''");
}

function cleanLabel(s: unknown, fallback = "未命名"): string {
    const text = String(s ?? "").replace(/[\[\]\r\n]/g, " ").replace(/\s+/g, " ").trim();
    return text || fallback;
}

/** 块 id → 可保存的双链文本。label 里的方括号会破坏 Markdown 链接，先清掉。 */
export function formatLink(target: Pick<LinkTarget, "id" | "label">): string {
    const label = cleanLabel(target.label, target.id);
    return `[${label}](${LINK_OPEN}${target.id})`;
}

function blockIdOf(raw: string): string {
    const s = String(raw || "").trim();
    if (s.startsWith(LINK_OPEN)) return s.slice(LINK_OPEN.length);
    return BLOCK_ID_RE.test(s) ? s : "";
}

/** 解析属性值里的链接：Markdown 链接、思源原生 ((id "name"))、[[name]]。 */
export function parsePropValue(value: string): ParsedLinkValue {
    const text = String(value || "");
    const found: Array<{start: number; end: number; raw: string; label: string; id?: string}> = [];

    const pushMatches = (re: RegExp, pick: (m: RegExpExecArray) => {label: string; id?: string} | null) => {
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
            const p = pick(m);
            if (!p) continue;
            found.push({start: m.index, end: m.index + m[0].length, raw: m[0], ...p});
        }
    };

    // [名称](siyuan://blocks/<id>)
    pushMatches(/\[([^\]\n]*)\]\((siyuan:\/\/blocks\/[0-9a-z-]+)\)/gi, m => {
        const id = blockIdOf(m[2]);
        return id ? {label: cleanLabel(m[1], id), id} : null;
    });
    // 思源原生块引用 ((<id> "名称"))
    pushMatches(/\(\(([0-9a-z-]+)\s+"([^"\n]*)"\)\)/gi, m => {
        const id = blockIdOf(m[1]);
        return id ? {label: cleanLabel(m[2], id), id} : null;
    });
    // [[名称]] / [[名称|显示名]]
    pushMatches(/\[\[([^\[\]\n]+)\]\]/g, m => {
        const body = m[1];
        const bar = body.lastIndexOf("|");
        const target = (bar >= 0 ? body.slice(0, bar) : body).trim();
        const label = (bar >= 0 ? body.slice(bar + 1) : body).trim();
        if (!target) return null;
        const id = blockIdOf(target);
        return {label: cleanLabel(label, id || target), id: id || undefined};
    });
    // 未带引号的 ((块内容))：先按显示名保留，保存时可尝试解析成真实链接
    pushMatches(/\(\(([^()\n]+)\)\)/g, m => {
        const body = m[1].trim();
        if (!body || /["']/.test(body)) return null;
        const id = blockIdOf(body);
        return {label: cleanLabel(body, id || body), id: id || undefined};
    });

    found.sort((a, b) => a.start - b.start || b.end - a.end);
    const segments: LinkSegment[] = [];
    let cursor = 0;
    for (const item of found) {
        if (item.start < cursor) continue; // 重叠（例如原生块引用同时命中 ((...))）只取先出现的
        if (item.start > cursor) {
            segments.push({
                start: cursor, end: item.start, raw: text.slice(cursor, item.start),
                text: text.slice(cursor, item.start), link: false,
            });
        }
        segments.push({
            start: item.start, end: item.end, raw: item.raw,
            text: item.label, link: true, id: item.id, label: item.label,
        });
        cursor = item.end;
    }
    if (cursor < text.length) {
        segments.push({
            start: cursor, end: text.length, raw: text.slice(cursor),
            text: text.slice(cursor), link: false,
        });
    }
    return {segments, hasLinks: segments.some(s => s.link)};
}

/** 生成属性行里的只显示名称的视图；没有链接时返回空串，仍显示输入框。 */
export function linkViewHTML(value: string): string {
    const parsed = parsePropValue(value);
    if (!parsed.hasLinks) return "";
    return parsed.segments.map(s => {
        if (!s.link) return `<span class="syfe-dp__plain">${escapeHTML(s.text)}</span>`;
        const id = s.id || "";
        return `<a class="syfe-dp__link${id ? "" : " is-unresolved"}" data-link="1"
            data-start="${s.start}" data-end="${s.end}" data-id="${escapeHTML(id)}"
            data-label="${escapeHTML(s.label || s.text)}"
            title="${escapeHTML(id ? "点击打开 · 右键编辑" : "点击尝试打开 · 右键编辑")}">${escapeHTML(s.label || s.text)}</a>`;
    }).join("");
}

export async function searchDocsForLink(keyword: string, limit = 80): Promise<LinkTarget[]> {
    let notebooks: any[] = [];
    try {
        notebooks = (await lsNotebooks()) || [];
    } catch {
        notebooks = [];
    }
    const open = new Map<string, string>();
    for (const nb of notebooks) {
        if (nb?.id && !nb.closed) open.set(String(nb.id), String(nb.name || nb.id));
    }
    if (open.size === 0) return [];
    const q = sqlStr(String(keyword || "").trim());
    const boxCond = [...open.keys()].map(id => `'${sqlStr(id)}'`).join(",");
    const cond = q ? ` AND (instr(content, '${q}') > 0 OR instr(hpath, '${q}') > 0)` : "";
    const max = Math.max(1, Math.min(200, Math.floor(limit) || 80));
    let rows: any[] = [];
    try {
        rows = (await querySQL(
            `SELECT id, content, hpath, box FROM blocks WHERE type='d' AND box IN (${boxCond})${cond} ` +
            `ORDER BY updated DESC LIMIT ${max}`,
        )) || [];
    } catch {
        return [];
    }
    const out: LinkTarget[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
        const id = String(row?.id || "");
        const box = String(row?.box || "");
        if (!id || seen.has(id) || !open.has(box)) continue;
        const hpath = String(row?.hpath || "");
        const label = cleanLabel(row?.content, hpath.split("/").filter(Boolean).pop() || id);
        seen.add(id);
        out.push({id, label, kind: "doc", detail: `${open.get(box)} · ${hpath || "/" + label}`});
    }
    return out;
}

export async function searchBlocksForLink(keyword: string, limit = 24): Promise<LinkTarget[]> {
    const q = String(keyword || "").trim();
    const max = Math.max(1, Math.min(100, Math.floor(limit) || 24));
    const out: LinkTarget[] = [];
    const seen = new Set<string>();
    try {
        if (!q) {
            // 刚输入 (( 时先给最近更新的块，继续输入再按内容搜
            const rows = await querySQL(
                `SELECT id, content, hpath FROM blocks WHERE type <> 'd' AND content <> '' ` +
                `ORDER BY updated DESC LIMIT ${max}`);
            for (const row of rows || []) {
                const id = String(row?.id || "");
                if (!id || seen.has(id)) continue;
                seen.add(id);
                out.push({
                    id,
                    label: cleanLabel(row?.content, id),
                    kind: "block",
                    detail: String(row?.hpath || "思源块"),
                });
            }
            return out;
        }
        const briefs = await searchBlocksForRef(q, max);
        for (const b of briefs) {
            if (!b.id || seen.has(b.id)) continue;
            seen.add(b.id);
            out.push({
                id: b.id,
                label: cleanLabel(b.title, b.id),
                kind: "block",
                detail: b.hpath || "思源块",
            });
        }
        return out;
    } catch {
        return out;
    }
}

export async function searchLinkTargets(kind: LinkTargetKind | "any", keyword: string, limit = 60): Promise<LinkTarget[]> {
    if (kind === "doc") return await searchDocsForLink(keyword, limit);
    if (kind === "block") return await searchBlocksForLink(keyword, Math.min(limit, 40));
    const docs = await searchDocsForLink(keyword, Math.min(limit, 40));
    const blocks = await searchBlocksForLink(keyword, Math.min(limit, 30));
    const seen = new Set(docs.map(d => d.id));
    return docs.concat(blocks.filter(b => !seen.has(b.id)));
}

export async function getLinkTarget(id: string): Promise<LinkTarget | null> {
    const key = String(id || "").trim();
    if (!BLOCK_ID_RE.test(key)) return null;
    try {
        const rows = await querySQL(
            `SELECT id, content, hpath, type FROM blocks WHERE id='${sqlStr(key)}' LIMIT 1`);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) return null;
        const hpath = String(row.hpath || "");
        const type = String(row.type || "");
        return {
            id: String(row.id || key),
            label: cleanLabel(row.content, hpath.split("/").filter(Boolean).pop() || key),
            kind: type === "d" ? "doc" : "block",
            detail: hpath || key,
        };
    } catch {
        return null;
    }
}

/** 打开属性里的双链。文档/块都走 openTab；失败退回 siyuan:// 协议。 */
export function openSiyuanLink(id: string, app?: any): void {
    const key = String(id || "").trim();
    if (!key) return;
    if (isMobileFrontend()) {
        const openByURL = (window as any).openFileByURL;
        if (typeof openByURL === "function") {
            openByURL(`siyuan://blocks/${key}`);
            return;
        }
        openByProtocol(key);
        return;
    }
    if (app) {
        try {
            const result: any = openTab({app, doc: {id: key}});
            if (result && typeof result.then === "function") {
                result.then(() => undefined, () => openByProtocol(key));
            }
            return;
        } catch {
            // 退回协议
        }
    }
    openByProtocol(key);
}

function openByProtocol(id: string): void {
    const a = document.createElement("a");
    a.href = LINK_OPEN + id;
    document.body.appendChild(a);
    a.click();
    a.remove();
}

/** 保存前把可解析的简写统一成思源外部引用格式；解析不到的保持原样。 */
export async function normalizeLinkValue(value: string): Promise<string> {
    let out = String(value || "");
    if (!out.includes("[[") && !out.includes("((")) return out;

    // 1) 思源原生块引用 → Markdown 外部引用
    out = await replaceMatches(out, /\(\(([0-9a-z-]+)\s+"([^"\n]*)"\)\)/gi, async m => {
        const id = blockIdOf(m[1]);
        const target = id ? await getLinkTarget(id) : null;
        return target ? formatLink({id: target.id, label: m[2] || target.label}) : null;
    });
    // 2) [[名称]] → 唯一同名文档
    out = await replaceMatches(out, /\[\[([^\[\]\n]+)\]\]/g, async m => {
        const body = m[1];
        const bar = body.lastIndexOf("|");
        const query = (bar >= 0 ? body.slice(0, bar) : body).trim();
        const label = (bar >= 0 ? body.slice(bar + 1) : body).trim();
        if (!query) return null;
        const id = blockIdOf(query);
        if (id) {
            const target = await getLinkTarget(id);
            return target ? formatLink({id: target.id, label: label || target.label}) : null;
        }
        const docs = await searchDocsForLink(query, 20);
        const exact = docs.find(d => d.label === query);
        const hit = exact || (docs.length === 1 ? docs[0] : null);
        return hit ? formatLink({id: hit.id, label: label || hit.label}) : null;
    });
    // 3) ((块内容)) → 唯一匹配的块
    out = await replaceMatches(out, /\(\(([^()\n]+)\)\)/g, async m => {
        const query = m[1].trim();
        if (!query) return null;
        const id = blockIdOf(query);
        if (id) {
            const target = await getLinkTarget(id);
            return target ? formatLink({id: target.id, label: target.label}) : null;
        }
        const blocks = await searchBlocksForLink(query, 20);
        const exact = blocks.find(b => b.label === query);
        const hit = exact || (blocks.length === 1 ? blocks[0] : null);
        return hit ? formatLink({id: hit.id, label: hit.label}) : null;
    });
    return out;
}

async function replaceMatches(
    value: string,
    re: RegExp,
    resolve: (m: RegExpExecArray) => Promise<string | null>,
): Promise<string> {
    const matches = Array.from(value.matchAll(re));
    if (matches.length === 0) return value;
    let out = "";
    let cursor = 0;
    for (const m of matches) {
        const start = m.index ?? 0;
        out += value.slice(cursor, start);
        const replacement = await resolve(m as RegExpExecArray);
        out += replacement ?? m[0];
        cursor = start + m[0].length;
    }
    return out + value.slice(cursor);
}

/** 选择链接目标：文档 / 块 / 两者都搜。 */
export function pickLinkTarget(opts: {
    kind: LinkTargetKind | "any";
    title?: string;
    initial?: string;
}): Promise<LinkTarget | null> {
    return new Promise(resolve => {
        let docs: LinkTarget[] = [];
        let selected: LinkTarget | null = null;
        let loading = false;
        let done = false;
        let seq = 0;
        let timer = 0;
        const dialog = new Dialog({
            title: opts.title || "选择链接目标",
            width: "560px",
            content: `
                <div class="b3-dialog__content">
                    <input class="b3-text-field fn__block syfe-doclink-search" id="syfe-dp-linkpick-search"
                        placeholder="搜索文档标题、块内容或路径…" />
                    <div class="syfe-doclink-list" id="syfe-dp-linkpick-list">
                        <div class="syfe-doclink-empty">正在读取…</div>
                    </div>
                </div>
                <div class="b3-dialog__action">
                    <button class="b3-button b3-button--cancel" id="syfe-dp-linkpick-cancel">取消</button>
                    <button class="b3-button b3-button--text" id="syfe-dp-linkpick-ok" disabled>选择</button>
                </div>`,
            destroyCallback: () => {
                if (done) return;
                done = true;
                resolve(null);
            },
        });
        const searchEl = dialog.element.querySelector("#syfe-dp-linkpick-search") as HTMLInputElement;
        const listEl = dialog.element.querySelector("#syfe-dp-linkpick-list") as HTMLElement;
        const okEl = dialog.element.querySelector("#syfe-dp-linkpick-ok") as HTMLButtonElement;

        const finish = (value: LinkTarget | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };

        const render = (): void => {
            if (loading) {
                listEl.innerHTML = `<div class="syfe-doclink-empty">正在读取…</div>`;
                okEl.disabled = true;
                return;
            }
            if (docs.length === 0) {
                const hint = opts.kind === "block" && !searchEl.value.trim()
                    ? "输入关键词搜索思源块。"
                    : "没有匹配的链接目标。";
                listEl.innerHTML = `<div class="syfe-doclink-empty">${hint}</div>`;
                okEl.disabled = true;
                return;
            }
            listEl.innerHTML = docs.map(d => `<div class="syfe-doclink-row${selected?.id === d.id ? " is-selected" : ""}"
                data-id="${escapeHTML(d.id)}">
                <div class="syfe-doclink-row__title">${escapeHTML(d.label)}</div>
                <div class="syfe-doclink-row__path">${d.kind === "doc" ? "文档" : "块"} · ${escapeHTML(d.detail)}</div>
            </div>`).join("");
            okEl.disabled = !selected;
        };

        const load = async (): Promise<void> => {
            const mySeq = ++seq;
            loading = true;
            render();
            try {
                const got = await searchLinkTargets(opts.kind, searchEl.value, 80);
                if (done || mySeq !== seq) return;
                docs = got;
                if (selected && !got.some(d => d.id === selected!.id)) selected = null;
            } catch {
                if (done || mySeq !== seq) return;
                docs = [];
                selected = null;
            } finally {
                if (!done && mySeq === seq) {
                    loading = false;
                    render();
                }
            }
        };

        const selectFromEvent = (target: EventTarget | null): LinkTarget | null => {
            const row = (target as HTMLElement | null)?.closest?.(".syfe-doclink-row") as HTMLElement | null;
            return docs.find(d => d.id === (row?.dataset.id || "")) || null;
        };

        searchEl.addEventListener("input", () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => void load(), 180);
        });
        searchEl.addEventListener("keydown", (e: KeyboardEvent) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            const hit = selected || (docs.length === 1 ? docs[0] : null);
            if (hit) finish(hit);
        });
        listEl.addEventListener("click", (e: Event) => {
            const hit = selectFromEvent(e.target);
            if (!hit) return;
            selected = hit;
            listEl.querySelectorAll<HTMLElement>(".syfe-doclink-row").forEach(row => {
                row.classList.toggle("is-selected", row.dataset.id === hit.id);
            });
            okEl.disabled = false;
        });
        listEl.addEventListener("dblclick", (e: Event) => {
            const hit = selectFromEvent(e.target);
            if (hit) finish(hit);
        });
        okEl.addEventListener("click", () => {
            if (selected) finish(selected);
        });
        dialog.element.querySelector("#syfe-dp-linkpick-cancel")!.addEventListener("click", () => finish(null));
        searchEl.value = opts.initial || "";
        searchEl.focus();
        void load();
    });
}

/** 输入框里 [[ / (( 的候选浮层；选中后写入 [名称](siyuan://blocks/id)。 */
export function attachLinkAutocomplete(
    input: HTMLInputElement,
    opts: {onInsert?: (target: LinkTarget) => void} = {},
): () => void {
    const pop = document.createElement("div");
    pop.className = "syfe-dp-linkpop";
    pop.style.display = "none";
    document.body.appendChild(pop);
    let items: LinkTarget[] = [];
    let active = -1;
    let seq = 0;
    let timer = 0;
    let visible = false;

    const hide = (): void => {
        visible = false;
        pop.style.display = "none";
        pop.innerHTML = "";
        active = -1;
    };

    const context = (): {start: number; end: number; trigger: string; query: string} | null => {
        const caret = input.selectionStart ?? input.value.length;
        const before = input.value.slice(0, caret);
        const start = Math.max(before.lastIndexOf("[["), before.lastIndexOf("(("));
        if (start < 0) return null;
        const trigger = before.slice(start, start + 2);
        const query = before.slice(start + 2);
        if (/[\[\]\(\)\n]/.test(query)) return null;
        return {start, end: caret, trigger, query: query.trim()};
    };

    const position = (): void => {
        const rect = input.getBoundingClientRect();
        pop.style.left = `${Math.max(8, rect.left)}px`;
        pop.style.top = `${Math.min(window.innerHeight - 120, rect.bottom + 2)}px`;
        pop.style.width = `${Math.max(220, Math.min(520, rect.width))}px`;
    };

    const render = (): void => {
        if (items.length === 0) {
            hide();
            return;
        }
        pop.innerHTML = items.map((item, i) => `<div class="syfe-dp-linkpop__item${i === active ? " is-active" : ""}"
            data-i="${i}">
            <span class="syfe-dp-linkpop__title">${escapeHTML(item.label)}</span>
            <span class="syfe-dp-linkpop__detail">${escapeHTML(item.detail)}</span>
        </div>`).join("");
        pop.style.display = "block";
        visible = true;
    };

    const select = (index: number): void => {
        const ctx = context();
        const target = items[index];
        if (!ctx || !target) return;
        const text = formatLink(target);
        input.setRangeText(text, ctx.start, ctx.end, "end");
        input.dispatchEvent(new Event("input", {bubbles: true}));
        opts.onInsert?.(target);
        hide();
    };

    const load = async (): Promise<void> => {
        const ctx = context();
        if (!ctx) {
            hide();
            return;
        }
        const mySeq = ++seq;
        const kind: LinkTargetKind = ctx.trigger === "[[" ? "doc" : "block";
        try {
            const got = await searchLinkTargets(kind, ctx.query, kind === "doc" ? 40 : 24);
            if (mySeq !== seq) return;
            items = got;
            active = items.length ? 0 : -1;
            position();
            render();
        } catch {
            if (mySeq !== seq) return;
            items = [];
            hide();
        }
    };

    const schedule = (): void => {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void load(), 160);
    };

    const onInput = () => schedule();
    const onKeyDown = (e: KeyboardEvent) => {
        if (!visible) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            active = (active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
            render();
            return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
            if (active >= 0) {
                e.preventDefault();
                e.stopPropagation();
                select(active);
            }
            return;
        }
        if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            hide();
        }
    };
    const onDocDown = (e: MouseEvent) => {
        if (!visible) return;
        const t = e.target as Node;
        if (!pop.contains(t) && t !== input) hide();
    };
    const onPopupDown = (e: MouseEvent) => e.preventDefault();
    const onPopupClick = (e: MouseEvent) => {
        const row = (e.target as HTMLElement | null)?.closest?.(".syfe-dp-linkpop__item") as HTMLElement | null;
        const i = Number(row?.dataset.i ?? -1);
        if (i >= 0) select(i);
    };
    const onScroll = () => {
        if (visible) position();
    };
    const onResize = () => {
        if (visible) position(); else hide();
    };

    input.addEventListener("input", onInput);
    input.addEventListener("keydown", onKeyDown, true);
    pop.addEventListener("mousedown", onPopupDown);
    pop.addEventListener("click", onPopupClick);
    document.addEventListener("mousedown", onDocDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);

    return () => {
        window.clearTimeout(timer);
        seq++;
        input.removeEventListener("input", onInput);
        input.removeEventListener("keydown", onKeyDown, true);
        pop.removeEventListener("mousedown", onPopupDown);
        pop.removeEventListener("click", onPopupClick);
        document.removeEventListener("mousedown", onDocDown, true);
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("resize", onResize);
        pop.remove();
    };
}

/** 右键菜单：打开 / 编辑 / 复制 / 移除属性里的一个链接。 */
export function openLinkContextMenu(opts: {
    ev: MouseEvent;
    value: string;
    segment: LinkSegment;
    app?: any;
    replace: (next: string) => void;
    notify?: (message: string) => void;
}): void {
    const {ev, value, segment, app, replace} = opts;
    const id = segment.id || "";
    const label = segment.label || segment.text;
    const menu = new Menu("syfe-dp-link-menu");
    menu.addItem({
        icon: "iconEdit",
        label: "编辑链接…",
        click: () => {
            void (async () => {
                const current = id ? await getLinkTarget(id) : null;
                const target = await pickLinkTarget({
                    kind: current?.kind || "any",
                    title: "编辑链接",
                    initial: current?.label || label,
                });
                if (!target) return;
                const next = value.slice(0, segment.start) + formatLink(target) + value.slice(segment.end);
                replace(next);
                opts.notify?.(`已改为:${target.label}`);
            })();
        },
    });
    if (id) {
        menu.addItem({
            icon: "iconOpen",
            label: "打开链接",
            click: () => openSiyuanLink(id, app),
        });
    }
    if (id) {
        menu.addItem({
            icon: "iconCopy",
            label: "复制链接地址",
            click: () => {
                void navigator.clipboard?.writeText(LINK_OPEN + id).catch(() => undefined);
                opts.notify?.("已复制链接地址");
            },
        });
    }
    menu.addSeparator();
    menu.addItem({
        icon: "iconTrashcan",
        label: "移除链接",
        click: () => {
            replace(value.slice(0, segment.start) + label + value.slice(segment.end));
        },
    });
    menu.open({x: ev.clientX, y: ev.clientY});
}
