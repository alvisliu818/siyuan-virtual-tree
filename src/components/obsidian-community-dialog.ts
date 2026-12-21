// Obsidian 社区插件市场对话框：浏览官方目录、搜索/排序、标签/备注、查看详情、git clone 源码。
import {Dialog, showMessage} from "siyuan";
import {
    addCommunityTag,
    allCommunityTags,
    cloneCommunityPlugin,
    communityCloneTarget,
    CommunitySettings,
    DEFAULT_TEMPLATE,
    defaultCloneDir,
    formatDownloads,
    formatUpdated,
    isCommunityPluginCloned,
    loadCommunityCatalog,
    loadCommunitySettings,
    ObsidianCommunityPlugin,
    openCloneDir,
    removeCommunityTag,
    renderCommunityTemplate,
    saveCommunitySettings,
    setCommunityNote,
    updateCommunityClone,
} from "../api/obsidian-community";
import {openExternalUrl} from "../utils/link-mount";
import {openPluginManagerDialog} from "./plugin-manager-dialog";
import {openReferenceResourcesDialog} from "./reference-resources-dialog";
import {fetchObsidianReadme, renderObsidianReadme} from "../utils/obsidian-readme";
import {MERGED_PLUGIN_BADGE_TEXT, MERGED_PLUGIN_BADGE_TITLE, isMergedPlugin} from "../utils/obsidian-merged-plugins";
import {isMobileFrontend} from "../utils/platform";
import {
    bazaarCloneTarget,
    cloneBazaarPlugin,
    defaultBazaarCloneDir,
    formatSize,
    isBazaarPluginCloned,
    loadBazaarCatalog,
    loadBazaarSettings,
    renderBazaarTemplate,
    saveBazaarSettings,
    updateBazaarClone,
} from "../api/siyuan-bazaar";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

type SortKey = "downloads" | "updated" | "name";
export type MarketSource = "obsidian" | "siyuan";
type MarketEntry = ObsidianCommunityPlugin & {
    version?: string;
    keywords?: string[];
    stars?: number;
    installSize?: number;
    minAppVersion?: string;
};

export function openObsidianCommunityDialog(plugin: any, initialSource: MarketSource = "obsidian"): void {
    let source: MarketSource = initialSource;
    let all: MarketEntry[] = [];
    let filtered: MarketEntry[] = [];
    let selected: MarketEntry | null = null;
    let sort: SortKey = "downloads";
    let query = "";
    let cloning = false;
    let loaded = false;
    let readmeSeq = 0;
    let loadSeq = 0;
    let saveTimer: number | undefined;
    let settings: CommunitySettings = {
        cloneDir: defaultCloneDir(),
        template: DEFAULT_TEMPLATE,
        reviews: {},
    };

    const dialog = new Dialog({
        title: "社区插件市场（Obsidian / 思源集市）",
        width: "1080px",
        height: "780px",
        content: `<div class="b3-dialog__content syfe-occ">
            <div class="syfe-occ__top">
                <div class="syfe-occ__search">
                    <input class="b3-text-field" id="syfe-occ-search" placeholder="搜索插件名、作者、描述或仓库…" />
                </div>
                <select class="b3-select" id="syfe-occ-source">
                    <option value="obsidian">Obsidian 社区插件</option>
                    <option value="siyuan">思源集市</option>
                </select>
                <select class="b3-select" id="syfe-occ-sort">
                    <option value="downloads">按下载量</option>
                    <option value="updated">按更新时间</option>
                    <option value="name">按名称</option>
                </select>
                <button class="b3-button b3-button--outline" id="syfe-occ-refresh">刷新目录</button>
                <button class="b3-button b3-button--outline" id="syfe-occ-manager" title="管理已安装插件：分组、标签、备注、别名与批量启停">插件管理器</button>
                <button class="b3-button b3-button--outline" id="syfe-occ-refs" title="管理参考资源：Obsidian 插件、思源插件与迁移来源">参考资源</button>
                <button class="b3-button b3-button--cancel" id="syfe-occ-close">关闭</button>
            </div>
            <div class="syfe-occ__clonebar">
                <span>克隆目录</span>
                <input class="b3-text-field" id="syfe-occ-clonedir" placeholder="选择一个本地目录，例如 D:\\dev\\obsidian-plugins" />
                <button class="b3-button b3-button--text" id="syfe-occ-savedir">保存目录</button>
                <span class="syfe-occ__clonehint">使用本机 git clone --depth 1；已存在的目录不覆盖</span>
            </div>
            <div class="syfe-occ__templatebar">
                <span>复制模板</span>
                <input class="b3-text-field" id="syfe-occ-template" placeholder="{dir}" />
                <span class="syfe-occ__templatehint">占位符 {dir} 插件目录 · {repo} owner/repo · {name} 仓库名 · {id} 插件 id</span>
            </div>
            <div class="syfe-occ__tagbar" id="syfe-occ-tagbar"></div>
            <div class="syfe-occ__body">
                <div class="syfe-occ__listwrap">
                    <div class="syfe-occ__count" id="syfe-occ-count">正在加载官方目录…</div>
                    <div class="syfe-occ__list" id="syfe-occ-list"></div>
                </div>
                <div class="syfe-occ__detail" id="syfe-occ-detail">
                    <div class="syfe-occ__empty">从左侧选择一个插件查看详情</div>
                </div>
            </div>
            <div class="syfe-occ__status" id="syfe-occ-status"></div>
        </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const searchEl = q("#syfe-occ-search") as HTMLInputElement;
    const sourceEl = q("#syfe-occ-source") as HTMLSelectElement;
    const sortEl = q("#syfe-occ-sort") as HTMLSelectElement;
    const listEl = q("#syfe-occ-list");
    const detailEl = q("#syfe-occ-detail");
    const tagbarEl = q("#syfe-occ-tagbar");
    const countEl = q("#syfe-occ-count");
    const statusEl = q("#syfe-occ-status");
    const cloneDirEl = q("#syfe-occ-clonedir") as HTMLInputElement;
    const templateEl = q("#syfe-occ-template") as HTMLInputElement;

    const setStatus = (text: string) => {
        statusEl.textContent = text;
    };

    const saveSettings = async (): Promise<void> => {
        try {
            const payload = {
                ...settings,
                cloneDir: settings.cloneDir.trim(),
                template: settings.template.trim() || DEFAULT_TEMPLATE,
            };
            if (source === "siyuan") await saveBazaarSettings(plugin, payload);
            else await saveCommunitySettings(plugin, payload);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 保存社区插件设置失败", e);
        }
    };

    const loadSettingsForSource = async (src: MarketSource): Promise<CommunitySettings> => {
        try {
            return src === "siyuan" ? await loadBazaarSettings(plugin) : await loadCommunitySettings(plugin);
        } catch {
            return {cloneDir: src === "siyuan" ? defaultBazaarCloneDir() : defaultCloneDir(), template: DEFAULT_TEMPLATE, reviews: {}};
        }
    };

    const cloneTargetOf = (entry: MarketEntry): string => source === "siyuan"
        ? bazaarCloneTarget(settings.cloneDir, entry)
        : communityCloneTarget(settings.cloneDir, entry);

    const isClonedOf = (dir: string): boolean => source === "siyuan"
        ? isBazaarPluginCloned(dir)
        : isCommunityPluginCloned(dir);

    const renderTemplateOf = (template: string, entry: MarketEntry, dir: string): string => source === "siyuan"
        ? renderBazaarTemplate(template, entry, dir)
        : renderCommunityTemplate(template, entry, dir);

    const scheduleSave = () => {
        if (saveTimer) window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => void saveSettings(), 600);
    };

    const sorted = (list: MarketEntry[]): MarketEntry[] => {
        const out = list.slice();
        const hot = (p: MarketEntry) => source === "siyuan" ? (p.stars || 0) : (p.downloads || 0);
        if (sort === "name") out.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
        else if (sort === "updated") out.sort((a, b) => (b.updated || 0) - (a.updated || 0) || hot(b) - hot(a));
        else out.sort((a, b) => hot(b) - hot(a) || a.name.localeCompare(b.name, "zh-CN"));
        return out;
    };

    const renderTagbar = () => {
        const tags = allCommunityTags(settings);
        const active = settings.activeTag;
        if (!tags.length) {
            tagbarEl.innerHTML = `<span class="syfe-occ__taglabel">我的标签</span>
                <span class="syfe-occ__tagempty">还没有标签——在右侧详情里给插件添加</span>`;
            return;
        }
        tagbarEl.innerHTML = `<span class="syfe-occ__taglabel">我的标签</span>
            <button class="syfe-occ__tagchip${!active ? " is-on" : ""}" data-tag="">全部</button>
            ${tags.map((tag) => `<button class="syfe-occ__tagchip${active === tag ? " is-on" : ""}" data-tag="${esc(tag)}">${esc(tag)}</button>`).join("")}
            ${active ? `<button class="syfe-occ__tagclear" data-clear-tag="1">清除筛选 ✕</button>` : ""}`;
    };

    const renderList = () => {
        const needle = query.trim().toLowerCase();
        const active = settings.activeTag;
        filtered = all.filter((p) => {
            if (active && !(settings.reviews[p.id]?.tags || []).includes(active)) return false;
            if (!needle) return true;
            return `${p.name}\n${p.author}\n${p.description}\n${p.id}\n${p.repo}`.toLowerCase().includes(needle);
        });
        const list = sorted(filtered);
        const shown = list.slice(0, 300);
        if (!loaded) {
            listEl.innerHTML = `<div class="syfe-occ__empty">正在加载…</div>`;
            return;
        }
        if (!list.length) {
            listEl.innerHTML = `<div class="syfe-occ__empty">没有匹配的插件</div>`;
            countEl.textContent = `${active ? `标签「${active}」 · ` : ""}共 ${all.length} 个，当前 0 个`;
            return;
        }
        countEl.textContent = `${active ? `标签「${active}」 · ` : ""}共 ${all.length} 个，匹配 ${list.length} 个${list.length > shown.length ? `，显示前 ${shown.length} 个` : ""}`;
        listEl.innerHTML = shown.map((p) => {
            const tags = settings.reviews[p.id]?.tags || [];
            const description = String(p.description || "").trim() || "官方目录没有提供说明";
            const meta = source === "siyuan"
                ? `${esc(p.author || "未知作者")} · ★ ${p.stars ?? 0} · v${esc(p.version || "—")}${tags.length ? ` · ${tags.map(esc).join(" / ")}` : ""}`
                : `${esc(p.author || "未知作者")} · ${formatDownloads(p.downloads)} 次下载${tags.length ? ` · ${tags.map(esc).join(" / ")}` : ""}`;
            const merged = source === "obsidian" && isMergedPlugin(p.id);
            const mergedBadge = merged
                ? `<span class="syfe-occ__item-merged" title="${esc(MERGED_PLUGIN_BADGE_TITLE)}">${esc(MERGED_PLUGIN_BADGE_TEXT)}</span>`
                : "";
            return `<button class="syfe-occ__item${selected?.id === p.id ? " is-on" : ""}${merged ? " is-merged" : ""}" data-id="${esc(p.id)}" title="${esc(description)}">
                <span class="syfe-occ__item-top"><span class="syfe-occ__item-name">${esc(p.name)}</span>${mergedBadge}</span>
                <span class="syfe-occ__item-meta">${meta}</span>
                <span class="syfe-occ__item-desc">${esc(description)}</span>
            </button>`;
        }).join("");
    };

    const loadReadme = async (p: MarketEntry, force = false) => {
        const seq = ++readmeSeq;
        const body = detailEl.querySelector("#syfe-occ-readme") as HTMLElement | null;
        if (!body) return;
        if (!p.repo) {
            body.innerHTML = `<div class="syfe-occ__readmestatus">这个插件没有配置 GitHub 仓库，无法读取 README。</div>`;
            return;
        }
        body.innerHTML = `<div class="syfe-occ__readmestatus">正在加载 README…</div>`;
        try {
            const readme = await fetchObsidianReadme(p.repo, force);
            if (seq !== readmeSeq || selected?.id !== p.id) return;
            if (!readme) {
                body.innerHTML = `<div class="syfe-occ__readmestatus">仓库根目录没有找到 README。<a href="https://github.com/${esc(p.repo)}" data-readme-github="1">在 GitHub 查看</a></div>`;
                return;
            }
            const html = await renderObsidianReadme(readme, p.repo);
            if (seq !== readmeSeq || selected?.id !== p.id) return;
            body.innerHTML = html;
        } catch (error) {
            if (seq !== readmeSeq || selected?.id !== p.id) return;
            body.innerHTML = `<div class="syfe-occ__readmestatus">README 加载失败：${esc((error as Error)?.message || String(error))}</div>`;
        }
    };

    const renderDetail = () => {
        const p = selected;
        if (!p) {
            detailEl.innerHTML = `<div class="syfe-occ__empty">从左侧选择一个插件查看详情</div>`;
            return;
        }
        const review = settings.reviews[p.id] || {};
        const tags = review.tags || [];
        const repoUrl = p.repo ? `https://github.com/${p.repo}` : "";
        const target = cloneTargetOf(p);
        const cloned = isClonedOf(target);
        const copyText = renderTemplateOf(settings.template || DEFAULT_TEMPLATE, p, target);
        const description = String(p.description || "").trim();
        const statsHTML = source === "siyuan"
            ? `<span>★ ${p.stars ?? 0}</span><span>更新 ${formatUpdated(p.updated)}</span><span>版本 ${esc(p.version || "—")}</span><span>ID <code>${esc(p.id)}</code></span>${p.minAppVersion ? `<span>最低思源 ${esc(p.minAppVersion)}</span>` : ""}${p.installSize ? `<span>安装体积 ${formatSize(p.installSize)}</span>` : ""}`
            : `<span>下载 ${formatDownloads(p.downloads)}</span><span>更新 ${formatUpdated(p.updated)}</span><span>ID <code>${esc(p.id)}</code></span>`;
        const mergedBadge = source === "obsidian" && isMergedPlugin(p.id)
            ? `<span class="syfe-occ__detail-merged" title="${esc(MERGED_PLUGIN_BADGE_TITLE)}">${esc(MERGED_PLUGIN_BADGE_TEXT)}</span>`
            : "";
        detailEl.innerHTML = `<div class="syfe-occ__detailhead">
            <div class="syfe-occ__detailname"><span>${esc(p.name)}</span>${mergedBadge}</div>
            <div class="syfe-occ__detailby">${esc(p.author || "未知作者")}${source === "siyuan" && p.version ? ` · v${esc(p.version)}` : ""}</div>
        </div>
        <div class="syfe-occ__stats">
            ${statsHTML}
        </div>
        <div class="syfe-occ__desc">
            <div class="syfe-occ__deschead">插件说明</div>
            <div class="syfe-occ__desctext">${esc(description || "官方目录没有提供这个插件的说明。")}</div>
            ${p.keywords?.length ? `<div class="syfe-occ__keywords">${p.keywords.map(k => `<span class="syfe-occ__keyword">${esc(k)}</span>`).join("")}</div>` : ""}
            ${repoUrl ? `<a class="syfe-occ__desclink" href="${esc(repoUrl)}#readme" data-occ-repo="1">在 GitHub 查看完整 README ↗</a>` : ""}
        </div>
        <div class="syfe-occ__readme">
            <div class="syfe-occ__readmehead">
                <span class="syfe-occ__readmetitle">README</span>
                ${p.repo ? `<button class="b3-button b3-button--text syfe-occ__readmerefresh" id="syfe-occ-readmerefresh">刷新</button>` : ""}
            </div>
            <div class="syfe-occ__readmebody" id="syfe-occ-readme"><div class="syfe-occ__readmestatus">正在加载 README…</div></div>
        </div>

        <div class="syfe-occ__review">
            <div class="syfe-occ__reviewrow">
                <span class="syfe-occ__reviewlabel">标签</span>
                <div class="syfe-occ__reviewtags">
                    ${tags.map((tag) => `<span class="syfe-occ__tagchip syfe-occ__tagchip--edit" data-filter-tag="${esc(tag)}" title="点击按此标签筛选">${esc(tag)}<span class="syfe-occ__tagx" data-remove-tag="${esc(tag)}" title="移除这个标签">✕</span></span>`).join("")}
                    <input class="b3-text-field syfe-occ__taginput" id="syfe-occ-taginput" maxlength="24" placeholder="添加标签，回车确认" />
                </div>
            </div>
            <div class="syfe-occ__reviewrow syfe-occ__reviewrow--note">
                <span class="syfe-occ__reviewlabel">备注</span>
                <textarea class="syfe-occ__note" id="syfe-occ-note" maxlength="2000" rows="3" placeholder="写点备注…（输入自动保存）">${esc(review.note || "")}</textarea>
            </div>
        </div>

        <div class="syfe-occ__repo">
            <span>仓库</span>
            ${repoUrl ? `<a href="${esc(repoUrl)}" data-occ-repo="1">${esc(p.repo)}</a>` : `<span>—</span>`}
            ${repoUrl ? `<button class="b3-button b3-button--text" id="syfe-occ-copyrepo">复制地址</button>` : ""}
        </div>
        <div class="syfe-occ__actions">
            <button class="b3-button b3-button--text" id="syfe-occ-clone" ${p.repo && !cloned ? "" : "disabled"}>${cloned ? "✓ 已克隆" : "克隆源码到本地"}</button>
            <button class="b3-button b3-button--outline" id="syfe-occ-update" ${cloned && target ? "" : "style=\"display:none\""}>更新</button>
            <button class="b3-button b3-button--outline" id="syfe-occ-opendir" ${cloned && target ? "" : "style=\"display:none\""} data-dir="${esc(target)}">打开目录</button>
            <button class="b3-button b3-button--outline" id="syfe-occ-copy" ${cloned && target ? "" : "disabled"} data-copy="${esc(copyText)}" title="复制：${esc(settings.template || DEFAULT_TEMPLATE)}">复制</button>
            <span class="syfe-occ__clonestatus" id="syfe-occ-clonestatus"></span>
        </div>
        <div class="syfe-occ__detailhint">
            克隆会执行 <code>git clone --depth 1 https://github.com/${esc(p.repo || "owner/repo")}.git</code>，
            目标为 <code>${esc(target || (settings.cloneDir ? `${settings.cloneDir}/${p.repo.split("/")[1] || ""}` : "（未设置克隆目录）"))}</code>。
            只读取源码，不会安装为思源插件。
        </div>`;
        void loadReadme(p);
    };

    const refreshDetailHint = () => {
        if (!selected) return;
        const target = cloneTargetOf(selected);
        const hint = detailEl.querySelector(".syfe-occ__detailhint");
        if (hint) {
            hint.innerHTML = `克隆会执行 <code>git clone --depth 1 https://github.com/${esc(selected.repo)}.git</code>，
                目标为 <code>${esc(target || (settings.cloneDir ? `${settings.cloneDir}/${selected.repo.split("/")[1] || ""}` : "（未设置克隆目录）"))}</code>。
                只读取源码，不会安装为思源插件。`;
        }
        const copy = detailEl.querySelector("#syfe-occ-copy") as HTMLButtonElement | null;
        if (copy) {
            copy.dataset.copy = renderTemplateOf(settings.template || DEFAULT_TEMPLATE, selected, target);
            copy.title = `复制：${settings.template || DEFAULT_TEMPLATE}`;
        }
    };

    const selectPlugin = (id: string) => {
        selected = all.find((p) => p.id === id) || null;
        renderList();
        renderDetail();
    };

    const load = async (force: boolean) => {
        const seq = ++loadSeq;
        const src = source;
        loaded = false;
        setStatus(force ? (src === "siyuan" ? "正在刷新思源集市目录…" : "正在刷新官方目录…") : (src === "siyuan" ? "正在加载思源集市目录…" : "正在加载官方目录…"));
        renderList();
        try {
            if (src === "siyuan") {
                all = await loadBazaarCatalog(plugin, force, (msg) => { if (seq === loadSeq) setStatus(msg); });
            } else {
                all = await loadCommunityCatalog(plugin, force, (msg) => { if (seq === loadSeq) setStatus(msg); });
            }
            if (seq !== loadSeq || src !== source) return;
            loaded = true;
            renderList();
            setStatus(`${src === "siyuan" ? "思源集市" : "Obsidian 社区"}目录已就绪${all.length ? `（${all.length} 个插件）` : ""}`);
        } catch (e) {
            if (seq !== loadSeq || src !== source) return;
            loaded = true;
            all = [];
            renderList();
            setStatus(`加载失败: ${(e as Error)?.message || e}`);
        }
    };

    const doClone = async () => {
        if (!selected || cloning) return;
        if (isMobileFrontend()) {
            showMessage("克隆源码只支持桌面端", 3000, "error");
            return;
        }
        if (!settings.cloneDir.trim()) {
            showMessage("请先填写克隆目录", 3000, "error");
            cloneDirEl.focus();
            return;
        }
        const p = selected;
        const btn = detailEl.querySelector("#syfe-occ-clone") as HTMLButtonElement | null;
        const st = detailEl.querySelector("#syfe-occ-clonestatus") as HTMLElement | null;
        cloning = true;
        if (btn) {
            btn.disabled = true;
            btn.textContent = "克隆中…";
        }
        if (st) st.textContent = "正在执行 git clone…（按仓库大小可能需要几十秒）";
        setStatus(`正在克隆 ${p.repo}…`);
        try {
            await saveSettings();
            const result = source === "siyuan" ? await cloneBazaarPlugin(p, settings.cloneDir) : await cloneCommunityPlugin(p, settings.cloneDir);
            renderDetail();
            const st2 = detailEl.querySelector("#syfe-occ-clonestatus") as HTMLElement | null;
            if (st2) st2.textContent = result.already ? `目录已存在（未覆盖）: ${result.dir}` : `已克隆到: ${result.dir}`;
            setStatus(result.already ? `目录已存在: ${result.dir}` : `克隆完成: ${result.dir}`);
            if (result.already) {
                const openBtn = detailEl.querySelector("#syfe-occ-opendir") as HTMLButtonElement | null;
                if (openBtn) {
                    openBtn.style.display = "";
                    openBtn.dataset.dir = result.dir;
                }
            }
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            if (st) st.textContent = `克隆失败: ${msg}`;
            setStatus(`克隆失败: ${msg}`);
            if (btn) {
                btn.disabled = false;
                btn.textContent = "克隆源码到本地";
            }
        } finally {
            cloning = false;
        }
    };

    const doUpdate = async () => {
        if (!selected || cloning) return;
        const target = cloneTargetOf(selected);
        if (!isClonedOf(target)) {
            showMessage("请先克隆源码", 2500, "error");
            return;
        }
        const btn = detailEl.querySelector("#syfe-occ-update") as HTMLButtonElement | null;
        const st = detailEl.querySelector("#syfe-occ-clonestatus") as HTMLElement | null;
        cloning = true;
        if (btn) {
            btn.disabled = true;
            btn.textContent = "更新中…";
        }
        if (st) st.textContent = "正在执行 git pull --ff-only…";
        setStatus(`正在更新 ${selected.repo}…`);
        try {
            if (source === "siyuan") await updateBazaarClone(target);
            else await updateCommunityClone(target);
            if (st) st.textContent = `已更新: ${target}`;
            setStatus(`更新完成: ${target}`);
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            if (st) st.textContent = `更新失败: ${msg}`;
            setStatus(`更新失败: ${msg}`);
        } finally {
            cloning = false;
            if (btn) {
                btn.disabled = false;
                btn.textContent = "更新";
            }
        }
    };

    const applySourceUI = () => {
        sourceEl.value = source;
        const hotOption = sortEl.querySelector('option[value="downloads"]');
        if (hotOption) hotOption.textContent = source === "siyuan" ? "按 Star 数" : "按下载量";
        const cloneHint = dialog.element.querySelector(".syfe-occ__clonehint");
        if (cloneHint) cloneHint.textContent = source === "siyuan"
            ? "使用本机 git clone --depth 1（思源集市源码）；已存在的目录不覆盖"
            : "使用本机 git clone --depth 1；已存在的目录不覆盖";
    };

    const applyLoadedSettings = () => {
        if (settings.activeTag && !allCommunityTags(settings).includes(settings.activeTag)) {
            settings.activeTag = undefined;
        }
        cloneDirEl.value = settings.cloneDir;
        templateEl.value = settings.template || DEFAULT_TEMPLATE;
    };

    searchEl.addEventListener("input", () => {
        query = searchEl.value;
        renderList();
    });
    sortEl.addEventListener("change", () => {
        sort = (sortEl.value as SortKey) || "downloads";
        renderList();
    });
    sourceEl.addEventListener("change", () => {
        const next = (sourceEl.value as MarketSource) || "obsidian";
        if (next === source) return;
        void (async () => {
            await saveSettings();
            source = next;
            selected = null;
            all = [];
            filtered = [];
            loaded = false;
            query = "";
            searchEl.value = "";
            applySourceUI();
            settings = await loadSettingsForSource(source);
            applyLoadedSettings();
            renderTagbar();
            renderList();
            renderDetail();
            await load(false);
        })();
    });
    q("#syfe-occ-refresh").addEventListener("click", () => void load(true));
    q("#syfe-occ-manager").addEventListener("click", () => openPluginManagerDialog(plugin));
    q("#syfe-occ-refs").addEventListener("click", () => openReferenceResourcesDialog(plugin));
    q("#syfe-occ-close").addEventListener("click", () => dialog.destroy());
    q("#syfe-occ-savedir").addEventListener("click", async () => {
        settings.cloneDir = cloneDirEl.value.trim();
        await saveSettings();
        renderDetail();
        showMessage("克隆目录已保存", 1800, "info");
    });
    cloneDirEl.addEventListener("input", () => {
        settings.cloneDir = cloneDirEl.value;
        scheduleSave();
        refreshDetailHint();
    });
    cloneDirEl.addEventListener("change", () => {
        settings.cloneDir = cloneDirEl.value;
        renderDetail();
    });
    templateEl.addEventListener("input", () => {
        settings.template = templateEl.value;
        scheduleSave();
        refreshDetailHint();
    });
    templateEl.addEventListener("change", () => {
        settings.template = templateEl.value;
        renderDetail();
    });

    tagbarEl.addEventListener("click", (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        if (target.closest("[data-clear-tag]")) {
            settings.activeTag = undefined;
            scheduleSave();
            renderTagbar();
            renderList();
            return;
        }
        const chip = target.closest("[data-tag]") as HTMLElement | null;
        if (!chip) return;
        settings.activeTag = chip.dataset.tag || undefined;
        scheduleSave();
        renderTagbar();
        renderList();
    });

    listEl.addEventListener("click", (e: MouseEvent) => {
        const item = (e.target as HTMLElement).closest("[data-id]") as HTMLElement | null;
        if (!item) return;
        selectPlugin(item.dataset.id || "");
    });

    detailEl.addEventListener("input", (e: Event) => {
        const target = e.target as HTMLElement;
        if (target.id === "syfe-occ-note" && selected) {
            setCommunityNote(settings, selected.id, (target as HTMLTextAreaElement).value);
            scheduleSave();
        }
    });

    detailEl.addEventListener("keydown", (e: KeyboardEvent) => {
        const target = e.target as HTMLElement;
        if (target.id !== "syfe-occ-taginput" || e.key !== "Enter" || !selected) return;
        e.preventDefault();
        const input = target as HTMLInputElement;
        const tag = addCommunityTag(settings, selected.id, input.value);
        if (!tag) return;
        scheduleSave();
        renderTagbar();
        renderList();
        renderDetail();
        (detailEl.querySelector("#syfe-occ-taginput") as HTMLInputElement | null)?.focus();
    });

    detailEl.addEventListener("click", (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        if (target.closest("#syfe-occ-clone")) {
            void doClone();
            return;
        }
        if (target.closest("#syfe-occ-update")) {
            void doUpdate();
            return;
        }
        if (target.closest("#syfe-occ-opendir")) {
            const dir = (target.closest("#syfe-occ-opendir") as HTMLElement).dataset.dir || "";
            if (dir) {
                void openCloneDir(dir).catch((err) => showMessage(`打开目录失败: ${(err as Error)?.message || err}`, 4000, "error"));
            }
            return;
        }
        if (target.closest("#syfe-occ-copy") && selected) {
            const btn = target.closest("#syfe-occ-copy") as HTMLElement;
            const text = btn.dataset.copy || "";
            void navigator.clipboard.writeText(text)
                .then(() => showMessage(`已复制：${text}`, 2200, "info"))
                .catch(() => showMessage("复制失败", 2500, "error"));
            return;
        }
        const remove = target.closest("[data-remove-tag]") as HTMLElement | null;
        if (remove && selected) {
            e.stopPropagation();
            removeCommunityTag(settings, selected.id, remove.dataset.removeTag || "");
            scheduleSave();
            renderTagbar();
            renderList();
            renderDetail();
            return;
        }
        const filterTag = target.closest("[data-filter-tag]") as HTMLElement | null;
        if (filterTag) {
            settings.activeTag = filterTag.dataset.filterTag || undefined;
            scheduleSave();
            renderTagbar();
            renderList();
            return;
        }
        if (target.closest("#syfe-occ-copyrepo") && selected?.repo) {
            void navigator.clipboard.writeText(`https://github.com/${selected.repo}`)
                .then(() => showMessage("仓库地址已复制", 1800, "info"))
                .catch(() => showMessage("复制失败", 2500, "error"));
            return;
        }
        if (target.closest("#syfe-occ-readmerefresh") && selected) {
            void loadReadme(selected, true);
            return;
        }
        const readmeLink = target.closest(".syfe-occ__readmebody a, [data-readme-github]") as HTMLAnchorElement | null;
        if (readmeLink) {
            const href = readmeLink.getAttribute("href") || "";
            if (/^(?:https?:|mailto:)/i.test(href)) {
                e.preventDefault();
                openExternalUrl(href);
            }
            return;
        }
        const repoLink = target.closest("[data-occ-repo]") as HTMLAnchorElement | null;
        if (repoLink) {
            e.preventDefault();
            openExternalUrl(repoLink.href);
        }
    });

    // 初始化：先读设置（克隆目录、标签、备注），再拉目录
    void (async () => {
        applySourceUI();
        settings = await loadSettingsForSource(source);
        applyLoadedSettings();
        renderTagbar();
        renderDetail();
        await load(false);
    })();
}
