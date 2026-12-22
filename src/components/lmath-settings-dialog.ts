// LMath 设置面板：接入参考 modules/lmath host-obsidian/ajustes.ts 的偏好项。
import {Dialog, showMessage} from "siyuan";
import {saveConfig} from "../utils/config";
import {
    DEFAULT_LMATH_RUNTIME_SETTINGS,
    LMATH_ANGLE_UNITS,
    LMATH_LANGUAGES,
    normalizeLmathRuntimeSettings,
    resolveLmathRuntimeSettings,
    type LmathAngleUnit,
    type LmathLanguage,
} from "../utils/lmath-settings";

const UNIT_LABELS: Record<LmathAngleUnit, string> = {
    degrees: "角度 degrees（°）",
    radians: "弧度 radians（π 形式）",
    gradians: "百分度 gradians（grad）",
};

const LANG_LABELS: Record<LmathLanguage, string> = {
    zh: "简体中文",
    en: "English",
    es: "Español",
    pt: "Português",
    de: "Deutsch",
};

export function openLmathSettingsDialog(plugin: any): void {
    const dialog = new Dialog({
        title: "LMath 图块设置",
        width: "620px",
        height: "560px",
        content: `<div class="b3-dialog__content syfe-lmath-settings">
            <div class="syfe-lmath-settings__hint">
                LMath 图块（<code>_graph</code> / <code>_system</code> / <code>_derivate</code> / <code>_integral</code> / <code>_trig</code> / <code>_vector</code>）
                的显示与交互偏好。保存后当前已打开的编辑器会立即刷新。
            </div>
            <div class="syfe-lmath-settings__grid">
                <label class="syfe-lmath-settings__row">
                    <span><input type="checkbox" data-role="auto-solve" /> 自动解出 <code>y=f(x)</code>（隐式方程/方程组）</span>
                    <small>对圆、椭圆、抛物线、线性方程等自动改写为显式分支并绘制；无法求解时保留隐式曲线。</small>
                </label>
                <label class="syfe-lmath-settings__row">
                    <span><input type="checkbox" data-role="show-points" /> 显示显著点标记（根 / 极值 / 截距 / 交点）</span>
                    <small>关闭后隐藏根、顶点、y 轴截距与方程组交点标记；方程组文字解仍保留。</small>
                </label>
                <label class="syfe-lmath-settings__row">
                    <span><input type="checkbox" data-role="auto-frame" /> 自动取景（首次绘制与重置时适应曲线范围）</span>
                    <small>把显式函数/参数/极坐标曲线收入视野并保留原点；纯隐式曲线仍使用原点视图。</small>
                </label>
                <label class="syfe-lmath-settings__row">
                    <span><input type="checkbox" data-role="snap-angles" /> 单位圆拖动吸附到 15° 整数倍</span>
                    <small>拖动单位圆上的点位时靠近 15° 倍数自动吸附，显示精确值；不会改写笔记源内容。</small>
                </label>
                <label class="syfe-lmath-settings__row">
                    <span>角度显示单位</span>
                    <select class="b3-select" data-role="angle-unit">
                        ${LMATH_ANGLE_UNITS.map(u => `<option value="${u}">${UNIT_LABELS[u]}</option>`).join("")}
                    </select>
                    <small>输入角度始终按弧度解析；此选项只影响图例与拖动后的显示（参考 unidadAngulo）。</small>
                </label>
                <label class="syfe-lmath-settings__row">
                    <span>图块界面语言</span>
                    <select class="b3-select" data-role="language">
                        ${LMATH_LANGUAGES.map(l => `<option value="${l}">${LANG_LABELS[l]}</option>`).join("")}
                    </select>
                    <small>影响图块标题、提示、图例与错误提示（参考 idioma）。</small>
                </label>
            </div>
            <div class="syfe-lmath-settings__actions">
                <button class="b3-button b3-button--outline" data-act="defaults">填入默认值</button>
                <button class="b3-button" data-act="save">保存并刷新</button>
                <span class="syfe-lmath-settings__status" data-role="status"></span>
            </div>
            <div class="syfe-lmath-settings__note">
                当前版本默认保留思源既有显示：中文、角度、显著点开启；其余与参考默认一致（自动取景与吸附开启、自动解出关闭）。
            </div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const autoSolveEl = q<HTMLInputElement>('[data-role="auto-solve"]');
    const showPointsEl = q<HTMLInputElement>('[data-role="show-points"]');
    const autoFrameEl = q<HTMLInputElement>('[data-role="auto-frame"]');
    const snapEl = q<HTMLInputElement>('[data-role="snap-angles"]');
    const unitEl = q<HTMLSelectElement>('[data-role="angle-unit"]');
    const langEl = q<HTMLSelectElement>('[data-role="language"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');

    const fill = (settings: ReturnType<typeof normalizeLmathRuntimeSettings>) => {
        autoSolveEl.checked = settings.autoSolve;
        showPointsEl.checked = settings.showNotablePoints;
        autoFrameEl.checked = settings.autoFrame;
        snapEl.checked = settings.snapAngles;
        unitEl.value = settings.angleUnit;
        langEl.value = settings.language;
    };
    fill(resolveLmathRuntimeSettings(plugin?.config));

    q<HTMLButtonElement>('[data-act="defaults"]').addEventListener("click", () => {
        fill(DEFAULT_LMATH_RUNTIME_SETTINGS);
        statusEl.textContent = "已填入默认值，点击「保存并刷新」生效";
    });
    q<HTMLButtonElement>('[data-act="save"]').addEventListener("click", async () => {
        try {
            if (!plugin.config) plugin.config = {};
            plugin.config.lmathAutoSolve = autoSolveEl.checked;
            plugin.config.lmathShowNotablePoints = showPointsEl.checked;
            plugin.config.lmathAutoFrame = autoFrameEl.checked;
            plugin.config.lmathSnapAngles = snapEl.checked;
            plugin.config.lmathAngleUnit = normalizeLmathRuntimeSettings({lmathAngleUnit: unitEl.value}).angleUnit;
            plugin.config.lmathLanguage = normalizeLmathRuntimeSettings({lmathLanguage: langEl.value}).language;
            const normalized = resolveLmathRuntimeSettings(plugin.config);
            frameworkAssign(plugin.config, normalized);
            await saveConfig(plugin, plugin.config);
            window.dispatchEvent(new CustomEvent("syfe:lmath-refresh"));
            statusEl.textContent = `已保存并刷新：自动解出 ${normalized.autoSolve ? "开" : "关"}，显著点 ${normalized.showNotablePoints ? "开" : "关"}，自动取景 ${normalized.autoFrame ? "开" : "关"}，单位 ${normalized.angleUnit}，语言 ${normalized.language}`;
            showMessage("LMath 设置已保存", 2000);
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
        }
    });
}

function frameworkAssign(config: Record<string, any>, s: ReturnType<typeof normalizeLmathRuntimeSettings>): void {
    config.lmathAutoSolve = s.autoSolve;
    config.lmathShowNotablePoints = s.showNotablePoints;
    config.lmathAutoFrame = s.autoFrame;
    config.lmathAngleUnit = s.angleUnit;
    config.lmathSnapAngles = s.snapAngles;
    config.lmathLanguage = s.language;
}