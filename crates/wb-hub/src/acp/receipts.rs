//! The retained part of an ACP session's state. Its transcript is deleted on forget;
//! receipt history is not. Only the session actor writes an incarnation's ledger.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wb_proto::hub::PromptContent;

use crate::store::write_atomic;

pub(super) const UNAVAILABLE: &str = "receipt history or dispatch outcome unavailable";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Delivery {
    Pending,
    Dispatching,
    Delivered,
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
/// ignore anything written by an interrupted commit. Neither file is ever pruned.
#[derive(Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(super) enum Record {
    Accepted { id: String, content: PromptContent },
    Dispatching { id: String },
    Deferred { id: String },
    Delivered { id: String },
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
        Ok(u64::from_le_bytes(bytes.try_into().map_err(|_| invalid())?))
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
        let ledger = Self::load(dir.to_owned(), sid, epoch, false)?;
        Ok(match ledger.delivery(id) {
            Some(Delivery::Dispatching) => None,
            Some(_) => Some(true),
            None => Some(false),
        })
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
