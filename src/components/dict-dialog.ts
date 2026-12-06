// 查词弹窗(FleurDict 的最小交互):输入/选中单词 → 在线词典释义 → 加入生词本。
import {Dialog, showMessage} from "siyuan";
import {lookupDictionary, normalizeWord, type DictionaryResult} from "../utils/dictionary";
import {addWordbookEntry, findWordbookEntry, removeWordbookEntry} from "../utils/wordbook";
import {openWordbookDialog} from "./wordbook-dialog";

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function summaryOf(result: DictionaryResult): string {
    const first = result.meanings[0];
    if (!first) return "";
    const pos = first.partOfSpeech && first.partOfSpeech !== "—" ? `[${first.partOfSpeech}] ` : "";
    return `${pos}${first.definitions[0]?.definition || ""}`.trim();
}

export function openDictDialog(rawWord = "", context = ""): void {
    let seed = rawWord;
    if (!seed) {
        try {
            const selected = window.getSelection()?.toString().trim() || "";
            if (selected && selected.length <= 64 && !selected.includes("\n")) seed = selected;
        } catch { /* 忽略无选区 */ }
    }
    const initial = normalizeWord(seed);
    const dlg = new Dialog({
        title: "词典 · 查词",
        width: "560px",
        height: "72vh",
        content: `<div class="syfe-dict">
    <div class="syfe-dict__search">
        <input class="b3-text-field fn__flex-1" id="syfe-dict-input" placeholder="输入英文单词，例如 example" value="${escapeHTML(initial)}" />
        <button class="b3-button b3-button--outline" id="syfe-dict-lookup">查词</button>
    </div>
    <div class="syfe-dict__body" id="syfe-dict-body"><div class="syfe-dict__empty">输入单词后按回车或点「查词」。</div></div>
    <div class="syfe-dict__foot">
        <span>词典源：Free Dictionary API（需联网）</span>
        <button class="b3-button b3-button--text" id="syfe-dict-open-book">打开生词本</button>
    </div>
</div>`,
    });
    const root = dlg.element;
    const input = root.querySelector("#syfe-dict-input") as HTMLInputElement;
    const body = root.querySelector("#syfe-dict-body") as HTMLElement;
    let current: DictionaryResult | null = null;

    const renderActions = (): void => {
        if (!current) return;
        let actions = body.querySelector(".syfe-dict__actions") as HTMLElement | null;
        if (!actions) {
            actions = document.createElement("div");
            actions.className = "syfe-dict__actions";
            body.appendChild(actions);
        }
        const existing = findWordbookEntry(current.word);
        actions.innerHTML = "";
        if (existing) {
            const tip = document.createElement("span");
            tip.className = "syfe-dict__saved";
            tip.textContent = "已在生词本";
            actions.appendChild(tip);
            const remove = document.createElement("button");
            remove.className = "b3-button b3-button--text";
            remove.textContent = "移除";
            remove.addEventListener("click", () => {
                if (removeWordbookEntry(current!.word)) {
                    showMessage(`已从生词本移除「${current!.word}」`, 2000, "info");
                    renderActions();
                }
            });
            actions.appendChild(remove);
        } else {
            const add = document.createElement("button");
            add.className = "b3-button b3-button--outline";
            add.textContent = "加入生词本";
            add.addEventListener("click", () => {
                addWordbookEntry({
                    word: current!.word,
                    phonetic: current!.phonetic,
                    definition: summaryOf(current!),
                    context,
                });
                showMessage(`已加入生词本「${current!.word}」`, 2000, "info");
                renderActions();
            });
            actions.appendChild(add);
        }
    };

    const renderResult = (result: DictionaryResult): void => {
        const meanings = result.meanings.map((meaning) => {
            const list = meaning.definitions.map(d => `<li>${escapeHTML(d.definition)}${d.example ? `<div class="syfe-dict__example">例：${escapeHTML(d.example)}</div>` : ""}</li>`).join("");
            return `<div class="syfe-dict__meaning">
    <div class="syfe-dict__pos">${escapeHTML(meaning.partOfSpeech)}</div>
    <ol class="syfe-dict__defs">${list}</ol>
</div>`;
        }).join("");
        const audio = result.audio
            ? `<button class="b3-button b3-button--text syfe-dict__audio" title="播放发音">🔊</button>`
            : "";
        body.innerHTML = `<div class="syfe-dict__head">
    <div>
        <div class="syfe-dict__word">${escapeHTML(result.word)}</div>
        <div class="syfe-dict__phonetic">${escapeHTML(result.phonetic || "")}</div>
    </div>
    ${audio}
</div>
<div class="syfe-dict__meanings">${meanings}</div>`;
        body.querySelector(".syfe-dict__audio")?.addEventListener("click", () => {
            if (!result.audio) return;
            void new Audio(result.audio).play().catch(() => showMessage("发音播放失败", 2000, "error"));
        });
        renderActions();
    };

    const lookup = async (raw: string): Promise<void> => {
        const word = normalizeWord(raw);
        if (!word) {
            body.innerHTML = `<div class="syfe-dict__empty">请输入要查询的单词。</div>`;
            return;
        }
        body.innerHTML = `<div class="syfe-dict__empty">查询中…</div>`;
        try {
            const result = await lookupDictionary(word);
            current = result;
            renderResult(result);
        } catch (err: any) {
            current = null;
            body.innerHTML = `<div class="syfe-dict__empty syfe-dict__error">${escapeHTML(err?.message || String(err))}</div>`;
        }
    };

    const trigger = () => void lookup(input.value);
    root.querySelector("#syfe-dict-lookup")?.addEventListener("click", trigger);
    input.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            trigger();
        }
    });
    root.querySelector("#syfe-dict-open-book")?.addEventListener("click", () => openWordbookDialog());

    if (initial) void lookup(initial);
    else window.setTimeout(() => input.focus(), 30);
}
