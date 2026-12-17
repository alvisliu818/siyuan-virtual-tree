// 日记模板引擎（Obsidian momentum Journal 的内置模板 + 快速打卡）。
// 纯函数：模板描述提示结构，renderJournalTemplateBody() 生成新日志文档的 Markdown 正文。
// 快速打卡的问题/选项定义在 utils/daily-log.ts（与每日记录对话框共用）。
import {CHECKIN_QUESTIONS, checkinOption, type CheckinKey} from "./daily-log";

export type JournalBlockKind = "list" | "text" | "affirmation";

export interface JournalBlock {
    /** 小节标题（渲染成 H3） */
    heading: string;
    kind: JournalBlockKind;
    /** 标题下的提示语（引用块） */
    prompt?: string;
    /** 归入「早晨 / 晚上」H2 分组 */
    timeOfDay?: "am" | "pm";
}

export interface JournalTemplate {
    id: string;
    name: string;
    emoji: string;
    description: string;
    blocks: JournalBlock[];
}

export const BUILTIN_JOURNAL_TEMPLATES: JournalTemplate[] = [
    {
        id: "five-minute",
        name: "5 分钟日记",
        emoji: "🌅",
        description: "早晚各几步的短循环，同样的提示每天重复，适合稳定坚持。",
        blocks: [
            {heading: "三件感恩的事", kind: "list", prompt: "大事小事都可以。", timeOfDay: "am"},
            {heading: "今日肯定", kind: "affirmation", prompt: "我……", timeOfDay: "am"},
            {heading: "今天怎样才算过得很好", kind: "list", prompt: "最多写三个意图。", timeOfDay: "am"},
            {heading: "今天的高光时刻", kind: "list", prompt: "再小的收获也算。", timeOfDay: "pm"},
            {heading: "可以做得更好的地方", kind: "text", prompt: "诚实记一笔，不评判。", timeOfDay: "pm"},
        ],
    },
    {
        id: "gratitude",
        name: "感恩日记",
        emoji: "🙏",
        description: "留意美好的事：写下三件，再挑一件往深处想一想。",
        blocks: [
            {heading: "感恩的事", kind: "list", prompt: "今天值得感谢的三件事。"},
            {heading: "为什么重要", kind: "text", prompt: "挑一件说说它为什么重要。"},
        ],
    },
    {
        id: "free",
        name: "自由书写",
        emoji: "✍️",
        description: "一页空白，想到什么写什么。",
        blocks: [
            {heading: "今天", kind: "text", prompt: "自由地写，没有规则。"},
        ],
    },
];

const TOD_LABEL: Record<"am" | "pm", string> = {am: "早晨", pm: "晚上"};

function blockPlaceholder(kind: JournalBlockKind): string {
    if (kind === "list") return "- \n- \n- \n";
    if (kind === "affirmation") return "我……\n";
    return "\n\n";
}

export function findJournalTemplate(id: string | undefined): JournalTemplate | undefined {
    return BUILTIN_JOURNAL_TEMPLATES.find(t => t.id === id);
}

/** 把打卡答案格式化成一行摘要（供正文引用块 / 历史表格提示用）。 */
export function formatCheckinSummary(answers: Partial<Record<CheckinKey, string>>): string {
    const parts: string[] = [];
    for (const q of CHECKIN_QUESTIONS) {
        const opt = checkinOption(q.key, answers[q.key]);
        if (opt) parts.push(`${q.name} ${opt.emoji} ${opt.label}`);
    }
    return parts.join(" · ");
}

/**
 * 把模板渲染成 Markdown 正文。
 * 带 timeOfDay 的块按「早晨 / 晚上」归入 H2；未分组的块平铺；prompt 变成 H3 下的引用提示。
 * 传了 checkin 时在最上方加一行状态引用块。
 */
export function renderJournalTemplateBody(
    t: JournalTemplate,
    date: string,
    checkin: Partial<Record<CheckinKey, string>> = {},
): string {
    let body = `# ${t.emoji} ${date} · ${t.name}\n\n`;
    const checkinLine = formatCheckinSummary(checkin);
    if (checkinLine) body += `> 今日状态：${checkinLine}\n\n`;
    let currentTod: "am" | "pm" | undefined;
    for (const b of t.blocks) {
        if (b.timeOfDay && b.timeOfDay !== currentTod) {
            currentTod = b.timeOfDay;
            body += `## ${TOD_LABEL[b.timeOfDay]}\n\n`;
        }
        body += `### ${b.heading}\n`;
        if (b.prompt) body += `> ${b.prompt}\n`;
        body += "\n" + blockPlaceholder(b.kind) + "\n";
    }
    return body.trimEnd() + "\n";
}