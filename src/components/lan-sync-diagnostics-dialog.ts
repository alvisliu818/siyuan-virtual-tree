// 局域网同步诊断对话框:生成一份可复制的纯文本报告。
import {Dialog, showMessage} from "siyuan";
import {buildLanSyncDiagnosticsReport} from "../api/lan-sync-diagnostics";
import {buildLanSyncPrometheusMetrics} from "../api/lan-sync-metrics";
import {clearLanSystemErrors, getLanSystemErrorCount} from "../api/lan-sync-stats";
import {downloadLanSyncSupportBundle} from "./lan-sync-dialog";
import {openLanSyncEventsDialog} from "./lan-sync-events-dialog";
import {attachDialogHost} from "../tabs/dialog-host-tab";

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

/** 0.6.947：诊断弹窗异步 UI 写回仅在弹窗存活时执行。 */
export function lanDiagAsyncUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.947：诊断报告加载仅允许存活弹窗的最新一次加载写回。 */
export function lanDiagLoadApplies(alive: boolean, seq: number, latestSeq: number): boolean {
    return alive === true && seq === latestSeq;
}

/** 0.6.947：诊断弹窗复制/导出结果提示仅在存活时显示对应提示。 */
export function lanDiagToastAction(alive: boolean, ok: boolean): {showOk: boolean; showError: boolean} {
    const live = alive === true;
    return {showOk: live && ok === true, showError: live && ok !== true};
}

/** 测试用：0.6.947 局域网同步诊断弹窗生命周期与加载竞态门控（8 项）。 */
export function lanDiagDialogLifecycle0947ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okAlive = lanDiagToastAction(true, true);
    const failAlive = lanDiagToastAction(true, false);
    const okClosed = lanDiagToastAction(false, true);
    const failClosed = lanDiagToastAction(false, false);
    const checks = [
        {name: "诊断弹窗存活且为最新加载时允许写回报告", pass: lanDiagLoadApplies(true, 2, 2) === true},
        {name: "诊断弹窗关闭后加载结果不写回", pass: lanDiagLoadApplies(false, 2, 2) === false},
        {name: "旧加载晚到时不覆盖最新加载结果", pass: lanDiagLoadApplies(true, 1, 2) === false},
        {name: "诊断弹窗存活时成功提示显示成功不显示失败", pass: okAlive.showOk === true && okAlive.showError === false},
        {name: "诊断弹窗存活时失败提示显示失败不显示成功", pass: failAlive.showOk === false && failAlive.showError === true},
        {name: "诊断弹窗关闭后成功提示静默", pass: okClosed.showOk === false && okClosed.showError === false},
        {name: "诊断弹窗关闭后失败提示静默", pass: failClosed.showOk === false && failClosed.showError === false},
        {name: "诊断弹窗按钮状态写回仅在存活时执行", pass: lanDiagAsyncUiApplies(true) === true && lanDiagAsyncUiApplies(false) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanSyncDiagnosticsDialog(plugin: any): Dialog {
    let report = "";
    const dialog = new Dialog({
        title: "局域网同步诊断",
        width: "980px",
        height: "700px",
        content: `<div class="syfe-gitrepo" style="height:100%;display:flex;flex-direction:column;gap:10px">
            <div class="syfe-gitrepo__hint" id="syfe-landiag-status">正在生成诊断报告…</div>
            <pre class="syfe-landiag__report" id="syfe-landiag-report" style="flex:1;margin:0;white-space:pre-wrap;word-break:break-word;overflow:auto;padding:12px;border:1px solid var(--b3-border-color);border-radius:4px;background:var(--b3-theme-background);font-family:var(--b3-font-family-code);font-size:12px;line-height:1.6;user-select:text"></pre>
            <div class="fn__flex" style="gap:8px;align-items:center">
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-landiag-logs" title="打开系统日志窗口（级别/关键字筛选、复制与导出 log.txt）">查看系统日志</button>
                <button class="b3-button b3-button--text" id="syfe-landiag-clear-errors" title="清除本次运行会话记录的系统错误（不影响同步数据）">清除系统错误</button>
                <button class="b3-button b3-button--text" id="syfe-landiag-refresh">重新生成</button>
                <button class="b3-button b3-button--text" id="syfe-landiag-bundle" title="打包诊断报告、脱敏配置与运行态 zip（不含令牌明文）">导出支持包</button>
                <button class="b3-button b3-button--text" id="syfe-landiag-metrics" title="按 Prometheus 文本格式复制当前运行指标（不包含令牌/密码）">复制运行指标</button>
                <button class="b3-button b3-button--text" id="syfe-landiag-copy">复制全部</button>
                <button class="b3-button b3-button--cancel" id="syfe-landiag-close">关闭</button>
            </div>
        </div>`,
    });

    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    let closed = false;
    let loadSeq = 0;
    const alive = (): boolean => !closed && dialog.element.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        loadSeq++;
        originalDestroy();
    };

    const load = async (): Promise<void> => {
        if (!lanDiagAsyncUiApplies(alive())) return;
        const seq = ++loadSeq;
        const status = q("#syfe-landiag-status");
        const reportEl = q("#syfe-landiag-report");
        const clearBtn = q("#syfe-landiag-clear-errors") as HTMLButtonElement;
        const errorCount = getLanSystemErrorCount();
        clearBtn.textContent = errorCount > 0 ? `清除系统错误 (${errorCount})` : "清除系统错误";
        clearBtn.disabled = errorCount <= 0;
        status.textContent = "正在生成诊断报告…";
        try {
            const nextReport = await buildLanSyncDiagnosticsReport(plugin);
            if (!lanDiagLoadApplies(alive(), seq, loadSeq)) return;
            report = nextReport;
            reportEl.textContent = report;
            status.textContent = `已生成 · ${report.split("\n").length} 行 · 系统错误 ${errorCount} 条 · 不含令牌明文`;
        } catch (e) {
            if (!lanDiagLoadApplies(alive(), seq, loadSeq)) return;
            report = "";
            reportEl.textContent = `生成失败:${(e as Error)?.message || e}`;
            status.textContent = "生成失败";
        }
    };

    q("#syfe-landiag-logs").addEventListener("click", () => {
        openLanSyncEventsDialog(plugin, "system");
    });
    q("#syfe-landiag-clear-errors").addEventListener("click", () => {
        const cleared = clearLanSystemErrors();
        showMessage(cleared > 0 ? `已清除 ${cleared} 条系统错误` : "没有系统错误", 2500, "info");
        void load();
    });
    q("#syfe-landiag-refresh").addEventListener("click", () => void load());
    q("#syfe-landiag-bundle").addEventListener("click", () => {
        const btn = q("#syfe-landiag-bundle") as HTMLButtonElement;
        btn.disabled = true;
        void downloadLanSyncSupportBundle(plugin).then(name => {
            if (!lanDiagAsyncUiApplies(alive())) return;
            showMessage(`诊断支持包已导出：${name}`, 4000, "info");
        }).catch(e => {
            if (!lanDiagAsyncUiApplies(alive())) return;
            showMessage(`导出支持包失败：${(e as Error)?.message || e}`, 4000, "error");
        }).finally(() => {
            if (lanDiagAsyncUiApplies(alive())) btn.disabled = false;
        });
    });
    q("#syfe-landiag-metrics").addEventListener("click", () => {
        const btn = q("#syfe-landiag-metrics") as HTMLButtonElement;
        btn.disabled = true;
        void buildLanSyncPrometheusMetrics(plugin).then(async text => {
            const ok = await copyText(text);
            if (!lanDiagAsyncUiApplies(alive())) return;
            showMessage(ok ? `运行指标已复制（Prometheus 文本格式，${text.split("\n").length} 行）` : "复制失败，请重试", 3000, ok ? "info" : "error");
        }).catch(e => {
            if (!lanDiagAsyncUiApplies(alive())) return;
            showMessage(`生成运行指标失败：${(e as Error)?.message || e}`, 4000, "error");
        }).finally(() => {
            if (lanDiagAsyncUiApplies(alive())) btn.disabled = false;
        });
    });
    q("#syfe-landiag-copy").addEventListener("click", () => {
        if (!report) {
            showMessage("诊断报告还没生成", 2500, "info");
            return;
        }
        void copyText(report).then(ok => {
            const action = lanDiagToastAction(alive(), ok);
            if (action.showOk) showMessage("诊断报告已复制", 3000, "info");
            else if (action.showError) showMessage("复制失败,请手动选择文本", 3000, "error");
        });
    });
    q("#syfe-landiag-close").addEventListener("click", () => dialog.destroy());
    void load();
    return attachDialogHost(plugin, dialog, "lanDiagnostics", "局域网同步诊断");
}
