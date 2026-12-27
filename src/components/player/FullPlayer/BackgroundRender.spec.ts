import { mount } from "@vue/test-utils";
import { nextTick, ref } from "vue";
import { expect, it, vi } from "vitest";
import BackgroundRender from "./MobileBackgroundRender.vue";

const renderer = vi.hoisted(() => ({
  create: vi.fn(),
  options: vi.fn(),
  getRenderer: vi.fn(),
  setAlbum: vi.fn(),
  setFPS: vi.fn(),
  setRenderScale: vi.fn(),
  setHasLyric: vi.fn(),
  setStaticMode: vi.fn(),
  setFlowSpeed: vi.fn(),
  setLowFreqVolume: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  dispose: vi.fn(),
  getElement: () => document.createElement("canvas"),
}));
const visibility = ref("visible");
vi.mock("@applemusic-like-lyrics/core", () => ({
  BackgroundRender: {
    new: (type: new () => unknown) => {
      renderer.create(type);
      const inner = new type();
      renderer.getRenderer.mockReturnValue(inner);
      return renderer;
    },
  },
  MeshGradientRenderer: class {},
  TitaniumRenderer: class {
    setOptions = renderer.options;
  },
  IsolationRenderer: class {},
}));
vi.mock("@vueuse/core", () => ({
  useDocumentVisibility: () => visibility,
  useRafFn: () => ({ pause: vi.fn(), resume: vi.fn() }),
}));
vi.mock("@/services/playback", () => ({ getFftFrame: vi.fn() }));
vi.mock("@/services/fftCapture", () => ({ acquireFft: vi.fn(), releaseFft: vi.fn() }));

it("pauses hidden rendering, uses static frames when paused, and disposes on unmount", async () => {
  const wrapper = mount(BackgroundRender, { props: { playing: true } });
  expect(renderer.setStaticMode).toHaveBeenLastCalledWith(false);
  await wrapper.setProps({ playing: false });
  expect(renderer.setStaticMode).toHaveBeenLastCalledWith(true);
  expect(renderer.setFlowSpeed).toHaveBeenLastCalledWith(0);
  renderer.pause.mockClear();
  await wrapper.setProps({ active: false });
  expect(renderer.pause).toHaveBeenCalledOnce();
  await wrapper.setProps({ active: true, playing: true });
  expect(renderer.setStaticMode).toHaveBeenLastCalledWith(false);
  renderer.pause.mockClear();
  visibility.value = "hidden";
  await nextTick();
  expect(renderer.pause).toHaveBeenCalledOnce();
  wrapper.unmount();
  expect(renderer.dispose).toHaveBeenCalledOnce();
});

it("切换 Titanium 参数时原位更新，不重建画布", async () => {
  visibility.value = "visible";
  renderer.create.mockClear();
  const wrapper = mount(BackgroundRender, {
    props: { renderEngine: "titanium", titaniumOptions: { grain: 0.2, dithering: true } },
  });
  expect(renderer.options).toHaveBeenCalledWith({ grain: 0.2, dithering: true });
  await wrapper.setProps({ titaniumOptions: { grain: 0.1, sheen: 0.3 } });
  expect(renderer.options).toHaveBeenLastCalledWith({ grain: 0.1, sheen: 0.3 });
  expect(renderer.create).toHaveBeenCalledOnce();
  wrapper.unmount();
});

it("显存不足时按高级、网格、静态底色的顺序降级", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  renderer.create.mockClear().mockImplementation(() => {
    throw new Error("WebGL unavailable");
  });
  try {
    const wrapper = mount(BackgroundRender, {
      props: { renderEngine: "isolation", enableBeat: true },
    });
    expect(renderer.create).toHaveBeenCalledTimes(2);
    expect(wrapper.find("canvas").exists()).toBe(false);
    wrapper.unmount();
  } finally {
    warn.mockRestore();
    renderer.create.mockReset();
  }
});
