// 生词本弹窗:列表 + 到期复习(SM-2 简化版)。
import {Dialog, confirm, showMessage} from "siyuan";
import {
    dueWordbookEntries,
    getWordbookEntries,
    removeWordbookEntry,
    reviewWordbookEntry,
    wordbookDueCount,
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

export function openWordbookDialog(): void {
    const dlg = new Dialog({
        title: "生词本",
        width: "600px",
        height: "72vh",
        content: `<div class="syfe-wordbook">
    <div class="syfe-wordbook__head">
        <div class="syfe-wordbook__title">全部单词<span id="syfe-wordbook-count"></span></div>
        <button class="b3-button b3-button--outline" id="syfe-wordbook-review">开始复习</button>
    </div>
    <div class="syfe-wordbook__search">
        <input class="b3-text-field fn__flex-1" id="syfe-wordbook-query" placeholder="搜索单词或释义…" />
    </div>
    <div class="syfe-wordbook__body" id="syfe-wordbook-body"></div>
    <div class="syfe-wordbook__foot">
        <span>复习使用 SM-2 简化算法；忘记的词 10 分钟后再次出现。</span>
        <button class="b3-button b3-button--text" id="syfe-wordbook-clear">清空生词本</button>
    </div>
</div>`,
    });
    const root = dlg.element;
    const body = root.querySelector("#syfe-wordbook-body") as HTMLElement;
    const countEl = root.querySelector("#syfe-wordbook-count") as HTMLElement;
    const queryEl = root.querySelector("#syfe-wordbook-query") as HTMLInputElement;
    const reviewBtn = root.querySelector("#syfe-wordbook-review") as HTMLButtonElement;
    let mode: "list" | "review" = "list";
    let reviewQueue: WordbookEntry[] = [];
    let reviewIndex = 0;
    let revealed = false;

    const renderList = (): void => {
        const now = Date.now();
        const all = getWordbookEntries();
        const due = wordbookDueCount(now);
        countEl.textContent = `${all.length} 个词${due ? ` · ${due} 个待复习` : ""}`;
        reviewBtn.disabled = due === 0;
        const query = queryEl.value.trim().toLowerCase();
        const entries = query
            ? all.filter(e => e.word.toLowerCase().includes(query) || e.definition.toLowerCase().includes(query))
            : all;
        if (!all.length) {
            body.innerHTML = `<div class="syfe-wordbook__empty">生词本为空。查词后点「加入生词本」即可收录。</div>`;
            return;
        }
        if (!entries.length) {
            body.innerHTML = `<div class="syfe-wordbook__empty">没有匹配「${escapeHTML(queryEl.value.trim())}」的词。</div>`;
            return;
        }
        body.innerHTML = entries.map(entry => `<div class="syfe-wordbook__row" data-word="${escapeHTML(entry.word)}">
    <div class="syfe-wordbook__main">
        <div class="syfe-wordbook__wordline">
            <span class="syfe-wordbook__word">${escapeHTML(entry.word)}</span>
            <span class="syfe-wordbook__phonetic">${escapeHTML(entry.phonetic || "")}</span>
        </div>
        <div class="syfe-wordbook__def">${escapeHTML(entry.definition)}</div>
        <div class="syfe-wordbook__meta">${dueLabel(entry, now)} · 复习 ${entry.reps} 次</div>
    </div>
    <button class="b3-button b3-button--text syfe-wordbook__del" data-del="${escapeHTML(entry.word)}" title="从生词本移除">×</button>
</div>`).join("");
    };

    const renderReview = (): void => {
        countEl.textContent = `复习 ${reviewIndex + 1} / ${reviewQueue.length}`;
        reviewBtn.disabled = true;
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
        else renderList();
    };

    body.addEventListener("click", (ev: MouseEvent) => {
        const target = ev.target as HTMLElement | null;
        const del = target?.closest?.("[data-del]") as HTMLElement | null;
        if (!del) return;
        ev.stopPropagation();
        const word = del.dataset.del || "";
        if (removeWordbookEntry(word)) {
            showMessage(`已移除「${word}」`, 1800, "info");
            renderList();
        }
    });
    queryEl.addEventListener("input", () => {
        if (mode === "list") renderList();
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
    root.querySelector("#syfe-wordbook-clear")?.addEventListener("click", () => {
        const count = getWordbookEntries().length;
        if (!count) return;
        confirm("清空生词本", `删除全部 ${count} 个生词？此操作不可恢复。`, () => {
            for (const entry of getWordbookEntries()) removeWordbookEntry(entry.word);
            showMessage(`已清空 ${count} 个生词`, 2000, "info");
            renderList();
        }, () => {});
    });

    render();
}
