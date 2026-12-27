import type { RouteLocationNormalizedLoaded } from "vue-router";

/** 桌面和移动端共用缓存名单，依赖 onActivated 加载的页面必须在其中 */
export const cachedViews = [
  "Home",
  "Library",
  "Liked",
  "History",
  "Download",
  "Daily",
  "Favorites",
  "Cloud",
  "LocalList",
  "Folders",
  "SearchPage",
  "Artist",
  "Stats",
  "StreamingIndex",
];

/**
 * 详情按路径和服务器隔离，切换标签时沿用同一实例
 * @param route - 当前路由
 * @returns 详情实例或父列表的缓存键
 */
export const getViewCacheKey = (route: RouteLocationNormalizedLoaded): string => {
  if (!route.matched.some((record) => record.path.includes(":"))) {
    return route.matched[1]?.path ?? route.path;
  }
  const serverId = typeof route.query.serverId === "string" ? route.query.serverId : "";
  return `${route.path}:${serverId}`;
};
