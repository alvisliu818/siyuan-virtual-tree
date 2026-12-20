// 笔记内转写行编辑（参考 audio-recorder 2.3.4 transcriptSplit/transcriptMerge/applyTranscriptEdit）。
// 支持在 Markdown 笔记中选中一行文字拆分为另一位说话人，或合并选中的多行转写；
// 同步重写 JSON 转写及同批已存在格式，无法定位分段时仅更新笔记并保留转写文件。
import {basename, dirname} from "./path";
import {formatTranscriptTime} from "./audio-transcribe-note";
import {
    loadTranscriptDocument,
    normalizeSegmentEnds,
    saveTranscriptDocument,
    sortTranscriptSegments,
    validateTranscriptSegments,
    type AudioTranscriptDocument,
    type TranscriptEditSegment,
} from "./audio-transcript-edit";
import {
    addSidecarSpeakers,
    readSidecarTranscriptSection,
} from "./media-sidecar";
import {
    getVisibleEditableMarkdownSelection,
    saveMarkdownTabInstance,
} from "../tabs/markdown-tab";

export type NoteTimeStyle = "link" | "bold" | "bracket" | "plain";
export type NoteSpeakerStyle = "bold" | "cjk" | "bracket" | "colon" | "none";

export interface ParsedNoteTranscriptLine {
    lineIndex: number;
    raw: string;
    indent: string;
    bullet: string;
    timeStyle: NoteTimeStyle;
    timeText: string;
    start: number;
    linkTarget?: string;
    linkWrapped?: boolean;
    audioPath?: string;
    speaker?: string;
    speakerStyle: NoteSpeakerStyle;
    speakerColon: boolean;
    text: string;
    textStart: number;
    textEnd: number;
}

export interface NoteTranscriptLineSpan {
    first: number;
    last: number;
}

export interface NoteSplitTexts {
    before: string;
    selected: string;
    after: string;
}

export interface NoteSplitPiece {
    role: "before" | "selected" | "after";
    start: number;
    end: number;
    speaker?: string;
    text: string;
}

export interface NoteTranscriptSplitPlan {
    notePath: string;
    markdown: string;
    tab: any;
    line: ParsedNoteTranscriptLine;
    audioPath: string;
    texts: NoteSplitTexts;
    lineStart: number;
    lineEnd: number;
    estimatedStart: number;
    estimatedEnd: number;
    speakers: string[];
    originalSpeaker?: string;
    doc: AudioTranscriptDocument;
    docFound: boolean;
    span: NoteTranscriptLineSpan | null;
    keptFiles: number;
}

export interface NoteTranscriptMergePlan {
    notePath: string;
    markdown: string;
    tab: any;
    rows: ParsedNoteTranscriptLine[];
    startLine: number;
    endLine: number;
    audioPath: string;
    mergedText: string;
    start: number;
    end: number;
    speakers: string[];
    doc: AudioTranscriptDocument;
    docFound: boolean;
    span: NoteTranscriptLineSpan | null;
    keptFiles: number;
}

export interface NoteTranscriptEditOutcome {
    notePath: string;
    noteUpdated: boolean;
    rewrittenFiles: number;
    keptFiles: number;
    addedSpeakers: number;
    failedFiles: Array<{path: string; error: string}>;
}

const AUDIO_EXT_RE = /\.(wav|mp3|m4a|aac|flac|ogg|opus|webm|mp4|mov|mkv)(?:[?#].*)?$/i;

function unescapeWikilinks(text: string): string {
    return String(text || "").replace(/\\\[\\\[/g, "[[").replace(/\\\]\\\]/g, "]]");
}

function escapeWikilinks(text: string): string {
    return String(text || "").replace(/\[\[/g, "\\[\\[").replace(/\]\]/g, "\\]\\]");
}

export function normalizeNoteInlineText(text: string): string {
    return unescapeWikilinks(text).replace(/\s+/g, " ").trim();
}

export function parseNoteTimecode(raw: string): number | null {
    const text = String(raw ?? "").trim();
    if (!text) return null;
    const parts = text.split(/[:：]/);
    if (parts.length > 3) return null;
    let seconds = 0;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const isLast = i === parts.length - 1;
        // 只有最后一段允许小数秒（如 00:01.4 / 1:02:03.5）；分、时为整数。
        const pattern = isLast ? /^\d+(?:\.\d+)?$/ : /^\d+$/;
        if (!pattern.test(part)) return null;
        const n = Number(part);
        if (!Number.isFinite(n)) return null;
        seconds = seconds * 60 + n;
    }
    return Math.max(0, seconds);
}

export function formatNoteTimecodeInput(seconds: number): string {
    const tenths = Math.round(Math.max(0, Number(seconds) || 0) * 10);
    const whole = Math.floor(tenths / 10);
    const fraction = tenths % 10;
    const timecode = formatTranscriptTime(whole);
    return fraction > 0 ? `${timecode}.${fraction}` : timecode;
}

function decodeLinkCore(target: string): string {
    let raw = String(target || "").trim();
    if (raw.startsWith("<") && raw.endsWith(">")) raw = raw.slice(1, -1);
    const cut = raw.search(/[?#]/);
    if (cut >= 0) raw = raw.slice(0, cut);
    if (/^file:\/\//i.test(raw)) raw = raw.replace(/^file:\/\//i, "");
    try {
        raw = decodeURIComponent(raw);
    } catch {
        // 保留原样
    }
    return raw.replace(/\\/g, "/");
}

function normalizeResolvedPath(path: string): string {
    const absolute = /^(?:[a-zA-Z]:\/|\/)/.test(path);
    const prefix = absolute ? (path.startsWith("/") && !/^[a-zA-Z]:/.test(path) ? "/" : path.slice(0, 3)) : "";
    const rest = absolute ? path.slice(prefix.length) : path;
    const out: string[] = [];
    for (const part of rest.split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") {
            if (out.length) out.pop();
            continue;
        }
        out.push(part);
    }
    return prefix + out.join("/");
}

/** 把转写行里的音频链接目标解析为可读写的路径（支持 /data/...、绝对路径与相对笔记路径）。 */
export function resolveNoteAudioLinkTarget(target: string, notePath?: string): string {
    const core = decodeLinkCore(target);
    if (!core || /^(?:https?:|siyuan:|assets:\/\/)/i.test(core)) return "";
    if (/^(?:[a-zA-Z]:\/|\/)/.test(core)) return normalizeResolvedPath(core);
    const base = notePath ? dirname(String(notePath).replace(/\\/g, "/")) : "";
    if (!base) return core;
    return normalizeResolvedPath(`${base}/${core}`);
}

function updateLinkTargetTime(target: string, seconds: number): string {
    let base = String(target || "").trim();
    let anchor = "";
    const hi = base.indexOf("#");
    if (hi >= 0) {
        anchor = base.slice(hi);
        base = base.slice(0, hi);
    }
    let query = "";
    const qi = base.indexOf("?");
    if (qi >= 0) {
        query = base.slice(qi + 1);
        base = base.slice(0, qi);
    }
    const params = query ? query.split("&").filter(Boolean) : [];
    const tRaw = String(Math.round(Math.max(0, seconds) * 100) / 100);
    let replaced = false;
    const nextParams = params.map(part => {
        if (/^t=/.test(part)) {
            replaced = true;
            return `t=${tRaw}`;
        }
        if (/^(end|loop)=/.test(part)) return "";
        return part;
    }).filter(Boolean);
    if (!replaced) nextParams.unshift(`t=${tRaw}`);
    return `${base}?${nextParams.join("&")}${anchor}`;
}

/** 解析笔记中的一行转写；无时间戳或无正文的行返回 null。 */
export function parseNoteTranscriptLine(rawLine: string, lineIndex: number, notePath?: string): ParsedNoteTranscriptLine | null {
    const raw = String(rawLine ?? "");
    if (!raw.trim()) return null;
    let i = 0;
    while (i < raw.length && (raw[i] === " " || raw[i] === "\t")) i++;
    const indent = raw.slice(0, i);
    let bullet = "";
    const bm = raw.slice(i).match(/^(?:>\s*)?(?:[-*+]\s+)?/);
    if (bm && bm[0]) {
        bullet = bm[0];
        i += bullet.length;
    }
    const afterBullet = raw.slice(i);
    let m: RegExpMatchArray | null;
    let timeStyle: NoteTimeStyle;
    let timeText = "";
    let linkTarget: string | undefined;
    let linkWrapped = false;
    if ((m = afterBullet.match(/^\[([0-9]{1,3}:[0-9]{2}(?::[0-9]{2})?(?:[.,]\d+)?)\]\((?:<([^>]+)>|([^)\s]+))\)/))) {
        timeStyle = "link";
        timeText = m[1];
        linkTarget = m[2] ?? m[3] ?? "";
        linkWrapped = !!m[2];
    } else if ((m = afterBullet.match(/^\*\*([0-9]{1,3}:[0-9]{2}(?::[0-9]{2})?(?:[.,]\d+)?)\*\*/))) {
        timeStyle = "bold";
        timeText = m[1];
    } else if ((m = afterBullet.match(/^\[([0-9]{1,3}:[0-9]{2}(?::[0-9]{2})?(?:[.,]\d+)?)\]/))) {
        timeStyle = "bracket";
        timeText = m[1];
    } else if ((m = afterBullet.match(/^([0-9]{1,3}:[0-9]{2}(?::[0-9]{2})?(?:[.,]\d+)?)(?=\s|$)/))) {
        timeStyle = "plain";
        timeText = m[1];
    } else {
        return null;
    }
    const start = parseNoteTimecode(timeText);
    if (start === null) return null;
    i += (m as RegExpMatchArray)[0].length;
    while (i < raw.length && /[ \t:：\-–—|]/.test(raw[i])) i++;

    let speaker: string | undefined;
    let speakerStyle: NoteSpeakerStyle = "none";
    let speakerColon = false;
    const afterTime = raw.slice(i);
    if ((m = afterTime.match(/^\*\*([^*\n]+?)\*\*/))) {
        speaker = m[1].trim();
        speakerStyle = "bold";
        i += m[0].length;
    } else if ((m = afterTime.match(/^【([^】\n]+)】/))) {
        speaker = m[1].trim();
        speakerStyle = "cjk";
        i += m[0].length;
    } else if ((m = afterTime.match(/^\[([^\]\n]+)\]/))) {
        speaker = m[1].trim();
        speakerStyle = "bracket";
        i += m[0].length;
    } else if ((m = afterTime.match(/^([^:：\n]{1,40}?)[:：]\s+/))) {
        const candidate = m[1].trim();
        if (candidate && !/[()[\]{}*_`<>]/.test(candidate)) {
            speaker = candidate;
            speakerStyle = "colon";
            speakerColon = true;
            i += m[0].length;
        }
    }
    if (speaker) {
        while (i < raw.length && /[ \t:：\-–—|]/.test(raw[i])) i++;
        // 记录原行在说话人后是否带冒号（如 `- **00:00** **张三**: 文字`）
        const prefixTrim = raw.slice(0, i);
        if (!speakerColon && /[:：]\s*$/.test(prefixTrim)) speakerColon = true;
    } else {
        while (i < raw.length && /[ \t:：\-–—|]/.test(raw[i])) i++;
    }
    const textEndRaw = raw.replace(/\s+$/, "");
    if (i >= textEndRaw.length) return null;
    const textRaw = raw.slice(i, textEndRaw.length);
    if (!textRaw.trim()) return null;
    const audioPath = linkTarget ? resolveNoteAudioLinkTarget(linkTarget, notePath) : "";
    return {
        lineIndex,
        raw,
        indent,
        bullet,
        timeStyle,
        timeText,
        start,
        linkTarget,
        linkWrapped,
        audioPath: audioPath || undefined,
        speaker: speaker || undefined,
        speakerStyle,
        speakerColon,
        text: unescapeWikilinks(textRaw),
        textStart: i,
        textEnd: textEndRaw.length,
    };
}

export function parseNoteTranscriptLines(markdown: string, notePath?: string): Array<ParsedNoteTranscriptLine | null> {
    const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
    return lines.map((line, idx) => parseNoteTranscriptLine(line, idx, notePath));
}

export function noteLineOffsets(markdown: string): Array<{start: number; end: number}> {
    const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
    const out: Array<{start: number; end: number}> = [];
    let cursor = 0;
    for (const line of lines) {
        out.push({start: cursor, end: cursor + line.length});
        cursor += line.length + 1;
    }
    return out;
}

function renderSpeaker(parsed: ParsedNoteTranscriptLine, speaker: string): string {
    const name = speaker.trim();
    if (!name) return "";
    const colon = parsed.speakerColon || parsed.speakerStyle === "colon" ? ":" : "";
    switch (parsed.speakerStyle) {
        case "bold":
            return `**${name}**${colon}`;
        case "cjk":
            return `【${name}】${colon}`;
        case "bracket":
            return `[${name}]${colon}`;
        case "colon":
            return `${name}:`;
        default:
            return `${name}${colon}`;
    }
}

export function renderNoteTranscriptLine(
    parsed: ParsedNoteTranscriptLine,
    start: number,
    speaker: string | undefined,
    text: string,
): string {
    const label = formatTranscriptTime(start);
    let timePart = label;
    if (parsed.timeStyle === "link" && parsed.linkTarget) {
        let target = updateLinkTargetTime(parsed.linkTarget, start);
        if (parsed.linkWrapped || /\s/.test(target)) target = `<${target}>`;
        timePart = `[${label}](${target})`;
    } else if (parsed.timeStyle === "bold") {
        timePart = `**${label}**`;
    } else if (parsed.timeStyle === "bracket") {
        timePart = `[${label}]`;
    }
    const speakerPart = speaker ? renderSpeaker(parsed, speaker) : "";
    const body = escapeWikilinks(String(text || "").trim());
    return `${parsed.indent}${parsed.bullet}${timePart}${speakerPart ? ` ${speakerPart}` : ""} ${body}`.replace(/\s+$/, "");
}

function locateSpeakerAudioPath(lines: Array<ParsedNoteTranscriptLine | null>, lineIndex: number, markdown: string, notePath?: string): string {
    const current = lines[lineIndex];
    if (current?.audioPath) return current.audioPath;
    for (let i = lineIndex - 1; i >= 0; i--) {
        if (lines[i]?.audioPath) return lines[i]!.audioPath!;
    }
    for (let i = lineIndex + 1; i < lines.length; i++) {
        if (lines[i]?.audioPath) return lines[i]!.audioPath!;
    }
    const rawLines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
    for (let dist = 1; dist <= 40; dist++) {
        for (const idx of [lineIndex - dist, lineIndex + dist]) {
            if (idx < 0 || idx >= rawLines.length) continue;
            const line = rawLines[idx];
            const md = line.match(/!?\[[^\]]*\]\((?:<([^>]+)>|([^)\s]+))\)/);
            const wiki = line.match(/!?\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
            const candidate = md ? (md[1] || md[2]) : wiki ? wiki[1] : "";
            if (!candidate || !AUDIO_EXT_RE.test(candidate)) continue;
            const resolved = resolveNoteAudioLinkTarget(candidate, notePath);
            if (resolved) return resolved;
        }
    }
    return "";
}

function normalizeSegmentMatchText(text: string): string {
    return unescapeWikilinks(String(text || ""))
        .replace(/\*\*|__/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

/** 在无损转写分段中定位一行笔记（含连续同说话人合并行）对应的分段区间。 */
export function locateNoteLineSegments(
    line: ParsedNoteTranscriptLine,
    doc: AudioTranscriptDocument | null | undefined,
): NoteTranscriptLineSpan | null {
    const segments = doc && Array.isArray(doc.segments) ? doc.segments : [];
    if (!segments.length) return null;
    const target = normalizeSegmentMatchText(line.text);
    if (!target) return null;
    const candidates = segments.map((seg, idx) => ({seg, idx}))
        .filter(({seg}) => Math.abs(Number(seg.start || 0) - line.start) <= 0.75)
        .sort((a, b) => Math.abs(Number(a.seg.start || 0) - line.start) - Math.abs(Number(b.seg.start || 0) - line.start));
    for (const {idx} of candidates) {
        let combined = "";
        const firstSpeaker = segments[idx].speaker ? normalizeNoteInlineText(String(segments[idx].speaker)) : "";
        if (line.speaker && firstSpeaker && normalizeNoteInlineText(line.speaker) !== firstSpeaker) continue;
        for (let j = idx; j < segments.length && j < idx + 20; j++) {
            const seg = segments[j];
            if (j > idx) {
                if (line.speaker && seg.speaker && normalizeNoteInlineText(String(seg.speaker)) !== normalizeNoteInlineText(line.speaker)) break;
                if (Number(seg.start || 0) < Number(segments[j - 1].start || 0)) break;
            }
            const piece = normalizeSegmentMatchText(String(seg.text || ""));
            if (piece) combined = combined ? `${combined} ${piece}` : piece;
            if (combined === target) return {first: idx, last: j};
            if (combined.length > target.length + 4) break;
        }
    }
    // 兼容手改后仅文字仍一致且唯一的单段行
    const textMatches: Array<{seg: TranscriptEditSegment; idx: number}> = [];
    for (let i = 0; i < segments.length; i++) {
        if (normalizeSegmentMatchText(String(segments[i].text || "")) === target) {
            if (line.speaker && segments[i].speaker && normalizeNoteInlineText(String(segments[i].speaker)) !== normalizeNoteInlineText(line.speaker)) continue;
            textMatches.push({seg: segments[i], idx: i});
        }
    }
    return textMatches.length === 1 ? {first: textMatches[0].idx, last: textMatches[0].idx} : null;
}

export function mergeSelectionLineIndexes(markdown: string, selectionStart: number, selectionEnd: number): {startLine: number; endLine: number} | null {
    const normalized = String(markdown ?? "").replace(/\r\n/g, "\n");
    const offsets = noteLineOffsets(normalized);
    if (!offsets.length) return null;
    const start = Math.max(0, Math.min(normalized.length, Math.floor(selectionStart)));
    const end = Math.max(0, Math.min(normalized.length, Math.floor(selectionEnd)));
    if (end <= start) return null;
    let startLine = offsets.findIndex(o => start >= o.start && start <= o.end);
    if (startLine < 0) startLine = offsets.length - 1;
    const probe = Math.max(start, end - 1);
    let endLine = offsets.findIndex(o => probe >= o.start && probe <= o.end);
    if (endLine < 0) endLine = offsets.length - 1;
    return {startLine, endLine};
}

export function splitTextsAtSelection(
    line: ParsedNoteTranscriptLine,
    selectionStart: number,
    selectionEnd: number,
): NoteSplitTexts | null {
    const raw = line.raw;
    const localStart = Math.max(line.textStart, Math.min(line.textEnd, selectionStart));
    const localEnd = Math.max(line.textStart, Math.min(line.textEnd, selectionEnd));
    if (localEnd <= localStart) return null;
    const slice = (a: number, b: number) => unescapeWikilinks(raw.slice(a, b)).trim();
    return {
        before: slice(line.textStart, localStart),
        selected: slice(localStart, localEnd),
        after: slice(localEnd, line.textEnd),
    };
}

export function estimateNoteSplitTimes(
    lineStart: number,
    lineEnd: number,
    texts: NoteSplitTexts,
): {start: number; end: number} {
    const total = texts.before.length + texts.selected.length + texts.after.length;
    if (total <= 0) return {start: lineStart, end: lineEnd};
    const span = Math.max(0, lineEnd - lineStart);
    const start = texts.before.length > 0
        ? lineStart + span * (texts.before.length / total)
        : lineStart;
    const end = texts.after.length > 0
        ? lineStart + span * ((texts.before.length + texts.selected.length) / total)
        : lineEnd;
    const round = (n: number) => Math.round(n * 100) / 100;
    return {start: Math.max(lineStart, round(start)), end: Math.min(lineEnd, round(end))};
}

export function noteSplitTimesProblem(
    texts: NoteSplitTexts,
    lineStart: number,
    lineEnd: number,
    selectedStart: number | null,
    selectedEnd: number | null,
): string | null {
    if (selectedStart === null || selectedEnd === null || !Number.isFinite(selectedStart) || !Number.isFinite(selectedEnd)) {
        return "请输入有效的时间码（mm:ss 或 hh:mm:ss）";
    }
    if (selectedEnd <= selectedStart) return "选中部分的结束时间必须晚于开始时间";
    if (texts.before && selectedStart <= lineStart) return "开始时间必须晚于本行开始时间";
    if (!texts.before && selectedStart < lineStart) return "开始时间不能早于本行开始时间";
    if (texts.after && selectedEnd >= lineEnd) return "结束时间必须早于本行结束时间";
    if (!texts.after && selectedEnd > lineEnd + 0.05) return "结束时间不能晚于本行结束时间";
    return null;
}

export function buildSplitPieces(
    texts: NoteSplitTexts,
    lineStart: number,
    lineEnd: number,
    selectedStart: number,
    selectedEnd: number,
    originalSpeaker: string | undefined,
    selectedSpeaker: string | undefined,
    afterSpeaker: string | undefined,
): NoteSplitPiece[] {
    const pieces: NoteSplitPiece[] = [];
    if (texts.before) {
        pieces.push({role: "before", start: lineStart, end: selectedStart, speaker: originalSpeaker, text: texts.before});
    }
    pieces.push({role: "selected", start: selectedStart, end: selectedEnd, speaker: selectedSpeaker, text: texts.selected});
    if (texts.after) {
        pieces.push({role: "after", start: selectedEnd, end: lineEnd, speaker: afterSpeaker, text: texts.after});
    }
    return pieces;
}

function replaceSegmentSpan(
    segments: readonly TranscriptEditSegment[],
    span: NoteTranscriptLineSpan,
    insert: readonly TranscriptEditSegment[],
): TranscriptEditSegment[] {
    const next = segments.slice(0, span.first).concat(
        insert.map(seg => ({...seg})),
        segments.slice(span.last + 1).map(seg => ({...seg})),
    );
    return sortTranscriptSegments(next);
}

export function replaceNoteLineRange(
    markdown: string,
    startLine: number,
    endLine: number,
    replacementLines: readonly string[],
): string {
    const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
    const normalized = String(markdown ?? "").replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    const safeStart = Math.max(0, Math.min(lines.length - 1, startLine));
    const safeEnd = Math.max(safeStart, Math.min(lines.length - 1, endLine));
    const before = lines.slice(0, safeStart);
    const after = lines.slice(safeEnd + 1);
    const inserted = replacementLines.join("\n\n").split("\n");
    const result = before.concat(inserted, after).join("\n");
    return eol === "\r\n" ? result.replace(/\n/g, "\r\n") : result;
}

function nextLineStartForEstimate(
    lines: Array<ParsedNoteTranscriptLine | null>,
    lineIndex: number,
    fallbackEnd: number,
): number {
    for (let i = lineIndex + 1; i < lines.length; i++) {
        const next = lines[i];
        if (next && next.start > (lines[lineIndex]?.start ?? -1)) return next.start;
    }
    return fallbackEnd;
}

function uniqueSpeakers(doc: AudioTranscriptDocument | null | undefined, lines: Array<ParsedNoteTranscriptLine | null>): string[] {
    const out: string[] = [];
    const add = (name: unknown) => {
        const clean = String(name || "").trim();
        if (clean && !out.includes(clean)) out.push(clean);
    };
    for (const seg of doc?.segments || []) add(seg.speaker);
    for (const line of lines) add(line?.speaker);
    return out;
}

async function countExistingSidecarFiles(audioPath: string): Promise<number> {
    if (!audioPath) return 0;
    try {
        const res = await readSidecarTranscriptSection(audioPath);
        return res.section.fileOutputs?.length || 0;
    } catch {
        return 0;
    }
}

export function resolveNoteSelectionRange(
    plugin: any,
    selection?: {from?: number; to?: number; start?: number; end?: number},
): {path: string; markdown: string; start: number; end: number; tab: any} | null {
    const active = getVisibleEditableMarkdownSelection(plugin);
    if (!active) return null;
    const from = selection?.start ?? selection?.from;
    const to = selection?.end ?? selection?.to;
    const start = typeof from === "number" && Number.isFinite(from) ? from : active.start;
    const end = typeof to === "number" && Number.isFinite(to) ? to : active.end;
    return {path: active.path, markdown: active.text, start, end, tab: active.tab};
}

export async function prepareNoteTranscriptSplit(
    plugin: any,
    selection?: {from?: number; to?: number; start?: number; end?: number},
): Promise<{ok: true; plan: NoteTranscriptSplitPlan} | {ok: false; error: string}> {
    const active = resolveNoteSelectionRange(plugin, selection);
    if (!active) return {ok: false, error: "当前没有可编辑的 Markdown 笔记页签"};
    if (active.end <= active.start) return {ok: false, error: "请先选中要拆分的文字"};
    const normalized = active.markdown.replace(/\r\n/g, "\n");
    const offsets = noteLineOffsets(normalized);
    const startOffset = offsets.find(o => active.start >= o.start && active.start <= o.end);
    const endProbe = Math.max(active.start, active.end - 1);
    const endOffset = offsets.find(o => endProbe >= o.start && endProbe <= o.end);
    if (!startOffset || !endOffset) return {ok: false, error: "无法定位当前选区所在行"};
    const startLine = offsets.indexOf(startOffset);
    const endLine = offsets.indexOf(endOffset);
    if (startLine !== endLine) return {ok: false, error: "请在单行内选择要拆分的文字"};
    const allLines = parseNoteTranscriptLines(normalized, active.path);
    const line = allLines[startLine];
    if (!line) return {ok: false, error: "所选文字不在带时间戳的转写行中"};
    if (active.start < startOffset.start + line.textStart || active.end > startOffset.start + line.textEnd) {
        return {ok: false, error: "请选择转写正文中的文字，不要包含时间戳或说话人"};
    }
    const localSelStart = active.start - startOffset.start;
    const localSelEnd = active.end - startOffset.start;
    const texts = splitTextsAtSelection(line, localSelStart, localSelEnd);
    if (!texts || !texts.selected) return {ok: false, error: "请先选中要拆分的文字"};
    if (!texts.before && !texts.after) return {ok: false, error: "不能拆分整行文字；请选择其中的一段"};

    const audioPath = locateSpeakerAudioPath(allLines, startLine, normalized, active.path);
    let doc: AudioTranscriptDocument = {
        audioPath,
        path: null,
        format: "md",
        segments: [],
        meta: {},
    };
    let docFound = false;
    if (audioPath) {
        try {
            const loaded = await loadTranscriptDocument(plugin, audioPath);
            doc = loaded.document;
            docFound = loaded.found;
        } catch {
            // 无可用转写文件时仅更新笔记
        }
    }
    const span = locateNoteLineSegments(line, doc);
    let lineStart = line.start;
    let lineEnd = 0;
    if (span) {
        lineStart = Number(doc.segments[span.first].start || line.start);
        const endVal = Number(doc.segments[span.last].end);
        lineEnd = Number.isFinite(endVal) && endVal > lineStart
            ? endVal
            : Math.max(lineStart + 1, Number(doc.meta?.duration) || lineStart + Math.max(1, line.text.length * 0.18));
    } else {
        const fallbackEnd = line.start + Math.max(1, line.text.length * 0.18);
        lineEnd = nextLineStartForEstimate(allLines, startLine, fallbackEnd);
        if (!(lineEnd > lineStart)) lineEnd = lineStart + Math.max(1, line.text.length * 0.18);
    }
    const estimate = estimateNoteSplitTimes(lineStart, lineEnd, texts);
    const speakers = uniqueSpeakers(doc, allLines);
    return {
        ok: true,
        plan: {
            notePath: active.path,
            markdown: normalized,
            tab: active.tab,
            line,
            audioPath,
            texts,
            lineStart,
            lineEnd,
            estimatedStart: estimate.start,
            estimatedEnd: estimate.end,
            speakers,
            originalSpeaker: line.speaker,
            doc,
            docFound,
            span,
            keptFiles: await countExistingSidecarFiles(audioPath),
        },
    };
}

export async function prepareNoteTranscriptMerge(
    plugin: any,
    selection?: {from?: number; to?: number; start?: number; end?: number},
): Promise<{ok: true; plan: NoteTranscriptMergePlan} | {ok: false; error: string}> {
    const active = resolveNoteSelectionRange(plugin, selection);
    if (!active) return {ok: false, error: "当前没有可编辑的 Markdown 笔记页签"};
    if (active.end <= active.start) return {ok: false, error: "请选择要合并的连续转写行"};
    const normalized = active.markdown.replace(/\r\n/g, "\n");
    const range = mergeSelectionLineIndexes(normalized, active.start, active.end);
    if (!range) return {ok: false, error: "请选择要合并的连续转写行"};
    if (range.endLine <= range.startLine) return {ok: false, error: "请至少选择两行转写再合并"};
    const allLines = parseNoteTranscriptLines(normalized, active.path);
    const rows: ParsedNoteTranscriptLine[] = [];
    for (let i = range.startLine; i <= range.endLine; i++) {
        const raw = normalized.split("\n")[i] ?? "";
        if (!raw.trim()) continue;
        const parsed = allLines[i];
        if (!parsed) return {ok: false, error: `第 ${i + 1} 行不是带时间戳的转写行，请选择同一转录的连续转写行`};
        rows.push(parsed);
    }
    if (rows.length < 2) return {ok: false, error: "请至少选择两行转写再合并"};
    const audioPaths = Array.from(new Set(rows.map(row => row.audioPath || locateSpeakerAudioPath(allLines, row.lineIndex, normalized, active.path)).filter(Boolean)));
    if (audioPaths.length > 1) return {ok: false, error: "所选转写行来自不同录音，不能合并"};
    const audioPath = audioPaths[0] || "";
    let doc: AudioTranscriptDocument = {
        audioPath,
        path: null,
        format: "md",
        segments: [],
        meta: {},
    };
    let docFound = false;
    if (audioPath) {
        try {
            const loaded = await loadTranscriptDocument(plugin, audioPath);
            doc = loaded.document;
            docFound = loaded.found;
        } catch {
            // 仅更新笔记
        }
    }
    let span: NoteTranscriptLineSpan | null = null;
    const spans = rows.map(row => locateNoteLineSegments(row, doc));
    if (spans.every((sp): sp is NoteTranscriptLineSpan => !!sp)) {
        let contiguous = true;
        for (let i = 1; i < spans.length; i++) {
            if (spans[i]!.first !== spans[i - 1]!.last + 1) {
                contiguous = false;
                break;
            }
        }
        if (contiguous) span = {first: spans[0]!.first, last: spans[spans.length - 1]!.last};
    }
    const mergedText = normalizeNoteInlineText(rows.map(row => row.text).join(" "));
    let start = rows[0].start;
    let end = 0;
    if (span) {
        start = Number(doc.segments[span.first].start || start);
        const docEnd = Number(doc.segments[span.last].end);
        end = Number.isFinite(docEnd) && docEnd > start
            ? docEnd
            : Math.max(start + 1, Number(doc.meta?.duration) || start + Math.max(1, mergedText.length * 0.18));
    } else {
        const fallbackEnd = rows[rows.length - 1].start + Math.max(1, rows[rows.length - 1].text.length * 0.18);
        end = nextLineStartForEstimate(allLines, rows[rows.length - 1].lineIndex, fallbackEnd);
        if (!(end > start)) end = start + Math.max(1, mergedText.length * 0.18);
    }
    return {
        ok: true,
        plan: {
            notePath: active.path,
            markdown: normalized,
            tab: active.tab,
            rows,
            startLine: range.startLine,
            endLine: range.endLine,
            audioPath,
            mergedText,
            start,
            end,
            speakers: uniqueSpeakers(doc, allLines),
            doc,
            docFound,
            span,
            keptFiles: await countExistingSidecarFiles(audioPath),
        },
    };
}

async function applyNoteMarkdownAndTranscript(
    plugin: any,
    plan: {notePath: string; tab: any; audioPath: string; doc: AudioTranscriptDocument; span: NoteTranscriptLineSpan | null; keptFiles: number},
    newMarkdown: string,
    newSegments: readonly TranscriptEditSegment[] | null,
    speakersToRemember: Array<{name?: string; start?: number; end?: number}>,
): Promise<NoteTranscriptEditOutcome> {
    const tab = plan.tab;
    if (!tab || typeof tab._replaceMarkdown !== "function") {
        throw new Error("当前笔记页签不支持整篇编辑");
    }
    if (typeof tab._replaceMarkdown === "function" && !tab._replaceMarkdown(newMarkdown)) {
        throw new Error("更新当前笔记失败");
    }
    const outcome: NoteTranscriptEditOutcome = {
        notePath: plan.notePath,
        noteUpdated: true,
        rewrittenFiles: 0,
        keptFiles: 0,
        addedSpeakers: 0,
        failedFiles: [],
    };
    if (newSegments && plan.span && plan.doc.format === "json" && plan.audioPath) {
        const check = validateTranscriptSegments(newSegments);
        if (check) throw new Error(check);
        const normalized = normalizeSegmentEnds(newSegments.map(seg => ({...seg})));
        const saved = await saveTranscriptDocument(plugin, {...plan.doc, segments: normalized});
        outcome.rewrittenFiles = saved.updatedPaths.length;
        outcome.failedFiles = saved.failed || [];
    } else {
        outcome.keptFiles = plan.keptFiles;
    }
    if (plan.audioPath) {
        try {
            const side = await readSidecarTranscriptSection(plan.audioPath);
            const known = new Set(side.section.speakers.map(item => (item.name || item.label || "").trim()).filter(Boolean));
            const toAdd: Array<{label: string; firstStart?: number; firstEnd?: number}> = [];
            for (const item of speakersToRemember) {
                const name = String(item.name || "").trim();
                if (!name || known.has(name)) continue;
                known.add(name);
                toAdd.push({
                    label: name,
                    ...(item.start !== undefined ? {firstStart: Math.max(0, item.start)} : {}),
                    ...(item.end !== undefined ? {firstEnd: Math.max(0, item.end)} : {}),
                });
            }
            if (toAdd.length && await addSidecarSpeakers(plan.audioPath, toAdd)) {
                outcome.addedSpeakers = toAdd.length;
            }
        } catch {
            // 侧车写入失败不影响笔记与转写编辑
        }
    }
    await saveMarkdownTabInstance(tab);
    return outcome;
}

export async function applyNoteTranscriptSplit(
    plugin: any,
    plan: NoteTranscriptSplitPlan,
    input: {selectedSpeaker?: string; afterSpeaker?: string; startText: string; endText: string},
): Promise<NoteTranscriptEditOutcome> {
    const selectedStart = parseNoteTimecode(input.startText);
    const selectedEnd = parseNoteTimecode(input.endText);
    const problem = noteSplitTimesProblem(plan.texts, plan.lineStart, plan.lineEnd, selectedStart, selectedEnd);
    if (problem) throw new Error(problem);
    const selectedSpeaker = String(input.selectedSpeaker || "").trim() || undefined;
    const afterSpeaker = String(input.afterSpeaker || "").trim() || undefined;
    const pieces = buildSplitPieces(
        plan.texts,
        plan.lineStart,
        plan.lineEnd,
        selectedStart as number,
        selectedEnd as number,
        plan.originalSpeaker,
        selectedSpeaker,
        afterSpeaker,
    );
    const rendered = pieces.map(piece => renderNoteTranscriptLine(plan.line, piece.start, piece.speaker, piece.text));
    const newMarkdown = replaceNoteLineRange(plan.markdown, plan.line.lineIndex, plan.line.lineIndex, rendered);
    let newSegments: TranscriptEditSegment[] | null = null;
    if (plan.span && plan.doc.format === "json") {
        const inserted: TranscriptEditSegment[] = pieces.map(piece => ({
            start: piece.start,
            end: piece.end,
            text: piece.text,
            ...(piece.speaker ? {speaker: piece.speaker} : {}),
        }));
        newSegments = replaceSegmentSpan(plan.doc.segments, plan.span, inserted);
    }
    const speakersToRemember: Array<{name?: string; start?: number; end?: number}> = pieces.map(piece => ({name: piece.speaker, start: piece.start, end: piece.end}));
    if (plan.originalSpeaker) speakersToRemember.push({name: plan.originalSpeaker});
    return applyNoteMarkdownAndTranscript(plugin, plan, newMarkdown, newSegments, speakersToRemember);
}

export async function applyNoteTranscriptMerge(
    plugin: any,
    plan: NoteTranscriptMergePlan,
    input: {speaker?: string},
): Promise<NoteTranscriptEditOutcome> {
    const speaker = String(input.speaker || "").trim() || undefined;
    const rendered = renderNoteTranscriptLine(plan.rows[0], plan.start, speaker, plan.mergedText);
    const newMarkdown = replaceNoteLineRange(plan.markdown, plan.startLine, plan.endLine, [rendered]);
    let newSegments: TranscriptEditSegment[] | null = null;
    if (plan.span && plan.doc.format === "json") {
        newSegments = replaceSegmentSpan(plan.doc.segments, plan.span, [{
            start: plan.start,
            end: plan.end,
            text: plan.mergedText,
            ...(speaker ? {speaker} : {}),
        }]);
    }
    return applyNoteMarkdownAndTranscript(plugin, plan, newMarkdown, newSegments, [
        {name: speaker, start: plan.start, end: plan.end},
    ]);
}

export function describeNoteTranscriptEditOutcome(
    kind: "split" | "merge",
    outcome: NoteTranscriptEditOutcome,
    extra?: {lines?: number; pieces?: number},
): string {
    const parts: string[] = [];
    if (kind === "merge" && extra?.lines) parts.push(`已合并 ${extra.lines} 行`);
    else if (kind === "split" && extra?.pieces) parts.push(`已拆分为 ${extra.pieces} 段`);
    parts.push("当前笔记已更新");
    if (outcome.rewrittenFiles > 0) parts.push(`已同步重写 ${outcome.rewrittenFiles} 个转写文件`);
    else if (outcome.keptFiles > 0) parts.push(`${outcome.keptFiles} 个转写文件保持原样（需无损 JSON 转写才能同步）`);
    else parts.push("未找到可重写的 JSON 转写文件");
    if (outcome.addedSpeakers > 0) parts.push(`已把 ${outcome.addedSpeakers} 位说话人加入名单`);
    if (outcome.failedFiles.length) {
        parts.push(`${outcome.failedFiles.length} 个转写文件写入失败：${outcome.failedFiles.map(f => basename(f.path)).join("、")}`);
    }
    return parts.join("；");
}

export function noteTranscriptSplitSummary(plan: NoteTranscriptSplitPlan): string {
    const pieces = (plan.texts.before ? 1 : 0) + 1 + (plan.texts.after ? 1 : 0);
    return `拆分后共 ${pieces} 段，时间 ${formatNoteTimecodeInput(plan.lineStart)} – ${formatNoteTimecodeInput(plan.lineEnd)}`;
}

export function noteTranscriptMergeSummary(plan: NoteTranscriptMergePlan): string {
    return `将 ${plan.rows.length} 行合并为 1 行，时间 ${formatNoteTimecodeInput(plan.start)} – ${formatNoteTimecodeInput(plan.end)}`;
}