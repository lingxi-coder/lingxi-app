#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    provider_usage::run().await
}
