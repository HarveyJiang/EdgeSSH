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
    if (path === '/api/ai/providers') return route.fulfill({ json: { providers: [] } });
    if (path === '/api/ai/status') return route.fulfill({ json: { available: false, model: null } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
}

test('我的主机默认卡片展示，可切到列表并在刷新后保持', async ({ page }) => {
  await dashboardFixture(page);
  const list = page.locator('#host-list');
  const cards = page.locator('[data-host-view="cards"]');
  const rows = page.locator('[data-host-view="list"]');
  await expect(page.locator('.host-row')).toHaveCount(1);
  await expect(list).toHaveClass(/is-cards/);
  await expect(cards).toHaveAttribute('aria-pressed', 'true');

  await rows.click();
  await expect(list).not.toHaveClass(/is-cards/);
  await expect(rows).toHaveAttribute('aria-pressed', 'true');
  await expect(cards).toHaveAttribute('aria-pressed', 'false');

  await page.reload();
  await expect(page.locator('.host-row')).toHaveCount(1);
  await expect(list).not.toHaveClass(/is-cards/);

  await cards.click();
  await expect(list).toHaveClass(/is-cards/);
  await expect(page.locator('.host-row .connect-host')).toBeVisible();
});

test('终端顶栏左侧放导航，右侧只留全局设置；版本号只在我的主机页脚', async ({ page, isMobile }) => {
  test.skip(isMobile, '手机端隐藏文件管理和端口转发');
  await dashboardFixture(page);
  await expect(page.locator('#dashboard .home-footer #app-version')).toHaveText(/^v\S+ · build \d+$/);
  await page.locator('.connect-host').click();
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#topbar-nav .home-back')).toHaveText(['← 主机总览', '文件管理', '端口转发', '快捷命令指令']);
  await expect(page.locator('#app .topbar-actions .home-back')).toHaveCount(0);
  await expect(page.locator('#app #app-version')).toHaveCount(0);
});

test('手机端只保留终端区，不显示左右栏和栏位开关', async ({ page, isMobile }) => {
  test.skip(!isMobile, '仅核验手机布局');
  await dashboardFixture(page);
  await page.locator('.connect-host').click();
  await expect(page.locator('#terminal-card')).toBeVisible();
  for (const selector of ['#connection-panel', '#agent-panel', '#panel-toggle', '#agent-toggle']) {
    await expect(page.locator(selector)).toBeHidden();
  }
});

test('会话工作台默认展示主机、终端和 AI 三栏', async ({ page, isMobile }) => {
  test.skip(isMobile, '手机端只保留终端区');
  await dashboardFixture(page);
  await page.locator('.connect-host').click();

  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#connection-panel')).toBeVisible();
  await expect(page.locator('#agent-panel')).toBeVisible();
  await expect(page.locator('#agent-context-label')).toContainText('Tokyo production');

  const shellColumns = await page.locator('#app-shell').evaluate((element) => getComputedStyle(element).gridTemplateColumns);
  expect(shellColumns.trim().split(/\s+/)).toHaveLength(3);
});

test('终端三栏可拖动调宽，左右栏可单独隐藏并在刷新后保持', async ({ page, isMobile }) => {
  test.skip(isMobile, '手机端只保留终端区');
  await dashboardFixture(page);
  await page.locator('.connect-host').click();
  const shell = page.locator('#app-shell');
  const hostPane = page.locator('#connection-panel');
  const agentPane = page.locator('#agent-panel');
  await expect(hostPane).toBeVisible();
  await expect(agentPane).toBeVisible();

  const hostBefore = (await hostPane.boundingBox())!.width;
  const hostHandle = page.locator('[data-pane-resizer="host"]');
  const handleBox = (await hostHandle.boundingBox())!;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 200);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + handleBox.width / 2 + 80, handleBox.y + 200, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await hostPane.boundingBox())!.width - hostBefore)).toBe(80);

  const agentBefore = (await agentPane.boundingBox())!.width;
  await page.locator('[data-pane-resizer="agent"]').focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => Math.round((await agentPane.boundingBox())!.width - agentBefore)).toBe(16);

  await page.locator('#host-pane-collapse').click();
  await expect(hostPane).toBeHidden();
  await expect(page.locator('#panel-toggle')).toHaveAttribute('aria-expanded', 'false');
  await page.locator('#agent-panel-close').click();
  await expect(agentPane).toBeHidden();
  const collapsedColumns = await shell.evaluate((element) => getComputedStyle(element).gridTemplateColumns);
  expect(collapsedColumns.trim().split(/\s+/)).toHaveLength(1);

  await page.reload();
  await page.locator('.connect-host').click();
  await expect(page.locator('#app')).toBeVisible();
  await expect(hostPane).toBeHidden();
  await expect(agentPane).toBeHidden();

  await page.locator('#panel-toggle').click();
  await page.locator('#agent-toggle').click();
  await expect(hostPane).toBeVisible();
  await expect(agentPane).toBeVisible();
  expect(Math.round((await hostPane.boundingBox())!.width)).toBe(Math.round(hostBefore + 80));
});

test('设置菜单可打开 AI 助手配置', async ({ page }) => {
  await dashboardFixture(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.locator('#settings-pane')).toBeVisible();
  await page.locator('[data-settings-target="ai"]').click();
  await expect(page.locator('[data-settings-section="ai"]')).toBeVisible();
  await expect(page.locator('[data-settings-section="general"]')).toBeHidden();
  await expect(page.locator('#ai-config-status')).toContainText('新增配置');

  await page.getByRole('button', { name: '＋ 新增配置' }).click();
  await expect(page.locator('#ai-form-title')).toHaveText('新增配置');
  for (const label of ['配置名称', '提供商', 'API Key', 'Endpoint', '默认模型', '上下文窗口']) {
    await expect(page.getByLabel(label, { exact: true })).toBeVisible();
  }
  await expect(page.locator('[data-api="chat"]')).toHaveAttribute('aria-checked', 'true');

  // 选厂商会带出它的地址和接口类型。
  await page.getByLabel('提供商', { exact: true }).selectOption('anthropic');
  await expect(page.getByLabel('Endpoint', { exact: true })).toHaveValue('https://api.anthropic.com/v1');
  await expect(page.locator('[data-api="messages"]')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByLabel('配置名称', { exact: true })).toHaveValue('Anthropic');

  await page.getByRole('button', { name: '＋ 添加请求头' }).click();
  await expect(page.getByLabel('请求头名称')).toBeVisible();

  const key = page.getByLabel('API Key', { exact: true });
  await expect(key).toHaveAttribute('type', 'password');
  await page.getByRole('button', { name: '显示 API Key' }).click();
  await expect(key).toHaveAttribute('type', 'text');

  await page.getByRole('button', { name: '← 返回' }).click();
  await expect(page.locator('#ai-form')).toBeHidden();
  await expect(page.getByRole('button', { name: '＋ 新增配置' })).toBeVisible();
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
