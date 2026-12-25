//! The retained part of an ACP session's state. Its transcript is deleted on forget;
//! receipt history is not. Only the session actor writes an incarnation's ledger.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize, Serializer};
use sha2::{Digest, Sha256};
use wb_proto::hub::PromptContent;

use crate::store::write_atomic;

pub(super) const UNAVAILABLE: &str = "receipt history or dispatch outcome unavailable";

// An active head is exactly eight bytes. A retired head certifies the outcomes
// itself; publish and sync it before unlinking the log containing prompt bodies.
const RETIRED: &[u8] = b"retired-v1\n";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Delivery {
    Pending,
    Dispatching,
    Delivered,
    Dropped,
}

struct Entry {
    fingerprint: [u8; 32],
    delivery: Delivery,
}

/// Keep just fingerprints for past submissions and the full body for the latest job.
pub(super) struct Ledger {
    files: Files,
    end: u64,
    entries: HashMap<String, Entry>,
    job: Option<(String, PromptContent)>,
    pub failed: bool,
}

#[derive(Clone)]
struct Files {
    dir: PathBuf,
    log: String,
    head: String,
}

/// A committed Accepted line is both the receipt and the queue entry. The separate
/// fsynced byte watermark detects a missing or truncated committed tail and lets us
/// ignore anything written by an interrupted commit.
#[derive(Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(super) enum Record {
    Accepted {
        id: String,
        content: PromptContent,
    },
    Dispatching {
        id: String,
    },
    Deferred {
        id: String,
    },
    Delivered {
        id: String,
    },
    /// Stopped before it was sent.
    Dropped {
        id: String,
    },
}

impl Files {
    fn new(dir: PathBuf, sid: &str, epoch: u64) -> Self {
        let stem = format!("{sid}.{epoch}.prompt-receipts");
        Self {
            dir,
            log: format!("{stem}.jsonl"),
            head: format!("{stem}.head"),
        }
    }

    fn end(&self) -> io::Result<u64> {
        let bytes = std::fs::read(self.dir.join(&self.head))?;
        watermark(&bytes)
    }

    fn initialise(&self) -> io::Result<()> {
        // A crash before publishing the initial head can leave only an empty log.
        match std::fs::metadata(self.dir.join(&self.log)) {
            Ok(m) if m.len() == 0 => {}
            Ok(_) => return Err(invalid()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                write_atomic(&self.dir, &self.log, &[])?;
            }
            Err(e) => return Err(e),
        }
        write_atomic(&self.dir, &self.head, &0_u64.to_le_bytes())
    }

    fn verify(&self, end: u64) -> io::Result<()> {
        if self.end()? != end || std::fs::metadata(self.dir.join(&self.log))?.len() < end {
            return Err(invalid());
        }
        Ok(())
    }

    fn commit(&self, end: u64, record: &Record) -> io::Result<u64> {
        if self.end()? != end {
            return Err(invalid());
        }
        let mut file = OpenOptions::new()
            .write(true)
            .open(self.dir.join(&self.log))?;
        let len = file.metadata()?.len();
        if len < end {
            return Err(invalid());
        }
        if len > end {
            file.set_len(end)?;
        }
        file.seek(SeekFrom::Start(end))?;
        // Avoid one syscall per token emitted by serde's writer.
        let mut line = serde_json::to_vec(record)?;
        line.push(b'\n');
        file.write_all(&line)?;
        file.sync_data()?;
        let next = end + line.len() as u64;
        write_atomic(&self.dir, &self.head, &next.to_le_bytes())?;
        Ok(next)
    }
}

impl Ledger {
    pub fn load(dir: PathBuf, sid: &str, epoch: u64, initialise: bool) -> io::Result<Self> {
        let files = Files::new(dir, sid, epoch);
        let end = match files.end() {
            Err(e) if initialise && e.kind() == io::ErrorKind::NotFound => {
                files.initialise()?;
                0
            }
            end => end?,
        };
        // An unanchored ledger can only be an interrupted initialization.
        // Never start accepting into a namespace whose metadata was rolled back.
        if initialise && end != 0 {
            return Err(invalid());
        }
        // An earlier writer can fail after renaming the head. Certify the
        // directory entry before using it as evidence of acceptance.
        if !initialise {
            crate::store::sync_dir(&files.dir)?;
        }
        Self::read(files, end)
    }

    fn read(files: Files, end: u64) -> io::Result<Self> {
        let mut file = File::open(files.dir.join(&files.log))?;
        if file.metadata()?.len() < end {
            return Err(invalid());
        }
        let mut ledger = Self {
            files,
            end,
            entries: HashMap::new(),
            job: None,
            failed: false,
        };
        let mut reader = BufReader::new((&mut file).take(end));
        let mut line = Vec::new();
        while reader.read_until(b'\n', &mut line)? != 0 {
            if line.pop() != Some(b'\n') {
                return Err(invalid());
            }
            ledger.apply(serde_json::from_slice(&line)?)?;
            line.clear();
        }
        if reader.into_inner().limit() != 0 {
            return Err(invalid());
        }
        Ok(ledger)
    }

    pub fn past_receipt(dir: &Path, sid: &str, epoch: u64, id: &str) -> io::Result<Option<bool>> {
        let files = Files::new(dir.to_owned(), sid, epoch);
        let path = dir.join(&files.head);
        let head = std::fs::read(&path)?;
        crate::store::sync_dir(dir)?;
        if let Some(data) = head.strip_prefix(RETIRED) {
            return retired_receipt(data, id);
        }
        let ledger = match Self::read(files, watermark(&head)?) {
            // A faulted registration may retire this older epoch between our
            // head read and log open. Only a durable retired head can replace it.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let head = std::fs::read(path)?;
                let data = head.strip_prefix(RETIRED).ok_or(error)?;
                crate::store::sync_dir(dir)?;
                return retired_receipt(data, id);
            }
            ledger => ledger?,
        };
        Ok(match ledger.delivery(id) {
            Some(Delivery::Dispatching) => None,
            Some(_) => Some(true),
            None => Some(false),
        })
    }

    /// Once the session is forgotten there is nothing to dispatch or deduplicate.
    /// Keep the ID and whether its dispatch outcome was knowable, not the prompt.
    pub fn retire(dir: &Path, sid: &str, epoch: u64, live: Option<Self>) -> io::Result<()> {
        let files = Files::new(dir.to_owned(), sid, epoch);
        let head = std::fs::read(dir.join(&files.head))?;
        if let Some(data) = head.strip_prefix(RETIRED) {
            // Retry after a crash or failed unlink. Only discard the log when the
            // replacement evidence is valid and durable.
            retired_outcomes(data)?;
            crate::store::sync_dir(dir)?;
        } else {
            let end = watermark(&head)?;
            let ledger = match live {
                Some(ledger) if !ledger.failed && ledger.end == end => {
                    files.verify(end)?;
                    ledger
                }
                _ => Self::read(files.clone(), end)?,
            };
            let mut snapshot = RETIRED.to_vec();
            serde_json::Serializer::new(&mut snapshot).collect_map(
                ledger
                    .entries
                    .iter()
                    .map(|(id, entry)| (id, entry.delivery != Delivery::Dispatching)),
            )?;
            write_atomic(dir, &files.head, &snapshot)?;
        }
        match std::fs::remove_file(dir.join(files.log)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    pub fn known(&self, id: &str, content: &PromptContent) -> Option<bool> {
        self.entries
            .get(id)
            .map(|e| e.fingerprint == fingerprint(content))
    }

    pub fn delivery(&self, id: &str) -> Option<Delivery> {
        self.entries.get(id).map(|e| e.delivery)
    }

    pub fn pending(&self) -> Option<(&str, &PromptContent)> {
        let (id, content) = self.job.as_ref()?;
        (self.delivery(id) == Some(Delivery::Pending)).then_some((id, content))
    }

    pub async fn verify(&mut self) -> io::Result<()> {
        if self.failed {
            return Err(invalid());
        }
        let (files, end) = (self.files.clone(), self.end);
        let result = tokio::task::spawn_blocking(move || files.verify(end))
            .await
            .map_err(io::Error::other)
            .and_then(|r| r);
        self.failed = result.is_err();
        result
    }

    pub async fn commit(&mut self, record: Record) -> io::Result<()> {
        if self.failed {
            return Err(invalid());
        }
        let (files, end) = (self.files.clone(), self.end);
        let result = tokio::task::spawn_blocking(move || {
            let end = files.commit(end, &record)?;
            Ok::<_, io::Error>((end, record))
        })
        .await
        .map_err(io::Error::other)
        .and_then(|r| r)
        .and_then(|(end, record)| {
            self.end = end;
            self.apply(record)
        });
        self.failed = result.is_err();
        result
    }

    fn apply(&mut self, record: Record) -> io::Result<()> {
        match record {
            Record::Accepted { id, content } => {
                if self.entries.contains_key(&id) || self.pending().is_some() {
                    return Err(invalid());
                }
                self.entries.insert(
                    id.clone(),
                    Entry {
                        fingerprint: fingerprint(&content),
                        delivery: Delivery::Pending,
                    },
                );
                self.job = Some((id, content));
            }
            Record::Dispatching { id } => {
                self.transition(&id, Delivery::Pending, Delivery::Dispatching)?
            }
            Record::Deferred { id } => {
                self.transition(&id, Delivery::Dispatching, Delivery::Pending)?
            }
            Record::Delivered { id } => {
                self.transition(&id, Delivery::Dispatching, Delivery::Delivered)?;
                self.job = None;
            }
            Record::Dropped { id } => {
                self.transition(&id, Delivery::Pending, Delivery::Dropped)?;
                self.job = None;
            }
        }
        Ok(())
    }

    fn transition(&mut self, id: &str, from: Delivery, to: Delivery) -> io::Result<()> {
        if self.job.as_ref().is_none_or(|(job, _)| job != id) {
            return Err(invalid());
        }
        let entry = self
            .entries
            .get_mut(id)
            .filter(|e| e.delivery == from)
            .ok_or_else(invalid)?;
        entry.delivery = to;
        Ok(())
    }
}

fn watermark(head: &[u8]) -> io::Result<u64> {
    Ok(u64::from_le_bytes(head.try_into().map_err(|_| invalid())?))
}

fn retired_outcomes(data: &[u8]) -> io::Result<HashMap<&str, bool>> {
    Ok(serde_json::from_slice(data)?)
}

fn retired_receipt(data: &[u8], id: &str) -> io::Result<Option<bool>> {
    Ok(match retired_outcomes(data)?.get(id) {
        Some(true) => Some(true),
        Some(false) => None, // dispatch began but was never confirmed
        None => Some(false),
    })
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, UNAVAILABLE)
}

fn fingerprint(content: &PromptContent) -> [u8; 32] {
    struct HashWriter(Sha256);
    impl Write for HashWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.update(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut hash = HashWriter(Sha256::new());
    serde_json::to_writer(&mut hash, content).expect("prompt content serializes");
    hash.0.finalize().into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn retiring_pending_work_keeps_its_receipt_and_is_retryable() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let mut ledger = Ledger::load(dir.to_owned(), "s", 7, true).unwrap();
        ledger
            .commit(Record::Accepted {
                id: "submitted".into(),
                content: PromptContent::Text {
                    text: "private".into(),
                },
            })
            .await
            .unwrap();
        let log = dir.join(&ledger.files.log);
        let head = dir.join(&ledger.files.head);
        let payload = std::fs::read(&log).unwrap();
        Ledger::retire(dir, "s", 7, Some(ledger)).unwrap();
        let snapshot = std::fs::read(&head).unwrap();
        assert_eq!(
            Ledger::past_receipt(dir, "s", 7, "submitted").unwrap(),
            Some(true)
        );
        assert!(!log.exists());

        // Crash after installing the snapshot but before removing the old log.
        // A torn snapshot can't be used as evidence or justify the unlink.
        std::fs::write(&log, payload).unwrap();
        std::fs::write(&head, &snapshot[..snapshot.len() - 1]).unwrap();
        assert!(Ledger::retire(dir, "s", 7, None).is_err());
        assert!(Ledger::past_receipt(dir, "s", 7, "absent").is_err());
        assert!(log.is_file());
        std::fs::write(&head, snapshot).unwrap();
        Ledger::retire(dir, "s", 7, None).unwrap();
        assert!(!log.exists());
        assert_eq!(
            Ledger::past_receipt(dir, "s", 7, "absent").unwrap(),
            Some(false)
        );
    }

    #[tokio::test]
    async fn an_uncommitted_suffix_cannot_hide_or_revive_a_submission() {
        let dir = tempfile::tempdir().unwrap();
        let load = |initialise| Ledger::load(dir.path().to_owned(), "s", 7, initialise);
        let mut ledger = load(true).unwrap();
        let id = String::from("a");
        let content = PromptContent::Text {
            text: "hello".into(),
        };
        ledger
            .commit(Record::Accepted {
                id: id.clone(),
                content: content.clone(),
            })
            .await
            .unwrap();
        let path = dir.path().join(&ledger.files.log);
        let end = ledger.end;
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"{")
            .unwrap();
        let mut ledger = load(false).unwrap();
        assert_eq!(ledger.pending(), Some((id.as_str(), &content)));
        assert_eq!(ledger.known(&id, &content), Some(true));
        ledger
            .commit(Record::Dispatching { id: id.clone() })
            .await
            .unwrap();

        assert!(load(false).unwrap().pending().is_none());
        assert_eq!(Ledger::past_receipt(dir.path(), "s", 7, &id).unwrap(), None);
        assert_eq!(
            Ledger::past_receipt(dir.path(), "s", 7, "absent").unwrap(),
            Some(false)
        );
        ledger
            .commit(Record::Delivered { id: id.clone() })
            .await
            .unwrap();
        assert_eq!(
            Ledger::past_receipt(dir.path(), "s", 7, &id).unwrap(),
            Some(true)
        );

        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(end)
            .unwrap();
        assert!(load(false).is_err());
        assert!(Ledger::past_receipt(dir.path(), "s", 7, &id).is_err());
    }
}
