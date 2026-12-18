// 版本标签输入框(轻量弹窗;不使用阻塞式 window.prompt,便于自动化测试)
import {Dialog} from "siyuan";

export function promptVersionLabel(
    title: string,
    initial = "",
    placeholder = "给这个版本起个名字（留空 = 不命名）",
): Promise<string | null> {
    return new Promise(resolve => {
        let settled = false;
        const done = (value: string | null) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const dlg = new Dialog({
            title,
            width: "420px",
            content: `<div class="b3-dialog__content syfe-ver-prompt">
    <input class="b3-text-field fn__flex-1 syfe-ver-prompt__input" id="syfe-ver-prompt-input" type="text" placeholder="${String(placeholder).replace(/"/g, "&quot;")}" />
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" id="syfe-ver-prompt-cancel" type="button">取消</button>
    <button class="b3-button b3-button--text" id="syfe-ver-prompt-ok" type="button">确定</button>
</div>`,
        });
        const input = dlg.element.querySelector("#syfe-ver-prompt-input") as HTMLInputElement;
        input.value = initial;
        const ok = () => done(input.value);
        dlg.element.querySelector("#syfe-ver-prompt-ok")?.addEventListener("click", ok);
        dlg.element.querySelector("#syfe-ver-prompt-cancel")?.addEventListener("click", () => done(null));
        input.addEventListener("keydown", e => {
            if (e.key === "Enter") {
                e.preventDefault();
                ok();
            } else if (e.key === "Escape") {
                e.preventDefault();
                done(null);
            }
        });
        setTimeout(() => {
            try {
                input.focus();
                input.select();
            } catch { /* ignore */ }
        }, 0);
    });
}