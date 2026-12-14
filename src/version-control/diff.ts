// 兼容入口:行级 diff 的实现已统一到 src/diff/text-diff.ts。
// 保留这个文件,避免旧引用/外部脚本按 version-control/diff 导入时断链。
export * from "../diff/text-diff";
