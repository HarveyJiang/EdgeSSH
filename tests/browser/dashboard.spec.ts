import { test, expect, type Page } from '@playwright/test';

const host = {
  id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 2222, username: 'deploy',
  group: '生产环境', authMethod: 'password', initialCommand: 'tmux attach', termType: 'xterm-256color',
  encoding: 'utf-8', fingerprint: `SHA256:${'A'.repeat(43)}`, location: null, system: null,
  hasCredential: true, updatedAt: Date.now(),
};

async function dashboardFixture(page: Page) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') {
      return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    }
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [host] } });
    if (path.endsWith('/credentials')) return route.fulfill({ json: { password: 'test-password' } });
    if (path === '/api/session') return route.fulfill({ json: { ticket: 'test-ticket', sessionId: 'test-session' } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
}

test('会话工作台默认展示主机、终端和 AI 三栏', async ({ page }) => {
  await dashboardFixture(page);
  await page.locator('.connect-host').click();

  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#connection-panel')).toBeVisible();
  await expect(page.locator('#agent-panel')).toBeVisible();
  await expect(page.locator('#agent-context-label')).toContainText('Tokyo production');

  const shellColumns = await page.locator('#app-shell').evaluate((element) => getComputedStyle(element).gridTemplateColumns);
  expect(shellColumns.trim().split(/\s+/)).toHaveLength(3);
});

test('设置菜单可打开 AI 助手配置', async ({ page }) => {
  await dashboardFixture(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.locator('#settings-pane')).toBeVisible();
  await page.locator('[data-settings-target="ai"]').click();
  await expect(page.locator('[data-settings-section="ai"]')).toBeVisible();
  await expect(page.locator('#ai-model')).toBeVisible();
});

test('主机列表编辑打开正确弹窗并回填资料', async ({ page }) => {
  await dashboardFixture(page);

  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();

  const editor = page.getByRole('dialog', { name: '编辑主机' });
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('名称')).toHaveValue(host.name);
  await expect(editor.getByLabel('主机地址')).toHaveValue(host.host);
  await expect(editor.getByLabel('SSH 用户名')).toHaveValue(host.username);
  await expect(editor.getByLabel('端口')).toHaveValue(String(host.port));
  await expect(editor.locator('select[name="authMethod"]')).toHaveValue(host.authMethod);
  await expect(editor.locator('textarea[name="privateKey"]')).toHaveValue('');
  await expect(page.locator('dialog[aria-labelledby="forward-key-heading"]')).not.toHaveAttribute('open', '');

  await editor.getByRole('button', { name: '取消' }).click();
  await expect(editor).toBeHidden();
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await expect(editor).toBeVisible();
});
