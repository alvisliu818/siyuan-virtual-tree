// OCR 的 Python 侧脚本源码：一次性 runner 与常驻 worker。
//
// 放在 TS 字符串里而不是单独的 .py 文件，是为了不依赖「插件目录里必须能找到
// 那个 .py」——运行时写到工作空间的 temp 目录即可，升级版本也一定是最新的。
// 写文件时必须带 BOM：Windows 下 Python 3 按本地代码页读源码，中文注释会报语法错。

/** 进程自愈：宿主（Electron 后台渲染进程）会给子进程继承 IDLE 优先级 + EcoQoS 节流。 */
const TUNE_SNIPPET = `
def _tune():
    try:
        import ctypes
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.GetCurrentProcess.restype = ctypes.c_void_p
        k.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint]
        k.SetPriorityClass.restype = ctypes.c_bool
        k.SetPriorityClass(ctypes.c_void_p(k.GetCurrentProcess()), 0x00000020)

        class _State(ctypes.Structure):
            _fields_ = [("Version", ctypes.c_uint), ("ControlMask", ctypes.c_uint), ("StateMask", ctypes.c_uint)]

        st = _State(1, 0x1, 0)  # 关闭“执行速度”节流（EcoQoS）
        k.SetProcessInformation(ctypes.c_void_p(k.GetCurrentProcess()), 4, ctypes.byref(st), ctypes.sizeof(st))
    except Exception:
        pass

_tune()
`;

/** 一次性识别：argv = 图片路径、档位；stdout 输出 `__SYOCR__{json}`。 */
export const OCR_ONE_SHOT_SOURCE = `# -*- coding: utf-8 -*-
# SiYuan Virtual Tree - OCR runner (RapidOCR + PP-OCRv6)
import sys, json, os, time
from rapidocr import RapidOCR, ModelType

def _log(msg):
    try:
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ocr-timing.log")
        with open(p, "a", encoding="utf-8") as f:
            f.write(time.strftime("%H:%M:%S ") + msg + "\\n")
    except Exception:
        pass
${TUNE_SNIPPET}
img = sys.argv[1]
tier = sys.argv[2] if len(sys.argv) > 2 else "small"
_log("start tier=%s pid=%s cpu=%s" % (tier, os.getpid(), os.cpu_count()))
params = {"Global.log_level": "error"}
if tier == "medium":
    params["Det.model_type"] = ModelType.MEDIUM
    params["Rec.model_type"] = ModelType.MEDIUM

t0 = time.time()
engine = RapidOCR(params=params)
_log("engine %.2fs" % (time.time() - t0))
t1 = time.time()
res = engine(img)
_log("infer %.2fs" % (time.time() - t1))
payload = {
    "txts": list(res.txts or []),
    "scores": [float(s) for s in (res.scores or [])],
}
print("__SYOCR__" + json.dumps(payload, ensure_ascii=False))
`;

/** 常驻识别：stdin 逐行读请求，stdout 回 `__SYFE_OCR__{json}`；按档位缓存引擎。 */
export const OCR_WORKER_SOURCE = `# -*- coding: utf-8 -*-
# SiYuan Virtual Tree - OCR worker (RapidOCR + PP-OCRv6, warm)
# 协议：启动后先打印 __SYFE_READY__；
#       每行输入 {"id":..,"path":..,"model":"small|medium"}，
#       每行输出 __SYFE_OCR__{"id":..,"ok":true,"txts":[..],"scores":[..],"ms":..}
import sys, json, time
from rapidocr import RapidOCR, ModelType
${TUNE_SNIPPET}
ENGINES = {}

def get_engine(tier):
    if tier in ENGINES:
        return ENGINES[tier]
    params = {"Global.log_level": "error"}
    if tier == "medium":
        params["Det.model_type"] = ModelType.MEDIUM
        params["Rec.model_type"] = ModelType.MEDIUM
    t0 = time.time()
    ENGINES[tier] = RapidOCR(params=params)
    sys.stderr.write("engine %s %.1fs\\n" % (tier, time.time() - t0))
    sys.stderr.flush()
    return ENGINES[tier]

sys.stdout.write("__SYFE_READY__\\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception:
        continue
    if req.get("op") == "quit":
        break
    rid = req.get("id")
    tier = req.get("model") or "small"
    t0 = time.time()
    try:
        res = get_engine(tier)(req.get("path"))
        out = {
            "id": rid,
            "ok": True,
            "txts": list(res.txts or []),
            "scores": [float(s) for s in (res.scores or [])],
            "ms": int((time.time() - t0) * 1000),
        }
    except Exception as e:
        out = {"id": rid, "ok": False, "error": "%s: %s" % (type(e).__name__, e)}
    sys.stdout.write("__SYFE_OCR__" + json.dumps(out, ensure_ascii=False) + "\\n")
    sys.stdout.flush()
`;
