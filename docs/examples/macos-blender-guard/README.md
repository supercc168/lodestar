# macos-blender-guard

在 Apple Silicon macOS 宿主机（尤其是 16 GiB 统一内存机型）上为 `Blender -b` 后台渲染加一层设备级透明守护：自动串行排队、限制默认线程数、门控启动前 Wired 内存水位，并在失控时主动熔断，防止多会话并发锁死物理内存触发 `watchdogd` Kernel Panic 重启。

背景、根因分析与设计取舍见 [`../../macos-blender-memory-guard.md`](../../macos-blender-memory-guard.md)。

## 文件

| 文件 | 作用 |
|------|------|
| `blender-guard` | 核心守护与管理脚本（兼容 macOS 自带 Python 3.9，零第三方依赖），负责将官方 `Blender.app` 整包隔离至 `~/.local/share/blender-guard/Blender.app`、构建并封签 `/Applications/Blender.app` 合规转发壳，并通过 `ctypes` 调用 `host_statistics64` / `proc_pid_rusage` 监控内存、`fcntl.flock` 管理并发槽位 |
| `shim.c` | 原生 arm64 Mach-O 薄跳板源码，按 `$HOME` 动态定位 `~/.local/bin/blender-guard` 后 `execv`，缺失时回退到 `~/.local/share/blender-guard/Blender.app/Contents/MacOS/Blender` |
| `config.json` | 16 GiB 统一内存宿主机的默认阈值配置模板 |
| `install.sh` | 幂等安装、只读自检（`--check`）与卸载还原（`--uninstall`）脚本 |

## 安装、自检与卸载

```bash
# 安装（首次会复制默认 config.json；已存在时保留用户配置）
./install.sh

# 只读自检（检查状态、隔离官方包与转发壳的严格签名校验及版本透传）
./install.sh --check

# 卸载并将 ~/.local/share/blender-guard/Blender.app 完整还原回 /Applications/Blender.app
./install.sh --uninstall
```

升级 `Blender.app` 后若官方包覆盖了 `/Applications/Blender.app`，直接重跑：

```bash
blender-guard --guard-install
```

## 常用管理命令

```bash
blender-guard --guard-status   # 查看阈值、跳板状态、整机内存与槽位占用
blender-guard --guard-log      # 查看 ~/.cache/blender-guard/guard.log 最后 40 行
```

## 环境变量覆盖

| 变量 | 作用 |
|------|------|
| `BLENDER_GUARD_MAX_JOBS` | 单次覆盖 `max_concurrent_background`（最小为 `1`） |
| `BLENDER_GUARD_MAX_MEM_GIB` | 单次覆盖 `max_process_footprint_gib` |
| `BLENDER_GUARD_THREADS` | 单次覆盖 `default_background_threads` |
| `BLENDER_GUARD_BYPASS` | 设为 `1` 时跳过守护直通 `~/.local/share/blender-guard/Blender.app/Contents/MacOS/Blender`（16 GiB 宿主机切勿用于并发重渲染） |

## 可复现验证

```bash
# 1. 双包严格签名、公证与 LaunchServices 兼容
codesign --verify --deep --strict "$HOME/.local/share/blender-guard/Blender.app"
codesign -dvvv "$HOME/.local/share/blender-guard/Blender.app/Contents/MacOS/Blender" 2>&1 | grep "Authority=Developer ID"
spctl -a -vv "$HOME/.local/share/blender-guard/Blender.app"
codesign --verify --deep --strict /Applications/Blender.app
open -W -g -n -a /Applications/Blender.app --args -b --version

# 2. 默认线程上限与显式参数覆盖
/Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup \
  --python-expr "import bpy; print('T:', bpy.context.scene.render.threads_mode, bpy.context.scene.render.threads)"
/Applications/Blender.app/Contents/MacOS/Blender -b -t 4 --factory-startup \
  --python-expr "import bpy; print('T:', bpy.context.scene.render.threads_mode, bpy.context.scene.render.threads)"

# 3. 并发串行排队（3 个 1.5s 任务应互不重叠且无额外 stderr）
/usr/bin/python3 -c '
import re, subprocess, time
from concurrent.futures import ThreadPoolExecutor
def run(_):
    p = subprocess.run(["/Applications/Blender.app/Contents/MacOS/Blender", "-b", "--factory-startup",
        "--python-expr", "import time; print(\"SPAN\", time.time(), flush=True); time.sleep(1.5); print(\"END\", time.time(), flush=True)"],
        capture_output=True, text=True)
    assert p.returncode == 0 and p.stderr == "", (p.returncode, p.stderr)
    return p.returncode, float(re.search(r"SPAN ([0-9.]+)", p.stdout).group(1)), float(re.search(r"END ([0-9.]+)", p.stdout).group(1))
with ThreadPoolExecutor(3) as ex:
    rows = sorted(ex.map(run, range(3)), key=lambda r: r[1])
assert all(a[2] <= b[1] for a, b in zip(rows, rows[1:]))
print("QUEUE PASS", rows)
'

# 4. 内存超限熔断演练（应约 1.5~3s 被杀，返回码 137）
BLENDER_GUARD_MAX_MEM_GIB=0.05 /Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup \
  --python-expr "import time; a = bytearray(200*1024*1024); time.sleep(10)" ; echo "RC=$?"
```
