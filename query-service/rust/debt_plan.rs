//! Keep this file identical in both services (separate Docker build contexts).
use rust_decimal::Decimal;
use uuid::Uuid;

const EXACT_LIMIT: usize = 16;

pub(crate) struct Payment<'a, T> {
    pub from: &'a T,
    pub to: &'a T,
    pub amount: Decimal,
}

pub(crate) fn plan<T>(
    rows: &[T],
    balance: impl Fn(&T) -> (Uuid, Decimal),
) -> Option<Vec<Payment<'_, T>>> {
    let mut active = Vec::new();
    let mut total = Decimal::ZERO;
    for row in rows {
        let (id, net) = balance(row);
        if !net.is_zero() {
            total += net;
            active.push((id, net, row));
        }
    }
    if !total.is_zero() {
        return None;
    }
    // Query and Command load members in different orders.
    active.sort_unstable_by_key(|&(id, net, _)| (std::cmp::Reverse(net.abs()), id));
    let mut payments = Vec::new();
    if active.len() <= EXACT_LIMIT {
        let nets: Vec<_> = active.iter().map(|entry| entry.1).collect();
        for group in optimal_groups(&nets) {
            settle(group.into_iter().map(|i| active[i]), false, &mut payments);
        }
    } else {
        settle(active, true, &mut payments);
    }
    Some(payments)
}

// A connected component of k members needs at least k-1 transfers and must
// sum to zero. Maximize the number of such components by ordering members
// to maximize zero-sum prefixes. Each cut starts a new independent group.
fn optimal_groups(nets: &[Decimal]) -> Vec<Vec<usize>> {
    let size = 1usize << nets.len();
    let mut sums = vec![Decimal::ZERO; size];
    let mut best = vec![0u8; size];
    let mut last = vec![0usize; size];
    for mask in 1..size {
        let first = mask.trailing_zeros() as usize;
        sums[mask] = sums[mask & (mask - 1)] + nets[first];
        let mut bits = mask;
        last[mask] = first;
        while bits != 0 {
            let i = bits.trailing_zeros() as usize;
            let score = best[mask ^ (1 << i)];
            if score > best[mask] {
                best[mask] = score;
                last[mask] = i;
            }
            bits &= bits - 1;
        }
        best[mask] += u8::from(sums[mask].is_zero());
    }

    let mut groups = Vec::new();
    let mut mask = size - 1;
    while mask != 0 {
        let mut group = Vec::new();
        loop {
            let i = last[mask];
            group.push(i);
            mask ^= 1 << i;
            if sums[mask].is_zero() {
                break;
            }
        }
        groups.push(group);
    }
    groups
}

fn settle<'a, T>(
    group: impl IntoIterator<Item = (Uuid, Decimal, &'a T)>,
    match_pairs: bool,
    payments: &mut Vec<Payment<'a, T>>,
) {
    let mut debts = Vec::new();
    let mut credits = Vec::new();
    for (_, net, row) in group {
        if net < Decimal::ZERO {
            debts.push((row, -net));
        } else {
            credits.push((row, net));
        }
    }
    if match_pairs {
        // Both lists are descending. Reserve equal pairs before splitting
        // any large balance, then settle the remaining rows in one pass.
        let mut j = 0;
        for debt in &mut debts {
            while j < credits.len() && credits[j].1 > debt.1 {
                j += 1;
            }
            if j < credits.len() && credits[j].1 == debt.1 {
                payments.push(Payment {
                    from: debt.0,
                    to: credits[j].0,
                    amount: debt.1,
                });
                debt.1 = Decimal::ZERO;
                credits[j].1 = Decimal::ZERO;
                j += 1;
            }
        }
        debts.retain(|d| !d.1.is_zero());
        credits.retain(|c| !c.1.is_zero());
    }
    let (mut i, mut j) = (0, 0);
    while i < debts.len() && j < credits.len() {
        let amount = debts[i].1.min(credits[j].1);
        payments.push(Payment {
            from: debts[i].0,
            to: credits[j].0,
            amount,
        });
        debts[i].1 -= amount;
        credits[j].1 -= amount;
        i += usize::from(debts[i].1.is_zero());
        j += usize::from(credits[j].1.is_zero());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(nets: &[i64]) -> Vec<(usize, usize, Decimal)> {
        let mut rows: Vec<_> = nets.iter().copied().enumerate().collect();
        let run = |rows: &[(usize, i64)]| {
            let key = |&(id, n): &(usize, i64)| (Uuid::from_u128(id as u128), Decimal::new(n, 2));
            plan(rows, key)
                .unwrap()
                .into_iter()
                .map(|p| (p.from.0, p.to.0, p.amount))
                .collect::<Vec<_>>()
        };
        let payments = run(&rows);
        rows.reverse();
        assert_eq!(payments, run(&rows));
        let mut remaining: Vec<_> = nets.iter().map(|&n| Decimal::new(n, 2)).collect();
        for &(from, to, amount) in &payments {
            assert!(amount > Decimal::ZERO);
            assert!(-remaining[from] >= amount && remaining[to] >= amount);
            remaining[from] += amount;
            remaining[to] -= amount;
        }
        assert!(remaining.iter().all(Decimal::is_zero));
        payments
    }

    #[test]
    fn optimal_for_independent_debts_and_fractional_balances() {
        let output = check(&[-10000, -6000, 7000, 6000, 3000]);
        assert_eq!(output.len(), 3);
        assert!(output.contains(&(1, 3, Decimal::from(60))));
        // No equal pair. The two zero-sum triples are interleaved by size.
        assert_eq!(check(&[-10, -9, 7, 6, 4, 2]).len(), 4);
        assert!(check(&[0, 0]).is_empty());
        assert_eq!(check(&[-1, -1, 1, 1]).len(), 2);
        assert!(plan(&[1], |_| (Uuid::nil(), Decimal::ONE)).is_none());
    }

    #[test]
    fn cutoff_counts_only_nonzero_members_and_fallback_reserves_pairs() {
        let mut nets = vec![-10, -9, 7, 6, 4, 2, 0, 0];
        for n in 20..25 {
            nets.extend([-n, n]);
        }
        assert_eq!(check(&nets).len(), 9);
        // 17 active members. Reserve the 60 pair even though 100 sorts first.
        let mut large = vec![-100, -60, 70, 60, 30];
        for n in 1..=6 {
            large.extend([-n, n]);
        }
        let payments = check(&large);
        assert_eq!(payments.len(), 9);
        assert!(payments.contains(&(1, 3, Decimal::new(60, 2))));
    }
}
