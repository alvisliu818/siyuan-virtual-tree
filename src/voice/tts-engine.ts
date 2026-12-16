// 语音朗读引擎（Web Speech API / speechSynthesis）。
// 参考 Obsidian 的 obsidian-tts / apkcore-tts-plugin / obsidian-voice-notes：
// 自动清洗 Markdown、按句子分段，避免 Chromium 长文本朗读被截断；支持暂停/继续/上一段/下一段/语速/音色。
// 不依赖任何第三方库，桌面端与移动端浏览器内核可用时均可工作。

export interface VoiceSettings {
    rate: number;
    pitch: number;
    voiceName: string;
    lang: "auto" | "zh-CN" | "en-US";
    speakTitle: boolean;
    stripSyntax: boolean;
}

export const VOICE_SETTINGS_KEY = "voice.json";

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
    rate: 1,
    pitch: 1,
    voiceName: "",
    lang: "auto",
    speakTitle: true,
    stripSyntax: true,
};

function clamp(n: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, Number.isFinite(n) ? n : min));
}

export function normalizeVoiceSettings(raw: any): VoiceSettings {
    const src = typeof raw === "string" ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : (raw || {});
    const lang = src.lang === "zh-CN" || src.lang === "en-US" ? src.lang : "auto";
    return {
        rate: clamp(Number(src.rate) || 1, 0.5, 2),
        pitch: clamp(Number(src.pitch) || 1, 0, 2),
        voiceName: typeof src.voiceName === "string" ? src.voiceName : "",
        lang,
        speakTitle: src.speakTitle !== false,
        stripSyntax: src.stripSyntax !== false,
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
    // 去掉 frontmatter
    t = t.replace(/^---\n[\s\S]*?\n---\n?/, "");
    if (settings.stripSyntax) {
        // 代码块 / HTML 注释 / Obsidian 注释
        t = t.replace(/```[\s\S]*?```/g, " ");
        t = t.replace(/~~~[\s\S]*?~~~/g, " ");
        t = t.replace(/<!--[\s\S]*?-->/g, " ");
        t = t.replace(/%%[\s\S]*?%%/g, " ");
        // 图片（保留 wikilink 别名等文本）
        t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
        t = t.replace(/!\[\[[^\]]*\]\]/g, " ");
        // 脚注定义与引用
        t = t.replace(/^\[\^[^\]]+\]:.*(?:\n[ \t]+.*)*/gm, " ");
        t = t.replace(/\[\^[^\]]+\]/g, "");
        // 双链 / Markdown 链接保留可读文字
        t = t.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2");
        t = t.replace(/\[\[([^\]]+)\]\]/g, "$1");
        t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
        t = t.replace(/`([^`]+)`/g, "$1");
        // 标题/引用/列表标记
        t = t.replace(/^[ \t]{0,3}(#{1,6}|>+|[-*+]|\d+\.)[ \t]+/gm, "");
        // 强调/删除线/高亮等标记
        t = t.replace(/[*_~`#>]/g, "");
        t = t.replace(/==/g, "");
        // 单独成行的水平线/分隔符
        t = t.replace(/^\s*([-*_]\s*){3,}$/gm, " ");
        // 裸链接读出来没有意义
        t = t.replace(/https?:\/\/\S+/g, " ");
        t = t.replace(/(^|[ \t])\^[A-Za-z0-9-]+[ \t]*$/gm, "$1");
    }
    t = t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
    if (settings.speakTitle && title && !t.startsWith(title)) {
        t = `${title}。\n\n${t}`;
    }
    return t;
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
    private gen = 0;

    configure(settings: VoiceSettings): void {
        const prev = this.settings;
        this.settings = normalizeVoiceSettings(settings);
        const changed = prev.rate !== this.settings.rate || prev.pitch !== this.settings.pitch
            || prev.voiceName !== this.settings.voiceName || prev.lang !== this.settings.lang;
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
        if (!ttsSupported()) throw new Error("当前环境不支持系统语音朗读（Web Speech API 不可用）");
        if (opts.settings) this.configure(opts.settings);
        const title = opts.title || "";
        const text = opts.prepared ? String(raw || "") : prepareSpeakText(raw, this.settings, title);
        const chunks = splitSpeakChunks(text);
        if (!chunks.length) throw new Error("没有可朗读的文本");
        this.cancelInternal();
        this.chunks = chunks;
        this.index = 0;
        this.title = title;
        this.error = "";
        this.state = "playing";
        const myGen = ++this.gen;
        this.emit();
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
            u.volume = 1;
            u.onstart = () => {
                if (gen !== this.gen) return;
                if (this.error) { this.error = ""; this.emit(); }
            };
            u.onend = () => {
                if (gen !== this.gen) return;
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

    private finish(): void {
        this.gen++;
        this.state = "idle";
        this.utterance = null;
        this.chunks = [];
        this.index = 0;
        this.title = "";
        this.emit();
    }

    private cancelInternal(): void {
        this.gen++;
        this.utterance = null;
        try { if (ttsSupported()) window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }

    pause(): void {
        if (this.state !== "playing" || !ttsSupported()) return;
        try { window.speechSynthesis.pause(); } catch { /* ignore */ }
        this.state = "paused";
        this.emit();
    }

    resume(): void {
        if (this.state !== "paused" || !ttsSupported()) return;
        this.state = "playing";
        this.emit();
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
    }

    stop(): void {
        if (!ttsSupported()) {
            this.finish();
            return;
        }
        this.cancelInternal();
        this.state = "idle";
        this.chunks = [];
        this.index = 0;
        this.title = "";
        this.error = "";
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