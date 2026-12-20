// 转写输出目的地与笔记内 Markdown 渲染（参考 audio-recorder transcriptOutput / transcriptFormat / NoteOutput）。
// 纯函数模块：不依赖 DOM 或宿主 UI，时间戳链接由调用方注入。
export type AudioTranscriptDestination = "file" | "note" | "both" | "link";

export const AUDIO_TRANSCRIPT_DESTINATIONS: readonly AudioTranscriptDestination[] = ["file", "note", "both", "link"];

export const TRANSCRIPT_DESTINATION_LABELS: Record<AudioTranscriptDestination, string> = {
    file: "仅保存为文件",
    note: "插入当前笔记",
    both: "保存文件并插入当前笔记",
    link: "保存文件并在当前笔记插入链接",
};

export function normalizeTranscriptDestination(raw: unknown): AudioTranscriptDestination {
    const v = String(raw || "").trim().toLowerCase();
    if (v === "note" || v === "both" || v === "link" || v === "file") return v;
    return "file";
}

/** 没有可插入的宿主笔记时，仅插入笔记的目的地退化为保存文件（参考 effectiveTranscriptDestination）。 */
export function effectiveTranscriptDestination(
    destination: AudioTranscriptDestination,
    hasHostNote: boolean,
): AudioTranscriptDestination {
    return !hasHostNote && destination === "note" ? "file" : destination;
}

export interface TranscriptMarkdownOptions {
    includeTimestamps: boolean;
    timestampLinks: boolean;
    includeSpeakers: boolean;
    mergeConsecutiveSpeaker: boolean;
    timestampFormat: string;
    speakerFormat: string;
    lineFormat: string;
}

export const DEFAULT_TRANSCRIPT_MARKDOWN_OPTIONS: TranscriptMarkdownOptions = {
    includeTimestamps: true,
    timestampLinks: true,
    includeSpeakers: true,
    mergeConsecutiveSpeaker: true,
    timestampFormat: "{time}",
    speakerFormat: "**{speaker}**",
    lineFormat: "{timestamp} {speaker} {text}",
};

export const DEFAULT_TRANSCRIPT_HEADING = "## 转写";

export function normalizeTranscriptHeading(raw: unknown): string {
    return typeof raw === "string" ? raw.trim() : DEFAULT_TRANSCRIPT_HEADING;
}

function normalizedTemplate(raw: unknown, fallback: string): string {
    if (typeof raw !== "string") return fallback;
    const trimmed = raw.trim();
    return trimmed || fallback;
}

export function normalizeTranscriptMarkdownOptions(raw: any): TranscriptMarkdownOptions {
    const d = DEFAULT_TRANSCRIPT_MARKDOWN_OPTIONS;
    return {
        includeTimestamps: raw?.includeTimestamps !== false,
        timestampLinks: raw?.timestampLinks !== false,
        includeSpeakers: raw?.includeSpeakers !== false,
        mergeConsecutiveSpeaker: raw?.mergeConsecutiveSpeaker !== false,
        timestampFormat: normalizedTemplate(raw?.timestampFormat, d.timestampFormat),
        speakerFormat: normalizedTemplate(raw?.speakerFormat, d.speakerFormat),
        lineFormat: normalizedTemplate(raw?.lineFormat, d.lineFormat),
    };
}

/** sidecar noteOutputs 记录的渲染模板。 */
export interface TranscriptNoteOutputTemplates {
    lineFormat: string;
    speakerFormat: string;
    timestampFormat: string;
    includeTimestamps: boolean;
    timestampLinks: boolean;
    includeSpeakers: boolean;
    mergeConsecutiveSpeaker: boolean;
}

export function noteTemplatesFromOptions(options: TranscriptMarkdownOptions): TranscriptNoteOutputTemplates {
    const n = normalizeTranscriptMarkdownOptions(options);
    return {
        lineFormat: n.lineFormat,
        speakerFormat: n.speakerFormat,
        timestampFormat: n.timestampFormat,
        includeTimestamps: n.includeTimestamps,
        timestampLinks: n.timestampLinks,
        includeSpeakers: n.includeSpeakers,
        mergeConsecutiveSpeaker: n.mergeConsecutiveSpeaker,
    };
}

export interface TranscriptRenderSegment {
    start: number;
    end?: number;
    text: string;
    speaker?: string;
}

export type TranscriptTimeLinkBuilder = (seconds: number, label: string) => string;

export function formatTranscriptTime(seconds: number): string {
    const total = Number.isFinite(Number(seconds)) ? Math.max(0, Math.floor(Number(seconds))) : 0;
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

function applyTemplate(template: string, values: Record<string, string>): string {
    const substituted = template.replace(/\{(\w+)\}/g, (_match, name: string) =>
        Object.prototype.hasOwnProperty.call(values, name) ? (values[name] ?? "") : "");
    return substituted.replace(/[ \t]{2,}/g, " ").trim();
}

function neutralizeWikilinks(text: string): string {
    return String(text || "").replace(/\[\[/g, "\\[\\[").replace(/\]\]/g, "\\]\\]");
}

export function continuesSpeakerRow(rowSpeaker: string | undefined, segment: TranscriptRenderSegment): boolean {
    return segment.speaker !== undefined && rowSpeaker === segment.speaker && segment.text.length > 0;
}

interface RenderRow {
    start: number;
    speaker?: string;
    text: string;
}

function toRenderRows(segments: readonly TranscriptRenderSegment[], merge: boolean): RenderRow[] {
    const rows: RenderRow[] = [];
    for (const segment of segments) {
        const text = String(segment?.text || "").trim();
        if (!text) continue;
        const speaker = segment.speaker ? String(segment.speaker).trim() || undefined : undefined;
        const previous = rows[rows.length - 1];
        if (merge && previous && continuesSpeakerRow(previous.speaker, {start: segment.start, text, speaker})) {
            previous.text = `${previous.text} ${text}`.trim();
            continue;
        }
        rows.push({
            start: Number.isFinite(Number(segment.start)) ? Number(segment.start) : 0,
            speaker,
            text,
        });
    }
    return rows;
}

export function renderSpeakerFragment(speakerFormat: string, speaker: string): string {
    return applyTemplate(speakerFormat, {speaker: neutralizeWikilinks(speaker)});
}

/** 按模板渲染笔记内转写：每个说话人轮次/段落一行，行间空行；转写文本里的 [[...]] 会被转义。 */
export function formatTranscriptMarkdown(
    segments: readonly TranscriptRenderSegment[],
    options: TranscriptMarkdownOptions,
    linkBuilder?: TranscriptTimeLinkBuilder,
): string {
    const opts = normalizeTranscriptMarkdownOptions(options);
    const rows = toRenderRows(segments, opts.mergeConsecutiveSpeaker);
    const lines = rows.map(row => {
        const timestamp = opts.includeTimestamps
            ? applyTemplate(opts.timestampFormat, {
                time: opts.timestampLinks && linkBuilder
                    ? renderTimecode(row.start, opts.timestampLinks, linkBuilder)
                    : formatTranscriptTime(row.start),
            })
            : "";
        const speaker = opts.includeSpeakers && row.speaker
            ? applyTemplate(opts.speakerFormat, {speaker: neutralizeWikilinks(row.speaker)})
            : "";
        return applyTemplate(opts.lineFormat, {
            timestamp,
            speaker,
            text: neutralizeWikilinks(row.text),
        });
    }).filter(Boolean);
    return lines.join("\n\n");
}

function renderTimecode(seconds: number, asLink: boolean, linkBuilder: TranscriptTimeLinkBuilder): string {
    const label = formatTranscriptTime(seconds);
    if (!asLink) return label;
    try {
        const built = linkBuilder(seconds, label);
        return built || label;
    } catch {
        return label;
    }
}

export interface TranscriptNoteBlockOptions {
    heading: string;
    templates: TranscriptMarkdownOptions;
    segments: readonly TranscriptRenderSegment[];
    linkBuilder?: TranscriptTimeLinkBuilder;
    /** cleanup/custom 后整理后的纯文本；存在时优先作为正文（不再逐行渲染） */
    postProcessedText?: string;
    translation?: {language: string; segments: readonly TranscriptRenderSegment[]};
    /** 仅插入文件链接时的链接 Markdown（优先于转写正文） */
    linkMarkdown?: string;
}

/** 组装要插入当前笔记的完整块：可选标题 + 正文（转写行 / 译文小节 / 链接）。 */
export function buildTranscriptNoteBlock(opts: TranscriptNoteBlockOptions): string {
    const heading = normalizeTranscriptHeading(opts.heading);
    const parts: string[] = [];
    if (opts.linkMarkdown && opts.linkMarkdown.trim()) {
        parts.push(opts.linkMarkdown.trim());
    } else {
        const processed = String(opts.postProcessedText || "").trim();
        if (processed) {
            parts.push(processed);
        } else {
            const rendered = formatTranscriptMarkdown(opts.segments, opts.templates, opts.linkBuilder).trim();
            if (rendered) parts.push(rendered);
        }
        if (opts.translation) {
            const translated = formatTranscriptMarkdown(opts.translation.segments, opts.templates, opts.linkBuilder).trim();
            if (translated) parts.push(`### ${opts.translation.language}\n\n${translated}`);
        }
    }
    if (!parts.length) return "";
    const body = parts.join("\n\n");
    return heading ? `${heading}\n\n${body}` : body;
}

/** 插入笔记时统一包裹前后空行，避免与上方/下方内容粘连。 */
export function wrapTranscriptNoteInsertion(block: string): string {
    const trimmed = String(block || "").trim();
    return trimmed ? `\n\n${trimmed}\n` : "";
}