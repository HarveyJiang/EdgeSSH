import { test, expect, type Page } from '@playwright/test';

const HOST = {
  id: 'alpha',
  name: 'Tokyo production',
  host: '192.0.2.10',
  port: 22,
  username: 'root',
  group: '测试主机',
  authMethod: 'password',
  initialCommand: '',
  termType: 'xterm-256color',
  encoding: 'utf-8',
  fingerprint: '',
  location: null,
  system: null,
  hasCredential: true,
  updatedAt: Date.now(),
};

async function fixture(page: Page) {
  await page.addInitScript(() => localStorage.setItem('edgessh.ai.enabled', 'true'));

  let chatRequests = 0;
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [HOST] } });
    if (path.endsWith('/credentials')) return route.fulfill({ json: { password: 'test-only-password' } });
    if (path === '/api/session') return route.fulfill({ json: { ticket: 'test-ticket', sessionId: 'ai-session' } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { available: false, trustedAvailable: true } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/ai/providers') return route.fulfill({ json: { providers: [] } });
    if (path === '/api/ai/status') return route.fulfill({ json: { available: true, model: 'mock-model' } });
    if (path === '/api/ai/chat' && request.method() === 'POST') {
      chatRequests += 1;
      return route.fulfill({ json: { content: 'Mock AI response' } });
    }
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'connect') ws.send(JSON.stringify({ type: 'ready' }));
    });
  });

  await page.goto('/');
  await page.locator('.connect-host').click();
  await expect(page.locator('#agent-panel')).toBeVisible();

  return () => chatRequests;
}

test('AI 输入框支持 Enter、Shift+Enter、输入法组字及居中发送按钮', async ({ page }) => {
  const chatRequests = await fixture(page);
  const input = page.locator('#agent-input');
  const button = page.locator('#agent-send');

  await expect(input).toHaveAttribute('placeholder', /Enter 发送，Shift\+Enter 换行/);

  await input.fill('');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(chatRequests()).toBe(0);

  await input.fill('hello');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await expect.poll(chatRequests).toBe(1);

  await input.fill('line 1');
  await input.press('Shift+Enter');
  await input.type('line 2');
  await expect(input).toHaveValue('line 1\nline 2');
  expect(chatRequests()).toBe(1);

  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
  await expect(input).toHaveValue('line 1\nline 2');
  expect(chatRequests()).toBe(1);

  const inputBox = await input.boundingBox();
  const buttonBox = await button.boundingBox();
  expect(inputBox).not.toBeNull();
  expect(buttonBox).not.toBeNull();
  const centerDifference = Math.abs(
    (buttonBox!.y + buttonBox!.height / 2) - (inputBox!.y + inputBox!.height / 2),
  );
  expect(centerDifference).toBeLessThanOrEqual(2);

  await page.screenshot({
    path: '/data/OpenBot/Shared/edgeSSH-ai-composer-desktop.png',
    fullPage: true,
  });
});
