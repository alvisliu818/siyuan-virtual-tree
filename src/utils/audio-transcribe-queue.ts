// 录音转写队列：持久化待转写列表、串行执行器与文件夹扫描
//
// 参考 obsidian-my-obsidian audio-recorder 的 transcription/TranscriptionQueue.ts、
// QueueRunner.ts、QueueCoordinator.ts：一条录音只保留一个队列项，按入队顺序逐条转写，
// 队列与暂停状态写入插件数据（audio-transcribe-queue.json），被中断的 running 项在
// 下次加载时回到 waiting；单条失败只标记该条并继续后续项；关闭队列窗口不停止转写。
// 宿主差异：不显示付费引擎费用估算，插件卸载时只停止调度，已发出的单条请求允许完成。

import {readDir} from "../api/file";
import {isAudioTrackPath} from "./audio-library";
import {joinPath} from "./path";
import {transcribeAudioFile} from "./audio-transcribe";

export const AUDIO_TRANSCRIBE_QUEUE_KEY = "audio-transcribe-queue.json";
export const AUDIO_TRANSCRIBE_QUEUE_VERSION = 1;

export type AudioTranscribeQueueState = "waiting" | "running" | "done" | "failed";

export interface AudioTranscribeQueueEntry {
    path: string;
    state: AudioTranscribeQueueState;
    error?: string;
}

export interface AudioTranscribeQueueFileShape {
    version: number;
    entries: AudioTranscribeQueueEntry[];
    paused: boolean;
}

export interface AudioTranscribeQueueSnapshot {
    entries: AudioTranscribeQueueEntry[];
    paused: boolean;
    pending: number;
    running: boolean;
}

export type AudioTranscribeQueueTranscriber = (
    plugin: any,
    audioPath: string,
    onProgress?: (message: string) => void,
) => Promise<any>;

const QUEUE_STATES: readonly AudioTranscribeQueueState[] = ["waiting", "running", "done", "failed"];
const SAVE_DEBOUNCE_MS = 500;

function emptyQueue(): AudioTranscribeQueueFileShape {
    return {version: AUDIO_TRANSCRIBE_QUEUE_VERSION, entries: [], paused: false};
}

function isValidQueue(value: unknown): value is AudioTranscribeQueueFileShape {
    if (!value || typeof value !== "object") return false;
    const candidate = value as Partial<AudioTranscribeQueueFileShape>;
    if (
        candidate.version !== AUDIO_TRANSCRIBE_QUEUE_VERSION ||
        typeof candidate.paused !== "boolean" ||
        !Array.isArray(candidate.entries)
    ) return false;
    return candidate.entries.every((entry: unknown) => {
        if (!entry || typeof entry !== "object") return false;
        const item = entry as Partial<AudioTranscribeQueueEntry>;
        return typeof item.path === "string" && item.path.length > 0 &&
            typeof item.state === "string" &&
            (QUEUE_STATES as readonly string[]).includes(item.state);
    });
}

function uniqueByPath(entries: readonly AudioTranscribeQueueEntry[]): AudioTranscribeQueueEntry[] {
    const seen = new Set<string>();
    const out: AudioTranscribeQueueEntry[] = [];
    for (const entry of entries) {
        if (seen.has(entry.path)) continue;
        seen.add(entry.path);
        out.push({path: entry.path, state: entry.state, ...(entry.error ? {error: entry.error} : {})});
    }
    return out;
}

export class AudioTranscriptionQueue {
    private state: AudioTranscribeQueueFileShape = emptyQueue();
    private loaded = false;
    private loading: Promise<void> | null = null;
    private chain: Promise<void> = Promise.resolve();
    private saveTimer: number | null = null;
    private readonly listeners = new Set<() => void>();

    constructor(private readonly plugin: any, private readonly key: string = AUDIO_TRANSCRIBE_QUEUE_KEY) {}

    async load(): Promise<void> {
        if (this.loaded) return;
        this.loading ??= this.readFromDisk();
        await this.loading;
    }

    private async readFromDisk(): Promise<void> {
        try {
            let raw: any = null;
            if (typeof this.plugin?.loadData === "function") {
                raw = await this.plugin.loadData(this.key);
            }
            if (typeof raw === "string") {
                try {
                    raw = JSON.parse(raw);
                } catch {
                    raw = null;
                }
            }
            if (isValidQueue(raw)) {
                this.state = {
                    version: AUDIO_TRANSCRIBE_QUEUE_VERSION,
                    paused: raw.paused,
                    entries: uniqueByPath(raw.entries).map(entry => (
                        entry.state === "running" ? {path: entry.path, state: "waiting" as const} : entry
                    )),
                };
            } else {
                this.state = emptyQueue();
            }
        } catch {
            this.state = emptyQueue();
        } finally {
            this.loaded = true;
            this.loading = null;
        }
    }

    entries(): AudioTranscribeQueueEntry[] {
        return this.state.entries.map(entry => ({...entry}));
    }

    isPaused(): boolean {
        return this.state.paused;
    }

    next(): AudioTranscribeQueueEntry | null {
        if (this.state.paused) return null;
        return this.state.entries.find(entry => entry.state === "waiting") ?? null;
    }

    pendingCount(): number {
        return this.state.entries.filter(entry => entry.state === "waiting" || entry.state === "running").length;
    }

    hasWork(): boolean {
        return this.pendingCount() > 0;
    }

    add(paths: readonly string[]): number {
        const clean = paths.map(path => String(path || "").trim()).filter(Boolean);
        if (!clean.length) return 0;
        const before = this.state.entries.length;
        this.state.entries = uniqueByPath([
            ...this.state.entries,
            ...clean.map(path => ({path, state: "waiting" as const})),
        ]);
        this.changed();
        return this.state.entries.length - before;
    }

    setState(path: string, state: AudioTranscribeQueueState, error?: string): void {
        const entry = this.state.entries.find(item => item.path === path);
        if (!entry) return;
        entry.state = state;
        if (error) entry.error = error;
        else delete entry.error;
        this.changed();
    }

    setPaused(paused: boolean): void {
        if (this.state.paused === paused) return;
        this.state.paused = paused;
        this.changed();
    }

    remove(path: string): boolean {
        const index = this.state.entries.findIndex(entry => entry.path === path && entry.state !== "running");
        if (index < 0) return false;
        this.state.entries.splice(index, 1);
        this.changed();
        return true;
    }

    clear(): void {
        const before = this.state.entries.length;
        const pausedBefore = this.state.paused;
        this.state.entries = this.state.entries.filter(entry => entry.state === "running");
        if (!this.state.entries.length) this.state.paused = false;
        if (this.state.entries.length !== before || this.state.paused !== pausedBefore) this.changed();
    }

    requeueInterrupted(): void {
        let changed = false;
        for (const entry of this.state.entries) {
            if (entry.state === "running") {
                entry.state = "waiting";
                delete entry.error;
                changed = true;
            }
        }
        if (changed) this.changed();
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    async flush(): Promise<void> {
        if (this.saveTimer !== null) {
            window.clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        await this.enqueue(() => this.write());
    }

    private changed(): void {
        for (const listener of [...this.listeners]) {
            try {
                listener();
            } catch {
                // ignore listener failure
            }
        }
        this.scheduleWrite();
    }

    private scheduleWrite(): void {
        if (this.saveTimer !== null) return;
        this.saveTimer = window.setTimeout(() => {
            this.saveTimer = null;
            void this.enqueue(() => this.write());
        }, SAVE_DEBOUNCE_MS);
    }

    private async write(): Promise<void> {
        try {
            if (typeof this.plugin?.saveData === "function") {
                await this.plugin.saveData(this.key, {
                    version: AUDIO_TRANSCRIBE_QUEUE_VERSION,
                    paused: this.state.paused,
                    entries: this.entries(),
                });
            }
        } catch {
            // 队列文件可丢失，写入失败不打断转写
        }
    }

    private enqueue(task: () => Promise<void>): Promise<void> {
        this.chain = this.chain.then(task).catch(() => undefined);
        return this.chain;
    }
}

export class AudioTranscriptionQueueRunner {
    private draining = false;
    private drainPromise: Promise<void> | null = null;
    private stopRequested = false;
    private readonly listeners = new Set<() => void>();
    private transcriber: AudioTranscribeQueueTranscriber;

    constructor(
        private readonly plugin: any,
        private readonly queue: AudioTranscriptionQueue,
        transcriber?: AudioTranscribeQueueTranscriber,
    ) {
        this.transcriber = transcriber || ((target: any, audioPath: string, onProgress?: (message: string) => void) =>
            transcribeAudioFile(target, audioPath, undefined, onProgress));
    }

    setTranscriberForTest(transcriber?: AudioTranscribeQueueTranscriber): void {
        this.transcriber = transcriber || ((target: any, audioPath: string, onProgress?: (message: string) => void) =>
            transcribeAudioFile(target, audioPath, undefined, onProgress));
    }

    isRunning(): boolean {
        return this.draining;
    }

    /** 等待当前调度循环退出（不中断正在请求的一条）。 */
    waitIdle(): Promise<void> {
        return this.drainPromise ? this.drainPromise.catch(() => undefined) : Promise.resolve();
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private notify(): void {
        for (const listener of [...this.listeners]) {
            try {
                listener();
            } catch {
                // ignore listener failure
            }
        }
    }

    /** 停止后续调度并暂停：正在请求的一条允许完成，完成后不再取下一条。 */
    stop(): void {
        this.stopRequested = true;
        this.queue.setPaused(true);
        this.notify();
    }

    drain(): Promise<void> {
        if (this.drainPromise) return this.drainPromise;
        this.drainPromise = this.doDrain().finally(() => {
            this.drainPromise = null;
        });
        return this.drainPromise;
    }

    private async doDrain(): Promise<void> {
        if (this.draining) return;
        await this.queue.load();
        this.queue.setPaused(false);
        this.stopRequested = false;
        this.draining = true;
        this.notify();
        try {
            let entry = this.queue.next();
            while (entry && !this.stopRequested) {
                await this.runOne(entry.path);
                if (this.stopRequested) break;
                entry = this.queue.next();
            }
        } finally {
            this.draining = false;
            this.notify();
        }
    }

    private async runOne(path: string): Promise<void> {
        if (this.stopRequested) return;
        this.queue.setState(path, "running");
        try {
            await this.transcriber(this.plugin, path);
            this.queue.setState(path, "done");
        } catch (error: any) {
            const message = String(error?.message || error || "转写失败");
            this.queue.setState(path, "failed", message);
        }
    }
}

/** 把输入的文件/文件夹展开为音频路径列表（递归文件夹、保持遍历顺序并去重）。 */
export async function collectAudioFilePaths(inputs: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>();
    const pushFile = (path: string) => {
        const clean = String(path || "").trim();
        if (!clean || seen.has(clean) || !isAudioTrackPath(clean)) return;
        seen.add(clean);
        out.push(clean);
    };
    const walkDir = async (dir: string): Promise<void> => {
        let entries: Array<{name: string; isDir: boolean}> = [];
        try {
            entries = await readDir(dir);
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = joinPath(dir, entry.name);
            if (entry.isDir) {
                await walkDir(full);
            } else {
                pushFile(full);
            }
        }
    };
    for (const raw of inputs) {
        const input = String(raw || "").trim();
        if (!input) continue;
        if (isAudioTrackPath(input)) {
            pushFile(input);
            continue;
        }
        await walkDir(input);
    }
    return out;
}