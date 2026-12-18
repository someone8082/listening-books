/**
 * Android 原生 BookAnnotation Capacitor 插件单一注册入口（避免多处 registerPlugin 重复注册告警）。
 */

import { Capacitor, registerPlugin } from '@capacitor/core';
import type { AnnotationJob } from './annotationJob';

export interface NativeAnnotationState {
  id?: string;
  bookId?: string;
  progress?: string;
  waiting?: boolean;
}

export interface NativeAnnotationHttpStats {
  requests: number;
  success: number;
  failed: number;
  retries: number;
  lastStatus?: number;
  lastHost?: string;
}

export interface NativeAnnotationPlugin {
  start(job: AnnotationJob): Promise<NativeAnnotationState>;
  status(): Promise<NativeAnnotationState>;
  pause(params: { id: string }): Promise<void>;
  result(params: { id: string }): Promise<{ message?: string; completed?: boolean }>;
  getStats(): Promise<NativeAnnotationHttpStats>;
}

export const bookAnnotationPlugin = registerPlugin<NativeAnnotationPlugin>('BookAnnotation');

export async function getNativeAnnotationStats(): Promise<NativeAnnotationHttpStats | null> {
  if (Capacitor.getPlatform() !== 'android') return null;
  try {
    return await bookAnnotationPlugin.getStats();
  } catch {
    return null;
  }
}
