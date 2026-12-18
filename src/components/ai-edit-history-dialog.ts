// AI 编辑历史对话框（llm-hub Edit History 按功能并入）。
// 列出 Vault 写工具产生的修改记录（新建/编辑/删除/重命名），查看统一差异并撤销或重做。
import {Dialog, confirm, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    clearAiEditHistory,
    loadAiEditStore,
    redoAiEdit,
    undoAiEdit,
    type AiEditEntry,
    type AiEditSource,
} from "../utils/ai-edit-history";

function esc(s: string): string {
    return String(s || "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

const SOURCE_LABELS: Record<AiEditSource, string> = {
    create: "新建/覆盖",
    edit: "编辑",
    delete: "删除",
    rename: "重命名",
};

function timeLabel(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function diffHTML(diff: string): string {
    if (!diff.trim()) return `<div class="syfe-aiedit__nodiff">修改前后内容相同，没有文本差异。</div>`;
    return diff.split("\n").map(line => {
        let cls = "ctx";
        if (line.startsWith("+++") || line.startsWith("---")) cls = "meta";
        else if (line.startsWith("@@")) cls = "hunk";
        else if (line.startsWith("+")) cls = "add";
        else if (line.startsWith("-")) cls = "del";
        return `<span class="syfe-aiedit__line syfe-aiedit__line--${cls}">${esc(line) || " "}</span>`;
    }).join("\n");
}

export function openAiEditHistoryDialog(plugin: Plugin, onChange?: () => void): void {
    const dialog = new Dialog({
        title: "AI 编辑历史",
        width: "960px",
        height: "700px",
        content: `<div class="b3-dialog__content syfe-aiedit">
            <div class="syfe-aiedit__bar">
                <span class="syfe-aiedit__count" id="syfe-aiedit-count">加载中…</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-aiedit-refresh">刷新</button>
                <button class="b3-button b3-button--text" id="syfe-aiedit-clear">清空全部</button>
            </div>
            <div class="syfe-aiedit__layout">
                <div class="syfe-aiedit__list" id="syfe-aiedit-list"></div>
                <div class="syfe-aiedit__detail" id="syfe-aiedit-detail">
                    <div class="syfe-aiedit__empty">选择左侧一条修改记录查看差异。</div>
                </div>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const listEl = root.querySelector("#syfe-aiedit-list") as HTMLElement;
    const detailEl = root.querySelector("#syfe-aiedit-detail") as HTMLElement;
    const countEl = root.querySelector("#syfe-aiedit-count") as HTMLElement;

    let entries: AiEditEntry[] = [];
    let selectedId = "";

    const renderDetail = () => {
        const entry = entries.find(item => item.id === selectedId);
        if (!entry) {
            detailEl.innerHTML = `<div class="syfe-aiedit__empty">${entries.length ? "选择左侧一条修改记录查看差异。" : "还没有 AI 编辑记录。在 AI 对话中开启 Vault 可读写并让 AI 修改笔记后，这里会出现记录。"}</div>`;
            return;
        }
        const pathLine = entry.source === "rename" && entry.newPath
            ? `${entry.path} → ${entry.newPath}`
            : entry.path;
        detailEl.innerHTML = `<div class="syfe-aiedit__meta">
                <div class="syfe-aiedit__meta-head">
                    <span class="syfe-aiedit__badge syfe-aiedit__badge--${entry.source}">${SOURCE_LABELS[entry.source]}</span>
                    <span class="syfe-aiedit__time">${esc(timeLabel(entry.at))}</span>
                    <span class="syfe-aiedit__stat syfe-aiedit__stat--add">+${entry.additions}</span>
                    <span class="syfe-aiedit__stat syfe-aiedit__stat--del">-${entry.deletions}</span>
                </div>
                <div class="syfe-aiedit__path" title="${esc(pathLine)}">${esc(pathLine)}</div>
                <div class="syfe-aiedit__sub">${entry.model ? `模型：${esc(entry.model)}` : ""}${entry.sessionTitle ? `${entry.model ? " · " : ""}会话：${esc(entry.sessionTitle)}` : ""}</div>
                <div class="syfe-aiedit__actions">
                    <button class="b3-button b3-button--outline" data-edit-act="undo" data-edit-id="${esc(entry.id)}" title="把该文件恢复到这次修改之前的状态">撤销这次修改</button>
                    <button class="b3-button b3-button--outline" data-edit-act="redo" data-edit-id="${esc(entry.id)}" title="重新应用这次修改后的内容">重做修改</button>
                </div>
            </div>
            <pre class="syfe-aiedit__diff">${diffHTML(entry.diff)}</pre>`;
        detailEl.querySelectorAll<HTMLButtonElement>("[data-edit-act]").forEach(btn => {
            btn.addEventListener("click", async () => {
                const target = entries.find(item => item.id === btn.dataset.editId);
                if (!target) return;
                const isUndo = btn.dataset.editAct === "undo";
                btn.disabled = true;
                try {
                    const result = isUndo ? await undoAiEdit(plugin, target) : await redoAiEdit(plugin, target);
                    showMessage(result.message, 2600, result.ok ? "info" : "error");
                    onChange?.();
                } finally {
                    btn.disabled = false;
                }
            });
        });
    };

    const renderList = () => {
        countEl.textContent = `共 ${entries.length} 条（最多保留 100 条）`;
        if (!entries.length) {
            listEl.innerHTML = `<div class="syfe-aiedit__empty">暂无记录</div>`;
            renderDetail();
            return;
        }
        if (!entries.some(item => item.id === selectedId)) selectedId = entries[0].id;
        listEl.innerHTML = entries.map(entry => {
            const title = entry.source === "rename" && entry.newPath ? `${entry.path} → ${entry.newPath}` : entry.path;
            return `<div class="syfe-aiedit__item${entry.id === selectedId ? " is-active" : ""}" data-edit-item="${esc(entry.id)}" title="${esc(title)}">
                <div class="syfe-aiedit__item-top">
                    <span class="syfe-aiedit__badge syfe-aiedit__badge--${entry.source}">${SOURCE_LABELS[entry.source]}</span>
                    <span class="syfe-aiedit__time">${esc(timeLabel(entry.at))}</span>
                </div>
                <div class="syfe-aiedit__item-path">${esc(title)}</div>
                <div class="syfe-aiedit__item-sub"><span class="syfe-aiedit__stat syfe-aiedit__stat--add">+${entry.additions}</span> <span class="syfe-aiedit__stat syfe-aiedit__stat--del">-${entry.deletions}</span>${entry.model ? ` · ${esc(entry.model)}` : ""}</div>
            </div>`;
        }).join("");
        listEl.querySelectorAll<HTMLElement>("[data-edit-item]").forEach(el => {
            el.addEventListener("click", () => {
                selectedId = el.dataset.editItem || "";
                renderList();
            });
        });
        renderDetail();
    };

    const reload = async () => {
        const store = await loadAiEditStore(plugin);
        entries = store.entries;
        renderList();
    };

    root.querySelector("#syfe-aiedit-refresh")?.addEventListener("click", () => void reload());
    root.querySelector("#syfe-aiedit-clear")?.addEventListener("click", () => {
        if (!entries.length) return;
        confirm("清空 AI 编辑历史", `确定清空全部 ${entries.length} 条 AI 编辑记录吗？只清空历史，不会改动已写入的笔记。`, () => {
            void clearAiEditHistory(plugin).then(() => {
                entries = [];
                selectedId = "";
                renderList();
                onChange?.();
                showMessage("已清空 AI 编辑历史", 1800, "info");
            });
        }, () => {});
    });

    void reload();
}