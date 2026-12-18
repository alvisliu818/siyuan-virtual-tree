// AI Slash 提示模板管理对话框。
import {Dialog} from "siyuan";
import {
    loadAiSlashStore,
    newSlashCommandId,
    saveAiSlashStore,
    type AiSlashCommand,
    type AiSlashStore,
} from "../utils/ai-slash";
import {aiConfirm} from "./ai-ui";

export function openAiSlashManagerDialog(onChange?: (store: AiSlashStore) => void): void {
    const dialog = new Dialog({
        title: "Slash 提示模板",
        width: "860px",
        height: "640px",
        content: `<div class="b3-dialog__content syfe-slashmgr">
            <div class="syfe-slashmgr__top">
                <span class="syfe-slashmgr__hint">在 AI 输入框键入 / 选择模板；支持 {selection} 选中文本、{content} 当前页签正文、{input} 补充要求。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-ai-slash-new" type="button">新建模板</button>
            </div>
            <div class="syfe-slashmgr__body">
                <div class="syfe-slashmgr__side" id="syfe-ai-slash-list"></div>
                <div class="syfe-slashmgr__main">
                    <div class="syfe-slashmgr__row">
                        <label class="syfe-slashmgr__label" for="syfe-ai-slash-name">触发词 /</label>
                        <input class="b3-text-field" id="syfe-ai-slash-name" type="text" placeholder="例如 summarize" />
                    </div>
                    <div class="syfe-slashmgr__row">
                        <label class="syfe-slashmgr__label" for="syfe-ai-slash-desc">说明</label>
                        <input class="b3-text-field" id="syfe-ai-slash-desc" type="text" placeholder="在 / 菜单里显示的说明" />
                    </div>
                    <div class="syfe-slashmgr__row">
                        <label class="syfe-slashmgr__label" for="syfe-ai-slash-template">模板正文</label>
                        <textarea class="b3-text-field syfe-slashmgr__template" id="syfe-ai-slash-template" rows="8" placeholder="用 {content}、{selection} 引用内容，{input} 代表补充要求"></textarea>
                    </div>
                    <div class="syfe-slashmgr__row">
                        <label class="syfe-slashmgr__label" for="syfe-ai-slash-model">指定模型（可选）</label>
                        <input class="b3-text-field" id="syfe-ai-slash-model" type="text" placeholder="providerId::model 或模型名；留空沿用当前模型" />
                    </div>
                    <div class="syfe-slashmgr__row">
                        <label class="syfe-slashmgr__label" for="syfe-ai-slash-rag">相关笔记覆盖</label>
                        <select class="b3-select" id="syfe-ai-slash-rag">
                            <option value="inherit">沿用对话框勾选状态</option>
                            <option value="on">强制检索相关笔记</option>
                            <option value="off">不检索相关笔记</option>
                        </select>
                    </div>
                    <div class="syfe-slashmgr__actions">
                        <button class="b3-button b3-button--text" id="syfe-ai-slash-save" type="button">保存模板</button>
                        <button class="b3-button b3-button--text" id="syfe-ai-slash-delete" type="button">删除模板</button>
                        <span class="syfe-slashmgr__status" id="syfe-ai-slash-status"></span>
                    </div>
                </div>
            </div>
        </div>`,
    });

    const listEl = dialog.element.querySelector("#syfe-ai-slash-list") as HTMLElement;
    const nameEl = dialog.element.querySelector("#syfe-ai-slash-name") as HTMLInputElement;
    const descEl = dialog.element.querySelector("#syfe-ai-slash-desc") as HTMLInputElement;
    const templateEl = dialog.element.querySelector("#syfe-ai-slash-template") as HTMLTextAreaElement;
    const modelEl = dialog.element.querySelector("#syfe-ai-slash-model") as HTMLInputElement;
    const ragEl = dialog.element.querySelector("#syfe-ai-slash-rag") as HTMLSelectElement;
    const statusEl = dialog.element.querySelector("#syfe-ai-slash-status") as HTMLElement;
    const deleteBtn = dialog.element.querySelector("#syfe-ai-slash-delete") as HTMLButtonElement;

    let store: AiSlashStore = {version: 1, commands: []};
    let currentId = "";

    const current = (): AiSlashCommand | null => store.commands.find(c => c.id === currentId) || null;

    const renderList = () => {
        listEl.innerHTML = "";
        if (!store.commands.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-slashmgr__empty";
            empty.textContent = "没有模板，点右上角「新建模板」。";
            listEl.appendChild(empty);
            return;
        }
        for (const cmd of store.commands) {
            const item = document.createElement("div");
            item.className = `syfe-slashmgr__item${cmd.id === currentId ? " is-active" : ""}`;
            item.dataset.id = cmd.id;
            const name = document.createElement("div");
            name.className = "syfe-slashmgr__itemname";
            name.textContent = `/${cmd.name}`;
            const desc = document.createElement("div");
            desc.className = "syfe-slashmgr__itemdesc";
            desc.textContent = cmd.description || "（无说明）";
            item.append(name, desc);
            item.addEventListener("click", () => select(cmd.id));
            listEl.appendChild(item);
        }
    };

    const fillForm = () => {
        const cmd = current();
        nameEl.value = cmd?.name || "";
        descEl.value = cmd?.description || "";
        templateEl.value = cmd?.template || "";
        modelEl.value = cmd?.model || "";
        ragEl.value = cmd?.rag || "inherit";
        deleteBtn.disabled = !cmd;
    };

    const select = (id: string) => {
        currentId = id;
        fillForm();
        renderList();
        statusEl.textContent = "";
    };

    const persist = async (msg: string) => {
        await saveAiSlashStore(store);
        onChange?.(store);
        statusEl.textContent = msg;
    };

    dialog.element.querySelector("#syfe-ai-slash-new")?.addEventListener("click", () => {
        const cmd: AiSlashCommand = {
            id: newSlashCommandId(),
            name: "new-command",
            description: "",
            template: "",
            rag: "inherit",
        };
        store.commands.push(cmd);
        currentId = cmd.id;
        renderList();
        fillForm();
        statusEl.textContent = "已新建，填写后点保存模板";
        try { nameEl.focus(); nameEl.select(); } catch { /* ignore */ }
    });

    dialog.element.querySelector("#syfe-ai-slash-save")?.addEventListener("click", () => {
        const cmd = current();
        if (!cmd) {
            statusEl.textContent = "请先选择或新建一个模板";
            return;
        }
        const rawName = nameEl.value.trim().replace(/^\/+/, "").replace(/\s+/g, "-").slice(0, 32);
        const template = templateEl.value.trim();
        if (!rawName) {
            statusEl.textContent = "触发词不能为空";
            return;
        }
        if (!template) {
            statusEl.textContent = "模板正文不能为空";
            return;
        }
        if (store.commands.some(c => c.id !== cmd.id && c.name.toLowerCase() === rawName.toLowerCase())) {
            statusEl.textContent = `触发词 /${rawName} 已存在`;
            return;
        }
        cmd.name = rawName;
        cmd.description = descEl.value.trim().slice(0, 120);
        cmd.template = template;
        const model = modelEl.value.trim().slice(0, 200);
        if (model) cmd.model = model;
        else delete cmd.model;
        cmd.rag = ragEl.value === "on" || ragEl.value === "off" ? ragEl.value : "inherit";
        void persist("已保存").then(renderList);
    });

    deleteBtn.addEventListener("click", () => {
        const cmd = current();
        if (!cmd) return;
        void aiConfirm({
            title: "删除 Slash 模板",
            detail: `确定删除 /${cmd.name} 吗？`,
            okText: "删除",
            danger: true,
        }).then(async ok => {
            if (!ok) return;
            store.commands = store.commands.filter(c => c.id !== cmd.id);
            currentId = store.commands[0]?.id || "";
            fillForm();
            renderList();
            await persist("已删除");
        });
    });

    void loadAiSlashStore().then(loaded => {
        store = loaded;
        currentId = store.commands[0]?.id || "";
        renderList();
        fillForm();
    });
}