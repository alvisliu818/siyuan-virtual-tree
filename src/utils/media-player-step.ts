// 嵌入媒体播放器步进跳转（audio-player seekByStep / cycleStep 按功能并入）。
// 帧 → 关键帧 → 5 秒三档循环；关键帧时间表解析复用 utils/media-keyframes.ts。

export type MediaStepMode = "frame" | "keyframe" | "5s";

export const MEDIA_STEP_ORDER: readonly MediaStepMode[] = ["frame", "keyframe", "5s"];

export function normalizeMediaStepMode(raw: unknown): MediaStepMode {
    return raw === "frame" || raw === "keyframe" || raw === "5s" ? raw : "5s";
}

export function cycleMediaStepMode(current: MediaStepMode, dir: 1 | -1): MediaStepMode {
    const mode = normalizeMediaStepMode(current);
    const index = MEDIA_STEP_ORDER.indexOf(mode);
    return MEDIA_STEP_ORDER[(index + dir + MEDIA_STEP_ORDER.length) % MEDIA_STEP_ORDER.length];
}

export function mediaStepLabel(mode: MediaStepMode): string {
    return mode === "frame" ? "帧" : mode === "keyframe" ? "关键帧" : "5秒";
}

export interface MediaStepInput {
    currentTime: number;
    duration: number;
    mode: MediaStepMode;
    dir: 1 | -1;
    keyframes?: readonly number[] | null;
    /** 已测得帧时长；拿不到时回退 1/30 秒 */
    frameDuration?: number | null;
}

/**
 * 计算步进后的目标播放时间（秒）。纯函数：
 * - 5 秒：当前时间 ±5s，限制在 [0, duration]；
 * - 帧：当前时间 ±帧时长（默认 1/30s）；
 * - 关键帧：在升序关键帧表中二分找上/下一个（0.05s 容差），找不到则回退逐帧。
 */
export function computeMediaStepTarget(input: MediaStepInput): number {
    const duration = Number.isFinite(input.duration) && input.duration > 0 ? input.duration : 0;
    const current = Math.max(0, Math.min(duration || Infinity, Number.isFinite(input.currentTime) ? input.currentTime : 0));
    const dir = input.dir < 0 ? -1 : 1;
    const clamp = (value: number): number => {
        if (!duration) return Math.max(0, value);
        return Math.max(0, Math.min(duration, value));
    };
    const frameDuration = Number.isFinite(input.frameDuration) && (input.frameDuration as number) > 0
        ? Math.min(1, input.frameDuration as number)
        : 1 / 30;
    const frame = () => clamp(current + dir * frameDuration);
    const mode = normalizeMediaStepMode(input.mode);
    if (mode === "5s") return clamp(current + dir * 5);
    if (mode === "frame") return frame();
    const keyframes = input.keyframes;
    if (!Array.isArray(keyframes) || keyframes.length === 0) return frame();
    const sorted = keyframes
        .map(Number)
        .filter((t) => Number.isFinite(t) && t >= 0)
        .sort((a, b) => a - b);
    if (!sorted.length) return frame();
    let lo = 0;
    let hi = sorted.length;
    if (dir > 0) {
        const key = current + 0.05;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (sorted[mid] > key) hi = mid;
            else lo = mid + 1;
        }
        if (lo < sorted.length) return clamp(sorted[lo]);
        return current;
    }
    const key = current - 0.05;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sorted[mid] < key) lo = mid + 1;
        else hi = mid;
    }
    if (lo > 0) return clamp(sorted[lo - 1]);
    return current;
}