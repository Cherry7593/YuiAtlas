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
- 每次只重写一个 `8×8` 区域的分片。默认使用可用 CPU，最多 32 个；条带随线程数和已解码区块大小伸缩，最多覆盖 32 个超区块及邻接环。LOD0–4 的 Zstd 压缩和 CRC 在工作线程并行完成，写盘顺序固定。以 300 MiB 为工作集目标，大帧会降低同时压缩的数量；这不是对任意输入的 RSS 硬限制。`--threads 1` 把每批缩为一个超区块。目录和修改时间索引随文件数增长。
- `--incremental` 按 `.mca` 和外部 `.mcc` 的大小、修改时间及邻区依赖跳过未变化区域。范围内已消失的区域会移除旧帧，调色板 ID 不回收。升级提取规则、调整压缩等级，或改内容时保留了时间和大小，都需去掉 `--incremental` 强制重扫。
- 先原子发布全局调色板，再发布分片，最后更新 `scan.<sx>.<sz>.json`。崩溃后用同一输入路径和 `--incremental` 续跑：清单与文件头不匹配就重读分片目录。清单和锁文件不是 VMAP 格式的一部分，不必分发给读者。损坏区块会报错，**不会用空气覆盖旧分片**；修好输入后续跑，已成功提交的分片不用重扫。
- `--json` 在标准输出写一行摘要；错误退出码非零。`scan` 的 `superchunks_written` / `shards_written` 只统计本次发布，`verify` 的 `superchunks` / `shards` 是整个目录的总数。

## 复现验收

```sh
cargo test --locked                           # CLI 测试生成存档时需要 python3（标准库）
cargo clippy --locked --all-targets -- -D warnings
tests/interop/run_interop.sh --strict-delete --isolate-build   # 另需仓库的 Gradle wrapper、JDK 25
```

`tests/fixtures/gen_world.py` 生成含负坐标、跨区和跨分片边界、不同 Anvil 压缩格式的合成存档。互操作脚本在临时目录扫描并通过 Gradle 运行 Kotlin `RegionReader` / `SurfaceExtractor` 作为独立参照，再用 `ShardedVmapStore` 和每个分片的 `VmapReader` 实读 Rust 输出。比对 LOD0 的位置、状态、光照、64 项群系和四级高度网格，检查埋藏状态与调色板前缀，并逐帧对照 Kotlin 重编码后的**未压缩字节**。压缩级别、合法的调色板扩展历史、发布时间不要求整文件哈希相同。

验收还覆盖未更改时零重写、邻区修改和删除、坏输入不破坏旧数据、强制终止后恢复、损坏帧拒绝。成功时临时目录自动清理，失败时保留诊断报告。以上是合成存档正确性验收，不是多 TB 实盘吞吐基准。
