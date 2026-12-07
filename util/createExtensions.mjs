// This script creates the PostgreSQL extensions Karaoke Mugen Server needs (see docker/initdb.sql).
// It requires superuser access.

import { readFileSync } from 'fs';
import { load } from 'js-yaml';
import pg from 'pg';

// Same defaults as util/runMigrations.mjs, the server removes default values from the config file
const defaultDB = {
	username: 'karaokemugen_server',
	password: 'musubi',
	host: 'localhost',
	port: 5432,
	database: 'karaokemugen_server',
};

async function main() {
	const config = load(readFileSync('app/config.yml', 'utf-8')) ?? {};
	const dbConfig = { ...defaultDB, ...(config.System?.Database || {}) };
	const client = new pg.Client({
		host: dbConfig.host,
		user: dbConfig.username,
		port: dbConfig.port,
		password: dbConfig.password,
		database: dbConfig.database,
	});
	await client.connect();
	await client.query('CREATE EXTENSION IF NOT EXISTS unaccent; CREATE EXTENSION IF NOT EXISTS pgcrypto;');
	await client.end();
}

main()
	.then(() => console.log('unaccent and pgcrypto extensions created'))
	.catch(err => {
		console.log(err);
		process.exit(1);
	});
