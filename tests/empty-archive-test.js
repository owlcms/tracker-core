#!/usr/bin/env node

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import AdmZip from 'adm-zip';

console.log('✓ Testing that an empty archive ends the wait for files OWLCMS does not have...\n');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-empty-archive-'));

const { CompetitionHub } = await import('../src/competition-hub.js');
const { handleBinaryMessage } = await import('../src/websocket/binary-handler.js');
const { MINIMUM_PROTOCOL_VERSION } = await import('../src/protocol/protocol-config.js');

function int(value) {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(value, 0);
	return b;
}

function frame(type, payload) {
	const v = Buffer.from(MINIMUM_PROTOCOL_VERSION);
	const t = Buffer.from(type);
	return Buffer.concat([int(v.length), v, int(t.length), t, payload]);
}

const emptyZip = new AdmZip().toBuffer();

for (const type of ['flags_zip', 'pictures_zip', 'logos_zip', 'gamx_zip']) {
	const hub = new CompetitionHub();
	hub.setLocalFilesDir({ localFilesDir: path.join(tmp, type) });
	hub.setRequestResourcesCallback((resources) => {
		for (const resource of resources) setImmediate(() => handleBinaryMessage(frame(resource, emptyZip), hub));
		return true;
	});
	assert.equal(await hub.ensurePluginPreconditions([type], 2000), true, `${type}: wait ended by the empty archive`);
	assert.deepEqual(hub.checkPluginPreconditions([type]), [], `${type}: not asked for again`);
	console.log(`  ✓ ${type}`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n✅ empty-archive-test passed');
process.exit(0);
