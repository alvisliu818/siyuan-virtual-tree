// AI 知识库检索页签（llm-hub RAG Search Tab 按功能并入）。
// 本地持久化分块索引、BM25 + 本地向量 RRF 混合检索、配置、分块上下文编辑与插入对话。
import {Dialog, confirm, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    clearAiRagIndex,
    createAiRagProfile,
    deleteAiRagProfile,
    exportRagIndexToExternalDir,
    getAiRagStatus,
    getRagChunkContext,
    listAiRagIndexedFiles,
    listAiRagProfiles,
    normalizeAiRagConfig,
    renameAiRagProfile,
    saveAiRagConfig,
    searchLocalRag,
    setActiveAiRagProfile,
    syncAiRagIndex,
    type AiRagConfig,
    type LocalRagSearchResult,
} from "../utils/ai-rag";
import {aiPromptText} from "./ai-ui";

function esc(s: string): string {
    return String(s || "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function timeLabel(ts: number): string {
    if (!ts) return "尚未建立";
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function resultKey(r: {path: string; chunkIndex: number; profile?: string}): string {
    return `${r.profile || "default"}::${r.path}#${r.chunkIndex}`;
}

function formatScore(r: LocalRagSearchResult): string {
    const parts: string[] = [];
    if (r.vectorScore !== undefined) parts.push(`向量 ${r.vectorScore.toFixed(3)}`);
    if (r.lexicalScore !== undefined) parts.push(`BM25 ${r.lexicalScore.toFixed(3)}`);
    if (r.jevScore !== undefined) parts.push(`判定 ${r.jevScore}`);
    const suffix = parts.length ? `（${parts.join("，")}）` : "";
    return `${r.score.toFixed(4)}${suffix}`;
}

function mergeOverlap(prev: string, next: string): string {
    const max = Math.min(prev.length, next.length, 2000);
    for (let len = max; len >= 8; len--) {
        if (prev.endsWith(next.slice(0, len))) return prev + next.slice(len);
    }
    return `${prev}${prev.endsWith("\n") || next.startsWith("\n") ? "" : "\n"}${next}`;
}

export function openAiRagSearchDialog(
    plugin: Plugin,
    options: {onInsert?: (text: string) => void; initialQuery?: string} = {},
): Dialog {
    const dialog = new Dialog({
        title: "AI 知识库检索",
        width: "980px",
        height: "740px",
        content: `<div class="b3-dialog__content syfe-rag">
            <div class="syfe-rag__bar">
                <label class="syfe-rag__profile-label">索引
                    <select class="b3-select" id="syfe-rag-profile"></select>
                </label>
                <button class="b3-button b3-button--outline" id="syfe-rag-profile-new">新建</button>
                <button class="b3-button b3-button--outline" id="syfe-rag-profile-rename">重命名</button>
                <button class="b3-button b3-button--text" id="syfe-rag-profile-delete">删除</button>
                <span class="fn__flex-1"></span>
                <span class="syfe-rag__status" id="syfe-rag-status">加载中…</span>
                <button class="b3-button b3-button--outline" id="syfe-rag-sync">同步索引</button>
                <button class="b3-button b3-button--text" id="syfe-rag-clear">清空索引</button>
            </div>
            <details class="syfe-rag__config" open>
                <summary>索引与检索设置</summary>
                <div class="syfe-rag__config-grid">
                    <label>分块大小（字符）<input class="b3-text-field" id="syfe-rag-chunk-size" type="number" min="100" max="4000" step="50" /></label>
                    <label>块重叠（字符）<input class="b3-text-field" id="syfe-rag-chunk-overlap" type="number" min="0" max="1000" step="10" /></label>
                    <label>返回数量 topK<input class="b3-text-field" id="syfe-rag-topk" type="number" min="1" max="30" /></label>
                    <label>相似度阈值（0-1）<input class="b3-text-field" id="syfe-rag-threshold" type="number" min="0" max="1" step="0.01" /></label>
                    <label class="syfe-rag__check"><input type="checkbox" id="syfe-rag-hybrid" /> 混合检索（BM25 + 向量 RRF）</label>
                    <label class="syfe-rag__check"><input type="checkbox" id="syfe-rag-index-attachments" /> 索引 PDF / Office 提取文本与图片 OCR 缓存</label>
                    <label class="syfe-rag__check"><input type="checkbox" id="syfe-rag-search-all" /> 合并检索全部索引（RRF 融合）</label>
                    <label>向量模式<select class="b3-select" id="syfe-rag-embedding-mode">
                        <option value="local">本地特征哈希（离线）</option>
                        <option value="openai">OpenAI 兼容 /embeddings</option>
                        <option value="gemini">Gemini 原生 Embedding</option>
                    </select></label>
                    <label>Embedding Base URL<input class="b3-text-field" id="syfe-rag-embedding-base" placeholder="https://api.openai.com/v1 或 Gemini API base" /></label>
                    <label>Embedding Key<input class="b3-text-field" id="syfe-rag-embedding-key" type="password" autocomplete="off" /></label>
                    <label>Embedding 模型<input class="b3-text-field" id="syfe-rag-embedding-model" placeholder="text-embedding-3-small / gemini-embedding-001" /></label>
                    <label>Embedding 维度（0=默认）<input class="b3-text-field" id="syfe-rag-embedding-dims" type="number" min="0" max="8192" /></label>
                    <label class="syfe-rag__check"><input type="checkbox" id="syfe-rag-multimodal" /> Gemini Embedding 2 多模态索引（PDF/图片/音视频二进制嵌入）</label>
                    <label>目标目录（逗号/换行分隔，留空为 /data）<input class="b3-text-field" id="syfe-rag-folders" placeholder="notes, projects" /></label>
                    <label>排除正则（每行一个）<textarea class="b3-text-field" id="syfe-rag-exclude" rows="2" placeholder="(^|/)archive/"></textarea></label>
                    <label>外部索引目录（只读，每行一个，含 index.json + vectors.bin）<textarea class="b3-text-field" id="syfe-rag-external-paths" rows="2" placeholder="E:/RAG/external-index"></textarea></label>
                    <label>判定模型<select class="b3-select" id="syfe-rag-decision-mode">
                        <option value="off">关闭（仅本地检索）</option>
                        <option value="jev-openrouter">Jev / OpenRouter</option>
                        <option value="jev-typesafe">Jev / TypeSafe</option>
                        <option value="gemini">Gemini / gemini-decision-1</option>
                    </select></label>
                    <label>判定 Key（Jev；Gemini 可留空复用模型管理）<input class="b3-text-field" id="syfe-rag-decision-key" type="password" autocomplete="off" /></label>
                    <label>Gemini Provider<select class="b3-select" id="syfe-rag-gemini-provider"><option value="">自动（第一个可用）</option></select></label>
                    <label>判定候选数 candidateK<input class="b3-text-field" id="syfe-rag-candidate-k" type="number" min="1" max="60" /></label>
                    <label class="syfe-rag__check"><input type="checkbox" id="syfe-rag-until-found" /> 搜索直到找到答案（判定 >=2 分才返回，继续下一批）</label>
                </div>
                <div class="syfe-rag__config-actions">
                    <span class="syfe-rag__hint">支持多命名索引、合并检索、外部索引目录（参考格式 index.json + vectors.bin）只读检索与导出、外部 OpenAI/Gemini Embedding 与 Gemini 多模态二进制索引；附件索引支持 PDF / Office / 图片 OCR / 音视频；索引保存在本机库外运行态。</span>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--outline" id="syfe-rag-export-external" title="把当前索引导出为 index.json + vectors.bin 目录">导出外部索引…</button>
                    <button class="b3-button b3-button--outline" id="syfe-rag-save-config">保存设置</button>
                </div>
            </details>
            <div class="syfe-rag__searchrow">
                <input class="b3-text-field fn__flex-1" id="syfe-rag-query" placeholder="输入要检索的问题或关键词…" />
                <input class="b3-text-field syfe-rag__filter" id="syfe-rag-filter" placeholder="结果过滤（路径/正文）" />
                <button class="b3-button" id="syfe-rag-search">检索</button>
            </div>
            <div class="syfe-rag__summary" id="syfe-rag-summary">同步索引后即可检索。</div>
            <div class="syfe-rag__results" id="syfe-rag-results"></div>
            <details class="syfe-rag__files">
                <summary>已索引文件</summary>
                <div id="syfe-rag-files" class="syfe-rag__file-list"></div>
            </details>
        </div>`,
    });

    const root = dialog.element;
    const $ = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const statusEl = $<HTMLElement>("#syfe-rag-status");
    const summaryEl = $<HTMLElement>("#syfe-rag-summary");
    const resultsEl = $<HTMLElement>("#syfe-rag-results");
    const filesEl = $<HTMLElement>("#syfe-rag-files");
    const queryEl = $<HTMLInputElement>("#syfe-rag-query");
    const filterEl = $<HTMLInputElement>("#syfe-rag-filter");

    let results: LocalRagSearchResult[] = [];
    const editedText = new Map<string, string>();
    const expanded = new Set<string>();
    const chunkState = new Map<string, {path: string; chunkIndex: number; chunkCount: number; text: string; hasPrev: boolean; hasNext: boolean}>();

    const configFromForm = (): AiRagConfig => normalizeAiRagConfig({
        version: 1,
        chunkSize: Number($<HTMLInputElement>("#syfe-rag-chunk-size").value),
        chunkOverlap: Number($<HTMLInputElement>("#syfe-rag-chunk-overlap").value),
        topK: Number($<HTMLInputElement>("#syfe-rag-topk").value),
        scoreThreshold: Number($<HTMLInputElement>("#syfe-rag-threshold").value),
        hybrid: $<HTMLInputElement>("#syfe-rag-hybrid").checked,
        indexAttachments: $<HTMLInputElement>("#syfe-rag-index-attachments").checked,
        targetFolders: $<HTMLInputElement>("#syfe-rag-folders").value.split(/[,\n]/),
        excludePatterns: $<HTMLTextAreaElement>("#syfe-rag-exclude").value.split(/\n/),
        decisionMode: $<HTMLSelectElement>("#syfe-rag-decision-mode").value,
        decisionApiKey: $<HTMLInputElement>("#syfe-rag-decision-key").value,
        decisionGeminiProviderId: $<HTMLSelectElement>("#syfe-rag-gemini-provider").value,
        decisionCandidateK: Number($<HTMLInputElement>("#syfe-rag-candidate-k").value),
        searchUntilFound: $<HTMLInputElement>("#syfe-rag-until-found").checked,
        embeddingMode: $<HTMLSelectElement>("#syfe-rag-embedding-mode").value,
        embeddingBaseUrl: $<HTMLInputElement>("#syfe-rag-embedding-base").value,
        embeddingApiKey: $<HTMLInputElement>("#syfe-rag-embedding-key").value,
        embeddingModel: $<HTMLInputElement>("#syfe-rag-embedding-model").value,
        embeddingDimensions: Number($<HTMLInputElement>("#syfe-rag-embedding-dims").value),
        multimodalIndex: $<HTMLInputElement>("#syfe-rag-multimodal").checked,
        searchAllIndexes: $<HTMLInputElement>("#syfe-rag-search-all").checked,
        externalIndexPaths: $<HTMLTextAreaElement>("#syfe-rag-external-paths").value.split(/\n/),
    });

    const fillForm = (config: AiRagConfig) => {
        $<HTMLInputElement>("#syfe-rag-chunk-size").value = String(config.chunkSize);
        $<HTMLInputElement>("#syfe-rag-chunk-overlap").value = String(config.chunkOverlap);
        $<HTMLInputElement>("#syfe-rag-topk").value = String(config.topK);
        $<HTMLInputElement>("#syfe-rag-threshold").value = String(config.scoreThreshold);
        $<HTMLInputElement>("#syfe-rag-hybrid").checked = config.hybrid;
        $<HTMLInputElement>("#syfe-rag-index-attachments").checked = config.indexAttachments;
        $<HTMLInputElement>("#syfe-rag-folders").value = config.targetFolders.join(", ");
        $<HTMLTextAreaElement>("#syfe-rag-exclude").value = config.excludePatterns.join("\n");
        const modeEl = $<HTMLSelectElement>("#syfe-rag-decision-mode");
        if (!Array.from(modeEl.options).some(o => o.value === config.decisionMode)) {
            const opt = document.createElement("option");
            opt.value = config.decisionMode;
            opt.textContent = config.decisionMode;
            modeEl.appendChild(opt);
        }
        modeEl.value = config.decisionMode;
        $<HTMLInputElement>("#syfe-rag-decision-key").value = config.decisionApiKey;
        const providerEl = $<HTMLSelectElement>("#syfe-rag-gemini-provider");
        if (config.decisionGeminiProviderId && !Array.from(providerEl.options).some(o => o.value === config.decisionGeminiProviderId)) {
            const opt = document.createElement("option");
            opt.value = config.decisionGeminiProviderId;
            opt.textContent = `${config.decisionGeminiProviderId}（未在当前模型管理找到）`;
            providerEl.appendChild(opt);
        }
        if (Array.from(providerEl.options).some(o => o.value === config.decisionGeminiProviderId)) {
            providerEl.value = config.decisionGeminiProviderId;
        }
        $<HTMLInputElement>("#syfe-rag-candidate-k").value = String(config.decisionCandidateK);
        $<HTMLInputElement>("#syfe-rag-until-found").checked = config.searchUntilFound;
        const embeddingModeEl = $<HTMLSelectElement>("#syfe-rag-embedding-mode");
        embeddingModeEl.value = config.embeddingMode || "local";
        $<HTMLInputElement>("#syfe-rag-embedding-base").value = config.embeddingBaseUrl || "";
        $<HTMLInputElement>("#syfe-rag-embedding-key").value = config.embeddingApiKey || "";
        $<HTMLInputElement>("#syfe-rag-embedding-model").value = config.embeddingModel || "";
        $<HTMLInputElement>("#syfe-rag-embedding-dims").value = String(config.embeddingDimensions || 0);
        $<HTMLInputElement>("#syfe-rag-multimodal").checked = !!config.multimodalIndex;
        $<HTMLInputElement>("#syfe-rag-search-all").checked = !!config.searchAllIndexes;
        $<HTMLTextAreaElement>("#syfe-rag-external-paths").value = (config.externalIndexPaths || []).join("\n");
    };

    const populateGeminiProviders = async (selectedId = ""): Promise<void> => {
        try {
            const mod = await import("../api/model-hub");
            const hub = await mod.loadModelHub(plugin as any);
            const providerEl = $<HTMLSelectElement>("#syfe-rag-gemini-provider");
            const current = selectedId || providerEl.value;
            const providers = (hub?.providers || []).filter(p => p.protocol === "gemini");
            providerEl.innerHTML = `<option value="">自动（第一个可用）</option>` + providers.map(p => {
                const keyHint = String(p.apiKey || "").trim() ? "" : "（未填 Key）";
                return `<option value="${esc(p.id)}">${esc((p.name || p.id) + keyHint)}</option>`;
            }).join("");
            if (current && Array.from(providerEl.options).some(o => o.value === current)) providerEl.value = current;
        } catch {
            // 模型管理不可用时保留自动选项
        }
    };

    const refreshProfiles = async (selected = ""): Promise<void> => {
        const info = await listAiRagProfiles();
        const selectEl = $<HTMLSelectElement>("#syfe-rag-profile");
        selectEl.innerHTML = info.names.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
        selectEl.value = selected && info.names.includes(selected) ? selected : info.active;
    };

    const refreshStatus = async () => {
        const status = await getAiRagStatus();
        await refreshProfiles(status.profile);
        const sourceLabel = status.external ? `外部索引（只读，${status.externalDimension || "?"} 维） · ` : "";
        const errText = status.externalErrors?.length ? ` · ⚠ ${status.externalErrors[0]}` : "";
        statusEl.textContent = status.hasIndex
            ? `[${status.profile}] ${sourceLabel}已索引 ${status.files} 个文件 / ${status.chunks} 个分块 · 更新于 ${timeLabel(status.updatedAt)}${errText}`
            : `[${status.profile}] ${sourceLabel || errText ? `${sourceLabel}${errText.replace(/^ · /, " ")}` : "尚未建立索引，点击「同步索引」扫描库内文件"}`;
        statusEl.title = status.externalErrors?.join("\n") || "";
        const syncBtn = $<HTMLButtonElement>("#syfe-rag-sync");
        syncBtn.disabled = !!status.external;
        syncBtn.title = status.external ? "外部索引为只读，清空外部索引路径后可同步本地索引" : "";
        $<HTMLButtonElement>("#syfe-rag-clear").disabled = !!status.external;
        $<HTMLButtonElement>("#syfe-rag-clear").title = status.external ? "外部索引目录不会被删除" : "";
        const indexed = await listAiRagIndexedFiles(status.profile);
        filesEl.innerHTML = indexed.length
            ? indexed.map(f => `<div class="syfe-rag__file"><span title="${esc(f.path)}">${esc(f.path)}</span><span>${f.chunks} 块</span></div>`).join("")
            : `<div class="syfe-rag__empty">暂无索引文件</div>`;
        return status;
    };

    const reloadActiveProfile = async () => {
        const status = await getAiRagStatus();
        fillForm(status.config);
        await populateGeminiProviders(status.config.decisionGeminiProviderId);
        results = [];
        resultsEl.innerHTML = "";
        editedText.clear();
        expanded.clear();
        chunkState.clear();
        summaryEl.textContent = "同步索引后即可检索。";
        await refreshProfiles(status.profile);
    };

    const renderResults = () => {
        summaryEl.textContent = results.length ? `命中 ${results.length} 个分块` : "没有匹配的分块。可尝试同步索引、关闭阈值或改关键词。";
        resultsEl.innerHTML = results.map((r, i) => {
            const key = resultKey(r);
            const isOpen = expanded.has(key);
            const active = chunkState.get(key);
            const text = editedText.get(key) ?? active?.text ?? r.text;
            const chunkIndex = active?.chunkIndex ?? r.chunkIndex;
            const chunkCount = active?.chunkCount ?? r.chunkCount;
            const typeBadge = r.contentType === "pdf" ? `<span class="syfe-rag__badge syfe-rag__badge--type">PDF</span>`
                : r.contentType === "office" ? `<span class="syfe-rag__badge syfe-rag__badge--type">Office</span>`
                : r.contentType === "image" ? `<span class="syfe-rag__badge syfe-rag__badge--type">图片</span>`
                : r.contentType === "audio" ? `<span class="syfe-rag__badge syfe-rag__badge--type">音频</span>`
                : r.contentType === "video" ? `<span class="syfe-rag__badge syfe-rag__badge--type">视频</span>` : "";
            const profileBadge = r.profile ? `<span class="syfe-rag__badge" title="命中的索引">索引 ${esc(r.profile)}</span>` : "";
            return `<div class="syfe-rag__result" data-result-index="${i}" data-result-key="${esc(key)}">
                <div class="syfe-rag__result-head">
                    <div class="syfe-rag__result-path" title="${esc(r.path)}">${esc(r.path)} ${typeBadge}${profileBadge}<span class="syfe-rag__badge">块 ${chunkIndex + 1}/${chunkCount}</span></div>
                    <div class="syfe-rag__result-score">${esc(formatScore(r))}</div>
                </div>
                <div class="syfe-rag__result-snippet">${esc(r.snippet)}</div>
                <div class="syfe-rag__result-actions">
                    <button class="b3-button b3-button--outline" data-act="toggle" data-idx="${i}">${isOpen ? "收起编辑" : "展开编辑"}</button>
                    <button class="b3-button b3-button--outline" data-act="insert" data-idx="${i}">${options.onInsert ? "插入对话" : "复制片段"}</button>
                    <button class="b3-button b3-button--text" data-act="open" data-idx="${i}">打开笔记</button>
                </div>
                ${isOpen ? `<div class="syfe-rag__editor">
                    <div class="syfe-rag__editor-bar">
                        <button class="b3-button b3-button--outline" data-act="prev" data-idx="${i}" ${active?.hasPrev ? "" : "disabled"}>上一块</button>
                        <span class="syfe-rag__editor-info">块 ${chunkIndex + 1}/${chunkCount}${active?.hasPrev === false && chunkIndex === 0 ? " · 首个块" : ""}</span>
                        <button class="b3-button b3-button--outline" data-act="next" data-idx="${i}" ${active?.hasNext ? "" : "disabled"}>下一块</button>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--outline" data-act="merge-next" data-idx="${i}" ${active?.hasNext ? "" : "disabled"} title="合并下一块并去除首尾重叠">合并下一块</button>
                    </div>
                    <textarea class="b3-text-field syfe-rag__editor-text" data-editor="${esc(key)}" rows="8">${esc(text)}</textarea>
                </div>` : ""}
            </div>`;
        }).join("");
    };

    const loadChunk = async (i: number, chunkIndex: number, mergeNext = false) => {
        const r = results[i];
        if (!r) return;
        const key = resultKey(r);
        if (mergeNext) {
            const next = await getRagChunkContext(r.path, chunkIndex + 1, r.profile);
            const currentText = editedText.get(key) ?? chunkState.get(key)?.text ?? r.text;
            if (next) {
                editedText.set(key, mergeOverlap(currentText, next.text));
                const cur = await getRagChunkContext(r.path, chunkIndex, r.profile) || {
                    path: r.path, chunkIndex, chunkCount: r.chunkCount, text: currentText, hasPrev: chunkIndex > 0, hasNext: true,
                };
                chunkState.set(key, {...cur, hasNext: next.hasNext, text: editedText.get(key) || currentText});
            }
            renderResults();
            return;
        }
        const ctx = await getRagChunkContext(r.path, chunkIndex, r.profile);
        if (!ctx) return;
        chunkState.set(key, ctx);
        editedText.set(key, ctx.text);
        renderResults();
    };

    resultsEl.addEventListener("input", ev => {
        const target = ev.target as HTMLElement;
        const key = target.dataset?.editor;
        if (key && target instanceof HTMLTextAreaElement) editedText.set(key, target.value);
    });

    resultsEl.addEventListener("click", async ev => {
        const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-act]");
        if (!btn) return;
        const i = Number(btn.dataset.idx);
        const r = results[i];
        if (!r) return;
        const key = resultKey(r);
        const act = btn.dataset.act || "";
        if (act === "toggle") {
            if (expanded.has(key)) {
                expanded.delete(key);
            } else {
                expanded.add(key);
                const ctx = await getRagChunkContext(r.path, r.chunkIndex, r.profile);
                if (ctx) {
                    chunkState.set(key, ctx);
                    if (!editedText.has(key)) editedText.set(key, ctx.text);
                }
            }
            renderResults();
        } else if (act === "prev" || act === "next") {
            const cur = chunkState.get(key);
            const target = (cur?.chunkIndex ?? r.chunkIndex) + (act === "next" ? 1 : -1);
            await loadChunk(i, target);
        } else if (act === "merge-next") {
            const cur = chunkState.get(key);
            await loadChunk(i, cur?.chunkIndex ?? r.chunkIndex, true);
        } else if (act === "insert") {
            const cur = chunkState.get(key);
            const text = editedText.get(key) ?? r.text;
            const chunkIndex = cur?.chunkIndex ?? r.chunkIndex;
            const block = `【RAG 片段：${r.path}（块 ${chunkIndex + 1}/${r.chunkCount}）】\n${text}`;
            if (options.onInsert) {
                options.onInsert(block);
                showMessage("已插入 AI 对话输入框", 1800, "info");
            } else {
                try {
                    await navigator.clipboard.writeText(block);
                    showMessage("已复制 RAG 片段", 1800, "info");
                } catch {
                    showMessage("复制失败，请手动在编辑框中复制", 2200, "error");
                }
            }
        } else if (act === "open") {
            try {
                const anyPlugin = plugin as any;
                if (typeof anyPlugin.openMarkdown === "function") anyPlugin.openMarkdown(r.path);
                else if (typeof anyPlugin.openFile === "function") anyPlugin.openFile(r.path);
                else showMessage("当前环境无法打开该文件", 1800, "error");
            } catch (e) {
                showMessage(`打开失败：${(e as Error)?.message || e}`, 2400, "error");
            }
        }
    });

    const runSearch = async () => {
        const query = queryEl.value.trim();
        if (!query) {
            showMessage("请输入检索内容", 1600, "info");
            queryEl.focus();
            return;
        }
        const btn = $<HTMLButtonElement>("#syfe-rag-search");
        btn.disabled = true;
        btn.textContent = "检索中…";
        summaryEl.textContent = "正在检索索引…";
        try {
            const config = configFromForm();
            await populateGeminiProviders(config.decisionGeminiProviderId);
            await saveAiRagConfig(config);
            const hits = await searchLocalRag(query, {config, keywordFilter: filterEl.value, plugin});
            results = hits;
            editedText.clear();
            expanded.clear();
            chunkState.clear();
            renderResults();
        } catch (e) {
            results = [];
            resultsEl.innerHTML = "";
            summaryEl.textContent = `检索失败：${(e as Error)?.message || e}`;
        } finally {
            btn.disabled = false;
            btn.textContent = "检索";
        }
    };

    $<HTMLButtonElement>("#syfe-rag-search").addEventListener("click", () => void runSearch());
    $<HTMLSelectElement>("#syfe-rag-profile").addEventListener("change", async ev => {
        const selectEl = ev.target as HTMLSelectElement;
        const next = selectEl.value;
        try {
            const current = await listAiRagProfiles();
            if (next === current.active) return;
            await saveAiRagConfig(configFromForm(), current.active);
            await setActiveAiRagProfile(next);
            await reloadActiveProfile();
            await refreshStatus();
            showMessage(`已切换到索引「${next}」`, 1800, "info");
        } catch (e) {
            showMessage(`切换索引失败：${(e as Error)?.message || e}`, 2600, "error");
            await refreshProfiles();
        }
    });
    $<HTMLButtonElement>("#syfe-rag-profile-new").addEventListener("click", async () => {
        const name = await aiPromptText({
            title: "新建 RAG 索引",
            message: "新索引会复制当前索引配置，但使用独立索引文件；可自定义收录目录与向量模式。",
            placeholder: "索引名称，例如：项目笔记",
            defaultValue: "",
        });
        if (name === null) return;
        if (!name.trim()) {
            showMessage("索引名称不能为空", 1800, "error");
            return;
        }
        try {
            const res = await createAiRagProfile(name, {config: configFromForm()});
            if (!res.ok) {
                showMessage(res.error || "新建索引失败", 2400, "error");
                return;
            }
            await reloadActiveProfile();
            await refreshStatus();
            showMessage(`已创建并切换到索引「${res.name}」`, 2000, "info");
        } catch (e) {
            showMessage(`新建索引失败：${(e as Error)?.message || e}`, 2600, "error");
        }
    });
    $<HTMLButtonElement>("#syfe-rag-profile-rename").addEventListener("click", async () => {
        try {
            const current = await listAiRagProfiles();
            const name = await aiPromptText({
                title: "重命名 RAG 索引",
                message: "索引对应的配置与索引文件会一并重命名。",
                placeholder: "新的索引名称",
                defaultValue: current.active,
            });
            if (name === null || !name.trim() || name.trim() === current.active) return;
            await saveAiRagConfig(configFromForm(), current.active);
            const res = await renameAiRagProfile(current.active, name);
            if (!res.ok) {
                showMessage(res.error || "重命名失败", 2400, "error");
                return;
            }
            await reloadActiveProfile();
            await refreshStatus();
            showMessage(`索引已重命名为「${res.name}」`, 2000, "info");
        } catch (e) {
            showMessage(`重命名失败：${(e as Error)?.message || e}`, 2600, "error");
        }
    });
    $<HTMLButtonElement>("#syfe-rag-profile-delete").addEventListener("click", async () => {
        const current = await listAiRagProfiles();
        confirm("删除 RAG 索引", `确定删除索引「${current.active}」及其本地索引缓存吗？笔记文件不会被修改。`, () => {
            void deleteAiRagProfile(current.active).then(async res => {
                if (!res.ok) {
                    showMessage(res.error || "删除失败", 2400, "error");
                    return;
                }
                await reloadActiveProfile();
                await refreshStatus();
                showMessage("已删除索引", 1800, "info");
            }).catch(e => showMessage(`删除失败：${(e as Error)?.message || e}`, 2600, "error"));
        }, () => {});
    });
    queryEl.addEventListener("keydown", ev => {
        if (ev.key === "Enter" && !ev.isComposing) {
            ev.preventDefault();
            void runSearch();
        }
    });

    $<HTMLButtonElement>("#syfe-rag-export-external").addEventListener("click", async () => {
        const dir = await aiPromptText({
            title: "导出外部 RAG 索引",
            message: "把当前索引写成参考格式 index.json + vectors.bin，可填入外部索引目录只读加载。",
            placeholder: "绝对目录路径，例如 E:/RAG/external-index",
            defaultValue: "",
        });
        if (dir === null) return;
        if (!dir.trim()) {
            showMessage("导出目录不能为空", 1800, "error");
            return;
        }
        try {
            const saved = await saveAiRagConfig(configFromForm());
            fillForm(saved);
            const active = (await listAiRagProfiles()).active;
            const res = await exportRagIndexToExternalDir(dir.trim(), active);
            showMessage(`已导出外部索引：${res.files} 个文件 / ${res.chunks} 个分块 / ${res.dimension} 维 → ${res.dir}（index.json + vectors.bin）`, 3600, "info");
            await refreshStatus();
        } catch (e) {
            showMessage(`导出失败：${(e as Error)?.message || e}`, 3200, "error");
        }
    });

    $<HTMLButtonElement>("#syfe-rag-save-config").addEventListener("click", async () => {
        try {
            const saved = await saveAiRagConfig(configFromForm());
            fillForm(saved);
            const active = (await listAiRagProfiles()).active;
            showMessage(`RAG 设置已保存（索引「${active}」）`, 1800, "info");
            await refreshStatus();
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 2600, "error");
        }
    });

    $<HTMLButtonElement>("#syfe-rag-sync").addEventListener("click", async () => {
        const btn = $<HTMLButtonElement>("#syfe-rag-sync");
        btn.disabled = true;
        btn.textContent = "同步中…";
        try {
            const config = await saveAiRagConfig(configFromForm());
            fillForm(config);
            statusEl.textContent = "正在扫描库内文件…";
            const result = await syncAiRagIndex({
                config,
                plugin,
                onProgress: (done, total) => {
                    statusEl.textContent = `同步索引 ${done}/${total}…`;
                },
            });
            await refreshStatus();
            const extra = result.errors.length ? `，${result.errors.length} 个错误` : "";
            const skippedText = result.skipped ? `，跳过 ${result.skipped}` : "";
            showMessage(`索引完成：${result.files} 个文件 / ${result.chunks} 个分块（新增 ${result.added}，更新 ${result.updated}，移除 ${result.removed}，未变 ${result.unchanged}${skippedText}）${extra}`, 3200, result.errors.length ? "error" : "info");
        } catch (e) {
            showMessage(`同步失败：${(e as Error)?.message || e}`, 3000, "error");
            await refreshStatus();
        } finally {
            btn.disabled = $<HTMLButtonElement>("#syfe-rag-clear").disabled;
            btn.textContent = "同步索引";
        }
    });

    $<HTMLButtonElement>("#syfe-rag-clear").addEventListener("click", () => {
        confirm("清空 RAG 索引", "确定删除当前索引的本地 RAG 索引文件吗？只删除索引缓存，不会改动任何笔记，之后可重新同步。", () => {
            void clearAiRagIndex().then(async () => {
                results = [];
                resultsEl.innerHTML = "";
                summaryEl.textContent = "索引已清空。";
                await refreshStatus();
                showMessage("已清空 RAG 索引", 1800, "info");
            }).catch(e => showMessage(`清空失败：${(e as Error)?.message || e}`, 2600, "error"));
        }, () => {});
    });

    void getAiRagStatus().then(async status => {
        fillForm(status.config);
        await refreshProfiles(status.profile);
        await populateGeminiProviders(status.config.decisionGeminiProviderId);
        if (options.initialQuery) queryEl.value = options.initialQuery;
        return refreshStatus();
    }).then(status => {
        if (status.hasIndex && options.initialQuery) void runSearch();
    }).catch(e => {
        statusEl.textContent = `加载失败：${(e as Error)?.message || e}`;
    });

    return dialog;
}