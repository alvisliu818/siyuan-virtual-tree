// 转写队列弹窗：展示待转写/转写中/已完成/失败条目，支持开始、暂停/继续、移除与清空
//
// 参考 obsidian-my-obsidian audio-recorder 的 ui/TranscriptionQueueModal.ts，
// 接入本插件现有的 audio-transcribe 转写管线与 audio-transcribe-queue 模型。
// 关闭弹窗不会停止正在运行的队列；重新打开可看到当前进度与失败原因。

import {Dialog} from "siyuan";
import {basename} from "../utils/path";
import type {
    AudioTranscribeQueueEntry,
    AudioTranscriptionQueue,
    AudioTranscriptionQueueRunner,
} from "../utils/audio-transcribe-queue";

const STATE_LABELS: Record<string, string> = {
    waiting: "等待中",
    running: "转写中",
    done: "已完成",
    failed: "失败",
};

function entryLabel(entry: AudioTranscribeQueueEntry): string {
    if (entry.state === "failed" && entry.error) return `失败：${entry.error}`;
    return STATE_LABELS[entry.state] || entry.state;
}

export function openAudioTranscribeQueueDialog(plugin: any): Dialog {
    let disposed = false;
    const dialog = new Dialog({
        title: "转写队列",
        width: "560px",
        height: "640px",
        content: `<div class="b3-dialog__content syfe-audio-queue" data-role="queue">
            <div class="syfe-audio-queue__summary" data-role="summary">正在读取队列…</div>
            <div class="syfe-audio-queue__list" data-role="list"></div>
            <div class="syfe-audio-queue__hint">按入队顺序逐条转写；关闭窗口不会停止已开始的队列。单条失败不会中断后续录音。</div>
            <div class="syfe-audio-queue__controls">
                <button class="b3-button b3-button--cta" type="button" data-act="start">开始转写</button>
                <button class="b3-button b3-button--outline" type="button" data-act="pause">暂停</button>
                <button class="b3-button b3-button--outline" type="button" data-act="close">关闭</button>
                <button class="b3-button b3-button--text" type="button" data-act="discard">清空队列</button>
            </div>
        </div>`,
        destroyCallback: () => {
            disposed = true;
            unsubscribeQueue();
            unsubscribeRunner();
        },
    });

    const queue: AudioTranscriptionQueue = plugin.getAudioTranscriptionQueue();
    const runner: AudioTranscriptionQueueRunner = plugin.getAudioTranscriptionQueueRunner();
    const root = dialog.element.querySelector(".syfe-audio-queue") as HTMLElement;
    const summaryEl = root.querySelector('[data-role="summary"]') as HTMLElement;
    const listEl = root.querySelector('[data-role="list"]') as HTMLElement;
    const startBtn = root.querySelector('[data-act="start"]') as HTMLButtonElement;
    const pauseBtn = root.querySelector('[data-act="pause"]') as HTMLButtonElement;
    const closeBtn = root.querySelector('[data-act="close"]') as HTMLButtonElement;
    const discardBtn = root.querySelector('[data-act="discard"]') as HTMLButtonElement;

    const render = () => {
        if (disposed) return;
        const entries = queue.entries();
        const running = runner.isRunning();
        const paused = queue.isPaused();
        const pending = queue.pendingCount();
        const done = entries.filter(entry => entry.state === "done").length;
        const failed = entries.filter(entry => entry.state === "failed").length;
        const status = running ? (paused ? "正在暂停…" : "转写中") : (paused ? "已暂停" : "空闲");
        root.dataset.running = running ? "1" : "0";
        root.dataset.paused = paused ? "1" : "0";
        root.dataset.pending = String(pending);
        root.dataset.total = String(entries.length);
        summaryEl.textContent = `${pending} 条待处理 · ${done} 条完成 · ${failed} 条失败 · ${status}`;

        listEl.textContent = "";
        if (!entries.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-audio-queue__empty";
            empty.dataset.role = "empty";
            empty.textContent = "队列为空：在文件树右键音频/文件夹，或在录音面板点击「队列」加入录音。";
            listEl.appendChild(empty);
        } else {
            for (const entry of entries) {
                const row = document.createElement("div");
                row.className = "syfe-audio-queue__row";
                row.dataset.role = "row";
                row.dataset.path = entry.path;
                row.dataset.state = entry.state;
                row.title = entry.path;

                const nameEl = document.createElement("div");
                nameEl.className = "syfe-audio-queue__name";
                nameEl.textContent = basename(entry.path) || entry.path;

                const stateEl = document.createElement("div");
                stateEl.className = "syfe-audio-queue__state";
                stateEl.dataset.role = "state";
                stateEl.textContent = entryLabel(entry);
                stateEl.title = entry.error || "";

                const removeBtn = document.createElement("button");
                removeBtn.type = "button";
                removeBtn.className = "b3-button b3-button--text syfe-audio-queue__remove";
                removeBtn.dataset.role = "remove";
                removeBtn.textContent = "移除";
                removeBtn.disabled = entry.state === "running";
                removeBtn.addEventListener("click", () => {
                    queue.remove(entry.path);
                });

                row.append(nameEl, stateEl, removeBtn);
                listEl.appendChild(row);
            }
        }

        startBtn.hidden = running;
        startBtn.disabled = pending === 0;
        startBtn.textContent = paused ? "继续转写" : "开始转写";
        pauseBtn.hidden = !running;
        pauseBtn.textContent = paused ? "继续" : "暂停";
        discardBtn.hidden = running;
        discardBtn.disabled = entries.length === 0;
    };

    const unsubscribeQueue = queue.subscribe(render);
    const unsubscribeRunner = runner.subscribe(render);

    startBtn.addEventListener("click", () => {
        if (!queue.hasWork()) return;
        queue.setPaused(false);
        void runner.drain();
        render();
    });
    pauseBtn.addEventListener("click", () => {
        if (queue.isPaused()) {
            queue.setPaused(false);
            void runner.drain();
        } else {
            queue.setPaused(true);
        }
        render();
    });
    closeBtn.addEventListener("click", () => dialog.destroy());
    discardBtn.addEventListener("click", () => {
        queue.clear();
        render();
    });

    void queue.load().then(() => {
        render();
    });
    render();
    return dialog;
}