// Agent Skills 管理对话框：浏览内置/自定义技能，编辑 SKILL.md 以及 references/、scripts/、workflows/ 下的附加文件。
import {Dialog, showMessage} from "siyuan";
import {mkdir, readTextFile, removeFile, writeFile} from "../api/file";
import {
    AGENT_SKILLS_FOLDER,
    EXTERNAL_SKILL_HOST_PLUGIN_ID,
    EXTERNAL_SKILL_HOST_VERSION,
    OFFICIAL_SKILLS_REPO,
    compareSkillVersions,
    copyBuiltinAgentSkill,
    createCustomAgentSkill,
    currentAgentSkillsVersion,
    deleteCustomAgentSkill,
    fetchExternalSkillCatalog,
    importExternalSkills,
    listInstalledExternalSkills,
    loadActiveSkillIds,
    listAgentSkills,
    loadAgentSkill,
    newReferenceTemplate,
    newScriptTemplate,
    newSkillTemplate,
    newWorkflowTemplate,
    readAgentSkillFile,
    saveActiveSkillIds,
    writeAgentSkillFile,
    type AgentSkill,
    type ExternalSkillCatalogEntry,
    type InstalledExternalSkill,
} from "../utils/ai-agent-skills";
import {aiConfirm, aiPromptText} from "./ai-ui";

let externalCatalogCache: ExternalSkillCatalogEntry[] | null = null;
let externalInstalledCache: InstalledExternalSkill[] | null = null;

function escapeHTML(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function fileOptions(skill: AgentSkill): string[] {
    return [
        "SKILL.md",
        ...skill.references.map(p => `references/${p}`),
        ...skill.scripts.map(p => `scripts/${p}`),
        ...skill.workflows.map(p => `workflows/${p}`),
        ...(skill.extras || []),
    ];
}

function baseName(path: string): string {
    return path.split("/").pop() || path;
}

export function openAiAgentSkillsDialog(onChanged?: (skills: AgentSkill[]) => void): void {
    const dialog = new Dialog({
        title: "Agent Skills",
        width: "980px",
        height: "760px",
        content: `<div class="b3-dialog__content syfe-skills">
            <div class="syfe-skills__top">
                <span class="syfe-skills__hint">技能保存在 ${AGENT_SKILLS_FOLDER}/<id>/，包含 SKILL.md、references/、scripts/、workflows/ 及 manifest.json/patches/；脚本仅支持桌面端运行（.js/.ts/.py/.sh/.ps1/.rb）。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-skills-import" type="button" title="从 GitHub ${OFFICIAL_SKILLS_REPO} 导入兼容技能">从官方仓库导入</button>
                <button class="b3-button b3-button--text" id="syfe-skills-new" type="button">新建技能</button>
                <button class="b3-button b3-button--text" id="syfe-skills-copy" type="button">复制为自定义</button>
                <button class="b3-button b3-button--text" id="syfe-skills-refresh" type="button">刷新</button>
            </div>
            <div class="syfe-skills__body">
                <div class="syfe-skills__side" id="syfe-skills-list"></div>
                <div class="syfe-skills__main">
                    <div class="syfe-skills__row">
                        <span class="syfe-skills__title" id="syfe-skills-title">技能</span>
                        <label class="syfe-skills__active" title="勾选后该技能会在 AI 对话中默认激活，可按会话在工具栏「技能」里调整">
                            <input type="checkbox" id="syfe-skills-active" /> 对话中启用
                        </label>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text" id="syfe-skills-delete" type="button">删除技能</button>
                    </div>
                    <div class="syfe-skills__row">
                        <select class="b3-select syfe-skills__file" id="syfe-skills-file"></select>
                        <button class="b3-button b3-button--text" id="syfe-skills-new-ref" type="button">新建参考</button>
                        <button class="b3-button b3-button--text" id="syfe-skills-new-script" type="button">新建脚本</button>
                        <button class="b3-button b3-button--text" id="syfe-skills-new-workflow" type="button">新建工作流</button>
                        <button class="b3-button b3-button--text" id="syfe-skills-del-file" type="button">删除文件</button>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text" id="syfe-skills-save" type="button">保存</button>
                    </div>
                    <textarea class="b3-text-field syfe-skills__editor" id="syfe-skills-textarea" spellcheck="false" placeholder="在此编写 SKILL.md 或附加文件…"></textarea>
                    <div class="syfe-skills__meta" id="syfe-skills-meta"></div>
                </div>
            </div>
        </div>`,
    });

    const listEl = dialog.element.querySelector("#syfe-skills-list") as HTMLElement;
    const titleEl = dialog.element.querySelector("#syfe-skills-title") as HTMLElement;
    const activeEl = dialog.element.querySelector("#syfe-skills-active") as HTMLInputElement;
    const fileEl = dialog.element.querySelector("#syfe-skills-file") as HTMLSelectElement;
    const editorEl = dialog.element.querySelector("#syfe-skills-textarea") as HTMLTextAreaElement;
    const metaEl = dialog.element.querySelector("#syfe-skills-meta") as HTMLElement;
    const copyBtn = dialog.element.querySelector("#syfe-skills-copy") as HTMLButtonElement;
    const importBtn = dialog.element.querySelector("#syfe-skills-import") as HTMLButtonElement;
    const deleteBtn = dialog.element.querySelector("#syfe-skills-delete") as HTMLButtonElement;
    const saveBtn = dialog.element.querySelector("#syfe-skills-save") as HTMLButtonElement;
    const newRefBtn = dialog.element.querySelector("#syfe-skills-new-ref") as HTMLButtonElement;
    const newScriptBtn = dialog.element.querySelector("#syfe-skills-new-script") as HTMLButtonElement;
    const newWorkflowBtn = dialog.element.querySelector("#syfe-skills-new-workflow") as HTMLButtonElement;
    const delFileBtn = dialog.element.querySelector("#syfe-skills-del-file") as HTMLButtonElement;

    let skills: AgentSkill[] = [];
    let current: AgentSkill | null = null;
    let currentFile = "SKILL.md";
    let dirty = false;
    let busy = false;

    const setMeta = (text: string) => {
        metaEl.textContent = text;
    };

    const markDirty = () => {
        dirty = true;
        setMeta("有未保存修改");
    };

    const notifyChanged = () => {
        try { onChanged?.(skills); } catch { /* ignore */ }
    };

    const renderList = () => {
        listEl.innerHTML = "";
        if (!skills.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-skills__empty";
            empty.textContent = "还没有技能";
            listEl.appendChild(empty);
            return;
        }
        for (const skill of skills) {
            const item = document.createElement("div");
            item.className = `syfe-skills__item${current?.id === skill.id ? " is-active" : ""}`;
            item.dataset.id = skill.id;
            item.title = `${skill.id}${skill.description ? ` · ${skill.description}` : ""}`;
            const name = document.createElement("span");
            name.className = "syfe-skills__itemname";
            name.textContent = skill.name;
            const badge = document.createElement("span");
            badge.className = "syfe-skills__badge";
            badge.textContent = skill.builtin ? "内置" : (skill.version ? `v${skill.version}` : "自定义");
            item.append(name, badge);
            item.addEventListener("click", () => {
                if (busy) return;
                if (dirty && current && !window.confirm("当前文件有未保存修改，切换将丢弃这些修改，继续吗？")) return;
                void selectSkill(skill.id);
            });
            listEl.appendChild(item);
        }
    };

    const renderFiles = () => {
        const opts = current ? fileOptions(current) : [];
        if (current && !opts.includes(currentFile)) currentFile = "SKILL.md";
        fileEl.innerHTML = opts.map(path => {
            const label = path === "SKILL.md" ? "SKILL.md（技能说明）" : path;
            return `<option value="${escapeHTML(path)}"${path === currentFile ? " selected" : ""}>${escapeHTML(label)}</option>`;
        }).join("");
        fileEl.disabled = !current || current.builtin;
        newRefBtn.disabled = !current || current.builtin;
        newScriptBtn.disabled = !current || current.builtin;
        newWorkflowBtn.disabled = !current || current.builtin;
        delFileBtn.disabled = !current || current.builtin || currentFile === "SKILL.md";
    };

    const loadFile = async (path: string) => {
        if (!current) return;
        currentFile = path;
        try {
            editorEl.value = await readAgentSkillFile(current.id, path);
            dirty = false;
            setMeta(`${current.id} / ${path} · ${editorEl.value.length} 字`);
        } catch (e) {
            editorEl.value = "";
            setMeta(`读取失败：${(e as Error)?.message || e}`);
        }
    };

    const refreshActiveBox = () => {
        if (!current) return;
        const active = new Set(loadActiveSkillIds(skills.map(s => s.id)));
        activeEl.checked = active.has(current.id);
        activeEl.disabled = false;
    };

    const applySelected = async (preferredFile = "SKILL.md") => {
        if (!current) {
            titleEl.textContent = "技能";
            editorEl.value = "";
            fileEl.innerHTML = "";
            metaEl.textContent = "";
            activeEl.checked = false;
            activeEl.disabled = true;
            copyBtn.disabled = true;
            deleteBtn.disabled = true;
            saveBtn.disabled = true;
            newRefBtn.disabled = true;
            newScriptBtn.disabled = true;
            newWorkflowBtn.disabled = true;
            delFileBtn.disabled = true;
            return;
        }
        titleEl.textContent = `${current.name}（${current.id}）`;
        titleEl.title = current.builtin ? "内置技能只读，可点「复制为自定义」后编辑" : `${AGENT_SKILLS_FOLDER}/${current.id}`;
        copyBtn.disabled = false;
        deleteBtn.disabled = current.builtin;
        saveBtn.disabled = current.builtin;
        currentFile = preferredFile;
        renderFiles();
        refreshActiveBox();
        await loadFile(currentFile);
    };

    const selectSkill = async (id: string, preferredFile = "SKILL.md") => {
        const skill = await loadAgentSkill(id);
        current = skill;
        currentFile = preferredFile;
        renderList();
        await applySelected(preferredFile);
    };

    const reload = async (preferId?: string) => {
        skills = await listAgentSkills();
        if (preferId) {
            await selectSkill(preferId);
            notifyChanged();
            return;
        }
        if (current) {
            const curId = current.id;
            const still = skills.find(s => s.id === curId);
            if (still) {
                await selectSkill(still.id, currentFile);
                notifyChanged();
                return;
            }
        }
        current = skills[0] || null;
        renderList();
        await applySelected("SKILL.md");
        notifyChanged();
    };

    const createSkill = async () => {
        if (busy) return;
        const input = await aiPromptText({
            title: "新建 Agent Skill",
            message: "输入技能目录名（也会写入 SKILL.md 的 name，可稍后修改）。",
            defaultValue: "新技能",
            placeholder: "如 会议纪要整理",
        });
        if (input === null) return;
        const name = input.trim();
        if (!name) return;
        busy = true;
        try {
            const created = await createCustomAgentSkill(name);
            current = created;
            currentFile = "SKILL.md";
            await reload(created.id);
            setMeta(`已创建 ${AGENT_SKILLS_FOLDER}/${created.id}/SKILL.md`);
        } catch (e) {
            showMessage(`新建技能失败：${(e as Error)?.message || e}`, 3200, "error");
        } finally {
            busy = false;
        }
    };

    const saveCurrent = async () => {
        if (!current) return;
        if (current.builtin) {
            setMeta("内置技能只读，请先复制为自定义技能");
            return;
        }
        try {
            await writeAgentSkillFile(current.id, currentFile, editorEl.value);
            dirty = false;
            const updated = await loadAgentSkill(current.id);
            if (updated) {
                current = updated;
                skills = await listAgentSkills();
                renderList();
                titleEl.textContent = `${updated.name}（${updated.id}）`;
                if (currentFile === "SKILL.md") await applySelected("SKILL.md");
                else await loadFile(currentFile);
            }
            setMeta(`已保存 ${current.id} / ${currentFile}`);
            notifyChanged();
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 3200, "error");
        }
    };

    const createExtraFile = async (kind: "references" | "scripts" | "workflows") => {
        if (!current || current.builtin) return;
        const defaultName = kind === "references" ? "guide.md" : (kind === "scripts" ? "print-args.js" : "example.md");
        const input = await aiPromptText({
            title: kind === "references" ? "新建参考文件" : (kind === "scripts" ? "新建脚本" : "新建技能工作流"),
            message: kind === "references" ? "输入 references/ 下的文件名" : (kind === "scripts" ? "输入 scripts/ 下的文件名（.js/.ts/.py/.sh/.ps1/.rb）" : "输入 workflows/ 下的工作流文件名"),
            defaultValue: defaultName,
            placeholder: defaultName,
        });
        if (input === null) return;
        let name = input.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/^(references|scripts|workflows)\//i, "");
        if (!name || name.split("/").some(seg => seg === ".." || seg === "." || seg === "")) return;
        if (kind === "scripts" && !/\.[a-z0-9]+$/i.test(name)) name = `${name}.js`;
        if ((kind === "references" || kind === "workflows") && !/\.md$/i.test(name)) name = `${name}.md`;
        const rel = `${kind}/${name}`;
        const template = kind === "references" ? newReferenceTemplate(baseName(name).replace(/\.md$/i, ""))
            : (kind === "scripts" ? newScriptTemplate(name) : newWorkflowTemplate(baseName(name).replace(/\.md$/i, "")));
        try {
            await writeAgentSkillFile(current.id, rel, template);
            const updated = await loadAgentSkill(current.id);
            if (updated) current = updated;
            skills = await listAgentSkills();
            renderList();
            currentFile = rel;
            renderFiles();
            await loadFile(rel);
            setMeta(`已新建 ${current.id} / ${rel}`);
            notifyChanged();
        } catch (e) {
            showMessage(`新建失败：${(e as Error)?.message || e}`, 3200, "error");
        }
    };

    dialog.element.querySelector("#syfe-skills-new")?.addEventListener("click", () => void createSkill());
    dialog.element.querySelector("#syfe-skills-refresh")?.addEventListener("click", () => void reload());
    copyBtn.addEventListener("click", () => {
        if (!current) return;
        void copyBuiltinAgentSkill(current.id).then(async copied => {
            current = copied;
            currentFile = "SKILL.md";
            await reload(copied.id);
            setMeta(`已复制为自定义技能 ${copied.id}`);
        }).catch(e => showMessage(`复制失败：${(e as Error)?.message || e}`, 3200, "error"));
    });
    deleteBtn.addEventListener("click", () => {
        if (!current || current.builtin) return;
        const target = current;
        void aiConfirm({
            title: "删除 Agent Skill",
            path: `${AGENT_SKILLS_FOLDER}/${target.id}`,
            detail: "将删除该技能目录及其中所有参考文件、脚本与工作流，无法恢复。",
            okText: "删除",
            danger: true,
        }).then(async ok => {
            if (!ok) return;
            try {
                await deleteCustomAgentSkill(target.id);
                const ids = loadActiveSkillIds().filter(id => id !== target.id);
                saveActiveSkillIds(ids);
                current = null;
                dirty = false;
                await reload();
                setMeta(`已删除技能 ${target.id}`);
            } catch (e) {
                showMessage(`删除失败：${(e as Error)?.message || e}`, 3200, "error");
            }
        });
    });
    activeEl.addEventListener("change", () => {
        if (!current) return;
        const ids = loadActiveSkillIds(skills.map(s => s.id));
        const next = new Set(ids);
        if (activeEl.checked) next.add(current.id);
        else next.delete(current.id);
        saveActiveSkillIds(Array.from(next));
        notifyChanged();
    });
    fileEl.addEventListener("change", () => {
        if (!current) return;
        if (dirty && !window.confirm("当前文件有未保存修改，切换将丢弃这些修改，继续吗？")) {
            fileEl.value = currentFile;
            return;
        }
        void loadFile(fileEl.value).then(async () => {
            renderFiles();
            if (current) await selectSkill(current.id, currentFile);
        });
    });
    editorEl.addEventListener("input", markDirty);
    saveBtn.addEventListener("click", () => void saveCurrent());
    newRefBtn.addEventListener("click", () => void createExtraFile("references"));
    newScriptBtn.addEventListener("click", () => void createExtraFile("scripts"));
    newWorkflowBtn.addEventListener("click", () => void createExtraFile("workflows"));
    delFileBtn.addEventListener("click", () => {
        if (!current || current.builtin || currentFile === "SKILL.md") return;
        const target = current;
        const rel = currentFile;
        void aiConfirm({
            title: "删除技能文件",
            path: `${AGENT_SKILLS_FOLDER}/${target.id}/${rel}`,
            detail: "删除后无法恢复。",
            okText: "删除",
            danger: true,
        }).then(async ok => {
            if (!ok) return;
            try {
                await removeFile(`${AGENT_SKILLS_FOLDER}/${target.id}/${rel}`);
                const updated = await loadAgentSkill(target.id);
                current = updated;
                currentFile = "SKILL.md";
                skills = await listAgentSkills();
                renderList();
                await applySelected("SKILL.md");
                setMeta(`已删除 ${rel}`);
                notifyChanged();
            } catch (e) {
                showMessage(`删除失败：${(e as Error)?.message || e}`, 3200, "error");
            }
        });
    });

    const openOfficialSkillsDialog = () => {
        const ext = new Dialog({
            title: "从官方仓库导入 Agent Skills",
            width: "820px",
            height: "660px",
            content: `<div class="b3-dialog__content syfe-extskills">
                <div class="syfe-extskills__top">
                    <span class="syfe-extskills__hint">来源固定为 GitHub <code>${escapeHTML(OFFICIAL_SKILLS_REPO)}</code>。只导入包含 SKILL.md 与 manifest.json、且兼容宿主 ${escapeHTML(EXTERNAL_SKILL_HOST_PLUGIN_ID)} ${escapeHTML(EXTERNAL_SKILL_HOST_VERSION)}（由本插件 v${escapeHTML(currentAgentSkillsVersion())} 实现）的技能；manifest 中对应宿主补丁会在导入时应用。</span>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--text" id="syfe-extskills-refresh" type="button">刷新列表</button>
                </div>
                <div class="syfe-extskills__status" id="syfe-extskills-status">正在读取官方仓库技能清单…</div>
                <div class="syfe-extskills__section">可安装 / 更新的官方技能</div>
                <div class="syfe-extskills__list" id="syfe-extskills-catalog"></div>
                <div class="syfe-extskills__section">已安装技能</div>
                <div class="syfe-extskills__list" id="syfe-extskills-installed"></div>
            </div>`,
        });
        const statusEl = ext.element.querySelector("#syfe-extskills-status") as HTMLElement;
        const catalogEl = ext.element.querySelector("#syfe-extskills-catalog") as HTMLElement;
        const installedEl = ext.element.querySelector("#syfe-extskills-installed") as HTMLElement;
        const refreshBtn = ext.element.querySelector("#syfe-extskills-refresh") as HTMLButtonElement;
        let catalog: ExternalSkillCatalogEntry[] = [];
        let installed: InstalledExternalSkill[] = [];
        let loading = false;
        let busyId = "";

        const renderInstalled = () => {
            if (!installed.length) {
                installedEl.innerHTML = `<div class="syfe-extskills__empty">还没有自定义或导入的技能</div>`;
                return;
            }
            installedEl.innerHTML = installed.map(item => {
                const entry = catalog.find(c => c.id === item.id);
                const cmp = entry && item.version ? compareSkillVersions(entry.version, item.version) : null;
                let action = `<span class="syfe-extskills__note">${entry ? "已是最新" : "仅本地"}</span>`;
                if (entry && cmp !== null && cmp > 0) {
                    action = `<button class="b3-button b3-button--outline" data-skill-id="${escapeHTML(item.id)}" type="button"${busyId ? " disabled" : ""}>更新到 v${escapeHTML(entry.version)}</button>`;
                } else if (entry && item.version === null) {
                    action = `<button class="b3-button b3-button--outline" data-skill-id="${escapeHTML(item.id)}" type="button"${busyId ? " disabled" : ""}>安装 v${escapeHTML(entry.version)}</button>`;
                }
                return `<div class="syfe-extskills__item">
                    <div class="syfe-extskills__main">
                        <div class="syfe-extskills__name">${escapeHTML(item.name)} <span class="syfe-extskills__id">${escapeHTML(item.id)}</span></div>
                        <div class="syfe-extskills__desc">${item.version ? `已安装版本 v${escapeHTML(item.version)}` : "未记录 manifest 版本"}${entry ? ` · 官方仓库 v${escapeHTML(entry.version)}` : ""}</div>
                    </div>
                    ${action}
                </div>`;
            }).join("");
        };

        const renderCatalog = () => {
            if (!catalog.length) {
                catalogEl.innerHTML = `<div class="syfe-extskills__empty">官方仓库中没有兼容当前宿主/版本的外部技能</div>`;
                return;
            }
            catalogEl.innerHTML = catalog.map(entry => {
                const local = installed.find(item => item.id === entry.id) || null;
                let actionLabel = "安装";
                let disabled = false;
                const tags: string[] = [];
                if (local) {
                    tags.push(local.version ? `已安装 v${local.version}` : "已安装（无 manifest 版本）");
                    const cmp = local.version ? compareSkillVersions(entry.version, local.version) : null;
                    if (cmp !== null && cmp <= 0) {
                        actionLabel = "已是最新";
                        disabled = true;
                    } else if (cmp !== null && cmp > 0) {
                        actionLabel = `更新到 v${entry.version}`;
                        tags.push("可更新");
                    } else {
                        actionLabel = "重新安装";
                    }
                } else {
                    tags.push("未安装");
                }
                return `<div class="syfe-extskills__item">
                    <div class="syfe-extskills__main">
                        <div class="syfe-extskills__name">${escapeHTML(entry.name)} <span class="syfe-extskills__id">${escapeHTML(entry.id)} · v${escapeHTML(entry.version)}</span> <span class="syfe-extskills__tag">${escapeHTML(tags.join(" · "))}</span></div>
                        <div class="syfe-extskills__desc">${escapeHTML(entry.description || "（无描述）")}</div>
                    </div>
                    <button class="b3-button b3-button--outline" data-skill-id="${escapeHTML(entry.id)}" type="button"${disabled || busyId ? " disabled" : ""}>${escapeHTML(actionLabel)}</button>
                </div>`;
            }).join("");
        };

        const installOne = async (skillId: string) => {
            if (busyId) return;
            const entry = catalog.find(item => item.id === skillId);
            if (!entry) return;
            const local = installed.find(item => item.id === skillId) || null;
            const ok = await aiConfirm({
                title: local ? "更新外部技能" : "安装外部技能",
                path: `${AGENT_SKILLS_FOLDER}/${entry.id}`,
                detail: local
                    ? `将把 ${entry.id} 更新到 v${entry.version}，同名文件会被覆盖；源仓库已移除的旧文件不会删除。`
                    : `将从 ${OFFICIAL_SKILLS_REPO} 下载 ${entry.id} v${entry.version} 及其全部文件到 ${AGENT_SKILLS_FOLDER}/${entry.id}/。`,
                okText: local ? "更新" : "安装",
            });
            if (!ok) return;
            busyId = skillId;
            statusEl.textContent = `正在${local ? "更新" : "安装"} ${entry.name}（${entry.id} v${entry.version}）…`;
            renderCatalog();
            renderInstalled();
            try {
                const result = await importExternalSkills([entry.id], EXTERNAL_SKILL_HOST_PLUGIN_ID, EXTERNAL_SKILL_HOST_VERSION);
                const skipped = result.skipped.find(item => item.id === entry.id);
                if (!result.installed.includes(entry.id)) {
                    statusEl.textContent = `未安装 ${entry.id}：${skipped?.reason || "未知原因"}`;
                    showMessage(`未安装 ${entry.id}：${skipped?.reason || "未知原因"}`, 3600, "error");
                } else {
                    statusEl.textContent = `已安装 ${entry.id} v${entry.version}，写入 ${result.fileCount} 个文件`;
                    showMessage(`已${local ? "更新" : "安装"}技能 ${entry.id}（${result.fileCount} 个文件）`, 2800, "info");
                    externalInstalledCache = null;
                    installed = await listInstalledExternalSkills();
                    await reload(entry.id);
                }
            } catch (e) {
                const msg = (e as Error)?.message || String(e);
                statusEl.textContent = `安装失败：${msg}`;
                showMessage(`安装技能失败：${msg}`, 3600, "error");
            } finally {
                busyId = "";
                renderCatalog();
                renderInstalled();
            }
        };

        const load = async (force = false) => {
            if (loading) return;
            if (!force && externalCatalogCache && externalInstalledCache) {
                catalog = externalCatalogCache;
                installed = externalInstalledCache;
                renderCatalog();
                renderInstalled();
                statusEl.textContent = `兼容当前版本的外部技能 ${catalog.length} 个`;
                return;
            }
            loading = true;
            refreshBtn.disabled = true;
            statusEl.textContent = "正在读取官方仓库技能清单…";
            try {
                const [cat, inst] = await Promise.all([
                    fetchExternalSkillCatalog(EXTERNAL_SKILL_HOST_PLUGIN_ID, EXTERNAL_SKILL_HOST_VERSION),
                    listInstalledExternalSkills(),
                ]);
                catalog = cat;
                installed = inst;
                externalCatalogCache = cat;
                externalInstalledCache = inst;
                statusEl.textContent = `兼容当前版本的外部技能 ${catalog.length} 个，已安装 ${installed.length} 个`;
            } catch (e) {
                externalCatalogCache = null;
                externalInstalledCache = null;
                catalog = [];
                installed = await listInstalledExternalSkills().catch(() => []);
                const msg = (e as Error)?.message || String(e);
                statusEl.innerHTML = `<span class="syfe-extskills__error">加载官方技能清单失败：${escapeHTML(msg)}</span> <button class="b3-button b3-button--text" id="syfe-extskills-retry" type="button">重试</button>`;
                statusEl.querySelector("#syfe-extskills-retry")?.addEventListener("click", () => void load(true));
            } finally {
                loading = false;
                refreshBtn.disabled = false;
                renderCatalog();
                renderInstalled();
            }
        };

        ext.element.addEventListener("click", (ev) => {
            const target = ev.target as HTMLElement | null;
            const btn = target?.closest("button[data-skill-id]") as HTMLButtonElement | null;
            if (!btn || btn.disabled) return;
            void installOne(btn.dataset.skillId || "");
        });
        refreshBtn.addEventListener("click", () => void load(true));
        void load(false);
    };

    importBtn.addEventListener("click", () => openOfficialSkillsDialog());
    void reload();
}