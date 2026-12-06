// 文件历史面板:查看本地保存历史,另存为恢复副本。
// 不直接覆盖当前文件,避免和已打开编辑器抢写;恢复副本落到同目录。
import {Dialog, showMessage} from "siyuan";
import {readTextFile, writeFile} from "../api/file";
import {basename, dirname} from "../utils/path";
import {clearFileHistory, historySize, listFileHistory, type HistoryEntry} from "../utils/file-history";
import {relativeTime, diffLines, summarizeDiff} from "../utils/version-diff";

function stamp(): string {
    return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
}

function formatBytes(n: number): string {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function openFileHistoryDialog(path: string): void {
    const dialog = new Dialog({
        title: `历史版本：${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-history">
            <div class="syfe-orphan__hint" id="syfe-history-head">正在读取历史…</div>
            <div class="syfe-history__body">
                <div class="syfe-history__list" id="syfe-history-list"></div>
                <div class="syfe-history__main">
                    <div class="syfe-orphan__status" id="syfe-history-status"></div>
                    <pre class="syfe-history__preview" id="syfe-history-preview"></pre>
                </div>
            </div>
            <div class="syfe-history__actions">
                <button class="b3-button b3-button--text" id="syfe-history-clear">清空历史</button>
                <button class="b3-button b3-button--text" id="syfe-history-close">关闭</button>
                <button class="b3-button b3-button--outline" id="syfe-history-restore" disabled>另存恢复副本</button>
            </div>
        </div>`,
        width: "900px",
        height: "640px",
    });

    const headEl = dialog.element.querySelector("#syfe-history-head") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-history-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-history-status") as HTMLElement;
    const previewEl = dialog.element.querySelector("#syfe-history-preview") as HTMLElement;
    const restoreBtn = dialog.element.querySelector("#syfe-history-restore") as HTMLButtonElement;

    let entries: HistoryEntry[] = [];
    let current = "";
    let selected: HistoryEntry | null = null;

    const select = (entry: HistoryEntry) => {
        selected = entry;
        const ops = diffLines(entry.content, current);
        const stats = summarizeDiff(ops);
        statusEl.textContent = `与当前文件相比：+${stats.added} / -${stats.removed} 行 · ${entry.reason === "autosave" ? "自动保存" : "手动保存"}`;
        const lines = ops.slice(0, 600).map(op => `${op.type === "add" ? "+" : op.type === "del" ? "-" : " "}${op.text}`);
        previewEl.textContent = lines.join("\n") + (ops.length > 600 ? `\n… 另有 ${ops.length - 600} 行` : "");
        restoreBtn.disabled = false;
    };

    const render = () => {
        listEl.innerHTML = "";
        headEl.textContent = `${path} · 共 ${entries.length} 版 · ${formatBytes(historySize(entries))}`;
        if (!entries.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">还没有历史版本。开启「保留 Markdown 历史」后，下次保存会开始记录。</div>`;
            statusEl.textContent = "";
            previewEl.textContent = "";
            restoreBtn.disabled = true;
            return;
        }
        entries.forEach((entry, idx) => {
            const row = document.createElement("button");
            row.className = "syfe-history__item" + (selected === entry ? " is-active" : "");
            row.innerHTML = `<b>${relativeTime(entry.at)}</b><span>${entry.reason === "autosave" ? "自动保存" : "手动保存"}</span><span>${formatBytes(entry.content.length)}</span>`;
            row.addEventListener("click", () => {
                selected = entry;
                Array.from(listEl.children).forEach(c => c.classList.remove("is-active"));
                row.classList.add("is-active");
                select(entry);
            });
            listEl.appendChild(row);
            if (idx === 0 && !selected) {
                selected = entry;
                row.classList.add("is-active");
                select(entry);
            }
        });
    };

    const load = async () => {
        try {
            [entries, current] = await Promise.all([
                listFileHistory(path),
                readTextFile(path).catch(() => ""),
            ]);
            selected = null;
            render();
        } catch (e) {
            headEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        }
    };

    restoreBtn.addEventListener("click", async () => {
        if (!selected) return;
        const target = `${dirname(path)}/${basename(path).replace(/\.md$/i, "")}.history-${stamp()}.md`;
        try {
            await writeFile(target, selected.content);
            showMessage(`已生成恢复副本：${target}`, 4000, "info");
        } catch (e) {
            showMessage(`写恢复副本失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    });
    dialog.element.querySelector("#syfe-history-close")?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector("#syfe-history-clear")?.addEventListener("click", async () => {
        if (!entries.length) return;
        const ok = await new Promise<boolean>(resolve => {
            // 用原生 confirm 会阻塞;这里直接执行,历史清空只影响本地快照
            resolve(window.confirm(`确定清空 ${basename(path)} 的 ${entries.length} 个历史版本吗？`));
        });
        if (!ok) return;
        await clearFileHistory(path);
        entries = [];
        selected = null;
        render();
        showMessage("历史已清空", 2500, "info");
    });

    void load();
}
