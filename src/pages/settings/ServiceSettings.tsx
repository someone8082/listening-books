import { useLayoutEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { AppSettings } from '../../types/models';
import { LLM_PROVIDER_PRESETS, findProviderPreset } from '../../core/llmProviders';
import { MIMO_BASE_URL_PRESETS, MIMO_PRESET_VOICES, mimoTtsClient } from '../../core/mimoTts';
import { customSpeechEndpoint } from '../../core/customTts';
import { joinEndpoint } from '../../core/httpClient';
import { setSettingsDirty } from '../../state/settingsRouter';
import { appStore, showToast, useAppStore } from '../../state/store';
import { loadSettings, saveSettingsStrict, endpointOrigin } from '../../storage/settings';

type Service = 'llm' | 'customTts' | 'mimo';
type Services = Pick<AppSettings, Service>;
type Changes = { [K in Service]?: Partial<Services[K]> };

export function ServiceSettings({ service, children }: { service: Service; children: ComponentChildren }) {
  const saved = useAppStore((state) => state.settings);
  const [draft, setDraft] = useState<Services | null>(null);
  const [replaceKey, setReplaceKey] = useState(false);
  const [newKey, setNewKey] = useState('');
  const settings = draft ?? saved;
  const config = settings[service];
  const original = saved[service];
  const originChanged = config.baseUrl.trim() !== original.baseUrl.trim()
    && (!endpointOrigin(config.baseUrl) || endpointOrigin(config.baseUrl) !== endpointOrigin(original.baseUrl));
  const normalizedPreviewUrl = settings.mimo.baseUrl.trim()
    ? joinEndpoint(settings.mimo.baseUrl, '/chat/completions') : '未填写';

  useLayoutEffect(() => () => setSettingsDirty(false), []);
  function change(patch: Changes) {
    const update = patch[service];
    if (!draft || !update) return;
    if (update.baseUrl !== undefined && endpointOrigin(update.baseUrl) !== endpointOrigin(config.baseUrl)) {
      setNewKey('');
    }
    setSettingsDirty(true);
    setDraft({ ...draft, [service]: { ...config, ...update } });
  }

  function close() {
    setDraft(null);
    setNewKey('');
    setReplaceKey(false);
    setSettingsDirty(false);
  }

  const [saving, setSaving] = useState(false);
  async function save() {
    if (saving) return;
    const baseUrl = config.baseUrl.trim();
    if ((baseUrl || service !== 'customTts' || settings.customTts.enabled)
        && (!/^https?:\/\//i.test(baseUrl) || !endpointOrigin(baseUrl))) {
      showToast('请填写完整的 HTTP 或 HTTPS 地址', 'error');
      return;
    }
    if (replaceKey && !newKey.trim() && !originChanged && !window.confirm('确认清除已保存的密钥？')) return;
    const apiKey = replaceKey || originChanged || !original.apiKey ? newKey.trim() : original.apiKey;
    const next = { ...loadSettings(), [service]: { ...config, baseUrl, apiKey } };
    try {
      setSaving(true);
      await saveSettingsStrict(next);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存失败，请重试', 'error');
      return;
    } finally { setSaving(false); }
    if (service === 'mimo' && apiKey !== original.apiKey) mimoTtsClient.resetCooldown();
    appStore.set((state) => ({ ...state, settings: next }));
    close();
    showToast('配置已保存', 'success');
  }

  if (!draft) {
    const model = service === 'mimo' ? saved.mimo.presetModel : saved[service].model;
    return (
      <section class="settings-card">
        <div class="field-stack">
          <h2 class="settings-card__title">{service === 'mimo' ? '预置、克隆与声音设计'
            : service === 'llm' ? '角色解析与阅读问答' : '兼容 OpenAI 语音接口'}</h2>
          <p class="field__hint">{original.baseUrl || '未填写服务地址'}</p>
          <p class="field__hint">{model || '未选择模型'} · {original.apiKey ? '已填写密钥' : '未填写密钥'}</p>
          <button type="button" class="btn btn--primary" onClick={() => setDraft({
            mimo: saved.mimo, llm: saved.llm, customTts: saved.customTts,
          })}>编辑配置</button>
          {children}
        </div>
      </section>
    );
  }
  return (
    <section class="settings-card">
      <div class="field-stack">
        {service === 'mimo' && <>
            <div class="field">
              <span class="field__label">接口地址（Base URL）</span>
              <div class="pill-row">
                {MIMO_BASE_URL_PRESETS.map((preset) => (
                  <button
                    key={preset.url}
                    type="button"
                    class={`pill${settings.mimo.baseUrl === preset.url ? ' is-active' : ''}`}
                    onClick={() => change({ mimo: { baseUrl: preset.url } })}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <input
                type="url"
                class="text-input"
                value={settings.mimo.baseUrl}
                onInput={(event) =>
                  change({ mimo: { baseUrl: event.currentTarget.value } })
                }
              />
              <span class="field__hint">实际请求：{normalizedPreviewUrl}</span>
            </div>

            <div class="field">
              <span class="field__label">鉴权请求头</span>
              <div class="segmented">
                <button
                  type="button"
                  class={`segmented__item${settings.mimo.authHeader === 'api-key' ? ' is-active' : ''}`}
                  onClick={() => change({ mimo: { authHeader: 'api-key' } })}
                >
                  api-key（推荐）
                </button>
                <button
                  type="button"
                  class={`segmented__item${settings.mimo.authHeader === 'bearer' ? ' is-active' : ''}`}
                  onClick={() => change({ mimo: { authHeader: 'bearer' } })}
                >
                  Authorization Bearer
                </button>
              </div>
            </div>

              <label class="field">
                <span class="field__label">输出格式</span>
                <select
                  class="select-input"
                  value={settings.mimo.outputFormat}
                  onChange={(event) =>
                    change({
                      mimo: { outputFormat: event.currentTarget.value as 'mp3' | 'wav' },
                    })
                  }
                >
                  <option value="mp3">MP3（推荐 · 省空间）</option>
                  <option value="wav">WAV（无损）</option>
                </select>
              </label>
            <label class="field">
              <span class="field__label">默认朗读风格（留空使用原声）</span>
              <input
                type="text"
                class="text-input"
                placeholder="例如：语速偏慢，语气温和"
                value={settings.mimo.globalStyle}
                onInput={(event) =>
                  change({ mimo: { globalStyle: event.currentTarget.value } })
                }
              />
            </label>

            <details class="advanced-box">
              <summary>高级设置 · 模型名与请求限流</summary>
              <label class="field">
                <span class="field__label">角色未指定预置音色时的备用音色</span>
                <select class="select-input" value={settings.mimo.defaultPresetVoice}
                  onChange={(event) => change({ mimo: { defaultPresetVoice: event.currentTarget.value } })}>
                  {MIMO_PRESET_VOICES.map((v) => <option value={v.id} key={v.id}>{v.label}</option>)}
                </select>
              </label>
              <div class="field-stack" style={{ marginTop: '10px' }}>
                <label class="field">
                  <span class="field__label">克隆模型（voiceclone）</span>
                  <input
                    type="text"
                    class="text-input"
                    value={settings.mimo.cloneModel}
                    onInput={(event) =>
                      change({ mimo: { cloneModel: event.currentTarget.value } })
                    }
                  />
                </label>
                <label class="field">
                  <span class="field__label">文字捏声模型（voicedesign）</span>
                  <input
                    type="text"
                    class="text-input"
                    value={settings.mimo.designModel}
                    onInput={(event) =>
                      change({ mimo: { designModel: event.currentTarget.value } })
                    }
                  />
                </label>
                <label class="field">
                  <span class="field__label">预置模型（preset）</span>
                  <input
                    type="text"
                    class="text-input"
                    value={settings.mimo.presetModel}
                    onInput={(event) =>
                      change({ mimo: { presetModel: event.currentTarget.value } })
                    }
                  />
                </label>
                <div class="field-grid">
                  <label class="field">
                    <span class="field__label">请求最小间隔 (ms)</span>
                    <input
                      type="number"
                      class="text-input"
                      min={0}
                      max={10000}
                      step={250}
                      value={settings.mimo.minIntervalMs}
                      onChange={(event) =>
                        change({
                          mimo: {
                            minIntervalMs: Math.max(0, Math.round(Number(event.currentTarget.value) || 0)),
                          },
                        })
                      }
                    />
                  </label>
                  <label class="field">
                    <span class="field__label">克隆最小间隔 (ms)</span>
                    <input
                      type="number"
                      class="text-input"
                      min={0}
                      max={10000}
                      step={500}
                      value={settings.mimo.cloneMinIntervalMs}
                      onChange={(event) =>
                        change({
                          mimo: {
                            cloneMinIntervalMs: Math.max(
                              0,
                              Math.round(Number(event.currentTarget.value) || 0),
                            ),
                          },
                        })
                      }
                    />
                  </label>
                  <label class="field">
                    <span class="field__label">429 冷却秒数 (s)</span>
                    <input
                      type="number"
                      class="text-input"
                      min={10}
                      max={300}
                      step={10}
                      value={settings.mimo.rateLimitCooldownSec}
                      onChange={(event) =>
                        change({
                          mimo: {
                            rateLimitCooldownSec: Math.max(
                              10,
                              Math.round(Number(event.currentTarget.value) || 90),
                            ),
                          },
                        })
                      }
                    />
                  </label>
                </div>
              </div>
            </details>
        </>}
        {service === 'customTts' && <>
            <label class="switch-row">
              <span>启用自定义 OpenAI 兼容 TTS</span>
              <input
                type="checkbox"
                checked={settings.customTts.enabled}
                onChange={(event) =>
                  change({ customTts: { enabled: event.currentTarget.checked } })
                }
              />
            </label>
            <div class="field-grid">
              <label class="field">
                <span class="field__label">Base URL</span>
                <input
                  type="url"
                  class="text-input"
                  placeholder="填写服务地址"
                  value={settings.customTts.baseUrl}
                  onInput={(event) => change({ customTts: { baseUrl: event.currentTarget.value } })}
                />
                <span class="field__hint">
                  实际请求：
                  {settings.customTts.baseUrl.trim()
                    ? customSpeechEndpoint(settings.customTts.baseUrl)
                    : '未填写'}

                </span>
              </label>
            </div>
            <div class="field-grid">
              <label class="field">
                <span class="field__label">模型名（model）</span>
                <input
                  type="text"
                  class="text-input"
                  placeholder="tts-1"
                  value={settings.customTts.model}
                  onInput={(event) =>
                    change({ customTts: { model: event.currentTarget.value } })
                  }
                />
              </label>
              <label class="field">
                <span class="field__label">默认音色（voice）</span>
                <input
                  type="text"
                  class="text-input"
                  placeholder="alloy"
                  value={settings.customTts.voice}
                  onInput={(event) =>
                    change({ customTts: { voice: event.currentTarget.value } })
                  }
                />
              </label>
            </div>
        </>}
        {service === 'llm' && <>
            <div class="field">
              <span class="field__label">供应商预设</span>
              <div class="pill-row">
                {LLM_PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    class={`pill${settings.llm.provider === preset.id ? ' is-active' : ''}`}
                    onClick={() =>
                      change({
                        llm: {
                          provider: preset.id,
                          ...(preset.baseUrl ? { baseUrl: preset.baseUrl } : {}),
                          ...(preset.model ? { model: preset.model } : {}),
                        },
                      })
                    }
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              {findProviderPreset(settings.llm.provider).hint ? (
                <p class="field__hint">{findProviderPreset(settings.llm.provider).hint}</p>
              ) : null}
            </div>
            <div class="field-grid">
              <label class="field">
                <span class="field__label">模型名</span>
                <input
                  type="text"
                  class="text-input"
                  value={settings.llm.model}
                  onInput={(event) => change({ llm: { model: event.currentTarget.value } })}
                />
              </label>
              <label class="field">
                <span class="field__label">Base URL</span>
                <input
                  type="url"
                  class="text-input"
                  value={settings.llm.baseUrl}
                  onInput={(event) => change({ llm: { baseUrl: event.currentTarget.value } })}
                />

              </label>
            </div>
        </>}
        {originChanged && original.apiKey && <p class="cooldown-banner" role="alert">服务地址已更换，保存后会清除旧密钥。</p>}
        {original.apiKey && !originChanged && !replaceKey ? (
          <button type="button" class="btn btn--ghost" onClick={() => { setReplaceKey(true); setSettingsDirty(true); }}>更换或清除密钥</button>
        ) : (
          <label class="field">
            <span class="field__label">API Key{service === 'mimo' ? '（每行一个）' : ''}</span>
            <textarea class="text-input" rows={service === 'mimo' ? 2 : 1} autoComplete="off"
              spellcheck={false} value={newKey} placeholder={replaceKey ? '留空保存将清除密钥' : '输入新密钥'}
              onInput={(e) => { setSettingsDirty(true); setNewKey(e.currentTarget.value); }} />
          </label>
        )}
        <div class="field-grid">
          <button type="button" class="btn btn--ghost" disabled={saving} onClick={close}>取消</button>
          <button type="button" class="btn btn--primary" disabled={saving} onClick={save}>保存</button>
        </div>
      </div>
    </section>
  );
}
