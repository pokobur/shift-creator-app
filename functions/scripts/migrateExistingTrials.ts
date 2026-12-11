import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { createInitialTrialDoc } from '../src/_shared/domain/billing.ts';

initializeApp();

const db = getFirestore();
const auth = getAuth();

async function main() {
  const apply = process.argv.includes('--apply');
  const dryRun = !apply;
  const nowMs = Date.now();

  console.log(
    `[migrateExistingTrials] mode=${dryRun ? 'DRY-RUN' : 'APPLY'} project=${process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || '(default)'}`,
  );

  const configRef = db.collection('config').doc('billing');
  const configSnap = await configRef.get();
  if (!configSnap.exists) {
    if (apply) {
      await configRef.set({
        exemptUids: [],
        migrationLaunchedAt: nowMs,
      });
    }
    console.log(
      `${dryRun ? '[dry-run] Would create' : 'Created'} /config/billing with empty exemptUids`,
    );
  } else {
    console.log('/config/billing already exists (exemptUids preserved).');
  }

  let nextPageToken: string | undefined;
  let scanned = 0;
  let skippedExisting = 0;
  let created = 0;

  do {
    const page = await auth.listUsers(1000, nextPageToken);
    for (const user of page.users) {
      scanned += 1;
      const ref = db.collection('facilities').doc(user.uid).collection('billing').doc('status');
      const snap = await ref.get();
      if (snap.exists) {
        skippedExisting += 1;
        continue;
      }
      const docData = createInitialTrialDoc({
        uid: user.uid,
        email: user.email ?? '',
        nowMs,
        migratedExistingAccount: true,
      });
      if (apply) {
        await ref.set(docData);
      }
      created += 1;
      console.log(
        `${dryRun ? '[dry-run] Would initialize' : 'Initialized'} trial for uid=${user.uid} email=${user.email ?? ''} endsAt=${new Date(docData.trialEndsAt).toISOString()}`,
      );
    }
    nextPageToken = page.pageToken;
  } while (nextPageToken);

  console.log(
    `[migrateExistingTrials] done: scanned=${scanned}, skippedExisting=${skippedExisting}, ${dryRun ? 'wouldCreate' : 'created'}=${created}`,
  );
}

main().catch((err) => {
  console.error('[migrateExistingTrials] failed:', err);
  process.exitCode = 1;
});
