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
// 视觉上仍是紧凑触发条，但弹出列表改成自绘浮层（挂到 body，圆角/阴影/选中态/完整文案），
// 不再使用浏览器原生 select 弹窗；选择后仍通过隐藏的原生 select 派发 change 事件，
// 调用方继续监听 change（data 属性原样透传到 select）即可。
//
// 弹层打开期间如果调用方频繁重绘容器，需用 isCompactSelectMenuOpen(container) 暂缓替换
// 触发条所在区域，避免锚点被移除导致菜单悬空；容器销毁时可调 closeCompactSelectMenus()。

export interface CompactSelectOption {
    value: string;
    label: string;
}

export interface CompactSelectOptions {
    /** 调用方追加在包裹层上的类名（只负责宽度等布局，不要覆写内部 padding/高度） */
    className?: string;
    /** 悬停提示（同时写到包裹层与触发器上） */
    title?: string;
    /** 当前选中值 */
    value: string;
    /** 选项列表 */
    options: CompactSelectOption[];
    /** 透传到隐藏原生 select 的 data-* 属性，如 {"link-select": "1"} */
    data?: Record<string, string>;
}

interface ActiveCompactMenu {
    anchor: HTMLElement;
    menu: HTMLElement;
    values: string[];
    activeIndex: number;
}

let activeMenu: ActiveCompactMenu | null = null;
let globalBound = false;

function esc(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

/** 菜单挂到 body 时按触发器位置定位；空间不够自动上翻并夹在视口内 */
function positionMenu(anchor: HTMLElement, menu: HTMLElement): void {
    const rect = anchor.getBoundingClientRect();
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    menu.style.visibility = "hidden";
    menu.style.left = "0px";
    menu.style.top = "0px";
    menu.style.minWidth = `${Math.max(160, Math.round(rect.width))}px`;
    menu.style.maxWidth = `${Math.max(180, Math.min(420, vw - margin * 2))}px`;
    const box = menu.getBoundingClientRect();
    let left = rect.left;
    if (left + box.width > vw - margin) left = rect.right - box.width;
    if (left < margin) left = margin;
    let top = rect.bottom + 4;
    if (top + box.height > vh - margin) {
        const above = rect.top - 4 - box.height;
        top = above >= margin ? above : Math.max(margin, vh - margin - box.height);
    }
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.style.visibility = "";
}

export function closeCompactSelectMenus(): void {
    if (!activeMenu) return;
    const {anchor, menu} = activeMenu;
    activeMenu = null;
    try {
        menu.remove();
        anchor.classList.remove("is-open");
        anchor.querySelector(".syfe-select__trigger")?.setAttribute("aria-expanded", "false");
    } catch { /* 节点可能已随容器销毁 */ }
}

export function isCompactSelectMenuOpen(container?: HTMLElement): boolean {
    if (!activeMenu) return false;
    if (!activeMenu.anchor.isConnected) {
        closeCompactSelectMenus();
        return false;
    }
    return !container || container.contains(activeMenu.anchor);
}

function setActiveOption(index: number): void {
    if (!activeMenu) return;
    const total = activeMenu.values.length;
    if (!total) return;
    const next = ((index % total) + total) % total;
    activeMenu.activeIndex = next;
    const items = Array.from(activeMenu.menu.querySelectorAll(".syfe-select__option")) as HTMLElement[];
    items.forEach((el, i) => el.classList.toggle("is-active", i === next));
    items[next]?.scrollIntoView({block: "nearest"});
}

function chooseValue(value: string): void {
    if (!activeMenu) return;
    const anchor = activeMenu.anchor;
    closeCompactSelectMenus();
    if (!anchor.isConnected) return;
    const select = anchor.querySelector("select.syfe-select__native") as HTMLSelectElement | null;
    if (!select) return;
    const option = Array.from(select.options).find(o => o.value === value);
    if (!option) return;
    const label = anchor.querySelector(".syfe-select__value");
    if (label) label.textContent = option.textContent || "";
    if (select.value === value) return;
    select.value = value;
    select.dispatchEvent(new Event("change", {bubbles: true}));
}

function openCompactSelectMenu(anchor: HTMLElement): void {
    closeCompactSelectMenus();
    const select = anchor.querySelector("select.syfe-select__native") as HTMLSelectElement | null;
    if (!select) return;
    const options = Array.from(select.options);
    if (!options.length) return;
    const selectedIndex = Math.max(0, options.findIndex(o => o.value === select.value));
    const menu = document.createElement("div");
    menu.className = "syfe-select__menu";
    menu.setAttribute("role", "listbox");
    menu.innerHTML = options.map((o, i) => {
        const selected = i === selectedIndex;
        return `<button type="button" class="syfe-select__option${selected ? " is-selected" : ""}${selected ? " is-active" : ""}" role="option" aria-selected="${selected ? "true" : "false"}" data-value="${esc(o.value)}">
            <span class="syfe-select__option-label">${esc(o.textContent || "")}</span>
            <svg class="syfe-select__check" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4l3 3 6.6-6.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>`;
    }).join("");
    // 点选项时不让触发器失焦，键盘操作更稳
    menu.addEventListener("mousedown", ev => ev.preventDefault());
    document.body.appendChild(menu);
    anchor.classList.add("is-open");
    anchor.querySelector(".syfe-select__trigger")?.setAttribute("aria-expanded", "true");
    activeMenu = {anchor, menu, values: options.map(o => o.value), activeIndex: selectedIndex};
    positionMenu(anchor, menu);
    (menu.querySelector(".syfe-select__option.is-active") as HTMLElement | null)?.scrollIntoView({block: "nearest"});
}

function onDocumentClick(ev: MouseEvent): void {
    const target = ev.target as Element | null;
    if (!target || typeof target.closest !== "function") return;
    const trigger = target.closest(".syfe-select__trigger") as HTMLElement | null;
    if (trigger) {
        const anchor = trigger.closest(".syfe-select") as HTMLElement | null;
        if (!anchor) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (activeMenu && activeMenu.anchor === anchor) closeCompactSelectMenus();
        else openCompactSelectMenu(anchor);
        return;
    }
    if (!activeMenu) return;
    if (!activeMenu.menu.contains(target)) return;
    const item = target.closest(".syfe-select__option") as HTMLElement | null;
    if (!item || !activeMenu.menu.contains(item)) return;
    ev.preventDefault();
    ev.stopPropagation();
    chooseValue(item.dataset.value || "");
}

function onDocumentPointerDown(ev: Event): void {
    if (!activeMenu) return;
    const target = ev.target as Node | null;
    if (target && (activeMenu.menu.contains(target) || activeMenu.anchor.contains(target))) return;
    closeCompactSelectMenus();
}

function onDocumentKeyDown(ev: KeyboardEvent): void {
    const target = ev.target as Element | null;
    if (!activeMenu) {
        const trigger = target && typeof target.closest === "function"
            ? target.closest(".syfe-select__trigger") as HTMLElement | null
            : null;
        if (trigger && (ev.key === "ArrowDown" || ev.key === "ArrowUp")) {
            const anchor = trigger.closest(".syfe-select") as HTMLElement | null;
            if (anchor) {
                ev.preventDefault();
                ev.stopPropagation();
                openCompactSelectMenu(anchor);
            }
        }
        return;
    }
    if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        const anchor = activeMenu.anchor;
        closeCompactSelectMenus();
        (anchor.querySelector(".syfe-select__trigger") as HTMLElement | null)?.focus();
        return;
    }
    if (ev.key === "Tab") {
        closeCompactSelectMenus();
        return;
    }
    if (ev.key === "ArrowDown") {
        ev.preventDefault();
        ev.stopPropagation();
        setActiveOption(activeMenu.activeIndex + 1);
        return;
    }
    if (ev.key === "ArrowUp") {
        ev.preventDefault();
        ev.stopPropagation();
        setActiveOption(activeMenu.activeIndex - 1);
        return;
    }
    if (ev.key === "Enter" || ev.key === " ") {
        const focus = document.activeElement;
        if (focus && (activeMenu.menu.contains(focus) || activeMenu.anchor.contains(focus))) {
            ev.preventDefault();
            ev.stopPropagation();
            const value = activeMenu.values[activeMenu.activeIndex];
            if (value !== undefined) chooseValue(value);
        }
    }
}

function onWindowScroll(ev: Event): void {
    if (!activeMenu) return;
    const target = ev.target;
    if (target instanceof Node) {
        // 弹层自身滚动不影响；页面其它区域(正文/其它侧栏)的滚动也不应把弹层关掉
        if (activeMenu.menu.contains(target)) return;
        if (target !== document && target !== document.documentElement && !target.contains(activeMenu.anchor)) return;
    }
    closeCompactSelectMenus();
}

function ensureGlobalBinding(): void {
    if (globalBound || typeof document === "undefined") return;
    globalBound = true;
    document.addEventListener("click", onDocumentClick, true);
    document.addEventListener("pointerdown", onDocumentPointerDown, true);
    document.addEventListener("keydown", onDocumentKeyDown, true);
    window.addEventListener("resize", closeCompactSelectMenus, true);
    window.addEventListener("scroll", onWindowScroll, true);
}

export function renderCompactSelect(opts: CompactSelectOptions): string {
    ensureGlobalBinding();
    const dataAttrs = Object.entries(opts.data || {})
        .map(([k, v]) => ` data-${esc(k)}="${esc(v)}"`)
        .join("");
    const titleAttr = opts.title ? ` title="${esc(opts.title)}"` : "";
    const extra = opts.className ? ` ${opts.className}` : "";
    const selected = opts.options.find(o => o.value === opts.value) || opts.options[0];
    const optionsHtml = opts.options
        .map(o => `<option value="${esc(o.value)}"${o.value === opts.value ? " selected" : ""}>${esc(o.label)}</option>`)
        .join("");
    return `<div class="syfe-select${extra}"${titleAttr}>
        <button type="button" class="syfe-select__trigger" aria-haspopup="listbox" aria-expanded="false"${titleAttr}>
            <span class="syfe-select__value">${esc(selected?.label || "")}</span>
            <svg class="syfe-select__arrow" aria-hidden="true"><use xlink:href="#iconDown"></use></svg>
        </button>
        <select class="syfe-select__native" hidden tabindex="-1" aria-hidden="true"${dataAttrs}>${optionsHtml}</select>
    </div>`;
}