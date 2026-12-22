// 语音朗读动作：读取当前笔记/选区/文件/光标后文，调用 TTS 引擎，支持 AI 概括后朗读。
import {showMessage} from "siyuan";
import {getVisibleMarkdownContent} from "../tabs/markdown-tab";
import {readTextFile} from "../api/file";
import {loadModelHub, chatModel, toAiConfig} from "../api/model-hub";
import {chatCompletion} from "../api/ai";
import {
    tts, ttsSupported, loadVoiceSettings, resolveVoiceSummaryApiConfig, type VoiceSettings, type TtsItemKind,
} from "./tts-engine";
import {ensureVoiceFloatingBar} from "./voice-floating";
import {basename} from "../utils/path";

export interface CurrentNoteText {
    title: string;
    text: string;
    path?: string;
    /** Markdown 页签实例，用于读取 CM6 光标位置 */
    tab?: any;
    /** 从光标朗读时记录起始偏移 */
    cursorOffset?: number;
}

export interface VoiceTextOptions {
    settings?: VoiceSettings;
    prepared?: boolean;
    kind?: TtsItemKind;
    path?: string;
    startSegment?: number;
}

export function getSelectedText(): string {
    try {
        return String(window.getSelection?.()?.toString() || "").trim();
    } catch {
        return "";
    }
}

// 获取当前可朗读文本：可见 Markdown 页签 → 思源原生文档编辑区 → 当前选区。
export function getCurrentNoteText(plugin: any): CurrentNoteText | null {
    try {
        const info = getVisibleMarkdownContent(plugin);
        if (info && info.text && info.text.trim()) {
            const title = basename(info.path || "").replace(/\.[^.]+$/, "");
            return {title, text: info.text, path: info.path, tab: info.tab};
        }
    } catch {
        // 忽略，继续尝试思源原生文档
    }
    const prolyles = Array.from(document.querySelectorAll(".protyle-wysiwyg")) as HTMLElement[];
    for (const protyle of prolyles) {
        if (!protyle.isConnected || protyle.offsetParent === null) continue;
        const text = (protyle.innerText || protyle.textContent || "").trim();
        if (!text) continue;
        const root = protyle.closest(".protyle") || document;
        const titleEl = root.querySelector(".protyle-title__input, .protyle-title") as HTMLElement | null;
        const title = (titleEl?.textContent || titleEl?.getAttribute("data-title") || "").trim() || "当前文档";
        return {title, text};
    }
    const sel = getSelectedText();
    if (sel) return {title: "选中内容", text: sel};
    return null;
}

// 思源原生文档编辑区的选区锚点相对正文的字符偏移（用于从光标朗读）。
function getProtyleSelectionOffset(): number | null {
    try {
        const sel = window.getSelection?.();
        if (!sel || !sel.rangeCount || !sel.anchorNode) return null;
        const anchorEl = sel.anchorNode.nodeType === 1
            ? sel.anchorNode as Element
            : sel.anchorNode.parentElement;
        const protyle = anchorEl?.closest?.(".protyle-wysiwyg") as HTMLElement | null;
        if (!protyle || !protyle.isConnected || protyle.offsetParent === null) return null;
        const range = document.createRange();
        range.selectNodeContents(protyle);
        range.setEnd(sel.anchorNode, sel.anchorOffset);
        return range.toString().length;
    } catch {
        return null;
    }
}

// 从当前光标位置截取到文末；无法定位光标时回退为全文。
export function getCurrentNoteTextFromCursor(plugin: any): CurrentNoteText | null {
    const info = getCurrentNoteText(plugin);
    if (!info) return null;
    let offset: number | null = null;
    try {
        const caret = info.tab?._cm6?.getCaret?.();
        if (caret && typeof caret.offset === "number") offset = caret.offset;
    } catch {
        // 忽略，继续尝试原生编辑区选区
    }
    if (offset === null) offset = getProtyleSelectionOffset();
    if (offset === null) {
        return {...info, title: `${info.title} · 从光标`};
    }
    const safe = Math.max(0, Math.min(info.text.length, offset));
    const tail = info.text.slice(safe).trim();
    if (!tail) return null;
    return {...info, title: `${info.title} · 从光标`, text: tail, cursorOffset: safe};
}

export async function speakText(
    plugin: any,
    rawText: string,
    title = "",
    opts?: VoiceTextOptions,
): Promise<boolean> {
    const text = String(rawText || "").trim();
    if (!text) {
        showMessage("没有可朗读的文本", 3000, "info");
        return false;
    }
    try {
        const settings = opts?.settings || await loadVoiceSettings(plugin);
        if (settings.engine !== "edge" && !ttsSupported()) {
            showMessage("当前环境不支持系统语音朗读（缺少 Web Speech API）。可改用 Edge 在线语音或「媒体录制」录音。", 5000, "error");
            return false;
        }
        ensureVoiceFloatingBar(plugin, () => {
            if (typeof plugin?.openVoicePanel === "function") plugin.openVoicePanel();
            else window.dispatchEvent(new CustomEvent("syfe-voice-open-panel"));
        });
        await tts.speak(text, {
            title,
            settings,
            prepared: opts?.prepared,
            kind: opts?.kind,
            path: opts?.path,
            startSegment: opts?.startSegment,
        });
        return true;
    } catch (e) {
        showMessage(`朗读失败：${e instanceof Error ? e.message : String(e)}`, 6000, "error");
        return false;
    }
}

export async function enqueueText(
    plugin: any,
    rawText: string,
    title = "",
    opts?: VoiceTextOptions,
): Promise<boolean> {
    const text = String(rawText || "").trim();
    if (!text) return false;
    try {
        const settings = opts?.settings || await loadVoiceSettings(plugin);
        return await tts.enqueue(text, {
            title,
            kind: opts?.kind,
            path: opts?.path,
            prepared: opts?.prepared,
            settings,
        });
    } catch (e) {
        showMessage(`加入队列失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
        return false;
    }
}

export async function speakCurrentNote(plugin: any): Promise<void> {
    const info = getCurrentNoteText(plugin);
    if (!info) {
        showMessage("没有找到可朗读的当前笔记（请先打开 Markdown 文件或思源文档）", 4000, "info");
        return;
    }
    await speakText(plugin, info.text, info.title, {path: info.path, kind: "note"});
}

export async function speakCurrentNoteFromCursor(plugin: any): Promise<void> {
    const full = getCurrentNoteText(plugin);
    if (!full) {
        showMessage("没有找到可朗读的当前笔记（请先打开 Markdown 文件或思源文档）", 4000, "info");
        return;
    }
    const from = getCurrentNoteTextFromCursor(plugin);
    if (!from) {
        showMessage("光标之后没有可朗读的文本", 3000, "info");
        return;
    }
    await speakText(plugin, from.text, from.title, {path: from.path, kind: "cursor"});
}

export async function enqueueCurrentNote(plugin: any): Promise<void> {
    const info = getCurrentNoteText(plugin);
    if (!info) {
        showMessage("没有找到可加入队列的当前笔记（请先打开 Markdown 文件或思源文档）", 4000, "info");
        return;
    }
    const settings = await loadVoiceSettings(plugin);
    try {
        const added = await tts.enqueue(info.text, {
            title: info.title,
            kind: "note",
            path: info.path,
            settings,
        });
        showMessage(added ? `已把「${info.title}」加入朗读队列` : "当前笔记已在朗读队列中", 2500, "info");
    } catch (e) {
        showMessage(`加入队列失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
    }
}

export function togglePauseVoice(): void {
    tts.toggle();
}

export async function speakSelection(plugin: any): Promise<void> {
    const sel = getSelectedText();
    if (!sel) {
        showMessage("请先选中要朗读的文本", 3000, "info");
        return;
    }
    await speakText(plugin, sel, "选中内容", {kind: "selection"});
}

export async function speakFile(plugin: any, path: string): Promise<void> {
    try {
        const title = basename(path).replace(/\.[^.]+$/, "");
        const info = getVisibleMarkdownContent(plugin);
        let text = "";
        if (info && info.path === path && info.text.trim()) text = info.text;
        else text = await readTextFile(path);
        await speakText(plugin, text, title, {path, kind: "note"});
    } catch (e) {
        showMessage(`读取文件失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
    }
}

function summaryRatioGuide(ratio: number): string {
    if (ratio <= 1) return "只保留一句核心结论";
    if (ratio <= 5) return "极简要点，只留结论和关键数字";
    if (ratio <= 10) return "提炼核心论点与关键数据";
    if (ratio <= 20) return "提炼核心内容、关键论据与结论，忽略章节标题";
    if (ratio <= 30) return "保留核心内容和关键细节";
    if (ratio <= 40) return "较完整地保留主要内容和脉络";
    return "接近半文摘，保留主要细节";
}

export async function summarizeTextForSpeech(plugin: any, text: string, ratioOverride?: number): Promise<string> {
    const source = String(text || "").trim();
    if (!source) throw new Error("没有可概括的文本");
    const settings = await loadVoiceSettings(plugin);
    const customSummaryApi = resolveVoiceSummaryApiConfig(settings);
    let cfg;
    if (customSummaryApi) {
        cfg = {
            baseUrl: customSummaryApi.baseUrl,
            apiKey: customSummaryApi.apiKey,
            model: customSummaryApi.model,
            systemPrompt: "",
        };
    } else {
        const hub = await loadModelHub(plugin);
        const model = chatModel(hub);
        if (!model) throw new Error("还没有配置默认对话模型，请先在「AI 模型管理」里设置，或在语音设置里填写自定义摘要 API");
        cfg = toAiConfig(model);
    }
    const ratio = Math.max(1, Math.min(50, Number(ratioOverride ?? settings.summaryRatio) || 20));
    const targetChars = Math.max(30, Math.round(source.length * ratio / 100));
    const summary = await chatCompletion(cfg, [
        {
            role: "system",
            content: `你是语音朗读助手。你的输出会被直接送进语音合成引擎朗读。请把用户提供的笔记概括为约 ${targetChars} 字以内的摘要（${summaryRatioGuide(ratio)}）。使用与原文相同的语言，只输出摘要正文，不要标题、列表符号、Markdown、思考过程或“以下是摘要”之类的引导语；保留关键结论、数据和必要背景，语气自然、适合口播，像同事当面讲重点。`,
        },
        {role: "user", content: source.slice(0, 12000)},
    ], {temperature: 0.3});
    const out = String(summary || "").trim();
    if (!out) throw new Error("AI 没有返回摘要内容");
    return out;
}

export async function explainAndSpeak(
    plugin: any,
    text: string,
    title = "",
    opts?: {onSummary?: (summary: string) => void; speak?: boolean; path?: string; kind?: TtsItemKind; summaryRatio?: number},
): Promise<string> {
    showMessage("正在用 AI 生成朗读摘要…", 2500, "info");
    const summary = await summarizeTextForSpeech(plugin, text, opts?.summaryRatio);
    opts?.onSummary?.(summary);
    if (opts?.speak !== false) {
        await speakText(plugin, summary, title ? `${title}（摘要）` : "AI 摘要", {
            prepared: true,
            path: opts?.path,
            kind: opts?.kind || "summary",
        });
    }
    return summary;
}

export async function speakCurrentNoteSummarized(plugin: any): Promise<void> {
    const info = getCurrentNoteText(plugin);
    if (!info) {
        showMessage("没有找到可概括的当前笔记", 4000, "info");
        return;
    }
    try {
        await explainAndSpeak(plugin, info.text, info.title, {path: info.path, kind: "summary"});
    } catch (e) {
        showMessage(`AI 概括失败：${e instanceof Error ? e.message : String(e)}`, 6000, "error");
    }
}

export async function speakFileSummarized(plugin: any, path: string): Promise<void> {
    try {
        const title = basename(path).replace(/\.[^.]+$/, "");
        const info = getVisibleMarkdownContent(plugin);
        const text = (info && info.path === path && info.text.trim()) ? info.text : await readTextFile(path);
        await explainAndSpeak(plugin, text, title, {path, kind: "summary"});
    } catch (e) {
        showMessage(`AI 概括失败：${e instanceof Error ? e.message : String(e)}`, 6000, "error");
    }
}

export function stopVoice(): void {
    tts.stop();
}

export function pauseResumeVoice(): void {
    tts.toggle();
}