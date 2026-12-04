//! RUST-127 persistent cache on-disk write surface: crash-safe writes + clean-and-rebuild on corruption.
//!
//! Write protocol (all-or-nothing per entry, RUST-127 clause by clause):
//! 1. **Temp file + atomic rename**: writes always land first in
//!    `{dir}/tmp-{keyhex}-{pid}-{nanos}.tmp`; after `sync_all` (fsync) to disk,
//!    `rename` to `{dir}/{keyhex}.bin` - same-volume rename is atomic, so the entry a reader sees is
//!    either old or new, never half-written. A crash before rename only leaves an orphan tmp (swept on the next open),
//!    a crash after rename leaves the entry intact.
//! 2. **Frame format** = `[KODEPS01][payload_len u64 LE][payload][fingerprint u64 LE]`:
//!    magic+version give format identity (old format/foreign debris -> corrupt), the trailing fingerprint (content + length)
//!    gives byte-corruption detection.
//! 3. **Corruption is cleanable-rebuildable**: a read hitting a bad frame (bad magic/length mismatch/fingerprint mismatch) = immediately
//!    delete that entry and return as a miss (`Ok(None)`) - bad bytes never leave the store; the caller rebuilds per
//!    miss semantics, zero correctness loss.
//!
//! Honest boundaries:
//! - **No WAL** - per-entry atomic rename already gives all-or-nothing; WAL solves multi-entry transaction
//!   semantics, which this surface does not need (revisit when RUST-128 benchmarks SQLite/redb formats).
//! - rename atomicity itself is filesystem semantics; what in-process tests pin is the protocol shape: tmp cleaned
//!   up right after use, corrupt frames always cleaned and never served, orphan tmps swept on open, foreign files untouched.
//! - payload is opaque bytes; the parse-artifact serialization format and compression belong to the RUST-128 benchmarking surface.

use std::path::{Path, PathBuf};

use crate::parse_cache::content_fingerprint_bytes;
use crate::persist_key::PersistCacheKey;

/// Frame magic + format version (`KODEPS01` = kode persist frame v1).
const MAGIC: &[u8; 8] = b"KODEPS01";
const LEN_BYTES: usize = 8;
const FP_BYTES: usize = 8;
/// Minimum frame length: magic + length header + trailing fingerprint.
const FRAME_OVERHEAD: usize = MAGIC.len() + LEN_BYTES + FP_BYTES;
const TMP_PREFIX: &str = "tmp-";
const ENTRY_EXT: &str = ".bin";

/// Persistent cache store: one directory holding a set of `{keyhex}.bin` entries; keys come from
/// [`persist_cache_key`](crate::persist_key::persist_cache_key)(RUST-126
/// the five-factor contract). All operations hit the real filesystem, no in-process mirror (entry identity is what sits on disk).
#[derive(Debug, Clone)]
pub struct PersistStore {
    dir: PathBuf,
}

impl PersistStore {
    /// Open (create if absent) and sweep orphan tmp files left over from the last crash.
    pub fn open(dir: &Path) -> std::io::Result<PersistStore> {
        std::fs::create_dir_all(dir)?;
        let store = PersistStore {
            dir: dir.to_path_buf(),
        };
        store.sweep_tmp_files()?;
        Ok(store)
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// On-disk entry path (32 hex + `.bin`; the filename holds only the key hex, zero path injection surface).
    pub fn entry_path(&self, key: &PersistCacheKey) -> PathBuf {
        self.dir.join(format!("{}{ENTRY_EXT}", key.hex()))
    }

    /// Crash-safe write: temp full frame + fsync -> rename into place atomically. If any step fails,
    /// the temp is cleaned up best-effort (a mid-way failure leaves no poisoned tmp) and the error is rethrown as-is.
    pub fn write(&self, key: &PersistCacheKey, payload: &[u8]) -> std::io::Result<()> {
        // The directory may be deleted externally after open; the write surface rebuilds as a fallback, so one store wipe cannot kill later writes.
        std::fs::create_dir_all(&self.dir)?;
        let temp = self.temp_path(key);
        let result = Self::write_frame(&temp, payload);
        if let Err(err) = result {
            let _ = std::fs::remove_file(&temp);
            return Err(err);
        }
        match std::fs::rename(&temp, self.entry_path(key)) {
            Ok(()) => {
                self.sync_dir_best_effort();
                Ok(())
            }
            Err(err) => {
                let _ = std::fs::remove_file(&temp);
                Err(err)
            }
        }
    }

    /// Read an entry: miss is `Ok(None)`; hitting a bad frame = delete that entry (clean up) and likewise return
    /// as a miss - corruption is cleanable-rebuildable. Real IO errors (permissions etc.) are rethrown as-is.
    pub fn read(&self, key: &PersistCacheKey) -> std::io::Result<Option<Vec<u8>>> {
        let path = self.entry_path(key);
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err),
        };
        match Self::decode_frame(&bytes) {
            Some(payload) => Ok(Some(payload)),
            None => {
                let _ = std::fs::remove_file(&path);
                Ok(None)
            }
        }
    }

    /// Delete an entry; absent counts as already deleted (idempotent).
    pub fn remove(&self, key: &PersistCacheKey) -> std::io::Result<()> {
        match std::fs::remove_file(self.entry_path(key)) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Clear the store: delete all entries of this store (`*.bin`) and leftover tmps, returning the deleted entry count;
    /// foreign files in the directory (not matching this store's naming shape) are never touched.
    pub fn clear(&self) -> std::io::Result<usize> {
        let mut removed = 0usize;
        for entry in std::fs::read_dir(&self.dir)? {
            let entry = entry?;
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            let is_entry = name.ends_with(ENTRY_EXT);
            if (is_entry || Self::is_store_tmp(name))
                && std::fs::remove_file(entry.path()).is_ok()
                && is_entry
            {
                removed += 1;
            }
        }
        Ok(removed)
    }

    fn temp_path(&self, key: &PersistCacheKey) -> PathBuf {
        // pid + nanoseconds: the chance of concurrent writers (threads in one process / different processes) colliding on temp names is negligible;
        // a collision just surfaces as a File::create race error, no half entry is produced.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        self.dir.join(format!(
            "{TMP_PREFIX}{}-{}-{nanos}.tmp",
            key.hex(),
            std::process::id()
        ))
    }

    fn is_store_tmp(name: &str) -> bool {
        name.starts_with(TMP_PREFIX) && name.ends_with(".tmp")
    }

    fn sweep_tmp_files(&self) -> std::io::Result<()> {
        for entry in std::fs::read_dir(&self.dir)? {
            let entry = entry?;
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if Self::is_store_tmp(name) {
                // Orphan tmps are crash leftovers; a delete failure (permissions) does not block opening the store.
                let _ = std::fs::remove_file(entry.path());
            }
        }
        Ok(())
    }

    fn write_frame(temp: &Path, payload: &[u8]) -> std::io::Result<()> {
        use std::io::Write;
        let mut file = std::fs::File::create(temp)?;
        file.write_all(&Self::encode_frame(payload))?;
        // rename is allowed only after fsync to disk: entries stay intact even across a power-loss window.
        file.sync_all()
    }

    fn sync_dir_best_effort(&self) {
        // Directory fsync makes the rename itself durable; unsupported platform/failure is not fatal (best effort).
        if let Ok(dir) = std::fs::File::open(&self.dir) {
            let _ = dir.sync_all();
        }
    }

    fn encode_frame(payload: &[u8]) -> Vec<u8> {
        let mut frame = Vec::with_capacity(FRAME_OVERHEAD + payload.len());
        frame.extend_from_slice(MAGIC);
        frame.extend_from_slice(&(payload.len() as u64).to_le_bytes());
        frame.extend_from_slice(payload);
        frame.extend_from_slice(&content_fingerprint_bytes(payload).to_le_bytes());
        frame
    }

    /// Frame decode: any check failing (too short/bad magic/length mismatch/fingerprint mismatch) -> `None`.
    fn decode_frame(bytes: &[u8]) -> Option<Vec<u8>> {
        if bytes.len() < FRAME_OVERHEAD || &bytes[0..MAGIC.len()] != MAGIC {
            return None;
        }
        let len = u64::from_le_bytes(
            bytes[MAGIC.len()..MAGIC.len() + LEN_BYTES]
                .try_into()
                .ok()?,
        ) as usize;
        if len != bytes.len() - FRAME_OVERHEAD {
            return None;
        }
        let payload_start = MAGIC.len() + LEN_BYTES;
        let payload = &bytes[payload_start..payload_start + len];
        let fp_start = payload_start + len;
        let stored = u64::from_le_bytes(bytes[fp_start..fp_start + FP_BYTES].try_into().ok()?);
        if content_fingerprint_bytes(payload) != stored {
            return None;
        }
        Some(payload.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kode-vfs-persist-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn key_of(path: &str) -> PersistCacheKey {
        crate::persist_key::persist_cache_key(
            &crate::persist_key::PersistKeyFactors {
                core_schema: "1",
                engine_profile: "seed-a",
                root_identity: "/ws",
                workspace_config: "cfg",
                parser_version: "0.2.0",
            },
            path,
        )
    }

    fn entry_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn write_then_read_roundtrip_with_clean_layout() {
        let dir = temp_dir("roundtrip");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/A.def");
        store.write(&key, b"payload-1").unwrap();
        assert_eq!(
            store.read(&key).unwrap().as_deref(),
            Some(b"payload-1".as_slice())
        );
        // Layout: exactly one {hex}.bin, no leftover tmp after the write.
        let names = entry_names(&dir);
        assert_eq!(names, vec![format!("{}{ENTRY_EXT}", key.hex())]);
        assert!(store.entry_path(&key).exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn overwrite_same_key_replaces_content_atomically() {
        let dir = temp_dir("overwrite");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/A.def");
        store.write(&key, b"first").unwrap();
        store.write(&key, b"second-payload").unwrap();
        assert_eq!(
            store.read(&key).unwrap().as_deref(),
            Some(b"second-payload".as_slice())
        );
        // Overwrite does not pile up: still exactly one entry file.
        assert_eq!(entry_names(&dir).len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn missing_entry_reads_none_not_error() {
        let dir = temp_dir("missing");
        let store = PersistStore::open(&dir).unwrap();
        assert_eq!(store.read(&key_of("/ws/never.def")).unwrap(), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn empty_payload_roundtrips() {
        let dir = temp_dir("empty");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/E.def");
        store.write(&key, b"").unwrap();
        assert_eq!(store.read(&key).unwrap().as_deref(), Some(&[][..]));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn corrupted_payload_byte_is_cleaned_and_reads_miss() {
        let dir = temp_dir("corrupt-byte");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/A.def");
        store.write(&key, b"good-payload").unwrap();
        // Keep the frame length unchanged, flip one payload byte -> the fingerprint must fail.
        let path = store.entry_path(&key);
        let mut bytes = std::fs::read(&path).unwrap();
        let mid = bytes.len() - FP_BYTES - 1;
        bytes[mid] ^= 0xff;
        std::fs::write(&path, &bytes).unwrap();
        // Clean-and-rebuild on corruption: returns a miss and the bad entry is out of the store.
        assert_eq!(store.read(&key).unwrap(), None);
        assert!(!path.exists(), "坏条目必须被清理,不得留在库内");
        // Rebuild per miss semantics after cleanup: write again and read again, good as new.
        store.write(&key, b"rebuilt").unwrap();
        assert_eq!(
            store.read(&key).unwrap().as_deref(),
            Some(b"rebuilt".as_slice())
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn truncated_frame_is_cleaned_and_reads_miss() {
        let dir = temp_dir("truncate");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/T.def");
        store.write(&key, b"longer-payload").unwrap();
        let path = store.entry_path(&key);
        let bytes = std::fs::read(&path).unwrap();
        // Length header claims N, only half the file remains -> the length check must fail.
        std::fs::write(&path, &bytes[..bytes.len() / 2]).unwrap();
        assert_eq!(store.read(&key).unwrap(), None);
        assert!(!path.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn foreign_magic_frame_is_cleaned_and_reads_miss() {
        let dir = temp_dir("magic");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/M.def");
        store.write(&key, b"payload").unwrap();
        let path = store.entry_path(&key);
        // Replace the whole file with foreign debris (any length) -> the magic check must fail.
        std::fs::write(&path, b"not-a-frame-at-all").unwrap();
        assert_eq!(store.read(&key).unwrap(), None);
        assert!(!path.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn open_sweeps_orphan_tmp_but_keeps_foreign_files() {
        let dir = temp_dir("sweep");
        // Simulate a crash before rename: the store keeps an orphan tmp + one foreign file.
        std::fs::write(dir.join("tmp-deadbeef-42-1.tmp"), b"half-frame").unwrap();
        std::fs::write(dir.join("notes.txt"), b"keep me").unwrap();
        let store = PersistStore::open(&dir).unwrap();
        assert!(
            !dir.join("tmp-deadbeef-42-1.tmp").exists(),
            "孤儿 tmp 必须开库即扫"
        );
        assert!(dir.join("notes.txt").exists(), "外来文件不得误伤");
        let _ = store;
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn remove_is_idempotent_and_clear_keeps_foreign_files() {
        let dir = temp_dir("clear");
        let store = PersistStore::open(&dir).unwrap();
        let a = key_of("/ws/A.def");
        let b = key_of("/ws/B.def");
        store.write(&a, b"a").unwrap();
        store.write(&b, b"b").unwrap();
        std::fs::write(dir.join("notes.txt"), b"keep").unwrap();
        std::fs::write(dir.join("tmp-leftover-7-9.tmp"), b"x").unwrap();
        // remove is idempotent: Ok even when absent.
        store.remove(&a).unwrap();
        store.remove(&a).unwrap();
        assert_eq!(store.read(&a).unwrap(), None);
        // clear: both .bin files removed, tmp cleaned, foreign files untouched.
        assert_eq!(store.clear().unwrap(), 1, "返回值只计本店条目");
        assert!(store.read(&b).unwrap().is_none());
        assert!(!dir.join("tmp-leftover-7-9.tmp").exists());
        assert!(dir.join("notes.txt").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn dir_accessor_exposes_store_root() {
        let dir = temp_dir("dir-accessor");
        let store = PersistStore::open(&dir).unwrap();
        assert_eq!(store.dir(), dir.as_path());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn write_failure_removes_temp_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("write-fail");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/W.def");
        // Read-only directory: write_frame's tmp creation must hit EACCES -> the failure path cleans up the tmp
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        assert!(store.write(&key, b"payload").is_err());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let names = entry_names(&dir);
        assert!(names.is_empty(), "失败后不得残留: {names:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rename_failure_removes_temp_and_errors() {
        let dir = temp_dir("rename-fail");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/R.def");
        // Directory pre-placed at the target: rename(file->dir) must fail -> the failure path cleans up the tmp
        std::fs::create_dir(store.entry_path(&key)).unwrap();
        assert!(store.write(&key, b"payload").is_err());
        let tmp_left: Vec<String> = entry_names(&dir)
            .into_iter()
            .filter(|n| n.starts_with(TMP_PREFIX))
            .collect();
        assert!(tmp_left.is_empty(), "失败后不得残留 tmp: {tmp_left:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn read_io_error_on_directory_entry_propagates() {
        let dir = temp_dir("read-eisdir");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/D.def");
        std::fs::create_dir(store.entry_path(&key)).unwrap();
        // fs::read(directory) = EISDIR: real IO errors are rethrown as-is, not treated as a miss
        assert!(store.read(&key).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn remove_io_error_on_directory_entry_propagates() {
        let dir = temp_dir("remove-eisdir");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/RM.def");
        std::fs::create_dir(store.entry_path(&key)).unwrap();
        assert!(store.remove(&key).is_err());
        // Absent = idempotent Ok (contrast against the existing NotFound branch handling)
        assert!(store.remove(&key_of("/ws/absent.def")).is_ok());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn frame_length_mismatch_reads_miss_after_cleanup() {
        let dir = temp_dir("len-mismatch");
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/L.def");
        // Hand-built frame: magic + a length header mismatching the real payload + payload + fingerprint -> decode None
        let mut frame = Vec::new();
        frame.extend_from_slice(MAGIC);
        frame.extend_from_slice(&7u64.to_le_bytes());
        frame.extend_from_slice(b"payload-x");
        frame.extend_from_slice(&[0u8; FP_BYTES]);
        std::fs::write(store.entry_path(&key), &frame).unwrap();
        assert_eq!(store.read(&key).unwrap(), None);
        assert!(!store.entry_path(&key).exists(), "坏帧条目应被清理");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    // Non-UTF8 filenames (0xff/0xfe) pass only on native Linux filesystems; macOS APFS validates paths as
    // UTF-8 and fs::write fails outright with EILSEQ (nightly darwin 44645370378).
    #[cfg(target_os = "linux")]
    fn clear_and_sweep_skip_non_utf8_names() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;
        let dir = temp_dir("non-utf8");
        // Place a non-UTF8-named file before opening the store: both the sweep and clear faces must skip it
        let alien = OsString::from_vec(vec![0xff, 0xfe, b'.', b'b', b'i', b'n']);
        std::fs::write(dir.join(&alien), b"x").unwrap();
        let store = PersistStore::open(&dir).unwrap();
        let key = key_of("/ws/A.def");
        store.write(&key, b"p").unwrap();
        assert_eq!(store.clear().unwrap(), 1, "只清自己的条目");
        assert!(
            std::fs::read_dir(&dir)
                .unwrap()
                .any(|e| e.unwrap().file_name() == alien),
            "非 UTF8 名外来文件不得被动"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
