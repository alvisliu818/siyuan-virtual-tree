// 参考 audio-recorder speakers/speakerRename、applySpeakerRenames、transcriptRewrite、speakerRenameFlow：
// 说话人重命名/合并计划、已写转写文件与笔记输出同步改写、侧车历史与撤销。
// 纯函数与 I/O 流程放在同一现有工具文件中，不新增模块目录。
import {readTextFile, writeFile} from "../api/file";
import {basename} from "./path";
import {loadTranscriptDocument} from "./audio-transcript-edit";
import {renderSpeakerFragment} from "./audio-transcribe-note";
import {
    SIDECAR_HISTORY_LIMIT,
    buildSidecarSpeakerRoster,
    commitSidecarSpeakerRename,
    popSidecarRenameHistory,
    readSidecarTranscriptSection,
    refreshSidecarSpeakers,
    setSidecarSpeakers,
    type SidecarRenameHistoryEntry,
    type SidecarSpeakerEntry,
    type SidecarTranscriptSection,
} from "./media-sidecar";
import {
    loadAudioParticipantSettings,
    mergeParticipantNames,
    rememberParticipantsInProfile,
    saveAudioParticipantSettings,
} from "./audio-participants";

export interface SpeakerRename {
    from: string;
    to: string;
}

export interface SpeakerMerge {
    name: string;
    labels: string[];
}

export interface SpeakerRenamePlan {
    changed: boolean;
    renames: SpeakerRename[];
    ambiguous: string[];
    nextEntries: SidecarSpeakerEntry[];
    nextNames: Record<string, string>;
}

export interface SpeakerRenameApplyOptions {
    allowBroad?: boolean;
}

export interface SpeakerRenameApplyResult {
    updatedNotes: number;
    updatedTranscriptFiles: number;
    failed: number;
    unscopableNotes: number;
    alreadyCurrentNotes: number;
    unmatchedNotes: number;
    missingOutputs: number;
}

export interface SpeakerRenameFlowOptions {
    allowMerges?: boolean;
    allowBroad?: boolean;
    /** 侧车尚无名单时，可由调用方传入当前编辑器分段的说话人名单 */
    roster?: readonly SidecarSpeakerEntry[];
    /** 本次选中的参与者名单 id；应用后记住输入的新名字并把来源 id 写入侧车 */
    profileId?: string;
}

export type SpeakerRenameOutcome =
    | {kind: "refused"; message: string}
    | {kind: "needs-confirm"; merges: SpeakerMerge[]; message: string}
    | {kind: "unchanged"; message: string}
    | {kind: "applied"; message: string; result: SpeakerRenameApplyResult; plan: SpeakerRenamePlan; section: SidecarTranscriptSection; rememberedNames?: string[]};

function effectiveName(entry: SidecarSpeakerEntry): string {
    return (entry.name || "").trim() || entry.label;
}

function cloneEntry(entry: SidecarSpeakerEntry): SidecarSpeakerEntry {
    return {
        label: entry.label,
        ...(entry.name ? {name: entry.name} : {}),
        ...(entry.firstStart !== undefined ? {firstStart: entry.firstStart} : {}),
        ...(entry.firstEnd !== undefined ? {firstEnd: entry.firstEnd} : {}),
    };
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function alternation(keys: Iterable<string>): string {
    return [...keys]
        .filter(Boolean)
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp)
        .join("|");
}

function renameMap(renames: readonly SpeakerRename[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const rename of renames) {
        if (rename.from && rename.to && rename.from !== rename.to) map.set(rename.from, rename.to);
    }
    return map;
}

/** 目标名称与另一位说话人的标签冲突时返回这些名称（这种合并无法用后续改名恢复）。 */
export function speakerLabelCollisions(entries: readonly {label: string; name?: string}[]): string[] {
    const labels = new Set(entries.map(e => String(e.label || "").trim()).filter(Boolean));
    const collisions: string[] = [];
    for (const entry of entries) {
        const target = String(entry.name || "").trim();
        if (target && target !== entry.label && labels.has(target) && !collisions.includes(target)) {
            collisions.push(target);
        }
    }
    return collisions;
}

/** 现有名单/输入中共享同一个显示名的标签组。 */
export function speakerMerges(entries: readonly {label: string; name?: string}[]): SpeakerMerge[] {
    const groups = new Map<string, string[]>();
    for (const entry of entries) {
        const label = String(entry.label || "").trim();
        if (!label) continue;
        const name = String(entry.name || "").trim() || label;
        const list = groups.get(name) || [];
        if (!list.includes(label)) list.push(label);
        groups.set(name, list);
    }
    return [...groups.entries()]
        .filter(([, labels]) => labels.length > 1)
        .map(([name, labels]) => ({name, labels}));
}

/** 目标名称相比已保存名单新增了哪些“多名合一”（用于执行前确认）。 */
export function addedMerges(stored: readonly SpeakerMerge[], target: readonly SpeakerMerge[]): SpeakerMerge[] {
    const storedGroups = stored.map(merge => new Set(merge.labels));
    return target.filter(merge => !storedGroups.some(group => merge.labels.every(label => group.has(label))));
}

interface RenameRule {
    to: string;
    ownsLabel: boolean;
    agreed: boolean;
}

/**
 * 参考 speakerRename.planSpeakerRename（含自愈规则）：
 * 每个说话人的替换规则同时覆盖「存储名」与「引擎标签」，能补写此前漏改的输出；
 * 多个说话人共享同一显示文本时可同时修改，否则该文本记为 ambiguous 不拖动。
 */
export function planSpeakerRename(
    roster: readonly SidecarSpeakerEntry[],
    targetFor: (label: string) => string,
): SpeakerRenamePlan {
    let changed = false;
    const nextEntries: SidecarSpeakerEntry[] = [];
    const nextNames: Record<string, string> = Object.create(null);
    const byFrom = new Map<string, RenameRule>();
    for (const entry of roster) {
        const target = String(targetFor(entry.label) ?? "").trim();
        const name = target && target !== entry.label ? target : "";
        const next = cloneEntry(entry);
        if (name) next.name = name;
        else delete next.name;
        nextEntries.push(next);
        if (name) nextNames[entry.label] = name;
        if (name !== (entry.name ?? "")) changed = true;
        const to = name || entry.label;
        const candidates = new Set([entry.label, entry.name ?? entry.label]);
        for (const from of candidates) {
            const ownsLabel = from === entry.label;
            const existing = byFrom.get(from);
            if (!existing) {
                byFrom.set(from, {to, ownsLabel, agreed: true});
                continue;
            }
            if (existing.ownsLabel) continue;
            if (ownsLabel) {
                existing.to = to;
                existing.ownsLabel = true;
                existing.agreed = true;
                continue;
            }
            if (existing.to !== to) existing.agreed = false;
        }
    }
    const renames: SpeakerRename[] = [];
    const ambiguous: string[] = [];
    for (const [from, rule] of byFrom) {
        if (!rule.agreed) ambiguous.push(from);
        else if (from !== rule.to) renames.push({from, to: rule.to});
    }
    return {changed, renames, ambiguous, nextEntries, nextNames: {...nextNames}};
}

export function planHasWork(plan: SpeakerRenamePlan): boolean {
    return plan.changed || plan.renames.length > 0;
}

/** 推导说话人名单（对话/旧转写没有 sidecar 名单时使用）。 */
export function deriveSpeakerRoster(
    segments: readonly {start?: number; end?: number; speaker?: string}[],
): SidecarSpeakerEntry[] {
    return buildSidecarSpeakerRoster(segments);
}

/** 目标文本里是否包含指向该音频的时间码链接（Markdown 链接或 wikilink）。 */
function targetResolvesToAudio(target: string, audioPath: string): boolean {
    const raw = String(target || "").trim().replace(/^<|>$/g, "");
    if (!/[?&#]t=/i.test(raw)) return false;
    const core = raw.split(/[?#]/)[0] || "";
    let decoded = core;
    try {
        decoded = decodeURIComponent(core);
    } catch {
        decoded = core;
    }
    const norm = decoded.replace(/\\/g, "/").replace(/^file:\/{2,3}/i, "").replace(/^file:\/\//i, "");
    const audio = String(audioPath || "").replace(/\\/g, "/").replace(/^file:\/{2,3}/i, "");
    if (!norm || !audio) return false;
    if (norm.toLowerCase() === audio.toLowerCase()) return true;
    if (audio.startsWith("/") ? norm.toLowerCase().endsWith(audio.toLowerCase()) : norm.toLowerCase().endsWith("/" + audio.toLowerCase())) return true;
    return basename(norm).toLowerCase() === basename(audio).toLowerCase();
}

function lineTimecodeTargets(line: string): string[] {
    const out: string[] = [];
    const mdRe = /!?\[[^\]\n]*\]\((<[^>\n]+>|[^)\n]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = mdRe.exec(line))) out.push(m[1]);
    const wikiRe = /\[\[([^\]\n]+)\]\]/g;
    while ((m = wikiRe.exec(line))) out.push(m[1].split("|")[0]);
    return out;
}

/** 返回包含指向该音频时间码链接的 0-based 行号集合（用于只改属于本次录音的笔记行）。 */
export function audioTimecodeLineIndices(content: string, audioPath: string): Set<number> {
    const out = new Set<number>();
    const lines = String(content || "").split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!/[?&#]t=/i.test(line)) continue;
        if (lineTimecodeTargets(line).some(target => targetResolvesToAudio(target, audioPath))) out.add(i);
    }
    return out;
}

function fragmentMap(speakerFormat: string, renames: readonly SpeakerRename[]): Map<string, string> {
    const fragments = new Map<string, string>();
    for (const [from, to] of renameMap(renames)) {
        const fromFragment = renderSpeakerFragment(speakerFormat, from);
        const toFragment = renderSpeakerFragment(speakerFormat, to);
        if (fromFragment && fromFragment !== toFragment) fragments.set(fromFragment, toFragment);
    }
    return fragments;
}

/** 只改写给定行集合中的说话人渲染片段（同一文档内所有替换同时发生，交换名不会链式串改）。 */
export function renameSpeakersInNoteLines(
    content: string,
    speakerFormat: string,
    renames: readonly SpeakerRename[],
    audioLines: ReadonlySet<number>,
): string {
    const fragments = fragmentMap(speakerFormat, renames);
    if (!fragments.size || !audioLines.size) return content;
    const regex = new RegExp(alternation(fragments.keys()), "g");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
        if (audioLines.has(i)) lines[i] = lines[i].replace(regex, match => fragments.get(match) ?? match);
    }
    return lines.join("\n");
}

/** 改写整篇笔记中的说话人渲染片段（仅在确认允许无时间链接的整篇改写时使用）。 */
export function renameSpeakersInMarkdown(
    content: string,
    speakerFormat: string,
    renames: readonly SpeakerRename[],
): string {
    const fragments = fragmentMap(speakerFormat, renames);
    if (!fragments.size) return content;
    const regex = new RegExp(alternation(fragments.keys()), "g");
    return content.replace(regex, match => fragments.get(match) ?? match);
}

/** 指定范围内是否仍显示任一给定说话人片段（区分“已是新名字”与“本来就没有说话人”）。 */
export function noteShowsAnySpeaker(
    content: string,
    speakerFormat: string,
    speakers: readonly string[],
    audioLines: ReadonlySet<number> | null,
): boolean {
    const fragments = speakers
        .filter(Boolean)
        .map(speaker => renderSpeakerFragment(speakerFormat, speaker))
        .filter(Boolean);
    if (!fragments.length) return false;
    const regex = new RegExp(alternation(fragments));
    if (!audioLines) return regex.test(content);
    return content.split("\n").some((line, i) => audioLines.has(i) && regex.test(line));
}

/** 改写 SRT/VTT 字幕正文的说话人前缀：兼容本插件 `[名字] ` 与参考实现的 `名字: `。 */
export function renameSpeakersInSubtitles(content: string, renames: readonly SpeakerRename[]): string {
    const map = renameMap(renames);
    if (!map.size) return content;
    const alt = alternation(map.keys());
    if (!alt) return content;
    const regex = new RegExp(`^(?:\\[(${alt})\\] |(${alt}): )`, "gm");
    return content.replace(regex, (match, bracketName: string | undefined, colonName: string | undefined) => {
        if (bracketName !== undefined) return `[${map.get(bracketName) ?? bracketName}] `;
        if (colonName !== undefined) return `${map.get(colonName) ?? colonName}: `;
        return match;
    });
}

/** 改写纯文本转写的时间行说话人前缀：兼容 `00:00 [名字] 正文` 与 `[00:00] 名字: 正文`。 */
export function renameSpeakersInPlainText(content: string, renames: readonly SpeakerRename[]): string {
    const map = renameMap(renames);
    if (!map.size) return content;
    const alt = alternation(map.keys());
    if (!alt) return content;
    const regex = new RegExp(`^(?:([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})? )\\[(${alt})\\] |(\\[[^\\]\\n]*\\] )(${alt}): )`, "gm");
    return content.replace(regex, (match, clock: string | undefined, bracketed: string | undefined, stamp: string | undefined, colonName: string | undefined) => {
        if (bracketed !== undefined) return `${clock ?? ""}[${map.get(bracketed) ?? bracketed}] `;
        if (colonName !== undefined) return `${stamp ?? ""}${map.get(colonName) ?? colonName}: `;
        return match;
    });
}

/** 改写 JSON 转写文件中的 segments[].speaker（如有 speakers 数组则同步去重后的显示名）。 */
export function renameSpeakersInTranscriptJson(raw: string, renames: readonly SpeakerRename[]): string {
    const map = renameMap(renames);
    if (!map.size) return raw;
    let parsed: any;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return raw;
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.segments)) return raw;
    let changed = false;
    parsed.segments = parsed.segments.map((seg: any) => {
        if (!seg || typeof seg !== "object") return seg;
        const speaker = typeof seg.speaker === "string" ? seg.speaker.trim() : "";
        const to = speaker ? map.get(speaker) : undefined;
        if (!to || to === speaker) return seg;
        changed = true;
        return {...seg, speaker: to};
    });
    if (Array.isArray(parsed.speakers)) {
        const nextSpeakers: string[] = [];
        for (const item of parsed.speakers) {
            const name = typeof item === "string" ? item.trim() : "";
            if (!name) continue;
            const mapped = map.get(name) || name;
            if (!nextSpeakers.includes(mapped)) nextSpeakers.push(mapped);
        }
        if (JSON.stringify(nextSpeakers) !== JSON.stringify(parsed.speakers)) {
            parsed.speakers = nextSpeakers;
            changed = true;
        }
    }
    return changed ? JSON.stringify(parsed, null, 2) : raw;
}

/** 改写本插件生成的 Markdown 转写文件中的 `**说话人**` 片段。 */
export function renameSpeakersInTranscriptMarkdown(content: string, renames: readonly SpeakerRename[]): string {
    return renameSpeakersInMarkdown(content, "**{speaker}**", renames);
}

function formatOf(path: string, declared: string): string {
    const raw = String(declared || "").trim().toLowerCase();
    if (raw) return raw === "markdown" ? "md" : raw;
    const ext = /\.([a-z0-9]+)$/i.exec(path || "");
    return ext ? ext[1].toLowerCase() : "";
}

function rewriteTranscriptFile(format: string, content: string, renames: readonly SpeakerRename[]): string {
    if (format === "json") return renameSpeakersInTranscriptJson(content, renames);
    if (format === "srt" || format === "vtt") return renameSpeakersInSubtitles(content, renames);
    if (format === "txt") return renameSpeakersInPlainText(content, renames);
    if (format === "md") return renameSpeakersInTranscriptMarkdown(content, renames);
    return content;
}

function isMissingError(error: any): boolean {
    const text = `${error?.code || ""} ${error?.message || error || ""}`;
    return /ENOENT|no such file|not found|不存在|找不到/i.test(text);
}

async function readOutputText(path: string): Promise<{content: string} | {error: "missing" | "failed"}> {
    try {
        const content = await readTextFile(path);
        return {content: typeof content === "string" ? content : String(content ?? "")};
    } catch (e) {
        return {error: isMissingError(e) ? "missing" : "failed"};
    }
}

/** 把一组说话人改名同步到 sidecar 记录的转写文件与笔记输出；返回各类计数。 */
export async function applySpeakerRenamesToOutputs(
    _plugin: any,
    audioPath: string,
    section: SidecarTranscriptSection,
    renames: readonly SpeakerRename[],
    options: SpeakerRenameApplyOptions = {},
): Promise<SpeakerRenameApplyResult> {
    const result: SpeakerRenameApplyResult = {
        updatedNotes: 0,
        updatedTranscriptFiles: 0,
        failed: 0,
        unscopableNotes: 0,
        alreadyCurrentNotes: 0,
        unmatchedNotes: 0,
        missingOutputs: 0,
    };
    const map = renameMap(renames);
    if (!map.size) return result;
    const allowBroad = !!options.allowBroad;

    for (const output of section.fileOutputs) {
        const read = await readOutputText(output.path);
        if ("error" in read) {
            if (read.error === "missing") result.missingOutputs += 1;
            else result.failed += 1;
            continue;
        }
        const fmt = formatOf(output.path, output.format);
        const next = rewriteTranscriptFile(fmt, read.content, renames);
        if (next === read.content) continue;
        try {
            await writeFile(output.path, next);
            result.updatedTranscriptFiles += 1;
        } catch {
            result.failed += 1;
        }
    }

    const targets = [...map.values()];
    for (const output of section.noteOutputs) {
        const read = await readOutputText(output.path);
        if ("error" in read) {
            if (read.error === "missing") result.missingOutputs += 1;
            else result.failed += 1;
            continue;
        }
        const scoped = audioTimecodeLineIndices(read.content, audioPath);
        if (!scoped.size && !allowBroad) {
            result.unscopableNotes += 1;
            continue;
        }
        const speakerFormat = output.templates?.speakerFormat || "**{speaker}**";
        const next = scoped.size
            ? renameSpeakersInNoteLines(read.content, speakerFormat, renames, scoped)
            : renameSpeakersInMarkdown(read.content, speakerFormat, renames);
        if (next === read.content) {
            const scope = scoped.size ? scoped : null;
            if (noteShowsAnySpeaker(read.content, speakerFormat, targets, scope)) result.alreadyCurrentNotes += 1;
            else if (scoped.size || allowBroad) result.unmatchedNotes += 1;
            continue;
        }
        try {
            await writeFile(output.path, next);
            result.updatedNotes += 1;
        } catch {
            result.failed += 1;
        }
    }
    return result;
}

function describeApplyResult(result: SpeakerRenameApplyResult): string {
    const parts = [`更新 ${result.updatedTranscriptFiles} 个转写文件`, `${result.updatedNotes} 篇笔记`];
    if (result.alreadyCurrentNotes) parts.push(`${result.alreadyCurrentNotes} 篇笔记已是目标名称`);
    if (result.unmatchedNotes) parts.push(`${result.unmatchedNotes} 篇笔记没有对应说话人片段`);
    if (result.unscopableNotes) parts.push(`${result.unscopableNotes} 篇笔记缺少该音频的时间链接（未改动）`);
    if (result.missingOutputs) parts.push(`${result.missingOutputs} 个输出文件不存在`);
    if (result.failed) parts.push(`${result.failed} 个输出写入失败`);
    return parts.join("，");
}

async function resolveRoster(
    plugin: any,
    audioPath: string,
    section: SidecarTranscriptSection,
    provided?: readonly SidecarSpeakerEntry[],
): Promise<SidecarSpeakerEntry[]> {
    if (section.speakers.length) return section.speakers;
    if (provided && provided.length) return provided.map(cloneEntry);
    try {
        const loaded = await loadTranscriptDocument(plugin, audioPath);
        const segments = loaded?.document?.segments || [];
        return deriveSpeakerRoster(segments);
    } catch {
        return [];
    }
}

function entriesMap(entries: readonly {label: string; name?: string}[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const entry of entries) {
        const label = String(entry.label || "").trim();
        if (!label) continue;
        map.set(label, String(entry.name || "").trim() || label);
    }
    return map;
}

function sameLabelComposition(previous: readonly string[], current: readonly string[]): boolean {
    if (previous.length !== current.length) return false;
    const set = new Set(previous);
    return current.every(label => set.has(label));
}

export interface StoredSpeakerApplyPlan {
    renames: SpeakerRename[];
    storedNames: Record<string, string>;
    nextEntries: SidecarSpeakerEntry[];
    participants: string[];
    profileId: string;
    droppedCollisions: string[];
    labelCompositionChanged: boolean;
}

/**
 * 参考 TranscriptionService.applyStoredSpeakerNames：把侧车已保存的说话人名称应用到新转写。
 * - 以本次引擎标签为基准；显示名与本次任一标签冲突时丢弃（避免两名合并）并记入 droppedCollisions；
 * - 新名单头按本次标签顺序重构，附首次连续发言起止，并保留旧标签中本次未出现的条目（供未来转写复用）；
 * - 同时合并本次参与者名单，返回可直接写回的 participants 与 profileId；
 * - 本次标签组合与侧车旧名单不同时标记 labelCompositionChanged（仅提示，不阻止应用）。
 */
export function planStoredSpeakerApply<T extends {speaker?: string}>(
    section: SidecarTranscriptSection,
    segments: readonly T[],
    participants: readonly string[] = [],
    profileId = "",
): {plan: StoredSpeakerApplyPlan; segments: T[]} {
    const runRoster = buildSidecarSpeakerRoster(segments);
    const prevSpeakers = Array.isArray(section?.speakers) ? section.speakers.map(cloneEntry) : [];
    const oldParticipants = Array.isArray(section?.participants) ? section.participants : [];
    const cleanProfileId = String(profileId || "").trim();
    if (!runRoster.length) {
        const plan: StoredSpeakerApplyPlan = {
            renames: [],
            storedNames: {},
            nextEntries: prevSpeakers,
            participants: mergeParticipantNames(oldParticipants, participants),
            profileId: cleanProfileId,
            droppedCollisions: [],
            labelCompositionChanged: false,
        };
        return {plan, segments: [...(segments || [])]};
    }
    const runLabels = new Set(runRoster.map(entry => entry.label));
    const storedNames = new Map<string, string>();
    const droppedCollisions: string[] = [];
    for (const entry of prevSpeakers) {
        const name = String(entry.name || "").trim();
        if (!name) continue;
        if (runLabels.has(name)) {
            if (!droppedCollisions.includes(name)) droppedCollisions.push(name);
            continue;
        }
        storedNames.set(entry.label, name);
    }
    const head: SidecarSpeakerEntry[] = runRoster.map(entry => {
        const name = storedNames.get(entry.label);
        return {
            ...cloneEntry(entry),
            ...(name ? {name} : {}),
        };
    });
    const kept = prevSpeakers.filter(entry => !runLabels.has(entry.label)).map(cloneEntry);
    const nextEntries = [...head, ...kept];
    const previousLabels = prevSpeakers.map(entry => entry.label);
    const runLabelList = runRoster.map(entry => entry.label);
    const renames: SpeakerRename[] = [];
    for (const entry of head) {
        if (entry.name && entry.name !== entry.label) renames.push({from: entry.label, to: entry.name});
    }
    const map = new Map(storedNames);
    const renamedSegments = (segments || []).map(seg => {
        const from = String(seg?.speaker ?? "").trim();
        const to = from ? map.get(from) : undefined;
        return to && to !== from ? {...seg, speaker: to} : seg;
    });
    const plainNames: Record<string, string> = Object.create(null);
    for (const [label, name] of storedNames) {
        Object.defineProperty(plainNames, label, {value: name, enumerable: true, configurable: true, writable: true});
    }
    const plan: StoredSpeakerApplyPlan = {
        renames,
        storedNames: plainNames,
        nextEntries,
        participants: mergeParticipantNames(oldParticipants, participants),
        profileId: cleanProfileId,
        droppedCollisions,
        labelCompositionChanged: previousLabels.length > 0 && !sameLabelComposition(previousLabels, runLabelList),
    };
    return {plan, segments: renamedSegments};
}

export interface StoredSpeakerApplyOutcome<T extends {speaker?: string}> {
    segments: T[];
    applied: SpeakerRename[];
    nextEntries: SidecarSpeakerEntry[];
    droppedCollisions: string[];
    labelCompositionChanged: boolean;
    warnings: string[];
    section: SidecarTranscriptSection;
}

/**
 * 重转写时应用侧车已存说话人名称并刷新名单（best-effort：侧车损坏或读取失败时原文返回，不阻断转写）。
 * wholeRecording=false 时只应用名称不改写名单（用于仅补转部分片段的场景）。
 */
export async function applyStoredSpeakerNamesToTranscript<T extends {speaker?: string}>(
    audioPath: string,
    segments: readonly T[],
    options: {participants?: readonly string[]; profileId?: string; wholeRecording?: boolean} = {},
): Promise<StoredSpeakerApplyOutcome<T>> {
    const original = [...(segments || [])];
    const empty = (): StoredSpeakerApplyOutcome<T> => ({
        segments: original,
        applied: [],
        nextEntries: [],
        droppedCollisions: [],
        labelCompositionChanged: false,
        warnings: [],
        section: {speakers: [], participants: [], noteOutputs: [], fileOutputs: [], history: []},
    });
    try {
        const read = await readSidecarTranscriptSection(audioPath);
        if (read.corrupt) return empty();
        const runRoster = buildSidecarSpeakerRoster(original);
        if (!runRoster.length) return {...empty(), section: read.section};
        const participants = Array.isArray(options.participants) ? options.participants : [];
        const profileId = String(options.profileId || "").trim();
        const {plan, segments: renamed} = planStoredSpeakerApply(read.section, original, participants, profileId);
        if (options.wholeRecording !== false && plan.nextEntries.length) {
            await refreshSidecarSpeakers(audioPath, plan.nextEntries, participants, profileId);
        }
        const warnings: string[] = [];
        if (plan.droppedCollisions.length) {
            warnings.push(`之前保存的说话人名称与本次标签冲突，未自动应用：${plan.droppedCollisions.join("、")}；请检查说话人名称。`);
        }
        if (options.wholeRecording !== false && plan.labelCompositionChanged) {
            warnings.push("说话人标签与上次转写不同，已保存的名称可能不再对应，请检查说话人名称。");
        }
        return {
            segments: renamed,
            applied: plan.renames,
            nextEntries: plan.nextEntries,
            droppedCollisions: plan.droppedCollisions,
            labelCompositionChanged: plan.labelCompositionChanged,
            warnings,
            section: read.section,
        };
    } catch {
        return empty();
    }
}

/**
 * 应用说话人重命名/合并：更新 sidecar 名单与历史，同步改写已写出的转写文件与笔记输出。
 * 新增多人合并需调用方确认（allowMerges=true）；无时间链接笔记需 allowBroad=true 才会整篇改写。
 */
export async function renameAudioTranscriptSpeakers(
    plugin: any,
    audioPath: string,
    entries: readonly {label: string; name?: string}[],
    options: SpeakerRenameFlowOptions = {},
): Promise<SpeakerRenameOutcome> {
    const sidecar = await readSidecarTranscriptSection(audioPath);
    if (sidecar.corrupt) return {kind: "refused", message: "侧车文件损坏，未修改任何内容"};
    const collisions = speakerLabelCollisions(entries);
    const roster = await resolveRoster(plugin, audioPath, sidecar.section, options.roster);
    if (!roster.length) return {kind: "refused", message: "未找到说话人名单；请先完成转写或为段落添加说话人"};
    const rosterLabels = new Set(roster.map(entry => entry.label));
    for (const entry of entries) {
        const label = String(entry.label || "").trim();
        const target = String(entry.name || "").trim();
        if (!target || target === label) continue;
        const own = roster.find(r => r.label === label) || roster.find(r => effectiveName(r) === label);
        if (rosterLabels.has(target) && own?.label !== target && !collisions.includes(target)) collisions.push(target);
    }
    if (collisions.length) {
        return {kind: "refused", message: `目标名称与另一位说话人的标签冲突：${collisions.join("、")}`};
    }

    const merges = addedMerges(speakerMerges(roster), speakerMerges(entries));
    if (merges.length && !options.allowMerges) {
        const text = merges.map(m => `${m.labels.join(" + ")} → ${m.name}`).join("；");
        return {kind: "needs-confirm", merges, message: `将合并说话人：${text}`};
    }

    const targets = entriesMap(entries);
    const byLabel = new Map(roster.map(entry => [entry.label, entry]));
    const plan = planSpeakerRename(roster, label => {
        if (targets.has(label)) return targets.get(label)!;
        const entry = byLabel.get(label);
        const display = entry ? effectiveName(entry) : label;
        if (targets.has(display)) return targets.get(display)!;
        return label;
    });
    if (!planHasWork(plan)) {
        const ambiguity = plan.ambiguous.length ? `；以下标签因与另一标签同名被跳过：${plan.ambiguous.join("、")}` : "";
        return {kind: "unchanged", message: `说话人名称没有变化${ambiguity}`};
    }

    const result = await applySpeakerRenamesToOutputs(plugin, audioPath, sidecar.section, plan.renames, {allowBroad: options.allowBroad});
    const profileId = String(options.profileId || "").trim();
    let rememberedNames: string[] = [];
    let participantNoteError = "";
    if (profileId) {
        try {
            const settings = await loadAudioParticipantSettings(plugin);
            const remembered = await rememberParticipantsInProfile(settings.profiles, profileId, Object.values(plan.nextNames));
            rememberedNames = remembered.added;
            participantNoteError = remembered.noteError || "";
            if (remembered.added.length) {
                await saveAudioParticipantSettings(plugin, {...settings, profiles: remembered.profiles});
            }
        } catch {
            // 记住参与者姓名是尽力而为：失败不阻断已应用的改名
        }
    }
    if (plan.changed) {
        const participants = Object.values(plan.nextNames);
        await commitSidecarSpeakerRename(audioPath, plan.nextEntries, plan.nextNames, participants, profileId);
    }
    const ambiguity = plan.ambiguous.length ? `；跳过冲突标签：${plan.ambiguous.join("、")}` : "";
    const rememberedInfo = rememberedNames.length ? `；已记住 ${rememberedNames.length} 个参与者姓名` : "";
    const noteErrorInfo = participantNoteError ? `；${participantNoteError}` : "";
    return {
        kind: "applied",
        message: `已重命名 ${plan.renames.length} 位说话人：${describeApplyResult(result)}${ambiguity}${rememberedInfo}${noteErrorInfo}`,
        result,
        plan,
        section: sidecar.section,
        ...(rememberedNames.length ? {rememberedNames} : {}),
    };
}

/** 撤销最近一次说话人重命名：恢复上一份名单快照、同步改写输出，并弹出一条历史。 */
export async function undoLastSpeakerRename(
    plugin: any,
    audioPath: string,
    options: SpeakerRenameApplyOptions = {},
): Promise<SpeakerRenameOutcome> {
    const sidecar = await readSidecarTranscriptSection(audioPath);
    if (sidecar.corrupt) return {kind: "refused", message: "侧车文件损坏，未修改任何内容"};
    const history = sidecar.section.history;
    if (!history.length) return {kind: "unchanged", message: "没有可撤销的说话人重命名"};
    if (!sidecar.section.speakers.length) return {kind: "refused", message: "侧车没有说话人名单，无法撤销"};

    const previous: SidecarRenameHistoryEntry | null = history.length >= 2 ? history[history.length - 2] : null;
    const prevNames = previous?.names || {};
    const plan = planSpeakerRename(sidecar.section.speakers, label => (
        Object.prototype.hasOwnProperty.call(prevNames, label) ? prevNames[label] : label
    ));
    let result: SpeakerRenameApplyResult = {
        updatedNotes: 0,
        updatedTranscriptFiles: 0,
        failed: 0,
        unscopableNotes: 0,
        alreadyCurrentNotes: 0,
        unmatchedNotes: 0,
        missingOutputs: 0,
    };
    if (planHasWork(plan)) {
        result = await applySpeakerRenamesToOutputs(plugin, audioPath, sidecar.section, plan.renames, options);
        await setSidecarSpeakers(audioPath, plan.nextEntries);
    }
    await popSidecarRenameHistory(audioPath);
    const ambiguity = plan.ambiguous.length
        ? `；已合并的显示文本无法拆分，输出保持「${plan.ambiguous.join("、")}」`
        : "";
    const message = planHasWork(plan)
        ? (plan.renames.length
            ? `已撤销上次说话人重命名：${describeApplyResult(result)}${ambiguity}`
            : `已恢复说话人名单${ambiguity}`)
        : "已撤销历史记录（说话人名称已恢复）";
    return {kind: "applied", message, result, plan, section: sidecar.section};
}

export const SPEAKER_RENAME_HISTORY_LIMIT = SIDECAR_HISTORY_LIMIT;