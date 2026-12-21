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
import {readBinaryFile, readDir, readTextFile, writeFile} from "../api/file";
import {createBacklinkPanel, BacklinkPanel} from "../components/backlink-panel";
import {openAudioTranscribeDialog} from "../components/audio-transcribe-dialog";
import {openAudioToolsDialog} from "../components/audio-tools-dialog";
import {openAudioRecordingPanelDialog} from "../components/audio-recording-panel-dialog";
import {openAudioTranscribeQueueDialog} from "../components/audio-transcribe-queue-dialog";
import {openMarkerSearchDialog} from "../components/marker-search-dialog";
import {openAudioChapterDialog} from "../components/audio-chapter-dialog";
import {copyText} from "../components/file-tree";
import {toPasteableUrl} from "../utils/system-path";
import {buildFileRefMd, consumePendingRef, peekPendingRef, type FileRef} from "../utils/file-ref";
import {
    loadMarks,
    saveMarks,
    updateMarks,
    removeMark,
    addMark,
    updateMark,
    applyGeneratedChapters,
    cycleMarkerColor,
    chapters,
    nextChapterTime,
    previousChapterTime,
    activeMarkerIndex,
    markerRows,
    defaultMarkerLabel,
    formatMarkerTime,
    formatChapterList,
    formatCueSheet,
    formatChapterOutline,
    MARKER_KIND,
    type MediaMark,
    type MarkerKind,
} from "../utils/media-marks";
import {activeLyricIndex, LoadedLyrics, loadLyricsForAudio, lyricsToVtt} from "../utils/lyrics";
import {forgetPlaybackPosition, loadPlaybackPosition, rememberPlaybackPosition} from "../utils/media-sidecar";
import {parseAudioMetadata} from "../utils/audio-metadata";
import {extractWaveformPeaks, sharedWaveformCache, waveformContentKey} from "../utils/audio-waveform";
import {MediaWaveformView, type WaveformMarkOverlay} from "../utils/media-waveform-view";
import {VoiceBoostController} from "../utils/audio-voice-boost";
import {parseKeyframes} from "../utils/media-keyframes";
import {copyVideoFrameToClipboard, saveVideoFrameAsAsset} from "../utils/media-screenshot";
import {
    applyTimestampOffset,
    buildMediaTimestampLink,
    formatMediaClock,
    renderScreenshotEmbedTemplate,
    renderScreenshotTemplate,
    renderTimestampTemplate,
} from "../utils/media-note-templates";
import {insertTimestampIntoMediaQueue} from "../utils/media-timestamp-queue";
import {
    adoptMediaOnClose,
    floatMediaElement,
    hasFloatingForTab,
    hideFloatingController,
    isMediaFloated,
    isOwnedByFloating,
    releaseFloatingForTab,
    returnFloatingForTab,
    showFloatingController,
    consumeFloatingResume,
    type FloatingOwner,
} from "./media-floating";
import {
    loadMediaPrefs,
    effectiveMediaLanguage,
    nextOrientation,
    nextVideoRatio,
    saveMediaPrefs,
    MEDIA_SHORTCUT_DEFS,
    type MediaPrefs,
    type MediaShortcutAction,
} from "../utils/media-prefs";
import {openTreeFileWithExternalApp} from "../utils/external-app";
import {wantsSplitOpen, pickTabOutsideActiveWnd, findReusableTabs, shouldOpenNewTab} from "./split-open";
import {beginPreviewTab, promotePreviewTab} from "./preview-tab";
// 分屏记笔记:把当前时间戳链接插进可见的 Markdown 页签光标处(快捷键可在设置里改)
import {insertMarkdownIntoVisibleTab, getVisibleMarkdownContent, replaceVisibleMarkdown} from "./markdown-tab";
// 自定义快捷键组合的解析与匹配
import {parseHotkey, hotkeyMatches, formatHotkey, HotkeyDef} from "../utils/hotkey";
// 快捷键默认值的单一定义源(DEFAULT_CONFIG)
import {DEFAULT_CONFIG} from "../types";

// 命令/脚本用:获取当前可见的媒体页签路径(audioOnly=true 时仅返回音频页签)
export function getActiveMediaPath(plugin: IPluginForMediaTab, audioOnly = false): string {
    const opened = plugin.getOpenedTab?.()[MEDIA_TAB_TYPE] || [];
    for (const inst of opened) {
        const el = inst?.element as HTMLElement | undefined;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        const path = el.dataset.syfePath || inst?.data?.path || "";
        if (!path) continue;
        if (audioOnly && getMediaKind(path) !== "audio") continue;
        return path;
    }
    const visible = Array.from(document.querySelectorAll<HTMLElement>(".syfe-media-tab"))
        .find(el => el.offsetParent !== null);
    const path = visible?.dataset.syfePath || "";
    if (audioOnly && path && getMediaKind(path) !== "audio") return "";
    return path;
}

// 命令/脚本用:找到当前可见的媒体页签实例
function getActiveMediaTabInstance(plugin: IPluginForMediaTab): MediaTabInstance | null {
    const opened = plugin.getOpenedTab?.()[MEDIA_TAB_TYPE] || [];
    for (const inst of opened as MediaTabInstance[]) {
        const el = inst?.element;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        return inst;
    }
    return null;
}

/** 命令/脚本用:对当前媒体页签执行动作（播放/步进/截图/队列/倍速等） */
export function runActiveMediaAction(plugin: IPluginForMediaTab, action: string, arg?: any): any {
    const inst = getActiveMediaTabInstance(plugin);
    if (!inst?._mediaActions) return false;
    try {
        return inst._mediaActions.run(action, arg);
    } catch {
        return false;
    }
}

/** 测试/诊断用:读取当前媒体页签的播放器内部状态 */
export function getActiveMediaState(plugin: IPluginForMediaTab): Record<string, any> | null {
    const inst = getActiveMediaTabInstance(plugin);
    if (!inst?._mediaActions) return null;
    return inst._mediaActions.state?.() || null;
}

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
    openAudioFileInfo?(path?: string): string;
    openAudioDiagnostics?(): any;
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
    _floatOwned?: boolean; // 当前 media 已移入悬浮播放器
    _adoptForFloating?: () => boolean; // 关闭页签时若正在播放则交给悬浮播放器继续
    _mediaActions?: {run(action: string, arg?: any): any; state?(): Record<string, any>};
}

// 可选倍速(循环切换)
const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 5, 10];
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
export function openMediaTab(plugin: IPluginForMediaTab, path: string, opts?: { position?: "right" | "bottom"; preview?: boolean; forceNewTab?: boolean; forceSameTab?: boolean }): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[MEDIA_TAB_TYPE] || [];
    const matches = findReusableTabs(opened, path, opts);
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
        openNewTab: shouldOpenNewTab(plugin, opts),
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
            // 播放中关闭页签：节点交给悬浮播放器继续播放，跳过 blob URL 释放
            let adopted = false;
            try {
                adopted = this._adoptForFloating?.() === true;
            } catch {
                adopted = false;
            }
            this._adoptForFloating = undefined;
            this._floatOwned = false;
            this._disposables?.forEach(d => {
                try {
                    d();
                } catch {
                    // 忽略
                }
            });
            this._disposables = [];
            if (!adopted) releaseObjectUrl(this);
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
    floatBtn: HTMLButtonElement;
    stepBackBtn: HTMLButtonElement;
    stepModeBtn: HTMLButtonElement;
    stepFwdBtn: HTMLButtonElement;
    screenshotBtn: HTMLButtonElement;
    copyFrameBtn: HTMLButtonElement;
    queueBtn: HTMLButtonElement;
    ratioBtn: HTMLButtonElement;
    orientBtn: HTMLButtonElement;
    infoLabel: HTMLElement;
    viewport: HTMLElement;
    stage: HTMLElement;
    lyricsEl: HTMLElement;
    prevBtn: HTMLButtonElement;
    nextBtn: HTMLButtonElement;
    marksEl: HTMLElement;
    markAddBtn: HTMLButtonElement;
    noteBtn: HTMLButtonElement;
    transcribeBtn: HTMLButtonElement;
    editTranscriptBtn: HTMLButtonElement;
    audioToolsBtn: HTMLButtonElement;
    audioQueueBtn: HTMLButtonElement;
    waveformBtn: HTMLButtonElement;
    zoomInBtn: HTMLButtonElement;
    zoomOutBtn: HTMLButtonElement;
    zoomResetBtn: HTMLButtonElement;
    selFocusBtn: HTMLButtonElement;
    selLoopBtn: HTMLButtonElement;
    selClearBtn: HTMLButtonElement;
    voiceBoostBtn: HTMLButtonElement;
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
                <button class="b3-button b3-button--text" data-action="waveform" title="显示/隐藏音频波形，点击或拖动波形定位">波形</button>
                <button class="b3-button b3-button--text" data-action="zoom-out" title="缩小波形视图（波形上滚轮向下 / - 键）" disabled>缩小</button>
                <button class="b3-button b3-button--text" data-action="zoom-in" title="放大波形视图（波形上滚轮向上 / + 键）" disabled>放大</button>
                <button class="b3-button b3-button--text" data-action="zoom-reset" title="重置波形缩放（0 键）" disabled>重置缩放</button>
                <button class="b3-button b3-button--text" data-action="sel-focus" title="缩放并聚焦到当前选区（F 键）" disabled>聚焦选区</button>
                <button class="b3-button b3-button--text" data-action="sel-loop" title="把波形选区设为 A-B 循环区间" disabled>选区→A-B</button>
                <button class="b3-button b3-button--text" data-action="sel-clear" title="清除波形选区（Esc 键）" disabled>清除选区</button>
                <button class="b3-button b3-button--text" data-action="voiceboost" title="语音增强：80Hz 高通滤波 + 动态压缩（仅音频）">语音增强</button>
                <button class="b3-button b3-button--text" data-action="subtitle" title="同名 .srt/.vtt/.lrc/.ass 字幕" disabled>字幕</button>
                <span class="syfe-media__sep"></span>
                <button class="b3-button b3-button--text" data-action="loop-a" title="把当前时间设为 A 点">A</button>
                <button class="b3-button b3-button--text" data-action="loop-b" title="把当前时间设为 B 点">B</button>
                <button class="b3-button b3-button--text" data-action="ab-loop" title="A-B 区间循环" disabled>A-B</button>
                <button class="b3-button b3-button--text" data-action="ab-clear" title="清除 A-B 区间" disabled>×</button>
                <button class="b3-button b3-button--text" data-action="step-back" title="后退一步（←）">«</button>
                <button class="b3-button b3-button--text" data-action="step-mode" title="切换跳转步长：帧 / 关键帧 / 5 秒（Shift+←/→）">5秒</button>
                <button class="b3-button b3-button--text" data-action="step-fwd" title="前进一步（→）">»</button>
                <button class="b3-button b3-button--text" data-action="pip" title="画中画 (P)">画中画</button>
                <button class="b3-button b3-button--text" data-action="fullscreen" title="全屏 (F)">全屏</button>
                <button class="b3-button b3-button--text" data-action="float" title="悬浮播放（切换/关闭页签不中断）">悬浮</button>
                <button class="b3-button b3-button--text" data-action="ratio" title="视频画面比例（自动 / 4:3 / 16:9）">比例:自动</button>
                <button class="b3-button b3-button--text" data-action="orient" title="视频画面方向（横屏 / 竖屏）">横屏</button>
                <span class="syfe-media__sep"></span>
                <button class="b3-button b3-button--text" data-action="copy" title="复制文件链接 (file://)">复制链接</button>
                <button class="b3-button b3-button--text syfe-media__mark-add" data-action="mark">+ 时间戳</button>
                <button class="b3-button b3-button--text" data-action="bookmark" title="在当前时间添加书签">+ 书签</button>
                <button class="b3-button b3-button--text" data-action="chapter" title="在当前时间添加章节边界">+ 章节</button>
                <button class="b3-button b3-button--text" data-action="prev-chapter" title="跳到上一章">上一章</button>
                <button class="b3-button b3-button--text" data-action="next-chapter" title="跳到下一章">下一章</button>
                <button class="b3-button b3-button--text" data-action="marker-search" title="跨录音搜索所有书签与章节">标记搜索</button>
                <button class="b3-button b3-button--text" data-action="ai-chapters" title="根据带时间戳转写调用默认对话模型生成章节">AI 章节</button>
                <button class="b3-button b3-button--text" data-action="note">插入笔记</button>
                <button class="b3-button b3-button--text" data-action="queue" title="把当前时间按顺序插入媒体嵌入行下方的时间戳队列">+ 队列</button>
                <button class="b3-button b3-button--text" data-action="screenshot" title="保存当前视频帧为图片并插入笔记（无笔记时复制 Markdown）">截图</button>
                <button class="b3-button b3-button--text" data-action="copyframe" title="复制当前视频帧到剪贴板">复制帧</button>
                <button class="b3-button b3-button--text" data-action="transcribe" title="调用音频转写服务生成文字/字幕/摘要">转写</button>
                <button class="b3-button b3-button--text" data-action="edittranscript" title="编辑已有转写：逐段修改、拆分/合并、说话人重命名、试听与回写">编辑转写</button>
                <button class="b3-button b3-button--text" data-action="audiotools" title="切分音频、转换 WAV、清理噪声">音频工具</button>
                <button class="b3-button b3-button--text" data-action="fileinfo" title="查看当前音频容器/编码/时长/采样率/码率信息">文件信息</button>
                <button class="b3-button b3-button--text" data-action="diagnostics" title="查看音频能力、设备与清理上限诊断报告">诊断</button>
                <button class="b3-button b3-button--text" data-action="recordingpanel" title="查看当前录音的侧车摘要、参与者与转写信息">录音面板</button>
<button class="b3-button b3-button--text" data-action="transcribequeue" title="查看并运行批量录音转写队列">转写队列</button>
                <button class="b3-button b3-button--text" data-action="save" title="另存为">另存为</button>
                <span class="syfe-media__info"></span>
            </div>
            <div class="syfe-media__marks"></div>
            <div class="syfe-media__backlink"></div>
            <div class="syfe-media__viewport">
                <div class="syfe-media__stage"><div class="syfe-media__hint">加载中...</div></div>
            </div>
            <div class="syfe-media__lyrics" style="display:none"></div>
        </div>`;

    return {
        root: container.querySelector(".syfe-media") as HTMLElement,
        pathLabel: container.querySelector(".syfe-media__pathtext") as HTMLElement,
        toolbar: container.querySelector(".syfe-media__toolbar") as HTMLElement,
        rateBtn: container.querySelector('[data-action="rate"]') as HTMLButtonElement,
        loopBtn: container.querySelector('[data-action="loop"]') as HTMLButtonElement,
        waveformBtn: container.querySelector('[data-action="waveform"]') as HTMLButtonElement,
        zoomInBtn: container.querySelector('[data-action="zoom-in"]') as HTMLButtonElement,
        zoomOutBtn: container.querySelector('[data-action="zoom-out"]') as HTMLButtonElement,
        zoomResetBtn: container.querySelector('[data-action="zoom-reset"]') as HTMLButtonElement,
        selFocusBtn: container.querySelector('[data-action="sel-focus"]') as HTMLButtonElement,
        selLoopBtn: container.querySelector('[data-action="sel-loop"]') as HTMLButtonElement,
        selClearBtn: container.querySelector('[data-action="sel-clear"]') as HTMLButtonElement,
        voiceBoostBtn: container.querySelector('[data-action="voiceboost"]') as HTMLButtonElement,
        subtitleBtn: container.querySelector('[data-action="subtitle"]') as HTMLButtonElement,
        loopABtn: container.querySelector('[data-action="loop-a"]') as HTMLButtonElement,
        loopBBtn: container.querySelector('[data-action="loop-b"]') as HTMLButtonElement,
        abLoopBtn: container.querySelector('[data-action="ab-loop"]') as HTMLButtonElement,
        abClearBtn: container.querySelector('[data-action="ab-clear"]') as HTMLButtonElement,
        pipBtn: container.querySelector('[data-action="pip"]') as HTMLButtonElement,
        fullBtn: container.querySelector('[data-action="fullscreen"]') as HTMLButtonElement,
        floatBtn: container.querySelector('[data-action="float"]') as HTMLButtonElement,
        stepBackBtn: container.querySelector('[data-action="step-back"]') as HTMLButtonElement,
        stepModeBtn: container.querySelector('[data-action="step-mode"]') as HTMLButtonElement,
        stepFwdBtn: container.querySelector('[data-action="step-fwd"]') as HTMLButtonElement,
        screenshotBtn: container.querySelector('[data-action="screenshot"]') as HTMLButtonElement,
        copyFrameBtn: container.querySelector('[data-action="copyframe"]') as HTMLButtonElement,
        queueBtn: container.querySelector('[data-action="queue"]') as HTMLButtonElement,
        ratioBtn: container.querySelector('[data-action="ratio"]') as HTMLButtonElement,
        orientBtn: container.querySelector('[data-action="orient"]') as HTMLButtonElement,
        infoLabel: container.querySelector(".syfe-media__info") as HTMLElement,
        viewport: container.querySelector(".syfe-media__viewport") as HTMLElement,
        stage: container.querySelector(".syfe-media__stage") as HTMLElement,
        lyricsEl: container.querySelector(".syfe-media__lyrics") as HTMLElement,
        prevBtn: container.querySelector('[data-action="prev"]') as HTMLButtonElement,
        nextBtn: container.querySelector('[data-action="next"]') as HTMLButtonElement,
        marksEl: container.querySelector(".syfe-media__marks") as HTMLElement,
        markAddBtn: container.querySelector('[data-action="mark"]') as HTMLButtonElement,
        noteBtn: container.querySelector('[data-action="note"]') as HTMLButtonElement,
        transcribeBtn: container.querySelector('[data-action="transcribe"]') as HTMLButtonElement,
        editTranscriptBtn: container.querySelector('[data-action="edittranscript"]') as HTMLButtonElement,
        audioToolsBtn: container.querySelector('[data-action="audiotools"]') as HTMLButtonElement,
        audioQueueBtn: container.querySelector('[data-action="transcribequeue"]') as HTMLButtonElement,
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
    // 同名字幕:视频转 WebVTT 挂原生字幕轨；音频显示可滚动歌词面板
    let subtitleLyrics: LoadedLyrics | null = null;
    let subtitleOn = true;
    let subtitleTrack: TextTrack | null = null;
    let subtitleUrl = "";
    let lyricsLines: LoadedLyrics["lines"] = [];
    let activeLyricIdx = -1;
    // 当前 media 元素(可能被移到悬浮播放器中)
    let mediaEl: HTMLMediaElement | null = null;
    // 播放偏好：结束行为 / 画面比例 / 画面方向
    let prefs: MediaPrefs = loadMediaPrefs();
    let floatPlaceholder: HTMLElement | null = null;
    // 视频步进：帧 / 关键帧 / 5 秒；关键帧表按需解析容器（MP4/WebM）
    type MediaStepMode = "frame" | "keyframe" | "5s";
    const STEP_ORDER: MediaStepMode[] = ["frame", "keyframe", "5s"];
    let stepMode: MediaStepMode = "5s";
    let videoBuffer: Uint8Array | null = null;
    let keyframes: number[] | null = null;
    let keyframesLoading = false;
    let measuredFrameDuration: number | null = null;
    let lastFrameTime: number | null = null;
    let lastScreenshotUrl = "";
    // 增强波形与实时语音增强（参考 audio-recorder Waveform / LiveVoiceBoost）
    let waveformView: MediaWaveformView | null = null;
    let waveformBox: HTMLElement | null = null;
    let waveformPeaks: number[] = [];
    let waveformReady = false;
    let waveformPending = false;
    let waveformFailed = false;
    let waveformSeq = 0;
    let waveBuf: ArrayBuffer | null = null;
    let voiceBoost: VoiceBoostController | null = null;
    let voiceBoostEnabled = !!prefs.voiceBoost;
    let voiceBoostSupported = !!(window.AudioContext || (window as any).webkitAudioContext);

    const currentMedia = () => mediaEl;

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

    function applyVideoPrefs(): void {
        const isVideo = kind === "video";
        dom.ratioBtn.style.display = isVideo ? "" : "none";
        dom.orientBtn.style.display = isVideo ? "" : "none";
        dom.stepBackBtn.style.display = isVideo ? "" : "none";
        dom.stepModeBtn.style.display = isVideo ? "" : "none";
        dom.stepFwdBtn.style.display = isVideo ? "" : "none";
        dom.screenshotBtn.style.display = isVideo ? "" : "none";
        dom.copyFrameBtn.style.display = isVideo ? "" : "none";
        dom.transcribeBtn.style.display = isVideo ? "none" : "";
        dom.editTranscriptBtn.style.display = isVideo ? "none" : "";
        dom.audioToolsBtn.style.display = isVideo ? "none" : "";
        dom.waveformBtn.style.display = isVideo ? "none" : "";
        for (const btn of [dom.zoomOutBtn, dom.zoomInBtn, dom.zoomResetBtn, dom.selFocusBtn, dom.selLoopBtn, dom.selClearBtn]) {
            btn.style.display = isVideo ? "none" : "";
        }
        dom.voiceBoostBtn.style.display = isVideo ? "none" : "";
        dom.stepModeBtn.textContent = stepMode === "frame" ? "帧" : stepMode === "keyframe" ? "关键帧" : "5秒";
        dom.stepModeBtn.title = stepMode === "frame"
            ? "当前步长：逐帧（点击切换为关键帧）"
            : stepMode === "keyframe"
                ? "当前步长：关键帧（点击切换为 5 秒）"
                : "当前步长：5 秒（点击切换为逐帧）";
        dom.ratioBtn.textContent = `比例:${prefs.videoRatio === "auto" ? "自动" : prefs.videoRatio}`;
        dom.orientBtn.textContent = prefs.orientation === "portrait" ? "竖屏" : "横屏";
        dom.stage.classList.toggle("syfe-media__stage--portrait", isVideo && prefs.orientation === "portrait");
        const media = mediaEl as HTMLVideoElement | null;
        if (media && isVideo) {
            media.style.aspectRatio = prefs.videoRatio === "auto" ? "" : prefs.videoRatio.replace(":", " / ");
            media.style.objectFit = prefs.videoRatio === "auto" ? "" : "contain";
            media.style.width = prefs.videoRatio === "auto" ? "" : "100%";
            media.style.maxHeight = prefs.orientation === "portrait" ? "72vh" : "";
            media.style.maxWidth = prefs.orientation === "portrait" && prefs.videoRatio !== "auto" ? "420px" : "";
        }
    }

    function syncToolbar(): void {
        const media = currentMedia();
        // 音频没有画面,画中画/全屏无意义
        const isVideo = kind === "video";
        dom.pipBtn.style.display = isVideo ? "" : "none";
        dom.fullBtn.style.display = isVideo ? "" : "none";
        dom.pipBtn.disabled = !isVideo || !(document as any).pictureInPictureEnabled;
        const floated = !!tab._floatOwned || isMediaFloated(media);
        dom.floatBtn.classList.toggle("syfe-media__btn--active", floated);
        dom.floatBtn.textContent = floated ? "悬浮中" : "悬浮";
        dom.floatBtn.title = floated ? "正在悬浮播放，点击页签内占位条可回到这里" : "悬浮播放（切换/关闭页签不中断）";
        if (media) {
            const rate = media.playbackRate || 1;
            dom.rateBtn.textContent = `${rate.toFixed(2).replace(/0$/, "").replace(/\.$/, "")}x`;
            dom.loopBtn.classList.toggle("syfe-media__btn--active", media.loop);
        }
        dom.loopBtn.title = media?.loop ? "列表循环（点击改为播完暂停）" : "播完暂停（点击改为循环）";
        applyVideoPrefs();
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
        const remoteAudio = /^https?:\/\//i.test(path);
        dom.waveformBtn.classList.toggle("syfe-media__btn--active", kind === "audio" && prefs.showWaveform);
        dom.waveformBtn.disabled = kind !== "audio" || remoteAudio;
        dom.waveformBtn.title = kind !== "audio"
            ? "仅音频支持波形"
            : remoteAudio
                ? "远程音频不生成本地波形"
                : prefs.showWaveform ? "隐藏音频波形" : "显示音频波形（点击或拖动波形定位）";
        const waveControls = kind === "audio" && !!waveformView && prefs.showWaveform;
        const hasSel = waveControls && !!waveformView?.hasSelection();
        const zoom = waveformView?.getZoom?.() ?? 1;
        dom.zoomInBtn.disabled = !waveControls;
        dom.zoomOutBtn.disabled = !waveControls;
        dom.zoomResetBtn.disabled = !waveControls || zoom <= 1.001;
        dom.selFocusBtn.disabled = !hasSel;
        dom.selLoopBtn.disabled = !hasSel;
        dom.selClearBtn.disabled = !hasSel;
        dom.zoomResetBtn.title = `重置波形缩放（当前 ${zoom.toFixed(1)}×，0 键）`;
        dom.selFocusBtn.title = hasSel ? "缩放并聚焦到当前选区（F 键）" : "先在波形上按住 Shift 拖动选择片段";
        dom.selLoopBtn.title = hasSel ? "把波形选区设为 A-B 循环区间" : "先在波形上按住 Shift 拖动选择片段";
        dom.selClearBtn.title = hasSel ? "清除波形选区（Esc 键）" : "当前没有波形选区";
        dom.voiceBoostBtn.classList.toggle("syfe-media__btn--active", kind === "audio" && voiceBoostEnabled);
        dom.voiceBoostBtn.disabled = kind !== "audio" || !voiceBoostSupported;
        dom.voiceBoostBtn.title = kind !== "audio"
            ? "仅音频支持语音增强"
            : !voiceBoostSupported
                ? "当前环境不支持 WebAudio 语音增强"
                : voiceBoostEnabled
                    ? "关闭语音增强（80Hz 高通滤波 + 动态压缩）"
                    : "开启语音增强：80Hz 高通滤波 + 动态压缩（不修改原文件）";
        syncWaveformOverlay();
        syncSubtitleButton();
    }

    function syncSubtitleButton(): void {
        const has = !!subtitleLyrics?.lines.length;
        dom.subtitleBtn.disabled = !has;
        dom.subtitleBtn.classList.toggle("syfe-media__btn--active", has && subtitleOn);
        const label = kind === "video" ? "字幕" : "歌词";
        dom.subtitleBtn.textContent = label;
        dom.subtitleBtn.title = has
            ? `${subtitleOn ? "隐藏" : "显示"}${label}（${subtitleLyrics!.format.toUpperCase()}${subtitleLyrics!.source === "embedded" ? " · 内嵌" : ""}）`
            : kind === "video" ? "没有同名 .srt / .vtt / .lrc / .ass 字幕" : "没有同名 .lrc / .srt / .vtt / .ass 歌词，也未发现内嵌歌词";
    }

    function releaseSubtitle(): void {
        subtitleLyrics = null;
        subtitleTrack = null;
        lyricsLines = [];
        activeLyricIdx = -1;
        dom.lyricsEl.style.display = "none";
        dom.lyricsEl.innerHTML = "";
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

    function currentWaveformProgress(media: HTMLMediaElement | null): number {
        const dur = media?.duration;
        if (!media || !Number.isFinite(dur) || !dur || dur <= 0) return 0;
        return Math.max(0, Math.min(1, (media.currentTime || 0) / dur));
    }

    function syncWaveformOverlay(): void {
        if (!waveformView) return;
        const media = currentMedia();
        const dur = media && Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
        const overlay: WaveformMarkOverlay[] = marks.map(m => ({
            t: m.t,
            kind: (m.kind || MARKER_KIND.bookmark) === MARKER_KIND.chapter ? "chapter" : "bookmark",
            ...(m.color ? {color: m.color} : {}),
        }));
        waveformView.setMarks(overlay, dur);
        waveformView.setRange(loopA, loopB, dur);
    }

    function disposeWaveform(): void {
        waveformSeq++;
        waveformView?.destroy();
        waveformView = null;
        waveformBox = null;
        waveformPeaks = [];
        waveformReady = false;
        waveformPending = false;
        waveformFailed = false;
        waveBuf = null;
    }

    function startWaveform(media: HTMLMediaElement | null): void {
        if (!waveformView || !waveBuf || kind !== "audio" || /^https?:\/\//i.test(path)) return;
        if (waveformPending || waveformReady) {
            if (waveformReady) {
                waveformView.setProgress(currentWaveformProgress(media));
                syncWaveformOverlay();
                try {
                    waveformView.draw();
                } catch {
                    // 忽略
                }
            }
            return;
        }
        const seq = ++waveformSeq;
        const buf = waveBuf;
        const target = path;
        waveformPending = true;
        waveformFailed = false;
        waveformView.setState("loading", "正在分析波形…");
        let cacheKey = "";
        try {
            cacheKey = waveformContentKey(target, new Uint8Array(buf));
        } catch {
            cacheKey = `${target}:${buf.byteLength}`;
        }
        const cached = sharedWaveformCache.get(cacheKey);
        if (cached) {
            waveformPeaks = cached;
            waveformReady = true;
            waveformPending = false;
            waveformView.setPeaks(cached, true);
            waveformView.setProgress(currentWaveformProgress(media));
            syncWaveformOverlay();
            syncToolbar();
            return;
        }
        void extractWaveformPeaks(buf, undefined, {
            chunkBuckets: 32,
            shouldAbort: () => seq !== waveformSeq || !waveformView,
            onProgress: peaks => {
                if (seq !== waveformSeq || !waveformView) return;
                waveformView.setPeaks(peaks, false);
                waveformView.setProgress(currentWaveformProgress(media));
            },
        }).then(res => {
            if (seq !== waveformSeq || !waveformView) return;
            sharedWaveformCache.set(cacheKey, res.peaks);
            waveformPeaks = res.peaks;
            waveformReady = true;
            waveformPending = false;
            waveformView.setPeaks(res.peaks, true);
            waveformView.setProgress(currentWaveformProgress(media));
            syncWaveformOverlay();
            syncToolbar();
        }).catch(e => {
            if (seq !== waveformSeq || !waveformView) return;
            waveformPeaks = [];
            waveformReady = false;
            waveformPending = false;
            waveformFailed = true;
            waveformView.setPeaks([], false);
            const msg = String((e as Error)?.message || e || "");
            waveformView.setState("error", msg.includes("过大") ? "文件过大，已跳过波形" : "波形不可用（解码失败）");
            syncToolbar();
        });
    }

    function toggleWaveform(): void {
        if (kind !== "audio") return;
        if (/^https?:\/\//i.test(path)) {
            showMessage("远程音频不生成本地波形", 2400, "info");
            return;
        }
        prefs.showWaveform = !prefs.showWaveform;
        saveMediaPrefs(prefs);
        if (waveformBox) waveformBox.style.display = prefs.showWaveform ? "" : "none";
        if (prefs.showWaveform) {
            const media = currentMedia();
            if (waveformView && !waveformReady && !waveformPending) {
                startWaveform(media);
            } else if (waveformView) {
                waveformView.setProgress(currentWaveformProgress(media));
                syncWaveformOverlay();
                try {
                    waveformView.draw();
                } catch {
                    // 忽略
                }
            }
        }
        syncToolbar();
    }

    function disposeVoiceBoost(): void {
        voiceBoost?.dispose();
        voiceBoost = null;
    }

    async function toggleVoiceBoost(): Promise<boolean> {
        if (kind !== "audio" || !voiceBoost) return false;
        if (!voiceBoostSupported) {
            showMessage("当前环境不支持 WebAudio 语音增强", 2400, "info");
            return false;
        }
        const next = !voiceBoostEnabled;
        const ok = await voiceBoost.setEnabled(next);
        if (!ok) {
            voiceBoostSupported = false;
            voiceBoostEnabled = false;
            showMessage("语音增强初始化失败（当前环境不支持）", 2600, "info");
            syncToolbar();
            return false;
        }
        voiceBoostEnabled = next;
        prefs.voiceBoost = next;
        saveMediaPrefs(prefs);
        syncToolbar();
        showMessage(next ? "语音增强已开启：80Hz 高通滤波 + 动态压缩" : "语音增强已关闭", 2200, "info");
        return true;
    }

    function renderAudioLyrics(loaded: LoadedLyrics | null): void {
        lyricsLines = loaded?.lines?.slice() || [];
        activeLyricIdx = -1;
        dom.lyricsEl.innerHTML = "";
        if (!lyricsLines.length) {
            dom.lyricsEl.style.display = "none";
            dom.subtitleBtn.classList.remove("syfe-media__btn--active");
            return;
        }
        const head = document.createElement("div");
        head.className = "syfe-media__lyrics-head";
        head.textContent = `歌词 · ${loaded!.format.toUpperCase()}${loaded!.source === "embedded" ? " · 内嵌" : ""} · ${lyricsLines.length} 句`;
        const list = document.createElement("div");
        list.className = "syfe-media__lyrics-list";
        lyricsLines.forEach((line, i) => {
            const row = document.createElement("button");
            row.type = "button";
            row.className = "syfe-media__lyrics-line";
            row.dataset.index = String(i);
            row.textContent = line.text || "♪";
            row.addEventListener("click", () => seekTo(line.time, true));
            list.appendChild(row);
        });
        dom.lyricsEl.append(head, list);
        dom.lyricsEl.style.display = subtitleOn ? "" : "none";
        syncSubtitleButton();
    }

    function updateLyricsHighlight(seconds: number): void {
        if (!lyricsLines.length || kind !== "audio") return;
        const idx = activeLyricIndex(lyricsLines, seconds);
        if (idx === activeLyricIdx) return;
        activeLyricIdx = idx;
        const rows = dom.lyricsEl.querySelectorAll<HTMLElement>(".syfe-media__lyrics-line");
        rows.forEach((row, i) => row.classList.toggle("is-active", i === idx));
        if (idx >= 0 && subtitleOn) {
            const active = rows[idx];
            if (active) {
                try {
                    active.scrollIntoView({block: "nearest", behavior: "smooth"});
                } catch {
                    // 忽略
                }
            }
        }
    }

    async function loadSubtitle(media: HTMLMediaElement, target: string, loadSeq: number, embeddedLyrics?: string): Promise<void> {
        let loaded: LoadedLyrics | null = null;
        try {
            loaded = await loadLyricsForAudio(target, embeddedLyrics, {
                subtitleFolderPath: prefs.subtitleFolderPath,
                language: prefs.defaultLanguage,
            });
        } catch {
            loaded = null;
        }
        if (loadSeq !== loadEpoch || !loaded?.lines.length) {
            if (loadSeq === loadEpoch) syncSubtitleButton();
            return;
        }
        subtitleLyrics = loaded;
        if (kind === "audio") {
            renderAudioLyrics(loaded);
            updateLyricsHighlight(media.currentTime || 0);
            return;
        }
        const vtt = lyricsToVtt(loaded.lines, Number.isFinite(media.duration) ? media.duration : 0);
        subtitleUrl = URL.createObjectURL(new Blob([vtt], {type: "text/vtt"}));
        const trackEl = document.createElement("track");
        trackEl.kind = "subtitles";
        trackEl.label = loaded.format.toUpperCase();
        trackEl.srclang = effectiveMediaLanguage(prefs.defaultLanguage) || "zh";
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
            showMessage(kind === "video" ? "没有同名 .srt / .vtt / .lrc / .ass 字幕" : "没有同名 .lrc / .srt / .vtt / .ass 歌词，也未发现内嵌歌词", 3000, "info");
            return;
        }
        subtitleOn = !subtitleOn;
        if (kind === "video" && subtitleTrack) subtitleTrack.mode = subtitleOn ? "showing" : "hidden";
        if (kind === "audio") {
            dom.lyricsEl.style.display = subtitleOn ? "" : "none";
            if (subtitleOn && mediaEl) updateLyricsHighlight(mediaEl.currentTime || 0);
        }
        syncSubtitleButton();
    }

    // ---- 悬浮播放器 ----
    function makeFloatOwner(): FloatingOwner {
        const ownerPath = path;
        return {
            tab,
            plugin,
            path: ownerPath,
            kind,
            title: basename(ownerPath),
            placeholderHost: dom.stage,
            onRestored: () => {
                tab._floatOwned = false;
                if (floatPlaceholder) {
                    try {
                        floatPlaceholder.remove();
                    } catch {
                        // 忽略
                    }
                    floatPlaceholder = null;
                }
                dom.stage.querySelectorAll(".syfe-media__float-placeholder").forEach(el => el.remove());
                dom.stage.classList.remove("syfe-media__stage--floating");
                syncToolbar();
                applyVideoPrefs();
            },
            onStop: () => {
                tab._floatOwned = false;
                if (tab._objectUrl) {
                    try {
                        URL.revokeObjectURL(tab._objectUrl);
                    } catch {
                        // 忽略
                    }
                    tab._objectUrl = undefined;
                }
            },
            reopen: () => {
                openMediaTab(plugin, ownerPath);
            },
        };
    }

    function startFloating(): void {
        const media = currentMedia();
        if (!media) {
            showMessage("媒体尚未加载", 2000, "info");
            return;
        }
        if (isMediaFloated(media) || tab._floatOwned) return;
        const placeholder = document.createElement("div");
        placeholder.className = "syfe-media__float-placeholder";
        const title = document.createElement("div");
        title.className = "syfe-media__float-placeholder__title";
        title.textContent = `♪ 正在悬浮播放：${basename(path)}`;
        const back = document.createElement("button");
        back.type = "button";
        back.className = "b3-button b3-button--outline";
        back.textContent = "回到播放器";
        back.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            returnFloatingForTab(tab);
        });
        placeholder.append(title, back);
        dom.stage.appendChild(placeholder);
        const ok = floatMediaElement(media, makeFloatOwner(), {placeholder});
        if (ok) {
            tab._floatOwned = true;
            floatPlaceholder = placeholder;
            dom.stage.classList.add("syfe-media__stage--floating");
            syncToolbar();
            showMessage("已切换为悬浮播放，切换或关闭页签不会中断", 2500, "info");
        } else {
            placeholder.remove();
        }
    }

    const leaveBehavior = () => kind === "audio" ? prefs.leaveAudio : prefs.leaveVideo;
    const stopForLeave = () => {
        const media = currentMedia();
        if (!media) return;
        try {
            media.pause();
            if (leaveBehavior() === "stop") {
                media.currentTime = 0;
                void forgetPlaybackPosition(path);
            }
        } catch {
            // 忽略
        }
        hideFloatingController(tab);
    };

    // 关闭页签时把正在播放的媒体移入悬浮窗继续播放
    tab._adoptForFloating = () => {
        const media = mediaEl;
        if (!media) return false;
        if (isOwnedByFloating(media)) return true;
        if (media.paused) return false;
        if (leaveBehavior() !== "keep") {
            stopForLeave();
            return false;
        }
        return adoptMediaOnClose(media, makeFloatOwner());
    };

    // 页签切到后台且仍在播放时，按偏好继续悬浮 / 暂停 / 停止（回到页签自动收起）
    const floatTimer = window.setInterval(() => {
        const media = mediaEl;
        if (!media || !media.isConnected) return;
        if (tab._floatOwned || isMediaFloated(media)) return;
        const visible = !!(dom.root.isConnected && dom.root.offsetParent !== null);
        if (!visible && !media.paused) {
            const behavior = leaveBehavior();
            if (behavior !== "keep") {
                stopForLeave();
                return;
            }
            if (!hasFloatingForTab(tab)) showFloatingController(media, makeFloatOwner());
        } else if (visible || media.paused) {
            if (hasFloatingForTab(tab) && !isMediaFloated(media)) hideFloatingController(tab);
        }
    }, 500);

    const onPrefsChanged = () => {
        prefs = loadMediaPrefs();
        if (waveformBox) waveformBox.style.display = prefs.showWaveform ? "" : "none";
        if (kind === "audio" && voiceBoost && prefs.voiceBoost !== voiceBoostEnabled) {
            voiceBoostEnabled = !!prefs.voiceBoost;
            void voiceBoost.setEnabled(voiceBoostEnabled).then(ok => {
                if (!ok) { voiceBoostSupported = false; voiceBoostEnabled = false; }
                syncToolbar();
            });
        }
        if (mediaEl) syncToolbar();
    };
    window.addEventListener("syfe-media-prefs-changed", onPrefsChanged);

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
        const remote = /^https?:\/\//i.test(target);
        // 切到别的文件前，先收掉属于本页签的悬浮窗（停止旧媒体并释放旧 URL）
        if (hasFloatingForTab(tab)) {
            releaseFloatingForTab(tab, {revoke: true});
            tab._floatOwned = false;
            floatPlaceholder = null;
        }
        dom.stage.classList.remove("syfe-media__stage--floating");
        disposeWaveform();
        disposeVoiceBoost();
        mediaEl = null;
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
        if (remote) {
            // 远程直链没有同目录可切换，也不读取本地时间戳标记
            siblings = [];
            siblingIndex = -1;
            dom.prevBtn.disabled = true;
            dom.nextBtn.disabled = true;
        } else {
            void loadSiblings(target);
            // 时间戳标记随文件切换(异步读存储,不挡加载)
            marks = [];
            renderMarks();
            void loadMarks(plugin, target).then(list => {
                if (loadSeq !== loadEpoch) return;
                marks = list;
                renderMarks();
            });
        }
        marks = remote ? [] : marks;
        renderMarks();

        // 先释放上一个文件,避免多个大文件同时驻留内存
        releaseObjectUrl(tab);
        subtitleOn = !!prefs.enableSubtitle;
        releaseSubtitle();
        videoBuffer = null;
        keyframes = null;
        keyframesLoading = false;
        measuredFrameDuration = null;
        lastFrameTime = null;
        stepMode = "5s";

        let buf: ArrayBuffer | null = null;
        if (!remote) {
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
        }

        if (tab._objectUrl) {
            try {
                URL.revokeObjectURL(tab._objectUrl);
            } catch {
                // 忽略
            }
        }
        let url: string;
        if (remote) {
            // 远程直链直接交给 <video>/<audio>，由思源桌面端 Chromium 发起请求（不经过内核读文件）
            tab._objectUrl = undefined;
            videoBuffer = null;
            url = target;
        } else {
            const blob = new Blob([buf!], {type: getMediaMime(target)});
            url = URL.createObjectURL(blob);
            tab._objectUrl = url;
            byteLength = buf!.byteLength;
            if (kind === "video" && buf!.byteLength <= 256 * 1024 * 1024) {
                videoBuffer = new Uint8Array(buf!);
            }
        }
        // 换文件后旧 A/B 点不再有意义
        loopA = null;
        loopB = null;
        abLoop = false;
        // 音频内嵌歌词（ID3 USLT / FLAC LYRICS / MP4 ©lyr 等）；外部同名歌词优先
        let embeddedLyrics: string | undefined;
        if (kind === "audio" && buf) {
            try {
                const meta = parseAudioMetadata(new Uint8Array(buf));
                if (meta.lyrics) embeddedLyrics = meta.lyrics;
            } catch {
                // 标签解析失败不影响播放
            }
        }
        // 从悬浮播放器重新打开页签时恢复进度/倍速/音量
        const resume = consumeFloatingResume(target);

        const media: HTMLMediaElement = document.createElement(kind === "audio" ? "audio" : "video");
        media.className = "syfe-media__el";
        media.controls = true;
        media.preload = prefs.loadStrategy === "play" ? "none" : "auto";
        media.loop = prefs.endMode === "loop";
        media.playbackRate = resume?.rate || (PLAYBACK_RATES[rateIndex] ?? 1);
        media.volume = Math.max(0, Math.min(1, resume?.volume !== undefined ? resume.volume : prefs.defaultVolume / 100));
        if (resume) {
            media.muted = !!resume.muted;
        }
        if (kind === "video") {
            (media as HTMLVideoElement).playsInline = true;
            setupFrameTracking(media as HTMLVideoElement, loadSeq);
        }
        voiceBoost = new VoiceBoostController(media);
        voiceBoostSupported = !!(window.AudioContext || (window as any).webkitAudioContext);
        if (kind === "audio" && voiceBoostEnabled && voiceBoostSupported) {
            void voiceBoost.setEnabled(true).then(ok => {
                if (loadSeq !== loadEpoch) return;
                if (!ok) {
                    voiceBoostSupported = false;
                    voiceBoostEnabled = false;
                }
                syncToolbar();
            });
        }
        mediaEl = media;
        if (resume) {
            media.addEventListener("loadedmetadata", () => {
                if (loadSeq !== loadEpoch) return;
                try {
                    if (resume.time > 0) media.currentTime = Math.max(0, Math.min(resume.time, Number.isFinite(media.duration) ? media.duration : resume.time));
                } catch {
                    // 忽略
                }
                media.playbackRate = resume.rate || 1;
                media.volume = Math.max(0, Math.min(1, resume.volume !== undefined ? resume.volume : prefs.defaultVolume / 100));
                media.muted = !!resume.muted;
                if (!resume.paused) {
                    void media.play().catch(() => {
                        // 自动播放被拦截时保留暂停态
                    });
                }
                updateLyricsHighlight(media.currentTime || 0);
                syncToolbar();
            }, {once: true});
        }
        media.addEventListener("play", () => {
            if (loadSeq !== loadEpoch) return;
            void voiceBoost?.resume();
        });
        media.addEventListener("loadedmetadata", () => {
            if (loadSeq !== loadEpoch) return;
            updateInfo();
            if (marks.length > 0) renderMarks();
            if (kind === "audio") {
                waveformView?.setProgress(currentWaveformProgress(media));
                syncWaveformOverlay();
            }
        });
        media.addEventListener("timeupdate", () => {
            if (loadSeq !== loadEpoch) return;
            updateActiveMarker();
            if (kind !== "audio") return;
            updateLyricsHighlight(media.currentTime || 0);
            if (waveformView && media.duration && isFinite(media.duration)) {
                waveformView.setProgress(media.currentTime / media.duration);
            }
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

        // 同目录 <录音>.markers.json 的 playback 段：恢复上次离开的位置（悬浮恢复与显式 ?t= 链接优先）
        if (!remote) {
            const playbackSeq = loadSeq;
            void loadPlaybackPosition(target).then(pos => {
                if (playbackSeq !== loadEpoch || pos === null || pos <= 0) return;
                if (resume || pendingRef?.t !== undefined) return;
                const apply = () => {
                    if (playbackSeq !== loadEpoch) return;
                    const dur = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : null;
                    if (dur !== null && pos >= dur - 15) return;
                    try {
                        media.currentTime = dur !== null ? Math.max(0, Math.min(pos, dur)) : pos;
                    } catch {
                        return;
                    }
                    updateLyricsHighlight(media.currentTime || 0);
                    syncToolbar();
                    showMessage(`已从上次位置 ${formatDuration(pos)} 继续`, 2200, "info");
                };
                if (media.readyState >= 1) apply();
                else media.addEventListener("loadedmetadata", apply, {once: true});
            }).catch(() => {
                // sidecar 不可读不影响播放
            });
        }

        // 播放位置记忆：暂停/拖动停稳时写入 sidecar.playback，播完清除
        // 注意不要用 loadSeq 门控：同页签切换文件时旧媒体在新 load 递增 loadEpoch 之后才 pause，
        // 但旧媒体监听闭包里的 target 仍是旧文件，pause 正是保存旧文件离开位置的机会。
        const rememberPositionNow = () => {
            if (remote) return;
            const dur = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : null;
            void rememberPlaybackPosition(target, media.currentTime || 0, dur).catch(() => {});
        };
        media.addEventListener("pause", rememberPositionNow);
        media.addEventListener("seeked", rememberPositionNow);
        media.addEventListener("ended", () => {
            if (remote || !media.duration) return;
            void forgetPlaybackPosition(target).catch(() => {});
        });

        media.src = url;
        dom.stage.innerHTML = "";
        waveBuf = null;
        if (kind === "audio") {
            const local = !remote && !!buf;
            const card = document.createElement("div");
            card.className = "syfe-media__audio-card" + (local ? " syfe-media__audio-card--wave" : "");
            card.innerHTML = `
                <div class="syfe-media__audio-icon"><svg><use xlink:href="#iconRecord"></use></svg></div>
                <div class="syfe-media__audio-name" title="${escapeHTML(basename(target))}">${escapeHTML(basename(target))}</div>`;
            if (local) {
                waveBuf = buf;
                const box = document.createElement("div");
                box.className = "syfe-media__wavebox";
                waveformBox = box;
                waveformView = new MediaWaveformView({
                    onSeek: fraction => {
                        const mediaNow = currentMedia();
                        if (!mediaNow || !Number.isFinite(mediaNow.duration) || mediaNow.duration <= 0) return;
                        try {
                            mediaNow.currentTime = Math.max(0, Math.min(mediaNow.duration, fraction * mediaNow.duration));
                        } catch {
                            // 元数据未就绪
                        }
                        waveformView?.setProgress(fraction);
                    },
                    onSelectionChange: () => {
                        syncToolbar();
                    },
                    onViewChange: () => {
                        syncToolbar();
                    },
                });
                box.appendChild(waveformView.element);
                box.style.display = prefs.showWaveform ? "" : "none";
                card.appendChild(box);
            }
            card.appendChild(media);
            dom.stage.appendChild(card);
            if (local) {
                if (prefs.showWaveform) startWaveform(media);
                else waveformView?.setState("idle", "波形已隐藏（点击工具栏「波形」显示）");
            }
        } else {
            dom.stage.appendChild(media);
        }
        if (!remote) void loadSubtitle(media, target, loadSeq, embeddedLyrics);
        else syncSubtitleButton();
        updateInfo();
        syncToolbar();
        refreshHotkeyTitles();
    }

    // 用系统默认应用打开(浏览器解码失败时的兜底)
    async function openExternal(target: string): Promise<void> {
        if (/^https?:\/\//i.test(target)) {
            try {
                if (typeof (plugin as any).openWebBrowser === "function") (plugin as any).openWebBrowser(target);
                else window.open(target, "_blank");
            } catch (e) {
                showMessage(`打开失败: ${e}`, 3000, "error");
            }
            return;
        }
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

    function setRate(rate: number): boolean {
        const media = currentMedia();
        if (!media || !isFinite(rate) || rate <= 0) return false;
        const clamped = Math.max(0.05, Math.min(16, rate));
        media.playbackRate = clamped;
        syncToolbar();
        return true;
    }

    /** 重置倍速到 1x（参考 media-extended 的 reset-speed） */
    function resetRate(): boolean {
        return setRate(1);
    }

    /** 在预设倍速列表里跳到相邻的更高/更低档（increase-speed / decrease-speed） */
    function stepPresetRate(dir: 1 | -1): boolean {
        const media = currentMedia();
        if (!media) return false;
        const curr = Number(media.playbackRate) || 1;
        if (dir > 0) {
            const next = PLAYBACK_RATES.find(r => r > curr + 1e-6);
            if (next === undefined) return false;
            return setRate(next);
        }
        const prev = PLAYBACK_RATES.slice().reverse().find(r => r < curr - 1e-6);
        if (prev === undefined) return false;
        return setRate(prev);
    }

    /** 按 speedStep 步进微调倍速（increase-speed-granular / decrease-speed-granular），四舍五入到两位小数 */
    function stepFineRate(dir: 1 | -1): boolean {
        const media = currentMedia();
        if (!media) return false;
        const curr = Number(media.playbackRate) || 1;
        const step = Math.max(0.05, Number(prefs.speedStep) || 0.1);
        const next = Math.round((curr + dir * step) * 100) / 100;
        if (next < 0.05 || next > 16) return false;
        return setRate(next);
    }

    function toggleLoop(): void {
        const media = currentMedia();
        if (!media) return;
        media.loop = !media.loop;
        prefs.endMode = media.loop ? "loop" : "pause";
        prefs = saveMediaPrefs(prefs);
        syncToolbar();
    }

    function cycleRatio(): void {
        prefs.videoRatio = nextVideoRatio(prefs.videoRatio);
        prefs = saveMediaPrefs(prefs);
        syncToolbar();
    }

    function cycleOrientation(): void {
        prefs.orientation = nextOrientation(prefs.orientation);
        prefs = saveMediaPrefs(prefs);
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

    // ---- 波形缩放与选区（参考 audio-recorder 波形交互补齐） ----
    function ensureWaveformVisible(): boolean {
        if (kind !== "audio" || /^https?:\/\//i.test(path) || !waveformView) {
            showMessage("当前音频没有可用的本地波形", 2400, "info");
            return false;
        }
        if (!prefs.showWaveform) {
            prefs.showWaveform = true;
            saveMediaPrefs(prefs);
            if (waveformBox) waveformBox.style.display = "";
            const media = currentMedia();
            if (!waveformReady && !waveformPending) startWaveform(media);
        }
        return true;
    }

    function zoomWaveform(factor: number): void {
        if (!ensureWaveformVisible() || !waveformView) return;
        waveformView.zoomBy(factor);
        syncToolbar();
    }

    function resetWaveformZoom(): void {
        if (!ensureWaveformVisible() || !waveformView) return;
        waveformView.resetZoom();
        syncToolbar();
    }

    function focusWaveformSelection(): void {
        if (!ensureWaveformVisible() || !waveformView) return;
        if (!waveformView.focusSelection()) {
            showMessage("先在波形上按住 Shift 拖动选择片段，再点「聚焦选区」", 2600, "info");
            return;
        }
        waveformView.draw();
        syncToolbar();
    }

    function clearWaveformSelection(): void {
        if (!waveformView) return;
        waveformView.clearSelection();
        syncToolbar();
    }

    function selectionAsAbLoop(): void {
        const media = currentMedia();
        const sel = waveformView?.getSelection();
        const dur = media?.duration;
        if (!sel || !media || !Number.isFinite(dur) || !dur || dur <= 0) {
            showMessage("先在波形上按住 Shift 拖动选择片段", 2600, "info");
            return;
        }
        loopA = sel.start * dur;
        loopB = sel.end * dur;
        abLoop = true;
        if (media.currentTime < loopA || media.currentTime >= loopB) {
            try { media.currentTime = loopA; } catch { /* 忽略 */ }
        }
        syncToolbar();
        showMessage(`已将选区设为 A-B 循环：${formatDuration(loopA)} – ${formatDuration(loopB)}`, 2600, "info");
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

    function seekFrame(dir: 1 | -1): void {
        seek(dir * (measuredFrameDuration ?? 1 / 30));
    }

    function loadKeyframes(): void {
        if (keyframes !== null || keyframesLoading || !videoBuffer) return;
        keyframesLoading = true;
        const buf = videoBuffer;
        window.setTimeout(() => {
            try {
                keyframes = parseKeyframes(buf).sort((a, b) => a - b);
            } catch {
                keyframes = [];
            } finally {
                keyframesLoading = false;
            }
        }, 0);
    }

    function seekKeyframe(dir: 1 | -1): void {
        const media = currentMedia();
        if (!media || !isFinite(media.duration)) return;
        const kf = keyframes;
        if (kf === null) {
            // 首次按关键帧：惰性解析容器索引，本次先按帧步进，解析完成后自动使用真实关键帧
            loadKeyframes();
            seekFrame(dir);
            return;
        }
        if (kf.length === 0) {
            seekFrame(dir);
            return;
        }
        const t = media.currentTime;
        let lo = 0, hi = kf.length;
        if (dir > 0) {
            const key = t + 0.05;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (kf[mid] > key) hi = mid; else lo = mid + 1;
            }
            if (lo < kf.length) media.currentTime = kf[lo];
        } else {
            const key = t - 0.05;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (kf[mid] < key) lo = mid + 1; else hi = mid;
            }
            if (lo > 0) media.currentTime = kf[lo - 1];
        }
    }

    function seekByStep(dir: 1 | -1): void {
        if (kind !== "video" || stepMode === "5s") {
            seek(dir * SEEK_STEP);
            return;
        }
        if (stepMode === "frame") seekFrame(dir);
        else seekKeyframe(dir);
    }

    function cycleStep(dir: 1 | -1): void {
        if (kind !== "video") return;
        const idx = STEP_ORDER.indexOf(stepMode);
        stepMode = STEP_ORDER[(idx + dir + STEP_ORDER.length) % STEP_ORDER.length];
        syncToolbar();
    }

    function setupFrameTracking(video: HTMLVideoElement, seq: number): void {
        const anyVideo = video as any;
        if (typeof anyVideo.requestVideoFrameCallback !== "function") return;
        const onFrame = () => {
            if (seq !== loadEpoch) return;
            const callback = (_now: number, meta: any) => {
                if (seq !== loadEpoch) return;
                const t = typeof meta?.presentationTime === "number" ? meta.presentationTime : meta?.mediaTime;
                if (typeof t === "number") {
                    if (lastFrameTime !== null) {
                        const dur = t - lastFrameTime;
                        if (dur > 0.001 && dur < 1) measuredFrameDuration = dur;
                    }
                    lastFrameTime = t;
                }
                if (!video.paused) anyVideo.requestVideoFrameCallback(callback);
            };
            anyVideo.requestVideoFrameCallback(callback);
        };
        video.addEventListener("play", onFrame);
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

    // ---- 标记:书签 / 章节 / 时间戳 ----
    // 给当前时间点打书签或章节边界、写标签/备注/颜色;点击跳回去播放;
    // 支持上一章/下一章、复制章节目录、复制 Markdown 时间链接。
    let marks: MediaMark[] = [];

    function marksRow(m: MediaMark, segmentSeconds: number | null): HTMLElement {
        const row = document.createElement("div");
        const kind = m.kind || MARKER_KIND.bookmark;
        row.className = `syfe-media__mark syfe-media__mark--${kind}` + (m.color ? ` syfe-media__mark--${m.color}` : "");
        row.dataset.t = String(m.t);
        row.dataset.kind = kind;
        row.dataset.color = m.color || "";
        const segText = segmentSeconds !== null ? formatDuration(segmentSeconds) : "";
        row.innerHTML =
            `<button class="b3-button b3-button--text syfe-media__marktime" data-act="goto" title="跳到这里并播放">${formatDuration(m.t)}</button>` +
            `<button class="b3-button b3-button--text syfe-media__markbadge" data-act="toggle-kind" title="点击切换书签/章节">${kind === "chapter" ? "章节" : "书签"}</button>` +
            (m.auto && kind === "chapter" ? `<span class="syfe-media__markauto" title="AI 生成的章节（重新生成时会替换）">AI</span>` : "") +
            `<span class="syfe-media__marklabel${m.label ? "" : " syfe-media__marklabel--empty"}" data-act="edit" title="双击改标签">${m.label ? escapeHTML(m.label) : "(未命名)"}</span>` +
            (segText ? `<span class="syfe-media__markseg" title="到下一个标记的时长">${segText}</span>` : "") +
            `<span class="syfe-media__marknote${m.note ? "" : " syfe-media__marknote--empty"}" data-act="edit-note" title="双击编辑备注">${m.note ? escapeHTML(m.note) : "＋备注"}</span>` +
            `<button class="b3-button b3-button--text syfe-media__markcolor${m.color ? ` is-${m.color}` : ""}" data-act="color" title="切换标记颜色">●</button>` +
            `<button class="b3-button b3-button--text" data-act="retime" title="把标记时间改为当前播放位置">⇆</button>` +
            `<button class="b3-button b3-button--text" data-act="copy" title="复制这个时间点的 Markdown 链接">⧉</button>` +
            `<button class="b3-button b3-button--text" data-act="del" title="删除这个标记">×</button>`;
        return row;
    }

    function renderMarks(): void {
        if (marks.length === 0) {
            dom.marksEl.innerHTML = "";
            dom.marksEl.style.display = "none";
            syncWaveformOverlay();
            return;
        }
        dom.marksEl.style.display = "";
        const media = currentMedia();
        const now = media?.currentTime || 0;
        const dur = media && Number.isFinite(media.duration) ? media.duration : null;
        const rows = markerRows(marks, now, dur);
        const chapterCount = chapters(marks).length;
        dom.marksEl.innerHTML = `<div class="syfe-media__markstitle"><span>标记 (${marks.length}) · 书签 ${marks.length - chapterCount} / 章节 ${chapterCount}</span><span class="syfe-media__markstitle-actions"><button class="b3-button b3-button--text" data-act="copy-chapters" title="复制全部章节的 Markdown 链接目录">复制章节目录</button><button class="b3-button b3-button--text" data-act="export-list" title="导出时间码列表到同目录 .chapters.txt">导出 TXT</button><button class="b3-button b3-button--text" data-act="export-cue" title="导出 CUE 章节表到同目录 .cue（仅章节）">导出 CUE</button><button class="b3-button b3-button--text" data-act="export-outline" title="导出可点击 Markdown 大纲到同目录 .chapters.md">导出 MD</button></span></div>`;
        for (const info of rows) dom.marksEl.appendChild(marksRow(info.mark, info.segmentSeconds));
        syncWaveformOverlay();
    }

    function updateActiveMarker(): void {
        if (!dom.marksEl || marks.length === 0) return;
        const idx = activeMarkerIndex(marks, currentMedia()?.currentTime || 0);
        const rows = Array.from(dom.marksEl.querySelectorAll<HTMLElement>(".syfe-media__mark"));
        rows.forEach((row, i) => row.classList.toggle("is-active", i === idx));
    }

    const findMark = (t: number): MediaMark | undefined =>
        marks.find(m => Math.abs(m.t - t) < 0.05);

    async function addMarkAt(t: number, kind: MarkerKind = MARKER_KIND.bookmark): Promise<void> {
        const media = currentMedia();
        if (!media) return;
        const at = isFinite(media.duration) ? Math.min(t, media.duration) : t;
        const res = await addMark(plugin, path, at, kind);
        marks = res.marks;
        renderMarks();
        // 打完点直接进入标签编辑,省一步
        const targetT = Number(res.mark?.t ?? at);
        const row = Array.from(dom.marksEl.querySelectorAll<HTMLElement>(".syfe-media__mark"))
            .find(el => Math.abs(Number(el.dataset.t) - targetT) < 0.05);
        if (row) startEditLabel(row, targetT);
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
            void saveMarks(plugin, path, marks.map(m => Math.abs(m.t - t) < 0.05 ? {...m, label: v} : m))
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

    function startEditNote(row: HTMLElement, t: number): void {
        const span = row.querySelector(".syfe-media__marknote") as HTMLElement | null;
        if (!span) return;
        const input = document.createElement("input");
        input.className = "b3-text-field syfe-media__markinput syfe-media__marknoteinput";
        input.value = findMark(t)?.note || "";
        input.placeholder = "备注(可留空)";
        span.replaceWith(input);
        input.focus();
        input.select();
        let done = false;
        const commit = () => {
            if (done) return;
            done = true;
            const v = input.value.trim();
            void updateMark(plugin, path, t, {note: v}).then(list => {
                marks = list;
                renderMarks();
            });
        };
        input.addEventListener("keydown", (e: KeyboardEvent) => {
            e.stopPropagation();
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

    async function copyChapterOutline(): Promise<void> {
        const cs = chapters(marks);
        if (cs.length === 0) {
            showMessage("还没有章节，点击「+ 章节」在当前位置添加章节边界", 2600, "info");
            return;
        }
        const lines = cs.map((c, i) => {
            const label = `${i + 1}. ${c.label || formatDuration(c.t)}`;
            return `- ${buildFileRefMd({path, t: c.t, label})}`;
        });
        const ok = await copyText(lines.join("\n"));
        showMessage(ok ? `已复制 ${cs.length} 个章节链接` : "复制失败", 2800, ok ? "info" : "error");
    }

    // 章节导出到录音同目录：list=.chapters.txt，cue=.cue（仅章节），outline=.chapters.md（时间码可点击）
    async function exportChapterFile(view: "list" | "cue" | "outline"): Promise<string | null> {
        if (!path || /^https?:\/\//i.test(path)) {
            showMessage("远程媒体没有本地目录，无法导出章节文件", 2800, "info");
            return null;
        }
        if (marks.length === 0) {
            showMessage("还没有标记或章节可导出", 2200, "info");
            return null;
        }
        if (view === "cue" && chapters(marks).length === 0) {
            showMessage("还没有章节，CUE 章节表只导出章节边界", 2600, "info");
            return null;
        }
        const fileName = basename(path);
        const stem = fileName.replace(/\.[^.]+$/, "");
        let text: string;
        let suffix: string;
        if (view === "cue") {
            suffix = ".cue";
            text = formatCueSheet(marks, {fileName, title: stem});
        } else if (view === "outline") {
            suffix = ".chapters.md";
            text = formatChapterOutline(marks, (seconds, label) => buildFileRefMd({path, t: seconds, label}));
        } else {
            suffix = ".chapters.txt";
            text = formatChapterList(marks);
        }
        const dir = dirname(path);
        // /data/assets 的 readDir 走 SQL 索引(刚写出的导出文件不在索引里),用读文件探针判断是否已存在
        const pathExists = async (p: string): Promise<boolean> => {
            try {
                await readTextFile(p);
                return true;
            } catch {
                return false;
            }
        };
        let dest = dir ? joinPath(dir, `${stem}${suffix}`) : `${stem}${suffix}`;
        for (let i = 2; i < 1000; i++) {
            if (!(await pathExists(dest))) break;
            const nextName = `${stem}-${i}${suffix}`;
            dest = dir ? joinPath(dir, nextName) : nextName;
        }
        try {
            await writeFile(dest, text);
        } catch (e: any) {
            showMessage(`导出章节失败：${e?.message || e}`, 3600, "error");
            return null;
        }
        const label = view === "cue" ? "CUE" : view === "outline" ? "Markdown 大纲" : "时间码列表";
        showMessage(`已导出${label}：${dest}`, 3200, "info");
        return dest;
    }

    function gotoChapter(dir: -1 | 1): void {
        const media = currentMedia();
        if (!media) return;
        const cs = chapters(marks);
        if (cs.length === 0) {
            showMessage("还没有章节，点击「+ 章节」在当前位置添加章节边界", 2600, "info");
            return;
        }
        const t = media.currentTime || 0;
        const target = dir < 0 ? previousChapterTime(marks, t) : nextChapterTime(marks, t);
        if (target === null) {
            showMessage(dir < 0 ? "已在第一章开头" : "已是最后一章", 2200, "info");
            return;
        }
        seekTo(target, true);
        const hit = cs.find(c => Math.abs(c.t - target) < 0.05);
        showMessage(`${dir < 0 ? "上一章" : "下一章"}：${formatDuration(target)}${hit?.label ? ` ${hit.label}` : ""}`, 2200, "info");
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
        const prefs = loadMediaPrefs();
        const t = applyTimestampOffset(media.currentTime || 0, prefs.timestampOffset, media.duration);
        const link = buildMediaTimestampLink(path, t, formatMediaClock(t));
        const md = renderTimestampTemplate(prefs.timestampTemplate, link);
        if (insertMarkdownIntoVisibleTab(plugin, md, {before: prefs.insertBefore})) {
            showMessage(`已插入时间戳 ${formatMediaClock(t)}`, 2000, "info");
            return;
        }
        const ok = await copyText(md.trim() || link);
        showMessage(
            ok ? "当前没有可编辑的笔记页签,时间戳 Markdown 已复制" : "复制失败",
            3000, ok ? "info" : "error",
        );
    }

    // 复制/保存当前视频帧（media-extended screenshot）
    async function copyCurrentFrame(): Promise<boolean> {
        const video = currentMedia() as HTMLVideoElement | null;
        if (!video || kind !== "video") {
            showMessage("当前不是视频页签", 2200, "info");
            return false;
        }
        const prefs = loadMediaPrefs();
        try {
            await copyVideoFrameToClipboard(video, {format: prefs.screenshotFormat, quality: prefs.screenshotQuality});
            showMessage(`已复制当前视频帧到剪贴板（${prefs.screenshotFormat.toUpperCase()}）`, 2200, "info");
            return true;
        } catch (e: any) {
            showMessage(`复制视频帧失败：${e?.message || e}`, 3500, "error");
            return false;
        }
    }

    async function saveCurrentFrame(): Promise<boolean> {
        const video = currentMedia() as HTMLVideoElement | null;
        if (!video || kind !== "video") {
            showMessage("当前不是视频页签", 2200, "info");
            return false;
        }
        const prefs = loadMediaPrefs();
        try {
            const t = applyTimestampOffset(video.currentTime || 0, prefs.timestampOffset, video.duration);
            const url = await saveVideoFrameAsAsset(video, path, {
                format: prefs.screenshotFormat,
                quality: prefs.screenshotQuality,
                folderPath: prefs.screenshotFolderPath,
                seconds: video.currentTime || 0,
            });
            lastScreenshotUrl = url;
            const title = basename(path).replace(/\.[^.]+$/, "");
            const durationLabel = t > 0 ? ` - ${formatMediaClock(t, true)}` : "";
            const alt = renderScreenshotEmbedTemplate(prefs.screenshotEmbedTemplate, title, durationLabel);
            const shot = `[${alt}](${url})`;
            const timestamp = renderTimestampTemplate("{{TIMESTAMP}}", buildMediaTimestampLink(path, t, formatMediaClock(t)));
            const md = renderScreenshotTemplate(prefs.screenshotTemplate, shot, timestamp);
            if (insertMarkdownIntoVisibleTab(plugin, md, {before: prefs.insertBefore})) {
                showMessage(`已保存当前视频帧并插入笔记：${basename(url)}`, 2600, "info");
            } else {
                const ok = await copyText(md.trim() || `![${alt}](${url})`);
                showMessage(
                    ok ? `已保存视频帧：${basename(url)}；当前无笔记页签，Markdown 已复制` : `已保存视频帧：${basename(url)}`,
                    3200, ok ? "info" : "error",
                );
            }
            return true;
        } catch (e: any) {
            showMessage(`保存视频帧失败：${e?.message || e}`, 3500, "error");
            return false;
        }
    }

    // 把当前时间戳按升序插入可见笔记里媒体嵌入行下方的队列
    function insertQueueTimestamp(): boolean {
        const info = getVisibleMarkdownContent(plugin as any);
        if (!info) {
            showMessage("请先分屏打开包含当前媒体嵌入行的笔记页签", 2600, "info");
            return false;
        }
        const t = currentMedia()?.currentTime || 0;
        const res = insertTimestampIntoMediaQueue(info.text, path, t);
        if (!res.foundMedia) {
            showMessage("可见笔记里没有当前媒体的嵌入行（![[文件]] / ![](...) / <video>）", 3000, "info");
            return false;
        }
        if (!res.changed) {
            showMessage(res.duplicate ? `${res.timeText} 已在时间戳队列中` : "未插入时间戳", 2200, "info");
            return false;
        }
        replaceVisibleMarkdown(plugin as any, res.text);
        showMessage(`已按时间排序插入队列 ${res.timeText}`, 2200, "info");
        return true;
    }

    const onMarksClick = (e: MouseEvent) => {
        const el = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        if (!el) return;
        if (el.dataset.act === "edit") return;   // 标签靠双击编辑
        if (el.dataset.act === "copy-chapters") {
            void copyChapterOutline();
            return;
        }
        if (el.dataset.act === "export-list") {
            void exportChapterFile("list");
            return;
        }
        if (el.dataset.act === "export-cue") {
            void exportChapterFile("cue");
            return;
        }
        if (el.dataset.act === "export-outline") {
            void exportChapterFile("outline");
            return;
        }
        const row = el.closest(".syfe-media__mark") as HTMLElement | null;
        const t = Number(row?.dataset.t);
        if (!isFinite(t)) return;
        switch (el.dataset.act) {
            case "goto":
                seekTo(t, true);
                break;
            case "toggle-kind": {
                const cur = findMark(t);
                if (!cur) return;
                const nextKind: MarkerKind = (cur.kind || MARKER_KIND.bookmark) === MARKER_KIND.chapter ? MARKER_KIND.bookmark : MARKER_KIND.chapter;
                const patch: Partial<MediaMark> = {kind: nextKind};
                if (!cur.label || /^(书签|章节)\s*\d+$/.test(cur.label)) {
                    patch.label = defaultMarkerLabel(marks.filter(m => m !== cur), nextKind);
                }
                void updateMark(plugin, path, t, patch).then(list => {
                    marks = list;
                    renderMarks();
                });
                break;
            }
            case "edit-note":
                if (row) startEditNote(row, t);
                break;
            case "color": {
                const cur = findMark(t);
                if (!cur) return;
                void updateMark(plugin, path, t, {color: cycleMarkerColor(cur.color)}).then(list => {
                    marks = list;
                    renderMarks();
                });
                break;
            }
            case "retime": {
                const media = currentMedia();
                const cur = findMark(t);
                if (!media || !cur) return;
                const now = Math.min(media.currentTime || 0, Number.isFinite(media.duration) ? media.duration : Infinity);
                if (marks.some(m => m !== cur && Math.abs(m.t - now) < 0.05)) {
                    showMessage("当前时间位置已存在标记", 2200, "info");
                    return;
                }
                void updateMark(plugin, path, t, {t: now}).then(list => {
                    marks = list;
                    renderMarks();
                    showMessage(`标记时间已改为 ${formatDuration(now)}`, 2000, "info");
                });
                break;
            }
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
        const span = (e.target as HTMLElement).closest("[data-act='edit'], [data-act='edit-note']") as HTMLElement | null;
        if (!span) return;
        const row = span.closest(".syfe-media__mark") as HTMLElement | null;
        const t = Number(row?.dataset.t);
        if (!isFinite(t) || !row) return;
        if (span.dataset.act === "edit-note") startEditNote(row, t);
        else startEditLabel(row, t);
    };

    // ---- 交互:AI 章节生成（基于带时间戳转写） ----
    function openAiChapterDialog(): void {
        if (!path) return;
        const media = currentMedia();
        const dur = media && Number.isFinite(media.duration) && media.duration > 0 ? media.duration : null;
        openAudioChapterDialog({
            plugin,
            path,
            duration: dur,
            applyChapters: async (generated) => {
                // 原子合并：模型调用期间用户新加的书签不会被旧 marks 快照覆盖
                const saved = await updateMarks(plugin, path, existing => applyGeneratedChapters(existing, generated));
                marks = saved;
                renderMarks();
                return saved;
            },
        });
    }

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
            case "waveform":
                toggleWaveform();
                break;
            case "zoom-in":
                zoomWaveform(1.25);
                break;
            case "zoom-out":
                zoomWaveform(1 / 1.25);
                break;
            case "zoom-reset":
                resetWaveformZoom();
                break;
            case "sel-focus":
                focusWaveformSelection();
                break;
            case "sel-loop":
                selectionAsAbLoop();
                break;
            case "sel-clear":
                clearWaveformSelection();
                break;
            case "voiceboost":
                void toggleVoiceBoost();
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
            case "step-back":
                seekByStep(-1);
                break;
            case "step-mode":
                cycleStep(1);
                break;
            case "step-fwd":
                seekByStep(1);
                break;
            case "pip":
                togglePip();
                break;
            case "fullscreen":
                toggleFullscreen();
                break;
            case "float":
                startFloating();
                break;
            case "ratio":
                cycleRatio();
                break;
            case "orient":
                cycleOrientation();
                break;
            case "copy":
                void copyLink();
                break;
            case "mark":
                void addMarkAt(currentMedia()?.currentTime ?? 0, MARKER_KIND.bookmark);
                break;
            case "bookmark":
                void addMarkAt(currentMedia()?.currentTime ?? 0, MARKER_KIND.bookmark);
                break;
            case "chapter":
                void addMarkAt(currentMedia()?.currentTime ?? 0, MARKER_KIND.chapter);
                break;
            case "prev-chapter":
                gotoChapter(-1);
                break;
            case "next-chapter":
                gotoChapter(1);
                break;
            case "marker-search":
                openMarkerSearchDialog(plugin as any);
                break;
            case "ai-chapters":
                openAiChapterDialog();
                break;
            case "note":
                void insertTimestampToNote();
                break;
            case "queue":
                insertQueueTimestamp();
                break;
            case "screenshot":
                void saveCurrentFrame();
                break;
            case "copyframe":
                void copyCurrentFrame();
                break;
            case "transcribe":
                if (path) openAudioTranscribeDialog(plugin, path);
                break;
            case "edittranscript":
                if (path) openAudioTranscribeDialog(plugin, path, {focusEditor: true});
                break;
            case "audiotools":
                if (path) openAudioToolsDialog(plugin, path);
                break;
            case "fileinfo":
                if (path) plugin.openAudioFileInfo?.(path);
                break;
            case "diagnostics":
                plugin.openAudioDiagnostics?.();
                break;
            case "recordingpanel":
                if (path) openAudioRecordingPanelDialog(plugin, path);
                break;
            case "transcribequeue":
                openAudioTranscribeQueueDialog(plugin);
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

    const WAVEFORM_HANDLED_KEYS = new Set(["ArrowLeft", "ArrowRight", "Home", "End", "+", "=", "-", "_", "0", "f", "F", "Escape"]);
    const onKeyDown = (e: KeyboardEvent) => {
        if (!isActive()) return;
        if (e.isComposing) return; // 中文输入法组字过程不抢键
        // 波形获得焦点时，其自身快捷键优先（例如 F 用于聚焦选区，而不是全屏）。
        const waveHost = (e.target as Element | null)?.closest?.(".syfe-media__waveform")
            || (document.activeElement as Element | null)?.closest?.(".syfe-media__waveform");
        if (waveHost && WAVEFORM_HANDLED_KEYS.has(e.key)) return;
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
        // 自定义播放器快捷键（设置页「媒体播放快捷键与切换策略」可改）
        for (const def of MEDIA_SHORTCUT_DEFS) {
            const hk = parseHotkey(prefs.shortcuts?.[def.id]);
            if (!hk || !hotkeyMatches(e, hk)) continue;
            const hasMods = hk.ctrl || hk.alt || hk.shift || hk.meta;
            if (!hasMods && inEditor) continue;
            e.preventDefault();
            e.stopPropagation();
            runShortcutAction(def.id);
            return;
        }
        // 保留 Alt+←/→ 粗调 30 秒
        if (e.altKey && e.key === "ArrowLeft") {
            e.preventDefault();
            e.stopPropagation();
            seek(-30);
            return;
        }
        if (e.altKey && e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            seek(30);
        }
    };

    const runShortcutAction = (action: MediaShortcutAction): void => {
        switch (action) {
            case "togglePlay":
                togglePlay();
                break;
            case "seekBackward":
                seekByStep(-1);
                break;
            case "seekForward":
                seekByStep(1);
                break;
            case "cycleStepBackward":
                cycleStep(-1);
                break;
            case "cycleStepForward":
                cycleStep(1);
                break;
            case "volumeUp":
                changeVolume(0.05);
                break;
            case "volumeDown":
                changeVolume(-0.05);
                break;
            case "toggleMute":
                toggleMute();
                break;
            case "toggleSubtitle":
                toggleSubtitle();
                break;
            case "toggleFullscreen":
                toggleFullscreen();
                break;
            case "togglePip":
                togglePip();
                break;
            case "toggleFloat":
                startFloating();
                break;
            case "prevSibling":
                if (siblingIndex > 0) goto(siblingIndex - 1);
                break;
            case "nextSibling":
                if (siblingIndex >= 0 && siblingIndex < siblings.length - 1) goto(siblingIndex + 1);
                break;
        }
    };

    dom.toolbar.addEventListener("click", onToolbarClick);
    dom.marksEl.addEventListener("click", onMarksClick);
    dom.marksEl.addEventListener("dblclick", onMarksDblClick);
    window.addEventListener("keydown", onKeyDown, true);
    refreshHotkeyTitles();
    // 供外部(思源正文里点时间戳链接)让已开的页签跳到指定时间
    tab._applyFileRef = (ref: FileRef) => applyRefT(ref);
    tab._mediaActions = {
        run(action: string, arg?: any): any {
            switch (action) {
                case "togglePlay": togglePlay(); return true;
                case "toggleMute": toggleMute(); return true;
                case "toggleFullscreen": toggleFullscreen(); return true;
                case "togglePip": togglePip(); return true;
                case "toggleSubtitle": toggleSubtitle(); return true;
                case "toggleFloat": startFloating(); return true;
                case "toggleWaveform": toggleWaveform(); return true;
                case "toggleVoiceBoost": return toggleVoiceBoost();
                case "setVoiceBoost":
                    if (arg === true || arg === false) {
                        if (!!voiceBoostEnabled === arg) return true;
                        return toggleVoiceBoost();
                    }
                    return false;
                case "stepBackward":
                case "seekBackward": seekByStep(-1); return true;
                case "stepForward":
                case "seekForward": seekByStep(1); return true;
                case "cycleStepBackward": cycleStep(-1); return true;
                case "cycleStepForward": cycleStep(1); return true;
                case "setStepMode":
                    if (arg === "frame" || arg === "keyframe" || arg === "5s") {
                        stepMode = arg;
                        syncToolbar();
                        return true;
                    }
                    return false;
                case "setRate": return setRate(Number(arg));
                case "resetRate": return resetRate();
                case "increaseRate": return stepPresetRate(1);
                case "decreaseRate": return stepPresetRate(-1);
                case "increaseRateFine": return stepFineRate(1);
                case "decreaseRateFine": return stepFineRate(-1);
                case "screenshot":
                case "saveFrame": return saveCurrentFrame();
                case "copyFrame": return copyCurrentFrame();
                case "queueTimestamp": return insertQueueTimestamp();
                case "searchMarkers": openMarkerSearchDialog(plugin as any); return true;
                case "openAiChapters": openAiChapterDialog(); return true;
                case "exportChapters": return exportChapterFile(arg === "cue" || arg === "outline" || arg === "list" ? arg : "list");
                case "seek": {
                    const media = currentMedia();
                    if (!media || !isFinite(Number(arg))) return false;
                    seek(Number(arg));
                    return true;
                }
                default: return false;
            }
        },
        state() {
            const media = currentMedia();
            return {
                path,
                kind,
                step: stepMode,
                keyframesReady: keyframes !== null,
                keyframesCount: keyframes ? keyframes.length : 0,
                frameDuration: measuredFrameDuration,
                currentTime: media && isFinite(media.currentTime) ? media.currentTime : 0,
                duration: media && isFinite(media.duration) ? media.duration : 0,
                paused: media ? media.paused : true,
                rate: media ? media.playbackRate : 1,
                lastScreenshotUrl,
                marks: marks.map(m => ({...m})),
                waveformReady,
                waveformPeaks: waveformPeaks.length,
                waveformState: waveformView?.element.dataset.waveState || "none",
                waveformShown: !!(waveformBox && waveformBox.style.display !== "none"),
                waveformMarks: Number(waveformView?.element.dataset.marks || "0"),
                waveformProgress: Number(waveformView?.element.dataset.progress || "0"),
                voiceBoostEnabled,
                voiceBoostAvailable: kind === "audio" && !!voiceBoost && voiceBoostSupported,
                waveformFailed,
            };
        },
    };

    return {
        load,
        dispose() {
            window.clearInterval(floatTimer);
            window.removeEventListener("syfe-media-prefs-changed", onPrefsChanged);
            hideFloatingController(tab);
            window.removeEventListener("keydown", onKeyDown, true);
            dom.toolbar.removeEventListener("click", onToolbarClick);
            dom.marksEl.removeEventListener("click", onMarksClick);
            dom.marksEl.removeEventListener("dblclick", onMarksDblClick);
            releaseSubtitle();
            disposeWaveform();
            // 关闭页签时若媒体已移交给悬浮播放器继续播放，保留已建立的 WebAudio 图，
            // 否则关闭 AudioContext 会让悬浮播放变成静音。
            const stillOwnedByFloating = !!(mediaEl && (isMediaFloated(mediaEl) || isOwnedByFloating(mediaEl)));
            if (!stillOwnedByFloating) disposeVoiceBoost();
            else voiceBoost = null;
        },
    };
}
