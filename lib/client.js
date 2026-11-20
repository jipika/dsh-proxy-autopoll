/**
 * dsh-proxy-autopoll — client half.
 *
 * 纯 CSS 裁剪，不碰 @tr1v3r/dsh-proxy 的任何逻辑，也不改它的 DOM 结构
 * （React 托管节点一律不动，避免 removeChild 之类的卸载异常）。
 *
 * 隐藏两处：
 *   ① 侧栏底部的网络代理地球按钮（ProxyQuick 根节点 `.dshProxyQuick`）——
 *      模式已由轮询自动跟随，不需要手动拨；
 *   ② 网络代理设置行里的全部说明性文字（`.dshProxyRow .dshProxyHint`）——
 *      dsh-proxy 把「描述段」和「Host 最近应用的默认路由 + 刷新按钮」都渲染成
 *      `.dshProxyHint`，一条规则同时收掉；刷新按钮本身是它内部的
 *      `button.dshProxyMode`，随父节点一起隐藏。
 *
 * 保留：标题「网络代理」、模式下拉（直接/跟随系统/手动）、手动代理的输入框与
 * 直连地址、导出开关、以及错误提示 `.dshProxyError`（那是保存失败，必须可见）。
 */
window.__ModuleLoader__.load({
  id: "dsh-proxy-autopoll",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const STYLE_ID = "dsh-proxy-autopoll-style";

    const CSS = [
      // ① 侧栏地球按钮：连容器一起藏，不留空隙
      ".dshProxyQuick{display:none!important}",
      // ② 设置行的所有说明文字（描述段 + 路由快照段 + 其中的刷新按钮）
      ".dshProxyRow .dshProxyHint{display:none!important}",
      // 兜底：万一 .dshProxyRow 类名随上游版本变了，按路由快照的结构特征再收一次
      "div.dshProxyHint:has(> button.dshProxyMode){display:none!important}",
    ].join("");

    function injectStyle() {
      if (!document.head) return;
      let el = document.getElementById(STYLE_ID);
      if (!el) {
        el = document.createElement("style");
        el.id = STYLE_ID;
        el.dataset.pluginCss = "dsh-proxy-autopoll";
        document.head.appendChild(el);
      }
      if (el.textContent !== CSS) el.textContent = CSS;
    }

    function start() {
      injectStyle();
      // 侧栏与设置页都是懒挂载 + React 重渲染；样式标签一旦被清掉就补回来。
      // 只做「确保 style 存在」，不观察 DOM 结构、不写任何节点。
      let tries = 0;
      const timer = setInterval(() => {
        injectStyle();
        if (++tries > 120) clearInterval(timer);
      }, 500);
      setTimeout(() => clearInterval(timer), 60_000);
      exports.__dispose = () => clearInterval(timer);
    }

    exports.apply = function apply() {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start, { once: true });
      } else {
        start();
      }
    };

    exports.name = "dsh-proxy-autopoll";
    return module.exports;
  },
});
