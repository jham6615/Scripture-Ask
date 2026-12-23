// node scripts/test-trial.mjs — checks the free-trial dates and wording in src/lib/trial.ts.
import assert from 'node:assert/strict';
import { cancelBy, freeTrialFrom, longDate, trialEnd } from '../src/lib/trial.ts';

const intro = (o = {}) => ({ price: 0, periodUnit: 'MONTH', periodNumberOfUnits: 1, cycles: 1, ...o });
const month = freeTrialFrom(intro());
assert.equal(month.label, '1 month');
assert.equal(freeTrialFrom(intro({ periodUnit: 'WEEK', periodNumberOfUnits: 2 })).label, '2 weeks');
assert.equal(freeTrialFrom(intro({ cycles: 0 })).label, '1 month');
assert.equal(freeTrialFrom(intro({ price: 0.99 })), null, 'a paid introductory price is not a free trial');
assert.equal(freeTrialFrom(null), null);
assert.equal(freeTrialFrom(intro({ periodUnit: 'CENTURY' })), null);

const end = (y, m, d, t = month) => longDate(trialEnd(t, new Date(y, m - 1, d, 13)));
assert.equal(end(2026, 12, 29), 'January 29, 2027');
assert.equal(end(2027, 1, 29), 'February 28, 2027');
assert.equal(end(2027, 1, 30), 'February 28, 2027');
assert.equal(end(2027, 1, 31), 'February 28, 2027');
assert.equal(end(2028, 1, 31), 'February 29, 2028');
assert.equal(end(2027, 3, 31), 'April 30, 2027');
assert.equal(end(2026, 12, 31), 'January 31, 2027');
assert.equal(end(2027, 1, 1, { count: 2, unit: 'week' }), 'January 15, 2027');
assert.equal(longDate(cancelBy(new Date(2027, 2, 1, 13))), 'February 27, 2027');
console.log('trial: all checks passed');
