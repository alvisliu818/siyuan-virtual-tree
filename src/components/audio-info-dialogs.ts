// 音频文件信息与音频系统诊断对话框（参考 AudioFileInfoModal / SystemInfoModal）。
import {Dialog, showMessage} from "siyuan";
import {formatAudioFileInfo, inspectAudioFile, type AudioFileInfo} from "../utils/audio-file-info";
import {collectAudioDiagnostics, formatAudioDiagnostics} from "../utils/audio-diagnostics";
import {copyText} from "./file-tree";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openAudioFileInfoDialog(plugin: any, audioPath: string): Dialog | null {
    const path = String(audioPath || "").trim();
    if (!path) {
        showMessage("请先打开音频文件或在文件树中选择音频", 3000, "info");
        return null;
    }
    const dialog = new Dialog({
        title: "音频文件信息",
        content: `<div class="b3-dialog__content syfe-audio-info">
            <div class="syfe-audio-info__file">文件：<code>${esc(path)}</code></div>
            <pre class="syfe-audio-info__report" id="syfe-audio-info-report">正在读取音频文件信息…</pre>
            <div class="syfe-audio-info__actions">
                <button class="b3-button b3-button--outline" id="syfe-audio-info-copy" disabled>复制信息</button>
                <button class="b3-button" id="syfe-audio-info-close">关闭</button>
            </div>
        </div>`,
    });
    const root = dialog.element as HTMLElement;
    const reportEl = root.querySelector<HTMLElement>("#syfe-audio-info-report");
    const copyBtn = root.querySelector<HTMLButtonElement>("#syfe-audio-info-copy");
    let markdown = "";
    let info: AudioFileInfo | null = null;
    root.querySelector("#syfe-audio-info-close")?.addEventListener("click", () => dialog.destroy());
    copyBtn?.addEventListener("click", () => {
        if (!markdown) return;
        void copyText(markdown).then(ok => {
            showMessage(ok ? "已复制音频文件信息" : "复制失败", 2000, ok ? "info" : "error");
        });
    });
    void inspectAudioFile(plugin, path).then(result => {
        info = result;
        markdown = formatAudioFileInfo(result);
        if (reportEl) reportEl.textContent = markdown;
        if (copyBtn) copyBtn.disabled = false;
    }).catch(e => {
        if (reportEl) reportEl.textContent = `读取失败：${e?.message || e}`;
    });
    return dialog;
}

export function openAudioDiagnosticsDialog(plugin: any): Dialog {
    const dialog = new Dialog({
        title: "音频系统诊断",
        content: `<div class="b3-dialog__content syfe-audio-info">
            <div class="syfe-audio-info__hint">汇总当前环境的音频能力、设备与清理上限，便于排查录音/转写/播放问题。</div>
            <pre class="syfe-audio-info__report" id="syfe-audio-diagnostics-report">正在收集诊断信息…</pre>
            <div class="syfe-audio-info__actions">
                <button class="b3-button b3-button--outline" id="syfe-audio-diagnostics-refresh">刷新报告</button>
                <button class="b3-button b3-button--outline" id="syfe-audio-diagnostics-copy" disabled>复制报告</button>
                <button class="b3-button" id="syfe-audio-diagnostics-close">关闭</button>
            </div>
        </div>`,
    });
    const root = dialog.element as HTMLElement;
    const reportEl = root.querySelector<HTMLElement>("#syfe-audio-diagnostics-report");
    const copyBtn = root.querySelector<HTMLButtonElement>("#syfe-audio-diagnostics-copy");
    const refreshBtn = root.querySelector<HTMLButtonElement>("#syfe-audio-diagnostics-refresh");
    let markdown = "";
    const refresh = () => {
        if (refreshBtn) refreshBtn.disabled = true;
        if (reportEl) reportEl.textContent = "正在收集诊断信息…";
        void collectAudioDiagnostics(plugin).then(report => {
            markdown = formatAudioDiagnostics(report);
            if (reportEl) reportEl.textContent = markdown;
            if (copyBtn) copyBtn.disabled = false;
        }).catch(e => {
            if (reportEl) reportEl.textContent = `收集失败：${e?.message || e}`;
        }).finally(() => {
            if (refreshBtn) refreshBtn.disabled = false;
        });
    };
    root.querySelector("#syfe-audio-diagnostics-close")?.addEventListener("click", () => dialog.destroy());
    refreshBtn?.addEventListener("click", refresh);
    copyBtn?.addEventListener("click", () => {
        if (!markdown) return;
        void copyText(markdown).then(ok => {
            showMessage(ok ? "已复制音频诊断报告" : "复制失败", 2000, ok ? "info" : "error");
        });
    });
    refresh();
    return dialog;
}