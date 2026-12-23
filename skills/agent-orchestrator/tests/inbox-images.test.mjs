import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { eventually, fixture } from './helpers.mjs';

// Minimal valid magic-byte payloads (each >= 12 bytes, matching imageKind()).
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0xff, 0xd9]);

function writeTmp(dir, name, data) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

test('ask --user --image copies images into the run folder and /api/state lists them', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('inbox-img-store');
  f.launchingSession(run, null, 'terminal');

  const src1 = writeTmp(f.root, 'before.png', PNG_BYTES);
  const src2 = writeTmp(f.root, 'after.jpg', JPEG_BYTES);

  const posted = await f.json([
    'ask', '--user', '--run', run.id,
    'Compare the updated layout',
    '--image', src1,
    '--image', src2,
  ]);
  assert.equal(posted.images.length, 2);
  assert.equal(posted.images[0].kind, 'png');
  assert.equal(posted.images[0].name, 'before.png');
  assert.equal(posted.images[0].bytes, PNG_BYTES.length);
  assert.equal(posted.images[1].kind, 'jpg');
  assert.equal(posted.images[1].name, 'after.jpg');
  assert.equal(posted.images[1].bytes, JPEG_BYTES.length);

  // Copied into the run's folder, so deleting the source files leaves them intact.
  fs.rmSync(src1);
  fs.rmSync(src2);
  for (const img of posted.images) {
    const stored = path.join(run.dir, 'inbox-images', img.file);
    assert.ok(fs.existsSync(stored), `expected stored image at ${stored}`);
    assert.ok(!img.file.includes('/') && !img.file.includes('..'));
  }

  const dash = await f.dashboard();
  const card = await eventually(async () => {
    const sections = await dash.json('/api/state');
    return sections.flatMap((s) => s.inbox || []).find((c) => c.itemId === posted.id) || null;
  }, 'inbox card with images did not appear in /api/state');

  assert.equal(card.images.length, 2);
  assert.deepEqual(card.images.map((i) => ({ index: i.index, name: i.name, type: i.type, bytes: i.bytes })), [
    { index: 0, name: 'before.png', type: 'image/png', bytes: PNG_BYTES.length },
    { index: 1, name: 'after.jpg', type: 'image/jpeg', bytes: JPEG_BYTES.length },
  ]);
  for (let i = 0; i < 2; i++) {
    const u = new URL(card.images[i].url, dash.url);
    assert.equal(u.pathname, '/api/inbox/image');
    assert.equal(u.searchParams.get('run'), run.id);
    assert.equal(u.searchParams.get('id'), card.id);
    assert.equal(u.searchParams.get('index'), String(i));
  }
});
