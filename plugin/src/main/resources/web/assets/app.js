/* YuiAtlas 内嵌状态页脚本 —— 零依赖；动态内容一律走 DOM API + textContent，不使用 innerHTML。
 * 数据契约：GET api/v1/meta -> { version, serverName, resourcesHash, worlds: WorldStat[], onlinePlayers, timeMs }
 *           GET api/v1/players -> LivePlayer[]（{ uuid, name, world, x, y, z, yaw, pitch }） */
(() => {
  "use strict";

  const REFRESH_MS = 15000;
  const MAX_BACKOFF_MS = 120000;
  const TIMEOUT_MS = 8000;
  const API = "api/v1/";

  const $ = (id) => document.getElementById(id);
  const ui = {
    status: $("sync-status"),
    statusText: $("sync-text"),
    refresh: $("refresh-btn"),
    statPlayers: $("stat-players"),
    statWorlds: $("stat-worlds"),
    statVersion: $("stat-version"),
    statUpdated: $("stat-updated"),
    worldsPanel: $("worlds-panel"),
    worldsBody: $("worlds-body"),
    worldsBadge: $("worlds-badge"),
    playersPanel: $("players-panel"),
    playersBody: $("players-body"),
    playersBadge: $("players-badge"),
    apiWorlds: $("api-worlds"),
  };

  const state = { inFlight: false, timer: 0, failures: 0, lastOkAt: 0, metaAt: 0, playersAt: 0, meta: null, players: null };

  /* ---------------- DOM 小工具 ---------------- */

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value == null || value === false) continue;
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = String(value);
        else node.setAttribute(key, String(value));
      }
    }
    for (const child of children || []) {
      if (child != null && child !== false) node.append(child);
    }
    return node;
  }

  function fill(container, ...nodes) {
    container.replaceChildren(...nodes.filter(Boolean));
  }

  function setText(node, text) {
    const value = String(text);
    if (node.textContent !== value) node.textContent = value;
  }

  function setBadge(badge, text, tone) {
    badge.hidden = text == null;
    if (text == null) return;
    badge.className = tone ? `badge badge--${tone}` : "badge";
    setText(badge, text);
  }

  function stateBlock(kind, title, desc) {
    return el("div", { class: `state state--${kind}` }, [
      el("p", { class: "state__title", text: title }),
      desc ? el("p", { class: "state__desc", text: desc }) : null,
    ]);
  }

  function staleNote(ts) {
    return el("p", { class: "stale-note", role: "note", text: `暂时无法更新，以下为 ${formatTime(ts)} 的数据。` });
  }

  const formatTime = (ts) => new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const str = (v) => (typeof v === "string" && v.trim() ? v : null);

  function formatBytes(n) {
    if (!isNum(n)) return null;
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i++;
    }
    return `${i ? n.toFixed(1) : n} ${units[i]}`;
  }

  /* ---------------- 数据获取 ---------------- */

  class HttpError extends Error {
    constructor(status) {
      super(`HTTP ${status}`);
      this.status = status;
    }
  }

  async function getJson(path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(new URL(API + path, document.baseURI), {
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) throw new HttpError(res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function describeError(err) {
    if (err instanceof HttpError) {
      if (err.status === 404) return "接口不存在（404）";
      if (err.status === 401 || err.status === 403) return `没有访问权限（${err.status}）`;
      if (err.status >= 500) return `服务端错误（${err.status}）`;
      return `请求失败（${err.status}）`;
    }
    if (err && err.name === "AbortError") return "请求超时";
    if (err instanceof SyntaxError) return "返回内容不是有效的 JSON";
    return "网络不可达";
  }

  async function loadMeta() {
    const m = await getJson("meta");
    if (!m || typeof m !== "object" || !Array.isArray(m.worlds)) throw new SyntaxError("meta");
    return m;
  }

  async function loadPlayers() {
    const list = await getJson("players");
    if (!Array.isArray(list)) throw new SyntaxError("players");
    return list.filter((p) => p && str(p.name)).sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { sensitivity: "base" }));
  }

  /* ---------------- 渲染 ---------------- */

  const DIM = { overworld: ["主世界", "overworld"], nether: ["下界", "nether"], end: ["末地", "end"] };

  function renderWorlds(error, staleSince) {
    ui.worldsPanel.setAttribute("aria-busy", "false");
    const meta = state.meta;
    if (!meta) {
      setBadge(ui.worldsBadge, "不可用", "err");
      fill(ui.worldsBody, stateBlock("error", "世界列表暂不可用", describeError(error)));
      setText(ui.statWorlds, "—");
      fill(ui.apiWorlds);
      return;
    }

    const worlds = meta.worlds;
    setText(ui.statWorlds, worlds.length);
    setBadge(ui.worldsBadge, staleSince ? "未更新" : `${worlds.length} 个`, staleSince ? "warn" : null);

    if (worlds.length === 0) {
      fill(ui.worldsBody, staleSince && staleNote(staleSince), stateBlock("empty", "暂无已加载的世界", "服务器启动完成后会自动出现在这里。"));
      fill(ui.apiWorlds);
      return;
    }

    const counts = new Map();
    for (const p of state.players || []) counts.set(p.world, (counts.get(p.world) || 0) + 1);

    const list = el("ul", { class: "rows", "aria-label": "世界列表" });
    const apiItems = [];
    for (const w of worlds) {
      const id = String(w.id);
      const title = str(w.displayName) || id;
      const [dimLabel, dimKind] = DIM[w.dimension] || [str(w.dimension) || "维度未知", "other"];
      const metaParts = [dimLabel];
      if (title !== id) metaParts.push(id);
      if (isNum(w.superChunkCount)) metaParts.push(`${w.superChunkCount} 个超级区块`);
      const size = formatBytes(w.fileSize);
      if (size) metaParts.push(size);
      if (isNum(w.generation)) metaParts.push(`第 ${w.generation} 代`);
      list.append(
        el("li", { class: "row" }, [
          el("span", { class: `row__icon row__icon--${dimKind}`, "aria-hidden": "true", text: dimLabel.charAt(0) }),
          el("div", { class: "row__main" }, [
            el("p", { class: "row__title", title, text: title }),
            el("p", { class: "row__meta", text: metaParts.join(" · ") }),
          ]),
          state.players ? el("span", { class: "row__aside", text: `${counts.get(id) || 0} 人在线` }) : null,
        ]),
      );
      const base = `api/v1/worlds/${encodeURIComponent(id)}/`;
      for (const [file, desc] of [["markers", "标记"], ["map.vmap", "地图数据"]]) {
        apiItems.push(
          el("li", { class: "api__item" }, [
            el("span", { class: "method", text: "GET" }),
            el("a", { class: "api__path", href: base + file }, [el("code", { text: `/${base}${file}` })]),
            el("span", { class: "api__desc", text: `${title} · ${desc}` }),
          ]),
        );
      }
    }
    fill(ui.worldsBody, staleSince && staleNote(staleSince), list);
    fill(ui.apiWorlds, ...apiItems);
  }

  function hue(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return h % 360;
  }

  function renderPlayers(error, staleSince) {
    ui.playersPanel.setAttribute("aria-busy", "false");
    const players = state.players;
    if (!players) {
      setBadge(ui.playersBadge, "不可用", "err");
      fill(ui.playersBody, stateBlock("error", "玩家名单暂不可用", describeError(error)));
      return;
    }
    setBadge(ui.playersBadge, staleSince ? "未更新" : `${players.length} 人`, staleSince ? "warn" : null);
    if (players.length === 0) {
      fill(ui.playersBody, staleSince && staleNote(staleSince), stateBlock("empty", "当前没有玩家在线", "有人进服后会在下次刷新时显示。"));
      return;
    }
    const list = el("ul", { class: "rows", "aria-label": "在线玩家" });
    for (const p of players) {
      const icon = el("span", { class: "row__icon", "aria-hidden": "true", text: p.name.charAt(0).toUpperCase() });
      icon.style.background = `hsl(${hue(p.name)} 42% 46%)`;
      list.append(
        el("li", { class: "row" }, [
          icon,
          el("div", { class: "row__main" }, [el("p", { class: "row__title", title: p.name, text: p.name })]),
          str(p.world)
            ? el("span", { class: "chip", title: `所在世界：${p.world}` }, [
                el("span", { class: "visually-hidden", text: "所在世界：" }),
                p.world,
              ])
            : null,
        ]),
      );
    }
    fill(ui.playersBody, staleSince && staleNote(staleSince), list);
  }

  function renderStats() {
    const online = state.meta && isNum(state.meta.onlinePlayers) ? state.meta.onlinePlayers : state.players ? state.players.length : null;
    setText(ui.statPlayers, online == null ? "—" : online);
    setText(ui.statVersion, (state.meta && str(state.meta.version)) || "—");
    setText(ui.statUpdated, state.lastOkAt ? formatTime(state.lastOkAt) : "—");
  }

  function setStatus(kind, text) {
    ui.status.dataset.state = kind;
    setText(ui.statusText, text);
  }

  /* ---------------- 刷新循环 ---------------- */

  async function refresh(manual) {
    if (state.inFlight) return;
    state.inFlight = true;
    clearTimeout(state.timer);
    ui.refresh.setAttribute("aria-busy", "true");

    const prevOk = state.lastOkAt;
    const [metaRes, playersRes] = await Promise.allSettled([loadMeta(), loadPlayers()]);
    const now = Date.now();
    if (metaRes.status === "fulfilled") {
      state.meta = metaRes.value;
      state.metaAt = now;
    }
    if (playersRes.status === "fulfilled") {
      state.players = playersRes.value;
      state.playersAt = now;
    }
    const failed = [metaRes, playersRes].filter((r) => r.status === "rejected").length;
    if (failed < 2) state.lastOkAt = now;

    // 失败但已有旧数据：保留并标注“未更新”。
    renderWorlds(metaRes.reason, metaRes.status === "rejected" && state.meta ? state.metaAt : null);
    renderPlayers(playersRes.reason, playersRes.status === "rejected" && state.players ? state.playersAt : null);
    renderStats();

    if (failed === 0) {
      state.failures = 0;
      setStatus("ok", manual ? "已刷新 · 运行正常" : "运行正常");
    } else if (failed === 1) {
      state.failures = 0;
      setStatus("partial", "部分数据暂不可用");
    } else {
      state.failures += 1;
      const reason = describeError(metaRes.reason);
      if (prevOk) setStatus("stale", `连接中断（${reason}），显示 ${formatTime(prevOk)} 的数据`);
      else setStatus("error", `无法连接服务器：${reason}`);
    }

    ui.refresh.setAttribute("aria-busy", "false");
    state.inFlight = false;
    schedule();
  }

  function schedule() {
    clearTimeout(state.timer);
    if (document.hidden) return;
    state.timer = setTimeout(() => refresh(false), Math.min(REFRESH_MS * 2 ** state.failures, MAX_BACKOFF_MS));
  }

  ui.refresh.addEventListener("click", () => refresh(true));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(state.timer);
    else if (!state.inFlight) {
      if (Date.now() - state.lastOkAt >= REFRESH_MS) refresh(false);
      else schedule();
    }
  });

  refresh(false);
})();
