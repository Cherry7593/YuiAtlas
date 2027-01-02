# YuiAtlas HTTP / WebSocket v1

前后端唯一契约。传输实现为插件内置的 HTTP/1.1 + RFC 6455，不依赖第三方 HTTP 库。二进制地图容器见 [`vmap-spec-v1.md`](vmap-spec-v1.md)。本文只描述线上可见的方法、路径、头、状态码和 JSON；服务端磁盘路径、缓存文件名和进程内句柄不是契约，响应里也不会出现。

基址由部署决定（`bind` + `port`，或反向代理后的公开源）。下文路径均相对该源。

## 1. 通用规则

- 只接受 `GET`、`HEAD`、`OPTIONS`，以及 HTTP/1.0、HTTP/1.1。其它方法 `405`，`Allow: GET, HEAD, OPTIONS`。`HTTP/2` 及以上 `505`。请求行不是三段、目标含空白或 DEL、路径百分号解码失败、路径段含 ISO 控制字符、HTTP/1.1 缺 `Host`、重复 `Host`、过时的续行折叠，均为 `400`。
- **不接受请求体**。`Transfer-Encoding` 为 `501`；`Content-Length` 大于 0 为 `413`；非法 `Content-Length` 为 `400`。客户端不要发 body，也不要指望用 POST/PUT/PATCH/DELETE 改地图或标记。
- `HEAD` 保留条件请求语义但忽略 `Range` / `If-Range`；正常返回全长 `Content-Length`，不写实体。
- 请求行最长 8 KiB，否则 `414`。头部合计最长 16 KiB 或超过 100 个，否则 `431`。从首字节到头读完限 10 秒。keep-alive 空闲 15 秒后关闭；单连接最多 1000 个请求。
- 同时连接上限 256（含 WebSocket）。超出立即 `503`，`Retry-After: 5`，`Connection: close`。写阻塞超过 20 秒的连接会被掐断。
- 每个成功或错误响应都带：`Date`（IMF-fixdate / GMT）、`Server: YuiAtlas`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Content-Security-Policy: frame-ancestors …`、`Connection: keep-alive` 或 `close`。连接数超限时的 `503` 只带 `Content-Security-Policy` 与必要的实体头。
- `frame-ancestors` 的取值来自 `web.frame-ancestors`，决定哪些站点能用 iframe 嵌入地图，默认 `'self'`（仅地图自身所在的源）。可填 `'self'`、`'none'` 或不带路径的 `http(s)://host[:port]`；含 `'none'`、列表为空或全部无效时输出 `'none'`。改动在 `/yuiatlas reload` 后对新响应生效。
- JSON 的 `Content-Type` 为 `application/json; charset=utf-8`。错误体固定为 ASCII：

```json
{"status":404,"error":"Not Found"}
```

`error` 与原因短语一致：`Bad Request`、`Unauthorized`、`Forbidden`、`Not Found`、`Method Not Allowed`、`Precondition Failed`、`Content Too Large`、`URI Too Long`、`Range Not Satisfiable`、`Upgrade Required`、`Request Header Fields Too Large`、`Internal Server Error`、`Not Implemented`、`Service Unavailable`、`HTTP Version Not Supported`。未捕获的处理异常为 `500` 并关闭连接。`204` / `304` 无实体。

- 条件标签均为**强 ETag**，带双引号，例如 `"ab12…"`。比较见第 5 节。弱标签 `W/"…"` 不能通过 `If-Match` 或 ETag 形式的 `If-Range`。
- 世界 id 出现在路径时是一个已百分号解码的段，不能为空。含 `/`、`?`、`#` 或非 ASCII 时客户端必须按路径段编码。未知世界为 `404`。

## 2. 路由

| 方法 | 路径 | 鉴权 | 缓存 | 说明 |
|---|---|---|---|---|
| `GET`/`HEAD` | `/` | 无 | 内置 `no-cache`，覆盖 `no-store` | 地图页 `index.html` |
| `GET`/`HEAD` | `/assets/…` | 无 | 内置带构建哈希的 JS/CSS 缓存一年（`public, immutable`）；其余内置 `no-cache`，覆盖 `no-store` | 前端静态文件，单文件名须带扩展名 |
| `GET`/`HEAD` | `/api/v1/meta` | 无 | `no-cache` + 强 ETag | 公开元数据 |
| `GET`/`HEAD` | `/api/v1/status` | Bearer（token 非空时） | `no-store` | 管线与运维快照 |
| `GET`/`HEAD` | `/api/v1/players` | 无 | `no-store` | 在线玩家 |
| `GET`/`HEAD` | `/api/v1/health` | 无 | `no-store` | 服务器性能快照，默认关闭（`404`），见 4.6 |
| `GET`/`HEAD` | `/api/v1/resources/baked.json` | 无 | 见第 4 节 | 烘焙模型与贴图；可协商 gzip |
| `GET`/`HEAD` | `/api/v1/resources/atlas/{i}.png?v={resourcesHash}` | 无 | 一年，`immutable` | 无损 PNG 图集页，见 4.4 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/markers` | 无 | `no-cache` + 强 ETag | 该世界标记数组 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/marker-sets` | 无 | `no-cache` + 强 ETag | 插件注册的标记图层，可 gzip，见 9.2 |
| `GET`/`HEAD` | `/api/v1/ext/manifest.json` | 无 | `no-cache` + 强 ETag | 网页扩展清单，见 9.3 |
| `GET`/`HEAD` | `/api/v1/ext/{namespace}/{path…}` | 无 | `no-cache` + 强 ETag | 插件注册的网页扩展资源，见 9.3 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/map.vmap` | 无 | `no-cache, no-transform` | 原字节 VMAP，单段 Range |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/index` | 无 | `no-cache` + 强 ETag | 同一快照的目录区间原字节，可 gzip，不支持 Range |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/coords` | 无 | `no-cache` + 强 ETag | 同一快照的 LOD0 超区块坐标差分紧凑列表（YCR1），可 gzip，不支持 Range；分片世界可加 `?sx=&sz=` 只取一个分片，见 5.7 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/macro` | 无 | `no-cache, no-transform` + 强 ETag | 同一快照的 LOD1..4 大块聚合（YMCR v1），不支持 Range |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/frame` | 无 | 同 `/macro` | 同一快照的一帧，见 5.6 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/shards` | 无 | `no-cache` + 强 ETag（世界 ETag） | 分片世界的分片清单 JSON，可 gzip，见 5.7 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/palette` | 无 | `no-cache, no-transform` + 强 ETag（调色板 ETag） | 分片世界共享调色板帧，见 5.7 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/overview` | 无 | `no-cache` + 强 ETag（复合 ETag） | 分片世界的 2D 俯视瓦片图片（JPEG/PNG），见 5.8 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/explorer` | 无 | `no-cache` + 强 ETag | 结构与群系目录，默认关闭（`404`），可 gzip，见 5.9 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/explorer/structures?id=` | 无 | `no-cache` + 强 ETag | 一种结构的坐标，可 gzip，见 5.9 |
| `GET`/`HEAD` | `/api/v1/worlds/{world}/explorer/biomes?id=` | 无 | `no-cache` + 强 ETag | 一种群系的分布网格，可 gzip，见 5.9 |
| `GET` | `/ws/v1/live` | 无 Bearer；校验 `Origin` | — | 升级为 WebSocket |
| `OPTIONS` | 任意已解析路径，或 `*` | 无 | — | CORS 预检或 `Allow` |

其余路径 `404`。静态资源只允许 `/` 与 `/assets/{段…}`：拒绝 `.` / `..`、点开头文件名、空段、`\`、`:`、NUL 和控制字符。不在白名单内的扩展名仍可返回，类型为 `application/octet-stream`。已知类型包括 `text/html`、`text/javascript`、`text/css`、`application/json`、`application/wasm`、常见图片与字体。

静态覆盖目录中的文件不提供 ETag 或 `Last-Modified`，返回 `Accept-Ranges: none`；内置资源的原文与 gzip 副本分别以内容摘要作为强 ETag，有副本时带 `Vary: Accept-Encoding`。GET 带 `Range` 时只选原文，`If-Range` 也只认原文强 ETag。

**鉴权只覆盖 `/api/v1/status`。** token 配置为空时该路由也不鉴权。token 非空时必须：

```http
Authorization: Bearer <token>
```

`Bearer` 大小写不敏感，token 与配置值做定长摘要比较。不接受 query、Cookie 或 WebSocket 子协议里的 token。失败：

```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer realm="YuiAtlas"
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"status":401,"error":"Unauthorized"}
```

## 3. CORS

配置里的源会去掉首尾空白、转小写、去掉末尾 `/`。列表含 `*` 时任意 `Origin` 都允许，否则必须精确命中。

允许时，响应回显请求的 `Origin`（不是 `*`），并：

```http
Access-Control-Expose-Headers: X-YuiAtlas-If-Match, ETag, Content-Range, Accept-Ranges, Content-Length, Content-Encoding, Last-Modified
Vary: Origin
```

浏览器跨源读 ETag / Range 必须依赖上述 expose。未列入白名单的 `Origin` **不会**带 `Access-Control-Allow-Origin`（普通 GET 仍返回 200，但浏览器会拦截）。

预检：`OPTIONS` 且同时有 `Origin` 与 `Access-Control-Request-Method`。

- 源不允许：`403`，无 allow-origin。
- 源允许：`204`，`Access-Control-Allow-Methods: GET, HEAD, OPTIONS`，`Access-Control-Allow-Headers: Authorization, Range, If-Match, If-None-Match, If-Range, If-Modified-Since, Content-Type`，`Access-Control-Max-Age: 600`。`Vary` 还含 `Access-Control-Request-Method` 与 `Access-Control-Request-Headers`。
- 没有预检那两个头的 `OPTIONS`（含 `OPTIONS *`）：`204`，带 `Allow`，不带预检专用的 Allow-Methods、Allow-Headers、Max-Age。若携带允许的 Origin，仍回显该源。

WebSocket 不受浏览器 CORS 预检约束。若请求带了 `Origin`，必须等于 CORS 白名单，或为与 `Host` 主机和有效端口均相同的 `http` 源（默认端口 80；HTTPS 反向代理应显式配置公开源）。否则握手 `403`，不升级。没有 `Origin` 时允许（非浏览器客户端）。

## 4. JSON 路由

字段名即 JSON 名。整数为 JSON number；布尔为 `true`/`false`；可空时间戳缺省为 `null`。不返回文件路径。

### 4.1 `GET /api/v1/meta`

`Cache-Control: no-cache`。强 ETag 为正文 UTF-8 字节的 SHA-256 **前 32 个**十六进制字符，加引号。`If-None-Match` 弱比较命中则 `304`（仍带 `ETag` 与 `Cache-Control`，无 body）。

```json
{
  "version": "0.1.0",
  "serverName": "示例服",
  "title": "TSL 3D 地图",
  "avatarUrl": "https://minotar.net/helm/{uuid}/64",
  "locale": "auto",
  "theme": "light",
  "logoUrl": "",
  "accentColor": "",
  "healthEnabled": false,
  "features": {
    "globalSearch": true,
    "themeToggle": true,
    "localeToggle": true,
    "altitude": false,
    "stats": true,
    "coordsCopy": true,
    "players": true,
    "markers": true,
    "healthMonitor": false,
    "healthShowRegions": true
  },
  "resourcesHash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "onlinePlayers": 1,
  "timeMs": 1710000000000,
  "worlds": [
    {
      "id": "world",
      "displayName": "主世界",
      "dimension": "overworld",
      "spawn": [0.5, 64.0, 0.5],
      "etag": "\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\"",
      "generation": 3,
      "superChunkCount": 12,
      "fileSize": 1048576,
      "updatedAt": 1710000000000
    }
  ]
}
```

- `title`（可选）：`web.title` 配置的网页标题（已去首尾空白、换行替换为空格、最多 64 个 Unicode 码点）。缺失或为空时前端显示默认的 `YuiAtlas 3D 地图`，旧客户端可忽略。
- `avatarUrl`（可选）：`live.avatar-url` 指定的 HTTP(S) 头像图片模板。浏览器直接加载，替换 `{uuid}`（无连字符 32 位）、`{uuid-dashed}`（带连字符）和 `{name}`（URL 编码的玩家名）。缺失或为空时显示彩色首字母，旧客户端可忽略。
- `locale`：`auto` | `zh-CN` | `en`，网页默认语言，`auto` 跟随浏览器。
- `theme`：`light` | `dark` | `system`，网页默认主题。
- `logoUrl`：HTTP(S) 地址，或以 `./`、`/` 开头的同源路径；空字符串表示未配置。
- `accentColor`：小写 `#rrggbb`；空字符串表示未配置。
- `features`：网页模块开关，对应 `web.features.*`。除 `players` 与 `healthMonitor` 外只影响前端展示，服务端路由不变。`healthShowRegions` 是 `web.health.show-regions` 的配置值，仅在 `healthMonitor` 为 `true` 时有意义。
  - `features.explorer`：群系与结构搜索（5.9）开启时为 `true`；关闭时没有这个字段，网页不显示入口，也不请求 5.9 的接口。它对应 `explorer.enabled`，不在 `web.features.*` 里。
- `healthEnabled`：与 `features.healthMonitor` 相同。
- `onlinePlayers`：已公开的玩家数；`features.players` 为 `false` 时恒为 `0`。
- 以上新增字段在旧服务端缺失，客户端应按示例中的默认值处理。
- `dimension`：`overworld` | `nether` | `end`。
- `spawn`：三个 JSON number，世界坐标。
- `etag`：该世界当前 VMAP 快照的强 ETag **字符串值（含引号）**，与 `map.vmap` 响应头 `ETag` 相同。
- `generation`：该快照头里的代数。单文件从 0 起，每次发布加 1；分片世界的兼容视图正常追加加 1，偏移重排时加 2，重开时根据盘上状态计算。不能单独当缓存键。
- `superChunkCount`：`indexCount / 5`（每个超区块 5 条 LOD 索引）。
- `fileSize`：当前快照逻辑长度（头 + 活动载荷区直到索引末尾），不是磁盘上可能更长的未回收尾部。
- `updatedAt`：快照捕获时文件修改时间，epoch 毫秒。它不是并发版本号。
- `timeMs`：响应生成时的墙钟毫秒，不是游戏刻。
- `resourcesHash`：当前烘焙 JSON 的完整 SHA-256 十六进制；与 `baked.json` 的 ETag 不透明值相同（见 4.4）。

### 4.2 `GET /api/v1/status`

仅此路由鉴权。`Cache-Control: no-store`，**没有 ETag**，忽略条件头。`resourcePacks` 只有文件名，没有目录。

```json
{
  "running": true,
  "version": "0.1.0",
  "queueSize": 2,
  "wsCount": 3,
  "resourcePacks": ["pack.zip"],
  "worlds": [],
  "pipeline": {
    "running": true,
    "queueSize": 2,
    "worlds": [
      {
        "id": "world",
        "displayName": "主世界",
        "dimension": "overworld",
        "scanState": "scanning",
        "scanRegionsTotal": 10,
        "scanRegionsDone": 4,
        "scanPercent": 40.0,
        "scanSuperChunks": 80,
        "scanSkippedLive": 1,
        "chunkErrors": 0,
        "scanStartedAtMs": 1710000000000,
        "scanFinishedAtMs": null,
        "pendingDirty": 2,
        "liveSuperChunks": 15,
        "liveFailures": 0,
        "lastFlushAtMs": 1710000001000,
        "storeBytes": 900000,
        "storeLiveBytes": 800000,
        "compacting": false,
        "compactions": 1,
        "lastCompactAtMs": 1710000000500
      }
    ]
  }
}
```

`scanState`：`idle` | `scanning` | `done` | `cancelled` | `failed`。`scanPercent` 为 0..100。`storeBytes` / `storeLiveBytes` 在尚未测量或文件不存在时为 `null`。顶层 `running` 与 `pipeline.running` 相同；顶层 `queueSize` 与 `pipeline.queueSize` 相同（所有世界等待重绘的超区块数）。

### 4.3 `GET /api/v1/players`

`Cache-Control: no-store`，无 ETag。只含已配置世界中的玩家，按 `uuid` 排序。无人时为 `[]`。

`web.features.players` 为 `false` 时服务端不采集也不公开玩家：本路由恒为 `[]`，`meta.onlinePlayers` 与 `/health` 的所有玩家数恒为 `0`，WebSocket `snapshot.players` 为 `[]` 且不推送 `players`。

```json
[
  {
    "uuid": "853c80ef-3c37-49fd-aa49-938b674adae6",
    "name": "Steve",
    "world": "world",
    "x": 10.5,
    "y": 64.0,
    "z": -3.25,
    "yaw": 90.0,
    "pitch": 0.0
  }
]
```

### 4.4 `GET /api/v1/resources/baked.json`

烘焙资源。可选 query：`v`。`Vary: Accept-Encoding`（以及启用 CORS 时的 `Origin`）。

- 强 ETag 不透明值默认是 JSON 字节的**完整** SHA-256 十六进制（64 字符）。gzip 与否不改变 ETag。
- `If-None-Match` 命中：`304`。
- `Accept-Encoding` 接受 `gzip` 或 `x-gzip`（遵守 `q=0` 与 `*`；缺省不压缩）且服务端持有 gzip 副本时，`Content-Encoding: gzip`，实体是 gzip 字节。否则实体是原始 JSON，无 `Content-Encoding`。
- `?v=` **精确等于**当前 hash 时：`Cache-Control: public, max-age=31536000, immutable`。否则 `no-cache`。hash 变化后旧 `?v=` 不再 immutable。

正文由 `BakedResourcesJson` 生成，`format` 固定 `yuiatlas-baked-v1`：

```json
{
  "format": "yuiatlas-baked-v1",
  "pngs": ["iVBORw0KGgo..."],
  "textures": {
    "minecraft:block/stone": {
      "png": 0,
      "w": 16,
      "h": 16,
      "present": true,
      "anim": { "order": [0], "times": [1], "interp": false }
    }
  },
  "quads": [[0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 1, "tex", 0, -1, -1, 0, 0, 0, -1, 0, 1]],
  "blocks": {
    "minecraft:stone": { "state": "minecraft:stone", "t": "solid", "o": 1, "a": [[1, [0]]] }
  }
}
```

- `pngs`：按字节去重的 base64 PNG。
- 旧包和超大贴图仍用 `textures[id].png` 指向 `pngs`；`w/h` 始终为单帧尺寸，`anim.order` 是源帧编号。
- 新包可含 `atlases:[{sha256}, …]`，摘要绑定进 JSON 的 ETag。并行 GET `atlas/{i}.png?v=<本次 baked.json 的 ETag 去引号>`；缺版本 400、版本已切换 412（重新获取资源清单）、未知页 404，成功为 `image/png`。
- `atlas:[i,start,frames]` 指向该页灰度 PNG 红通道的一段字节（逐行，无色彩转换）。设单帧像素数为 N，帧 f、像素 p 的下标为 j=f*N+p。若有 `pal:[offset,count]`，读 `R[start+j]` 作颜色编号；当 count>256 时高字节在 `R[start+frames*N+j]`。从顶层 `palette:{rgb,a}`（分别为 base64 RGB 三字节序列、直通 alpha 单字节序列）取第 offset+编号 项。无 `pal` 时每帧依次存 R/G/B/A 四个 N 字节的差分平面，每平面从 0 开始逐字节累加模 256。
- `quads`：跨状态复用的扁平面。分量依次为 12 个位置 float、8 个 uv float、纹理 id、方向序号、剔除面序号或 -1、tintIndex、tintKind 序号、tintRgb、layer 序号、shade 覆盖序号或 -1、发光、环境光遮蔽（布尔编码为 0/1）。
- `blocks` 的键是输入状态串。`t` 为轨道名小写。`o: 1` 表示不透明实心。`fl` 为流体名小写。`u: 0` 表示未解析。multipart 只有 `m`（每部分一组 `[weight, [quadIndex…]]`）；否则非空气、非流体轨道有 `a`。不重复像素数组。

原版资源缺失时可能是空贴图/空方块表，格式仍合法。客户端应把 `resourcesHash` 或 ETag 当作整包版本，不要按文件路径缓存。

### 4.5 `GET /api/v1/worlds/{world}/markers`

未知世界 `404`。已知世界无标记时 `200` 且正文 `[]`。缓存与 ETag 算法同 `/meta`（对应该 JSON 正文）。

```json
[
  {"id": "a1b2c3d4", "label": "出生点", "x": 0.5, "y": 64.0, "z": 0.5}
]
```

`id` 为标记标识（新标记为 UUID 前 8 位）。坐标为有限双精度。HTTP **不能**增删标记；变更只来自游戏内命令，并通过 `markers_updated` 推送（第 6 节）。单世界最多 10000 条；标签去空白后 1..64 字符且不含 CR/LF。

### 4.6 `GET /api/v1/health`

服务器性能快照。`Cache-Control: no-store`，无 ETag，不鉴权。仅当 `web.features.health-monitor` 为 `true` 时存在，否则 `404`。服务端每 `web.health.sample-interval-seconds` 秒（1..60，默认 5）在后台采样一次，请求只读最近一次的不可变结果，不会触发采样。

```json
{
  "folia": true,
  "regionCount": 12,
  "onlinePlayers": 10,
  "totalChunks": 3400,
  "totalEntities": 5200,
  "maxThreads": 16,
  "totalUtil": 0.42,
  "overallPercent": 2.63,
  "globalTps": 20.0,
  "globalMspt": 1.2,
  "minTps": 19.9,
  "medianTps": 20.0,
  "maxTps": 20.0,
  "minMspt": 0.1,
  "medianMspt": 1.8,
  "maxMspt": 12.4,
  "sampledAtMs": 1700000000000,
  "regions": [
    {
      "world": "world",
      "worldName": "主世界",
      "centerX": 0,
      "centerZ": 0,
      "minX": -512,
      "maxX": 511,
      "minZ": -512,
      "maxZ": 511,
      "tps": 20.0,
      "mspt": 12.4,
      "utilisation": 0.25,
      "chunks": 400,
      "players": 2,
      "entities": 320
    }
  ]
}
```

- 所有数值均为有限数，除方块坐标外不为负，无法取得时为 `0`。
- `sampledAtMs`：采样时刻，epoch 毫秒。`0` 表示尚未完成首次采样，此时 TPS 为占位值 `20`，客户端应显示为等待数据。
- `folia`：`true` 表示数据来自 Folia 区域统计，TPS、MSPT 与占用为最近 15 秒平均。Paper，或 Folia 内部结构不兼容时为 `false`：只有 `globalTps`、`globalMspt`、`onlinePlayers` 有效，最小/中位/最大值等于全局值，`regionCount`、`totalChunks`、`totalEntities`、`maxThreads`、`totalUtil`、`overallPercent` 为 `0`，`regions` 为 `[]`。此时 `globalTps` 取服务端 `getTPS()` 的第一项，`globalMspt` 取 `getAverageTickTime()`。
- `totalUtil`：全部区域与全局刻的线程占用之和，`1` 等于占满一个线程。`overallPercent = totalUtil / maxThreads * 100`，`maxThreads` 为 `0` 时取 `0`。
- 汇总值包含服务器全部世界；`regions` 只列出地图已启用的世界，因此条数可能少于 `regionCount`。`web.health.show-regions` 为 `false` 时 `regions` 为 `[]`，汇总值不变。
- `regions` 按 `utilisation` 降序。`world` 与 `worldName` 对应 `/meta` 中 `worlds[]` 的 `id` 与 `displayName`。`min*`/`max*` 为含端点的方块坐标外包矩形，包含 Folia 的空缓冲区段；不规则区域的矩形可能互相重叠。`center*` 保证落在该区域内。
- `onlinePlayers` 与 `regions[].players` 只统计 `/players` 已公开的玩家，不会暴露被 `live.hide-*` 隐藏的人。区域本身通常围绕玩家形成，需要隐藏大致位置时应关闭 `web.health.show-regions`。

## 5. `GET /api/v1/worlds/{world}/map.vmap`

未知世界 `404`。成功时：

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Encoding: identity
Cache-Control: no-cache, no-transform
Accept-Ranges: bytes
ETag: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
```

要点：

- **始终** `Content-Encoding: identity`。Range 按文件原字节计算。禁止中间层 gzip/br 转码（`no-transform`）。本路由不看 `Accept-Encoding`。
- 逻辑长度是当前代的 `indexOffset + 40*indexCount`，不是磁盘文件可能更长的尾部。`Content-Range` 的总长用这个长度。
- 分片世界的兼容视图使用世界 ETag（见 5.7）；单文件的强 ETag = SHA-256( `实例id:文件身份:创建时间:generation` ) 的 64 位十六进制，加引号。generation、文件被替换（含 compact 的原子替换）或新 store 实例都会变。**不要**用 `updatedAt`、秒级时间或单独的 generation 当版本。响应头没有 `Last-Modified`，`If-Modified-Since` 在此路由无效。
- 一次 `snapshot` 内的 ETag、长度和字节来自同一代。compact 替换路径后，已打开的旧读仍读旧字节；新请求看到新 ETag 和新偏移。

### 5.1 条件请求顺序

对 VMAP 与静态文件，服务端顺序为：

1. `If-Match`：强比较。`*` 表示资源存在即通过。不匹配 → `412`，带当前 `ETag`、`Accept-Ranges`，VMAP 还带 `Content-Encoding: identity`。错误响应会把 `Cache-Control` 改成 `no-store`。body 为 `{"status":412,"error":"Precondition Failed"}`。
2. `If-None-Match`：弱比较（去掉 `W/` 后比不透明值）。`*` 或命中 → `304`。有此头时不再看 `If-Modified-Since`。
3. `If-Modified-Since`：仅当没有 `If-None-Match` **且**响应会带 `Last-Modified` 时。v1 路由均未提供此头，忽略日期条件。
4. `If-Range`：仅当本次 `Range` 会被采用。ETag 形式必须与当前强 ETag 全等；`W/` 或日期形式不匹配。失败则忽略 Range，回完整 `200`。
5. 再处理 Range。

`/meta`、`/markers`、`baked.json` 只实现 `If-None-Match` → `304`，没有 Range。

### 5.2 Range

只支持单段 `Range: bytes=start-end`、`bytes=start-`、`bytes=-suffix`。

VMAP 为严格模式：

- 无 `Range`：`200`，全文（逻辑长度）。
- 合法单段：`206`，`Content-Range: bytes start-end/length`（闭区间）。`end` 越过末尾会截到 `length-1`。
- 起点 ≥ 长度，或后缀长度为 0，或长度为 0 又要后缀：`416`，`Content-Range: bytes */length`，`Cache-Control: no-store`，JSON 错误体。
- 多段、单位不是 `bytes`、语法错误、`end < start`：同样 `416`，**不会**退回 `200`。

```http
Range: bytes=0-127

HTTP/1.1 206 Partial Content
Content-Type: application/octet-stream
Content-Encoding: identity
Accept-Ranges: bytes
Content-Range: bytes 0-127/1048576
Content-Length: 128
ETag: "…"
```

内置静态文件忽略格式非法的 Range（不可满足的单段仍为 `416`）；覆盖目录内的静态文件忽略全部 Range。地图客户端不要依赖这点。

分块读取每块最多 64 KiB。客户端应自己合并 Range，不要并发依赖同一连接上的半截响应。

### 5.3 客户端启动与错误恢复

与 [`vmap-spec-v1.md`](vmap-spec-v1.md) 第 6 节一致，并固定到本服务端：

1. `GET` `bytes=0-127`，记下响应 `ETag` 与 `Content-Range` 总长。解码两个头槽，选代数最大且 CRC 通过的槽。
2. 宏块客户端优先用同一 `If-Match` 取 `/coords`（见 5.4.1），可跳过本步的完整目录；其他客户端用**同一个** `If-Match: <该 ETag>` 拉取 `[indexOffset, indexOffset+40*indexCount)`，校验 `indexCrc32`。空目录（`indexCount=0`）不发零字节 Range 请求。
3. 与步骤 2 并行，同样带 `If-Match` 拉取调色板 `[paletteOffset, paletteOffset+paletteSize)`，校验 CRC 再解压。
4. 优先直接请求单帧（5.6）；若不支持该路由，二分目录后，只请求条目上的 `[dataOffset, dataOffset+compressedSize)`，闭区间写成 `Range: bytes=start-(endExclusive-1)`，仍带同一 `If-Match`。校验压缩 CRC 再解压。
5. 任一步 `412`：丢弃已缓存的头、目录、调色板、载荷和偏移，从步骤 1 重来。禁止把旧目录的偏移套到新 ETag 上。
6. `416`：不要用同一 Range 重试。重新读头；若 ETag 变了，按 412 处理。
7. `404`：该世界 id 不在服务器配置中，不要当临时故障重试。
8. 连接被重置、`503`（`Retry-After: 5`）或写中途断开：可对**同一 ETag** 重试未完成的 Range。若重试时 ETag 已变，回到步骤 1。
9. 收到 WebSocket `map_updated` 且 `superChunks` 为 `[]`（compact）：**强制丢弃**该世界全部已缓存偏移与目录，即使用 generation 看起来连续。compact 会重排 `dataOffset`，旧偏移指向别的帧。然后按新消息里的 `etag` 从步骤 1 重建。非空 `superChunks` 只使列出的 `(scX, scZ)` 失效；未列出的超区块偏移在 ETag 未变时仍有效。ETag 与本地不一致时整文件作废。

`generation` 只用于解释头槽，不能代替 `If-Match`。

### 5.4 `GET`/`HEAD` `/api/v1/worlds/{world}/index`

一次请求取回目录，省去对 `map.vmap` 的 Range 往返。未知世界 `404`。

- 正文是**同一快照**里 `[indexOffset, indexOffset+40*indexCount)` 的原字节，与 `map.vmap` 对应区间逐字节相同；`indexCount=0` 时为空正文 `200`。
- 强 ETag 与同一快照的 `map.vmap` `ETag` 是**同一个字符串**。`Cache-Control: no-cache`，`Content-Type: application/octet-stream`。
- `If-Match`：强比较，不符 → `412`（带 `ETag`、`Accept-Ranges: none`）。`If-None-Match`：弱比较，命中 → `304`（带 `ETag`、`Cache-Control`、`Vary`，无实体）。顺序先 `If-Match` 后 `If-None-Match`。
- 目录非空且 `Accept-Encoding` 接受 `gzip`（遵守 `q=0` 与 `*`）时回 `Content-Encoding: gzip`，实体为 gzip 字节；否则回原始字节且不带 `Content-Encoding`。所有响应带 `Vary: Accept-Encoding`。ETag 不随是否 gzip 改变；解压后才是目录原字节。服务端按世界缓存 gzip 结果。
- **不支持 Range**：始终忽略 `Range` / `If-Range`，回 `200` 全量，`Accept-Ranges: none`。`HEAD` 回与 `GET` 相同的头与 `Content-Length`，无实体。

客户端流程：

1. `GET map.vmap` `Range: bytes=0-127` 读头，记下 `ETag`，解码头槽得 `indexCount` 与 `indexCrc32`。
2. `GET /index`，带 `If-Match: <该 ETag>`（可带 `Accept-Encoding: gzip`）。解压后校验长度 = `40*indexCount` 且 CRC32 = `indexCrc32`。
3. `412`：丢弃缓存，回到步骤 1。
4. `/index` 返回 `404`（老服务端，或 `map.vmap` 托管在不提供该路由的静态对象存储）或响应不合法（长度/CRC 不符、非 200）：回退到 5.3 第 2 步，用 `map.vmap` Range 读目录。

### 5.4.1 `GET`/`HEAD` `/api/v1/worlds/{world}/coords`

只要「哪些超区块有数据」时用，省去下载完整目录。未知世界 `404`。条件请求、`ETag`、`Cache-Control`、gzip 协商、`Vary`、`Accept-Ranges: none`、`HEAD` 语义与 5.4 `/index` 完全相同；ETag 与同一快照的 `map.vmap`、`/index` 是同一个字符串。服务端只读目录里 LOD0 前缀（目录按 lod 升序），不为本路由生成完整 index，结果按世界和 ETag 缓存。

正文 YCR1（全小端）：

|偏移|类型|含义|
|---:|---|---|
|0|4 个 ASCII 字节|`YCR1`|
|4|u32|count，LOD0 条目数|
|8 + 8*i|i32, i32|第 i 个坐标的 `deltaX`, `deltaZ`|

- 每个 delta 是相对**前一个坐标**的差，第 0 个相对 `(0, 0)`；差按 i32 模 2^32 计算（回绕），解码时同样用 i32 回绕加法累加。
- 顺序与目录里 LOD0 条目相同，即 `(scX, scZ)` 按有符号数升序。
- 总长 `8 + 8*count`；空 LOD0 回 `count=0` 的 8 字节。

启用 `/macro` 时，头、坐标和调色板就绪即可请求大块。仅当单帧直取不可用、确实需要偏移时才取 `/index`（同一快照只加载一次）；换快照即取消旧加载，不复用偏移。不能从坐标证明旧网格仍有效时，保留画面并逐块替换。`/coords` 不可用则回退 5.4，`/index` 也不存在则按 5.3 读 Range；`/macro` 不存在则改为单超区块读取。

### 5.5 `GET`/`HEAD` `/api/v1/worlds/{world}/macro`

一次请求取回一整片相邻超区块的同一远景 LOD 帧，供高空俯瞰「大块秒铺」。只是对同一快照里已有 VMAP 帧的**原字节聚合**，服务端不解压、不重压；`.vmap` 磁盘格式不变。

请求：

```text
GET /api/v1/worlds/{world}/macro?lod=<1|2|3|4>&mx=<int>&mz=<int>&span=<8|16>
```

- `lod`：只允许 `1`、`2`、`3`、`4`。
- `span`：只允许 `8`（8×8 超区块 = 512×512 格）或 `16`（16×16 超区块 = 1024×1024 格）。
- `mx` / `mz`：有符号 32 位十进制整数（可带前导 `-`，不允许 `+`、前导零、小数）。覆盖 `scX ∈ [mx*span, mx*span+span-1]`、`scZ ∈ [mz*span, mz*span+span-1]`（按 64 位整数计算，不回绕）。
- 任一参数缺失、格式非法或不在白名单内：`400`。未知世界：`404`。

响应头：

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Encoding: identity
Cache-Control: no-cache, no-transform
Accept-Ranges: none
ETag: "…"
```

- 强 ETag 与同一快照的 `map.vmap` `ETag` 是**同一个字符串**。客户端应带 `If-Match: <ETag>`：不符 → `412`（带当前 `ETag`、`Accept-Ranges: none`、`Content-Encoding: identity`，JSON 错误体），按 5.3 第 5 步重建快照。`If-None-Match` 弱比较命中 → `304`，无实体。顺序先 `If-Match` 后 `If-None-Match`。
- 不支持 Range（忽略 `Range` / `If-Range`），`HEAD` 回与 `GET` 相同的头与 `Content-Length`，无实体。
- 响应总长（含头）上限 16 MiB，超出回 `413`（正常地图远低于此值：真实 8×8 大块 LOD2 约 23 KB、LOD4 约 6 KB）。

正文为 **YMCR v1**，全部小端：

| 偏移 | 类型 | 字段 |
|---:|---|---|
| 0 | 4 字节 ASCII | `YMCR` |
| 4 | u8 | `version` = 1 |
| 5 | u8 | `lod`（1/2/3/4，等于请求值） |
| 6 | u8 | `span`（8/16，等于请求值） |
| 7 | u8 | 保留，0 |
| 8 | i32 | `mx` |
| 12 | i32 | `mz` |
| 16 | u16 | `count`：实际存在的子超区块数，`0..span²` |

随后 `count` 条变长记录，按 `(scX, scZ)` 升序：

| 类型 | 字段 |
|---|---|
| u8 | `localScX`（`0..span-1`，`scX = mx*span + localScX`） |
| u8 | `localScZ`（`0..span-1`） |
| u32 | `compressedSize` |
| u32 | `uncompressedSize` |
| u32 | `crc32`：原 VMAP 目录项的 IEEE CRC32（对压缩字节） |
| `compressedSize` 字节 | 原 VMAP 帧（单个 Zstd 帧），与 `map.vmap` 中该目录项区间逐字节相同 |

- 区域内没有任何超区块时为合法的 18 字节空包（`count = 0`），状态 `200`。
- 客户端必须严格校验：魔数、`version = 1`、`lod`/`span`/`mx`/`mz` 与请求一致、`localScX`/`localScZ` 在范围内且不重复、记录恰好读到正文末尾（无尾随字节）。每帧按 `vmap-spec-v1.md` 校验 CRC32、单帧边界与解压长度后，按对应 LOD 网格解码。
- 调色板 id 引用**同一快照**的调色板；不同 ETag 的大块与调色板不得混用。

客户端回退：`/macro` 返回 `404`（老服务端，或只托管静态 `map.vmap` 的对象存储）时，标记本服务器不支持大块聚合，改为 5.6 的逐帧读取（必要时回退到 Range）；`503`/`429`/`5xx` 为临时故障，可对同一 ETag 退避重试。收到非空 `map_updated.superChunks` 时，包含所列 `(scX, scZ)` 的大块（`floor(scX/span)`, `floor(scZ/span)`）与该坐标的逐块帧一并失效。

### 5.6 `GET`/`HEAD` `/api/v1/worlds/{world}/frame?lod=0&x=-2&z=3`

`lod` 为 0..4，`x/z` 为有符号 i32 超区块坐标（十进制格式同 5.5）。非法参数 400。快照存在但无此帧返回 **204**；未知世界或没有此路由为 **404**。成功的 200 正文是小端 `[u32 uncompressedSize, u32 crc32]` 加原 Zstd 帧；CRC32 针对压缩字节。与 `/macro` 相同：identity、无 Range、强 ETag；先检查 If-Match（412），再检查 If-None-Match（304）。客户端遇 404 回退到原目录 + Range，遇 412 重建快照，不因旧快照的并发响应关闭路由。

**版本缓存**：上述 `/coords`、`/index`、`/macro`、`/frame`（以及 5.8 的 `/overview`，`v` 取其复合 ETag；5.7 的 `/shards`、`/palette`、`/coords?sx=&sz=`，`v` 取各自的 ETag；分片世界的 `/frame`、`/macro` 可取分片或世界 ETag）均可附加 `v=<完整快照 ETag 去引号>`。与实际服务的快照一致时返回 `public, max-age=604800, immutable, no-transform`（7 天），否则保持原来的 no-cache 策略；条件检查不变，412 始终 no-store。若 `map.vmap`（分片世界另有 `/shards`、`/palette`，其 200/304/412/HEAD 响应同样带此头）响应宣告 `X-YuiAtlas-If-Match: v`，客户端可在上述版本 URL 加 `&if-match=v`，将 `v` **作为强 If-Match 前置条件**，版本不同必定 412。此形式避免 Chromium 对显式 If-Match 请求头绕开 HTTP 缓存；未宣告的服务端及所有 Range 读取仍使用标准条件头。

### 5.7 分片存储（`ShardedVmapStore`）

服务端可以把一个世界存成多个独立的 VMAP 分片文件：分片 `(sx, sz)` 覆盖超区块 `scX ∈ [sx*64, sx*64+63]`、`scZ ∈ [sz*64, sz*64+63]`，即 `sx = floor(scX / 64)`（`shardSpan` = 64）。所有分片共用一份只追加的全局调色板，状态/群系 id 在分片间一致。

三种强 ETag（均带引号）：

- **世界 ETag**：任一分片或调色板变化即变。分片世界的 `map.vmap`、`/index`、世界级 `/coords`、`/shards` 都用它，与 `/meta` 里该世界的 `etag` 相同。
- **分片 ETag**：只随该分片变化，别的分片更新**不会**让钉在它上的 `If-Match` 失败。`/coords?sx=&sz=` 用它；`/frame`、`/macro` 默认用它。
- **调色板 ETag**：只随调色板增长变化。`/palette` 用它。

分片世界上 5–5.6 的路由照常可用：

- `map.vmap` 与 `/index` 是服务端把全部分片拼成的虚拟标准 v1 文件（兼容视图），**最多 20 万个超区块**（旧前端的 100 万条目录项上限，每个超区块有 5 个 LOD），超出回 `413`，客户端应改用本节接口。读取中某个分片换代：响应头未发出则 `412`（带当前世界 `ETag`），已发出则直接断开连接；两种都按 5.3 第 5 步重来。服务端不会把两代字节拼进同一响应。
- 世界级 `/coords`（不带 `sx`/`sz`）不生成虚拟目录，按分片聚合，不受兼容视图上限限制，顺序仍为 `(scX, scZ)` 有符号全局升序，ETag = 世界 ETag。服务端只用同一代世界视图里的分片拼装；分片不断变化、无法拼出一致结果时回 `503` + `Retry-After: 1`。
- `/frame` 与 `/macro` 只读所在分片（一个大块恰落在一个分片内），不受兼容视图上限限制。分片不存在等同于没有帧：`/frame` 回 `204`，`/macro` 回 `count = 0` 的空包。它们**同时接受分片 ETag 与世界 ETag**：
  - `If-Match` 头，或 `v=<去引号 ETag>&if-match=v`，钉的是哪个就按哪个比较，响应 `ETag` 也回那个；两个都不符回 `412`。
  - 只带 `v=` 时同理：`v` 等于哪个就回哪个，并且是 immutable 缓存（见 5.6 版本缓存）。
  - 什么都不带时回分片 ETag；分片不存在时回世界 ETag。
  - `If-None-Match` 命中分片或世界 ETag 都回 `304`，`ETag` 为被命中的那个。

#### 5.7.1 `GET`/`HEAD` `/api/v1/worlds/{world}/shards`

分片清单。`Content-Type: application/json; charset=utf-8`，`Cache-Control: no-cache`，强 ETag = 世界 ETag，支持 gzip 协商（`Vary: Accept-Encoding`）。`If-Match` 不符回 `412`，`If-None-Match` 命中回 `304`；`v=` / `if-match=v` 同 5.6。未知世界或未分片的世界回 `404`。

```json
{
  "shardSpan": 64,
  "worldEtag": "\"9f…\"",
  "paletteEtag": "\"5c…\"",
  "shards": [
    {"x": -1, "z": 0, "etag": "\"ab…\"", "count": 812}
  ]
}
```

- `shards` 按 `(x, z)` 升序。`x`/`z` 是**分片坐标**，`count` 是该分片的超区块数。
- `worldEtag`、`paletteEtag`、`etag` 是**含双引号**的字符串值，和响应头里的写法一样，可以直接放进 `If-Match`。

#### 5.7.2 `GET`/`HEAD` `/api/v1/worlds/{world}/palette`

全世界共享的调色板。正文是 8 字节头（小端 `u32 uncompressedSize, u32 crc32`，CRC 针对压缩字节）加一个 Zstd 帧，头部格式与 5.6 `/frame` 相同；解压后就是 `vmap-spec-v1.md` 里调色板区的原始内容。`Content-Encoding: identity`，`Cache-Control: no-cache, no-transform`，强 ETag = 调色板 ETag，不支持 Range；条件请求与 `v=` 同 `/frame`。未知世界或未分片的世界回 `404`。

调色板只追加，新版是旧版的超集，客户端持有的调色板只要包含分片使用的所有 ID 即可解码（更新的调色板也可读旧分片）；发现 id 越界时重新拉 `/palette`。

#### 5.7.3 `GET`/`HEAD` `/api/v1/worlds/{world}/coords?sx={sx}&sz={sz}`

只取一个分片的 YCR1（格式同 5.4.1，只含该分片的坐标）。强 ETag = 该分片 ETag，其余（gzip 协商、`Vary`、`Accept-Ranges: none`、条件请求、`v=` / `if-match=v`）同 5.4.1。

- `sx`/`sz` 是分片坐标，十进制规范写法：可以带 `-`，不能写 `+`、前导零、`-0` 或小数，取值 `[-33554432, 33554431]`。只给一个或任一不合法回 `400`；未知世界或未分片的世界回 `404`。
- **分片不存在**：请求带任意 `If-Match`（包括 `*`）或 `if-match=v` 时回 `412`；否则回 `204`，`Cache-Control: no-cache`，不带 ETag。

客户端流程：

1. `GET /shards`，记下 `worldEtag`、`paletteEtag` 与每个分片的 `etag`。
2. `GET /palette`，带 `If-Match: <paletteEtag>`；`412` 就重新拉清单。
3. 对需要的分片 `GET /coords?sx=&sz=`、`/frame`、`/macro`，带 `If-Match: <该分片 etag>`，可以并行。`412`：只丢弃这一个分片，重新拉清单拿它的新 ETag；`204`（`/coords?sx=&sz=`）：分片已经没了。

### 5.8 `GET`/`HEAD` `/api/v1/worlds/{world}/overview?level={0..7}&x={x}&z={z}`

2D 俯视瓦片金字塔（类似卫星图），供高空俯瞰全图；服务端旁路生成，不改 `.vmap`。只有分片世界提供：未知世界、未分片世界或服务端未启用此功能回 `404`（客户端据此回退到纯 3D）。

- 每张瓦片 **512×512 像素**。`level` 0 每像素 4 格（取 LOD2 帧），瓦片覆盖 2048×2048 格（32×32 超区块，半个分片）；`level` 每加 1，每像素格数翻倍：level `k` 每像素 `4·2^k` 格，瓦片边长 `T = 2048·2^k` 格，覆盖方块 `X ∈ [x·T, (x+1)·T)`、`Z ∈ [z·T, (z+1)·T)`（向下取整划分，负坐标同理）。level 7 一张覆盖 262144 格。
- `level` 为 `0..7`，`x`/`z` 为规范十进制 i32（同 5.7.3：无 `+`、无前导零、无 `-0`），且瓦片范围换算成超区块后不越出 i32；否则 `400`。
- 像素：图像行对应 +Z（第 0 行是最北），列对应 +X。每像素取所覆盖区域的代表地表（level 0 为该 LOD2 格；上层为四个子像素按高度取下中位数），颜色为烘焙资源里该方块向上面的贴图平均色乘群系染色（水面、熔岩取流体贴图），再按该层比例尺的高度差做西北光源的山体阴影（hillshade，水面不加阴影）。没有数据的像素透明。下界沿用 3D 的去顶棚地表。
- 方块光：上层取有效子像素的最大方块光，只有一个子像素亮灯时衰减一级。v2 将光级 `bl`（0..15）编码为 `alpha = 140 + floor((bl·115 + 7)/15)`，无数据为 0。客户端不预乘 alpha，采样值低于 0.5 时丢弃，否则按 `clamp((alpha - 140)/115, 0, 1)`（字节值）解码并不透明绘制。
- 编码：含任意 alpha 非 255 的像素→ `image/png`（带 alpha）；整张不透明时服务端取 PNG 与 JPEG 中较小的一个（`Content-Type: image/png` 或 `image/jpeg`）。客户端按 `Content-Type` 或直接交给图片解码器。
- 瓦片内没有任何分片 → `204`（带 ETag，无实体）。其余 `200`。
- **复合强 ETag**：`"o" + SHA-256(文本) 的前 32 个小写十六进制字符`，UTF-8 文本为 `yuiatlas-overview-v3:{resourcesHash}:{level}:{x}:{z}`，后接瓦片内每个分片（按分片 `(x, z)` 有符号升序）一行 `\n{sx},{sz},{分片 ETag，含双引号}`。`resourcesHash` 同 `/meta`，分片 ETag 同 `/shards` 清单或 WebSocket `shards`。level 0 所含分片为 `(floor(x/2), floor(z/2))`，level `k ≥ 1` 为 `sx ∈ [x·2^(k-1), (x+1)·2^(k-1))`（z 同理）。任一所含分片换代或资源包变化，该瓦片的 ETag 即变；别的分片不影响它。客户端据清单自行算出该值放进 `v=`。
- 条件请求与版本缓存同 5.6：`If-Match` / `v=…&if-match=v` 不符 `412`；`If-None-Match` 命中 `304`；`v` 等于当前复合 ETag（去引号）时 `Cache-Control: public, max-age=604800, immutable, no-transform`，否则 `no-cache`。不支持 Range。
- 生成在后台有界线程池里进行（不碰游戏线程），结果按内容寻址落盘缓存，插件重载、服务器重启后直接复用；增量更新只让变动超区块所在的 level 0 瓦片及其祖先重新生成。还没生成好的瓦片回 `503` + `Retry-After: 1`（颜色表尚未就绪时为 `Retry-After: 2`），客户端退避重试即可，期间可先显示上层或已缓存的瓦片。

### 5.9 群系与结构搜索 `/api/v1/worlds/{world}/explorer`

查询世界里已生成的结构和群系，网页、脚本和 AI 都用这组接口。由 `config.yml` 的 `explorer.enabled` 开启，**默认关闭**；关闭时服务端不扫描、不建索引，以下路由全部 `404`。

数据来自服务端对 region 文件的后台索引：只含完整生成的区块，不含未探索地形；新区块在服务器存盘后的下一轮更新（约 5 分钟一轮）才会出现。世界坐标单位均为方块。

通用约定：

- `404`：功能未开启、世界未知或其索引不可用、ID 不存在、**ID 被服主隐藏**。几种情况的响应完全相同。隐藏项不会出现在任何响应里，包括数量。
- `400`：参数不合法。`503` + `Retry-After: 1`：查询繁忙或索引正在更新，稍后重试。
- `Cache-Control: no-cache`，强 ETag 随索引内容、隐藏规则、显示名和查询参数变化；`If-None-Match` 命中回 `304`。接受 gzip 时 `Content-Encoding: gzip`（ETag 不变），`Vary: Accept-Encoding`。不支持 Range，也不支持 `v=` 长期缓存，避免隐藏后旧内容仍留在中间缓存。
- CORS、连接数上限和错误体同第 1、3 节，不鉴权。

#### 5.9.1 目录 `GET /api/v1/worlds/{world}/explorer`

| 参数 | 取值 | 默认 |
|---|---|---|
| `kind` | `structures` \| `biomes`，只要其中一类（另一类返回 `[]`） | 两类都要 |
| `source` | `all` \| `vanilla` \| `datapack` | `all` |
| `q` | 关键词，不分大小写，匹配 ID 或显示名的一部分，最长 64 字符 | 不过滤 |

```json
{
  "world": "world",
  "complete": true,
  "gridBlocks": 64,
  "structures": [
    {"id": "minecraft:village_plains", "name": "平原村庄", "source": "vanilla", "count": 12},
    {"id": "mypack:sky_tower", "name": "Sky Tower", "source": "datapack", "count": 3}
  ],
  "biomes": [
    {"id": "minecraft:plains", "name": "平原", "source": "vanilla", "count": 845}
  ]
}
```

- 两个数组按 `id` 升序。`id` 是完整注册表 ID，可能含 `/` 和 `.`。
- `source`：命名空间为 `minecraft` 记为 `vanilla`，其余记为 `datapack`。
- `name`：服主自定义名称优先，其次内置中文名，都没有时由 ID 末段转写。接口不区分语言；内置网页的英文界面遇到含汉字的名称（内置的或服主写的）会改用 ID 末段转写，不含汉字的自定义名称两种界面都显示。
- `count`：结构为起点个数，群系为网格数。
- `complete`：首次全量扫描是否已完成。为 `false` 时没搜到不代表不存在。

#### 5.9.2 位置 `GET /api/v1/worlds/{world}/explorer/{structures|biomes}`

| 参数 | 取值 | 默认 |
|---|---|---|
| `id` | 完整 ID，必填，建议百分号编码 | — |
| `x`、`z` | 整数方块坐标，`-30000000..30000000` | `0` |
| `limit` | `1..50000` | `1000` |

结果按到 (`x`, `z`) 的水平距离由近到远排列，只返回前 `limit` 条；`total` 是总数，`truncated` 表示还有更远的没返回。要查别处就换 `x`/`z` 再请求。

```json
{"world": "world", "kind": "structures", "id": "minecraft:village_plains", "name": "平原村庄", "source": "vanilla",
 "total": 12, "truncated": true, "points": [[120, 71, -340], [-512, 68, 96]]}
```

```json
{"world": "world", "kind": "biomes", "id": "minecraft:plains", "name": "平原", "source": "vanilla",
 "total": 845, "truncated": true, "gridBlocks": 64, "cells": [[0, 0], [-1, 0]]}
```

- `points`：`[x, y, z]`，结构全部部件外包盒的中心。
- `cells`：`[cx, cz]`，覆盖方块 `X ∈ [cx·gridBlocks, (cx+1)·gridBlocks)`，Z 同理；中心为 `cx·gridBlocks + gridBlocks/2`。格内至少一个区块属于该群系就会列出，所以同一格可能出现在多个群系里。主世界与末地取地表附近的主要群系，另含洞穴群系；下界计入所有高度。

示例：找离出生点最近的 3 个村庄。

```bash
curl "https://map.example.com/api/v1/worlds/world/explorer?kind=structures&q=village"
curl "https://map.example.com/api/v1/worlds/world/explorer/structures?id=minecraft%3Avillage_plains&x=0&z=0&limit=3"
```

## 6. WebSocket `GET /ws/v1/live`

握手要求 `GET`、`Upgrade: websocket`、`Connection` 含 `upgrade`、`Sec-WebSocket-Version: 13`、`Sec-WebSocket-Key` 为 16 字节的标准 Base64。不协商扩展和子协议。不接受 URL token。

失败：缺升级语义或版本不是 13 → `426`（带 `Upgrade: websocket` 与/或 `Sec-WebSocket-Version: 13`）；key 非法 → `400`；`Origin` 不允许 → `403`；服务器正在关闭或 WebSocket 已达 128 → `503` + `Retry-After: 5`。

成功 `101 Switching Protocols`，`Sec-WebSocket-Accept` 按 RFC 6455。服务端帧不掩码；客户端帧必须掩码。

握手后服务端**先**发送一条文本 `snapshot`（插到写队列头），再转发期间积压的广播。快照生成失败则关闭码 `1011`，原因 `snapshot unavailable`，此时没有可用快照，客户端应重连。

### 6.1 服务端文本消息

均为一条完整 UTF-8 文本帧（实现侧不把业务消息分片）。未知 `type` 应忽略。客户端发来的文本/二进制帧会被校验后**丢弃**，没有订阅或 RPC。

**snapshot**（仅连接建立后的首条业务消息）：

```json
{
  "type": "snapshot",
  "version": "0.1.0",
  "players": [],
  "worlds": {
    "world": {"time": 6000, "raining": false, "thundering": false}
  },
  "markers": {
    "world": [{"id": "a1b2c3d4", "label": "出生点", "x": 0.5, "y": 64.0, "z": 0.5}]
  }
}
```

`worlds` 的键是全部已配置世界。尚未收到动态更新时 `time` 为 `0`，天气为 `false`。`time` 是游戏刻，不是 `meta.timeMs`。性能监控开启时另带 `"health": {…}`，结构同 4.6；关闭时没有此字段。

**players**（名单相对上次推送有变化才发）：

```json
{"type": "players", "players": [{"uuid": "…", "name": "Steve", "world": "world", "x": 1.0, "y": 64.0, "z": 2.0, "yaw": 0.0, "pitch": 0.0}]}
```

整体替换本地玩家表，不要按 uuid 合并漏删。

**world_state**（该世界的时间或天气与上次不同才发）：

```json
{"type": "world_state", "world": "world", "time": 6100, "raining": true, "thundering": false}
```

这是动态游戏时间与天气的唯一推送通道。不要轮询 `/status` 取时间。断线期间的中间刻会丢，重连后的 `snapshot.worlds` 为当前值。

**server_health**（性能监控开启时，每次采样后）：

```json
{"type": "server_health", "health": {"folia": true, "regionCount": 12, "regions": []}}
```

`health` 是与 4.6 结构相同的完整对象（上例省略了部分字段），整体替换。监控关闭时从不推送。

**map_updated**（发布或 compact 之后）：

```json
{"type": "map_updated", "world": "world", "etag": "\"0123…cdef\"", "generation": 4, "superChunks": [[1, -2]]}
```

`etag` 含引号，与随后 `map.vmap` 的 `ETag` 头一致。全图扫描期间不再每个 region 发布一次：服务端按批（默认累计 16 个 region 或距上次提交约 12 秒）合并写入并只发一条 `map_updated`，扫描结束后按 `compact-dead-ratio` 最多 compact 一次，客户端因此不会在扫图期反复遇到 `412`。`superChunks` 为 `[scX, scZ]` 列表。compact 时**必定**为 `[]`，表示偏移已全部作废（见 5.3 第 9 步）。增量发布列出本次写入的超区块。分片世界另带 `paletteEtag` 和 `shards`；后者仅列受影响的分片，元素结构与 `/shards` 清单相同。跨片写入部分成功时也会通知：`superChunks: []` 让旧客户端重新同步，分片客户端按 `shards` 刷新。

**markers_updated**（该世界标记增删成功后）：

```json
{"type": "markers_updated", "world": "world", "markers": []}
```

`markers` 是该世界的完整新列表，整体替换。

**marker_sets_updated**（插件改动了该世界的标记图层，见第 9 节）：

```json
{"type": "marker_sets_updated", "world": "world"}
```

不带内容，客户端按需重新 `GET /api/v1/worlds/{world}/marker-sets`（带条件请求即可）；网络错误或 5xx 应退避重试，`404` 表示服务端不支持。服务端把同一世界约 250 ms 内的连续改动合并为一条；只对已启用的世界推送。断线重连后的 `snapshot` 不含图层，客户端应自行重新拉取当前世界。

### 6.2 保活、慢消费者、必须重连

- 读空闲约 30 秒发 ping；客户端应按 RFC 回 pong（浏览器通常自动回）。连续约 75 秒没有任何入站帧则服务端发 `1001` / `idle timeout`。
- 关闭服务时发 `1001` / `server shutting down`。
- 每个会话待写队列超过 **256 帧**或 **8 MiB** 即判定慢消费者并**直接断开**（不一定有关闭帧）。写阻塞超过 20 秒也会被巡检掐断。
- 单条入站消息（含分片合计）超过 4 KiB：关闭码 `1009`。协议错误 `1002`，关闭原因或完整文本消息非法 UTF-8 为 `1007`。文本字符可跨分片，分片间可插入 ping/pong。控制帧必须 FIN 且 ≤125 字节。
- 慢消费者**不会**收到补洞或恢复流。断开后必须重新握手；新连接的第一条业务消息才是新 `snapshot`。不要沿用断线前的目录偏移，除非之后的 `map.vmap` `If-Match` 仍成功。队列被丢弃的 `map_updated` / `world_state` 不会补发。

## 7. 深链

游戏内 `/yuiatlas link` 生成（`public-url` 无末尾 `/`）：

```text
{publicUrl}/?world={urlEncode(worldId)}&x={floor(x)}&y={floor(y)}&z={floor(z)}
```

`x`/`y`/`z` 为坐标向下取整后的十进制整数，不是超区块坐标。定位只认这四个 query。另可附加 `lang=zh-CN|en` 与 `theme=light|dark` 指定本次打开的语言与主题，优先于访客自己的选择和服务端默认值，其他取值忽略。例：

```text
https://map.example.com/?world=world_nether&x=-13&y=64&z=200
```

世界 id 用 `application/x-www-form-urlencoded` 的 UTF-8 百分号编码（空格为 `+` 与否由编码器决定；路径段编码与此不同，请求 `/api/v1/worlds/…` 时按第 1 节编码）。该链接不包含 token。

## 8. 客户端不得假设的事

- 除 `/api/v1/status` 外，任何路由（含 WebSocket 与 VMAP）都不会校验 Bearer。token 不是地图内容的访问控制。
- 响应、错误体、WebSocket 文本和 `resourcePacks` 都不含服务器绝对路径。不要解析日志或自造缓存 URL。
- `/status`、`/players` 与 `/health` 不可用条件请求缓存。`/meta` 的 ETag 会随在线人数、`timeMs` 和世界快照变化。
- 内置静态资源、`baked.json`、`/index`、`/coords`、`/shards`、`/marker-sets` 与 `/explorer` 可协商 gzip；`map.vmap`、`/palette`、`/frame` 与 `/macro` 永远 identity，对 VMAP 再压缩会破坏 Range 与 CRC。`/overview` 是已压缩的图片，不做传输压缩。
- 分片世界里，世界 ETag、分片 ETag 和调色板 ETag 是三个不同的校验器；只有 `/frame`、`/macro` 同时接受分片与世界 ETag，其余路由只认自己那一个。
- `superChunkCount`、`generation`、`fileSize` 不能代替带 `If-Match` 的字节读取。

## 9. 插件扩展

其他服务端插件可以往地图里加标记图层、往地图页注入脚本与样式。HTTP 依旧只读：内容只能由服务端插件经 Java/Kotlin API 写入，网页和外部客户端无法改动。

### 9.1 服务端 API

YuiAtlas 启用时把 `org.tsl.yuiatlas.api.YuiAtlasApi` 注册进 Bukkit `ServicesManager`，停用时注销（`unregisterAll`）并清空全部注册内容。附属插件在 `plugin.yml` 里 `depend`（或 `softdepend`）`YuiAtlas`，然后：

```kotlin
val atlas = server.servicesManager.load(YuiAtlasApi::class.java) ?: return
val road = LineMarker("r1", "中央大道", null, listOf(Point3d(0.0, 64.0, 0.0), Point3d(200.0, 64.0, 0.0)), "#f0a030")
// id, label, owner, toggleable, defaultHidden, sorting, markers
atlas.putMarkerSet("world", "roads", MarkerSetSpec("roads", "道路", "yuiroad", true, false, 0, mapOf("r1" to road)))
```

- 方法全部线程安全、不阻塞，可在任意异步或区域线程调用。注册内容只在内存里，`/yuiatlas reload` 不清空，服务器重启后由附属插件重新注册。附属插件停用时应调用 `clearMarkerSetsByOwner(owner)` 与 `unregisterWebExtension(namespace)`。
- `worldIds()`：当前启用的世界 id；`publicUrl()`：配置的 `web.public-url`（无末尾 `/`），未配置为 `null`。
- `putMarkerSet(world, setId, set)` 整体替换一个图层（内容不变时不推送）；`removeMarkerSet`；`clearMarkerSetsByOwner(owner)` 清掉所有世界里该 owner 的图层。可以给尚未启用的世界登记图层，但只有启用的世界能通过 HTTP 读到、收到推送。
- 校验失败抛 `IllegalArgumentException`，超出容量（每世界 256 个图层、每图层 20000 个标记 / 200000 个点，序列化 JSON 每图层 8 Mi / 每世界 32 Mi / 全部 64 Mi 字符，扩展资源单个 32 MiB / 合计 256 MiB）抛 `IllegalStateException`：
  - `setId`、标记 id、`owner`：1..128 个 ASCII 字母数字或 `_ . : -`，首字符为字母数字；`markers` 的键必须等于标记 id。
  - `label`（图层与标记）单行、非空白、最多 128 字符；`detail` 最多 4000 字符，可含换行。网页端一律当纯文本显示。
  - 颜色只接受 `#RGB`、`#RRGGBB`、`#RRGGBBAA`、`rgba(r, g, b, a)`（r/g/b 为 0..255 整数，a 为 0..1）。
  - `iconUrl` 只接受 `data:image/svg+xml;base64,…`、`data:image/png;base64,…`（最长 64 KiB）或本服务的扩展资源路径 `/api/v1/ext/{namespace}/{path}`；拒绝 `javascript:`、`http(s):`、协议相对地址和其他任何形式。
  - 坐标有限；`0 ≤ minDistance ≤ maxDistance`（`maxDistance` 可为正无穷）；`alpha`、`fillAlpha` 在 0..1；`lineWidth` 在 (0, 64]；折线至少 2 点，多边形至少 3 点；`maxY` 为空或 ≥ `minY`；`iconAnchorX/Y` 在 0..512。
- 网页扩展：`registerWebAsset(namespace, path, contentType, bytes)` 注册资源；命名空间为 1..64 个 ASCII 字母数字或 `_ -`，首字符须为字母数字；路径最长 1024 字符，共 1..16 段、以 `/` 分隔，每段 1..128 个 ASCII 字母数字或 `_ . -` 且首字符为字母数字或 `_`（因此不会出现 `.`、`..`、空段或隐藏文件）。类型白名单：`text/javascript`（`application/javascript` 同义）、`text/css`、`application/json`、`text/plain`、`image/png|svg+xml|webp|jpeg|gif`、`font/woff2|woff`、`application/wasm`、`application/octet-stream`，参数只允许 `charset=utf-8`。`registerWebScript` / `registerWebStyle` 只能登记已注册且类型分别为 JavaScript / CSS 的资源。`unregisterWebExtension(namespace)` 移除该命名空间的全部资源与登记。
- 发布 Jar 里的 Kotlin 运行时已重定位，公共 API 对调用方（Java 或 Kotlin）而言是普通 Java 类：只能按位置传参、不能用具名参数，构造器提供 `@JvmOverloads` 生成的尾部默认参数重载（如上例 `LineMarker` 省略了 `alpha` 之后的参数）；要设置中间的参数，就把它之前的参数全部写出。

### 9.2 `GET /api/v1/worlds/{world}/marker-sets`

未知世界 `404`。已知世界没有图层时 `200` 且正文 `[]`。`Cache-Control: no-cache`，强 ETag 为正文 UTF-8 字节 SHA-256 前 32 个十六进制字符；条件请求与 `v=` 同 5.6；接受 gzip 时 `Content-Encoding: gzip`（ETag 不变），`Vary: Accept-Encoding`，不支持 Range。

正文是按 `(sorting, id)` 升序的图层数组：

```json
[
  {
    "id": "roads", "label": "道路", "owner": "yuiroad", "toggleable": true, "defaultHidden": false, "sorting": 0,
    "markers": [
      {"type": "poi", "id": "p1", "label": "车站", "detail": null, "x": 10.5, "y": 64.0, "z": -3.0,
       "iconUrl": "/api/v1/ext/yuiroad/icons/station.svg", "iconAnchorX": 16, "iconAnchorY": 16,
       "minDistance": 0.0, "maxDistance": 2000.0, "listed": true},
      {"type": "line", "id": "r1", "label": "中央大道", "detail": null, "points": [[0.0, 64.0, 0.0], [200.0, 64.0, 0.0]],
       "color": "#f0a030", "alpha": 1.0, "lineWidth": 2.0, "depthTest": false, "minDistance": 0.0, "maxDistance": null, "listed": true},
      {"type": "shape", "id": "z1", "label": "主城", "detail": "多行\n说明", "polygon": [[0.0, 0.0], [64.0, 0.0], [64.0, 64.0]],
       "minY": 60.0, "maxY": 90.0, "lineColor": "#ffffff", "fillColor": "rgba(80, 160, 255, 0.5)", "fillAlpha": 0.25,
       "lineWidth": 2.0, "depthTest": false, "minDistance": 0.0, "maxDistance": null, "listed": false}
    ]
  }
]
```

- 标记按注册顺序排列；`type` 为 `poi` | `line` | `shape`，未知类型应忽略。
- `maxDistance` 为 `null` 表示不限远。距离裁切用相机眼点到标记的距离：兴趣点取其坐标，折线与多边形取外包盒上的最近点。
- `points` 为 `[x, y, z]`，`polygon` 为水平面上的 `[x, z]`，位于 `minY`；`maxY` 非空时画成立体框（底面、顶面与竖边）。
- `depthTest` 为兼容 BlueMap 而保留：当前网页矢量层始终叠加在地形之上。
- `listed: true` 的标记出现在侧边栏「查找 · 地标」列表里（可搜索、点击定位）。

### 9.3 网页扩展资源

`GET /api/v1/ext/manifest.json`：`no-cache` + 强 ETag（同 `/meta`），按注册顺序列出要自动加载的资源路径（站内绝对路径）：

```json
{"scripts": ["/api/v1/ext/yuiroad/search.js"], "styles": ["/api/v1/ext/yuiroad/search.css"]}
```

`GET /api/v1/ext/{namespace}/{path…}`：返回注册时的字节，`Content-Type` 为规范化后的注册类型（文本类带 `; charset=utf-8`），强 ETag 为类型与内容的摘要（同一字节改注册成别的类型 ETag 也会变），`Cache-Control: no-cache`，`If-Match` 不符 `412`、`If-None-Match` 命中 `304`，不支持 Range。命名空间或任一路径段不合法（含 `.`、`..`、空段、隐藏文件、`\`，不论是否百分号编码）以及未注册的资源一律 `404`；这些路由只查内存注册表，从不访问文件系统。

地图页在 `window.yuiAtlas` 就绪后请求清单（`404`、非 JSON 或网络错误时静默跳过，例如纯静态托管），只接受 `/api/v1/ext/` 前缀且解析后与页面同源的条目，相对页面基址解析（兼容子路径反向代理），先插入样式再按顺序插入脚本（经典脚本、`async = false`），同一地址每页只插入一次。

### 9.4 前端桥接 `window.yuiAtlas`

扩展脚本运行在地图页内，通过冻结的 `window.yuiAtlas` 对象（`version: 1`）与地图交互：

| 成员 | 说明 |
|---|---|
| `getWorld(): string \| null` / `getWorlds(): WorldMeta[]` | 当前世界 id / 世界列表（同 `/meta` 的 `worlds`） |
| `getCamera()` | `{ mode, x, y, z, yaw, pitch, distance }`：`mode` 为 `orbit` \| `top` \| `fly` \| `diorama`；坐标为环绕焦点（飞行模式为眼点）；`yaw`、`pitch` 为角度（度），`yaw` 0 朝北（-Z）、顺时针为正 |
| `flyTo(x, y, z, distance?)` | 平滑飞到某点；坐标非有限数抛 `TypeError` |
| `selectWorld(worldId)` | 切换到已知世界，未知 id 忽略 |
| `project(x, y, z): [number, number] \| null` | 世界坐标 → 视口 CSS 像素，不在画面内为 `null` |
| `addClientLayer(id, spec)` / `removeClientLayer(id)` | 纯前端图层：`spec` 与 9.2 的图层结构相同（`id` 取参数，`markers` 可为数组或按 id 的对象，可选 `world` 限定世界），校验规则同服务端，非法标记被丢弃；绝不被 `marker_sets_updated` 覆盖 |
| `on(event, listener): () => void` | 事件：`ready`（参数为桥接对象；晚订阅也会异步收到一次）、`worldChanged`（新世界 id，在相机与数据已切到新世界后发出）、`cameraMove`（同 `getCamera()`，相机变化的帧才发）。监听器里再触发的事件排在当前事件之后，所有监听器看到的顺序一致。返回取消订阅函数；监听器抛错只记日志 |
| `getOverlayRoot(): HTMLElement` | 铺满地图视口、自身不拦截指针的容器，挂扩展按钮与浮层；其直接子元素可接收点击 |

侧边栏「图层」在存在可开关（`toggleable`）图层时多出对应开关，没有时不显示；开关状态在图层刷新与切换世界后保留。兴趣点点击或在顶栏搜索中选中任一 `listed` 标记，会弹出纯文本详情（`textContent`），底部带坐标与复制按钮；点击平面多边形（`maxY` 为空）同样弹出，坐标取点击处，高度未知记为 `~`。右键或长按地形会弹出该方块的坐标。`addClientLayer` 的标记可带可选字段 `link`；没有时取 `detail` 中的第一个网址。仅 `http(s):` 且不含账号信息的地址会显示「打开链接」，其余忽略。折线与多边形画在地图上方的高 DPI 二维画布上，按距离裁切。
