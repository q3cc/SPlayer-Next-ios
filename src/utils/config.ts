/** 是否为开发环境 */
export const isDev = import.meta.env.MODE === "development" || import.meta.env.DEV;

/** 操作系统平台 */
const platform = window.api?.system?.platform;
/** 是否为 Windows 系统 */
export const isWin = import.meta.env.MODE !== "mobile" && platform === "win32";
/** 是否为 macOS 系统 */
export const isMac = import.meta.env.MODE !== "mobile" && platform === "darwin";
/** 是否为 Linux 系统 */
export const isLinux = import.meta.env.MODE !== "mobile" && platform === "linux";
/** 是否为移动端 */
export const isMobile =
  import.meta.env.MODE === "mobile" || platform === "ios" || platform === "android";
/** 是否为 iOS / iPadOS */
export const isIOS = import.meta.env.VITE_MOBILE_TARGET === "android" ? false : platform === "ios";
/** 是否为 Android */
export const isAndroid =
  import.meta.env.VITE_MOBILE_TARGET === "ios" ? false : platform === "android";

/** 应用版本号 */
export const APP_VERSION = __APP_VERSION__;

/** 安装类型 */
export const INSTALL_TYPE = window.api?.system?.installType;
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
