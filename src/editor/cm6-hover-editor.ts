// CM6 链接悬停编辑悬浮窗（hover-editor 按功能实现）。
//
// 鼠标停在 wikilink / 标准 Markdown 链接上约 450ms，弹出目标笔记的悬浮编辑窗：
//  - Markdown/纯文本目标：可直接在窗内编辑（防抖自动保存，Ctrl/Cmd+S 立即保存）；
//  - 支持「预览 / 编辑」切换、固定窗口、打开完整页签、关闭；
//  - 图片目标直接显示缩略预览；其他文件显示提示并可打开；
//  - 鼠标移入悬浮窗保持显示，离开后延迟收起（固定后不自动收起）。
import {readBinaryFile, readTextFile, writeFile} from "../api/file";
import {parseFileRef, stripFileRef} from "../utils/file-ref";
import {resolveWikilink} from "../utils/wikilink";
import {basename, dirname, extname} from "../utils/path";

export interface HoverEditorOptions {
    container: HTMLElement;
    getPath: () => string | undefined;
    onOpen?: (rawUrl: string) => void;
}

interface HoverCard {
    el: HTMLElement;
    pinned: boolean;
    close: () => void;
}

function esc(value: string): string {
    return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function inlineMd(text: string): string {
    let s = esc(text);
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    s = s.replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target, label) => `<span class="syfe-hoveredit__wikilink">${esc(label || target)}</span>`);
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/==([^=]+)==/g, "<mark>$1</mark>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    return s;
}

/** 轻量 Markdown 预览（标题/列表/引用/代码块/粗斜体/双链/链接/分割线） */
export function renderHoverMarkdown(md: string): string {
    const lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
    const out: string[] = [];
    let list: "ul" | "ol" | null = null;
    let inCode = false;
    let codeLines: string[] = [];
    const closeList = () => {
        if (list) { out.push(`</${list}>`); list = null; }
    };
    for (const line of lines) {
        if (/^\s*(```|~~~)/.test(line)) {
            closeList();
            if (inCode) {
                out.push(`<pre class="syfe-hoveredit__code"><code>${esc(codeLines.join("\n"))}</code></pre>`);
                codeLines = [];
                inCode = false;
            } else {
                inCode = true;
            }
            continue;
        }
        if (inCode) { codeLines.push(line); continue; }
        if (!line.trim()) { closeList(); continue; }
        const h = /^(#{1,6})\s+(.*)$/.exec(line);
        if (h) {
            closeList();
            const level = Math.min(6, h[1].length);
            out.push(`<h${level}>${inlineMd(h[2].trim())}</h${level}>`);
            continue;
        }
        if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) { closeList(); out.push("<hr>"); continue; }
        const quote = /^\s*>\s?(.*)$/.exec(line);
        if (quote) { closeList(); out.push(`<blockquote>${inlineMd(quote[1])}</blockquote>`); continue; }
        const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
        if (ul) {
            if (list !== "ul") { closeList(); out.push("<ul>"); list = "ul"; }
            out.push(`<li>${inlineMd(ul[1])}</li>`);
            continue;
        }
        const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
        if (ol) {
            if (list !== "ol") { closeList(); out.push("<ol>"); list = "ol"; }
            out.push(`<li>${inlineMd(ol[1])}</li>`);
            continue;
        }
        closeList();
        out.push(`<p>${inlineMd(line)}</p>`);
    }
    if (inCode) out.push(`<pre class="syfe-hoveredit__code"><code>${esc(codeLines.join("\n"))}</code></pre>`);
    closeList();
    return out.join("");
}

let globalCard: HoverCard | null = null;

export function attachHoverEditor(opts: HoverEditorOptions): () => void {
    let showTimer: number | undefined;
    let hideTimer: number | undefined;
    let hoverLink: HTMLElement | null = null;
    let disposed = false;

    const cancelShow = () => {
        if (showTimer) { window.clearTimeout(showTimer); showTimer = undefined; }
    };
    const cancelHide = () => {
        if (hideTimer) { window.clearTimeout(hideTimer); hideTimer = undefined; }
    };
    const closeGlobal = () => {
        try { globalCard?.close(); } catch { /* ignore */ }
        globalCard = null;
    };

    const openCard = async (rawUrl: string, anchor: HTMLElement) => {
        if (disposed) return;
        const fromPath = opts.getPath();
        if (!fromPath) return;
        cancelHide();
        closeGlobal();

        const cardEl = document.createElement("div");
        cardEl.className = "syfe-hoveredit";
        cardEl.innerHTML = `<div class="syfe-hoveredit__head">
            <span class="syfe-hoveredit__dot"></span>
            <span class="syfe-hoveredit__title" data-role="title">链接预览</span>
            <span class="syfe-hoveredit__status" data-role="status"></span>
            <button class="syfe-hoveredit__btn" data-act="mode" hidden>预览</button>
            <button class="syfe-hoveredit__btn" data-act="pin" title="固定悬浮窗">固定</button>
            <button class="syfe-hoveredit__btn" data-act="open" title="在完整页签中打开">打开</button>
            <button class="syfe-hoveredit__btn syfe-hoveredit__btn--close" data-act="close" title="关闭 (Esc)">×</button>
        </div>
        <div class="syfe-hoveredit__body" data-role="body"><div class="syfe-hoveredit__loading">正在加载…</div></div>`;
        document.body.appendChild(cardEl);

        let pinned = false;
        let closed = false;
        let objectUrl: string | null = null;
        let targetPath = "";
        let isMd = false;
        let previewMode = false;
        let textarea: HTMLTextAreaElement | null = null;
        let previewEl: HTMLElement | null = null;
        let saveTimer: number | undefined;
        let saving = false;
        let lastValue = "";

        const card: HoverCard = {
            el: cardEl,
            get pinned() { return pinned; },
            set pinned(v: boolean) { pinned = v; },
            close: () => {
                if (closed) return;
                closed = true;
                if (saveTimer) window.clearTimeout(saveTimer);
                if (objectUrl) { try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ } }
                cardEl.remove();
                document.removeEventListener("mousedown", onDocDown, true);
                if (globalCard === card) globalCard = null;
            },
        };
        globalCard = card;

        const q = <T extends HTMLElement>(sel: string) => cardEl.querySelector(sel) as T;
        const titleEl = q<HTMLElement>('[data-role="title"]');
        const statusEl = q<HTMLElement>('[data-role="status"]');
        const bodyEl = q<HTMLElement>('[data-role="body"]');
        const modeBtn = q<HTMLButtonElement>('[data-act="mode"]');
        const pinBtn = q<HTMLButtonElement>('[data-act="pin"]');

        const setStatus = (text: string, error = false) => {
            statusEl.textContent = text;
            statusEl.classList.toggle("is-error", error);
        };

        const position = () => {
            const rect = anchor.getBoundingClientRect();
            const w = Math.min(560, window.innerWidth - 24);
            cardEl.style.width = `${w}px`;
            const h = Math.min(cardEl.offsetHeight || 420, window.innerHeight - 24);
            let left = Math.min(Math.max(8, rect.left), window.innerWidth - w - 8);
            let top = rect.bottom + 8;
            if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 8);
            cardEl.style.left = `${Math.round(left)}px`;
            cardEl.style.top = `${Math.round(top)}px`;
        };

        const scheduleHide = () => {
            cancelHide();
            if (pinned || closed) return;
            hideTimer = window.setTimeout(() => {
                if (closed || pinned) return;
                if (cardEl.matches(":hover") || cardEl.contains(document.activeElement)) return;
                card.close();
            }, 320);
        };

        const onDocDown = (ev: MouseEvent) => {
            const t = ev.target as Node | null;
            if (!t) return;
            if (cardEl.contains(t) || anchor.contains(t)) return;
            if (!pinned) card.close();
        };
        document.addEventListener("mousedown", onDocDown, true);

        cardEl.addEventListener("mouseenter", cancelHide);
        cardEl.addEventListener("mouseleave", scheduleHide);
        cardEl.addEventListener("focusin", cancelHide);
        cardEl.addEventListener("focusout", scheduleHide);

        q<HTMLButtonElement>('[data-act="close"]').addEventListener("click", () => card.close());
        pinBtn.addEventListener("click", () => {
            pinned = !pinned;
            cardEl.classList.toggle("is-pinned", pinned);
            pinBtn.textContent = pinned ? "已固定" : "固定";
            if (pinned) cancelHide();
        });
        q<HTMLButtonElement>('[data-act="open"]').addEventListener("click", () => {
            opts.onOpen?.(rawUrl);
            card.close();
        });

        cardEl.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                card.close();
            } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
                ev.preventDefault();
                ev.stopPropagation();
                void flushSave();
            }
        });

        const saveContent = async (value: string, explicit: boolean) => {
            if (!targetPath || !isMd || saving) return;
            saving = true;
            if (explicit) setStatus("保存中…");
            try {
                await writeFile(targetPath, value);
                lastValue = value;
                const now = new Date();
                const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
                setStatus(explicit ? `已保存 ${hhmm}` : `自动保存 ${hhmm}`);
            } catch (e) {
                setStatus(`保存失败: ${(e as Error)?.message || e}`, true);
            } finally {
                saving = false;
            }
        };

        const flushSave = async (): Promise<void> => {
            if (saveTimer) { window.clearTimeout(saveTimer); saveTimer = undefined; }
            if (textarea && textarea.value !== lastValue) {
                await saveContent(textarea.value, true);
            }
        };

        const setMode = (preview: boolean) => {
            previewMode = preview;
            modeBtn.textContent = previewMode ? "编辑" : "预览";
            if (!textarea || !previewEl) return;
            if (previewMode) {
                previewEl.innerHTML = renderHoverMarkdown(textarea.value);
                previewEl.hidden = false;
                textarea.hidden = true;
            } else {
                previewEl.hidden = true;
                textarea.hidden = false;
                textarea.focus();
            }
        };

        const setupMarkdownEditor = (content: string, editable: boolean) => {
            bodyEl.innerHTML = `<textarea class="syfe-hoveredit__textarea" spellcheck="false"></textarea><div class="syfe-hoveredit__preview" hidden></div>`;
            textarea = bodyEl.querySelector("textarea") as HTMLTextAreaElement;
            previewEl = bodyEl.querySelector(".syfe-hoveredit__preview") as HTMLElement;
            textarea.value = content;
            lastValue = content;
            if (!editable) {
                textarea.readOnly = true;
                textarea.classList.add("is-readonly");
                modeBtn.hidden = false;
                setMode(false);
                return;
            }
            modeBtn.hidden = false;
            modeBtn.addEventListener("click", () => setMode(!previewMode));
            textarea.addEventListener("input", () => {
                if (textarea!.value !== lastValue) setStatus("编辑中…");
                if (saveTimer) window.clearTimeout(saveTimer);
                saveTimer = window.setTimeout(() => {
                    saveTimer = undefined;
                    if (textarea && textarea.value !== lastValue) void saveContent(textarea.value, false);
                }, 800);
            });
            textarea.addEventListener("blur", () => {
                if (textarea && textarea.value !== lastValue) void flushSave();
            });
        };

        const resolveTarget = async (): Promise<{path?: string; external?: string}> => {
            if (/^https?:\/\//i.test(rawUrl)) return {external: rawUrl};
            if (/^(mailto:|tel:|siyuan:|javascript:|data:|blob:)/i.test(rawUrl)) return {external: rawUrl};
            const ref = parseFileRef(rawUrl);
            const core = (ref ? stripFileRef(rawUrl) : rawUrl).trim();
            if (!core) return {};
            const resolved = await resolveWikilink(core, dirname(fromPath));
            return resolved?.path ? {path: resolved.path} : {};
        };

        // 先摆到链接附近，加载完再按真实高度修正位置
        cardEl.style.left = `${Math.min(Math.max(8, anchor.getBoundingClientRect().left), window.innerWidth - 580)}px`;
        cardEl.style.top = `${anchor.getBoundingClientRect().bottom + 8}px`;

        try {
            const target = await resolveTarget();
            if (closed) return;
            if (target.external) {
                titleEl.textContent = target.external.length > 60 ? `${target.external.slice(0, 60)}…` : target.external;
                setStatus("外部链接");
                bodyEl.innerHTML = `<div class="syfe-hoveredit__external">${esc(target.external)}<div class="syfe-hoveredit__hint">点击右上角「打开」在浏览器/系统中打开</div></div>`;
                position();
                return;
            }
            if (!target.path) {
                titleEl.textContent = rawUrl;
                setStatus("无法解析");
                bodyEl.innerHTML = `<div class="syfe-hoveredit__external">未找到链接目标：${esc(rawUrl)}</div>`;
                position();
                return;
            }
            targetPath = target.path;
            const name = basename(targetPath);
            titleEl.textContent = name;
            titleEl.title = targetPath;
            cardEl.dataset.targetPath = targetPath;
            const ext = extname(targetPath).toLowerCase();
            const mdLike = ext === ".md" || ext === ".markdown" || ext === ".mdown" || ext === ".mkd";
            isMd = mdLike;

            if (mdLike) {
                const text = await readTextFile(targetPath);
                if (closed) return;
                setStatus("悬停编辑 · 自动保存");
                setupMarkdownEditor(text, true);
            } else if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"].includes(ext)) {
                const buf = await readBinaryFile(targetPath);
                if (closed) return;
                const blob = new Blob([buf], {type: ext === ".svg" ? "image/svg+xml" : `image/${ext.slice(1)}`});
                objectUrl = URL.createObjectURL(blob);
                setStatus("图片预览");
                bodyEl.innerHTML = `<div class="syfe-hoveredit__image"><img src="${objectUrl}" alt="${esc(name)}"></div>`;
            } else if ([".txt", ".json", ".js", ".ts", ".css", ".html", ".xml", ".yml", ".yaml", ".csv", ".log", ".canvas"].includes(ext)) {
                let text = "";
                try { text = await readTextFile(targetPath); } catch { /* ignore */ }
                if (closed) return;
                if (text.length > 0 && text.length < 300000 && ext !== ".canvas") {
                    setStatus("文本预览（只读）");
                    setupMarkdownEditor(text, false);
                } else if (text.length > 0) {
                    setStatus("预览");
                    bodyEl.innerHTML = `<pre class="syfe-hoveredit__raw">${esc(text.slice(0, 6000))}</pre>`;
                } else {
                    setStatus("无法预览");
                    bodyEl.innerHTML = `<div class="syfe-hoveredit__external">该文件无法在悬浮窗中预览，请点击「打开」。</div>`;
                }
            } else {
                setStatus("文件");
                bodyEl.innerHTML = `<div class="syfe-hoveredit__external">${esc(targetPath)}<div class="syfe-hoveredit__hint">点击右上角「打开」查看</div></div>`;
            }
            position();
        } catch (e) {
            if (closed) return;
            setStatus("加载失败", true);
            bodyEl.innerHTML = `<div class="syfe-hoveredit__external">${esc((e as Error)?.message || String(e))}</div>`;
            position();
        }
    };

    const findLink = (target: EventTarget | null): HTMLElement | null => {
        const el = target as Element | null;
        const link = el?.closest?.("a[data-md-link], a.cm-link-widget, a.cm-wikilink-widget") as HTMLElement | null;
        if (!link || !opts.container.contains(link)) return null;
        return link;
    };

    const onMouseOver = (ev: MouseEvent) => {
        const link = findLink(ev.target);
        if (!link) {
            if (globalCard && !globalCard.el.matches(":hover")) cancelShow();
            return;
        }
        const raw = link.getAttribute("data-md-link") || link.getAttribute("href") || "";
        if (!raw || (raw === "#" && !link.hasAttribute("data-md-link"))) return;
        if (link === hoverLink) return;
        hoverLink = link;
        cancelShow();
        cancelHide();
        showTimer = window.setTimeout(() => {
            showTimer = undefined;
            if (hoverLink !== link) return;
            if (globalCard && globalCard.el.contains(document.activeElement)) return; // 正在悬浮窗里编辑时不打断
            void openCard(raw, link);
        }, 420);
    };

    const onMouseOut = (ev: MouseEvent) => {
        const link = findLink(ev.target);
        if (!link) return;
        const to = ev.relatedTarget as Element | null;
        if (to?.closest?.(".syfe-hoveredit")) return; // 鼠标移进悬浮窗
        if (link === hoverLink) hoverLink = null;
        cancelShow();
        if (globalCard && !globalCard.pinned) {
            cancelHide();
            hideTimer = window.setTimeout(() => {
                if (!globalCard || globalCard.pinned) return;
                if (globalCard.el.matches(":hover") || globalCard.el.contains(document.activeElement)) return;
                globalCard.close();
            }, 300);
        }
    };

    opts.container.addEventListener("mouseover", onMouseOver);
    opts.container.addEventListener("mouseout", onMouseOut);

    return () => {
        disposed = true;
        cancelShow();
        cancelHide();
        opts.container.removeEventListener("mouseover", onMouseOver);
        opts.container.removeEventListener("mouseout", onMouseOut);
        if (globalCard) closeGlobal();
    };
}