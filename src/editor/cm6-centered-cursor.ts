// 居中光标（Obsidian scrolling 的 centered cursor / typewriter mode）
// 参考 CenteredCursorFeature：触发距离百分比、动画平滑度、编辑时立即滚动、
// 鼠标交互/鼠标选区触发、聚焦与输入法合成保护、10ms 节流。
import {EditorView, ViewPlugin, type ViewUpdate} from "@codemirror/view";

export interface CenteredCursorConfig {
    /** 触发距离 0–100（%），50 = 光标到视口内 1/4 区域才滚动，0 = 始终居中 */
    radius: number;
    /** 动画平滑度 0–100（0 = 立即滚动） */
    smoothness: number;
    /** 编辑输入（docChanged）时立即滚动，不做平滑动画 */
    instantEdit: boolean;
    /** 鼠标点击/拖动移动光标时也触发 */
    enableMouse: boolean;
    /** 鼠标选区（非空选区）也触发 */
    enableSelection: boolean;
}

const DEFAULT_CONFIG: CenteredCursorConfig = {
    radius: 50,
    smoothness:25,
    instantEdit: true,
    enableMouse: false,
    enableSelection: false,
};

const MOUSE_RECENT_MS = 150;
const THROTTLE_MS = 10;

export function cm6CenteredCursor(config?: boolean | Partial<CenteredCursorConfig>) {
    if (config === false || config === undefined) return [];
    const cfg: CenteredCursorConfig = typeof config === "object" && config
        ? {...DEFAULT_CONFIG, ...config}
        : {...DEFAULT_CONFIG};
    cfg.radius = Math.max(0, Math.min(100, Number.isFinite(cfg.radius) ? cfg.radius : 50));
    cfg.smoothness = Math.max(0, Math.min(100, Number.isFinite(cfg.smoothness) ? cfg.smoothness : 25));

    return ViewPlugin.fromClass(class {
        private raf = 0;
        private lastMouseTs = 0;
        private lastScrollTs = 0;
        private readonly onMouse = () => {
            this.lastMouseTs = performance.now();
        };
        private readonly onKeyDown = () => {
            this.lastMouseTs = 0;
        };
        private readonly onDrag = (e: MouseEvent) => {
            if (e.buttons) this.lastMouseTs = performance.now();
        };

        constructor(private readonly view: EditorView) {
            this.view.dom.addEventListener("mousedown", this.onMouse, true);
            this.view.dom.addEventListener("mouseup", this.onMouse, true);
            this.view.dom.addEventListener("mousemove", this.onDrag, true);
            this.view.dom.addEventListener("keydown", this.onKeyDown, true);
        }

        update(u: ViewUpdate) {
            if (!u.selectionSet && !u.docChanged) return;
            if (!u.view.hasFocus) return;
            if (u.view.composing) return;

            const main = u.view.state.selection.main;
            const hasSelection = !main.empty;
            const mouseRecent = this.lastMouseTs > 0 && performance.now() - this.lastMouseTs < MOUSE_RECENT_MS;
            if (mouseRecent && !cfg.enableMouse && !u.docChanged) return;
            if (hasSelection && !cfg.enableSelection) return;

            const now = performance.now();
            if (now - this.lastScrollTs < THROTTLE_MS) return;
            this.lastScrollTs = now;

            this.schedule(u.view, u.docChanged);
        }

        private schedule(view: EditorView, docChanged: boolean) {
            if (this.raf) {
                cancelAnimationFrame(this.raf);
                this.raf = 0;
            }
            this.raf = requestAnimationFrame(() => {
                this.raf = 0;
                if (!view.dom.isConnected) return;
                const scrollDOM = view.scrollDOM;
                const rect = scrollDOM.getBoundingClientRect();
                const height = scrollDOM.clientHeight || rect.height;
                if (height < 80) return;

                const head = view.state.selection.main.head;
                let cursorTop: number | null = null;
                const coords = view.coordsAtPos(head);
                if (coords) {
                    cursorTop = coords.top - rect.top + view.defaultLineHeight;
                } else {
                    const lineEl = view.domAtPos(head)?.node;
                    const el = lineEl instanceof HTMLElement ? lineEl.closest(".cm-line") as HTMLElement | null : null;
                    if (el) cursorTop = el.getBoundingClientRect().top - rect.top + view.defaultLineHeight;
                }
                if (cursorTop === null) return;

                const center = height / 2;
                const radius = (height / 2) * (cfg.radius / 100);
                const offset = cursorTop - center;
                let distance = 0;
                if (offset < -radius) distance = offset + radius;
                else if (offset > radius) distance = offset - radius;
                if (Math.abs(distance) < 1) return;

                const maxScroll = Math.max(0, scrollDOM.scrollHeight - scrollDOM.clientHeight);
                const goal = Math.max(0, Math.min(maxScroll, scrollDOM.scrollTop + distance));
                const actualDistance = goal - scrollDOM.scrollTop;
                if (Math.abs(actualDistance) < 1) return;

                const steps = this.calculateSteps(Math.abs(actualDistance), height, docChanged);
                this.animate(scrollDOM, goal, actualDistance / steps, steps, maxScroll);
            });
        }

        private calculateSteps(goalDistance: number, scrollerHeight: number, docChanged: boolean): number {
            if (docChanged && cfg.instantEdit) return 1;
            const steps = Math.max(1, Math.ceil(0.16 * cfg.smoothness));
            if (goalDistance > scrollerHeight) return Math.max(1, Math.ceil(Math.sqrt(steps)));
            return steps;
        }

        private animate(scrollDOM: HTMLElement, goal: number, stepSize: number, steps: number, maxScroll: number) {
            if (steps <= 0) return;
            if (this.raf) cancelAnimationFrame(this.raf);
            scrollDOM.scrollTop = Math.max(0, Math.min(maxScroll, goal - stepSize * (steps - 1)));
            if (steps <= 1) {
                scrollDOM.scrollTop = Math.max(0, Math.min(maxScroll, goal));
                return;
            }
            const tick = (remaining: number) => {
                this.raf = requestAnimationFrame(() => {
                    this.raf = 0;
                    scrollDOM.scrollTop = Math.max(0, Math.min(maxScroll, goal - stepSize * (remaining - 1)));
                    if (remaining > 1) tick(remaining - 1);
                });
            };
            tick(steps - 1);
        }

        destroy() {
            if (this.raf) cancelAnimationFrame(this.raf);
            this.view.dom.removeEventListener("mousedown", this.onMouse, true);
            this.view.dom.removeEventListener("mouseup", this.onMouse, true);
            this.view.dom.removeEventListener("mousemove", this.onDrag, true);
            this.view.dom.removeEventListener("keydown", this.onKeyDown, true);
        }
    });
}