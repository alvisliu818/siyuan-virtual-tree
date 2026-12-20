// 音频系统诊断报告（参考 audio-recorder diagnostics/SystemDiagnostics / SystemInfoModal）。
// 汇总浏览器/宿主能力、音频设备、编解码支持、录音格式与清理上限，输出可复制 Markdown。
import {resolveCleanupCapabilities, type CleanupPlatformCapabilities} from "./audio-cleanup";
import pluginMeta from "../../plugin.json";

export interface AudioDiagnosticsDevice {
    kind: string;
    label: string;
    systemAudio: boolean;
}

export interface AudioDiagnosticsReport {
    generatedAt: string;
    pluginVersion: string;
    userAgent: string;
    platform: string;
    language: string;
    hardwareConcurrency: number;
    deviceMemory?: number;
    audioContextSupported: boolean;
    offlineAudioContextSupported: boolean;
    audioContextSampleRate?: number;
    audioContextError?: string;
    mediaDevicesSupported: boolean;
    mediaRecorderSupported: boolean;
    recorderMimeSupport: Record<string, boolean>;
    waveEncoding: {
        wav16: boolean;
        wav24: boolean;
        wav32Float: boolean;
    };
    cleanupCapabilities: CleanupPlatformCapabilities;
    audioInputs: AudioDiagnosticsDevice[];
    audioOutputs: AudioDiagnosticsDevice[];
    otherDevices: number;
    devicesError?: string;
}

const RECORDER_MIME_TYPES = [
    "audio/webm;codecs=opus",
    "audio/ogg;codecs=opus",
    "audio/mp4",
    "audio/webm",
    "audio/mpeg",
    "audio/wav",
    "audio/flac",
];

const SYSTEM_AUDIO_LABEL_RE = /(stereo\s*mix|what\s*u\s*hear|loopback|monitor|cable|blackhole|soundflower|voicemeeter|system\s*audio|系统声音|立体声混音|混音)/i;

export function looksLikeSystemAudioLabel(label: string): boolean {
    return SYSTEM_AUDIO_LABEL_RE.test(String(label || ""));
}

function isoLocalNow(): string {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function safeRecorderMimeSupport(): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    const supported = typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function";
    for (const mime of RECORDER_MIME_TYPES) {
        let ok = false;
        if (supported) {
            try {
                ok = !!MediaRecorder.isTypeSupported(mime);
            } catch {
                ok = false;
            }
        }
        out[mime] = ok;
    }
    return out;
}

async function collectDevices(): Promise<{
    inputs: AudioDiagnosticsDevice[];
    outputs: AudioDiagnosticsDevice[];
    other: number;
    error?: string;
}> {
    const md = typeof navigator !== "undefined" ? (navigator as any).mediaDevices : null;
    if (!md || typeof md.enumerateDevices !== "function") {
        return {inputs: [], outputs: [], other: 0, error: "当前环境不支持 enumerateDevices"};
    }
    try {
        const list = await md.enumerateDevices();
        const inputs: AudioDiagnosticsDevice[] = [];
        const outputs: AudioDiagnosticsDevice[] = [];
        let other = 0;
        for (const d of list || []) {
            const kind = String(d?.kind || "");
            const label = String(d?.label || "");
            if (kind === "audioinput") {
                inputs.push({kind, label: label || "（未授权名称）", systemAudio: looksLikeSystemAudioLabel(label)});
            } else if (kind === "audiooutput") {
                outputs.push({kind, label: label || "（未授权名称）", systemAudio: looksLikeSystemAudioLabel(label)});
            } else {
                other += 1;
            }
        }
        return {inputs, outputs, other};
    } catch (e: any) {
        return {inputs: [], outputs: [], other: 0, error: String(e?.message || e)};
    }
}

function probeAudioContext(): {supported: boolean; sampleRate?: number; error?: string} {
    const AC = typeof window !== "undefined" ? (window as any).AudioContext || (window as any).webkitAudioContext : null;
    if (typeof AC !== "function") return {supported: false, error: "不支持 AudioContext"};
    try {
        const ctx = new AC();
        const sampleRate = Number(ctx.sampleRate) || undefined;
        try {
            void ctx.close?.();
        } catch {
            // ignore
        }
        return {supported: true, sampleRate};
    } catch (e: any) {
        return {supported: false, error: String(e?.message || e)};
    }
}

export async function collectAudioDiagnostics(plugin?: any): Promise<AudioDiagnosticsReport> {
    const nav = typeof navigator !== "undefined" ? navigator : ({} as Navigator);
    const ac = probeAudioContext();
    const devices = await collectDevices();
    const version = String(
        plugin?.manifest?.version
        || plugin?.app?.plugins?.getPlugin?.(plugin?.name)?.version
        || (pluginMeta as any)?.version
        || plugin?.version
        || "",
    ).trim();
    return {
        generatedAt: isoLocalNow(),
        pluginVersion: version,
        userAgent: String(nav.userAgent || ""),
        platform: String((nav as any).platform || ""),
        language: String(nav.language || ""),
        hardwareConcurrency: Number(nav.hardwareConcurrency) || 0,
        deviceMemory: Number((nav as any).deviceMemory) || undefined,
        audioContextSupported: ac.supported,
        offlineAudioContextSupported: typeof OfflineAudioContext !== "undefined" || typeof (window as any)?.webkitOfflineAudioContext !== "undefined",
        audioContextSampleRate: ac.sampleRate,
        audioContextError: ac.error,
        mediaDevicesSupported: !!(nav as any).mediaDevices,
        mediaRecorderSupported: typeof MediaRecorder !== "undefined",
        recorderMimeSupport: safeRecorderMimeSupport(),
        waveEncoding: {
            wav16: true,
            wav24: true,
            wav32Float: true,
        },
        cleanupCapabilities: resolveCleanupCapabilities(),
        audioInputs: devices.inputs,
        audioOutputs: devices.outputs,
        otherDevices: devices.other,
        devicesError: devices.error,
    };
}

export function formatAudioDiagnostics(report: AudioDiagnosticsReport): string {
    const yes = (v: boolean) => v ? "支持" : "不支持";
    const caps = report.cleanupCapabilities;
    const lines: string[] = [
        "# 音频系统诊断报告",
        "",
        `- 生成时间：${report.generatedAt}`,
        `- 插件版本：${report.pluginVersion || "未知"}`,
        `- 平台：${report.platform || "未知"}`,
        `- 语言：${report.language || "未知"}`,
        `- 逻辑核心数：${report.hardwareConcurrency || "未知"}`,
        `- User-Agent：\`${report.userAgent || "未知"}\``,
        "",
        "## 音频能力",
        `- AudioContext：${yes(report.audioContextSupported)}${report.audioContextSampleRate ? `（${report.audioContextSampleRate} Hz）` : ""}${report.audioContextError ? `，${report.audioContextError}` : ""}`,
        `- OfflineAudioContext：${yes(report.offlineAudioContextSupported)}`,
        `- MediaDevices：${yes(report.mediaDevicesSupported)}`,
        `- MediaRecorder：${yes(report.mediaRecorderSupported)}`,
        "- 录音 MIME 支持：",
        ...Object.entries(report.recorderMimeSupport).map(([mime, ok]) => `  - ${ok ? "✓" : "✗"} \`${mime}\``),
        "",
        "## WAV 输出能力",
        `- WAV：16-bit PCM ${report.waveEncoding.wav16 ? "✓" : "✗"}，24-bit PCM ${report.waveEncoding.wav24 ? "✓" : "✗"}，32-bit Float ${report.waveEncoding.wav32Float ? "✓" : "✗"}`,
        "",
        "## 音频清理上限",
        `- 单文件大小上限：${(caps.maxDecodeBytes / 1024 / 1024).toFixed(0)} MB`,
        `- 时长上限：${Math.round(caps.maxCleanupSeconds / 60)} 分钟`,
        `- 解码样本上限：${(caps.maxCleanupDecodedSamples / 1024 / 1024).toFixed(0)}M`,
        "",
        "## 音频输入设备",
    ];
    if (report.devicesError) lines.push(`- 设备枚举失败：${report.devicesError}`);
    else if (!report.audioInputs.length) lines.push("- 未发现音频输入设备（或尚未授权设备名称）");
    else {
        for (const d of report.audioInputs) {
            lines.push(`- ${d.label}${d.systemAudio ? "（系统声音）" : ""}`);
        }
    }
    lines.push("", "## 音频输出设备");
    if (!report.audioOutputs.length) lines.push("- 未发现音频输出设备（或尚未授权设备名称）");
    else {
        for (const d of report.audioOutputs) {
            lines.push(`- ${d.label}${d.systemAudio ? "（系统声音）" : ""}`);
        }
    }
    lines.push("", `- 其他设备数量：${report.otherDevices}`);
    return lines.join("\n");
}