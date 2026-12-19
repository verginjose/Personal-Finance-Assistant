#[test]
fn both_services_ship_the_same_debt_planner() {
    // Docker builds each service in isolation. Compare sources in the full checkout.
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    if root.join("../query-service").is_dir() {
        let query = root.join("../query-service/rust/debt_plan.rs");
        assert_eq!(
            include_str!("../rust/debt_plan.rs"),
            std::fs::read_to_string(query).unwrap()
        );
    }
}
