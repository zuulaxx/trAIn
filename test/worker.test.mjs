import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchDue, DISPATCH_CRON } from '../worker/index.mjs';

test('Worker : mise à jour du réseau lancée à 5h18 heure de Paris, été comme hiver', () => {
  // hiver (UTC+1) : 4h18 UTC = 5h18 à Paris ; 3h18 UTC = 4h18, ignoré
  assert.equal(dispatchDue(DISPATCH_CRON, new Date('2026-12-06T04:18:00Z')), true);
  assert.equal(dispatchDue(DISPATCH_CRON, new Date('2026-12-06T03:18:00Z')), false);
  // été (UTC+2) : 3h18 UTC = 5h18 à Paris ; 4h18 UTC = 6h18, ignoré
  assert.equal(dispatchDue(DISPATCH_CRON, new Date('2026-07-06T03:18:00Z')), true);
  assert.equal(dispatchDue(DISPATCH_CRON, new Date('2026-07-06T04:18:00Z')), false);
  // le cron de maintien en éveil ne lance jamais la mise à jour
  assert.equal(dispatchDue('*/10 * * * *', new Date('2026-12-06T04:20:00Z')), false);
});

test('Worker : le cron de wrangler.toml est celui que le Worker attend', async () => {
  const { readFile } = await import('node:fs/promises');
  const toml = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.ok(toml.includes(`"${DISPATCH_CRON}"`), 'cron absent de wrangler.toml');
});
