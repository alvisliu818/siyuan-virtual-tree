# 虚拟文档树插件使用说明

本目录是「虚拟文档树 / Virtual Document Tree」思源插件的完整功能使用手册（适用版本 0.6.413 及以上）。这些文档随插件发布包一起分发到插件安装目录的 `docs/usage` 下，插件首次启动时会自动在虚拟文档树顶层挂载本目录为「插件使用说明」，所以安装后可以直接在侧边栏「虚拟文档树 → 插件使用说明」中离线翻阅，无需联网或配置 GitHub Token。

## 快速开始

1. 安装并启用插件（思源「设置 → 集市 → 下载 → 从本地安装」，或直接从已发布包覆盖升级）。
2. 在思源左侧栏找到「虚拟文档树」图标并展开；默认已挂载本地「插件库」和「插件使用说明」。
3. 需要把本地文件、其他文件夹或云盘挂进树时，点工具栏「挂载」按钮，或右键树空白处选择「挂载」。
4. 打开右侧栏「虚拟文档树」或其他侧栏面板；更多功能都在插件的「设置」面板和思源命令面板（`Ctrl+P`）里。

> 插件默认把删除统一送到回收站，保存会直接写回原文件；终端、Shell 命令、代码块运行会执行真实程序。开始重度使用前请先读 [01-getting-started.md](01-getting-started.md) 中的安全提醒。

## 文档地图

| 文档 | 内容 |
| --- | --- |
| [01-getting-started.md](01-getting-started.md) | 安装、启用、界面布局、设置面板、新标签页、移动端、消息中心、常见入口 |
| [02-virtual-document-tree.md](02-virtual-document-tree.md) | 虚拟文档树的挂载、合并挂载、属性挂载、引用关系树、标签筛选、排序与工具栏 |
| [03-files-and-editors.md](03-files-and-editors.md) | 文件树操作、Markdown 编辑器、代码编辑器、Notebook、图片/音视频/PDF/Office、Excalidraw、Draw.io、Canvas、终端 |
| [04-search-and-navigation.md](04-search-and-navigation.md) | 全局搜索、统一搜索、快速切换、双链与反链、标签、最近使用、大纲、面包屑、日志流 |
| [05-document-tools-and-automation.md](05-document-tools-and-automation.md) | 文档属性、清洗、要点提取、链接转换、Linter、模板、QuickAdd、Meta Bind、属性查询、任务查询、间隔重复、词典 |
| [06-planner-and-life.md](06-planner-and-life.md) | 规划器、习惯与目标、任务、番茄钟、倒数日、日历、财务、银行卡、健身、营养、每日记录、时间管理、看板 |
| [07-lan-sync-and-transfer.md](07-lan-sync-and-transfer.md) | 局域网同步服务端/客户端、临时文件收发、侧栏收发面板、设备发现、一键局域网更新插件、手机接收 APK |
| [08-cloud-sync-and-remote-mounts.md](08-cloud-sync-and-remote-mounts.md) | OneDrive、百度网盘、GitHub/Gitee 仓库挂载、WebDAV、S3、Dropbox、Google Drive、LiveSync |
| [09-git-and-versioning.md](09-git-and-versioning.md) | Git 仓库面板、提交与冲突、版本历史、回收站、库变更日志、库快照、待处理中心、外部重命名 |
| [10-appearance-and-interface.md](10-appearance-and-interface.md) | 代码主题与图标主题、CSS 片段、外观变量、停靠栏/状态栏/顶栏整理、新标签页、消息中心、浮层停靠 |
| [11-ai-and-media-advanced.md](11-ai-and-media-advanced.md) | AI 模型管理、AI 对话、RAG 检索、识图/OCR、语音朗读与转写、AI 工作流、MCP、AI 技能 |
| [12-tools-diagnostics-and-maintenance.md](12-tools-diagnostics-and-maintenance.md) | SQL 查询、插件诊断、Shell/脚本命令、插件管理与社区市场、高级 URI、维护中心、浏览器套件、音乐库、分享收件箱 |
| [13-shortcuts-and-settings.md](13-shortcuts-and-settings.md) | 快捷键速查、设置页索引、数据文件位置与常见问题排查 |

## 两个最常用的入口

- **侧边栏 Dock**：虚拟文档树、反向链接、标签、最近使用、日志流、终端、Git、OneDrive 同步、局域网同步、局域网收发、局域网设备、分享收件箱，以及规划器/今日卡片相关面板。
- **命令面板（`Ctrl+P` / `Cmd+P`）**：输入功能名即可打开对应对话框，例如「快速切换」「全局搜索」「属性查询」「插件诊断」「运行 Shell 命令」「消息中心」「AI 对话」等；插件自身设置位于思源「设置 → 虚拟文档树」。

## 功能约定

- **虚拟文档树不移动、不复制原始文件**：挂载只是记录路径或思源文档 ID；编辑后写回原位置。
- **路径即身份**：本地/远程文件的挂载记录保存路径和名称，路径不变即可持续识别文件；文件被修改后树会自动刷新大小、修改时间等元信息。
- **保存即覆盖**：保存文件直接覆盖原文件；每次保存会按设置留存历史版本，历史版本不是备份。
- **删除走回收站**：可在「设置 → 删除方式」选择插件回收站或系统回收站；插件回收站按原路径镜像恢复。
- **跨窗口/移动端共享**：挂载配置、标签、版本历史和大部分插件设置保存在插件数据目录；通过思源同步或局域网同步在设备之间流转。