// 库变更日志面板:时间线 + 立即打点 + 搜索/类型筛选 + 设置 + 导出 JSON/Markdown
// + 行级差异对比与还原。
import {Dialog, showMessage} from "siyuan";
import {
    changeCount,
    clearVaultLogRecords,
    formatVaultLogMarkdown,
    formatVaultLogTime,
    getVaultLogBaseline,
    loadVaultLog,
    loadVaultLogDiff,
    readVaultLogText,
    recordVaultLog,
    restoreVaultLogFile,
    summarizeVaultLog,
    triggerLabel,
    updateVaultLogSettings,
    type VaultLogData,
    type VaultLogDiffEntry,
    type VaultLogRecord,
    type VaultLogSettings,
} from "../utils/vault-log";
import {basename} from "../utils/path";
import {openContentDiffInVSCode} from "../utils/vscode-diff";
import {computeTextDiff, diffMessageHTML, diffStatsText, renderDiffView, type DiffMode} from "../diff/diff-view";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

type LogKind = "all" | "added" | "modified" | "deleted" | "renamed";

function matchQuery(p: string, q: string): boolean {
    if (!q) return true;
    return p.replace(/\\/g, "/").toLowerCase().includes(q);
}

function pathList(record: VaultLogRecord, paths: string[], kind: "added" | "modified" | "deleted", title: string, diffEnabled: boolean, baselineMode: "record" | "git"): string {
    const cls = kind === "added" ? "is-add" : kind === "deleted" ? "is-del" : "is-mod";
    return `<div class="syfe-vlog__group">
        <div class="syfe-vlog__group-title ${cls}">${title} ${paths.length}</div>
        ${paths.map(p => {
            const hasDiff = diffEnabled && (!!record.diffs?.[p] || (baselineMode === "git" && (kind === "modified" || kind === "deleted")));
            const diffAttrs = hasDiff ? ` data-diff-record="${escapeHTML(record.id)}" data-diff-path="${escapeHTML(p)}"` : "";
            return `<div class="syfe-vlog__pathrow">
                <button class="syfe-vlog__path ${cls}" data-path="${escapeHTML(p)}"${hasDiff ? ` data-diff-open-record="${escapeHTML(record.id)}" data-diff-open-path="${escapeHTML(p)}"` : ""} title="${escapeHTML(p)}">${escapeHTML(p)}</button>
                ${hasDiff ? `<button class="syfe-vlog__diffbtn"${diffAttrs} title="查看行级差异">对比</button>
                    <button class="syfe-vlog__openbtn" data-open-path="${escapeHTML(p)}" title="打开文件">打开</button>` : ""}
            </div>`;
        }).join("")}
    </div>`;
}

function filterRecord(r: VaultLogRecord, q: string, kind: LogKind): {show: boolean; added: string[]; modified: string[]; deleted: string[]; renamed: VaultLogRecord["renamed"]} {
    const hasFilter = !!q || kind !== "all";
    const added = (kind === "all" || kind === "added") ? r.added.filter(p => matchQuery(p, q)) : [];
    const modified = (kind === "all" || kind === "modified") ? r.modified.filter(p => matchQuery(p, q)) : [];
    const deleted = (kind === "all" || kind === "deleted") ? r.deleted.filter(p => matchQuery(p, q)) : [];
    const renamed = (kind === "all" || kind === "renamed")
        ? r.renamed.filter(x => matchQuery(x.from, q) || matchQuery(x.to, q))
        : [];
    if (!hasFilter) return {show: true, added, modified, deleted, renamed};
    return {show: added.length + modified.length + deleted.length + renamed.length > 0, added, modified, deleted, renamed};
}

function renderRecords(records: VaultLogRecord[], q: string, kind: LogKind, diffEnabled: boolean, baselineMode: "record" | "git"): string {
    if (!records.length) return `<div class="syfe-orphan__empty">还没有记录。点「立即记录」建立第一份全库快照。</div>`;
    let shown = 0;
    const html = records.map(r => {
        const f = filterRecord(r, q, kind);
        if (!f.show) return "";
        shown++;
        const n = f.added.length + f.modified.length + f.deleted.length + f.renamed.length;
        const body = [
            f.added.length ? pathList(r, f.added, "added", "新增", diffEnabled, baselineMode) : "",
            f.modified.length ? pathList(r, f.modified, "modified", "修改", diffEnabled, baselineMode) : "",
            f.deleted.length ? pathList(r, f.deleted, "deleted", "删除", diffEnabled, baselineMode) : "",
            f.renamed.length ? `<div class="syfe-vlog__group">
                <div class="syfe-vlog__group-title is-mod">重命名 ${f.renamed.length}</div>
                ${f.renamed.map(x => `<div class="syfe-vlog__pathrow"><button class="syfe-vlog__path is-mod" data-path="${escapeHTML(x.to)}" title="${escapeHTML(x.from)} → ${escapeHTML(x.to)}">${escapeHTML(x.from)} → ${escapeHTML(x.to)}</button></div>`).join("")}
            </div>` : "",
        ].filter(Boolean).join("");
        const hasFilter = !!q || kind !== "all";
        const countLabel = r.first ? "首次基线" : (hasFilter ? `${n} 项匹配` : (n ? `${n} 项变化` : "无变化"));
        return `<details class="syfe-vlog__rec" data-record-id="${escapeHTML(r.id)}"${hasFilter ? " open" : ""}>
            <summary>
                <span class="syfe-vlog__time">${formatVaultLogTime(r.at)}</span>
                <span class="syfe-vlog__trigger is-${escapeHTML(r.trigger)}">${triggerLabel(r.trigger)}</span>
                <span class="syfe-vlog__count">${countLabel}</span>
                <span class="syfe-vlog__total">${r.total} 个文件</span>
            </summary>
            <div class="syfe-vlog__body">${body || `<div class="syfe-orphan__empty">${r.first ? "首次记录已建立全库基线。" : (hasFilter ? "本次没有匹配的变化" : "本次没有文件变化")}</div>`}</div>
        </details>`;
    }).join("");
    if (shown === 0) return `<div class="syfe-orphan__empty">没有匹配筛选条件的记录</div>`;
    return html;
}

function downloadText(filename: string, text: string, mime: string): void {
    const blob = new Blob([text], {type: mime});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
}

function settingsHtml(s: VaultLogSettings): string {
    return `<div class="syfe-vlog__settings-head"><b>库记录设置</b><span class="syfe-orphan__status">修改后立即保存</span></div>
        <div class="syfe-vlog__settings-grid">
            <label class="syfe-vlog__setcheck"><input type="checkbox" data-vlog-setting="enabled" ${s.enabled ? "checked" : ""}> 开启自动记录</label>
            <label class="syfe-vlog__setcheck"><input type="checkbox" data-vlog-setting="midnightRecord" ${s.midnightRecord ? "checked" : ""}> 零点自动打点</label>
            <label class="syfe-vlog__setcheck"><input type="checkbox" data-vlog-setting="quitRecord" ${s.quitRecord ? "checked" : ""}> 退出时自动打点</label>
            <label class="syfe-vlog__setcheck"><input type="checkbox" data-vlog-setting="remind" ${s.remind ? "checked" : ""}> 打点后提醒摘要</label>
            <label class="syfe-vlog__setcheck"><input type="checkbox" data-vlog-setting="ignoreOfficeLocks" ${s.ignoreOfficeLocks ? "checked" : ""}> 忽略 Office 临时锁文件</label>
            <label class="syfe-vlog__setcheck"><input type="checkbox" data-vlog-setting="diffEnabled" ${s.diffEnabled ? "checked" : ""}> 启用修改对比</label>
            <label>每日固定记录
                <input class="b3-text-field" type="time" data-vlog-setting="dailyTime" value="${escapeHTML(s.dailyTime)}" title="留空关闭">
            </label>
            <label>固定周期(分钟，0 关)
                <input class="b3-text-field" type="number" min="0" max="10080" data-vlog-setting="periodMin" value="${s.periodMin}">
            </label>
            <label>每日提醒时间
                <input class="b3-text-field" type="time" data-vlog-setting="remindTime" value="${escapeHTML(s.remindTime)}" title="留空关闭">
            </label>
            <label>修改对比基线
                <select class="b3-select" data-vlog-setting="diffBaseline">
                    <option value="record" ${s.diffBaseline === "record" ? "selected" : ""}>上次库记录时点</option>
                    <option value="git" ${s.diffBaseline === "git" ? "selected" : ""}>Git HEAD（不可用时回退记录）</option>
                </select>
            </label>
            <label>点击修改文件时
                <select class="b3-select" data-vlog-setting="diffOpenWith">
                    <option value="dialog" ${s.diffOpenWith === "dialog" ? "selected" : ""}>打开内置对比</option>
                    <option value="vscode" ${s.diffOpenWith === "vscode" ? "selected" : ""}>VS Code 并排对比（桌面端）</option>
                    <option value="file" ${s.diffOpenWith === "file" ? "selected" : ""}>直接打开文件</option>
                </select>
            </label>
        </div>`;
}

export async function openVaultLogDiffDialog(plugin: any, record: VaultLogRecord, path: string, entry: VaultLogDiffEntry, baseline: "record" | "git" = "record"): Promise<void> {
    let onlyChanges = false;
    let restored = false;
    // 统一走公共差异算法与渲染（与版本历史/比较页签/通用比较共用同一套视图）
    const diff = computeTextDiff(entry.before, entry.after);
    let diffMode: DiffMode = "side";
    const beforeLines = entry.before.length ? entry.before.split(/\r?\n/).length : 0;
    const afterLines = entry.after.length ? entry.after.split(/\r?\n/).length : 0;
    const baseName = path.split("/").pop() || path;
    const baselineLabel = baseline === "git" ? "Git HEAD" : "上次库记录时点";
    const dialog = new Dialog({
        title: `库记录对比 · ${baseName}`,
        width: "960px",
        height: "740px",
        content: `<div class="b3-dialog__content syfe-vlog__diffdlg">
            <div class="syfe-vlog__diffhead">
                <div class="syfe-vlog__diffmeta"></div>
                <div class="syfe-vlog__diffacts">
                    <button class="b3-button b3-button--outline" id="syfe-vlog-diff-mode" title="在并排视图与内联视图之间切换">并排视图</button>
                    <label class="syfe-vlog__setcheck"><input type="checkbox" id="syfe-vlog-diff-only"> 仅看改动</label>
                    <button class="b3-button b3-button--outline" id="syfe-vlog-diff-open">打开文件</button>
                    <button class="b3-button b3-button--outline" id="syfe-vlog-diff-restore">还原为变更前</button>
                </div>
            </div>
            <div class="syfe-vlog__diffpath">${escapeHTML(path)}</div>
            <div class="syfe-vlog__diffwrap" id="syfe-vlog-diffwrap"></div>
            <div class="syfe-vlog__difffoot" id="syfe-vlog-difffoot"></div>
        </div>`,
    });
    const metaEl = dialog.element.querySelector(".syfe-vlog__diffmeta") as HTMLElement;
    const wrapEl = dialog.element.querySelector("#syfe-vlog-diffwrap") as HTMLElement;
    const footEl = dialog.element.querySelector("#syfe-vlog-difffoot") as HTMLElement;
    const onlyEl = dialog.element.querySelector("#syfe-vlog-diff-only") as HTMLInputElement;
    const modeBtn = dialog.element.querySelector("#syfe-vlog-diff-mode") as HTMLButtonElement;
    const restoreBtn = dialog.element.querySelector("#syfe-vlog-diff-restore") as HTMLButtonElement;

    const paint = () => {
        modeBtn.textContent = diffMode === "side" ? "并排视图" : "内联视图";
        const rendered = renderDiffView(wrapEl, diff.ops, {mode: diffMode, onlyChanges, maxRows: 6000});
        if (!wrapEl.querySelector(".syfe-diff__row")) {
            wrapEl.innerHTML = diffMessageHTML(diff.blocks === 0
                ? "两侧内容一致"
                : (onlyChanges ? "没有行级改动" : "（无文本内容）"));
        }
        metaEl.textContent = `变更前 ${beforeLines} 行 / 变更后 ${afterLines} 行 · ${diffStatsText(diff)}`
            + (rendered.truncated > 0 ? ` · 已截断 ${rendered.truncated} 行` : "");
        footEl.textContent = record.id === "current"
            ? `当前编辑实时对比 · 基线为「${baselineLabel}」${entry.kind === "added" ? "（文件为新增）" : entry.kind === "deleted" ? "（文件已删除）" : ""}`
            : `${triggerLabel(record.trigger)} · ${formatVaultLogTime(record.at)} · 对比基线为「${baselineLabel}」${record.diffs?.[path]?.kind === "added" ? "（文件为新增）" : record.diffs?.[path]?.kind === "deleted" ? "（文件已删除）" : ""}`;
        const noRestore = entry.kind === "added" || restored;
        restoreBtn.disabled = noRestore;
        restoreBtn.textContent = restored ? "已还原" : `还原为${baseline === "git" ? " Git HEAD" : "变更前"}`;
        restoreBtn.title = entry.kind === "added" ? "新增文件没有变更前内容可还原" : "";
    };
    paint();

    modeBtn.addEventListener("click", () => {
        diffMode = diffMode === "side" ? "inline" : "side";
        paint();
    });
    onlyEl.addEventListener("change", () => {
        onlyChanges = onlyEl.checked;
        paint();
    });
    (dialog.element.querySelector("#syfe-vlog-diff-open") as HTMLButtonElement).addEventListener("click", () => {
        if (plugin?.openFile) plugin.openFile(path);
    });
    restoreBtn.addEventListener("click", async () => {
        if (entry.kind === "added" || restored) return;
        if (!window.confirm(`把 ${baseName} 还原为${baseline === "git" ? " Git HEAD" : "本次记录前"}的文本内容？当前修改会被覆盖。`)) return;
        restoreBtn.disabled = true;
        try {
            await restoreVaultLogFile(path, entry.before);
            restored = true;
            paint();
            footEl.textContent = `已还原 ${baseName} 为${baseline === "git" ? " Git HEAD" : "变更前"}内容；请重新记录一次以更新快照。`;
            showMessage(`已还原为${baseline === "git" ? " Git HEAD" : "变更前"}内容`, 3000, "info");
        } catch (e) {
            restoreBtn.disabled = false;
            showMessage(`还原失败：${e instanceof Error ? e.message : String(e)}`, 4000, "error");
        }
    });
}

async function openVaultLogDiffInVSCode(record: VaultLogRecord, path: string, entry: VaultLogDiffEntry, baseline: "record" | "git"): Promise<void> {
    try {
        await openContentDiffInVSCode({
            fileName: basename(path) || "file.txt",
            leftContent: entry.before,
            rightContent: entry.after,
            leftLabel: baseline === "git" ? "Git HEAD" : "变更前",
            rightLabel: "当前",
        });
    } catch (e) {
        showMessage(`用 VS Code 打开对比失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
    }
    void record;
}

/** 打开当前笔记相对库记录/Git HEAD 基线的实时对比（CM6 行标记点击入口）。 */
export async function openVaultLogCurrentDiffDialog(plugin: any, path: string, currentText?: string): Promise<void> {
    const data = await loadVaultLog(plugin);
    const base = await getVaultLogBaseline(plugin, path, {data});
    if (!base) {
        showMessage("当前文件没有可用的库记录对比基线（先在库变更日志中记录一次，或确认 Git HEAD 中存在该文件）", 4200, "info");
        return;
    }
    let after: string;
    if (typeof currentText === "string") {
        after = currentText;
    } else {
        try {
            after = await readVaultLogText(path);
        } catch {
            after = "";
        }
    }
    if (base.content === after) {
        showMessage("当前文件与基线一致，没有差异", 2600, "info");
        return;
    }
    const kind = after ? "modified" : "deleted";
    const record: VaultLogRecord = {
        id: "current",
        at: Date.now(),
        trigger: "manual",
        total: 0,
        added: [],
        modified: [path],
        deleted: [],
        renamed: [],
    };
    await openVaultLogDiffDialog(plugin, record, path, {kind, before: base.content, after}, base.source);
}

export async function openVaultLogDialog(plugin: any): Promise<void> {
    let data: VaultLogData = await loadVaultLog(plugin);
    let query = "";
    let kind: LogKind = "all";
    const dialog = new Dialog({
        title: "库变更日志",
        content: `<div class="b3-dialog__content syfe-vlog">
            <div class="syfe-vlog__head">
                <div class="syfe-vlog__stats" id="syfe-vlog-stats"></div>
                <div class="syfe-vlog__actions">
                    <label class="syfe-vlog__toggle"><input type="checkbox" id="syfe-vlog-enabled"> 自动记录</label>
                    <button class="b3-button b3-button--outline" id="syfe-vlog-settings-btn">设置</button>
                    <button class="b3-button b3-button--outline" id="syfe-vlog-now">立即记录</button>
                </div>
            </div>
            <div class="syfe-vlog__settings" id="syfe-vlog-settings" hidden></div>
            <div class="syfe-vlog__summary" id="syfe-vlog-summary"></div>
            <div class="syfe-vlog__toolbar">
                <input class="b3-text-field fn__flex-1" id="syfe-vlog-search" placeholder="搜索文件路径…" />
                <select class="b3-select syfe-vlog__kind" id="syfe-vlog-kind">
                    <option value="all">全部变化</option>
                    <option value="added">只看新增</option>
                    <option value="modified">只看修改</option>
                    <option value="deleted">只看删除</option>
                    <option value="renamed">只看重命名</option>
                </select>
                <button class="b3-button b3-button--outline" id="syfe-vlog-export-json">导出 JSON</button>
                <button class="b3-button b3-button--outline" id="syfe-vlog-export-md">导出 Markdown</button>
                <button class="b3-button b3-button--outline" id="syfe-vlog-copy-md">复制报告</button>
            </div>
            <div class="syfe-vlog__list" id="syfe-vlog-list"></div>
            <div class="syfe-vlog__foot">
                <span id="syfe-vlog-status" class="syfe-orphan__status"></span>
                <button class="b3-button b3-button--outline" id="syfe-vlog-clear">清空记录</button>
            </div>
        </div>`,
        width: "900px",
        height: "760px",
    });
    const statsEl = dialog.element.querySelector("#syfe-vlog-stats") as HTMLElement;
    const summaryEl = dialog.element.querySelector("#syfe-vlog-summary") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-vlog-list") as HTMLElement;
    const enabledEl = dialog.element.querySelector("#syfe-vlog-enabled") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-vlog-status") as HTMLElement;
    const searchEl = dialog.element.querySelector("#syfe-vlog-search") as HTMLInputElement;
    const kindEl = dialog.element.querySelector("#syfe-vlog-kind") as HTMLSelectElement;
    const settingsEl = dialog.element.querySelector("#syfe-vlog-settings") as HTMLElement;
    const settingsBtn = dialog.element.querySelector("#syfe-vlog-settings-btn") as HTMLButtonElement;

    let settingsSaveChain: Promise<void> = Promise.resolve();
    const paintSettings = () => {
        settingsEl.innerHTML = settingsHtml(data.settings);
    };
    const paint = () => {
        const latest = data.latest;
        const last = data.records[0];
        const summary = summarizeVaultLog(data.records);
        const wm = data.watermarks;
        statsEl.innerHTML = `<div><b>${latest ? Object.keys(latest.files).length : 0}</b> 个文件在快照中</div>
            <div class="syfe-orphan__status">${last ? `最近记录：${formatVaultLogTime(last.at)} · ${triggerLabel(last.trigger)}` : "尚未建立快照"}${wm.lastRemindDate ? ` · 上次提醒 ${wm.lastRemindDate}` : ""}</div>`;
        summaryEl.innerHTML = `<span class="syfe-vlog__chip is-add">累计新增 ${summary.added}</span>
            <span class="syfe-vlog__chip is-mod">累计修改 ${summary.modified}</span>
            <span class="syfe-vlog__chip is-del">累计删除 ${summary.deleted}</span>
            <span class="syfe-vlog__chip is-mod">累计重命名 ${summary.renamed}</span>
            <span class="syfe-vlog__chip">共 ${summary.records} 条记录</span>`;
        enabledEl.checked = data.settings.enabled;
        listEl.innerHTML = renderRecords(data.records, query.trim().toLowerCase(), kind, data.settings.diffEnabled !== false, data.settings.diffBaseline === "git" ? "git" : "record");
        paintSettings();
    };
    paint();

    enabledEl.addEventListener("change", () => {
        data.settings = {...data.settings, enabled: enabledEl.checked};
        statusEl.textContent = enabledEl.checked ? "已开启自动记录（每日 / 零点 / 周期 / 退出按设置执行）" : "已关闭自动记录";
        settingsSaveChain = settingsSaveChain.then(async () => {
            try {
                data = await updateVaultLogSettings(plugin, {enabled: enabledEl.checked});
            } catch (e) {
                statusEl.textContent = `设置保存失败：${e instanceof Error ? e.message : String(e)}`;
            }
        });
    });
    settingsBtn.addEventListener("click", () => {
        settingsEl.hidden = !settingsEl.hidden;
        settingsBtn.classList.toggle("is-active", !settingsEl.hidden);
    });
    settingsEl.addEventListener("change", (ev) => {
        const target = ev.target as HTMLInputElement | HTMLSelectElement;
        const key = target.dataset.vlogSetting as keyof VaultLogSettings | undefined;
        if (!key) return;
        let value: string | number | boolean = target.value;
        if (target instanceof HTMLInputElement && target.type === "checkbox") value = target.checked;
        else if (key === "periodMin") value = Math.max(0, Math.round(Number(target.value) || 0));
        const patch = {[key]: value} as Partial<VaultLogSettings>;
        data.settings = {...data.settings, ...patch};
        settingsSaveChain = settingsSaveChain.then(async () => {
            try {
                data = await updateVaultLogSettings(plugin, patch);
                paint();
                statusEl.textContent = `设置已保存：${key}`;
            } catch (e) {
                statusEl.textContent = `设置保存失败：${e instanceof Error ? e.message : String(e)}`;
            }
        });
    });

    searchEl.addEventListener("input", () => {
        query = searchEl.value;
        paint();
    });
    kindEl.addEventListener("change", () => {
        kind = kindEl.value as LogKind;
        paint();
    });

    (dialog.element.querySelector("#syfe-vlog-now") as HTMLButtonElement).addEventListener("click", async (ev) => {
        const btn = ev.currentTarget as HTMLButtonElement;
        btn.disabled = true;
        btn.textContent = "记录中…";
        statusEl.textContent = "正在扫描全库文件签名并采集变更内容…";
        try {
            const res = await recordVaultLog(plugin, "manual");
            data = res.data;
            paint();
            statusEl.textContent = res.record.first
                ? "首次记录已建立基线"
                : res.truncated
                    ? "记录完成（达到扫描上限，部分文件未纳入）"
                    : `记录完成，本次 ${changeCount(res.record)} 项变化`;
            if (res.reminder) showMessage(res.reminder, 3500, "info");
            else showMessage(`库变更日志：${res.record.first ? "已建立基线" : `${changeCount(res.record)} 项变化`}`, 3000, "info");
        } catch (e) {
            statusEl.textContent = `记录失败：${e instanceof Error ? e.message : String(e)}`;
        } finally {
            btn.disabled = false;
            btn.textContent = "立即记录";
        }
    });

    (dialog.element.querySelector("#syfe-vlog-clear") as HTMLButtonElement).addEventListener("click", async () => {
        if (!window.confirm("清空所有历史记录？最新快照会保留，用于下次对比。")) return;
        await clearVaultLogRecords(plugin);
        data = await loadVaultLog(plugin);
        paint();
        statusEl.textContent = "历史记录已清空";
    });

    const stampName = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    (dialog.element.querySelector("#syfe-vlog-export-json") as HTMLButtonElement).addEventListener("click", () => {
        const payload = JSON.stringify({exportedAt: Date.now(), ...data}, null, 2);
        downloadText(`syfe-vault-log-${stampName()}.json`, payload, "application/json;charset=utf-8");
        statusEl.textContent = `已导出 JSON（${data.records.length} 条记录）`;
    });
    (dialog.element.querySelector("#syfe-vlog-export-md") as HTMLButtonElement).addEventListener("click", () => {
        downloadText(`syfe-vault-log-${stampName()}.md`, formatVaultLogMarkdown(data), "text/markdown;charset=utf-8");
        statusEl.textContent = `已导出 Markdown（${data.records.length} 条记录）`;
    });
    (dialog.element.querySelector("#syfe-vlog-copy-md") as HTMLButtonElement).addEventListener("click", () => {
        const md = formatVaultLogMarkdown(data);
        void (async () => {
            try {
                await navigator.clipboard.writeText(md);
            } catch {
                const ta = document.createElement("textarea");
                ta.value = md;
                document.body.appendChild(ta);
                ta.select();
                try { document.execCommand("copy"); } catch { /* ignore */ }
                ta.remove();
            }
            statusEl.textContent = "已复制 Markdown 报告到剪贴板";
            showMessage("已复制库变更报告", 2500, "info");
        })();
    });

    const openDiff = async (recordId: string, path: string, useVSCode = false) => {
        const record = data.records.find(r => r.id === recordId);
        if (!record) {
            showMessage("找不到这条库记录", 2500, "info");
            return;
        }
        let resolved: Awaited<ReturnType<typeof loadVaultLogDiff>> = null;
        try {
            resolved = await loadVaultLogDiff(plugin, path, record, data);
        } catch (e) {
            showMessage(`读取对比基线失败：${e instanceof Error ? e.message : String(e)}`, 4200, "error");
            return;
        }
        if (!resolved) {
            showMessage("这条记录没有可用的文本差异（Git HEAD 不可用时会回退到记录时保存的差异）", 3200, "info");
            return;
        }
        if (useVSCode) {
            await openVaultLogDiffInVSCode(record, path, resolved.entry, resolved.baseline);
            return;
        }
        await openVaultLogDiffDialog(plugin, record, path, resolved.entry, resolved.baseline);
    };
    listEl.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const diffBtn = target.closest("[data-diff-record]") as HTMLElement | null;
        if (diffBtn) {
            ev.preventDefault();
            ev.stopPropagation();
            void openDiff(diffBtn.dataset.diffRecord || "", diffBtn.dataset.diffPath || "", false);
            return;
        }
        const openBtn = target.closest("[data-open-path]") as HTMLElement | null;
        if (openBtn) {
            ev.preventDefault();
            const path = openBtn.dataset.openPath || "";
            if (path) void plugin.openFile(path).catch((e: any) => showMessage(`打开失败：${e?.message || e}`, 4000, "error"));
            return;
        }
        const diffPathBtn = target.closest("[data-diff-open-record]") as HTMLElement | null;
        if (diffPathBtn && (data.settings.diffOpenWith === "dialog" || data.settings.diffOpenWith === "vscode")) {
            ev.preventDefault();
            const recId = diffPathBtn.dataset.diffOpenRecord || "";
            const path = diffPathBtn.dataset.diffOpenPath || "";
            void openDiff(recId, path, data.settings.diffOpenWith === "vscode");
            return;
        }
        const pathEl = target.closest("[data-path]") as HTMLElement | null;
        if (!pathEl) return;
        const path = pathEl.dataset.path || "";
        if (!path) return;
        void plugin.openFile(path).catch((e: any) => {
            showMessage(`打开失败：${e?.message || e}`, 4000, "error");
        });
    });
}