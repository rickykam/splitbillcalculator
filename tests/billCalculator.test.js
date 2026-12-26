import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  toCents,
  fromCents,
  formatMoney,
  formatPortion,
  getEffectiveShare,
  sumPaymentBreakdown,
  allocateByWeightsCents,
  calculateExpenseBreakdown,
  calculateReport,
  getGroupMembers,
  renameUserInShares,
  isUserInExpenses,
} from '../src/utils/billCalculator.js';

/**
 * Helper to verify all fundamental accounting invariants on a report.
 */
function assertReportInvariants(report, expectedTotalCents) {
  let sumPaidCents = 0;
  let sumShareCents = 0;
  let sumNetCents = 0;

  for (const user of report.members) {
    const s = report.statsCents[user];
    assert.ok(s, `Missing statsCents for ${user}`);
    assert.equal(s.net, s.paid - s.share, `net != paid - share for ${user}`);
    sumPaidCents += s.paid;
    sumShareCents += s.share;
    sumNetCents += s.net;
  }

  assert.equal(report.totalSpendingCents, expectedTotalCents, 'totalSpendingCents mismatch');
  assert.equal(sumPaidCents, report.totalSpendingCents, 'sum(paid) !== totalSpending');
  assert.equal(sumShareCents, report.totalSpendingCents, 'sum(share) !== totalSpending');
  assert.equal(sumNetCents, 0, 'sum(net) !== 0');

  // Verify applying all settlement transactions zeroes out every participant's balance
  const afterSettlement = {};
  for (const user of report.members) {
    afterSettlement[user] = report.statsCents[user].net;
  }
  for (const tx of report.tx) {
    assert.ok(tx.amountCents > 0, `Transaction amount must be positive: ${JSON.stringify(tx)}`);
    assert.equal(
      tx.amount,
      (tx.amountCents / 100).toFixed(2),
      `Formatted amount mismatch: ${tx.amount} vs ${tx.amountCents}`
    );
    afterSettlement[tx.from] += tx.amountCents;
    afterSettlement[tx.to] -= tx.amountCents;
  }
  for (const [user, bal] of Object.entries(afterSettlement)) {
    assert.equal(bal, 0, `Balance for ${user} after settlement should be 0, got ${bal} cents`);
  }
}

describe('a) Sum & Precision Correctness', () => {
  it('handles IEEE 754 floating-point traps cleanly', () => {
    assert.equal(toCents(0.1 + 0.2), 30);
    assert.equal(toCents(1.005), 101);
    assert.equal(toCents('19.99'), 1999);
    assert.equal(toCents(''), 0);
    assert.equal(toCents(null), 0);
    assert.equal(toCents(undefined), 0);
    assert.equal(formatMoney(0.1 + 0.2), '0.30');

    const summed = sumPaymentBreakdown({ A: '0.1', B: '0.2', C: '19.99', D: '' });
    assert.equal(summed.totalCents, 2029);
    assert.equal(summed.total, 20.29);
    assert.deepEqual(summed.finalPaidBy, { A: 0.1, B: 0.2, C: 19.99 });
  });

  it('splits $100.00 equally among 3 people with exact cent sum', () => {
    const expenses = [
      {
        id: 1,
        title: 'Dinner',
        total: 100,
        paidBy: { Alice: 100 },
        splitAmong: ['Alice', 'Bob', 'Carol'],
        splitShares: { Alice: 1, Bob: 1, Carol: 1 },
      },
    ];

    const report = calculateReport(['Alice', 'Bob', 'Carol'], expenses);
    assertReportInvariants(report, 10000);
    assert.deepEqual(
      {
        Alice: report.statsCents.Alice.share,
        Bob: report.statsCents.Bob.share,
        Carol: report.statsCents.Carol.share,
      },
      { Alice: 3334, Bob: 3333, Carol: 3333 }
    );
    assert.equal(report.tx.length, 2);
  });

  it('splits $0.01 among 3 people without losing or inventing cents', () => {
    const alloc = allocateByWeightsCents(1, ['A', 'B', 'C'], { A: 1, B: 1, C: 1 });
    assert.equal(alloc.A + alloc.B + alloc.C, 1);
    assert.deepEqual(alloc, { A: 1, B: 0, C: 0 });
  });

  it('splits $100.00 among 7 people with exact cent sum', () => {
    const people = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'];
    const alloc = allocateByWeightsCents(10000, people, {});
    const sum = Object.values(alloc).reduce((a, b) => a + b, 0);
    assert.equal(sum, 10000);
    // 10000 / 7 = 1428.5714... -> 4 people get 1429, 3 people get 1428
    const values = Object.values(alloc);
    assert.equal(values.filter((v) => v === 1429).length, 4);
    assert.equal(values.filter((v) => v === 1428).length, 3);
  });

  it('calculates multi-payer expense sum accurately', () => {
    const expenses = [
      {
        id: 1,
        title: 'Groceries',
        total: 0.3,
        paidBy: { Alice: 0.1, Bob: 0.2 },
        splitAmong: ['Alice', 'Bob', 'Carol'],
      },
      {
        id: 2,
        title: 'Hotpot',
        total: 158.75,
        paidBy: { Alice: 50.25, Carol: 108.5 },
        splitAmong: ['Alice', 'Bob', 'Carol'],
      },
    ];

    const report = calculateReport(['Alice', 'Bob', 'Carol'], expenses, { Alice: '0412345678' });
    assertReportInvariants(report, 30 + 15875);
    assert.equal(report.stats.Alice.paid, 50.35);
    assert.equal(report.stats.Bob.paid, 0.2);
    assert.equal(report.stats.Carol.paid, 108.5);
  });

  it('preserves exact sum even when malformed expense has duplicate names in splitAmong', () => {
    const alloc = allocateByWeightsCents(10000, ['Alice', 'Bob', 'Alice'], { Alice: 1, Bob: 1 });
    assert.deepEqual(alloc, { Alice: 5000, Bob: 5000 });
  });
});

describe('b) Weighted Calculation Accuracy (加權計算準確性)', () => {
  it('allocates exact integer ratios accurately (2:3:5)', () => {
    const expenses = [
      {
        id: 1,
        title: 'Seafood Dinner',
        total: 100,
        paidBy: { Alice: 100 },
        splitAmong: ['Alice', 'Bob', 'Carol'],
        splitShares: { Alice: 2, Bob: 3, Carol: 5 },
      },
    ];

    const report = calculateReport(['Alice', 'Bob', 'Carol'], expenses);
    assertReportInvariants(report, 10000);
    assert.equal(report.stats.Alice.share, 20.0);
    assert.equal(report.stats.Bob.share, 30.0);
    assert.equal(report.stats.Carol.share, 50.0);
    assert.equal(report.stats.Alice.net, 80.0);
    assert.equal(report.stats.Bob.net, -30.0);
    assert.equal(report.stats.Carol.net, -50.0);
  });

  it('handles indivisible weighted split (1:2 on $100.00) with largest remainder', () => {
    const expenses = [
      {
        id: 1,
        title: 'Room',
        total: 100,
        paidBy: { Alice: 100 },
        splitAmong: ['Alice', 'Bob'],
        splitShares: { Alice: 1, Bob: 2 },
      },
    ];

    const report = calculateReport(['Alice', 'Bob'], expenses);
    assertReportInvariants(report, 10000);
    // Exact: Alice = 33.333..., Bob = 66.666... -> remainder 0.666 > 0.333 so Bob gets the extra cent
    assert.equal(report.stats.Alice.share, 33.33);
    assert.equal(report.stats.Bob.share, 66.67);
    assert.deepEqual(report.tx.map((t) => ({ from: t.from, to: t.to, amount: t.amount })), [
      { from: 'Bob', to: 'Alice', amount: '66.67' },
    ]);
  });

  it('handles complex weighted split (1:2:3 on $100.00)', () => {
    const expenses = [
      {
        id: 1,
        title: 'BBQ',
        total: 100,
        paidBy: { Carol: 100 },
        splitAmong: ['Alice', 'Bob', 'Carol'],
        splitShares: { Alice: 1, Bob: 2, Carol: 3 },
      },
    ];

    const report = calculateReport(['Alice', 'Bob', 'Carol'], expenses);
    assertReportInvariants(report, 10000);
    // Exact: 1/6 = 16.6666..., 2/6 = 33.3333..., 3/6 = 50.00
    assert.equal(report.stats.Alice.share, 16.67);
    assert.equal(report.stats.Bob.share, 33.33);
    assert.equal(report.stats.Carol.share, 50.0);
  });

  it('handles weighted split (1:2:4 on $10.00) within < 1 cent of exact math', () => {
    const weights = { A: 1, B: 2, C: 4 };
    const totalCents = 1000;
    const alloc = allocateByWeightsCents(totalCents, ['A', 'B', 'C'], weights);

    assert.equal(alloc.A + alloc.B + alloc.C, totalCents);
    // Exact: A = 142.857..., B = 285.714..., C = 571.428... -> A gets +1, B gets +1, C gets +0
    assert.deepEqual(alloc, { A: 143, B: 286, C: 571 });

    for (const u of ['A', 'B', 'C']) {
      const exact = (totalCents * weights[u]) / 7;
      assert.ok(Math.abs(alloc[u] - exact) < 1, `Deviation >= 1 cent for ${u}`);
    }
  });

  it('supports decimal weights accurately (e.g. 0.5, 1.5, 2 and 0.1, 0.2)', () => {
    const alloc1 = allocateByWeightsCents(10000, ['Kid', 'Teen', 'Adult'], {
      Kid: 0.5,
      Teen: 1.5,
      Adult: 2,
    });
    assert.deepEqual(alloc1, { Kid: 1250, Teen: 3750, Adult: 5000 });

    const alloc2 = allocateByWeightsCents(10000, ['A', 'B'], { A: 0.1, B: 0.2 });
    assert.deepEqual(alloc2, { A: 3333, B: 6667 });
  });

  it('defaults missing or invalid weights to 1 safely', () => {
    assert.equal(getEffectiveShare(undefined, 'A'), 1);
    assert.equal(getEffectiveShare({}, 'A'), 1);
    assert.equal(getEffectiveShare({ A: 0 }, 'A'), 1);
    assert.equal(getEffectiveShare({ A: -2 }, 'A'), 1);
    assert.equal(getEffectiveShare({ A: NaN }, 'A'), 1);
    assert.equal(getEffectiveShare({ A: 3 }, 'A'), 3);
  });

  it('computes multi-expense trip mixing weighted, equal, partial-group, and multi-payer items', () => {
    const members = ['Alice', 'Bob', 'Carol', 'Dave'];
    const expenses = [
      {
        id: 1,
        title: 'Airbnb',
        total: 400,
        paidBy: { Alice: 250, Bob: 150 },
        splitAmong: ['Alice', 'Bob', 'Carol', 'Dave'],
        splitShares: { Alice: 2, Bob: 1, Carol: 1, Dave: 2 }, // total 6
      },
      {
        id: 2,
        title: 'Taxi (Carol & Dave only)',
        total: 35.5,
        paidBy: { Dave: 35.5 },
        splitAmong: ['Carol', 'Dave'],
        splitShares: { Carol: 1, Dave: 2 }, // total 3
      },
      {
        id: 3,
        title: 'Coffee',
        total: 21.0,
        paidBy: { Carol: 21.0 },
        splitAmong: ['Alice', 'Bob', 'Carol'], // Bob didn't get double
        splitShares: { Alice: 1, Bob: 1, Carol: 1 },
      },
    ];

    const report = calculateReport(members, expenses);
    assertReportInvariants(report, 40000 + 3550 + 2100);

    // Check individual expense breakdown sums
    for (const exp of expenses) {
      const b = calculateExpenseBreakdown(exp);
      const shareSum = Object.values(b.shareByCents).reduce((s, v) => s + v, 0);
      assert.equal(shareSum, b.totalCents, `Share sum mismatch for ${exp.title}`);
    }

    // Verify Dave's share excludes Coffee:
    // Airbnb: 40000 * 2 / 6 = 13333.33 -> 13333 (Alice & Dave tie at .33, Alice index 0 gets +1 -> 13334, Bob .67 -> 6667, Carol .67 -> 6667, Dave 13333? wait let's check sum: 13333+6667+6667+13333 = 40000!)
    // Actually Bob & Carol both have remainder .6667 so they get +1 each (6667+6667=13334), Alice & Dave get 13333 each (sum = 40000)!
    // Taxi: 3550 * 2 / 3 = 2366.67 -> 2367, Carol = 1183
    // Coffee: 0
    assert.equal(report.statsCents.Alice.share, 13333 + 700);
    assert.equal(report.statsCents.Bob.share, 6667 + 700);
    assert.equal(report.statsCents.Carol.share, 6667 + 1183 + 700);
    assert.equal(report.statsCents.Dave.share, 13333 + 2367);

    // Verify weighted portions aggregation & per-expense breakdown metadata
    assert.equal(report.hasWeightedExpenses, true);
    assert.equal(report.stats.Alice.portions, 3); // 2 + 0 + 1
    assert.equal(report.stats.Bob.portions, 2);   // 1 + 0 + 1
    assert.equal(report.stats.Carol.portions, 3); // 1 + 1 + 1
    assert.equal(report.stats.Dave.portions, 4);  // 2 + 2 + 0

    assert.equal(report.expenseBreakdowns.length, 3);
    assert.equal(report.expenseBreakdowns[0].totalPortions, 6);
    assert.equal(report.expenseBreakdowns[0].isWeighted, true);
    assert.equal(report.expenseBreakdowns[1].totalPortions, 3);
    assert.equal(report.expenseBreakdowns[1].isWeighted, true);
    assert.equal(report.expenseBreakdowns[2].totalPortions, 3);
    assert.equal(report.expenseBreakdowns[2].isWeighted, false);

    assert.equal(formatPortion(2), '2');
    assert.equal(formatPortion(1.5), '1.5');
    assert.equal(formatPortion(0.1 + 0.2), '0.3');
    assert.equal(formatPortion(0), '0');
  });

  it('preserves user weights when renaming a member', () => {
    const shares = { Alice: 3, Bob: 1, Carol: 2 };
    const renamed = renameUserInShares(shares, 'Alice', 'Alicia');
    assert.deepEqual(renamed, { Alicia: 3, Bob: 1, Carol: 2 });
    assert.equal(Object.prototype.hasOwnProperty.call(renamed, 'Alice'), false);
  });

  it('runs 200 randomized multi-expense weighted scenarios and verifies every invariant', () => {
    // Deterministic LCG PRNG so tests are 100% reproducible
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const randInt = (min, max) => min + Math.floor(rand() * (max - min + 1));

    for (let trial = 0; trial < 200; trial++) {
      const memberCount = randInt(2, 8);
      const members = Array.from({ length: memberCount }, (_, idx) => `User${idx + 1}`);
      const expenseCount = randInt(1, 10);
      const expenses = [];
      let expectedTotalCents = 0;

      for (let eIdx = 0; eIdx < expenseCount; eIdx++) {
        // Pick 1..3 payers
        const payerCount = randInt(1, Math.min(3, memberCount));
        const paidBy = {};
        let expTotalCents = 0;
        for (let p = 0; p < payerCount; p++) {
          const payer = members[randInt(0, memberCount - 1)];
          const cents = randInt(1, 50000);
          paidBy[payer] = fromCents(toCents(paidBy[payer] || 0) + cents);
          expTotalCents += cents;
        }
        expectedTotalCents += expTotalCents;

        // Pick non-empty subset of splitters with weights 1..5
        const splitAmong = members.filter(() => rand() > 0.3);
        if (splitAmong.length === 0) splitAmong.push(members[randInt(0, memberCount - 1)]);
        const splitShares = {};
        let totalWeight = 0;
        for (const u of splitAmong) {
          const w = randInt(1, 5);
          splitShares[u] = w;
          totalWeight += w;
        }

        // Verify single-expense allocation is exact AND within < 1 cent of ideal share
        const alloc = allocateByWeightsCents(expTotalCents, splitAmong, splitShares);
        const allocSum = Object.values(alloc).reduce((s, v) => s + v, 0);
        assert.equal(allocSum, expTotalCents, `Trial ${trial} expense ${eIdx}: allocation sum mismatch`);
        for (const u of splitAmong) {
          const exact = (expTotalCents * splitShares[u]) / totalWeight;
          assert.ok(
            Math.abs(alloc[u] - exact) < 1,
            `Trial ${trial} expense ${eIdx} user ${u}: allocated ${alloc[u]} vs exact ${exact}`
          );
        }

        expenses.push({
          id: eIdx + 1,
          title: `Item ${eIdx + 1}`,
          total: fromCents(expTotalCents),
          paidBy,
          splitAmong,
          splitShares,
        });
      }

      const report = calculateReport(members, expenses);
      assertReportInvariants(report, expectedTotalCents);
    }
  });
});

describe('Activity Participants Helpers', () => {
  it('keeps participant lists isolated per activity', () => {
    const allUsers = ['Alice', 'Bob', 'Carol', 'Dave'];
    const tripA = { id: 1, title: 'Lunch', members: ['Alice', 'Bob'] };
    const tripB = { id: 2, title: 'Dinner', members: ['Carol', 'Dave'] };

    assert.deepEqual(getGroupMembers(tripA, allUsers, []), ['Alice', 'Bob']);
    assert.deepEqual(getGroupMembers(tripB, allUsers, []), ['Carol', 'Dave']);

    // Report for tripA only contains Alice and Bob
    const reportA = calculateReport(
      getGroupMembers(tripA, allUsers, []),
      [{ id: 1, total: 50, paidBy: { Alice: 50 }, splitAmong: ['Alice', 'Bob'] }]
    );
    assert.deepEqual(reportA.members, ['Alice', 'Bob']);
    assert.equal(reportA.stats.Carol, undefined);
    assert.equal(reportA.stats.Dave, undefined);
  });

  it('maintains backward compatibility for legacy groups without a members field', () => {
    const legacyGroup = { id: 1, title: 'Old Trip', date: '2025-01-01' };
    const members = getGroupMembers(legacyGroup, ['Alice', 'Bob'], []);
    assert.deepEqual(members, ['Alice', 'Bob']);
  });

  it('always includes users referenced in group expenses even if omitted from members list', () => {
    const group = { id: 1, title: 'Trip', members: ['Alice'] };
    const expenses = [{ id: 1, total: 60, paidBy: { Bob: 60 }, splitAmong: ['Alice', 'Carol'] }];
    assert.deepEqual(getGroupMembers(group, ['Alice', 'Bob', 'Carol'], expenses), [
      'Alice',
      'Bob',
      'Carol',
    ]);
  });

  it('detects whether a user is referenced in any expense', () => {
    const expenses = [{ id: 1, total: 20, paidBy: { Alice: 20 }, splitAmong: ['Alice', 'Bob'] }];
    assert.equal(isUserInExpenses('Alice', expenses), true);
    assert.equal(isUserInExpenses('Bob', expenses), true);
    assert.equal(isUserInExpenses('Carol', expenses), false);
  });
});
