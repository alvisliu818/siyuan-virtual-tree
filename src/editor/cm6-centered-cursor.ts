// 居中光标(obsidian scrolling 的 centered cursor / typewriter mode)
// 光标接近视口上下 1/4 区域时,把它滚回视口中央;只在用户移动光标/输入后触发,
// 不干扰正常滚动。默认关闭,由设置里的「CM6 居中光标」控制。
import {EditorView, ViewPlugin, type ViewUpdate} from "@codemirror/view";

export function cm6CenteredCursor() {
    return ViewPlugin.fromClass(class {
        private raf = 0;

        update(u: ViewUpdate) {
            if (!u.selectionSet && !u.docChanged) return;
            if (u.view.composing) return;
            if (this.raf) cancelAnimationFrame(this.raf);
            this.raf = requestAnimationFrame(() => {
                this.raf = 0;
                const view = u.view;
                if (!view.dom.isConnected) return;
                const head = view.state.selection.main.head;
                const coords = view.coordsAtPos(head);
                if (!coords) return;
                const rect = view.scrollDOM.getBoundingClientRect();
                if (rect.height < 120) return;
                const margin = rect.height * 0.25;
                if (coords.top < rect.top + margin || coords.bottom > rect.bottom - margin) {
                    view.dispatch({effects: EditorView.scrollIntoView(head, {y: "center"})});
                }
            });
        }

        destroy() {
            if (this.raf) cancelAnimationFrame(this.raf);
        }
    });
}
