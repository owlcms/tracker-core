#!/usr/bin/env node

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import AdmZip from 'adm-zip';

console.log('✓ Testing that ZIP entries cannot be written outside their directory...\n');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-zip-entry-'));
const localDir = path.join(tmp, 'local');

const { CompetitionHub } = await import('../src/competition-hub.js');
const { handleBinaryMessage } = await import('../src/websocket/binary-handler.js');
const { MINIMUM_PROTOCOL_VERSION } = await import('../src/protocol/protocol-config.js');

const hub = new CompetitionHub();
hub.setLocalFilesDir({ localFilesDir: localDir });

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

// adm-zip sanitizes names on write, so store a same-length placeholder and patch the raw bytes.
function zipWithEscapingEntry(goodName, placeholder, escapingName) {
	assert.equal(placeholder.length, escapingName.length);
	const zip = new AdmZip();
	zip.addFile(goodName, Buffer.from('good'));
	zip.addFile(placeholder, Buffer.from('evil'));
	const buf = zip.toBuffer();
	const from = Buffer.from(placeholder);
	const to = Buffer.from(escapingName);
	let patched = 0;
	for (let i = buf.indexOf(from); i !== -1; i = buf.indexOf(from, i + from.length)) {
		to.copy(buf, i);
		patched++;
	}
	assert.equal(patched, 2, 'entry name patched in local header and central directory');
	return buf;
}

const cases = [
	{ type: 'flags_zip', dir: 'flags', placeholder: 'zz/zz/esc.txt', escaping: '../../esc.txt' },
	{ type: 'flags_zip', dir: 'mappings', goodName: 'mappings/ok.png', placeholder: 'mappings/zz/zz/esc.txt', escaping: 'mappings/../../esc.txt' },
	{ type: 'pictures_zip', dir: 'pictures', placeholder: 'zz/zz/esc.txt', escaping: '../../esc.txt' },
	{ type: 'logos_zip', dir: 'logos', placeholder: 'zz/zz/esc.txt', escaping: '../../esc.txt' },
	{ type: 'gamx_zip', dir: 'gamx', placeholder: 'zz/zz/esc.txt', escaping: '../../esc.txt' }
];

const escapedPath = path.join(tmp, 'esc.txt');
for (const c of cases) {
	const goodName = c.goodName ?? 'ok.png';
	await handleBinaryMessage(frame(c.type, zipWithEscapingEntry(goodName, c.placeholder, c.escaping)), hub);
	assert.ok(
		fs.existsSync(path.join(localDir, c.dir, 'ok.png')),
		`${c.type}: regular entry written to ${c.dir}`
	);
	assert.ok(!fs.existsSync(escapedPath), `${c.type}: entry ${c.escaping} must not escape ${c.dir}`);
	console.log(`  ✓ ${c.type} (${c.dir}) skips ${c.escaping}`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n✅ zip-entry-path-test passed');
