// FleurDict 划词 AI 能力（AI 翻译 / AI 详解）：
// - 从编辑区右键、阅读模式右键、PDF 划词右键与浮条共用；
// - 支持「AI 详解」自定义系统提示词（aiDetailPrompt，{word} 占位符会被替换）；
// - 弹窗内可复制结果或插入当前可见 Markdown 笔记。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {chatCompletion} from "../api/ai";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {getDictionarySettings} from "./local-dictionary";
import {insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";

export type FleurAiKind = "translate" | "detail";

export const FLEUR_AI_TRANSLATE_SYSTEM = "你是一位专业翻译，擅长结合语境进行准确翻译。请翻译为流畅自然的中文。";
export const FLEUR_AI_DETAIL_DEFAULT_SYSTEM = `你是一位专业的英语教师，请用简体中文详细讲解用户给出的英文单词或短语。
请按以下结构输出：
1. 音标（如给出则参考，不要编造）
2. 核心含义与详细释义
3. 常见搭配
4. 词源与记忆方法（不确定时简要略过）
5. 近义辨析
6. 用法提示与一个自然例句
只依据可靠语言知识回答，不确定的内容明确说明。`;

export interface FleurAiPromptPair {
    system: string;
    prompt: string;
}

function escapeHTML(s: unknown): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    }[ch] as string));
}

/** 构造 AI 翻译/AI 详解的 system 与 user 消息（纯函数，便于在设置与测试中复用）。 */
export function buildFleurdictAiPrompt(kind: FleurAiKind, text: string, context = "", detailPrompt = ""): FleurAiPromptPair {
    const content = String(text || "").trim();
    const ctx = String(context || "").trim();
    if (kind === "translate") {
        const prompt = [
            `请翻译以下内容：\n${content.slice(0, 3000)}`,
            ctx && ctx !== content ? `\n上下文（仅供理解，不要翻译）：\n${ctx.slice(0, 500)}` : "",
            "\n只返回翻译结果，不要额外解释。",
        ].filter(Boolean).join("\n");
        return {system: FLEUR_AI_TRANSLATE_SYSTEM, prompt};
    }
    const custom = String(detailPrompt || "").trim();
    const system = custom ? custom.replace(/\{word\}/g, content) : FLEUR_AI_DETAIL_DEFAULT_SYSTEM;
    const prompt = [
        `请讲解以下英文内容：\n${content.slice(0, 500)}`,
        ctx ? `\n当前语境：\n${ctx.slice(0, 500)}` : "",
        "\n请使用简体中文，条理清晰，不要编造。",
    ].filter(Boolean).join("\n");
    return {system, prompt};
}

export interface FleurAiDialogOptions {
    /** 测试/自定义调用：直接提供回答，不访问模型接口 */
    runner?: (system: string, prompt: string) => Promise<string>;
}

/**
 * 打开 AI 翻译/AI 详解弹窗；不阻塞调用方，模型结果异步填入。
 */
export function openFleurAiDialog(
    plugin: Plugin | undefined,
    kind: FleurAiKind,
    text: string,
    context = "",
    options: FleurAiDialogOptions = {},
): Dialog {
    const content = String(text || "").trim().slice(0, 3000);
    const title = kind === "translate" ? "AI 翻译" : "AI 详解";
    const dlg = new Dialog({
        title,
        width: "600px",
        height: "68vh",
        content: `<div class="syfe-fleur-ai" data-kind="${kind}">
    <div class="syfe-fleur-ai__label">原文</div>
    <div class="syfe-fleur-ai__src">${escapeHTML(content.slice(0, 1500))}</div>
    <div class="syfe-fleur-ai__label">${kind === "translate" ? "译文" : "讲解"}</div>
    <div class="syfe-fleur-ai__out" id="syfe-fleur-ai-out">正在请求模型…</div>
    <div class="syfe-fleur-ai__foot">
        <button class="b3-button b3-button--outline" id="syfe-fleur-ai-copy">复制结果</button>
        <button class="b3-button b3-button--outline" id="syfe-fleur-ai-insert">插入当前笔记</button>
        <button class="b3-button b3-button--cancel" id="syfe-fleur-ai-close">关闭</button>
    </div>
</div>`,
    });
    const root = dlg.element;
    const outEl = root.querySelector("#syfe-fleur-ai-out") as HTMLElement | null;
    root.querySelector("#syfe-fleur-ai-close")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-fleur-ai-copy")?.addEventListener("click", () => {
        const value = outEl?.dataset.answer || "";
        if (!value) return;
        void navigator.clipboard.writeText(value).then(
            () => showMessage("已复制结果", 1600, "info"),
            () => showMessage("复制失败，请检查剪贴板权限", 2400, "error"),
        );
    });
    root.querySelector("#syfe-fleur-ai-insert")?.addEventListener("click", () => {
        const value = outEl?.dataset.answer || "";
        if (!value) return;
        const host = plugin || (window as any).syfePlugin;
        const inserted = insertMarkdownIntoVisibleTab(host, `\n\n${value}\n\n`);
        if (inserted) {
            showMessage("已插入当前笔记", 1800, "info");
        } else {
            showMessage("没有可编辑的 Markdown 页签，请先复制结果", 2600, "info");
        }
    });

    void (async () => {
        if (!outEl) return;
        try {
            let answer = "";
            if (options.runner) {
                const pair = buildFleurdictAiPrompt(kind, content, context, getDictionarySettings().aiDetailPrompt);
                answer = await options.runner(pair.system, pair.prompt);
            } else {
                if (!content) throw new Error("没有可处理的文本");
                const host = plugin || (window as any).syfePlugin;
                if (!host) throw new Error("找不到插件实例，无法读取模型配置");
                const hub = await loadModelHub(host);
                const model = chatModel(hub);
                if (!model) throw new Error("还没有可用的对话模型，请先在「AI 模型管理」里配置");
                const pair = buildFleurdictAiPrompt(kind, content, context, getDictionarySettings().aiDetailPrompt);
                answer = await chatCompletion(toAiConfig(model), [
                    {role: "system", content: pair.system},
                    {role: "user", content: pair.prompt},
                ], {temperature: kind === "translate" ? 0.2 : 0.4});
            }
            const clean = String(answer || "").trim();
            outEl.dataset.answer = clean;
            outEl.textContent = clean || "模型没有返回内容";
        } catch (err: any) {
            outEl.textContent = `${kind === "translate" ? "翻译" : "讲解"}失败：${err?.message || String(err)}`;
        }
    })();
    return dlg;
}