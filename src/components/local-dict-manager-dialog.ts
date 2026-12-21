// 本地词典管理弹窗：导入 JSON/CSV/TSV/TXT 词典、移除已导入词典、配置在线源/缓存/自动收录生词本。
import {Dialog, showMessage} from "siyuan";
import {clearDictionaryCache} from "../utils/dictionary";
import {
    clearLocalDictionaries,
    flushLocalDictionary,
    getDictionarySettings,
    importLocalDictionaryFromText,
    listLocalDictionaries,
    removeLocalDictionary,
    updateDictionarySettings,
    parseLocalDictionaryText,
    type OnlineDictionarySource,
} from "../utils/local-dictionary";

function escapeHTML(s: unknown): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function formatTime(ts: number): string {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function openLocalDictionaryManager(onChange?: () => void): void {
    const settings = getDictionarySettings();
    const dlg = new Dialog({
        title: "本地词典与在线源",
        width: "680px",
        height: "82vh",
        content: `<div class="syfe-ldm">
    <div class="syfe-ldm__section">
        <div class="syfe-ldm__title">查询设置</div>
        <div class="syfe-ldm__grid">
            <label class="syfe-ldm__check"><input type="checkbox" id="syfe-ldm-prefer-local" ${settings.preferLocal ? "checked" : ""} /> 本地词典优先（离线可用）</label>
            <label class="syfe-ldm__field"><span>在线词典源</span>
                <select class="b3-select" id="syfe-ldm-online-source">
                    <option value="both" ${settings.onlineSource === "both" ? "selected" : ""}>有道优先，失败回退 Free Dictionary</option>
                    <option value="youdao" ${settings.onlineSource === "youdao" ? "selected" : ""}>仅有道词典</option>
                    <option value="free-dict" ${settings.onlineSource === "free-dict" ? "selected" : ""}>仅 Free Dictionary API</option>
                </select>
            </label>
            <label class="syfe-ldm__check"><input type="checkbox" id="syfe-ldm-cache-enabled" ${settings.cacheEnabled ? "checked" : ""} /> 缓存在线查词结果</label>
            <label class="syfe-ldm__field"><span>缓存天数</span><input type="number" class="b3-text-field" id="syfe-ldm-cache-days" min="1" max="365" value="${settings.cacheDays}" /></label>
            <label class="syfe-ldm__check"><input type="checkbox" id="syfe-ldm-auto-add" ${settings.autoAddToWordbook ? "checked" : ""} /> 查词达到次数后自动加入生词本</label>
            <label class="syfe-ldm__field"><span>自动收录阈值（次）</span><input type="number" class="b3-text-field" id="syfe-ldm-auto-threshold" min="1" max="99" value="${settings.autoAddThreshold}" /></label>
            <label class="syfe-ldm__field"><span>自动收录分类</span><input class="b3-text-field" id="syfe-ldm-default-category" value="${escapeHTML(settings.defaultCategory)}" placeholder="未分类" /></label>
        </div>
        <div class="syfe-ldm__actions">
            <button class="b3-button b3-button--primary" id="syfe-ldm-save-settings">保存设置</button>
            <button class="b3-button b3-button--text" id="syfe-ldm-clear-cache">清空在线查询缓存</button>
        </div>
    </div>

    <div class="syfe-ldm__section">
        <div class="syfe-ldm__title">划词、阅读与复习</div>
        <div class="syfe-ldm__grid">
            <label class="syfe-ldm__check"><input type="checkbox" id="syfe-ldm-reading-menu" ${settings.readingModeContextMenu ? "checked" : ""} /> 阅读模式右键菜单（查词 / 生词本 / AI）</label>
            <label class="syfe-ldm__check"><input type="checkbox" id="syfe-ldm-highlight-enabled" ${settings.highlightEnabled ? "checked" : ""} /> 阅读模式高亮生词（红 / 黄 / 绿三级）</label>
            <label class="syfe-ldm__check"><input type="checkbox" id="syfe-ldm-pdf-lookup" ${settings.pdfLookupEnabled ? "checked" : ""} /> PDF 双击英文查词</label>
            <label class="syfe-ldm__check"><input type="checkbox" id="syfe-ldm-pdf-menu" ${settings.pdfContextMenu ? "checked" : ""} /> PDF 选区右键菜单（查词 / 生词本 / AI）</label>
            <label class="syfe-ldm__check"><input type="checkbox" id="syfe-ldm-pdf-highlight" ${settings.pdfHighlightEnabled ? "checked" : ""} /> PDF 高亮生词（红 / 黄 / 绿三级）</label>
            <label class="syfe-ldm__field"><span>每次复习上限（0 = 不限）</span><input type="number" class="b3-text-field" id="syfe-ldm-review-limit" min="0" max="9999" value="${settings.dailyReviewLimit}" /></label>
        </div>
        <label class="syfe-ldm__field syfe-ldm__prompt"><span>AI 详解自定义提示词（留空使用内置提示词；支持 <code>{word}</code> 占位符）</span>
            <textarea class="b3-text-field fn__block" id="syfe-ldm-ai-detail-prompt" rows="3" placeholder="例如：你是一位雅思老师，请用中英双语讲解 {word}，并给出两个例句。">${escapeHTML(settings.aiDetailPrompt)}</textarea>
        </label>
    </div>

    <div class="syfe-ldm__section">
        <div class="syfe-ldm__title">导入本地词典</div>
        <div class="syfe-ldm__hint">支持 JSON / CSV / TSV / TXT：JSON 可为 <code>{"apple":"苹果"}</code> 或 <code>[{"word":"apple","definition":"苹果","phonetic":"/ˈæpl/","pos":"noun"}]</code>；CSV/TSV 可带表头 <code>word,definition,phonetic,pos,example</code>；TXT 每行 <code>word&lt;Tab&gt;释义</code> 或 <code>word=释义</code>。MDX 为二进制压缩格式，暂不解析，请先转换为文本格式。</div>
        <div class="syfe-ldm__import-grid">
            <label class="syfe-ldm__field"><span>词典名称</span><input class="b3-text-field" id="syfe-ldm-name" placeholder="例如：本地英汉词典" /></label>
            <label class="syfe-ldm__field"><span>格式</span>
                <select class="b3-select" id="syfe-ldm-format">
                    <option value="">自动识别</option>
                    <option value="json">JSON</option>
                    <option value="csv">CSV</option>
                    <option value="tsv">TSV</option>
                    <option value="txt">TXT</option>
                </select>
            </label>
            <label class="syfe-ldm__field"><span>从文件读取</span><input type="file" class="b3-text-field" id="syfe-ldm-file" accept=".json,.csv,.tsv,.txt,.mdx" /></label>
        </div>
        <textarea class="b3-text-field fn__block syfe-ldm__textarea" id="syfe-ldm-text" rows="5" placeholder="也可以直接把词典内容粘贴到这里…"></textarea>
        <div class="syfe-ldm__actions">
            <button class="b3-button b3-button--outline" id="syfe-ldm-import">导入词典</button>
            <span class="syfe-ldm__status" id="syfe-ldm-import-status"></span>
        </div>
    </div>

    <div class="syfe-ldm__section">
        <div class="syfe-ldm__title">已导入的本地词典 <span class="syfe-ldm__sub" id="syfe-ldm-count"></span></div>
        <div class="syfe-ldm__list" id="syfe-ldm-list"></div>
    </div>
</div>`,
    });
    const root = dlg.element;
    const listEl = root.querySelector("#syfe-ldm-list") as HTMLElement;
    const countEl = root.querySelector("#syfe-ldm-count") as HTMLElement;
    const fileEl = root.querySelector("#syfe-ldm-file") as HTMLInputElement;
    const nameEl = root.querySelector("#syfe-ldm-name") as HTMLInputElement;
    const textEl = root.querySelector("#syfe-ldm-text") as HTMLTextAreaElement;
    const formatEl = root.querySelector("#syfe-ldm-format") as HTMLSelectElement;
    const importStatus = root.querySelector("#syfe-ldm-import-status") as HTMLElement;

    const renderList = (): void => {
        const list = listLocalDictionaries();
        countEl.textContent = list.length ? `（${list.length} 本）` : "";
        if (!list.length) {
            listEl.innerHTML = `<div class="syfe-ldm__empty">还没有导入本地词典。导入后查词会优先离线命中，多本词典的释义会按导入时间从新到旧聚合。</div>`;
            return;
        }
        listEl.innerHTML = list.map(item => `<div class="syfe-ldm__row" data-dict-id="${escapeHTML(item.id)}">
    <div class="syfe-ldm__row-main">
        <div class="syfe-ldm__row-name">${escapeHTML(item.name)}<span class="syfe-ldm__badge">${escapeHTML(item.format.toUpperCase())}</span></div>
        <div class="syfe-ldm__row-meta">${item.entryCount} 个词头 · 导入于 ${formatTime(item.importedAt)}</div>
    </div>
    <button class="b3-button b3-button--text syfe-ldm__remove" data-remove-id="${escapeHTML(item.id)}">移除</button>
</div>`).join("");
    };

    fileEl.addEventListener("change", async () => {
        const file = fileEl.files?.[0];
        if (!file) return;
        try {
            if (/\.mdx(?:\.\w+)?$/i.test(file.name)) {
                throw new Error("暂不支持 MDX 二进制词典，请先转换为 JSON / CSV / TSV / TXT 文本词典");
            }
            const content = await file.text();
            nameEl.value = file.name.replace(/\.[^.]+$/, "");
            textEl.value = content;
            if (formatEl.value) {
                // 已选手动格式时保留
            }
            try {
                const parsed = parseLocalDictionaryText(content, undefined, file.name);
                importStatus.textContent = `已读取 ${file.name}：识别为 ${parsed.format.toUpperCase()}，解析到 ${parsed.entries.length} 条`;
            } catch (e: any) {
                importStatus.textContent = `已读取 ${file.name}，但预览解析失败：${e?.message || e}`;
            }
        } catch (e: any) {
            importStatus.textContent = "";
            showMessage(e?.message || String(e), 4000, "error");
        }
    });

    root.querySelector("#syfe-ldm-save-settings")?.addEventListener("click", async () => {
        try {
            const onlineSource = (root.querySelector("#syfe-ldm-online-source") as HTMLSelectElement).value as OnlineDictionarySource;
            const patch = {
                preferLocal: (root.querySelector("#syfe-ldm-prefer-local") as HTMLInputElement).checked,
                onlineSource,
                cacheEnabled: (root.querySelector("#syfe-ldm-cache-enabled") as HTMLInputElement).checked,
                cacheDays: Number((root.querySelector("#syfe-ldm-cache-days") as HTMLInputElement).value) || 7,
                autoAddToWordbook: (root.querySelector("#syfe-ldm-auto-add") as HTMLInputElement).checked,
                autoAddThreshold: Number((root.querySelector("#syfe-ldm-auto-threshold") as HTMLInputElement).value) || 3,
                defaultCategory: (root.querySelector("#syfe-ldm-default-category") as HTMLInputElement).value.trim() || "未分类",
                readingModeContextMenu: (root.querySelector("#syfe-ldm-reading-menu") as HTMLInputElement).checked,
                highlightEnabled: (root.querySelector("#syfe-ldm-highlight-enabled") as HTMLInputElement).checked,
                pdfLookupEnabled: (root.querySelector("#syfe-ldm-pdf-lookup") as HTMLInputElement).checked,
                pdfContextMenu: (root.querySelector("#syfe-ldm-pdf-menu") as HTMLInputElement).checked,
                pdfHighlightEnabled: (root.querySelector("#syfe-ldm-pdf-highlight") as HTMLInputElement).checked,
                dailyReviewLimit: Number((root.querySelector("#syfe-ldm-review-limit") as HTMLInputElement).value) || 0,
                aiDetailPrompt: (root.querySelector("#syfe-ldm-ai-detail-prompt") as HTMLTextAreaElement).value,
            };
            const saved = updateDictionarySettings(patch);
            await flushLocalDictionary();
            // 回填归一化后的值
            (root.querySelector("#syfe-ldm-cache-days") as HTMLInputElement).value = String(saved.cacheDays);
            (root.querySelector("#syfe-ldm-auto-threshold") as HTMLInputElement).value = String(saved.autoAddThreshold);
            (root.querySelector("#syfe-ldm-default-category") as HTMLInputElement).value = saved.defaultCategory;
            (root.querySelector("#syfe-ldm-review-limit") as HTMLInputElement).value = String(saved.dailyReviewLimit);
            (root.querySelector("#syfe-ldm-ai-detail-prompt") as HTMLTextAreaElement).value = saved.aiDetailPrompt;
            onChange?.();
            showMessage("词典设置已保存", 2200, "info");
        } catch (e: any) {
            showMessage(`保存设置失败：${e?.message || e}`, 3500, "error");
        }
    });

    root.querySelector("#syfe-ldm-clear-cache")?.addEventListener("click", async () => {
        clearDictionaryCache();
        await flushLocalDictionary();
        onChange?.();
        showMessage("已清空在线查询缓存", 2200, "info");
    });

    root.querySelector("#syfe-ldm-import")?.addEventListener("click", async () => {
        const name = nameEl.value.trim() || fileEl.files?.[0]?.name.replace(/\.[^.]+$/, "") || "";
        const text = textEl.value;
        if (!name) {
            showMessage("请填写词典名称", 2500, "error");
            nameEl.focus();
            return;
        }
        if (!text.trim()) {
            showMessage("请先选择词典文件或粘贴词典内容", 2500, "error");
            textEl.focus();
            return;
        }
        try {
            const fmt = formatEl.value ? formatEl.value as any : undefined;
            const summary = importLocalDictionaryFromText(name, text, fmt);
            await flushLocalDictionary();
            renderList();
            onChange?.();
            importStatus.textContent = `已导入「${summary.name}」：${summary.entryCount} 个词头（${summary.format.toUpperCase()}）`;
            showMessage(`已导入本地词典「${summary.name}」：${summary.entryCount} 个词头`, 3200, "info");
            textEl.value = "";
            nameEl.value = "";
            fileEl.value = "";
        } catch (e: any) {
            importStatus.textContent = `导入失败：${e?.message || e}`;
            showMessage(`导入失败：${e?.message || e}`, 4500, "error");
        }
    });

    listEl.addEventListener("click", async (ev: MouseEvent) => {
        const target = ev.target as HTMLElement | null;
        const removeBtn = target?.closest?.("[data-remove-id]") as HTMLElement | null;
        if (!removeBtn) return;
        const id = removeBtn.dataset.removeId || "";
        const item = listLocalDictionaries().find(d => d.id === id);
        if (!id) return;
        if (removeLocalDictionary(id)) {
            await flushLocalDictionary();
            renderList();
            onChange?.();
            showMessage(`已移除本地词典${item ? `「${item.name}」` : ""}`, 2400, "info");
        }
    });

    renderList();
}

/** 清空所有本地词典（测试和重置设置用，不删除生词本）。 */
export async function clearAllLocalDictionaries(): Promise<void> {
    clearLocalDictionaries();
    await flushLocalDictionary();
}