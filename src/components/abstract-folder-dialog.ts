// 虚拟文件夹(abstract-folder 轻量版):按 frontmatter 关系浏览笔记,不移动真实文件。
// 左树只读,右栏显示父子关系;打开笔记仍走插件自己的 Markdown 页签。
import {Dialog} from "siyuan";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";
import {
    scanVirtualFolderGraph,
    type VirtualFolderGraph,
    type VirtualFolderNode,
} from "../utils/abstract-folder";

const MAX_TREE_NODES = 800;
const MAX_SEARCH = 200;

function esc(value: unknown): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function shortPath(path: string): string {
    return String(path || "").replace(/^\/data\/?/, "/");
}

export function openAbstractFolderDialog(plugin: any): Dialog {
    let graph: VirtualFolderGraph | null = null;
    let selected = "";
    let query = "";
    let relatedOnly = true;
    let loading = false;
    let renderedCount = 0;
    const collapsed = new Set<string>();

    const dialog = new Dialog({
        title: "虚拟文件夹",
        content: `<div class="b3-dialog__content syfe-afolder">
            <div class="syfe-afolder__bar">
                <input class="b3-text-field syfe-afolder__search" id="syfe-afolder-search" placeholder="搜索标题、路径或标签">
                <label class="syfe-afolder__toggle"><input type="checkbox" id="syfe-afolder-related" checked> 仅显示有关系的笔记</label>
                <button class="b3-button b3-button--outline" id="syfe-afolder-reload">重新扫描</button>
            </div>
            <div class="syfe-afolder__stats" id="syfe-afolder-stats">正在扫描 frontmatter 关系…</div>
            <div class="syfe-afolder__body">
                <div class="syfe-afolder__tree" id="syfe-afolder-tree"></div>
                <div class="syfe-afolder__detail" id="syfe-afolder-detail"></div>
            </div>
        </div>`,
        width: "980px",
        height: "700px",
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const searchEl = q("#syfe-afolder-search") as HTMLInputElement;
    const relatedEl = q("#syfe-afolder-related") as HTMLInputElement;
    const reloadBtn = q("#syfe-afolder-reload") as HTMLButtonElement;
    const statsEl = q("#syfe-afolder-stats");
    const treeEl = q("#syfe-afolder-tree");
    const detailEl = q("#syfe-afolder-detail");

    const nodeOf = (path: string): VirtualFolderNode | undefined => graph?.nodes.get(path);

    const detailHtml = (node: VirtualFolderNode): string => {
        const fields = Object.entries(node.fields)
            .filter(([k, v]) => !["title", "tags", "tag", "parent", "parents", "up", "children", "child", "父级", "子级"].includes(k) && String(v || "").trim())
            .slice(0, 8)
            .map(([k, v]) => `<div class="syfe-afolder__field"><span>${esc(k)}</span><b>${esc(v)}</b></div>`)
            .join("");
        const links = (paths: string[], empty: string) => {
            if (!paths.length) return `<div class="syfe-afolder__muted">${esc(empty)}</div>`;
            return paths.map(p => {
                const n = nodeOf(p);
                return `<button class="syfe-afolder__chip" data-select="${esc(p)}">${esc(n?.title || p)}</button>`;
            }).join("");
        };
        return `<div class="syfe-afolder__detailhead">
                <div class="syfe-afolder__detailtitle">${esc(node.title)}</div>
                <div class="syfe-afolder__detailpath">${esc(shortPath(node.path))}</div>
            </div>
            <div class="syfe-afolder__actions">
                <button class="b3-button b3-button--text" id="syfe-afolder-open">打开笔记</button>
            </div>
            <div class="syfe-afolder__tags">${node.tags.slice(0, 12).map(t => `<span class="syfe-afolder__tag">#${esc(t)}</span>`).join("")}</div>
            <div class="syfe-afolder__section"><h4>父级</h4>${links(node.parents, "没有父级")}</div>
            <div class="syfe-afolder__section"><h4>子级</h4>${links(node.children, "没有子级")}</div>
            ${fields ? `<div class="syfe-afolder__section"><h4>属性</h4>${fields}</div>` : ""}
            <div class="syfe-afolder__hint">关系来自 frontmatter 的 parent / children 字段；移动文件不会改变这棵树。</div>`;
    };

    const renderDetail = () => {
        const node = selected ? nodeOf(selected) : undefined;
        detailEl.innerHTML = node ? detailHtml(node) : `<div class="syfe-afolder__placeholder">从左侧选择一篇笔记</div>`;
        if (!node) return;
        detailEl.querySelector("#syfe-afolder-open")?.addEventListener("click", () => {
            if (plugin?.openFile) plugin.openFile(node.path);
        });
        detailEl.querySelectorAll<HTMLElement>("[data-select]").forEach(el => {
            el.addEventListener("click", () => {
                selected = el.dataset.select || "";
                renderTree();
                renderDetail();
            });
        });
    };

    const nodeRow = (path: string, depth: number, ancestors: Set<string>): string => {
        if (renderedCount >= MAX_TREE_NODES) return "";
        const node = nodeOf(path);
        if (!node) return "";
        renderedCount++;
        const hasChildren = node.children.length > 0;
        const isCollapsed = collapsed.has(path);
        const active = path === selected ? " is-active" : "";
        const caret = hasChildren
            ? `<button class="syfe-afolder__caret" data-toggle="${esc(path)}" title="${isCollapsed ? "展开" : "折叠"}">${isCollapsed ? "▸" : "▾"}</button>`
            : `<span class="syfe-afolder__caret is-empty"></span>`;
        let html = `<div class="syfe-afolder__node${active}" data-path="${esc(path)}" style="padding-left:${depth * 14 + 4}px">
            ${caret}<span class="syfe-afolder__name" data-select="${esc(path)}">${esc(node.title)}</span>
            ${node.children.length ? `<span class="syfe-afolder__count">${node.children.length}</span>` : ""}
        </div>`;
        if (hasChildren && !isCollapsed) {
            const next = new Set(ancestors);
            next.add(path);
            for (const child of node.children) {
                if (next.has(child)) {
                    html += `<div class="syfe-afolder__cycle" style="padding-left:${(depth + 1) * 14 + 4}px">↻ 循环引用：${esc(nodeOf(child)?.title || child)}</div>`;
                    continue;
                }
                html += nodeRow(child, depth + 1, next);
            }
        }
        return html;
    };

    const renderTree = () => {
        if (!graph) return;
        renderedCount = 0;
        if (query) {
            const needle = query.toLowerCase();
            const hits = [...graph.nodes.values()].filter(n =>
                [n.title, n.path, ...n.tags].join("\n").toLowerCase().includes(needle)
            ).slice(0, MAX_SEARCH);
            treeEl.innerHTML = hits.length
                ? hits.map(n => `<div class="syfe-afolder__node${n.path === selected ? " is-active" : ""}" data-path="${esc(n.path)}">
                    <span class="syfe-afolder__name" data-select="${esc(n.path)}">${esc(n.title)}</span>
                    <span class="syfe-afolder__count">${n.children.length}</span>
                </div>`).join("")
                : `<div class="syfe-afolder__placeholder">没有匹配的笔记</div>`;
            if (hits.length >= MAX_SEARCH) {
                treeEl.insertAdjacentHTML("beforeend", `<div class="syfe-afolder__more">仅显示前 ${MAX_SEARCH} 条</div>`);
            }
            return;
        }
        let roots = graph.roots.slice();
        if (relatedOnly) {
            roots = roots.filter(p => (nodeOf(p)?.children.length || 0) > 0);
            // 纯环没有根:把环上的节点补进来,否则会显示成空树
            if (!roots.length && graph.cycles.length) {
                roots = [...new Set(graph.cycles.map(c => c[0]))];
            }
        }
        if (!roots.length) {
            treeEl.innerHTML = `<div class="syfe-afolder__placeholder">还没有 parent / children 关系。在笔记 frontmatter 里写 <code>parent: "[[父笔记]]"</code> 或 <code>children: ["[[子笔记]]"]</code>。</div>`;
            return;
        }
        treeEl.innerHTML = roots.map(p => nodeRow(p, 0, new Set())).join("")
            || `<div class="syfe-afolder__placeholder">关系树为空</div>`;
        if (graph.cycles.length) {
            const cycleRoots = [...new Set(graph.cycles.map(c => c[0]))].filter(p => !roots.includes(p));
            if (cycleRoots.length) {
                treeEl.insertAdjacentHTML("beforeend", `<div class="syfe-afolder__cyclehead">循环引用</div>` +
                    cycleRoots.map(p => nodeRow(p, 0, new Set())).join(""));
            }
        }
        if (renderedCount >= MAX_TREE_NODES) {
            treeEl.insertAdjacentHTML("beforeend", `<div class="syfe-afolder__more">树节点过多，仅显示前 ${MAX_TREE_NODES} 个</div>`);
        }
    };

    const updateStats = () => {
        if (!graph) return;
        const bits = [
            `${graph.nodes.size} 篇笔记`,
            `${graph.relations} 条关系`,
            `${graph.roots.filter(p => (nodeOf(p)?.children.length || 0) > 0).length} 个根`,
            `扫描 ${graph.scanned} 个 Markdown`,
        ];
        if (graph.cycles.length) bits.push(`${graph.cycles.length} 处循环`);
        if (graph.truncated) bits.push("已达文件上限");
        statsEl.textContent = bits.join(" · ");
    };

    const renderAll = () => {
        updateStats();
        renderTree();
        renderDetail();
    };

    const load = async () => {
        if (loading) return;
        loading = true;
        reloadBtn.disabled = true;
        statsEl.textContent = "正在扫描 frontmatter 关系…";
        treeEl.innerHTML = `<div class="syfe-afolder__placeholder">读取中…</div>`;
        detailEl.innerHTML = `<div class="syfe-afolder__placeholder">读取中…</div>`;
        try {
            graph = await scanVirtualFolderGraph();
            if (selected && !graph.nodes.has(selected)) selected = "";
            if (!selected && graph.roots.length) selected = graph.roots[0];
            renderAll();
        } catch (e) {
            statsEl.textContent = `扫描失败：${(e as Error)?.message || String(e)}`;
            treeEl.innerHTML = `<div class="syfe-afolder__placeholder">无法读取关系树</div>`;
        } finally {
            loading = false;
            reloadBtn.disabled = false;
        }
    };

    treeEl.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        const toggle = target.closest<HTMLElement>("[data-toggle]");
        if (toggle) {
            e.stopPropagation();
            const path = toggle.dataset.toggle || "";
            if (!path) return;
            if (collapsed.has(path)) collapsed.delete(path);
            else collapsed.add(path);
            renderTree();
            return;
        }
        const select = target.closest<HTMLElement>("[data-select]");
        const path = select?.dataset.select || target.closest<HTMLElement>("[data-path]")?.dataset.path;
        if (path) {
            selected = path;
            renderTree();
            renderDetail();
        }
    });
    treeEl.addEventListener("dblclick", (e) => {
        const path = (e.target as HTMLElement).closest<HTMLElement>("[data-path]")?.dataset.path;
        if (path && plugin?.openFile) plugin.openFile(path);
    });
    searchEl.addEventListener("input", () => {
        query = searchEl.value.trim();
        renderTree();
    });
    relatedEl.addEventListener("change", () => {
        relatedOnly = relatedEl.checked;
        renderTree();
    });
    reloadBtn.addEventListener("click", () => void load());
    void load();
    // 与其它浮层一致:标题栏右侧给「页签 / 窗口」,可停靠成页签或分离窗口
    markDialogHost(dialog, "abstractFolder", "虚拟文件夹");
    decorateDialogHost(plugin, dialog, {title: "虚拟文件夹", factoryId: "abstractFolder"});
    return dialog;
}

/** 思源原生文档树右键菜单加一条「虚拟文件夹…」入口(与命令面板、虚拟文档树工具栏共用同一浮层) */
export function registerAbstractFolderMenu(plugin: any): void {
    plugin.eventBus.on("open-menu-doctree", (event: any) => {
        const menu = event?.detail?.menu || event?.menu;
        if (!menu) return;
        try {
            menu.addItem({
                icon: "iconList",
                label: "虚拟文件夹…",
                click: () => openAbstractFolderDialog(plugin),
            });
        } catch (e) {
            console.warn("[syfe-afolder] 追加右键菜单失败:", e);
        }
    });
}
