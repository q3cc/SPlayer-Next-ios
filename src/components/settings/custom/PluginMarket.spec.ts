import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import zhCN from "@/i18n/locales/zh-CN.json";
import { usePluginsStore } from "@/stores/plugins";
import registry from "@/mobile/plugins/bundled/registry.json";
import type { PluginInfo } from "@shared/types/plugin";
import PluginMarket from "./PluginMarket.vue";
import PluginLxManager from "./PluginLxManager.vue";

vi.mock("@/utils/config", () => ({ isMobile: true }));
vi.mock("@/composables/useToast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const personal = registry.plugins[0];
const official = { id: "example.plugin", version: "1.0.0", name: "官方测试插件" };
const plugins = {
  market: vi.fn(),
  installFromMarket: vi.fn(),
  list: vi.fn(),
  onStatus: vi.fn(),
  inspectLxSources: vi.fn(),
  previewLxImport: vi.fn(),
  finishLxImport: vi.fn(),
  uninstall: vi.fn(),
  setEnabled: vi.fn(),
};

const global = {
  plugins: [createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } })],
  stubs: {
    SButton: { template: "<button><slot /></button>" },
    STag: { template: "<span><slot /></span>" },
    SLoading: true,
    SDialog: { template: '<section><slot/><slot name="footer"/></section>' },
    SAlert: { template: "<p><slot/></p>" },
    SInput: { template: "<input/>" },
    IconLucideAudioLines: true,
    IconLucideCircleCheck: true,
    IconLucideDownload: true,
    IconLucideArrowUpCircle: true,
    IconLucideFolderOpen: true,
    IconLucideLink: true,
    IconLucidePuzzle: true,
    PluginCardBase: {
      props: ["name"],
      template: '<article>{{name}}<slot name="tags"/><slot name="actions"/></article>',
    },
  },
};
beforeEach(() => {
  vi.resetAllMocks();
  setActivePinia(createPinia());
  vi.stubGlobal("api", { plugins });
  plugins.installFromMarket.mockResolvedValue({ ok: true });
  plugins.list.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllGlobals());

it.each(["official", "q3cc"])(
  "同时请求两个源，%s 延迟时仍可看到并安装另一个源的插件",
  async (slow) => {
    const fast = slow === "q3cc" ? "official" : "q3cc";
    let finish!: () => void;
    plugins.market.mockImplementation(async (market: string) => {
      if (market === slow)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return { ok: true, plugins: [market === "q3cc" ? personal : official] };
    });
    const wrapper = mount(PluginMarket, { global });
    await flushPromises();
    expect(plugins.market.mock.calls).toEqual([["q3cc"], ["official"]]);
    expect(wrapper.findAll("article")).toHaveLength(1);
    expect(wrapper.find("article").text()).toContain(
      fast === "q3cc" ? personal.name : official.name,
    );
    await wrapper.find("article button").trigger("click");
    await flushPromises();
    expect(plugins.installFromMarket).toHaveBeenCalledWith(
      fast === "q3cc" ? personal.id : official.id,
      fast === "q3cc" ? personal.version : official.version,
      fast,
      fast === "q3cc" ? personal.sha256 : undefined,
    );
    finish();
    await flushPromises();
    const cards = wrapper.findAll("article");
    expect(cards).toHaveLength(2);
    expect(cards[0].text()).toContain(zhCN.settings.plugins.personal);
    expect(cards[1].text()).toContain(zhCN.settings.plugins.official);
    wrapper.unmount();
  },
);

it("个人源离线兜底与官方源错误可同时显示，重试官方源不重新载入个人源", async () => {
  plugins.market
    .mockResolvedValueOnce({ ok: true, bundled: true, plugins: [personal] })
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce({ ok: true, plugins: [official] });
  const wrapper = mount(PluginMarket, { global });
  await flushPromises();
  expect(wrapper.text()).toContain(zhCN.settings.plugins.offlineMarket);
  expect(wrapper.text()).toContain(zhCN.settings.plugins.marketError);
  expect(wrapper.findAll("article")).toHaveLength(1);
  const retries = wrapper.findAll("button").filter((button) => button.text() === zhCN.common.retry);
  await retries[1].trigger("click");
  await flushPromises();
  expect(plugins.market.mock.calls).toEqual([["q3cc"], ["official"], ["official"]]);
  expect(wrapper.findAll("article")).toHaveLength(2);
  expect(wrapper.text()).not.toContain(zhCN.settings.plugins.marketError);
  wrapper.unmount();
});

it("管理器预览时不执行，取消和确认分开处理，卸载音源二次确认", async () => {
  const store = usePluginsStore();
  const preview = { id: "lx.demo", token: "1", name: "测试音源", version: "1.0.0" };
  const info = {
    manifest: { ...preview, protocol: "lx" },
    enabled: true,
    status: { state: "ready", sources: {} },
  } as unknown as PluginInfo;
  plugins.previewLxImport.mockResolvedValue(preview);
  plugins.finishLxImport.mockResolvedValue({ ok: true });
  plugins.inspectLxSources.mockResolvedValue([
    { id: preview.id, report: { status: "compatible", details: "NCM · 320k" } },
  ]);
  plugins.list.mockResolvedValue([info]);
  plugins.uninstall.mockResolvedValue({ ok: true });
  const wrapper = mount(PluginLxManager, { props: { managerId: personal.id }, global });
  const click = async (text: string) => {
    await wrapper
      .findAll("button")
      .find((b) => b.text() === text)!
      .trigger("click");
    await flushPromises();
  };
  expect(wrapper.text()).toContain(zhCN.settings.plugins.lx.empty);
  await click(zhCN.settings.plugins.importLocal);
  expect(wrapper.text()).toContain(preview.name);
  expect(plugins.finishLxImport).not.toHaveBeenCalled();
  await click(zhCN.common.cancel);
  expect(plugins.finishLxImport).toHaveBeenLastCalledWith(personal.id, "1", false);
  await click(zhCN.settings.plugins.importLocal);
  await click(zhCN.settings.plugins.importUrlSubmit);
  expect(plugins.finishLxImport).toHaveBeenLastCalledWith(personal.id, "1", true);
  expect(wrapper.text()).toContain("NCM · 320k");
  expect(wrapper.text()).toContain(zhCN.settings.plugins.lx.status.compatible);
  await click(zhCN.settings.plugins.lx.disable);
  expect(plugins.setEnabled).toHaveBeenCalledWith(preview.id, false);
  expect(store.list[0].enabled).toBe(false);
  await click(zhCN.settings.plugins.uninstall);
  expect(plugins.uninstall).not.toHaveBeenCalled();
  await click(zhCN.common.confirm);
  expect(plugins.uninstall).toHaveBeenCalledWith(preview.id);
  expect(wrapper.text()).toContain(zhCN.settings.plugins.lx.empty);
  wrapper.unmount();
});

it("预置源开关默认关闭，开启时先预览，已启用源直接停用", async () => {
  const store = usePluginsStore();
  const manager = {
    manifest: { id: personal.id },
    enabled: true,
    permissions: { ui: true },
    status: {
      state: "ready",
      sourceManager: "lx",
      lxPresets: [
        {
          key: "xinghai",
          name: "星海",
          version: "v3.2.23",
          platforms: ["netease", "qqmusic", "kugou"],
          sha256: "sample",
        },
      ],
    },
  } as unknown as PluginInfo;
  const source = {
    manifest: {
      id: "preset.sample",
      protocol: "lx",
      lxPreset: { key: "xinghai", sha256: "sample" },
    },
    enabled: true,
    status: { state: "ready", sources: {} },
  } as unknown as PluginInfo;
  store.list = [manager];
  plugins.previewLxImport.mockResolvedValue({
    token: "2",
    id: "preset.sample",
    name: "星海音乐源",
    version: "v3.2.23",
    preset: "星海",
  });
  plugins.finishLxImport.mockResolvedValue({ ok: true });
  plugins.inspectLxSources.mockResolvedValue([
    { id: "preset.sample", report: { status: "partial", details: "NCM · 320k" } },
  ]);
  plugins.list.mockResolvedValue([manager, source]);
  const wrapper = mount(PluginLxManager, {
    props: { managerId: personal.id },
    global: {
      ...global,
      stubs: {
        ...global.stubs,
        SSwitch: {
          props: ["modelValue"],
          template: `<button role="switch" :aria-checked="modelValue" @click="$emit('update:modelValue',!modelValue)" />`,
        },
      },
    },
  });
  const toggle = () => wrapper.find('[role="switch"]');
  expect(toggle().attributes("aria-checked")).toBe("false");
  expect(wrapper.text()).toContain("NCM · QM · KG");
  expect(plugins.previewLxImport).not.toHaveBeenCalled();
  await toggle().trigger("click");
  await flushPromises();
  expect(plugins.previewLxImport).toHaveBeenCalledWith(personal.id, { preset: "xinghai" });
  expect(plugins.finishLxImport).not.toHaveBeenCalled();
  await wrapper
    .findAll("button")
    .find((b) => b.text() === zhCN.settings.plugins.lx.confirmEnable)!
    .trigger("click");
  await flushPromises();
  expect(toggle().attributes("aria-checked")).toBe("true");
  expect(wrapper.text()).toContain("NCM · 320k");
  await toggle().trigger("click");
  await flushPromises();
  expect(plugins.setEnabled).toHaveBeenCalledWith(source.manifest.id, false);
  expect(toggle().attributes("aria-checked")).toBe("false");
  expect(plugins.previewLxImport).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});
