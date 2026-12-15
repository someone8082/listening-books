import type { LlmSettings } from '../types/models';

export interface AnnotationJob {
  bookId: string;
  chapterId?: string;
  detailed: boolean;
  digest: string;
}

// WorkManager 只保存绑定指纹。重启后从原有应用存储读取配置，逐次确认仍属同一任务。
export async function annotationDigest(llm: LlmSettings): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([llm.baseUrl.trim(), llm.model.trim(), llm.apiKey.trim()]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
}
