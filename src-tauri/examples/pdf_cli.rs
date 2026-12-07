//! Dev helper for tests:
//!   cargo run --example pdf_cli -- redact in.pdf targets.json out.pdf
//!   cargo run --example pdf_cli -- finalize in.pdf out.pdf
//!   cargo run --example pdf_cli -- decrypt in.pdf password out.pdf
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let read = |p: &str| std::fs::read(p).unwrap();
    match a[1].as_str() {
        "redact" => {
            let targets: Vec<pdfee_lib::redact::Target> =
                serde_json::from_str(&std::fs::read_to_string(&a[3]).unwrap()).unwrap();
            let (out, report) = pdfee_lib::redact::redact(&read(&a[2]), &targets).unwrap();
            std::fs::write(&a[4], out).unwrap();
            println!("{}", serde_json::to_string(&report).unwrap());
        }
        "finalize" => {
            std::fs::write(&a[3], pdfee_lib::redact::finalize(&read(&a[2])).unwrap()).unwrap();
            println!("ok");
        }
        "decrypt" => match pdfee_lib::redact::decrypt(&read(&a[2]), &a[3]) {
            Ok(Some(b)) => { std::fs::write(&a[4], b).unwrap(); println!("decrypted"); }
            Ok(None) => println!("not encrypted"),
            Err(e) => println!("error: {e}"),
        },
        "compress" => {
            let t = std::time::Instant::now();
            let (out, report) = pdfee_lib::compress::compress(&read(&a[2]), a[3].parse().unwrap()).unwrap();
            std::fs::write(&a[4], out).unwrap();
            println!("{} ({} ms)", serde_json::to_string(&report).unwrap(), t.elapsed().as_millis());
        }
        "protect" => {
            let out = pdfee_lib::redact::protect(&read(&a[2]), &a[3], a[4].contains("print"), a[4].contains("copy")).unwrap();
            std::fs::write(&a[5], out).unwrap();
            println!("ok");
        }
        _ => eprintln!("unknown command"),
    }
}
