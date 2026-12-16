/* Consistent SQLite backup: VACUUM INTO (never copy the live file).
 * Usage (inside the Railway service shell, or locally with DULA_DB_PATH set):
 *   node backup.mjs [dest-path]
 * Default dest: <volume>/backups/dula-strike-YYYYMMDD-HHMMSS.sqlite
 * Download the file from the volume afterwards; test a restore before trusting it.
 */
import { createAccountStore } from './store.mjs';

const store = createAccountStore(process.env);
if (store.kind !== 'sqlite') {
  console.error('Backup needs the sqlite driver (DULA_DB_DRIVER=sqlite).');
  process.exit(1);
}
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const base = (process.env.RAILWAY_VOLUME_MOUNT_PATH || '.').replace(/\/$/, '');
const dest = process.argv[2] || `${base}/backups/dula-strike-${stamp}.sqlite`;
store.backup(dest);
store.close();
console.log(`backup written: ${dest}`);
