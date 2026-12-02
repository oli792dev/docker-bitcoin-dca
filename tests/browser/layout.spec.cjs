const {test, expect} = require('playwright/test');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const pages = JSON.parse(execFileSync(process.env.PYTHON || 'python3', ['-m', 'tests.browser.pages'], {cwd: root, encoding: 'utf8'}));
const analytics = {
  quote: 'EUR', configuration: {displayCurrency: 'EUR', liveTrading: false, withdrawalsEnabled: false},
  snapshot: {price: 60000}, summary: {boughtBtc: .01, buyCount: 1, withdrawnBtc: 0, netBtc: .01},
  summaryByCurrency: {EUR: {buyVolume: 500, tradeFees: 1}}, depositsByCurrency: {EUR: {amount: 600}},
  activities: [], pagination: {total: 0, pages: 1, page: 1},
};
test.beforeEach(async ({page}) => {
  let paused=false;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://dca.test') throw new Error(`Unexpected external request: ${url.origin}`);
    const rendered=pages[url.pathname+url.search]||pages[url.pathname];
    if (rendered) return route.fulfill({contentType: 'text/html', body: rendered});
    if(url.pathname==='/api/settings/pause')paused=route.request().postDataJSON().paused;
    const data = url.pathname === '/api/controls' ? {paused,until:null} : url.pathname === '/api/analytics' ? analytics
      : url.pathname === '/api/market-price' ? {price: 60000, conversionRate: 1, conversionRates: {EUR: 1}}
      : url.pathname === '/api/schedule' ? {botStatusLabel: 'Fixture ready', dashboardRefreshSeconds: 3600, quote: 'EUR', quoteBalance: 600}
      : url.pathname === '/api/withdrawals' ? [] : {};
    return route.fulfill({contentType: 'application/json', body: JSON.stringify(data)});
  });
});
async function noPageOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}
async function rect(locator) { return locator.boundingBox(); }

test('the three dashboard balance amounts have the same font size', async ({page}) => {
  await page.route('**/api/schedule', route => route.fulfill({
    json: {quote: 'EUR', quoteBalance: 134.08, btcBalance: .00715, dashboardRefreshSeconds: 3600},
  }));
  await page.goto('/');
  await expect(page.locator('#quoteBalance')).toContainText('134.08');
  await expect(page.locator('#exchangeBtcBalance')).toContainText('0.00715');
  await expect(page.locator('#spot')).toContainText('60,000.00');
  const sizes = await page.locator('#quoteBalance, #exchangeBtcBalance, #spot')
    .evaluateAll(amounts => amounts.map(amount => getComputedStyle(amount).fontSize));
  expect(sizes).toEqual([sizes[0], sizes[0], sizes[0]]);
  await noPageOverflow(page);
});

test('initial setup restores a login backup before creating an account', async ({page}) => {
  let restored=false;
  await page.route('**/api/setup/restore',route=>{
    const payload=route.request().postDataJSON();
    expect(Object.keys(payload).sort()).toEqual(['archive','password']);
    expect(Buffer.from(payload.archive,'base64').toString()).toBe('encrypted setup fixture');
    if(payload.password!=='correct-backup-password')return route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:'Backup password is incorrect or the backup was modified.'})});
    restored=true;
    return route.fulfill({contentType:'application/json',body:JSON.stringify({restored:true,scope:'config',signInRequired:true})});
  });
  await page.route('https://dca.test/',route=>restored?route.fulfill({contentType:'text/html',body:pages['/login']}):route.fallback());
  await page.goto('/setup');
  await expect(page.locator('#accountForm')).toBeVisible();
  await expect(page.locator('#setupRestoreForm')).toBeHidden();
  const restoreQuestion=page.locator('#setupRestore>summary');
  await expect(restoreQuestion).toHaveText('Restore a backup instead?');
  const account=await rect(page.locator('#accountForm'));
  expect((await rect(restoreQuestion)).y).toBeGreaterThanOrEqual(account.y+account.height);
  await page.screenshot({path:test.info().outputPath('initial-setup-collapsed.png'),fullPage:true});
  await restoreQuestion.click();
  await expect(page.locator('#setupRestoreForm')).toBeVisible();
  await expect(page.locator('#setupRestoreHint')).toContainText('Full or Config');
  await noPageOverflow(page);
  await page.screenshot({path:test.info().outputPath('initial-setup.png'),fullPage:true});
  await page.locator('#setupRestoreFile').setInputFiles({name:'config.dcabackup',mimeType:'application/octet-stream',buffer:Buffer.from('encrypted setup fixture')});
  await page.locator('#setupRestorePassword').fill('incorrect-backup-password');
  await page.locator('#setupRestoreSubmit').click();
  await expect(page.locator('#setupRestoreStatus')).toContainText('incorrect');
  await expect(page.locator('#accountForm button')).toBeEnabled();
  await page.locator('#setupRestorePassword').fill('correct-backup-password');
  await page.locator('#setupRestoreSubmit').click();
  await expect(page.locator('form[action="/login"]')).toBeVisible();
  await expect(page.locator('#restoredBackupName')).toHaveText('config.dcabackup');
  await noPageOverflow(page);
});

test('initial setup can create a new account without selecting a backup', async ({page}) => {
  await page.route('**/api/setup/account',route=>{
    expect(route.request().postDataJSON()).toEqual({username:'new-user',password:'new-login-password'});
    return route.fulfill({contentType:'application/json',body:'{}'});
  });
  await page.goto('/setup');
  await page.locator('#newUsername').fill('new-user');
  await page.locator('#newPassword').fill('new-login-password');
  await page.locator('#confirmPassword').fill('new-login-password');
  await page.locator('#accountForm button').click();
  await expect(page.locator('#settingsForm')).toBeVisible();
  await expect(page.locator('#settingsTabs')).toBeVisible();
  await expect(page.locator('#accountPanel')).toBeHidden();
});

test('dashboard controls, analysis spacing and modal scroll restoration', async ({page}) => {
  await page.goto('/');
  await expect(page.locator('#investedTotal')).toContainText('501');
  await expect(page.locator('#botStatusLabel')).toHaveText('Fixture ready');
  await noPageOverflow(page);
  const disclosures = page.locator('details.report-details,details.period-activities,details.dashboard-footnotes');
  expect(await disclosures.evaluateAll(items => items.every(item => !item.open))).toBe(true);
  for (const id of ['monthRange', 'customRange', 'openSettings']) {
    expect((await rect(page.locator(`#${id}`))).height).toBeGreaterThanOrEqual(44);
  }
  await page.emulateMedia({colorScheme: 'dark'});
  await expect(page.locator('.period-shortcuts')).toHaveCSS('background-color', 'rgb(28, 28, 30)');
  const selectedRange = page.locator('#customRange');
  const hoverRange = page.locator('#monthRange');
  await expect(selectedRange).toHaveCSS('background-color', 'rgb(86, 86, 90)');
  const selectedBackground = await selectedRange.evaluate(el => getComputedStyle(el).backgroundColor);
  await hoverRange.hover();
  await expect(hoverRange).toHaveCSS('background-color', 'rgb(58, 58, 60)');
  expect(await hoverRange.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(selectedBackground);
  expect(await selectedRange.evaluate(el => getComputedStyle(el).backgroundColor)).toBe(selectedBackground);
  const heading = await rect(page.locator('.analysis-header'));
  const report = await rect(page.locator('#periodReport'));
  expect(report.y).toBeGreaterThanOrEqual(heading.y + heading.height);
  async function verticalGap(first, second) {
    const a = await rect(page.locator(first));
    const b = await rect(page.locator(second));
    return Math.round(b.y - a.y - a.height);
  }
  await expect.poll(() => verticalGap('.report-primary', '.report-details>summary>span')).toBe(16);
  expect(await verticalGap('.report-details>summary>span','.period-activities>summary>span')).toBeLessThanOrEqual(24);
  expect(await verticalGap('.period-activities>summary>span','.dashboard-footnotes>summary>span')).toBeLessThanOrEqual(24);
  await page.locator('.report-details>summary').click();
  await expect.poll(() => verticalGap('.report-details>summary>span', '.report-extra')).toBe(16);
  await expect.poll(() => verticalGap('.report-extra', '.period-activities>summary>span')).toBe(16);
  await page.locator('.period-activities>summary').click();
  await expect.poll(() => verticalGap('.period-activities>summary>span', '.activity-panel')).toBe(16);
  await expect.poll(() => verticalGap('.period-activities', '.dashboard-footnotes>summary>span')).toBe(16);
  await page.locator('.dashboard-footnotes>summary').click();
  await expect.poll(() => verticalGap('.dashboard-footnotes>summary>span', '.dashboard-footnotes>ol')).toBe(16);
  await page.locator('.dashboard-footnotes>summary').scrollIntoViewIfNeeded();
  const notesTarget=await rect(page.locator('.dashboard-footnotes>summary'));
  await page.mouse.click(notesTarget.x+8,notesTarget.y+35);
  await expect(page.locator('.dashboard-footnotes')).not.toHaveAttribute('open','');
  const button = page.locator('#openSettings');
  await button.evaluate(el => { el.textContent = 'A deliberately long translated settings button label that must wrap'; el.style.width = '160px'; });
  expect((await rect(button)).height).toBeGreaterThan(44);
  const rangeButton = page.locator('#editCustomRange');
  await rangeButton.evaluate(el => {
    el.scrollIntoView({block: 'center'});
    el.focus({preventScroll: true});
  });
  const scrollBefore = await page.evaluate(() => scrollY);
  expect(scrollBefore).toBeGreaterThan(1);
  await page.keyboard.press('Enter');
  await expect(page.locator('#rangeDialog')).toBeVisible();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).position)).toBe('fixed');
  await page.keyboard.press('Escape');
  await expect(page.locator('#rangeDialog')).not.toBeVisible();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).position)).not.toBe('fixed');
  await expect.poll(async () => Math.abs(await page.evaluate(() => scrollY) - scrollBefore)).toBeLessThanOrEqual(1);
  const summary = page.locator('.dashboard-footnotes>summary');
  const normalColor = await summary.evaluate(el => getComputedStyle(el).color);
  await summary.hover();
  expect(await summary.evaluate(el => getComputedStyle(el).color)).toBe(normalColor);
  expect(await summary.evaluate(el => getComputedStyle(el).webkitTapHighlightColor)).toBe('rgba(0, 0, 0, 0)');
  await summary.click();
  await page.reload();
  expect(await disclosures.evaluateAll(items => items.every(item => !item.open))).toBe(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.locator('#openSettings')).toBeVisible();
  await page.locator('#openSettings').click();
  await expect(page.locator('.settings-dialog')).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(page.locator('.settings-dialog-header')).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(page.frameLocator('#settingsFrame').locator('body')).toHaveCSS('background-color', 'rgb(0, 0, 0)');

});

test('nested dashboard and settings controls have concentric corners', async ({page}) => {
  for (const [url, group] of [['/settings', '#settingsTabs'], ['/', '.period-shortcuts']]) {
    await page.goto(url);
    const bar = page.locator(group);
    await expect(bar.locator('button').first()).toBeVisible();
    const geometry = await bar.evaluate(element => {
      const first = element.firstElementChild, last = element.lastElementChild;
      const outer = element.getBoundingClientRect();
      const left = first.getBoundingClientRect(), right = last.getBoundingClientRect();
      const outerRadius = parseFloat(getComputedStyle(element).borderTopLeftRadius);
      const fits = element.scrollWidth <= element.clientWidth;
      return {
        top: left.top - outer.top,
        left: left.left - outer.left,
        radiusDifference: outerRadius - parseFloat(getComputedStyle(first).borderTopLeftRadius),
        farRadiusDifference: outerRadius - parseFloat(getComputedStyle(last).borderBottomRightRadius),
        trailingInsets: fits ? [outer.right - right.right, outer.bottom - right.bottom] : [],
      };
    });
    expect(geometry.top).toBeGreaterThan(0);
    expect(geometry.left).toBeCloseTo(geometry.top, 1);
    expect(geometry.radiusDifference).toBeCloseTo(geometry.top, 1);
    expect(geometry.farRadiusDifference).toBeCloseTo(geometry.top, 1);
    for (const inset of geometry.trailingInsets) expect(inset).toBeCloseTo(geometry.top, 1);
  }
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.locator('#openSettings').click();
  const close = page.locator('#closeSettings');
  await expect(close).toBeVisible();
  const dialogCorners = await close.evaluate(button => {
    const dialog = button.closest('dialog');
    const outer = dialog.getBoundingClientRect(), inner = button.getBoundingClientRect();
    const radius = parseFloat(getComputedStyle(dialog).borderTopRightRadius);
    return {
      top: inner.top - outer.top,
      right: outer.right - inner.right,
      radiusDifference: radius ? radius - parseFloat(getComputedStyle(button).borderTopRightRadius) : null,
    };
  });
  expect(dialogCorners.top).toBeCloseTo(dialogCorners.right, 1);
  if (dialogCorners.radiusDifference !== null) expect(dialogCorners.radiusDifference).toBeCloseTo(dialogCorners.top, 1);
  await close.click();
  await expect(page.locator('#settingsDialog')).toBeHidden();
  await page.locator('.period-activities > summary').click();
  const search = page.locator('#activitySearch');
  await expect(search).toBeVisible();
  const filter = await search.evaluate(input => {
    const panel = input.closest('.activity-panel');
    const outer = panel.getBoundingClientRect(), inner = input.getBoundingClientRect();
    return {
      top: inner.top - outer.top,
      right: outer.right - inner.right,
      radiusDifference: parseFloat(getComputedStyle(panel).borderTopRightRadius)
        - parseFloat(getComputedStyle(input).borderTopRightRadius),
    };
  });
  expect(filter.top).toBeGreaterThan(0);
  expect(filter.right).toBeCloseTo(filter.top, 1);
  expect(filter.radiusDifference).toBeCloseTo(filter.top, 1);
  const pagination = await page.locator('.pagination').evaluate(element => {
    const panel = element.closest('.activity-panel').getBoundingClientRect();
    const [previous, next, go] = ['#previousPage', '#nextPage', '#goToPage'].map(id => element.querySelector(id));
    const goBox = go.getBoundingClientRect();
    return {
      radii: [previous, next, go].map(button => parseFloat(getComputedStyle(button).borderBottomRightRadius)),
      bottom: panel.bottom - goBox.bottom,
      right: panel.right - goBox.right,
      narrowInsets: matchMedia('(max-width:480px)').matches
        ? [previous.getBoundingClientRect().left - panel.left, panel.right - next.getBoundingClientRect().right]
        : [],
    };
  });
  const buttonRadius = await search.evaluate(input => parseFloat(getComputedStyle(input).borderBottomRightRadius));
  expect(buttonRadius).toBe(12);
  expect(pagination.radii).toEqual([buttonRadius, buttonRadius, buttonRadius]);
  for (const inset of [pagination.bottom, pagination.right, ...pagination.narrowInsets]) {
    expect(inset).toBeCloseTo(filter.top, 1);
  }
});

test('settings tabs stay visible and fields scroll within the content', async ({page,isMobile}) => {
  await page.goto('/settings');
  await expect(page.locator('#settingsForm')).toBeVisible();
  await noPageOverflow(page);
  const tabs = page.getByRole('tab');
  expect(await tabs.evaluateAll(items => items.every(item => {
    const box = item.getBoundingClientRect(), bar = item.parentElement.getBoundingClientRect();
    return box.left >= bar.left && box.right <= bar.right;
  }))).toBe(true);
  for (const tab of await tabs.all()) {
    expect((await rect(tab)).height).toBeGreaterThanOrEqual(44);
  }
  await page.emulateMedia({colorScheme: 'dark'});
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(page.locator('.settings-footer')).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(page.locator('.settings-tabs')).toHaveCSS('background-color', 'rgb(28, 28, 30)');
  // Pointer-capable projects test hover. Touch projects use taps and verify
  // selection because emulated hover is not a stable touch interaction.
  await page.mouse.move(0,0);
  const selectedTab = page.locator('#botConfigurationTab');
  const hoverTab = page.locator('#exchangeConnectionTab');
  await expect(selectedTab).toHaveCSS('background-color', 'rgb(86, 86, 90)');
  const selectedBackground = await selectedTab.evaluate(el => getComputedStyle(el).backgroundColor);
  if(isMobile){
    await hoverTab.tap();
    await expect(hoverTab).toHaveAttribute('aria-selected','true');
    await selectedTab.tap();
    await expect(selectedTab).toHaveAttribute('aria-selected','true');
  }else{
    await hoverTab.hover();
    await expect(hoverTab).toHaveCSS('background-color', 'rgb(58, 58, 60)');
    expect(await hoverTab.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(selectedBackground);
    expect(await selectedTab.evaluate(el => getComputedStyle(el).backgroundColor)).toBe(selectedBackground);
  }
  await expect(page.locator('#pauseTransactions')).toBeDisabled();
  await page.locator('#live').check();
  await expect(page.locator('#pauseTransactions')).toBeEnabled();
  await page.locator('#pauseTransactions').check();
  await page.locator('#live').uncheck();
  await expect(page.locator('#pauseTransactions')).not.toBeChecked();
  await expect(page.locator('#pauseTransactions')).toBeDisabled();
  const time = page.locator('#deposit_time');
  const pair = await rect(page.locator('#depositDateFields'));
  const timeBox = await rect(time);
  expect(timeBox.x).toBeGreaterThanOrEqual(pair.x - 1);
  expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(pair.x + pair.width + 1);
  const content = page.locator('#settingsContent');
  expect(await content.evaluate(el => ['auto', 'scroll'].includes(getComputedStyle(el).overflowY))).toBe(true);
  // A short window must scroll fields rather than grow the whole settings page.
  await page.setViewportSize({...page.viewportSize(), height: 550});
  await content.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await content.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.locator('#exchangeConnectionTab').click();
  await expect(page.locator('#kraken_api_key')).toBeVisible();
  const key = page.locator('#kraken_api_key');
  expect(await key.locator('..').locator('label').evaluate(el => ['left', 'start'].includes(getComputedStyle(el).textAlign))).toBe(true);
  await page.locator('#dashboardOptionsTab').click();
  await expect(page.locator('#language')).toBeVisible();
  await page.locator('#dashboardOptionsTab').press('Home');
  await expect(page.locator('#botConfigurationTab')).toHaveAttribute('aria-selected', 'true');
});

test('login stays contained and submits the production form contract', async ({page}) => {
  await page.goto('/login');
  await noPageOverflow(page);
  const submit = page.getByRole('button', {name: 'Sign in'});
  expect((await rect(submit)).height).toBeGreaterThanOrEqual(44);
  await page.locator('#username').fill('fixture-user');
  await page.locator('#password').fill('fixture-password');
  const request = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/login');
  await submit.click();
  expect((await request).postData()).toBe('username=fixture-user&password=fixture-password');
});

test('all dialog surfaces and action bars match the page background', async ({page}) => {
  for (const route of ['/', '/settings']) {
    await page.goto(route);
    for (const [colorScheme, background] of [['dark', 'rgb(0, 0, 0)'], ['light', 'rgb(245, 245, 247)']]) {
      await page.emulateMedia({colorScheme});
      await expect(page.locator('body')).toHaveCSS('background-color', background);
      for (const dialog of await page.locator('dialog').all()) {
        await dialog.evaluate(el => el.showModal());
        await expect(dialog).toHaveCSS('background-color', background);
        for (const actions of await dialog.locator('.confirmation-actions,.actions').all()) {
          await expect(actions).toHaveCSS('background-color', background);
        }
        await dialog.evaluate(el => el.close());
      }
    }
  }
});

test('operational controls, backup review and Activity filters remain usable', async ({page}) => {
  await page.route('**/settings*',route=>route.fulfill({contentType:'text/html',body:pages['/settings-live'+new URL(route.request().url()).search]}));
  await page.goto('/settings');
  await page.getByRole('tab', {name:'Bot Configuration',exact:true}).click();
  await expect(page.locator('#pauseTransactions')).toBeVisible();
  await expect(page.locator('#pauseTransactions')).toBeEnabled();
  await page.locator('#pauseTransactions').check();
  await page.locator('#live').uncheck();
  await expect(page.locator('#pauseTransactions')).toBeDisabled();
  await expect(page.locator('#pauseTransactions')).not.toBeChecked();
  await page.locator('#live').check();
  await expect(page.locator('#pauseTransactions')).toBeEnabled();
  await page.getByRole('tab', {name:'Backup',exact:true}).click();
  await expect(page.locator('#backupLoginPassword')).toBeVisible();
  await expect(page.locator('#backupPassword')).toBeVisible();
  await expect(page.getByRole('heading',{name:'Create encrypted backup',exact:true})).toBeVisible();
  await expect(page.locator('#backupStatus')).toHaveCount(0);
  await expect(page.locator('#restoreBackup')).toBeDisabled();
  let backupRequests=0;
  await page.route('**/api/settings/backup',route=>{backupRequests++;expect(route.request().postDataJSON().scope).toBe('config');return route.fulfill({contentType:'application/json',body:JSON.stringify({filename:'example.dcabackup',archive:Buffer.from('encrypted fixture').toString('base64')})})});
  await page.locator('#backupLoginPassword').fill('same-dashboard-password');
  await page.locator('#backupPassword').fill('same-dashboard-password');
  await page.locator('#createBackup').click();
  await expect(page.locator('#backupPasswordError')).toContainText('must be different');
  expect(backupRequests).toBe(0);
  await page.locator('#backupScope').selectOption('config');
  await page.locator('#backupPassword').fill('different-backup-password');
  const downloaded=page.waitForEvent('download');
  await page.locator('#createBackup').click();await downloaded;
  await expect(page.locator('#backupPasswordError')).toBeHidden();
  await expect(page.locator('#backupStatus')).toHaveCount(0);

  await expect(page.locator('#restoreFileHint')).toContainText('Config, Activities, or a full backup');
  const download=page.locator('#createBackup'),manual=page.locator('#settingsWithdraw');
  expect((await rect(download)).height).toBe(44);
  await expect(download).toHaveCSS('border-top-color','rgba(0, 0, 0, 0)');
  await expect(page.locator('#restoreBackup')).toHaveCSS('border-top-color','rgba(0, 0, 0, 0)');
  const backupGroups=page.locator('#backupOptions .backup-groups>.settings-group');
  const first=await rect(backupGroups.nth(0)),second=await rect(backupGroups.nth(1));
  if(page.viewportSize().width>=900)expect(Math.round(first.y)).toBe(Math.round(second.y));
  else expect(Math.round(second.y-first.y-first.height)).toBe(16);
  await expect(page.locator('#chooseRestoreFile')).toHaveText('Choose file');
  await expect(page.locator('#restoreFile')).toBeHidden();
  await expect(page.locator('#restoreFileName')).toBeHidden();
  const fileChooser=page.waitForEvent('filechooser');
  await page.locator('#chooseRestoreFile').click();
  await (await fileChooser).setFiles({name:'example.dcabackup',mimeType:'application/octet-stream',buffer:Buffer.from('encrypted fixture')});
  await expect(page.locator('#restoreFileName')).toHaveText('example.dcabackup');
  await page.locator('#restoreBackup').click();
  await expect(page.locator('#backupReview')).not.toBeVisible();
  await expect(page.locator('#restoreLoginPasswordError')).toContainText('Enter your current dashboard password.');
  await page.locator('#restoreLoginPassword').fill('current-dashboard-password');
  await page.locator('#restoreBackup').click();
  await expect(page.locator('#backupReview')).not.toBeVisible();
  await expect(page.locator('#restorePasswordError')).toContainText('Backup password must contain');
  await page.locator('#restorePassword').fill('archive-backup-password');
  await page.locator('#restoreScope').selectOption('config');
  await page.locator('#backupScope').selectOption('full');
  await page.locator('#restoreBackup').click();
  await expect(page.locator('#backupReview')).toBeVisible();
  await expect(page.locator('#restoreScopeName')).toHaveText('Config only: settings and login');
  await expect(page.locator('#restoreReviewFilename')).toHaveText('example.dcabackup');
  await expect(page.locator('#restoreScopeEffect')).toContainText('Sign in again with the login saved in the backup.');
  expect(await page.locator('#restoreScopeName').evaluate(el=>getComputedStyle(el).font)).toBe(await page.locator('#restoreReviewFilename').evaluate(el=>getComputedStyle(el).font));
  await page.locator('#cancelBackupRestore').click();
  await expect(page.locator('#backupReview')).not.toBeVisible();
  for(const scope of ['full','activity']){
    await page.locator('#restoreScope').selectOption(scope);
    const label=await page.locator('#restoreScope option:checked').textContent();
    await page.locator('#restoreBackup').click();
    await expect(page.locator('#restoreScopeName')).toHaveText(label);
    await expect(page.locator('#restoreScopeEffect')).toContainText(scope==='full'?'financial state':'Adds Activity records');
    await expect(page.locator('#restoreReviewFilename')).toHaveText('example.dcabackup');
    await page.locator('#cancelBackupRestore').click();
  }
  await noPageOverflow(page);
  await page.screenshot({path:test.info().outputPath('backup-settings.png')});
  await page.goto('/');
  await page.locator('#activityHeading').click();
  const response=page.waitForRequest(request=>request.url().includes('/api/analytics')&&request.url().includes('q=Kraken')&&new URL(request.url()).searchParams.has('tz'));
  await page.locator('#activitySearch').click();
  await page.locator('#activitySearch').pressSequentially('Kraken');
  await expect(page.locator('#activitySearch')).toHaveValue('Kraken');
  await response;
  await expect(page.locator('#activityType')).toHaveCount(0);
  await expect(page.locator('#activityStatusFilter')).toHaveCount(0);
  await expect(page.getByText('Why this next purchase?',{exact:true})).toBeVisible();
  await noPageOverflow(page);
  await page.evaluate(()=>window.scrollTo(0,0));
  await expect(page.locator('#openSettings')).toBeVisible();
  await page.locator('#openSettings').click();
  const frame=page.frameLocator('#settingsFrame');
  await frame.getByRole('tab',{name:'Bot Configuration',exact:true}).click();
  await frame.locator('#buy_amount').fill('0.001');
  await expect(frame.locator('#unsavedChanges')).toBeVisible();
  const unsaved=await rect(frame.locator('#unsavedChanges')),save=await rect(frame.locator('#save'));
  expect(unsaved.x+unsaved.width).toBeLessThanOrEqual(save.x-8);
  expect(Math.abs(unsaved.y+unsaved.height/2-save.y-save.height/2)).toBeLessThan(2);
  expect(await frame.locator('#unsavedChanges').evaluate(el=>getComputedStyle(el).color)).toBe(await frame.locator('#buy_amountHint').evaluate(el=>getComputedStyle(el).color));
  await frame.locator('#pauseTransactions').check();
  await frame.locator('#save').click();
  await expect(frame.locator('#review')).toBeVisible();
  await expect(frame.locator('#reviewValues')).toContainText('Pause transactions');
  await frame.locator('#cancel').click();
  await expect(frame.locator('#pauseTransactions')).toBeChecked();
  await expect(frame.locator('#buy_amount')).toHaveValue('0.001');
  await expect(page.locator('#settingsDialog')).toBeVisible();
});

test('opening the date editor refreshes withdrawal options and keeps the selected exact bounds', async ({page})=>{
 const first=Date.parse('2026-10-17T12:00:00Z'),end=Date.parse('2026-10-20T12:00:00.456Z');
 const original={analysisStartTimestamp:first,timestamp:end};
 const newer={startTimestamp:end,timestamp:end+86400000};
 let history=[original];
 await page.route('**/api/withdrawals',route=>route.fulfill({json:history}));
 await page.goto('/');
 const interval=page.locator('#interval'),open=page.locator('#editCustomRange'),apply=page.locator('#applyRange');
 const choice=[first-1,end,first].join(',');
 await open.click();
 await interval.selectOption(choice);
 await apply.click();
 await expect(page.locator('#rangeDialog')).toBeHidden();

 history=[newer];
 await open.click();
 await expect(interval.locator('option')).toHaveCount(3);
 await expect(interval.locator('option').nth(1)).toHaveAttribute('value',[end,newer.timestamp].join(','));
 await expect(interval).toHaveValue(choice);
 await expect(interval.locator('option:checked')).toContainText('Custom date range');
 const report=page.waitForRequest(request=>{
  const url=new URL(request.url());
  return url.pathname==='/api/analytics'&&url.searchParams.get('start')===String(first-1)&&url.searchParams.get('end')===String(end);
 });
 await apply.click();
 await report;
});

test('Activity dates are unboxed links and details use responsive columns', async ({page,isMobile})=>{
 await page.route('**/api/analytics?**',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({...analytics,activities:[{activityId:'example',datetime:'2026-10-29T12:00:00Z',type:'Buy',shares:.001,price:81000,amount:81,fee:.2,currency:'EUR',status:'confirmed'}],pagination:{total:1,pages:1,page:1}})}));
 await page.route('**/api/activity/detail?**',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({id:'example',exchange:'KRAKEN',row:{datetime:'2026-10-29T12:00:00Z',type:'Buy',shares:'.001',price:'81000',amount:'81',fee:'.2',currency:'EUR'}})}));
 await page.goto('/');await page.locator('#activityHeading').click();
 const date=page.locator('.activity-date-link');await expect(date).toBeVisible();
 await expect(date).toHaveCSS('border-top-width','0px');await expect(date).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
 await date.click();await expect(page.locator('#activityDetail')).toBeVisible();
 await noPageOverflow(page);
 const fields=page.locator('.activity-detail-field');await expect(fields.first()).toBeVisible();
 const first=await rect(fields.nth(0)),second=await rect(fields.nth(1));
 if(isMobile)expect(second.y).toBeGreaterThan(first.y);else{await expect.poll(async()=>{const a=await rect(fields.nth(0)),b=await rect(fields.nth(1));return Math.abs(a.y-b.y)}).toBeLessThan(1);expect((await rect(page.locator('#activityDetail'))).width).toBeGreaterThan(700)}
 await expect(page.locator('#activityDetail')).toHaveCSS('opacity','1');
 await page.screenshot({path:test.info().outputPath('activity-details.png')});
});

test('unchanged polls preserve the activity date button and keyboard focus', async ({page})=>{
 let revision='original',status='submitted',reports=0;
 await page.route('**/api/schedule',route=>route.fulfill({json:{
  activityRevision:revision,dashboardRefreshSeconds:3600,quote:'EUR',
  accountMarketPrice:{price:60000,currency:'EUR',conversionRates:{EUR:1}},
 }}));
 await page.route('**/api/analytics?**',route=>{
  reports++;
  return route.fulfill({json:{...analytics,activities:[{activityId:'example',datetime:'2026-10-29T12:00:00Z',type:'TransferOut',shares:.001,amount:81,fee:.2,currency:'EUR',withdrawalStatus:status}],pagination:{total:1,pages:1,page:1}}});
 });
 await page.goto('/');
 await page.locator('#activityHeading').click();
 const date=page.locator('.activity-date-link');
 await expect(date).toBeVisible();
 // Synchronize the startup revision before measuring background polls.
 await page.evaluate(()=>refreshDashboard());
 const initialCount=reports;
 await date.focus();
 const original=await date.elementHandle();
 await page.evaluate(()=>refreshDashboard());
 expect(reports).toBe(initialCount);
 expect(await original.evaluate(node=>node.isConnected)).toBe(true);
 await expect(date).toBeFocused();
 revision='completed';status='completed';
 await page.evaluate(()=>refreshDashboard());
 expect(reports).toBe(initialCount+1);
 await expect(page.locator('.activity-status')).toHaveText('Confirmed ✓');
 await expect(date).toBeFocused();
});

test('purchase explanation explains the saved schedule in prose',async({page})=>{
 await page.route('**/api/schedule',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({quote:'EUR',timezone:'UTC',purchaseExplanation:{availableBalance:'600',price:'60000',plannedQuantity:'.0001',plannedCost:'6.02',possibleBuys:99,intervalSeconds:3600,lastPurchaseAt:'2026-11-05T10:00:00Z',nextDepositAt:'2026-11-09T14:00:00Z',dueAt:'2026-11-05T11:00:00Z'}})}));
 await page.goto('/');
 await page.locator('.purchase-explanation>summary').click();
 const text=page.locator('#purchaseExplanation');
 await expect(text).toContainText('€600.00');
 await expect(text).toContainText('0.0001 BTC');
 await expect(text).toContainText('€6.02');
 await expect(text).toContainText('99 purchases');
 await expect(text).toContainText('divided by 100');
 await expect(text).toContainText('60 minutes');
 await expect(text).toContainText('saved target time');
 await expect(text.locator('dt,dd')).toHaveCount(0);
 await noPageOverflow(page);
});

test('successful restore reloads login with a one-time safe backup filename',async({page})=>{
 let restored=false;
 let releaseRestore;
 const pending = new Promise(resolve => { releaseRestore = resolve; });
 await page.route('**/api/settings/restore',async route=>{const payload=route.request().postDataJSON();expect(payload.scope).toBe('config');expect(payload.password).toBe('archive-backup-password');if(payload.current_password!=='current-dashboard-password')return route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:'Your current password is incorrect.',field:'backupLoginPassword'})});await pending;restored=true;return route.fulfill({contentType:'application/json',body:JSON.stringify({restored:true,signInRequired:true})})});
 await page.route('https://dca.test/',route=>restored?route.fulfill({contentType:'text/html',body:pages['/login']}):route.fallback());
 await page.goto('/');await page.locator('#openSettings').click();
 const frame=page.frameLocator('#settingsFrame');await frame.getByRole('tab',{name:'Backup',exact:true}).click();
 await frame.locator('#restoreScope').selectOption('config');
 await frame.locator('#backupScope').selectOption('activity');
 await frame.locator('#restoreFile').setInputFiles({name:'<b>my-backup</b>.dcabackup',mimeType:'application/octet-stream',buffer:Buffer.from('fixture')});
 await frame.locator('#restoreLoginPassword').fill('wrong-dashboard-password');
 await frame.locator('#restorePassword').fill('archive-backup-password');
 await frame.locator('#restoreBackup').click();await frame.locator('#confirmBackupRestore').click();
 await expect(frame.locator('#restoreLoginPasswordError')).toHaveText('Your current password is incorrect.');
 await expect(frame.locator('#backupLoginPasswordError')).toBeHidden();
 await expect(frame.locator('#restoreLoginPassword')).toHaveValue('');
 await frame.locator('#restoreLoginPassword').fill('current-dashboard-password');
 await frame.locator('#restorePassword').fill('archive-backup-password');
 await frame.locator('#restoreBackup').click();await frame.locator('#confirmBackupRestore').click();
 await expect(frame.getByRole('status').filter({hasText: 'Restoring backup…'})).toBeVisible();
 await expect(frame.locator('#cancelBackupRestore')).toBeDisabled();
 await expect(page.locator('#closeSettings')).toBeDisabled();
 await frame.locator('#backupReview').press('Escape');
 await expect(frame.locator('#backupReview')).toBeVisible();
 releaseRestore();
 await expect(page.locator('#restoreSuccess')).toBeVisible();
 await expect(page.locator('#restoreSuccess')).toContainText('Backup restored successfully.');
 await expect(page.locator('#restoredBackupName')).toHaveText('<b>my-backup</b>.dcabackup');
 await expect(page.locator('#restoreSuccess b')).toHaveCount(0);
 await expect(page.locator('form[action="/login"]')).toBeVisible();
 await noPageOverflow(page);
 await page.reload();await expect(page.locator('#restoreSuccess')).toBeHidden();
});

test('settings switches change only when their control is pressed',async({page,isMobile})=>{
 await page.goto('/settings-live');
 const press=locator=>isMobile?locator.tap():locator.click();
 for(const [tab,ids] of [['Bot Configuration',['live','withdrawals_enabled','pauseTransactions']],['Dashboard',['manual_withdrawal_enabled','parqet_enabled']]]){
  await page.getByRole('tab',{name:tab,exact:true}).click();
  for(const id of ids){
   const input=page.locator('#'+id),row=input.locator('..'),before=await input.isChecked();
   await press(row.locator('strong'));expect(await input.isChecked()).toBe(before);
   await press(row.locator('small').first());expect(await input.isChecked()).toBe(before);
   await expect(input).toHaveAccessibleName(/\S/);
   await press(input);expect(await input.isChecked()).toBe(!before);
   await press(input);expect(await input.isChecked()).toBe(before);
  }
 }
 await noPageOverflow(page);
});

test('dashboard surfaces keep equal bottom insets', async ({page}) => {
  await page.route('**/api/schedule',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({withdrawalsEnabled:true,quote:'EUR',quoteBalance:600,btcBalance:.01,price:60000,withdrawThreshold:2000,forecastDetails:{remainingBtc:.02,remainingPurchases:155,quote:'EUR'}})}));
  await page.goto('/');
  await expect(page.locator('#investedTotal')).toContainText('501');
  await page.locator('.report-details>summary').click();
  await expect(page.locator('.report-details')).toHaveAttribute('open','');
  await expect(page.locator('.report-extra')).toBeVisible();
  const gaps=await page.evaluate(()=>{
    const bottomGap=(box,content)=>box.getBoundingClientRect().bottom-content.getBoundingClientRect().bottom;
    const cards=[...document.querySelectorAll('.plan-card')];
    if(cards.some(card=>getComputedStyle(card).paddingBottom!==getComputedStyle(cards[0]).paddingBottom))throw new Error('Different card padding');
    return [
      bottomGap(document.querySelector('#automaticWithdrawalCard'),document.querySelector('#forecastProgress')),
      ...['.report-primary','.report-extra'].map(selector=>{
        const box=document.querySelector(selector);
        const lastBottom=Math.max(...[...box.querySelectorAll('.value,.small')].filter(el=>el.getClientRects().length&&el.textContent.trim()).map(el=>el.getBoundingClientRect().bottom));
        return box.getBoundingClientRect().bottom-lastBottom;
      })
    ];
  });
  expect(Math.max(...gaps)-Math.min(...gaps),JSON.stringify(gaps)).toBeLessThanOrEqual(1);
  await noPageOverflow(page);
  await page.screenshot({path:test.info().outputPath('dashboard-spacing.png'),fullPage:true});
});

test('dashboard uses one compact vertical spacing grid', async ({page}) => {
  await page.goto('/');
  await expect(page.locator('#investedTotal')).toContainText('501');
  const gaps=await page.evaluate(()=>{
    const rect=selector=>document.querySelector(selector).getBoundingClientRect();
    const balances=rect('.balance-overview'),planning=rect('.planning-overview');
    const section=rect('.analysis-section'),header=rect('.analysis-header'),report=rect('.report-primary');
    const title=rect('.analysis-title'),dates=rect('.period-shortcuts');
    const result=[planning.top-balances.bottom,section.top-planning.bottom,header.top-section.top-1,report.top-header.bottom];
    if(dates.top>=title.bottom)result.push(dates.top-title.bottom);
    return result;
  });
  for(const gap of gaps)expect(gap).toBeCloseTo(16,0);
  await noPageOverflow(page);
  await page.screenshot({path:test.info().outputPath('compact-dashboard.png'),fullPage:true,animations:'disabled'});
});

test('exchange minimum note stays eight pixels above purchase explanation', async ({page}) => {
  await page.route('**/api/schedule',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({quote:'EUR',quoteBalance:600,configuredBuyAmount:0,effectiveBuyAmount:.0001})}));
  await page.goto('/');
  await expect(page.locator('#orderSummaryNote')).toHaveText('(exchange minimum)');
  const note=await rect(page.locator('#orderSummaryNote'));
  const label=await rect(page.locator('.purchase-explanation>summary>span'));
  expect(label.y-note.y-note.height).toBeCloseTo(8,0);
  expect((await rect(page.locator('.purchase-explanation>summary'))).height).toBeGreaterThanOrEqual(44);
});

test('purchase amount and disclosure stay in place when toggled',async({page})=>{
 await page.route('**/api/schedule',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({quote:'EUR',quoteBalance:600,configuredBuyAmount:0,effectiveBuyAmount:.00006,withdrawalsEnabled:true,estimatedWithdrawalStatus:'Waiting for the exchange account check and confirmation of the configured withdrawal destination before the next automatic withdrawal. '.repeat(8)})}));
 await page.goto('/');
 await expect(page.locator('#orderSummaryNote')).toHaveText('(exchange minimum)');
 const selectors=['#orderSummary','#orderSummaryNote','.purchase-explanation>summary>span'];
 const positions=()=>page.evaluate(selectors=>selectors.map(selector=>document.querySelector(selector).getBoundingClientRect().top+scrollY),selectors);
 const before=await positions();
 await page.locator('.purchase-explanation>summary').click();
 await expect(page.locator('.purchase-explanation')).toHaveAttribute('open','');
 const after=await positions();
 after.forEach((position,index)=>expect(position).toBeCloseTo(before[index],0));
 await page.locator('.purchase-explanation>summary').click();
 const closed=await positions();
 closed.forEach((position,index)=>expect(position).toBeCloseTo(before[index],0));
});

test('planning cards align side by side and the mobile disabled card stays compact',async({page,isMobile})=>{
 await page.goto('/');
 await expect(page.locator('#investedTotal')).toContainText('501');
 const check=async()=>{
   const purchase=await rect(page.locator('.plan-card').first());
   const withdrawal=await rect(page.locator('#automaticWithdrawalCard'));
   if(isMobile)expect(withdrawal.height).toBeLessThan(purchase.height);
   else expect(purchase.height).toBeCloseTo(withdrawal.height,0);
 };
 await check();
 const beforePurchase=await rect(page.locator('.plan-card').first());
 const beforeWithdrawal=await rect(page.locator('#automaticWithdrawalCard'));
 await page.locator('.purchase-explanation>summary').click();
 await expect(page.locator('.purchase-explanation')).toHaveAttribute('open','');
 expect((await rect(page.locator('.plan-card').first())).height).toBeGreaterThan(beforePurchase.height);
 expect((await rect(page.locator('#automaticWithdrawalCard'))).height).toBeLessThanOrEqual(beforeWithdrawal.height);
 await page.locator('.purchase-explanation>summary').click();
 await check();
});


test('financial failures replace active status and misleading withdrawal countdowns', async ({page})=>{
  const buyError='Purchase rejected; check exchange permissions, balance and order limits.';
  const withdrawalError='Automatic withdrawal failed; check exchange status and settings.';
  let mode='buy';
  await page.route('**/api/schedule',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({
    quote:'EUR',withdrawalsEnabled:true,botStatusTone:mode==='recovered'?'active':'error',
    botStatusLabel:mode==='buy'?buyError:mode==='withdrawal'?withdrawalError:'Bot active',
    nextPurchaseAt:null,nextPurchaseStatus:mode==='buy'?buyError:'Scheduled',
    estimatedWithdrawalAt:null,estimatedWithdrawalStatus:mode==='withdrawal'?withdrawalError:'Waiting for account check'
  })}));
  await page.goto('/');
  await expect(page.locator('#botStatusLabel')).toHaveText(buyError);
  await expect(page.locator('#nextPurchaseAt')).toHaveText(buyError);
  await expect(page.locator('#botStatusLight')).toHaveClass(/status-error/);
  mode='withdrawal';await page.evaluate(()=>refreshPurchaseSchedule());
  await expect(page.locator('#botStatusLabel')).toHaveText(withdrawalError);
  await expect(page.locator('#estimatedWithdrawalStatus')).toHaveText(withdrawalError);
  await expect(page.locator('#withdrawalCountdown')).toBeHidden();
  mode='recovered';await page.evaluate(()=>refreshPurchaseSchedule());
  await expect(page.locator('#botStatusLabel')).toHaveText('Bot active');
  await expect(page.locator('#botStatusLight')).toHaveClass(/status-active/);
});


test('disabled withdrawals explain the next step with quiet dashboard typography', async ({page})=>{
  await page.goto('/');
  await expect(page.locator('#withdrawalDisabledHint')).toBeVisible();
  await page.locator('#openSettings').click();
  await expect(page.locator('#closeSettings')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#settingsDialog')).toBeHidden();
  await page.evaluate(() => localStorage.setItem('bitcoinDcaSettingsTab', 'backupOptions'));
  await page.getByRole('link', {name: 'Enable automatic withdrawals in Settings'}).click();
  const withdrawalSwitch = page.frameLocator('#settingsFrame').getByRole('switch', {name: 'Automatic withdrawals'});
  await expect(withdrawalSwitch).toBeFocused();
  await expect(withdrawalSwitch).not.toBeChecked();
  await page.locator('#closeSettings').click();
  await expect(page.locator('#settingsDialog')).toBeHidden();
  await expect(page.locator('.report-primary')).toContainText('BTC purchased');
  await expect(page.locator('.report-primary')).toContainText('Purchases');
  expect(await page.locator('.dashboard-brand h1').evaluate(element=>getComputedStyle(element).fontWeight)).toBe('600');
  await noPageOverflow(page);
  await page.screenshot({path:test.info().outputPath('dashboard-refined.png'),fullPage:true});
});


test('reduced motion disables scripted and CSS animations while dialogs remain usable',async({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.addInitScript(()=>{
    window.auditAnimations=[];const animate=Element.prototype.animate;
    Element.prototype.animate=function(frames,options){window.auditAnimations.push(this.id);return animate.call(this,frames,options)};
  });
  await page.goto('/');
  await page.locator('#openSettings').click();
  await expect(page.frameLocator('#settingsFrame').locator('#settingsForm')).toBeVisible();
  const state=await page.evaluate(()=>({animations:window.auditAnimations,transition:getComputedStyle(document.getElementById('settingsDialog')).transitionDuration}));
  expect(state.animations).not.toContain('settingsDialog');
  expect(state.transition).toBe('0s');
  await page.evaluate(()=>document.getElementById('buyCount').textContent='42');
  await page.evaluate(()=>new Promise(requestAnimationFrame));
  expect(await page.evaluate(()=>window.auditAnimations)).not.toContain('buyCount');
  await page.locator('#closeSettings').click();
  await expect(page.locator('#settingsDialog')).not.toBeVisible();
});
