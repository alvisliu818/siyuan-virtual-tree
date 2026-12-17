// 原生标签中心（Obsidian tag-pages 的按功能整合）：
// 复用思源 blocks.type='t' 原生标签，不另存一套标签数据；
// 提供标签树搜索、打开/创建真实标签页、重命名/合并、颜色与分组、给当前文档加标签入口。
import {Dialog, showMessage} from "siyuan";
import {
    listNativeTagStats,
    listDocsForNativeTag,
    renameNativeTag,
    openOrCreateNativeTagPage,
    normalizeTag,
    type NativeTagStat,
} from "../utils/siyuan-tags";

const META_KEY = "native-tag-meta.json";

interface TagMeta {
    color?: string;
    group?: string;
}

interface MetaStore {
    tags: Record<string, TagMeta>;
}

const TAG_COLORS = [
    "#e74c3c", "#e67e22", "#f39c12", "#2ecc71", "#1abc9c",
    "#3498db", "#9b59b6", "#e91e63", "#607d8b", "#95a5a6",
];

function escapeHTML(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function normalizeMeta(raw: any): MetaStore {
    const tags = raw && typeof raw === "object" && raw.tags && typeof raw.tags === "object" ? raw.tags : {};
    return {tags};
}

function openTagPage(docId: string): void {
    try {
        const w = window as any;
        if (w.siyuan?.openTab) {
            // 思源内部块跳转 URL，由宿主统一打开
            w.open("siyuan://blocks/" + docId, "_blank");
            return;
        }
        w.open("siyuan://blocks/" + docId, "_blank");
    } catch {
        window.open("siyuan://blocks/" + docId, "_blank");
    }
}

function promptInput(title: string, label: string, initial: string, onOk: (value: string) => void, allowEmpty = false): void {
    const d = new Dialog({
        title,
        width: "420px",
        content: `<div class="b3-dialog__content">
            <div class="b3-form__label" style="display:block;margin-bottom:4px;">${escapeHTML(label)}</div>
            <input class="b3-text-field fn__block" id="syfe-tag-prompt-input" value="${escapeHTML(initial)}" />
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
            <button class="b3-button" data-act="ok">确定</button>
        </div>`,
    });
    const input = d.element.querySelector("#syfe-tag-prompt-input") as HTMLInputElement;
    const submit = () => {
        const value = input.value.trim();
        if (!value && !allowEmpty) { showMessage("请输入内容", 2000, "error"); return; }
        d.destroy();
        onOk(value);
    };
    d.element.addEventListener("click", (ev) => {
        const act = (ev.target as HTMLElement).dataset.act;
        if (act === "cancel") d.destroy();
        else if (act === "ok") submit();
    });
    input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    });
    setTimeout(() => { input.focus(); input.select(); }, 30);
}

export function openNativeTagCenterDialog(plugin: any, onChanged?: () => void): void {
    let stats: NativeTagStat[] = [];
    let meta: MetaStore = {tags: {}};
    let query = "";
    let groupFilter = "";
    let busy = false;

    const dialog = new Dialog({
        title: "标签中心 · 思源原生标签",
        width: "720px",
        height: "76vh",
        content: `<div class="b3-dialog__content syfe-nativetag">
            <div class="syfe-nativetag__hint">标签直接读写思源原生标签（blocks.type='t'）；标签页是一篇真实思源文档。修改会同步到思源标签面板与反向链接。</div>
            <div class="syfe-nativetag__bar">
                <input class="b3-text-field fn__flex-1" data-role="query" placeholder="搜索标签名…" />
                <select class="b3-select" data-role="group"><option value="">全部分组</option></select>
                <button class="b3-button b3-button--outline" data-act="refresh">刷新</button>
                <button class="b3-button b3-button--outline" data-act="new-page">新建/打开标签页</button>
            </div>
            <div class="syfe-nativetag__status" data-role="status"></div>
            <div class="syfe-nativetag__list" data-role="list"></div>
            <div class="syfe-nativetag__detail" data-role="detail" style="display:none;"></div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const listEl = q<HTMLElement>('[data-role="list"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const detailEl = q<HTMLElement>('[data-role="detail"]');
    const queryEl = q<HTMLInputElement>('[data-role="query"]');
    const groupEl = q<HTMLSelectElement>('[data-role="group"]');

    const saveMeta = async (): Promise<void> => {
        try { await plugin?.saveData?.(META_KEY, meta); } catch { /* ignore */ }
    };

    const renderGroupOptions = () => {
        const groups = Array.from(new Set(Object.values(meta.tags).map(m => m.group).filter(Boolean))) as string[];
        const current = groupFilter;
        groupEl.innerHTML = `<option value="">全部分组</option>` + groups.map(g =>
            `<option value="${escapeHTML(g)}"${g === current ? " selected" : ""}>${escapeHTML(g)}</option>`).join("");
        if (current && !groups.includes(current)) groupFilter = "";
    };

    const renderList = () => {
        const kw = query.trim().toLowerCase();
        const filtered = stats.filter(s => {
            if (kw && !s.name.toLowerCase().includes(kw)) return false;
            const g = meta.tags[s.name]?.group || "";
            if (groupFilter && g !== groupFilter) return false;
            return true;
        });
        statusEl.textContent = busy ? "处理中…" : `共 ${stats.length} 个原生标签，当前显示 ${filtered.length} 个`;
        if (!filtered.length) {
            listEl.innerHTML = `<div class="syfe-nativetag__empty">${stats.length ? "没有匹配的标签" : "工作区里还没有原生 #标签#；可在文档正文输入 #标签# 或在文档标签面板添加"}</div>`;
            return;
        }
        listEl.innerHTML = filtered.map(s => {
            const m = meta.tags[s.name] || {};
            const color = m.color || TAG_COLORS[0];
            return `<div class="syfe-nativetag__row" data-tag="${escapeHTML(s.name)}">
                <span class="syfe-nativetag__dot" style="background:${escapeHTML(color)}"></span>
                <button class="syfe-nativetag__name" data-act="open-page" title="打开/创建标签页">#${escapeHTML(s.name)}</button>
                <span class="syfe-nativetag__count" title="${s.count} 次引用 / ${s.docCount} 篇文档">${s.docCount} 篇</span>
                ${m.group ? `<span class="syfe-nativetag__group">${escapeHTML(m.group)}</span>` : ""}
                <span class="fn__flex-1"></span>
                <span class="syfe-nativetag__act" data-act="docs" title="查看关联文档">文档</span>
                <span class="syfe-nativetag__act" data-act="rename" title="重命名标签">重命名</span>
                <span class="syfe-nativetag__act" data-act="merge" title="合并到另一个标签">合并</span>
                <input class="syfe-nativetag__color" type="color" data-act="color" value="${escapeHTML(color)}" title="标签颜色" />
                <span class="syfe-nativetag__act" data-act="group" title="设置分组">分组</span>
            </div>`;
        }).join("");
    };

    const load = async () => {
        busy = true;
        renderList();
        try {
            meta = normalizeMeta(await plugin?.loadData?.(META_KEY));
            stats = await listNativeTagStats();
        } catch (e) {
            showMessage(`读取原生标签失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            busy = false;
            renderGroupOptions();
            renderList();
        }
    };

    const doOpenPage = async (tag: string) => {
        try {
            const docId = await openOrCreateNativeTagPage(tag);
            openTagPage(docId);
            showMessage(`已打开标签页 #${tag}`, 2000, "info");
            dialog.destroy();
            onChanged?.();
        } catch (e) {
            showMessage(`打开标签页失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    };

    const showDocs = async (tag: string) => {
        detailEl.style.display = "";
        detailEl.innerHTML = `<div class="syfe-nativetag__detailhead">#${escapeHTML(tag)} 关联文档</div><div class="syfe-nativetag__emptylines">加载中…</div>`;
        try {
            const docs = await listDocsForNativeTag(tag);
            detailEl.innerHTML = `<div class="syfe-nativetag__detailhead">#${escapeHTML(tag)} 关联文档（${docs.length}）
                <button class="b3-button b3-button--text" data-act="close-detail">关闭</button></div>
                ${docs.length ? docs.map(d => `<button class="syfe-nativetag__doc" data-act="open-doc" data-id="${escapeHTML(d.rootId)}" title="${escapeHTML(d.hpath || "")}">${escapeHTML(d.title)}</button>`).join("")
                    : `<div class="syfe-nativetag__empty">该标签匹配到的文档块不在 blocks 表中，可能刚写入尚未落库，请稍后刷新</div>`}`;
        } catch (e) {
            detailEl.innerHTML = `<div class="syfe-nativetag__empty">读取失败：${escapeHTML((e as Error)?.message || String(e))}</div>`;
        }
    };

    dialog.element.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        const act = t.dataset.act;
        if (act === "refresh") { void load(); return; }
        if (act === "new-page") {
            promptInput("新建/打开标签页", "标签名（可带 #，可以输入新标签）", "", (value) => {
                const tag = normalizeTag(value);
                if (!tag) { showMessage("标签名不能为空", 2000, "error"); return; }
                void doOpenPage(tag);
            });
            return;
        }
        if (act === "close-detail") { detailEl.style.display = "none"; return; }
        if (act === "open-doc") {
            if (t.dataset.id) openTagPage(t.dataset.id);
            return;
        }
        const row = t.closest("[data-tag]") as HTMLElement | null;
        if (!row) return;
        const tag = row.dataset.tag || "";
        if (act === "open-page") { void doOpenPage(tag); return; }
        if (act === "docs") { void showDocs(tag); return; }
        if (act === "rename") {
            promptInput(`重命名 #${tag}`, "新标签名", tag, (value) => {
                const next = normalizeTag(value);
                if (!next || next === tag) return;
                void (async () => {
                    busy = true; renderList();
                    try {
                        const n = await renameNativeTag(tag, next);
                        showMessage(`已把 #${tag} 重命名为 #${next}（${n} 处）`, 3000, "info");
                        onChanged?.();
                    } catch (e) {
                        showMessage(`重命名失败：${(e as Error)?.message || e}`, 5000, "error");
                    } finally { busy = false; await load(); }
                })();
            });
            return;
        }
        if (act === "merge") {
            promptInput(`合并 #${tag}`, "合并到标签（目标已有则自动合并，不存在则创建）", "", (value) => {
                const next = normalizeTag(value);
                if (!next || next === tag) return;
                void (async () => {
                    busy = true; renderList();
                    try {
                        const n = await renameNativeTag(tag, next);
                        showMessage(`已把 #${tag} 合并到 #${next}（${n} 处）`, 3000, "info");
                        onChanged?.();
                    } catch (e) {
                        showMessage(`合并失败：${(e as Error)?.message || e}`, 5000, "error");
                    } finally { busy = false; await load(); }
                })();
            });
            return;
        }
        if (act === "group") {
            promptInput(`设置 #${tag} 分组`, "分组名（留空清除）", meta.tags[tag]?.group || "", (value) => {
                const next = value.trim();
                if (!meta.tags[tag]) meta.tags[tag] = {};
                if (next) meta.tags[tag].group = next;
                else delete meta.tags[tag].group;
                if (!meta.tags[tag].color && !meta.tags[tag].group) delete meta.tags[tag];
                void saveMeta().then(() => { renderGroupOptions(); renderList(); });
            }, true);
            return;
        }
    });

    dialog.element.addEventListener("change", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.dataset.act === "color") {
            const row = t.closest("[data-tag]") as HTMLElement | null;
            const tag = row?.dataset.tag;
            if (!tag) return;
            const color = (t as HTMLInputElement).value;
            if (!meta.tags[tag]) meta.tags[tag] = {};
            meta.tags[tag].color = color;
            void saveMeta().then(() => renderList());
        } else if (t === groupEl) {
            groupFilter = groupEl.value;
            renderList();
        }
    });
    queryEl.addEventListener("input", () => { query = queryEl.value; renderList(); });

    void load();
}