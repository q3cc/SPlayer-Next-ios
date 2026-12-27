import { mobileInstallType, mobilePlatform } from "@/mobile/platform";

/** 是否为开发环境 */
export const isDev = import.meta.env.MODE === "development" || import.meta.env.DEV;

// 移动端分包可能早于 window.api 初始化，平台信息与桥接共用同一构建目标
const mobileBuild = import.meta.env.MODE === "mobile";
const platform = mobileBuild ? mobilePlatform : window.api?.system?.platform;
/** 是否为 Windows 系统 */
export const isWin = !mobileBuild && platform === "win32";
/** 是否为 macOS 系统 */
export const isMac = !mobileBuild && platform === "darwin";
/** 是否为 Linux 系统 */
export const isLinux = !mobileBuild && platform === "linux";
/** 是否为移动端 */
export const isMobile = mobileBuild || platform === "ios" || platform === "android";
/** 是否为 iOS / iPadOS */
export const isIOS = import.meta.env.VITE_MOBILE_TARGET === "android" ? false : platform === "ios";
/** 是否为 Android */
export const isAndroid =
  import.meta.env.VITE_MOBILE_TARGET === "ios" ? false : platform === "android";

/** 应用版本号 */
export const APP_VERSION = __APP_VERSION__;

/** 安装类型 */
export const INSTALL_TYPE = mobileBuild ? mobileInstallType : window.api?.system?.installType;
/** 是否为 AppX 安装 */
export const IS_APPX = INSTALL_TYPE === "appx";
/** 仓库地址 */
export const REPO_URL = __APP_REPO_URL__;
/** 项目名称 */
export const REPO_NAME = __APP_REPO_NAME__;
/** 版权署名 */
export const COPYRIGHT_HOLDER = __APP_AUTHOR__;
/** 官网地址 */
export const HOMEPAGE_URL = __APP_HOMEPAGE__;
/** 作者主页 */
export const AUTHOR_URL = __APP_AUTHOR_URL__;
/** Git 提交哈希 */
export const COMMIT_HASH = __COMMIT_HASH__;
/** Git 提交日期 */
export const COMMIT_DATE = __COMMIT_DATE__;
