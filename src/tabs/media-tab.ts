import {showMessage} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {isMobileFrontend} from "../utils/platform";
import {openFileOnMobile} from "./mobile-open";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {
    MEDIA_TAB_TYPE,
    MediaKind,
    formatFileSize,
    getMediaKind,
    getMediaMime,
    isMediaFile,
} from "../constants";
import {basename, dirname, extname, joinPath} from "../utils/path";
import {readBinaryFile, readDir} from "../api/file";
import {createBacklinkPanel, BacklinkPanel} from "../components/backlink-panel";
import {copyText} from "../components/file-tree";
import {toPasteableUrl} from "../utils/system-path";
import {buildFileRefMd, consumePendingRef, peekPendingRef, type FileRef} from "../utils/file-ref";
import {loadMarks, upsertMark, removeMark, saveMarks, type MediaMark} from "../utils/media-marks";
import {LoadedLyrics, loadLyricsForAudio, lyricsToVtt} from "../utils/lyrics";
import {openTreeFileWithExternalApp} from "../utils/external-app";
import {wantsSplitOpen, pickTabOutsideActiveWnd} from "./split-open";
import {isAlwaysNewTab} from "../utils/open-tab-settings";
import {beginPreviewTab, promotePreviewTab} from "./preview-tab";
// 分屏记笔记:把当前时间戳链接插进可见的 Markdown 页签光标处(快捷键可在设置里改)
import {insertMarkdownIntoVisibleTab} from "./markdown-tab";
// 自定义快捷键组合的解析与匹配
import {parseHotkey, hotkeyMatches, formatHotkey, HotkeyDef} from "../utils/hotkey";
// 快捷键默认值的单一定义源(DEFAULT_CONFIG)
import {DEFAULT_CONFIG} from "../types";

// 音视频播放器 Tab 所需的插件接口(结构化类型,避免循环依赖)
export interface IPluginForMediaTab {
    app: any;
    name: string;
    // 播放器快捷键等从插件配置读(结构化取字段,避免完整依赖 EditorConfig)
    config?: {mediaHotkeyMark?: string; mediaHotkeyInsert?: string};
    getOpenedTab(): { [key: string]: any[] };
    // 时间戳标记持久化(插件存储)
    loadData(key: string): Promise<any>;
    saveData(key: string, data: any): Promise<void>;
}

// 快捷键默认值(可在设置面板改,空 = 禁用)
const HOTKEY_MARK_DEFAULT = DEFAULT_CONFIG.mediaHotkeyMark;     // "K"
const HOTKEY_INSERT_DEFAULT = DEFAULT_CONFIG.mediaHotkeyInsert; // "Shift+K"

// 播放器 Tab 实例上附加的字段
interface MediaTabInstance {
    element: HTMLElement;
    data: { path?: string; preview?: boolean };
    parent?: { updateTitle?: (t: string) => void; close?: () => void; headElement?: HTMLElement };
    _path?: string;
    _objectUrl?: string; // 当前媒体的 blob URL(destroy / 切换时需释放)
    _disposables?: Array<() => void>;
    _backlink?: BacklinkPanel; // 反向链接面板(同目录切换时更新目标)
    _applyFileRef?: (ref: FileRef) => void; // 外部(链接点击)让已开的页签跳到某个时间点
}

// 可选倍速(循环切换)
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
// 单次快进/快退秒数
const SEEK_STEP = 5;

function escapeHTML(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// 秒 → 时:分:秒 / 分:秒
function formatDuration(sec: number): string {
    if (!isFinite(sec) || sec < 0) return "00:00";
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

// 打开播放器 Tab(同文件去重,聚焦已有 Tab)
// opts.position 指定时,在指定方向以分栏方式打开
export function openMediaTab(plugin: IPluginForMediaTab, path: string, opts?: { position?: "right" | "bottom"; preview?: boolean; forceNewTab?: boolean }): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[MEDIA_TAB_TYPE] || [];
    const matches = (isAlwaysNewTab() || opts?.forceNewTab) ? [] : opened.filter((c: any) => c?.data?.path === path);
    if (matches.length) {
        // 分栏请求时优先聚焦「活动分屏之外」的已有页签(文档与文件已同屏,不堆页签);
        // 全在活动分屏(聚焦会盖住文档)且要求分栏 → 落到 openTab 新开分栏
        const elsewhere = wantsSplitOpen(opts) ? pickTabOutsideActiveWnd(matches) : null;
        if (!wantsSplitOpen(opts) || elsewhere) {
            const inst = (elsewhere || matches[0]) as any;
            const tab = inst?.parent;
            if (tab?.headElement) {
                (tab.headElement as HTMLElement).click();
            }
            if (!opts?.preview) promotePreviewTab(tab);
            // 链接里带了时间点:复用的页签也要跳过去并播放
            const ref = peekPendingRef(path);
            if (ref) {
                consumePendingRef(path);
                try {
                    inst?._applyFileRef?.(ref);
                } catch {
                    // 定位失败不影响聚焦
                }
            }
            return;
        }
    }
    // 新开分栏:openNewTab 绕过思源 openFile 的复用分支(allModels.custom /
    // getUnInitTab 都无视 position),position 才能走到 wnd.split,见 tabs/split-open.ts
    const kind = getMediaKind(path) as MediaKind;
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + MEDIA_TAB_TYPE,
            icon: kind === "audio" ? "iconRecord" : "iconVideo",
            title: basename(path),
            data: {path, preview: opts?.preview === true},
        },
        position: opts?.position,
        openNewTab: opts?.forceNewTab || isAlwaysNewTab() || wantsSplitOpen(opts) || undefined,
    } as any);
}

// 创建播放器 addTab 配置(捕获 plugin 闭包)
export function createMediaTabConfig(plugin: IPluginForMediaTab) {
    return {
        type: MEDIA_TAB_TYPE,
        init(this: MediaTabInstance) {
            const path = this.data?.path;
            if (!path) {
                this.element.innerHTML = `<div class="syfe-empty">未指定媒体文件路径</div>`;
                return;
            }
            this.element.classList.add("syfe-media-tab");
            if (this.data?.preview) beginPreviewTab(this, path);
            // 定位用:虚拟文档树面板的「定位」按钮靠该属性识别当前打开的文件
            this.element.dataset.syfePath = path;
            this._disposables = [];

            // 页签头图标 → 虚拟文件树同款(重试版)
            const kind = getMediaKind(path) as MediaKind;
            applyFileTabHeadIconWhenReady(this, path, kind === "audio" ? "iconRecord" : "iconVideo");

            const dom = buildPlayerDOM(this.element);

            // 反向链接面板(默认收起,展开时懒扫描)
            this._backlink = createBacklinkPanel(plugin as any, path);
            (this.element.querySelector(".syfe-media__backlink") as HTMLElement).appendChild(this._backlink.el);
            this._disposables.push(() => this._backlink?.dispose());

            const player = createPlayer(dom, plugin, this);
            this._disposables.push(() => player.dispose());
            player.load(path);
        },
        destroy(this: MediaTabInstance) {
            this._disposables?.forEach(d => {
                try {
                    d();
                } catch {
                    // 忽略
                }
            });
            this._disposables = [];
            releaseObjectUrl(this);
        },
    };
}

// 释放当前 blob URL(先停掉播放,避免正在读取已释放的资源)
function releaseObjectUrl(tab: MediaTabInstance): void {
    const media = tab.element.querySelector("video, audio") as HTMLMediaElement | null;
    if (media) {
        try {
            media.pause();
            media.removeAttribute("src");
            media.load();
        } catch {
            // 忽略
        }
    }
    if (tab._objectUrl) {
        try {
            URL.revokeObjectURL(tab._objectUrl);
        } catch {
            // 忽略
        }
        tab._objectUrl = undefined;
    }
}

interface PlayerDOM {
    root: HTMLElement;
    pathLabel: HTMLElement;
    toolbar: HTMLElement;
    rateBtn: HTMLButtonElement;
    loopBtn: HTMLButtonElement;
    subtitleBtn: HTMLButtonElement;
    loopABtn: HTMLButtonElement;
    loopBBtn: HTMLButtonElement;
    abLoopBtn: HTMLButtonElement;
    abClearBtn: HTMLButtonElement;
    pipBtn: HTMLButtonElement;
    fullBtn: HTMLButtonElement;
    infoLabel: HTMLElement;
    viewport: HTMLElement;
    stage: HTMLElement;
    prevBtn: HTMLButtonElement;
    nextBtn: HTMLButtonElement;
    marksEl: HTMLElement;
    markAddBtn: HTMLButtonElement;
    noteBtn: HTMLButtonElement;
}

// 构建播放器 DOM,返回关键节点引用
function buildPlayerDOM(container: HTMLElement): PlayerDOM {
    container.innerHTML = `
        <div class="syfe-media">
            <div class="syfe-media__header">
                <span class="syfe-media__pathtext"></span>
            </div>
            <div class="syfe-media__toolbar">
                <button class="b3-button b3-button--text" data-action="prev" title="上一个 (,)">
                    <svg><use xlink:href="#iconLeft"></use></svg>
                </button>
                <button class="b3-button b3-button--text" data-action="next" title="下一个 (.)">
                    <svg><use xlink:href="#iconRight"></use></svg>
                </button>
                <span class="syfe-media__sep"></span>
                <button class="b3-button b3-button--text syfe-media__rate" data-action="rate" title="播放倍速">1.0x</button>
                <button class="b3-button b3-button--text" data-action="loop" title="循环播放">循环</button>
                <button class="b3-button b3-button--text" data-action="subtitle" title="同名 .srt/.vtt/.lrc 字幕" disabled>字幕</button>
                <span class="syfe-media__sep"></span>
                <button class="b3-button b3-button--text" data-action="loop-a" title="把当前时间设为 A 点">A</button>
                <button class="b3-button b3-button--text" data-action="loop-b" title="把当前时间设为 B 点">B</button>
                <button class="b3-button b3-button--text" data-action="ab-loop" title="A-B 区间循环" disabled>A-B</button>
                <button class="b3-button b3-button--text" data-action="ab-clear" title="清除 A-B 区间" disabled>×</button>
                <button class="b3-button b3-button--text" data-action="pip" title="画中画 (P)">画中画</button>
                <button class="b3-button b3-button--text" data-action="fullscreen" title="全屏 (F)">全屏</button>
                <span class="syfe-media__sep"></span>
                <button class="b3-button b3-button--text" data-action="copy" title="复制文件链接 (file://)">复制链接</button>
                <button class="b3-button b3-button--text syfe-media__mark-add" data-action="mark">+ 时间戳</button>
                <button class="b3-button b3-button--text" data-action="note">插入笔记</button>
                <button class="b3-button b3-button--text" data-action="save" title="另存为">另存为</button>
                <span class="syfe-media__info"></span>
            </div>
            <div class="syfe-media__marks"></div>
            <div class="syfe-media__backlink"></div>
            <div class="syfe-media__viewport">
                <div class="syfe-media__stage"><div class="syfe-media__hint">加载中...</div></div>
            </div>
        </div>`;

    return {
        root: container.querySelector(".syfe-media") as HTMLElement,
        pathLabel: container.querySelector(".syfe-media__pathtext") as HTMLElement,
        toolbar: container.querySelector(".syfe-media__toolbar") as HTMLElement,
        rateBtn: container.querySelector('[data-action="rate"]') as HTMLButtonElement,
        loopBtn: container.querySelector('[data-action="loop"]') as HTMLButtonElement,
        subtitleBtn: container.querySelector('[data-action="subtitle"]') as HTMLButtonElement,
        loopABtn: container.querySelector('[data-action="loop-a"]') as HTMLButtonElement,
        loopBBtn: container.querySelector('[data-action="loop-b"]') as HTMLButtonElement,
        abLoopBtn: container.querySelector('[data-action="ab-loop"]') as HTMLButtonElement,
        abClearBtn: container.querySelector('[data-action="ab-clear"]') as HTMLButtonElement,
        pipBtn: container.querySelector('[data-action="pip"]') as HTMLButtonElement,
        fullBtn: container.querySelector('[data-action="fullscreen"]') as HTMLButtonElement,
        infoLabel: container.querySelector(".syfe-media__info") as HTMLElement,
        viewport: container.querySelector(".syfe-media__viewport") as HTMLElement,
        stage: container.querySelector(".syfe-media__stage") as HTMLElement,
        prevBtn: container.querySelector('[data-action="prev"]') as HTMLButtonElement,
        nextBtn: container.querySelector('[data-action="next"]') as HTMLButtonElement,
        marksEl: container.querySelector(".syfe-media__marks") as HTMLElement,
        markAddBtn: container.querySelector('[data-action="mark"]') as HTMLButtonElement,
        noteBtn: container.querySelector('[data-action="note"]') as HTMLButtonElement,
    };
}

interface Player {
    load(path: string): void;
    dispose(): void;
}

// 播放器核心逻辑:加载、倍速、循环、画中画、全屏、同目录切换
function createPlayer(dom: PlayerDOM, plugin: IPluginForMediaTab, tab: MediaTabInstance): Player {
    let path = "";
    let kind: MediaKind = "video";
    let byteLength = 0;
    let rateIndex = PLAYBACK_RATES.indexOf(1);
    // 同目录音视频列表(用于上一个/下一个)
    let siblings: string[] = [];
    let siblingIndex = -1;
    // 加载令牌,避免快速切换时旧请求覆盖新媒体
    let loadEpoch = 0;
    // A-B 区间循环:两个点都设好才允许开启
    let loopA: number | null = null;
    let loopB: number | null = null;
    let abLoop = false;
    // 同名字幕:转成 WebVTT 挂到 video 的原生字幕轨,全屏时也能显示
    let subtitleLyrics: LoadedLyrics | null = null;
    let subtitleOn = true;
    let subtitleTrack: TextTrack | null = null;
    let subtitleUrl = "";

    const currentMedia = () => dom.stage.querySelector("video, audio") as HTMLMediaElement | null;

    // ---- 自定义快捷键(设置面板「音视频播放器」可改) ----
    // 每次按键现读插件配置:设置保存后已打开的播放器无需重开即生效
    const hotkeyOf = (): {mark: HotkeyDef | null; insert: HotkeyDef | null} => ({
        mark: parseHotkey(plugin.config?.mediaHotkeyMark ?? HOTKEY_MARK_DEFAULT),
        insert: parseHotkey(plugin.config?.mediaHotkeyInsert ?? HOTKEY_INSERT_DEFAULT),
    });

    // 工具栏按钮提示跟随当前快捷键(创建时与每次切文件时刷新)
    function refreshHotkeyTitles(): void {
        const markText = formatHotkey(plugin.config?.mediaHotkeyMark ?? HOTKEY_MARK_DEFAULT);
        const insertText = formatHotkey(plugin.config?.mediaHotkeyInsert ?? HOTKEY_INSERT_DEFAULT);
        dom.markAddBtn.title = `在当前时间打点 (${markText || "未设置"})`;
        dom.noteBtn.title =
            `把当前时间戳的 Markdown 链接插入可见笔记页签的光标处 (${insertText || "未设置"});没有笔记页签时复制链接`;
    }

    function updateInfo(): void {
        const media = currentMedia();
        const parts: string[] = [];
        const duration = media?.duration;
        if (duration && isFinite(duration)) parts.push(formatDuration(duration));
        if (kind === "video" && media && (media as HTMLVideoElement).videoWidth) {
            parts.push(`${(media as HTMLVideoElement).videoWidth}×${(media as HTMLVideoElement).videoHeight}`);
        }
        if (byteLength) parts.push(formatFileSize(byteLength));
        parts.push(extname(path).replace(/^\./, "").toUpperCase());
        if (siblings.length > 1 && siblingIndex >= 0) parts.push(`${siblingIndex + 1}/${siblings.length}`);
        dom.infoLabel.textContent = parts.join(" · ");
    }

    function syncToolbar(): void {
        const media = currentMedia();
        // 音频没有画面,画中画/全屏无意义
        const isVideo = kind === "video";
        dom.pipBtn.style.display = isVideo ? "" : "none";
        dom.fullBtn.style.display = isVideo ? "" : "none";
        dom.pipBtn.disabled = !isVideo || !(document as any).pictureInPictureEnabled;
        if (media) {
            const rate = media.playbackRate || 1;
            dom.rateBtn.textContent = `${rate.toFixed(2).replace(/0$/, "").replace(/\.$/, "")}x`;
            dom.loopBtn.classList.toggle("syfe-media__btn--active", media.loop);
        }
        dom.loopABtn.classList.toggle("syfe-media__btn--active", loopA !== null);
        dom.loopBBtn.classList.toggle("syfe-media__btn--active", loopB !== null);
        dom.loopABtn.title = loopA === null ? "把当前时间设为 A 点" : `A 点 ${formatDuration(loopA)}（点击重设）`;
        dom.loopBBtn.title = loopB === null ? "把当前时间设为 B 点" : `B 点 ${formatDuration(loopB)}（点击重设）`;
        dom.abLoopBtn.disabled = loopA === null || loopB === null;
        dom.abLoopBtn.classList.toggle("syfe-media__btn--active", abLoop);
        dom.abLoopBtn.title = loopA !== null && loopB !== null
            ? `A-B 区间循环：${formatDuration(loopA)} – ${formatDuration(loopB)}`
            : "A-B 区间循环（先设 A、B 两点）";
        dom.abClearBtn.disabled = loopA === null && loopB === null;
        syncSubtitleButton();
    }

    function syncSubtitleButton(): void {
        const has = kind === "video" && !!subtitleLyrics?.lines.length;
        dom.subtitleBtn.disabled = !has;
        dom.subtitleBtn.classList.toggle("syfe-media__btn--active", has && subtitleOn);
        dom.subtitleBtn.title = has
            ? `${subtitleOn ? "隐藏" : "显示"}字幕（${subtitleLyrics!.format.toUpperCase()}）`
            : kind === "video" ? "没有同名 .srt / .vtt / .lrc 字幕" : "音频字幕请在音乐库浮动播放器查看";
    }

    function releaseSubtitle(): void {
        subtitleLyrics = null;
        subtitleTrack = null;
        if (subtitleUrl) {
            try {
                URL.revokeObjectURL(subtitleUrl);
            } catch {
                // 忽略
            }
            subtitleUrl = "";
        }
        syncSubtitleButton();
    }

    async function loadSubtitle(media: HTMLVideoElement, target: string, loadSeq: number): Promise<void> {
        let loaded: LoadedLyrics | null = null;
        try {
            loaded = await loadLyricsForAudio(target);
        } catch {
            loaded = null;
        }
        if (loadSeq !== loadEpoch || !loaded?.lines.length || kind !== "video") return;
        subtitleLyrics = loaded;
        const vtt = lyricsToVtt(loaded.lines, Number.isFinite(media.duration) ? media.duration : 0);
        subtitleUrl = URL.createObjectURL(new Blob([vtt], {type: "text/vtt"}));
        const trackEl = document.createElement("track");
        trackEl.kind = "subtitles";
        trackEl.label = loaded.format.toUpperCase();
        trackEl.srclang = "zh";
        trackEl.default = true;
        trackEl.src = subtitleUrl;
        media.appendChild(trackEl);
        const applyMode = () => {
            const track = trackEl.track;
            if (!track) return;
            subtitleTrack = track;
            track.mode = subtitleOn ? "showing" : "hidden";
            syncSubtitleButton();
        };
        applyMode();
        trackEl.addEventListener("load", applyMode);
        syncSubtitleButton();
    }

    function toggleSubtitle(): void {
        if (!subtitleLyrics?.lines.length) {
            showMessage(kind === "video" ? "没有同名 .srt / .vtt / .lrc 字幕" : "音频歌词请用右下角浮动播放器的「词」按钮", 3000, "info");
            return;
        }
        subtitleOn = !subtitleOn;
        if (subtitleTrack) subtitleTrack.mode = subtitleOn ? "showing" : "hidden";
        syncSubtitleButton();
    }

    // ---- 同目录切换 ----
    async function loadSiblings(target: string): Promise<void> {
        siblings = [];
        siblingIndex = -1;
        try {
            const dir = dirname(target);
            const entries = await readDir(dir);
            const list: string[] = [];
            for (const entry of entries) {
                const full = joinPath(dir, entry.name);
                // 视频与音频混在同目录时一起排,便于连续播放
                if (!entry.isDir && isMediaFile(full)) list.push(full);
            }
            list.sort((a, b) => basename(a).localeCompare(basename(b)));
            siblings = list;
            siblingIndex = list.indexOf(target);
        } catch {
            // 目录不可读时禁用切换按钮
        }
        dom.prevBtn.disabled = siblings.length === 0 || siblingIndex <= 0;
        dom.nextBtn.disabled = siblings.length === 0 || siblingIndex < 0 || siblingIndex >= siblings.length - 1;
        updateInfo();
    }

    function goto(index: number): void {
        const target = siblings[index];
        if (!target) return;
        // 若目标已在其他 Tab 打开,聚焦该 Tab
        const opened = plugin.getOpenedTab()[MEDIA_TAB_TYPE] || [];
        const existing = opened.find((c: any) => c?.data?.path === target);
        if (existing) {
            const t = (existing as any).parent;
            if (t?.headElement) {
                (t.headElement as HTMLElement).click();
                return;
            }
        }
        load(target);
    }

    // ---- 加载媒体 ----
    async function load(target: string): Promise<void> {
        const loadSeq = ++loadEpoch;
        path = target;
        kind = getMediaKind(target) || "video";
        tab._path = target;
        tab.data.path = target;
        // 反向链接面板跟随当前文件
        tab._backlink?.setTarget(target);
        try {
            tab.parent?.updateTitle?.(basename(target));
        } catch {
            // 忽略标题更新失败
        }
        dom.pathLabel.textContent = target;
        dom.pathLabel.title = target;
        dom.stage.innerHTML = `<div class="syfe-media__hint">加载中...(大文件可能需要几秒)</div>`;
        byteLength = 0;
        updateInfo();
        void loadSiblings(target);
        // 时间戳标记随文件切换(异步读存储,不挡加载)
        marks = [];
        renderMarks();
        void loadMarks(plugin, target).then(list => {
            if (loadSeq !== loadEpoch) return;
            marks = list;
            renderMarks();
        });

        // 先释放上一个文件,避免多个大文件同时驻留内存
        releaseObjectUrl(tab);
        subtitleOn = true;
        releaseSubtitle();

        let buf: ArrayBuffer;
        try {
            buf = await readBinaryFile(target);
        } catch (e) {
            if (loadSeq !== loadEpoch) return;
            dom.stage.innerHTML = `
                <div class="syfe-media__error">
                    <div>读取失败: ${escapeHTML(String(e))}</div>
                    <button class="b3-button b3-button--outline" data-retry>重试</button>
                </div>`;
            dom.stage.querySelector("[data-retry]")?.addEventListener("click", () => load(target));
            return;
        }
        if (loadSeq !== loadEpoch) return;

        if (tab._objectUrl) {
            try {
                URL.revokeObjectURL(tab._objectUrl);
            } catch {
                // 忽略
            }
        }
        const blob = new Blob([buf], {type: getMediaMime(target)});
        const url = URL.createObjectURL(blob);
        tab._objectUrl = url;
        byteLength = buf.byteLength;
        // 换文件后旧 A/B 点不再有意义
        loopA = null;
        loopB = null;
        abLoop = false;

        const media: HTMLMediaElement = document.createElement(kind === "audio" ? "audio" : "video");
        media.className = "syfe-media__el";
        media.controls = true;
        media.preload = "metadata";
        media.playbackRate = PLAYBACK_RATES[rateIndex] ?? 1;
        if (kind === "video") {
            (media as HTMLVideoElement).playsInline = true;
        }
        media.addEventListener("loadedmetadata", () => {
            if (loadSeq !== loadEpoch) return;
            updateInfo();
        });
        media.addEventListener("error", () => {
            if (loadSeq !== loadEpoch) return;
            dom.stage.innerHTML = `
                <div class="syfe-media__error">
                    <div>无法播放该文件,浏览器不支持此编码格式(如 H.265/HEVC 或部分 AVI/FLV)</div>
                    <button class="b3-button b3-button--outline" data-external>用系统默认应用打开</button>
                </div>`;
            dom.stage.querySelector("[data-external]")?.addEventListener("click", () => {
                void openExternal(target);
            });
        });
        // A-B 区间循环:播到 B 点跳回 A 点。用 timeupdate 而不是 timeupdate+requestAnimationFrame,
        // 通常误差 < 250ms,对听写/跟读足够;不打断用户拖动进度条。
        media.addEventListener("timeupdate", () => {
            if (!abLoop || loopA === null || loopB === null || loopB <= loopA) return;
            // 暂停时允许用户拖到 B 点之后查看,只有播放中才回跳
            if (media.paused) return;
            if (media.currentTime >= loopB) {
                try {
                    media.currentTime = loopA;
                } catch {
                    // 元数据未就绪,下一帧再试
                }
            }
        });

        // 链接带来的时间点(思源文档里点 ?t= 的链接):元数据就绪后跳过去并播放
        const pendingRef = peekPendingRef(target);
        if (pendingRef?.t !== undefined) {
            consumePendingRef(target);
            const t0 = pendingRef.t as number;
            const end0 = pendingRef.end;
            media.addEventListener("loadedmetadata", () => {
                if (loadSeq !== loadEpoch) return;
                if (end0 !== undefined && end0 > t0) {
                    loopA = t0;
                    loopB = end0;
                    abLoop = pendingRef.loop === true;
                }
                seekTo(t0, true);
                syncToolbar();
                showMessage(
                    end0 !== undefined && end0 > t0
                        ? `${pendingRef.loop ? "A-B 循环" : "已跳转到"} ${formatDuration(t0)} – ${formatDuration(end0)}`
                        : `已跳转到 ${formatDuration(t0)}`,
                    2500, "info",
                );
            }, {once: true});
        }

        media.src = url;
        dom.stage.innerHTML = "";
        if (kind === "audio") {
            const card = document.createElement("div");
            card.className = "syfe-media__audio-card";
            card.innerHTML = `
                <div class="syfe-media__audio-icon"><svg><use xlink:href="#iconRecord"></use></svg></div>
                <div class="syfe-media__audio-name" title="${escapeHTML(basename(target))}">${escapeHTML(basename(target))}</div>`;
            card.appendChild(media);
            dom.stage.appendChild(card);
        } else {
            dom.stage.appendChild(media);
            void loadSubtitle(media as HTMLVideoElement, target, loadSeq);
        }
        updateInfo();
        syncToolbar();
        refreshHotkeyTitles();
    }

    // 用系统默认应用打开(浏览器解码失败时的兜底)
    async function openExternal(target: string): Promise<void> {
        try {
            await openTreeFileWithExternalApp(target);
        } catch (e) {
            showMessage(`打开失败: ${e}`, 3000, "error");
        }
    }

    function cycleRate(): void {
        const media = currentMedia();
        if (!media) return;
        rateIndex = (rateIndex + 1) % PLAYBACK_RATES.length;
        media.playbackRate = PLAYBACK_RATES[rateIndex];
        syncToolbar();
    }

    function toggleLoop(): void {
        const media = currentMedia();
        if (!media) return;
        media.loop = !media.loop;
        syncToolbar();
    }

    function setLoopA(): void {
        const media = currentMedia();
        if (!media) return;
        loopA = media.currentTime;
        if (loopB !== null && loopB <= loopA) {
            loopB = null;
            abLoop = false;
            showMessage("A 点已超过 B 点，已清除 B 点", 3000, "info");
        }
        syncToolbar();
    }

    function setLoopB(): void {
        const media = currentMedia();
        if (!media) return;
        if (loopA !== null && media.currentTime <= loopA) {
            showMessage("B 点需要晚于 A 点", 3000, "error");
            return;
        }
        loopB = media.currentTime;
        syncToolbar();
    }

    function toggleAbLoop(): void {
        const media = currentMedia();
        if (!media || loopA === null || loopB === null) {
            showMessage("先设 A 点和 B 点", 3000, "info");
            return;
        }
        abLoop = !abLoop;
        if (abLoop && media.currentTime < loopA) media.currentTime = loopA;
        syncToolbar();
        showMessage(abLoop ? `A-B 循环：${formatDuration(loopA)} – ${formatDuration(loopB)}` : "已关闭 A-B 循环", 2500, "info");
    }

    function clearAbLoop(): void {
        loopA = null;
        loopB = null;
        abLoop = false;
        syncToolbar();
    }

    function togglePip(): void {
        const media = currentMedia() as HTMLVideoElement | null;
        if (!media || kind !== "video") return;
        const anyDoc = document as any;
        if (document.pictureInPictureElement) {
            void anyDoc.exitPictureInPicture?.();
            return;
        }
        if (!anyDoc.pictureInPictureEnabled || typeof media.requestPictureInPicture !== "function") {
            showMessage("当前环境不支持画中画", 3000, "info");
            return;
        }
        media.requestPictureInPicture().catch(() => showMessage("画中画启动失败", 3000, "error"));
    }

    function toggleFullscreen(): void {
        const media = currentMedia() as HTMLVideoElement | null;
        if (!media) return;
        if (document.fullscreenElement) {
            void document.exitFullscreen?.();
            return;
        }
        const req = (media as any).requestFullscreen || (media as any).webkitRequestFullscreen;
        if (typeof req !== "function") {
            showMessage("当前环境不支持全屏", 3000, "info");
            return;
        }
        req.call(media).catch(() => showMessage("全屏启动失败", 3000, "error"));
    }

    function seek(delta: number): void {
        const media = currentMedia();
        if (!media || !isFinite(media.duration)) return;
        media.currentTime = Math.min(Math.max(media.currentTime + delta, 0), media.duration);
    }

    function changeVolume(delta: number): void {
        const media = currentMedia();
        if (!media) return;
        media.volume = Math.min(Math.max(media.volume + delta, 0), 1);
    }

    function toggleMute(): void {
        const media = currentMedia();
        if (!media) return;
        media.muted = !media.muted;
    }

    function togglePlay(): void {
        const media = currentMedia();
        if (!media) return;
        if (media.paused) {
            media.play().catch(() => showMessage("播放失败", 3000, "error"));
        } else {
            media.pause();
        }
    }

    // 另存为(触发浏览器下载)
    function saveAs(): void {
        if (!tab._objectUrl) {
            showMessage("媒体尚未加载完成", 2000, "info");
            return;
        }
        const a = document.createElement("a");
        a.href = tab._objectUrl;
        a.download = basename(path);
        document.body.appendChild(a);
        a.click();
        a.remove();
    }

    // 复制链接(与文件树/最近使用面板一致,思源可点击打开)
    // 虚拟路径(gitee:// 等)原样复制;本地文件交给 toFileLink 还原成系统绝对路径
    async function copyLink(): Promise<void> {
        const ok = await copyText(toPasteableUrl(path) || path);
        showMessage(ok ? "已复制文件链接" : "复制失败", 2000, ok ? "info" : "error");
    }

    // ---- 时间戳标记 ----
    // 给当前时间点打点、写标签;点击跳回去播放;复制成 Markdown 链接粘进思源,
    // 在思源里点链接会打开本文件并从这个时间点开始播(见 utils/file-ref.ts 的 ?t=)
    let marks: MediaMark[] = [];

    function marksRow(m: MediaMark): HTMLElement {
        const row = document.createElement("div");
        row.className = "syfe-media__mark";
        row.dataset.t = String(m.t);
        row.innerHTML =
            `<button class="b3-button b3-button--text syfe-media__marktime" data-act="goto" title="跳到这里并播放">${formatDuration(m.t)}</button>` +
            `<span class="syfe-media__marklabel${m.label ? "" : " syfe-media__marklabel--empty"}" data-act="edit" ` +
            `title="双击改标签">${m.label ? escapeHTML(m.label) : "(未命名)"}</span>` +
            `<button class="b3-button b3-button--text" data-act="copy" title="复制这个时间点的 Markdown 链接">⧉</button>` +
            `<button class="b3-button b3-button--text" data-act="del" title="删除这个时间戳">×</button>`;
        return row;
    }

    function renderMarks(): void {
        if (marks.length === 0) {
            dom.marksEl.innerHTML = "";
            dom.marksEl.style.display = "none";
            return;
        }
        dom.marksEl.style.display = "";
        dom.marksEl.innerHTML = `<div class="syfe-media__markstitle">时间戳 (${marks.length})</div>`;
        for (const m of marks) dom.marksEl.appendChild(marksRow(m));
    }

    const findMark = (t: number): MediaMark | undefined =>
        marks.find(m => Math.abs(m.t - t) < 0.05);

    async function addMarkAt(t: number): Promise<void> {
        const media = currentMedia();
        if (!media) return;
        const at = isFinite(media.duration) ? Math.min(t, media.duration) : t;
        marks = await upsertMark(plugin, path, {t: at, label: ""});
        renderMarks();
        // 打完点直接进入标签编辑,省一步
        const row = Array.from(dom.marksEl.querySelectorAll<HTMLElement>(".syfe-media__mark"))
            .find(el => Math.abs(Number(el.dataset.t) - at) < 0.05);
        if (row) startEditLabel(row, at);
    }

    function startEditLabel(row: HTMLElement, t: number): void {
        const span = row.querySelector(".syfe-media__marklabel") as HTMLElement | null;
        if (!span) return;
        const input = document.createElement("input");
        input.className = "b3-text-field syfe-media__markinput";
        input.value = findMark(t)?.label || "";
        input.placeholder = "标签(可留空)";
        span.replaceWith(input);
        input.focus();
        input.select();
        let done = false;
        const commit = () => {
            if (done) return;
            done = true;
            const v = input.value.trim();
            void saveMarks(plugin, path, marks.map(m => Math.abs(m.t - t) < 0.05 ? {t: m.t, label: v} : m))
                .then(list => {
                    marks = list;
                    renderMarks();
                });
        };
        input.addEventListener("keydown", (e: KeyboardEvent) => {
            e.stopPropagation();   // 别让播放器快捷键(空格/K 等)吃掉输入
            if (e.key === "Enter") {
                e.preventDefault();
                commit();
            } else if (e.key === "Escape") {
                e.preventDefault();
                done = true;
                renderMarks();
            }
        });
        input.addEventListener("blur", commit);
    }

    /** 跳到时间点;play=true 时顺带开始播放 */
    function seekTo(t: number, play: boolean): void {
        const media = currentMedia();
        if (!media) return;
        const target = Math.max(0, isFinite(media.duration) ? Math.min(t, media.duration) : t);
        try {
            media.currentTime = target;
        } catch {
            // 元数据没加载完时赋值会抛,交给调用方等 loadedmetadata
            return;
        }
        if (play) {
            void media.play().catch(() => showMessage("播放失败", 3000, "error"));
        }
    }

    /** 应用链接带来的时间点(可能元数据还没加载完) */
    function applyRefT(ref: FileRef): void {
        if (!ref || ref.t === undefined) return;
        const media = currentMedia();
        if (!media) return;
        const t = ref.t as number;
        const end = ref.end !== undefined && ref.end > t ? ref.end : undefined;
        const go = () => {
            if (end !== undefined) {
                loopA = t;
                loopB = end;
                abLoop = ref.loop === true;
                syncToolbar();
            }
            seekTo(t, true);
            showMessage(
                end !== undefined
                    ? `${ref.loop ? "A-B 循环" : "已跳转到"} ${formatDuration(t)} – ${formatDuration(end)}`
                    : `已跳转到 ${formatDuration(t)}`,
                2500, "info",
            );
        };
        if (media.readyState >= 1) go();
        else media.addEventListener("loadedmetadata", go, {once: true});
    }

    async function copyMarkLink(m: MediaMark): Promise<void> {
        const base = basename(path);
        const label = m.label ? `${base} ${formatDuration(m.t)} ${m.label}` : `${base} ${formatDuration(m.t)}`;
        const md = buildFileRefMd({path, t: m.t, label});
        const ok = await copyText(md);
        showMessage(
            ok ? "时间戳链接已复制,粘贴到思源文档点击可跳转播放" : "复制失败",
            3000, ok ? "info" : "error",
        );
    }

    // 把当前时间戳的 Markdown 链接插入可见笔记页签的光标处(分屏记笔记主力流程)。
    // 不抢焦点:插入后继续看视频,可连续 Shift+K 采集。没有可编辑的笔记页签
    // (没开 / 只读模式)时退化为复制到剪贴板。
    async function insertTimestampToNote(): Promise<void> {
        const media = currentMedia();
        if (!media) {
            showMessage("媒体尚未加载", 2000, "info");
            return;
        }
        const t = media.currentTime || 0;
        const label = `${basename(path)} ${formatDuration(t)}`;
        const md = buildFileRefMd({path, t, label});
        if (insertMarkdownIntoVisibleTab(plugin, md)) {
            showMessage(`已插入时间戳 ${formatDuration(t)}`, 2000, "info");
            return;
        }
        const ok = await copyText(md);
        showMessage(
            ok ? "当前没有可编辑的笔记页签,时间戳链接已复制" : "复制失败",
            3000, ok ? "info" : "error",
        );
    }

    const onMarksClick = (e: MouseEvent) => {
        const el = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        if (!el || el.dataset.act === "edit") return;   // 标签靠双击编辑
        const row = el.closest(".syfe-media__mark") as HTMLElement | null;
        const t = Number(row?.dataset.t);
        if (!isFinite(t)) return;
        switch (el.dataset.act) {
            case "goto":
                seekTo(t, true);
                break;
            case "copy":
                void copyMarkLink(findMark(t) || {t, label: ""});
                break;
            case "del":
                void removeMark(plugin, path, t).then(list => {
                    marks = list;
                    renderMarks();
                });
                break;
        }
    };

    const onMarksDblClick = (e: MouseEvent) => {
        const span = (e.target as HTMLElement).closest("[data-act='edit']") as HTMLElement | null;
        if (!span) return;
        const row = span.closest(".syfe-media__mark") as HTMLElement | null;
        const t = Number(row?.dataset.t);
        if (!isFinite(t) || !row) return;
        startEditLabel(row, t);
    };

    // ---- 交互:工具栏 ----
    const onToolbarClick = (e: MouseEvent) => {
        const el = (e.target as HTMLElement).closest("[data-action]") as HTMLElement | null;
        if (!el) return;
        switch (el.dataset.action) {
            case "prev":
                if (siblingIndex > 0) goto(siblingIndex - 1);
                break;
            case "next":
                if (siblingIndex >= 0 && siblingIndex < siblings.length - 1) goto(siblingIndex + 1);
                break;
            case "rate":
                cycleRate();
                break;
            case "loop":
                toggleLoop();
                break;
            case "subtitle":
                toggleSubtitle();
                break;
            case "loop-a":
                setLoopA();
                break;
            case "loop-b":
                setLoopB();
                break;
            case "ab-loop":
                toggleAbLoop();
                break;
            case "ab-clear":
                clearAbLoop();
                break;
            case "pip":
                togglePip();
                break;
            case "fullscreen":
                toggleFullscreen();
                break;
            case "copy":
                void copyLink();
                break;
            case "mark":
                void addMarkAt(currentMedia()?.currentTime ?? 0);
                break;
            case "note":
                void insertTimestampToNote();
                break;
            case "save":
                saveAs();
                break;
        }
    };

    // ---- 交互:键盘 ----
    // 与图片 Tab 同款:监听挂在 window capture 上,多个 Tab 同时打开时只有可见的那个响应。
    // 用 capture 是为了抢在 Monaco / Vditor / 播放器原生快捷键之前:播放器聚焦时
    // Chromium 原生 k=暂停,必须先拦下来改成打点。
    const isActive = () => dom.root.isConnected && dom.root.offsetParent !== null;

    const onKeyDown = (e: KeyboardEvent) => {
        if (!isActive()) return;
        if (e.isComposing) return; // 中文输入法组字过程不抢键
        const active = document.activeElement as HTMLElement | null;
        // Monaco 聚焦时 activeElement 是它的隐藏 textarea,算编辑器不算文本框
        const monacoEl = active?.closest?.(".monaco-editor") as HTMLElement | null;
        const inTextField = !!(active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) && !monacoEl;
        const inEditor = !!(active?.isContentEditable || monacoEl);
        // 时间戳快捷键(设置面板可自定义;输入框里完全不接管):
        // 带修饰键的组合不产生文本,在笔记编辑器里也接管;
        // 纯字母裸键在编辑器里让位给打字,其余位置照常触发
        if (!inTextField) {
            const {mark, insert} = hotkeyOf();
            let action: "mark" | "insert" | null = null;
            let def: HotkeyDef | null = null;
            if (insert && hotkeyMatches(e, insert)) {
                action = "insert";
                def = insert;
            } else if (mark && hotkeyMatches(e, mark)) {
                action = "mark";
                def = mark;
            }
            if (action && def) {
                const hasMods = def.ctrl || def.alt || def.shift || def.meta;
                if (hasMods || !inEditor) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (action === "insert") {
                        void insertTimestampToNote();
                    } else {
                        void addMarkAt(currentMedia()?.currentTime ?? 0);
                    }
                    return;
                }
            }
        }
        if (inTextField) return;
        if (monacoEl) return;
        if (active?.closest?.(".syfe-media__stage")) return; // 播放器原生控制(空格/方向键)
        switch (e.key) {
            case " ":
                e.preventDefault();
                togglePlay();
                break;
            case "ArrowLeft":
                e.preventDefault();
                seek(-SEEK_STEP);
                break;
            case "ArrowRight":
                e.preventDefault();
                seek(SEEK_STEP);
                break;
            case "ArrowUp":
                e.preventDefault();
                changeVolume(0.1);
                break;
            case "ArrowDown":
                e.preventDefault();
                changeVolume(-0.1);
                break;
            case "m":
            case "M":
                toggleMute();
                break;
            case "f":
            case "F":
                toggleFullscreen();
                break;
            case "p":
            case "P":
                togglePip();
                break;
            case ",":
            case "<":
                if (siblingIndex > 0) goto(siblingIndex - 1);
                break;
            case ".":
            case ">":
                if (siblingIndex >= 0 && siblingIndex < siblings.length - 1) goto(siblingIndex + 1);
                break;
            default:
                return;
        }
    };

    dom.toolbar.addEventListener("click", onToolbarClick);
    dom.marksEl.addEventListener("click", onMarksClick);
    dom.marksEl.addEventListener("dblclick", onMarksDblClick);
    window.addEventListener("keydown", onKeyDown, true);
    refreshHotkeyTitles();
    // 供外部(思源正文里点时间戳链接)让已开的页签跳到指定时间
    tab._applyFileRef = (ref: FileRef) => applyRefT(ref);

    return {
        load,
        dispose() {
            window.removeEventListener("keydown", onKeyDown, true);
            dom.toolbar.removeEventListener("click", onToolbarClick);
            dom.marksEl.removeEventListener("click", onMarksClick);
            dom.marksEl.removeEventListener("dblclick", onMarksDblClick);
            releaseSubtitle();
        },
    };
}
