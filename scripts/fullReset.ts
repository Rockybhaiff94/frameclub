import 'dotenv/config';
import {
  createAndVerifyBackup,
  executeFullReset,
  runFullResetDryRun,
} from '../src/server/fullResetService.ts';

async function main() {
  const args = new Set(process.argv.slice(2));
  const isExecute = args.has('--execute');
  const isConfirmed = args.has('--confirm-full-reset');
  const backupArg = process.argv.find((a) => a.startsWith('--backup-out='));
  const backupPath = backupArg
    ? backupArg.slice('--backup-out='.length)
    : `../frameclub-backup-${Date.now()}.json`;

  const report = await runFullResetDryRun();
  console.log('=== FRAME CLUB RESET DRY-RUN REPORT ===');
  console.log(JSON.stringify(report, null, 2));

  if (!isExecute) {
    console.log('\nDry run complete. No records were deleted.');
    return;
  }

  if (!isConfirmed) {
    console.error('Refusing --execute without --confirm-full-reset.');
    process.exit(1);
  }

  const backup = await createAndVerifyBackup(backupPath);
  console.log('Backup verified:', backup);

  const result = await executeFullReset({
    confirmed: true,
    backupVerified: backup.ok,
  });
  console.log('Full reset completed:', JSON.stringify(result, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Full reset script error:', err);
    process.exit(1);
  });
