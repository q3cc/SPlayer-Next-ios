/**
 * @id q3cc.lx-manager
 * @name 落雪音源管理器
 * @version 1.1.0
 * @author q3cc
 * @description 预置星海、幻音、溯音，独立开关。支持导入 LX 文件或链接，检查平台与音质。
 * @homepage https://github.com/q3cc/SPlayer-Plugins
 * @updateUrl https://raw.githubusercontent.com/q3cc/SPlayer-Plugins/main/plugins/q3cc.lx-manager.js
 * @changelog 新增三个默认关闭的公开音源，首次开启时校验固定版本的脚本。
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
    // 仅提供固定版本的目录，客户端下载前要求用户主动开启，脚本由宿主核验并分别运行。
    splayer.register({
      sourceManager: "lx",
      lxPresets: [
        {
          key: "xinghai",
          name: "星海",
          version: "v3.2.23",
          platforms: ["netease", "qqmusic", "kugou"],
          revision: "d078706ccc26956d9141044c6e5195ba8e833958",
          sha256: "32354bd9c539e15c96cf3c3bbeff862ea446b17097eb40730ed0a14b3f400cee",
        },
        {
          key: "huanyin",
          name: "幻音",
          version: "v3",
          platforms: ["netease", "qqmusic"],
          revision: "d078706ccc26956d9141044c6e5195ba8e833958",
          sha256: "4a81129240ecae3ebf6b42f28c73e2d37bbcb6fccac9a73a401d90cdd36bee5f",
        },
        {
          key: "suyin",
          name: "溯音",
          version: "v1",
          platforms: ["netease", "qqmusic"],
          revision: "d078706ccc26956d9141044c6e5195ba8e833958",
          sha256: "d10c9c28823b5c2ce4e3fef3b25b8ff16d2d165bd0883e2b866900ef7c0dc0ee",
        },
      ],
    });
  }
)();
