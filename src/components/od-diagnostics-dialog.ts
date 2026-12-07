// OneDrive 同步诊断对话框:展示当前任务的配置、最近运行记录和最近一次
// 变更明细,报告可直接复制给用户/客服排查。不包含任何访问令牌。
import {Dialog, confirm, showMessage} from "siyuan";
import {OdSyncTask} from "../api/onedrive-sync";
import {buildOdDiagnosticReport, clearOdSyncRuns} from "../api/od-diagnostics";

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

export function openOdTaskDiagnosticsDialog(plugin: any, task: OdSyncTask): void {
    let report = "";

    const dialog = new Dialog({
        title: `同步诊断 · ${task.name || task.id}`,
        width: "900px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-oddiag">
            <div class="syfe-oddiag__hint">报告包含任务配置、最近同步记录和最近一次变更明细;不含访问令牌,可直接复制排查。</div>
            <pre class="syfe-oddiag__report" id="syfe-oddiag-report">正在生成…</pre>
            <div class="syfe-oddiag__footer">
                <span class="syfe-oddiag__status" id="syfe-oddiag-status"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-oddiag-refresh">刷新</button>
                <button class="b3-button b3-button--text" id="syfe-oddiag-clear">清空记录</button>
                <button class="b3-button b3-button--outline" id="syfe-oddiag-copy">复制报告</button>
                <button class="b3-button b3-button--cancel" id="syfe-oddiag-close">关闭</button>
            </div>
        </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const reportEl = q("#syfe-oddiag-report");
    const statusEl = q("#syfe-oddiag-status");

    const load = async (): Promise<void> => {
        statusEl.textContent = "生成中…";
        try {
            report = await buildOdDiagnosticReport(plugin, task);
            reportEl.textContent = report;
            statusEl.textContent = "已生成";
        } catch (e) {
            report = "";
            reportEl.textContent = `生成失败:${(e as Error)?.message || e}`;
            statusEl.textContent = "生成失败";
        }
    };

    q("#syfe-oddiag-refresh").addEventListener("click", () => void load());

    q("#syfe-oddiag-copy").addEventListener("click", () => {
        if (!report) {
            showMessage("报告还未生成", 2500, "info");
            return;
        }
        void copyText(report).then(ok => {
            showMessage(ok ? "诊断报告已复制" : "复制失败,请手动选择文本", 3000, ok ? "info" : "error");
        });
    });

    q("#syfe-oddiag-clear").addEventListener("click", () => {
        confirm("清空同步记录", `清空任务「${task.name || task.id}」的全部诊断记录？`, () => {
            void (async () => {
                try {
                    await clearOdSyncRuns(plugin, task.id);
                    await load();
                    showMessage("诊断记录已清空", 2500, "info");
                } catch (e) {
                    showMessage(`清空失败:${(e as Error)?.message || e}`, 4000, "error");
                }
            })();
        }, () => {});
    });

    q("#syfe-oddiag-close").addEventListener("click", () => dialog.destroy());
    void load();
}
