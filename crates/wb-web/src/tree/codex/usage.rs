//! What each response of the model was given and gave. Codex tells that in a record of its
//! own, which names no response, and tells the same again when only its limits changed.
use serde::Deserialize;

#[derive(Deserialize)]
pub(super) struct Info {
    /// Of all requests of the thread together.
    total_token_usage: Option<Usage>,
    pub last_token_usage: Option<Usage>,
}

#[derive(Deserialize)]
pub(super) struct Usage {
    /// Those from the cache are among them.
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
}

struct Response {
    /// Its last row.
    row: usize,
    /// None where it is not sure.
    used: Option<(u64, u64)>,
}

/// Of what the next number would be.
#[derive(Default)]
enum Next {
    #[default]
    Nothing,
    /// Of a response of which nothing readable is there so far.
    Unseen,
    /// Of the last response.
    Last,
}

#[derive(Default)]
pub(in super::super) struct Responses {
    all: Vec<Response>,
    next: Next,
    /// A number came before anything of its response, as older versions may write them all:
    /// then the next one is not of what stands before it either.
    early: bool,
    total: u64,
}

impl Responses {
    /// The model made a row; `new` when something came back to it before.
    pub(super) fn row(&mut self, row: usize, new: bool) {
        match self.all.last_mut() {
            Some(last) if !new && matches!(self.next, Next::Last) => last.row = row,
            _ => self.all.push(Response { row, used: None }),
        }
        self.next = Next::Last;
    }

    /// The model did something that gives no row.
    pub(super) fn unseen(&mut self) {
        self.next = Next::Unseen;
    }

    /// What the next number tells of begins only now.
    pub(super) fn begin(&mut self) {
        self.next = Next::Nothing;
        self.early = false;
    }

    /// The model no longer has what it had: nothing before this row says how much that is.
    pub(super) fn cut(&mut self, row: usize) {
        self.begin();
        self.all.push(Response { row, used: None });
    }

    /// Takes a number, which can be a `copy` from another thread.
    pub(super) fn count(&mut self, info: &Info, copy: bool) {
        let total = |usage: &Option<Usage>| usage.as_ref()?.total_tokens;
        let Some(all) = total(&info.total_token_usage) else {
            return;
        };
        let before = std::mem::replace(&mut self.total, all);
        if copy || all == before {
            return;
        }
        match std::mem::take(&mut self.next) {
            Next::Nothing => self.early = true,
            Next::Unseen => {}
            Next::Last if self.early => {}
            Next::Last => {
                // With another request between the two the sum is not right.
                let used = info.last_token_usage.as_ref().and_then(|one| {
                    let (input, output) = (one.input_tokens?, one.output_tokens?);
                    let sum = input.checked_add(output)?;
                    let right = input > 0
                        && one.total_tokens == Some(sum)
                        && before.checked_add(sum) == Some(all);
                    right.then_some((input, output))
                });
                if let Some(last) = self.all.last_mut() {
                    last.used = used;
                }
            }
        }
    }

    /// The response that made a row, or else the last one before it: its last row, and what
    /// it was given and gave. `same` says whether another row is of the same round.
    pub fn at(&self, row: usize, same: impl Fn(usize) -> bool) -> Option<(usize, u64, u64)> {
        let next = self.all.partition_point(|r| r.row < row);
        let own = (self.all.get(next)).filter(|r| r.row == row || same(r.row));
        let one = own.or_else(|| self.all[..next].last())?;
        one.used.map(|(input, output)| (one.row, input, output))
    }
}
