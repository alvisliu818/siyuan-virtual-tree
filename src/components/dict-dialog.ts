// 查词弹窗(FleurDict 的最小交互):输入/选中单词 → 在线词典释义 → 加入生词本。
// 新增 AI 详解：把词、词典释义与当前语境交给已配置的对话模型，按中文讲解用法。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {chatCompletion} from "../api/ai";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {lookupDictionary, normalizeWord, type DictionaryResult} from "../utils/dictionary";
import {getDictionarySettings, listLocalDictionaries} from "../utils/local-dictionary";
import {buildFleurdictAiPrompt} from "../utils/fleurdict-ai";
import {addWordbookEntry, findWordbookEntry, removeWordbookEntry, wordbookDueCount} from "../utils/wordbook";
import {openLocalDictionaryManager} from "./local-dict-manager-dialog";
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

export function openDictDialog(rawWord = "", context = "", plugin?: Plugin): void {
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
        <input class="b3-text-field fn__flex-1" id="syfe-dict-input" placeholder="输入英文单词或短语，例如 example / give up" value="${escapeHTML(initial)}" />
        <button class="b3-button b3-button--outline" id="syfe-dict-lookup">查词</button>
        <button class="b3-button b3-button--text" id="syfe-dict-speak" title="朗读当前单词">发音</button>
        <button class="b3-button b3-button--text" id="syfe-dict-clip" title="从剪贴板读取单词">剪贴板</button>
    </div>
    <div class="syfe-dict__body" id="syfe-dict-body"><div class="syfe-dict__empty">输入单词或短语后按回车或点「查词」。</div></div>
    <div class="syfe-dict__foot">
        <span id="syfe-dict-source-tip"></span>
        <span id="syfe-dict-due"></span>
        <button class="b3-button b3-button--text" id="syfe-dict-manage">词典管理</button>
        <button class="b3-button b3-button--text" id="syfe-dict-open-book">打开生词本</button>
    </div>
</div>`,
    });
    const root = dlg.element;
    const input = root.querySelector("#syfe-dict-input") as HTMLInputElement;
    const body = root.querySelector("#syfe-dict-body") as HTMLElement;
    const sourceTipEl = root.querySelector("#syfe-dict-source-tip") as HTMLElement | null;
    let current: DictionaryResult | null = null;

    const updateSourceTip = (): void => {
        if (!sourceTipEl) return;
        try {
            const settings = getDictionarySettings();
            const localCount = listLocalDictionaries().length;
            const onlineLabel = settings.onlineSource === "youdao"
                ? "有道词典（需联网）"
                : settings.onlineSource === "free-dict"
                    ? "Free Dictionary API（需联网）"
                    : "有道优先 + Free Dictionary 回退（需联网）";
            sourceTipEl.textContent = `本地词典 ${localCount} 本${settings.preferLocal ? "（本地优先）" : "（未启用本地优先）"} · ${onlineLabel}`;
        } catch {
            sourceTipEl.textContent = "词典源由设置决定";
        }
    };
    updateSourceTip();

    const explainWithAI = async (): Promise<void> => {
        if (!current) return;
        const word = current.word;
        const old = body.querySelector(".syfe-dict__ai");
        old?.remove();
        const box = document.createElement("div");
        box.className = "syfe-dict__ai";
        box.innerHTML = `<div class="syfe-dict__ai-title">AI 详解</div><div class="syfe-dict__ai-body">正在请求模型…</div>`;
        body.appendChild(box);
        try {
            const host = plugin || (window as any).syfePlugin;
            if (!host) throw new Error("找不到插件实例，无法读取模型配置");
            const hub = await loadModelHub(host);
            const model = chatModel(hub);
            if (!model) throw new Error("还没有可用的对话模型，请先在「AI 模型管理」里配置");
            const cfg = toAiConfig(model);
            const pair = buildFleurdictAiPrompt(
                "detail",
                word,
                [
                    current.phonetic ? `音标：${current.phonetic}` : "",
                    `词典释义：${summaryOf(current)}`,
                    context ? `当前语境：${context.slice(0, 300)}` : "",
                ].filter(Boolean).join("\n"),
                getDictionarySettings().aiDetailPrompt,
            );
            const answer = await chatCompletion(cfg, [
                {role: "system", content: pair.system},
                {role: "user", content: pair.prompt},
            ], {temperature: 0.3});
            box.querySelector(".syfe-dict__ai-body")!.textContent = answer;
        } catch (err: any) {
            box.querySelector(".syfe-dict__ai-body")!.textContent = `AI 详解失败：${err?.message || String(err)}`;
        }
    };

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
            tip.textContent = current!.autoAdded ? "已在生词本（自动收录）" : "已在生词本";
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
        const ai = document.createElement("button");
        ai.className = "b3-button b3-button--text";
        ai.textContent = "AI 详解";
        ai.title = "使用当前对话模型，结合词典释义与选中语境讲解";
        ai.addEventListener("click", () => void explainWithAI());
        actions.appendChild(ai);
    };

    const renderResult = (result: DictionaryResult): void => {
        body.querySelector(".syfe-dict__ai")?.remove();
        const meanings = result.meanings.map((meaning) => {
            const list = meaning.definitions.map(d => `<li>${escapeHTML(d.definition)}${d.example ? `<div class="syfe-dict__example">例：${escapeHTML(d.example)}</div>` : ""}</li>`).join("");
            const src = meaning.source ? `<span class="syfe-dict__pos-src">${escapeHTML(meaning.source)}</span>` : "";
            return `<div class="syfe-dict__meaning">
    <div class="syfe-dict__pos">${escapeHTML(meaning.partOfSpeech)}${src}</div>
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
        <div class="syfe-dict__source">来源：${escapeHTML(result.source)}</div>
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
            body.innerHTML = `<div class="syfe-dict__empty">请输入要查询的单词或短语。</div>`;
            return;
        }
        body.innerHTML = `<div class="syfe-dict__empty">查询中…</div>`;
        try {
            const result = await lookupDictionary(word, context);
            current = result;
            renderResult(result);
            updateSourceTip();
        } catch (err: any) {
            current = null;
            body.innerHTML = `<div class="syfe-dict__empty syfe-dict__error">${escapeHTML(err?.message || String(err))}</div>`;
        }
    };

    const trigger = () => void lookup(input.value);
    root.querySelector("#syfe-dict-lookup")?.addEventListener("click", trigger);
    root.querySelector("#syfe-dict-speak")?.addEventListener("click", () => {
        const word = (input.value || current?.word || "").trim();
        if (!word) return;
        try {
            const synth = window.speechSynthesis;
            if (!synth) throw new Error("当前环境不支持语音朗读");
            synth.cancel();
            const utter = new SpeechSynthesisUtterance(word);
            utter.lang = "en-US";
            utter.rate = 0.95;
            synth.speak(utter);
        } catch (err: any) {
            showMessage(err?.message || "发音播放失败", 2500, "error");
        }
    });
    root.querySelector("#syfe-dict-clip")?.addEventListener("click", async () => {
        try {
            const text = (await navigator.clipboard.readText()).trim();
            const word = normalizeWord(text);
            if (!word) {
                showMessage("剪贴板里没有可查询的单词", 2500, "info");
                return;
            }
            input.value = word;
            trigger();
        } catch (err: any) {
            showMessage(`读取剪贴板失败：${err?.message || err}`, 3000, "error");
        }
    });
    input.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            trigger();
        }
    });
    root.querySelector("#syfe-dict-open-book")?.addEventListener("click", () => openWordbookDialog());
    root.querySelector("#syfe-dict-manage")?.addEventListener("click", () => openLocalDictionaryManager(updateSourceTip));
    const dueEl = root.querySelector("#syfe-dict-due");
    if (dueEl) {
        try {
            const due = wordbookDueCount();
            dueEl.textContent = due > 0 ? `待复习 ${due}` : "";
        } catch { /* 词库未初始化时忽略 */ }
    }

    if (initial) void lookup(initial);
    else window.setTimeout(() => input.focus(), 30);
}
