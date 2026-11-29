/**
 * `/settings` 系统设置。
 */

import { getProfile } from '@/lib/queries/profile';
import { listPendingFileDeletionRetries } from '@/lib/services/fileDeletionRetry';
import { SettingsBody } from '@/components/settings/SettingsBody';

export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  const profile = await getProfile();
  const pendingFileDeletions = await listPendingFileDeletionRetries();

  return (
    <SettingsBody
      profile={{
        targetBandOverall: profile.targetBandOverall,
        targetBandListen: profile.targetBandListen,
        targetBandRead: profile.targetBandRead,
        targetBandWrite: profile.targetBandWrite,
        targetBandSpeak: profile.targetBandSpeak,
        dailyMinutes: profile.dailyMinutes,
        weeklyReviewDow: profile.weeklyReviewDow,
        timezone: profile.timezone,
        examDate: profile.examDate,
        aiEnabled: profile.aiEnabled,
        lastExportedAt: profile.lastExportedAt ? profile.lastExportedAt.toISOString() : null,
      }}
      pendingFileDeletions={pendingFileDeletions.map((retry) => ({
        ...retry,
        updatedAt: retry.updatedAt.toISOString(),
      }))}
    />
  );
}
