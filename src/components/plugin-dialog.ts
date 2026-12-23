// 插件通用浮层弹窗公共组件：统一浮层弹窗的结构、样式与宿主行为。
//
// - 结构：统一包装 `.b3-dialog__content.syfe-plugin-dialog`，调用方只传内容区 HTML，
//   不再各自把 `b3-dialog__content` 与自定义类拼在同一个节点上；
// - 样式：见 src/styles/plugin-dialog.scss，内容区为可滚动纵向 flex，直接子项不收缩，
//   避免固定高度浮层里列表/输入框被压成缝隙；
// - 行为：标题栏由 dialog-host-tab 统一补「页签 / 窗口」两个文字按钮，标记宿主元数据；
//   支持通过 onMount 在首次打开、页签重建、分离窗口重建时统一绑定事件。
import {Dialog} from "siyuan";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";

export interface PluginDialogOptions {
    /** 浮层标题（同时用于页签标题与分离窗口重建） */
    title: string;
    /** 内容区 HTML（组件会统一包一层 .b3-dialog__content.syfe-plugin-dialog） */
    content: string;
    /** 内容区附加类名（如 syfe-diag），由业务自己声明局部样式 */
    className?: string;
    width?: string;
    height?: string;
    /** 分离窗口重建工厂 id；需同时在插件 onload 用同一 id 注册重建函数 */
    factoryId?: string;
    /** 每次创建（首次打开 / 页签重建 / 分离窗口重建）后调用，用于绑定事件与初始化状态 */
    onMount?: (dialog: Dialog, plugin: any) => void;
}

/**
 * 打开一个插件通用浮层弹窗。
 * 返回 SiYuan Dialog 实例；页签/窗口按钮的点击会把同一实例整体搬入页签，或在分离窗口用
 * registerDialogFactory 登记的工厂重新创建。
 */
export function openPluginDialog(plugin: any, options: PluginDialogOptions): Dialog {
    const classes = ["b3-dialog__content", "syfe-plugin-dialog"];
    if (options.className) classes.push(options.className);
    const dialog = new Dialog({
        title: options.title,
        content: `<div class="${classes.join(" ")}">${options.content}</div>`,
        width: options.width,
        height: options.height,
    });
    if (options.factoryId) {
        markDialogHost(dialog, options.factoryId, options.title);
    }
    // 显式补标题栏入口：自动装饰器只在读到 factoryId 时才补「窗口」，这里主动传，
    // 保证「页签 / 窗口」两个按钮同时在标题栏右侧同一行出现。
    decorateDialogHost(plugin, dialog, {title: options.title, factoryId: options.factoryId});
    options.onMount?.(dialog, plugin);
    return dialog;
}