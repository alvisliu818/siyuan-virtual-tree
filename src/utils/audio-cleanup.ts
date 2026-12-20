// 离线音频清理（参考 audio-recorder cleanup/audioDsp.ts、AudioProcessingService.ts、cleanupRun.ts 与 NoteInserter.insertProcessedAudioEmbed）。
// 提供三阶段处理（高通、噪声门、响度电平）、声道降混、处理后 WAV 写盘、笔记嵌入替换/插入、删源与结果描述。
import {mkdir, readBinaryFile, removeFile, writeBinaryFile} from "../api/file";
import {basename} from "./path";
import {buildFileRefMd, buildFileRefUrl} from "./file-ref";
import {
    ChannelMode,
    decodeAudioBuffer,
    downmixChannelData,
    encodeWav,
    isMonoChannelMode,
    normalizeChannelMode,
    resolveOutputDir,
    uniqueAudioOutputPath,
} from "./audio-tools";
import {
    getVisibleEditableMarkdownContent,
    saveMarkdownTabInstance,
} from "../tabs/markdown-tab";

export const DEFAULT_CLEANUP_HIGHPASS_HZ = 80;
export const MIN_CLEANUP_HIGHPASS_HZ = 20;
export const MAX_CLEANUP_HIGHPASS_HZ = 300;
export const DEFAULT_CLEANUP_GATE_THRESHOLD_DB = -50;
export const MIN_CLEANUP_GATE_THRESHOLD_DB = -80;
export const MAX_CLEANUP_GATE_THRESHOLD_DB = -20;
export const DEFAULT_CLEANUP_LEVELING_MAKEUP_DB = 6;
export const MIN_CLEANUP_LEVELING_MAKEUP_DB = 0;
export const MAX_CLEANUP_LEVELING_MAKEUP_DB = 24;
export const CLEANUP_HIGHPASS_STEP_HZ = 5;
export const CLEANUP_GATE_STEP_DB = 1;
export const CLEANUP_LEVELING_STEP_DB = 1;
export const CLEANUP_GATE_WINDOW_SECONDS = 0.02;
export const CLEANUP_GATE_HYSTERESIS_DB = 6;
export const CLEANUP_GATE_ATTACK_MS = 5;
export const CLEANUP_GATE_RELEASE_MS = 80;
export const CLEANUP_LEVELING_THRESHOLD_DB = -24;
export const CLEANUP_LEVELING_KNEE_DB = 30;
export const CLEANUP_LEVELING_RATIO = 12;
export const CLEANUP_LEVELING_ATTACK_SECONDS = 0.003;
export const CLEANUP_LEVELING_RELEASE_SECONDS = 0.25;

export interface VoiceBoostStages {
    highPass: {enabled: boolean; hz: number};
    gate: {enabled: boolean; thresholdDb: number};
    leveling: {enabled: boolean; makeupDb: number};
}

export interface AudioDspConfig extends VoiceBoostStages {
    channelMode: ChannelMode;
}

export interface AudioCleanupSettingsInput {
    cleanupHighPassEnabled?: boolean;
    cleanupHighPassHz?: number;
    cleanupNoiseGateEnabled?: boolean;
    cleanupNoiseGateThresholdDb?: number;
    cleanupLevelingEnabled?: boolean;
    cleanupLevelingMakeupDb?: number;
}

export interface AudioCleanupConfigInput extends AudioCleanupSettingsInput {
    highPass?: {enabled?: boolean; hz?: number};
    gate?: {enabled?: boolean; thresholdDb?: number};
    leveling?: {enabled?: boolean; makeupDb?: number};
    channelMode?: ChannelMode | string;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

/** 解析三个处理阶段，数值夹紧到参考实现范围。 */
export function resolveVoiceBoostStages(settings: AudioCleanupSettingsInput = {}): VoiceBoostStages {
    return {
        highPass: {
            enabled: settings.cleanupHighPassEnabled !== false,
            hz: clampNumber(settings.cleanupHighPassHz, MIN_CLEANUP_HIGHPASS_HZ, MAX_CLEANUP_HIGHPASS_HZ, DEFAULT_CLEANUP_HIGHPASS_HZ),
        },
        gate: {
            enabled: settings.cleanupNoiseGateEnabled === true,
            thresholdDb: clampNumber(settings.cleanupNoiseGateThresholdDb, MIN_CLEANUP_GATE_THRESHOLD_DB, MAX_CLEANUP_GATE_THRESHOLD_DB, DEFAULT_CLEANUP_GATE_THRESHOLD_DB),
        },
        leveling: {
            enabled: settings.cleanupLevelingEnabled === true,
            makeupDb: clampNumber(settings.cleanupLevelingMakeupDb, MIN_CLEANUP_LEVELING_MAKEUP_DB, MAX_CLEANUP_LEVELING_MAKEUP_DB, DEFAULT_CLEANUP_LEVELING_MAKEUP_DB),
        },
    };
}

/** 从插件设置解析清理默认配置（声道固定 Source，由调用方按次选择）。 */
export function resolveAudioDspConfig(settings: AudioCleanupSettingsInput = {}): AudioDspConfig {
    return {...resolveVoiceBoostStages(settings), channelMode: ChannelMode.Source};
}

/** 归一化/夹紧任意清理配置输入（支持嵌套阶段对象与扁平设置字段）。 */
export function normalizeAudioDspConfig(input: AudioCleanupConfigInput = {}): AudioDspConfig {
    const flat: AudioCleanupSettingsInput = {
        cleanupHighPassEnabled: input.highPass?.enabled ?? input.cleanupHighPassEnabled,
        cleanupHighPassHz: input.highPass?.hz ?? input.cleanupHighPassHz,
        cleanupNoiseGateEnabled: input.gate?.enabled ?? input.cleanupNoiseGateEnabled,
        cleanupNoiseGateThresholdDb: input.gate?.thresholdDb ?? input.cleanupNoiseGateThresholdDb,
        cleanupLevelingEnabled: input.leveling?.enabled ?? input.cleanupLevelingEnabled,
        cleanupLevelingMakeupDb: input.leveling?.makeupDb ?? input.cleanupLevelingMakeupDb,
    };
    return {...resolveVoiceBoostStages(flat), channelMode: normalizeChannelMode(input.channelMode)};
}

export function hasActiveStage(config: VoiceBoostStages): boolean {
    return !!(config.highPass.enabled || config.gate.enabled || config.leveling.enabled);
}

export function hasActiveChange(config: AudioDspConfig): boolean {
    return hasActiveStage(config) || config.channelMode !== ChannelMode.Source;
}

export function voiceBoostStagesEqual(a: VoiceBoostStages, b: VoiceBoostStages): boolean {
    return a.highPass.enabled === b.highPass.enabled
        && a.highPass.hz === b.highPass.hz
        && a.gate.enabled === b.gate.enabled
        && a.gate.thresholdDb === b.gate.thresholdDb
        && a.leveling.enabled === b.leveling.enabled
        && a.leveling.makeupDb === b.leveling.makeupDb;
}

export function dbToGain(db: number): number {
    return Math.pow(10, db / 20);
}

/** 噪声门滞回判断：达到阈值开启，低于阈值-滞回才关闭，中间保持当前状态。 */
export function gateShouldOpen(rmsDb: number, thresholdDb: number, hysteresisDb: number, currentlyOpen: boolean): boolean {
    if (rmsDb >= thresholdDb) return true;
    if (rmsDb <= thresholdDb - hysteresisDb) return false;
    return currentlyOpen;
}

/** 对单声道采样应用参考前馈噪声门（短窗 RMS + 滞回 + attack/release 平滑）。 */
export function applyNoiseGateToChannel(
    samples: Float32Array,
    sampleRate: number,
    thresholdDb: number,
    attackMs = CLEANUP_GATE_ATTACK_MS,
    releaseMs = CLEANUP_GATE_RELEASE_MS,
): Float32Array {
    const out = new Float32Array(samples.length);
    if (samples.length === 0 || sampleRate <= 0) return out;
    const windowSize = Math.max(1, Math.floor(sampleRate * CLEANUP_GATE_WINDOW_SECONDS));
    const attackCoef = Math.exp(-1 / Math.max(1, sampleRate * (attackMs / 1000)));
    const releaseCoef = Math.exp(-1 / Math.max(1, sampleRate * (releaseMs / 1000)));
    let open = true;
    let gain = 1;
    for (let start = 0; start < samples.length; start += windowSize) {
        const end = Math.min(samples.length, start + windowSize);
        let sumSquares = 0;
        for (let i = start; i < end; i++) {
            const sample = samples[i] ?? 0;
            sumSquares += sample * sample;
        }
        const rms = Math.sqrt(sumSquares / Math.max(1, end - start));
        const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
        open = gateShouldOpen(rmsDb, thresholdDb, CLEANUP_GATE_HYSTERESIS_DB, open);
        const target = open ? 1 : 0;
        for (let i = start; i < end; i++) {
            const coef = target > gain ? attackCoef : releaseCoef;
            gain = target + (gain - target) * coef;
            out[i] = (samples[i] ?? 0) * gain;
        }
    }
    return out;
}

function copyChannelData(buffer: AudioBuffer | {sampleRate: number; channels: Float32Array[]}): {sampleRate: number; channels: Float32Array[]} {
    const isBuffer = typeof (buffer as AudioBuffer).getChannelData === "function";
    if (isBuffer) {
        const ab = buffer as AudioBuffer;
        const channels: Float32Array[] = [];
        for (let c = 0; c < ab.numberOfChannels; c++) channels.push(Float32Array.from(ab.getChannelData(c)));
        return {sampleRate: ab.sampleRate || 44100, channels};
    }
    const data = buffer as {sampleRate: number; channels: Float32Array[]};
    return {sampleRate: data.sampleRate || 44100, channels: data.channels.map(ch => Float32Array.from(ch))};
}

function fallbackHighPass(samples: Float32Array, sampleRate: number, hz: number): void {
    if (!(hz > 0) || !(sampleRate > 0)) return;
    const dt = 1 / sampleRate;
    const rc = 1 / (2 * Math.PI * hz);
    const alpha = rc / (rc + dt);
    let prevX = samples[0] || 0;
    let prevY = 0;
    for (let i = 0; i < samples.length; i++) {
        const x = samples[i];
        const y = alpha * (prevY + x - prevX);
        prevX = x;
        prevY = y;
        samples[i] = y;
    }
}

async function renderOffline(channels: Float32Array[], sampleRate: number, config: AudioDspConfig): Promise<Float32Array[]> {
    const numChannels = Math.max(1, channels.length);
    const length = channels[0]?.length ?? 0;
    if (length === 0) return channels;
    const OfflineCtor = (globalThis as any).OfflineAudioContext || (globalThis as any).webkitOfflineAudioContext;
    if (!OfflineCtor) {
        const copy = channels.map(ch => Float32Array.from(ch));
        if (config.highPass.enabled) copy.forEach(ch => fallbackHighPass(ch, sampleRate, config.highPass.hz));
        if (config.leveling.enabled) {
            const makeup = dbToGain(config.leveling.makeupDb);
            copy.forEach(ch => { for (let i = 0; i < ch.length; i++) ch[i] *= makeup; });
        }
        return copy;
    }
    try {
        const offline = new OfflineCtor(numChannels, length, sampleRate);
        const buffer = offline.createBuffer(numChannels, length, sampleRate);
        for (let i = 0; i < numChannels; i++) {
            const channel = channels[i];
            if (channel) buffer.getChannelData(i).set(channel);
        }
        const source = offline.createBufferSource();
        source.buffer = buffer;
        let node: any = source;
        if (config.highPass.enabled) {
            const filter = offline.createBiquadFilter();
            filter.type = "highpass";
            filter.frequency.value = config.highPass.hz;
            node.connect(filter);
            node = filter;
        }
        if (config.leveling.enabled) {
            const compressor = offline.createDynamicsCompressor();
            compressor.threshold.value = CLEANUP_LEVELING_THRESHOLD_DB;
            compressor.knee.value = CLEANUP_LEVELING_KNEE_DB;
            compressor.ratio.value = CLEANUP_LEVELING_RATIO;
            compressor.attack.value = CLEANUP_LEVELING_ATTACK_SECONDS;
            compressor.release.value = CLEANUP_LEVELING_RELEASE_SECONDS;
            node.connect(compressor);
            const makeup = offline.createGain();
            makeup.gain.value = dbToGain(config.leveling.makeupDb);
            compressor.connect(makeup);
            node = makeup;
        }
        node.connect(offline.destination);
        source.start();
        const rendered = await offline.startRendering();
        const result: Float32Array[] = [];
        for (let i = 0; i < rendered.numberOfChannels; i++) result.push(Float32Array.from(rendered.getChannelData(i)));
        return result;
    } catch {
        const copy = channels.map(ch => Float32Array.from(ch));
        if (config.highPass.enabled) copy.forEach(ch => fallbackHighPass(ch, sampleRate, config.highPass.hz));
        if (config.leveling.enabled) {
            const makeup = dbToGain(config.leveling.makeupDb);
            copy.forEach(ch => { for (let i = 0; i < ch.length; i++) ch[i] *= makeup; });
        }
        return copy;
    }
}

/** 对解码后的音频执行清理链：先按声道模式降混，再噪声门 → 高通 → 电平（与参考顺序一致）。 */
export async function cleanupAudioBufferDsp(
    buffer: AudioBuffer | {sampleRate: number; channels: Float32Array[]},
    configInput: AudioCleanupConfigInput,
): Promise<{sampleRate: number; channels: Float32Array[]}> {
    const config = normalizeAudioDspConfig(configInput);
    const {sampleRate, channels: sourceChannels} = copyChannelData(buffer);
    let channels = sourceChannels;
    if (isMonoChannelMode(config.channelMode) && channels.length > 1) {
        channels = [downmixChannelData(channels, config.channelMode)];
    }
    if (!(channels[0]?.length > 0)) throw new Error("文件没有可解码的音频数据");
    if (config.gate.enabled) {
        channels = channels.map(ch => applyNoiseGateToChannel(ch, sampleRate, config.gate.thresholdDb));
    }
    if (config.highPass.enabled || config.leveling.enabled) {
        channels = await renderOffline(channels, sampleRate, config);
    }
    return {sampleRate, channels};
}

export interface ProcessedAudioFileResult {
    path: string;
    bytes: Uint8Array;
    config: AudioDspConfig;
    sampleRate: number;
    channels: number;
    duration: number;
}

/** 执行清理并写出唯一的 `<原名>-processed.wav` 副本（不改源文件）。 */
export async function processAudioCleanupFile(
    audioPath: string,
    configInput: AudioCleanupConfigInput = {},
    outDir?: string,
): Promise<ProcessedAudioFileResult> {
    const config = normalizeAudioDspConfig(configInput);
    if (!hasActiveChange(config)) {
        throw new Error("请至少启用一个处理阶段，或选择单声道声道选项");
    }
    const data = await readBinaryFile(audioPath);
    const buffer = await decodeAudioBuffer(data);
    const cleaned = await cleanupAudioBufferDsp(buffer, config);
    const bytes = encodeWav(cleaned.channels, cleaned.sampleRate);
    const base = basename(audioPath).replace(/\.[^.]+$/, "");
    const dir = resolveOutputDir(audioPath, outDir);
    const target = await uniqueAudioOutputPath(`${dir}/${base}-processed.wav`);
    try {
        await mkdir(dir);
    } catch {
        // 目录已存在
    }
    await writeBinaryFile(target, bytes);
    return {
        path: target,
        bytes,
        config,
        sampleRate: cleaned.sampleRate,
        channels: cleaned.channels.length,
        duration: (cleaned.channels[0]?.length || 0) / cleaned.sampleRate,
    };
}

// ===== 处理后音频嵌入/替换笔记 =====

export type AudioEmbedKind = "wiki" | "markdown" | "html";

export interface AudioEmbedMatch {
    index: number;
    length: number;
    text: string;
    kind: AudioEmbedKind;
    target: string;
}

export interface ProcessedAudioNoteEditOptions {
    notePath: string;
    sourcePath: string;
    processedPath: string;
    replaceSource: boolean;
}

export interface ProcessedAudioNoteEditPlan {
    content: string;
    changed: boolean;
    matched: number;
    replaced: number;
    inserted: boolean;
}

function normalizeEmbedPath(raw: string): string {
    let s = String(raw || "").trim();
    if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
    s = s.replace(/\\/g, "/");
    try {
        s = decodeURIComponent(s);
    } catch {
        // 保留原样
    }
    s = s.replace(/^file:\/{2,3}/i, "");
    if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
    const cut = s.search(/[?#]/);
    if (cut >= 0) s = s.slice(0, cut);
    return s.replace(/\/+/g, "/");
}

function dirNameOf(path: string): string {
    const p = String(path || "").replace(/\\/g, "/");
    const i = p.lastIndexOf("/");
    return i >= 0 ? p.slice(0, i) : "";
}

function collapseSegments(path: string): string {
    const s = String(path || "").replace(/\\/g, "/");
    const absolute = s.startsWith("/");
    const driveMatch = /^[a-zA-Z]:/.exec(s);
    const stack: string[] = [];
    const rest = driveMatch ? s.slice(2) : s;
    for (const seg of rest.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
            else if (!absolute && !driveMatch) stack.push("..");
        } else {
            stack.push(seg);
        }
    }
    const joined = stack.join("/");
    if (driveMatch) return `${driveMatch[0]}/${joined}`;
    return `${absolute ? "/" : ""}${joined}`;
}

function embedTargetMatchesSource(targetRaw: string, notePath: string, sourcePath: string): boolean {
    const raw = String(targetRaw || "").trim();
    if (!raw) return false;
    const target = normalizeEmbedPath(raw);
    const source = normalizeEmbedPath(sourcePath);
    if (!target || !source) return false;
    const tl = target.toLowerCase();
    const sl = source.toLowerCase();
    if (tl === sl) return true;
    if (!target.includes("/")) return basename(source).toLowerCase() === tl;
    if (/^[a-zA-Z]:\//.test(target) || target.startsWith("/")) {
        const noLead = tl.replace(/^\/+/, "");
        return sl === tl || sl.endsWith(`/${noLead}`) || sl.endsWith(tl);
    }
    const noteNorm = normalizeEmbedPath(notePath);
    const dir = dirNameOf(noteNorm);
    const combined = collapseSegments(`${dir}/${target}`);
    if (combined.toLowerCase() === sl) return true;
    // 笔记目录相对找不到时,与 Obsidian 一样回退到仓库根相对路径解析。
    const noLead = tl.replace(/^\/+/, "");
    return sl.endsWith(`/${combined.replace(/^\/+/, "").toLowerCase()}`) || sl.endsWith(`/${noLead}`);
}

/** 找出笔记中解析到 sourcePath 的音频嵌入（![[...]]、![](...)、<audio>/<video> src）。 */
export function findAudioEmbeds(text: string, notePath: string, sourcePath: string): AudioEmbedMatch[] {
    const content = String(text ?? "");
    const matches: AudioEmbedMatch[] = [];
    let m: RegExpExecArray | null;
    const wikiRe = /!\[\[([^\[\]\n]+)\]\]/g;
    while ((m = wikiRe.exec(content))) {
        const raw = m[1];
        const noAlias = raw.split("|")[0].trim();
        const target = noAlias.split("#")[0].trim();
        if (!embedTargetMatchesSource(target, notePath, sourcePath)) continue;
        matches.push({index: m.index, length: m[0].length, text: m[0], kind: "wiki", target});
    }
    const mdRe = /!\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)\n]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
    while ((m = mdRe.exec(content))) {
        const targetRaw = m[1];
        if (!embedTargetMatchesSource(targetRaw, notePath, sourcePath)) continue;
        matches.push({index: m.index, length: m[0].length, text: m[0], kind: "markdown", target: targetRaw});
    }
    const htmlRe = /<(?:audio|video)\b[^>]*\bsrc\s*=\s*(["'])([^"']+)\1[^>]*>/gi;
    while ((m = htmlRe.exec(content))) {
        const targetRaw = m[2];
        if (!embedTargetMatchesSource(targetRaw, notePath, sourcePath)) continue;
        matches.push({index: m.index, length: m[0].length, text: m[0], kind: "html", target: targetRaw});
    }
    matches.sort((a, b) => a.index - b.index);
    return matches;
}

function processedEmbedFor(match: AudioEmbedMatch, processedPath: string): string {
    const label = basename(processedPath);
    if (match.kind === "wiki") {
        return `![[${label}]]`;
    }
    if (match.kind === "html") {
        const url = buildFileRefUrl({path: processedPath, label});
        return match.text.replace(/(\bsrc\s*=\s*)(["'])([^"']*)\2/i, (_all, prefix, quote) => `${prefix}${quote}${url}${quote}`);
    }
    return `!${buildFileRefMd({path: processedPath, label})}`;
}

/**
 * 计算清理后音频嵌入对笔记正文的修改：
 * replaceSource=true 时替换全部源音频嵌入；否则把新嵌入插到第一个源嵌入之后（保留源）。
 */
export function planProcessedAudioNoteEdit(content: string, options: ProcessedAudioNoteEditOptions): ProcessedAudioNoteEditPlan {
    const text = String(content ?? "");
    const matches = findAudioEmbeds(text, options.notePath, options.sourcePath);
    if (!matches.length) {
        return {content: text, changed: false, matched: 0, replaced: 0, inserted: false};
    }
    if (!options.replaceSource) {
        const first = matches[0];
        const newEmbed = processedEmbedFor(first, options.processedPath);
        let insertAt = first.index + first.length;
        if (first.kind === "html") {
            const lineEnd = text.indexOf("\n", insertAt);
            insertAt = lineEnd >= 0 ? lineEnd : text.length;
        }
        const next = `${text.slice(0, insertAt)}\n${newEmbed}${text.slice(insertAt)}`;
        return {content: next, changed: true, matched: matches.length, replaced: 0, inserted: true};
    }
    let next = text;
    let replaced = 0;
    const byText = new Map<string, string>();
    for (const match of matches) {
        if (!byText.has(match.text)) byText.set(match.text, processedEmbedFor(match, options.processedPath));
    }
    for (const [original, replacement] of byText) {
        const parts = next.split(original);
        if (parts.length > 1) replaced += parts.length - 1;
        next = parts.join(replacement);
    }
    return {content: next, changed: replaced > 0, matched: matches.length, replaced, inserted: false};
}

export interface VisibleNoteLinkResult {
    path: string;
    matched: number;
    replaced: number;
    inserted: boolean;
    saved: boolean;
}

/**
 * 将处理后音频写入当前可见可编辑 Markdown 笔记：替换源嵌入或插到首个源嵌入后。
 * 当前没有可见可编辑笔记、或笔记未嵌入源音频时返回 null（不视为失败）。
 */
export async function applyProcessedAudioEmbedToVisibleNote(
    plugin: any,
    sourcePath: string,
    processedPath: string,
    replaceSource: boolean,
): Promise<VisibleNoteLinkResult | null> {
    const info = getVisibleEditableMarkdownContent(plugin as any);
    if (!info) return null;
    const plan = planProcessedAudioNoteEdit(info.text, {
        notePath: info.path,
        sourcePath,
        processedPath,
        replaceSource,
    });
    if (!plan.changed) return null;
    let applied = false;
    try {
        applied = !!(info.tab as any)?._replaceMarkdown?.(plan.content);
    } catch {
        applied = false;
    }
    if (!applied) return null;
    const saved = await saveMarkdownTabInstance(info.tab);
    return {path: info.path, matched: plan.matched, replaced: plan.replaced, inserted: plan.inserted, saved};
}

export interface AudioCleanupFlowOptions {
    outDir?: string;
    deleteSource?: boolean;
    linkNote?: boolean;
    onProcessed?: (info: {outputPath: string; replaceSource: boolean}) => void | Promise<void>;
}

export interface AudioCleanupFlowResult {
    sourcePath: string;
    outputPath: string;
    sourceKept: boolean;
    linkedNotePath: string | null;
    noteEdit: VisibleNoteLinkResult | null;
    config: AudioDspConfig;
    sampleRate: number;
    channels: number;
    duration: number;
    bytes: number;
}

/**
 * 一次完整清理：写处理后副本 → 链接/替换笔记嵌入（源仍存在时做）→ 按需删除源文件。
 * 链接失败只记录日志不使清理失败；删除失败返回 sourceKept=true。
 */
export async function runAudioCleanupFlow(
    plugin: any,
    audioPath: string,
    configInput: AudioCleanupConfigInput = {},
    options: AudioCleanupFlowOptions = {},
): Promise<AudioCleanupFlowResult> {
    const config = normalizeAudioDspConfig(configInput);
    if (!hasActiveChange(config)) {
        throw new Error("请至少启用一个处理阶段，或选择单声道声道选项");
    }
    const processed = await processAudioCleanupFile(audioPath, config, options.outDir);
    let linkedNotePath: string | null = null;
    let noteEdit: VisibleNoteLinkResult | null = null;
    const replaceSource = options.deleteSource === true;
    if (options.onProcessed) {
        try {
            await options.onProcessed({outputPath: processed.path, replaceSource});
        } catch (e) {
            console.warn("[siyuan-virtual-tree] Failed to link the processed audio:", e);
        }
    } else if (options.linkNote !== false) {
        try {
            const edit = await applyProcessedAudioEmbedToVisibleNote(plugin, audioPath, processed.path, replaceSource);
            if (edit) {
                noteEdit = edit;
                linkedNotePath = edit.path;
            }
        } catch (e) {
            console.warn("[siyuan-virtual-tree] Failed to link the processed audio into the note:", e);
        }
    }
    let sourceKept = false;
    if (replaceSource) {
        try {
            await removeFile(audioPath);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] Failed to delete source audio after processing:", e);
            sourceKept = true;
        }
    }
    return {
        sourcePath: audioPath,
        outputPath: processed.path,
        sourceKept,
        linkedNotePath,
        noteEdit,
        config: processed.config,
        sampleRate: processed.sampleRate,
        channels: processed.channels,
        duration: processed.duration,
        bytes: processed.bytes.length,
    };
}

export function describeAudioCleanupResult(result: Pick<AudioCleanupFlowResult, "outputPath" | "sourceKept" | "sourcePath">): string {
    const kept = result.sourceKept ? "，但源文件删除失败，已保留源文件" : "";
    return `处理后音频已保存到 ${result.outputPath}${kept}`;
}