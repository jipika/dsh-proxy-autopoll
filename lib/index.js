/**
 * dsh-proxy-autopoll — host half.
 *
 * @tr1v3r/dsh-proxy 的 `system` 模式只在「设置被 apply」那一刻重新探测系统代理，
 * 不是轮询。Clash 开关/换节点后它不会自己跟上，于是 Clash 关掉时请求会一直撞
 * 一个没人监听的端口，Clash 后开时代理又不会被采纳。
 *
 * 本插件补上这一层：定期 `scutil --proxy`，探测结果变了就用同一个
 * `buildSystemDispatcher` 重装 undici 全局 dispatcher。它不接管 dsh-proxy 的
 * 引擎生命周期（baseline/restore 仍归 dsh-proxy），只做「变了就重装」这一件事，
 * 所以两个插件不会互相抢：dsh-proxy 负责首次应用与回滚，本插件负责后续跟随。
 *
 * 状态落在 $DSH_HOME/state/dsh-proxy-autopoll/status.json —— desktop 宿主 stdout
 * 是 /dev/null，ctx.logger 打在终端里看不见，落文件才可观测。
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const name = "dsh-proxy-autopoll";
// settings 是可选依赖：拿不到只是少一条「用户手动切了模式就别抢」的判断，不影响轮询本身。
export const inject = [];

const DEFAULT_INTERVAL_MS = 5000;
const MIN_INTERVAL_MS = 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 3000;

/** `scutil --proxy` 的 NeXTSTEP plist 文本 → 归一化代理描述。 */
export function parseScutilProxy(text) {
  const source = String(text ?? "");
  const bool = (key) => new RegExp(`\\b${key}\\s*:\\s*1\\b`).test(source);
  const str = (key) => source.match(new RegExp(`\\b${key}\\s*:\\s*([^\\s\\n]+)`))?.[1];
  const list = (key) => {
    const idx = source.indexOf(`${key} : <array>`);
    if (idx === -1) return [];
    const open = source.indexOf("{", idx);
    const close = open === -1 ? -1 : source.indexOf("}", open);
    if (open === -1 || close === -1) return [];
    return source
      .slice(open + 1, close)
      .split("\n")
      .map((line) => line.replace(/^\s*\d+\s*:\s*/, "").trim())
      .filter(Boolean);
  };
  const httpHost = bool("HTTPEnable") ? str("HTTPProxy") : undefined;
  const httpsHost = bool("HTTPSEnable") ? str("HTTPSProxy") : undefined;
  const socksHost = bool("SOCKSEnable") ? str("SOCKSProxy") : undefined;
  return {
    httpProxy: httpHost ? `http://${httpHost}:${str("HTTPPort")}` : undefined,
    httpsProxy: httpsHost ? `http://${httpsHost}:${str("HTTPSPort")}` : undefined,
    socksProxy: socksHost ? `socks5://${socksHost}:${str("SOCKSPort")}` : undefined,
    noProxy: list("ExceptionsList"),
    pac: bool("ProxyAutoConfigEnable") || bool("ProxyAutoDiscoveryEnable"),
  };
}

/** 一次探测：macOS 走 scutil；其它平台交给 dsh-proxy 的 detectSystemProxy（读环境变量）。 */
function probe(platform, detectSystemProxy) {
  if (platform !== "darwin") return Promise.resolve(detectSystemProxy(platform, process.env) ?? null);
  return new Promise((resolve) => {
    execFile("scutil", ["--proxy"], { encoding: "utf8", timeout: DEFAULT_PROBE_TIMEOUT_MS }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      const detected = parseScutilProxy(stdout);
      if (detected.pac && !detected.httpProxy && !detected.httpsProxy && !detected.socksProxy) {
        resolve(null);
        return;
      }
      resolve(detected);
    });
  });
}

/** 只关心真正影响路由的字段；generation 之类的噪声不参与比较。 */
function routeKey(detected) {
  if (!detected) return "none";
  return JSON.stringify([detected.httpProxy ?? "", detected.httpsProxy ?? "", detected.socksProxy ?? "", [...(detected.noProxy ?? [])].sort()]);
}

function stateFile() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), ".dsh");
  return join(home, "state", "dsh-proxy-autopoll", "status.json");
}

/**
 * 本插件是以 link: 装进 profile 的，Node 的 ESM 解析器按**真实路径**（local-plugins/）
 * 找裸包名，找不到 profile 的 node_modules。所以按宿主解析链逐个尝试：
 *   ① 进程里任何已加载模块的 require（宿主自己的 node_modules）
 *   ② 插件自身位置（link 目标目录，dev 时手动放依赖也能用）
 *   ③ profile 目录（真实运行位置）
 *   ④ 用户主目录下的 ~/.dsh/profiles/* —— link 常见落点
 * 谁先解析成功用谁；同一个 undici 实例必须与 dsh-proxy 一致，否则全局 dispatcher
 * 槽会分裂成两份，装了也白装。
 */
function resolveSpecifier(specifier) {
  const candidates = [];
  const env = process.env.DSH_PROFILE_DIR;
  if (typeof env === "string" && env.length > 0) candidates.push(join(env, "package.json"));
  try {
    candidates.push(require.resolve("undici")); // 宿主侧已加载过就有
  } catch {
    /* 宿主未加载 undici 时忽略 */
  }
  candidates.push(join(homedir(), ".dsh", "profiles", "desktop", "package.json"));
  if (typeof process.argv[1] === "string" && process.argv[1].includes("profiles")) {
    const idx = process.argv[1].indexOf("profiles");
    candidates.push(join(process.argv[1].slice(0, idx), "profiles", "desktop", "package.json"));
  }
  for (const anchor of candidates) {
    try {
      const req = createRequire(anchor);
      return pathToFileURL(req.resolve(specifier)).href;
    } catch {
      /* 换下一个 */
    }
  }
  return undefined;
}

/** 动态 import 一个裸包名，绕开 link 带来的真实路径解析问题。 */
async function importShared(specifier) {
  try {
    return await import(specifier);
  } catch {
    const url = resolveSpecifier(specifier);
    if (url === undefined) throw new Error(`无法解析 ${specifier}`);
    return await import(url);
  }
}

export function apply(ctx) {
  const config =
    ctx !== undefined && typeof ctx.fiber?.config === "object" && ctx.fiber.config !== null ? ctx.fiber.config : {};
  const enabled = config.enabled !== false;
  const intervalMs = Math.max(MIN_INTERVAL_MS, Number(config.intervalMs) || DEFAULT_INTERVAL_MS);
  const verbose = config.verbose !== false;

  const log = (message) => {
    if (!verbose) return;
    const line = `[dsh-proxy-autopoll] ${message}`;
    try {
      if (ctx?.logger?.info) {
        ctx.logger.info(line);
        return;
      }
    } catch {
      /* logger 不可用就退回 stderr */
    }
    console.error(line);
  };

  if (!enabled) {
    log("已禁用（config.enabled === false）");
    return;
  }

  let timer;
  let stopped = false;
  let mod; // @tr1v3r/dsh-proxy 的导出
  let undici; // 与插件同一个 undici 实例，才能接管同一个全局 dispatcher 槽
  let appliedKey; // 上一次真正装上去的路由
  let appliedGeneration = 0;
  let current; // 本插件装上去的 dispatcher（变化时优雅关闭）
  let lastState;

  const publish = (state) => {
    lastState = state;
    try {
      const path = stateFile();
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, JSON.stringify(state, null, 2));
    } catch {
      /* 落盘失败不影响路由 */
    }
  };

  async function install(detected, key) {
    const dispatcher = mod.buildSystemDispatcher(detected, config.bypassLoopback !== false);
    undici.setGlobalDispatcher(dispatcher);
    const retired = current;
    current = dispatcher;
    if (retired && retired !== dispatcher) {
      // 给在途请求留时间，再优雅关闭旧池。
      Promise.resolve(retired.close?.()).catch(() => retired.destroy?.()).catch(() => {});
    }
    appliedKey = key;
    appliedGeneration += 1;
    return dispatcher;
  }

  async function evaluate(reason) {
    const detected = await probe(process.platform, mod.detectSystemProxy);
    const key = routeKey(detected);
    if (key === appliedKey) {
      if (lastState !== undefined) publish({ ...lastState, checkedAt: Date.now(), reason });
      return;
    }
    await install(detected, key);
    const state = {
      generation: appliedGeneration,
      route: key === "none" ? "direct" : detected?.httpProxy || detected?.httpsProxy ? "http(s)" : "socks5",
      httpEndpoint: detected?.httpProxy ?? null,
      httpsEndpoint: detected?.httpsProxy ?? null,
      socksEndpoint: detected?.socksProxy ?? null,
      noProxyCount: (detected?.noProxy ?? []).length,
      reason,
      appliedAt: Date.now(),
      checkedAt: Date.now(),
    };
    publish(state);
    log(
      key === "none"
        ? `系统代理已关闭（${reason}）→ 切回直连`
        : `系统代理已变化（${reason}）→ ${state.httpEndpoint ?? state.socksEndpoint}`,
    );
  }

  (async () => {
    try {
      mod = await importShared("@tr1v3r/dsh-proxy");
      undici = await importShared("undici");
    } catch (error) {
      log(`加载 @tr1v3r/dsh-proxy 或 undici 失败，插件不生效：${error?.message}`);
      return;
    }
    if (typeof mod.buildSystemDispatcher !== "function" || typeof mod.detectSystemProxy !== "function") {
      log("dsh-proxy 导出不符（缺 buildSystemDispatcher / detectSystemProxy），插件不生效");
      return;
    }
    // 启动时只记录当前状态，不抢 dsh-proxy 的首次应用；之后的变化才由本插件接管。
    const detected = await probe(process.platform, mod.detectSystemProxy);
    appliedKey = routeKey(detected);
    publish({
      generation: 0,
      route: appliedKey === "none" ? "direct" : detected?.httpProxy || detected?.httpsProxy ? "http(s)" : "socks5",
      httpEndpoint: detected?.httpProxy ?? null,
      httpsEndpoint: detected?.httpsProxy ?? null,
      socksEndpoint: detected?.socksProxy ?? null,
      noProxyCount: (detected?.noProxy ?? []).length,
      reason: "startup",
      appliedAt: Date.now(),
      checkedAt: Date.now(),
      note: "startup 只记录基线，dispatcher 由 dsh-proxy 安装；后续变化由本插件重装",
    });
    log(`已启动：每 ${Math.round(intervalMs / 1000)}s 探测一次，当前 ${appliedKey === "none" ? "直连" : detected?.httpProxy ?? detected?.socksProxy}`);

    timer = setInterval(() => {
      if (stopped) return;
      evaluate("周期检查").catch((error) => log(`探测异常：${error?.message}`));
    }, intervalMs);
    timer.unref?.();

    ctx?.effect?.(
      () => () => {
        stopped = true;
        clearInterval(timer);
        const retired = current;
        current = undefined;
        if (retired) Promise.resolve(retired.close?.()).catch(() => retired.destroy?.()).catch(() => {});
      },
      "dsh-proxy-autopoll: 轮询定时器",
    );
  })().catch((error) => log(`初始化异常：${error?.message}`));
}
