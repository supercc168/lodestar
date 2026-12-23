# macOS 宿主机 Blender 并发 Wired 内存防爆经验（实证 Memo）

> 配套可安装示例：[`examples/macos-blender-guard/`](examples/macos-blender-guard/)

## 1. 结论摘要

**症状**：Apple Silicon（尤其是 16 GiB 统一内存）macOS 宿主机在多会话 Agent 并发执行期间突然黑屏硬重启。重启后在 `/Library/Logs/DiagnosticReports/panic-full-*.panic` 与 `ResetCounter-*.diag` 中出现：

```text
panic(cpu 0 caller ...): watchdog timeout: no checkins from watchdogd in 90 seconds
Boot faults: wdog,reset_in_1
```

**根因**：这不是正常关机、系统更新或 Swap 不足，而是 **后台 `Blender -b` 并发耗尽了 Apple Silicon 的不可换页锁定物理内存（Wired Memory）**：

1. 多个 Agent 会话或单个多线程批处理脚本同时拉起后台 `Blender -b`（Cycles Metal GPU 渲染 + OpenImageDenoise GPU/ANE 降噪）。
2. 在统一内存架构下，Metal GPU 与 Neural Engine（`AppleH16ANEInterface`）分配的显存及硬件 DMA 缓冲属于 **Wired 物理内存，不能换出到磁盘 Swap**。
3. 实测双开高分辨率大场景时，仅两个 `Blender` 进程即可占去十余 GiB 驻留内存，将整机 `wired` 顶至 **~15 GiB（占 16 GiB 物理内存 93% 以上）**；即使 Swap 文件充足且远未耗尽，全机可分页内存（`active` / `inactive` / `free`）也被挤压到仅剩数 MB。
4. 数百个用户态线程同时卡在内核缺页异常（Page Fault）路径争抢物理页，最终连 `WindowServer` 和 `watchdogd` 都无法按时调度喂狗，连续 90 秒无心跳后触发硬件看门狗 Kernel Panic 硬重启。

**修法**：在宿主机部署设备级透明守护层 `blender-guard`，从 `/Applications/Blender.app/Contents/MacOS/Blender` 入口层拦截所有后台 `Blender -b` 调用，强制执行**全局并发排队、启动前 Wired 水位门控、默认 CPU 线程与优先级限制、运行时物理足迹熔断**。

## 2. 为什么常规限流手段拦不住

| 常规手段 | 为什么不够 |
|----------|------------|
| 只改 `~/.local/bin/blender` 封装脚本 | 许多渲染与烘焙脚本直接硬编码 `/Applications/Blender.app/Contents/MacOS/Blender`，会完全绕过 `PATH` |
| 放钩子到 Blender 用户 `scripts/startup/` | 后台批处理普遍携带 `--factory-startup`，会直接跳过用户启动脚本；且进进程后再排队仍会先加载二进制与动态库 |
| 对 `Blender.app` 执行 `codesign --deep -f -s -` 重签 | 会抹掉官方二进制的 Developer ID 签名以及 `com.apple.security.cs.allow-jit` / `allow-unsigned-executable-memory` 等 Entitlements，可能破坏 Cycles JIT 或导致 LaunchServices 拒绝启动 |
| 在 `Blender.app` 内将主程序原地改名为 `Blender.real` | 官方 Hardened Runtime + Developer ID 二进制内嵌的 `CodeDirectory` 绑定了 `Info.plist`（`CFBundleExecutable = Blender`）；`rename` 初期仅因命中内核 `vnode` 已缓存的 `cs_blob` 看似能跑，一旦 `vnode` 被回收或机器重启，`amfid` 冷启动重验会因文件名不匹配 `CFBundleExecutable` 报 `OSStatus -67030`（`invalid Info.plist`）并直接 `SIGKILL`（`137`），同时外层 Bundle 校验报 `OSStatus -67056` |
| 并发超限时直接报错退出 | 会让使用线程池的批处理脚本（例如默认 `-j 2` 的出图工具）直接失败，而非平滑完成 |
| 只看 RSS 或依赖系统 Swap | Metal/ANE 显存缓冲是 Wired 不可换页内存，Swap 救不了；且应以内核 `ri_phys_footprint` 衡量真实物理压力 |

## 3. 守护链路设计（`blender-guard`）

```text
任意调用方（PATH blender / 硬编码 /Applications/Blender.app/Contents/MacOS/Blender / open -a Blender）
   │
   ▼
/Applications/Blender.app   (合规薄壳转发包：CFBundleIdentifier = local.blender-guard.shim，整包 ad-hoc 封签)
   └─ Contents/MacOS/Blender   (原生 arm64 C 薄跳板)
         │  execv("$HOME/.local/bin/blender-guard", argv)
         ▼
~/.local/bin/blender-guard   (macOS 自带 /usr/bin/python3，零第三方依赖)
   ├─ --version / --help（无渲染/脚本参数）──▶ 直通隔离官方包（零排队）
   ├─ GUI 启动（不含 -b / --background）────▶ 记录日志后直通隔离官方包
   └─ 后台批处理（-b / --background）
        ├─ 1. fcntl.flock 槽位锁排队（默认 max_concurrent_background = 1）
        ├─ 2. host_statistics64 启动前 Wired 水位门控（等待回落或超时放行）
        ├─ 3. 未显式传 -t / --threads 时注入 -t 8，并施加 nice +5
        └─ 4. 启动 ~/.local/share/blender-guard/Blender.app/Contents/MacOS/Blender
              （整包一字节不动，保留官方 Developer ID、Notarization 与全部 Entitlements）
              每 1.5s 巡检熔断：
                ├─ ri_phys_footprint > max_process_footprint_gib  ──▶ SIGTERM/SIGKILL (rc=137)
                └─ system_wired > emergency_system_wired_gib
                   且 ri_phys_footprint >= emergency_min_proc_footprint_gib ──▶ SIGTERM/SIGKILL (rc=137)
```

### 关键实现细节

1. **整包无损隔离 + 合规薄壳转发（彻底保留官方签名）**：
   - 将原版官方 `Blender.app` **整包一字节不动**移至 `~/.local/share/blender-guard/Blender.app`（`Contents/MacOS/Blender` 保持原名、`Info.plist` 与 `_CodeSignature/CodeResources` 完好匹配），因此冷启动、内核 `vnode` 回收或系统重启后均永久保持 `OSStatus 0`、Notarized Developer ID 与全部 JIT Entitlements。
   - 若从旧版原地改名布局迁移，`--guard-install` 会通过字节复制将主程序还原为新 APFS inode（清除旧 `vnode` 缓存状态），再完成整包隔离迁移。
   - 在 `/Applications/Blender.app` 构建自洽的最小转发 `.app` Bundle：独立 `CFBundleIdentifier`（`local.blender-guard.shim`）、同步版本号与图标资源、编译原生 `arm64` C 薄跳板至 `Contents/MacOS/Blender`，并在 `.app` 临时目录内对**整个转发包**执行 `codesign -f -s -` 封签及 `codesign --verify --deep --strict` 校验（严禁对官方包 `--deep` 重签）。
   - 薄跳板在 `~/.local/bin/blender-guard` 缺失或不可执行时回退直通 `~/.local/share/blender-guard/Blender.app/Contents/MacOS/Blender`。
2. **防升级覆盖递归**：
   - 用户直接用新版官方 `Blender.app` 覆盖 `/Applications/Blender.app` 后，`blender-guard` 启动时若发现 `/Applications/Blender.app/Contents/MacOS/Blender` 大于 10 MB，会直接透传该新版二进制并写日志提示重跑 `blender-guard --guard-install`，不会递归调用自己；重跑 `--guard-install` 会先验签新版官方包，再原子切换隔离目录并重建转发壳。
3. **无死锁并发排队与零输出污染**：
   - 槽位锁采用 `fcntl.flock` 锁定 `~/.cache/blender-guard/locks/slot_N.lock`（不 unlink 锁文件以保证 inode 稳定）。进程正常结束、崩溃或被 `SIGKILL` 后由内核自动释放锁，不会留下僵尸锁。
   - 所有排队、启动、结束日志仅写入 `~/.cache/blender-guard/guard.log`（超过 5 MB 自动轮转），正常运行时**绝不向 `stdout` / `stderr` 打印任何额外字符**，避免破坏上游脚本的日志解析；仅在触发内存熔断或排队超时时向 `stderr` 输出诊断信息。
4. **内核级零子进程内存采样**：
   - 使用 `ctypes` 直接调用 `/usr/lib/libSystem.B.dylib` 中的 `host_statistics64`（`HOST_VM_INFO64 = 4`）与 `proc_pid_rusage`（`RUSAGE_INFO_V4 = 4`），每次采样微秒级、零 fork 开销，可准确获取包含 Metal/IOKit/ANE 分配在内的 `ri_phys_footprint`。
5. **严格遵守 `--` 参数分隔符**：
   - 仅扫描首个 `--` 之前的 Blender 选项判断 `-b`/`--background`、`-v`/`--version` 及 `-t`/`--threads`，避免被用户 Python 脚本的自定义参数误导。

## 4. 不同内存规格宿主机的阈值参考

配置文件位于 `~/.config/blender-guard/config.json`，每次启动实时读取，无需重启服务：

| 配置项 | 16 GiB 宿主机（默认） | 32 GiB+ 宿主机参考 | 说明 |
|--------|----------------------|-------------------|------|
| `max_concurrent_background` | `1` | `2` | 同时运行的后台 `Blender -b` 槽位数 |
| `default_background_threads` | `8` | `8`–`12` | 未显式传 `-t` 时注入的线程上限，给系统保留响应核心 |
| `nice_increment` | `5` | `5` | 后台渲染降低 CPU 调度优先级 |
| `prelaunch_max_system_wired_gib` | `11.5` | `22.0` | 启动前若整机 Wired 达到此值先等待回落（默认最多 120s） |
| `max_process_footprint_gib` | `11.5` | `16.0` | 单进程物理足迹熔断上限（返回 `137`） |
| `emergency_system_wired_gib` | `13.6` | `26.0` | 整机 Wired 紧急红线（仅终止足迹达标的 Blender） |
| `emergency_min_proc_footprint_gib` | `2.5` | `4.0` | 紧急红线触发时保护小型任务不被误杀的最小足迹门槛 |

### 适用边界与注意事项

- **不要**在 16 GiB 宿主机上通过 `BLENDER_GUARD_BYPASS=1` 并发跑多个重度 Cycles Metal 渲染；单个超重场景若本身就需要超过 11.5 GiB，优先降低贴图上限（`texture_limit_render`）、分辨率或采样数，而不是盲目抬高熔断阈值。
- **升级 `Blender.app` 后**：需重跑 `blender-guard --guard-install` 重新挂载跳板（或运行示例目录中的 `./install.sh --check` 核对状态）。
- **GUI 会话保护**：不带 `-b` / `--background` 的交互式打开直接放行，既不占后台队列也不受强杀看门狗影响。
- **异常排查**：机器再次无故重启时，先查 `sysctl kern.boottime`、`last -10 reboot shutdown` 和 `/Library/Logs/DiagnosticReports/panic-full-*.panic` 中 `memoryPages.wired` 与 `processByPid` 的驻留内存分布。

## 5. 可复现验证

完整安装与验证命令见 [`examples/macos-blender-guard/README.md`](examples/macos-blender-guard/README.md)，核心核验项包括：

1. **双包签名与 LaunchServices**：
   - `codesign --verify --deep --strict ~/.local/share/blender-guard/Blender.app` 与 `spctl -a -vv ~/.local/share/blender-guard/Blender.app` 通过（保留官方 Notarized Developer ID）。
   - `codesign --verify --deep --strict /Applications/Blender.app` 通过（转发壳 Bundle 封签自洽）。
   - 直接运行隔离官方二进制、`/Applications/Blender.app/Contents/MacOS/Blender`、`~/.local/bin/blender` 及 `open -W -g -n -a /Applications/Blender.app --args -b --version` 均返回 `0`。
2. **线程限制**：不传 `-t` 时 `bpy.context.scene.render.threads_mode == 'FIXED'` 且值为 `default_background_threads`；显式传 `-t 4` 时不被覆盖。
3. **串行排队**：同时拉起 3 个 `1.5s` 的后台任务，全部 `rc=0`、无额外 stderr 输出，且 `[start, end]` 时间区间互不重叠。
4. **熔断演练**：设置 `BLENDER_GUARD_MAX_MEM_GIB=0.05` 并分配 200 MiB，进程应在约 1.5~3s 内被主动终止，返回码 `137`，无残留官方 Blender 进程。
