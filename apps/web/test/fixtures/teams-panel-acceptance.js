// Run against the local Web Vite server on port 18796 with playwright-cli run-code --filename.
async page => {
  page.setDefaultTimeout(3000);
  const base = 'http://127.0.0.1:18796/test/fixtures/teams-panel.html';
  const verify = (condition, description) => { if (!condition) throw new Error(description); };
  const drawer = page.locator('.tw-drawer:visible');
  const open = async () => {
    await page.locator('.tw-head-actions button[aria-label="Channel details and settings"]').click();
    await page.locator('.tw-drawer-head .tw-drawer-title h2').waitFor();
  };
  const manageChannel = () => drawer.getByRole('button', { name: 'Manage channel', exact: true }).click();
  const manageTeam = () => drawer.getByRole('button', { name: 'Manage team', exact: true }).click();
  const mode = () => page.locator('.tw-settings-surface').getAttribute('data-panel-mode');
  const tab = (name) => drawer.getByRole('tab', { name, exact: true });
  const boot = async (host, width = 1380) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(base + '?fixture=' + Math.random().toString(36).slice(2) + (host === 'chat' ? '&host=chat' : ''));
    await page.locator('.tw-head-actions button[aria-label="Channel details and settings"]').waitFor();
  };
  const results = {};
  const run = async (id, work) => {
    try { await work(); results[id] = 'PASS'; }
    catch (error) { results[id] = String(error).slice(0, 520); }
  };
  await run('P1-1 expanded structure and restore', async () => {
    for (const host of ['teams', 'chat']) {
      await boot(host);
      const editor = page.getByRole('textbox', { name: 'Message', exact: true });
      await editor.fill('Composer draft');
      const composer = await editor.elementHandle();
      await open();
      await drawer.getByRole('button', { name: 'Expand panel' }).click();
      verify(await mode() === 'expanded', 'expanded mode');
      verify(await page.locator('.tw-settings-underlay').evaluate(node => node.inert && node.nextElementSibling.matches('.tw-drawer') && !node.nextElementSibling.inert), 'sibling and inert');
      await manageChannel(); await tab('Edit profile').click();
      await drawer.locator('input[maxlength="120"]').fill('Unsaved');
      await page.getByRole('button', { name: 'Restore panel size' }).click();
      verify(await mode() === 'docked' && await drawer.locator('input[maxlength="120"]').inputValue() === 'Unsaved', 'restore preserves settings draft');
      verify(await composer.evaluate(node => node === document.querySelector('.tw-message-editor') && node.textContent === 'Composer draft'), 'the same composer retains its draft');
    }
  });
  await run('P1-2 unread tracking', async () => {
    for (const [width, expanded] of [[360, false], [1380, true], [1380, false]]) {
      await boot('chat', width); await page.bringToFront(); await open();
      if (expanded) await drawer.getByRole('button', { name: 'Expand panel' }).click();
      await page.evaluate(() => window.panelFixture.send());
      await page.waitForTimeout(750);
      const covered = width === 360 || expanded;
      const reads = await page.evaluate(() => window.panelFixture.reads());
      verify(covered ? !reads.length : reads.some(read => read.lastReadSeq >= 2), 'reads under ' + await mode() + ' = ' + JSON.stringify(reads));
      if (covered) {
        await drawer.getByRole('button', { name: /Back to conversation|Restore panel size/ }).click();
        await page.waitForFunction(() => window.panelFixture.reads().some(read => read.lastReadSeq >= 2), null, {timeout:3000});
      }
    }
    await boot('chat');
    await open();
    await drawer.locator('li').filter({ hasText: 'Bob' }).getByRole('button', { name: 'Add friend' }).click();
    await page.locator('dialog[open]').waitFor();
    await page.evaluate(() => window.panelFixture.send());
    await page.waitForTimeout(750);
    verify(!(await page.evaluate(() => window.panelFixture.reads())).length, 'friend modal preserves host coverage');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.panelFixture.reads().some(read => read.lastReadSeq >= 2), null, {timeout:3000});
  });
  await run('P1-2 mobile Back', async () => {
    await boot('teams', 360); await open();
    verify(await mode() === 'overlay', 'teams overlay');
    await page.getByRole('button', {name: 'Back to conversation'}).click();
    await page.getByRole('button', {name: /Conversations/}).first().click();
    verify(await page.locator('.teams-web-body').getAttribute('data-pane') === 'list', 'Teams list shown');
    await page.locator('.tw-home').click();
    await page.locator('button[data-team-settings-home]').click();
    await page.getByRole('button', {name:'Back to Team Home'}).click();
    verify(await page.locator('.tw-member-home').isVisible(), 'Team Home appears before returning to the list');
    await boot('chat', 360); await open();
    verify(!(await page.getByRole('button', {name:'Open the conversation list'}).isVisible()), 'list control deferred');
    await drawer.getByRole('button', {name:'Back to conversation'}).click();
    await page.getByRole('button', {name:'Open the conversation list'}).click();
    verify(await page.locator('.chat-shell').getAttribute('data-drawer') === 'open', 'Chat list shown');
  });
  await run('P1-3 targeted open', async () => {
    await boot('teams');
    await page.locator('[data-row="design"]').click({button:'right'});
    await page.getByRole('menuitem', {name:'Conversation details'}).click();
    await drawer.getByRole('heading', {name:'Design reviews'}).waitFor();
    verify(await drawer.getByRole('heading', {name:'Members', exact:true}).isVisible(), 'B starts on its profile');
  });
  await run('P1-3 Bot handoff', async () => {
    const botRow = drawer.getByRole('button', {name:'Fixture Bot',exact:true});
    const details = page.getByRole('dialog', {name:'Fixture Bot',exact:true});
    await boot('chat'); await open(); await tab('Team').click(); await manageTeam(); await tab('Bots').click();
    await botRow.click();
    await details.getByRole('button', {name:'Message Bot',exact:true}).click();
    await page.waitForURL(/conversation=fixture-bot/);
    verify(!(await drawer.count()), 'Bot destination dismisses panel');
    await boot('chat'); await open(); await tab('Team').click(); await manageTeam(); await tab('Bots').click();
    await botRow.click();
    await details.getByRole('button', {name:'Draft a progress update',exact:true}).click();
    await page.waitForURL(/conversation=fixture-bot/);
    await page.waitForFunction(() => document.querySelector('.tw-message-editor')?.textContent === 'Draft a progress update');
    await boot('chat'); await open(); await tab('Team').click(); await manageTeam(); await tab('Bots').click();
    await page.evaluate(() => window.panelFixture.failBotOpen());
    await botRow.click();
    await details.getByRole('button', {name:'Message Bot',exact:true}).click();
    await details.getByRole('alert').waitFor();
    verify(await details.isVisible(), 'failed Bot open leaves its error in the Bot details');

  });
  await run('P2-1 cross-scope drafts', async () => {
    await boot('teams'); await open(); await manageChannel(); await tab('Edit profile').click();
    await drawer.locator('input[maxlength="120"]').fill('Channel draft');
    await tab('Posting').click();
    const postingMode = drawer.locator('select').first();
    await postingMode.selectOption('posts');
    await tab('Team').click(); await manageTeam(); await drawer.locator('input[maxlength="80"]').fill('Team draft');
    await tab('Channel').click();
    verify(await postingMode.inputValue() === 'posts','posting draft');
    await tab('Edit profile').click();
    verify(await drawer.locator('input[maxlength="120"]').inputValue() === 'Channel draft', 'channel draft');
    await tab('Team').click();
    verify(await drawer.locator('input[maxlength="80"]').inputValue() === 'Team draft', 'team draft');
    await page.locator('[data-row="design"]').click();
    await drawer.getByRole('heading', {name:'Design reviews'}).waitFor();
    await manageChannel(); await tab('Edit profile').click();
    verify(await drawer.locator('input[maxlength="120"]').inputValue() === 'Design reviews', 'channel draft never transfers');
    await tab('Team').click();
    verify(await drawer.locator('input[maxlength="80"]').inputValue() === 'Team draft', 'docked chat switches keep the same team draft');
    await drawer.getByRole('button', {name:'Close details'}).click();
    await open();
    await tab('Team').click(); await manageTeam();
    verify(await drawer.locator('input[maxlength="80"]').inputValue() !== 'Team draft', 'closing starts a new settings session');
  });
  await run('Team profile roster mounts only in its own tab', async () => {
    for (const host of ['teams', 'chat']) {
      await boot(host); await open();
      const roster = drawer.locator('[role="tabpanel"][id$="-body-team"] .tw-profile-content > .tw-channel-roster > li');
      verify(await roster.count() === 0, 'opening channel details skips the team roster');
      await tab('Team').click();
      await roster.first().waitFor();
      verify(await roster.count() === 3, 'the Team profile shows all members');
      await tab('Channel').click();
      verify(await roster.count() === 0, 'moving back to Channel releases Team roster rows');
    }
  });
  await run('P2-1 keyboard and Escape', async () => {
    await boot('teams'); await open(); await manageChannel();
    await tab('Members').focus(); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('Enter');
    verify(await tab('Edit profile').getAttribute('aria-selected') === 'true' && await tab('Edit profile').evaluate(node=>node === document.activeElement), 'tab activation retains focus');
    await drawer.getByRole('button',{name:'Expand panel'}).click();
    await page.waitForFunction(() => document.querySelector('.tw-panel-settings[aria-label="Channel settings"] [role="tablist"]')?.getAttribute('aria-orientation') === 'vertical');
    await tab('Edit profile').focus(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
    verify(await tab('Members').getAttribute('aria-selected') === 'true', 'vertical selection uses Up and Down');
    await tab('Team').click(); await manageTeam();
    await page.waitForFunction(() => document.activeElement?.matches('.tw-panel-settings[aria-label="Team settings"] [role="tab"][aria-selected="true"]'));
    await drawer.getByRole('button', { name: 'Back to profile' }).click();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Manage team');
    await manageTeam(); await drawer.getByRole('button',{name:'Delete team'}).click();
    await page.locator('dialog[open]').waitFor(); await page.keyboard.press('Escape');
    verify(await drawer.isVisible() && !(await page.locator('dialog[open]').count()), 'first Escape dismisses dialog');
    await page.keyboard.press('Escape');
    verify(!(await drawer.count()), 'second Escape dismisses panel');
    await page.waitForFunction(() => document.activeElement?.matches('.tw-head-actions button[aria-label="Channel details and settings"]'));
  });
  await run('P2-2 360px and 280px', async () => {
    for (const host of ['teams', 'chat']) {
      for (const width of [360, 1380]) {
        await boot(host, width); await open();
        if (width === 1380) {
          const resize = drawer.getByRole('separator');
          await resize.focus(); await page.keyboard.press('Home');
          verify(Math.round((await drawer.boundingBox()).width) === 280, '280px panel');
        }
        if (width === 360) {
          const title = await page.locator('.tw-drawer-head .tw-drawer-title h2').boundingBox();
          verify(title.width >= 135 && title.height <= 75, 'long mobile title keeps room for its controls');
        }
        await manageChannel(); await tab('Members').focus(); await page.keyboard.press('End'); await page.keyboard.press('Enter');
        verify(await tab('Bots').getAttribute('aria-selected') === 'true', 'overflow tab reachable');
        await tab('Team').click(); await manageTeam(); await tab('Bots').click();
        const bot = drawer.getByRole('button', {name:'Fixture Bot',exact:true});
        await bot.focus(); await page.keyboard.press('Space');
        const botDetails = page.getByRole('dialog', {name:'Fixture Bot',exact:true});
        const box = await botDetails.boundingBox();
        verify(box && box.x >= 15 && box.x + box.width <= width - 15, 'Bot details fit the viewport');
        await page.keyboard.press('Escape');
        verify(await bot.evaluate(node => node === document.activeElement), 'closing Bot details restores row focus');
        await tab('Channel').click();
        await tab('Edit profile').click(); await drawer.locator('input[maxlength="120"]').fill('New name');
        verify(await drawer.getByRole('button',{name:'Save',exact:true}).isVisible(), 'Save is visible');
        verify(await page.evaluate(()=>document.documentElement.scrollWidth===innerWidth), 'no page horizontal overflow');
      }
    }
  });
  await run('P2-3 legacy roster', async () => {
    await boot('teams'); await open();
    verify(await drawer.getByText('Carol',{exact:true}).filter({ visible: true }).count() === 0, 'explicit roster excludes nonparticipant');
    await page.locator('[data-row="legacy"]').click({button:'right'});
    await page.getByRole('menuitem', {name:'Conversation details'}).click();
    await drawer.getByRole('heading', {name:'Legacy channel'}).waitFor();
    verify(await drawer.getByText('Carol',{exact:true}).filter({ visible: true }).isVisible() && await drawer.getByText('Channel · 3 members').isVisible(), 'legacy directory and count');
    verify(!(await drawer.getByRole('button',{name:'Remove',exact:true}).count()), 'fallback does not grant removal');
  });
  await run('Profile first and scoped management', async () => {
    await boot('teams', 360); await open();
    verify(await drawer.getByRole('button', {name:'Manage channel'}).isVisible(), 'owner opens the channel profile');
    verify(await tab('Posting').count() === 0, 'management requires explicit entry');
    await manageChannel();
    await tab('Visibility and join requests').click();
    await drawer.getByRole('radio', {name:'Team channel directory'}).check();
    await drawer.getByRole('radio', {name:'Require approval'}).check();
    verify(await drawer.getByRole('radio', {name:'Team channel directory'}).isChecked(), 'visibility choice is independent');
    await drawer.getByRole('button', {name:'Back to profile'}).click();
    verify(await tab('Posting').count() === 0, 'back restores profile');
    verify(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), 'profile fits a phone');
    await page.goto(base + '?viewer=member');
    await page.locator('.tw-head-actions button[aria-label="Channel details and settings"]').waitFor();
    await open();
    verify(await drawer.getByRole('heading', {name:'Members', exact:true}).isVisible(), 'same profile for a member');
    verify(await drawer.getByRole('button', {name:'Manage channel'}).count() === 0, 'management hidden from member');
  });
  if (Object.values(results).some(result => result !== 'PASS')) throw new Error(JSON.stringify(results, null, 2));
  return results;
}
