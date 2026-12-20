// AI 对话语音口令与语音对话（参考 llm-hub voiceChat / speechPopup 按功能并入）。
//
// 参考实现通过外部 speech-popup 进程把听写结果粘贴进输入框，再用「发送口令」
// 或明文标记决定是否自动发送。这里保留同样的文本判定契约，同时提供本机
// Web Speech Recognition 连续听写的入口；纯函数零依赖，可在测试中直接验证。

export const DEFAULT_VOICE_SUBMIT_PHRASE = "发送";
export const VOICE_CHAT_MARKER = "⟦voice-chat⟧";

const TRAILING_PUNCTUATION = new Set([".", "!", "?", "。", "！", "？", ",", "，", "、"]);

function trimTrailingVoicePunctuation(text: string): string {
    let end = text.length;
    while (end > 0) {
        const char = text[end - 1];
        if (!/\s/u.test(char) && !TRAILING_PUNCTUATION.has(char)) break;
        end--;
    }
    return text.slice(0, end);
}

/** 自定义发送口令；留空时使用当前语言默认的「发送」。 */
export function effectiveVoiceSubmitPhrase(customPhrase = ""): string {
    return String(customPhrase ?? "").trim() || DEFAULT_VOICE_SUBMIT_PHRASE;
}

/**
 * 若文本末尾出现发送口令，返回去掉口令后的正文与命中的口令。
 * 仅在末尾匹配，避免普通文本里提到「发送」就被误发送；拉丁口令要求词边界。
 */
export function resolveVoiceSubmitText(value: string, customPhrase = ""): {text: string; phrase: string} | null {
    const phrase = effectiveVoiceSubmitPhrase(customPhrase);
    if (!phrase) return null;
    const combined = String(value ?? "");
    const withoutPunctuation = trimTrailingVoicePunctuation(combined);
    const phraseStart = withoutPunctuation.length - phrase.length;
    if (phraseStart < 0) return null;
    if (!withoutPunctuation.toLocaleLowerCase().endsWith(phrase.toLocaleLowerCase())) return null;
    // 不把 "resend it" 这类单词后缀误当口令；无空格分隔的文字不受影响。
    if (/^[A-Za-z0-9]/.test(phrase) && phraseStart > 0 && /[A-Za-z0-9]/.test(withoutPunctuation[phraseStart - 1])) {
        return null;
    }
    return {
        text: withoutPunctuation.slice(0, -phrase.length).trim(),
        phrase,
    };
}

/** 在选区位置粘贴文本后，检查合并结果末尾是否带有发送口令。 */
export function resolveVoiceSubmitPaste(
    value: string,
    pastedText: string,
    selectionStart: number,
    selectionEnd: number,
    customPhrase = "",
): {text: string; phrase: string} | null {
    const start = Math.max(0, Math.min(Number.isFinite(selectionStart) ? selectionStart : value.length, value.length));
    const end = Math.max(start, Math.min(Number.isFinite(selectionEnd) ? selectionEnd : start, value.length));
    const combined = value.slice(0, start) + String(pastedText ?? "") + value.slice(end);
    return resolveVoiceSubmitText(combined, customPhrase);
}

/**
 * 识别带明文标记 `⟦voice-chat⟧` 的粘贴（来自语音弹窗/语音会话）。
 * 无标记返回 null；只有标记（去掉后为空）返回 end=true，表示结束语音会话。
 */
export function resolveConversationPaste(
    value: string,
    pastedText: string,
    selectionStart: number,
    selectionEnd: number,
): {end: boolean; text: string} | null {
    const pasted = String(pastedText ?? "");
    if (!pasted.includes(VOICE_CHAT_MARKER)) return null;
    const start = Math.max(0, Math.min(Number.isFinite(selectionStart) ? selectionStart : value.length, value.length));
    const end = Math.max(start, Math.min(Number.isFinite(selectionEnd) ? selectionEnd : start, value.length));
    const combined = value.slice(0, start) + pasted + value.slice(end);
    const spoken = resolveVoiceSubmitText(combined, VOICE_CHAT_MARKER);
    if (!spoken) return null;
    return {end: !spoken.text, text: spoken.text};
}

/** 在光标处插入听写文本；已有正文且末尾无空白时补一个分隔空格。 */
export function insertDictationAtCaret(
    value: string,
    inserted: string,
    selectionStart: number,
    selectionEnd: number,
): {value: string; caret: number} {
    const src = String(value ?? "");
    const start = Math.max(0, Math.min(Number.isFinite(selectionStart) ? selectionStart : src.length, src.length));
    const end = Math.max(start, Math.min(Number.isFinite(selectionEnd) ? selectionEnd : start, src.length));
    const before = src.slice(0, start);
    const text = String(inserted ?? "");
    const separator = text && before && !/\s$/.test(before) ? " " : "";
    return {
        value: before + separator + text + src.slice(end),
        caret: before.length + separator.length + text.length,
    };
}

/** 语音对话自动朗读开启时附加到系统提示，让模型输出适合朗读的简短口语化回答。 */
export function buildReadAloudSystemPrompt(): string {
    return [
        "自动朗读已开启：回答会交给语音合成器朗读，而不是只显示在屏幕上。",
        "请用用户的语言，以简短、自然、适合口语朗读的句子直接回答；先给结论，不要开场白、复述问题或结尾寒暄。",
        "不要使用标题、项目符号、表格、代码块、URL 或文件路径，因为它们会被朗读成标点或被丢弃。",
        "如果必须展示代码、长列表等书面内容，先用一两句话说明，并尽量保持书面部分简短；确实需要较长回答时，先给摘要并询问是否继续。",
    ].join(" ");
}

export function speechRecognitionCtor(win: any = typeof window !== "undefined" ? window : null): any {
    return win ? (win.SpeechRecognition || win.webkitSpeechRecognition || null) : null;
}