// 文档链接路径清单：把所有带 custom-syfe-link-paths 属性的块/文档列成表格，
// 逐条检查对应 .sylink 文件是否还在，并按状态快速筛选。
//
// 检查逻辑与属性面板里的胶囊一致（同一份 pathExists / revealDocLinkPath），
// 只是这里一次性把全库都过一遍，方便发现"早就被删掉的链接文件"。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {getBlockAttrs, querySQL} from "../api/file";
import {DOC_LINK_ATTR_PATHS, DOC_LINK_ATTR_UPDATED} from "../api/doc-link-placements";
import {getNativeRequire} from "../utils/native-require";
import {docLinkPathExists, revealDocLinkPath, buildActionDot, buildMountLocateDot} from "./doc-link-attr-hint";
import {openSiyuanDoc} from "./entry-menu";

const TYPE_LABEL: Record<string, string> = {
    d: "文档",
    h: "标题",
    p: "段落",
    l: "列表",
    i: "列表项",
    b: "引述块",
    t: "表格",
    s: "超级块",
    c: "代码块",
    m: "数学块",
    html: "HTML 块",
    av: "数据库",
    audio: "音频",
    video: "视频",
    img: "图片",
    widget: "挂件",
};

export interface DocLinkRow {
    id: string;
    title: string;
    type: string;
    updated: string;
    paths: string[];
    missing: string[];
    checkable: boolean;
}

function hasNode(): boolean {
    const req = getNativeRequire();
    if (!req) return false;
    try {
        return typeof req("fs").existsSync === "function";
    } catch {
        return false;
    }
}

function shortId(id: string): string {
    return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

/** 全库收集：块标题、类型、属性里的路径、最近登记时间、哪些路径已失效 */
export async function collectDocLinkRows(): Promise<DocLinkRow[]> {
    const rows = await querySQL(
        `SELECT id, type, content FROM blocks WHERE ial LIKE '%${DOC_LINK_ATTR_PATHS}%'`,
    ) || [];
    const checkable = hasNode();
    const out: DocLinkRow[] = [];
    for (const raw of rows as any[]) {
        const id = String(raw?.id || "");
        if (!id) continue;
        let attrs: any = {};
        try {
            attrs = await getBlockAttrs(id) || {};
        } catch {
            continue;
        }
        const text = String(attrs[DOC_LINK_ATTR_PATHS] || "");
        const paths = text.split(/\r?\n/).map(p => p.trim()).filter(Boolean);
        if (!paths.length) continue;
        const missing: string[] = [];
        if (checkable) {
            for (const path of paths) {
                if (!docLinkPathExists(path)) missing.push(path);
            }
        }
        out.push({
            id,
            title: String(raw?.content || "").trim() || "（无标题块）",
            type: String(raw?.type || ""),
            updated: String(attrs[DOC_LINK_ATTR_UPDATED] || "").trim(),
            paths,
            missing,
            checkable,
        });
    }
    // 失效多的排前面，其次最近登记的排前面
    out.sort((a, b) => (b.missing.length - a.missing.length) || String(b.updated).localeCompare(String(a.updated)));
    return out;
}

function statusOf(row: DocLinkRow): {key: "ok" | "bad" | "mixed" | "unknown"; text: string} {
    if (!row.checkable) return {key: "unknown", text: "无法检查"};
    if (!row.missing.length) return {key: "ok", text: "全部存在"};
    if (row.missing.length === row.paths.length) return {key: "bad", text: "全部失效"};
    return {key: "mixed", text: `失效 ${row.missing.length}/${row.paths.length}` };
}

function fileName(path: string): string {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : path;
}

function dirName(path: string): string {
    const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
    return i > 0 ? path.slice(0, i) : path;
}

export function openDocLinkPanel(plugin: Plugin): void {
    // 托盘命令可能重复投递(启动期补发),只保留一个清单窗口。
    const opened = document.querySelector(".syfe-dl-panel") as HTMLElement | null;
    if (opened) {
        const box = opened.closest(".b3-dialog") as HTMLElement | null;
        if (box) {
            box.style.zIndex = String(Date.now() % 100000);
            box.scrollIntoView({block: "nearest"});
        }
        return;
    }
    let all: DocLinkRow[] = [];
    let filter: "all" | "bad" | "ok" = "all";
    let keyword = "";
    let scanning = false;
    const expanded = new Set<string>();

    const dialog = new Dialog({
        title: "文档链接路径清单",
        content: `<div class="b3-dialog__content syfe-dl-panel">
            <div class="syfe-dl-head">
                <div class="syfe-dl-stats" id="syfe-dl-stats">尚未扫描</div>
                <button class="b3-button b3-button--outline" id="syfe-dl-rescan">重新扫描</button>
            </div>
            <div class="syfe-dl-toolbar">
                <div class="syfe-dl-filters" id="syfe-dl-filters">
                    <button class="b3-button b3-button--text is-active" data-filter="all">全部</button>
                    <button class="b3-button b3-button--text" data-filter="bad">仅失效</button>
                    <button class="b3-button b3-button--text" data-filter="ok">仅正常</button>
                </div>
                <input class="b3-text-field fn__flex-1" id="syfe-dl-search" placeholder="按名称、路径筛选…">
            </div>
            <div class="syfe-dl-tablewrap" id="syfe-dl-tablewrap">
                <div class="syfe-dl-empty">正在扫描…</div>
            </div>
        </div>`,
        width: "920px",
        height: "640px",
    });

    const statsEl = dialog.element.querySelector("#syfe-dl-stats") as HTMLElement;
    const wrapEl = dialog.element.querySelector("#syfe-dl-tablewrap") as HTMLElement;
    const rescanBtn = dialog.element.querySelector("#syfe-dl-rescan") as HTMLButtonElement;
    const filtersEl = dialog.element.querySelector("#syfe-dl-filters") as HTMLElement;
    const searchEl = dialog.element.querySelector("#syfe-dl-search") as HTMLInputElement;

    const matches = (row: DocLinkRow): boolean => {
        if (filter === "bad" && !row.missing.length) return false;
        if (filter === "ok" && (row.missing.length || !row.checkable)) return false;
        const kw = keyword.trim().toLowerCase();
        if (!kw) return true;
        return row.title.toLowerCase().includes(kw)
            || row.id.toLowerCase().includes(kw)
            || row.paths.some(p => p.toLowerCase().includes(kw));
    };

    const renderDetail = (row: DocLinkRow): HTMLElement => {
        const box = document.createElement("div");
        box.className = "syfe-dl-detail";
        for (const path of row.paths) {
            const missing = row.checkable && row.missing.includes(path);
            const line = document.createElement("div");
            line.className = `syfe-dl-path${missing ? " is-bad" : ""}`;
            line.title = path;
            const dot = document.createElement("span");
            dot.className = "syfe-dl-dot";
            dot.dataset.state = !row.checkable ? "unknown" : (missing ? "bad" : "ok");
            const name = document.createElement("span");
            name.className = "syfe-dl-name";
            name.textContent = fileName(path);
            const dir = document.createElement("span");
            dir.className = "syfe-dl-dir";
            dir.textContent = dirName(path);
            line.append(dot, name, dir);
            if (missing) {
                const badge = document.createElement("span");
                badge.className = "syfe-dl-badge";
                badge.textContent = "文件不存在";
                line.appendChild(badge);
            }
            if (row.checkable) {
                // 行尾小圆点:资源管理器定位 + (挂载范围内才有的)虚拟树定位
                line.appendChild(buildActionDot(
                    missing ? "文件不存在,点击打开所在目录" : "在资源管理器中定位并选中该文件",
                    missing ? "bad" : "explorer",
                    () => revealDocLinkPath(path),
                ));
                const treeDot = buildMountLocateDot(path, !missing);
                if (treeDot) line.appendChild(treeDot);
            }
            box.appendChild(line);
        }
        return box;
    };

    const render = (): void => {
        const list = all.filter(matches);
        const badRows = all.filter(r => r.missing.length).length;
        const badPaths = all.reduce((n, r) => n + r.missing.length, 0);
        const totalPaths = all.reduce((n, r) => n + r.paths.length, 0);
        statsEl.textContent = all.length
            ? `共 ${all.length} 处 · ${totalPaths} 条路径 · ${badPaths ? `${badPaths} 条失效（${badRows} 处）` : "全部存在"}`
            : "没有带 custom-syfe-link-paths 属性的块";
        wrapEl.innerHTML = "";
        if (!list.length) {
            wrapEl.innerHTML = `<div class="syfe-dl-empty">${all.length ? "当前筛选下没有匹配项" : "还没有任何块登记过链接文件路径"}</div>`;
            return;
        }
        const table = document.createElement("table");
        table.className = "syfe-dl-table";
        table.innerHTML = `<thead><tr>
            <th class="syfe-dl-col-name">名称 / 类型</th>
            <th class="syfe-dl-col-paths">链接文件</th>
            <th class="syfe-dl-col-state">状态</th>
            <th class="syfe-dl-col-time">最近登记</th>
            <th class="syfe-dl-col-ops">操作</th>
        </tr></thead>`;
        const tbody = document.createElement("tbody");
        for (const row of list) {
            const status = statusOf(row);
            const tr = document.createElement("tr");
            tr.className = "syfe-dl-row";
            if (expanded.has(row.id)) tr.classList.add("is-expanded");

            const nameTd = document.createElement("td");
            const nameLine = document.createElement("div");
            nameLine.className = "syfe-dl-title";
            const caret = document.createElement("span");
            caret.className = "syfe-dl-caret";
            caret.textContent = expanded.has(row.id) ? "▾" : "▸";
            const title = document.createElement("span");
            title.textContent = row.title;
            nameLine.append(caret, title);
            const meta = document.createElement("div");
            meta.className = "syfe-dl-meta";
            meta.textContent = `${TYPE_LABEL[row.type] || row.type || "块"} · ${shortId(row.id)}`;
            nameTd.append(nameLine, meta);

            const pathsTd = document.createElement("td");
            pathsTd.className = "syfe-dl-paths-cell";
            pathsTd.textContent = `${row.paths.length} 条 · ${fileName(row.paths[0])}${row.paths.length > 1 ? " 等" : ""}`;

            const stateTd = document.createElement("td");
            const chip = document.createElement("span");
            chip.className = `syfe-dl-state is-${status.key}`;
            chip.textContent = status.text;
            stateTd.appendChild(chip);

            const timeTd = document.createElement("td");
            timeTd.className = "syfe-dl-time";
            timeTd.textContent = row.updated || "—";

            const opsTd = document.createElement("td");
            opsTd.className = "syfe-dl-ops";
            const openBtn = document.createElement("button");
            openBtn.className = "b3-button b3-button--text";
            openBtn.textContent = "打开";
            openBtn.title = "在思源中打开该文档/块";
            openBtn.addEventListener("click", e => {
                e.stopPropagation();
                void openSiyuanDoc(row.id, plugin.app);
            });
            opsTd.appendChild(openBtn);
            const linkBtn = document.createElement("button");
            linkBtn.className = "b3-button b3-button--text";
            linkBtn.textContent = "复制路径";
            linkBtn.addEventListener("click", async e => {
                e.stopPropagation();
                try {
                    await navigator.clipboard.writeText(row.paths.join("\n"));
                    showMessage(`已复制 ${row.paths.length} 条路径`, 2000, "info");
                } catch {
                    showMessage("复制失败", 2500, "error");
                }
            });
            opsTd.appendChild(linkBtn);

            tr.append(nameTd, pathsTd, stateTd, timeTd, opsTd);
            tr.addEventListener("click", () => {
                if (expanded.has(row.id)) expanded.delete(row.id);
                else expanded.add(row.id);
                render();
            });
            tbody.appendChild(tr);
            if (expanded.has(row.id)) {
                const detailTr = document.createElement("tr");
                detailTr.className = "syfe-dl-detail-row";
                const detailTd = document.createElement("td");
                detailTd.colSpan = 5;
                detailTd.appendChild(renderDetail(row));
                detailTr.appendChild(detailTd);
                tbody.appendChild(detailTr);
            }
        }
        table.appendChild(tbody);
        wrapEl.appendChild(table);
    };

    const scan = async (): Promise<void> => {
        if (scanning) return;
        scanning = true;
        rescanBtn.disabled = true;
        wrapEl.innerHTML = `<div class="syfe-dl-empty">正在扫描全库属性并检查文件…</div>`;
        try {
            all = await collectDocLinkRows();
            render();
        } catch (e) {
            wrapEl.innerHTML = `<div class="syfe-dl-empty">扫描失败：${(e as Error)?.message || e}</div>`;
        } finally {
            scanning = false;
            rescanBtn.disabled = false;
        }
    };

    filtersEl.addEventListener("click", (e) => {
        const target = (e.target as HTMLElement).closest("[data-filter]") as HTMLElement | null;
        if (!target) return;
        const next = (target.dataset.filter || "all") as typeof filter;
        if (next === filter) return;
        filter = next;
        filtersEl.querySelectorAll("[data-filter]").forEach(el => {
            el.classList.toggle("is-active", (el as HTMLElement).dataset.filter === filter);
        });
        render();
    });
    let searchTimer: ReturnType<typeof setTimeout> | null = null;
    searchEl.addEventListener("input", () => {
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            keyword = searchEl.value || "";
            render();
        }, 150);
    });
    rescanBtn.addEventListener("click", () => void scan());
    void scan();
}
