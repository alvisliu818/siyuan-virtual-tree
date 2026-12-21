// 生词本弹窗:列表 / 手动添加编辑 / 导出 / 到期复习(SM-2 简化版) / 欧路同步入口。
import {Dialog, confirm, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {openEudicSyncDialog} from "./eudic-sync-dialog";
import {getDictionarySettings} from "../utils/local-dictionary";
import {
    DEFAULT_WORDBOOK_CATEGORY,
    addWordbookEntry,
    exportWordbookMarkdown,
    findWordbookEntry,
    getWordbookEntries,
    removeWordbookEntry,
    reviewWordbookEntry,
    updateWordbookEntry,
    wordbookCategories,
    wordbookPosTags,
    wordbookReviewQueue,
    wordbookStats,
    type WordbookEntry,
    type WordbookReviewMode,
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

function reviewLimitOption(): {limit?: number} {
    try {
        const limit = getDictionarySettings().dailyReviewLimit;
        return limit > 0 ? {limit} : {};
    } catch {
        return {};
    }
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
    category: string;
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
        <select class="b3-select syfe-wordbook__category-filter" id="syfe-wordbook-category-filter" title="按分类筛选；开始复习时仅复习当前分类">
            <option value="all">全部分类</option>
        </select>
        <select class="b3-select syfe-wordbook__review-mode" id="syfe-wordbook-review-mode" title="闪卡复习模式">
            <option value="due">到期复习</option>
            <option value="all">全部闪卡</option>
            <option value="random">随机闪卡</option>
            <option value="category">当前分类闪卡</option>
        </select>
    </div>
    <div class="syfe-wordbook__body" id="syfe-wordbook-body"></div>
    <div class="syfe-wordbook__foot">
        <span>SM-2 间隔复习（首次 1 天、第二次 6 天，之后按熟练度递增；忘记 10 分钟后再出现）；支持按分类、全部或随机抽卡，复习均会更新 SM-2 进度。</span>
        <button class="b3-button b3-button--text" id="syfe-wordbook-clear">清空生词本</button>
    </div>
</div>`,
    });
    const root = dlg.element;
    const body = root.querySelector("#syfe-wordbook-body") as HTMLElement;
    const headingEl = root.querySelector("#syfe-wordbook-heading") as HTMLElement;
    const countEl = root.querySelector("#syfe-wordbook-count") as HTMLElement;
    const queryEl = root.querySelector("#syfe-wordbook-query") as HTMLInputElement;
    const categoryFilterEl = root.querySelector("#syfe-wordbook-category-filter") as HTMLSelectElement;
    const reviewModeEl = root.querySelector("#syfe-wordbook-review-mode") as HTMLSelectElement;
    const reviewBtn = root.querySelector("#syfe-wordbook-review") as HTMLButtonElement;
    const addBtn = root.querySelector("#syfe-wordbook-add") as HTMLButtonElement;
    const exportBtn = root.querySelector("#syfe-wordbook-export") as HTMLButtonElement;
    const clearBtn = root.querySelector("#syfe-wordbook-clear") as HTMLButtonElement;
    let mode: "list" | "review" | "edit" = "list";
    let selectedCategory = "all";
    let reviewMode: WordbookReviewMode = "due";
    let reviewQueue: WordbookEntry[] = [];
    let reviewIndex = 0;
    let revealed = false;
    let editingWord: string | null = null;
    let draft: WordbookDraft = {word: "", phonetic: "", definition: "", context: "", category: DEFAULT_WORDBOOK_CATEGORY};

    const renderList = (): void => {
        const now = Date.now();
        const all = getWordbookEntries();
        const stats = wordbookStats(now);
        const cats = wordbookCategories();
        if (selectedCategory !== "all" && !cats.some(c => c.name === selectedCategory)) selectedCategory = "all";
        categoryFilterEl.innerHTML = `<option value="all">全部分类（${stats.total}）</option>`
            + cats.map(c => `<option value="${escapeHTML(c.name)}">${escapeHTML(c.name)}（${c.count}）</option>`).join("");
        categoryFilterEl.value = selectedCategory;
        reviewModeEl.value = reviewMode;
        const countParts = [`${stats.words} 个单词`];
        if (stats.phrases) countParts.push(`${stats.phrases} 个短语`);
        if (cats.length > 1 || (cats.length === 1 && cats[0].name !== DEFAULT_WORDBOOK_CATEGORY)) countParts.push(`${cats.length} 个分类`);
        if (stats.due) countParts.push(`${stats.due} 个待复习`);
        if (stats.reviewedToday) countParts.push(`今日复习 ${stats.reviewedToday}`);
        headingEl.textContent = selectedCategory === "all" ? "全部单词" : `分类：${selectedCategory}`;
        countEl.textContent = countParts.join(" · ");
        queryEl.disabled = false;
        categoryFilterEl.disabled = false;
        reviewModeEl.disabled = false;
        const previewQueue = wordbookReviewQueue(reviewMode, {category: selectedCategory, now, ...reviewLimitOption()});
        reviewBtn.disabled = previewQueue.length === 0;
        reviewBtn.title = previewQueue.length ? `当前模式可复习 ${previewQueue.length} 个词` : "当前筛选下没有可复习的词";
        addBtn.disabled = false;
        exportBtn.disabled = stats.total === 0;
        clearBtn.disabled = stats.total === 0;
        const query = queryEl.value.trim().toLowerCase();
        const entries = all.filter(e => {
            if (selectedCategory !== "all" && e.category !== selectedCategory) return false;
            if (!query) return true;
            return e.word.toLowerCase().includes(query) || e.definition.toLowerCase().includes(query);
        });
        if (!all.length) {
            body.innerHTML = `<div class="syfe-wordbook__empty">生词本为空。点「添加」手动收录，或用查词后点「加入生词本」。</div>`;
            return;
        }
        if (!entries.length) {
            body.innerHTML = `<div class="syfe-wordbook__empty">当前分类/搜索下没有匹配「${escapeHTML(queryEl.value.trim() || selectedCategory)}」的词。</div>`;
            return;
        }
        body.innerHTML = entries.map(entry => {
            const posTags = wordbookPosTags(entry.definition);
            const posHtml = posTags.map(t => `<span class="syfe-wordbook__pos">${escapeHTML(t)}</span>`).join("");
            return `<div class="syfe-wordbook__row" data-word="${escapeHTML(entry.word)}">
    <div class="syfe-wordbook__main" data-edit="${escapeHTML(entry.word)}" title="点击编辑">
        <div class="syfe-wordbook__wordline">
            <span class="syfe-wordbook__word">${escapeHTML(entry.word)}</span>
            ${isPhrase(entry.word) ? `<span class="syfe-wordbook__kind">短语</span>` : ""}
            <span class="syfe-wordbook__category">${escapeHTML(entry.category || DEFAULT_WORDBOOK_CATEGORY)}</span>
            ${posHtml}
            <span class="syfe-wordbook__phonetic">${escapeHTML(entry.phonetic || "")}</span>
        </div>
        <div class="syfe-wordbook__def">${escapeHTML(entry.definition)}</div>
        <div class="syfe-wordbook__meta">${dueLabel(entry, now)} · 复习 ${entry.reps} 次</div>
    </div>
    <button class="b3-button b3-button--text syfe-wordbook__edit" data-edit="${escapeHTML(entry.word)}" title="编辑">编辑</button>
    <button class="b3-button b3-button--text syfe-wordbook__del" data-del="${escapeHTML(entry.word)}" title="从生词本移除">×</button>
</div>`;
        }).join("");
    };

    const renderEditor = (): void => {
        headingEl.textContent = editingWord ? "编辑词条" : "添加词条";
        countEl.textContent = "";
        queryEl.disabled = true;
        categoryFilterEl.disabled = true;
        reviewModeEl.disabled = true;
        reviewBtn.disabled = true;
        addBtn.disabled = true;
        exportBtn.disabled = true;
        clearBtn.disabled = true;
        const wordReadonly = editingWord ? " readonly" : "";
        const existingCategories = wordbookCategories().map(c => `<option value="${escapeHTML(c.name)}"></option>`).join("");
        body.innerHTML = `<div class="syfe-wordbook__editor">
    <div class="syfe-wordbook__field">
        <label for="syfe-wordbook-word">单词或短语</label>
        <input class="b3-text-field" id="syfe-wordbook-word" value="${escapeHTML(draft.word)}" placeholder="例如 example 或 give up"${wordReadonly} />
    </div>
    <div class="syfe-wordbook__row-fields">
        <div class="syfe-wordbook__field">
            <label for="syfe-wordbook-phonetic">音标（可选）</label>
            <input class="b3-text-field" id="syfe-wordbook-phonetic" value="${escapeHTML(draft.phonetic)}" placeholder="/ɪɡˈzɑːmpl/" />
        </div>
        <div class="syfe-wordbook__field">
            <label for="syfe-wordbook-category">分类</label>
            <input class="b3-text-field" id="syfe-wordbook-category" list="syfe-wordbook-category-list" value="${escapeHTML(draft.category)}" placeholder="未分类" />
            <datalist id="syfe-wordbook-category-list">${existingCategories}</datalist>
        </div>
    </div>
    <div class="syfe-wordbook__field">
        <label for="syfe-wordbook-definition">释义</label>
        <textarea class="b3-text-field fn__block" id="syfe-wordbook-definition" rows="4" placeholder="中文或英文释义，可带 [noun]/[verb] 等词性标签">${escapeHTML(draft.definition)}</textarea>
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
        const categoryEl = body.querySelector("#syfe-wordbook-category") as HTMLInputElement;
        const definitionEl = body.querySelector("#syfe-wordbook-definition") as HTMLTextAreaElement;
        const contextEl = body.querySelector("#syfe-wordbook-context") as HTMLTextAreaElement;
        const save = (): void => {
            const word = wordEl.value.trim();
            const definition = definitionEl.value.trim();
            const category = categoryEl.value.trim() || DEFAULT_WORDBOOK_CATEGORY;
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
                    category,
                });
                showMessage(`已更新「${editingWord}」`, 1800, "info");
            } else if (findWordbookEntry(word)) {
                const patch: {definition: string; phonetic?: string; context?: string; category?: string} = {definition, category};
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
                    category,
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
        categoryFilterEl.disabled = true;
        reviewModeEl.disabled = true;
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
    <div class="syfe-wordbook__cardmeta">
        <span class="syfe-wordbook__category">${escapeHTML(entry.category || DEFAULT_WORDBOOK_CATEGORY)}</span>
        ${wordbookPosTags(entry.definition).map(t => `<span class="syfe-wordbook__pos">${escapeHTML(t)}</span>`).join("")}
    </div>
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
                category: entry?.category || DEFAULT_WORDBOOK_CATEGORY,
            };
        } else {
            draft = {
                word: "",
                phonetic: "",
                definition: "",
                context: "",
                category: selectedCategory !== "all" ? selectedCategory : DEFAULT_WORDBOOK_CATEGORY,
            };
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
    categoryFilterEl.addEventListener("change", () => {
        selectedCategory = categoryFilterEl.value || "all";
        if (mode === "list") renderList();
    });
    reviewModeEl.addEventListener("change", () => {
        const next = reviewModeEl.value;
        reviewMode = next === "all" || next === "random" || next === "category" ? next : "due";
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
        const queue = wordbookReviewQueue(reviewMode, {category: selectedCategory, ...reviewLimitOption()});
        if (!queue.length) {
            showMessage(reviewMode === "due" ? "当前筛选下没有到期生词" : "当前筛选下没有可复习的词", 2200, "info");
            return;
        }
        reviewQueue = queue;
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
