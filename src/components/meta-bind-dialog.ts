// 元数据绑定面板（Obsidian meta-bind 的思源表单版）。
// 读取当前 Markdown 或指定文件里的 INPUT[...] 声明，渲染成表单并写回 frontmatter；
// 同时提供字段生成器，把 INPUT[type:key] 插入当前笔记。
import {Dialog, showMessage} from "siyuan";
import {readTextFile, writeFile} from "../api/file";
import {normalizePath} from "../utils/path";
import {getVisibleMarkdownContent, insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";
import {splitFrontmatter} from "../utils/heading-tools";
import {parseYamlSubset, stringifyYamlSubset, setAtPath} from "../utils/nested-yaml";
import {saveConfig} from "../utils/config";
import {
    buildMetaBindButtonYaml,
    buildMetaBindInput,
    buildMetaBindView,
    coerceFieldValue,
    defaultValueForField,
    formatMetaBindDisplay,
    getMetaBindTargetValue,
    getMetaBindValue,
    normalizeMetaBindExcludedFolders,
    parseMetaBindDisplays,
    parseMetaBindFields,
    parseMetaBindTarget,
    resolveMetaBindRuntimeSettings,
    setMetaBindMemoryTarget,
    type MetaBindField,
    type MetaBindInputType,
} from "../utils/meta-bind";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export async function openMetaBindDialog(plugin: any): Promise<void> {
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    let path = visiblePath;
    let fields: MetaBindField[] = [];
    let frontmatterRoot: Record<string, any> = {};
    let bodyText = "";
    let parseError = "";
    let values: Record<string, any> = {};

    const dialog = new Dialog({
        title: "元数据绑定（内联字段表单）",
        width: "780px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-metabind">
            <div class="syfe-metabind__hint">把笔记里的 <code>INPUT[type:字段名]</code> / <code>VIEW[{字段名}][标签]</code> 渲染成表单并写回 frontmatter（编辑器内也会实时渲染内联控件）；支持 text / textarea / number / toggle / date / time / datetime / select(...) / multiselect(...) / suggester(...) / slider(min,max,step) / progressBar(minValue,maxValue,stepSize) / list / url / email / password；同时兼容 datePicker / dateTime / inlineSelect / editor / imageSuggester / listSuggester / inlineList / inlineListSuggester / imageListSuggester 等上游别名。也支持 <code>JS_VIEW[{字段} as 变量 --- return 值]</code> 与 <code>meta-bind-js-view</code> 代码块（需在下方设置中启用 JS 视图）。</div>
            <div class="syfe-metabind__builder">
                <div class="syfe-metabind__label">Meta Bind 设置（JS 视图 / 空值显示 / 排除文件夹）</div>
                <div class="syfe-metabind__grid">
                    <label class="syfe-metabind__field"><span><input type="checkbox" data-role="set-enable-js" /> 启用 JS 视图（JS_VIEW / meta-bind-js-view）</span></label>
                    <label class="syfe-metabind__field"><span><input type="checkbox" data-role="set-null-empty" /> VIEW 空值显示为空</span></label>
                    <label class="syfe-metabind__field"><span>排除文件夹（逗号分隔）</span><input class="b3-text-field" data-role="set-excluded" placeholder="templates" /></label>
                </div>
                <div class="syfe-metabind__actions">
                    <button class="b3-button b3-button--outline" data-act="save-settings">保存 Meta Bind 设置</button>
                    <span class="syfe-metabind__status" data-role="settings-status"></span>
                </div>
            </div>
            <div class="syfe-metabind__bar">
                <input class="b3-text-field fn__flex-1" data-role="path" value="${esc(path)}" placeholder="Markdown 文件路径" />
                <button class="b3-button b3-button--outline" data-act="load">读取</button>
                <button class="b3-button" data-act="save">保存到 frontmatter</button>
            </div>
            <div class="syfe-metabind__status" data-role="status"></div>
            <div class="syfe-metabind__form" data-role="form"></div>
            <div class="syfe-metabind__displays" data-role="displays"></div>
            <div class="syfe-metabind__builder">
                <div class="syfe-metabind__label">新增输入字段</div>
                <div class="syfe-metabind__grid">
                    <label class="syfe-metabind__field"><span>字段名</span><input class="b3-text-field" data-role="b-key" placeholder="例如 status" /></label>
                    <label class="syfe-metabind__field"><span>类型</span><select class="b3-select" data-role="b-type">
                        <option value="text">文本 text</option><option value="textarea">多行 textarea</option>
                        <option value="number">数字 number</option><option value="toggle">开关 toggle</option>
                        <option value="date">日期 date</option><option value="time">时间 time</option>
                        <option value="datetime">日期时间 datetime</option><option value="select">下拉 select</option>
                        <option value="multiselect">多选 multiselect</option><option value="suggester">输入建议 suggester</option>
                        <option value="slider">滑块 slider</option>
                        <option value="progressbar">进度条 progressBar</option>
                        <option value="list">数组列表 list</option>
                        <option value="url">链接 url</option><option value="email">邮箱 email</option><option value="password">密码 password</option>
                        <option value="view">只读展示 VIEW[...]</option>
                    </select></label>
                    <label class="syfe-metabind__field" data-role="b-options-wrap" hidden><span>选项（逗号分隔）</span><input class="b3-text-field" data-role="b-options" placeholder="todo, doing, done" /></label>
                    <label class="syfe-metabind__field" data-role="b-slider-wrap" hidden><span>范围 min,max,step</span><input class="b3-text-field" data-role="b-slider" value="0,100,1" /></label>
                </div>
                <div class="syfe-metabind__actions">
                    <button class="b3-button b3-button--outline" data-act="copy-snippet">复制声明</button>
                    <button class="b3-button" data-act="insert-snippet">插入到当前笔记</button>
                    <span class="syfe-metabind__status" data-role="buildstatus"></span>
                </div>
            </div>
        <div class="syfe-metabind__builder">
                <div class="syfe-metabind__label">新增按钮声明（meta-bind-button + 内联 BUTTON[id]）</div>
                <div class="syfe-metabind__grid">
                    <label class="syfe-metabind__field"><span>按钮 ID</span><input class="b3-text-field" data-role="btn-id" value="my-button" placeholder="my-button" /></label>
                    <label class="syfe-metabind__field"><span>按钮文字</span><input class="b3-text-field" data-role="btn-label" value="执行" placeholder="执行" /></label>
                    <label class="syfe-metabind__field"><span>样式</span><select class="b3-select" data-role="btn-style">
                        <option value="default">default</option><option value="primary">primary</option>
                        <option value="destructive">destructive</option><option value="plain">plain</option>
                    </select></label>
                    <label class="syfe-metabind__field"><span>动作类型</span><select class="b3-select" data-role="btn-action">
                        <option value="command">执行命令 command</option>
                        <option value="updateMetadata">更新属性 updateMetadata</option>
                        <option value="insertIntoNote">插入到笔记 insertIntoNote</option>
                        <option value="replaceInNote">替换行 replaceInNote</option>
                        <option value="open">打开链接 open</option>
                        <option value="createNote">新建笔记 createNote</option>
                        <option value="replaceSelf">替换自身 replaceSelf</option>
                        <option value="inlineJS">执行 JS inlineJS</option>
                    </select></label>
                    <label class="syfe-metabind__field"><span data-role="btn-arg-label">命令 ID</span><input class="b3-text-field" data-role="btn-arg" placeholder="命令 langKey / 名称" /></label>
                    <label class="syfe-metabind__field"><span data-role="btn-val-label">值</span><input class="b3-text-field" data-role="btn-val" placeholder="" /></label>
                </div>
                <div class="syfe-metabind__actions">
                    <button class="b3-button b3-button--outline" data-act="copy-button-snippet">复制按钮声明</button>
                    <button class="b3-button" data-act="insert-button-snippet">插入按钮到当前笔记</button>
                    <span class="syfe-metabind__status" data-role="buttonstatus"></span>
                </div>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const pathEl = q<HTMLInputElement>('[data-role="path"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const formEl = q<HTMLElement>('[data-role="form"]');
    const displaysEl = q<HTMLElement>('[data-role="displays"]');
    const buildStatusEl = q<HTMLElement>('[data-role="buildstatus"]');
    const typeEl = q<HTMLSelectElement>('[data-role="b-type"]');
    const optionsWrap = q<HTMLElement>('[data-role="b-options-wrap"]');
    const sliderWrap = q<HTMLElement>('[data-role="b-slider-wrap"]');

    const enableJsEl = q<HTMLInputElement>('[data-role="set-enable-js"]');
    const nullEmptyEl = q<HTMLInputElement>('[data-role="set-null-empty"]');
    const excludedEl = q<HTMLInputElement>('[data-role="set-excluded"]');
    const settingsStatusEl = q<HTMLElement>('[data-role="settings-status"]');
    const initialSettings = resolveMetaBindRuntimeSettings(plugin?.config);
    enableJsEl.checked = initialSettings.enableJs;
    nullEmptyEl.checked = initialSettings.viewFieldDisplayNullAsEmpty;
    excludedEl.value = initialSettings.excludedFolders.join(", ");
    q<HTMLButtonElement>('[data-act="save-settings"]').addEventListener("click", async () => {
        try {
            if (!plugin.config) plugin.config = {};
            plugin.config.metaBindEnableJs = enableJsEl.checked;
            plugin.config.metaBindViewDisplayNullAsEmpty = nullEmptyEl.checked;
            plugin.config.metaBindExcludedFolders = normalizeMetaBindExcludedFolders(excludedEl.value);
            excludedEl.value = plugin.config.metaBindExcludedFolders.join(", ");
            await saveConfig(plugin, plugin.config);
            window.dispatchEvent(new CustomEvent("syfe:metabind-refresh"));
            settingsStatusEl.textContent = `已保存并刷新：JS ${enableJsEl.checked ? "启用" : "禁用"}，空值显示为空 ${nullEmptyEl.checked ? "开" : "关"}，排除 ${plugin.config.metaBindExcludedFolders.length} 个文件夹`;
        } catch (e) {
            settingsStatusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
        }
    });

    const refreshBuilder = () => {
        optionsWrap.hidden = typeEl.value !== "select" && typeEl.value !== "multiselect" && typeEl.value !== "suggester";
        sliderWrap.hidden = typeEl.value !== "slider" && typeEl.value !== "progressbar";
    };
    typeEl.addEventListener("change", refreshBuilder);
    refreshBuilder();

    const renderDisplays = () => {
        const displays = parseMetaBindDisplays(bodyText);
        if (!displays.length) {
            displaysEl.innerHTML = "";
            return;
        }
        displaysEl.innerHTML = `<div class="syfe-metabind__display-title">只读展示（VIEW[...] · 共 ${displays.length} 项）</div>` +
            displays.map(d => {
                const map: Record<string, any> = {};
                for (const key of d.keys) {
                    map[key] = values[key] !== undefined ? values[key] : getMetaBindValue(frontmatterRoot, key);
                }
                const res = formatMetaBindDisplay(d, map, {nullAsEmpty: resolveMetaBindRuntimeSettings(plugin?.config).viewFieldDisplayNullAsEmpty});
                const shown = res.ok ? res.text : (resolveMetaBindRuntimeSettings(plugin?.config).viewFieldDisplayNullAsEmpty ? "" : "（无法计算）");
                return `<div class="syfe-metabind__display-row"><span class="syfe-metabind__display-label">${esc(d.label || d.key)}</span><span class="syfe-metabind__display-value">${esc(shown)}</span></div>`;
            }).join("");
    };

    const currentValue = (field: MetaBindField): any => {
        const existing = values[field.key];
        if (existing !== undefined) return existing;
        return defaultValueForField(field);
    };

    const renderForm = () => {
        formEl.innerHTML = "";
        renderDisplays();
        if (parseError) {
            statusEl.textContent = `解析失败：${parseError}`;
            return;
        }
        const base = `${path || "未选择文件"} · 找到 ${fields.length} 个输入字段`;
        statusEl.textContent = parseError ? `解析失败：${parseError}` : base;
        if (!fields.length) {
            formEl.innerHTML = `<div class="syfe-metabind__empty">当前笔记里没有 INPUT[...] 声明。可在下方生成一个并插入，例如 <code>INPUT[text:status]</code>。</div>`;
            return;
        }
        for (const field of fields) {
            const row = document.createElement(field.type === "list" || field.type === "multiselect" ? "div" : "label");
            row.className = "syfe-metabind__row";
            const caption = document.createElement("span");
            caption.className = "syfe-metabind__caption";
            caption.innerHTML = `<span class="syfe-metabind__key">${esc(field.key)}</span><span class="syfe-metabind__type">${esc(field.type)}</span>`;
            row.appendChild(caption);
            const rawVal = currentValue(field);
            let val: any = rawVal;
            if (field.type === "list" || field.type === "multiselect") {
                val = Array.isArray(rawVal)
                    ? rawVal.map(x => String(x))
                    : String(rawVal ?? "").split(/[,，\n]/).map(s => s.trim()).filter(Boolean);
                values[field.key] = val.slice();
            }
            let control: HTMLElement;
            if (field.type === "toggle") {
                const input = document.createElement("input");
                input.type = "checkbox";
                input.checked = val === true || val === "true";
                input.addEventListener("change", () => {
                    values[field.key] = input.checked;
                });
                control = input;
            } else if (field.type === "textarea") {
                const textarea = document.createElement("textarea");
                textarea.className = "b3-text-field syfe-metabind__textarea";
                textarea.value = String(val ?? "");
                textarea.addEventListener("input", () => {
                    values[field.key] = textarea.value;
                });
                control = textarea;
            } else if (field.type === "select") {
                const select = document.createElement("select");
                select.className = "b3-select";
                select.innerHTML = field.options.map(opt => `<option value="${esc(opt)}" ${String(val) === opt ? "selected" : ""}>${esc(opt)}</option>`).join("");
                select.addEventListener("change", () => {
                    values[field.key] = select.value;
                });
                control = select;
            } else if (field.type === "multiselect") {
                const wrap = document.createElement("div");
                wrap.className = "syfe-mb-multi";
                wrap.dataset.role = "mb-multi";
                const opts = Array.from(new Set([...field.options, ...val]));
                if (!opts.length) {
                    wrap.innerHTML = `<span class="syfe-metabind__empty">该字段没有声明 option(...) 选项</span>`;
                }
                for (const opt of opts) {
                    const item = document.createElement("label");
                    item.className = "syfe-mb-multi__item";
                    const cb = document.createElement("input");
                    cb.type = "checkbox";
                    cb.dataset.opt = opt;
                    cb.checked = val.includes(opt);
                    cb.addEventListener("change", () => {
                        const current = Array.isArray(values[field.key]) ? values[field.key].slice() : [];
                        if (cb.checked) {
                            if (!current.includes(opt)) current.push(opt);
                        } else {
                            const idx = current.indexOf(opt);
                            if (idx >= 0) current.splice(idx, 1);
                        }
                        values[field.key] = current;
                    });
                    const text = document.createElement("span");
                    text.textContent = opt;
                    item.append(cb, text);
                    wrap.appendChild(item);
                }
                control = wrap;
            } else if (field.type === "list") {
                const wrap = document.createElement("div");
                wrap.className = "syfe-mb-list";
                wrap.dataset.role = "mb-list";
                const getList = (): string[] => Array.isArray(values[field.key]) ? values[field.key] : [];
                const commit = (next: string[]) => {
                    values[field.key] = next;
                    renderForm();
                };
                getList().forEach((item, idx) => {
                    const line = document.createElement("div");
                    line.className = "syfe-mb-list__item";
                    line.dataset.idx = String(idx);
                    const input = document.createElement("input");
                    input.className = "b3-text-field fn__flex-1";
                    input.value = item;
                    input.addEventListener("input", () => {
                        const next = getList().slice();
                        next[idx] = input.value;
                        values[field.key] = next;
                    });
                    const up = document.createElement("button");
                    up.className = "b3-button b3-button--outline syfe-mb-list__btn";
                    up.textContent = "↑";
                    up.title = "上移";
                    up.dataset.act = "list-up";
                    up.addEventListener("click", (ev) => {
                        ev.preventDefault();
                        if (idx <= 0) return;
                        const next = getList().slice();
                        [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                        commit(next);
                    });
                    const down = document.createElement("button");
                    down.className = "b3-button b3-button--outline syfe-mb-list__btn";
                    down.textContent = "↓";
                    down.title = "下移";
                    down.dataset.act = "list-down";
                    down.addEventListener("click", (ev) => {
                        ev.preventDefault();
                        const next = getList().slice();
                        if (idx >= next.length - 1) return;
                        [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
                        commit(next);
                    });
                    const del = document.createElement("button");
                    del.className = "b3-button b3-button--outline syfe-mb-list__btn";
                    del.textContent = "×";
                    del.title = "删除";
                    del.dataset.act = "list-remove";
                    del.addEventListener("click", (ev) => {
                        ev.preventDefault();
                        const next = getList().slice();
                        next.splice(idx, 1);
                        commit(next);
                    });
                    line.append(input, up, down, del);
                    wrap.appendChild(line);
                });
                const addLine = document.createElement("div");
                addLine.className = "syfe-mb-list__add";
                const addInput = document.createElement("input");
                addInput.className = "b3-text-field fn__flex-1";
                addInput.placeholder = "新增一项，回车或点添加";
                addInput.dataset.role = "list-add";
                const addBtn = document.createElement("button");
                addBtn.className = "b3-button b3-button--outline";
                addBtn.textContent = "添加";
                addBtn.dataset.act = "list-add";
                const doAdd = () => {
                    const text = addInput.value.trim();
                    if (!text) return;
                    commit([...getList(), text]);
                };
                addBtn.addEventListener("click", (ev) => {
                    ev.preventDefault();
                    doAdd();
                });
                addInput.addEventListener("keydown", (ev) => {
                    if (ev.key === "Enter") {
                        ev.preventDefault();
                        doAdd();
                    }
                });
                addLine.append(addInput, addBtn);
                wrap.appendChild(addLine);
                control = wrap;
            } else if (field.type === "suggester") {
                const input = document.createElement("input");
                input.className = "b3-text-field";
                input.type = "text";
                input.setAttribute("list", `syfe-mb-options-${field.index}`);
                input.value = String(val ?? "");
                const dl = document.createElement("datalist");
                dl.id = `syfe-mb-options-${field.index}`;
                dl.innerHTML = field.options.map(opt => `<option value="${esc(opt)}"></option>`).join("");
                input.addEventListener("input", () => {
                    values[field.key] = input.value;
                });
                const wrap = document.createElement("span");
                wrap.className = "syfe-metabind__suggester";
                wrap.append(input, dl);
                control = wrap;
            } else if (field.type === "slider" || field.type === "progressbar") {
                const wrap = document.createElement("span");
                wrap.className = "syfe-metabind__slider";
                const min = field.min ?? 0;
                const max = field.max ?? 100;
                const range = document.createElement("input");
                range.type = "range";
                range.min = String(min);
                range.max = String(max);
                range.step = String(field.step ?? 1);
                range.value = String(Number(val) || min);
                const num = document.createElement("input");
                num.type = "number";
                num.className = "b3-text-field";
                num.min = range.min;
                num.max = range.max;
                num.step = range.step;
                num.value = range.value;
                let progressEl: HTMLProgressElement | null = null;
                if (field.type === "progressbar") {
                    progressEl = document.createElement("progress");
                    progressEl.className = "syfe-metabind__progress";
                    const span = Math.max(1e-9, max - min);
                    progressEl.max = 100;
                    progressEl.value = Math.min(100, Math.max(0, ((Number(range.value) - min) / span) * 100));
                }
                const sync = (next: number) => {
                    num.value = String(next);
                    values[field.key] = next;
                    if (progressEl) {
                        const span = Math.max(1e-9, max - min);
                        progressEl.value = Math.min(100, Math.max(0, ((next - min) / span) * 100));
                    }
                };
                range.addEventListener("input", () => sync(Number(range.value)));
                num.addEventListener("change", () => {
                    const next = Number(num.value);
                    if (Number.isFinite(next)) {
                        range.value = String(next);
                        sync(next);
                    }
                });
                if (progressEl) wrap.append(progressEl, range, num);
                else wrap.append(range, num);
                control = wrap;
            } else {
                const input = document.createElement("input");
                input.className = "b3-text-field";
                input.type = field.type === "date" ? "date"
                    : field.type === "time" ? "time"
                    : field.type === "datetime" ? "datetime-local"
                    : field.type === "number" ? "number"
                    : field.type === "url" ? "url"
                    : field.type === "email" ? "email"
                    : field.type === "password" ? "password" : "text";
                if (field.placeholder) input.placeholder = field.placeholder;
                input.value = field.type === "datetime" ? String(val ?? "").slice(0, 16) : String(val ?? "");
                input.addEventListener("input", () => {
                    values[field.key] = field.type === "number" ? Number(input.value) : input.value;
                });
                control = input;
            }
            row.appendChild(control);
            formEl.appendChild(row);
        }
    };

    const loadText = (text: string) => {
        parseError = "";
        values = {};
        const fm = splitFrontmatter(text);
        bodyText = fm.body;
        if (!fm.raw) {
            frontmatterRoot = {};
            parseError = "";
            fields = parseMetaBindFields(text);
            for (const f of fields) {
                const existing = getMetaBindTargetValue(f.key, {root: frontmatterRoot, path});
                values[f.key] = existing !== undefined ? existing : defaultValueForField(f);
            }
            renderForm();
            return;
        }
        const inner = fm.raw.replace(/^---[ \t]*\r?\n/, "").replace(/\r?\n---[ \t]*$/, "");
        const parsed = parseYamlSubset(inner);
        if (parsed.ok) {
            frontmatterRoot = parsed.value;
            fields = parseMetaBindFields(text);
            for (const f of fields) {
                const existing = getMetaBindTargetValue(f.key, {root: frontmatterRoot, path});
                values[f.key] = existing !== undefined ? existing : defaultValueForField(f);
            }
        } else {
            parseError = parsed.error;
            fields = [];
        }
        renderForm();
    };

    const loadFromPath = async () => {
        const p = normalizePath(pathEl.value.trim());
        if (!p) {
            showMessage("先填写 Markdown 路径", 3000, "info");
            return;
        }
        path = p;
        try {
            loadText(await readTextFile(p));
        } catch (e) {
            parseError = `读取失败：${(e as Error)?.message || e}`;
            renderForm();
        }
    };
    q<HTMLButtonElement>('[data-act="load"]').addEventListener("click", () => void loadFromPath());
    pathEl.addEventListener("change", () => {
        path = normalizePath(pathEl.value.trim());
        if (path) void loadFromPath();
    });
    q<HTMLButtonElement>('[data-act="save"]').addEventListener("click", async () => {
        if (parseError) {
            showMessage("frontmatter 解析失败，无法写回", 3500, "error");
            return;
        }
        if (!path) {
            showMessage("没有目标文件路径", 3000, "error");
            return;
        }
        try {
            let nextRoot = JSON.parse(JSON.stringify(frontmatterRoot || {}));
            let fmCount = 0;
            let memoryCount = 0;
            for (const field of fields) {
                const coerced = coerceFieldValue(field, values[field.key]);
                values[field.key] = coerced;
                const target = parseMetaBindTarget(field.key);
                if (target.storageType === "memory" || target.storageType === "globalMemory") {
                    const res = setMetaBindMemoryTarget(target.raw, coerced, path);
                    if (!res.ok) throw new Error(res.error || `无法写入内存绑定：${field.key}`);
                    memoryCount++;
                    continue;
                }
                if (target.storageType === "scope") continue;
                const frontKey = target.storageType === "frontmatter" ? target.propPath : field.key;
                if (!frontKey) continue;
                const dotPath = frontKey.split(".").map(s => s.trim()).filter(Boolean);
                if (dotPath.length > 1 && getMetaBindValue(frontmatterRoot, frontKey) !== undefined) {
                    nextRoot = setAtPath(nextRoot, dotPath, coerced) as Record<string, any>;
                } else {
                    nextRoot = {...nextRoot, [frontKey]: coerced};
                }
                fmCount++;
            }
            if (fmCount > 0) {
                const yaml = stringifyYamlSubset(nextRoot);
                const body = bodyText.replace(/^\n+/, "");
                const next = yaml ? `---\n${yaml}\n---\n${body ? `\n${body}` : ""}` : body;
                await writeFile(path, next);
                frontmatterRoot = nextRoot;
            }
            if (memoryCount > 0 && typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("syfe:metabind-refresh"));
            }
            plugin.refreshFileTrees?.();
            renderForm();
            showMessage(`绑定字段已保存（frontmatter ${fmCount} 项，内存绑定 ${memoryCount} 项）`, 3000, "info");
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    });

    const buildSnippet = (): string => {
        const key = q<HTMLInputElement>('[data-role="b-key"]').value.trim();
        const rawType = typeEl.value;
        const optionsRaw = q<HTMLInputElement>('[data-role="b-options"]').value;
        const sliderRaw = q<HTMLInputElement>('[data-role="b-slider"]').value;
        let snippet: string;
        if (rawType === "view") {
            snippet = buildMetaBindView(key);
        } else if (rawType === "select" || rawType === "multiselect" || rawType === "suggester") {
            snippet = buildMetaBindInput({type: rawType as MetaBindInputType, key, options: optionsRaw.split(/[,，]/).map(s => s.trim())});
        } else if (rawType === "slider" || rawType === "progressbar") {
            const parts = sliderRaw.split(/[,，\s]+/).map(Number);
            snippet = buildMetaBindInput({type: rawType as MetaBindInputType, key, min: parts[0] ?? 0, max: parts[1] ?? 100, step: parts[2] ?? 1});
        } else {
            snippet = buildMetaBindInput({type: rawType as MetaBindInputType, key});
        }
        return snippet;
    };
    q<HTMLButtonElement>('[data-act="copy-snippet"]').addEventListener("click", async () => {
        try {
            const snippet = buildSnippet();
            await navigator.clipboard.writeText(snippet);
            buildStatusEl.textContent = `已复制：${snippet}`;
        } catch (e) {
            buildStatusEl.textContent = (e as Error)?.message || String(e);
        }
    });
    q<HTMLButtonElement>('[data-act="insert-snippet"]').addEventListener("click", () => {
        try {
            const snippet = buildSnippet();
            if (insertMarkdownIntoVisibleTab(plugin, `${snippet}\n`)) {
                buildStatusEl.textContent = `已插入：${snippet}`;
                const latest = getVisibleMarkdownContent(plugin);
                if (latest?.text) loadText(latest.text);
            } else {
                void navigator.clipboard.writeText(snippet).then(() => {
                    buildStatusEl.textContent = "没有可见 Markdown 页签，已复制声明";
                });
            }
        } catch (e) {
            buildStatusEl.textContent = (e as Error)?.message || String(e);
        }
    });

    // ===== 按钮声明生成器 =====
    const btnIdEl = q<HTMLInputElement>('[data-role="btn-id"]');
    const btnLabelEl = q<HTMLInputElement>('[data-role="btn-label"]');
    const btnStyleEl = q<HTMLSelectElement>('[data-role="btn-style"]');
    const btnActionEl = q<HTMLSelectElement>('[data-role="btn-action"]');
    const btnArgLabel = q<HTMLElement>('[data-role="btn-arg-label"]');
    const btnArgEl = q<HTMLInputElement>('[data-role="btn-arg"]');
    const btnValLabel = q<HTMLElement>('[data-role="btn-val-label"]');
    const btnValEl = q<HTMLInputElement>('[data-role="btn-val"]');
    const btnStatusEl = q<HTMLElement>('[data-role="buttonstatus"]');
    const refreshButtonAction = () => {
        const action = btnActionEl.value;
        const configs: Record<string, [string, string, boolean, string, string, boolean]> = {
            command: ["命令 ID", "命令 langKey / 名称", true, "值", "", false],
            updateMetadata: ["属性名 / bindTarget", "status 或 {status}", true, "写入值", "true / 文本 / JSON", true],
            insertIntoNote: ["插入行号（0=末尾）", "0", true, "插入内容", "要插入的文本", true],
            replaceInNote: ["起止行 from,to", "1,1", true, "替换内容", "替换文本", true],
            open: ["链接 / 笔记路径", "https://... 或 /data/笔记.md", true, "值", "", false],
            createNote: ["文件名", "新笔记名", true, "保存目录（可选）", "inbox", true],
            replaceSelf: ["替换文本", "替换按钮的文本", true, "值", "", false],
            inlineJS: ["参数 JSON（可选）", "{}", true, "JS 代码", "return 1", true],
        };
        const cfg = configs[action] || configs.command;
        btnArgLabel.textContent = cfg[0];
        btnArgEl.placeholder = cfg[1];
        btnArgEl.disabled = !cfg[2];
        btnValLabel.textContent = cfg[3];
        btnValEl.placeholder = cfg[4];
        btnValEl.disabled = !cfg[5];
    };
    btnActionEl.addEventListener("change", refreshButtonAction);
    refreshButtonAction();
    const buildButtonSnippet = (): string => buildMetaBindButtonYaml({
        id: btnIdEl.value.trim(),
        label: btnLabelEl.value.trim(),
        style: btnStyleEl.value as any,
        action: btnActionEl.value,
        arg: btnArgEl.value.trim(),
        value: btnValEl.value,
        folderPath: btnActionEl.value === "createNote" ? btnValEl.value.trim() : undefined,
    });
    q<HTMLButtonElement>('[data-act="copy-button-snippet"]').addEventListener("click", async () => {
        try {
            const snippet = buildButtonSnippet();
            await navigator.clipboard.writeText(snippet);
            btnStatusEl.textContent = `已复制按钮声明（含 BUTTON[${btnIdEl.value.trim() || "my-button"}]）`;
        } catch (e) {
            btnStatusEl.textContent = (e as Error)?.message || String(e);
        }
    });
    q<HTMLButtonElement>('[data-act="insert-button-snippet"]').addEventListener("click", () => {
        try {
            const snippet = buildButtonSnippet();
            if (insertMarkdownIntoVisibleTab(plugin, `${snippet}\n`)) {
                btnStatusEl.textContent = "已插入按钮声明与内联按钮";
                const latest = getVisibleMarkdownContent(plugin);
                if (latest?.text) loadText(latest.text);
            } else {
                void navigator.clipboard.writeText(snippet).then(() => {
                    btnStatusEl.textContent = "没有可见 Markdown 页签，已复制按钮声明";
                });
            }
        } catch (e) {
            btnStatusEl.textContent = (e as Error)?.message || String(e);
        }
    });

    if (path && visible?.text !== undefined && path === visiblePath) {
        loadText(visible.text);
    } else if (path) {
        await loadFromPath();
    } else {
        renderForm();
        statusEl.textContent = "当前没有可见 Markdown 笔记；填写路径后点「读取」";
    }
}