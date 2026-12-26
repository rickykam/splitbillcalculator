/**
 * Pure calculation utilities for Split Bill Calculator.
 * All monetary arithmetic is performed in integer cents to guarantee
 * exact sums and eliminate IEEE 754 floating-point drift.
 */

/**
 * Convert a dollar amount (number or numeric string) into integer cents.
 */
export function toCents(amount) {
  if (amount === null || amount === undefined || amount === '') return 0;
  const num = typeof amount === 'string' ? parseFloat(amount) : amount;
  if (!Number.isFinite(num)) return 0;
  const sign = num < 0 ? -1 : 1;
  const cents = sign * Math.round((Math.abs(num) + Number.EPSILON) * 100);
  return Object.is(cents, -0) ? 0 : cents;
}

/**
 * Convert integer cents back to a dollar number rounded to 2 decimals.
 */
export function fromCents(cents) {
  if (!Number.isFinite(cents) || cents === 0) return 0;
  return cents / 100;
}

/**
 * Format a dollar amount consistently to 2 decimal places.
 */
export function formatMoney(amount) {
  return fromCents(toCents(amount)).toFixed(2);
}

/**
 * Get the effective positive weight/share for a user.
 * Defaults to 1 if missing or invalid.
 */
export function getEffectiveShare(splitShares, user) {
  if (!splitShares || !Object.prototype.hasOwnProperty.call(splitShares, user)) {
    return 1;
  }
  const raw = Number(splitShares[user]);
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

/**
 * Sum a paymentBreakdown map using integer cents.
 * Returns normalized finalPaidBy (in dollars), totalCents, and total (in dollars).
 */
export function sumPaymentBreakdown(paymentBreakdown = {}) {
  const finalPaidBy = {};
  let totalCents = 0;

  Object.entries(paymentBreakdown).forEach(([user, amount]) => {
    const cents = toCents(amount);
    if (cents > 0) {
      finalPaidBy[user] = fromCents(cents);
      totalCents += cents;
    }
  });

  return {
    finalPaidBy,
    totalCents,
    total: fromCents(totalCents),
  };
}

/**
 * Allocate totalCents among participants proportionally by weights
 * using the Largest Remainder Method (Hamilton method).
 *
 * Guarantees:
 * - sum(allocations) === totalCents (exact to the cent)
 * - Every participant's share is within < 1 cent of their exact mathematical share
 * - Deterministic tie-breaking (higher remainder, then higher weight, then original index)
 */
export function allocateByWeightsCents(totalCents, participants = [], splitShares = {}) {
  const uniqueParticipants = [];
  const seen = new Set();
  for (const p of participants) {
    if (!seen.has(p)) {
      seen.add(p);
      uniqueParticipants.push(p);
    }
  }

  if (uniqueParticipants.length === 0) return {};

  const safeTotalCents = Math.round(totalCents);
  const weights = uniqueParticipants.map((u) => getEffectiveShare(splitShares, u));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);

  if (totalWeight <= 0 || safeTotalCents === 0) {
    return uniqueParticipants.reduce((acc, u) => {
      acc[u] = 0;
      return acc;
    }, {});
  }

  const sign = safeTotalCents < 0 ? -1 : 1;
  const absTotal = Math.abs(safeTotalCents);

  const items = uniqueParticipants.map((user, index) => {
    const weight = weights[index];
    const raw = (absTotal * weight) / totalWeight;
    const rounded = Math.round(raw);
    const exact = Math.abs(raw - rounded) < 1e-9 ? rounded : raw;
    const floor = Math.floor(exact);
    return {
      user,
      index,
      weight,
      cents: floor,
      remainder: exact - floor,
    };
  });

  const allocatedSum = items.reduce((sum, item) => sum + item.cents, 0);
  let leftover = absTotal - allocatedSum;

  if (leftover > 0) {
    const byRemainderDesc = [...items].sort((a, b) => {
      if (Math.abs(b.remainder - a.remainder) > 1e-12) {
        return b.remainder - a.remainder;
      }
      if (b.weight !== a.weight) {
        return b.weight - a.weight;
      }
      return a.index - b.index;
    });
    for (let i = 0; i < leftover; i++) {
      byRemainderDesc[i % byRemainderDesc.length].cents += 1;
    }
  } else if (leftover < 0) {
    const byRemainderAsc = [...items].sort((a, b) => {
      if (Math.abs(a.remainder - b.remainder) > 1e-12) {
        return a.remainder - b.remainder;
      }
      if (a.weight !== b.weight) {
        return a.weight - b.weight;
      }
      return b.index - a.index;
    });
    let remaining = -leftover;
    let idx = 0;
    while (remaining > 0) {
      const target = byRemainderAsc[idx % byRemainderAsc.length];
      if (target.cents > 0) {
        target.cents -= 1;
        remaining -= 1;
      }
      idx += 1;
    }
  }

  const result = {};
  for (const item of items) {
    result[item.user] = sign * item.cents;
    if (Object.is(result[item.user], -0)) result[item.user] = 0;
  }
  return result;
}

/**
 * Format a numeric portion/weight without floating-point noise or trailing zeros.
 */
export function formatPortion(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return '0';
  return Number(num.toFixed(4)).toString();
}

/**
 * Calculate the exact cent breakdown for a single expense.
 */
export function calculateExpenseBreakdown(expense) {
  const paidByCents = {};
  let paidTotalCents = 0;

  Object.entries(expense.paidBy || {}).forEach(([user, amt]) => {
    const cents = toCents(amt);
    if (cents > 0) {
      paidByCents[user] = (paidByCents[user] || 0) + cents;
      paidTotalCents += cents;
    }
  });

  const totalCents = paidTotalCents > 0 ? paidTotalCents : toCents(expense.total);
  const splitAmong = expense.splitAmong || [];
  const splitShares = expense.splitShares || {};
  const shareByCents = allocateByWeightsCents(totalCents, splitAmong, splitShares);

  const weights = {};
  let totalPortions = 0;
  let isWeighted = false;
  Object.keys(shareByCents).forEach((user) => {
    const w = getEffectiveShare(splitShares, user);
    weights[user] = w;
    totalPortions += w;
    if (w !== 1) isWeighted = true;
  });

  return {
    totalCents,
    total: fromCents(totalCents),
    paidByCents,
    shareByCents,
    weights,
    totalPortions: Number(totalPortions.toFixed(4)),
    isWeighted,
  };
}

/**
 * Resolve the participant list for a group.
 * Supports backward compatibility for legacy groups without a `members` field,
 * and ensures anyone referenced in the group's expenses is always included.
 */
export function getGroupMembers(group, allUsers = [], groupExpenses = []) {
  const seen = new Set();
  const members = [];

  const add = (user) => {
    if (user && !seen.has(user)) {
      seen.add(user);
      members.push(user);
    }
  };

  if (group && Array.isArray(group.members)) {
    group.members.forEach(add);
  } else {
    allUsers.forEach(add);
  }

  groupExpenses.forEach((expense) => {
    Object.entries(expense.paidBy || {}).forEach(([u, amt]) => {
      if (toCents(amt) > 0) add(u);
    });
    (expense.splitAmong || []).forEach(add);
  });

  return members;
}

/**
 * Calculate the full settlement report for an activity.
 *
 * Guarantees:
 * - sum(stats[u].paid) === totalSpending (exact to the cent)
 * - sum(stats[u].share) === totalSpending (exact to the cent)
 * - sum(stats[u].net) === 0 (exact to the cent)
 * - Applying all transactions in `tx` brings every participant's balance to 0.00
 */
export function calculateReport(members = [], groupExpenses = [], payIds = {}) {
  const effectiveMembers = getGroupMembers({ members }, [], groupExpenses);
  const statsCents = {};
  const portionsByUser = {};
  effectiveMembers.forEach((u) => {
    statsCents[u] = { paid: 0, share: 0, net: 0 };
    portionsByUser[u] = 0;
  });

  let totalSpendingCents = 0;
  let hasWeightedExpenses = false;
  const expenseBreakdowns = [];

  groupExpenses.forEach((expense) => {
    const {
      totalCents,
      paidByCents,
      shareByCents,
      weights,
      totalPortions,
      isWeighted,
    } = calculateExpenseBreakdown(expense);
    totalSpendingCents += totalCents;
    if (isWeighted) hasWeightedExpenses = true;

    const participants = Object.keys(shareByCents).map((u) => ({
      user: u,
      weight: weights[u],
      shareCents: shareByCents[u],
      share: fromCents(shareByCents[u]),
    }));

    expenseBreakdowns.push({
      id: expense.id,
      title: expense.title || '',
      totalCents,
      total: fromCents(totalCents),
      totalPortions,
      isWeighted,
      participants,
    });

    Object.entries(shareByCents).forEach(([u, shareCents]) => {
      if (!statsCents[u]) statsCents[u] = { paid: 0, share: 0, net: 0 };
      if (portionsByUser[u] === undefined) portionsByUser[u] = 0;
      statsCents[u].share += shareCents;
      statsCents[u].net -= shareCents;
      portionsByUser[u] += weights[u];
    });

    Object.entries(paidByCents).forEach(([u, paidCents]) => {
      if (!statsCents[u]) statsCents[u] = { paid: 0, share: 0, net: 0 };
      if (portionsByUser[u] === undefined) portionsByUser[u] = 0;
      statsCents[u].paid += paidCents;
      statsCents[u].net += paidCents;
    });
  });

  const stats = {};
  Object.entries(statsCents).forEach(([u, s]) => {
    stats[u] = {
      paid: fromCents(s.paid),
      share: fromCents(s.share),
      net: fromCents(s.net),
      portions: Number((portionsByUser[u] || 0).toFixed(4)),
    };
  });

  const debtors = [];
  const creditors = [];
  Object.entries(statsCents).forEach(([u, s]) => {
    if (s.net < 0) debtors.push({ user: u, val: s.net });
    if (s.net > 0) creditors.push({ user: u, val: s.net });
  });

  debtors.sort((a, b) => a.val - b.val || a.user.localeCompare(b.user));
  creditors.sort((a, b) => b.val - a.val || a.user.localeCompare(b.user));

  const tx = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amtCents = Math.min(Math.abs(debtors[i].val), creditors[j].val);
    if (amtCents > 0) {
      tx.push({
        from: debtors[i].user,
        to: creditors[j].user,
        amountCents: amtCents,
        amount: fromCents(amtCents).toFixed(2),
        payId: payIds[creditors[j].user],
      });
    }
    debtors[i].val += amtCents;
    creditors[j].val -= amtCents;
    if (debtors[i].val === 0) i++;
    if (creditors[j].val === 0) j++;
  }

  return {
    members: effectiveMembers,
    stats,
    statsCents,
    tx,
    totalSpendingCents,
    totalSpending: fromCents(totalSpendingCents),
    hasWeightedExpenses,
    expenseBreakdowns,
  };
}

/**
 * Rename a user key inside a splitShares object without losing their weight.
 */
export function renameUserInShares(splitShares, oldName, newName) {
  if (!splitShares) return {};
  const next = {};
  Object.entries(splitShares).forEach(([k, v]) => {
    next[k === oldName ? newName : k] = v;
  });
  return next;
}

/**
 * Check whether a user is involved in any of the given expenses
 * (either paid > 0 or listed in splitAmong).
 */
export function isUserInExpenses(user, expenses = []) {
  return expenses.some(
    (e) =>
      toCents(e.paidBy && e.paidBy[user]) > 0 ||
      (Array.isArray(e.splitAmong) && e.splitAmong.includes(user))
  );
}
