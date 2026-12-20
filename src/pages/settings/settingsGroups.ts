/** 首页、深链和二级页共用同一份标题与分区。 */
export const SETTINGS_SECTIONS = [
  { title: '听书偏好', items: [
    { id: 'voices', title: '音色库' },
    { id: 'playback', title: '播放设置' },
    { id: 'appearance', title: '外观与排版' },
  ] },
  { title: '模型服务', items: [
    { id: 'mimo', title: '小米 MiMo 语音合成' },
    { id: 'customTts', title: '自定义语音服务' },
    { id: 'llm', title: 'AI 解析与阅读' },
  ] },
  { title: '数据与应用', items: [
    { id: 'storage', title: '存储与备份' },
    { id: 'about', title: '版本与诊断' },
  ] },
] as const;

export type SettingsItem = typeof SETTINGS_SECTIONS[number]['items'][number];
export type SettingsItemId = SettingsItem['id'];
export const SETTINGS_GROUPS: readonly SettingsItem[] = SETTINGS_SECTIONS.flatMap(
  (section): readonly SettingsItem[] => section.items,
);
export function settingsTitle(id: SettingsItemId): string {
  return SETTINGS_GROUPS.find((item) => item.id === id)!.title;
}
