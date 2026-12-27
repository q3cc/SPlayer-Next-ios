import { ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, expect, it, vi } from "vitest";
import { loadArtist } from "@/services/artistLoader";
import Artist from "@/pages/Artist.vue";
import MobileMainLayout from "./MobileMainLayout.vue";

vi.mock("@/services/artistLoader", () => ({ loadArtist: vi.fn() }));
vi.mock("@/services/coverTransition", () => ({
  getCoverPreview: () => undefined,
  coverTransitionActive: { value: false },
}));
vi.mock("@/apis/artist/netease", () => ({ fetchArtistSongs: vi.fn() }));
vi.mock("@/apis/artist/qqmusic", () => ({ fetchQQMusicArtistSongs: vi.fn() }));
vi.mock("@/utils/navigate", () => ({ navigateToAlbum: vi.fn() }));
vi.mock("@/core/player", () => ({}));
vi.mock("@/components/list/SongList.vue", () => ({ default: { template: "<div />" } }));
vi.mock("@/components/player/PlayerSurface.vue", () => ({ default: { template: "<div />" } }));
vi.mock("@/composables/useOrpheusProtocol", () => ({ useOrpheusProtocol: vi.fn() }));
vi.mock("@/composables/useExternalFileHandler", () => ({ useExternalFileHandler: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/utils/config", () => ({ isIOS: true, isMobile: true }));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({ appearance: { routeTransition: "none" }, system: { system: {} } }),
}));
vi.mock("@/stores/media", () => ({ useMediaStore: () => ({ track: null }) }));
vi.mock("@/stores/status", () => ({ useStatusStore: () => ({ isPlayerExpanded: ref(false) }) }));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({ artists: [] }) }));
vi.mock("@/stores/library", () => ({ useLibraryStore: () => ({ tracks: [] }) }));
vi.mock("@/stores/streaming", () => ({ useStreamingStore: () => ({ servers: [] }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let wrapper: ReturnType<typeof mount>;
afterEach(() => {
  wrapper?.unmount();
  vi.mocked(loadArtist).mockReset();
});

/** 通过移动布局的真实路由和 KeepAlive 进入歌手详情，复现首次激活顺序 */
const openArtist = async (path: string) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: { template: "<div />" } },
      { path: "/artist/:source/:id", component: Artist },
    ],
  });
  vi.mocked(loadArtist).mockImplementation(async (source, id, { onUpdate, serverId }) => {
    onUpdate({
      id,
      source,
      name: serverId ?? id,
      tracks: [],
      albums: [],
      trackCount: 0,
      albumCount: 0,
    });
  });
  await router.push(path);
  wrapper = mount(MobileMainLayout, {
    global: {
      plugins: [router],
      stubs: {
        SideBar: true,
        NavHeader: true,
        PlayerBar: true,
        MobileNav: true,
        SToast: true,
        SPerformanceMonitor: true,
        SDialogProvider: true,
        SettingsDialog: true,
        VocalBalanceDialog: true,
        MobileUpdateDialog: true,
        MusicCommentsDialog: true,
        DetailCover: true,
        SInput: true,
        STabs: true,
        SDropdownMenu: true,
        SLoading: true,
        CoverList: true,
        IconLucideListMusic: true,
        IconLucideDisc3: true,
        IconLucideHourglass: true,
        IconLucidePlay: true,
        IconMaterialSymbolsFavoriteRounded: true,
        IconMaterialSymbolsFavoriteOutlineRounded: true,
        IconLucideEllipsis: true,
        IconLucideSearch: true,
        IconLucideMusic: true,
        IconLucideTriangleAlert: true,
        IconLucideRefreshCw: true,
        SButton: { template: "<button><slot /></button>" },
      },
    },
  });
  await flushPromises();
  return router;
};

it("首次进入歌手页会加载，切换标签与返回同一歌手不会重复加载", async () => {
  const path = "/artist/netease/123";
  const router = await openArtist(path);
  expect(loadArtist).toHaveBeenCalledExactlyOnceWith("netease", "123", expect.anything());
  expect(wrapper.get("h1").text()).toBe("123");
  await router.push(path + "?tab=albums");
  await router.push("/artist/netease/456");
  await flushPromises();
  expect(wrapper.get("h1").text()).toBe("456");
  await router.push(path);
  await flushPromises();
  expect(wrapper.get("h1").text()).toBe("123");
  expect(loadArtist).toHaveBeenCalledTimes(2);
});

it("不同媒体服务器的同一歌手编号独立加载和恢复", async () => {
  const path = "/artist/streaming/1?serverId=";
  const router = await openArtist(path + "a");
  await router.push(path + "b");
  await flushPromises();
  expect(wrapper.get("h1").text()).toBe("b");
  await router.push(path + "a");
  await flushPromises();
  expect(wrapper.get("h1").text()).toBe("a");
  expect(loadArtist).toHaveBeenCalledTimes(2);
});

it("未找到歌手时显示重试入口，重试成功后能显示详情", async () => {
  vi.mocked(loadArtist).mockImplementationOnce(async (_source, _id, { onUpdate }) =>
    onUpdate(null),
  );
  await openArtist("/artist/local/unknown");
  expect(wrapper.text()).toContain("artist.unavailable");
  await wrapper.get("button").trigger("click");
  await flushPromises();
  expect(wrapper.get("h1").text()).toBe("unknown");
  expect(wrapper.text()).not.toContain("artist.unavailable");
});
