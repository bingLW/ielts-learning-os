import { describe, expect, it } from 'vitest';
import { updateProfileSchema } from '../settings';

const validProfile = {
  targetBandOverall: 7,
  weeklyReviewDow: 0,
};

describe('updateProfileSchema legacy dailyMinutes compatibility', () => {
  it.each([0, 1, 15, 240, 270, 300, 600])('accepts %i minutes within the current legal range', (dailyMinutes) => {
    const result = updateProfileSchema.safeParse({ ...validProfile, dailyMinutes });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.dailyMinutes).toBe(dailyMinutes);
  });

  it.each([-1, 601, 15.5])('rejects %s minutes', (dailyMinutes) => {
    expect(updateProfileSchema.safeParse({ ...validProfile, dailyMinutes }).success).toBe(false);
  });

  it('keeps the v2.0 compatibility field required', () => {
    expect(updateProfileSchema.safeParse(validProfile).success).toBe(false);
  });

  it('still coerces integer form values from the settings UI', () => {
    const result = updateProfileSchema.safeParse({ ...validProfile, dailyMinutes: '15' });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.dailyMinutes).toBe(15);
  });
});
