//! `OutQ`: the byte-capped outbound queue of one connection.
//!
//! Events are pushed without waiting. One that would take the queued events past
//! [`CONN_QUEUE`] closes the connection instead, except that an event of any size is
//! admitted when no other is queued. Replies are always admitted and do not count
//! against the events: a client is not cut off for the size of what it asked for.
//!
//! A client that does not read cannot make the queue grow without a bound. While the
//! whole queue is at the cap, a replay waits and the connection's reader takes no further
//! request; [`REQS_IN_FLIGHT`](wb_proto::limits::REQS_IN_FLIGHT) requests may be under
//! way then, and one more that the reader already waited for. So the queue holds at most
//! - `CONN_QUEUE`, or one larger line of a replay,
//! - `REQS_IN_FLIGHT` + 1 replies, and
//! - `CONN_QUEUE` of events, or one larger event.
//!
//! A finished queue admits nothing more but still delivers what it holds.

use std::collections::VecDeque;
use std::io::{self, IoSlice};
use std::pin::pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;
use wb_proto::limits::CONN_QUEUE;

use crate::lock;
use crate::snapshot::Snapshot;

/// The connection is closed; nothing more will be written to it.
#[derive(Debug, PartialEq, Eq)]
pub struct Closed;

pub struct WriteProgress {
    pub line: Arc<[u8]>,
    pub offset: usize,
    /// Lines completed by the nonblocking write, without an async I/O budget charge.
    pub completed: usize,
}

#[derive(Default)]
pub struct OutQ {
    st: Mutex<State>,
    changed: Notify,
}

pub enum WriteItem {
    Lines(WriteProgress),
    Snapshot(Snapshot),
}

enum Output {
    Line { line: Arc<[u8]>, event: bool },
    Snapshot(Snapshot),
}

#[derive(Default)]
struct State {
    q: VecDeque<Output>,
    snapshot_pending: bool,
    /// Of all queued lines.
    bytes: usize,
    /// Of the queued events alone.
    event_bytes: usize,
    closed: bool,
    finished: bool,
}

impl OutQ {
    pub fn push_event(&self, line: Arc<[u8]>) -> Result<(), Closed> {
        let mut st = lock(&self.st);
        if st.closed || st.finished {
            return Err(Closed);
        }
        if st.event_bytes > 0 && st.event_bytes + line.len() > CONN_QUEUE {
            st.close();
            drop(st);
            self.changed.notify_waiters();
            return Err(Closed);
        }
        st.push(line, true);
        drop(st);
        self.changed.notify_waiters();
        Ok(())
    }

    pub fn push_reply(&self, line: Arc<[u8]>) {
        let mut st = lock(&self.st);
        if st.closed || st.finished {
            return;
        }
        st.push(line, false);
        drop(st);
        self.changed.notify_waiters();
    }

    /// Queue the point-in-time view ahead of later events without queuing its encoded bytes.
    pub fn push_snapshot(&self, snapshot: Snapshot) {
        let mut st = lock(&self.st);
        if st.closed || st.finished {
            return;
        }
        debug_assert!(!st.snapshot_pending);
        st.snapshot_pending = true;
        st.q.push_back(Output::Snapshot(snapshot));
        drop(st);
        self.changed.notify_waiters();
    }

    /// Ignores later pushes; the writer ends once the queue is empty.
    pub fn finish(&self) {
        lock(&self.st).finished = true;
        self.changed.notify_waiters();
    }

    /// Drops everything queued; later pushes are ignored.
    pub fn close(&self) {
        lock(&self.st).close();
        self.changed.notify_waiters();
    }

    /// Take the next snapshot whole, or try one nonblocking write across lines
    /// ahead of it. Return the last line taken and the offset to finish outside
    /// the lock. A blocked socket takes only the first line.
    pub async fn pop_write(
        &self,
        mut try_write: impl FnMut(&[IoSlice<'_>]) -> io::Result<usize>,
    ) -> io::Result<Option<WriteItem>> {
        let output = self
            .wait(|st| {
                match st.q.front() {
                    None => return (st.closed || st.finished).then_some(Ok(None)),
                    Some(Output::Snapshot(_)) => {
                        let Some(Output::Snapshot(snapshot)) = st.q.pop_front() else {
                            unreachable!();
                        };
                        st.snapshot_pending = false;
                        return Some(Ok(Some(WriteItem::Snapshot(snapshot))));
                    }
                    Some(Output::Line { .. }) => {}
                }
                let mut written = if st.q.len() == 1 {
                    0
                } else {
                    match st.try_batch(&mut try_write) {
                        Ok(n) => n,
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => 0,
                        Err(e) => return Some(Err(e)),
                    }
                };
                let mut completed = 0;
                loop {
                    let Some(Output::Line { line, event }) = st.q.pop_front() else {
                        unreachable!("write cannot extend past queued lines");
                    };
                    st.bytes -= line.len();
                    if event {
                        st.event_bytes -= line.len();
                    }
                    if written <= line.len() {
                        completed += usize::from(written == line.len());
                        return Some(Ok(Some(WriteItem::Lines(WriteProgress {
                            line,
                            offset: written,
                            completed,
                        }))));
                    }
                    written -= line.len();
                    completed += 1;
                }
            })
            .await?;
        if output.is_some() {
            self.changed.notify_waiters();
        }
        Ok(output)
    }

    /// Waits until `line` fits under the cap, or the queue is empty, then queues it
    /// (10-hub §4.3), so a replay never takes the queue past the cap. Whether it was
    /// queued: not once the queue is closed or `cancel` is set, which a replaced
    /// replay sees under the queue's lock, before the reply of the open that replaced
    /// it.
    pub async fn push_paced(&self, line: Arc<[u8]>, cancel: &AtomicBool) -> bool {
        let queued = self
            .wait(|st| {
                if st.closed || st.finished || cancel.load(Ordering::Relaxed) {
                    Some(false)
                } else if st.bytes == 0 || st.bytes + line.len() <= CONN_QUEUE {
                    st.push(line.clone(), false);
                    Some(true)
                } else {
                    None
                }
            })
            .await;
        if queued {
            self.changed.notify_waiters();
        }
        queued
    }

    /// Waits until the writer has taken everything queued. Whether it did: not once
    /// the queue is closed or `cancel` is set.
    pub async fn drained(&self, cancel: &AtomicBool) -> bool {
        self.wait(|st| {
            if st.closed || cancel.load(Ordering::Relaxed) {
                Some(false)
            } else if st.q.is_empty() {
                Some(true)
            } else {
                None
            }
        })
        .await
    }

    /// Waits until the queue is below the cap and the writer has taken any queued snapshot.
    pub async fn room(&self) -> Result<(), Closed> {
        self.wait(|st| {
            if st.closed {
                Some(Err(Closed))
            } else if st.bytes < CONN_QUEUE && !st.snapshot_pending {
                Some(Ok(()))
            } else {
                None
            }
        })
        .await
    }

    pub async fn closed(&self) {
        self.wait(|st| st.closed.then_some(())).await
    }

    async fn wait<T>(&self, mut ready: impl FnMut(&mut State) -> Option<T>) -> T {
        loop {
            let mut changed = pin!(self.changed.notified());
            changed.as_mut().enable();
            if let Some(t) = ready(&mut lock(&self.st)) {
                return t;
            }
            changed.await;
        }
    }
}

impl State {
    fn push(&mut self, line: Arc<[u8]>, event: bool) {
        self.bytes += line.len();
        if event {
            self.event_bytes += line.len();
        }
        self.q.push_back(Output::Line { line, event });
    }

    fn try_batch(
        &self,
        write: &mut impl FnMut(&[IoSlice<'_>]) -> io::Result<usize>,
    ) -> io::Result<usize> {
        let mut iov = [IoSlice::new(&[]); 64];
        let mut bytes = 0;
        let mut count = 0;
        for (slot, output) in iov.iter_mut().zip(&self.q) {
            let Output::Line { line, .. } = output else {
                break;
            };
            bytes += line.len();
            if bytes > 64 * 1024 {
                break;
            }
            *slot = IoSlice::new(line);
            count += 1;
        }
        if count < 2 {
            return Ok(0); // large lines go through the ordinary single-line writer
        }
        match write(&iov[..count])? {
            0 => Err(io::ErrorKind::WriteZero.into()),
            n => Ok(n),
        }
    }

    fn close(&mut self) {
        self.closed = true;
        self.q.clear();
        self.bytes = 0;
        self.event_bytes = 0;
        self.snapshot_pending = false;
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use tokio::time::timeout;

    use super::*;

    impl OutQ {
        // Exercise queue admission with a writer that takes one line at a time.
        pub(crate) async fn pop(&self) -> Option<Arc<[u8]>> {
            self.pop_write(|_| Err(io::ErrorKind::WouldBlock.into()))
                .await
                .unwrap()
                .map(|item| match item {
                    WriteItem::Lines(w) => w.line,
                    WriteItem::Snapshot(_) => panic!("expected a line"),
                })
        }
    }

    fn line(n: usize) -> Arc<[u8]> {
        vec![b'x'; n].into()
    }

    #[tokio::test]
    async fn short_vectored_write_releases_only_through_the_partial_line() {
        let q = OutQ::default();
        for s in ["one\n", "two\n", "three\n"] {
            q.push_event(Arc::from(s.as_bytes())).unwrap();
        }
        let WriteItem::Lines(partial) = q
            .pop_write(|iov| {
                assert_eq!(iov.len(), 3);
                Ok(6) // "one\ntw" made it to the peer
            })
            .await
            .unwrap()
            .unwrap()
        else {
            panic!("expected lines");
        };
        assert_eq!(partial.completed, 1);
        assert_eq!(&partial.line[partial.offset..], b"o\n");
        assert_eq!(lock(&q.st).bytes, b"three\n".len());
        assert_eq!(lock(&q.st).event_bytes, b"three\n".len());
        assert_eq!(q.push_event(line(CONN_QUEUE)), Err(Closed));
    }

    #[tokio::test]
    async fn blocked_batch_keeps_the_tail_charged_and_batches_stay_bounded() {
        let q = OutQ::default();
        for _ in 0..100 {
            q.push_reply(line(2048));
        }
        let WriteItem::Lines(first) = q
            .pop_write(|iov| {
                assert!(iov.len() > 1 && iov.len() <= 64);
                assert!(iov.iter().map(|s| s.len()).sum::<usize>() <= 64 * 1024);
                Err(std::io::ErrorKind::WouldBlock.into())
            })
            .await
            .unwrap()
            .unwrap()
        else {
            panic!("expected lines");
        };
        assert_eq!(
            (first.line.len(), first.offset, first.completed),
            (2048, 0, 0)
        );
        assert_eq!(lock(&q.st).bytes, 99 * 2048);

        let q = OutQ::default();
        for n in [1, 65_537, 1] {
            q.push_reply(line(n));
        }
        for n in [1, 65_537, 1] {
            let WriteItem::Lines(single) = q
                .pop_write(|_| panic!("oversize line batched with a neighbour"))
                .await
                .unwrap()
                .unwrap()
            else {
                panic!("expected lines");
            };
            assert_eq!(
                (single.line.len(), single.offset, single.completed),
                (n, 0, 0)
            );
        }
    }

    #[tokio::test]
    async fn an_event_over_the_cap_closes_a_non_empty_queue() {
        let q = OutQ::default();
        q.push_event(line(10)).unwrap();
        assert_eq!(q.push_event(line(CONN_QUEUE)), Err(Closed));
        assert_eq!(q.pop().await, None);
        assert_eq!(q.push_event(line(1)), Err(Closed));
    }

    #[tokio::test]
    async fn an_empty_queue_admits_any_event() {
        let q = OutQ::default();
        q.push_event(line(10 << 20)).unwrap();
        assert_eq!(q.pop().await.unwrap().len(), 10 << 20);
        q.push_event(line(CONN_QUEUE)).unwrap();
        q.push_reply(line(5));
        assert_eq!(q.pop().await.unwrap().len(), CONN_QUEUE);
        assert_eq!(q.pop().await.unwrap().len(), 5);
    }

    #[tokio::test]
    async fn replies_are_admitted_over_the_cap() {
        let q = OutQ::default();
        q.push_reply(line(CONN_QUEUE));
        q.push_reply(line(CONN_QUEUE));
        assert_eq!(q.pop().await.unwrap().len(), CONN_QUEUE);
        assert_eq!(q.pop().await.unwrap().len(), CONN_QUEUE);
    }

    #[tokio::test]
    async fn replies_leave_the_events_their_own_cap() {
        let q = OutQ::default();
        q.push_event(line(1)).unwrap();
        q.push_reply(line(CONN_QUEUE + 1));
        // The reader takes no request now, so no further reply can come of one.
        assert!(timeout(Duration::ZERO, q.room()).await.is_err());
        q.push_event(line(CONN_QUEUE - 1)).unwrap();
        // The events are at their cap, whatever else goes out.
        assert_eq!(q.pop().await.unwrap().len(), 1);
        assert_eq!(q.pop().await.unwrap().len(), CONN_QUEUE + 1);
        q.push_event(line(1)).unwrap();
        assert_eq!(q.push_event(line(1)), Err(Closed));
        assert_eq!(lock(&q.st).bytes, 0);
        assert_eq!(q.room().await, Err(Closed));
    }

    #[tokio::test]
    async fn room_waits_for_the_writer() {
        let q = Arc::new(OutQ::default());
        q.push_reply(line(CONN_QUEUE));
        let waiter = tokio::spawn({
            let q = q.clone();
            async move { q.room().await }
        });
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());
        q.pop().await.unwrap();
        assert_eq!(waiter.await.unwrap(), Ok(()));
    }

    #[tokio::test]
    async fn push_paced_waits_until_the_line_fits() {
        let q = Arc::new(OutQ::default());
        let go = Arc::new(AtomicBool::new(false));
        assert!(q.push_paced(line(10 << 20), &go).await);
        let paced = |n| {
            let (q, go) = (q.clone(), go.clone());
            tokio::spawn(async move { q.push_paced(line(n), &go).await })
        };
        let pusher = paced(1);
        tokio::task::yield_now().await;
        assert!(!pusher.is_finished());
        assert_eq!(q.pop().await.unwrap().len(), 10 << 20);
        assert!(pusher.await.unwrap());
        assert!(q.push_paced(line(CONN_QUEUE - 1), &go).await);
        let pusher = paced(1);
        tokio::task::yield_now().await;
        assert!(
            !pusher.is_finished(),
            "1 + (CONN_QUEUE - 1) + 1 is over the cap"
        );
        assert_eq!(q.pop().await.unwrap().len(), 1);
        assert!(pusher.await.unwrap());

        // Cancelled while it waits: nothing is queued once there is room.
        let pusher = paced(1);
        tokio::task::yield_now().await;
        go.store(true, Ordering::Relaxed);
        assert_eq!(q.pop().await.unwrap().len(), CONN_QUEUE - 1);
        assert!(!pusher.await.unwrap());
        assert_eq!(q.pop().await.unwrap().len(), 1);
        go.store(false, Ordering::Relaxed);
        q.close();
        assert!(!q.push_paced(line(1), &go).await);
    }

    #[tokio::test]
    async fn drained_waits_for_the_writer() {
        let q = Arc::new(OutQ::default());
        let go = Arc::new(AtomicBool::new(false));
        assert!(q.drained(&go).await);
        q.push_reply(line(3));
        q.push_reply(line(4));
        let drained = || {
            let (q, go) = (q.clone(), go.clone());
            tokio::spawn(async move { q.drained(&go).await })
        };
        let waiter = drained();
        tokio::task::yield_now().await;
        q.pop().await.unwrap();
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());
        q.pop().await.unwrap();
        assert!(waiter.await.unwrap());

        // Cancelled while it waits: it ends at the next change.
        q.push_reply(line(5));
        q.push_reply(line(6));
        let waiter = drained();
        tokio::task::yield_now().await;
        go.store(true, Ordering::Relaxed);
        q.pop().await.unwrap();
        assert!(!waiter.await.unwrap());
        go.store(false, Ordering::Relaxed);
        q.close();
        assert!(!q.drained(&go).await);
    }

    #[tokio::test]
    async fn a_finished_queue_delivers_what_it_holds_then_ends() {
        let q = Arc::new(OutQ::default());
        q.push_reply(line(3));
        q.finish();
        q.push_reply(line(4));
        assert_eq!(q.push_event(line(5)), Err(Closed));
        assert_eq!(q.pop().await.unwrap().len(), 3);
        assert_eq!(q.pop().await, None);

        // A pop already waiting on an empty queue ends too.
        let q = Arc::new(OutQ::default());
        let popper = tokio::spawn({
            let q = q.clone();
            async move { q.pop().await }
        });
        tokio::task::yield_now().await;
        q.finish();
        assert_eq!(popper.await.unwrap(), None);
    }

    #[tokio::test]
    async fn close_wakes_a_blocked_pop() {
        let q = Arc::new(OutQ::default());
        let popper = tokio::spawn({
            let q = q.clone();
            async move { q.pop().await }
        });
        tokio::task::yield_now().await;
        q.close();
        assert_eq!(popper.await.unwrap(), None);
        q.closed().await;
        assert_eq!(q.room().await, Err(Closed));
    }
}
