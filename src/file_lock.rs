pub use msci_core::file_lock::FileLock;

/// Async stream reader wrapper that keeps the explicit `FileLock` until dropped.
pub struct LockedAsyncFile {
    file: tokio::fs::File,
    _lock: FileLock,
}

impl tokio::io::AsyncRead for LockedAsyncFile {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.file).poll_read(cx, buf)
    }
}

/// Converts a `FileLock` into an async reader that releases the lock explicitly on drop.
pub fn into_async_reader(mut lock: FileLock) -> std::io::Result<LockedAsyncFile> {
    let file = lock.take_file().expect("file lock active");
    match file.try_clone() {
        Ok(guard) => Ok(LockedAsyncFile {
            file: tokio::fs::File::from_std(file),
            _lock: FileLock::new(guard),
        }),
        Err(err) => {
            let _ = file.unlock();
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dropping_releases_the_lock_a_forked_child_still_shares() {
        let path =
            std::env::temp_dir().join(format!("orx-file-lock-{}.lock", uuid::Uuid::new_v4()));
        let open = || {
            std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(&path)
                .unwrap()
        };
        let file = open();
        file.try_lock().unwrap();
        // What a fork leaves the child until it execs: another descriptor for the same open file.
        let child = file.try_clone().unwrap();

        drop(FileLock::new(file));

        open().try_lock().unwrap();
        drop(child);
        let _ = std::fs::remove_file(&path);
    }
}
