// 音频实时语音增强：MediaElementSource -> 80Hz 高通 -> 动态压缩 -> 补偿增益。
// 按功能并入自 audio-recorder LiveVoiceBoost；关闭时直连回放，销毁时释放 AudioContext。
export class VoiceBoostController {
    private ctx: AudioContext | null = null;
    private source: MediaElementAudioSourceNode | null = null;
    private highPass: BiquadFilterNode | null = null;
    private compressor: DynamicsCompressorNode | null = null;
    private makeup: GainNode | null = null;
    private enabled = false;
    private disposed = false;

    constructor(private readonly media: HTMLMediaElement) {}

    get isEnabled(): boolean {
        return this.enabled;
    }

    private ensureGraph(): boolean {
        if (this.ctx && this.source) return true;
        try {
            const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
            if (!Ctx) return false;
            const ctx = new Ctx() as AudioContext;
            const source = ctx.createMediaElementSource(this.media);
            const highPass = ctx.createBiquadFilter();
            highPass.type = "highpass";
            highPass.frequency.value = 80;
            highPass.Q.value = 0.707;
            const compressor = ctx.createDynamicsCompressor();
            compressor.threshold.value = -28;
            compressor.knee.value = 18;
            compressor.ratio.value = 3.5;
            compressor.attack.value = 0.01;
            compressor.release.value = 0.25;
            const makeup = ctx.createGain();
            makeup.gain.value = 1.15;
            this.ctx = ctx;
            this.source = source;
            this.highPass = highPass;
            this.compressor = compressor;
            this.makeup = makeup;
            return true;
        } catch {
            this.releaseGraph();
            return false;
        }
    }

    private disconnectAll(): void {
        try {
            this.source?.disconnect();
            this.highPass?.disconnect();
            this.compressor?.disconnect();
            this.makeup?.disconnect();
        } catch {
            // 忽略重复断开
        }
    }

    async setEnabled(on: boolean): Promise<boolean> {
        if (this.disposed) return false;
        if (!this.ensureGraph()) return false;
        const ctx = this.ctx!;
        const source = this.source!;
        this.disconnectAll();
        if (on) {
            source.connect(this.highPass!);
            this.highPass!.connect(this.compressor!);
            this.compressor!.connect(this.makeup!);
            this.makeup!.connect(ctx.destination);
        } else {
            source.connect(ctx.destination);
        }
        this.enabled = !!on;
        if (this.enabled && ctx.state === "suspended") {
            try {
                await ctx.resume();
            } catch {
                // 自动播放策略未解锁时保持图连接，播放事件里再恢复
            }
        }
        return true;
    }

    async resume(): Promise<void> {
        if (this.disposed || !this.ctx || this.ctx.state !== "suspended") return;
        try {
            await this.ctx.resume();
        } catch {
            // 忽略
        }
    }

    private releaseGraph(): void {
        this.disconnectAll();
        try {
            void this.ctx?.close?.();
        } catch {
            // 忽略
        }
        this.ctx = null;
        this.source = null;
        this.highPass = null;
        this.compressor = null;
        this.makeup = null;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.enabled = false;
        this.releaseGraph();
    }
}