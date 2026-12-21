// 历史版本对话框:列表(时间+大小)+ 预览 / 差异比较 + 恢复 + 清空
//
// 恢复语义:把所选版本内容写进当前 model(**不直接落盘**),用户在编辑器里
// 确认后再手动保存 —— 误恢复可以直接关掉标签页放弃,比直接写盘安全。
// 恢复后如果用户再保存,saveModel 会把"磁盘上的旧内容"再快照一条,
// 所以即使误恢复并保存,也能再恢复回来 —— 闭环。
//
// 差异比较:右侧面板可切到「差异比较」,左侧下拉选一个版本、右侧下拉选
// 「当前内容」或另一个版本,并排/内联两种视图;需要长时间比对时点
// 「在页签中打开」,同样的选择会带进独立的比较页签(tabs/diff-tab.ts)。

import {Dialog, confirm, showMessage} from "siyuan";
import {basename, dirname, joinPath} from "../utils/path";
import {readDir, readTextFile} from "../api/file";
import {conflictInfo, type ConflictFile} from "../utils/conflicts";
import {addIgnoredConflict, getIgnoredConflicts} from "../utils/config";
import {openConflictMergeDialog} from "../components/conflict-merge-dialog";
import {getModel} from "../editor/model-manager";
import {
    FileVersion,
    getVersions,
    getVersionedPaths,
    clearVersions,
    deleteVersions,
    exportVersions,
    importVersions,
    saveVersionNow,
    updateVersionLabel,
    toggleVersionFavorite,
    getVersionPerFileSettings,
    setVersionPerFileSettings,
    clearVersionPerFileSettings,
    getEffectiveVersionSettings,
    getVersionPerFileGroupBy,
    type FileVersionPerFileSettings,
    type VersionGroupBy,
} from "./file-versions";
import {configureVersionAutoSave} from "./version-autosave";
import {promptVersionLabel} from "./version-prompt";
import {restoreContentToEditor, downloadVersionsJson} from "./version-actions";
import {
    computeDiff,
    renderDiff,
    statsText,
    versionOptions,
    sideLabel,
    loadSide,
    type SideId,
    type DiffMode,
    type DiffResult,
} from "./diff-view";
import {openDiffTab} from "../tabs/diff-tab";
import {gitLocalFileAtCommit, gitLocalFileHistory, type GitFileHistory} from "../api/git-local";
import {openGitCommitDiffInVSCode} from "../utils/git-vscode";
import {openContentDiffInVSCode} from "../utils/vscode-diff";

function escapeHTML(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const VERSION_KIND_LABEL: Record<string, string> = {
    auto: "保存前",
    manual: "手动",
    autosave: "自动快照",
    "pre-restore": "恢复前备份",
    write: "写盘",
    "write-pre": "写盘前",
};

function kindLabelOf(v: FileVersion): string {
    return VERSION_KIND_LABEL[v.kind || "auto"] || "保存前";
}

const VERSION_GROUP_KEY = "syfe-ver-group-v1";

function loadVersionGroupBy(): VersionGroupBy {
    try {
        const raw = localStorage.getItem(VERSION_GROUP_KEY);
        if (raw === "day" || raw === "week" || raw === "month" || raw === "year") return raw;
    } catch { /* ignore */ }
    return "none";
}

function isoWeekOf(d: Date): {key: string; label: string} {
    const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const dayNum = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const week = Math.ceil((((date.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
    return {key: `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`, label: `${date.getUTCFullYear()} 第 ${week} 周`};
}

function versionGroupOf(t: number, by: VersionGroupBy): {key: string; label: string} {
    if (by === "none") return {key: "", label: ""};
    const d = new Date(t);
    const p = (n: number) => String(n).padStart(2, "0");
    if (by === "day") {
        const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
        return {key, label: key};
    }
    if (by === "week") return isoWeekOf(d);
    if (by === "month") {
        const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}`;
        return {key, label: key};
    }
    const key = String(d.getFullYear());
    return {key, label: `${key} 年`};
}

function fmtTime(t: number): string {
    const d = new Date(t);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtSize(n: number): string {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

// 打开历史版本对话框。
// opts.onRestore:恢复写进 model 后的回调(markdown 页签用它重进当前渲染模式,
// Monaco 代码页签不需要 —— model 变了编辑器自动反映)。
export function showVersionHistory(plugin: any, path: string, opts?: {onRestore?: () => void; initialView?: "preview" | "diff"}): void {
    let versions: FileVersion[] = getVersions(path);
    let selected = versions.length > 0 ? 0 : -1;
    // 比较状态:左 = 列表选中的版本,右 = 当前内容
    let leftId: SideId = versions.length > 0 ? versions[0].time : "current";
    let rightId: SideId = "current";
    let mode: DiffMode = "side";
    let onlyChanges = false;
    let view: "preview" | "diff" = opts?.initialView === "diff" ? "diff" : "preview";
    let diffToken = Symbol();
    let conflicts: ConflictFile[] = [];
    let selectedConflict = "";
    let conflictText = "";
    let gitHistory: GitFileHistory | null = null;
    let selectedGit = "";
    let gitPreview = "";
    let bulkMode = false;
    const bulkSel = new Set<number>();
    let groupBy: VersionGroupBy = getVersionPerFileGroupBy(path) ?? loadVersionGroupBy();
    const collapsedGroups = new Set<string>();

    const dlg = new Dialog({
        title: `本地版本历史 · ${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-ver" style="display:flex;flex-direction:column;height:100%;gap:8px;padding:12px 16px;box-sizing:border-box;">
    <div class="syfe-ver__hint" id="syfe-ver-hint"></div>
    <div class="syfe-ver__bulkbar" id="syfe-ver-bulkbar" style="display:none;align-items:center;gap:8px;flex-wrap:wrap;">
        <span id="syfe-ver-bulkinfo">已选 0 条</span>
        <button class="b3-button b3-button--text" id="syfe-ver-selectall" type="button">全选</button>
        <button class="b3-button b3-button--text" id="syfe-ver-unselect" type="button">取消全选</button>
        <button class="b3-button b3-button--outline" id="syfe-ver-bulkdel" type="button">删除所选</button>
    </div>
    <div class="syfe-ver__body" style="display:flex;flex:1;min-height:0;gap:8px;">
        <div class="syfe-ver__left">
            <div class="syfe-ver__toolbar">
                <span class="syfe-ver__lb">分组</span>
                <select class="b3-select" id="syfe-ver-group" title="按日期分组折叠历史版本">
                    <option value="none">不分组</option>
                    <option value="day">按天</option>
                    <option value="week">按周</option>
                    <option value="month">按月</option>
                    <option value="year">按年</option>
                </select>
                <span class="syfe-ver__toolbar-count" id="syfe-ver-count"></span>
            </div>
            <div id="syfe-ver-list" class="syfe-ver__list"></div>
            <div id="syfe-ver-conflicts" class="syfe-ver__conflicts"></div>
            <div id="syfe-ver-git" class="syfe-ver__conflicts"></div>
        </div>
        <div class="syfe-ver__right" style="flex:1;min-width:0;display:flex;flex-direction:column;gap:6px;">
            <div class="syfe-ver__tabs" id="syfe-ver-tabs">
                <button class="syfe-ver__tab syfe-ver__tab--on" data-view="preview">预览</button>
                <button class="syfe-ver__tab" data-view="diff">差异比较</button>
            </div>
            <div class="syfe-ver__diffbar" id="syfe-ver-diffbar" style="display:none;">
                <span class="syfe-ver__lb">左</span>
                <select class="b3-select" id="syfe-ver-left"></select>
                <button class="b3-button b3-button--text" id="syfe-ver-swap" title="交换左右两侧">⇄</button>
                <span class="syfe-ver__lb">右</span>
                <select class="b3-select" id="syfe-ver-right"></select>
                <button class="b3-button b3-button--text" id="syfe-ver-mode" title="切换并排 / 内联视图"></button>
                <label class="syfe-ver__chk"><input type="checkbox" id="syfe-ver-only" /> 只看改动</label>
                <button class="b3-button b3-button--outline syfe-ver__vscode" id="syfe-ver-vscode" type="button" title="把左右两侧内容写入临时文件，在 VS Code 中并排对比">VS Code 比较</button>
                <span class="syfe-ver__stats" id="syfe-ver-stats"></span>
            </div>
            <div class="syfe-ver__content" style="flex:1;min-height:0;overflow:auto;">
                <pre id="syfe-ver-preview" class="syfe-ver__preview"></pre>
                <div id="syfe-ver-diff" style="display:none;"></div>
            </div>
        </div>
    </div>
    <div class="syfe-ver__footer">
        <button class="b3-button b3-button--cancel" id="syfe-ver-close">关闭</button>
        <button class="b3-button b3-button--text" id="syfe-ver-save-now" type="button" title="把编辑器当前内容立即存为一条手动版本（可填标签）">保存当前版本</button>
        <button class="b3-button b3-button--text" id="syfe-ver-export" type="button" title="把当前文件全部历史导出为 JSON">导出…</button>
        <button class="b3-button b3-button--text" id="syfe-ver-import" type="button" title="从 JSON 文件导入历史版本并合并">导入…</button>
        <input type="file" id="syfe-ver-import-file" accept=".json,application/json" style="display:none" />
        <button class="b3-button b3-button--text" id="syfe-ver-bulkbtn">批量删除…</button>
        <button class="b3-button b3-button--text" id="syfe-ver-clear">清空历史</button>
        <button class="b3-button b3-button--text" id="syfe-ver-perfile" type="button" title="单独设置此文件的保留条数、自动快照间隔、关闭快照与默认分组">此文件设置…</button>
        <button class="b3-button b3-button--outline" id="syfe-ver-open-tab">在页签中打开比较</button>
        <button class="b3-button b3-button--outline" id="syfe-ver-restore">恢复所选版本</button>
    </div>
</div>`,
        width: "900px",
        height: "78vh",
    });

    const listEl = dlg.element.querySelector("#syfe-ver-list") as HTMLElement;
    const hintEl = dlg.element.querySelector("#syfe-ver-hint") as HTMLElement;
    const groupSel = dlg.element.querySelector("#syfe-ver-group") as HTMLSelectElement;
    const countEl = dlg.element.querySelector("#syfe-ver-count") as HTMLElement;
    groupSel.value = groupBy;
    const conflictsEl = dlg.element.querySelector("#syfe-ver-conflicts") as HTMLElement;
    const gitEl = dlg.element.querySelector("#syfe-ver-git") as HTMLElement;
    const previewEl = dlg.element.querySelector("#syfe-ver-preview") as HTMLElement;
    const diffEl = dlg.element.querySelector("#syfe-ver-diff") as HTMLElement;
    const diffBarEl = dlg.element.querySelector("#syfe-ver-diffbar") as HTMLElement;
    const tabsEl = dlg.element.querySelector("#syfe-ver-tabs") as HTMLElement;
    const leftSel = dlg.element.querySelector("#syfe-ver-left") as HTMLSelectElement;
    const rightSel = dlg.element.querySelector("#syfe-ver-right") as HTMLSelectElement;
    const modeBtn = dlg.element.querySelector("#syfe-ver-mode") as HTMLElement;
    const onlyChk = dlg.element.querySelector("#syfe-ver-only") as HTMLInputElement;
    const statsEl = dlg.element.querySelector("#syfe-ver-stats") as HTMLElement;
    const bulkBarEl = dlg.element.querySelector("#syfe-ver-bulkbar") as HTMLElement;
    const bulkInfoEl = dlg.element.querySelector("#syfe-ver-bulkinfo") as HTMLElement;
    const bulkBtn = dlg.element.querySelector("#syfe-ver-bulkbtn") as HTMLButtonElement;
    const bulkDelBtn = dlg.element.querySelector("#syfe-ver-bulkdel") as HTMLButtonElement;

    const renderConflictList = () => {
        if (!conflicts.length) {
            conflictsEl.innerHTML = "";
            conflictsEl.hidden = true;
            return;
        }
        conflictsEl.hidden = false;
        conflictsEl.innerHTML = `<div class="syfe-ver__conflicts-title">冲突副本（${conflicts.length}）</div>` + conflicts.map(c => `
            <div class="syfe-ver__conflict${selectedConflict === c.path ? " is-on" : ""}" data-conflict="${escapeHTML(c.path)}">
                <div class="syfe-ver__conflict-name" title="${escapeHTML(c.path)}">${escapeHTML(c.name)}</div>
                <div class="syfe-ver__conflict-meta">${escapeHTML(c.vendor)} · ${escapeHTML(c.hint)}</div>
                <div class="syfe-ver__conflict-actions">
                    <button class="b3-button b3-button--text" data-conflict-act="merge">合并</button>
                    <button class="b3-button b3-button--text" data-conflict-act="open">打开</button>
                    <button class="b3-button b3-button--text" data-conflict-act="ignore" title="不再在冲突列表和待处理中心显示这个副本">忽略</button>
                </div>
            </div>`).join("");
    };

    const renderGitList = () => {
        if (!gitHistory || !gitHistory.entries.length) {
            gitEl.innerHTML = "";
            gitEl.hidden = true;
            return;
        }
        gitEl.hidden = false;
        gitEl.innerHTML = `<div class="syfe-ver__conflicts-title">Git 历史（${gitHistory.entries.length}）</div>` + gitHistory.entries.map(e => `
            <div class="syfe-ver__conflict${selectedGit === e.sha ? " is-on" : ""}" data-git-sha="${escapeHTML(e.sha)}" title="${escapeHTML(e.subject)}">
                <div class="syfe-ver__conflict-name">${escapeHTML(e.subject || e.short)}</div>
                <div class="syfe-ver__conflict-meta">${escapeHTML(e.short)} · ${escapeHTML(e.author)} · ${escapeHTML(e.date)}</div>
                <div class="syfe-ver__conflict-actions">
                    <button class="b3-button b3-button--text" data-git-vscode="${escapeHTML(e.sha)}" type="button" title="在 VS Code 中并排对比此提交前后">VS Code 比较</button>
                </div>
            </div>`).join("");
    };

    const updateBulkBar = () => {
        bulkBarEl.style.display = bulkMode ? "flex" : "none";
        bulkBtn.textContent = bulkMode ? "退出批量" : "批量删除…";
        bulkInfoEl.textContent = `已选 ${bulkSel.size} 条`;
        bulkDelBtn.textContent = `删除所选${bulkSel.size ? `（${bulkSel.size}）` : ""}`;
        (bulkDelBtn as HTMLButtonElement).disabled = bulkSel.size === 0;
    };

    const renderList = () => {
        const favCount = versions.filter(v => v.favorite).length;
        const manualCount = versions.filter(v => v.kind === "manual").length;
        hintEl.innerHTML = `每次成功写盘自动保留「写盘」版本（开启写盘自动版本时），首次写盘前补记「写盘前」基线（共 <b>${versions.length}</b> 条${favCount ? ` · 收藏 ${favCount}` : ""}${manualCount ? ` · 手动 ${manualCount}` : ""}${getEffectiveVersionSettings(path).overridden ? ` · <span class="syfe-ver__badge" title="已启用逐文件设置">此文件自定义设置</span>` : ""}）。恢复会写进编辑器但<b>不自动落盘</b>，并自动把恢复前内容存为「恢复前备份」；可保存当前版本、添加标签/收藏、按日期分组折叠、导入导出历史；同目录冲突副本与 Git 历史也会列在左侧。`;
        countEl.textContent = `${versions.length} 条`;
        const rowHTML = (v: FileVersion, i: number): string => `
            <div class="syfe-ver-item${i === selected && !selectedConflict && !selectedGit && !bulkMode ? " syfe-ver-item--on" : ""}${bulkSel.has(v.time) ? " is-bulk-selected" : ""}${v.favorite ? " is-favorite" : ""}" data-idx="${i}" data-time="${v.time}" style="display:flex;align-items:center;gap:8px;">
                ${bulkMode ? `<input type="checkbox" class="syfe-ver__bulkchk" data-bulk-time="${v.time}"${bulkSel.has(v.time) ? " checked" : ""} />` : ""}
                <div class="syfe-ver-item__main" style="flex:1;min-width:0;">
                    <div class="syfe-ver-item__title" title="${escapeHTML(v.label || fmtTime(v.time))}">${v.favorite ? `<span class="syfe-ver-item__star" title="已收藏">★</span>` : ""}${v.label ? `<span class="syfe-ver-item__label">${escapeHTML(v.label)}</span>` : `<span>${fmtTime(v.time)}</span>`}</div>
                    <div class="syfe-ver-item__size">${v.label ? `${fmtTime(v.time)} · ` : ""}<span class="syfe-ver-item__kind syfe-ver-item__kind--${escapeHTML(v.kind || "auto")}">${escapeHTML(kindLabelOf(v))}</span> · ${fmtSize(v.size)}</div>
                </div>
                <div class="syfe-ver-item__actions">
                    <button class="syfe-ver-item__icon${v.favorite ? " is-on" : ""}" type="button" data-ver-fav="${v.time}" title="${v.favorite ? "取消收藏" : "收藏（不随自动保留数淘汰）"}">${v.favorite ? "★" : "☆"}</button>
                    <button class="syfe-ver-item__icon" type="button" data-ver-rename="${v.time}" title="重命名版本标签">✎</button>
                </div>
            </div>`;
        if (versions.length === 0) {
            listEl.innerHTML = `<div class="syfe-ver__empty">暂无历史版本。编辑并保存一次后,这里会出现修改前的内容；也可以点击底部「保存当前版本」立即创建一条。</div>`;
        } else if (groupBy === "none") {
            listEl.innerHTML = versions.map((v, i) => rowHTML(v, i)).join("");
        } else {
            const groups: Array<{key: string; label: string; rows: Array<{v: FileVersion; i: number}>}> = [];
            const byKey = new Map<string, {key: string; label: string; rows: Array<{v: FileVersion; i: number}>}>();
            versions.forEach((v, i) => {
                const g = versionGroupOf(v.time, groupBy);
                let entry = byKey.get(g.key);
                if (!entry) {
                    entry = {key: g.key, label: g.label, rows: []};
                    byKey.set(g.key, entry);
                    groups.push(entry);
                }
                entry.rows.push({v, i});
            });
            listEl.innerHTML = groups.map(g => {
                const collapsed = collapsedGroups.has(g.key);
                return `<div class="syfe-ver-group" data-group="${escapeHTML(g.key)}">
                    <button class="syfe-ver-group__head" type="button" data-group-toggle="${escapeHTML(g.key)}">
                        <span class="syfe-ver-group__arrow">${collapsed ? "▸" : "▾"}</span>
                        <span class="syfe-ver-group__label">${escapeHTML(g.label)}</span>
                        <span class="syfe-ver-group__count">${g.rows.length}</span>
                    </button>
                    <div class="syfe-ver-group__items"${collapsed ? " hidden" : ""}>${g.rows.map(r => rowHTML(r.v, r.i)).join("")}</div>
                </div>`;
            }).join("");
        }
        renderConflictList();
        renderGitList();
        updateBulkBar();
    };

    const renderPreview = () => {
        if (selectedConflict) {
            previewEl.textContent = conflictText;
            return;
        }
        if (selectedGit) {
            previewEl.textContent = gitPreview;
            return;
        }
        if (selected < 0 || !versions[selected]) {
            previewEl.textContent = "";
            return;
        }
        previewEl.textContent = versions[selected].content;
    };

    // 下拉:当前内容 + 全部版本
    const renderSelects = () => {
        const opts = versionOptions(path);
        const fill = (sel: HTMLSelectElement, cur: SideId) => {
            sel.innerHTML = opts.map(o => {
                const val = o.id === "current" ? "current" : String(o.id);
                return `<option value="${val}"${o.id === cur ? " selected" : ""}>${escapeHTML(o.label)}</option>`;
            }).join("");
        };
        fill(leftSel, leftId);
        fill(rightSel, rightId);
        modeBtn.textContent = mode === "side" ? "并排视图" : "内联视图";
    };

    const parseSide = (raw: string): SideId => (raw === "current" ? "current" : Number(raw));

    const runDiff = async () => {
        const myToken = Symbol();
        diffToken = myToken;
        statsEl.textContent = "比较中...";
        diffEl.innerHTML = `<div class="syfe-ver__empty">比较中...</div>`;
        let res: DiffResult;
        try {
            res = await computeDiff(path, leftId, rightId);
        } catch (err) {
            if (diffToken !== myToken) return;
            diffEl.innerHTML = `<div class="syfe-ver__empty">比较失败: ${escapeHTML(String(err))}</div>`;
            statsEl.textContent = "";
            return;
        }
        if (diffToken !== myToken) return;
        const truncated = renderDiff(diffEl, res, mode, onlyChanges);
        let text = statsText(res);
        if (truncated > 0) text += ` · 仅显示前 ${res.ops.length - truncated} 行`;
        statsEl.textContent = text;
        if (!diffEl.firstElementChild || !diffEl.querySelector(".syfe-diff__row")) {
            diffEl.innerHTML = `<div class="syfe-ver__empty">${escapeHTML(statsText(res))}</div>`;
        }
    };

    const switchView = (next: "preview" | "diff") => {
        view = next;
        tabsEl.querySelectorAll(".syfe-ver__tab").forEach(b => {
            b.classList.toggle("syfe-ver__tab--on", (b as HTMLElement).dataset.view === next);
        });
        const isDiff = next === "diff";
        diffBarEl.style.display = isDiff ? "" : "none";
        previewEl.style.display = isDiff ? "none" : "";
        diffEl.style.display = isDiff ? "" : "none";
        if (isDiff) {
            renderSelects();
            void runDiff();
        }
    };

    const refreshAfterMetaChange = () => {
        versions = getVersions(path);
        if (selected >= versions.length) selected = versions.length ? versions.length - 1 : -1;
        renderList();
        renderSelects();
        if (view === "diff" && versions.length > 0) {
            if (typeof leftId === "number" && !versions.some(v => v.time === leftId)) leftId = versions[0].time;
            if (typeof rightId === "number" && !versions.some(v => v.time === rightId)) rightId = "current";
            renderSelects();
            void runDiff();
        }
    };

    listEl.addEventListener("click", (e: MouseEvent) => {
        const groupBtn = (e.target as HTMLElement).closest("[data-group-toggle]") as HTMLElement | null;
        if (groupBtn) {
            e.stopPropagation();
            const key = groupBtn.dataset.groupToggle || "";
            if (collapsedGroups.has(key)) collapsedGroups.delete(key);
            else collapsedGroups.add(key);
            renderList();
            return;
        }
        const favBtn = (e.target as HTMLElement).closest("[data-ver-fav]") as HTMLElement | null;
        if (favBtn) {
            e.stopPropagation();
            const time = Number(favBtn.dataset.verFav);
            const fav = toggleVersionFavorite(path, time);
            if (fav !== null) {
                showMessage(fav ? "已收藏该版本" : "已取消收藏", 2000, "info");
                refreshAfterMetaChange();
            }
            return;
        }
        const renameBtn = (e.target as HTMLElement).closest("[data-ver-rename]") as HTMLElement | null;
        if (renameBtn) {
            e.stopPropagation();
            const time = Number(renameBtn.dataset.verRename);
            const current = versions.find(v => v.time === time);
            void promptVersionLabel("重命名版本标签", current?.label || "", "版本标签（留空 = 清除标签）").then(label => {
                if (label === null) return;
                if (updateVersionLabel(path, time, label)) {
                    refreshAfterMetaChange();
                    showMessage(label.trim() ? `已重命名为「${label.trim()}」` : "已清除版本标签", 2200, "info");
                }
            });
            return;
        }
        const item = (e.target as HTMLElement).closest(".syfe-ver-item") as HTMLElement | null;
        if (!item) return;
        if (bulkMode) {
            const time = Number(item.dataset.time);
            if (!Number.isFinite(time)) return;
            if (bulkSel.has(time)) bulkSel.delete(time);
            else bulkSel.add(time);
            renderList();
            return;
        }
        selected = parseInt(item.dataset.idx || "0", 10);
        selectedConflict = "";
        conflictText = "";
        selectedGit = "";
        gitPreview = "";
        // 差异视图下点列表 = 把该版本放到左侧与右侧(默认当前内容)比较,
        // 符合"挑一个旧版本看看改了什么"的直觉
        if (view === "diff" && versions[selected]) {
            leftId = versions[selected].time;
            renderSelects();
            void runDiff();
        }
        renderList();
        renderPreview();
    });

    conflictsEl.addEventListener("click", (e: MouseEvent) => {
        const item = (e.target as HTMLElement).closest(".syfe-ver__conflict") as HTMLElement | null;
        if (!item?.dataset.conflict) return;
        const pathOfConflict = item.dataset.conflict;
        const conflict = conflicts.find(c => c.path === pathOfConflict);
        if (!conflict) return;
        const btn = (e.target as HTMLElement).closest("[data-conflict-act]") as HTMLElement | null;
        if (btn?.dataset.conflictAct === "merge") {
            openConflictMergeDialog(plugin, conflict);
            return;
        }
        if (btn?.dataset.conflictAct === "open") {
            void plugin?.openFile?.(conflict.path);
            return;
        }
        if (btn?.dataset.conflictAct === "ignore") {
            void addIgnoredConflict(plugin, conflict.path).then(() => {
                conflicts = conflicts.filter(c => c.path !== conflict.path);
                if (selectedConflict === conflict.path) {
                    selectedConflict = "";
                    conflictText = "";
                }
                renderList();
                renderPreview();
                showMessage("已忽略该冲突副本，可在设置 → 工具 → 已忽略的冲突副本中恢复", 2500, "info");
            });
            return;
        }
        selected = -1;
        selectedConflict = conflict.path;
        selectedGit = "";
        gitPreview = "";
        conflictText = "读取冲突副本中…";
        renderList();
        renderPreview();
        if (view === "diff") switchView("preview");
        void readTextFile(conflict.path).then(content => {
            if (selectedConflict !== conflict.path) return;
            conflictText = content;
            renderPreview();
        }).catch(err => {
            if (selectedConflict !== conflict.path) return;
            conflictText = `读取失败：${(err as Error)?.message || err}`;
            renderPreview();
        });
    });

    tabsEl.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement).closest("[data-view]") as HTMLElement | null;
        if (!btn) return;
        switchView(btn.dataset.view === "diff" ? "diff" : "preview");
    });

    gitEl.addEventListener("click", (e: MouseEvent) => {
        const vsBtn = (e.target as HTMLElement).closest("[data-git-vscode]") as HTMLButtonElement | null;
        if (vsBtn && gitHistory) {
            e.stopPropagation();
            if (vsBtn.disabled) return;
            const sha = vsBtn.dataset.gitVscode || "";
            if (!sha) return;
            const entry = gitHistory.entries.find(x => x.sha === sha);
            vsBtn.disabled = true;
            void openGitCommitDiffInVSCode(gitHistory.root, sha, entry?.short || sha.slice(0, 7), gitHistory.relPath).finally(() => {
                vsBtn.disabled = false;
            });
            return;
        }
        const item = (e.target as HTMLElement).closest("[data-git-sha]") as HTMLElement | null;
        const sha = item?.dataset.gitSha;
        if (!sha || !gitHistory) return;
        selected = -1;
        selectedConflict = "";
        conflictText = "";
        selectedGit = sha;
        gitPreview = "读取 Git 提交内容中…";
        renderList();
        renderPreview();
        if (view === "diff") switchView("preview");
        void gitLocalFileAtCommit(gitHistory.root, sha, gitHistory.relPath).then(content => {
            if (selectedGit !== sha) return;
            gitPreview = content;
            renderPreview();
        }).catch(err => {
            if (selectedGit !== sha) return;
            gitPreview = `读取失败：${(err as Error)?.message || err}`;
            renderPreview();
        });
    });

    const onSelChange = () => {
        leftId = parseSide(leftSel.value);
        rightId = parseSide(rightSel.value);
        void runDiff();
    };
    leftSel.addEventListener("change", onSelChange);
    rightSel.addEventListener("change", onSelChange);

    (dlg.element.querySelector("#syfe-ver-swap") as HTMLElement).addEventListener("click", () => {
        const t = leftId;
        leftId = rightId;
        rightId = t;
        renderSelects();
        void runDiff();
    });

    modeBtn.addEventListener("click", () => {
        mode = mode === "side" ? "inline" : "side";
        modeBtn.textContent = mode === "side" ? "并排视图" : "内联视图";
        void runDiff();
    });

    onlyChk.addEventListener("change", () => {
        onlyChanges = onlyChk.checked;
        void runDiff();
    });

    (dlg.element.querySelector("#syfe-ver-vscode") as HTMLButtonElement).addEventListener("click", () => {
        const btn = dlg.element.querySelector("#syfe-ver-vscode") as HTMLButtonElement;
        if (btn.disabled) return;
        const lid = leftId;
        const rid = rightId;
        btn.disabled = true;
        void (async () => {
            try {
                const [lc, rc] = await Promise.all([loadSide(path, lid), loadSide(path, rid)]);
                await openContentDiffInVSCode({
                    fileName: basename(path),
                    leftContent: lc,
                    rightContent: rc,
                    leftLabel: sideLabel(path, lid),
                    rightLabel: sideLabel(path, rid),
                });
            } catch (err: any) {
                showMessage(`用 VS Code 打开比较失败: ${err?.message || err}`, 6000, "error");
            } finally {
                btn.disabled = false;
            }
        })();
    });

    groupSel.addEventListener("change", () => {
        const val = groupSel.value;
        groupBy = val === "day" || val === "week" || val === "month" || val === "year" ? val : "none";
        if (getVersionPerFileGroupBy(path)) {
            setVersionPerFileSettings(path, {groupBy});
        } else {
            try { localStorage.setItem(VERSION_GROUP_KEY, groupBy); } catch { /* ignore */ }
        }
        renderList();
    });

    // 逐文件版本设置（save-control per-file settings 按功能并入）
    (dlg.element.querySelector("#syfe-ver-perfile") as HTMLButtonElement).addEventListener("click", () => {
        const cur = getVersionPerFileSettings(path);
        const eff = getEffectiveVersionSettings(path);
        const globalKeep = Number(plugin?.config?.versionKeepCount ?? 10) || 0;
        const globalMin = Number(plugin?.config?.versionAutoSaveMinutes ?? 0) || 0;
        const globalMax = Number(plugin?.config?.versionMaxAutoVersions ?? 0) || 0;
        const globalClose = plugin?.config?.versionSnapshotOnClose === true;
        const globalGroup = loadVersionGroupBy();
        const sub = new Dialog({
            title: `此文件的版本设置 · ${basename(path)}`,
            content: `<div class="b3-dialog__content syfe-ver-perfile" style="display:flex;flex-direction:column;gap:10px;padding:14px 18px;">
    <div class="syfe-ver__hint" style="line-height:1.6;">留空 = 继承全局设置：保留 <b>${globalKeep}</b> 条 · 定时自动快照 <b>${globalMin ? `${globalMin} 分钟` : "关闭"}</b> · 关闭页签快照 <b>${globalClose ? "开启" : "关闭"}</b> · 自动快照保留 <b>${globalMax ? `${globalMax} 条` : "不限"}</b> · 默认分组 <b>${globalGroup === "none" ? "不分组" : globalGroup}</b>。<br/>逐文件设置仅影响当前文件，随文件重命名/移动一起迁移，删除文件时一并清理。</div>
    <label style="display:flex;align-items:center;gap:10px;"><span style="width:150px;flex:none;">保留版本数</span><input class="b3-text-field" id="syfe-pf-keep" type="number" min="0" max="9999" style="flex:1;" placeholder="继承全局（${globalKeep}）；0 = 关闭此文件版本" value="${cur.keepCount ?? ""}" /></label>
    <label style="display:flex;align-items:center;gap:10px;"><span style="width:150px;flex:none;">定时快照间隔（分钟）</span><input class="b3-text-field" id="syfe-pf-min" type="number" min="0" max="1440" style="flex:1;" placeholder="继承全局（${globalMin || "关闭"}）；0 = 关闭" value="${cur.autoSaveMinutes ?? ""}" /></label>
    <label style="display:flex;align-items:center;gap:10px;"><span style="width:150px;flex:none;">自动快照保留数</span><input class="b3-text-field" id="syfe-pf-max" type="number" min="0" max="9999" style="flex:1;" placeholder="继承全局（${globalMax || "不限"}）；0 = 不限" value="${cur.maxAutoVersions ?? ""}" /></label>
    <label style="display:flex;align-items:center;gap:10px;"><span style="width:150px;flex:none;">关闭页签时快照</span><select class="b3-select" id="syfe-pf-close" style="flex:1;"><option value="">继承全局（${globalClose ? "开启" : "关闭"}）</option><option value="true"${cur.snapshotOnClose === true ? " selected" : ""}>开启</option><option value="false"${cur.snapshotOnClose === false ? " selected" : ""}>关闭</option></select></label>
    <label style="display:flex;align-items:center;gap:10px;"><span style="width:150px;flex:none;">历史默认分组</span><select class="b3-select" id="syfe-pf-group" style="flex:1;"><option value="">继承全局（${globalGroup === "none" ? "不分组" : globalGroup}）</option><option value="none"${cur.groupBy === "none" ? " selected" : ""}>不分组</option><option value="day"${cur.groupBy === "day" ? " selected" : ""}>按天</option><option value="week"${cur.groupBy === "week" ? " selected" : ""}>按周</option><option value="month"${cur.groupBy === "month" ? " selected" : ""}>按月</option><option value="year"${cur.groupBy === "year" ? " selected" : ""}>按年</option></select></label>
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:4px;">
        <button class="b3-button b3-button--text" id="syfe-pf-clear" type="button" title="清除此文件全部设置并恢复继承全局">清除此文件设置</button>
        <span>
            <button class="b3-button b3-button--cancel" id="syfe-pf-cancel" type="button">取消</button>
            <button class="b3-button b3-button--outline" id="syfe-pf-save" type="button">保存</button>
        </span>
    </div>
</div>`,
            width: "520px",
        });
        const q = (id: string) => sub.element.querySelector(`#${id}`) as HTMLInputElement | HTMLSelectElement;
        const parseNum = (id: string): number | null => {
            const raw = q(id).value.trim();
            if (!raw) return null;
            const n = Number(raw);
            if (!Number.isFinite(n)) return null;
            return Math.max(0, Math.floor(n));
        };
        const refreshMain = () => {
            versions = getVersions(path);
            if (selected >= versions.length) selected = versions.length ? 0 : -1;
            if (!versions.some(v => v.time === leftId as number)) leftId = versions.length ? versions[0].time : "current";
            groupBy = getVersionPerFileGroupBy(path) ?? loadVersionGroupBy();
            groupSel.value = groupBy;
            renderList();
        };
        q("syfe-pf-cancel").addEventListener("click", () => sub.destroy());
        q("syfe-pf-clear").addEventListener("click", () => {
            clearVersionPerFileSettings(path);
            configureVersionAutoSave(plugin);
            sub.destroy();
            refreshMain();
            showMessage("已清除此文件的版本设置，恢复继承全局", 2500, "info");
        });
        q("syfe-pf-save").addEventListener("click", () => {
            const closeVal = q("syfe-pf-close").value;
            const groupVal = q("syfe-pf-group").value;
            const patch: Partial<FileVersionPerFileSettings> = {
                keepCount: parseNum("syfe-pf-keep"),
                autoSaveMinutes: parseNum("syfe-pf-min"),
                maxAutoVersions: parseNum("syfe-pf-max"),
                snapshotOnClose: closeVal === "true" ? true : closeVal === "false" ? false : null,
                groupBy: (groupVal === "none" || groupVal === "day" || groupVal === "week" || groupVal === "month" || groupVal === "year") ? groupVal : null,
            } as any;
            setVersionPerFileSettings(path, patch);
            configureVersionAutoSave(plugin);
            sub.destroy();
            refreshMain();
            const nowEff = getEffectiveVersionSettings(path);
            showMessage(nowEff.overridden
                ? `已保存此文件设置（生效：保留 ${nowEff.keepCount} 条${nowEff.keepCount === 0 ? "，已关闭此文件版本" : ""}）`
                : "已保存：当前全部继承全局设置", 3000, "info");
        });
    });

    (dlg.element.querySelector("#syfe-ver-save-now") as HTMLButtonElement).addEventListener("click", () => {
        const btn = dlg.element.querySelector("#syfe-ver-save-now") as HTMLButtonElement;
        if (btn.disabled) return;
        btn.disabled = true;
        void (async () => {
            try {
                const model = await getModel(path);
                const label = await promptVersionLabel("保存当前版本", "手动保存", "版本标签（留空 = 手动保存）");
                if (label === null) return;
                const saved = saveVersionNow(path, model.getValue(), label.trim() || "手动保存");
                if (!saved) {
                    showMessage("版本控制已关闭（保留版本数为 0），请先在设置中启用", 3500, "info");
                    return;
                }
                versions = getVersions(path);
                selected = versions.findIndex(v => v.time === saved.time);
                if (selected < 0) selected = 0;
                bulkMode = false;
                bulkSel.clear();
                selectedConflict = "";
                selectedGit = "";
                diffToken = Symbol();
                if (view === "diff") {
                    leftId = saved.time;
                    rightId = "current";
                }
                renderList();
                renderPreview();
                renderSelects();
                if (view === "diff") void runDiff();
                showMessage(`已保存当前版本：${saved.label || "手动保存"}`, 2600, "info");
            } catch (err: any) {
                showMessage(`保存当前版本失败：${err?.message || err}`, 4000, "error");
            } finally {
                btn.disabled = false;
            }
        })();
    });

    (dlg.element.querySelector("#syfe-ver-export") as HTMLButtonElement).addEventListener("click", () => {
        if (!versions.length) {
            showMessage("暂无历史版本可导出", 2500, "info");
            return;
        }
        const payload = exportVersions(path);
        const safeName = basename(path).replace(/[\\/:*?"<>|]+/g, "_");
        downloadVersionsJson(`${safeName}.versions.json`, payload);
        showMessage(`已导出 ${payload.versions.length} 条版本`, 2600, "info");
    });

    const importInput = dlg.element.querySelector("#syfe-ver-import-file") as HTMLInputElement;
    (dlg.element.querySelector("#syfe-ver-import") as HTMLButtonElement).addEventListener("click", () => {
        importInput.value = "";
        importInput.click();
    });
    importInput.addEventListener("change", () => {
        const file = importInput.files?.[0];
        if (!file) return;
        void (async () => {
            try {
                const text = await file.text();
                const res = importVersions(path, text);
                if (res.imported <= 0) {
                    showMessage(res.skipped > 0 ? `没有导入新版本（${res.skipped} 条已存在或无效）` : "导入失败：不是有效的版本 JSON", 3500, "info");
                    return;
                }
                versions = getVersions(path);
                selected = 0;
                bulkMode = false;
                bulkSel.clear();
                selectedConflict = "";
                selectedGit = "";
                diffToken = Symbol();
                leftId = versions.length ? versions[0].time : "current";
                rightId = "current";
                renderList();
                renderPreview();
                renderSelects();
                if (view === "diff") void runDiff();
                showMessage(`已导入 ${res.imported} 条版本${res.skipped ? `，跳过 ${res.skipped} 条重复/无效` : ""}`, 3500, "info");
            } catch (err: any) {
                showMessage(`导入失败：${err?.message || err}`, 4000, "error");
            } finally {
                importInput.value = "";
            }
        })();
    });

    (dlg.element.querySelector("#syfe-ver-close") as HTMLElement).addEventListener("click", () => dlg.destroy());

    (dlg.element.querySelector("#syfe-ver-open-tab") as HTMLElement).addEventListener("click", () => {
        if (versions.length === 0) {
            showMessage("暂无历史版本,无法比较", 2500, "info");
            return;
        }
        const l = leftId;
        const r = rightId;
        dlg.destroy();
        openDiffTab(plugin, path, l, r, mode);
    });

    (dlg.element.querySelector("#syfe-ver-bulkbtn") as HTMLButtonElement).addEventListener("click", () => {
        bulkMode = !bulkMode;
        bulkSel.clear();
        renderList();
    });
    (dlg.element.querySelector("#syfe-ver-selectall") as HTMLButtonElement).addEventListener("click", () => {
        for (const v of versions) bulkSel.add(v.time);
        renderList();
    });
    (dlg.element.querySelector("#syfe-ver-unselect") as HTMLButtonElement).addEventListener("click", () => {
        bulkSel.clear();
        renderList();
    });
    bulkDelBtn.addEventListener("click", () => {
        if (bulkSel.size === 0) {
            showMessage("请先勾选要删除的历史版本", 2500, "info");
            return;
        }
        const times = Array.from(bulkSel);
        confirm("删除历史版本", `确定删除所选的 ${times.length} 条历史版本吗？操作不可恢复。`, () => {
            const removed = deleteVersions(path, times);
            versions = getVersions(path);
            bulkSel.clear();
            if (selected >= versions.length) selected = -1;
            if (versions.length === 0) {
                selected = -1;
                bulkMode = false;
                leftId = "current";
                rightId = "current";
            } else if (selected < 0) {
                selected = 0;
            }
            diffToken = Symbol();
            renderList();
            renderPreview();
            renderSelects();
            if (view === "diff") void runDiff();
            showMessage(`已删除 ${removed} 条历史版本`, 2500, "info");
        });
    });

    (dlg.element.querySelector("#syfe-ver-clear") as HTMLElement).addEventListener("click", () => {
        clearVersions(path);
        versions = [];
        selected = -1;
        bulkSel.clear();
        bulkMode = false;
        leftId = "current";
        rightId = "current";
        diffToken = Symbol();
        renderList();
        renderPreview();
        renderSelects();
        if (view === "diff") {
            diffEl.innerHTML = `<div class="syfe-ver__empty">历史已清空,没有可比较的版本。</div>`;
            statsEl.textContent = "";
        }
        showMessage("已清空该文件的历史版本", 2500, "info");
    });

    (dlg.element.querySelector("#syfe-ver-restore") as HTMLElement).addEventListener("click", () => {
        if (selectedGit && gitHistory) {
            const sha = selectedGit;
            const short = gitHistory.entries.find(e => e.sha === sha)?.short || sha.slice(0, 7);
            void (async () => {
                try {
                    const content = gitPreview && !gitPreview.startsWith("读取") && !gitPreview.startsWith("读取失败")
                        ? gitPreview
                        : await gitLocalFileAtCommit(gitHistory!.root, sha, gitHistory!.relPath);
                    await restoreContentToEditor(path, content, {onRestore: opts?.onRestore});
                    dlg.destroy();
                    showMessage(`已恢复为 Git 提交 ${short}(未保存),确认无误后请保存；恢复前内容已存为备份版本`, 3800, "info");
                } catch (err) {
                    showMessage(`恢复失败: ${err}`, 4000, "error");
                }
            })();
            return;
        }
        const v = versions[selected];
        if (!v) {
            showMessage("请先选择一个版本", 2500, "info");
            return;
        }
        const restoreLabel = sideLabel(path, v.time);
        void (async () => {
            try {
                const changed = await restoreContentToEditor(path, v.content, {onRestore: opts?.onRestore});
                dlg.destroy();
                showMessage(`已恢复为 ${restoreLabel}(未保存),确认无误后请保存${changed ? "；恢复前内容已存为备份版本" : ""}`, 3800, "info");
            } catch (err) {
                showMessage(`恢复失败: ${err}`, 4000, "error");
            }
        })();
    });

    const loadConflicts = async () => {
        try {
            const dir = dirname(path);
            if (!dir) return;
            const entries = await readDir(dir);
            const targetName = basename(path);
            const stemOf = (s: string) => s.replace(/\.[^.]+$/, "").toLowerCase();
            const targetStem = stemOf(targetName);
            const ignored = new Set(getIgnoredConflicts());
            const found: ConflictFile[] = [];
            const seen = new Set<string>();
            for (const ent of entries) {
                if (ent.isDir) continue;
                const full = joinPath(dir, ent.name);
                if (full === path || seen.has(full) || ignored.has(full)) continue;
                const info = conflictInfo(full);
                if (!info) continue;
                if (stemOf(info.originalPath) !== targetStem && info.originalPath.toLowerCase() !== targetName.toLowerCase()) continue;
                seen.add(full);
                found.push(info);
            }
            conflicts = found;
            renderConflictList();
        } catch {
            // 远程挂载 / 无目录权限时静默跳过冲突副本列表
        }
    };

    const loadGitHistory = async () => {
        try {
            const hist = await gitLocalFileHistory(path, 20);
            if (!hist || !hist.entries.length) return;
            gitHistory = hist;
            renderGitList();
        } catch {
            // 非桌面端 / 没装 git / 不在仓库里：静默跳过 Git 历史
        }
    };

    renderList();
    renderPreview();
    renderSelects();
    void loadConflicts();
    void loadGitHistory();
    if (view === "diff") switchView("diff");
}

// 文件/文件夹右键的统一本地版本入口。
// - 文件:直接打开版本历史（initialView="diff" 时默认停在任意两版本比较页）
// - 文件夹:列出目录下所有有本地历史的文件，按最近版本时间排序；可逐个查看历史或进入两版本比较
export function openLocalVersionHistoryPanel(
    plugin: any,
    path: string,
    isDir: boolean,
    initialView: "preview" | "diff" = "preview",
): void {
    if (!isDir) {
        // 没有历史也打开对话框:底部「保存当前版本」可直接创建第一条
        showVersionHistory(plugin, path, {initialView});
        return;
    }
    const hasFolder = !!path;
    const folderPaths = hasFolder ? getVersionedPaths(path, true) : [];
    if (hasFolder && folderPaths.length === 0) {
        showMessage("该文件夹下暂无本地历史版本；编辑并保存文件后会自动生成。", 3500, "info");
        return;
    }
    if (hasFolder && initialView === "diff" && folderPaths.length === 1) {
        // 文件夹「比较本地版本」入口：只有一个有历史的文件时直接进比较
        showVersionHistory(plugin, folderPaths[0], {initialView: "diff"});
        return;
    }
    let scope: "folder" | "all" = hasFolder ? "folder" : "all";
    let keyword = "";
    let bulkMode = false;
    const selected = new Set<string>();
    const folderName = basename(path) || path;
    const dlg = new Dialog({
        title: hasFolder ? `本地版本历史 · ${folderName}` : "本地版本历史 · 全部文件",
        content: `<div class="b3-dialog__content syfe-ver" style="display:flex;flex-direction:column;gap:8px;padding:12px 16px;box-sizing:border-box;">
            <div class="syfe-ver__hint" id="syfe-ver-panel-hint"></div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                ${hasFolder ? `<div class="syfe-ver__scope">
                    <button class="b3-button b3-button--outline syfe-ver__scope-btn" data-scope="folder" type="button">当前文件夹</button>
                    <button class="b3-button b3-button--outline syfe-ver__scope-btn" data-scope="all" type="button">全部文件</button>
                </div>` : ""}
                <input class="b3-text-field fn__flex-1" id="syfe-ver-folder-search" placeholder="按文件名/路径筛选…" />
                <span class="syfe-ver__stats" id="syfe-ver-folder-count"></span>
                <button class="b3-button b3-button--text" id="syfe-ver-folder-bulk" type="button">批量管理</button>
            </div>
            <div id="syfe-ver-folder-bulkbar" class="syfe-ver__bulkbar" style="display:none;align-items:center;gap:8px;flex-wrap:wrap;">
                <span id="syfe-ver-folder-bulkinfo">已选 0 个文件</span>
                <button class="b3-button b3-button--text" id="syfe-ver-folder-selectall" type="button">全选当前</button>
                <button class="b3-button b3-button--text" id="syfe-ver-folder-unselect" type="button">取消全选</button>
                <button class="b3-button b3-button--outline" id="syfe-ver-folder-bulkdel" type="button">删除所选</button>
            </div>
            <div class="syfe-ver__list" id="syfe-ver-folder-list" style="max-height:52vh;overflow:auto;"></div>
        </div>`,
        width: "760px",
        height: "74vh",
    });
    const hintEl = dlg.element.querySelector("#syfe-ver-panel-hint") as HTMLElement;
    const listEl = dlg.element.querySelector("#syfe-ver-folder-list") as HTMLElement;
    const searchEl = dlg.element.querySelector("#syfe-ver-folder-search") as HTMLInputElement;
    const countEl = dlg.element.querySelector("#syfe-ver-folder-count") as HTMLElement;
    const bulkBtn = dlg.element.querySelector("#syfe-ver-folder-bulk") as HTMLButtonElement;
    const bulkBar = dlg.element.querySelector("#syfe-ver-folder-bulkbar") as HTMLElement;
    const bulkInfo = dlg.element.querySelector("#syfe-ver-folder-bulkinfo") as HTMLElement;
    const bulkDel = dlg.element.querySelector("#syfe-ver-folder-bulkdel") as HTMLButtonElement;

    const pathsForScope = (): string[] => scope === "all" ? getVersionedPaths() : getVersionedPaths(path, true);
    const visibleRows = (): string[] => {
        const q = keyword.trim().toLowerCase();
        return pathsForScope().filter(p => !q || p.replace(/\\/g, "/").toLowerCase().includes(q));
    };
    const render = () => {
        const allPaths = pathsForScope();
        const rows = visibleRows();
        const totalVersions = rows.reduce((n, p) => n + getVersions(p).length, 0);
        hintEl.innerHTML = scope === "folder"
            ? `当前文件夹下共有 <b>${allPaths.length}</b> 个文件保留本地历史；点击行或「历史」查看单个文件版本，点「比较」可直接任选两个版本查看差异。`
            : `全库共有 <b>${allPaths.length}</b> 个文件保留本地历史（当前筛选 ${rows.length} 个，<b>${totalVersions}</b> 条版本）；点击行或「历史」查看单个文件版本，或进入批量管理清空多个文件的历史。`;
        countEl.textContent = `${rows.length} 个文件 · ${totalVersions} 条版本`;
        dlg.element.querySelectorAll<HTMLElement>("[data-scope]").forEach(b => {
            b.classList.toggle("is-on", b.dataset.scope === scope);
        });
        bulkBar.style.display = bulkMode ? "flex" : "none";
        bulkBtn.textContent = bulkMode ? "退出批量" : "批量管理";
        bulkInfo.textContent = `已选 ${selected.size} 个文件`;
        bulkDel.textContent = `删除所选${selected.size ? `（${selected.size}）` : ""}`;
        bulkDel.disabled = selected.size === 0;
        if (!rows.length) {
            listEl.innerHTML = `<div class="syfe-ver__empty">${allPaths.length ? "没有匹配的文件" : "全库暂无本地历史版本"}</div>`;
            return;
        }
        listEl.innerHTML = rows.map(p => {
            const vs = getVersions(p);
            const latest = vs[0]?.time || 0;
            const isUnderFolder = scope === "folder" && hasFolder && p.startsWith(path);
            const rel = isUnderFolder ? p.slice(path.length).replace(/^[\\/]+/, "") : p;
            return `<div class="syfe-ver-item${selected.has(p) ? " is-bulk-selected" : ""}" data-path="${escapeHTML(p)}" style="display:flex;align-items:center;gap:8px;cursor:${bulkMode ? "pointer" : "default"};">
                ${bulkMode ? `<input type="checkbox" class="syfe-ver__bulkchk"${selected.has(p) ? " checked" : ""} />` : ""}
                <div class="fn__flex-1" style="min-width:0;">
                    <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHTML(p)}">${escapeHTML(rel || basename(p))}</div>
                    <div class="syfe-ver-item__size">${vs.length} 个版本 · 最近 ${latest ? fmtTime(latest) : "—"}${vs[0]?.label ? ` · ${escapeHTML(vs[0].label)}` : ""}${vs.some(v => v.favorite) ? " · ★" : ""}</div>
                </div>
                ${bulkMode ? "" : `<button class="b3-button b3-button--outline" data-act="preview" type="button">历史</button>
                <button class="b3-button b3-button--outline" data-act="diff" type="button">比较</button>`}
            </div>`;
        }).join("");
    };

    searchEl.addEventListener("input", () => {
        keyword = searchEl.value;
        render();
    });
    dlg.element.querySelectorAll<HTMLElement>("[data-scope]").forEach(b => {
        b.addEventListener("click", () => {
            const next = b.dataset.scope === "all" ? "all" : "folder";
            if (next === scope) return;
            scope = next;
            bulkMode = false;
            selected.clear();
            render();
        });
    });
    bulkBtn.addEventListener("click", () => {
        bulkMode = !bulkMode;
        selected.clear();
        render();
    });
    (dlg.element.querySelector("#syfe-ver-folder-selectall") as HTMLButtonElement).addEventListener("click", () => {
        for (const p of visibleRows()) selected.add(p);
        render();
    });
    (dlg.element.querySelector("#syfe-ver-folder-unselect") as HTMLButtonElement).addEventListener("click", () => {
        selected.clear();
        render();
    });
    bulkDel.addEventListener("click", () => {
        if (selected.size === 0) {
            showMessage("请先勾选要删除的文件", 2500, "info");
            return;
        }
        const targets = Array.from(selected);
        confirm("批量删除历史版本", `确定清空所选的 ${targets.length} 个文件的全部本地历史版本吗？操作不可恢复。`, () => {
            for (const p of targets) clearVersions(p);
            selected.clear();
            bulkMode = false;
            render();
            showMessage(`已清空 ${targets.length} 个文件的历史版本`, 2500, "info");
        });
    });
    listEl.addEventListener("click", (ev: MouseEvent) => {
        const row = (ev.target as HTMLElement).closest(".syfe-ver-item") as HTMLElement | null;
        if (!row?.dataset.path) return;
        const p = row.dataset.path;
        if (bulkMode) {
            ev.preventDefault();
            if (selected.has(p)) selected.delete(p);
            else selected.add(p);
            render();
            return;
        }
        const btn = (ev.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        const act = btn?.dataset.act || (initialView === "diff" ? "diff" : "preview");
        dlg.destroy();
        showVersionHistory(plugin, p, {initialView: act === "diff" ? "diff" : "preview"});
    });
    render();
}
