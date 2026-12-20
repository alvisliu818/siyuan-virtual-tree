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
    /** manifest.json 中的版本号（外部导入技能）；自定义未声明版本时为 null */
    version: string | null;
    references: string[];
    scripts: string[];
    workflows: string[];
    /** 技能目录下其他文件（manifest.json、patches/、assets/ 等） */
    extras: string[];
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
        version: null,
        references: [],
        scripts: [],
        workflows: [],
        extras: [],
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
    if (ext === "ts" || ext === "mts" || ext === "cts") {
        return `// ${base}\nconst args = process.argv.slice(2);\nconsole.log("args:", JSON.stringify(args));\n`;
    }
    if (ext === "rb") {
        return `#!/usr/bin/env ruby\n# ${base}\nputs "args: #{ARGV.join(' ')}"\n`;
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

const SKILL_MANAGED_FOLDERS = new Set(["references", "scripts", "workflows"]);

async function listExtraSkillFiles(dir: string, prefix = "", out: string[] = [], depth = 0): Promise<string[]> {
    if (depth > 4 || out.length >= 120) return out;
    let entries: Array<{name: string; isDir: boolean}> = [];
    try {
        entries = await readDir(dir);
    } catch {
        return out;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
        if (out.length >= 120) break;
        if (!ent?.name || ent.name.startsWith(".")) continue;
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDir) {
            if (depth === 0 && SKILL_MANAGED_FOLDERS.has(ent.name)) continue;
            await listExtraSkillFiles(`${dir}/${ent.name}`, rel, out, depth + 1);
        } else if (rel !== "SKILL.md") {
            out.push(rel);
        }
    }
    return out;
}

async function readSkillManifest(skillId: string, folder = AGENT_SKILLS_FOLDER): Promise<ExternalSkillManifest | null> {
    try {
        return parseSkillManifest(await readTextFile(`${folder}/${skillId}/manifest.json`));
    } catch {
        return null;
    }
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
    const extras = await listExtraSkillFiles(dir);
    const manifest = await readSkillManifest(id);
    const version = manifest?.version && parseSkillSemver(manifest.version) ? manifest.version : null;
    return {
        id,
        name: parsed.name,
        description: parsed.description,
        instructions: parsed.instructions,
        raw,
        builtin: false,
        dir,
        version,
        references,
        scripts,
        workflows,
        extras,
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
    const rel = String(raw || "").replace(/\\/g, "/").trim();
    if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
        throw new Error("无效的技能文件路径");
    }
    const segments = rel.split("/");
    if (segments.length > 6 || segments.some(seg => seg === ".." || seg === "." || seg === "")) {
        throw new Error("无效的技能文件路径");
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
    ts: ["npx-tsx", "tsx"],
    mts: ["npx-tsx", "tsx"],
    cts: ["npx-tsx", "tsx"],
    py: ["python", "python3"],
    sh: ["bash", "sh"],
    ps1: ["powershell"],
    rb: ["ruby"],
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
    if (!candidates) return `错误：暂不支持执行 .${ext || "?"} 脚本（支持 .js/.mjs/.cjs/.ts/.mts/.cts/.py/.sh/.ps1/.rb）`;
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
        } else if (interp === "npx-tsx") {
            command = "npx";
            cmdArgs = ["--no-install", "tsx", scriptPath, ...args.map(String)];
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
                description: "在用户确认后运行已激活技能的 scripts/ 脚本（.js/.ts/.py/.sh/.ps1/.rb，仅桌面端）。",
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

// ---- 官方外部技能仓库导入（llm-hub externalSkills 按功能并入） ----
declare const __SYFE_VERSION__: string | undefined;

/** 官方技能清单仓库固定为单个可信来源，避免导入任意可执行工作流技能。 */
export const OFFICIAL_SKILLS_REPO = "takeshy/llm-hub-skills";
/** 官方技能按 llm-hub 兼容性声明发布；思源端沿用该宿主 id 做 manifest 兼容校验。 */
export const EXTERNAL_SKILL_HOST_PLUGIN_ID = "llm-hub";
/** 参考仓库 llm-hub 的宿主能力版本（manifest.version），用于比较技能声明的 minVersion/maxVersion。 */
export const EXTERNAL_SKILL_HOST_VERSION = "0.39.5";

export function currentAgentSkillsVersion(): string {
    return typeof __SYFE_VERSION__ === "string" ? __SYFE_VERSION__ : "0.0.0";
}

export interface ExternalSkillManifest {
    id?: string;
    name?: string;
    version?: string;
    description?: string;
    compatibility?: {
        plugins?: Array<{id?: string; minVersion?: string; maxVersion?: string}>;
    };
    compatiblePlugins?: string[];
    hostPatches?: Record<string, string[]>;
    [key: string]: any;
}

export interface ExternalSkillFile {
    relativePath: string;
    content: string;
}

export interface ExternalSkillCatalogEntry {
    id: string;
    name: string;
    version: string;
    description: string;
}

export interface InstalledExternalSkill {
    id: string;
    name: string;
    version: string | null;
}

export interface ExternalSkillInstallResult {
    skillCount: number;
    fileCount: number;
    installed: string[];
    skipped: Array<{id: string; reason: string}>;
}

export interface ExternalSkillSourceOptions {
    /** 默认官方仓库；仅测试时可覆盖为本地模拟仓库。 */
    repo?: string;
    apiBase?: string;
    rawBase?: string;
    fetchImpl?: typeof fetch;
}

const SKILL_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSkillManifest(content: string): ExternalSkillManifest | null {
    if (!content) return null;
    try {
        const parsed = JSON.parse(content);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as ExternalSkillManifest : null;
    } catch {
        return null;
    }
}

function parseSkillSemver(version: string): {major: number; minor: number; patch: number; prerelease: string[]} | null {
    const match = String(version || "").trim().match(SKILL_SEMVER_RE);
    if (!match) return null;
    return {
        major: Number.parseInt(match[1], 10),
        minor: Number.parseInt(match[2], 10),
        patch: Number.parseInt(match[3], 10),
        prerelease: match[4] ? match[4].split(".") : [],
    };
}

function compareSkillPrerelease(left: string[], right: string[]): number {
    if (left.length === 0 && right.length === 0) return 0;
    if (left.length === 0) return 1;
    if (right.length === 0) return -1;
    const length = Math.max(left.length, right.length);
    for (let i = 0; i < length; i++) {
        const a = left[i];
        const b = right[i];
        if (a === undefined) return -1;
        if (b === undefined) return 1;
        if (a === b) continue;
        const aNumeric = /^\d+$/.test(a);
        const bNumeric = /^\d+$/.test(b);
        if (aNumeric && bNumeric) return Number.parseInt(a, 10) - Number.parseInt(b, 10);
        if (aNumeric) return -1;
        if (bNumeric) return 1;
        return a.localeCompare(b);
    }
    return 0;
}

/** 比较两个技能 semver；任一非法返回 null。 */
export function compareSkillVersions(a: string, b: string): number | null {
    const left = parseSkillSemver(a);
    const right = parseSkillSemver(b);
    if (!left || !right) return null;
    const majorDiff = left.major - right.major;
    if (majorDiff !== 0) return majorDiff;
    const minorDiff = left.minor - right.minor;
    if (minorDiff !== 0) return minorDiff;
    const patchDiff = left.patch - right.patch;
    if (patchDiff !== 0) return patchDiff;
    return compareSkillPrerelease(left.prerelease, right.prerelease);
}

function normalizeSkillSeparators(path: string): string {
    return String(path || "").replace(/\\/g, "/");
}

function isUnsafeSkillPath(path: string): boolean {
    const raw = normalizeSkillSeparators(path);
    if (!raw || raw.includes("\0")) return true;
    if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return true;
    const parts = raw.replace(/\/+$/, "").split("/");
    return parts.some(seg => !seg || seg === "." || seg === "..");
}

function isSafeSkillId(skillId: string): boolean {
    return typeof skillId === "string" && skillId.length > 0 && !/[\\/]/.test(skillId) && !isUnsafeSkillPath(skillId);
}

/** 解析仓库自带的 skills/<id>/... 相对路径，确保目标仍在对应技能目录内。 */
export function getSafeSkillTargetPath(skillId: string, relativePath: string, skillsFolder = AGENT_SKILLS_FOLDER): string | null {
    if (!isSafeSkillId(skillId) || isUnsafeSkillPath(relativePath)) return null;
    const normalizedRelativePath = normalizeSkillSeparators(relativePath);
    if (!normalizedRelativePath.startsWith(`${skillId}/`)) return null;
    const normalizedFolder = normalizeSkillSeparators(skillsFolder).replace(/^\/+|\/+$/g, "");
    if (!normalizedFolder || isUnsafeSkillPath(normalizedFolder)) return null;
    const prefix = normalizeSkillSeparators(skillsFolder).startsWith("/") ? "/" : "";
    const targetPath = `${prefix}${normalizedFolder}/${normalizedRelativePath}`;
    const expectedTargetPrefix = `${prefix}${normalizedFolder}/${skillId}/`;
    if (!targetPath.startsWith(expectedTargetPrefix)) return null;
    return targetPath;
}

function resolveExternalSkillRelativePath(skillId: string, path: string): string | null {
    if (!isSafeSkillId(skillId) || isUnsafeSkillPath(path)) return null;
    const normalized = normalizeSkillSeparators(path);
    if (!normalized || normalized.startsWith(`${skillId}/`)) return null;
    return `${skillId}/${normalized}`;
}

function normalizePatchTargetPath(skillId: string, fileName: string): string | null {
    if (!fileName || fileName === "/dev/null") return null;
    let normalized = normalizeSkillSeparators(fileName).replace(/^\/+/, "");
    if (normalized.startsWith("a/") || normalized.startsWith("b/")) normalized = normalized.slice(2);
    if (normalized.startsWith(`skills/${skillId}/`)) normalized = normalized.slice(`skills/${skillId}/`.length);
    else if (normalized.startsWith(`${skillId}/`)) normalized = normalized.slice(`${skillId}/`.length);
    return resolveExternalSkillRelativePath(skillId, normalized);
}

function isExternalSkillPluginCompatible(manifest: ExternalSkillManifest | null, pluginId: string, pluginVersion: string): boolean {
    if (!manifest) return true;
    const plugins = manifest.compatibility?.plugins;
    if (Array.isArray(plugins) && plugins.length > 0) {
        const entry = plugins.find(plugin => plugin?.id === pluginId);
        if (!entry) return false;
        const minComparison = entry.minVersion ? compareSkillVersions(pluginVersion, entry.minVersion) : 0;
        if (minComparison === null || minComparison < 0) return false;
        const maxComparison = entry.maxVersion ? compareSkillVersions(pluginVersion, entry.maxVersion) : 0;
        if (maxComparison === null || maxComparison > 0) return false;
        return true;
    }
    if (Array.isArray(manifest.compatiblePlugins) && manifest.compatiblePlugins.length > 0) {
        return manifest.compatiblePlugins.includes(pluginId);
    }
    return true;
}

function parseUnifiedDiffFileName(raw: string): string {
    return String(raw || "").split("\t")[0].trim();
}

interface UnifiedPatchHunk {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: string[];
}

interface UnifiedPatchFile {
    oldFileName: string;
    newFileName: string;
    hunks: UnifiedPatchHunk[];
}

function parseUnifiedDiff(text: string): UnifiedPatchFile[] {
    const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
    const patches: UnifiedPatchFile[] = [];
    let current: UnifiedPatchFile | null = null;
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (line.startsWith("diff --git ")) {
            current = {oldFileName: "", newFileName: "", hunks: []};
            patches.push(current);
            i++;
            continue;
        }
        if (line.startsWith("--- ")) {
            if (!current || current.hunks.length > 0 || (current.oldFileName && current.newFileName)) {
                current = {oldFileName: "", newFileName: "", hunks: []};
                patches.push(current);
            }
            current.oldFileName = parseUnifiedDiffFileName(line.slice(4));
            i++;
            continue;
        }
        if (line.startsWith("+++ ") && current) {
            current.newFileName = parseUnifiedDiffFileName(line.slice(4));
            i++;
            continue;
        }
        if (line.startsWith("@@ ") && current) {
            const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
            if (!match) throw new Error("无效的补丁块头");
            const hunk: UnifiedPatchHunk = {
                oldStart: Number.parseInt(match[1], 10),
                oldLines: match[2] !== undefined ? Number.parseInt(match[2], 10) : 1,
                newStart: Number.parseInt(match[3], 10),
                newLines: match[4] !== undefined ? Number.parseInt(match[4], 10) : 1,
                lines: [],
            };
            i++;
            let consumedOld = 0;
            let consumedNew = 0;
            while (i < lines.length) {
                if (consumedOld >= hunk.oldLines && consumedNew >= hunk.newLines) break;
                const l = lines[i];
                if (l.startsWith("\\ No newline")) {
                    i++;
                    continue;
                }
                if (l.startsWith(" ") || l.startsWith("+") || l.startsWith("-")) {
                    hunk.lines.push(l);
                    if (l[0] === " " || l[0] === "-") consumedOld++;
                    if (l[0] === " " || l[0] === "+") consumedNew++;
                    i++;
                    continue;
                }
                if (l === "") {
                    // 某些编辑器会吞掉空上下文行末尾空格，按上下文空行容错。
                    hunk.lines.push(" ");
                    consumedOld++;
                    consumedNew++;
                    i++;
                    continue;
                }
                throw new Error(`无效的补丁行: ${l}`);
            }
            if (hunk.lines.length === 0) throw new Error("补丁块为空");
            current.hunks.push(hunk);
            continue;
        }
        i++;
    }
    return patches.filter(p => p.hunks.length > 0 && (p.oldFileName || p.newFileName));
}

function applyUnifiedPatch(source: string, patch: UnifiedPatchFile): string | null {
    const hadCRLF = /\r\n/.test(source);
    const normalizedSource = source.replace(/\r\n/g, "\n");
    const lines = normalizedSource.split("\n");
    const out: string[] = [];
    let cursor = 0;
    let delta = 0;
    for (const hunk of patch.hunks) {
        const oldStart = hunk.oldStart > 0 ? hunk.oldStart - 1 : 0;
        const start = oldStart + delta;
        if (start < cursor || start > lines.length) return null;
        out.push(...lines.slice(cursor, start));
        cursor = start;
        let oldCount = 0;
        let newCount = 0;
        for (const rawLine of hunk.lines) {
            const tag = rawLine[0] || " ";
            const text = rawLine.slice(1);
            if (tag === " ") {
                if (lines[cursor] !== text) return null;
                out.push(text);
                cursor++;
                oldCount++;
                newCount++;
            } else if (tag === "-") {
                if (lines[cursor] !== text) return null;
                cursor++;
                oldCount++;
            } else if (tag === "+") {
                out.push(text);
                newCount++;
            }
        }
        if (oldCount !== hunk.oldLines || newCount !== hunk.newLines) return null;
        delta = out.length - cursor;
    }
    out.push(...lines.slice(cursor));
    let result = out.join("\n");
    if (hadCRLF) result = result.replace(/\n/g, "\r\n");
    return result;
}

function applyExternalHostPatches(skillId: string, files: ExternalSkillFile[], manifest: ExternalSkillManifest, pluginId: string): {files: ExternalSkillFile[]; error?: string} {
    const patchPaths = manifest.hostPatches?.[pluginId];
    if (!Array.isArray(patchPaths) || patchPaths.length === 0) return {files};
    const nextFiles = files.map(file => ({...file}));
    for (const patchPath of patchPaths) {
        const patchRelativePath = resolveExternalSkillRelativePath(skillId, String(patchPath || ""));
        if (!patchRelativePath) return {files, error: `unsafe patch path: ${patchPath}`};
        const patchFile = nextFiles.find(file => file.relativePath === patchRelativePath);
        if (!patchFile) return {files, error: `patch file not found: ${patchPath}`};
        let patches: UnifiedPatchFile[];
        try {
            patches = parseUnifiedDiff(patchFile.content);
        } catch (e) {
            return {files, error: `invalid patch file ${patchPath}: ${(e as Error)?.message || e}`};
        }
        if (patches.length === 0) return {files, error: `invalid patch file: ${patchPath}`};
        for (const patch of patches) {
            const fileName = patch.newFileName !== "/dev/null" ? patch.newFileName : patch.oldFileName;
            const targetRelativePath = normalizePatchTargetPath(skillId, fileName);
            if (!targetRelativePath) return {files, error: `unsafe patch target: ${fileName}`};
            const targetIndex = nextFiles.findIndex(file => file.relativePath === targetRelativePath);
            const source = targetIndex === -1 ? "" : nextFiles[targetIndex].content;
            const patchedContent = applyUnifiedPatch(source, patch);
            if (patchedContent === null) return {files, error: `failed to apply patch to ${targetRelativePath}`};
            if (patch.newFileName === "/dev/null") {
                if (targetIndex !== -1) nextFiles.splice(targetIndex, 1);
            } else if (targetIndex === -1) {
                nextFiles.push({relativePath: targetRelativePath, content: patchedContent});
            } else {
                nextFiles[targetIndex] = {...nextFiles[targetIndex], content: patchedContent};
            }
        }
    }
    return {files: nextFiles};
}

async function ensureExternalSkillFolder(path: string): Promise<void> {
    const norm = normalizeSkillSeparators(path).replace(/\/+$/, "");
    if (!norm) return;
    const absolute = norm.startsWith("/");
    const parts = norm.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
        const current = `${absolute ? "/" : ""}${parts.slice(0, i).join("/")}`;
        if (current === "/data") continue;
        await mkdir(current).catch(() => undefined);
    }
}

export async function listInstalledExternalSkills(skillsFolder = AGENT_SKILLS_FOLDER): Promise<InstalledExternalSkill[]> {
    const result: InstalledExternalSkill[] = [];
    let entries: Array<{name: string; isDir: boolean}> = [];
    try {
        entries = await readDir(skillsFolder);
    } catch {
        return result;
    }
    for (const ent of entries) {
        const id = String(ent?.name || "");
        if (!ent?.isDir || !isSafeSkillId(id)) continue;
        try {
            await readTextFile(`${skillsFolder}/${id}/SKILL.md`);
        } catch {
            continue;
        }
        const manifest = await readSkillManifest(id, skillsFolder);
        result.push({id, name: manifest?.name || id, version: manifest?.version ?? null});
    }
    result.sort((a, b) => a.id.localeCompare(b.id));
    return result;
}

async function readExternalSkillFileIfExists(path: string): Promise<string | null> {
    try {
        return await readTextFile(path);
    } catch {
        return null;
    }
}

export async function installExternalSkillFiles(
    files: ExternalSkillFile[],
    skillIds: string[] = [],
    pluginId = EXTERNAL_SKILL_HOST_PLUGIN_ID,
    pluginVersion = EXTERNAL_SKILL_HOST_VERSION,
    skillsFolder = AGENT_SKILLS_FOLDER,
): Promise<ExternalSkillInstallResult> {
    const grouped = new Map<string, ExternalSkillFile[]>();
    for (const file of files) {
        const relativePath = normalizeSkillSeparators(file.relativePath);
        const parts = relativePath.split("/").filter(Boolean);
        if (parts.length < 2) continue;
        const skillId = parts[0];
        if (!grouped.has(skillId)) grouped.set(skillId, []);
        grouped.get(skillId)!.push({...file, relativePath});
    }
    const requestedIds = skillIds.map(id => String(id || "").trim()).filter(Boolean);
    const targetIds = requestedIds.length > 0 ? requestedIds : Array.from(grouped.keys()).sort();
    const installed: string[] = [];
    const skipped: Array<{id: string; reason: string}> = [];
    let written = 0;
    await ensureExternalSkillFolder(skillsFolder);
    for (const skillId of targetIds) {
        if (!isSafeSkillId(skillId)) {
            skipped.push({id: skillId, reason: "invalid skill id"});
            continue;
        }
        const skillFiles = grouped.get(skillId);
        if (!skillFiles || skillFiles.length === 0) {
            skipped.push({id: skillId, reason: "not found"});
            continue;
        }
        if (!skillFiles.some(file => file.relativePath === `${skillId}/SKILL.md`)) {
            skipped.push({id: skillId, reason: "SKILL.md not found"});
            continue;
        }
        const manifestFile = skillFiles.find(file => file.relativePath === `${skillId}/manifest.json`);
        if (!manifestFile) {
            skipped.push({id: skillId, reason: "manifest.json required"});
            continue;
        }
        const sourceManifest = parseSkillManifest(manifestFile.content);
        if (!sourceManifest) {
            skipped.push({id: skillId, reason: "invalid manifest.json"});
            continue;
        }
        if (sourceManifest.id && sourceManifest.id !== skillId) {
            skipped.push({id: skillId, reason: `manifest id mismatch: ${sourceManifest.id}`});
            continue;
        }
        if (!isExternalSkillPluginCompatible(sourceManifest, pluginId, pluginVersion)) {
            skipped.push({id: skillId, reason: `not compatible with ${pluginId} ${pluginVersion}`});
            continue;
        }
        if (!sourceManifest.version || !parseSkillSemver(sourceManifest.version)) {
            skipped.push({id: skillId, reason: "missing or invalid manifest version"});
            continue;
        }
        const installedManifestText = await readExternalSkillFileIfExists(`${skillsFolder}/${skillId}/manifest.json`);
        const installedManifest = installedManifestText ? parseSkillManifest(installedManifestText) : null;
        if (installedManifest?.version) {
            const versionComparison = compareSkillVersions(sourceManifest.version, installedManifest.version);
            if (versionComparison === null) {
                skipped.push({id: skillId, reason: "invalid manifest version"});
                continue;
            }
            if (versionComparison <= 0) {
                skipped.push({id: skillId, reason: `installed version ${installedManifest.version} is current`});
                continue;
            }
        }
        const patched = applyExternalHostPatches(skillId, skillFiles, sourceManifest, pluginId);
        if (patched.error) {
            skipped.push({id: skillId, reason: patched.error});
            continue;
        }
        const filesToWrite: Array<{file: ExternalSkillFile; targetPath: string}> = [];
        for (const file of patched.files) {
            const targetPath = getSafeSkillTargetPath(skillId, file.relativePath, skillsFolder);
            if (!targetPath) {
                skipped.push({id: skillId, reason: `unsafe path: ${file.relativePath}`});
                filesToWrite.length = 0;
                break;
            }
            filesToWrite.push({file, targetPath});
        }
        if (filesToWrite.length === 0) continue;
        for (const {file, targetPath} of filesToWrite) {
            const parent = targetPath.slice(0, targetPath.lastIndexOf("/"));
            if (parent) await ensureExternalSkillFolder(parent);
            await writeFile(targetPath, file.content);
            written++;
        }
        installed.push(skillId);
    }
    return {skillCount: installed.length, fileCount: written, installed, skipped};
}

function parseGitHubRepo(input: string): {owner: string; repo: string} | null {
    const trimmed = String(input || "").trim().replace(/\.git$/, "").replace(/\/$/, "");
    const shorthand = trimmed.match(/^([^/\s]+)\/([^/\s]+)$/);
    if (shorthand) return {owner: shorthand[1], repo: shorthand[2]};
    try {
        const url = new URL(trimmed);
        if (url.hostname !== "github.com") return null;
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts.length < 2) return null;
        return {owner: parts[0], repo: parts[1]};
    } catch {
        return null;
    }
}

function isExternalSkillFilePath(path: string): boolean {
    return path.startsWith("skills/") && path.split("/").length >= 3;
}

function isExternalSkillManifestFilePath(path: string): boolean {
    return /^skills\/[^/]+\/manifest\.json$/.test(path);
}

async function readGitHubSkillFiles(repositoryUrl: string, accept: (path: string) => boolean, options: ExternalSkillSourceOptions = {}): Promise<ExternalSkillFile[]> {
    const repo = parseGitHubRepo(repositoryUrl);
    if (!repo) throw new Error(`无效的 GitHub 仓库：${repositoryUrl}`);
    const apiBase = String(options.apiBase || "https://api.github.com").replace(/\/+$/, "");
    const rawBase = String(options.rawBase || "https://raw.githubusercontent.com").replace(/\/+$/, "");
    const fetchImpl = options.fetchImpl || fetch.bind(globalThis);
    const headers = {Accept: "application/vnd.github+json"};
    const repoResponse = await fetchImpl(`${apiBase}/repos/${repo.owner}/${repo.repo}`, {headers});
    if (!repoResponse.ok) throw new Error(`拉取 GitHub 仓库失败：${repoResponse.status}`);
    const repoJson = await repoResponse.json() as any;
    const defaultBranch = repoJson?.default_branch || "main";
    const treeUrl = `${apiBase}/repos/${repo.owner}/${repo.repo}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`;
    const treeResponse = await fetchImpl(treeUrl, {headers});
    if (!treeResponse.ok) throw new Error(`拉取 GitHub 文件树失败：${treeResponse.status}`);
    const treeJson = await treeResponse.json() as any;
    if (!Array.isArray(treeJson?.tree)) throw new Error("GitHub 文件树响应缺少文件列表");
    if (treeJson.truncated) throw new Error("GitHub 文件树响应被截断，请使用更小的技能仓库");
    const filePaths = treeJson.tree
        .filter((item: any) => item?.type === "blob" && typeof item.path === "string")
        .map((item: any) => String(item.path))
        .filter(accept)
        .sort();
    const files: ExternalSkillFile[] = [];
    for (const filePath of filePaths) {
        const rawPath = filePath.split("/").map(encodeURIComponent).join("/");
        const rawUrl = `${rawBase}/${repo.owner}/${repo.repo}/${encodeURIComponent(defaultBranch)}/${rawPath}`;
        const rawResponse = await fetchImpl(rawUrl);
        if (!rawResponse.ok) throw new Error(`拉取 ${filePath} 失败：${rawResponse.status}`);
        files.push({
            relativePath: normalizeSkillSeparators(filePath.slice("skills/".length)),
            content: await rawResponse.text(),
        });
    }
    return files;
}

/** 轻量读取官方仓库的技能目录：只下载各技能的 manifest.json 并按兼容性与 semver 过滤。 */
export async function fetchExternalSkillCatalog(
    pluginId = EXTERNAL_SKILL_HOST_PLUGIN_ID,
    pluginVersion = EXTERNAL_SKILL_HOST_VERSION,
    options: ExternalSkillSourceOptions = {},
): Promise<ExternalSkillCatalogEntry[]> {
    const repo = options.repo || OFFICIAL_SKILLS_REPO;
    const files = await readGitHubSkillFiles(repo, isExternalSkillManifestFilePath, options);
    const entries: ExternalSkillCatalogEntry[] = [];
    for (const file of files) {
        const id = normalizeSkillSeparators(file.relativePath).split("/")[0];
        if (!isSafeSkillId(id)) continue;
        const manifest = parseSkillManifest(file.content);
        if (!manifest) continue;
        if (manifest.id && manifest.id !== id) continue;
        if (!manifest.version || !parseSkillSemver(manifest.version)) continue;
        if (!isExternalSkillPluginCompatible(manifest, pluginId, pluginVersion)) continue;
        entries.push({
            id,
            name: manifest.name || id,
            version: manifest.version,
            description: manifest.description || "",
        });
    }
    entries.sort((a, b) => a.id.localeCompare(b.id));
    return entries;
}

/** 从官方仓库下载并安装/更新指定技能；不删除源仓库已移除的旧文件。 */
export async function importExternalSkills(
    skillIds: string[] = [],
    pluginId = EXTERNAL_SKILL_HOST_PLUGIN_ID,
    pluginVersion = EXTERNAL_SKILL_HOST_VERSION,
    options: ExternalSkillSourceOptions = {},
): Promise<ExternalSkillInstallResult> {
    const repo = options.repo || OFFICIAL_SKILLS_REPO;
    const files = await readGitHubSkillFiles(repo, isExternalSkillFilePath, options);
    return installExternalSkillFiles(files, skillIds, pluginId, pluginVersion);
}