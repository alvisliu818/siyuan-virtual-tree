// 媒体录制(media-journal / audio-recorder 的合并实现)
// 麦克风 / 摄像头 / 屏幕 三种来源,MediaRecorder 录制后写入思源 assets。
// 不依赖第三方库;屏幕录制会走系统选择器,取消或权限被拒时只提示,不产生文件。
import {Dialog, showMessage} from "siyuan";
import {uploadAsset} from "../api/file";
import {insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";
import {getAttachmentAssetsDirPath, normalizeAttachmentDir} from "../utils/attachment-location";

type MediaMode = "audio" | "camera" | "screen";
type Quality = "low" | "normal" | "high";

const MEDIA_CONFIG_KEY = "media-journal.json";

interface MediaJournalConfig {
    version: 1;
    saveDir: string;
    echoCancellation: boolean;
    audioDeviceId: string;
}

const DEFAULT_MEDIA_CONFIG: MediaJournalConfig = {version: 1, saveDir: "", echoCancellation: true, audioDeviceId: ""};

const QUALITY: Record<Quality, {
    label: string;
    width: number;
    height: number;
    fps: number;
    videoBitsPerSecond: number;
    audioBitsPerSecond: number;
}> = {
    low: {label: "低", width: 640, height: 360, fps: 15, videoBitsPerSecond: 500_000, audioBitsPerSecond: 64_000},
    normal: {label: "标准", width: 1280, height: 720, fps: 30, videoBitsPerSecond: 2_000_000, audioBitsPerSecond: 128_000},
    high: {label: "高", width: 1920, height: 1080, fps: 30, videoBitsPerSecond: 5_000_000, audioBitsPerSecond: 192_000},
};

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

function normalizeStoredDir(raw: string): string {
    const n = normalizeAttachmentDir(raw);
    return n.error ? "" : n.path;
}

async function loadMediaConfig(plugin?: any): Promise<MediaJournalConfig> {
    if (!plugin?.loadData) return {...DEFAULT_MEDIA_CONFIG};
    try {
        const raw = await plugin.loadData(MEDIA_CONFIG_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        return {
            version: 1,
            saveDir: typeof src?.saveDir === "string" ? src.saveDir : "",
            echoCancellation: src?.echoCancellation !== false,
            audioDeviceId: typeof src?.audioDeviceId === "string" ? src.audioDeviceId : "",
        };
    } catch {
        return {...DEFAULT_MEDIA_CONFIG};
    }
}

export function openMediaRecorderDialog(plugin?: any): void {
    const dialog = new Dialog({
        title: "媒体录制",
        content: `<div class="b3-dialog__content syfe-recorder">
            <div class="syfe-recorder__modes">
                <button class="b3-button b3-button--outline syfe-recorder__mode is-active" data-mode="audio">麦克风</button>
                <button class="b3-button b3-button--outline syfe-recorder__mode" data-mode="camera">摄像头</button>
                <button class="b3-button b3-button--outline syfe-recorder__mode" data-mode="screen">屏幕</button>
                <label class="syfe-recorder__quality">质量
                    <select class="b3-select" id="syfe-recorder-quality">
                        <option value="low">低 · 省空间</option>
                        <option value="normal" selected>标准</option>
                        <option value="high">高 · 大文件</option>
                    </select>
                </label>
            </div>
            <div class="syfe-recorder__options">
                <label class="syfe-recorder__dir">保存目录
                    <input class="b3-text-field" id="syfe-recorder-dir" placeholder="留空=附件保存目录">
                </label>
                <label class="syfe-recorder__device">麦克风
                    <select class="b3-select" id="syfe-recorder-device">
                        <option value="">系统默认</option>
                    </select>
                </label>
                <label class="syfe-recorder__echo"><input type="checkbox" id="syfe-recorder-echo" checked> 麦克风回声消除</label>
            </div>
            <div class="syfe-recorder__stage">
                <video id="syfe-recorder-video" class="syfe-recorder__video" playsinline muted style="display:none"></video>
                <audio id="syfe-recorder-audio" class="syfe-recorder__audio" controls style="display:none"></audio>
            </div>
            <div class="syfe-recorder__head">
                <button class="b3-button b3-button--outline" id="syfe-recorder-toggle">开始录制</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-pause" disabled>暂停</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-pip" disabled>画中画</button>
                <span class="syfe-recorder__time" id="syfe-recorder-time">00:00</span>
                <span class="syfe-orphan__status" id="syfe-recorder-status">准备就绪</span>
            </div>
            <div class="syfe-recorder__actions">
                <button class="b3-button b3-button--outline" id="syfe-recorder-save" disabled>保存到资源</button>
                <button class="b3-button b3-button--text" id="syfe-recorder-copy" disabled>复制链接</button>
                <label class="syfe-recorder__auto"><input type="checkbox" id="syfe-recorder-auto"> 保存后插入当前笔记</label>
            </div>
            <div class="syfe-orphan__status">屏幕录制会弹出系统选择器；录制只在本机浏览器内处理，保存后写入思源资源。质量档位影响分辨率与码率，下次开始录制生效；保存目录留空时跟随附件保存目录。</div>
        </div>`,
        width: "760px",
        height: "640px",
        destroyCallback: () => stopAll(),
    });

    const modeButtons = Array.from(dialog.element.querySelectorAll<HTMLButtonElement>(".syfe-recorder__mode"));
    const qualitySelect = dialog.element.querySelector("#syfe-recorder-quality") as HTMLSelectElement;
    const videoEl = dialog.element.querySelector("#syfe-recorder-video") as HTMLVideoElement;
    const audioEl = dialog.element.querySelector("#syfe-recorder-audio") as HTMLAudioElement;
    const toggleBtn = dialog.element.querySelector("#syfe-recorder-toggle") as HTMLButtonElement;
    const pauseBtn = dialog.element.querySelector("#syfe-recorder-pause") as HTMLButtonElement;
    const pipBtn = dialog.element.querySelector("#syfe-recorder-pip") as HTMLButtonElement;
    const autoInsert = dialog.element.querySelector("#syfe-recorder-auto") as HTMLInputElement;
    const timeEl = dialog.element.querySelector("#syfe-recorder-time") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-recorder-status") as HTMLElement;
    const saveBtn = dialog.element.querySelector("#syfe-recorder-save") as HTMLButtonElement;
    const copyBtn = dialog.element.querySelector("#syfe-recorder-copy") as HTMLButtonElement;
    const dirInput = dialog.element.querySelector("#syfe-recorder-dir") as HTMLInputElement;
    const deviceSelect = dialog.element.querySelector("#syfe-recorder-device") as HTMLSelectElement;
    const echoInput = dialog.element.querySelector("#syfe-recorder-echo") as HTMLInputElement;

    let mode: MediaMode = "audio";
    let quality: Quality = "normal";
    let saveDir = "";
    let echoCancellation = true;
    let audioDeviceId = "";
    let recorder: MediaRecorder | null = null;
    let stream: MediaStream | null = null;
    let chunks: BlobPart[] = [];
    let timer: number | null = null;
    let startedAt = 0;
    let elapsed = 0;
    let blob: Blob | null = null;
    let assetPath = "";
    let objectUrl = "";

    const persistConfig = async () => {
        if (!plugin?.saveData) return;
        try {
            await plugin.saveData(MEDIA_CONFIG_KEY, {version: 1, saveDir, echoCancellation, audioDeviceId});
        } catch (e) {
            showMessage(`保存录制设置失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    const refreshAudioDevices = async () => {
        try {
            const devices = await navigator.mediaDevices?.enumerateDevices?.() || [];
            const inputs = devices.filter(d => d.kind === "audioinput");
            const current = audioDeviceId;
            deviceSelect.innerHTML = `<option value="">系统默认</option>` + inputs.map((d, i) =>
                `<option value="${String(d.deviceId).replace(/"/g, "&quot;")}">${String(d.label || `麦克风 ${i + 1}`).replace(/</g, "&lt;")}</option>`,
            ).join("");
            if (current && inputs.some(d => d.deviceId === current)) deviceSelect.value = current;
            else if (current) {
                // 已保存设备暂时不可用（如未授权）时保留选项，避免静默丢失用户选择
                const opt = document.createElement("option");
                opt.value = current;
                opt.textContent = "已保存的麦克风（当前不可用）";
                deviceSelect.appendChild(opt);
                deviceSelect.value = current;
            }
        } catch {
            // 无媒体设备 API 或权限时保持「系统默认」
        }
    };

    if (!plugin?.loadData) {
        dirInput.disabled = true;
        echoInput.disabled = true;
        deviceSelect.disabled = true;
        dirInput.title = "当前入口没有插件实例，使用默认附件目录";
    } else {
        void loadMediaConfig(plugin).then(cfg => {
            saveDir = normalizeStoredDir(cfg.saveDir);
            echoCancellation = cfg.echoCancellation;
            audioDeviceId = cfg.audioDeviceId || "";
            dirInput.value = saveDir.replace(/^\/+|\/+$/g, "");
            echoInput.checked = echoCancellation;
            dirInput.title = `当前附件目录: ${getAttachmentAssetsDirPath() || "assets/"}`;
            void refreshAudioDevices();
        });
    }
    deviceSelect.addEventListener("change", () => {
        audioDeviceId = deviceSelect.value || "";
        void persistConfig();
    });
    dirInput.addEventListener("change", () => {
        const normalized = normalizeAttachmentDir(dirInput.value);
        if (normalized.error) {
            showMessage(normalized.error, 4000, "error");
            dirInput.value = saveDir.replace(/^\/+|\/+$/g, "");
            return;
        }
        saveDir = normalized.path;
        dirInput.value = saveDir.replace(/^\/+|\/+$/g, "");
        void persistConfig();
    });
    echoInput.addEventListener("change", () => {
        echoCancellation = echoInput.checked;
        void persistConfig();
    });

    const stopTracks = () => {
        stream?.getTracks().forEach(t => t.stop());
        stream = null;
    };

    const syncPip = () => {
        const hasVideo = mode !== "audio" && (!!videoEl.srcObject || !!videoEl.getAttribute("src"));
        pipBtn.disabled = !hasVideo || !(document as any).pictureInPictureEnabled;
        pipBtn.title = (document as any).pictureInPictureEnabled
            ? "画中画预览"
            : "当前环境不支持画中画";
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
        qualitySelect.disabled = false;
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
        syncPip();
    };

    const showLive = (s: MediaStream) => {
        if (mode === "audio") {
            audioEl.style.display = "none";
            videoEl.style.display = "none";
            return;
        }
        videoEl.srcObject = s;
        videoEl.style.display = "";
        syncPip();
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
        syncPip();
    };

    const start = async () => {
        clearPreview();
        statusEl.textContent = mode === "screen" ? "选择要共享的屏幕/窗口…" : "请求设备权限…";
        const profile = QUALITY[quality];
        try {
            const audioConstraints: MediaTrackConstraints = {
                echoCancellation,
                noiseSuppression: true,
                ...(audioDeviceId ? {deviceId: {exact: audioDeviceId}} : {}),
            };
            if (mode === "audio") {
                stream = await navigator.mediaDevices.getUserMedia({
                    audio: audioConstraints,
                });
            } else if (mode === "camera") {
                stream = await navigator.mediaDevices.getUserMedia({
                    video: {
                        width: {ideal: profile.width},
                        height: {ideal: profile.height},
                        frameRate: {ideal: profile.fps},
                    },
                    audio: audioConstraints,
                });
            } else {
                stream = await navigator.mediaDevices.getDisplayMedia({
                    video: {
                        width: {ideal: profile.width},
                        height: {ideal: profile.height},
                        frameRate: {ideal: profile.fps},
                    },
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
            const options: MediaRecorderOptions = {
                audioBitsPerSecond: profile.audioBitsPerSecond,
            };
            if (mode !== "audio") options.videoBitsPerSecond = profile.videoBitsPerSecond;
            if (mime) options.mimeType = mime;
            recorder = new MediaRecorder(stream, options);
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
            qualitySelect.disabled = false;
            toggleBtn.textContent = "重新录制";
        });
        recorder.start(500);
        qualitySelect.disabled = true;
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
    qualitySelect.addEventListener("change", () => {
        quality = (qualitySelect.value as Quality) || "normal";
        const p = QUALITY[quality];
        statusEl.textContent = `质量：${p.label} · ${p.width}×${p.height} / ${p.fps}fps（下次录制生效）`;
    });
    pipBtn.addEventListener("click", async () => {
        try {
            if ((document as any).pictureInPictureElement) {
                await (document as any).exitPictureInPicture();
            } else if (videoEl.requestPictureInPicture) {
                await videoEl.requestPictureInPicture();
            }
        } catch (e) {
            showMessage(`画中画失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    });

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

    const mediaMarkdown = (): string => {
        const name = assetPath.split("/").pop() || "media";
        return mode === "audio" ? `[${name}](${assetPath})` : `![${name}](${assetPath})`;
    };

    saveBtn.addEventListener("click", async () => {
        if (!blob) return;
        saveBtn.disabled = true;
        statusEl.textContent = "正在保存到资源…";
        try {
            const ext = extOf(blob.type);
            const prefix = mode === "audio" ? "录音" : "录像";
            assetPath = await uploadAsset(`${prefix}-${stamp()}.${ext}`, blob, saveDir || undefined);
            statusEl.textContent = `已保存：${assetPath}`;
            copyBtn.disabled = false;
            if (autoInsert.checked) {
                const inserted = insertMarkdownIntoVisibleTab(plugin, `\n${mediaMarkdown()}\n`);
                if (inserted) {
                    statusEl.textContent += " · 已插入当前笔记";
                } else {
                    statusEl.textContent += " · 当前没有可见 Markdown 笔记";
                    showMessage("未找到可见 Markdown 页签，链接未插入", 3500, "info");
                }
            }
            showMessage("媒体已保存到资源", 2500, "info");
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
            saveBtn.disabled = false;
            showMessage(statusEl.textContent, 5000, "error");
        }
    });

    copyBtn.addEventListener("click", async () => {
        if (!assetPath) return;
        const text = mediaMarkdown();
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
