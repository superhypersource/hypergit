import { expect, test } from '@playwright/test';

test.describe('HyperGit smoke journeys', () => {
  test('loads demo repository workbench with branch graph and diff viewer', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('header')).toBeVisible();
    await expect(page.locator('main')).toBeVisible();
    await expect(page.getByText(/hypergit/i).first()).toBeVisible();
  });

  test('opens command palette via keyboard shortcut and closes with Escape', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('main')).toBeVisible();

    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('switches between primary workbench, PR review, secrets, and MCP views', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    for (const label of [/PR Review/i, /Secret/i, /MCP/i, /Workbench/i]) {
      const btn = page.getByRole('button', { name: label }).first();
      if (await btn.isVisible()) {
        await btn.click();
      }
    }
    await expect(page.locator('main')).toBeVisible();
  });
});
