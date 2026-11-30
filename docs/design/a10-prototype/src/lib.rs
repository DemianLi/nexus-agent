use std::collections::VecDeque;

pub const ROWS: usize = 8;
pub const CRASH_LIMIT: u32 = 3;

pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum RowState {
    Pending,
    Applying(u64),
    Active(u64),
    Disposing(u64),
    Quarantined,
}

#[derive(Clone, Copy, Debug)]
pub enum Cmd {
    Apply { row: usize, gen: u32, seq: u64 },
    Dispose { row: usize, gen: u32, seq: u64 },
}

#[derive(Clone, Copy, Debug)]
pub enum Report {
    Applied { row: usize, gen: u32, seq: u64 },
    Disposed { row: usize, gen: u32, seq: u64 },
}

pub struct Config {
    pub drop_stale: bool,
    pub atomic_revoke: bool,
    pub kernel_orders: bool,
}

impl Config {
    pub fn correct() -> Self {
        Config {
            drop_stale: true,
            atomic_revoke: true,
            kernel_orders: true,
        }
    }
}

pub struct Sim {
    cfg: Config,
    rng: Rng,
    deps: [Vec<usize>; ROWS],
    desired: [bool; ROWS],
    state: [RowState; ROWS],
    bound_gen: [u32; ROWS],
    crashes: [u32; ROWS],
    next_seq: u64,
    pub gen: u32,
    leaf_alive: bool,
    leaf_gen: u32,
    leaf_applied: Vec<usize>,
    cmds: VecDeque<Cmd>,
    reports: VecDeque<Report>,
    pub violations: Vec<String>,
    pub stale_dropped: u64,
    pub restarts: u64,
    pub quarantined: u64,
    pub steps: u64,
}

impl Sim {
    pub fn new(seed: u64, cfg: Config) -> Self {
        let mut rng = Rng::new(seed);
        let mut deps: [Vec<usize>; ROWS] = Default::default();
        for (row, slot) in deps.iter_mut().enumerate().skip(1) {
            for _ in 0..2 {
                if rng.below(2) == 0 {
                    let dep = rng.below(row);
                    if !slot.contains(&dep) {
                        slot.push(dep);
                    }
                }
            }
        }
        let mut desired = [false; ROWS];
        for slot in desired.iter_mut() {
            *slot = rng.below(4) != 0;
        }
        Sim {
            cfg,
            rng,
            deps,
            desired,
            state: [RowState::Pending; ROWS],
            bound_gen: [0; ROWS],
            crashes: [0; ROWS],
            next_seq: 1,
            gen: 1,
            leaf_alive: true,
            leaf_gen: 1,
            leaf_applied: Vec::new(),
            cmds: VecDeque::new(),
            reports: VecDeque::new(),
            violations: Vec::new(),
            stale_dropped: 0,
            restarts: 0,
            quarantined: 0,
            steps: 0,
        }
    }

    fn wanted(&self, row: usize) -> bool {
        self.desired[row]
            && self.state[row] != RowState::Quarantined
            && self.deps[row].iter().all(|dep| self.wanted(*dep))
    }

    fn dependents_of(&self, row: usize) -> Vec<usize> {
        (0..ROWS).filter(|d| self.deps[*d].contains(&row)).collect()
    }

    fn reconcile(&mut self) {
        for row in (0..ROWS).rev() {
            let wanted = self.wanted(row);
            if !wanted && matches!(self.state[row], RowState::Active(_)) {
                let blocked = self.cfg.kernel_orders
                    && self.dependents_of(row).iter().any(|d| {
                        !matches!(self.state[*d], RowState::Pending | RowState::Quarantined)
                    });
                if !blocked {
                    let seq = self.next_seq;
                    self.next_seq += 1;
                    self.state[row] = RowState::Disposing(seq);
                    self.cmds.push_back(Cmd::Dispose {
                        row,
                        gen: self.gen,
                        seq,
                    });
                }
            }
        }
        for row in 0..ROWS {
            if self.state[row] == RowState::Pending
                && self.wanted(row)
                && self.deps[row]
                    .iter()
                    .all(|d| matches!(self.state[*d], RowState::Active(_)))
            {
                let seq = self.next_seq;
                self.next_seq += 1;
                self.state[row] = RowState::Applying(seq);
                self.cmds.push_back(Cmd::Apply {
                    row,
                    gen: self.gen,
                    seq,
                });
            }
        }
    }

    fn leaf_handle(&mut self, cmd: Cmd) {
        if !self.leaf_alive {
            return;
        }
        match cmd {
            Cmd::Apply { row, gen, seq } => {
                if gen != self.leaf_gen {
                    return;
                }
                if self.deps[row]
                    .iter()
                    .any(|d| !self.leaf_applied.contains(d))
                {
                    self.violations
                        .push(format!("apply {row} before its dependency"));
                }
                self.leaf_applied.push(row);
                self.reports.push_back(Report::Applied { row, gen, seq });
            }
            Cmd::Dispose { row, gen, seq } => {
                if gen != self.leaf_gen {
                    return;
                }
                if self
                    .dependents_of(row)
                    .iter()
                    .any(|d| self.leaf_applied.contains(d))
                {
                    self.violations
                        .push(format!("dispose {row} while a dependent is applied"));
                }
                self.leaf_applied.retain(|r| *r != row);
                self.reports.push_back(Report::Disposed { row, gen, seq });
            }
        }
    }

    fn kernel_handle(&mut self, report: Report) {
        let (row, gen, seq, applied) = match report {
            Report::Applied { row, gen, seq } => (row, gen, seq, true),
            Report::Disposed { row, gen, seq } => (row, gen, seq, false),
        };
        let current = match (applied, self.state[row]) {
            (true, RowState::Applying(s)) => s == seq,
            (false, RowState::Disposing(s)) => s == seq,
            _ => false,
        };
        if self.cfg.drop_stale && (gen != self.gen || !current) {
            self.stale_dropped += 1;
            return;
        }
        if applied {
            self.state[row] = RowState::Active(seq);
            self.bound_gen[row] = gen;
        } else {
            self.state[row] = RowState::Pending;
        }
    }

    fn kill_leaf(&mut self) {
        if !self.leaf_alive {
            return;
        }
        self.leaf_alive = false;
        self.leaf_applied.clear();
        for row in 0..ROWS {
            if matches!(
                self.state[row],
                RowState::Applying(_) | RowState::Disposing(_)
            ) {
                self.crashes[row] += 1;
            }
        }
    }

    fn restart_leaf(&mut self) {
        if self.leaf_alive {
            return;
        }
        self.restarts += 1;
        self.gen += 1;
        self.leaf_gen = self.gen;
        self.leaf_alive = true;
        for row in 0..ROWS {
            if self.crashes[row] >= CRASH_LIMIT && self.state[row] != RowState::Quarantined {
                self.quarantined += 1;
                self.state[row] = RowState::Quarantined;
            } else if self.cfg.atomic_revoke && self.state[row] != RowState::Quarantined {
                self.state[row] = RowState::Pending;
            }
        }
        if self.cfg.atomic_revoke {
            self.cmds.clear();
        }
    }

    fn check(&mut self) {
        for row in 0..ROWS {
            if let RowState::Active(_) = self.state[row] {
                if self.bound_gen[row] != self.gen {
                    self.violations.push(format!(
                        "row {row} still points at gen {}",
                        self.bound_gen[row]
                    ));
                }
                if self.leaf_alive && !self.leaf_applied.contains(&row) {
                    self.violations
                        .push(format!("row {row} Active but absent from the live leaf"));
                }
            }
        }
    }

    pub fn step(&mut self) {
        self.steps += 1;
        match self.rng.below(10) {
            0 => {
                let row = self.rng.below(ROWS);
                self.desired[row] = !self.desired[row];
            }
            1 => self.kill_leaf(),
            2 => self.restart_leaf(),
            3 | 4 => {
                if !self.cmds.is_empty() {
                    let at = self.rng.below(self.cmds.len());
                    let cmd = self.cmds.remove(at).unwrap();
                    self.leaf_handle(cmd);
                }
            }
            5 | 6 => {
                if !self.reports.is_empty() {
                    let at = self.rng.below(self.reports.len());
                    let report = self.reports[at];
                    if self.rng.below(4) != 0 {
                        self.reports.remove(at);
                    }
                    self.kernel_handle(report);
                }
            }
            _ => self.reconcile(),
        }
        self.check();
    }

    pub fn settle(&mut self) -> bool {
        for _ in 0..2000 {
            if !self.leaf_alive {
                self.restart_leaf();
            }
            self.reconcile();
            while let Some(cmd) = self.cmds.pop_front() {
                self.leaf_handle(cmd);
            }
            while let Some(report) = self.reports.pop_front() {
                self.kernel_handle(report);
            }
            self.check();
            let done = (0..ROWS).all(|row| match self.state[row] {
                RowState::Active(_) => self.wanted(row),
                RowState::Pending => !self.wanted(row),
                RowState::Quarantined => true,
                _ => false,
            });
            if done {
                let live: Vec<usize> = (0..ROWS)
                    .filter(|r| matches!(self.state[*r], RowState::Active(_)))
                    .collect();
                let mut leaf = self.leaf_applied.clone();
                leaf.sort();
                return live == leaf;
            }
        }
        false
    }
}

pub struct Summary {
    pub seeds: u64,
    pub steps: u64,
    pub restarts: u64,
    pub stale_dropped: u64,
    pub quarantined: u64,
    pub seeds_with_violation: u64,
    pub seeds_not_converged: u64,
    pub first_violation: Option<String>,
}

pub fn run(seeds: u64, steps_per_seed: u64, cfg: impl Fn() -> Config) -> Summary {
    let mut s = Summary {
        seeds,
        steps: 0,
        restarts: 0,
        stale_dropped: 0,
        quarantined: 0,
        seeds_with_violation: 0,
        seeds_not_converged: 0,
        first_violation: None,
    };
    for seed in 1..=seeds {
        let mut sim = Sim::new(seed, cfg());
        for _ in 0..steps_per_seed {
            sim.step();
        }
        let converged = sim.settle();
        s.steps += sim.steps;
        s.restarts += sim.restarts;
        s.stale_dropped += sim.stale_dropped;
        s.quarantined += sim.quarantined;
        if !sim.violations.is_empty() {
            s.seeds_with_violation += 1;
            if s.first_violation.is_none() {
                s.first_violation = Some(format!("seed {seed}: {}", sim.violations[0]));
            }
        }
        if !converged {
            s.seeds_not_converged += 1;
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn correct_kernel_has_no_violation_and_converges() {
        let s = run(2_000, 400, Config::correct);
        assert_eq!(s.seeds_with_violation, 0);
        assert_eq!(s.seeds_not_converged, 0);
    }

    #[test]
    fn each_mutation_goes_red() {
        assert!(
            run(2_000, 400, || Config {
                drop_stale: false,
                ..Config::correct()
            })
            .seeds_with_violation
                > 0
        );
        assert!(
            run(2_000, 400, || Config {
                atomic_revoke: false,
                ..Config::correct()
            })
            .seeds_with_violation
                > 0
        );
        assert!(
            run(2_000, 400, || Config {
                kernel_orders: false,
                ..Config::correct()
            })
            .seeds_with_violation
                > 0
        );
    }
}
