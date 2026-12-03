//! Provider-reported usage and account limits.
#![forbid(unsafe_code)]

use std::io::Read;

pub mod codex;
#[cfg(feature = "daily-reports")]
mod daily;
#[cfg(feature = "daily-reports")]
pub use daily::run;
#[cfg(feature = "native-accounts")]
pub mod native_accounts;

#[cfg(test)]
mod tests;

const MAX_INPUT: u64 = 16_384;

/// Single private stdin request. Stdout contains only the public report.
fn read_request<T: serde::de::DeserializeOwned>() -> Result<T, &'static str> {
    let mut input = Vec::new();
    std::io::stdin()
        .lock()
        .take(MAX_INPUT + 1)
        .read_to_end(&mut input)
        .map_err(|_| "Reporting input unavailable")?;
    if input.len() as u64 > MAX_INPUT {
        return Err("Reporting input too large");
    }
    serde_json::from_slice(&input).map_err(|_| "Invalid reporting query")
}
