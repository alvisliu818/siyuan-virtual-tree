// 局域网同步记录对话框:按任务查看每次实际同步的时间、触发方式、结果、
// 耗时与文件变更明细。记录来自 api/lan-diagnostics.ts 的 lan-sync-runs.json,
// 预览(计划生成)不写入,避免只读扫描与真正同步混在一起。
import {Dialog, confirm, showMessage} from "siyuan";
import type {LanSyncTask} from "../api/lan-sync";
import type {LanSyncRunRecord} from "../api/lan-diagnostics";
import {
    buildLanSyncHistoryReport,
    clearLanSyncRuns,
    fmtLanDuration,
    fmtLanTime,
    lanPhaseLabel,
    lanTriggerLabel,
    listLanSyncRuns,
} from "../api/lan-diagnostics";
import {lanSkipCategory, lanSkipCategoryLabel, lanSkipCategorySummary, normalizeSkipDetails} from "../utils/lan-skip-reason";
import {loadLanHistoryDocLocal, type LanHistoryFileEntry} from "../utils/lan-history";
import {computeTextDiff, diffMessageHTML, diffStatsText, renderDiffView} from "../diff/diff-view";
import {attachDialogHost} from "../tabs/dialog-host-tab";
import {canOpenExternalDiff, openContentDiffInVSCode} from "../utils/vscode-diff";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand("copy");
            ta.remove();
            return ok;
        } catch {
            return false;
        }
    }
}

function detailText(run: LanSyncRunRecord): string {
    const d = run.details;
    const lines: string[] = [];
    if (run.error) lines.push(`错误:${run.error}`);
    if (run.message) lines.push(`消息:${run.message}`);
    const block = (label: string, list: string[]): void => {
        if (!list.length) return;
        lines.push(`${label}(${list.length}):`);
        for (const item of list) lines.push("  " + item);
    };
    block("推送对端", d.pushed);
    block("拉取本地", d.pulled);
    block("已提交对端删除", d.deletedRemote);
    block("对端已删除(本地保留)", d.remoteDeleted);
    block("已忽略对端删除(不回传)", d.ignoredRemoteDeletes || []);
    block("已删除本机(对端已删)", d.deletedLocal);
    block("还原本地更改", d.revertedLocal || []);
    block("仅拉取保护：本机修改(未回传)", d.localChanges || []);
    block("仅拉取保护：本机新增(未回传)", d.localAdditions || []);
    block("仅拉取保护：本机删除(未删远端)", d.localDeletions || []);
    block("自动合并", d.autoMerged);
    block("冲突已留副本", d.conflictCopies);
    block("冲突跳过", d.conflicts);
    // 跳过逐条写出「路径 + 原因」，老记录没有 skippedDetail 时现场从字符串反解；
    // 面板里不再只显示一行「路径(原因)」让人自己猜。
    const skips = normalizeSkipDetails(d);
    if (skips.length) {
        const summary = lanSkipCategorySummary(skips.map(s => s.reason));
        lines.push(`跳过(${skips.length})${summary ? ` · ${summary}` : ""}:`);
        for (const item of skips) {
            lines.push(`  [${lanSkipCategoryLabel(lanSkipCategory(item.reason))}] ${item.rel}`);
            lines.push(`      原因：${item.reason || "未记录（旧版本记录）"}`);
        }
    }
    if (!lines.length) lines.push("本次没有文件变更。");
    return lines.join("\n");
}

function phaseClass(run: LanSyncRunRecord): string {
    if (run.phase === "error") return " syfe-lanhist__phase--error";
    if (run.phase === "cancelled" || run.phase === "paused") return " syfe-lanhist__phase--warn";
    return " syfe-lanhist__phase--ok";
}

function histOpLabel(op: LanHistoryFileEntry["op"]): string {
    if (op === "added") return "新增";
    if (op === "deleted") return "删除";
    return "修改";
}

function histSizeText(size?: number): string {
    if (size === undefined || !Number.isFinite(size) || size < 0) return "";
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function openLanHistoryFileDialog(run: LanSyncRunRecord, file: LanHistoryFileEntry): void {
    let tab: "diff" | "before" | "after" = "diff";
    const baseName = file.rel.split("/").pop() || file.rel;
    const dialog = new Dialog({
        title: `同步差异 · ${baseName}`,
        width: "1040px",
        height: "760px",
        content: `<div class="syfe-lanfile">
            <div class="syfe-lanfile__head">
                <div class="syfe-lanfile__path" title="${esc(file.rel)}">${esc(file.rel)}</div>
                <div class="syfe-lanfile__meta">${esc(histOpLabel(file.op))} · ${esc(fmtLanTime(run.startedAt))}${file.sizeBefore !== undefined ? ` · 修改前 ${esc(histSizeText(file.sizeBefore))}` : ""}${file.sizeAfter !== undefined ? ` · 修改后 ${esc(histSizeText(file.sizeAfter))}` : ""}</div>
            </div>
            <div class="syfe-lanfile__tabs">
                <button class="b3-button b3-button--text syfe-lanfile__tab" data-tab="diff">差异</button>
                <button class="b3-button b3-button--text syfe-lanfile__tab" data-tab="before">修改前</button>
                <button class="b3-button b3-button--text syfe-lanfile__tab" data-tab="after">修改后</button>
                <span class="fn__flex-1"></span>
                <span class="syfe-lanfile__stats" id="syfe-lanfile-stats"></span>
            </div>
            <div class="syfe-lanfile__body" id="syfe-lanfile-body"></div>
            <div class="syfe-lanfile__foot">
                <span class="syfe-lanfile__hint">快照只记录本轮同步的小文本改动（每轮最多 24 个、单侧 ≤128KB）。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lanfile-copy">复制路径</button>
                <button class="b3-button b3-button--outline" id="syfe-lanfile-vscode">在 VS Code 中对比</button>
                <button class="b3-button b3-button--cancel" id="syfe-lanfile-close">关闭</button>
            </div>
        </div>`,
    });
    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    const bodyEl = q("#syfe-lanfile-body");
    const statsEl = q("#syfe-lanfile-stats");
    const tabEls = Array.from(dialog.element.querySelectorAll(".syfe-lanfile__tab")) as HTMLElement[];

    const render = (): void => {
        for (const el of tabEls) el.classList.toggle("is-active", el.dataset.tab === tab);
        if (tab === "diff") {
            if (file.before === undefined && file.after === undefined) {
                bodyEl.innerHTML = diffMessageHTML("没有记录到可比对的内容。");
                statsEl.textContent = "";
                return;
            }
            const res = computeTextDiff(file.before ?? "", file.after ?? "");
            if (res.blocks === 0) {
                bodyEl.innerHTML = diffMessageHTML("两侧文本内容一致。");
            } else {
                renderDiffView(bodyEl, res.ops, {mode: "inline", onlyChanges: false, maxRows: 8000});
            }
            statsEl.textContent = diffStatsText(res);
            return;
        }
        const text = tab === "before" ? file.before : file.after;
        if (text === undefined) {
            bodyEl.innerHTML = diffMessageHTML(tab === "before"
                ? "没有修改前快照（新增文件、旧对端读取失败或非文本文件）。"
                : "没有修改后快照（删除文件、读取失败或非文本文件）。");
            statsEl.textContent = "";
            return;
        }
        bodyEl.innerHTML = `<pre class="syfe-lanfile__pre">${esc(text) || "（空文件）"}</pre>`;
        statsEl.textContent = `${text.split(/\r?\n/).length} 行`;
    };

    for (const el of tabEls) {
        el.addEventListener("click", () => {
            const next = el.dataset.tab;
            if (next === "diff" || next === "before" || next === "after") {
                tab = next;
                render();
            }
        });
    }
    const vscodeBtn = q("#syfe-lanfile-vscode") as HTMLButtonElement;
    if (!canOpenExternalDiff()) {
        vscodeBtn.disabled = true;
        vscodeBtn.title = "仅桌面端可用";
    }
    vscodeBtn.addEventListener("click", () => {
        if (!canOpenExternalDiff()) {
            showMessage("仅桌面端支持在 VS Code 中对比", 3000, "info");
            return;
        }
        vscodeBtn.disabled = true;
        void openContentDiffInVSCode({
            fileName: baseName || "file.txt",
            leftContent: file.before ?? "",
            rightContent: file.after ?? "",
            leftLabel: "修改前",
            rightLabel: "修改后",
        }).then(() => {
            showMessage("已在 VS Code 中打开对比", 2500, "info");
        }).catch((e) => {
            showMessage(`打开 VS Code 对比失败：${(e as Error)?.message || e}`, 4000, "error");
        }).finally(() => {
            vscodeBtn.disabled = !canOpenExternalDiff();
        });
    });
    q("#syfe-lanfile-copy").addEventListener("click", () => {
        void copyText(file.rel).then(ok => {
            showMessage(ok ? "路径已复制" : "复制失败", 2200, ok ? "info" : "error");
        });
    });
    q("#syfe-lanfile-close").addEventListener("click", () => dialog.destroy());
    render();
}

export function openLanSyncHistoryDialog(plugin: any, task: LanSyncTask): Dialog {
    let runs: LanSyncRunRecord[] = [];

    const dialog = new Dialog({
        title: `同步记录 · ${task.name || task.id}`,
        width: "960px",
        height: "640px",
        content: `<div class="syfe-lanhist">
            <div class="syfe-lanhist__summary" id="syfe-lanhist-summary">正在读取…</div>
            <div class="syfe-lanhist__scroll">
                <table class="syfe-lanhist__table">
                    <thead><tr>
                        <th>时间</th><th>方式</th><th>结果</th><th class="syfe-lanhist__num">耗时</th>
                        <th class="syfe-lanhist__num">推送</th><th class="syfe-lanhist__num">拉取</th>
                        <th class="syfe-lanhist__num">删除</th><th class="syfe-lanhist__num">冲突</th><th class="syfe-lanhist__num">跳过</th>
                    </tr></thead>
                    <tbody id="syfe-lanhist-body"></tbody>
                </table>
                <div class="syfe-lanhist__empty" id="syfe-lanhist-empty" style="display:none">
                    还没有同步记录。运行一次「开始同步」或「执行计划」后会在这里生成记录。
                </div>
            </div>
            <div class="syfe-lanhist__footer">
                <span class="syfe-lanhist__status" id="syfe-lanhist-status"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lanhist-refresh">刷新</button>
                <button class="b3-button b3-button--text" id="syfe-lanhist-copy">复制记录</button>
                <button class="b3-button b3-button--text" id="syfe-lanhist-clear">清空记录</button>
                <button class="b3-button b3-button--cancel" id="syfe-lanhist-close">关闭</button>
            </div>
        </div>`,
    });

    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    const summaryEl = q("#syfe-lanhist-summary");
    const bodyEl = q("#syfe-lanhist-body");
    const emptyEl = q("#syfe-lanhist-empty");
    const statusEl = q("#syfe-lanhist-status");

    const render = (): void => {
        const total = runs.length;
        const errors = runs.filter(r => r.phase === "error").length;
        const cancelled = runs.filter(r => r.phase === "cancelled" || r.phase === "paused").length;
        const ok = total - errors - cancelled;
        const last = runs[0];
        const lastSkips = last ? normalizeSkipDetails(last.details) : [];
        const skipSummary = lanSkipCategorySummary(lastSkips.map(s => s.reason));
        summaryEl.innerHTML = `<span>共 ${total} 次</span>
            <span class="syfe-lanhist__phase--ok">成功 ${ok}</span>
            <span class="syfe-lanhist__phase--warn">中断 ${cancelled}</span>
            <span class="syfe-lanhist__phase--error">失败 ${errors}</span>
            ${last ? `<span>最近 ${esc(fmtLanTime(last.startedAt))}</span>` : ""}
            ${skipSummary ? `<span>最近跳过原因：${esc(skipSummary)}</span>` : ""}`;

        emptyEl.style.display = total ? "none" : "";
        bodyEl.innerHTML = runs.map((run, index) => {
            const d = run.details;
            const skipCount = normalizeSkipDetails(d).length;
            const id = `syfe-lanhist-detail-${index}`;
            return `<tr class="syfe-lanhist__row" data-runrow="${esc(run.id)}">
                    <td>${esc(fmtLanTime(run.startedAt))}</td>
                    <td>${esc(lanTriggerLabel(run.trigger))}</td>
                    <td class="${phaseClass(run)}">${esc(lanPhaseLabel(run))}</td>
                    <td class="syfe-lanhist__num">${esc(fmtLanDuration(run.durationMs))}</td>
                    <td class="syfe-lanhist__num">${d.pushed.length}</td>
                    <td class="syfe-lanhist__num">${d.pulled.length}</td>
                    <td class="syfe-lanhist__num">${d.deletedRemote.length + d.deletedLocal.length}</td>
                    <td class="syfe-lanhist__num">${d.conflicts.length + d.conflictCopies.length}</td>
                    <td class="syfe-lanhist__num">${skipCount}</td>
                </tr>
                <tr class="syfe-lanhist__detailrow" data-detail="${esc(run.id)}" hidden>
                    <td colspan="9">
                        <pre class="syfe-lanhist__detail" id="${id}">${esc(detailText(run))}</pre>
                        <div class="syfe-lanhist__files" data-files="${esc(run.id)}" hidden></div>
                    </td>
                </tr>`;
        }).join("");
    };

    const load = async (): Promise<void> => {
        statusEl.textContent = "读取中…";
        try {
            runs = await listLanSyncRuns(plugin, task.id);
            render();
            statusEl.textContent = `已加载 ${runs.length} 条`;
        } catch (e) {
            runs = [];
            render();
            statusEl.textContent = `读取失败:${(e as Error)?.message || e}`;
        }
    };

    const loadRunFiles = async (runId: string, detail: HTMLElement): Promise<void> => {
        const box = detail.querySelector(".syfe-lanhist__files") as HTMLElement | null;
        if (!box || box.dataset.loaded === "1") return;
        box.dataset.loaded = "1";
        box.hidden = false;
        box.innerHTML = `<div class="syfe-lanhist__files-empty">读取文件快照…</div>`;
        try {
            const doc = await loadLanHistoryDocLocal(runId);
            if (!doc || !doc.files.length) {
                box.innerHTML = `<div class="syfe-lanhist__files-empty">本轮没有记录可查看的文本快照（仅保存每轮最多 24 个 ≤128KB 的文本改动）。</div>`;
                return;
            }
            const run = runs.find(r => r.id === runId);
            if (!run) {
                box.hidden = true;
                return;
            }
            box.innerHTML = `<div class="syfe-lanhist__files-head">文件改动快照（${doc.files.length} 个${doc.omitted ? `，另有 ${doc.omitted} 项未保存` : ""}）<span class="syfe-lanhist__files-hint">点击文件查看差异</span></div>`
                + doc.files.map((f, idx) => `<button class="syfe-lanhist__filebtn" data-fileidx="${idx}">
                    <span class="syfe-lanhist__op syfe-lanhist__op--${f.op}">${esc(histOpLabel(f.op))}</span>
                    <span class="syfe-lanhist__filename" title="${esc(f.rel)}">${esc(f.rel)}</span>
                    <span class="syfe-lanhist__fsize">${esc(histSizeText(f.sizeAfter ?? f.sizeBefore))}</span>
                </button>`).join("");
            box.onclick = (ev) => {
                const btn = (ev.target as HTMLElement).closest("[data-fileidx]") as HTMLElement | null;
                if (!btn) return;
                const file = doc.files[Number(btn.dataset.fileidx)];
                if (file) openLanHistoryFileDialog(run, file);
            };
        } catch (e) {
            box.innerHTML = `<div class="syfe-lanhist__files-empty">读取快照失败：${esc(String((e as Error)?.message || e))}</div>`;
        }
    };

    bodyEl.addEventListener("click", (e) => {
        const row = (e.target as HTMLElement).closest("[data-runrow]") as HTMLElement | null;
        if (!row) return;
        const id = String(row.dataset.runrow || "");
        const detail = bodyEl.querySelector(`[data-detail="${id}"]`) as HTMLElement | null;
        if (detail) {
            detail.hidden = !detail.hidden;
            if (!detail.hidden) void loadRunFiles(id, detail);
        }
    });

    q("#syfe-lanhist-refresh").addEventListener("click", () => void load());

    q("#syfe-lanhist-copy").addEventListener("click", () => {
        if (!runs.length) {
            showMessage("还没有同步记录", 2500, "info");
            return;
        }
        void copyText(buildLanSyncHistoryReport(runs, task)).then(ok => {
            showMessage(ok ? "同步记录已复制" : "复制失败,请手动选择文本", 3000, ok ? "info" : "error");
        });
    });

    q("#syfe-lanhist-clear").addEventListener("click", () => {
        confirm("清空同步记录", `清空任务「${task.name || task.id}」的全部同步记录？`, () => {
            void (async () => {
                try {
                    await clearLanSyncRuns(plugin, task.id);
                    await load();
                    showMessage("同步记录已清空", 2500, "info");
                } catch (e) {
                    showMessage(`清空失败:${(e as Error)?.message || e}`, 4000, "error");
                }
            })();
        }, () => {});
    });

    q("#syfe-lanhist-close").addEventListener("click", () => dialog.destroy());
    try {
        localStorage.setItem("syfe-lan-history-task", String(task.id || ""));
    } catch {
        // 忽略存储异常，仅影响分离窗口重建时选中的任务
    }
    void load();
    return attachDialogHost(plugin, dialog, "lanHistory", `同步记录 · ${task.name || task.id}`);
}
