// 音频 PCM 工具：Web Audio 解码、16 kHz 单声道 WAV 编码与区间截取（分片转写与失败片段重试共用）

export const TRANSCRIBE_SAMPLE_RATE = 16000;
export const TRANSCRIBE_BYTES_PER_SEC = TRANSCRIBE_SAMPLE_RATE * 2;
export const WAV_HEADER_SIZE = 44;

export interface DecodedAudioLike {
    duration: number;
    sampleRate: number;
    length: number;
    numberOfChannels?: number;
    getChannelData(channel: number): Float32Array;
}

function toArrayBuffer(data: ArrayBuffer | ArrayBufferView): ArrayBuffer {
    if (data instanceof ArrayBuffer) return data.slice(0);
    if (ArrayBuffer.isView(data)) {
        return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    }
    return new Uint8Array(data as ArrayLike<number>).buffer;
}

/** 编码单声道 16-bit PCM WAV（16 kHz 转写上传用）。 */
export function encodeMonoPcm16Wav(samples: Float32Array, sampleRate = TRANSCRIBE_SAMPLE_RATE): ArrayBuffer {
    const dataSize = samples.length * 2;
    const buffer = new ArrayBuffer(WAV_HEADER_SIZE + dataSize);
    const view = new DataView(buffer);
    const writeAscii = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, "data");
    view.setUint32(40, dataSize, true);
    let offset = WAV_HEADER_SIZE;
    for (let i = 0; i < samples.length; i++) {
        const clamped = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
        offset += 2;
    }
    return buffer;
}

/** 用 Web Audio 解码任意受支持音频为 AudioBuffer（调用方负责后续区间切片）。 */
export async function decodeAudioToBuffer(data: ArrayBuffer | ArrayBufferView): Promise<any> {
    const scope = window as any;
    const AudioCtx = scope.AudioContext || scope.webkitAudioContext;
    if (!AudioCtx) {
        throw new Error("当前环境不支持 Web Audio，无法解码音频");
    }
    const ctx = new AudioCtx();
    try {
        const decoded = await ctx.decodeAudioData(toArrayBuffer(data));
        if (!decoded || !decoded.length || !(Number(decoded.duration) > 0)) {
            throw new Error("无法解码音频文件");
        }
        return decoded;
    } finally {
        try {
            await ctx.close?.();
        } catch {
            // 忽略关闭失败
        }
    }
}

/** 将已解码 AudioBuffer 的 [startSeconds, endSeconds] 区间重采样为 16 kHz 单声道 WAV。 */
export async function encodeDecodedRangeToWav(
    decoded: any,
    startSeconds: number,
    endSeconds: number,
    sampleRate = TRANSCRIBE_SAMPLE_RATE,
): Promise<{wav: ArrayBuffer; duration: number}> {
    const scope = window as any;
    const Offline = scope.OfflineAudioContext || scope.webkitOfflineAudioContext;
    if (!Offline) {
        throw new Error("当前环境不支持 OfflineAudioContext，无法截取音频区间");
    }
    if (!decoded || !decoded.length || !(Number(decoded.duration) > 0)) {
        throw new Error("无法解码音频文件");
    }
    const total = Number(decoded.duration);
    const start = Math.max(0, Math.min(Number(startSeconds) || 0, total));
    const end = Math.min(Number(endSeconds) || 0, total);
    if (!(end > start)) {
        throw new Error("音频区间超出音频时长");
    }
    const frames = Math.max(1, Math.ceil((end - start) * sampleRate));
    const offline = new Offline(1, frames, sampleRate);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0, start, end - start);
    const rendered = await offline.startRendering();
    const samples = rendered.getChannelData(0) as Float32Array;
    return {
        wav: encodeMonoPcm16Wav(samples, sampleRate),
        duration: end - start,
    };
}

/** 解码并截取 [startSeconds, endSeconds] 区间为 16 kHz 单声道 WAV。 */
export async function decodeAudioRangeToWav(
    data: ArrayBuffer | ArrayBufferView,
    startSeconds: number,
    endSeconds: number,
): Promise<{wav: ArrayBuffer; duration: number}> {
    const decoded = await decodeAudioToBuffer(data);
    return await encodeDecodedRangeToWav(decoded, startSeconds, endSeconds);
}