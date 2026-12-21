// 离线音频清理（参考 audio-recorder cleanup/audioDsp.ts、AudioProcessingService.ts、cleanupRun.ts 与 NoteInserter.insertProcessedAudioEmbed）。
// 提供三阶段处理（高通、噪声门、响度电平）、声道降混、处理后 WAV 写盘、笔记嵌入替换/插入、删源与结果描述。
import {mkdir, readBinaryFile, removeFile, writeBinaryFile} from "../api/file";
import {basename} from "./path";
import {buildFileRefMd, buildFileRefUrl} from "./file-ref";
import {isMobileFrontend} from "./platform";
import {
    ChannelMode,
    createWavHeader,
    decodeAudioBuffer,
    downmixChannelData,
    getWavSampleFormatDescriptor,
    isMonoChannelMode,
    normalizeChannelMode,
    normalizeWavSampleFormat,
    resolveOutputDir,
    uniqueAudioOutputPath,
    writePcmFrames,
    type WavSampleFormat,
} from "./audio-tools";
import {
    getVisibleEditableMarkdownContent,
    saveMarkdownTabInstance,
} from "../tabs/markdown-tab";
import {
    AUDIO_LINK_ACTION,
    audioReferenceTargetMatchesSource,
    finalizeAudioOutputLinks,
    normalizeAudioLinkAction,
    type AudioLinkAction,
    type VaultAudioLinkUpdateResult,
} from "./audio-vault-links";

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
// 平台保护上限（参考 constants.ts 与 platform/capabilities.ts）
export const MAX_AUDIO_CLEANUP_BYTES = 1024 * 1024 * 1024;
export const MOBILE_MAX_AUDIO_CLEANUP_BYTES = 256 * 1024 * 1024;
export const MAX_AUDIO_CLEANUP_SECONDS = 2 * 60 * 60;
export const MOBILE_MAX_AUDIO_CLEANUP_SECONDS = 45 * 60;
export const MAX_AUDIO_CLEANUP_DECODED_SAMPLES = 256 * 1024 * 1024;
export const MOBILE_MAX_CLEANUP_DECODED_SAMPLES = 64 * 1024 * 1024;
export const CLEANUP_SEGMENT_SECONDS = 120;
export const CLEANUP_WARMUP_SECONDS = 3;

export interface CleanupPlatformCapabilities {
    maxDecodeBytes: number;
    maxCleanupSeconds: number;
    maxCleanupDecodedSamples: number;
}

export interface CleanupAudioMetadata {
    durationSeconds: number | null;
    sampleRate: number;
    channels: number;
}

/** 按桌面/移动平台返回清理上限（与参考 capabilities 桌面/移动两套数值一致）。 */
export function resolveCleanupCapabilities(mobile: boolean = isMobileFrontend()): CleanupPlatformCapabilities {
    return mobile
        ? {
            maxDecodeBytes: MOBILE_MAX_AUDIO_CLEANUP_BYTES,
            maxCleanupSeconds: MOBILE_MAX_AUDIO_CLEANUP_SECONDS,
            maxCleanupDecodedSamples: MOBILE_MAX_CLEANUP_DECODED_SAMPLES,
        }
        : {
            maxDecodeBytes: MAX_AUDIO_CLEANUP_BYTES,
            maxCleanupSeconds: MAX_AUDIO_CLEANUP_SECONDS,
            maxCleanupDecodedSamples: MAX_AUDIO_CLEANUP_DECODED_SAMPLES,
        };
}

function cleanupTooLongMessage(maxSeconds: number): string {
    return `音频过长，无法在此清理（上限 ${Math.round(maxSeconds / 60)} 分钟）。请先切分后再处理。`;
}

function cleanupTooLargeMessage(): string {
    return "音频过大，无法在此清理。请先切分后再处理。";
}

/** 解码前按编码字节数拦截超限文件。 */
export function validateCleanupSourceBytes(bytes: number, capabilities: CleanupPlatformCapabilities = resolveCleanupCapabilities()): void {
    if (Number.isFinite(bytes) && bytes > capabilities.maxDecodeBytes) {
        throw new Error(cleanupTooLargeMessage());
    }
}

/**
 * 解码前按容器头元数据估算时长与解码样本量，拦截压缩文件解码后撑爆内存的情况。
 * 读不到时长/采样率时不做判断，交由解码后的 validateDecodedCleanupAudio 兜底。
 */
export function validateCleanupMetadata(metadata: CleanupAudioMetadata | null | undefined, capabilities: CleanupPlatformCapabilities = resolveCleanupCapabilities()): void {
    if (!metadata || metadata.durationSeconds === null || metadata.durationSeconds === undefined) return;
    const duration = Number(metadata.durationSeconds);
    if (!Number.isFinite(duration)) return;
    if (duration > capabilities.maxCleanupSeconds) {
        throw new Error(cleanupTooLongMessage(capabilities.maxCleanupSeconds));
    }
    const sampleRate = Number(metadata.sampleRate) || 0;
    const channels = Math.max(1, Number(metadata.channels) || 1);
    if (sampleRate > 0) {
        const estimatedSamples = Math.ceil(duration * sampleRate) * channels;
        if (estimatedSamples > capabilities.maxCleanupDecodedSamples) {
            throw new Error(cleanupTooLargeMessage());
        }
    }
}

/** 解码后按实际时长与帧数×声道数拦截超限音频。 */
export function validateDecodedCleanupAudio(
    durationSeconds: number,
    frames: number,
    channels: number,
    capabilities: CleanupPlatformCapabilities = resolveCleanupCapabilities(),
): void {
    if (Number.isFinite(durationSeconds) && durationSeconds > capabilities.maxCleanupSeconds) {
        throw new Error(cleanupTooLongMessage(capabilities.maxCleanupSeconds));
    }
    if (Math.max(0, frames) * Math.max(1, channels) > capabilities.maxCleanupDecodedSamples) {
        throw new Error(cleanupTooLargeMessage());
    }
}

function asBytesView(data: ArrayBuffer | Uint8Array | DataView): Uint8Array {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
    let out = "";
    for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i] || 0);
    return out;
}

/**
 * 轻量音频容器头探测（参考 AudioFileAnalyzer.probeAudioMetadata 的无解码预估）：
 * 解析 RIFF/WAVE 的 fmt/data 块读取时长、采样率、声道数；其它容器返回 null，由解码后上限兜底。
 */
export function probeCleanupAudioMetadata(data: ArrayBuffer | Uint8Array | DataView): CleanupAudioMetadata | null {
    const bytes = asBytesView(data);
    if (bytes.byteLength < 44) return null;
    if (readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WAVE") return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    let channels = 0;
    let sampleRate = 0;
    let byteRate = 0;
    let blockAlign = 0;
    let dataSize: number | null = null;
    while (offset + 8 <= bytes.byteLength) {
        const id = readAscii(bytes, offset, 4);
        const size = view.getUint32(offset + 4, true);
        const body = offset + 8;
        if (id === "fmt " && body + 16 <= bytes.byteLength) {
            channels = view.getUint16(body + 2, true);
            sampleRate = view.getUint32(body + 4, true);
            byteRate = view.getUint32(body + 8, true);
            blockAlign = view.getUint16(body + 12, true);
        } else if (id === "data") {
            const remaining = Math.max(0, bytes.byteLength - body);
            dataSize = size === 0 || size === 0xffffffff || size > remaining ? remaining : size;
        }
        const next = body + size + (size & 1);
        if (next <= offset) break;
        offset = next;
    }
    if (!(sampleRate > 0) || !(channels > 0) || dataSize === null) return null;
    let durationSeconds: number | null = null;
    if (byteRate > 0) {
        durationSeconds = dataSize / byteRate;
    } else if (blockAlign > 0) {
        durationSeconds = (dataSize / blockAlign) / sampleRate;
    }
    if (durationSeconds !== null && !Number.isFinite(durationSeconds)) durationSeconds = null;
    return {durationSeconds, sampleRate, channels};
}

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

function sourceChannelsOf(buffer: AudioBuffer | {sampleRate: number; channels: Float32Array[]}): {sampleRate: number; channels: Float32Array[]} {
    if (typeof (buffer as AudioBuffer).getChannelData === "function") {
        const ab = buffer as AudioBuffer;
        const channels: Float32Array[] = [];
        for (let c = 0; c < ab.numberOfChannels; c++) channels.push(ab.getChannelData(c));
        return {sampleRate: ab.sampleRate || 44100, channels};
    }
    const data = buffer as {sampleRate: number; channels: Float32Array[]};
    return {sampleRate: data.sampleRate || 44100, channels: (data.channels || []).filter(Boolean)};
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

export interface CleanupSegmentOptions {
    segmentSeconds?: number;
    warmupSeconds?: number;
    yieldBetweenSegments?: boolean;
    /** 处理后 WAV 输出位深（默认 16 位整数）。 */
    wavFormat?: WavSampleFormat | string;
}

function normalizedSegmentOptions(options: CleanupSegmentOptions = {}): {segmentSeconds: number; warmupSeconds: number; yieldBetweenSegments: boolean; wavFormat: WavSampleFormat} {
    const seg = Number(options.segmentSeconds);
    const warm = Number(options.warmupSeconds);
    return {
        segmentSeconds: Number.isFinite(seg) && seg > 0 ? seg : CLEANUP_SEGMENT_SECONDS,
        warmupSeconds: Number.isFinite(warm) && warm >= 0 ? warm : CLEANUP_WARMUP_SECONDS,
        yieldBetweenSegments: options.yieldBetweenSegments !== false,
        wavFormat: normalizeWavSampleFormat(options.wavFormat),
    };
}

async function yieldCleanupSegment(): Promise<void> {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
}

/**
 * 单段清理：可带前导暖机，先降混/噪声门，再经 OfflineAudioContext 做高通与电平。
 * 与参考 AudioProcessingService.processSegment 顺序一致，暖机帧由调用方丢弃。
 */
async function processCleanupSegment(
    sourceChannels: Float32Array[],
    sampleRate: number,
    config: AudioDspConfig,
    inStart: number,
    segEnd: number,
): Promise<Float32Array[]> {
    let segment = sourceChannels.map(channel => channel.subarray(inStart, segEnd));
    if (isMonoChannelMode(config.channelMode) && segment.length > 1) {
        segment = [downmixChannelData(segment, config.channelMode)];
    }
    if (config.gate.enabled) {
        segment = segment.map(channel => applyNoiseGateToChannel(channel, sampleRate, config.gate.thresholdDb));
    }
    if (config.highPass.enabled || config.leveling.enabled) {
        segment = await renderOffline(segment, sampleRate, config);
    }
    return segment;
}

/**
 * 分段处理到 Float32 输出（参考 audio-recorder 分段暖机管线）：
 * 每段前带 3 秒暖机后丢弃，内存里只保留整段输出，用于离线缓冲/测试。
 */
async function processSegmentsToChannels(
    sourceChannels: Float32Array[],
    sampleRate: number,
    config: AudioDspConfig,
    options: CleanupSegmentOptions = {},
): Promise<Float32Array[]> {
    const totalFrames = sourceChannels[0]?.length ?? 0;
    if (!(totalFrames > 0)) throw new Error("文件没有可解码的音频数据");
    const opts = normalizedSegmentOptions(options);
    const outputChannels = isMonoChannelMode(config.channelMode) && sourceChannels.length > 1 ? 1 : sourceChannels.length;
    const out: Float32Array[] = [];
    for (let c = 0; c < outputChannels; c++) out.push(new Float32Array(totalFrames));
    const segmentFrames = Math.max(1, Math.floor(sampleRate * opts.segmentSeconds));
    const warmupFrames = Math.floor(sampleRate * opts.warmupSeconds);
    for (let segStart = 0; segStart < totalFrames; segStart += segmentFrames) {
        const segEnd = Math.min(totalFrames, segStart + segmentFrames);
        const inStart = Math.max(0, segStart - warmupFrames);
        const keepFrom = segStart - inStart;
        const kept = segEnd - segStart;
        const processed = await processCleanupSegment(sourceChannels, sampleRate, config, inStart, segEnd);
        for (let c = 0; c < outputChannels; c++) {
            const src = processed[c];
            if (!src) continue;
            out[c].set(src.subarray(keepFrom, keepFrom + kept), segStart);
        }
        if (segEnd < totalFrames && opts.yieldBetweenSegments) await yieldCleanupSegment();
    }
    return out;
}

function createWavBuffer(
    numFrames: number,
    numChannels: number,
    sampleRate: number,
    wavFormat: WavSampleFormat = "int16",
): {out: Uint8Array; view: DataView; pcmOffset: number} {
    const desc = getWavSampleFormatDescriptor(wavFormat);
    const channels = Math.max(1, numChannels);
    const dataBytes = numFrames * channels * desc.bytes;
    const header = createWavHeader(channels, sampleRate, dataBytes, desc.id);
    const pad = dataBytes % 2;
    const out = new Uint8Array(header.length + dataBytes + pad);
    out.set(header, 0);
    return {out, view: new DataView(out.buffer), pcmOffset: header.length};
}

/** 按指定位深写出帧数据（16-bit/24-bit 整数 PCM 或 32-bit float）。 */
function writeWavFrames(
    view: DataView,
    pcmOffset: number,
    channels: Float32Array[],
    fromFrame: number,
    frameCount: number,
    targetFrame: number,
    wavFormat: WavSampleFormat,
): void {
    writePcmFrames(view, pcmOffset, channels, fromFrame, frameCount, targetFrame, wavFormat);
}

/**
 * 分段清理并直接写入一次性分配的 WAV 输出（参考 AudioProcessingService.process）：
 * 长音频只在内存中保留解码输入与最终 WAV，每段降混/噪声门/离线渲染后立即释放。
 */
async function processSegmentsToWav(
    sourceChannels: Float32Array[],
    sampleRate: number,
    config: AudioDspConfig,
    options: CleanupSegmentOptions = {},
): Promise<Uint8Array> {
    const totalFrames = sourceChannels[0]?.length ?? 0;
    if (!(totalFrames > 0)) throw new Error("文件没有可解码的音频数据");
    const opts = normalizedSegmentOptions(options);
    const outputChannels = isMonoChannelMode(config.channelMode) && sourceChannels.length > 1 ? 1 : sourceChannels.length;
    const {out, view, pcmOffset} = createWavBuffer(totalFrames, outputChannels, sampleRate, opts.wavFormat);
    const segmentFrames = Math.max(1, Math.floor(sampleRate * opts.segmentSeconds));
    const warmupFrames = Math.floor(sampleRate * opts.warmupSeconds);
    for (let segStart = 0; segStart < totalFrames; segStart += segmentFrames) {
        const segEnd = Math.min(totalFrames, segStart + segmentFrames);
        const inStart = Math.max(0, segStart - warmupFrames);
        const keepFrom = segStart - inStart;
        const processed = await processCleanupSegment(sourceChannels, sampleRate, config, inStart, segEnd);
        writeWavFrames(view, pcmOffset, processed, keepFrom, segEnd - segStart, segStart, opts.wavFormat);
        if (segEnd < totalFrames && opts.yieldBetweenSegments) await yieldCleanupSegment();
    }
    return out;
}

/** 对解码后的音频执行清理链：先按声道模式降混，再噪声门 → 高通 → 电平（分段暖机，结果与连续处理等价）。 */
export async function cleanupAudioBufferDsp(
    buffer: AudioBuffer | {sampleRate: number; channels: Float32Array[]},
    configInput: AudioCleanupConfigInput,
    options?: CleanupSegmentOptions,
): Promise<{sampleRate: number; channels: Float32Array[]}> {
    const config = normalizeAudioDspConfig(configInput);
    const {sampleRate, channels: sourceChannels} = sourceChannelsOf(buffer);
    const channels = await processSegmentsToChannels(sourceChannels, sampleRate, config, options);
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

/** 执行清理并写出唯一的 `<原名>-processed.wav` 副本（不改源文件）；带平台字节/时长/解码样本上限保护。 */
export async function processAudioCleanupFile(
    audioPath: string,
    configInput: AudioCleanupConfigInput = {},
    outDir?: string,
    options: CleanupSegmentOptions = {},
): Promise<ProcessedAudioFileResult> {
    const config = normalizeAudioDspConfig(configInput);
    if (!hasActiveChange(config)) {
        throw new Error("请至少启用一个处理阶段，或选择单声道声道选项");
    }
    const capabilities = resolveCleanupCapabilities();
    const data = await readBinaryFile(audioPath);
    validateCleanupSourceBytes(data.byteLength, capabilities);
    validateCleanupMetadata(probeCleanupAudioMetadata(data), capabilities);
    const buffer = await decodeAudioBuffer(data);
    validateDecodedCleanupAudio(buffer.duration, buffer.length, buffer.numberOfChannels, capabilities);
    if (!(buffer.length > 0) || buffer.numberOfChannels <= 0) throw new Error("文件没有可解码的音频数据");
    const sourceChannels: Float32Array[] = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) sourceChannels.push(buffer.getChannelData(c));
    const sampleRate = buffer.sampleRate || 44100;
    const bytes = await processSegmentsToWav(sourceChannels, sampleRate, config, options);
    const outputChannels = isMonoChannelMode(config.channelMode) && sourceChannels.length > 1 ? 1 : sourceChannels.length;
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
        sampleRate,
        channels: outputChannels,
        duration: buffer.length / sampleRate,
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
    return audioReferenceTargetMatchesSource(targetRaw, notePath, sourcePath);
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
    /** 笔记链接动作；缺省按旧行为：删源用 replace，不删源用 after */
    linkAction?: AudioLinkAction | string;
    /** 全库 .md 扫描根目录（默认 /data） */
    vaultRoot?: string;
    maxVaultFiles?: number;
    wavFormat?: WavSampleFormat | string;
    onProcessed?: (info: {outputPath: string; replaceSource: boolean}) => void | Promise<void>;
}

export interface AudioCleanupFlowResult {
    sourcePath: string;
    outputPath: string;
    sourceKept: boolean;
    sourceKeptReason?: string;
    linkedNotePath: string | null;
    linkedNotePaths: string[];
    noteEdit: VisibleNoteLinkResult | null;
    linkAction: AudioLinkAction;
    vaultLink: VaultAudioLinkUpdateResult | null;
    config: AudioDspConfig;
    sampleRate: number;
    channels: number;
    duration: number;
    bytes: number;
}

/**
 * 一次完整清理：写处理后副本 → 更新可见笔记与全库 .md 链接 → 按需安全删除源文件。
 * 链接失败只记录日志不使清理失败；删除失败或链接未全部更新时保留源文件并返回原因。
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
    const processed = await processAudioCleanupFile(audioPath, config, options.outDir, {
        wavFormat: options.wavFormat,
    });
    const deleteSource = options.deleteSource === true;
    const linkAction = normalizeAudioLinkAction(
        options.linkAction ?? (deleteSource ? AUDIO_LINK_ACTION.Replace : AUDIO_LINK_ACTION.After),
    );
    let linkedNotePath: string | null = null;
    let linkedNotePaths: string[] = [];
    let noteEdit: VisibleNoteLinkResult | null = null;
    let vaultLink: VaultAudioLinkUpdateResult | null = null;
    let sourceKept = false;
    let sourceKeptReason: string | undefined;
    if (options.onProcessed) {
        try {
            await options.onProcessed({outputPath: processed.path, replaceSource: deleteSource});
        } catch (e) {
            console.warn("[siyuan-virtual-tree] Failed to link the processed audio:", e);
        }
        if (deleteSource) {
            try {
                await removeFile(audioPath);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] Failed to delete source audio after processing:", e);
                sourceKept = true;
                sourceKeptReason = "源文件删除失败，已保留源文件";
            }
        }
    } else if (options.linkNote === false) {
        if (deleteSource) {
            try {
                await removeFile(audioPath);
            } catch (e) {
                sourceKept = true;
                sourceKeptReason = "源文件删除失败，已保留源文件";
            }
        }
    } else {
        try {
            const fin = await finalizeAudioOutputLinks(plugin, audioPath, [processed.path], {
                linkAction,
                deleteSource,
                baseDir: options.vaultRoot,
                maxFiles: options.maxVaultFiles,
            });
            vaultLink = fin.vaultLink;
            linkedNotePaths = fin.updatedPaths;
            sourceKept = fin.sourceKept;
            sourceKeptReason = fin.sourceKeptReason;
            if (fin.linkError) {
                console.warn("[siyuan-virtual-tree] Failed to update audio links:", fin.linkError);
            }
            if (fin.visibleNote) {
                noteEdit = {
                    path: fin.visibleNote.path,
                    matched: fin.visibleNote.matched,
                    replaced: fin.visibleNote.rewritten,
                    inserted: fin.visibleNote.inserted,
                    saved: fin.visibleNote.saved,
                };
                linkedNotePath = fin.visibleNote.path;
            } else if (linkedNotePaths.length) {
                linkedNotePath = linkedNotePaths[0];
            }
        } catch (e) {
            console.warn("[siyuan-virtual-tree] Failed to link the processed audio into notes:", e);
            if (deleteSource) {
                sourceKept = true;
                sourceKeptReason = "更新笔记链接失败，已保留源文件";
            }
        }
    }
    return {
        sourcePath: audioPath,
        outputPath: processed.path,
        sourceKept,
        sourceKeptReason,
        linkedNotePath,
        linkedNotePaths,
        noteEdit,
        linkAction,
        vaultLink,
        config: processed.config,
        sampleRate: processed.sampleRate,
        channels: processed.channels,
        duration: processed.duration,
        bytes: processed.bytes.length,
    };
}

export function describeAudioCleanupResult(result: Pick<AudioCleanupFlowResult, "outputPath" | "sourceKept" | "sourceKeptReason" | "sourcePath">): string {
    const kept = result.sourceKept
        ? `，${result.sourceKeptReason || "源文件已保留"}`
        : "";
    return `处理后音频已保存到 ${result.outputPath}${kept}`;
}