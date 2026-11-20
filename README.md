# dsh-proxy-autopoll

给 `@tr1v3r/dsh-proxy` 的 `system` 模式补上轮询，并裁剪它两个多余的手动操作入口。

## 为什么需要它

`@tr1v3r/dsh-proxy` 的 `system` 模式**只在设置被 apply 的那一刻**探测一次系统代理，不是轮询（作者 README 明写："re-detected each time the section is applied, not continuously polled"）。后果：

- Clash 关掉后，请求继续打一个没人监听的端口，每个请求都失败；
- Clash 后启动时，代理不会被采纳，一直直连。

本插件每 `intervalMs` 跑一次 `scutil --proxy`，路由变了就用 dsh-proxy 自己的 `buildSystemDispatcher` 重装 undici 全局 dispatcher。

## 边界

- **不抢首次应用**：启动时只记录基线，dispatcher 仍由 dsh-proxy 安装；之后的变化才由本插件接管。所以 dsh-proxy 的 `restore()` / baseline 语义不受影响。
- **不改 DOM**：客户端半边只注入一段 CSS，不移动/删除任何 React 托管节点。
- **只覆盖 macOS**：非 darwin 平台回落到 dsh-proxy 的 `detectSystemProxy()`（读环境变量）。
- **只影响进程内 fetch**：LLM、`web_search`、`web_fetch`、streamable-http MCP。bash 子进程与 stdio MCP 要看 dsh-proxy 的 `exportEnv`（manual 模式才有）。

## 隐藏了什么

| 元素 | 选择器 | 理由 |
|---|---|---|
| 侧栏底部网络代理地球按钮 | `.dshProxyQuick` | 模式自动跟随，无需手动拨 |
| 设置行说明文字（描述段 + 路由快照段 + 刷新按钮） | `.dshProxyRow .dshProxyHint` | 轮询在跑，手动刷新无意义 |

保留：标题、模式下拉（直连/跟随系统/手动）、手动代理地址、直连地址、导出开关、错误提示。

## 配置

```yaml
- insert:
    - id: dsh-proxy-autopoll
      name: dsh-proxy-autopoll
      config:
        enabled: true
        intervalMs: 5000
        bypassLoopback: true
        verbose: true
```

`intervalMs` 最小 1000。**必须写成 `insert`**，`- id:` 只能覆盖已存在的 entry。

## 状态可观测

desktop 宿主 stdout 是 `/dev/null`，`ctx.logger` 打在终端里看不见，所以状态落文件：

```
~/.dsh/state/dsh-proxy-autopoll/status.json
```

```json
{
  "generation": 2,
  "route": "http(s)",
  "httpEndpoint": "http://127.0.0.1:58319",
  "noProxyCount": 4,
  "reason": "周期检查",
  "appliedAt": 1793157831593
}
```

`route: "direct"` 表示已回落直连。

## 依赖解析

本插件以 `link:` 装进 profile，Node 的 ESM 解析器按**真实路径**找裸包名，找不到 profile 的 `node_modules`。所以 `@tr1v3r/dsh-proxy` 和 `undici` 走一条回退链解析（`DSH_PROFILE_DIR` → 已加载模块 → `~/.dsh/profiles/desktop`）。

`undici` 必须与 dsh-proxy 是**同一个实例**，否则全局 dispatcher 槽会分裂成两份，装了也白装。

## 回滚

删掉 profile `cordis.patch.yml` 里那段 `insert`，并从 `package.json` 的 `dependencies` / `dsh.profile.bundles` 删掉 `dsh-proxy-autopoll`，重启。
