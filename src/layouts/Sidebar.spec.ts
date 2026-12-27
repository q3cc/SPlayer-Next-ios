import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import type { Window as TestWindow } from "happy-dom";
import { nextTick, reactive, ref } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import SideBar from "@/components/layout/SideBar.vue";
import SideBarLogo from "@/components/layout/SideBarLogo.vue";
import SMenu from "@/components/ui/SMenu.vue";
import MainLayout from "./MainLayout.vue";
import MobileMainLayout from "./MobileMainLayout.vue";

const viewport = (window as unknown as TestWindow).happyDOM;
const originalWidth = window.innerWidth;
const appearance = reactive({
  routeTransition: "none",
  sidebarCollapsed: false,
  sidebarHiddenKeys: ["group-my-playlists"],
  sidebarNavGroups: [{ keys: ["/", "/library"] }],
});

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({ appearance, system: { system: {} } }),
}));
vi.mock("@/stores/media", () => ({ useMediaStore: () => ({ track: null }) }));
vi.mock("@/stores/status", () => ({ useStatusStore: () => ({ isPlayerExpanded: ref(false) }) }));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({}) }));
vi.mock("@/stores/playlist", () => ({
  usePlaylistStore: () => ({ initialized: true, playlists: [] }),
}));
vi.mock("@/stores/download", () => ({ useDownloadStore: () => ({ init: vi.fn() }) }));
vi.mock("@/utils/config", () => ({ isIOS: true, isMobile: true }));
vi.mock("@/core/player", () => ({}));
vi.mock("@/settings/useSettingsDialog", () => ({ useSettingsDialog: vi.fn() }));
vi.mock("@/services/coverTransition", () => ({ coverTransitionActive: { value: false } }));
vi.mock("@/services/playerTransition", () => ({
  fullPlayerReady: { value: false },
  playerTransitionActive: { value: false },
  cancelPlayerTransition: vi.fn(),
}));
vi.mock("@/composables/useHeartMode", () => ({ useHeartMode: () => ({}) }));
vi.mock("@/composables/useOrpheusProtocol", () => ({ useOrpheusProtocol: vi.fn() }));
vi.mock("@/composables/useExternalFileHandler", () => ({ useExternalFileHandler: vi.fn() }));
vi.mock("@/components/player/PlayerSurface.vue", () => ({ default: { template: "<div />" } }));
vi.mock("~icons/sp/heart-mode", () => ({ default: {} }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("vue-router", () => ({ useRouter: vi.fn(), useRoute: () => ({ path: "/" }) }));

let wrapper: VueWrapper;

/** 渲染实际布局、侧栏与菜单，检查外框宽度与文字显隐是否一致 */
const openLayout = async (layout: typeof MobileMainLayout | typeof MainLayout, width: number) => {
  viewport.setViewport({ width });
  vi.stubGlobal("api", { window: { setPlayerExpanded: vi.fn() } });
  wrapper = mount(layout, {
    global: {
      components: { SideBar, SideBarLogo, SMenu },
      stubs: {
        SContextMenu: { inheritAttrs: false, template: "<slot />" },
        STooltip: { inheritAttrs: false, template: "<slot />" },
        SLogo: true,
        SImg: true,
        SDivider: true,
        PlaylistCreateDialog: true,
        RouterView: true,
        NavHeader: true,
        MobileNav: true,
        PlayerBar: true,
        SToast: true,
        SPerformanceMonitor: true,
        SDialogProvider: true,
        SettingsDialog: true,
        VocalBalanceDialog: true,
        MobileUpdateDialog: true,
        UpdateDialog: true,
        MusicCommentsDialog: true,
        AudioInfoDialog: true,
      },
    },
  });
  await flushPromises();
  // happy-dom 在首次 resize 时记录各条媒体查询的初值
  window.dispatchEvent(new Event("resize"));
};

/** 图标栏应收起文字，完整侧栏应显示名称和标题 */
const checkSidebar = (collapsed: boolean) => {
  expect(wrapper.get("aside").classes()).toContain(collapsed ? "w-16" : "w-60");
  const label = wrapper.get('[data-menu-key="/library"] span');
  expect(label.text()).toBe("nav.library");
  expect(label.classes()).toContain(collapsed ? "opacity-0" : "opacity-100");
  expect(wrapper.getComponent(SideBarLogo).props("collapsed")).toBe(collapsed);
};

afterEach(() => {
  wrapper?.unmount();
  appearance.sidebarCollapsed = false;
  viewport.setViewport({ width: originalWidth });
  vi.unstubAllGlobals();
});

it("iPad Air 横屏显示侧栏文字，分屏切回横屏后仍显示", async () => {
  await openLayout(MobileMainLayout, 1180);
  checkSidebar(false);
  viewport.setViewport({ width: 900 });
  await nextTick();
  expect(wrapper.find("aside").exists()).toBe(false);
  viewport.setViewport({ width: 1024 });
  await nextTick();
  checkSidebar(false);
  appearance.sidebarCollapsed = true;
  await nextTick();
  checkSidebar(true);
});

it("桌面端保留 1200 像素以下自动折叠及手动折叠", async () => {
  await openLayout(MainLayout, 1180);
  checkSidebar(true);
  viewport.setViewport({ width: 1200 });
  await nextTick();
  checkSidebar(false);
  appearance.sidebarCollapsed = true;
  await nextTick();
  checkSidebar(true);
});
