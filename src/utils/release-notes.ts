// 更新说明 / What's new（参考 audio-recorder release/releaseNotes.ts）。
// 内嵌最近版本的更新说明；新版本首次启动时只展示上次版本之后的变化，按版本倒序最多 10 个版本。
import pluginMeta from "../../plugin.json";

export interface ReleaseNote {
    version: string;
    title: string;
    body: string;
}

export const MAX_RELEASE_NOTES_VERSIONS = 10;

/** 当前插件版本（优先 manifest，测试环境下回退到 plugin.json 元信息）。 */
export function currentPluginVersion(plugin?: any): string {
    const manifest = plugin?.manifest || plugin?.app?.plugins?.find?.((item: any) => item?.name === (pluginMeta as any)?.name)?.manifest;
    const raw = manifest?.version || (pluginMeta as any)?.version || "";
    return String(raw || "").trim();
}

export function normalizeVersionText(raw: unknown): string {
    return String(raw || "").trim().replace(/^v/i, "");
}

/** 比较语义化版本号：返回 -1 / 0 / 1。非数字段按 0 处理。 */
export function compareReleaseNoteVersions(a: unknown, b: unknown): number {
    const parse = (raw: unknown): number[] => normalizeVersionText(raw)
        .split(/[.-]/)
        .map(part => {
            const match = /^\d+/.exec(part);
            return match ? parseInt(match[0], 10) : 0;
        });
    const left = parse(a);
    const right = parse(b);
    const len = Math.max(left.length, right.length);
    for (let i = 0; i < len; i++) {
        const l = left[i] || 0;
        const r = right[i] || 0;
        if (l > r) return 1;
        if (l < r) return -1;
    }
    return 0;
}

/** 按版本倒序排序并去掉重复版本号。 */
export function sortReleaseNotes(notes: ReleaseNote[]): ReleaseNote[] {
    const seen = new Set<string>();
    const out: ReleaseNote[] = [];
    for (const note of [...notes].sort((a, b) => compareReleaseNoteVersions(b.version, a.version))) {
        const version = normalizeVersionText(note.version);
        if (!version || seen.has(version)) continue;
        seen.add(version);
        out.push({version, title: String(note.title || "").trim(), body: String(note.body || "").trim()});
    }
    return out;
}

/**
 * 计算上次版本之后需要展示的更新说明：版本 > previous 且 <= current，倒序，最多 10 个版本。
 * previous 为空（首次安装/首次升级到本功能）返回空数组。
 */
export function collectReleaseNotesSince(
    previousVersion: unknown,
    currentVersion: unknown,
    notes: ReleaseNote[] = RELEASE_NOTES,
    maxVersions = MAX_RELEASE_NOTES_VERSIONS,
): ReleaseNote[] {
    const prev = normalizeVersionText(previousVersion);
    const cur = normalizeVersionText(currentVersion);
    if (!prev || !cur || compareReleaseNoteVersions(prev, cur) >= 0) return [];
    const limit = Number.isFinite(maxVersions) && maxVersions > 0 ? Math.floor(maxVersions) : MAX_RELEASE_NOTES_VERSIONS;
    return sortReleaseNotes(notes).filter(note =>
        compareReleaseNoteVersions(note.version, prev) > 0 && compareReleaseNoteVersions(note.version, cur) <= 0,
    ).slice(0, limit);
}

/** 命令/设置入口查看全部更新说明（最近 10 个版本）。 */
export function collectAllReleaseNotes(notes: ReleaseNote[] = RELEASE_NOTES, maxVersions = MAX_RELEASE_NOTES_VERSIONS): ReleaseNote[] {
    const limit = Number.isFinite(maxVersions) && maxVersions > 0 ? Math.floor(maxVersions) : MAX_RELEASE_NOTES_VERSIONS;
    return sortReleaseNotes(notes).slice(0, limit);
}

/** 版本升级时是否需要自动弹出：有上次版本且上次版本低于当前版本。 */
export function shouldAnnounceReleaseNotes(previousVersion: unknown, currentVersion: unknown): boolean {
    const prev = normalizeVersionText(previousVersion);
    const cur = normalizeVersionText(currentVersion);
    if (!prev || !cur) return false;
    return compareReleaseNoteVersions(prev, cur) < 0;
}

// ===== 轻量 Markdown 渲染（更新说明只包含标题/列表/加粗/代码/链接） =====

function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function renderInlineMarkdown(raw: string): string {
    let text = escapeHtml(raw);
    text = text.replace(/`([^`]+)`/g, "<code>$1</code>");
    text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return text;
}

export function renderReleaseNotesHtml(markdown: string): string {
    const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
    const html: string[] = [];
    let listType: "ul" | "ol" | null = null;
    let paragraph: string[] = [];

    const closeList = () => {
        if (listType) {
            html.push(`</${listType}>`);
            listType = null;
        }
    };
    const flushParagraph = () => {
        if (paragraph.length) {
            html.push(`<p>${paragraph.map(line => renderInlineMarkdown(line)).join("<br>")}</p>`);
            paragraph = [];
        }
    };
    const openList = (type: "ul" | "ol") => {
        flushParagraph();
        if (listType !== type) {
            closeList();
            listType = type;
            html.push(`<${type}>`);
        }
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            flushParagraph();
            closeList();
            continue;
        }
        const heading = /^(#{1,4})\s+(.+)$/.exec(line);
        if (heading) {
            flushParagraph();
            closeList();
            const level = Math.min(4, heading[1].length) + 1;
            html.push(`<h${level}>${renderInlineMarkdown(heading[2].trim())}</h${level}>`);
            continue;
        }
        if (/^[-*+]\s+/.test(line)) {
            openList("ul");
            html.push(`<li>${renderInlineMarkdown(line.replace(/^[-*+]\s+/, ""))}</li>`);
            continue;
        }
        const ordered = /^\d+[.)]\s+(.+)$/.exec(line);
        if (ordered) {
            openList("ol");
            html.push(`<li>${renderInlineMarkdown(ordered[1])}</li>`);
            continue;
        }
        flushParagraph();
        closeList();
        paragraph.push(line);
    }
    flushParagraph();
    closeList();
    return html.join("\n");
}

export function formatReleaseNotesPlainText(notes: ReleaseNote[]): string {
    if (!notes.length) return "暂无更新说明";
    return notes.map(note => {
        const title = note.title ? ` ${note.title}` : "";
        return `## v${note.version}${title}\n${note.body}`;
    }).join("\n\n");
}

/** 内嵌更新说明（按版本倒序；当前版本在最上面）。 */
export const RELEASE_NOTES: ReleaseNote[] = [
    {
        version: "0.6.321",
        title: "更新说明、快速口述润色档案与 WAV 位深",
        body: [
            "### 更新说明（What's new）",
            "- 升级到新版本后自动弹出本次更新内容，也可随时从设置页或命令面板打开「更新说明」",
            "- 支持设置项关闭升级后自动弹出，并可一键复制当前更新说明",
            "",
            "### 快速口述润色档案",
            "- 快速口述支持管理多个 AI 润色档案（名称 + 整理要求），口述结束时按所选档案润色",
            "- 旧版「转写后用默认 AI 润色」开关会自动迁移为一个默认档案，润色失败仍插入原转写",
            "",
            "### WAV 位深与转码码率",
            "- WAV 转换、按段切分、多轨合并与音频清理支持 16 位整数 / 24 位整数 / 32 位浮点位深",
            "- 有损编码码率档位补充 24 kbps，并按编码格式保留最低码率保护",
        ].join("\n"),
    },
    {
        version: "0.6.320",
        title: "笔记内转写行编辑、音频文件信息与系统诊断",
        body: [
            "- 笔记内转写行支持按选区拆分为另一位说话人，或合并所选连续转写行；有同名无损 JSON 时同步重写转写文件与说话人名单",
            "- 新增音频文件信息对话框：WAV 优先读取 RIFF 头，展示时长、容器、编码、采样率、声道、位深与码率",
            "- 新增音频系统诊断报告：汇总音频能力、MediaRecorder MIME、WAV 编码支持、设备与系统声音标记、清理上限，并支持刷新与复制",
        ].join("\n"),
    },
    {
        version: "0.6.319",
        title: "音频清理平台上限与参与者名单",
        body: [
            "- 音频清理加入桌面/移动端字节、时长与解码样本上限保护，并按平台限制分段暖机处理",
            "- 设置面板新增清理默认阶段控件（高通、噪声门、响度电平）",
            "- 参与者名单支持重命名、删除重选、上下移动与 note-backed 来源读取/写回",
        ].join("\n"),
    },
    {
        version: "0.6.318",
        title: "音频清理全链路",
        body: [
            "- 三阶段音频清理（高通、噪声门、响度电平）、声道降混与处理后 WAV 副本",
            "- 清理后自动替换或插入当前笔记中的音频嵌入，可选删除源文件",
            "- 文件树与媒体工具栏新增清理入口",
        ].join("\n"),
    },
    {
        version: "0.6.317",
        title: "重转写复用说话人名称与参与者名单",
        body: [
            "- 重新转写时自动复用侧车中已保存的说话人名称，失败片段恢复后同样保留名称",
            "- 新增参与者名单管理与记忆，转写时带入激活名单",
        ].join("\n"),
    },
    {
        version: "0.6.316",
        title: "说话人重命名与合并全链路",
        body: [
            "- 支持说话人重命名、合并与冲突校验，并同步改写 JSON/SRT/VTT/TXT/Markdown 转写文件与笔记中的转写行",
            "- 侧车记录重命名历史，支持撤销上次重命名",
        ].join("\n"),
    },
    {
        version: "0.6.315",
        title: "转写输出去向与笔记模板",
        body: [
            "- 转写输出支持文件、笔记、两者或文件+笔记链接四种去向",
            "- 笔记内 Markdown 模板支持时间戳、链接、说话人与连续说话人合并，并记录 noteOutputs",
        ].join("\n"),
    },
    {
        version: "0.6.314",
        title: "转写 LLM 后处理与译文",
        body: [
            "- 转写后支持 cleanup / summary / custom / translate 四种 LLM 处理任务",
            "- 译文另存为语言标记文件，保留时间轴与说话人；新增后处理费用估算与输出记录",
        ].join("\n"),
    },
    {
        version: "0.6.313",
        title: "高级转写偏置与费用估算",
        body: [
            "- 支持自定义词典、Whisper 窗口偏置、Deepgram keyterm 与两遍上下文偏置",
            "- 新增转写费用估算、分步费用与会话累计，并在对话框中展示",
        ].join("\n"),
    },
    {
        version: "0.6.312",
        title: "首次分片转写与失败片段记录",
        body: [
            "- 超阈值音频自动解码为 16 kHz 单声道并等长分片上传，片内时间偏移正确",
            "- 失败片段保留其余结果并写入侧车，便于后续分段重试",
        ].join("\n"),
    },
];