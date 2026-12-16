// Git diff 查看器(本地仓库与远程仓库共用)。
// 统一 diff 按行前缀着色;侧栏面板太窄,所以一律用大对话框承载。
import {Dialog} from "siyuan";

function esc(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// 超大 diff 全量塞进 DOM 会卡死渲染进程,截断并说明
const MAX_LINES = 6000;

function lineClass(line: string): string {
    if (line.startsWith("+++") || line.startsWith("---")) return "syfe-gitdiff__meta";
    if (line.startsWith("+")) return "syfe-gitdiff__add";
    if (line.startsWith("-")) return "syfe-gitdiff__del";
    if (line.startsWith("@@")) return "syfe-gitdiff__hunk";
    if (line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("rename ")
        || line.startsWith("similarity ") || line.startsWith("new file") || line.startsWith("deleted file")) {
        return "syfe-gitdiff__meta";
    }
    return "";
}

export function openGitDiffDialog(title: string, diff: string, subtitle = ""): void {
    const text = (diff || "").replace(/\r\n/g, "\n");
    if (!text.trim()) {
        new Dialog({
            title,
            content: `<div class="b3-dialog__content syfe-gitdiff"><div class="syfe-gitdiff__empty">没有差异</div></div>`,
            width: "720px",
        });
        return;
    }
    const all = text.split("\n");
    const lines = all.slice(0, MAX_LINES);
    const truncated = all.length > MAX_LINES;
    let add = 0;
    let del = 0;
    let files = 0;
    for (const l of all) {
        if (l.startsWith("+++") || l.startsWith("---")) continue;
        if (l.startsWith("+")) add++;
        else if (l.startsWith("-")) del++;
        else if (l.startsWith("diff --git ")) files++;
    }
    const dialog = new Dialog({
        title,
        content: `
            <div class="b3-dialog__content syfe-gitdiff">
                <div class="syfe-gitdiff__bar">
                    ${subtitle ? `<div class="syfe-gitdiff__sub">${esc(subtitle)}</div>` : `<div class="syfe-gitdiff__sub"></div>`}
                    <div class="syfe-gitdiff__stats">
                        <span class="syfe-gitdiff__stat-add">+${add}</span>
                        <span class="syfe-gitdiff__stat-del">-${del}</span>
                        <span>${files > 0 ? `${files} 个文件` : ""}</span>
                        <button class="b3-button b3-button--outline syfe-gitdiff__copy">复制差异</button>
                        <button class="b3-button b3-button--outline syfe-gitdiff__save">导出 .patch</button>
                    </div>
                </div>
                <pre class="syfe-gitdiff__pre">${lines.map(l => `<span class="${lineClass(l)}">${esc(l) || " "}</span>`).join("\n")}</pre>
                ${truncated ? `<div class="syfe-gitdiff__empty">差异过长,只显示前 ${MAX_LINES} 行(共 ${all.length} 行)；可导出完整 .patch 查看</div>` : ""}
            </div>`,
        width: "860px",
        height: "80vh",
    });
    dialog.element.querySelector(".syfe-gitdiff__copy")?.addEventListener("click", () => {
        void (async () => {
            try {
                await navigator.clipboard.writeText(text);
            } catch {
                const ta = document.createElement("textarea");
                ta.value = text;
                document.body.appendChild(ta);
                ta.select();
                try { document.execCommand("copy"); } catch { /* ignore */ }
                ta.remove();
            }
            const btn = dialog.element.querySelector(".syfe-gitdiff__copy") as HTMLButtonElement | null;
            if (btn) {
                const old = btn.textContent;
                btn.textContent = "已复制";
                setTimeout(() => { if (btn.isConnected) btn.textContent = old || "复制差异"; }, 1500);
            }
        })();
    });
    dialog.element.querySelector(".syfe-gitdiff__save")?.addEventListener("click", () => {
        const blob = new Blob([text], {type: "text/plain;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `diff-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.patch`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 3000);
    });
}