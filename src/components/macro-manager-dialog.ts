// Commander 宏管理/编辑对话框（并入命令面板体系，不单独成模块）。
import {Dialog, showMessage} from "siyuan";
import {listPluginCommands, type PluginCommandInfo} from "../utils/command-registry";
import {
    isMacroCommandKey,
    executeMacroById,
    newMacroId,
    saveMacros,
} from "../utils/commander-macros";
import {
    MAX_MACROS,
    MAX_MACRO_STEPS,
    loadPalettePrefs,
    sanitizeMacroSteps,
    type MacroDef,
    type MacroStep,
} from "../utils/command-hotkeys";

function escapeHtml(text: string): string {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
    return escapeHtml(text).replace(/"/g, "&quot;");
}

function stepSummary(step: MacroStep, commandMap: Map<string, PluginCommandInfo>, macroNames: Map<string, string>): string {
    if (step.type === "delay") return `等待 ${step.ms} ms`;
    const target = (() => {
        if (isMacroCommandKey(step.langKey)) {
            const id = step.langKey.replace(/^macro:/, "");
            return `宏：${macroNames.get(id) || "已删除的宏"}`;
        }
        return commandMap.get(step.langKey)?.name || `命令已不存在（${step.langKey}）`;
    })();
    return step.type === "loop" ? `循环 ${step.times} 次：${target}` : target;
}

function openMacroBuilderDialog(
    plugin: any,
    initial: MacroDef,
    isNew: boolean,
    onSave: (macro: MacroDef) => void | Promise<void>,
): void {
    const allCommands = listPluginCommands(plugin);
    const commandMap = new Map(allCommands.map(cmd => [cmd.langKey, cmd]));
    const selectable = allCommands
        .filter(cmd => !isMacroCommandKey(cmd.langKey))
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    const macroNames = new Map<string, string>();
    for (const cmd of allCommands) {
        if (isMacroCommandKey(cmd.langKey)) macroNames.set(cmd.langKey.replace(/^macro:/, ""), cmd.name);
    }
    const draft: MacroDef = {
        id: initial.id || newMacroId(),
        name: initial.name || "",
        startup: !!initial.startup,
        steps: sanitizeMacroSteps(initial.steps),
    };

    const dialog = new Dialog({
        title: isNew ? "新建宏" : "编辑宏",
        width: "680px",
        content: `<div class="b3-dialog__content syfe-macro">
            <div class="syfe-macro__fieldrow">
                <label class="syfe-macro__namefield">名称
                    <input class="b3-text-field" id="syfe-macro-name" data-role="name" placeholder="例如：每日整理" maxlength="80">
                </label>
                <label class="syfe-macro__check">
                    <input type="checkbox" id="syfe-macro-startup" data-role="startup"> 启动时自动运行
                </label>
            </div>
            <div class="syfe-macro__steps-head">
                <span>执行步骤</span>
                <span class="syfe-macro__hint">按从上到下的顺序执行；命令被删掉时会提示缺失。</span>
            </div>
            <div class="syfe-macro__steps" data-role="steps"></div>
            <div class="syfe-macro__addrow">
                <select class="b3-select syfe-macro__cmdselect" id="syfe-macro-cmd" data-role="cmd-select"></select>
                <button class="b3-button b3-button--outline" type="button" data-act="add-cmd">添加命令</button>
                <input class="b3-text-field syfe-macro__delay" id="syfe-macro-delay" data-role="delay" type="number" min="0" max="60000" step="50" value="250" title="延时（毫秒）">
                <button class="b3-button b3-button--outline" type="button" data-act="add-delay">添加延时</button>
                <input class="b3-text-field syfe-macro__delay" id="syfe-macro-loop-times" data-role="loop-times" type="number" min="1" max="100" step="1" value="3" title="循环次数">
                <button class="b3-button b3-button--outline" type="button" data-act="add-loop">添加循环</button>
            </div>
            <div class="syfe-macro__foot">
                <span class="syfe-macro__hint" data-role="count"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--cancel" type="button" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text" type="button" data-act="save">保存</button>
            </div>
        </div>`,
    });

    const nameEl = dialog.element.querySelector("#syfe-macro-name") as HTMLInputElement;
    const startupEl = dialog.element.querySelector("#syfe-macro-startup") as HTMLInputElement;
    const stepsEl = dialog.element.querySelector('[data-role="steps"]') as HTMLElement;
    const selectEl = dialog.element.querySelector('[data-role="cmd-select"]') as HTMLSelectElement;
    const delayEl = dialog.element.querySelector('[data-role="delay"]') as HTMLInputElement;
    const loopTimesEl = dialog.element.querySelector('[data-role="loop-times"]') as HTMLInputElement;
    const countEl = dialog.element.querySelector('[data-role="count"]') as HTMLElement;

    nameEl.value = draft.name;
    startupEl.checked = draft.startup;
    selectEl.innerHTML = selectable.length
        ? selectable.map(cmd => `<option value="${escapeAttr(cmd.langKey)}">${escapeHtml(cmd.name)}</option>`).join("")
        : `<option value="">没有可添加的命令</option>`;

    const syncDraftFromInputs = () => {
        draft.name = nameEl.value;
        draft.startup = startupEl.checked;
    };

    const renderSteps = () => {
        countEl.textContent = draft.steps.length ? `共 ${draft.steps.length} / ${MAX_MACRO_STEPS} 步` : "还没有步骤";
        if (!draft.steps.length) {
            stepsEl.innerHTML = `<div class="syfe-macro__empty">从下方选择一条命令，或添加一段延时。</div>`;
            return;
        }
        stepsEl.innerHTML = draft.steps.map((step, idx) => `
            <div class="syfe-macro__step" data-idx="${idx}">
                <span class="syfe-macro__stepno">${idx + 1}</span>
                ${step.type === "delay"
                    ? `<span class="syfe-macro__steplabel">等待</span>
                       <input class="b3-text-field syfe-macro__stepdelay" data-role="step-delay" type="number" min="0" max="60000" step="50" value="${step.ms}">
                       <span class="syfe-macro__unit">ms</span>`
                    : step.type === "loop"
                        ? `<span class="syfe-macro__steplabel${commandMap.has(step.langKey) || isMacroCommandKey(step.langKey) ? "" : " is-missing"}">循环</span>
                           <input class="b3-text-field syfe-macro__stepdelay" data-role="step-loop-times" type="number" min="1" max="100" step="1" value="${step.times}">
                           <span class="syfe-macro__unit">次</span>
                           <span class="syfe-macro__steplabel${commandMap.has(step.langKey) || isMacroCommandKey(step.langKey) ? "" : " is-missing"}">${escapeHtml(stepSummary(step, commandMap, macroNames))}</span>`
                        : `<span class="syfe-macro__steplabel${commandMap.has(step.langKey) || isMacroCommandKey(step.langKey) ? "" : " is-missing"}">${escapeHtml(stepSummary(step, commandMap, macroNames))}</span>`}
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" type="button" data-role="up" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
                <button class="b3-button b3-button--text" type="button" data-role="down" ${idx === draft.steps.length - 1 ? "disabled" : ""} title="下移">↓</button>
                <button class="b3-button b3-button--text" type="button" data-role="remove" title="删除步骤">×</button>
            </div>`).join("");
    };

    stepsEl.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement)?.closest("[data-role]") as HTMLElement | null;
        if (!btn) return;
        const row = btn.closest(".syfe-macro__step") as HTMLElement | null;
        const idx = parseInt(row?.dataset.idx || "-1", 10);
        if (idx < 0 || !draft.steps[idx]) return;
        const role = btn.dataset.role;
        if (role === "up" && idx > 0) {
            [draft.steps[idx - 1], draft.steps[idx]] = [draft.steps[idx], draft.steps[idx - 1]];
        } else if (role === "down" && idx < draft.steps.length - 1) {
            [draft.steps[idx + 1], draft.steps[idx]] = [draft.steps[idx], draft.steps[idx + 1]];
        } else if (role === "remove") {
            draft.steps.splice(idx, 1);
        } else {
            return;
        }
        renderSteps();
    });
    stepsEl.addEventListener("change", (e: Event) => {
        const target = e.target as HTMLInputElement;
        const role = target?.dataset?.role;
        if (role !== "step-delay" && role !== "step-loop-times") return;
        const row = target.closest(".syfe-macro__step") as HTMLElement | null;
        const idx = parseInt(row?.dataset.idx || "-1", 10);
        const step = draft.steps[idx];
        if (!step) return;
        if (role === "step-delay" && step.type === "delay") {
            const n = Number(target.value);
            step.ms = Math.max(0, Math.min(60_000, Math.round(Number.isFinite(n) ? n : 0)));
            target.value = String(step.ms);
        } else if (role === "step-loop-times" && step.type === "loop") {
            const n = Number(target.value);
            step.times = Math.max(1, Math.min(100, Math.round(Number.isFinite(n) ? n : 1)));
            target.value = String(step.times);
        }
    });

    dialog.element.querySelector('[data-act="add-cmd"]')?.addEventListener("click", () => {
        const key = selectEl.value;
        if (!key) {
            showMessage("没有可添加的命令", 2500, "info");
            return;
        }
        if (draft.steps.length >= MAX_MACRO_STEPS) {
            showMessage(`最多添加 ${MAX_MACRO_STEPS} 个步骤`, 2500, "info");
            return;
        }
        draft.steps.push({type: "command", langKey: key});
        renderSteps();
    });
    dialog.element.querySelector('[data-act="add-delay"]')?.addEventListener("click", () => {
        if (draft.steps.length >= MAX_MACRO_STEPS) {
            showMessage(`最多添加 ${MAX_MACRO_STEPS} 个步骤`, 2500, "info");
            return;
        }
        const n = Number(delayEl.value);
        const ms = Math.max(0, Math.min(60_000, Math.round(Number.isFinite(n) ? n : 250)));
        draft.steps.push({type: "delay", ms});
        renderSteps();
    });
    dialog.element.querySelector('[data-act="add-loop"]')?.addEventListener("click", () => {
        const key = selectEl.value;
        if (!key) {
            showMessage("没有可添加的命令", 2500, "info");
            return;
        }
        if (draft.steps.length >= MAX_MACRO_STEPS) {
            showMessage(`最多添加 ${MAX_MACRO_STEPS} 个步骤`, 2500, "info");
            return;
        }
        const n = Number(loopTimesEl.value);
        const times = Math.max(1, Math.min(100, Math.round(Number.isFinite(n) ? n : 1)));
        draft.steps.push({type: "loop", langKey: key, times});
        renderSteps();
    });
    dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector('[data-act="save"]')?.addEventListener("click", () => {
        syncDraftFromInputs();
        const name = draft.name.replace(/\s+/g, " ").trim();
        if (!name) {
            showMessage("请填写宏名称", 2500, "error");
            nameEl.focus();
            return;
        }
        if (!draft.steps.length) {
            showMessage("请至少添加一个步骤", 2500, "error");
            return;
        }
        const saved: MacroDef = {
            id: draft.id,
            name: name.slice(0, 80),
            startup: draft.startup,
            steps: draft.steps.map(step => step.type === "delay"
                ? {type: "delay", ms: step.ms}
                : step.type === "loop"
                    ? {type: "loop", langKey: step.langKey, times: step.times}
                    : {type: "command", langKey: step.langKey}),
        };
        dialog.destroy();
        void Promise.resolve(onSave(saved));
    });

    renderSteps();
    setTimeout(() => {
        try {
            nameEl.focus();
            nameEl.select();
        } catch {
            // ignore
        }
    }, 30);
}

/**
 * 打开宏管理列表。onChanged 在增删改后触发，命令面板用它刷新命令清单。
 */
export async function openMacroManagerDialog(plugin: any, onChanged?: () => void | Promise<void>): Promise<void> {
    let prefs = await loadPalettePrefs();
    let macros: MacroDef[] = prefs.macros.slice();

    const dialog = new Dialog({
        title: "宏管理",
        width: "640px",
        content: `<div class="b3-dialog__content syfe-macro">
            <div class="syfe-macro__hint">把多个命令与延时组合成一条宏。保存后会注册为插件命令，可在命令面板运行、置顶、隐藏、设置别名或绑定快捷键；勾选「启动时自动运行」会在插件加载后执行。</div>
            <div class="syfe-macro__list" data-role="list"></div>
            <div class="syfe-macro__foot">
                <span class="syfe-macro__hint" data-role="count"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" type="button" data-act="new">新建宏</button>
            </div>
        </div>`,
    });

    const listEl = dialog.element.querySelector('[data-role="list"]') as HTMLElement;
    const countEl = dialog.element.querySelector('[data-role="count"]') as HTMLElement;

    const persist = async (next: MacroDef[]) => {
        if (next.length > MAX_MACROS) {
            showMessage(`最多保存 ${MAX_MACROS} 个宏`, 2500, "info");
            return;
        }
        macros = await saveMacros(plugin, next);
        render();
        try {
            await onChanged?.();
        } catch {
            // 刷新命令面板失败不影响宏保存
        }
    };

    const render = () => {
        countEl.textContent = macros.length ? `共 ${macros.length} / ${MAX_MACROS} 个宏` : "";
        if (!macros.length) {
            listEl.innerHTML = `<div class="syfe-macro__empty">还没有宏。点下方「新建宏」把常用命令串起来。</div>`;
            return;
        }
        listEl.innerHTML = macros.map((macro, idx) => {
            const cmdCount = macro.steps.filter(step => step.type === "command" || step.type === "loop").length;
            const delayCount = macro.steps.filter(step => step.type === "delay").length;
            const loopCount = macro.steps.filter(step => step.type === "loop").length;
            const meta = [
                `${macro.steps.length} 步`,
                cmdCount ? `${cmdCount} 个命令` : "",
                loopCount ? `${loopCount} 个循环` : "",
                delayCount ? `${delayCount} 个延时` : "",
                macro.startup ? "启动时运行" : "",
            ].filter(Boolean).join(" · ");
            return `<div class="syfe-macro__row" data-idx="${idx}">
                <div class="syfe-macro__info">
                    <div class="syfe-macro__title">${escapeHtml(macro.name)}</div>
                    <div class="syfe-macro__meta">${escapeHtml(meta)}</div>
                </div>
                <button class="b3-button b3-button--text" type="button" data-role="run">运行</button>
                <button class="b3-button b3-button--text" type="button" data-role="edit">编辑</button>
                <button class="b3-button b3-button--text" type="button" data-role="del">删除</button>
            </div>`;
        }).join("");
    };

    listEl.addEventListener("click", (e: MouseEvent) => {
        const btn = (e.target as HTMLElement)?.closest("[data-role]") as HTMLElement | null;
        if (!btn) return;
        const row = btn.closest(".syfe-macro__row") as HTMLElement | null;
        const idx = parseInt(row?.dataset.idx || "-1", 10);
        const macro = macros[idx];
        if (!macro) return;
        const role = btn.dataset.role;
        if (role === "run") {
            dialog.destroy();
            void executeMacroById(plugin, macro.id).then(result => {
                if (!result.ok) {
                    const reason = result.error || (result.missing?.length ? `找不到命令：${result.missing.join("、")}` : "执行失败");
                    showMessage(`宏「${macro.name}」${reason}`, 3500, "error");
                }
            });
            return;
        }
        if (role === "del") {
            const next = macros.filter((_, i) => i !== idx);
            void persist(next);
            return;
        }
        if (role === "edit") {
            openMacroBuilderDialog(plugin, macro, false, async saved => {
                const next = macros.map((m, i) => i === idx ? saved : m);
                await persist(next);
            });
        }
    });

    dialog.element.querySelector('[data-act="new"]')?.addEventListener("click", () => {
        openMacroBuilderDialog(plugin, {id: newMacroId(), name: "", startup: false, steps: []}, true, async saved => {
            const next = [...macros, saved];
            await persist(next);
        });
    });

    render();
}