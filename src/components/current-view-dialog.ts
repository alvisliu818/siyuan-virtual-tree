// 视图规则编辑(current-view 的最小设置界面)。
import {Dialog, showMessage} from "siyuan";
import {
    formatCurrentViewRules,
    getCurrentViewRules,
    parseCurrentViewRules,
    saveCurrentViewRules,
} from "../utils/current-view";

export function openCurrentViewDialog(plugin: any): void {
    const dialog = new Dialog({
        title: "打开视图规则",
        content: `<div class="b3-dialog__content syfe-view-rules">
            <div class="syfe-orphan__hint">每行一条规则，格式为「模式 路径规则」。模式：live / source / reading（实时 / 源码 / 阅读）；路径规则默认按不区分大小写的子串匹配，以 re: 开头按正则匹配。第一条命中的规则生效；没有命中时继续使用全局「阅读模式」和「Markdown 默认模式」。</div>
            <textarea class="b3-text-field fn__block syfe-view-rules__text" id="syfe-view-rules-text" rows="10" spellcheck="false"></textarea>
            <div class="syfe-orphan__status" id="syfe-view-rules-status"></div>
            <div class="syfe-view-rules__actions">
                <button class="b3-button" id="syfe-view-rules-save">保存规则</button>
                <button class="b3-button b3-button--cancel" id="syfe-view-rules-close">关闭</button>
            </div>
        </div>`,
        width: "640px",
        height: "440px",
    });
    const textEl = dialog.element.querySelector("#syfe-view-rules-text") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-view-rules-status") as HTMLElement;
    textEl.value = formatCurrentViewRules(getCurrentViewRules());
    textEl.placeholder = "reading /data/归档/\nsource re:\\.tpl\\.md$\nlive /data/日记/";

    (dialog.element.querySelector("#syfe-view-rules-save") as HTMLButtonElement).addEventListener("click", async () => {
        const parsed = parseCurrentViewRules(textEl.value);
        if (parsed.errors.length) {
            statusEl.textContent = parsed.errors.join("；");
            return;
        }
        try {
            await saveCurrentViewRules(plugin, parsed.rules);
            statusEl.textContent = `已保存 ${parsed.rules.length} 条规则；下次打开 Markdown 生效`;
            showMessage("打开视图规则已保存", 2500, "info");
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
        }
    });
    (dialog.element.querySelector("#syfe-view-rules-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
    textEl.focus();
}
