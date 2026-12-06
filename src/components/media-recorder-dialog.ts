// 媒体录制(media-journal / audio-recorder 的合并实现)
// 麦克风 / 摄像头 / 屏幕 三种来源,MediaRecorder 录制后写入思源 assets。
// 不依赖第三方库;屏幕录制会走系统选择器,取消或权限被拒时只提示,不产生文件。
import {Dialog, showMessage} from "siyuan";
import {uploadAsset} from "../api/file";

type MediaMode = "audio" | "camera" | "screen";

function stamp(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function pickMime(mode: MediaMode): string {
    const candidates = mode === "audio"
        ? ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]
        : ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];
    for (const m of candidates) {
        if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
}

function extOf(mime: string): string {
    if (mime.includes("ogg")) return "ogg";
    if (mime.includes("mp4")) return "mp4";
    return "webm";
}

export function openMediaRecorderDialog(): void {
    const dialog = new Dialog({
        title: "媒体录制",
        content: `<div class="b3-dialog__content syfe-recorder">
            <div class="syfe-recorder__modes">
                <button class="b3-button b3-button--outline syfe-recorder__mode is-active" data-mode="audio">麦克风</button>
                <button class="b3-button b3-button--outline syfe-recorder__mode" data-mode="camera">摄像头</button>
                <button class="b3-button b3-button--outline syfe-recorder__mode" data-mode="screen">屏幕</button>
            </div>
            <div class="syfe-recorder__stage">
                <video id="syfe-recorder-video" class="syfe-recorder__video" playsinline muted style="display:none"></video>
                <audio id="syfe-recorder-audio" class="syfe-recorder__audio" controls style="display:none"></audio>
            </div>
            <div class="syfe-recorder__head">
                <button class="b3-button b3-button--outline" id="syfe-recorder-toggle">开始录制</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-pause" disabled>暂停</button>
                <span class="syfe-recorder__time" id="syfe-recorder-time">00:00</span>
                <span class="syfe-orphan__status" id="syfe-recorder-status">准备就绪</span>
            </div>
            <div class="syfe-recorder__actions">
                <button class="b3-button b3-button--outline" id="syfe-recorder-save" disabled>保存到资源</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-copy" disabled>复制链接</button>
            </div>
            <div class="syfe-orphan__status">屏幕录制会弹出系统选择器；录制只在本机浏览器内处理，保存后写入思源 assets。</div>
        </div>`,
        width: "760px",
        height: "620px",
        destroyCallback: () => stopAll(),
    });

    const modeButtons = Array.from(dialog.element.querySelectorAll<HTMLButtonElement>(".syfe-recorder__mode"));
    const videoEl = dialog.element.querySelector("#syfe-recorder-video") as HTMLVideoElement;
    const audioEl = dialog.element.querySelector("#syfe-recorder-audio") as HTMLAudioElement;
    const toggleBtn = dialog.element.querySelector("#syfe-recorder-toggle") as HTMLButtonElement;
    const pauseBtn = dialog.element.querySelector("#syfe-recorder-pause") as HTMLButtonElement;
    const timeEl = dialog.element.querySelector("#syfe-recorder-time") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-recorder-status") as HTMLElement;
    const saveBtn = dialog.element.querySelector("#syfe-recorder-save") as HTMLButtonElement;
    const copyBtn = dialog.element.querySelector("#syfe-recorder-copy") as HTMLButtonElement;

    let mode: MediaMode = "audio";
    let recorder: MediaRecorder | null = null;
    let stream: MediaStream | null = null;
    let chunks: BlobPart[] = [];
    let timer: number | null = null;
    let startedAt = 0;
    let elapsed = 0;
    let blob: Blob | null = null;
    let assetPath = "";
    let objectUrl = "";

    const stopTracks = () => {
        stream?.getTracks().forEach(t => t.stop());
        stream = null;
    };

    const stopAll = () => {
        if (timer !== null) {
            window.clearInterval(timer);
            timer = null;
        }
        if (recorder && recorder.state !== "inactive") {
            try {
                recorder.stop();
            } catch {
                // 忽略停止失败
            }
        }
        recorder = null;
        stopTracks();
    };

    const tick = () => {
        const total = elapsed + (startedAt ? Date.now() - startedAt : 0);
        const sec = Math.max(0, Math.floor(total / 1000));
        timeEl.textContent = `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
    };

    const clearPreview = () => {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = "";
        videoEl.srcObject = null;
        videoEl.removeAttribute("src");
        videoEl.style.display = "none";
        audioEl.removeAttribute("src");
        audioEl.style.display = "none";
        blob = null;
        assetPath = "";
        saveBtn.disabled = true;
        copyBtn.disabled = true;
        elapsed = 0;
        startedAt = 0;
        timeEl.textContent = "00:00";
    };

    const showLive = (s: MediaStream) => {
        if (mode === "audio") {
            audioEl.style.display = "none";
            videoEl.style.display = "none";
            return;
        }
        videoEl.srcObject = s;
        videoEl.style.display = "";
        void videoEl.play().catch(() => undefined);
    };

    const showPlayback = (b: Blob) => {
        objectUrl = URL.createObjectURL(b);
        if (mode === "audio") {
            audioEl.src = objectUrl;
            audioEl.style.display = "";
        } else {
            videoEl.srcObject = null;
            videoEl.src = objectUrl;
            videoEl.style.display = "";
            videoEl.muted = false;
            videoEl.controls = true;
        }
    };

    const start = async () => {
        clearPreview();
        statusEl.textContent = mode === "screen" ? "选择要共享的屏幕/窗口…" : "请求设备权限…";
        try {
            if (mode === "audio") {
                stream = await navigator.mediaDevices.getUserMedia({audio: true});
            } else if (mode === "camera") {
                stream = await navigator.mediaDevices.getUserMedia({
                    video: {width: {ideal: 1280}, height: {ideal: 720}, frameRate: {ideal: 30}},
                    audio: true,
                });
            } else {
                stream = await navigator.mediaDevices.getDisplayMedia({
                    video: {frameRate: {ideal: 30}},
                    audio: true,
                });
            }
        } catch (e) {
            statusEl.textContent = `无法录制：${(e as Error)?.message || e}`;
            showMessage("设备或权限不可用，检查系统设置后重试", 4000, "error");
            return;
        }
        const mime = pickMime(mode);
        try {
            recorder = mime ? new MediaRecorder(stream, {mimeType: mime}) : new MediaRecorder(stream);
        } catch (e) {
            statusEl.textContent = `录制器初始化失败：${(e as Error)?.message || e}`;
            stopTracks();
            return;
        }
        chunks = [];
        recorder.addEventListener("dataavailable", e => {
            if (e.data && e.data.size) chunks.push(e.data);
        });
        recorder.addEventListener("stop", () => {
            stopTracks();
            if (timer !== null) {
                window.clearInterval(timer);
                timer = null;
            }
            const type = recorder?.mimeType || mime || (mode === "audio" ? "audio/webm" : "video/webm");
            blob = new Blob(chunks, {type});
            chunks = [];
            if (!blob.size) {
                statusEl.textContent = "没有录到内容";
                return;
            }
            showPlayback(blob);
            saveBtn.disabled = false;
            statusEl.textContent = `录制完成 · ${(blob.size / 1024 / 1024).toFixed(2)} MB`;
            pauseBtn.disabled = true;
            recorder = null;
            toggleBtn.textContent = "重新录制";
        });
        recorder.start(500);
        showLive(stream);
        startedAt = Date.now();
        elapsed = 0;
        tick();
        timer = window.setInterval(tick, 500);
        toggleBtn.textContent = "停止录制";
        pauseBtn.disabled = false;
        pauseBtn.textContent = "暂停";
        statusEl.textContent = "正在录制…";
    };

    const stop = () => {
        if (recorder && recorder.state !== "inactive") {
            elapsed += startedAt ? Date.now() - startedAt : 0;
            startedAt = 0;
            statusEl.textContent = "正在结束…";
            recorder.stop();
        }
        toggleBtn.textContent = "开始录制";
        pauseBtn.disabled = true;
    };

    const setMode = (next: MediaMode) => {
        if (next === mode) return;
        if (recorder && recorder.state !== "inactive") stopAll();
        mode = next;
        modeButtons.forEach(b => b.classList.toggle("is-active", b.dataset.mode === mode));
        clearPreview();
        statusEl.textContent = "准备就绪";
        toggleBtn.textContent = "开始录制";
        pauseBtn.disabled = true;
    };

    modeButtons.forEach(btn => btn.addEventListener("click", () => setMode(btn.dataset.mode as MediaMode)));

    toggleBtn.addEventListener("click", () => {
        if (recorder && recorder.state === "recording") stop();
        else void start();
    });

    pauseBtn.addEventListener("click", () => {
        if (!recorder) return;
        if (recorder.state === "recording") {
            recorder.pause();
            elapsed += startedAt ? Date.now() - startedAt : 0;
            startedAt = 0;
            pauseBtn.textContent = "继续";
            statusEl.textContent = "已暂停";
        } else if (recorder.state === "paused") {
            recorder.resume();
            startedAt = Date.now();
            pauseBtn.textContent = "暂停";
            statusEl.textContent = "正在录制…";
        }
    });

    saveBtn.addEventListener("click", async () => {
        if (!blob) return;
        saveBtn.disabled = true;
        statusEl.textContent = "正在保存到资源…";
        try {
            const ext = extOf(blob.type);
            const prefix = mode === "audio" ? "录音" : "录像";
            assetPath = await uploadAsset(`${prefix}-${stamp()}.${ext}`, blob);
            statusEl.textContent = `已保存：${assetPath}`;
            copyBtn.disabled = false;
            showMessage("媒体已保存到资源", 2500, "info");
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
            saveBtn.disabled = false;
            showMessage(statusEl.textContent, 5000, "error");
        }
    });

    copyBtn.addEventListener("click", async () => {
        if (!assetPath) return;
        const name = assetPath.split("/").pop() || "media";
        const text = mode === "audio" ? `[${name}](${assetPath})` : `![${name}](${assetPath})`;
        try {
            await navigator.clipboard.writeText(text);
            showMessage("资源链接已复制", 2000, "info");
        } catch {
            showMessage(text, 5000, "info");
        }
    });
}

// 兼容旧入口名
export const openAudioRecorderDialog = openMediaRecorderDialog;
