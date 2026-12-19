/**
 * 设置一级首页的分组定义（7 组）
 */

import type { SettingsRouteId } from '../../state/settingsRouter';

export type SettingsGroupIcon =
  | 'voice'
  | 'model'
  | 'playback'
  | 'parsing'
  | 'appearance'
  | 'storage'
  | 'about';

export interface SettingsGroupDef {
  id: SettingsRouteId;
  title: string;
  hint: string;
  icon: SettingsGroupIcon;
}

export const SETTINGS_GROUPS: readonly SettingsGroupDef[] = [
  {
    id: 'voices',
    title: '音色与配音',
    hint: '音色管理库 · 默认音色 · 创建克隆音色 / 声音设计',
    icon: 'voice',
  },
  {
    id: 'models',
    title: '模型与服务',
    hint: 'AI 解析模型 · 语音合成模型 · 声音克隆模型 · 局域网服务 · 用量统计',
    icon: 'model',
  },
  {
    id: 'playback',
    title: '阅读与播放',
    hint: '播放参数 · 章节切换与配音模式 · 文本拆分与缓存策略',
    icon: 'playback',
  },
  {
    id: 'parsing',
    title: '小说解析',
    hint: 'AI 解析设置 · 外部解析工具（网页版大模型）',
    icon: 'parsing',
  },
  {
    id: 'appearance',
    title: '外观与主题',
    hint: '主题模式 · 字体与字号 · 阅读行间距 · 恢复默认外观',
    icon: 'appearance',
  },
  {
    id: 'storage',
    title: '存储与数据',
    hint: '存储空间 · 音频缓存 · 数据保护与恢复 · 导入与导出',
    icon: 'storage',
  },
  {
    id: 'about',
    title: '关于与诊断',
    hint: '版本信息 · 使用说明与隐私 · 开源许可 · 诊断日志',
    icon: 'about',
  },
];

export const SETTINGS_GROUP_TITLE: Record<string, string> = Object.fromEntries(
  SETTINGS_GROUPS.map((group) => [group.id, group.title]),
);
