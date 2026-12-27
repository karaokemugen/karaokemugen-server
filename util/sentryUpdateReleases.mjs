import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import findWorkspaceRoot from 'find-yarn-workspace-root';
import createSentrySDK from 'sentry';

const { version } = JSON.parse(await fs.readFile(resolve(findWorkspaceRoot(), 'package.json'), 'utf-8'));

const sdk = createSentrySDK({
	authToken: process.env.SENTRYTOKEN,
	org: 'karaoke-mugen'
});

await sdk.release.create({ orgVersion: version, project: 'km-server' });
await sdk.sourcemap.upload({
	noRewrite: false,
	directory: resolve(findWorkspaceRoot(), 'kmserver-core/dist'),
	target: 'km-server',
	release: version
});
await sdk.release["set-commits"]({
	orgVersion: version, 
	commit: `Karaoke Mugen / Code / Karaoke Mugen Server@${process.env.CI_COMMIT_SHA}`,
});

if (process.env.CI_COMMIT_TAG) {
	await sdk.release.deploy({
		orgVersion: version, 
		environment: 'release',
	});
}
