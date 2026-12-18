// AI 对话风格预设（参考 Momentum AiAskChat 的 open / brainstorm / advisor 三种风格）。
// 独立纯函数文件，供规划器问答与主 AI 对话窗口共用，不引入任何运行时依赖。

export type AiChatStyle = "open" | "brainstorm" | "advisor";

export interface AiChatStyleOption {
    value: AiChatStyle;
    label: string;
}

export const AI_CHAT_STYLE_OPTIONS: AiChatStyleOption[] = [
    {value: "open", label: "开放对话"},
    {value: "brainstorm", label: "头脑风暴"},
    {value: "advisor", label: "决策顾问"},
];

export function normalizeAiChatStyle(raw: unknown): AiChatStyle {
    return raw === "brainstorm" || raw === "advisor" ? raw : "open";
}

/** 风格附加系统提示；open 返回空串（保持原有行为） */
export function aiChatStylePrompt(style: AiChatStyle): string {
    if (style === "brainstorm") {
        return [
            "【对话风格：头脑风暴】",
            "尽量发散：一次给出至少 5 个不同方向的点子或方案，先不批判；每条用一句话说明核心思路与适用场景；最后标出最值得先尝试的 1-2 个并说明理由。",
        ].join("\n");
    }
    if (style === "advisor") {
        return [
            "【对话风格：决策顾问】",
            "先明确目标与约束（信息不足时先列出关键假设），再做结构化权衡（收益、成本、风险、可逆性），最后给出明确推荐和 1-3 个可立即执行的下一步；避免模棱两可的并列罗列。",
        ].join("\n");
    }
    return "";
}