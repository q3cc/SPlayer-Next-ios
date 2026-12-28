import vm from "node:vm";
import { createHash } from "node:crypto";
import registry from "./bundled/registry.json";
import managerCode from "./bundled/q3cc.lx-manager.js.txt?raw";
import { deflateSync } from "node:zlib";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { createPluginRuntime } from "@main/plugins/runtime";
import type { SandboxIn, SandboxOut } from "@shared/types/plugin";

const mocks = vi.hoisted(() => ({
  databases: new Map<string, Map<string, unknown>>(),
  pick: vi.fn(),
  read: vi.fn(),
  searchSongs: vi.fn(),
  fetchScript: vi.fn(),
  request: vi.fn(),
}));
vi.mock("@/apis/search", () => ({ searchSongs: mocks.searchSongs }));
vi.mock("localforage", () => ({
  default: {
    createInstance: ({ storeName }: { storeName: string }) => {
      if (!mocks.databases.has(storeName)) mocks.databases.set(storeName, new Map());
      const entries = mocks.databases.get(storeName)!;
      return {
        keys: async () => [...entries.keys()],
        getItem: async (key: string) => structuredClone(entries.get(key) ?? null),
        setItem: async (key: string, value: unknown) => {
          entries.set(key, structuredClone(value));
        },
        removeItem: async (key: string) => {
          entries.delete(key);
        },
      };
    },
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.pick }));
vi.mock("@tauri-apps/plugin-fs", () => ({ readTextFile: mocks.read }));
vi.mock("./network", () => ({
  fetchPluginScript: mocks.fetchScript,
  requestPlugin: mocks.request,
}));

/** 使用真实的共享运行时执行样例脚本，仅替换 Worker 传输和原生文件接口。 */
class TestWorker {
  static instances: TestWorker[] = [];
  onmessage?: (event: { data: SandboxOut }) => void;
  onerror?: (event: unknown) => void;
  terminated = false;
  receive?: (event: { data: SandboxIn }) => void;
  pluginId = "";
  constructor() {
    TestWorker.instances.push(this);
    createPluginRuntime(
      {
        on: (_event, callback) => {
          this.receive = callback;
        },
        postMessage: (data) => {
          queueMicrotask(() => {
            if (!this.terminated) this.onmessage?.({ data });
          });
        },
        evaluate: (source, globals) => {
          vm.runInNewContext(source, globals, { timeout: 1000 });
        },
      },
      "mobile",
    );
  }
  postMessage(data: SandboxIn) {
    if (data.kind === "loadPlugin") this.pluginId = data.pluginId;
    if (!this.terminated) this.receive?.({ data });
  }
  terminate() {
    if (this.pluginId) this.receive?.({ data: { kind: "unloadPlugin", pluginId: this.pluginId } });
    this.terminated = true;
  }
}

const source = `/**
 * @id test.source
 * @name 测试音源
 * @version 1.0.0
 * @updateUrl https://example.com/plugin.js
 */
splayer.register({ sources: { wy: { name: "测试", actions: ["musicUrl"], qualities: ["hq"] } } });
splayer.on("musicUrl", async (req) => ({ url: "https://example.com/" + req.musicInfo.songmid, quality: req.quality }));`;

beforeEach(async () => {
  vi.resetModules();
  mocks.databases.clear();
  mocks.searchSongs.mockReset();
  mocks.pick.mockReset();
  mocks.read.mockReset();
  mocks.fetchScript.mockReset();
  mocks.request.mockReset();
  const { store } = await import("../shims/store");
  store.set("plugins.enabled", {});
  store.set("plugins.perPlugin", {});
  store.set("plugins.permissions", {});
  TestWorker.instances = [];
  vi.stubGlobal("Worker", TestWorker);
});
afterEach(() => {
  TestWorker.instances.forEach((worker) => worker.terminate());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("从文件导入后能解析音源，禁用终止线程，重新启用和重载保留插件", async () => {
  const { mobilePlugins } = await import("./index");
  mocks.pick.mockResolvedValue("/plugin.js");
  mocks.read.mockResolvedValue(source);
  expect(await mobilePlugins.pickAndInstall()).toEqual({ ok: true, id: "test.source" });
  const args = { pluginId: "test.source", source: "wy", musicInfo: { songmid: "123" } };
  expect(await mobilePlugins.resolveUrl(args)).toMatchObject({
    url: "https://example.com/123",
    quality: "hq",
  });
  await mobilePlugins.setEnabled("test.source", false);
  expect(TestWorker.instances[0].terminated).toBe(true);
  await expect(mobilePlugins.resolveUrl(args)).rejects.toThrow("未启用");
  await mobilePlugins.setEnabled("test.source", true);
  expect((await mobilePlugins.resolveUrl(args)).url).toContain("123");
  TestWorker.instances.forEach((worker) => worker.terminate());
  vi.resetModules();
  const reloaded = (await import("./index")).mobilePlugins;
  expect(await reloaded.list()).toHaveLength(1);
  expect((await reloaded.resolveUrl(args)).url).toContain("123");
  expect(await reloaded.uninstall("test.source")).toEqual({ ok: true });
  expect(await reloaded.list()).toEqual([]);
});

it("兼容 LX 脚本注册与音质映射", async () => {
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  const lx = `/** @name lx-test */
  lx.on(lx.EVENT_NAMES.request, async ({ info }) => "https://example.com/" + info.type);
  lx.send(lx.EVENT_NAMES.inited, { status: true, sources: { wy: { name: "网易", type: "music", actions: ["musicUrl"], qualitys: ["320k"] } } });`;
  const result = await installMobilePlugin(lx);
  expect(result.ok).toBe(true);
  expect(
    await mobilePlugins.resolveUrl({
      pluginId: result.id!,
      source: "wy",
      quality: "hq",
      musicInfo: { songmid: "1" },
    }),
  ).toMatchObject({ url: "https://example.com/320k" });
});

it("取消导入不安装，读取错误和非法脚本显示失败状态", async () => {
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  mocks.pick.mockResolvedValue(null);
  expect(await mobilePlugins.pickAndInstall()).toEqual({ ok: false, cancelled: true });
  mocks.read.mockRejectedValue(new Error("读取失败"));
  expect(await mobilePlugins.install("/missing.js")).toMatchObject({
    ok: false,
    error: "读取失败",
  });
  const result = await installMobilePlugin(source + "\nsyntax !!!");
  await vi.waitFor(async () => expect((await mobilePlugins.list())[0].status.state).toBe("error"));
  await expect(
    mobilePlugins.resolveUrl({ pluginId: result.id!, source: "wy", musicInfo: { songmid: "1" } }),
  ).rejects.toThrow();
});

it("插件请求经过宿主并遵守网络权限", async () => {
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  mocks.request.mockResolvedValue({ status: 200, headers: {}, body: "https://example.com/audio" });
  const requesting = source.replace(
    'url: "https://example.com/" + req.musicInfo.songmid',
    'url: (await splayer.request("https://example.com/resolve")).body',
  );
  await installMobilePlugin(requesting);
  const args = { pluginId: "test.source", source: "wy", musicInfo: { songmid: "1" } };
  expect((await mobilePlugins.resolveUrl(args)).url).toBe("https://example.com/audio");
  await mobilePlugins.setPermission("test.source", "network", false);
  await expect(mobilePlugins.resolveUrl(args)).rejects.toThrow("联网权限");
  expect(mocks.request).toHaveBeenCalledTimes(1);
  await mobilePlugins.setPermission("test.source", "network", true);
  expect((await mobilePlugins.resolveUrl(args)).url).toBe("https://example.com/audio");
  const control = requesting.replace(
    "@version 1.0.0",
    "@version 1.0.0\n * @type control\n * @apiLevel 2",
  );
  await installMobilePlugin(control);
  await expect(mobilePlugins.resolveUrl(args)).rejects.toThrow("联网权限");
  expect(mocks.request).toHaveBeenCalledTimes(2);
});

it("插件搜索过滤重复和无效曲目，保留取流所需的来源信息", async () => {
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  const searchable =
    source.replace('["musicUrl"]', '["musicUrl", "musicSearch"]') +
    `
    splayer.on("musicSearch", ({ keyword }) => ({
      list: [
        { id: "42", name: keyword, singer: "示例", songmid: "abc" },
        { id: "42", name: "重复项" },
        { id: "", name: "无效项" },
        { id: "43", name: " ", durationMs: -1 }
      ],
      total: 21
    }));`;
  await installMobilePlugin(searchable);
  await vi.waitFor(async () => expect((await mobilePlugins.list())[0].status.state).toBe("ready"));
  const result = await mobilePlugins.search({
    pluginId: "test.source",
    source: "wy",
    keyword: "  测试  ",
    page: 1,
    limit: 20,
  });
  expect(result).toMatchObject({
    items: [
      {
        id: "plugin:test.source:wy:42",
        title: "测试",
        source: "plugin",
        plugin: { pluginId: "test.source", source: "wy", musicInfo: { id: "42", songmid: "abc" } },
      },
    ],
    total: 21,
    hasMore: true,
  });
});

it("从市场安装前核对版本和脚本地址，下载时禁止重定向", async () => {
  const { mobilePlugins } = await import("./index");
  const entry = {
    id: "test.source",
    version: "1.0.0",
    updateUrl: "https://raw.githubusercontent.com/SPlayer-Dev/plugins/main/plugins/test.source.js",
  };
  mocks.request
    .mockResolvedValueOnce({
      status: 200,
      body: { plugins: [{ ...entry, updateUrl: "https://example.com/test.source.js" }] },
    })
    .mockResolvedValue({ status: 200, body: { plugins: [entry] } });
  expect(await mobilePlugins.installFromMarket(entry.id, entry.version)).toMatchObject({
    ok: false,
  });
  expect(await mobilePlugins.installFromMarket(entry.id, "0.9.0")).toMatchObject({ ok: false });
  expect(mocks.fetchScript).not.toHaveBeenCalled();
  mocks.fetchScript.mockResolvedValue(source);
  expect(await mobilePlugins.installFromMarket(entry.id, entry.version)).toMatchObject({
    ok: true,
  });
  expect(mocks.fetchScript).toHaveBeenCalledWith(entry.updateUrl, "error");
});

it("设置持久化且变更通知到脚本，更新保留设置并拒绝其他插件的文件", async () => {
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  const configurable =
    source +
    `
    splayer.register({ settings: [{ key: "name", type: "text", label: "名称", default: "initial" }] });
    let name = splayer.getSetting("name");
    splayer.onSettingChange("name", value => name = value);
    splayer.on("musicUrl", async () => ({ url: "https://example.com/" + name }));`;
  await installMobilePlugin(configurable);
  const args = { pluginId: "test.source", source: "wy", musicInfo: { songmid: "1" } };
  expect((await mobilePlugins.resolveUrl(args)).url).toContain("initial");
  await mobilePlugins.setSetting("test.source", "name", "saved");
  await expect(mobilePlugins.setSetting("test.source", "name", false)).rejects.toThrow("无效");
  expect((await mobilePlugins.resolveUrl(args)).url).toContain("saved");
  mocks.fetchScript.mockResolvedValue(configurable.replace("1.0.0", "1.1.0"));
  expect(await mobilePlugins.checkUpdate("test.source")).toMatchObject({
    ok: true,
    hasUpdate: true,
  });
  expect(await mobilePlugins.applyUpdate("test.source")).toMatchObject({ ok: true });
  expect((await mobilePlugins.resolveUrl(args)).url).toContain("saved");
  mocks.fetchScript.mockResolvedValue(configurable.replace("test.source", "other.source"));
  expect(await mobilePlugins.applyUpdate("test.source")).toMatchObject({ ok: false });
  expect((await mobilePlugins.list())[0].manifest.version).toBe("1.1.0");
});

it("调用超时终止线程并清理在途请求", async () => {
  vi.useFakeTimers();
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  await installMobilePlugin(source + '\nsplayer.on("musicUrl", () => new Promise(() => {}));');
  const pending = mobilePlugins.resolveUrl({
    pluginId: "test.source",
    source: "wy",
    musicInfo: { songmid: "1" },
  });
  const assertion = expect(pending).rejects.toThrow("超时");
  await vi.advanceTimersByTimeAsync(20001);
  await assertion;
  expect(TestWorker.instances[0].terminated).toBe(true);
  expect((await mobilePlugins.list())[0].status.state).toBe("error");
});

it("链接导入压缩 LX 脚本，重复导入保留身份且只保留一个线程", async () => {
  const { mobilePlugins } = await import("./index");
  const lx = `/** @name 压缩测试 */
    lx.on("request", async () => "https://example.com/" + lx.env);
    lx.send("inited", { sources: { wy: { type: "music", actions: ["musicUrl"], qualitys: ["320k"] } } });`;
  mocks.fetchScript.mockResolvedValue("gz_" + deflateSync(lx).toString("base64"));
  const result = await mobilePlugins.installFromUrl("https://example.com/latest.js");
  expect(result.ok).toBe(true);
  expect(
    await mobilePlugins.resolveUrl({
      pluginId: result.id!,
      source: "wy",
      musicInfo: { songmid: "1" },
    }),
  ).toEqual({ url: "https://example.com/mobile" });
  expect(await mobilePlugins.installFromUrl("https://example.com/latest.js")).toEqual(result);
  expect(await mobilePlugins.list()).toHaveLength(1);
  expect(TestWorker.instances.filter((worker) => !worker.terminated)).toHaveLength(1);
  await mobilePlugins.uninstall(result.id!);
});

it("等待联网初始化时保持加载状态，超时取消请求并忽略迟到结果", async () => {
  vi.useFakeTimers();
  let respond!: (value: unknown) => void;
  mocks.request.mockImplementation(() => new Promise((resolve) => (respond = resolve)));
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  const result = await installMobilePlugin(`/** @name 异步测试 */
    lx.on("request", async () => "https://example.com/audio");
    lx.request("https://example.com/init", {}, (error, response) => {
      if (!error) lx.send("inited", response.body);
    });`);
  await vi.advanceTimersByTimeAsync(0);
  expect((await mobilePlugins.list())[0].status.state).toBe("loading");
  const pending = mobilePlugins.resolveUrl({
    pluginId: result.id!,
    source: "wy",
    musicInfo: { songmid: "1" },
  });
  const assertion = expect(pending).rejects.toThrow("加载超时");
  await vi.advanceTimersByTimeAsync(10001);
  await assertion;
  expect(TestWorker.instances[0].terminated).toBe(true);
  expect(mocks.request.mock.calls[0][2].aborted).toBe(true);
  respond({
    status: 200,
    headers: {},
    body: JSON.stringify({ sources: { wy: { actions: ["musicUrl"], qualitys: ["320k"] } } }),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect((await mobilePlugins.list())[0].status.state).toBe("error");
});

it.each(["disable", "uninstall"])("初始化期间 %s 后取消请求并释放线程", async (operation) => {
  vi.useFakeTimers();
  mocks.request.mockImplementation(
    (_url, _options, signal: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("已取消")));
      }),
  );
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  const result = await installMobilePlugin(`/** @name 取消测试 */
    lx.on("request", async () => "https://example.com/audio");
    lx.request("https://example.com/init", {}, () => {});`);
  await vi.advanceTimersByTimeAsync(0);
  if (operation === "disable") await mobilePlugins.setEnabled(result.id!, false);
  else await mobilePlugins.uninstall(result.id!);
  expect(mocks.request.mock.calls[0][2].aborted).toBe(true);
  expect(TestWorker.instances[0].terminated).toBe(true);
  await vi.advanceTimersByTimeAsync(10001);
  expect((await mobilePlugins.list()).map((plugin) => plugin.status.state)).toEqual(
    operation === "disable" ? ["disabled"] : [],
  );
});

it("LX 更新通知不触发自动下载或替换脚本", async () => {
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  const result = await installMobilePlugin(`/** @name 更新测试 */
    lx.on("request", async () => "https://example.com/audio");
    lx.send("inited", { sources: { wy: { actions: ["musicUrl"], qualitys: ["320k"] } } });
    lx.send("updateAlert", { log: "请重新导入", updateUrl: "https://example.com/download" });`);
  await vi.waitFor(async () =>
    expect((await mobilePlugins.list())[0].updateInfo?.log).toBe("请重新导入"),
  );
  expect((await mobilePlugins.list())[0].updateInfo?.manual).toBe(true);
  expect(mocks.fetchScript).not.toHaveBeenCalled();
  expect(await mobilePlugins.applyUpdate(result.id!)).toMatchObject({ ok: false });
  expect(mocks.fetchScript).not.toHaveBeenCalled();
});

it("损坏的压缩内容或超限脚本不会安装或启动线程", async () => {
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  expect(await installMobilePlugin("gz_invalid-compressed-script")).toMatchObject({ ok: false });
  expect(await installMobilePlugin(" ".repeat(9_000_001))).toMatchObject({
    ok: false,
    error: "插件文件过大",
  });
  expect(await mobilePlugins.list()).toEqual([]);
  expect(TestWorker.instances).toHaveLength(0);
});

it("启动持续失败时按 2、8、30 秒退避，重试三次后显示错误", async () => {
  vi.useFakeTimers();
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  await installMobilePlugin(source.slice(0, source.indexOf("splayer.register")) + "void 0;");
  const error = { message: "Worker 启动失败", preventDefault: vi.fn() };
  for (const [index, delay] of [2000, 8000, 30000].entries()) {
    const current = TestWorker.instances[index];
    current.onerror?.(error);
    expect(current.terminated).toBe(true);
    expect((await mobilePlugins.list())[0].status.state).toBe("loading");
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(TestWorker.instances).toHaveLength(index + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(TestWorker.instances).toHaveLength(index + 2);
  }
  TestWorker.instances[3].onerror?.(error);
  await vi.advanceTimersByTimeAsync(60000);
  expect(TestWorker.instances).toHaveLength(4);
  expect((await mobilePlugins.list())[0].status).toMatchObject({
    state: "error",
    error: { message: error.message },
  });
});

it("手动重新启用时取消旧的重试，并忽略旧线程迟到的错误", async () => {
  vi.useFakeTimers();
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  await installMobilePlugin(source);
  const first = TestWorker.instances[0];
  const error = { message: "旧线程出错", preventDefault: vi.fn() };
  first.onerror?.(error);
  await mobilePlugins.setEnabled("test.source", false);
  await mobilePlugins.setEnabled("test.source", true);
  await vi.advanceTimersByTimeAsync(0);
  first.onerror?.(error);
  await vi.advanceTimersByTimeAsync(3000);
  expect(TestWorker.instances).toHaveLength(2);
  expect(TestWorker.instances[1].terminated).toBe(false);
  expect((await mobilePlugins.list())[0].status.state).toBe("ready");
});

const manager = registry.plugins[0];
const lxSource = `/**
 * @id custom.one
 * @name 示例一
 * @version 1.0.0
 */
lx.on("request", async ({info}) => "https://example.invalid/" + info.type);
lx.send("inited", {sources:{
  wy:{name:"私密名称",actions:["musicUrl"],qualitys:["320k","flac","128k"]},
  kg:{actions:["musicUrl"],qualitys:["flac24bit"]},
  kw:{actions:["musicUrl"],qualitys:["flac"]}
}});`;

/** 通过真实的移动插件运行时加载随包的管理器 */
const installManager = async () => {
  const { mobilePlugins } = await import("./index");
  mocks.request.mockResolvedValue({ status: 200, body: registry });
  const result = await mobilePlugins.installFromMarket(
    manager.id,
    manager.version,
    "q3cc",
    manager.sha256,
  );
  expect(result).toEqual({ ok: true, id: manager.id });
  await vi.waitFor(async () =>
    expect((await mobilePlugins.list())[0].status).toMatchObject({
      state: "ready",
      sourceManager: "lx",
    }),
  );
  return mobilePlugins;
};

it("个人市场入口和官方市场隔离，离线安装校验随包脚本，更新检查不使用旧快照", async () => {
  const { mobilePlugins, installMobilePlugin } = await import("./index");
  mocks.request.mockRejectedValue(new Error("offline"));
  expect(await mobilePlugins.market("official")).toMatchObject({ ok: false, plugins: [] });
  expect(await mobilePlugins.market("q3cc")).toMatchObject({
    ok: true,
    bundled: true,
    plugins: [manager],
  });
  expect(mocks.request).toHaveBeenLastCalledWith(
    "https://raw.githubusercontent.com/q3cc/SPlayer-Plugins/main/registry.json",
    expect.any(Object),
    undefined,
    "error",
  );
  expect(
    await mobilePlugins.installFromMarket(manager.id, manager.version, "q3cc", manager.sha256),
  ).toMatchObject({ ok: true });
  expect((await mobilePlugins.list())[0].manifest).toMatchObject({
    grant: ["ui"],
    marketSource: "q3cc",
    installSource: "market",
  });
  expect(await mobilePlugins.checkUpdate(manager.id)).toMatchObject({ ok: false });
  expect(await mobilePlugins.applyUpdate(manager.id)).toMatchObject({ ok: false });
  expect(await installMobilePlugin(managerCode)).toMatchObject({ ok: false });
  expect(mocks.fetchScript).not.toHaveBeenCalled();
});

it("个人市场拒绝跨源、重复、错误摘要、索引替换及非 HTTPS 更新地址", async () => {
  const { mobilePlugins } = await import("./index");
  for (const body of [
    { ...registry, schema: 2 },
    { ...registry, count: 2 },
    { plugins: [manager, manager], count: 2, schema: 1 },
    {
      ...registry,
      plugins: [
        {
          ...manager,
          id: "chksz.splayer-source",
          updateUrl: manager.updateUrl.replace(manager.id, "chksz.splayer-source"),
        },
      ],
    },
    { ...registry, plugins: [{ ...manager, updateUrl: manager.updateUrl + "?branch=other" }] },
    { ...registry, plugins: [{ ...manager, sha256: undefined }] },
    {
      ...registry,
      plugins: [{ ...manager, updateUrl: manager.updateUrl.replace("https:", "http:") }],
    },
  ]) {
    mocks.request.mockResolvedValue({ status: 200, body });
    expect((await mobilePlugins.market("q3cc")).ok).toBe(false);
    expect((await mobilePlugins.installFromMarket(manager.id, manager.version, "q3cc")).ok).toBe(
      false,
    );
  }
  mocks.request.mockResolvedValue({ status: 200, body: registry });
  expect((await mobilePlugins.installFromMarket(manager.id, "0.1.0", "q3cc")).ok).toBe(false);
  expect(
    (await mobilePlugins.installFromMarket(manager.id, manager.version, "q3cc", "0".repeat(64))).ok,
  ).toBe(false);
  expect((await mobilePlugins.installFromMarket(manager.id, manager.version)).ok).toBe(false);
  expect(mocks.fetchScript).not.toHaveBeenCalled();
  expect(TestWorker.instances).toHaveLength(0);
});

it("个人市场升级重验下载内容、地址、版本和插件类型，保留原授权", async () => {
  const plugins = await installManager();
  const update = managerCode.replace("@version " + manager.version, "@version 1.2.0");
  const present = (script: string) => {
    const entry = {
      ...manager,
      version: "1.2.0",
      sha256: createHash("sha256").update(script).digest("hex"),
    };
    mocks.request.mockResolvedValue({ status: 200, body: { ...registry, plugins: [entry] } });
    mocks.fetchScript.mockResolvedValue(script);
  };
  for (const bad of [
    managerCode,
    update.replace(manager.updateUrl, "https://example.invalid/one.js"),
    update.replace("@type control", "@type source"),
    update.replace("@id q3cc.lx-manager", "@id other"),
  ]) {
    present(bad);
    expect((await plugins.checkUpdate(manager.id)).ok).toBe(false);
    expect((await plugins.applyUpdate(manager.id)).ok).toBe(false);
  }
  await plugins.setPermission(manager.id, "ui", false);
  present(update);
  expect(await plugins.checkUpdate(manager.id)).toMatchObject({ ok: true, hasUpdate: true });
  mocks.fetchScript.mockResolvedValueOnce(update + "\nvoid 0");
  expect(await plugins.applyUpdate(manager.id)).toMatchObject({
    ok: false,
    error: expect.stringContaining("完整性"),
  });
  expect((await plugins.list())[0].manifest.version).toBe(manager.version);
  expect(await plugins.applyUpdate(manager.id)).toMatchObject({
    ok: true,
    plugin: { manifest: { version: "1.2.0", marketSource: "q3cc" }, permissions: { ui: false } },
  });
  expect(mocks.fetchScript).toHaveBeenLastCalledWith(manager.updateUrl, "error");
});

it("管理器仅预览、确认后启动，支持多个音源、压缩文件、兼容状态、权限与移除", async () => {
  const plugins = await installManager();
  const url = "https://example.invalid/lx.js?token=private";
  mocks.fetchScript.mockResolvedValue(lxSource);
  const item = await plugins.previewLxImport(manager.id, url);
  expect(item).toMatchObject({ name: "示例一", id: "custom.one", version: "1.0.0" });
  expect(TestWorker.instances).toHaveLength(1);
  expect(await plugins.inspectLxSources(manager.id)).toEqual([]);
  mocks.fetchScript.mockResolvedValue("bad script");
  expect(await plugins.finishLxImport(manager.id, item!.token, true)).toEqual({
    ok: true,
    id: "custom.one",
  });
  expect(mocks.fetchScript).toHaveBeenCalledTimes(1);
  expect((await plugins.finishLxImport(manager.id, item!.token, true)).ok).toBe(false);
  mocks.pick.mockResolvedValue("/lx.txt");
  const second = lxSource
    .replace("custom.one", "custom.two")
    .replace("示例一", "示例二")
    .replace("kw:", "tx:");
  mocks.read.mockResolvedValue("gz_" + deflateSync(second).toString("base64"));
  const fileItem = await plugins.previewLxImport(manager.id);
  expect(fileItem?.id).toBe("custom.two");
  expect(await plugins.finishLxImport(manager.id, fileItem!.token, true)).toMatchObject({
    ok: true,
  });
  await vi.waitFor(async () =>
    expect((await plugins.list()).every((i) => i.status.state === "ready")).toBe(true),
  );
  const post = vi.spyOn(TestWorker.instances[0], "postMessage");
  expect(await plugins.inspectLxSources(manager.id)).toMatchObject([
    {
      id: "custom.one",
      report: { status: "partial", details: "NCM · 无损 / 320k / 128k\nKG · 24-bit" },
    },
    { id: "custom.two", report: { status: "compatible" } },
  ]);
  const request = JSON.stringify(post.mock.calls);
  expect(request).not.toMatch(/私密名称|custom\.one|示例|example\.invalid|private|kw|token|lx\.on/);
  expect(
    await plugins.resolveUrl({
      pluginId: "custom.one",
      source: "wy",
      quality: "lossless",
      musicInfo: { songmid: "fixture" },
    }),
  ).toEqual({ url: "https://example.invalid/flac" });
  await plugins.setEnabled("custom.one", false);
  await plugins.setPermission("custom.two", "network", false);
  expect(await plugins.inspectLxSources(manager.id)).toMatchObject([
    { report: { status: "disabled" } },
    { report: { status: "blocked" } },
  ]);
  await plugins.uninstall("custom.two");
  expect(await plugins.inspectLxSources(manager.id)).toHaveLength(1);
  await plugins.uninstall(manager.id);
  expect((await plugins.list()).map((item) => item.manifest.id)).toEqual(["custom.one"]);
});

it("预览取消、过期、撤销界面授权或卸载管理器均不启动音源", async () => {
  const plugins = await installManager();
  vi.useFakeTimers();
  const url = "https://example.invalid/test.js";
  mocks.pick.mockResolvedValue(null);
  expect(await plugins.previewLxImport(manager.id)).toBeNull();
  mocks.fetchScript.mockResolvedValue(lxSource);
  const first = await plugins.previewLxImport(manager.id, url);
  expect(await plugins.finishLxImport(manager.id, first!.token, false)).toEqual({ ok: true });
  expect((await plugins.finishLxImport(manager.id, first!.token, true)).ok).toBe(false);
  const expired = await plugins.previewLxImport(manager.id, url);
  await vi.advanceTimersByTimeAsync(120001);
  expect((await plugins.finishLxImport(manager.id, expired!.token, true)).ok).toBe(false);
  const second = await plugins.previewLxImport(manager.id, url);
  await plugins.setPermission(manager.id, "ui", false);
  expect((await plugins.finishLxImport(manager.id, second!.token, true)).ok).toBe(false);
  await expect(plugins.inspectLxSources(manager.id)).rejects.toThrow("界面");
  await expect(plugins.previewLxImport(manager.id, url)).rejects.toThrow("界面");
  await plugins.setPermission(manager.id, "ui", true);
  const third = await plugins.previewLxImport(manager.id, url);
  await plugins.uninstall(manager.id);
  expect((await plugins.finishLxImport(manager.id, third!.token, true)).ok).toBe(false);
  expect(await plugins.list()).toEqual([]);
  expect(TestWorker.instances).toHaveLength(1);
});

it("拒绝非 LX 脚本和同名原生插件，替换同一 LX 需要重新预览并保留启停状态", async () => {
  const plugins = await installManager();
  const { installMobilePlugin } = await import("./index");
  const url = "https://example.invalid/test.js";
  await installMobilePlugin(source);
  for (const script of [
    managerCode,
    source,
    "<html>not a script</html>",
    lxSource.replace("custom.one", "test.source"),
    lxSource.replace("custom.one", manager.id),
  ]) {
    mocks.fetchScript.mockResolvedValue(script);
    await expect(plugins.previewLxImport(manager.id, url)).rejects.toThrow();
  }
  mocks.fetchScript.mockResolvedValue(lxSource.replace("@version 1.0.0", "@version 2.0.0"));
  const pending = await plugins.previewLxImport(manager.id, url);
  await installMobilePlugin(lxSource);
  expect((await plugins.finishLxImport(manager.id, pending!.token, true)).ok).toBe(false);
  await plugins.setEnabled("custom.one", false);
  const preview = await plugins.previewLxImport(manager.id, url);
  expect(preview).toMatchObject({ previousVersion: "1.0.0", version: "2.0.0" });
  expect((await plugins.finishLxImport(manager.id, preview!.token, true)).ok).toBe(true);
  expect(await plugins.inspectLxSources(manager.id)).toEqual([
    { id: "custom.one", report: { status: "disabled", details: "" } },
  ]);
  expect(await plugins.list()).toHaveLength(3);
});

it("三个预置源默认不下载，拒绝目录外请求和被篡改的脚本", async () => {
  const plugins = await installManager();
  const [info] = await plugins.list();
  if (info.status.state !== "ready") throw new Error("管理器未就绪");
  const presets = info.status.lxPresets!;
  expect(presets.map(({ key }) => key)).toEqual(["xinghai", "huanyin", "suyin"]);
  expect(presets.map(({ platforms }) => platforms)).toEqual([
    ["netease", "qqmusic", "kugou"],
    ["netease", "qqmusic"],
    ["netease", "qqmusic"],
  ]);
  expect(await plugins.inspectLxSources(manager.id)).toEqual([]);
  await expect(plugins.previewLxImport(manager.id, { preset: "../other" })).rejects.toThrow(
    "不存在",
  );
  expect(mocks.fetchScript).not.toHaveBeenCalled();
  expect(TestWorker.instances).toHaveLength(1);
  mocks.fetchScript.mockResolvedValue(lxSource);
  await expect(plugins.previewLxImport(manager.id, { preset: "xinghai" })).rejects.toThrow(
    "完整性",
  );
  expect(mocks.fetchScript).toHaveBeenCalledWith(
    "https://raw.githubusercontent.com/pdone/lx-music-source/" +
      presets[0].revision +
      "/xinghai/latest.js",
    "error",
  );
  expect(await plugins.list()).toHaveLength(1);
  expect(TestWorker.instances).toHaveLength(1);
});

it("手动脚本不能伪装成经个人市场核验的预置目录", async () => {
  const { mobilePlugins, installMobilePlugin } = await import("./index");
  await installMobilePlugin(managerCode);
  await vi.waitFor(async () =>
    expect((await mobilePlugins.list())[0].status).toMatchObject({ state: "ready", lxPresets: [] }),
  );
  await expect(mobilePlugins.previewLxImport(manager.id, { preset: "xinghai" })).rejects.toThrow(
    "不存在",
  );
  expect(mocks.fetchScript).not.toHaveBeenCalled();
});

it("预置源首次确认后运行，映射音质，停用和重载不重新下载，保留手动导入的源", async () => {
  const { mobilePlugins, installMobilePlugin } = await import("./index");
  const fixture = lxSource.replace(
    "@id custom.one",
    "@id sample.default\n * @updateUrl https://example.invalid/never.js",
  );
  const digest = createHash("sha256").update(fixture).digest("hex");
  const directory = managerCode
    .replace(/sha256:\s*"[a-f0-9]{64}"/, 'sha256: "' + digest + '"')
    .replace('version: "v3.2.23"', 'version: "1.0.0"');
  const entry = { ...manager, sha256: createHash("sha256").update(directory).digest("hex") };
  mocks.request.mockResolvedValue({ status: 200, body: { ...registry, plugins: [entry] } });
  mocks.fetchScript.mockResolvedValueOnce(directory);
  expect(
    (await mobilePlugins.installFromMarket(manager.id, entry.version, "q3cc", entry.sha256)).ok,
  ).toBe(true);
  await vi.waitFor(async () => expect((await mobilePlugins.list())[0].status.state).toBe("ready"));
  await installMobilePlugin(lxSource);
  mocks.fetchScript.mockRejectedValueOnce(new Error("主站连接超时"));
  mocks.request.mockResolvedValueOnce({ status: 200, body: fixture });
  const selection = await mobilePlugins.previewLxImport(manager.id, { preset: "xinghai" });
  expect(mocks.request.mock.calls.at(-1)?.[0]).toMatch(
    /^https:\/\/api.github.com\/repos\/pdone\/lx-music-source\/contents\/xinghai\/latest.js\?ref=[a-f0-9]{40}$/,
  );
  expect(selection?.preset).toBe("星海");
  expect(await mobilePlugins.list()).toHaveLength(2);
  await mobilePlugins.finishLxImport(manager.id, selection!.token, true);
  const installed = (await mobilePlugins.list())[2];
  expect(installed.manifest.lxPreset).toEqual({ key: "xinghai", sha256: digest });
  expect(installed.manifest.updateUrl).toBeUndefined();
  expect(installed.enabled).toBe(true);
  const id = installed.manifest.id;
  const args = { pluginId: id, source: "wy", musicInfo: { songmid: "test-only" } };
  await vi.waitFor(async () => expect((await mobilePlugins.list())[2].status.state).toBe("ready"));
  expect(await mobilePlugins.resolveUrl({ ...args, quality: "hi-res" })).toEqual({
    url: "https://example.invalid/flac",
    quality: "lossless",
  });
  await mobilePlugins.setEnabled(id, false);
  expect(TestWorker.instances[2].terminated).toBe(true);
  expect((await mobilePlugins.list())[1].enabled).toBe(true);
  mocks.fetchScript.mockClear();
  TestWorker.instances.forEach((worker) => worker.terminate());
  vi.resetModules();
  const reloaded = (await import("./index")).mobilePlugins;
  expect((await reloaded.list()).find((item) => item.manifest.id === id)).toMatchObject({
    enabled: false,
    status: { state: "disabled" },
  });
  await reloaded.setEnabled(id, true);
  expect(await reloaded.resolveUrl({ ...args, quality: "hq" })).toMatchObject({
    url: "https://example.invalid/320k",
  });
  expect(mocks.fetchScript).not.toHaveBeenCalled();
  await reloaded.uninstall(id);
  expect(await reloaded.list()).toHaveLength(2);
});

const lxCatalog = `/**
 * @id test.lx-catalog
 * @name 星海音乐源
 * @version 1.0.0
 */
lx.on("request", async ({source, info}) => {
  const m = info.musicInfo;
  if (m.interval !== "03:22" || m.albumId !== "album" || m.singer !== "A/B") throw Error("bad metadata");
  const id = source === "kg" ? m.hash : source === "tx" ? m.strMediaMid : m.songmid;
  return "https://example.invalid/" + source + "/" + id;
});
lx.send("inited", { sources: Object.fromEntries(["wy","tx","kg","kw"].map(key => [
  key, { type: "music", actions: ["musicUrl"], qualitys: ["320k"] }
])) });`;

it.each([
  ["wy", "netease", "42", "42"],
  ["tx", "qqmusic", "mid", "media-mid"],
  ["kg", "kugou", "a".repeat(32), "a".repeat(32)],
])("LX %s 与同平台原生插件独立搜索、分页和传递歌曲标识", async (key, platform, id, expected) => {
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  const { pluginSearchSources } = await import("@/utils/pluginSource");
  const native =
    source
      .replace("test.source", "chksz.splayer-source")
      .replace("测试音源", "ChKSz 音源")
      .replace("wy:", key + ":")
      .replace('["musicUrl"]', '["musicUrl", "musicSearch"]') +
    'splayer.on("musicSearch", ({keyword}) => ({list:[{id:"native",name:keyword}]}));';
  expect((await installMobilePlugin(native)).ok).toBe(true);
  expect((await installMobilePlugin(lxCatalog)).ok).toBe(true);
  await vi.waitFor(async () =>
    expect(pluginSearchSources(await mobilePlugins.list())).toHaveLength(4),
  );
  const options = pluginSearchSources(await mobilePlugins.list());
  expect(options.map((entry) => entry.label)).toEqual(
    expect.arrayContaining([
      "星海：NCM",
      "星海：QM",
      "星海：KG",
      "ChKSz：" + { wy: "NCM", tx: "QM", kg: "KG" }[key],
    ]),
  );
  const args = { source: key, keyword: " 测试曲目 ", page: 2, limit: 20 };
  const chksz = { ...args, pluginId: "chksz.splayer-source" };
  const lx = { ...args, pluginId: "test.lx-catalog" };
  const song = {
    source: platform,
    id,
    title: "测试曲目",
    album: { id: "album", name: "专辑" },
    artists: [{ name: "A" }, { name: "B" }],
    duration: 202000,
    fee: 1,
    explicit: true,
    mediaId: key === "tx" ? "media-mid" : undefined,
  };
  mocks.searchSongs.mockResolvedValue({
    items: [song, song, { ...song, source: "local", id: "0" }],
    total: 55,
    hasMore: true,
  });
  const [a, b] = await Promise.all([mobilePlugins.search(chksz), mobilePlugins.search(lx)]);
  expect(mocks.searchSongs).toHaveBeenCalledExactlyOnceWith(platform, "测试曲目", 20, 20);
  expect(a.items[0]?.id).toBe("plugin:chksz.splayer-source:" + key + ":native");
  expect(b).toMatchObject({
    total: 55,
    hasMore: true,
    items: [
      {
        id: "plugin:test.lx-catalog:" + key + ":" + id,
        source: "plugin",
        title: "测试曲目",
        artists: song.artists,
        fee: 1,
        explicit: true,
        duration: 202000,
        plugin: {
          pluginId: lx.pluginId,
          source: key,
          musicInfo: { id, songmid: id, albumId: "album", interval: "03:22" },
        },
      },
    ],
  });
  const musicInfo = b.items[0].plugin!.musicInfo;
  expect(
    await mobilePlugins.resolveUrl({
      pluginId: lx.pluginId,
      source: key,
      musicInfo: { ...musicInfo, songmid: id },
    }),
  ).toMatchObject({ url: "https://example.invalid/" + key + "/" + expected });
  await mobilePlugins.setEnabled(lx.pluginId, false);
  await expect(mobilePlugins.search(lx)).rejects.toThrow("不可用");
  expect((await mobilePlugins.search(chksz)).items).toEqual(a.items);
  expect(mocks.searchSongs).toHaveBeenCalledTimes(1);
});

it("LX 不支持的平台或关闭联网后不请求曲库，并丢弃关停前的搜索结果", async () => {
  const { installMobilePlugin, mobilePlugins } = await import("./index");
  const { pluginSearchSources } = await import("@/utils/pluginSource");
  await installMobilePlugin(lxCatalog);
  await vi.waitFor(async () =>
    expect(pluginSearchSources(await mobilePlugins.list())).toHaveLength(3),
  );
  const args = { pluginId: "test.lx-catalog", source: "wy", keyword: "测试" };
  await expect(mobilePlugins.search({ ...args, source: "kw" })).rejects.toThrow("不可用");
  let finish!: () => void;
  mocks.searchSongs.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ items: [], total: 0, hasMore: false });
      }),
  );
  const search = mobilePlugins.search(args);
  await vi.waitFor(() => expect(mocks.searchSongs).toHaveBeenCalledOnce());
  await mobilePlugins.setPermission(args.pluginId, "network", false);
  finish();
  await expect(search).rejects.toThrow("已取消");
  expect(pluginSearchSources(await mobilePlugins.list())).toEqual([]);
  await expect(mobilePlugins.search(args)).rejects.toThrow("不可用");
  expect(mocks.searchSongs).toHaveBeenCalledOnce();
});
