# VMAP v1：开放的分块体素地图容器

`.vmap` 是单维度、随机访问的字节文件，不依赖 JVM、游戏类、模型或贴图。一个逻辑超区块覆盖 `4×4` 个区块，即 `64×64` 个方块列；同一 `(scX,scZ)` 有 **5 条独立索引、5 个独立压缩帧**。坐标有符号；`scX=floor(worldX/64)`（不是向零取整），Z 同理。文件不局限于单个 Anvil Region。

## 1. 通用编码

- 多字节定长数均为 Little-Endian；`iN` 为二进制补码，`uN` 无符号。无隐式对齐、指针或平台本地类型。文件偏移从文件首字节算起；偏移和代数不超过 `2^63-1`。TypeScript 解析 `u64/i64` 应使用 `BigInt`。
- `V` 表示**最短**的 unsigned LEB128，范围 `0..0x7fffffff`。按 7 位一组，低组在前，高位 1 表示仍有后继字节，最后一组高位为 0；例：`130 → 82 01`。拒绝溢出、截断和冗长编码。
- CRC32 是 IEEE/ISO-HDLC，而非 CRC32C：反射多项式 `0xEDB88320`、初值及终异或均 `0xffffffff`；ASCII `123456789` 的值为 `0xcbf43926`。
- 每个 Palette 和每个 LOD payload 均为一个标准 Zstandard 帧（RFC 8878），必须带解压内容大小，不使用外部压缩字典，不允许拼接帧或尾随数据。压缩等级不影响兼容。原始和压缩块大小分别上限 64 MiB。读者先验证范围和压缩字节 CRC32，再按给定大小解压；帧声明、实际解压长度和预期长度须一致。不需要通过解压建立索引。

## 2. 固定 Header（128 字节）

Header 为两个连续的 64 字节记录（槽 A 在偏移 0，B 在 64）。完整布局如下，表中偏移**相对于槽首**。这样提交可原地进行，无需假设普通文件有原子的 64 字节写操作。

|偏移|类型|字段与约束|
|---:|---|---|
|0|4 bytes|Magic，ASCII `VMAP`（`56 4d 41 50`）|
|4|u16|version = 1|
|6|u16|flags = 0|
|8|u8|dimension：0 主世界，1 下界，2 末地|
|9|u8|superChunkSizeChunks = 4|
|10|u16|reserved = 0|
|12|u64|paletteOffset|
|20|u32|paletteSize，压缩字节数|
|24|u64|indexOffset = paletteOffset + paletteSize|
|32|u32|indexCount，最多 1,000,000|
|36|u32|paletteRawSize|
|40|u32|paletteCrc32，覆盖压缩帧|
|44|u32|indexCrc32，覆盖全部 `40*indexCount` 个未压缩目录字节|
|48|u64|generation，由 0 起，每次发布加 1|
|56|u32|reserved = 0|
|60|u32|headerCrc32，仅覆盖本槽字节 `[0,60)`|

初始未使用的槽填零。丢弃 CRC 错的槽；两槽皆无效则报错。通过 CRC 的槽必须是支持的版本，满足范围、零字段和 `generation % 2 == slotIndex`。选代数最大的槽；**不**因当前载荷 CRC 错而静默返回旧内容。所有范围在检查加法/乘法溢出后验证；活动调色板、目录不越 EOF，载荷均在 `[128,paletteOffset)` 内。未引用的旧字节或未提交的尾部不属于当前快照。

## 3. 全局调色板

解压后的 Palette 是两个首尾相接、各自独立的表：先 BlockState，再 Biome。每个表为 `V entryCount` 后接 `entryCount` 个 `(V byteLength, UTF-8 bytes)`；无 BOM、无 NUL 终结符。每表最多 1,000,000 项，各串长 `1..65535` 字节；禁止重复项。引用是该表**从零起算**的序号，0 无特殊含义。

资源名匹配 `[a-z0-9_.-]+:[a-z0-9_./-]+`。BlockState 是资源名或 `资源名[k1=v1,k2=v2]`，属性名和值均匹配 `[a-z0-9_.-]+`，属性键唯一并按 ASCII 字典序升序，无空格。例：`minecraft:rail[shape=east_west,waterlogged=false]`。文件保存存档给出的状态，不要求展开省略的原版默认属性。Biome 是资源名，例如 `minecraft:frozen_ocean`。ID 不按字典序排序；增量写只能向原表末尾添加，不能改变仍在使用的 ID。

## 4. 目录索引

无块头，无压缩，无填充。每项 **40 字节**，严格按 **(lodLevel, scX, scZ)** 数值升序（X/Z 按有符号数比较），键与活动载荷范围均不可重复或互相重叠。`indexOffset + 40*i` 即第 i 项，可二分查找。

|偏移|类型|字段|
|---:|---|---|
|0|i32|scX|
|4|i32|scZ|
|8|u8|lodLevel，0..4|
|9|u8|flags = 0|
|10|u16|reserved = 0|
|12|u64|dataOffset|
|20|u32|compressedSize|
|24|u32|uncompressedSize|
|28|u32|crc32（整个**压缩**载荷）|
|32|i64|updatedAtSec，UTC Unix 秒；不是并发版本号|

## 5. 单个载荷（以下均为解压后的字节）

### LOD0：精确表皮

先 `u16 sectionCount`（可为 0），再依次存放每个 Section 的头和**该 Section 自己**的全部列，再开始下一 Section。Section 次序不作要求；同一 `(localCx,localCz,sectionY)` 不可重复。每个头为 `u8 localCx, u8 localCz, i16 sectionY, u16 voxelCount`；局部区块坐标 `0..3`，`voxelCount=n` 为 `1..4096`，不存空 Section。

1. **位置列**：`n` 个 `V`。局部位置 `p=(y*16+z)*16+x`，各分量 `0..15`；首值为绝对 `p`（可为 0），后续为 `p-currentPreviousP`（必须为正）。累加结果严格递增且 ≤4095。
2. **方块列**：`n` 个 `V`，BlockState 表 ID，与位置一一对应。
3. **光照列**：`n` 个 `u8`，`(skyLight << 4) | blockLight`；例：`e3` 表示天光 14、方块光 3。
4. **群系列**：固定 **64** 个 `V`，Biome 表 ID。坐标 `(x,y,z)` 的 biome 索引是 `((y>>2)*4+(z>>2))*4+(x>>2)`。这是整个 Section 的 4×4×4 网格，不是每体素一个 ID。

世界位置为 `(64*scX+16*localCx+x, 16*sectionY+y, 64*scZ+16*localCz+z)`。例：位置 `[0,130,4095]` 的编码是 `00 82 01 fd 1e`。

### LOD1..4：远景高度网格

步长 `s=2^lodLevel`（2/4/8/16），每边 `w=64/s`（32/16/8/4），固定 `n=w*w` 格，无内部头。格子次序 `gz*w+gx`。每项是该格所覆盖列中的一个代表地表：参考提取器选最高的非空列，并列时选最小 `(z,x)`；空格 `(高度0, minecraft:air, minecraft:plains, 光0)`。

依次存放四个完整列：

1. `n` 个 `V`：高度的 **ZigZag 差分**。每帧最初 `prev=0`；每格 `d=y-prev`，写 `d>=0 ? 2*d : -2*d-1`，令 `prev=y`。换行不重置。反解 `d=(v>>>1) ^ -(v&1)`；高度范围 `-524288..524287`（同 i16 Section）。
2. `n` 个 `V`：BlockState ID。
3. `n` 个 `V`：Biome ID。
4. `n` 个 `u8`：光照，与 LOD0 位序相同。

#### 可选稀疏底层（Sparse Underlay Trailer）

代表列若是**浮空**的建筑 / 平台 / 浮空岛 / 高架铁轨，四列之后追加一段可选尾部，记录其悬浮底面与正下方的真实地面或水面；没有浮空格时**一个字节都不追加**，与旧帧逐字节相同。读者解完四列后若已到末尾，即视为无底层记录（旧文件无需迁移）。

1. `u8 magic = 0x55`（ASCII `U`）。
2. `V count = k`，`1 <= k <= n`。
3. `k` 条记录，按 `cell` **严格升序**：
   - `V cellDelta`：首条为绝对 `cell`（`0..n-1`），其后为 `cell - prevCell`（必须 `> 0`，累加结果 `< n`）；
   - `V deckThickness = heights[cell] - deckBottom`（`>= 0`）；`deckBottom` 是浮空体最低方块的 Y，须 `>= -524288`；
   - `V airGap = deckBottom - groundY`（`>= 1`）；`groundY` 是下方地面 / 水面方块的 Y，须 `>= -524288`；
   - `V groundStateId`、`V groundBiomeId`：该地面方块的 BlockState 与 Biome 表 ID；
   - `u8 groundLight`：该地面方块自身的 `(sky << 4) | block`。

有剩余字节却不以 `0x55` 开头、计数 / 升序 / 范围 / ID 越界或记录后仍有多余字节，均须拒收。写入时调色板收录顺序为：先四列中的 BlockState / Biome，再按 `cell` 升序收录各记录的 `groundState` / `groundBiome`。

参考提取器（仅主世界；下界与末地永不写尾部）对每格代表列（即上文所选列，`top` 为其高度）判定：自 `top-1` 向下，每段极大连续空气 `[lo,hi]` 若正下方 `lo-1` 仍在该区块方块范围内且非空气，则当 `hi-lo+1 >= 6` 且（段内任一格记录天光 `> 0`，或 `hi >= 62` 且（`lo-1` 为海平面及以下的水，或 `hi-lo+1 >= 32`））时为**开放悬空区**。第一个开放悬空区定 `deckBottom = hi+1`；其后每个开放悬空区把 `groundY` 下移到其 `lo-1`（因此车站下方的薄铁轨不会被当作地面）；当 `groundY` 为水，或自 `groundY` 向下连续至少 4 格非空气时视为真实地面并停止。没有开放悬空区的列（落地高楼、山体、无天光的室内、矮树冠等）不写记录。

各载荷与调色板须恰好解码到末尾；拒绝无效 ID、计数、位置或多余字节。

## 6. 发布、回收与 Range

- **发布**：每个文件只允许一个写者。Kotlin 增量写按 LOD 比较解压后的字节，只追加新增、变化或需要修复的帧，保留未改条目的偏移、大小、CRC 和时间。已有文件若帧和调色板均未变化，则不发布新一代。末尾追加完整新 Palette 与排序后 Index，将数据刷盘，然后写入下一代的头槽，再刷盘。失败时未发布数据不可见。可从完整旧槽识别写到一半的新槽；不宣称所有文件系统上均能抵御扇区损坏或断电。
- **分片约定**：`s.{sx}.{sz}.vmap` 中 `sx=floor(scX/64)`，Z 同理。`palette.vpal` 是目录为空的 VMAP；各分片的两张表分别是全局表的前缀。新增 ID 必须先持久化到全局表，再发布引用它的分片；不能从现存分片推断丢失的全局表。每个世界目录只允许一个写者，跨分片批次不原子，失败后可重试。
- **互操作**：Rust 扫描器以同目录临时文件原子替换分片。相同 ID 映射下，Kotlin 与 Rust 比对逐帧解压后的原字节；压缩等级、发布时间与文件布局不要求相同。
- **并发**：每个读事务只读一次固定 Header，之后使用同一代的目录和调色板。参考 `VmapStore.read { reader -> ... }` 在路径读锁内打开文件、捕获头，然后释放锁；回调结束才关闭文件句柄。写入不覆盖任何旧帧或旧目录。`compact()` 在同目录临时文件复制校验过的活动帧和 Palette，重排偏移、保留每项时间，在临时文件的两槽写入指向该布局的有效头（相邻两代，较新代为发布代，使文件始终以 `VMAP` 开头），用原子 rename 替换原路径；老读者仍使用原句柄。无法原子替换时失败，不退回就地截断。锁协调同一 JVM 内同一路径的句柄；跨进程部署必须在外部保证单写者，不可用不同硬链接别名写同一文件。
- **HTTP**：客户端以 identity 编码获取 `[0,128)` 并记录强 ETag。Range 范围按文件原字节计算，禁止服务端再将整文件透明压缩。拉取 `[indexOffset,indexOffset+40*indexCount)` 并验证 CRC32，解码时另取 Palette。二分得到条目后只需 `[dataOffset,dataOffset+compressedSize)`；HTTP 头使用闭区间 `Range: bytes=start-(endExclusive-1)`。`VmapReader(length, range).readEntry(offset,size)` 只接受目录中精确匹配的范围，验证 CRC32 再解压，不要求预先获取 Palette。所有后续请求用 **If-Match** 固定同一文件版本；收到 412 必须丢弃旧头/目录重新开始，不得混读。服务端须确保 ETag 在文件被重建、更新或 compact 后改变；单独用秒级时间或可重置的 generation 不够。
- v1 不定义增量日志接口、跨文件事务、纹理或 HTTP 服务器。Kotlin 实现在 `core/src/main/kotlin/org/tsl/yuiatlas/core/vmap/`；字节向量、损坏与并发用例在同名测试包。
