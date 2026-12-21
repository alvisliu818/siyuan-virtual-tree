// 音频转写对话框：设置转写引擎/模型/输出格式，执行转写，并支持编辑已有转写
// （逐段编辑、按选区拆分、合并、说话人重命名/合并、试听、保存回写与导出副本）。
import {Dialog, showMessage} from "siyuan";
import {copyText} from "./file-tree";
import {readBinaryFile} from "../api/file";
import {
    AUDIO_TRANSCRIBE_ENGINE_DEFAULTS,
    DEFAULT_AUDIO_TRANSCRIBE_SETTINGS,
    audioMimeOf,
    audioTranscribeReady,
    loadAudioTranscribeSettings,
    normalizeAudioTranscribeSettings,
    saveAudioTranscribeSettings,
    transcribeAudioFile,
    type AudioTranscribeEngine,
    type AudioTranscribeSettings,
    type AudioTranscriptFormat,
    type TranscribeFileResult,
} from "../utils/audio-transcribe";
import {
    buildSegmentSplitPieces,
    collectSpeakerSummaries,
    cutTranscriptText,
    estimateSegmentSplitTimes,
    formatEditableTime,
    loadTranscriptDocument,
    mergeTranscriptSegments,
    parseEditableTime,
    saveTranscriptDocument,
    serializeTranscriptDocument,
    speakerPreviewRange,
    splitSegmentProblem,
    transcriptDocumentFromResult,
    transcriptPlainText,
    validateSpeakerRename,
    validateTranscriptSegments,
    type AudioTranscriptDocument,
    type SpeakerNameEntry,
    type SpeakerSummary,
    type TranscriptEditSegment,
    type TranscriptSplitTexts,
    type TranscriptSplitTimes,
} from "../utils/audio-transcript-edit";
import {enqueueAutoChapterGeneration, loadAudioChapterSettings, resolveChapterModel} from "../utils/audio-chapters";
import {basename} from "../utils/path";
import {normalizeTranscriptDestination} from "../utils/audio-transcribe-note";
import {normalizeProfileSourcePath} from "../utils/audio-profile-notes";
import {deriveSpeakerRoster, renameAudioTranscriptSpeakers, undoLastSpeakerRename} from "../utils/audio-speaker-rename";
import {readSidecarTranscriptSection, addSidecarSpeakers, buildSidecarSpeakerRoster} from "../utils/media-sidecar";
import {
    createParticipantProfile,
    loadAudioParticipantSettings,
    moveParticipantProfile,
    normalizeAudioParticipantSettings,
    participantsOfProfile,
    readParticipantProfileNoteBody,
    removeAndReselectParticipantProfile,
    renameParticipantProfile,
    saveAudioParticipantSettings,
    setParticipantProfileSource,
    syncParticipantProfileNotes,
    updateParticipantProfileBody,
    type AudioParticipantSettings,
} from "../utils/audio-participants";
import {chatModel, loadModelHub} from "../api/model-hub";
import {
    buildCostEstimate,
    formatCostEstimate,
    formatSessionCostSummary,
    formatUsd,
    sharedTranscriptionCostTracker,
} from "../utils/audio-transcribe-costs";
import {
    describeDictionaryOmission,
    parseDictionary,
    planDictionaryBias,
} from "../utils/audio-transcribe-advanced";
import {
    effectivePostProcessTask,
    normalizeLlmPostProcessTask,
} from "../utils/audio-transcribe-postprocess";
import {
    isPostProcessPromptTask,
    loadPostProcessProfileConfig,
    postProcessPromptTaskLabel,
    selectPostProcessProfile,
    savePostProcessProfileConfig,
    type AudioPostProcessProfileConfig,
} from "../utils/audio-postprocess-profiles";
import {openPostProcessProfilesDialog} from "./postprocess-profiles-dialog";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

interface EditorRow {
    key: number;
    startText: string;
    endText: string;
    speaker: string;
    text: string;
    /** 原 JSON 段落的附加字段（如 words），未改动时原样写回 */
    sourceRaw?: Record<string, any>;
}

interface SplitDraft {
    before: string;
    selected: string;
    after: string;
    boundaryText: string;
    startText: string;
    endText: string;
    speakerBefore: string;
    speakerSelected: string;
    speakerAfter: string;
}

export interface AudioTranscribeDialogOptions {
    focusEditor?: boolean;
}

export function openAudioTranscribeDialog(plugin: any, audioPath: string, options: AudioTranscribeDialogOptions = {}): Dialog {
    const dialog = new Dialog({
        title: "音频转写",
        content: `<div class="b3-dialog__content syfe-audio-transcribe">
            <div class="syfe-audio-transcribe__file">当前音频：<code>${esc(audioPath)}</code></div>
            <div class="syfe-audio-transcribe__grid">
                <label>转写引擎
                    <select class="b3-select" id="syfe-transcribe-engine">
                        <option value="openai">OpenAI 兼容 Whisper</option>
                        <option value="voxtral">Mistral Voxtral</option>
                        <option value="deepgram">Deepgram</option>
                        <option value="gemini">Google Gemini</option>
                        <option value="local">本地 whisper.cpp（桌面，离线）</option>
                    </select>
                </label>
                <label>模型
                    <input class="b3-text-field" id="syfe-transcribe-model" placeholder="whisper-1">
                </label>
                <label>接口地址 Base URL
                    <input class="b3-text-field" id="syfe-transcribe-baseurl" placeholder="https://api.openai.com/v1">
                </label>
                <label>API Key
                    <input class="b3-text-field" id="syfe-transcribe-apikey" type="password" placeholder="sk-…">
                </label>
                <div class="syfe-audio-transcribe__local" id="syfe-transcribe-local" hidden>
                    <label>whisper-cli 可执行文件路径
                        <input class="b3-text-field" id="syfe-transcribe-local-bin" placeholder="D:\\tools\\whisper.cpp\\whisper-cli.exe" autocomplete="off">
                    </label>
                    <label>whisper.cpp 模型路径（ggml）
                        <input class="b3-text-field" id="syfe-transcribe-local-model" placeholder="D:\\models\\ggml-base.bin" autocomplete="off">
                    </label>
                    <label>本地运行超时（分钟，1–720）
                        <input class="b3-text-field" id="syfe-transcribe-local-timeout" type="number" min="1" max="720" step="1" value="120">
                    </label>
                    <label>额外参数（可选，如 --threads 8）
                        <input class="b3-text-field" id="syfe-transcribe-local-extra" placeholder="--threads 8" autocomplete="off">
                    </label>
                    <div class="syfe-audio-transcribe__hint">本地 whisper.cpp 仅桌面端可用：调用本机 whisper-cli 离线转写，无需 API Key 与网络；实时转写复用同一目录下的 whisper-server.exe 与所选模型。</div>
                </div>
                <label>语言（留空自动检测）
                    <input class="b3-text-field" id="syfe-transcribe-language" placeholder="zh / en / ja…">
                </label>
                <label title="仅保存为文件；插入当前笔记（无可见 Markdown 笔记时自动改存文件）；保存文件并插入当前笔记；保存文件并在当前笔记插入文件链接">
                    转写输出去向
                    <select class="b3-select" id="syfe-transcribe-destination">
                        <option value="file">仅保存为文件</option>
                        <option value="note">插入当前笔记</option>
                        <option value="both">保存文件并插入当前笔记</option>
                        <option value="link">保存文件并在当前笔记插入链接</option>
                    </select>
                </label>
            </div>
            <details class="syfe-audio-transcribe__more" id="syfe-transcribe-more">
                <summary>More options · 更多选项（输出格式、词典、说话人、LLM 后处理等）</summary>
                <div class="syfe-audio-transcribe__grid">
                    <label>输出格式
                        <select class="b3-select" id="syfe-transcribe-format">
                            <option value="md">Markdown（含分段与链接）</option>
                            <option value="txt">纯文本 TXT</option>
                            <option value="srt">字幕 SRT</option>
                            <option value="vtt">字幕 WebVTT</option>
                            <option value="json">结构化 JSON</option>
                        </select>
                    </label>
                    <label>输出目录（留空=音频同目录）
                        <input class="b3-text-field" id="syfe-transcribe-outdir" placeholder="/data/transcripts">
                    </label>
                    <label title="插入笔记时转写正文上方的标题；留空表示不插入标题">
                        笔记内标题（留空=无标题）
                        <input class="b3-text-field" id="syfe-transcribe-heading" placeholder="## 转写">
                    </label>
                    <label title="音频文件超过该大小时解码为 16 kHz 单声道 WAV 分片转写；失败分片记入录音 sidecar，可在录音面板「重试失败片段」补齐">
                        分片大小上限（MB，1–24）
                        <input class="b3-text-field" id="syfe-transcribe-chunkmb" type="number" min="1" max="24" step="1" value="24">
                    </label>
                    <label class="syfe-audio-transcribe__wide" title="每行一个专有名词/术语，也可直接粘贴 Markdown 列表；按引擎限额注入（Whisper 224 token 提示窗口、Deepgram Nova-3 keyterm / 旧模型 keywords、Gemini 指令上下文、Mistral Voxtral context_bias 最多 100 条）">
                        自定义词典（每行一个词，支持 Markdown 列表）
                        <textarea class="b3-text-field" id="syfe-transcribe-dictionary" rows="2" placeholder="Kubernetes&#10;思源笔记"></textarea>
                        <span class="syfe-audio-transcribe__hint" id="syfe-transcribe-dict-hint"></span>
                    </label>
                    <label class="syfe-audio-transcribe__wide" title="设置后每次转写前读取该 .md 笔记正文（忽略 frontmatter）作为自定义词典；读取失败时沿用上方已保存词典">
                        词典来源笔记（可选，.md；设置后优先于上方手填词典）
                        <input class="b3-text-field" id="syfe-transcribe-dict-source" placeholder="/data/notes/glossary.md" autocomplete="off">
                        <span class="syfe-audio-transcribe__hint" id="syfe-transcribe-dict-source-hint"></span>
                    </label>
                </div>
            <div class="syfe-audio-transcribe__noteopts" id="syfe-transcribe-noteopts" hidden>
                <div class="syfe-audio-transcribe__opts">
                    <label title="笔记内每行是否带时间码"><input type="checkbox" id="syfe-transcribe-includets"> 插入时间戳</label>
                    <label title="把时间码渲染为可点击的音频时间链接（点击跳到对应秒数）"><input type="checkbox" id="syfe-transcribe-tslinks"> 时间戳作为音频链接</label>
                    <label title="转写行是否带说话人标签（需转写时开启说话人区分）"><input type="checkbox" id="syfe-transcribe-includespeakers"> 包含说话人</label>
                    <label title="把连续同一说话人的多个段落合并为一行；说话人缺失时不合并"><input type="checkbox" id="syfe-transcribe-merge"> 合并连续同一说话人</label>
                </div>
                <details class="syfe-audio-transcribe__prompts">
                    <summary>高级：笔记内行模板（留空使用默认）</summary>
                    <div class="syfe-audio-transcribe__grid">
                        <label>时间戳模板（{time} 为时间码或链接）
                            <input class="b3-text-field" id="syfe-transcribe-tsformat" placeholder="{time}">
                        </label>
                        <label>说话人模板（{speaker} 为名称）
                            <input class="b3-text-field" id="syfe-transcribe-speakerformat" placeholder="**{speaker}**">
                        </label>
                        <label class="syfe-audio-transcribe__wide">行模板（{timestamp} {speaker} {text}）
                            <input class="b3-text-field" id="syfe-transcribe-lineformat" placeholder="{timestamp} {speaker} {text}">
                        </label>
                    </div>
                </details>
            </div>
            <div class="syfe-audio-transcribe__opts">
                <label><input type="checkbox" id="syfe-transcribe-diarize"> 区分说话人（Deepgram / Gemini / Mistral Voxtral 支持）</label>
                <label title="转写完成后用默认 AI 对话模型执行后处理；失败时保留原始转写。整理/自定义作用于 Markdown/TXT/JSON，翻译另存译文文件（支持全部格式）">
                    LLM 后处理
                    <select class="b3-select syfe-audio-transcribe__posttask" id="syfe-transcribe-posttask">
                        <option value="off">关闭</option>
                        <option value="cleanup">整理（cleanup）</option>
                        <option value="summary">摘要（summary）</option>
                        <option value="translate">翻译（translate，另存译文）</option>
                        <option value="custom">自定义（custom）</option>
                    </select>
                    <input type="hidden" id="syfe-transcribe-summary">
                </label>
                <label title="转写完成后在后台调用章节模型，并把结果合并进媒体标记；沿用「AI 生成章节」弹窗中保存的指引配置与章节模型"><input type="checkbox" id="syfe-transcribe-autochapters"> 转写完成后自动生成 AI 章节（沿用章节指引配置与章节模型）</label>
                <label title="先按初稿用默认 AI 对话模型提取专名/术语，再用上下文偏置重转一次；第二遍文本过短或语言变化时保留第一遍"><input type="checkbox" id="syfe-transcribe-advanced"> 两遍转写（上下文偏置，需默认对话模型）</label>
                <label title="第二遍文本长度不得低于第一遍的该比例（0.5–1），否则回退第一遍">长度保护
                    <input class="b3-text-field syfe-audio-transcribe__ratio" id="syfe-transcribe-ratio" type="number" min="0.5" max="1" step="0.05" value="0.8">
                </label>
                <label title="按内置单价估算当前设置花费，并累计本次插件会话的转写/LLM 费用"><input type="checkbox" id="syfe-transcribe-showcost"> 显示费用估算与会话累计</label>
            </div>
            <div class="syfe-audio-transcribe__postprocess" id="syfe-transcribe-postopts" hidden>
                <div class="syfe-audio-transcribe__grid">
                    <label id="syfe-transcribe-targetlang-label">翻译目标语言
                        <input class="b3-text-field" id="syfe-transcribe-targetlang" placeholder="English / 日本語 / 简体中文" value="English">
                    </label>
                    <label title="传给默认对话模型的输出 token 上限（512–200000，默认 4096）；翻译按其中 40% 为分块预算逐块翻译并重试缺失段">
                        LLM 输出 token 上限
                        <input class="b3-text-field" id="syfe-transcribe-llmtokens" type="number" min="512" max="200000" step="1" value="4096">
                    </label>
                </div>
                <div class="syfe-audio-transcribe__grid">
                    <label class="syfe-audio-transcribe__wide" title="每个任务可维护多个命名提示词档案并绑定 .md 来源笔记；选中档案后优先于下方手填提示词与内置默认">
                        当前任务提示词档案
                        <select class="b3-select" id="syfe-transcribe-postprofile">
                            <option value="">不使用档案（沿用下方手填提示词/内置默认）</option>
                        </select>
                        <span class="syfe-audio-transcribe__hint" id="syfe-transcribe-postprofile-hint"></span>
                    </label>
                </div>
                <div class="syfe-audio-transcribe__actions">
                    <button class="b3-button b3-button--outline" id="syfe-transcribe-postprofile-manage">管理提示词档案…</button>
                </div>
                <details class="syfe-audio-transcribe__prompts">
                    <summary>高级：自定义后处理提示词（留空使用内置默认）</summary>
                    <div class="syfe-audio-transcribe__grid">
                        <label class="syfe-audio-transcribe__wide">整理提示词（cleanup）
                            <textarea class="b3-text-field" id="syfe-transcribe-cleanup-prompt" rows="3" placeholder="留空使用默认清理提示词（修正标点/大小写/明显转写错误，不总结不翻译）"></textarea>
                        </label>
                        <label class="syfe-audio-transcribe__wide">摘要提示词（summary）
                            <textarea class="b3-text-field" id="syfe-transcribe-summary-prompt" rows="3" placeholder="留空使用默认摘要提示词（要点与待办事项）"></textarea>
                        </label>
                        <label class="syfe-audio-transcribe__wide">翻译提示词（translate）
                            <textarea class="b3-text-field" id="syfe-transcribe-translate-prompt" rows="3" placeholder="留空使用默认逐行翻译提示词（number|speaker|text）"></textarea>
                        </label>
                        <label class="syfe-audio-transcribe__wide">自定义指令（custom）
                            <textarea class="b3-text-field" id="syfe-transcribe-custom-prompt" rows="3" placeholder="留空使用默认自定义指令"></textarea>
                        </label>
                    </div>
                </details>
            </div>
            </details>
            <div class="syfe-audio-transcribe__actions">
                <button class="b3-button b3-button--outline" id="syfe-transcribe-save">保存设置</button>
                <button class="b3-button b3-button--cta" id="syfe-transcribe-start">开始转写</button>
                <button class="b3-button b3-button--text" id="syfe-transcribe-copy" disabled>复制文本</button>
            </div>
            <div class="syfe-audio-transcribe__cost" id="syfe-transcribe-cost">费用估算：待探测时长</div>
            <div class="syfe-audio-transcribe__session-cost" id="syfe-transcribe-session-cost">本次会话累计：暂无已计费记录</div>
            <div class="syfe-audio-transcribe__status" id="syfe-transcribe-status">准备就绪；API Key 只保存在本插件数据中</div>
            <div class="syfe-transcript-editor" id="syfe-transcript-editor">
                <div class="syfe-transcript-editor__head">
                    <span class="syfe-transcript-section-title">转写编辑</span>
                    <span class="syfe-transcript-editor__source" id="syfe-transcript-source">正在查找已有转写…</span>
                    <span class="syfe-transcript-editor__dirty" id="syfe-transcript-dirty"></span>
                </div>
                <div class="syfe-transcript-editor__empty" id="syfe-transcript-empty">
                    <div>未找到当前音频的同名转写文件（.transcript.json / .md / .srt / .vtt / .txt）。可点击「开始转写」后直接编辑，或从空白草稿开始。</div>
                    <button class="b3-button b3-button--outline" id="syfe-transcript-new">新建空白草稿</button>
                </div>
                <div id="syfe-transcript-body" hidden>
                    <div class="syfe-transcript-speakers">
                        <div class="syfe-transcript-speakers__head">
                            <span class="syfe-transcript-section-title">说话人</span>
                            <span class="syfe-transcript-hint">留空保留原标签；两位改成同一名字会合并</span>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-apply-speakers">应用说话人名称</button>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-undo-speakers" title="撤销最近一次说话人重命名（同步改写已输出的转写文件与笔记）">撤销上次重命名</button>
                            <label class="syfe-transcript-speakers__broad" title="笔记中没有该音频的时间链接时，允许重命名整篇笔记中的说话人片段"><input type="checkbox" id="syfe-transcript-allow-broad"> 无时间链接时改写整篇笔记</label>
                        </div>
                        <div class="syfe-transcript-speakers__profile">
                            <label>参与者名单
                                <select class="b3-select" id="syfe-transcript-profile-select"></select>
                            </label>
                            <input class="b3-text-field" id="syfe-transcript-profile-new" placeholder="新名单名称">
                            <button class="b3-button b3-button--outline" id="syfe-transcript-profile-create">新建名单</button>
                            <span class="syfe-transcript-hint" id="syfe-transcript-profile-hint"></span>
                        </div>
                        <div class="syfe-transcript-speakers__profile-manage">
                            <input class="b3-text-field" id="syfe-transcript-profile-rename" placeholder="重命名当前名单">
                            <button class="b3-button b3-button--outline" id="syfe-transcript-profile-rename-btn">重命名</button>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-profile-delete">删除名单</button>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-profile-up" title="上移当前名单">上移</button>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-profile-down" title="下移当前名单">下移</button>
                        </div>
                        <div class="syfe-transcript-speakers__profile-source">
                            <label>来源笔记（可选）
                                <input class="b3-text-field" id="syfe-transcript-profile-source" placeholder="留空为手填正文；或填 .md 笔记路径，正文读取自笔记并忽略 frontmatter">
                            </label>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-profile-reload">从笔记读取</button>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-profile-open">打开笔记</button>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-profile-clear-source">清除来源</button>
                        </div>
                        <textarea class="b3-text-field syfe-transcript-speakers__profile-body" id="syfe-transcript-profile-body" rows="2" placeholder="每行一个参与者姓名（转写时带入；应用名称后自动追加）" hidden></textarea>
                        <div class="syfe-transcript-speakers__list" id="syfe-transcript-speakers-list"></div>
                        <div class="syfe-transcript-speaker-status" id="syfe-transcript-speaker-status"></div>
                    </div>
                    <div class="syfe-transcript-segments">
                        <div class="syfe-transcript-toolbar">
                            <span class="syfe-transcript-section-title">段落</span>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-add">添加段落</button>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-merge" disabled>合并所选</button>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-delete" disabled>删除所选</button>
                            <button class="b3-button b3-button--outline" id="syfe-transcript-undo" disabled>撤销</button>
                            <span class="syfe-transcript-selected-count" id="syfe-transcript-selected-count">未选择</span>
                            <span class="syfe-transcript-hint">在段落文本中选中文字或放置光标后点「拆分」，可将选区/后半句拆出并分配说话人</span>
                        </div>
                        <div class="syfe-transcript-rows" id="syfe-transcript-rows"></div>
                    </div>
                    <div class="syfe-transcript-editor__actions">
                        <button class="b3-button b3-button--outline" id="syfe-transcript-save">保存修改</button>
                        <button class="b3-button b3-button--outline" id="syfe-transcript-export">导出副本为上方格式</button>
                        <span class="syfe-transcript-hint">保存修改会同步同名 JSON 源与已有其他格式文件，不修改原音频</span>
                    </div>
                    <div class="syfe-transcript-status" id="syfe-transcript-status"></div>
                </div>
            </div>
            <div class="syfe-audio-transcribe__preview-head">输出预览 <span>随上方「输出格式」与编辑内容更新</span></div>
            <textarea class="b3-text-field syfe-audio-transcribe__result" id="syfe-transcribe-result" readonly placeholder="转写结果会显示在这里…"></textarea>
            <div class="syfe-audio-transcribe__hint">OpenAI 兼容：POST <code>/audio/transcriptions</code>（OpenAI / Groq 等）；Deepgram：<code>/listen</code>；Gemini：<code>:generateContent</code>；本地 whisper.cpp：调用本机 whisper-cli（离线、免费）。转写结果会另存为新文件，不修改原音频。</div>
        </div>`,
        width: "920px",
        height: "88vh",
    });
    const el = dialog.element;
    const engineSel = el.querySelector("#syfe-transcribe-engine") as HTMLSelectElement;
    const modelInput = el.querySelector("#syfe-transcribe-model") as HTMLInputElement;
    const baseInput = el.querySelector("#syfe-transcribe-baseurl") as HTMLInputElement;
    const keyInput = el.querySelector("#syfe-transcribe-apikey") as HTMLInputElement;
    const localBoxEl = el.querySelector("#syfe-transcribe-local") as HTMLElement;
    const localBinInput = el.querySelector("#syfe-transcribe-local-bin") as HTMLInputElement;
    const localModelInput = el.querySelector("#syfe-transcribe-local-model") as HTMLInputElement;
    const localTimeoutInput = el.querySelector("#syfe-transcribe-local-timeout") as HTMLInputElement;
    const localExtraInput = el.querySelector("#syfe-transcribe-local-extra") as HTMLInputElement;
    const langInput = el.querySelector("#syfe-transcribe-language") as HTMLInputElement;
    const formatSel = el.querySelector("#syfe-transcribe-format") as HTMLSelectElement;
    const outDirInput = el.querySelector("#syfe-transcribe-outdir") as HTMLInputElement;
    const destinationSel = el.querySelector("#syfe-transcribe-destination") as HTMLSelectElement;
    const headingInput = el.querySelector("#syfe-transcribe-heading") as HTMLInputElement;
    const noteOptsEl = el.querySelector("#syfe-transcribe-noteopts") as HTMLElement;
    const includeTsInput = el.querySelector("#syfe-transcribe-includets") as HTMLInputElement;
    const tsLinksInput = el.querySelector("#syfe-transcribe-tslinks") as HTMLInputElement;
    const includeSpeakersInput = el.querySelector("#syfe-transcribe-includespeakers") as HTMLInputElement;
    const mergeSpeakerInput = el.querySelector("#syfe-transcribe-merge") as HTMLInputElement;
    const tsFormatInput = el.querySelector("#syfe-transcribe-tsformat") as HTMLInputElement;
    const speakerFormatInput = el.querySelector("#syfe-transcribe-speakerformat") as HTMLInputElement;
    const lineFormatInput = el.querySelector("#syfe-transcribe-lineformat") as HTMLInputElement;
    const chunkMbInput = el.querySelector("#syfe-transcribe-chunkmb") as HTMLInputElement;
    const dictionaryInput = el.querySelector("#syfe-transcribe-dictionary") as HTMLTextAreaElement;
    const dictSourceInput = el.querySelector("#syfe-transcribe-dict-source") as HTMLInputElement;
    const dictSourceHintEl = el.querySelector("#syfe-transcribe-dict-source-hint") as HTMLElement;
    const dictHintEl = el.querySelector("#syfe-transcribe-dict-hint") as HTMLElement;
    const moreEl = el.querySelector("#syfe-transcribe-more") as HTMLDetailsElement;
    const diarizeInput = el.querySelector("#syfe-transcribe-diarize") as HTMLInputElement;
    const summaryInput = el.querySelector("#syfe-transcribe-summary") as HTMLInputElement;
    const postTaskSel = el.querySelector("#syfe-transcribe-posttask") as HTMLSelectElement;
    const postOptsEl = el.querySelector("#syfe-transcribe-postopts") as HTMLElement;
    const targetLangLabel = el.querySelector("#syfe-transcribe-targetlang-label") as HTMLElement;
    const targetLangInput = el.querySelector("#syfe-transcribe-targetlang") as HTMLInputElement;
    const llmTokensInput = el.querySelector("#syfe-transcribe-llmtokens") as HTMLInputElement;
    const cleanupPromptInput = el.querySelector("#syfe-transcribe-cleanup-prompt") as HTMLTextAreaElement;
    const summaryPromptInput = el.querySelector("#syfe-transcribe-summary-prompt") as HTMLTextAreaElement;
    const translatePromptInput = el.querySelector("#syfe-transcribe-translate-prompt") as HTMLTextAreaElement;
    const customPromptInput = el.querySelector("#syfe-transcribe-custom-prompt") as HTMLTextAreaElement;
    const postProfileSel = el.querySelector("#syfe-transcribe-postprofile") as HTMLSelectElement;
    const postProfileHintEl = el.querySelector("#syfe-transcribe-postprofile-hint") as HTMLElement;
    const postProfileManageBtn = el.querySelector("#syfe-transcribe-postprofile-manage") as HTMLButtonElement;
    const autoChaptersInput = el.querySelector("#syfe-transcribe-autochapters") as HTMLInputElement;
    const advancedInput = el.querySelector("#syfe-transcribe-advanced") as HTMLInputElement;
    const ratioInput = el.querySelector("#syfe-transcribe-ratio") as HTMLInputElement;
    const showCostInput = el.querySelector("#syfe-transcribe-showcost") as HTMLInputElement;
    const costEl = el.querySelector("#syfe-transcribe-cost") as HTMLElement;
    const sessionCostEl = el.querySelector("#syfe-transcribe-session-cost") as HTMLElement;
    const saveBtn = el.querySelector("#syfe-transcribe-save") as HTMLButtonElement;
    const startBtn = el.querySelector("#syfe-transcribe-start") as HTMLButtonElement;
    const copyBtn = el.querySelector("#syfe-transcribe-copy") as HTMLButtonElement;
    const statusEl = el.querySelector("#syfe-transcribe-status") as HTMLElement;
    const resultEl = el.querySelector("#syfe-transcribe-result") as HTMLTextAreaElement;

    const editorEl = el.querySelector("#syfe-transcript-editor") as HTMLElement;
    const sourceEl = el.querySelector("#syfe-transcript-source") as HTMLElement;
    const dirtyEl = el.querySelector("#syfe-transcript-dirty") as HTMLElement;
    const emptyEl = el.querySelector("#syfe-transcript-empty") as HTMLElement;
    const newBtn = el.querySelector("#syfe-transcript-new") as HTMLButtonElement;
    const bodyEl = el.querySelector("#syfe-transcript-body") as HTMLElement;
    const speakersListEl = el.querySelector("#syfe-transcript-speakers-list") as HTMLElement;
    const speakerStatusEl = el.querySelector("#syfe-transcript-speaker-status") as HTMLElement;
    const applySpeakersBtn = el.querySelector("#syfe-transcript-apply-speakers") as HTMLButtonElement;
    const undoSpeakersBtn = el.querySelector("#syfe-transcript-undo-speakers") as HTMLButtonElement;
    const allowBroadChk = el.querySelector("#syfe-transcript-allow-broad") as HTMLInputElement;
    const profileSelect = el.querySelector("#syfe-transcript-profile-select") as HTMLSelectElement;
    const profileNewInput = el.querySelector("#syfe-transcript-profile-new") as HTMLInputElement;
    const profileCreateBtn = el.querySelector("#syfe-transcript-profile-create") as HTMLButtonElement;
    const profileHintEl = el.querySelector("#syfe-transcript-profile-hint") as HTMLElement;
    const profileBodyInput = el.querySelector("#syfe-transcript-profile-body") as HTMLTextAreaElement;
    const profileRenameInput = el.querySelector("#syfe-transcript-profile-rename") as HTMLInputElement;
    const profileRenameBtn = el.querySelector("#syfe-transcript-profile-rename-btn") as HTMLButtonElement;
    const profileDeleteBtn = el.querySelector("#syfe-transcript-profile-delete") as HTMLButtonElement;
    const profileUpBtn = el.querySelector("#syfe-transcript-profile-up") as HTMLButtonElement;
    const profileDownBtn = el.querySelector("#syfe-transcript-profile-down") as HTMLButtonElement;
    const profileSourceInput = el.querySelector("#syfe-transcript-profile-source") as HTMLInputElement;
    const profileReloadBtn = el.querySelector("#syfe-transcript-profile-reload") as HTMLButtonElement;
    const profileOpenBtn = el.querySelector("#syfe-transcript-profile-open") as HTMLButtonElement;
    const profileClearSourceBtn = el.querySelector("#syfe-transcript-profile-clear-source") as HTMLButtonElement;
    const addBtn = el.querySelector("#syfe-transcript-add") as HTMLButtonElement;
    const mergeBtn = el.querySelector("#syfe-transcript-merge") as HTMLButtonElement;
    const deleteBtn = el.querySelector("#syfe-transcript-delete") as HTMLButtonElement;
    const undoBtn = el.querySelector("#syfe-transcript-undo") as HTMLButtonElement;
    const selectedCountEl = el.querySelector("#syfe-transcript-selected-count") as HTMLElement;
    const rowsEl = el.querySelector("#syfe-transcript-rows") as HTMLElement;
    const saveEditBtn = el.querySelector("#syfe-transcript-save") as HTMLButtonElement;
    const exportBtn = el.querySelector("#syfe-transcript-export") as HTMLButtonElement;
    const transcriptStatusEl = el.querySelector("#syfe-transcript-status") as HTMLElement;

    let loaded: AudioTranscribeSettings = {...DEFAULT_AUDIO_TRANSCRIBE_SETTINGS};
    let lastResult: TranscribeFileResult | null = null;
    let transcriptDoc: AudioTranscriptDocument | null = null;
    let rows: EditorRow[] = [];
    let nextRowKey = 1;
    let selectedKeys = new Set<number>();
    let history: EditorRow[][] = [];
    let splittingKey: number | null = null;
    let splitDraft: SplitDraft | null = null;
    let speakerDraft: Record<string, string> = {};
    let speakerListCache: SpeakerSummary[] = [];
    let participantSettings: AudioParticipantSettings = normalizeAudioParticipantSettings(null);
    let activeProfileId = "";
    let profileUnreadIds = new Set<string>();
    let profileHintOverride = "";
    let profileHintIsError = false;
    let recordingParticipants: string[] = [];
    let savedSignature = "";
    let previewTimer: any = null;
    let loadSeq = 0;

    // 试听（隐藏 Audio 元素，按区间播放：说话人最短 4 秒最长 15 秒）
    let previewAudio: HTMLAudioElement | null = null;
    let previewObjectUrl: string | null = null;
    let previewLoading: Promise<HTMLAudioElement> | null = null;
    let previewStopAt: number | null = null;
    let probedDuration: number | null = null;
    let probedDurationPromise: Promise<number | null> | null = null;
    const costModels = {summaryModel: "", chapterModel: ""};
    let postProcessConfig: AudioPostProcessProfileConfig = {version: 1, profiles: [], selected: {}};

    const currentPromptTask = () => {
        const raw = postTaskSel.value;
        return isPostProcessPromptTask(raw) ? raw : null;
    };
    const renderPostProcessProfileSelect = () => {
        const task = currentPromptTask();
        if (!task) {
            postProfileSel.innerHTML = `<option value="">先选择 LLM 后处理任务</option>`;
            postProfileSel.disabled = true;
            postProfileHintEl.textContent = "";
            return;
        }
        postProfileSel.disabled = false;
        const profiles = postProcessConfig.profiles.filter(p => p.task === task);
        const selectedId = String(postProcessConfig.selected[task] || "");
        postProfileSel.innerHTML = `<option value="">不使用档案（沿用下方手填提示词/内置默认）</option>` +
            profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.sourcePath ? "（来源笔记）" : ""}</option>`).join("");
        postProfileSel.value = profiles.some(p => p.id === selectedId) ? selectedId : "";
        const selected = profiles.find(p => p.id === selectedId);
        if (!selected) {
            postProfileHintEl.textContent = `未选择 ${postProcessPromptTaskLabel(task)} 档案：沿用下方手填提示词或内置默认`;
        } else if (selected.sourcePath) {
            postProfileHintEl.textContent = `每次后处理前读取来源笔记 ${selected.sourcePath} 正文（忽略 frontmatter）；失败沿用上次缓存`;
        } else {
            postProfileHintEl.textContent = `使用提示词档案「${selected.name}」（优先于下方手填提示词与内置默认）`;
        }
    };

    const readPostTask = () => postTaskSel.value === "off"
        ? null
        : normalizeLlmPostProcessTask(postTaskSel.value);
    const readForm = (): AudioTranscribeSettings => {
        const postTask = readPostTask();
        return {
            version: 1,
            engine: engineSel.value as AudioTranscribeEngine,
            baseUrl: baseInput.value.trim(),
            apiKey: keyInput.value.trim(),
            model: modelInput.value.trim(),
            quickNoteEngine: loaded.quickNoteEngine || "",
            quickNoteBaseUrl: loaded.quickNoteBaseUrl || "",
            quickNoteApiKey: loaded.quickNoteApiKey || "",
            quickNoteModel: loaded.quickNoteModel || "",
            localWhisperBinaryPath: localBinInput.value.trim(),
            localWhisperModelPath: localModelInput.value.trim(),
            localWhisperExtraArgs: localExtraInput.value.trim(),
            localWhisperTimeoutMinutes: Number(localTimeoutInput.value),
            liveMarkerScreenshotEnabled: loaded.liveMarkerScreenshotEnabled,
            liveMarkerWindowName: loaded.liveMarkerWindowName,
            language: langInput.value.trim(),
            diarize: diarizeInput.checked,
            outputFormat: formatSel.value as AudioTranscribeSettings["outputFormat"],
            outputDir: outDirInput.value.trim(),
            transcriptDestination: normalizeTranscriptDestination(destinationSel.value),
            transcriptHeading: headingInput.value.trim(),
            transcriptIncludeTimestamps: includeTsInput.checked,
            transcriptTimestampLinks: tsLinksInput.checked,
            transcriptIncludeSpeakers: includeSpeakersInput.checked,
            transcriptMergeConsecutiveSpeaker: mergeSpeakerInput.checked,
            transcriptTimestampFormat: tsFormatInput.value.trim() || "{time}",
            transcriptSpeakerFormat: speakerFormatInput.value.trim() || "**{speaker}**",
            transcriptLineFormat: lineFormatInput.value.trim() || "{timestamp} {speaker} {text}",
            llmSummary: postTask === "summary",
            autoChapters: autoChaptersInput.checked,
            chunkMb: Number(chunkMbInput.value),
            dictionary: dictionaryInput.value,
            dictionaryNotePath: normalizeProfileSourcePath(dictSourceInput.value),
            advancedEnabled: advancedInput.checked,
            advancedMinRatio: Number(ratioInput.value),
            showCostEstimates: showCostInput.checked,
            postProcessEnabled: postTask !== null,
            postProcessTask: postTask || "cleanup",
            postProcessTargetLanguage: targetLangInput.value.trim() || "English",
            llmCleanupPrompt: cleanupPromptInput.value.trim(),
            llmSummaryPrompt: summaryPromptInput.value.trim(),
            llmTranslatePrompt: translatePromptInput.value.trim(),
            llmCustomPrompt: customPromptInput.value.trim(),
            llmMaxTokens: Number(llmTokensInput.value),
        };
    };

    const syncEngineFields = () => {
        const local = engineSel.value === "local";
        if (localBoxEl) localBoxEl.hidden = !local;
        baseInput.disabled = local;
        keyInput.disabled = local;
        modelInput.disabled = local;
        baseInput.placeholder = local ? "本地引擎无需接口地址" : "https://api.openai.com/v1";
        keyInput.placeholder = local ? "本地引擎无需 API Key" : "sk-…";
        modelInput.placeholder = local ? "local" : "whisper-1";
    };

    const updatePostOptsVisibility = () => {
        const task = postTaskSel.value;
        postOptsEl.hidden = task === "off";
        targetLangLabel.hidden = task !== "translate";
    };

    const updateNoteOptsVisibility = () => {
        const destination = normalizeTranscriptDestination(destinationSel.value);
        noteOptsEl.hidden = destination !== "note" && destination !== "both";
    };

    const updateDictSourceHint = () => {
        if (!dictSourceHintEl) return;
        const raw = dictSourceInput.value.trim();
        if (!raw) {
            dictSourceHintEl.textContent = "未设置来源笔记：使用上方手填词典";
            return;
        }
        const path = normalizeProfileSourcePath(raw);
        dictSourceHintEl.textContent = path
            ? `每次转写前读取来源笔记 ${path} 正文（忽略 frontmatter）；读取失败沿用上方已保存词典`
            : "来源必须是 .md 笔记路径，否则不会生效";
    };

    const currentFormEngineReady = () => {
        const merged = normalizeAudioTranscribeSettings({
            ...loaded,
            engine: engineSel.value,
            model: modelInput.value,
            baseUrl: baseInput.value,
            apiKey: keyInput.value,
        });
        return audioTranscribeReady(merged).ok;
    };
    const syncMoreAutoOpen = () => {
        if (!moreEl) return;
        // 参考 audio-recorder TranscriptionModal：More options 默认折叠；当前转写引擎不可用（缺 Key/模型）时自动展开。
        moreEl.open = !currentFormEngineReady();
    };

    const fillForm = (s: AudioTranscribeSettings) => {
        engineSel.value = s.engine;
        baseInput.value = s.baseUrl;
        keyInput.value = s.apiKey;
        modelInput.value = s.model;
        localBinInput.value = s.localWhisperBinaryPath || "";
        localModelInput.value = s.localWhisperModelPath || "";
        localTimeoutInput.value = String(s.localWhisperTimeoutMinutes || 120);
        localExtraInput.value = s.localWhisperExtraArgs || "";
        syncEngineFields();
        langInput.value = s.language;
        formatSel.value = s.outputFormat;
        outDirInput.value = s.outputDir;
        destinationSel.value = s.transcriptDestination;
        headingInput.value = s.transcriptHeading;
        includeTsInput.checked = s.transcriptIncludeTimestamps !== false;
        tsLinksInput.checked = s.transcriptTimestampLinks !== false;
        includeSpeakersInput.checked = s.transcriptIncludeSpeakers !== false;
        mergeSpeakerInput.checked = s.transcriptMergeConsecutiveSpeaker !== false;
        tsFormatInput.value = s.transcriptTimestampFormat || "";
        speakerFormatInput.value = s.transcriptSpeakerFormat || "";
        lineFormatInput.value = s.transcriptLineFormat || "";
        diarizeInput.checked = s.diarize;
        const effectiveTask = effectivePostProcessTask(s);
        postTaskSel.value = effectiveTask ?? "off";
        summaryInput.checked = effectiveTask === "summary";
        targetLangInput.value = s.postProcessTargetLanguage || "English";
        llmTokensInput.value = String(s.llmMaxTokens || 4096);
        cleanupPromptInput.value = s.llmCleanupPrompt || "";
        summaryPromptInput.value = s.llmSummaryPrompt || "";
        translatePromptInput.value = s.llmTranslatePrompt || "";
        customPromptInput.value = s.llmCustomPrompt || "";
        autoChaptersInput.checked = s.autoChapters;
        chunkMbInput.value = String(s.chunkMb || 24);
        dictionaryInput.value = s.dictionary || "";
        dictSourceInput.value = s.dictionaryNotePath || "";
        updateDictSourceHint();
        advancedInput.checked = s.advancedEnabled === true;
        ratioInput.value = String(s.advancedMinRatio || 0.8);
        showCostInput.checked = s.showCostEstimates !== false;
        updatePostOptsVisibility();
        updateNoteOptsVisibility();
        renderPostProcessProfileSelect();
        syncMoreAutoOpen();
    };

    const probeAudioDuration = (): Promise<number | null> => {
        if (probedDuration !== null) return Promise.resolve(probedDuration);
        if (!probedDurationPromise) {
            probedDurationPromise = (async () => {
                try {
                    const data = await readBinaryFile(audioPath);
                    const blob = new Blob([data], {type: audioMimeOf(audioPath)});
                    const url = URL.createObjectURL(blob);
                    const value = await new Promise<number | null>(resolve => {
                        const audio = new Audio();
                        const done = (v: number | null) => {
                            audio.onloadedmetadata = null;
                            audio.onerror = null;
                            URL.revokeObjectURL(url);
                            resolve(v);
                        };
                        audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null);
                        audio.onerror = () => done(null);
                        audio.src = url;
                    });
                    probedDuration = value;
                    return value;
                } catch {
                    return null;
                }
            })();
        }
        return probedDurationPromise;
    };

    const refreshCostModels = async () => {
        try {
            const state = await loadModelHub(plugin);
            const model = chatModel(state);
            costModels.summaryModel = String((model as any)?.model || (model as any)?.name || "");
            const chapterSettings = await loadAudioChapterSettings(plugin);
            const chapterModel = resolveChapterModel(state, chapterSettings.modelRef);
            costModels.chapterModel = String((chapterModel as any)?.model || (chapterModel as any)?.name || "");
        } catch {
            costModels.summaryModel = "";
            costModels.chapterModel = "";
        }
    };

    let costInfoSeq = 0;
    const updateCostInfo = async () => {
        const seq = ++costInfoSeq;
        const form = readForm();
        const glossary = parseDictionary(form.dictionary);
        const plan = planDictionaryBias(form.engine, form.model, glossary);
        const warning = describeDictionaryOmission(plan);
        dictHintEl.textContent = glossary.length
            ? (warning || `自定义词典：${glossary.length} 个词，当前模型将应用 ${plan.applied.length} 个`)
            : "";
        costEl.hidden = !form.showCostEstimates;
        sessionCostEl.hidden = !form.showCostEstimates;
        if (!form.showCostEstimates) {
            costEl.textContent = "";
            sessionCostEl.textContent = "";
            return;
        }
        const duration = await probeAudioDuration();
        if (seq !== costInfoSeq || !el.isConnected) return;
        const current = readForm();
        const estimate = buildCostEstimate(current, duration, {
            summaryModel: costModels.summaryModel,
            chapterModel: costModels.chapterModel,
        });
        costEl.textContent = formatCostEstimate(estimate);
        sessionCostEl.textContent = formatSessionCostSummary(sharedTranscriptionCostTracker.summary());
    };

    const cloneRows = (list: readonly EditorRow[]): EditorRow[] => list.map(row => ({...row}));

    const rowsSignature = (): string => JSON.stringify(rows.map(row => [row.startText, row.endText, row.speaker, row.text]));

    const rowsFromSegments = (segments: readonly TranscriptEditSegment[]): EditorRow[] => segments.map(seg => ({
        key: nextRowKey++,
        startText: formatEditableTime(seg.start),
        endText: formatEditableTime(seg.end),
        speaker: seg.speaker || "",
        text: seg.text,
        ...(seg.sourceRaw ? {sourceRaw: seg.sourceRaw} : {}),
    }));

    const rowToSegment = (row: EditorRow): TranscriptEditSegment => {
        const start = parseEditableTime(row.startText);
        const end = parseEditableTime(row.endText);
        const speaker = row.speaker.trim();
        return {
            start: start === null ? NaN : start,
            end: end === null ? NaN : end,
            text: row.text,
            ...(speaker ? {speaker} : {}),
            ...(row.sourceRaw ? {sourceRaw: row.sourceRaw} : {}),
        };
    };

    const rowsToSegments = (): TranscriptEditSegment[] => rows.map(rowToSegment);

    const markDirty = () => {
        if (!transcriptDoc) {
            dirtyEl.textContent = "";
            dirtyEl.className = "syfe-transcript-editor__dirty";
            return;
        }
        const dirty = rowsSignature() !== savedSignature;
        dirtyEl.textContent = dirty ? "未保存修改" : "已保存";
        dirtyEl.className = `syfe-transcript-editor__dirty${dirty ? " is-dirty" : ""}`;
    };

    const updateSourceLabel = () => {
        if (!transcriptDoc) {
            sourceEl.textContent = "未找到同名转写文件";
            return;
        }
        if (transcriptDoc.path) {
            sourceEl.innerHTML = `来源：<code>${esc(transcriptDoc.path)}</code> · ${rows.length} 段`;
        } else {
            sourceEl.textContent = "空白草稿（保存后写入音频同目录/设置输出目录）";
        }
    };

    const updateToolbar = () => {
        const count = selectedKeys.size;
        selectedCountEl.textContent = count ? `已选 ${count} 段` : "未选择";
        mergeBtn.disabled = count < 2;
        deleteBtn.disabled = count === 0;
        undoBtn.disabled = history.length === 0;
    };

    const renderPreview = () => {
        if (transcriptDoc) {
            const segs = rowsToSegments();
            const error = validateTranscriptSegments(segs);
            if (error) {
                const text = rows.map(row => row.text.trim()).filter(Boolean).join("\n");
                resultEl.value = `（尚未通过校验：${error}）\n\n${text}`;
            } else {
                const fmt = (formatSel.value as AudioTranscriptFormat) || transcriptDoc.format;
                resultEl.value = serializeTranscriptDocument({...transcriptDoc, segments: segs}, fmt);
            }
            copyBtn.disabled = !rows.some(row => row.text.trim());
            return;
        }
        if (lastResult) {
            resultEl.value = lastResult.result.text;
            copyBtn.disabled = !lastResult.result.text.trim();
            return;
        }
        resultEl.value = "";
        copyBtn.disabled = true;
    };

    const schedulePreview = () => {
        if (previewTimer) clearTimeout(previewTimer);
        previewTimer = setTimeout(() => {
            previewTimer = null;
            renderPreview();
        }, 150);
    };

    const activeParticipantProfile = () => participantSettings.profiles.find(p => p.id === activeProfileId) || null;

    const speakerSuggestionNames = (): string[] => {
        const out: string[] = [];
        const seen = new Set<string>();
        const add = (raw: string) => {
            const name = String(raw || "").trim();
            if (!name || seen.has(name)) return;
            seen.add(name);
            out.push(name);
        };
        for (const row of rows) add(row.speaker);
        for (const name of recordingParticipants) add(name);
        for (const name of participantsOfProfile(activeParticipantProfile())) add(name);
        return out;
    };

    const setProfileHint = (text: string, error = false) => {
        profileHintOverride = text;
        profileHintIsError = error;
        if (profileHintEl) {
            profileHintEl.textContent = text;
            profileHintEl.className = `syfe-transcript-hint${error ? " is-error" : ""}`;
        }
    };

    const clearProfileHint = () => {
        profileHintOverride = "";
        profileHintIsError = false;
    };

    const renderParticipantProfileUI = () => {
        if (!profileSelect) return;
        const profiles = participantSettings.profiles;
        if (activeProfileId && !profiles.some(p => p.id === activeProfileId)) activeProfileId = "";
        profileSelect.innerHTML = [
            `<option value="">本次录音（不带名单）</option>`,
            ...profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.sourcePath ? `（笔记：${esc(basename(p.sourcePath))}）` : ""}</option>`),
        ].join("");
        profileSelect.value = activeProfileId;
        const profile = activeParticipantProfile();
        const index = profile ? profiles.findIndex(p => p.id === profile.id) : -1;
        if (profileBodyInput) {
            profileBodyInput.hidden = !profile;
            profileBodyInput.disabled = !!profile?.sourcePath;
            if (profile && profileBodyInput.value !== profile.body) profileBodyInput.value = profile.body;
            if (!profile) profileBodyInput.value = "";
            profileBodyInput.placeholder = profile?.sourcePath
                ? "正文来自来源笔记，修改笔记后点「从笔记读取」；应用名称时自动追加进笔记"
                : "每行一个参与者姓名（转写时带入；应用名称后自动追加）";
        }
        if (profileSourceInput) profileSourceInput.value = profile?.sourcePath || "";
        if (profileRenameInput) {
            profileRenameInput.value = profile?.name || "";
            profileRenameInput.disabled = !profile;
        }
        if (profileRenameBtn) profileRenameBtn.disabled = !profile;
        if (profileDeleteBtn) profileDeleteBtn.disabled = !profile;
        if (profileUpBtn) profileUpBtn.disabled = index <= 0;
        if (profileDownBtn) profileDownBtn.disabled = index < 0 || index >= profiles.length - 1;
        if (profileReloadBtn) profileReloadBtn.disabled = !profile?.sourcePath;
        if (profileOpenBtn) profileOpenBtn.disabled = !profile?.sourcePath;
        if (profileClearSourceBtn) profileClearSourceBtn.disabled = !profile?.sourcePath;
        if (profileSourceInput) profileSourceInput.disabled = !profile;
        if (profileHintEl) {
            const count = profile ? participantsOfProfile(profile).length : recordingParticipants.length;
            let text: string;
            if (profileHintOverride) {
                text = profileHintOverride;
            } else if (profile) {
                const noteInfo = profile.sourcePath
                    ? (profileUnreadIds.has(profile.id)
                        ? `；无法读取来源笔记 ${profile.sourcePath}，暂用上次正文`
                        : `；正文来自笔记 ${profile.sourcePath}`)
                    : "";
                text = `已选「${profile.name}」：${count} 人${noteInfo}；转写时带入，应用名称后自动记住新名字`;
            } else {
                text = recordingParticipants.length
                    ? `本次录音已有参与者 ${recordingParticipants.length} 人；应用名称时只记录到本次录音`
                    : "可选择参与者名单用于姓名建议；应用名称时自动记住新名字";
            }
            profileHintEl.textContent = text;
            profileHintEl.className = `syfe-transcript-hint${profileHintIsError || (!profileHintOverride && activeProfileId && profileUnreadIds.has(activeProfileId)) ? " is-error" : ""}`;
        }
        const body = profileBodyInput;
        if (body) body.title = profile
            ? (profile.sourcePath ? "正文读取自来源笔记" : "每行一个参与者姓名；失焦保存")
            : "";
    };

    const updateSpeakerStatus = () => {
        if (!speakerListCache.length) {
            speakerStatusEl.textContent = "";
            speakerStatusEl.className = "syfe-transcript-speaker-status";
            return;
        }
        const entries: SpeakerNameEntry[] = speakerListCache.map((summary, idx) => {
            const input = speakersListEl.querySelector(`[data-speaker-name="${idx}"]`) as HTMLInputElement | null;
            return {label: summary.label, name: input ? input.value : (speakerDraft[summary.label] || "")};
        });
        const check = validateSpeakerRename(entries);
        if (!check.ok) {
            speakerStatusEl.textContent = check.error || "说话人名称无效";
            speakerStatusEl.className = "syfe-transcript-speaker-status is-error";
            return;
        }
        const changed = entries.filter(entry => (entry.name.trim() || entry.label) !== entry.label);
        if (check.merges.length) {
            speakerStatusEl.textContent = `将合并 ${check.merges.length} 组说话人：${check.merges.map(m => `${m.labels.join(" + ")} → ${m.name}`).join("；")}`;
            speakerStatusEl.className = "syfe-transcript-speaker-status is-warn";
        } else if (changed.length) {
            speakerStatusEl.textContent = `将重命名 ${changed.length} 位说话人`;
            speakerStatusEl.className = "syfe-transcript-speaker-status";
        } else {
            speakerStatusEl.textContent = "";
            speakerStatusEl.className = "syfe-transcript-speaker-status";
        }
    };

    const renderSpeakers = () => {
        speakerListCache = collectSpeakerSummaries(rowsToSegments());
        if (!speakerListCache.length) {
            speakersListEl.innerHTML = `<div class="syfe-transcript-hint">当前转写没有说话人标签；可在段落右侧的「说话人」输入框中添加。</div>`;
            updateSpeakerStatus();
            return;
        }
        speakersListEl.innerHTML = speakerListCache.map((summary, idx) => `
            <div class="syfe-transcript-speaker" data-speaker-row="${idx}">
                <span class="syfe-transcript-speaker__label">${esc(summary.label)}</span>
                <span class="syfe-transcript-speaker__meta">${summary.count} 段 · 首次 ${esc(formatEditableTime(summary.firstStart))}</span>
                <input class="b3-text-field syfe-transcript-speaker__name" data-speaker-name="${idx}"
                    list="syfe-transcript-speaker-options" data-speaker-label="${esc(summary.label)}" placeholder="保留原标签"
                    value="${esc(speakerDraft[summary.label] || "")}">
                <button class="b3-button b3-button--text syfe-transcript-speaker__preview" data-speaker-preview="${idx}" title="试听该说话人的首次连续发言">试听</button>
            </div>`).join("");
        updateSpeakerStatus();
    };

    const splitPanelHtml = (row: EditorRow, rowIndex: number): string => {
        const draft = splitDraft;
        if (!draft) return "";
        const seg = rowToSegment(row);
        const selectedMode = !!draft.selected;
        const parts: Array<{name: "before" | "selected" | "after"; label: string; text: string; speaker: string}> = [];
        if (draft.before) parts.push({name: "before", label: "前段", text: draft.before, speaker: draft.speakerBefore});
        if (draft.selected) parts.push({name: "selected", label: "选中段（拆分出去）", text: draft.selected, speaker: draft.speakerSelected});
        if (draft.after) parts.push({name: "after", label: "后段", text: draft.after, speaker: draft.speakerAfter});
        const timesHtml = selectedMode
            ? `${draft.before
                ? `<label>选中开始 <input class="b3-text-field" data-split-time="start" value="${esc(draft.startText)}" placeholder="m:ss"></label>`
                : `<span class="syfe-transcript-hint">选中开始 = 原段落开始 ${esc(formatEditableTime(seg.start))}</span>`}
               ${draft.after
                ? `<label>选中结束 <input class="b3-text-field" data-split-time="end" value="${esc(draft.endText)}" placeholder="m:ss"></label>`
                : `<span class="syfe-transcript-hint">选中结束 = 原段落结束 ${esc(formatEditableTime(seg.end))}</span>`}`
            : `<label>分界时间 <input class="b3-text-field" data-split-time="boundary" value="${esc(draft.boundaryText)}" placeholder="m:ss"></label>
               <span class="syfe-transcript-hint">前段 ${esc(formatEditableTime(seg.start))} → 分界 → 后段 ${esc(formatEditableTime(seg.end))}</span>`;
        return `<div class="syfe-transcript-split" data-split-key="${row.key}">
            <div class="syfe-transcript-split__title">拆分第 ${rowIndex + 1} 段（${selectedMode ? "三段/选中段拆分" : "两段拆分"}）</div>
            <div class="syfe-transcript-split__times">${timesHtml}</div>
            <div class="syfe-transcript-split__parts">
                ${parts.map(part => `<div class="syfe-transcript-split__part" data-split-part="${part.name}">
                    <div class="syfe-transcript-split__part-head">
                        <span>${esc(part.label)}</span>
                        <input class="b3-text-field syfe-transcript-split__speaker" data-split-speaker="${part.name}"
                            list="syfe-transcript-speaker-options" value="${esc(part.speaker)}" placeholder="说话人（可留空）">
                    </div>
                    <textarea class="b3-text-field syfe-transcript-split__text" data-split-text="${part.name}" rows="2" spellcheck="false">${esc(part.text)}</textarea>
                </div>`).join("")}
            </div>
            <div class="syfe-transcript-split__error" data-split-error></div>
            <div class="syfe-transcript-split__actions">
                <button class="b3-button b3-button--cta" data-split-confirm>确认拆分</button>
                <button class="b3-button b3-button--text" data-split-cancel>取消</button>
            </div>
        </div>`;
    };

    const renderRows = () => {
        const speakerOptions = speakerSuggestionNames();
        const datalist = `<datalist id="syfe-transcript-speaker-options">${speakerOptions.map(name => `<option value="${esc(name)}"></option>`).join("")}</datalist>`;
        if (!rows.length) {
            rowsEl.innerHTML = `${datalist}<div class="syfe-transcript-empty-rows">暂无段落，点击工具栏「添加段落」开始编辑。</div>`;
            return;
        }
        rowsEl.innerHTML = datalist + rows.map((row, idx) => `
            <div class="syfe-transcript-row${selectedKeys.has(row.key) ? " is-selected" : ""}" data-row-key="${row.key}">
                <div class="syfe-transcript-row__main">
                    <input type="checkbox" class="syfe-transcript-row__check" ${selectedKeys.has(row.key) ? "checked" : ""} title="选择用于合并/删除">
                    <span class="syfe-transcript-row__index">${idx + 1}</span>
                    <input class="b3-text-field syfe-transcript-row__start" value="${esc(row.startText)}" title="开始时间（m:ss / h:mm:ss 或秒）" aria-label="开始时间">
                    <span class="syfe-transcript-row__sep">→</span>
                    <input class="b3-text-field syfe-transcript-row__end" value="${esc(row.endText)}" title="结束时间" aria-label="结束时间">
                    <input class="b3-text-field syfe-transcript-row__speaker" list="syfe-transcript-speaker-options" value="${esc(row.speaker)}" placeholder="说话人" aria-label="说话人">
                    <textarea class="b3-text-field syfe-transcript-row__text" rows="2" spellcheck="false" placeholder="转写文本…">${esc(row.text)}</textarea>
                    <button class="b3-button b3-button--text syfe-transcript-row__play" title="试听此段">▶</button>
                    <button class="b3-button b3-button--text syfe-transcript-row__split" title="在文本中选中文字或放好光标后点击拆分">拆分</button>
                    <button class="b3-button b3-button--text syfe-transcript-row__remove" title="删除此段">删</button>
                </div>
                ${row.key === splittingKey ? splitPanelHtml(row, idx) : ""}
            </div>`).join("");
    };

    const renderAll = () => {
        const active = !!transcriptDoc;
        emptyEl.hidden = active;
        bodyEl.hidden = !active;
        if (!active) {
            sourceEl.textContent = "正在查找已有转写…";
            dirtyEl.textContent = "";
            updateToolbar();
            renderPreview();
            return;
        }
        updateSourceLabel();
        renderSpeakers();
        renderRows();
        updateToolbar();
        markDirty();
        renderPreview();
    };

    const setTranscriptDocument = (doc: AudioTranscriptDocument) => {
        transcriptDoc = doc;
        rows = rowsFromSegments(doc.segments);
        selectedKeys = new Set();
        history = [];
        splittingKey = null;
        splitDraft = null;
        speakerDraft = {};
        savedSignature = rowsSignature();
        transcriptStatusEl.textContent = doc.path ? `已载入 ${doc.path}` : "";
        transcriptStatusEl.className = "syfe-transcript-status";
        renderAll();
    };

    const clearDocument = () => {
        transcriptDoc = null;
        rows = [];
        selectedKeys = new Set();
        history = [];
        splittingKey = null;
        splitDraft = null;
        speakerDraft = {};
        savedSignature = "";
        renderAll();
    };

    const pushHistory = () => {
        history.push(cloneRows(rows));
        if (history.length > 30) history.shift();
        updateToolbar();
    };

    const applyRows = (nextRows: EditorRow[], message?: string) => {
        pushHistory();
        rows = nextRows;
        selectedKeys = new Set();
        splittingKey = null;
        splitDraft = null;
        renderRows();
        renderSpeakers();
        updateToolbar();
        markDirty();
        schedulePreview();
        updateSourceLabel();
        if (message) {
            transcriptStatusEl.textContent = message;
            transcriptStatusEl.className = "syfe-transcript-status";
        }
    };

    const setTranscriptError = (message: string) => {
        transcriptStatusEl.textContent = message;
        transcriptStatusEl.className = "syfe-transcript-status is-error";
    };

    const getPreviewAudio = (): Promise<HTMLAudioElement> => {
        if (previewAudio) return Promise.resolve(previewAudio);
        if (previewLoading) return previewLoading;
        previewLoading = (async () => {
            const audio = document.createElement("audio");
            audio.preload = "auto";
            let src = audioPath;
            if (!/^https?:\/\//i.test(audioPath)) {
                const data = await readBinaryFile(audioPath);
                const blob = new Blob([data], {type: audioMimeOf(audioPath)});
                previewObjectUrl = URL.createObjectURL(blob);
                src = previewObjectUrl;
            }
            audio.src = src;
            audio.addEventListener("timeupdate", () => {
                if (previewStopAt !== null && audio.currentTime >= previewStopAt) {
                    audio.pause();
                    previewStopAt = null;
                }
            });
            previewAudio = audio;
            return audio;
        })().catch(err => {
            previewLoading = null;
            throw err;
        });
        return previewLoading;
    };

    const playAudioRange = async (start: number, end: number) => {
        const from = Math.max(0, Number(start) || 0);
        const to = Math.max(from + 0.2, Number(end) || from + 4);
        try {
            const audio = await getPreviewAudio();
            const seekAndPlay = () => {
                try {
                    audio.currentTime = from;
                } catch {
                    // 忽略定位失败
                }
                previewStopAt = to;
                const played = audio.play();
                if (played && typeof played.catch === "function") {
                    played.catch((e: any) => {
                        transcriptStatusEl.textContent = `试听失败：${e?.message || e}`;
                        transcriptStatusEl.className = "syfe-transcript-status is-error";
                    });
                }
            };
            if (audio.readyState >= 1) {
                seekAndPlay();
            } else {
                const onMeta = () => {
                    audio.removeEventListener("loadedmetadata", onMeta);
                    seekAndPlay();
                };
                audio.addEventListener("loadedmetadata", onMeta);
                try {
                    audio.load();
                } catch {
                    // 忽略
                }
            }
            transcriptStatusEl.textContent = `正在试听 ${formatEditableTime(from)} – ${formatEditableTime(to)}`;
            transcriptStatusEl.className = "syfe-transcript-status";
        } catch (e: any) {
            setTranscriptError(`试听失败：${e?.message || e}`);
        }
    };

    const cleanupPreview = () => {
        if (previewTimer) {
            clearTimeout(previewTimer);
            previewTimer = null;
        }
        previewStopAt = null;
        if (previewAudio) {
            try {
                previewAudio.pause();
                previewAudio.removeAttribute("src");
                previewAudio.load();
            } catch {
                // 忽略
            }
            previewAudio = null;
        }
        if (previewObjectUrl) {
            try {
                URL.revokeObjectURL(previewObjectUrl);
            } catch {
                // 忽略
            }
            previewObjectUrl = null;
        }
        previewLoading = null;
    };

    const readSpeakerEntries = (): SpeakerNameEntry[] => speakerListCache.map((summary, idx) => {
        const input = speakersListEl.querySelector(`[data-speaker-name="${idx}"]`) as HTMLInputElement | null;
        return {label: summary.label, name: input ? input.value : (speakerDraft[summary.label] || "")};
    });

    const rowsWithRenames = (renames: ReadonlyArray<{from: string; to: string}>): {next: EditorRow[]; changed: boolean} => {
        const map = new Map(renames.map(r => [r.from, r.to]));
        let changed = false;
        const next = rows.map(row => {
            const label = row.speaker.trim();
            const target = label ? map.get(label) : undefined;
            if (target && target !== label) {
                changed = true;
                return {...row, speaker: target};
            }
            return {...row};
        });
        return {next, changed};
    };

    const applySpeakerRename = async () => {
        if (!transcriptDoc || !speakerListCache.length || applySpeakersBtn.disabled) return;
        const entries = readSpeakerEntries();
        const check = validateSpeakerRename(entries);
        if (!check.ok) {
            speakerStatusEl.textContent = check.error || "说话人名称无效";
            speakerStatusEl.className = "syfe-transcript-speaker-status is-error";
            showMessage(check.error || "说话人名称无效", 3200, "error");
            return;
        }
        const audioPath = transcriptDoc.audioPath;
        const roster = deriveSpeakerRoster(rowsToSegments());
        const allowBroad = !!allowBroadChk?.checked;
        const profileId = activeProfileId;
        applySpeakersBtn.disabled = true;
        try {
            let outcome = await renameAudioTranscriptSpeakers(plugin, audioPath, entries, {roster, allowBroad, profileId});
            if (outcome.kind === "needs-confirm") {
                const ok = typeof window !== "undefined" && typeof window.confirm === "function"
                    ? window.confirm(`${outcome.message}\n合并后无法通过撤销恢复被合并的标签，是否继续？`)
                    : false;
                if (!ok) {
                    speakerStatusEl.textContent = "已取消合并";
                    speakerStatusEl.className = "syfe-transcript-speaker-status";
                    return;
                }
                outcome = await renameAudioTranscriptSpeakers(plugin, audioPath, entries, {roster, allowBroad, allowMerges: true, profileId});
            }
            if (outcome.kind === "refused") {
                speakerStatusEl.textContent = outcome.message;
                speakerStatusEl.className = "syfe-transcript-speaker-status is-error";
                showMessage(outcome.message, 3600, "error");
                return;
            }
            if (outcome.kind === "unchanged") {
                speakerStatusEl.textContent = outcome.message;
                speakerStatusEl.className = "syfe-transcript-speaker-status";
                return;
            }
            if (outcome.kind !== "applied") return;
            await reloadParticipantState(true);
            const applied = rowsWithRenames(outcome.plan.renames);
            if (applied.changed) {
                rows = applied.next;
                speakerDraft = {};
                savedSignature = rowsSignature();
                renderAll();
            } else {
                speakerDraft = {};
                renderSpeakers();
            }
            speakerStatusEl.textContent = outcome.message;
            speakerStatusEl.className = `syfe-transcript-speaker-status${outcome.result.failed ? " is-error" : ""}`;
            transcriptStatusEl.textContent = outcome.message;
            transcriptStatusEl.className = `syfe-transcript-status${outcome.result.failed ? " is-error" : ""}`;
            showMessage(outcome.result.failed ? "说话人名称已应用（部分输出写入失败）" : "说话人名称已应用", 3000, outcome.result.failed ? "error" : "info");
        } catch (e: any) {
            const message = `说话人重命名失败：${e?.message || e}`;
            speakerStatusEl.textContent = message;
            speakerStatusEl.className = "syfe-transcript-speaker-status is-error";
            showMessage(message, 4200, "error");
        } finally {
            applySpeakersBtn.disabled = false;
        }
    };

    const undoSpeakerRename = async () => {
        if (!transcriptDoc || undoSpeakersBtn.disabled) return;
        const audioPath = transcriptDoc.audioPath;
        undoSpeakersBtn.disabled = true;
        try {
            const outcome = await undoLastSpeakerRename(plugin, audioPath, {allowBroad: !!allowBroadChk?.checked});
            if (outcome.kind === "refused" || outcome.kind === "unchanged") {
                speakerStatusEl.textContent = outcome.message;
                speakerStatusEl.className = `syfe-transcript-speaker-status${outcome.kind === "refused" ? " is-error" : ""}`;
                return;
            }
            if (outcome.kind !== "applied") return;
            await reloadParticipantState(true);
            const applied = rowsWithRenames(outcome.plan.renames);
            if (applied.changed) {
                rows = applied.next;
                speakerDraft = {};
                savedSignature = rowsSignature();
                renderAll();
            } else {
                speakerDraft = {};
                renderSpeakers();
            }
            speakerStatusEl.textContent = outcome.message;
            speakerStatusEl.className = `syfe-transcript-speaker-status${outcome.result.failed ? " is-error" : ""}`;
            transcriptStatusEl.textContent = outcome.message;
            transcriptStatusEl.className = `syfe-transcript-status${outcome.result.failed ? " is-error" : ""}`;
            showMessage("已撤销上次说话人重命名", 3000, outcome.result.failed ? "error" : "info");
        } catch (e: any) {
            const message = `撤销失败：${e?.message || e}`;
            speakerStatusEl.textContent = message;
            speakerStatusEl.className = "syfe-transcript-speaker-status is-error";
            showMessage(message, 4200, "error");
        } finally {
            undoSpeakersBtn.disabled = false;
        }
    };

    const beginSplit = (rowKey: number) => {
        const row = rows.find(item => item.key === rowKey);
        if (!row) return;
        const seg = rowToSegment(row);
        if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end <= seg.start) {
            setTranscriptError("当前段落缺少有效的开始/结束时间，请先补全时间再拆分");
            return;
        }
        const rowEl = rowsEl.querySelector(`[data-row-key="${rowKey}"]`) as HTMLElement | null;
        const textarea = rowEl?.querySelector(".syfe-transcript-row__text") as HTMLTextAreaElement | null;
        if (textarea) row.text = textarea.value;
        const selectionStart = textarea ? textarea.selectionStart : 0;
        const selectionEnd = textarea ? textarea.selectionEnd : 0;
        const texts = cutTranscriptText(row.text, selectionStart, selectionEnd);
        if (!texts.selected) {
            if (!texts.before || !texts.after) {
                setTranscriptError("请先在段落文本中选中要拆分出去的文本，或把光标放在段落中间再点「拆分」");
                return;
            }
        } else if (!texts.before && !texts.after) {
            setTranscriptError("选区覆盖了整段文本，请调整选区，或直接修改说话人");
            return;
        }
        const times = estimateSegmentSplitTimes(seg, texts);
        const speaker = row.speaker;
        splitDraft = {
            before: texts.before,
            selected: texts.selected,
            after: texts.after,
            boundaryText: formatEditableTime(times.start),
            startText: formatEditableTime(times.start),
            endText: formatEditableTime(times.end),
            speakerBefore: speaker,
            speakerSelected: speaker,
            speakerAfter: speaker,
        };
        splittingKey = rowKey;
        renderRows();
        transcriptStatusEl.textContent = texts.selected
            ? "已按选区打开拆分面板；可为选中段指定另一位说话人与时间"
            : "已在光标处打开两段拆分面板；请确认分界时间与前后段说话人";
        transcriptStatusEl.className = "syfe-transcript-status";
    };

    const confirmSplit = (panel: HTMLElement) => {
        if (splittingKey === null) return;
        const rowIndex = rows.findIndex(row => row.key === splittingKey);
        if (rowIndex < 0) return;
        const row = rows[rowIndex];
        const seg = rowToSegment(row);
        const errorEl = panel.querySelector("[data-split-error]") as HTMLElement | null;
        const partValue = (name: string): string | null => {
            const input = panel.querySelector(`[data-split-text="${name}"]`) as HTMLTextAreaElement | null;
            return input ? input.value.trim() : null;
        };
        const speakerValue = (name: string): string => {
            const input = panel.querySelector(`[data-split-speaker="${name}"]`) as HTMLInputElement | null;
            return input ? input.value.trim() : "";
        };
        const before = partValue("before");
        const selected = partValue("selected");
        const after = partValue("after");
        const selectedMode = !!splitDraft?.selected;
        const texts: TranscriptSplitTexts = {
            before: before === null ? "" : before,
            selected: selected === null ? "" : selected,
            after: after === null ? "" : after,
        };
        if (selectedMode && !texts.selected) {
            if (errorEl) errorEl.textContent = "选中段文本不能为空";
            return;
        }
        let times: TranscriptSplitTimes;
        const timeInput = (name: string): HTMLInputElement | null => panel.querySelector(`[data-split-time="${name}"]`) as HTMLInputElement | null;
        if (selectedMode) {
            const startInput = timeInput("start");
            const endInput = timeInput("end");
            const start = startInput ? parseEditableTime(startInput.value) : seg.start;
            const end = endInput ? parseEditableTime(endInput.value) : seg.end;
            if (start === null || end === null) {
                if (errorEl) errorEl.textContent = "请输入有效时间码（如 1:23 或 01:23.5）";
                return;
            }
            times = {start, end};
        } else {
            const boundaryInput = timeInput("boundary");
            const boundary = boundaryInput ? parseEditableTime(boundaryInput.value) : null;
            if (boundary === null) {
                if (errorEl) errorEl.textContent = "请输入有效分界时间（如 1:23 或 01:23.5）";
                return;
            }
            times = {start: boundary, end: boundary};
        }
        const problem = splitSegmentProblem(seg, texts, times);
        if (problem) {
            if (errorEl) errorEl.textContent = problem;
            return;
        }
        const pieces = buildSegmentSplitPieces(seg, texts, times, {
            ...(before !== null ? {before: speakerValue("before")} : {}),
            ...(selected !== null ? {selected: speakerValue("selected")} : {}),
            ...(after !== null ? {after: speakerValue("after")} : {}),
        });
        if (!pieces.length) {
            if (errorEl) errorEl.textContent = "拆分后没有有效段落";
            return;
        }
        const newRows = rowsFromSegments(pieces);
        const next = [...rows.slice(0, rowIndex), ...newRows, ...rows.slice(rowIndex + 1)];
        applyRows(next, `已拆分为 ${pieces.length} 段`);
    };

    // ---- 表单设置 ----
    const reloadParticipantState = async (keepActive: boolean) => {
        try {
            const [rawSettings, read] = await Promise.all([
                loadAudioParticipantSettings(plugin),
                readSidecarTranscriptSection(audioPath),
            ]);
            const synced = await syncParticipantProfileNotes(rawSettings);
            participantSettings = synced.settings;
            profileUnreadIds = new Set(synced.unread);
            if (synced.changed) await saveAudioParticipantSettings(plugin, participantSettings);
            recordingParticipants = read.section.participants || [];
            if (!keepActive || (activeProfileId && !participantSettings.profiles.some(p => p.id === activeProfileId))) {
                const hint = read.section.participantProfileId || "";
                if (hint && participantSettings.profiles.some(p => p.id === hint)) activeProfileId = hint;
                else if (participantSettings.selectedProfileId && participantSettings.profiles.some(p => p.id === participantSettings.selectedProfileId)) activeProfileId = participantSettings.selectedProfileId;
                else activeProfileId = "";
            }
        } catch {
            // 名单读取失败时保留当前界面状态
        }
        renderParticipantProfileUI();
    };
    const participantReady = reloadParticipantState(false);
    void loadPostProcessProfileConfig(plugin).then(cfg => {
        postProcessConfig = cfg;
        renderPostProcessProfileSelect();
    });
    void loadAudioTranscribeSettings(plugin).then(s => {
        loaded = s;
        fillForm(s);
        void refreshCostModels().then(() => updateCostInfo());
        void updateCostInfo();
    });

    const keepMoreOpenWhenEngineBlocked = () => {
        if (moreEl && !currentFormEngineReady()) moreEl.open = true;
    };
    if (moreEl) {
        moreEl.addEventListener("toggle", () => {
            // 引擎不可用时不能折叠隐藏原因
            if (!moreEl.open && !currentFormEngineReady()) {
                moreEl.open = true;
            }
        });
    }
    engineSel.addEventListener("change", () => {
        const next = engineSel.value as AudioTranscribeEngine;
        const prev = AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[loaded.engine];
        const nextDef = AUDIO_TRANSCRIBE_ENGINE_DEFAULTS[next];
        const baseNow = baseInput.value.trim();
        const modelNow = modelInput.value.trim();
        if (!baseNow || baseNow === prev.baseUrl) baseInput.value = nextDef.baseUrl;
        if (!modelNow || modelNow === prev.model) modelInput.value = nextDef.model;
        loaded = {...loaded, engine: next};
        syncEngineFields();
        statusEl.textContent = `已切换为 ${nextDef.label}`;
        keepMoreOpenWhenEngineBlocked();
        void updateCostInfo();
    });

    localBinInput.addEventListener("change", keepMoreOpenWhenEngineBlocked);
    localModelInput.addEventListener("change", keepMoreOpenWhenEngineBlocked);
    localTimeoutInput.addEventListener("change", keepMoreOpenWhenEngineBlocked);
    localExtraInput.addEventListener("change", keepMoreOpenWhenEngineBlocked);

    formatSel.addEventListener("change", () => {
        renderPreview();
        void updateCostInfo();
    });
    destinationSel.addEventListener("change", () => updateNoteOptsVisibility());
    modelInput.addEventListener("change", () => {
        keepMoreOpenWhenEngineBlocked();
        void updateCostInfo();
    });
    baseInput.addEventListener("change", keepMoreOpenWhenEngineBlocked);
    keyInput.addEventListener("change", keepMoreOpenWhenEngineBlocked);
    dictionaryInput.addEventListener("input", () => void updateCostInfo());
    dictSourceInput.addEventListener("input", updateDictSourceHint);
    dictSourceInput.addEventListener("change", updateDictSourceHint);
    postTaskSel.addEventListener("change", () => {
        updatePostOptsVisibility();
        renderPostProcessProfileSelect();
        void updateCostInfo();
    });
    postProfileSel.addEventListener("change", () => {
        const task = currentPromptTask();
        if (!task) return;
        postProcessConfig = selectPostProcessProfile(postProcessConfig, task, postProfileSel.value);
        renderPostProcessProfileSelect();
        void savePostProcessProfileConfig(plugin, postProcessConfig).catch(e => {
            statusEl.textContent = `保存提示词档案选择失败：${e?.message || e}`;
        });
    });
    postProfileManageBtn.addEventListener("click", () => {
        openPostProcessProfilesDialog(plugin, {
            task: currentPromptTask() || "cleanup",
            onChange: next => {
                postProcessConfig = next;
                renderPostProcessProfileSelect();
            },
        });
    });
    targetLangInput.addEventListener("change", () => void updateCostInfo());
    llmTokensInput.addEventListener("change", () => void updateCostInfo());
    summaryInput.addEventListener("change", () => void updateCostInfo());
    autoChaptersInput.addEventListener("change", () => void updateCostInfo());
    advancedInput.addEventListener("change", () => void updateCostInfo());
    ratioInput.addEventListener("change", () => void updateCostInfo());
    showCostInput.addEventListener("change", () => void updateCostInfo());

    saveBtn.addEventListener("click", async () => {
        try {
            const saved = await saveAudioTranscribeSettings(plugin, readForm());
            loaded = saved;
            statusEl.textContent = "设置已保存到 audio-transcribe.json";
            showMessage("转写设置已保存", 2000, "info");
            void updateCostInfo();
        } catch (e: any) {
            statusEl.textContent = `保存失败：${e?.message || e}`;
        }
    });

    // ---- 载入已有转写 ----
    const openSeq = ++loadSeq;
    void Promise.all([loadTranscriptDocument(plugin, audioPath), participantReady]).then(([res]) => {
        if (openSeq !== loadSeq) return;
        if (!el.isConnected) return;
        if (res.found && res.document) {
            setTranscriptDocument(res.document);
            if (options.focusEditor) {
                try {
                    editorEl.scrollIntoView({block: "nearest"});
                } catch {
                    // 忽略
                }
            }
        } else {
            clearDocument();
            sourceEl.textContent = "未找到同名转写文件";
            if (options.focusEditor) {
                transcriptStatusEl.textContent = "未找到同名转写文件";
                transcriptStatusEl.className = "syfe-transcript-status";
            }
        }
    }).catch(() => {
        if (openSeq !== loadSeq) return;
        clearDocument();
        sourceEl.textContent = "未找到同名转写文件";
    });

    // ---- 转写 ----
    startBtn.addEventListener("click", async () => {
        loadSeq += 1;
        if (lastResult) {
            copyBtn.disabled = true;
            lastResult = null;
        }
        startBtn.disabled = true;
        resultEl.value = "";
        resultEl.placeholder = "转写中，请稍候…";
        try {
            const settings = await saveAudioTranscribeSettings(plugin, readForm());
            loaded = settings;
            statusEl.textContent = "准备调用转写服务…";
            const res = await transcribeAudioFile(plugin, audioPath, settings, message => {
                statusEl.textContent = message;
            });
            lastResult = res;
            await reloadParticipantState(true);
            setTranscriptDocument(transcriptDocumentFromResult(audioPath, res));
            try {
                editorEl.scrollIntoView({block: "nearest"});
            } catch {
                // 忽略
            }
            const segInfo = res.result.segments.length ? ` · ${res.result.segments.length} 段` : "";
            const summaryInfo = res.summary ? " · 已生成摘要" : res.summaryError ? ` · 摘要失败：${res.summaryError}` : "";
            const missingParts = res.missingParts || [];
            const splitInfo = res.splitWarning ? ` · ${res.splitWarning}` : "";
            const missingInfo = missingParts.length
                ? ` · 缺失 ${missingParts.length} 片（${missingParts.map(part => part.label).join("、")}）`
                : "";
            const advancedInfo = res.advanced ? ` · ${res.advanced.message}` : "";
            const postInfo = res.postProcess && res.postProcess.task !== "summary" ? ` · ${res.postProcess.message}` : "";
            const translationInfo = res.translation ? ` · 译文：${res.translation.outputPath}` : "";
            const dictionaryInfo = res.dictionary?.warning ? ` · ${res.dictionary.warning}` : "";
            const costInfo = res.cost
                ? res.cost.usd === null
                    ? " · 本次费用未定价（未知模型）"
                    : ` · 本次费用${res.cost.estimated ? "估算" : ""} ${formatUsd(res.cost.usd)}`
                : "";
            const destParts: string[] = [];
            if (res.noteInserted && res.notePath) destParts.push(`已插入笔记：${res.notePath}`);
            if (res.linkInserted && res.notePath) destParts.push(`已在笔记插入文件链接：${res.notePath}`);
            if (res.savedAsFallback) destParts.push("当前没有可编辑的 Markdown 笔记，已改存为文件");
            if (res.outputPath) destParts.push(`已保存：${res.outputPath}`);
            const destStatus = destParts.length ? ` · ${destParts.join(" · ")}` : "";
            const speakerApplyInfo = res.speakerNamesApplied?.length
                ? ` · 已自动应用 ${res.speakerNamesApplied.length} 位说话人名称`
                : "";
            const speakerWarnInfo = res.speakerWarnings?.length ? ` · ${res.speakerWarnings.join("；")}` : "";
            const baseStatus = `转写完成${segInfo}${summaryInfo}${postInfo}${translationInfo}${splitInfo}${missingInfo}${advancedInfo}${dictionaryInfo}${speakerApplyInfo}${costInfo}${destStatus}${speakerWarnInfo}`;
            statusEl.textContent = baseStatus;
            void updateCostInfo();
            if (res.speakerWarnings?.length) {
                showMessage(res.speakerWarnings.join("；"), 6200, "error");
            }
            if (missingParts.length > 0) {
                showMessage(`转写不完整：${missingParts.length} 个片段失败，可在录音面板「重试失败片段」补齐`, 5200, "error");
            } else if (!res.speakerWarnings?.length) {
                const doneParts: string[] = [];
                if (res.speakerNamesApplied?.length) doneParts.push(`已自动应用 ${res.speakerNamesApplied.length} 位说话人名称`);
                if (res.noteInserted) doneParts.push(`已插入当前笔记${res.notePath ? `：${basename(res.notePath)}` : ""}`);
                if (res.linkInserted) doneParts.push(`已插入文件链接${res.notePath ? `：${basename(res.notePath)}` : ""}`);
                if (res.outputPath) doneParts.push(`已保存：${basename(res.outputPath)}`);
                if (res.translation) doneParts.push(`译文：${basename(res.translation.outputPath)}`);
                if (res.savedAsFallback) doneParts.unshift("无法插入当前笔记，已改存为文件");
                showMessage(doneParts.length ? `转写完成：${doneParts.join("；")}` : "转写完成", 3000, "info");
            }
            if (settings.autoChapters) {
                // 参考 audio-recorder：转写结束后用内存中的新转写 fire-and-forget 触发生成章节，
                // 章节使用 audio-chapters.json 里记住的指引配置与章节模型，串行队列避免并发覆盖标记。
                const lines = res.result.segments
                    .filter(seg => Number.isFinite(Number(seg.start)) && String(seg.text || "").trim())
                    .map(seg => ({
                        time: Number(seg.start),
                        text: String(seg.text).trim(),
                        ...(seg.speaker ? {speaker: seg.speaker} : {}),
                    }));
                statusEl.textContent = `${baseStatus} · 正在后台生成 AI 章节…`;
                showMessage("转写完成，已开始后台生成 AI 章节", 2600, "info");
                void enqueueAutoChapterGeneration(plugin, {
                    audioPath,
                    transcript: {
                        lines,
                        ...(res.result.language ? {language: res.result.language} : {}),
                        ...(res.result.duration !== undefined ? {duration: res.result.duration} : {}),
                    },
                    duration: res.result.duration ?? null,
                    notify: (message) => {
                        if (/^正在为 /.test(message)) {
                            if (statusEl.isConnected) statusEl.textContent = `${baseStatus} · ${message}`;
                            return;
                        }
                        showMessage(message, 3600, /失败|未找到|未能解析|没有可用|未返回/.test(message) ? "error" : "info");
                        if (statusEl.isConnected) statusEl.textContent = `${baseStatus} · ${message}`;
                    },
                }).then(outcome => {
                    if (outcome.ok && statusEl.isConnected) {
                        statusEl.textContent = `${baseStatus} · 已自动生成 ${outcome.chapters.length} 个 AI 章节`;
                    }
                });
            }
        } catch (e: any) {
            resultEl.placeholder = "转写失败";
            statusEl.textContent = `转写失败：${e?.message || e}`;
            showMessage(`转写失败：${e?.message || e}`, 5000, "error");
        } finally {
            startBtn.disabled = false;
            void updateCostInfo();
        }
    });

    copyBtn.addEventListener("click", async () => {
        const text = transcriptDoc
            ? transcriptPlainText(rowsToSegments())
            : (lastResult?.result.text || resultEl.value || "");
        if (!text.trim()) return;
        const ok = await copyText(text);
        showMessage(ok ? "已复制转写文本" : "复制失败", 2000, ok ? "info" : "error");
    });

    // ---- 编辑器交互 ----
    newBtn.addEventListener("click", () => {
        loadSeq += 1;
        const doc: AudioTranscriptDocument = {
            audioPath,
            path: null,
            format: (formatSel.value as AudioTranscriptFormat) || loaded.outputFormat || "md",
            segments: [],
            meta: {},
        };
        transcriptDoc = doc;
        rows = rowsFromSegments([{start: 0, end: 2, text: ""}]);
        selectedKeys = new Set();
        history = [];
        splittingKey = null;
        splitDraft = null;
        speakerDraft = {};
        savedSignature = "";
        transcriptStatusEl.textContent = "已新建空白草稿；填写文本与时间后点击「保存修改」";
        transcriptStatusEl.className = "syfe-transcript-status";
        renderAll();
        const firstText = rowsEl.querySelector(".syfe-transcript-row__text") as HTMLTextAreaElement | null;
        firstText?.focus();
    });

    addBtn.addEventListener("click", () => {
        if (!transcriptDoc) return;
        const selectedIndexes = rows
            .map((row, idx) => selectedKeys.has(row.key) ? idx : -1)
            .filter(idx => idx >= 0);
        const at = selectedIndexes.length ? Math.max(...selectedIndexes) + 1 : rows.length;
        const prev = at > 0 ? rows[at - 1] : null;
        const next = at < rows.length ? rows[at] : null;
        const prevEnd = prev ? parseEditableTime(prev.endText) : null;
        const prevStart = prev ? parseEditableTime(prev.startText) : null;
        const nextStart = next ? parseEditableTime(next.startText) : null;
        const start = prevEnd !== null && prevEnd >= 0
            ? prevEnd
            : (prevStart !== null && prevStart >= 0 ? prevStart : (nextStart !== null && nextStart > 0 ? Math.max(0, nextStart - 2) : 0));
        const end = nextStart !== null && nextStart > start ? Math.min(start + 2, nextStart) : start + 2;
        const speaker = prev?.speaker || next?.speaker || "";
        const newRow: EditorRow = {
            key: nextRowKey++,
            startText: formatEditableTime(start),
            endText: formatEditableTime(Math.max(start, end)),
            speaker,
            text: "",
        };
        const nextRows = [...rows.slice(0, at), newRow, ...rows.slice(at)];
        applyRows(nextRows, `已在第 ${at + 1} 段插入空白段落`);
        const textarea = rowsEl.querySelector(`[data-row-key="${newRow.key}"] .syfe-transcript-row__text`) as HTMLTextAreaElement | null;
        textarea?.focus();
    });

    mergeBtn.addEventListener("click", () => {
        if (!transcriptDoc) return;
        const indexes = rows
            .map((row, idx) => selectedKeys.has(row.key) ? idx : -1)
            .filter(idx => idx >= 0)
            .sort((a, b) => a - b);
        const error = validateTranscriptSegments(rowsToSegments());
        if (error) {
            setTranscriptError(`合并前请先修正：${error}`);
            return;
        }
        const result = mergeTranscriptSegments(rowsToSegments(), indexes);
        if (!result.ok || !result.merged || result.index === undefined) {
            setTranscriptError(result.error || "合并失败");
            return;
        }
        const first = indexes[0];
        const last = indexes[indexes.length - 1];
        const mergedRow: EditorRow = {
            key: nextRowKey++,
            startText: formatEditableTime(result.merged.start),
            endText: formatEditableTime(result.merged.end),
            speaker: result.merged.speaker || "",
            text: result.merged.text,
        };
        const nextRows = [...rows.slice(0, first), mergedRow, ...rows.slice(last + 1)];
        applyRows(nextRows, `已合并 ${indexes.length} 段`);
    });

    deleteBtn.addEventListener("click", () => {
        if (!transcriptDoc || !selectedKeys.size) return;
        const count = selectedKeys.size;
        const nextRows = rows.filter(row => !selectedKeys.has(row.key));
        applyRows(nextRows, `已删除 ${count} 段`);
    });

    undoBtn.addEventListener("click", () => {
        const prev = history.pop();
        if (!prev) return;
        rows = prev;
        selectedKeys = new Set();
        splittingKey = null;
        splitDraft = null;
        renderRows();
        renderSpeakers();
        updateToolbar();
        markDirty();
        schedulePreview();
        updateSourceLabel();
        transcriptStatusEl.textContent = "已撤销上一步编辑";
        transcriptStatusEl.className = "syfe-transcript-status";
    });

    profileSelect.addEventListener("change", () => {
        activeProfileId = profileSelect.value || "";
        clearProfileHint();
        participantSettings = {...participantSettings, selectedProfileId: activeProfileId};
        void saveAudioParticipantSettings(plugin, participantSettings);
        renderParticipantProfileUI();
        if (transcriptDoc) {
            renderRows();
            renderSpeakers();
        }
    });

    profileCreateBtn.addEventListener("click", async () => {
        const result = createParticipantProfile(participantSettings.profiles, profileNewInput.value);
        if (!result.ok) {
            setProfileHint(result.error, true);
            return;
        }
        participantSettings = {...participantSettings, profiles: result.profiles, selectedProfileId: result.profile.id};
        activeProfileId = result.profile.id;
        profileNewInput.value = "";
        clearProfileHint();
        profileHintEl.className = "syfe-transcript-hint";
        await saveAudioParticipantSettings(plugin, participantSettings);
        renderParticipantProfileUI();
        if (transcriptDoc) {
            renderRows();
            renderSpeakers();
        }
        showMessage(`已新建参与者名单：${result.profile.name}`, 2200, "info");
    });

    profileBodyInput.addEventListener("change", async () => {
        if (!activeProfileId) return;
        const current = activeParticipantProfile();
        if (current?.sourcePath) return;
        participantSettings = {
            ...participantSettings,
            profiles: updateParticipantProfileBody(participantSettings.profiles, activeProfileId, profileBodyInput.value),
        };
        await saveAudioParticipantSettings(plugin, participantSettings);
        clearProfileHint();
        renderParticipantProfileUI();
        if (transcriptDoc) renderRows();
    });

    const refreshProfileRowsAfterChange = () => {
        if (transcriptDoc) {
            renderRows();
            renderSpeakers();
        }
    };

    profileRenameBtn.addEventListener("click", async () => {
        const profile = activeParticipantProfile();
        if (!profile) return;
        const result = renameParticipantProfile(participantSettings.profiles, profile.id, profileRenameInput.value);
        if (!result.ok) {
            setProfileHint(result.error, true);
            return;
        }
        participantSettings = {...participantSettings, profiles: result.profiles};
        await saveAudioParticipantSettings(plugin, participantSettings);
        clearProfileHint();
        renderParticipantProfileUI();
        setProfileHint(`已重命名为「${profileRenameInput.value.trim()}」`);
        refreshProfileRowsAfterChange();
    });

    profileDeleteBtn.addEventListener("click", async () => {
        const profile = activeParticipantProfile();
        if (!profile) return;
        const ok = typeof window !== "undefined" && typeof window.confirm === "function"
            ? window.confirm(`删除参与者名单「${profile.name}」？`)
            : true;
        if (!ok) return;
        const previousActive = activeProfileId;
        const next = removeAndReselectParticipantProfile(participantSettings, profile.id);
        activeProfileId = previousActive === profile.id
            ? next.selectedProfileId
            : (next.profiles.some(p => p.id === previousActive) ? previousActive : (next.selectedProfileId || ""));
        participantSettings = {...next, selectedProfileId: activeProfileId};
        await saveAudioParticipantSettings(plugin, participantSettings);
        clearProfileHint();
        renderParticipantProfileUI();
        setProfileHint(`已删除名单「${profile.name}」${activeProfileId ? "，已改选第一个剩余名单" : ""}`);
        refreshProfileRowsAfterChange();
        showMessage(`已删除参与者名单：${profile.name}`, 2200, "info");
    });

    const moveActiveProfile = async (delta: number) => {
        const profile = activeParticipantProfile();
        if (!profile) return;
        const profiles = participantSettings.profiles;
        const from = profiles.findIndex(p => p.id === profile.id);
        const to = from + delta;
        if (from < 0 || to < 0 || to >= profiles.length) return;
        participantSettings = {...participantSettings, profiles: moveParticipantProfile(profiles, from, to)};
        await saveAudioParticipantSettings(plugin, participantSettings);
        clearProfileHint();
        renderParticipantProfileUI();
        setProfileHint(`已将「${profile.name}」${delta < 0 ? "上移" : "下移"}`);
    };

    profileUpBtn.addEventListener("click", () => { void moveActiveProfile(-1); });
    profileDownBtn.addEventListener("click", () => { void moveActiveProfile(1); });

    const applyProfileSource = async (rawPath: string) => {
        const profile = activeParticipantProfile();
        if (!profile) return;
        const result = setParticipantProfileSource(participantSettings.profiles, profile.id, rawPath);
        if (!result.ok) {
            setProfileHint(result.error, true);
            return;
        }
        let profiles = result.profiles;
        const updated = profiles.find(p => p.id === profile.id);
        let hint = "";
        let error = false;
        if (updated?.sourcePath) {
            try {
                const body = await readParticipantProfileNoteBody(updated.sourcePath);
                profiles = profiles.map(p => p.id === updated.id ? {...p, body} : p);
                profileUnreadIds.delete(updated.id);
                hint = `已从来源笔记读取正文：${updated.sourcePath}`;
            } catch (e: any) {
                profileUnreadIds.add(updated.id);
                hint = `无法读取来源笔记 ${updated.sourcePath}，保留原正文：${e?.message || e}`;
                error = true;
            }
        } else {
            profileUnreadIds.delete(profile.id);
            hint = "已清除来源笔记，改为手填正文";
        }
        participantSettings = {...participantSettings, profiles};
        await saveAudioParticipantSettings(plugin, participantSettings);
        clearProfileHint();
        renderParticipantProfileUI();
        setProfileHint(hint, error);
        refreshProfileRowsAfterChange();
    };

    profileSourceInput.addEventListener("change", () => { void applyProfileSource(profileSourceInput.value); });

    profileReloadBtn.addEventListener("click", async () => {
        const profile = activeParticipantProfile();
        if (!profile?.sourcePath) return;
        try {
            const body = await readParticipantProfileNoteBody(profile.sourcePath);
            participantSettings = {
                ...participantSettings,
                profiles: participantSettings.profiles.map(p => p.id === profile.id ? {...p, body} : p),
            };
            profileUnreadIds.delete(profile.id);
            await saveAudioParticipantSettings(plugin, participantSettings);
            clearProfileHint();
            renderParticipantProfileUI();
            setProfileHint(`已从来源笔记刷新正文：${profile.sourcePath}`);
            refreshProfileRowsAfterChange();
        } catch (e: any) {
            profileUnreadIds.add(profile.id);
            setProfileHint(`读取来源笔记失败，保留上次正文：${e?.message || e}`, true);
        }
    });

    profileOpenBtn.addEventListener("click", () => {
        const profile = activeParticipantProfile();
        if (!profile?.sourcePath) return;
        try {
            (plugin as any).openMarkdown?.(profile.sourcePath, "live");
        } catch (e: any) {
            setProfileHint(`打开笔记失败：${e?.message || e}`, true);
        }
    });

    profileClearSourceBtn.addEventListener("click", () => { void applyProfileSource(""); });

    applySpeakersBtn.addEventListener("click", () => { void applySpeakerRename(); });
    undoSpeakersBtn.addEventListener("click", () => { void undoSpeakerRename(); });

    speakersListEl.addEventListener("input", (event) => {
        const target = event.target as HTMLInputElement | null;
        if (!target?.classList.contains("syfe-transcript-speaker__name")) return;
        const idx = Number(target.dataset.speakerName);
        const summary = speakerListCache[idx];
        if (summary) speakerDraft[summary.label] = target.value;
        updateSpeakerStatus();
    });

    speakersListEl.addEventListener("click", (event) => {
        const target = (event.target as HTMLElement | null)?.closest("[data-speaker-preview]") as HTMLElement | null;
        if (!target) return;
        const idx = Number(target.dataset.speakerPreview);
        const summary = speakerListCache[idx];
        if (!summary) return;
        const range = speakerPreviewRange(summary.firstStart, summary.firstEnd);
        if (!range) {
            setTranscriptError(`说话人「${summary.label}」没有可试听的时间信息`);
            return;
        }
        void playAudioRange(range.start, range.end);
    });

    rowsEl.addEventListener("input", (event) => {
        const target = event.target as HTMLInputElement | HTMLTextAreaElement | null;
        const rowEl = target?.closest("[data-row-key]") as HTMLElement | null;
        if (!target || !rowEl) return;
        const key = Number(rowEl.dataset.rowKey);
        const row = rows.find(item => item.key === key);
        if (!row) return;
        if (target.classList.contains("syfe-transcript-row__start")) row.startText = target.value;
        else if (target.classList.contains("syfe-transcript-row__end")) row.endText = target.value;
        else if (target.classList.contains("syfe-transcript-row__speaker")) row.speaker = target.value;
        else if (target.classList.contains("syfe-transcript-row__text")) row.text = target.value;
        else return;
        markDirty();
        schedulePreview();
    });

    rowsEl.addEventListener("change", (event) => {
        const target = event.target as HTMLInputElement | null;
        if (!target) return;
        const rowEl = target.closest("[data-row-key]") as HTMLElement | null;
        if (!rowEl) return;
        const key = Number(rowEl.dataset.rowKey);
        if (target.classList.contains("syfe-transcript-row__check")) {
            if (target.checked) selectedKeys.add(key);
            else selectedKeys.delete(key);
            rowEl.classList.toggle("is-selected", target.checked);
            updateToolbar();
            return;
        }
        if (target.classList.contains("syfe-transcript-row__speaker")) {
            const row = rows.find(item => item.key === key);
            if (row) row.speaker = target.value;
            renderSpeakers();
            markDirty();
            schedulePreview();
        }
    });

    rowsEl.addEventListener("click", (event) => {
        const target = event.target as HTMLElement | null;
        if (!target) return;
        const confirmBtn = target.closest("[data-split-confirm]") as HTMLElement | null;
        if (confirmBtn) {
            const panel = confirmBtn.closest("[data-split-key]") as HTMLElement | null;
            if (panel) confirmSplit(panel);
            return;
        }
        const cancelBtn = target.closest("[data-split-cancel]") as HTMLElement | null;
        if (cancelBtn) {
            splittingKey = null;
            splitDraft = null;
            renderRows();
            transcriptStatusEl.textContent = "已取消拆分";
            transcriptStatusEl.className = "syfe-transcript-status";
            return;
        }
        const rowEl = target.closest("[data-row-key]") as HTMLElement | null;
        if (!rowEl) return;
        const key = Number(rowEl.dataset.rowKey);
        const rowIndex = rows.findIndex(item => item.key === key);
        if (rowIndex < 0) return;
        const row = rows[rowIndex];
        if (target.closest(".syfe-transcript-row__split")) {
            beginSplit(key);
            return;
        }
        if (target.closest(".syfe-transcript-row__remove")) {
            applyRows([...rows.slice(0, rowIndex), ...rows.slice(rowIndex + 1)], "已删除段落");
            return;
        }
        if (target.closest(".syfe-transcript-row__play")) {
            const seg = rowToSegment(row);
            if (!Number.isFinite(seg.start) || seg.start < 0) {
                setTranscriptError(`第 ${rowIndex + 1} 段开始时间无效`);
                return;
            }
            const end = Number.isFinite(seg.end) && seg.end > seg.start ? seg.end : undefined;
            const range = speakerPreviewRange(seg.start, end);
            if (range) void playAudioRange(range.start, range.end);
        }
    });

    saveEditBtn.addEventListener("click", async () => {
        if (!transcriptDoc) return;
        const segments = rowsToSegments();
        const error = validateTranscriptSegments(segments);
        if (error) {
            setTranscriptError(error);
            showMessage(error, 3200, "error");
            return;
        }
        saveEditBtn.disabled = true;
        try {
            const outcome = await saveTranscriptDocument(plugin, {...transcriptDoc, segments}, {
                format: (formatSel.value as AudioTranscriptFormat) || transcriptDoc.format,
            });
            await addSidecarSpeakers(transcriptDoc.audioPath, buildSidecarSpeakerRoster(segments)).catch(() => false);
            transcriptDoc = outcome.document;
            savedSignature = rowsSignature();
            updateSourceLabel();
            markDirty();
            renderPreview();
            const extra = outcome.updatedPaths.length > 1 ? `，同时同步 ${outcome.updatedPaths.length} 个文件` : "";
            const companion = outcome.companionPath ? `，已补建 JSON 源 ${outcome.companionPath}` : "";
            const failed = outcome.failed.length
                ? `；有 ${outcome.failed.length} 个文件写入失败：${outcome.failed.map(f => f.path).join("、")}`
                : "";
            transcriptStatusEl.textContent = `已保存：${outcome.path}${extra}${companion}${failed}`;
            transcriptStatusEl.className = `syfe-transcript-status${outcome.failed.length ? " is-error" : ""}`;
            showMessage("转写修改已保存", 2200, "info");
        } catch (e: any) {
            setTranscriptError(`保存失败：${e?.message || e}`);
            showMessage(`保存失败：${e?.message || e}`, 4200, "error");
        } finally {
            saveEditBtn.disabled = false;
        }
    });

    exportBtn.addEventListener("click", async () => {
        if (!transcriptDoc) return;
        const segments = rowsToSegments();
        const error = validateTranscriptSegments(segments);
        if (error) {
            setTranscriptError(error);
            showMessage(error, 3200, "error");
            return;
        }
        const fmt = (formatSel.value as AudioTranscriptFormat) || transcriptDoc.format;
        exportBtn.disabled = true;
        try {
            const outcome = await saveTranscriptDocument(plugin, {...transcriptDoc, segments}, {format: fmt, asNew: true});
            transcriptStatusEl.textContent = `已导出副本：${outcome.path}（${outcome.format}）`;
            transcriptStatusEl.className = "syfe-transcript-status";
            showMessage(`已导出副本：${basename(outcome.path)}`, 2600, "info");
        } catch (e: any) {
            setTranscriptError(`导出失败：${e?.message || e}`);
            showMessage(`导出失败：${e?.message || e}`, 4200, "error");
        } finally {
            exportBtn.disabled = false;
        }
    });

    // 初始状态：先展示空态，等待异步载入已有转写
    renderAll();

    // 对话框销毁时释放试听 Audio 与 object URL
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        cleanupPreview();
        originalDestroy();
    };

    return dialog;
}