use a10_prototype::{run, Config};

fn report(name: &str, cfg: impl Fn() -> Config) {
    let s = run(20_000, 400, cfg);
    println!(
        "{name}: seeds={} steps={} restarts={} stale_dropped={} quarantined={} violation_seeds={} not_converged={} first={:?}",
        s.seeds, s.steps, s.restarts, s.stale_dropped, s.quarantined, s.seeds_with_violation, s.seeds_not_converged, s.first_violation
    );
}

fn main() {
    report("correct", Config::correct);
    report("no-stale-drop", || Config {
        drop_stale: false,
        ..Config::correct()
    });
    report("no-atomic-revoke", || Config {
        atomic_revoke: false,
        ..Config::correct()
    });
    report("kernel-no-order", || Config {
        kernel_orders: false,
        ..Config::correct()
    });
}
