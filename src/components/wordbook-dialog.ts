// 生词本弹窗:列表 / 手动添加编辑 / 导出 / 到期复习(SM-2 简化版) / 欧路同步入口。
import {Dialog, confirm, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {openEudicSyncDialog} from "./eudic-sync-dialog";
import {
    addWordbookEntry,
    dueWordbookEntries,
    exportWordbookMarkdown,
    findWordbookEntry,
    getWordbookEntries,
    removeWordbookEntry,
    reviewWordbookEntry,
    updateWordbookEntry,
    wordbookStats,
    type WordbookEntry,
} from "../utils/wordbook";

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function dueLabel(entry: WordbookEntry, now: number): string {
    if (entry.due <= now) return "待复习";
    const d = new Date(entry.due);
    const p = (n: number) => String(n).padStart(2, "0");
    return `下次 ${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function isPhrase(word: string): boolean {
    return /\s/.test(word);
}

function downloadMarkdown(text: string): void {
    const blob = new Blob([text], {type: "text/markdown;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    a.href = url;
    a.download = `生词本-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface WordbookDraft {
    word: string;
    phonetic: string;
    definition: string;
    context: string;
}

export function openWordbookDialog(plugin?: Plugin): void {
    const dlg = new Dialog({
        title: "生词本",
        width: "640px",
        height: "78vh",
        content: `<div class="syfe-wordbook">
    <div class="syfe-wordbook__head">
        <div class="syfe-wordbook__title"><span class="syfe-wordbook__heading" id="syfe-wordbook-heading">全部单词</span><span id="syfe-wordbook-count"></span></div>
        <div class="syfe-wordbook__actions">
            <button class="b3-button b3-button--outline" id="syfe-wordbook-add">添加</button>
            <button class="b3-button b3-button--text" id="syfe-wordbook-export">导出</button>
            <button class="b3-button b3-button--outline" id="syfe-wordbook-eudic">欧路同步</button>
            <button class="b3-button b3-button--outline" id="syfe-wordbook-review">开始复习</button>
        </div>
    </div>
    <div class="syfe-wordbook__search">
        <input class="b3-text-field fn__flex-1" id="syfe-wordbook-query" placeholder="搜索单词、短语或释义…" />
    </div>
    <div class="syfe-wordbook__body" id="syfe-wordbook-body"></div>
    <div class="syfe-wordbook__foot">
        <span>SM-2 间隔复习（首次 1 天、第二次 6 天，之后按熟练度递增）；忘记的词 10 分钟后再次出现。</span>
        <button class="b3-button b3-button--text" id="syfe-wordbook-clear">清空生词本</button>
    </div>
</div>`,
    });
    const root = dlg.element;
    const body = root.querySelector("#syfe-wordbook-body") as HTMLElement;
    const headingEl = root.querySelector("#syfe-wordbook-heading") as HTMLElement;
    const countEl = root.querySelector("#syfe-wordbook-count") as HTMLElement;
    const queryEl = root.querySelector("#syfe-wordbook-query") as HTMLInputElement;
    const reviewBtn = root.querySelector("#syfe-wordbook-review") as HTMLButtonElement;
    const addBtn = root.querySelector("#syfe-wordbook-add") as HTMLButtonElement;
    const exportBtn = root.querySelector("#syfe-wordbook-export") as HTMLButtonElement;
    const clearBtn = root.querySelector("#syfe-wordbook-clear") as HTMLButtonElement;
    let mode: "list" | "review" | "edit" = "list";
    let reviewQueue: WordbookEntry[] = [];
    let reviewIndex = 0;
    let revealed = false;
    let editingWord: string | null = null;
    let draft: WordbookDraft = {word: "", phonetic: "", definition: "", context: ""};

    const renderList = (): void => {
        const now = Date.now();
        const all = getWordbookEntries();
        const stats = wordbookStats(now);
        const countParts = [`${stats.words} 个单词`];
        if (stats.phrases) countParts.push(`${stats.phrases} 个短语`);
        if (stats.due) countParts.push(`${stats.due} 个待复习`);
        if (stats.reviewedToday) countParts.push(`今日复习 ${stats.reviewedToday}`);
        headingEl.textContent = "全部单词";
        countEl.textContent = countParts.join(" · ");
        queryEl.disabled = false;
        reviewBtn.disabled = stats.due === 0;
        addBtn.disabled = false;
        exportBtn.disabled = stats.total === 0;
        clearBtn.disabled = stats.total === 0;
        const query = queryEl.value.trim().toLowerCase();
        const entries = query
            ? all.filter(e => e.word.toLowerCase().includes(query) || e.definition.toLowerCase().includes(query))
            : all;
        if (!all.length) {
            body.innerHTML = `<div class="syfe-wordbook__empty">生词本为空。点「添加」手动收录，或用查词后点「加入生词本」。</div>`;
            return;
        }
        if (!entries.length) {
            body.innerHTML = `<div class="syfe-wordbook__empty">没有匹配「${escapeHTML(queryEl.value.trim())}」的词。</div>`;
            return;
        }
        body.innerHTML = entries.map(entry => `<div class="syfe-wordbook__row" data-word="${escapeHTML(entry.word)}">
    <div class="syfe-wordbook__main" data-edit="${escapeHTML(entry.word)}" title="点击编辑">
        <div class="syfe-wordbook__wordline">
            <span class="syfe-wordbook__word">${escapeHTML(entry.word)}</span>
            ${isPhrase(entry.word) ? `<span class="syfe-wordbook__kind">短语</span>` : ""}
            <span class="syfe-wordbook__phonetic">${escapeHTML(entry.phonetic || "")}</span>
        </div>
        <div class="syfe-wordbook__def">${escapeHTML(entry.definition)}</div>
        <div class="syfe-wordbook__meta">${dueLabel(entry, now)} · 复习 ${entry.reps} 次</div>
    </div>
    <button class="b3-button b3-button--text syfe-wordbook__edit" data-edit="${escapeHTML(entry.word)}" title="编辑">编辑</button>
    <button class="b3-button b3-button--text syfe-wordbook__del" data-del="${escapeHTML(entry.word)}" title="从生词本移除">×</button>
</div>`).join("");
    };

    const renderEditor = (): void => {
        headingEl.textContent = editingWord ? "编辑词条" : "添加词条";
        countEl.textContent = "";
        queryEl.disabled = true;
        reviewBtn.disabled = true;
        addBtn.disabled = true;
        exportBtn.disabled = true;
        clearBtn.disabled = true;
        const wordReadonly = editingWord ? " readonly" : "";
        body.innerHTML = `<div class="syfe-wordbook__editor">
    <div class="syfe-wordbook__field">
        <label for="syfe-wordbook-word">单词或短语</label>
        <input class="b3-text-field" id="syfe-wordbook-word" value="${escapeHTML(draft.word)}" placeholder="例如 example 或 give up"${wordReadonly} />
    </div>
    <div class="syfe-wordbook__field">
        <label for="syfe-wordbook-phonetic">音标（可选）</label>
        <input class="b3-text-field" id="syfe-wordbook-phonetic" value="${escapeHTML(draft.phonetic)}" placeholder="/ɪɡˈzɑːmpl/" />
    </div>
    <div class="syfe-wordbook__field">
        <label for="syfe-wordbook-definition">释义</label>
        <textarea class="b3-text-field fn__block" id="syfe-wordbook-definition" rows="4" placeholder="中文或英文释义">${escapeHTML(draft.definition)}</textarea>
    </div>
    <div class="syfe-wordbook__field">
        <label for="syfe-wordbook-context">语境（可选）</label>
        <textarea class="b3-text-field fn__block" id="syfe-wordbook-context" rows="3" placeholder="遇到这个词的句子">${escapeHTML(draft.context)}</textarea>
    </div>
    <div class="syfe-wordbook__editor-actions">
        <button class="b3-button b3-button--primary" id="syfe-wordbook-save">保存</button>
        <button class="b3-button b3-button--outline" id="syfe-wordbook-cancel">取消</button>
        <span>Ctrl+Enter 保存，Esc 取消</span>
    </div>
</div>`;
        const wordEl = body.querySelector("#syfe-wordbook-word") as HTMLInputElement;
        const phoneticEl = body.querySelector("#syfe-wordbook-phonetic") as HTMLInputElement;
        const definitionEl = body.querySelector("#syfe-wordbook-definition") as HTMLTextAreaElement;
        const contextEl = body.querySelector("#syfe-wordbook-context") as HTMLTextAreaElement;
        const save = (): void => {
            const word = wordEl.value.trim();
            const definition = definitionEl.value.trim();
            if (!word) {
                showMessage("请填写单词或短语", 2000, "error");
                wordEl.focus();
                return;
            }
            if (!definition) {
                showMessage("请填写释义", 2000, "error");
                definitionEl.focus();
                return;
            }
            if (editingWord) {
                updateWordbookEntry(editingWord, {
                    phonetic: phoneticEl.value,
                    definition,
                    context: contextEl.value,
                });
                showMessage(`已更新「${editingWord}」`, 1800, "info");
            } else if (findWordbookEntry(word)) {
                const patch: {definition: string; phonetic?: string; context?: string} = {definition};
                if (phoneticEl.value.trim()) patch.phonetic = phoneticEl.value;
                if (contextEl.value.trim()) patch.context = contextEl.value;
                updateWordbookEntry(word, patch);
                showMessage(`「${word}」已在生词本，已更新释义`, 2200, "info");
            } else {
                addWordbookEntry({
                    word,
                    phonetic: phoneticEl.value,
                    definition,
                    context: contextEl.value,
                });
                showMessage(`已添加「${word}」`, 1800, "info");
            }
            mode = "list";
            renderList();
        };
        const cancel = (): void => {
            mode = "list";
            renderList();
        };
        body.querySelector("#syfe-wordbook-save")?.addEventListener("click", save);
        body.querySelector("#syfe-wordbook-cancel")?.addEventListener("click", cancel);
        body.onkeydown = (ev: KeyboardEvent) => {
            if (mode !== "edit") return;
            if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
                ev.preventDefault();
                ev.stopPropagation();
                save();
            } else if (ev.key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                cancel();
            }
        };
        if (editingWord) definitionEl.focus();
        else wordEl.focus();
    };

    const renderReview = (): void => {
        headingEl.textContent = "复习";
        countEl.textContent = `${reviewIndex + 1} / ${reviewQueue.length}`;
        queryEl.disabled = true;
        reviewBtn.disabled = true;
        addBtn.disabled = true;
        exportBtn.disabled = true;
        clearBtn.disabled = true;
        const entry = reviewQueue[reviewIndex];
        if (!entry) {
            mode = "list";
            render();
            showMessage("本轮复习完成", 2500, "info");
            return;
        }
        body.innerHTML = `<div class="syfe-wordbook__review">
    <div class="syfe-wordbook__progress">${reviewIndex + 1} / ${reviewQueue.length}</div>
    <div class="syfe-wordbook__cardword">${escapeHTML(entry.word)}</div>
    <div class="syfe-wordbook__cardphonetic">${escapeHTML(entry.phonetic || "")}</div>
    ${revealed ? `<div class="syfe-wordbook__answer">
        <div class="syfe-wordbook__answerdef">${escapeHTML(entry.definition)}</div>
        ${entry.context ? `<div class="syfe-wordbook__context">语境：${escapeHTML(entry.context)}</div>` : ""}
    </div>` : `<button class="b3-button b3-button--outline" id="syfe-wordbook-reveal">显示答案</button>`}
    ${revealed ? `<div class="syfe-wordbook__grades">
        <button class="b3-button b3-button--outline" data-quality="1">忘记</button>
        <button class="b3-button b3-button--outline" data-quality="3">模糊</button>
        <button class="b3-button b3-button--primary" data-quality="5">记得</button>
    </div>` : ""}
</div>`;
        body.querySelector("#syfe-wordbook-reveal")?.addEventListener("click", () => {
            revealed = true;
            renderReview();
        });
        for (const btn of Array.from(body.querySelectorAll<HTMLElement>("[data-quality]"))) {
            btn.addEventListener("click", () => {
                const quality = Number(btn.dataset.quality || "3");
                reviewWordbookEntry(entry.word, quality);
                reviewIndex += 1;
                revealed = false;
                renderReview();
            });
        }
    };

    const render = (): void => {
        if (mode === "review") renderReview();
        else if (mode === "edit") renderEditor();
        else renderList();
    };

    const beginEdit = (word: string | null): void => {
        editingWord = word;
        if (word) {
            const entry = findWordbookEntry(word);
            draft = {
                word: entry?.word || word,
                phonetic: entry?.phonetic || "",
                definition: entry?.definition || "",
                context: entry?.context || "",
            };
        } else {
            draft = {word: "", phonetic: "", definition: "", context: ""};
        }
        mode = "edit";
        render();
    };

    body.addEventListener("click", (ev: MouseEvent) => {
        const target = ev.target as HTMLElement | null;
        const del = target?.closest?.("[data-del]") as HTMLElement | null;
        if (del) {
            ev.stopPropagation();
            const word = del.dataset.del || "";
            if (removeWordbookEntry(word)) {
                showMessage(`已移除「${word}」`, 1800, "info");
                renderList();
            }
            return;
        }
        const edit = target?.closest?.("[data-edit]") as HTMLElement | null;
        if (edit) {
            ev.preventDefault();
            beginEdit(edit.dataset.edit || null);
        }
    });
    queryEl.addEventListener("input", () => {
        if (mode === "list") renderList();
    });
    addBtn.addEventListener("click", () => beginEdit(null));
    exportBtn.addEventListener("click", () => {
        const entries = getWordbookEntries();
        if (!entries.length) return;
        downloadMarkdown(exportWordbookMarkdown());
        showMessage("已生成 Markdown 生词本，请查看浏览器下载目录", 3000, "info");
    });
    const eudicBtn = root.querySelector("#syfe-wordbook-eudic") as HTMLButtonElement;
    eudicBtn.addEventListener("click", () => {
        const host = plugin ?? (window as any).syfePlugin as Plugin | undefined;
        if (!host) {
            showMessage("没有拿到插件实例，无法保存欧路配置", 3000, "error");
            return;
        }
        void openEudicSyncDialog(host);
    });
    reviewBtn.addEventListener("click", () => {
        reviewQueue = dueWordbookEntries();
        if (!reviewQueue.length) {
            showMessage("当前没有到期生词", 2000, "info");
            return;
        }
        reviewIndex = 0;
        revealed = false;
        mode = "review";
        render();
    });
    clearBtn.addEventListener("click", () => {
        const count = getWordbookEntries().length;
        if (!count) return;
        confirm("清空生词本", `删除全部 ${count} 个生词？此操作不可恢复。`, () => {
            for (const entry of getWordbookEntries()) removeWordbookEntry(entry.word);
            showMessage(`已清空 ${count} 个生词`, 2000, "info");
            mode = "list";
            renderList();
        }, () => {});
    });

    render();
}
