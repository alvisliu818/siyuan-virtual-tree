// 属性画廊(vault-explorer 的思源轻量版):按 frontmatter 属性筛选 Markdown 卡片。
// 纯只读,点击卡片用插件自己的 Markdown 页签打开文件。
import {Dialog} from "siyuan";
import {
    formatPropertyValue,
    propertyCoverUrl,
    propertyFieldEntries,
    propertyFileName,
    propertySubtitle,
    scanPropertyNotesCached,
    type PropertyNote,
} from "../utils/property-browser";

const MAX_RENDER = 300;

function esc(value: unknown): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function formatUpdated(ms: number): string {
    if (!ms) return "";
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function openPropertyBrowserDialog(plugin: any): void {
    let allNotes: PropertyNote[] = [];
    let properties: {key: string; count: number}[] = [];
    let scanned = 0;
    let skipped = 0;
    let truncated = false;
    let loading = false;
    let propertyKey = "";

    const dialog = new Dialog({
        title: "属性画廊",
        content: `<div class="b3-dialog__content syfe-pbrowser">
            <div class="syfe-pbrowser__bar">
                <input class="b3-text-field syfe-pbrowser__search" id="syfe-pbrowser-search" placeholder="搜索标题、路径或属性值">
                <select class="b3-select syfe-pbrowser__prop" id="syfe-pbrowser-prop"><option value="">全部属性</option></select>
                <input class="b3-text-field syfe-pbrowser__value" id="syfe-pbrowser-value" placeholder="属性值包含…">
                <select class="b3-select syfe-pbrowser__sort" id="syfe-pbrowser-sort">
                    <option value="updated">按更新时间</option>
                    <option value="title">按标题</option>
                    <option value="path">按路径</option>
                </select>
                <button class="b3-button b3-button--outline" id="syfe-pbrowser-reload">重新扫描</button>
            </div>
            <div class="syfe-pbrowser__stats" id="syfe-pbrowser-stats">正在扫描 Markdown 属性…</div>
            <div class="syfe-pbrowser__grid" id="syfe-pbrowser-grid"></div>
        </div>`,
        width: "980px",
        height: "720px",
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const searchEl = q("#syfe-pbrowser-search") as HTMLInputElement;
    const propEl = q("#syfe-pbrowser-prop") as HTMLSelectElement;
    const valueEl = q("#syfe-pbrowser-value") as HTMLInputElement;
    const sortEl = q("#syfe-pbrowser-sort") as HTMLSelectElement;
    const reloadBtn = q("#syfe-pbrowser-reload") as HTMLButtonElement;
    const statsEl = q("#syfe-pbrowser-stats");
    const gridEl = q("#syfe-pbrowser-grid");

    const render = () => {
        const needle = searchEl.value.trim().toLowerCase();
        const valueNeedle = valueEl.value.trim().toLowerCase();
        const sort = sortEl.value;
        const list = allNotes.filter(note => {
            if (needle) {
                const hay = [note.title, note.path, ...note.tags, ...Object.values(note.fields)].join("\n").toLowerCase();
                if (!hay.includes(needle)) return false;
            }
            if (valueNeedle) {
                if (propertyKey) {
                    if (!formatPropertyValue(note, propertyKey).toLowerCase().includes(valueNeedle)) return false;
                } else {
                    const hay = Object.values(note.fields).join("\n").toLowerCase();
                    if (!hay.includes(valueNeedle)) return false;
                }
            }
            return true;
        }).sort((a, b) => {
            if (sort === "title") return a.title.localeCompare(b.title, "zh-CN");
            if (sort === "path") return a.path.localeCompare(b.path, "zh-CN");
            return b.updatedMs - a.updatedMs || a.title.localeCompare(b.title, "zh-CN");
        });
        gridEl.innerHTML = "";
        if (!list.length) {
            gridEl.innerHTML = `<div class="syfe-pbrowser__empty">没有匹配的属性笔记。可以为 Markdown 添加 YAML frontmatter，例如 <code>status: reading</code>。</div>`;
        } else {
            const shown = list.slice(0, MAX_RENDER);
            gridEl.innerHTML = shown.map(note => {
                const cover = propertyCoverUrl(note);
                const coverHtml = cover
                    ? `<img class="syfe-pbrowser__coverimg" src="${esc(cover)}" alt="">`
                    : `<span class="syfe-pbrowser__letter">${esc((note.title || "?").slice(0, 1).toUpperCase())}</span>`;
                const tags = note.tags.slice(0, 4).map(t => `<span class="syfe-pbrowser__tag">#${esc(t)}</span>`).join("");
                const fields = propertyFieldEntries(note, 3).map(f =>
                    `<div class="syfe-pbrowser__field"><span class="syfe-pbrowser__key">${esc(f.key)}</span><span class="syfe-pbrowser__val" title="${esc(f.value)}">${esc(f.value)}</span></div>`
                ).join("");
                const updated = formatUpdated(note.updatedMs);
                return `<button class="syfe-pbrowser__card" data-path="${esc(note.path)}" title="${esc(note.path)}">
                    <div class="syfe-pbrowser__cover ${cover ? "" : "is-empty"}">${coverHtml}</div>
                    <div class="syfe-pbrowser__body">
                        <div class="syfe-pbrowser__title">${esc(note.title)}</div>
                        <div class="syfe-pbrowser__path">${esc(propertyFileName(note))}</div>
                        <div class="syfe-pbrowser__tags">${tags}</div>
                        <div class="syfe-pbrowser__fields">${fields}</div>
                        <div class="syfe-pbrowser__meta">${esc(propertySubtitle(note))}${updated ? ` · ${esc(updated)}` : ""}</div>
                    </div>
                </button>`;
            }).join("");
            gridEl.querySelectorAll<HTMLImageElement>(".syfe-pbrowser__coverimg").forEach(img => {
                img.addEventListener("error", () => {
                    img.remove();
                    const coverEl = img.parentElement;
                    if (coverEl) {
                        coverEl.classList.add("is-empty");
                        const span = document.createElement("span");
                        span.className = "syfe-pbrowser__letter";
                        span.textContent = "?";
                        coverEl.appendChild(span);
                    }
                }, {once: true});
            });
            if (list.length > shown.length) {
                const more = document.createElement("div");
                more.className = "syfe-pbrowser__more";
                more.textContent = `仅显示前 ${shown.length} 条，共 ${list.length} 条。请用搜索或属性筛选缩小范围。`;
                gridEl.appendChild(more);
            }
        }
        const bits = [`匹配 ${list.length} 篇`, `扫描 ${scanned} 个 Markdown`];
        if (properties.length) bits.push(`属性 ${properties.length} 个`);
        if (skipped) bits.push(`跳过 ${skipped} 篇`);
        if (truncated) bits.push(`已达 ${scanned} 文件上限`);
        statsEl.textContent = bits.join(" · ");
    };

    const reload = async () => {
        if (loading) return;
        loading = true;
        reloadBtn.disabled = true;
        statsEl.textContent = "正在扫描 Markdown 属性…";
        gridEl.innerHTML = `<div class="syfe-pbrowser__empty">读取 frontmatter 中…</div>`;
        try {
            const result = await scanPropertyNotesCached((done, total) => {
                if (total > 0) statsEl.textContent = `正在读取 frontmatter ${done}/${total}…`;
            });
            allNotes = result.notes.filter(n => Object.keys(n.fields).length > 0);
            properties = result.properties;
            scanned = result.scanned;
            skipped = result.skipped;
            truncated = result.truncated;
            const keep = propertyKey;
            propertyKey = properties.some(p => p.key === keep) ? keep : "";
            propEl.innerHTML = `<option value="">全部属性</option>` + properties.map(p =>
                `<option value="${esc(p.key)}">${esc(p.key)} (${p.count})</option>`
            ).join("");
            propEl.value = propertyKey;
            render();
        } catch (e) {
            statsEl.textContent = `扫描失败：${(e as Error)?.message || String(e)}`;
            gridEl.innerHTML = `<div class="syfe-pbrowser__empty">无法读取属性。请确认工作空间里有 Markdown 文件。</div>`;
        } finally {
            loading = false;
            reloadBtn.disabled = false;
        }
    };

    searchEl.addEventListener("input", render);
    valueEl.addEventListener("input", render);
    sortEl.addEventListener("change", render);
    propEl.addEventListener("change", () => {
        propertyKey = propEl.value;
        valueEl.placeholder = propertyKey ? `${propertyKey} 包含…` : "任意属性值包含…";
        render();
    });
    reloadBtn.addEventListener("click", () => void reload());
    gridEl.addEventListener("click", (e) => {
        const card = (e.target as HTMLElement)?.closest<HTMLElement>(".syfe-pbrowser__card");
        const path = card?.dataset.path;
        if (path && plugin?.openFile) {
            plugin.openFile(path);
            dialog.destroy();
        }
    });
    void reload();
}
