/** LX 版本可能已带 v 前缀，避免列表和确认框重复显示 */
export const pluginVersion = (version: string): string =>
  /^v/i.test(version) ? version : "v" + version;
