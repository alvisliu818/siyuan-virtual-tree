// LLM Hub Agent Skills 按功能并入：自定义 SKILL.md 技能、references/ 参考资料、
// scripts/ 可执行脚本与 workflows/ 工作流，支持在 AI 对话中按会话启用并作为工具调用。
// 技能文件保存在库内 /data/ai-skills/<id>/，与全局 AI 工作流目录相邻，不新增插件模块目录。
import {parse as parseYaml} from "yaml";
import {mkdir, readDir, readTextFile, removeFile, writeFile} from "../api/file";
import type {AiToolDef} from "../api/ai";
import {getNativeRequire} from "./native-require";
import {currentWorkspaceDir} from "./external-storage";
import {runWorkflowMarkdown} from "./ai-workflow";

export const AGENT_SKILLS_FOLDER = "/data/ai-skills";
export const AI_SKILLS_ACTIVE_KEY = "syfe-ai-skills-active";
export const MAX_AGENT_SKILLS = 80;
export const MAX_SKILL_REFERENCES = 60;
export const MAX_SKILL_SCRIPTS = 40;
export const MAX_SKILL_WORKFLOWS = 40;

export interface AgentSkill {
    id: string;
    name: string;
    description: string;
    instructions: string;
    /** 完整 SKILL.md 原文（包含 YAML frontmatter），供管理界面编辑/复制 */
    raw: string;
    builtin: boolean;
    dir?: string;
    references: string[];
    scripts: string[];
    workflows: string[];
}

export interface ParsedSkillMarkdown {
    name: string;
    description: string;
    instructions: string;
}

interface BuiltinSkillDef {
    id: string;
    markdown: string;
}

const BUILTIN_SKILLS: BuiltinSkillDef[] = [
    {
        id: "builtin-siyuan-markdown",
        markdown: `---
name: 思源 Markdown 写作
description: 在思源工作空间里检索、阅读和安全改写 Markdown 笔记的规范
---
# 思源 Markdown 写作

- 优先通过 Vault 工具读取/搜索/写入工作空间里的 Markdown 文件，不要直接编辑思源的 .sy 原生文档。
- 修改已有笔记前先读取原文，尽量用最小改动完成任务；写入类调用需要获得用户确认。
- 引用笔记时使用 \`[[相对路径]]\` 或清晰的文件路径；附件使用相对路径，避免复制二进制内容到正文。
- 保留原有标题层级、列表缩进、代码围栏语言标记和 YAML frontmatter，不要无意改动无关段落。
- 需要结构化输出时优先使用 Markdown 表格、任务列表、引用块；数学公式用 \`$...$\` / \`$$...$$\`。
- 回答结束后简要列出实际读取和写入的文件路径。
`,
    },
    {
        id: "builtin-siyuan-canvas",
        markdown: `---
name: 思源 Whiteboard / Canvas 规划
description: 在白板、Excalidraw 与 Markdown 卡片之间组织思路的规范
---
# 思源 Whiteboard / Canvas 规划

- 把白板当作可追踪的卡片网络：每个节点只放一个核心观点，用连线表达关系并注明关系标签。
- 规划白板时先给出节点清单（id、标题、内容摘要）和连线清单（from、to、label），再落到具体操作。
- 需要落盘时优先生成 Markdown 卡片/说明文件或已有白板导出文件，不直接改写 .sy 原生文档。
- 涉及大量文字时把详细内容留在 Markdown 笔记中，白板节点只保留标题与摘要并链接到笔记。
- 若使用 Excalidraw 扩展，优先复用现有节点与 AI 指令能力，避免破坏已有元素 id 与布局。
`,
    },
    {
        id: "builtin-siyuan-query",
        markdown: `---
name: 思源笔记检索与归纳
description: 面向本地笔记的检索、引用、归纳与事实核对流程
---
# 思源笔记检索与归纳

- 先用关键词/语义检索找到候选笔记，再逐篇读取核对；不要仅凭标题猜测内容。
- 归纳多条笔记时区分「原文事实」与「推断」，并给出对应的笔记路径或段落依据。
- 找不到证据时明确说明未找到，不编造笔记标题、引用或链接。
- 输出较长答案时按主题分组，开头给结论，结尾列出参考笔记路径。
- 涉及批量修改或删除时先列出受影响文件清单，等待用户确认后再执行。
`,
    },
];

function cleanLine(raw: unknown, max: number): string {
    return String(raw ?? "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function splitFrontmatter(text: string): {meta: Record<string, any>; body: string} {
    const src = String(text || "").replace(/^\uFEFF/, "");
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
    if (!m) return {meta: {}, body: src.trim()};
    let meta: Record<string, any> = {};
    try {
        const parsed = parseYaml(m[1]);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed as Record<string, any>;
    } catch {
        meta = {};
    }
    return {meta, body: src.slice(m[0].length).trim()};
}

/** 解析 SKILL.md：YAML frontmatter 的 name/description + 正文 instructions。 */
export function parseSkillMarkdown(text: string, fallbackName = "未命名技能"): ParsedSkillMarkdown {
    const {meta, body} = splitFrontmatter(text);
    const heading = /^#\s+(.+)$/m.exec(body)?.[1] || "";
    const name = cleanLine(meta.name || meta.title || heading || fallbackName, 80) || fallbackName;
    let description = cleanLine(meta.description || meta.summary || "", 200);
    if (!description) {
        const para = body.split(/\n{2,}/).map(s => s.trim()).find(s => s && !s.startsWith("#") && !s.startsWith("```"));
        description = cleanLine(para || "", 200);
    }
    return {name, description, instructions: body.trim()};
}

export function sanitizeSkillId(raw: unknown): string {
    return String(raw ?? "").trim()
        .replace(/[\\/:*?"<>|#\s]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^[-.]+|[-.]+$/g, "")
        .slice(0, 60);
}

function builtinSkill(def: BuiltinSkillDef): AgentSkill {
    const parsed = parseSkillMarkdown(def.markdown, def.id);
    return {
        id: def.id,
        name: parsed.name,
        description: parsed.description,
        instructions: parsed.instructions,
        raw: def.markdown,
        builtin: true,
        references: [],
        scripts: [],
        workflows: [],
    };
}

export function builtinAgentSkills(): AgentSkill[] {
    return BUILTIN_SKILLS.map(builtinSkill);
}

export function defaultActiveSkillIds(): string[] {
    return BUILTIN_SKILLS.map(s => s.id);
}

export function newSkillTemplate(name = "新技能", description = "说明这个技能的适用场景与使用方式"): string {
    return `---\nname: ${cleanLine(name, 80) || "新技能"}\ndescription: ${cleanLine(description, 200)}\n---\n\n# ${cleanLine(name, 80) || "新技能"}\n\n在这里编写技能说明：目标、步骤、约束与输出格式。\n\n- 把参考材料放在 references/ 目录，模型需要时会按需读取。\n- 把脚本放在 scripts/ 目录（.js/.py/.sh/.ps1），模型可在用户确认后调用。\n- 把工作流放在 workflows/ 目录（Markdown + hub-workflow 代码块），模型可按名称执行。\n`;
}

export function newReferenceTemplate(title = "参考材料"): string {
    return `# ${title}\n\n在这里补充技能参考资料、模板或检查清单。\n`;
}

export function newScriptTemplate(filename: string): string {
    const ext = filename.toLowerCase().split(".").pop() || "";
    const base = filename.split("/").pop() || filename;
    if (ext === "py") {
        return `#!/usr/bin/env python3\n# ${base}\nimport sys\n\nif __name__ == "__main__":\n    print("args:", sys.argv[1:])\n`;
    }
    if (ext === "sh") {
        return `#!/usr/bin/env bash\n# ${base}\nset -euo pipefail\necho "args: $*"\n`;
    }
    if (ext === "ps1") {
        return `# ${base}\nparam([Parameter(ValueFromRemainingArguments = $true)]$Rest)\nWrite-Output ("args: " + ($Rest -join " "))\n`;
    }
    return `// ${base}\nconst args = process.argv.slice(2);\nconsole.log("args:", JSON.stringify(args));\n`;
}

export function newWorkflowTemplate(name = "示例工作流"): string {
    return `# ${name}\n\n\`\`\`hub-workflow\nname: ${name}\ndescription: 技能附带的工作流示例\nnodes:\n  - id: input\n    type: variable\n    name: text\n    default: ""\n    next: result\n  - id: result\n    type: set\n    name: output\n    value: "{{text}}"\n\`\`\`\n`;
}

async function listFilesUnder(dir: string, prefix = "", out: string[] = [], depth = 0, cap = 80): Promise<string[]> {
    if (depth > 4 || out.length >= cap) return out;
    let entries: Array<{name: string; isDir: boolean}> = [];
    try {
        entries = await readDir(dir);
    } catch {
        return out;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
        if (out.length >= cap) break;
        if (!ent || !ent.name || ent.name.startsWith(".")) continue;
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDir) await listFilesUnder(`${dir}/${ent.name}`, rel, out, depth + 1, cap);
        else out.push(rel);
    }
    return out;
}

async function scanCustomSkill(id: string): Promise<AgentSkill | null> {
    const dir = `${AGENT_SKILLS_FOLDER}/${id}`;
    let raw = "";
    try {
        raw = await readTextFile(`${dir}/SKILL.md`);
    } catch {
        return null;
    }
    const parsed = parseSkillMarkdown(raw, id);
    const references = await listFilesUnder(`${dir}/references`, "", [], 0, MAX_SKILL_REFERENCES);
    const scripts = await listFilesUnder(`${dir}/scripts`, "", [], 0, MAX_SKILL_SCRIPTS);
    const workflows = await listFilesUnder(`${dir}/workflows`, "", [], 0, MAX_SKILL_WORKFLOWS);
    return {
        id,
        name: parsed.name,
        description: parsed.description,
        instructions: parsed.instructions,
        raw,
        builtin: false,
        dir,
        references,
        scripts,
        workflows,
    };
}

/** 列出内置与自定义技能（自定义来自 /data/ai-skills/<id>/SKILL.md）。 */
export async function listAgentSkills(): Promise<AgentSkill[]> {
    const out = builtinAgentSkills();
    let entries: Array<{name: string; isDir: boolean}> = [];
    try {
        entries = await readDir(AGENT_SKILLS_FOLDER);
    } catch {
        return out;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
        if (!ent?.isDir || !ent.name || ent.name.startsWith(".")) continue;
        const id = sanitizeSkillId(ent.name);
        if (!id || id !== ent.name) continue;
        if (out.some(s => s.id === id)) continue;
        const skill = await scanCustomSkill(id);
        if (skill) out.push(skill);
        if (out.length >= MAX_AGENT_SKILLS) break;
    }
    return out;
}

export async function loadAgentSkill(id: string): Promise<AgentSkill | null> {
    const clean = String(id || "").trim();
    if (!clean) return null;
    const builtin = BUILTIN_SKILLS.find(s => s.id === clean);
    if (builtin) return builtinSkill(builtin);
    const safe = sanitizeSkillId(clean);
    if (!safe || safe !== clean) return null;
    return scanCustomSkill(safe);
}

export async function loadActiveAgentSkills(ids?: string[]): Promise<AgentSkill[]> {
    const all = await listAgentSkills();
    const wanted = ids ? new Set(ids.filter(Boolean)) : new Set(loadActiveSkillIds(all.map(s => s.id)));
    return all.filter(s => wanted.has(s.id));
}

export function loadActiveSkillIds(availableIds?: string[]): string[] {
    let raw: string | null = null;
    try {
        raw = window.localStorage.getItem(AI_SKILLS_ACTIVE_KEY);
    } catch {
        raw = null;
    }
    let ids: string[];
    if (raw === null) ids = defaultActiveSkillIds();
    else {
        try {
            const parsed = JSON.parse(raw);
            ids = Array.isArray(parsed) ? parsed.map(x => String(x)).filter(Boolean) : defaultActiveSkillIds();
        } catch {
            ids = defaultActiveSkillIds();
        }
    }
    if (availableIds && availableIds.length) {
        const set = new Set(availableIds);
        ids = ids.filter(id => set.has(id));
    }
    return Array.from(new Set(ids));
}

export function saveActiveSkillIds(ids: string[]): void {
    try {
        window.localStorage.setItem(AI_SKILLS_ACTIVE_KEY, JSON.stringify(Array.from(new Set(ids.filter(Boolean)))));
    } catch {
        // ignore localStorage unavailable
    }
}

/** 生成系统提示词片段：包含已激活技能的说明、参考资料/脚本/工作流清单。 */
export function buildAgentSkillsPrompt(skills: AgentSkill[], maxTotalChars = 14000): string {
    if (!skills.length) return "";
    const blocks: string[] = [
        "【Agent Skills】以下技能已被用户激活；回答时遵循对应技能的说明。",
        "需要读取参考资料、运行脚本或执行技能工作流时，调用 skill_* 工具；脚本执行前会先请求用户确认。",
    ];
    let used = blocks.join("\n").length;
    for (const skill of skills) {
        const lines = [
            `## 技能：${skill.name}（id: ${skill.id}）`,
            skill.description ? `说明：${skill.description}` : "",
            skill.references.length ? `参考资料：${skill.references.join("、")}` : "",
            skill.scripts.length ? `脚本：${skill.scripts.join("、")}` : "",
            skill.workflows.length ? `工作流：${skill.workflows.join("、")}` : "",
            skill.instructions.slice(0, 5000),
        ].filter(Boolean);
        const block = lines.join("\n");
        if (used + block.length > maxTotalChars) {
            const remain = Math.max(0, maxTotalChars - used - 40);
            if (remain > 200) blocks.push(`${block.slice(0, remain)}\n…（技能内容已截断）`);
            break;
        }
        blocks.push(block);
        used += block.length;
    }
    return blocks.join("\n\n");
}

function normalizeSkillRelPath(raw: string): string {
    const rel = String(raw || "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
    if (!rel || rel.split("/").some(seg => seg === ".." || seg === "." || seg === "")) {
        throw new Error("无效的技能文件路径");
    }
    if (!(/^SKILL\.md$/i.test(rel) || /^(references|scripts|workflows)\//.test(rel))) {
        throw new Error("技能文件只能位于 SKILL.md、references/、scripts/ 或 workflows/");
    }
    if (/\.sy$/i.test(rel)) throw new Error("不能把 .sy 文件作为技能文件");
    return rel;
}

/** 读取技能内文件；内置技能只读 SKILL.md。 */
export async function readAgentSkillFile(skillId: string, filePath: string): Promise<string> {
    const skill = await loadAgentSkill(skillId);
    if (!skill) throw new Error(`找不到技能：${skillId}`);
    const rel = normalizeSkillRelPath(filePath);
    if (skill.builtin) {
        if (rel.toLowerCase() !== "skill.md") throw new Error("内置技能没有附加文件；可在技能管理中复制为自定义技能后扩展");
        return skill.raw;
    }
    return readTextFile(`${AGENT_SKILLS_FOLDER}/${skill.id}/${rel}`);
}

/** 保存自定义技能内文件；内置技能不可直接修改。 */
export async function writeAgentSkillFile(skillId: string, filePath: string, content: string): Promise<void> {
    const skill = await loadAgentSkill(skillId);
    if (!skill) throw new Error(`找不到技能：${skillId}`);
    if (skill.builtin) throw new Error("内置技能只读；请先复制为自定义技能");
    const rel = normalizeSkillRelPath(filePath);
    const full = `${AGENT_SKILLS_FOLDER}/${skill.id}/${rel}`;
    const dir = full.slice(0, full.lastIndexOf("/"));
    await mkdir(dir).catch(() => undefined);
    await writeFile(full, content);
}

async function removeSkillTree(path: string): Promise<void> {
    let entries: Array<{name: string; isDir: boolean}> = [];
    try { entries = await readDir(path); } catch { entries = []; }
    for (const ent of entries) {
        if (!ent?.name) continue;
        const full = `${path}/${ent.name}`;
        if (ent.isDir) await removeSkillTree(full);
        else await removeFile(full).catch(() => undefined);
    }
    await removeFile(path).catch(() => undefined);
}

export async function deleteCustomAgentSkill(skillId: string): Promise<void> {
    const skill = await loadAgentSkill(skillId);
    if (!skill) throw new Error(`找不到技能：${skillId}`);
    if (skill.builtin) throw new Error("内置技能不可删除");
    await removeSkillTree(`${AGENT_SKILLS_FOLDER}/${skill.id}`);
}

function uniqueSkillId(base: string, existing: AgentSkill[]): string {
    const clean = sanitizeSkillId(base) || `skill-${Date.now().toString(36)}`;
    const taken = new Set(existing.map(s => s.id.toLowerCase()));
    if (!taken.has(clean.toLowerCase())) return clean;
    for (let i = 2; i < 1000; i++) {
        const id = `${clean}-${i}`;
        if (!taken.has(id.toLowerCase())) return id;
    }
    return `${clean}-${Date.now().toString(36)}`;
}

/** 新建自定义技能并返回初始内容。 */
export async function createCustomAgentSkill(name = "新技能", description?: string): Promise<AgentSkill> {
    const existing = await listAgentSkills();
    const id = uniqueSkillId(name, existing);
    await mkdir(`${AGENT_SKILLS_FOLDER}/${id}`).catch(() => undefined);
    const raw = newSkillTemplate(name, description);
    await writeFile(`${AGENT_SKILLS_FOLDER}/${id}/SKILL.md`, raw);
    const skill = await scanCustomSkill(id);
    if (!skill) throw new Error("创建技能失败");
    return skill;
}

/** 把内置技能复制为可编辑的自定义技能。 */
export async function copyBuiltinAgentSkill(builtinId: string): Promise<AgentSkill> {
    const source = await loadAgentSkill(builtinId);
    if (!source) throw new Error(`找不到技能：${builtinId}`);
    const existing = await listAgentSkills();
    const baseName = `${source.id.replace(/^builtin-/, "")}-copy`;
    const id = uniqueSkillId(baseName, existing);
    await mkdir(`${AGENT_SKILLS_FOLDER}/${id}`).catch(() => undefined);
    await writeFile(`${AGENT_SKILLS_FOLDER}/${id}/SKILL.md`, source.raw);
    const skill = await scanCustomSkill(id);
    if (!skill) throw new Error("复制技能失败");
    return skill;
}

export interface AgentSkillToolOptions {
    plugin: any;
    confirm?: (req: {title: string; detail: string; path?: string}) => Promise<boolean>;
    runScripts?: boolean;
}

export interface AgentSkillToolset {
    tools: AiToolDef[];
    has(name: string): boolean;
    execute(name: string, rawArgs: string | Record<string, any>): Promise<string>;
}

function truncateText(text: string, max: number): string {
    const s = String(text ?? "");
    return s.length > max ? `${s.slice(0, max)}\n…（已截断，共 ${s.length} 字）` : s;
}

const SCRIPT_INTERPRETERS: Record<string, string[]> = {
    js: ["node", "electron-node"],
    mjs: ["node", "electron-node"],
    cjs: ["node", "electron-node"],
    py: ["python", "python3"],
    sh: ["bash", "sh"],
    ps1: ["powershell"],
};

function spawnScriptOnce(command: string, args: string[], opts: {cwd?: string; env?: Record<string, string>; useElectronNode?: boolean}): Promise<{ok: boolean; code: number | null; output: string; missing: boolean}> {
    return new Promise(resolve => {
        const req = getNativeRequire();
        if (!req) {
            resolve({ok: false, code: null, output: "脚本执行仅支持桌面端（未检测到 Node 集成）", missing: true});
            return;
        }
        const cp = req("child_process");
        const env = {...process.env, ...(opts.env || {})};
        if (opts.useElectronNode) env.ELECTRON_RUN_AS_NODE = "1";
        let done = false;
        const finish = (res: {ok: boolean; code: number | null; output: string; missing: boolean}) => {
            if (done) return;
            done = true;
            resolve(res);
        };
        let child: any;
        try {
            child = cp.spawn(command, args, {
                cwd: opts.cwd || undefined,
                env,
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
            });
        } catch (e) {
            finish({ok: false, code: null, output: String((e as Error)?.message || e), missing: false});
            return;
        }
        let stdout = "";
        let stderr = "";
        const combinedOutput = () => {
            const cleanErr = stderr.split(/\r?\n/)
                .filter(line => !/^\[\d+\/\d+\.\d+:(ERROR|WARNING|INFO):/.test(line))
                .filter(line => !/TransactNamedPipe|crashpad/i.test(line))
                .join("\n").trim();
            return [stdout.trim(), cleanErr].filter(Boolean).join("\n");
        };
        child.stdout?.on("data", (chunk: any) => {
            if (stdout.length < 200000) stdout += String(chunk);
        });
        child.stderr?.on("data", (chunk: any) => {
            if (stderr.length < 200000) stderr += String(chunk);
        });
        const timer = setTimeout(() => {
            try { child.kill(); } catch { /* ignore */ }
            finish({ok: false, code: null, output: `${combinedOutput()}\n脚本执行超时（30 秒）`.trim(), missing: false});
        }, 30000);
        child.on("error", (e: any) => {
            clearTimeout(timer);
            const missing = e?.code === "ENOENT";
            finish({ok: false, code: null, output: missing ? `找不到命令：${command}` : String(e?.message || e), missing});
        });
        child.on("close", (code: number | null) => {
            clearTimeout(timer);
            finish({ok: code === 0, code, output: combinedOutput(), missing: false});
        });
    });
}

async function runSkillScript(skill: AgentSkill, scriptRel: string, args: string[]): Promise<string> {
    const rel = String(scriptRel || "").replace(/\\/g, "/").replace(/^scripts\//, "").trim();
    if (!rel || rel.split("/").some(seg => seg === ".." || seg === "." || seg === "")) {
        return "错误：无效的脚本路径";
    }
    if (!skill.scripts.some(p => p === rel || p.toLowerCase() === rel.toLowerCase())) {
        return `错误：技能 ${skill.id} 中找不到脚本 ${rel}；可用脚本：${skill.scripts.join("、") || "（无）"}`;
    }
    if (skill.builtin) return "错误：内置技能没有可执行脚本";
    const ws = currentWorkspaceDir();
    if (!ws) return "错误：无法确定工作空间目录（脚本执行仅支持桌面端）";
    const physicalDir = `${ws.replace(/[\\/]+$/, "")}/data/ai-skills/${skill.id}`;
    const req = getNativeRequire();
    if (!req) return "错误：脚本执行仅支持桌面端（未检测到 Node 集成）";
    const fs = req("fs");
    const path = req("path");
    const scriptPath = path.join(physicalDir, "scripts", rel);
    if (!fs.existsSync(scriptPath)) return `错误：脚本文件不存在：${scriptPath}`;
    const ext = rel.toLowerCase().split(".").pop() || "";
    const candidates = SCRIPT_INTERPRETERS[ext];
    if (!candidates) return `错误：暂不支持执行 .${ext || "?"} 脚本（支持 .js/.mjs/.cjs/.py/.sh/.ps1）`;
    const cwd = fs.existsSync(physicalDir) ? physicalDir : undefined;
    let lastOutput = "";
    for (const interp of candidates) {
        let command = interp;
        let cmdArgs = [scriptPath, ...args.map(String)];
        let useElectronNode = false;
        if (interp === "electron-node") {
            command = process.execPath;
            useElectronNode = !!(process as any).versions?.electron;
            if (!command) continue;
        }
        const result = await spawnScriptOnce(command, cmdArgs, {cwd, useElectronNode});
        if (result.missing) {
            lastOutput = result.output;
            continue;
        }
        const text = truncateText(result.output || "(无输出)", 8000);
        return result.ok ? `脚本执行成功（${rel}）：\n${text}` : `脚本执行失败（退出码 ${result.code ?? "?"}）：\n${text}`;
    }
    return `错误：找不到可用的脚本解释器（${lastOutput || candidates.join("/")}）`;
}

/** 创建带 skill_* 工具的 toolset，仅暴露给定技能。 */
export function createAgentSkillToolset(skills: AgentSkill[], options: AgentSkillToolOptions): AgentSkillToolset {
    const byId = new Map(skills.map(s => [s.id, s]));
    const tools: AiToolDef[] = [
        {
            type: "function",
            function: {
                name: "skill_list",
                description: "列出本次对话已激活的 Agent Skills 及其参考资料、脚本和工作流清单。",
                parameters: {type: "object", properties: {}},
            },
        },
        {
            type: "function",
            function: {
                name: "skill_read",
                description: "读取某个已激活技能的 SKILL.md 说明，或其中 references/ 下的参考材料。",
                parameters: {
                    type: "object",
                    properties: {
                        skill: {type: "string", description: "技能 id"},
                        reference: {type: "string", description: "可选：references/ 下的相对路径（如 guide.md）"},
                    },
                    required: ["skill"],
                },
            },
        },
        {
            type: "function",
            function: {
                name: "skill_run_script",
                description: "在用户确认后运行已激活技能的 scripts/ 脚本（.js/.py/.sh/.ps1，仅桌面端）。",
                parameters: {
                    type: "object",
                    properties: {
                        skill: {type: "string", description: "技能 id"},
                        script: {type: "string", description: "scripts/ 下的脚本相对路径"},
                        args: {type: "array", items: {type: "string"}, description: "传给脚本的参数"},
                    },
                    required: ["skill", "script"],
                },
            },
        },
        {
            type: "function",
            function: {
                name: "skill_run_workflow",
                description: "运行已激活技能 workflows/ 目录中的 Markdown 工作流。",
                parameters: {
                    type: "object",
                    properties: {
                        skill: {type: "string", description: "技能 id"},
                        workflow: {type: "string", description: "workflows/ 下的工作流相对路径"},
                        vars: {type: "object", description: "可选：工作流输入变量"},
                    },
                    required: ["skill", "workflow"],
                },
            },
        },
    ];

    const execute = async (name: string, rawArgs: string | Record<string, any>): Promise<string> => {
        let args: Record<string, any> = {};
        if (typeof rawArgs === "string") {
            try {
                const parsed = JSON.parse(rawArgs || "{}");
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
            } catch {
                args = {};
            }
        } else if (rawArgs && typeof rawArgs === "object") {
            args = rawArgs;
        }
        const skillArg = String(args.skill || "").trim();
        const skill = byId.get(skillArg);
        if (name === "skill_list") {
            return JSON.stringify(skills.map(s => ({
                id: s.id,
                name: s.name,
                description: s.description,
                references: s.references,
                scripts: s.scripts,
                workflows: s.workflows,
                builtin: s.builtin,
            })), null, 2);
        }
        if (!skill) return `错误：技能 ${skillArg || "（未指定）"} 未在本次对话中激活或不存在`;
        if (name === "skill_read") {
            const ref = String(args.reference || "").trim();
            try {
                const content = await readAgentSkillFile(skill.id, ref ? `references/${ref.replace(/^references\//, "")}` : "SKILL.md");
                return truncateText(content, 14000);
            } catch (e) {
                return `错误：${(e as Error)?.message || e}`;
            }
        }
        if (name === "skill_run_script") {
            if (options.runScripts === false) return "错误：当前对话未启用技能脚本执行";
            const script = String(args.script || "").trim();
            if (!script) return "错误：缺少 script 参数";
            const argList = Array.isArray(args.args) ? args.args.map((x: any) => String(x)) : [];
            if (options.confirm) {
                const ok = await options.confirm({
                    title: `运行技能脚本：${skill.name}`,
                    path: `scripts/${script}`,
                    detail: argList.length ? `将执行脚本：${script}\n参数：${argList.join(" ")}` : `将执行脚本：${script}`,
                });
                if (!ok) return "已取消执行技能脚本";
            }
            return runSkillScript(skill, script, argList);
        }
        if (name === "skill_run_workflow") {
            const wf = String(args.workflow || "").trim();
            if (!wf) return "错误：缺少 workflow 参数";
            if (!skill.workflows.some(p => p === wf || p.toLowerCase() === wf.toLowerCase())) {
                return `错误：技能 ${skill.id} 中找不到工作流 ${wf}；可用工作流：${skill.workflows.join("、") || "（无）"}`;
            }
            try {
                const markdown = await readAgentSkillFile(skill.id, `workflows/${wf.replace(/^workflows\//, "")}`);
                const inputs: Record<string, string> = {};
                if (args.vars && typeof args.vars === "object" && !Array.isArray(args.vars)) {
                    for (const [k, v] of Object.entries(args.vars)) inputs[String(k)] = String(v ?? "");
                }
                const result = await runWorkflowMarkdown(markdown, {
                    plugin: options.plugin,
                    inputs,
                });
                return truncateText(JSON.stringify({
                    ok: result.ok,
                    error: result.error || "",
                    logs: result.logs.slice(-80),
                    vars: result.vars,
                }, null, 2), 10000);
            } catch (e) {
                return `错误：${(e as Error)?.message || e}`;
            }
        }
        return `错误：未知的技能工具 ${name}`;
    };

    return {
        tools,
        has: (name: string) => name.startsWith("skill_") && tools.some(t => t.function.name === name),
        execute,
    };
}

/** 兼容不同调用方的 skill 工具参数：接受已解析对象或 JSON 字符串。 */
export function parseSkillToolResult(result: string): string {
    return String(result ?? "").trim();
}