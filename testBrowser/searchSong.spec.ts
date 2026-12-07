import { expect, test } from '@playwright/test';

// Test with Bad Apple
const kid = 'c8e61289-31fd-430a-8a56-f0ed95f84d50';

test('Search a song and open its page', async ({ page }) => {
	await page.goto('/');
	const search = page.getByPlaceholder('Series, singers, names…').filter({ visible: true });
	
	await expect(async () => {
		await search.fill('bad apple');
		await search.press('Enter');
		await expect(page).toHaveURL(/\/search\/bad%20apple/, { timeout: 1000 });
	}).toPass();
	await page.locator(`a[href$="/${kid}"]`).filter({ hasText: 'Bad Apple!!' }).click();
	await expect(page).toHaveURL(new RegExp(`/kara/bad-apple/${kid}$`));
	await expect(page.getByRole('heading', { level: 1, name: 'Bad Apple!!' })).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Music Video from Touhou' })).toBeVisible();
	await expect(page.getByRole('link', { name: 'nomico' })).toBeVisible();
});
