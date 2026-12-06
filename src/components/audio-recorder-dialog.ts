// 录音机(audio-recorder 模块的最小可用版)
// 浏览器 MediaRecorder 录音 → /api/asset/upload 存成资源 → 复制资源链接。
// 不依赖第三方库;权限被拒/无麦克风时只提示,不产生文件。
import {Dialog, showMessage} from "siyuan";
import {uploadAsset} from "../api/file";

function stamp(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function pickMime(): string {
    const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
    for (const m of candidates) {
        if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
}

export function openAudioRecorderDialog(): void {
    const dialog = new Dialog({
        title: "录音机",
        content: `<div class="b3-dialog__content syfe-recorder">
            <div class="syfe-recorder__head">
                <button class="b3-button b3-button--outline" id="syfe-recorder-toggle">开始录音</button>
                <span class="syfe-recorder__time" id="syfe-recorder-time">00:00</span>
                <span class="syfe-orphan__status" id="syfe-recorder-status">准备就绪</span>
            </div>
            <audio id="syfe-recorder-audio" class="syfe-recorder__audio" controls style="display:none"></audio>
            <div class="syfe-recorder__actions">
                <button class="b3-button b3-button--outline" id="syfe-recorder-save" disabled>保存到资源</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-copy" disabled>复制链接</button>
            </div>
            <div class="syfe-orphan__status">保存后写入思源 assets,可在任意文档用资源链接引用;录音只在本机浏览器内处理。</div>
        </div>`,
        width: "560px",
        height: "300px",
        destroyCallback: () => stopAll(),
    });

    const toggleBtn = dialog.element.querySelector("#syfe-recorder-toggle") as HTMLButtonElement;
    const timeEl = dialog.element.querySelector("#syfe-recorder-time") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-recorder-status") as HTMLElement;
    const audioEl = dialog.element.querySelector("#syfe-recorder-audio") as HTMLAudioElement;
    const saveBtn = dialog.element.querySelector("#syfe-recorder-save") as HTMLButtonElement;
    const copyBtn = dialog.element.querySelector("#syfe-recorder-copy") as HTMLButtonElement;

    let recorder: MediaRecorder | null = null;
    let stream: MediaStream | null = null;
    let chunks: BlobPart[] = [];
    let timer: number | null = null;
    let startedAt = 0;
    let blob: Blob | null = null;
    let assetPath = "";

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
                // 停止失败忽略
            }
        }
        recorder = null;
        stopTracks();
    };

    const tick = () => {
        const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        timeEl.textContent = `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
    };

    const resetPreview = () => {
        if (audioEl.src) URL.revokeObjectURL(audioEl.src);
        audioEl.removeAttribute("src");
        audioEl.style.display = "none";
        blob = null;
        assetPath = "";
        saveBtn.disabled = true;
        copyBtn.disabled = true;
    };

    const start = async () => {
        resetPreview();
        statusEl.textContent = "请求麦克风权限…";
        try {
            stream = await navigator.mediaDevices.getUserMedia({audio: true});
        } catch (e) {
            statusEl.textContent = `无法录音：${(e as Error)?.message || e}`;
            showMessage("麦克风不可用，检查系统权限后重试", 4000, "error");
            return;
        }
        const mime = pickMime();
        try {
            recorder = mime ? new MediaRecorder(stream, {mimeType: mime}) : new MediaRecorder(stream);
        } catch (e) {
            statusEl.textContent = `录音器初始化失败：${(e as Error)?.message || e}`;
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
            const type = recorder?.mimeType || mime || "audio/webm";
            blob = new Blob(chunks, {type});
            chunks = [];
            if (!blob.size) {
                statusEl.textContent = "没有录到声音";
                return;
            }
            audioEl.src = URL.createObjectURL(blob);
            audioEl.style.display = "";
            saveBtn.disabled = false;
            statusEl.textContent = `录音完成 · ${(blob.size / 1024).toFixed(1)} KB`;
            recorder = null;
            toggleBtn.textContent = "重新录音";
        });
        recorder.start(500);
        startedAt = Date.now();
        tick();
        timer = window.setInterval(tick, 500);
        toggleBtn.textContent = "停止录音";
        statusEl.textContent = "正在录音…";
    };

    const stop = () => {
        if (recorder && recorder.state === "recording") {
            statusEl.textContent = "正在结束…";
            recorder.stop();
        }
        toggleBtn.textContent = "开始录音";
    };

    toggleBtn.addEventListener("click", () => {
        if (recorder && recorder.state === "recording") stop();
        else void start();
    });

    saveBtn.addEventListener("click", async () => {
        if (!blob) return;
        saveBtn.disabled = true;
        statusEl.textContent = "正在保存到资源…";
        try {
            const ext = blob.type.includes("ogg") ? "ogg" : blob.type.includes("mp4") ? "m4a" : "webm";
            assetPath = await uploadAsset(`录音-${stamp()}.${ext}`, blob);
            statusEl.textContent = `已保存：${assetPath}`;
            copyBtn.disabled = false;
            showMessage("录音已保存到资源", 2500, "info");
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
            saveBtn.disabled = false;
            showMessage(statusEl.textContent, 5000, "error");
        }
    });

    copyBtn.addEventListener("click", async () => {
        if (!assetPath) return;
        const text = `[${assetPath.split("/").pop()}](${assetPath})`;
        try {
            await navigator.clipboard.writeText(text);
            showMessage("资源链接已复制", 2000, "info");
        } catch {
            showMessage(text, 5000, "info");
        }
    });
}
