import { flushPromises, shallowMount } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reactive } from "vue";
import Search from "./Search.vue";

const mocks = vi.hoisted(() => ({
  songs: vi.fn(),
  search: vi.fn(),
  replace: vi.fn(),
}));
const route = reactive({ name: "search", query: {} as Record<string, string> });
const plugins = reactive({ lxManagers: new Set<string>(), list: [] as unknown[] });
vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({ replace: mocks.replace }),
}));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/status", () => ({
  useStatusStore: () => reactive({ searchPlatform: "qqmusic" }),
}));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: () => plugins }));
vi.mock("@/apis/search", () => ({
  searchSongs: mocks.songs,
  searchArtists: vi.fn(),
  searchAlbums: vi.fn(),
  searchPlaylists: vi.fn(),
}));
vi.mock("@/utils/navigate", () => ({
  navigateToAlbum: vi.fn(),
  navigateToArtist: vi.fn(),
  navigateToPlaylist: vi.fn(),
}));

/** 同一平台注册两个插件，用于检查路由是否保留各自身份 */
const source = (id: string, name: string, lx = true) => ({
  manifest: { id, name, protocol: lx ? "lx" : undefined },
  enabled: true,
  permissions: { network: true },
  status: {
    state: "ready",
    sources: { tx: { name: "QM", actions: lx ? ["musicUrl"] : ["musicSearch", "musicUrl"] } },
  },
});
/** 挂载搜索页，保留真实路由监听和搜索请求生命周期 */
const renderPage = () =>
  shallowMount(Search, {
    global: {
      stubs: {
        STabs: { name: "STabs", props: ["tabs", "modelValue"], template: "<div/>" },
        SSelect: { name: "SSelect", props: ["options", "modelValue"], template: "<div/>" },
        SButton: { template: "<button><slot/></button>" },
        SongList: { name: "SongList", props: ["items", "source"], template: "<div/>" },
        PluginLxManager: true,
        CoverList: true,
        SLoading: true,
        IconLucideSlidersHorizontal: true,
        IconLucidePuzzle: true,
        IconLucideSearch: true,
        IconLucideSearchX: true,
        IconLucideTriangleAlert: true,
        IconLucideRotateCw: true,
      },
    },
  });
let wrapper: ReturnType<typeof renderPage>;
beforeEach(() => {
  vi.clearAllMocks();
  plugins.list = [];
  plugins.lxManagers.clear();
  route.query = { q: "测试" };
  mocks.replace.mockImplementation(({ query }) => {
    route.query = query;
  });
  mocks.songs.mockResolvedValue({ items: [], total: 0, hasMore: false });
  mocks.search.mockResolvedValue({ items: [], total: 0, hasMore: false });
  Object.assign(window, { api: { plugins: { search: mocks.search } } });
});
afterEach(() => wrapper?.unmount());

it("三个预置全关时安装管理器也能显示插件入口，不向脚本发送关键词", async () => {
  plugins.lxManagers.add("q3cc.lx-manager");
  wrapper = renderPage();
  await flushPromises();
  const tabs = wrapper.getComponent({ name: "STabs" });
  expect(tabs.props("tabs").map((item: { key: string }) => item.key)).toEqual([
    "netease",
    "qqmusic",
    "kugou",
    "plugin",
  ]);
  tabs.vm.$emit("update:modelValue", "plugin");
  await flushPromises();
  expect(wrapper.text()).toContain("settings.plugins.lx.manage");
  expect(wrapper.text()).toContain("search.enableLx");
  expect(mocks.search).not.toHaveBeenCalled();
  expect(mocks.songs).toHaveBeenCalledOnce();
  plugins.list.push(source("demo", "幻音音源"));
  await flushPromises();
  expect(wrapper.getComponent({ name: "SSelect" }).props("options")[0].label).toBe("幻音：QM");
  expect(mocks.search).not.toHaveBeenCalled();
});

it("同一插件入口切换原生与 LX，丢弃过期结果且不静默切换已关闭的音源", async () => {
  plugins.list = [
    source("test.lx", "星海音乐源"),
    source("chksz.splayer-source", "ChKSz 音源", false),
  ];
  route.query = { q: "测试", tab: "albums", platform: "plugin", plugin: "test.lx", source: "tx" };
  let finish!: () => void;
  mocks.search
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ items: [{ id: "late" }], total: 1, hasMore: false });
        }),
    )
    .mockResolvedValueOnce({ items: [{ id: "current" }], total: 1, hasMore: false });
  wrapper = renderPage();
  await flushPromises();
  const select = wrapper.getComponent({ name: "SSelect" });
  const options = select.props("options");
  expect(options.map((entry: { label: string }) => entry.label)).toEqual(["星海：QM", "ChKSz：QM"]);
  expect(mocks.search).toHaveBeenCalledWith(
    expect.objectContaining({ pluginId: "test.lx", source: "tx", keyword: "测试" }),
  );
  select.vm.$emit("update:modelValue", options[1].value);
  await flushPromises();
  finish();
  await flushPromises();
  expect(route.query).toMatchObject({ plugin: "chksz.splayer-source", source: "tx", tab: "songs" });
  expect(wrapper.getComponent({ name: "SongList" }).props("items")).toEqual([{ id: "current" }]);
  plugins.list.pop();
  await flushPromises();
  expect(wrapper.findComponent({ name: "SongList" }).exists()).toBe(false);
  expect(wrapper.text()).toContain("search.pluginSource");
  expect(mocks.songs).not.toHaveBeenCalled();
  expect(mocks.search).toHaveBeenCalledTimes(2);
  wrapper.getComponent({ name: "STabs" }).vm.$emit("update:modelValue", "kugou");
  await flushPromises();
  expect(mocks.songs).toHaveBeenCalledExactlyOnceWith("kugou", "测试", 0, 50);
});
