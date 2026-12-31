use std::fs::File;

/// A locked file that unlocks when dropped. Closing alone releases the lock only once every
/// child forked meanwhile has exec'd, so until then another holder would find it taken.
pub struct FileLock(Option<File>);

impl FileLock {
    /// Takes `file` once it holds its lock.
    pub fn new(file: File) -> Self {
        Self(Some(file))
    }

    fn as_file(&self) -> &File {
        self.0.as_ref().expect("file lock active")
    }

    fn as_file_mut(&mut self) -> &mut File {
        self.0.as_mut().expect("file lock active")
    }

    /// Takes ownership of the underlying locked `File` (disarming `Drop`).
    /// Used by the root crate's tokio async wrapper without pulling `tokio` into `msci-core`.
    pub fn take_file(&mut self) -> Option<File> {
        self.0.take()
    }
}

impl std::ops::Deref for FileLock {
    type Target = File;

    fn deref(&self) -> &File {
        self.as_file()
    }
}

impl std::ops::DerefMut for FileLock {
    fn deref_mut(&mut self) -> &mut File {
        self.as_file_mut()
    }
}

impl std::io::Read for FileLock {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.as_file_mut().read(buf)
    }
}

impl std::io::Seek for FileLock {
    fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
        self.as_file_mut().seek(pos)
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        if let Some(file) = self.0.take() {
            // Closing still releases it if this fails, only later.
            let _ = file.unlock();
        }
    }
}
