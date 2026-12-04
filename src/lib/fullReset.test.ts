import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRIZZLE_TABLES_IN_DELETE_ORDER,
  SUPABASE_TABLES_IN_DELETE_ORDER,
  executeFullReset,
} from '../server/fullResetService.ts';

test('Full reset service refuses execution without explicit confirmation and verified backup', async () => {
  await assert.rejects(
    () => executeFullReset({ confirmed: false, backupVerified: true }),
    /explicit confirmation/i
  );
  await assert.rejects(
    () => executeFullReset({ confirmed: true, backupVerified: false }),
    /verified backup/i
  );
});

test('Full reset deletion order deletes child tables before parent tables', () => {
  const drizzleIdx = (t: (typeof DRIZZLE_TABLES_IN_DELETE_ORDER)[number]) =>
    DRIZZLE_TABLES_IN_DELETE_ORDER.indexOf(t);
  assert.ok(drizzleIdx('room_participants') < drizzleIdx('watch_rooms'));
  assert.ok(drizzleIdx('watch_rooms') < drizzleIdx('movies'));
  assert.ok(drizzleIdx('movies') < drizzleIdx('users'));
  assert.ok(drizzleIdx('google_accounts') < drizzleIdx('users'));
  assert.ok(drizzleIdx('discord_accounts') < drizzleIdx('users'));

  const sbIdx = (t: (typeof SUPABASE_TABLES_IN_DELETE_ORDER)[number]) =>
    SUPABASE_TABLES_IN_DELETE_ORDER.indexOf(t);
  assert.ok(sbIdx('wp_watch_rooms') < sbIdx('wp_users'));
  assert.ok(sbIdx('wp_published_movies') < sbIdx('wp_users'));
  assert.ok(sbIdx('wp_google_accounts') < sbIdx('wp_users'));
  assert.ok(sbIdx('wp_discord_accounts') < sbIdx('wp_users'));
});
