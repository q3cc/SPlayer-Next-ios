/**
 * @id q3cc.lx-manager
 * @name 落雪音源管理器
 * @version 1.0.0
 * @author q3cc
 * @description 从文件或链接导入 LX 音源，查看平台和可用音质，管理多个脚本。需自备音源。
 * @homepage https://github.com/q3cc/SPlayer-Plugins
 * @updateUrl https://raw.githubusercontent.com/q3cc/SPlayer-Plugins/main/plugins/q3cc.lx-manager.js
 * @changelog 支持多音源管理、平台与音质兼容性检查。
 * @type control
 * @apiLevel 5
 * @grant ui
 */
(
  () => {
    "use strict";
    if (!splayer.features?.lxManager) {
      throw new Error("请更新到支持落雪音源管理的 q3cc 移动版 SPlayer Next");
    }
    const qualityOrder = ["hi-res", "lossless", "hq", "sq", "lq"];
    const labels = {
      "hi-res": "24-bit",
      lossless: splayer.locale?.startsWith("zh") ? "无损" : "Lossless",
      hq: "320k",
      sq: "192k",
      lq: "128k",
    };

    /** 仅分析宿主提供的匿名能力，按实际支持的音质从高到低排列 */
    function inspect({ state, network, sources }) {
      if (state === "disabled") return { status: "disabled", details: "" };
      if (state === "error") return { status: "error", details: "" };
      if (state !== "ready") return { status: "loading", details: "" };
      const lines = [];
      let known = false;
      for (const source of sources) {
        if (!["wy", "tx", "kg"].includes(source.key)) continue;
        known = true;
        const available = qualityOrder.filter((level) => source.qualities.includes(level));
        if (available.length) {
          lines.push(source.label + " · " + available.map((key) => labels[key]).join(" / "));
        }
      }
      let status = "compatible";
      if (!network) status = "blocked";
      else if (!known) status = "unsupported";
      else if (!lines.length) status = "noQuality";
      else if (lines.length < sources.length) status = "partial";
      return { status, details: lines.join("\n") };
    }

    splayer.on("inspectSources", async ({ items }) => items.map(inspect));
    splayer.register({ sourceManager: "lx" });
  }
)();
