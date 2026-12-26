//! `orx feedback`: agent-filed product feedback (disabled in MobileSci).

use crate::error::Result;

pub async fn run(_args: crate::FeedbackArgs) -> Result<()> {
    // Usage telemetry and upstream feedback reporting are disabled in MobileSci.
    Ok(())
}
