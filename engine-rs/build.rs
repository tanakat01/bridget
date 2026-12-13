use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=write-catalog.mjs");
    println!("cargo:rerun-if-changed=../web/bridget-rules.mjs");
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("catalog.bin");
    let status = Command::new("node")
        .arg("write-catalog.mjs")
        .arg(output)
        .status()
        .expect("Node.js is needed to generate the shared BRIDGET move catalog");
    assert!(
        status.success(),
        "failed to generate the BRIDGET move catalog"
    );
}
