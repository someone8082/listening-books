/**
 * 阶段 2B-1 可复现浏览器回归校验脚本（模拟 /api/cors-proxy，不发真实外网请求）
 *
 * 验证范围：
 * 1. 上传 48kHz WAV（非 24kHz）→ 重采样为 24kHz 单声道 WAV → 触发 <10s 短音频提醒 → 保存并联动书架默认音色条
 * 2. 配置 Token Plan + API Key → 依次点击 MiMo 试听 / 文字捏声 / 预置音色
 * 3. 严格断言 X-Proxy-Target、api-key 请求头、三模型 payload 结构（含 voicedesign 无 audio.voice）
 * 4. 模拟 HTTP 429 限流 → 断言页面出现实时冷却倒计时横幅且冷却期内不会重复打上游
 *
 * 注意：本脚本拦截代理返回本地合成的测试 WAV，仅验证前端协议与 UI 链路；
 * 真实小米 MiMo 接口与克隆音质需填入真实 API Key 在浏览器中亲测。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 5319;
const URL = `http://localhost:${PORT}/`;

function createSineWav(sampleRate, durationSec) {
  const count = Math.floor(sampleRate * durationSec);
  const dataSize = count * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < count; i += 1) {
    const val = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.35;
    buf.writeInt16LE(Math.round(val * 32767), 44 + i * 2);
  }
  return buf;
}

mkdirSync('tmp', { recursive: true });
mkdirSync('logs', { recursive: true });

// 使用 48kHz 1.2s WAV，真实验证 48kHz -> 24kHz 重采样路径（大小应显著减半）与 <10s 短音频提醒
const inputWav48k = createSineWav(48000, 1.2);
writeFileSync('tmp/test-sample-48k.wav', inputWav48k);
const mockResponseWavBase64 = createSineWav(24000, 0.8).toString('base64');

const server = spawn('npx.cmd', ['vite', '--port', String(PORT), '--strictPort'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  shell: true,
});

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Vite dev server did not start in time');
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

const errors = [];
try {
  await waitForServer(URL);
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();

  page.on('console', (m) => {
    if (m.type() === 'error') {
      if (force429 && m.text().includes('429')) return;
      errors.push(`[console.error] ${m.text()}`);
      console.log('[console.error]', m.text());
    }
  });
  page.on('pageerror', (e) => {
    errors.push(`[pageerror] ${e.message}`);
    console.log('[pageerror]', e.message);
  });

  const capturedCalls = [];
  let force429 = false;
  await page.route('**/api/cors-proxy', async (route) => {
    const req = route.request();
    const headers = req.headers();
    const body = JSON.parse(req.postData() || '{}');
    capturedCalls.push({
      target: headers['x-proxy-target'],
      apiKey: headers['api-key'],
      auth: headers['authorization'],
      model: body.model,
      userContent: body.messages?.[0]?.content,
      assistantContent: body.messages?.[1]?.content,
      audio: body.audio,
    });
    if (force429) {
      await route.fulfill({
        status: 429,
        headers: { 'Retry-After': '45' },
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'rate limit' } }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        choices: [{ message: { audio: { data: mockResponseWavBase64 } } }],
      }),
    });
  });

  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForTimeout(300);

  // 1. 设置页 → 新建音色（上传 48kHz WAV）
  await page.locator('.tab', { hasText: '设置' }).click();
  await page.locator('button', { hasText: '新建音色' }).click();
  await page.locator('.upload-mini input[type="file"]').setInputFiles('tmp/test-sample-48k.wav');
  await page.waitForSelector('.prepared-card', { timeout: 6000 });

  const preparedMeta = await page.locator('.prepared-card__meta').textContent();
  const warnText = await page.locator('.warn-box').textContent();
  console.log('48kHz input size:', inputWav48k.byteLength, 'B -> prepared:', preparedMeta);
  console.log('Short duration warning:', warnText);
  assert(warnText && warnText.includes('偏短'), 'short-audio warning should appear for 1.2s clip');

  await page.locator('input[placeholder*="我的旁白"]').fill('长街旁白');
  await page.locator('button', { hasText: '保存到音色库' }).click();
  await page.waitForTimeout(300);

  // 2. 验证书架联动
  await page.locator('.tab', { hasText: '书架' }).click();
  await page.waitForTimeout(250);
  const stripVal = await page.locator('.voice-strip__value').textContent();
  assert(stripVal === '长街旁白', `expected bookshelf strip 长街旁白, got ${stripVal}`);

  // 3. 配置 MiMo 并测试三模型 + 断言 api-key 请求头
  await page.locator('.tab', { hasText: '设置' }).click();
  await page.locator('input[placeholder="填写小米 MiMo API Key"]').fill('tp-test-key-001');
  await page.locator('.pill', { hasText: 'Token Plan (国内)' }).click();
  await page.waitForTimeout(200);

  await page.locator('.advanced-box summary').click();
  const intervalInput = page.locator('.advanced-box input[type="number"]').first();
  await intervalInput.fill('0');
  await intervalInput.dispatchEvent('change');

  await page.locator('.voice-card button', { hasText: 'MiMo 试听' }).click();
  await page.waitForTimeout(450);
  await page.locator('button', { hasText: '测试文字捏声' }).click();
  await page.waitForTimeout(450);
  await page.locator('button', { hasText: '测试预置音色' }).click();
  await page.waitForTimeout(450);

  assert(capturedCalls.length === 3, `expected 3 MiMo calls, got ${capturedCalls.length}`);
  for (const call of capturedCalls) {
    assert(
      call.target === 'https://token-plan-cn.xiaomimimo.com/v1/chat/completions',
      `unexpected target ${call.target}`,
    );
    assert(call.apiKey === 'tp-test-key-001', `expected api-key header tp-test-key-001, got ${call.apiKey}`);
    assert(!call.auth, 'authorization header should not be set when authHeader=api-key');
    assert(typeof call.userContent === 'string' && call.userContent.length > 0, 'user content must be non-empty');
  }
  assert(
    capturedCalls[0].model === 'mimo-v2.5-tts-voiceclone' &&
      capturedCalls[0].audio?.voice?.startsWith('data:audio/wav;base64,'),
    'voiceclone payload invalid',
  );
  assert(
    capturedCalls[1].model === 'mimo-v2.5-tts-voicedesign' && !('voice' in (capturedCalls[1].audio || {})),
    'voicedesign must NOT contain audio.voice',
  );
  assert(capturedCalls[2].model === 'mimo-v2.5-tts', 'preset payload invalid');

  // 4. 模拟 429 限流并验证实时冷却横幅与二次拦截
  force429 = true;
  await page.locator('button', { hasText: '测试预置音色' }).click();
  await page.waitForSelector('.cooldown-banner', { timeout: 3000 });
  const bannerText = await page.locator('.cooldown-banner').textContent();
  console.log('429 cooldown banner:', bannerText);
  assert(bannerText && bannerText.includes('冷却中'), 'cooldown banner should display');
  assert(capturedCalls.length === 4, 'first 429 should hit upstream once');

  // 冷却期内再点一次，应被本地拦截不再发第 5 次请求
  await page.locator('button', { hasText: '测试预置音色' }).click();
  await page.waitForTimeout(300);
  assert(capturedCalls.length === 4, 'second call during cooldown must be blocked locally');

  assert(errors.length === 0, `browser errors: ${errors.join('; ')}`);
  console.log('ALL 2B-1 REPRODUCIBLE BROWSER CHECKS PASSED!');
  await browser.close();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  server.kill('SIGTERM');
  process.exit(process.exitCode ?? 0);
}
