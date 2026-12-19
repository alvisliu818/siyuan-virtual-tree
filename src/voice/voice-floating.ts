// 朗读悬浮播放条：在右下角显示当前段落/进度与上一段、播放/暂停、下一段、停止、打开面板。
import {tts, type TtsSnapshot} from "./tts-engine";

let barEl: HTMLElement | null = null;
let unsub: (() => void) | null = null;
let opener: (() => void) | null = null;
let boundPlugin: any = null;

function resolveOpenPanel(plugin: any): void {
    if (opener) {
        try { opener(); return; } catch { /* fallthrough */ }
    }
    if (typeof plugin?.openVoicePanel === "function") {
        plugin.openVoicePanel();
        return;
    }
    window.dispatchEvent(new CustomEvent("syfe-voice-open-panel"));
}

function paint(snap: TtsSnapshot): void {
    if (!barEl) return;
    const active = snap.state !== "idle";
    barEl.style.display = active ? "" : "none";
    barEl.classList.toggle("is-paused", snap.state === "paused");
    const titleEl = barEl.querySelector(".syfe-tts-bar__title") as HTMLElement | null;
    const progressEl = barEl.querySelector(".syfe-tts-bar__progress") as HTMLElement | null;
    const chunkEl = barEl.querySelector(".syfe-tts-bar__chunk") as HTMLElement | null;
    const toggleBtn = barEl.querySelector('[data-act="toggle"]') as HTMLButtonElement | null;
    const prevItemBtn = barEl.querySelector('[data-act="prev-item"]') as HTMLButtonElement | null;
    const nextItemBtn = barEl.querySelector('[data-act="next-item"]') as HTMLButtonElement | null;
    const title = snap.itemTitle || snap.title || "语音朗读";
    if (titleEl) titleEl.textContent = snap.itemCount > 1 ? `${title}（${snap.itemIndex + 1}/${snap.itemCount}）` : title;
    if (progressEl) {
        progressEl.textContent = snap.segmentCount > 0
            ? `第 ${Math.min(snap.segmentIndex + 1, snap.segmentCount)} / ${snap.segmentCount} 段`
            : "";
    }
    if (chunkEl) chunkEl.textContent = snap.error || snap.segmentText || snap.chunk || "";
    if (toggleBtn) toggleBtn.textContent = snap.state === "paused" ? "继续" : "暂停";
    if (prevItemBtn) prevItemBtn.disabled = !snap.queueCount || snap.itemIndex <= 0;
    if (nextItemBtn) nextItemBtn.disabled = !snap.queueCount || snap.itemIndex >= snap.queueCount - 1;
    barEl.classList.toggle("is-error", !!snap.error);
}

export function ensureVoiceFloatingBar(plugin: any, openPanel?: () => void): void {
    if (openPanel) opener = openPanel;
    if (plugin) boundPlugin = plugin;
    if (barEl && barEl.isConnected) {
        paint(tts.snapshot());
        return;
    }
    // 清理可能残留的旧节点（插件重载/热更新）
    document.querySelectorAll("#syfe-tts-bar, .syfe-tts-bar").forEach(el => el.remove());
    if (unsub) { try { unsub(); } catch { /* ignore */ } unsub = null; }

    const el = document.createElement("div");
    el.id = "syfe-tts-bar";
    el.className = "syfe-tts-bar";
    el.innerHTML = `
        <div class="syfe-tts-bar__head">
            <span class="syfe-tts-bar__icon">🔊</span>
            <span class="syfe-tts-bar__title"></span>
            <span class="syfe-tts-bar__progress"></span>
        </div>
        <div class="syfe-tts-bar__chunk"></div>
        <div class="syfe-tts-bar__btns">
            <button class="b3-button b3-button--outline" data-act="prev-item" title="上一项">上一项</button>
            <button class="b3-button b3-button--outline" data-act="next-item" title="下一项">下一项</button>
            <button class="b3-button b3-button--outline" data-act="prev" title="上一段">上一段</button>
            <button class="b3-button b3-button--outline" data-act="toggle">暂停</button>
            <button class="b3-button b3-button--outline" data-act="next" title="下一段">下一段</button>
            <button class="b3-button b3-button--outline" data-act="stop">停止</button>
            <button class="b3-button b3-button--text" data-act="panel">打开面板</button>
        </div>`;
    document.body.appendChild(el);
    barEl = el;

    el.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === "prev-item") tts.previousItem();
        else if (act === "next-item") tts.nextItem();
        else if (act === "prev") tts.prev();
        else if (act === "toggle") tts.toggle();
        else if (act === "next") tts.next();
        else if (act === "stop") tts.stop();
        else if (act === "panel") resolveOpenPanel(boundPlugin);
    });

    unsub = tts.subscribe(paint);
    paint(tts.snapshot());
}

export function hideVoiceFloatingBar(): void {
    if (barEl) barEl.style.display = "none";
}