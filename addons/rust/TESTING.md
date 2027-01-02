# 离线扫图与验收

在仓库的 `addons/rust/` 下执行：

```sh
cargo build --release --locked
target/release/yuiatlas-scan scan --world-dir /data/world --dimension overworld \
  --out-dir /data/maps/overworld --threads 4 --zstd-level 3 --incremental --json
target/release/yuiatlas-scan verify --dir /data/maps/overworld --json
```

输入必须是停服存档或静止快照；**每个维度使用单独的输出目录，不要和运行中的 Kotlin 插件共用写目录**。`scan.lock` 只协调 Rust 写者。`verify` 只读，应在发布结束后运行。扫描和校验不需要 Java、Python 或 Minecraft 服务端。

- `--world-dir` 可指向 `.mca` 目录、维度目录或世界根。支持 `region`、`DIM-1/region`、`DIM1/region` 及 `dimensions/minecraft/{overworld,the_nether,the_end}/region`。自定义布局请直接传 `.mca` 目录。
- `--min-region=-1,0 --max-region=1,2` 限制的是 **Anvil 区域坐标**，两端均包含。即使有范围限制，也从范围外读取一圈邻接区块；缺失或未生成的邻块按空气处理。
- `--threads` 默认取可用 CPU 数，最多 32；显式指定支持 `1..=256`。`--mem-budget-mb` 的单位是 MiB，默认 `300`，接受 `128..=65536`。例如大机器可从 `--threads 48 --mem-budget-mb 4096 --zstd-level 19` 开始，在离线快照上测实际吞吐和峰值内存。
- 每次只发布一个 `8×8` Region 分片。预算 300 MiB 时保留 112 MiB 的区块缓存目标和 96 MiB 的任务预算，按单 Region 扫描；预算 4096 MiB 时两者约为 1529 MiB 和 1614 MiB。预算至少 600 MiB 且线程数大于 8 时，同一分片内的多个 Region 共用读取、提取和压缩批次。相邻超区块的重叠区块只解码一次（同一窗口内）；全局调色板编号和帧写入顺序不随并发度改变。
- 预算是**工作集目标，不是 RSS 硬上限**：窗口按观测到的区块大小调整，提取和压缩按任务估重分批；单个超大任务仍须执行。还需给解码缓冲区、线程、分配器和随存档增长的索引/调色板留余量。
- `--incremental` 按 `.mca` 和外部 `.mcc` 的大小、修改时间及邻区依赖跳过未变化区域。范围内已消失的区域会移除旧帧，调色板 ID 不回收。升级提取规则、调整压缩等级，或改内容时保留了时间和大小，都需去掉 `--incremental` 强制重扫。
- 先原子发布全局调色板，再发布分片，最后更新 `scan.<sx>.<sz>.json`。崩溃后用同一输入路径和 `--incremental` 续跑：清单与文件头不匹配就重读分片目录。清单和锁文件不是 VMAP 格式的一部分，不必分发给读者。新文件权限跟随 umask；覆盖时保留旧文件的 Unix 权限位（不含属主和 ACL），`chmod` 一次即可长期生效。损坏区块会报错，**不会用空气覆盖旧分片**；修好输入后续跑，已成功提交的分片不用重扫。
- `--json` 在标准输出写一行摘要；错误退出码非零。`scan` 的 `superchunks_written` / `shards_written` 只统计本次发布，`verify` 的 `superchunks` / `shards` 是整个目录的总数。

## 复现验收

```sh
cargo test --locked                           # CLI 测试生成存档时需要 python3（标准库）
cargo clippy --locked --all-targets -- -D warnings
tests/interop/run_interop.sh --strict-delete --isolate-build   # 另需仓库的 Gradle wrapper、JDK 25
```

`tests/fixtures/gen_world.py` 生成含负坐标、跨区和跨分片边界、不同 Anvil 压缩格式的合成存档；`hall` 阶段另生成方块实体解压后超过 64 MiB 的区块（读盘时只保留地图字段，保留量上限 64 MiB，单区块解压总量上限 1 GiB，两端一致）。互操作脚本在临时目录扫描并通过 Gradle 运行 Kotlin `RegionReader` / `SurfaceExtractor` 作为独立参照，再用 `ShardedVmapStore` 和每个分片的 `VmapReader` 实读 Rust 输出。比对 LOD0 的位置、状态、光照、64 项群系和四级高度网格，检查埋藏状态与调色板前缀，并逐帧对照 Kotlin 重编码后的**未压缩字节**。压缩级别、合法的调色板扩展历史、发布时间不要求整文件哈希相同。

验收还覆盖未更改时零重写、邻区修改和删除、坏输入不破坏旧数据、强制终止后恢复、损坏帧拒绝。成功时临时目录自动清理，失败时保留诊断报告。以上是合成存档正确性验收，不是多 TB 实盘吞吐基准。

### 单分片多 Region 吞吐对照（macOS / Linux）

```sh
# 在 addons/rust/ 下；若已保留改动前的 release 二进制，可一起测原版：
# export YUIATLAS_BENCH_BASELINE_BIN="$PWD/target/scanner-before"
cargo test --release --locked --test cli_scan bench_cross_region_pipeline -- --ignored --nocapture
```

夹具在同一分片放 24 个 Region、96 个含随机方块与光照的超区块，固定 16 线程、Zstd-19。每种设置交错跑三次到空输出目录；计时不含夹具生成或 `verify`，包含进程启动和原子发布。`wall` 是用时，`peak` 是扫描进程峰值 RSS，`avg_cores` 是进程 CPU 时间除以用时。首轮同时比较各档输出（包括可选原版）：调色板、归一化时间戳后的整文件、各帧压缩大小与解压内容。报告用三轮用时中位数和最大 RSS；不要把短合成负载的加速比直接外推到生产存档。

本次 Apple M5 Pro（18 核）对照，原版二进制来自 `6e0ab53`：

| 16 线程 / Zstd-19 | 三轮耗时中位数 | 三轮最大 RSS | 平均占用核数的中位数 |
|---|---:|---:|---:|
| 原版（固定预算） | 3.466 s | 38.5 MiB | 1.17 |
| 新版 300 MiB | 1.218 s | 65.0 MiB | 3.57 |
| 新版 2048 MiB | 0.630 s | 245.0 MiB | 9.43 |

同一夹具下，2048 MiB 相对原版快 **5.50×**，相对新版默认预算快 **1.93×**。未在 128 核生产机或 2 TB 存档上验证。

### 单 Region 分段与前后对照（macOS / Linux，Python 3.9+）

仓库根目录执行。下例的 `target/t829/region` 须为新目录；只生成一次，两版复用同一个文件。对照历史版本时，使用相同基准代码（`perf_region.py`、`PipelineBenchmark.kt`、`vmap/tests.rs` 内的 `bench_region_stages` 函数），不要移植生产代码或其他新测试。另将旧版 `cargo build --release --locked` 的二进制保存为 `addons/rust/target/t829/before`。

```sh
python3 -B addons/rust/tests/fixtures/perf_region.py addons/rust/target/t829/region
export YUIATLAS_BENCH_MCA="$PWD/addons/rust/target/t829/region/r.0.0.mca"
./gradlew :core:test --tests '*PipelineBenchmark' --rerun --info
(
  cd addons/rust
  cargo test --release --locked --bin yuiatlas-scan bench_region_stages -- --ignored --nocapture
  cargo build --release --locked
  python3 -B tests/fixtures/perf_region.py target/t829/region target/t829/before target/release/yuiatlas-scan
)
unset YUIATLAS_BENCH_MCA
```

- 合成主世界：1024 个 Zlib 区块、64 个超区块，含矿物、起伏地表、海水、洞穴、悬空平台、光照和待跳过的方块实体。非真实存档；四位索引占比高，不能外推到宽调色板、密集建筑或多 TB 扫描。
- 分段计时单线程，预热 3 次，取 7 次中位数，不含上游阶段、结果销毁和额外校验。JVM 另报当前线程 CPU 时间、分配字节（不是存活堆大小），及三维度按顺序拼接未压缩帧和调色板的 SHA-256。压缩阶段以提取顺序赋 ID，统计 320 帧，不含目录和调色板；Rust 的 `pack` 还包含 CRC。分组试验仅在内存比较体积，绝不作为 v1 写入。
- CLI 两版本交错，4 线程、默认 300 MiB、Zstd-3/19，使用真实扫描器的源调色板顺序。每次写入空目录，含进程启动、读取、提取、压缩、原子发布。首轮预热并执行 `verify`，比较调色板和仅消除时间戳及关联 CRC 差异后的分片。其后 5 轮报告耗时和进程 CPU 时间中位数、最大 RSS；体积含分片及全局调色板。峰值 RSS 对照仅以 macOS 为准：Linux 的 `wait4` 高水位可能包含 `exec` 前的 Python 进程内存。
