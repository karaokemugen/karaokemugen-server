import { defineConfig } from '@playwright/test';
import { readFileSync } from 'fs';
import { load } from 'js-yaml';
import { resolve } from 'path';

const config: any = load(readFileSync(resolve(import.meta.dirname, '../app/config.yml'), 'utf-8')) ?? {};
const baseURL = `http://localhost:${config.Frontend?.Port ?? 1350}`;
const repoDir = 'app/repos/mugen.re/json';

export default defineConfig({
	workers: 1,
	use: {
		baseURL,
		locale: 'en-US',
		trace: 'retain-on-failure',
	},
	webServer: {
		command:
			`(git -C ${repoDir}/.git rev-parse || git clone --depth 1 https://gitlab.com/karaokemugen/bases/mugenre-database.git ${repoDir})` +
			' && yarn build:all && yarn migrate && yarn generate && yarn workspace kmserver-core qstart',
		cwd: '..',
		url: `${baseURL}/api/health`,
		timeout: 600000,
		gracefulShutdown: { signal: 'SIGINT', timeout: 10000 },
	},
});
