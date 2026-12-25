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

    const load = async (): Promise<void> => {
        const status = q("#syfe-landiag-status");
        const reportEl = q("#syfe-landiag-report");
        const clearBtn = q("#syfe-landiag-clear-errors") as HTMLButtonElement;
        const errorCount = getLanSystemErrorCount();
        clearBtn.textContent = errorCount > 0 ? `清除系统错误 (${errorCount})` : "清除系统错误";
        clearBtn.disabled = errorCount <= 0;
        status.textContent = "正在生成诊断报告…";
        try {
            report = await buildLanSyncDiagnosticsReport(plugin);
            reportEl.textContent = report;
            status.textContent = `已生成 · ${report.split("\n").length} 行 · 系统错误 ${errorCount} 条 · 不含令牌明文`;
        } catch (e) {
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
            showMessage(`诊断支持包已导出：${name}`, 4000, "info");
        }).catch(e => {
            showMessage(`导出支持包失败：${(e as Error)?.message || e}`, 4000, "error");
        }).finally(() => {
            btn.disabled = false;
        });
    });
    q("#syfe-landiag-metrics").addEventListener("click", () => {
        const btn = q("#syfe-landiag-metrics") as HTMLButtonElement;
        btn.disabled = true;
        void buildLanSyncPrometheusMetrics(plugin).then(async text => {
            const ok = await copyText(text);
            showMessage(ok ? `运行指标已复制（Prometheus 文本格式，${text.split("\n").length} 行）` : "复制失败，请重试", 3000, ok ? "info" : "error");
        }).catch(e => {
            showMessage(`生成运行指标失败：${(e as Error)?.message || e}`, 4000, "error");
        }).finally(() => {
            btn.disabled = false;
        });
    });
    q("#syfe-landiag-copy").addEventListener("click", () => {
        if (!report) {
            showMessage("诊断报告还没生成", 2500, "info");
            return;
        }
        void copyText(report).then(ok => {
            showMessage(ok ? "诊断报告已复制" : "复制失败,请手动选择文本", 3000, ok ? "info" : "error");
        });
    });
    q("#syfe-landiag-close").addEventListener("click", () => dialog.destroy());
    void load();
    return attachDialogHost(plugin, dialog, "lanDiagnostics", "局域网同步诊断");
}
