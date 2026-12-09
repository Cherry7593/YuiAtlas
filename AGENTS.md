# YuiAtlas 开发规范

本仓库继承上级总规范 [`../AGENTS.md`](../AGENTS.md)，对外以 **MIT** 协议开源，署名 **Chryui**（`193886991+Cherry7593@users.noreply.github.com`）。

## 架构定位
- **单 Jar 主插件（A）**：`core/`（纯 JVM，零 Bukkit/Paper 依赖）+ `plugin/`（Paper/Folia 26.2+ 单 Jar，内嵌 `core` 与静态前端资源）+ `web/`（零重框架 WebGPU/WebGL2 + Worker 池渲染器）。
- **可选 Rust 附属加速包（B）**：未来位于 `addons/rust/`，与 `core/` 严格共享 `docs/vmap-spec-v1.md` 开放二进制容器规范。

## 关键红线
1. **模块纯度**：`:core` 严禁引入任何 `org.bukkit.*`、`io.papermc.*` 或 Paper/NMS 依赖，保证算法可独立测试且规范与未来 Rust 附属 100% 字节级对齐。
2. **Folia 线程安全零基线**：`:plugin` 必须保持 `folia-supported: true`，严禁调用 `.getScheduler()`，所有 IO 与压缩提取在后台线程池执行。
3. **MC 26.x / 1.21+ 存档兼容**：Anvil `block_states.palette` 必须同时兼容旧版 `{ Name, Properties }` 与新版异构小写 `{ id, properties }` / `{ "": "minecraft:..." }` / 纯字符串默认简写；`packed_ice` 与 `blue_ice` 为完全不透明实心块，`bubble_column` 当空气处理。
4. **本地验证**：
```bash
./gradlew test build
```
