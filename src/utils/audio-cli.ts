// 音频 CLI 等价能力（参考 audio-recorder actions/audioJobsCli、transcribeCli、speakersCli）：
// 思源插件没有 Obsidian 的命令行宿主，这里提供统一的参数解析与纯函数，
// 由插件方法 runAudioCliCommand 在无界面流程中调度现有音频信息/转换/拆分/清理/转写/说话人能力。

export const AUDIO_CLI_COMMANDS = [
    "info",
    "convert",
    "split",
    "cleanup",
    "transcribe",
    "speakers",
    "help",
] as const;

export type AudioCliCommandName = (typeof AUDIO_CLI_COMMANDS)[number];

export interface ParsedAudioCliCommand {
    command: AudioCliCommandName | string;
    args: Record<string, string | boolean>;
    positionals: string[];
}

export interface AudioCliInfoSummary {
    path: string;
    durationSeconds: number;
    sampleRate: number;
    channels: number;
    sizeBytes?: number;
}

export interface AudioCliResult {
    ok: boolean;
    command: string;
    output: string;
    data?: any;
}

const BOOLEAN_KEYS = new Set([
    "help", "h", "del", "delete", "link", "wait", "list", "undo", "broad", "merge",
    "diarize", "summary", "llmSummary", "advanced", "advancedEnabled", "postProcess",
    "postProcessEnabled", "showCostEstimates", "autoChapters",
]);

/** 拆分命令行字符串（保留 Windows 路径反斜杠，支持单/双引号包裹参数）。 */
export function tokenizeAudioCli(input: string): string[] {
    const text = String(input || "").trim();
    if (!text) return [];
    const tokens: string[] = [];
    let current = "";
    let quote = "";
    let hasToken = false;
    const push = () => {
        if (hasToken) {
            tokens.push(current);
            current = "";
            hasToken = false;
        }
    };
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) {
                quote = "";
                continue;
            }
            current += ch;
            hasToken = true;
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            hasToken = true;
            continue;
        }
        if (/\s/.test(ch)) {
            push();
            continue;
        }
        current += ch;
        hasToken = true;
    }
    if (quote) throw new Error("命令行引号未闭合");
    push();
    return tokens;
}

function normalizeCommandName(raw: unknown): string {
    const text = String(raw || "").trim();
    if (!text) return "help";
    const kebab = text.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
    switch (kebab) {
        case "info":
        case "audio-jobs-info":
            return "info";
        case "convert":
        case "audio-jobs-convert":
            return "convert";
        case "split":
        case "audio-jobs-split":
            return "split";
        case "cleanup":
        case "cleanup-from-cli":
        case "audio-jobs-cleanup":
            return "cleanup";
        case "transcribe":
        case "transcribe-from-cli":
            return "transcribe";
        case "speakers":
        case "speakers-from-cli":
            return "speakers";
        case "help":
        case "--help":
        case "-h":
            return "help";
        default:
            return kebab;
    }
}

function normalizeKey(raw: string): string {
    const parts = String(raw || "").replace(/^--?/, "").split(/[-_]/).filter(Boolean);
    if (!parts.length) return "";
    return parts[0].toLowerCase() + parts.slice(1).map(p => p ? p[0].toUpperCase() + p.slice(1).toLowerCase() : "").join("");
}

/** 解析命令行字符串或结构化参数为 {command,args,positionals}。 */
export function parseAudioCliArgs(input: string | Record<string, any>): ParsedAudioCliCommand {
    if (input && typeof input === "object" && !Array.isArray(input)) {
        const commandRaw = input.command ?? input.cmd ?? input.action ?? "help";
        const rest = {...input};
        delete rest.command;
        delete rest.cmd;
        delete rest.action;
        const args: Record<string, string | boolean> = {};
        for (const [k, v] of Object.entries(rest)) {
            const key = normalizeKey(k);
            if (!key) continue;
            if (typeof v === "boolean") args[key] = v;
            else if (v === undefined || v === null) continue;
            else if (typeof v === "string") args[key] = v;
            else if (typeof v === "number") args[key] = String(v);
            else args[key] = JSON.stringify(v);
        }
        return {command: normalizeCommandName(commandRaw), args, positionals: []};
    }
    const tokens = tokenizeAudioCli(String(input ?? ""));
    if (!tokens.length) return {command: "help", args: {}, positionals: []};
    let first = tokens.shift() as string;
    if (first === "--help" || first === "-h") return {command: "help", args: {}, positionals: []};
    let command = normalizeCommandName(first);
    const args: Record<string, string | boolean> = {};
    const positionals: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === "--") {
            positionals.push(...tokens.slice(i + 1));
            break;
        }
        if (token.startsWith("--") || (token.startsWith("-") && token.length > 2 && !/^-\d/.test(token))) {
            const eq = token.indexOf("=");
            if (eq > 0) {
                const key = normalizeKey(token.slice(0, eq));
                if (key) args[key] = token.slice(eq + 1);
                continue;
            }
            const key = normalizeKey(token);
            if (!key) continue;
            const next = tokens[i + 1];
            const isFlag = BOOLEAN_KEYS.has(key) || BOOLEAN_KEYS.has(key.replace(/^no([A-Z])/, (_, c) => c.toLowerCase()));
            if (next !== undefined && !next.startsWith("-") && !(isFlag && next !== "true" && next !== "false")) {
                args[key] = next;
                i++;
            } else {
                args[key] = true;
            }
            continue;
        }
        positionals.push(token);
    }
    return {command, args, positionals};
}

export function audioCliBool(value: unknown, fallback = false): boolean {
    if (typeof value === "boolean") return value;
    if (value === undefined || value === null || value === "") return fallback;
    const text = String(value).trim().toLowerCase();
    if (["1", "true", "yes", "on", "y"].includes(text)) return true;
    if (["0", "false", "no", "off", "n"].includes(text)) return false;
    return fallback;
}

export function audioCliNumber(value: unknown, fallback: number): number {
    if (value === undefined || value === null || value === "" || typeof value === "boolean") return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

/** 解析说话人映射：`SPEAKER_00=张三,SPEAKER_01=李四`（支持 ->、换行、分号分隔）。 */
export function parseSpeakerMapSpec(raw: unknown): Array<{label: string; name: string}> {
    const text = String(raw ?? "").trim();
    if (!text) return [];
    if (/^\{.*\}$/.test(text)) {
        try {
            const obj = JSON.parse(text);
            if (obj && typeof obj === "object" && !Array.isArray(obj)) {
                return Object.entries(obj)
                    .map(([label, name]) => ({label: String(label).trim(), name: String(name ?? "").trim()}))
                    .filter(item => item.label && item.name);
            }
        } catch {
            // 继续按文本映射解析
        }
    }
    const out: Array<{label: string; name: string}> = [];
    const parts = text.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
        const sep = part.includes("=") ? "=" : (part.includes("->") ? "->" : (part.includes(":") ? ":" : ""));
        if (!sep) throw new Error(`说话人映射格式应为 旧标签=新名字：${part}`);
        const idx = part.indexOf(sep);
        const label = part.slice(0, idx).trim();
        const name = part.slice(idx + sep.length).trim();
        if (!label || !name) throw new Error(`说话人映射缺少标签或名字：${part}`);
        const exists = out.findIndex(item => item.label === label);
        if (exists >= 0) out[exists] = {label, name};
        else out.push({label, name});
    }
    return out;
}

export function formatAudioCliInfo(info: AudioCliInfoSummary): string {
    const duration = Number(info.durationSeconds) || 0;
    const lines = [
        `音频：${info.path}`,
        `时长：${duration.toFixed(2)} 秒（${Math.floor(duration / 60)}:${String(Math.floor(duration % 60)).padStart(2, "0")}）`,
        `采样率：${Math.round(Number(info.sampleRate) || 0)} Hz`,
        `声道：${Math.round(Number(info.channels) || 0)}`,
    ];
    if (Number.isFinite(Number(info.sizeBytes))) lines.push(`大小：${Math.max(0, Number(info.sizeBytes)).toLocaleString()} 字节`);
    return lines.join("\n");
}

export function audioCliHelp(): string {
    return [
        "音频 CLI 等价命令（思源插件 runAudioCliCommand；参考 audio-recorder audioJobsCli/transcribeCli/speakersCli）",
        "用法：<command> [path] [--key=value ...]",
        "  info <path>                                     读取音频时长/采样率/声道/大小",
        "  convert <path> --format=wav|mp3|ogg|m4a|aac|flac|webm [--out-dir=DIR] [--channel=source|mono-mix|mono-left|mono-right] [--wav-format=int16|int24|float32] [--bitrate=128k]",
        "  split <path> --seconds=60|--minutes=1|--cuts=0,30,60 [--out-dir=DIR] [--wav-format=int16|int24|float32]",
        "  cleanup <path> [--high-pass=80] [--noise-gate=-45] [--normalize=-16] [--channel=source|mono-mix|mono-left|mono-right] [--wav-format=int16|int24|float32] [--out-dir=DIR] [--del]",
        "  transcribe <path> [--engine=openai|deepgram|gemini|voxtral|local] [--model=MODEL] [--language=zh] [--output-format=md|txt|srt|vtt|json] [--output-dir=DIR] [--destination=file|note|both|link] [--dictionary=TEXT] [--advanced] [--summary] [--post-process] [--wait]",
        "  speakers <path> --list | --map=\"SPEAKER_00=张三,SPEAKER_01=李四\" | --undo [--broad] [--merge]",
        "  help",
    ].join("\n");
}