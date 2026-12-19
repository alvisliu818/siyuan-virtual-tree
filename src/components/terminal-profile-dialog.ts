// 终端配置档案管理弹窗：多 profile 新建/复制/删除/编辑。
// 与现有终端页签、底部终端面板共用 utils/terminal-profiles 的存储。
import {Dialog, showMessage} from "siyuan";
import {
    formatTerminalArgs,
    formatTerminalEnv,
    initTerminalProfiles,
    listTerminalProfiles,
    newTerminalProfile,
    parseTerminalArgs,
    parseTerminalEnv,
    saveTerminalProfiles,
    TERMINAL_THEME_NAMES,
    TERMINAL_THEMES,
    type TerminalProfile,
    type TerminalThemeName,
} from "../utils/terminal-profiles";
import {listTerminalShellOptions} from "../utils/builtin-terminal";
import {openTerminalTab} from "../tabs/terminal-tab";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function shellDatalistOptions(): string {
    const opts = listTerminalShellOptions();
    const items = opts.length ? opts : [
        {id: "auto", label: "默认（自动检测）"},
        {id: "pwsh", label: "PowerShell 7"},
        {id: "powershell", label: "Windows PowerShell"},
        {id: "cmd", label: "命令提示符"},
        {id: "bash", label: "Git Bash"},
    ];
    return items.map(o => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join("");
}

export async function openTerminalProfileDialog(plugin: any, onChanged?: () => void): Promise<void> {
    await initTerminalProfiles();
    let drafts: TerminalProfile[] = listTerminalProfiles();
    let currentId = drafts[0]?.id || "";

    const themeOptions = TERMINAL_THEME_NAMES
        .map(name => `<option value="${esc(name)}">${esc(TERMINAL_THEMES[name as TerminalThemeName]?.label || name)}</option>`)
        .join("");

    const dialog = new Dialog({
        title: "终端配置档案",
        content: `<div class="b3-dialog__content syfe-tprofile">
            <div class="syfe-tprofile__toolbar">
                <select class="b3-select syfe-tprofile__select" aria-label="选择终端配置"></select>
                <button class="b3-button b3-button--outline" data-profile-action="new">新建</button>
                <button class="b3-button b3-button--outline" data-profile-action="duplicate">复制</button>
                <button class="b3-button b3-button--outline" data-profile-action="delete">删除</button>
            </div>
            <div class="syfe-tprofile__hint">配置档案会出现在终端页签命令与底部终端「+」菜单里；字段留空时跟随全局终端设置。</div>
            <div class="syfe-tprofile__form">
                <label class="syfe-tprofile__field"><span>名称</span><input class="b3-text-field" data-field="name" placeholder="例如：项目 PowerShell"></label>
                <label class="syfe-tprofile__field"><span>Shell</span><input class="b3-text-field" data-field="shell" list="syfe-tprofile-shells" placeholder="auto / pwsh / cmd / bash / 可执行文件路径"><datalist id="syfe-tprofile-shells">${shellDatalistOptions()}</datalist></label>
                <label class="syfe-tprofile__field"><span>工作目录</span><input class="b3-text-field" data-field="cwd" placeholder="/data/notebook 或系统绝对路径，留空用当前目录"></label>
                <label class="syfe-tprofile__field"><span>启动参数</span><input class="b3-text-field" data-field="args" placeholder="例如：-NoLogo -NoProfile（按 shell 习惯填写）"></label>
                <label class="syfe-tprofile__field syfe-tprofile__field--wide"><span>环境变量（每行 KEY=VALUE）</span><textarea class="b3-text-field fn__block" data-field="env" rows="3" placeholder="HTTP_PROXY=http://127.0.0.1:7897"></textarea></label>
                <label class="syfe-tprofile__field"><span>字号（留空继承）</span><input class="b3-text-field" type="number" min="8" max="48" data-field="fontSize"></label>
                <label class="syfe-tprofile__field"><span>字体（留空继承）</span><input class="b3-text-field" data-field="fontFamily"></label>
                <label class="syfe-tprofile__field"><span>光标样式</span><select class="b3-select" data-field="cursorStyle"><option value="">继承全局</option><option value="block">方块</option><option value="underline">下划线</option><option value="bar">竖线</option></select></label>
                <label class="syfe-tprofile__field"><span>光标闪烁</span><select class="b3-select" data-field="cursorBlink"><option value="">继承全局</option><option value="true">闪烁</option><option value="false">不闪烁</option></select></label>
                <label class="syfe-tprofile__field"><span>回滚行数</span><input class="b3-text-field" type="number" min="100" max="100000" data-field="scrollback"></label>
                <label class="syfe-tprofile__field"><span>配色</span><select class="b3-select" data-field="theme"><option value="">继承全局</option>${themeOptions}</select></label>
            </div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-profile-action="close">关闭</button>
            <button class="b3-button b3-button--text" data-profile-action="save">保存</button>
        </div>`,
    });

    const root = dialog.element;
    root.classList.add("syfe-tprofile-dialog");
    const selectEl = root.querySelector(".syfe-tprofile__select") as HTMLSelectElement;
    const field = (name: string): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement =>
        root.querySelector(`[data-field="${name}"]`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

    const renderSelect = (): void => {
        selectEl.innerHTML = "";
        if (!drafts.length) {
            const opt = document.createElement("option");
            opt.value = "";
            opt.textContent = "（暂无配置）";
            selectEl.appendChild(opt);
            return;
        }
        for (const p of drafts) {
            const opt = document.createElement("option");
            opt.value = p.id;
            opt.textContent = p.name || "未命名终端";
            selectEl.appendChild(opt);
        }
        selectEl.value = currentId || drafts[0].id;
    };

    const renderForm = (): void => {
        const p = drafts.find(x => x.id === currentId) || null;
        const setValue = (name: string, value: string) => {
            const el = field(name);
            if (el) el.value = value;
        };
        setValue("name", p?.name || "");
        setValue("shell", p?.shell || "auto");
        setValue("cwd", p?.cwd || "");
        setValue("args", p ? formatTerminalArgs(p.args) : "");
        setValue("env", p ? formatTerminalEnv(p.env) : "");
        setValue("fontSize", p?.fontSize != null ? String(p.fontSize) : "");
        setValue("fontFamily", p?.fontFamily || "");
        setValue("cursorStyle", p?.cursorStyle || "");
        setValue("cursorBlink", typeof p?.cursorBlink === "boolean" ? String(p.cursorBlink) : "");
        setValue("scrollback", p?.scrollback != null ? String(p.scrollback) : "");
        setValue("theme", p?.theme || "");
        const disabled = !p;
        for (const el of Array.from(root.querySelectorAll(".syfe-tprofile__form input, .syfe-tprofile__form select, .syfe-tprofile__form textarea"))) {
            (el as HTMLInputElement).disabled = disabled;
        }
    };

    const commitForm = (): void => {
        const p = drafts.find(x => x.id === currentId);
        if (!p) return;
        p.name = field("name").value.trim() || "未命名终端";
        p.shell = field("shell").value.trim() || "auto";
        p.cwd = field("cwd").value.trim();
        p.args = parseTerminalArgs(field("args").value);
        p.env = parseTerminalEnv(field("env").value);
        const fontSizeRaw = field("fontSize").value.trim();
        p.fontSize = fontSizeRaw ? Number(fontSizeRaw) : undefined;
        p.fontFamily = field("fontFamily").value.trim() || undefined;
        const cs = field("cursorStyle").value;
        p.cursorStyle = cs === "block" || cs === "underline" || cs === "bar" ? cs : undefined;
        const cb = field("cursorBlink").value;
        p.cursorBlink = cb === "true" ? true : cb === "false" ? false : undefined;
        const sbRaw = field("scrollback").value.trim();
        p.scrollback = sbRaw ? Number(sbRaw) : undefined;
        const th = field("theme").value;
        p.theme = (TERMINAL_THEME_NAMES as string[]).includes(th) ? th as TerminalThemeName : undefined;
        p.updatedAt = Date.now();
    };

    const refresh = (): void => {
        renderSelect();
        renderForm();
    };

    selectEl?.addEventListener("change", () => {
        commitForm();
        currentId = selectEl.value;
        renderForm();
    });

    root.addEventListener("click", async (e) => {
        const btn = (e.target as HTMLElement)?.closest("[data-profile-action]") as HTMLElement | null;
        if (!btn) return;
        const action = btn.dataset.profileAction;
        if (action === "new") {
            commitForm();
            const p = newTerminalProfile({name: `终端配置 ${drafts.length + 1}`});
            drafts.push(p);
            currentId = p.id;
            refresh();
            (field("name") as HTMLInputElement)?.focus();
        } else if (action === "duplicate") {
            commitForm();
            const src = drafts.find(x => x.id === currentId);
            if (!src) return;
            const copy = newTerminalProfile({...src, id: undefined, name: `${src.name} 副本`});
            drafts.push(copy);
            currentId = copy.id;
            refresh();
        } else if (action === "delete") {
            if (!currentId) return;
            drafts = drafts.filter(x => x.id !== currentId);
            currentId = drafts[0]?.id || "";
            refresh();
        } else if (action === "save") {
            commitForm();
            try {
                drafts = await saveTerminalProfiles(drafts);
                currentId = drafts.some(x => x.id === currentId) ? currentId : (drafts[0]?.id || "");
                refresh();
                onChanged?.();
                showMessage("终端配置已保存", 2200, "info");
            } catch (err: any) {
                showMessage(`保存失败：${err?.message || err}`, 3000, "error");
            }
        } else if (action === "close") {
            dialog.destroy();
        }
    });

    refresh();
}

export async function openTerminalProfilePicker(plugin: any): Promise<void> {
    await initTerminalProfiles();
    const profiles = listTerminalProfiles();
    const rows = profiles.length
        ? profiles.map(p => `<div class="syfe-tprofile-pick__row">
            <div class="syfe-tprofile-pick__meta">
                <b>${esc(p.name)}</b>
                <span>${esc(p.shell || "auto")} · ${esc(p.cwd || "当前目录")}${p.args.length ? " · " + esc(formatTerminalArgs(p.args)) : ""}</span>
            </div>
            <button class="b3-button b3-button--outline" data-pick-profile="${esc(p.id)}">打开</button>
        </div>`).join("")
        : `<div class="b3-label__text">还没有终端配置档案。请在「设置 → 终端 → 管理终端配置…」中新建。</div>`;
    const dialog = new Dialog({
        title: "按配置打开终端",
        content: `<div class="b3-dialog__content syfe-tprofile-pick">
            <div class="b3-label__text">选择一份终端配置档案打开终端页签，shell、工作目录、参数、环境变量与外观会一并应用。</div>
            ${rows}
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-pick-action="close">关闭</button>
            <button class="b3-button b3-button--text" data-pick-action="default">打开默认终端</button>
        </div>`,
    });
    dialog.element.addEventListener("click", (e) => {
        const pick = (e.target as HTMLElement)?.closest("[data-pick-profile]") as HTMLElement | null;
        if (pick) {
            const id = pick.dataset.pickProfile || "";
            dialog.destroy();
            openTerminalTab(plugin, undefined, undefined, id);
            return;
        }
        const action = (e.target as HTMLElement)?.closest("[data-pick-action]") as HTMLElement | null;
        if (!action) return;
        if (action.dataset.pickAction === "default") {
            dialog.destroy();
            openTerminalTab(plugin);
        } else if (action.dataset.pickAction === "close") {
            dialog.destroy();
        }
    });
}