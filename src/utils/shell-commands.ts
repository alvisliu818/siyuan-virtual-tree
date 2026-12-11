// Shell 命令模块门面：模型、变量、执行器、宿主集成统一从这里导出。
// 兼容旧版导入：getShellCommands / saveShellCommands / runShellCommand / initShellCommands 等名称保持不变。
export * from "./shell-model";
export * from "./shell-variables";
export * from "./shell-exec";
export * from "./shell-integration";
