// 公共紧凑下拉组件（文字与下拉图标各占文档流，不靠背景图叠在文字上）。
//
// 用法：
//   renderCompactSelect({
//       className: "syfe-odsync__linkselect",
//       title: "连接方式",
//       value: activeId,
//       options: links.map(l => ({value: l.id, label: l.name})),
//       data: {"link-select": "1"},
//   })
// 样式在 src/styles/ui-controls.scss 的 .syfe-select 系列。
// 原生 select 仍由调用方监听 change 事件（data 属性原样透传到 select）。

export interface CompactSelectOption {
    value: string;
    label: string;
}

export interface CompactSelectOptions {
    /** 调用方追加在包裹层上的类名（只负责宽度等布局，不要覆写内部 padding/高度） */
    className?: string;
    /** 悬停提示（同时写到包裹层与原生 select 上） */
    title?: string;
    /** 当前选中值 */
    value: string;
    /** 选项列表 */
    options: CompactSelectOption[];
    /** 透传到原生 select 的 data-* 属性，如 {"link-select": "1"} */
    data?: Record<string, string>;
}

function esc(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export function renderCompactSelect(opts: CompactSelectOptions): string {
    const dataAttrs = Object.entries(opts.data || {})
        .map(([k, v]) => ` data-${esc(k)}="${esc(v)}"`)
        .join("");
    const titleAttr = opts.title ? ` title="${esc(opts.title)}"` : "";
    const extra = opts.className ? ` ${opts.className}` : "";
    const optionsHtml = opts.options
        .map(o => `<option value="${esc(o.value)}"${o.value === opts.value ? " selected" : ""}>${esc(o.label)}</option>`)
        .join("");
    return `<label class="syfe-select${extra}"${titleAttr}>
        <select class="syfe-select__native"${titleAttr}${dataAttrs}>${optionsHtml}</select>
        <svg class="syfe-select__arrow" aria-hidden="true"><use xlink:href="#iconDown"></use></svg>
    </label>`;
}