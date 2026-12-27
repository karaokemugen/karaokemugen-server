import { randomUUID as uuidV4 } from 'crypto';
import express, { Express } from 'express';
import { promises as fs } from 'fs';
import { isPlainObject } from 'lodash';
import { resolve } from 'path';
import { generate } from 'randomstring';
import { Socket } from 'socket.io';

import {
	deleteOldRemoteTokens,
	deleteToken,
	insertNewToken,
	selectRemoteCodes,
	selectRemoteTokens,
	updateRemoteToken,
	updateRemoteTokenCode
} from '../dao/remote.js';
import { APIDataProxied } from '../lib/types/api.js';
import { RemoteResponse, RemoteSettings } from '../lib/types/remote.js';
import {getConfig} from '../lib/utils/config.js';
import { asyncCheckOrMkdir } from '../lib/utils/files.js';
import logger from '../lib/utils/logger.js';
import { getWS } from '../lib/utils/ws.js';
import {resolvedPathRemoteRoot} from '../utils/config.js';
import { fetchRemote, getVersion, isRemoteAvailable, isRemoteDownloadable, watchRemotes } from '../utils/remote.js';
import sentry from '../utils/sentry.js';
import { getState } from '../utils/state.js';

const service = 'Remote';

let app: Express;

const proxiedCodes: Set<string> = new Set();
// Room code -> Socket instance
const remotes: Map<string, Socket> = new Map();
// Socket instance -> Room code
const remotesReverse: WeakMap<Socket, string> = new WeakMap();
// Code -> KMFrontend version to serve
const remotesVersions: Map<string, string> = new Map();

function nspMiddleware(client: Socket, next: () => void) {
	client.onAny((cmd, data, ack) => proxyHandler(client, client.nsp.name.substring(1), cmd, data, ack));
	next();
}

function setupRemote(code: string, version: string, socket: Socket) {
	remotes.set(code, socket);
	remotesReverse.set(socket, code);
	remotesVersions.set(code, version);
	if (!proxiedCodes.has(code)) {
		getWS().ws.of(code).use(nspMiddleware);
		proxiedCodes.add(code);
	}
}

export async function getTokens() {
	return selectRemoteTokens();
}

export async function removeToken(token: string) {
	return deleteToken(token);
}

export async function promoteToken(token: string, code: string) {
	return updateRemoteTokenCode(token, code);
}

function getClientIp(socket: Socket): string {
	const address = socket.handshake.address;
	const fromTrustedProxy = address === '127.0.0.1' || address === '::ffff:127.0.0.1' || address === '::1';
	const forwarded = socket.handshake.headers['x-forwarded-for'];
	if (fromTrustedProxy && forwarded) {
		const chain = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)
			.split(',')
			.map(ip => ip.trim())
			.filter(ip => ip !== '');
		if (chain.length > 0) return chain[chain.length - 1];
	}
	return address;
}

// Prevent code registration abuse by limiting the request count per ip over a timespan
const NEW_CODE_LIMIT = 5;
const NEW_CODE_LIMIT_TIMEOUT = 30 * 60 * 1000; // 30 minutes
const CODE_MIN_LENGTH = 4;
const CODE_MAX_LENGTH = 8;
const CODE_CHARSET = 'abcdefghijkmnopqrstuvwxyz'; // Exclude L to avoid confusion with I
const newCodeRequests: Map<string, number[]> = new Map();

function canRequestNewCode(ip: string): boolean {
	const now = Date.now();
	const recent = (newCodeRequests.get(ip) || []).filter(time => now - time < NEW_CODE_LIMIT_TIMEOUT);
	if (recent.length >= NEW_CODE_LIMIT) {
		newCodeRequests.set(ip, recent);
		return false;
	}
	recent.push(now);
	newCodeRequests.set(ip, recent);
	
	// Cleanup
	if (newCodeRequests.size > 10_000) {
		for (const [key, times] of newCodeRequests) {
			if (times.every(time => now - time >= NEW_CODE_LIMIT_TIMEOUT)) newCodeRequests.delete(key);
		}
	}
	return true;
}

async function findFreeCode() {
	const codesSet = new Set(await selectRemoteCodes());
	const usedPerLength: Map<number, number> = new Map();
	for (const code of codesSet) usedPerLength.set(code.length, (usedPerLength.get(code.length) || 0) + 1);
	for (let length = CODE_MIN_LENGTH; length <= CODE_MAX_LENGTH; length++) {
		if ((usedPerLength.get(length) || 0) >= CODE_CHARSET.length ** length) {
			logger.warn(`All ${length}-letter remote codes are taken, trying ${length + 1} letters`, {service});
			continue;
		}
		for (let attempt = 0; attempt < 20; attempt++) {
			const code = generate({ charset: CODE_CHARSET, length });
			if (!codesSet.has(code)) return code;
		}
		logger.warn(`No free ${length}-letter remote code after 20 attempts, trying ${length + 1} letters`, {service});
	}
	throw new Error(`No free remote code found up to ${CODE_MAX_LENGTH} letters`);
}

export async function startRemote(socket: Socket, req: RemoteSettings): Promise<RemoteResponse> {
	// Find out if we have the right version

	if (req.token) {
		const instance = (await selectRemoteTokens(req.token))[0];
		if (instance) {
			try {
				// All good! Setup remote with the authenticated code
				updateRemoteToken(instance.token, getClientIp(socket)).catch(err => {
					logger.warn('Cannot update instance last use', {service, obj: err});
				});
				setupRemote(instance.code, req.version, socket);
				if (!await isRemoteAvailable(req.version)) {
					if (!await isRemoteDownloadable(req.version)) {
						logger.error(`Frontend version ${req.version} is not available locally or remotely`, { service });
						throw { code: 400, message: { code: 'OUTDATED_CLIENT' } };
					}
					fetchRemote(req.version);
				}
				return {
					host: `${instance.code}.${getConfig().Frontend.Host}`,
					code: instance.code,
					token: instance.token
				};
			} catch (err) {
				return { err: true, reason: 'AUTHENTICATED_CANNOT_START' };
			}
		} else {
			// Token is probably expired, ask the app to request a new one
			return { err: true, reason: 'INVALID_TOKEN' };
		}
	} else {
		const ip = getClientIp(socket);
		if (!canRequestNewCode(ip)) {
			logger.warn(`Too many new remote codes requested from ${ip}, refusing`, {service});
			return { err: true, reason: 'TOO_MANY_REQUESTS' };
		}
		try {
			const code = await findFreeCode();
			const token = uuidV4();
			await insertNewToken(code, token, ip);
			setupRemote(code, req.version, socket);
			return { host: `${code}.${getConfig().Frontend.Host}`, code, token };
		} catch (err) {
			logger.error('Cannot start remote and assign new token', {service, obj: err});
			return { err: true, reason: 'CANNOT_START' };
		}
	}
}

export function stopRemote(socket: Socket, reason?: string) {
	if (remotesReverse.has(socket)) {
		const code = remotesReverse.get(socket);
		logger.debug(`Stop remote for ${code} (hosted by ${socket.handshake.address})`, {service, obj: reason});
		remotesReverse.delete(socket);
		// Remote may have reconnected in the meantime, only delete our own connection
		if (remotes.get(code) === socket) {
			remotesVersions.delete(code);
			remotes.delete(code);
		}
	}
}

function proxyHandler(client: Socket, code: string, command: string, data: APIDataProxied, ack: Function) {
	// Check content since guests can send anything here, including no payload or no callback at all
	const payload = (isPlainObject(data) ? data : {}) as APIDataProxied;
	const respond = (res: any) => {
		if (typeof ack === 'function') ack(res);
	};
	// Retrieve server socket
	const server = remotes.get(code);
	if (server) {
		// Emit the command and send response
		payload.headers = client.handshake.headers as any;
		server.emit(`proxy ${command}`, payload, respond);
	} else {
		respond({err: true, data: 'Unknown namespace'});
		client.disconnect(true);
	}
}

export function proxyBroadcast(socket: Socket, data: any) {
	if (remotesReverse.has(socket)) {
		getWS().ws.of(remotesReverse.get(socket)).emit(data.type, data.data);
	}
}

export function isRemoteRegistered(socket: Socket) {
	return remotesReverse.has(socket);
}

function deleteOldRemote() {
	deleteOldRemoteTokens().then(() => {
		logger.info('Cleaned up expired tokens', {service});
	}).catch(err => {
		logger.warn('Cannot delete old remote tokens (better luck next time)', {service, obj: err});
		sentry.error(err, 'warning');
	});
}

export function initRemote() {
    app = express();
    app.use('/guests/', 
		express.static(
			resolve(getState().appPath, 'assets/guestAvatars'), 
			{ index: false, fallthrough: false }
	));
	app.get('/*path', async (req: any, res, next) => {
			if (remotes.has(req.vhost[0])) {
				const frontend = getVersion(remotesVersions.get(req.vhost[0]));
				if (frontend) {
					return express.static(
						frontend,
						{ index: false }
					)(req, res, next);
				}
				res.status(500).send('Cannot find KMFrontend required version.');
				sentry.error(`Unknown KM App version ${remotesVersions.get(req.vhost[0])} when starting remote`);
			} else {
				res.status(410).send('This remote instance is not available.');
			}
	});
	app.use('/', async (req: any, res) => {
		if (remotes.has(req.vhost[0])) {
			const frontend = getVersion(remotesVersions.get(req.vhost[0]));
			if (frontend) {
				let kmfrontend = await fs.readFile(resolve(frontend, 'index.html'), 'utf-8');
				kmfrontend = kmfrontend.toString().replace('NO-REMOTE', req.vhost[0]);
				res.send(kmfrontend);
			} else {
				res.status(500).send('Cannot find KMFrontend required version.');
				sentry.error(`Unknown KM App version ${remotesVersions.get(req.vhost[0])} when starting remote`);
			}
		} else {
			return res.status(410).send('This remote instance is not available.');          }
	});
	asyncCheckOrMkdir(resolvedPathRemoteRoot());
	watchRemotes();
	deleteOldRemote();
	setTimeout(deleteOldRemote, 60 * 60 * 1000 * 24);
	return app;
}
