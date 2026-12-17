/**
 * M1 旁白/对白边界确定性样本（非三章金标；用于防止只在原 47 句上有效）。
 * 每句附人工判定的正确归属，供 prompt/解析回归时抽查。
 */
export interface NarrationBoundaryCase {
  text: string
  expectedSpeaker: '旁白' | '顾沉' | '林晚'
  kind: string
}

export const M1_NARRATION_BOUNDARY: readonly NarrationBoundaryCase[] = [
  { text: '顾沉拎起手电筒检查车门，低声问：', expectedSpeaker: '旁白', kind: '说话引导句' },
  { text: '「今晚末班车还是走南线吗？」', expectedSpeaker: '顾沉', kind: '引号内对白' },
  { text: '林晚抬头看了一眼发车表，答道：', expectedSpeaker: '旁白', kind: '说话引导句' },
  { text: '「对，北桥在修路，只能绕码头过去。」', expectedSpeaker: '林晚', kind: '引号内对白' },
  { text: '顾沉说着把车钥匙别回腰间。', expectedSpeaker: '旁白', kind: '第三人称动作描写' },
  { text: '我站在门口，看着他们离开。', expectedSpeaker: '旁白', kind: '第一人称叙述' },
  { text: '他攥紧拳头，心里像压着一块石头。', expectedSpeaker: '旁白', kind: '心理描写' },
  { text: '林晚轻轻点了点头，手指在调度本上划下一行红线。', expectedSpeaker: '旁白', kind: '神态描写' },
  { text: '「你听，外面有人。」', expectedSpeaker: '顾沉', kind: '连续对白片段' },
];
