// daemon(纯 Node 进程)里的 `siyuan` 前端 SDK 替身。
//
// 同步引擎本身只需要 fs 与 HTTP,但它顺带 import 到的工具模块(path/action-mount 等)
// 会引 `siyuan` 这个包,而该包只对浏览器条件导出 —— 打包 daemon 时会直接报
// 「Error "." is not exported under the conditions ...」。后台进程里这些 UI 入口
// 本来就不该被调用,所以用 webpack alias 把它们换成一个「调用即空转」的替身。
const noop = (..._args: any[]): any => undefined;

export const openTab = noop;
export const showMessage = noop;
export const confirm = async (..._args: any[]): Promise<any> => undefined;
export const fetchPost = async (..._args: any[]): Promise<any> => undefined;
export const fetchSyncPost = async (..._args: any[]): Promise<any> => undefined;

export class Dialog {
    element: any = null;

    constructor(..._args: any[]) {
        // 后台进程不创建对话框
    }

    destroy(): void {
        // 无 UI 可销毁
    }
}

export class Menu {
    constructor(..._args: any[]) {
        // 后台进程不创建菜单
    }

    addItem(..._args: any[]): void {
        // 无 UI 可加项
    }
}

export default new Proxy({}, {get: () => noop});