// 语音朗读引擎（Web Speech API / Edge TTS）。
// 参考 Obsidian 的 obsidian-tts / apkcore-tts-plugin / obsidian-voice-notes：
// 自动清洗 Markdown、按句子分段，避免 Chromium 长文本朗读被截断；支持暂停/继续/上一段/下一段/语速/音色。
// 支持系统 Web Speech 与 Edge 在线语音（daemon 合成 MP3，可导出）两个引擎，以及顺序播放队列。
import {bytesToBlobUrl, synthesizeEdgeChunk} from "./edge-client";

export type VoiceEngine = "system" | "edge";

export interface VoiceSettings {
    engine: VoiceEngine;
    rate: number;
    pitch: number;
    volume: number;
    voiceName: string;
    edgeVoice: string;
    lang: "auto" | "zh-CN" | "en-US";
    speakTitle: boolean;
    stripSyntax: boolean;
    loopItem: boolean;
    autoNext: boolean;
    maxSegmentChars: number;
    includeCode: boolean;
    includeTables: boolean;
    includeLinks: boolean;
    includeFrontmatter: boolean;
    includeComments: boolean;
    /** AI 概括后朗读的目标压缩比例（原文字数的百分比，参考 TTS Reader summaryRatio）。 */
    summaryRatio: number;
}

export const VOICE_SUMMARY_RATIOS = [1, 5, 10, 20, 30, 40, 50] as const;

export const VOICE_SETTINGS_KEY = "voice.json";

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
    engine: "system",
    rate: 1,
    pitch: 1,
    volume: 1,
    voiceName: "",
    edgeVoice: "",
    lang: "auto",
    speakTitle: true,
    stripSyntax: true,
    loopItem: false,
    autoNext: true,
    maxSegmentChars: 160,
    includeCode: false,
    includeTables: false,
    includeLinks: false,
    includeFrontmatter: false,
    includeComments: false,
    summaryRatio: 20,
};

function clamp(n: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, Number.isFinite(n) ? n : min));
}

export function normalizeVoiceSettings(raw: any): VoiceSettings {
    const src = typeof raw === "string" ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : (raw || {});
    const lang = src.lang === "zh-CN" || src.lang === "en-US" ? src.lang : "auto";
    const requestedRatio = Number(src.summaryRatio);
    const summaryRatio = (VOICE_SUMMARY_RATIOS as readonly number[]).includes(requestedRatio)
        ? requestedRatio
        : DEFAULT_VOICE_SETTINGS.summaryRatio;
    return {
        engine: src.engine === "edge" ? "edge" : "system",
        rate: clamp(Number(src.rate) || 1, 0.5, 2),
        pitch: clamp(Number(src.pitch) || 1, 0, 2),
        volume: clamp(src.volume === undefined ? 1 : Number(src.volume), 0, 1),
        voiceName: typeof src.voiceName === "string" ? src.voiceName : "",
        edgeVoice: typeof src.edgeVoice === "string" ? src.edgeVoice : "",
        lang,
        speakTitle: src.speakTitle !== false,
        stripSyntax: src.stripSyntax !== false,
        loopItem: src.loopItem === true,
        autoNext: src.autoNext !== false,
        maxSegmentChars: clamp(Math.round(Number(src.maxSegmentChars) || 160), 40, 800),
        includeCode: src.includeCode === true,
        includeTables: src.includeTables === true,
        includeLinks: src.includeLinks === true,
        includeFrontmatter: src.includeFrontmatter === true,
        includeComments: src.includeComments === true,
        summaryRatio,
    };
}

export async function loadVoiceSettings(plugin: any): Promise<VoiceSettings> {
    try {
        const raw = await plugin?.loadData?.(VOICE_SETTINGS_KEY);
        return normalizeVoiceSettings(raw);
    } catch {
        return {...DEFAULT_VOICE_SETTINGS};
    }
}

export async function saveVoiceSettings(plugin: any, settings: VoiceSettings): Promise<void> {
    try {
        await plugin?.saveData?.(VOICE_SETTINGS_KEY, normalizeVoiceSettings(settings));
    } catch {
        // 设置保存失败不阻塞朗读
    }
}

export function ttsSupported(): boolean {
    return typeof window !== "undefined"
        && typeof (window as any).speechSynthesis !== "undefined"
        && typeof (window as any).SpeechSynthesisUtterance !== "undefined";
}

export function isMostlyCJK(text: string): boolean {
    const s = String(text || "");
    const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
    const latin = (s.match(/[A-Za-z]/g) || []).length;
    if (cjk === 0) return false;
    return cjk >= latin * 0.35 || cjk > 4;
}

// 把 Markdown 清洗成适合朗读的文本（参考 obsidian-tts/textPreparation）
export function prepareSpeakText(raw: string, settings: VoiceSettings, title = ""): string {
    let t = String(raw || "").replace(/\r\n/g, "\n");
    // frontmatter 默认去掉；开启后保留正文（去掉 --- 分隔线）
    t = t.replace(/^---\n([\s\S]*?)\n---\n?/, (_m, body: string) => settings.includeFrontmatter ? `${body}\n` : "");
    if (settings.stripSyntax) {
        // 代码块：默认整块跳过；开启 includeCode 时保留代码正文并去掉围栏
        t = t.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_m, body: string) => settings.includeCode ? ` ${body} ` : " ");
        t = t.replace(/~~~[^\n]*\n?([\s\S]*?)~~~/g, (_m, body: string) => settings.includeCode ? ` ${body} ` : " ");
        // 注释：默认去掉；开启 includeComments 时保留正文
        if (!settings.includeComments) {
            t = t.replace(/<!--[\s\S]*?-->/g, " ");
            t = t.replace(/%%[\s\S]*?%%/g, " ");
        } else {
            t = t.replace(/<!--|-->|%%/g, " ");
        }
        // 表格：默认跳过；开启 includeTables 时保留内容并去掉分隔行/竖线
        const lines = t.split("\n");
        const kept: string[] = [];
        for (const line of lines) {
            if (/^\s*\|.*\|\s*$/.test(line) || /^\s*\|?[\s:|-]+\|?\s*$/.test(line)) {
                if (/^\s*\|?[\s:|-]+\|?\s*$/.test(line) && !/[A-Za-z0-9\u3400-\u9fff]/.test(line)) continue;
                if (settings.includeTables) {
                    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(x => x.trim()).filter(Boolean);
                    if (cells.length) kept.push(cells.join("，"));
                }
                continue;
            }
            kept.push(line);
        }
        t = kept.join("\n");
        // 图片（开启 includeLinks 时保留 alt/别名；否则跳过）
        t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => settings.includeLinks ? alt : " ");
        t = t.replace(/!\[\[([^\]|]+)\|([^\]]+)\]\]/g, (_m, _target: string, alias: string) => settings.includeLinks ? alias : " ");
        t = t.replace(/!\[\[([^\]]+)\]\]/g, (_m, target: string) => settings.includeLinks ? basenameOfLink(target) : " ");
        // 脚注定义与引用
        t = t.replace(/^\[\^[^\]]+\]:.*(?:\n[ \t]+.*)*/gm, " ");
        t = t.replace(/\[\^[^\]]+\]/g, "");
        // 双链 / Markdown 链接保留可读文字；开启 includeLinks 时连带朗读链接目标
        t = t.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, (_m, target: string, label: string) =>
            settings.includeLinks ? `${label}，${target}` : label);
        t = t.replace(/\[\[([^\]]+)\]\]/g, (_m, target: string) => settings.includeLinks ? target : basenameOfLink(target));
        t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) =>
            settings.includeLinks ? `${label}，${url}` : label);
        t = t.replace(/`([^`]+)`/g, "$1");
        // 标题/引用/列表标记
        t = t.replace(/^[ \t]{0,3}(#{1,6}|>+|[-*+]|\d+\.)[ \t]+/gm, "");
        // 强调/删除线/高亮等标记
        t = t.replace(/[*_~`#>]/g, "");
        t = t.replace(/==/g, "");
        // 单独成行的水平线/分隔符
        t = t.replace(/^\s*([-*_]\s*){3,}$/gm, " ");
        // 裸链接默认跳过（读出来没有意义）；开启 includeLinks 时保留
        if (!settings.includeLinks) t = t.replace(/https?:\/\/\S+/g, " ");
        t = t.replace(/(^|[ \t])\^[A-Za-z0-9-]+[ \t]*$/gm, "$1");
    }
    t = t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
    if (settings.speakTitle && title && !t.startsWith(title)) {
        t = `${title}。\n\n${t}`;
    }
    return t;
}

function basenameOfLink(target: string): string {
    const clean = String(target || "").split("#")[0].replace(/\\/g, "/");
    const parts = clean.split("/").filter(Boolean);
    return (parts[parts.length - 1] || clean).replace(/\.(md|markdown)$/i, "");
}

// 按句子/换行切分成小段，避免 Chromium 长文本朗读中断
export function splitSpeakChunks(text: string, maxLen = 160): string[] {
    const normalized = String(text || "").replace(/\r\n/g, "\n").trim();
    if (!normalized) return [];
    const pieces = normalized.match(/[^。！？!?；;\n]+[。！？!?；;]?|\n+/g) || [normalized];
    const chunks: string[] = [];
    let cur = "";
    const join = (a: string, b: string) => {
        if (!a) return b;
        const needSpace = !/[\u3400-\u9fff]$/.test(a) && !/^[\u3400-\u9fff]/.test(b) && !/[。！？!?；;，,、]$/.test(a);
        return a + (needSpace ? " " : "") + b;
    };
    const flush = () => {
        const s = cur.trim();
        if (s) chunks.push(s);
        cur = "";
    };
    for (const rawPiece of pieces) {
        const seg = rawPiece.replace(/\n+/g, " ").trim();
        if (!seg) continue;
        if (seg.length > maxLen) {
            flush();
            let rest = seg;
            while (rest.length > maxLen) {
                const window = rest.slice(0, maxLen);
                const cuts = [
                    window.lastIndexOf("，"), window.lastIndexOf(","), window.lastIndexOf("、"),
                    window.lastIndexOf("。"), window.lastIndexOf("！"), window.lastIndexOf("？"),
                    window.lastIndexOf(" "), window.lastIndexOf("："), window.lastIndexOf(":"),
                ];
                const best = Math.max(...cuts);
                const cut = best > Math.floor(maxLen * 0.45) ? best + 1 : maxLen;
                const piece = rest.slice(0, cut).trim();
                if (piece) chunks.push(piece);
                rest = rest.slice(cut).trim();
            }
            if (rest) cur = rest;
        } else if (cur && join(cur, seg).length > maxLen) {
            flush();
            cur = seg;
        } else {
            cur = join(cur, seg);
        }
    }
    flush();
    return chunks;
}

export async function listVoices(): Promise<SpeechSynthesisVoice[]> {
    if (!ttsSupported()) return [];
    const ss = window.speechSynthesis;
    const now = ss.getVoices();
    if (now.length > 0) return now;
    return new Promise(resolve => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            try { ss.removeEventListener?.("voiceschanged", finish as any); } catch { /* ignore */ }
            resolve(ss.getVoices());
        };
        try { ss.addEventListener?.("voiceschanged", finish as any, {once: true} as any); } catch {
            (ss as any).onvoiceschanged = finish;
        }
        setTimeout(finish, 1500);
    });
}

export function pickVoice(voices: SpeechSynthesisVoice[], settings: VoiceSettings, text: string): SpeechSynthesisVoice | null {
    if (!voices.length) return null;
    if (settings.voiceName) {
        const exact = voices.find(v => v.name === settings.voiceName);
        if (exact) return exact;
    }
    const desired = settings.lang !== "auto" ? settings.lang : (isMostlyCJK(text) ? "zh-CN" : "en-US");
    const d = desired.toLowerCase();
    const prefix = d.split("-")[0];
    return voices.find(v => String(v.lang || "").toLowerCase() === d)
        || voices.find(v => String(v.lang || "").toLowerCase().replace("_", "-").startsWith(prefix))
        || voices.find(v => /^(zh|cmn)/i.test(String(v.lang || "")))
        || voices[0]
        || null;
}

export type TtsState = "idle" | "playing" | "paused";

export interface TtsSnapshot {
    state: TtsState;
    index: number;
    total: number;
    chunk: string;
    title: string;
    error: string;
    engine: VoiceEngine;
    queueCount: number;
}

const listeners = new Set<(s: TtsSnapshot) => void>();

class TtsController {
    private chunks: string[] = [];
    private index = 0;
    private state: TtsState = "idle";
    private title = "";
    private error = "";
    private settings: VoiceSettings = {...DEFAULT_VOICE_SETTINGS};
    private voices: SpeechSynthesisVoice[] = [];
    private utterance: SpeechSynthesisUtterance | null = null;
    private edgeAudio: HTMLAudioElement | null = null;
    private edgeUrl: string | null = null;
    private queue: Array<{raw: string; title: string; prepared?: boolean}> = [];
    private gen = 0;

    configure(settings: VoiceSettings): void {
        const prev = this.settings;
        this.settings = normalizeVoiceSettings(settings);
        if (this.utterance) this.utterance.volume = clamp(this.settings.volume, 0, 1);
        if (this.edgeAudio) this.edgeAudio.volume = clamp(this.settings.volume, 0, 1);
        const changed = prev.engine !== this.settings.engine || prev.rate !== this.settings.rate || prev.pitch !== this.settings.pitch
            || prev.voiceName !== this.settings.voiceName || prev.edgeVoice !== this.settings.edgeVoice || prev.lang !== this.settings.lang;
        if (changed && this.state === "playing" && this.chunks.length > 0) {
            // 参数变化后从当前段重新朗读，立即生效
            this.restartAt(this.index);
        }
    }

    settingsOf(): VoiceSettings {
        return {...this.settings};
    }

    subscribe(fn: (s: TtsSnapshot) => void): () => void {
        listeners.add(fn);
        try { fn(this.snapshot()); } catch { /* ignore */ }
        return () => { listeners.delete(fn); };
    }

    snapshot(): TtsSnapshot {
        return {
            state: this.state,
            index: this.index,
            total: this.chunks.length,
            chunk: this.chunks[this.index] || "",
            title: this.title,
            error: this.error,
            engine: this.settings.engine,
            queueCount: this.queue.length,
        };
    }

    private emit(): void {
        const snap = this.snapshot();
        for (const fn of Array.from(listeners)) {
            try { fn(snap); } catch { /* 单个监听器异常不影响朗读 */ }
        }
    }

    private async ensureVoices(): Promise<void> {
        if (this.voices.length > 0) return;
        this.voices = await listVoices();
    }

    async speak(raw: string, opts: {title?: string; settings?: VoiceSettings; prepared?: boolean} = {}): Promise<void> {
        if (opts.settings) this.configure(opts.settings);
        if (this.settings.engine !== "edge" && !ttsSupported()) {
            throw new Error("当前环境不支持系统语音朗读（Web Speech API 不可用）");
        }
        const title = opts.title || "";
        const text = opts.prepared ? String(raw || "") : prepareSpeakText(raw, this.settings, title);
        const chunks = splitSpeakChunks(text, this.settings.maxSegmentChars);
        if (!chunks.length) throw new Error("没有可朗读的文本");
        this.cancelInternal();
        this.chunks = chunks;
        this.index = 0;
        this.title = title;
        this.error = "";
        this.state = "playing";
        const myGen = ++this.gen;
        this.emit();
        if (this.settings.engine === "edge") {
            this.speakEdgeChunk(myGen);
            return;
        }
        await this.ensureVoices();
        if (myGen === this.gen && this.state === "playing") this.speakChunk(myGen);
    }

    private speakChunk(gen: number): void {
        if (gen !== this.gen || this.state !== "playing") return;
        const chunk = this.chunks[this.index];
        if (!chunk) { this.finish(); return; }
        try {
            const u = new SpeechSynthesisUtterance(chunk);
            const voice = pickVoice(this.voices, this.settings, chunk);
            if (voice) u.voice = voice;
            u.lang = voice?.lang || (this.settings.lang !== "auto" ? this.settings.lang : (isMostlyCJK(chunk) ? "zh-CN" : "en-US"));
            u.rate = clamp(this.settings.rate, 0.5, 2);
            u.pitch = clamp(this.settings.pitch, 0, 2);
            u.volume = clamp(this.settings.volume, 0, 1);
            u.onstart = () => {
                if (gen !== this.gen) return;
                if (this.error) { this.error = ""; this.emit(); }
            };
            u.onend = () => {
                if (gen !== this.gen) return;
                if (this.settings.loopItem) {
                    this.index = 0;
                    this.emit();
                    if (this.state === "playing") this.speakChunk(gen);
                    return;
                }
                this.index++;
                if (this.index >= this.chunks.length) {
                    this.finish();
                    return;
                }
                this.emit();
                if (this.state === "playing") this.speakChunk(gen);
            };
            u.onerror = (ev: any) => {
                if (gen !== this.gen) return;
                const err = String(ev?.error || "");
                if (err === "interrupted" || err === "canceled") return;
                this.gen++;
                this.state = "idle";
                this.utterance = null;
                this.error = `朗读失败：${err || "未知错误"}`;
                this.emit();
            };
            this.utterance = u;
            window.speechSynthesis.speak(u);
        } catch (e) {
            if (gen !== this.gen) return;
            this.gen++;
            this.state = "idle";
            this.utterance = null;
            this.error = `朗读失败：${e instanceof Error ? e.message : String(e)}`;
            this.emit();
        }
    }

    private async speakEdgeChunk(gen: number): Promise<void> {
        if (gen !== this.gen || this.state === "idle") return;
        const chunk = this.chunks[this.index];
        if (!chunk) { this.finish(); return; }
        try {
            const bytes = await synthesizeEdgeChunk({
                text: chunk,
                voice: this.settings.edgeVoice,
                rate: this.settings.rate,
                pitch: this.settings.pitch,
            });
            if (gen !== this.gen || (this.state as TtsState) === "idle") return;
            this.clearEdgeAudio();
            const url = bytesToBlobUrl(bytes);
            this.edgeUrl = url;
            const audio = new Audio(url);
            this.edgeAudio = audio;
            audio.volume = clamp(this.settings.volume, 0, 1);
            audio.onended = () => {
                if (gen !== this.gen) return;
                if (this.settings.loopItem) {
                    this.index = 0;
                    this.emit();
                    if (this.state === "playing") void this.speakEdgeChunk(gen);
                    return;
                }
                this.index++;
                if (this.index >= this.chunks.length) {
                    this.finish();
                    return;
                }
                this.emit();
                if (this.state === "playing") void this.speakEdgeChunk(gen);
            };
            audio.onerror = () => {
                if (gen !== this.gen) return;
                this.gen++;
                this.state = "idle";
                this.clearEdgeAudio();
                this.error = "Edge 语音播放失败";
                this.emit();
            };
            if (this.state === "playing") {
                await audio.play();
            }
        } catch (e) {
            if (gen !== this.gen) return;
            this.gen++;
            this.state = "idle";
            this.clearEdgeAudio();
            this.error = `Edge 朗读失败：${e instanceof Error ? e.message : String(e)}`;
            this.emit();
        }
    }

    private clearEdgeAudio(): void {
        if (this.edgeAudio) {
            try {
                this.edgeAudio.onended = null;
                this.edgeAudio.onerror = null;
                this.edgeAudio.pause();
                this.edgeAudio.removeAttribute("src");
                this.edgeAudio.load();
            } catch { /* ignore */ }
            this.edgeAudio = null;
        }
        if (this.edgeUrl) {
            try { URL.revokeObjectURL(this.edgeUrl); } catch { /* ignore */ }
            this.edgeUrl = null;
        }
    }

    private finish(): void {
        this.gen++;
        this.state = "idle";
        this.utterance = null;
        this.clearEdgeAudio();
        this.chunks = [];
        this.index = 0;
        this.title = "";
        const next = this.settings.autoNext ? this.queue.shift() : undefined;
        this.emit();
        if (next) {
            void this.speak(next.raw, {title: next.title, prepared: next.prepared}).catch((e) => {
                this.error = `队列朗读失败：${e instanceof Error ? e.message : String(e)}`;
                this.emit();
            });
        }
    }

    private cancelInternal(): void {
        this.gen++;
        this.utterance = null;
        this.clearEdgeAudio();
        try { if (ttsSupported()) window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }

    pause(): void {
        if (this.state !== "playing") return;
        if (this.settings.engine === "edge") {
            try { this.edgeAudio?.pause(); } catch { /* ignore */ }
            this.state = "paused";
            this.emit();
            return;
        }
        if (!ttsSupported()) return;
        try { window.speechSynthesis.pause(); } catch { /* ignore */ }
        this.state = "paused";
        this.emit();
    }

    resume(): void {
        if (this.state !== "paused") return;
        this.state = "playing";
        this.emit();
        if (this.settings.engine === "edge") {
            if (this.edgeAudio) {
                void this.edgeAudio.play().catch(() => this.restartAt(this.index));
            } else {
                const myGen = this.gen;
                void this.speakEdgeChunk(myGen);
            }
            return;
        }
        if (!ttsSupported()) return;
        try { window.speechSynthesis.resume(); } catch { /* ignore */ }
        // 某些 Electron/Chromium 版本 pause 后 resume 不再继续，检测未朗读时从当前段重启
        setTimeout(() => {
            if (this.state === "playing" && ttsSupported() && !window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
                this.restartAt(this.index);
            }
        }, 120);
    }

    toggle(): void {
        if (this.state === "playing") this.pause();
        else if (this.state === "paused") this.resume();
        else if (this.queue.length) {
            const next = this.queue.shift()!;
            void this.speak(next.raw, {title: next.title, prepared: next.prepared}).catch((e) => {
                this.error = `队列朗读失败：${e instanceof Error ? e.message : String(e)}`;
                this.emit();
            });
        }
    }

    stop(): void {
        this.cancelInternal();
        this.state = "idle";
        this.chunks = [];
        this.index = 0;
        this.title = "";
        this.error = "";
        this.queue = [];
        this.emit();
    }

    /** 加入朗读队列；当前空闲则立即开始播放。 */
    async enqueue(raw: string, opts: {title?: string; settings?: VoiceSettings; prepared?: boolean} = {}): Promise<void> {
        if (opts.settings) this.configure(opts.settings);
        if (this.state === "idle" && this.chunks.length === 0) {
            await this.speak(raw, opts);
            return;
        }
        this.queue.push({raw, title: opts.title || "", prepared: opts.prepared});
        this.emit();
    }

    clearQueue(): void {
        this.queue = [];
        this.emit();
    }

    private restartAt(index: number): void {
        if (!this.chunks.length) return;
        this.index = clamp(Math.round(index), 0, this.chunks.length - 1);
        this.error = "";
        this.cancelInternal();
        this.state = "playing";
        const myGen = ++this.gen;
        this.emit();
        if (this.settings.engine === "edge") {
            void this.speakEdgeChunk(myGen);
            return;
        }
        void this.ensureVoices().then(() => {
            if (myGen === this.gen && this.state === "playing") this.speakChunk(myGen);
        });
    }

    next(): void {
        if (!this.chunks.length) return;
        if (this.index >= this.chunks.length - 1) { this.stop(); return; }
        this.restartAt(this.index + 1);
    }

    prev(): void {
        if (!this.chunks.length) return;
        this.restartAt(Math.max(0, this.index - 1));
    }

    seek(index: number): void {
        if (!this.chunks.length) return;
        this.restartAt(index);
    }
}

export const tts = new TtsController();