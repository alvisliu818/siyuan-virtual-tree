// 通过 webpack asset/source 以字符串形式导入的 OnlyOffice 插件静态资源。
declare module "*annotation-plugin/index.html" {
    const content: string;
    export default content;
}
declare module "*annotation-plugin/plugin.js" {
    const content: string;
    export default content;
}
declare module "*annotation-plugin/plugin.css.txt" {
    const content: string;
    export default content;
}
declare module "*annotation-plugin/icon.svg" {
    const content: string;
    export default content;
}
