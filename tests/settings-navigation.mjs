/** 通过 REVIEW_BROWSER 指定 Chrome，REVIEW_SITE 指向本地 Vite 服务。 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const site = new URL(process.env.REVIEW_SITE);
assert.ok(['localhost', '127.0.0.1'].includes(site.hostname));
const browser = await chromium.launch({ executablePath: process.env.REVIEW_BROWSER, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(4500);
  page.setDefaultNavigationTimeout(30000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => new URL(route.request().url()).origin === site.origin
    ? route.continue() : route.abort());
  const loc = (selector) => page.locator(selector);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const tab = (name) => loc('.tabbar button').filter({ hasText: name }).click();
  const back = () => loc('.settings-subpage__back').click();
  const shot = (name) => page.screenshot({ path: 'logs/settings-v2-' + name + '.png' });
  const open = async (id) => {
    await loc('[data-settings-group="' + id + '"]').click();
    await loc('[data-route="' + id + '"]').waitFor();
  };
  const checkWidth = async (id) => {
    const overflow = await loc('main').evaluate((node) => node.scrollWidth - node.clientWidth);
    assert.ok(overflow <= 1, id + ' 横向溢出 ' + overflow);
  };
  await page.goto(site.href);
  await loc('.voice-strip').click();
  await loc('[data-route="voices"]').waitFor();
  await back();
  await loc('.voice-strip').waitFor();
  await tab('设置');
  await loc('.settings-home').waitFor();
  const ids = await loc('[data-settings-group]').evaluateAll((rows) => rows.map((row) => row.dataset.settingsGroup));
  assert.deepEqual(ids, ['voices','playback','appearance','mimo','customTts','llm','storage','about']);
  for (const theme of ['dark','light']) {
    await open('appearance');
    assert.equal(await loc('.theme-preview-card').count(), 3);
    await loc('.theme-preview-card--' + theme).click();
    await loc('html[data-theme="' + theme + '"]').waitFor();
    await page.waitForTimeout(280);
    await shot('appearance-' + theme);
    await back();
    await shot(theme);
    for (const id of ids) {
      await open(id);
      await checkWidth(id);
      if (id === 'voices') {
        assert.equal(await loc('[data-voice-id^="voice:mimo:preset:"]').count(), 9);
        await shot('voices-' + theme);
      }
      if (id === 'playback') assert.equal(await loc('main').getByText(/429/).count(), 0);
      if (['mimo','llm','customTts'].includes(id)) {
        assert.equal(await loc('main input[type=url]').count(), 0);
        await button('编辑配置').click();
        assert.equal(await loc('main input[type=url]').count(), 1);
        await checkWidth(id + ' edit');
        if (id === 'mimo') await shot('mimo-' + theme);
        await button('取消').click();
      }
      await back();
    }
    console.log(theme, '8 routes passed');
  }
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 760 });
    await checkWidth('home');
    for (const id of ids) {
      await open(id);
      await checkWidth(id + width);
      if (['mimo','customTts','llm'].includes(id)) {
        await button('编辑配置').click();
        await checkWidth(id + ' edit ' + width);
        await button('取消').click();
      }
      await back();
    }
    console.log(width, '8 routes passed');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await open('playback');
  await page.getByText(/倍速与跳转/).click();
  await page.getByLabel('自定义快进秒数').fill('15');
  await button('完成').click();
  await back();
  await page.getByText(/每次跳转 15 秒/).waitFor();
  await open('llm');
  await button('编辑配置').click();
  const model = loc('main input[type=text]').first();
  await model.fill('review-model');
  page.once('dialog', (dialog) => dialog.dismiss());
  await tab('书架');
  assert.equal(await model.inputValue(), 'review-model');
  await button('保存').click();
  await page.reload();
  await tab('设置');
  await open('llm');
  await page.getByText(/review-model/).waitFor();
  await back();
  await open('voices');
  const first = loc('[data-voice-id]').first();
  await first.getByText('收藏', { exact: true }).click();
  await first.getByText('取消收藏').waitFor();
  await back();
  await open('voices');
  await first.getByText('取消收藏').waitFor();
  await tab('书架');
  await page.getByText('两章示例小说').click();
  await button('打开本书').click();
  await page.getByRole('tab', { name: '角色与音色' }).click();
  await page.getByText(/外部解析（网页版大模型）/).click();
  await loc('[data-route="external-annotation"]').waitFor();
  assert.equal(await page.getByText(/当前版本的导入与撤销可能影响其他书籍的角色/).count(), 0);
  await page.getByText('1. 生成解析任务').waitFor();
  await page.getByText('2. 粘贴外部模型返回结果').waitFor();
  await page.getByText('3. 最近导入与一键撤销').waitFor();
  await back();
  await page.getByRole('tab', { name: '章节目录' }).click();
  await page.getByText(/从第 1 章开始朗读/).click();
  await loc('.deck').waitFor();
  assert.deepEqual(errors, []);
  console.log('Navigation, save, favorites and playback controls passed');
  console.log(await page.evaluate(async () => {
    const { checkExternalBooks } = await import('/tests/helpers/externalBooks.ts');
    return checkExternalBooks();
  }));
} finally {
  await browser.close();
}
