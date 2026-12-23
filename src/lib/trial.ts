// Free-trial wording and dates for the Premium screen. Pure functions: no SDK calls, so they are easy to
// test (scripts/test-trial.mjs). The offer itself is an App Store introductory offer, read through
// RevenueCat; nothing here decides who gets it.

export type TrialUnit = 'day' | 'week' | 'month' | 'year';

export type FreeTrial = {
  count: number;
  unit: TrialUnit;
  /** "1 month", "2 weeks" */
  label: string;
};

/** The parts of RevenueCat's introPrice this file needs. */
type IntroPrice = { price: number; periodUnit: string; periodNumberOfUnits: number; cycles: number };

const UNITS: Record<string, TrialUnit> = { DAY: 'day', WEEK: 'week', MONTH: 'month', YEAR: 'year' };

/** The free trial in a product's introductory offer, or null when it has none (or a discount that isn't free). */
export function freeTrialFrom(intro: IntroPrice | null | undefined): FreeTrial | null {
  if (!intro || intro.price !== 0) return null;
  const unit = UNITS[intro.periodUnit];
  const count = intro.periodNumberOfUnits * Math.max(intro.cycles, 1);
  if (!unit || !Number.isInteger(count) || count < 1) return null;
  return { count, unit, label: `${count} ${unit}${count === 1 ? '' : 's'}` };
}

/**
 * When a trial started at `start` ends. Months and years are calendar ones, and a date that doesn't exist
 * becomes the last day of that month (January 30 → February 28), the way the App Store counts them.
 */
export function trialEnd(trial: FreeTrial, start: Date): Date {
  const end = new Date(start);
  if (trial.unit === 'day' || trial.unit === 'week') {
    end.setDate(end.getDate() + trial.count * (trial.unit === 'week' ? 7 : 1));
    return end;
  }
  const day = end.getDate();
  end.setDate(1); // so moving the month can't overflow into the next one
  end.setMonth(end.getMonth() + trial.count * (trial.unit === 'year' ? 12 : 1));
  const lastDay = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
  end.setDate(Math.min(day, lastDay));
  return end;
}

/** The last day we tell people to cancel by: two days before the charge, always clear of Apple's 24 hours. */
export function cancelBy(end: Date): Date {
  const d = new Date(end);
  d.setDate(d.getDate() - 2);
  return d;
}

/** "January 29, 2027". The app's own text is English only, so dates are too. */
export function longDate(date: Date): string {
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}
