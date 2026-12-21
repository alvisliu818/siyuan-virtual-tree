// CM6 Git 合并冲突内联解决（Obsidian Git conflicts view 按功能并入）。
//
// 冲突块高亮 + 行内「保留本地 / 传入 / 共同祖先 / 两者」按钮 + 顶部汇总面板
// （全部保留本地/传入/两者/祖先）。解决只改编辑器文档，触发宿主 onInput 打脏；
// 之后仍由 Git 面板暂存/提交完成合并。
import {StateField, type EditorState, type Range} from "@codemirror/state";
import {
    Decoration,
    EditorView,
    showPanel,
    WidgetType,
    type DecorationSet,
    type Panel,
    type PanelConstructor,
    type ViewUpdate,
} from "@codemirror/view";
import {parseConflictBlocks, resolveBlockText, type ConflictBlock, type ConflictChoice} from "../utils/git-conflict";

const CHOICES: ConflictChoice[] = ["ours", "base", "theirs", "both"];
const LABELS: Record<ConflictChoice, string> = {
    ours: "保留本地",
    base: "保留共同祖先",
    theirs: "保留传入",
    both: "两者都保留",
};
const ALL_LABELS: Record<ConflictChoice, string> = {
    ours: "全部保留本地",
    base: "全部保留共同祖先",
    theirs: "全部保留传入",
    both: "全部保留两者",
};

function computeBlocks(state: EditorState): readonly ConflictBlock[] {
    const text = state.doc.toString();
    return text.includes("<<<<<<<") ? parseConflictBlocks(text) : [];
}

export const conflictBlocksField = StateField.define<readonly ConflictBlock[]>({
    create: computeBlocks,
    update: (value, tr) => tr.docChanged || tr.reconfigured ? computeBlocks(tr.state) : value,
});

function resolveConflict(view: EditorView, block: ConflictBlock, choice: ConflictChoice): void {
    let insert = "";
    try {
        insert = resolveBlockText(block, choice);
    } catch {
        return;
    }
    view.dispatch({changes: {from: block.from, to: block.to, insert}});
    view.focus();
}

function resolveAllConflicts(view: EditorView, choice: ConflictChoice): void {
    const blocks = parseConflictBlocks(view.state.doc.toString());
    const changes = blocks
        .filter(block => choice !== "base" || block.base !== undefined)
        .map(block => {
            try {
                return {from: block.from, to: block.to, insert: resolveBlockText(block, choice)};
            } catch {
                return null;
            }
        })
        .filter((c): c is {from: number; to: number; insert: string} => !!c);
    if (!changes.length) return;
    view.dispatch({changes});
    view.focus();
}

function makeButton(label: string, cls: string, onClick: (event: MouseEvent) => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `syfe-git-conflict__btn ${cls}`;
    button.textContent = label;
    button.addEventListener("mousedown", event => event.preventDefault());
    button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        onClick(event);
    });
    return button;
}

function addChoiceButtons(
    root: HTMLElement,
    labels: Record<ConflictChoice, string>,
    choices: ConflictChoice[],
    onPick: (choice: ConflictChoice) => void,
): void {
    for (const choice of choices) {
        const label = labels[choice];
        if (!label) continue;
        root.appendChild(makeButton(label, `syfe-git-conflict__btn--${choice}`, () => onPick(choice)));
    }
}

class ConflictButtonsWidget extends WidgetType {
    constructor(private readonly block: ConflictBlock) {
        super();
    }

    eq(other: ConflictButtonsWidget): boolean {
        return other.block.from === this.block.from
            && other.block.to === this.block.to
            && other.block.ours === this.block.ours
            && other.block.theirs === this.block.theirs
            && other.block.base === this.block.base;
    }

    toDOM(view: EditorView): HTMLElement {
        const root = document.createElement("div");
        root.className = "syfe-git-conflict__actions";
        const choices: ConflictChoice[] = ["ours", "theirs", "both"];
        if (this.block.base !== undefined) choices.push("base");
        // 顺序：本地 / 传入 / 两者 / 共同祖先（base 放最后，避免窄屏把常用项挤走）
        const ordered: ConflictChoice[] = ["ours", "base", "theirs", "both"];
        addChoiceButtons(root, LABELS, ordered.filter(c => choices.includes(c)), choice => {
            resolveConflict(view, this.block, choice);
        });
        return root;
    }
}

function addSectionDecorations(
    decorations: Range<Decoration>[],
    state: EditorState,
    range: {from: number; to: number},
    lineClass: string,
): void {
    if (range.from >= range.to) return;
    const firstLine = state.doc.lineAt(range.from).number;
    const lastLine = state.doc.lineAt(range.to - 1).number;
    for (let n = firstLine; n <= lastLine; n++) {
        decorations.push(Decoration.line({class: lineClass}).range(state.doc.line(n).from));
    }
}

function buildDecorations(state: EditorState): DecorationSet {
    const blocks = state.field(conflictBlocksField, false) ?? [];
    const decorations: Range<Decoration>[] = [];
    for (const block of blocks) {
        for (const [index, marker] of block.markers.entries()) {
            const sideClass = index === 0
                ? " syfe-git-conflict__marker--ours"
                : index === block.markers.length - 1
                    ? " syfe-git-conflict__marker--theirs"
                    : index === block.markers.length - 2
                        ? " syfe-git-conflict__marker--separator"
                        : " syfe-git-conflict__marker--base";
            decorations.push(
                Decoration.line({class: `syfe-git-conflict__marker-line${sideClass}`}).range(marker.from),
                Decoration.mark({class: `syfe-git-conflict__marker${sideClass}`}).range(marker.from, marker.to),
            );
        }
        decorations.push(
            Decoration.widget({widget: new ConflictButtonsWidget(block), side: 1}).range(block.markers[0]!.to),
        );
        addSectionDecorations(decorations, state, block.oursRange, "syfe-git-conflict__line--ours");
        if (block.baseRange) addSectionDecorations(decorations, state, block.baseRange, "syfe-git-conflict__line--base");
        addSectionDecorations(decorations, state, block.theirsRange, "syfe-git-conflict__line--theirs");
    }
    return Decoration.set(decorations, true);
}

export const conflictMarkersField = StateField.define<DecorationSet>({
    create: state => buildDecorations(state),
    update: (value, tr) => tr.docChanged || tr.reconfigured ? buildDecorations(tr.state) : value,
    provide: field => EditorView.decorations.from(field),
});

class ConflictPanel implements Panel {
    dom: HTMLElement;
    top = true;

    constructor(private readonly view: EditorView) {
        this.dom = document.createElement("div");
        this.dom.className = "syfe-git-conflict__panel";
        this.render();
    }

    update(update: ViewUpdate): void {
        if (update.docChanged || update.transactions.some(tr => tr.reconfigured)) this.render();
    }

    private render(): void {
        this.dom.textContent = "";
        const blocks = this.view.state.field(conflictBlocksField, false) ?? [];
        if (!blocks.length) return;
        const label = document.createElement("span");
        label.className = "syfe-git-conflict__count";
        label.textContent = `本文件有 ${blocks.length} 处合并冲突`;
        this.dom.appendChild(label);
        const group = document.createElement("div");
        group.className = "syfe-git-conflict__actions syfe-git-conflict__actions--panel";
        const choices: ConflictChoice[] = ["ours", "theirs", "both"];
        if (blocks.every(block => block.base !== undefined)) choices.push("base");
        addChoiceButtons(group, ALL_LABELS, choices, choice => resolveAllConflicts(this.view, choice));
        this.dom.appendChild(group);
    }
}

const conflictPanelConstructor: PanelConstructor = view => new ConflictPanel(view);

const conflictPanel = showPanel.compute([conflictBlocksField], state =>
    state.field(conflictBlocksField).length > 0 ? conflictPanelConstructor : null,
);

/** CM6 冲突解决扩展：无冲突时零装饰开销。只应在可编辑 Markdown 编辑器挂载。 */
export function cm6GitConflicts() {
    return [conflictBlocksField, conflictMarkersField, conflictPanel];
}