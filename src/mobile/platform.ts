/** 正式包由构建目标指定平台，开发服务器按设备识别 */
export const isAndroid =
  import.meta.env.VITE_MOBILE_TARGET === "android" ||
  (import.meta.env.VITE_MOBILE_TARGET !== "ios" && /Android/i.test(navigator.userAgent));
export const isIOS = !isAndroid;
export const mobilePlatform = isAndroid ? "android" : "ios";
export const mobileInstallType = isAndroid ? "apk" : "ipa";
