//! A few things at once, the rest in line. Used for the editing agents (one per project, `parallelEdits` at once)
//! and for exports (two at once). Only the bookkeeping: whoever asks starts and stops the real work, so it can be
//! tested without any.
//!
//! A place is taken before the work starts, so two starts can't both take the last one. It's given back with the
//! ticket it was taken with: work that ends twice, or late, never frees the place of what came after it.

use std::collections::VecDeque;

pub struct Queue<K, T> {
    limit: usize,
    next_ticket: u64,
    running: Vec<(K, u64)>,
    waiting: VecDeque<(K, T)>,
    closed: bool,
}

#[derive(Debug, PartialEq)]
pub enum Entered<T> {
    /// It has a place: start it now, and `finish` with this ticket.
    Start(u64, T),
    /// In line, at this position (1 = next).
    Waiting(usize),
    /// This key is running or in line already.
    Refused(Refusal),
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Refusal {
    Running,
    Waiting,
    Closed,
}

/// Work whose turn it is, with the ticket of its place.
pub type Turn<K, T> = (K, u64, T);

impl<K: PartialEq + Clone, T> Queue<K, T> {
    pub fn new(limit: usize) -> Self {
        Queue { limit: limit.max(1), next_ticket: 1, running: vec![], waiting: VecDeque::new(), closed: false }
    }

    pub fn enter(&mut self, key: K, work: T) -> Entered<T> {
        if self.closed {
            return Entered::Refused(Refusal::Closed);
        }
        if self.is_running(&key) {
            return Entered::Refused(Refusal::Running);
        }
        if self.position(&key).is_some() {
            return Entered::Refused(Refusal::Waiting);
        }
        // Never past the ones already in line.
        if self.running.len() < self.limit && self.waiting.is_empty() {
            let ticket = self.take(key);
            return Entered::Start(ticket, work);
        }
        self.waiting.push_back((key, work));
        Entered::Waiting(self.waiting.len())
    }

    /// Gives back a place and says what starts next. An old ticket changes nothing.
    pub fn finish(&mut self, ticket: u64) -> Vec<Turn<K, T>> {
        self.running.retain(|(_, t)| *t != ticket);
        self.advance()
    }

    /// Takes something out of the line. What is running isn't touched.
    pub fn withdraw(&mut self, key: &K) -> Option<T> {
        let i = self.waiting.iter().position(|(k, _)| k == key)?;
        self.waiting.remove(i).map(|(_, w)| w)
    }

    /// A lower limit stops nothing: fewer start as the running ones end.
    pub fn set_limit(&mut self, limit: usize) -> Vec<Turn<K, T>> {
        self.limit = limit.max(1);
        self.advance()
    }

    /// Nothing starts any more (the app is quitting). Returns what was still in line.
    pub fn close(&mut self) -> Vec<K> {
        self.closed = true;
        self.waiting.drain(..).map(|(k, _)| k).collect()
    }

    pub fn is_running(&self, key: &K) -> bool {
        self.running.iter().any(|(k, _)| k == key)
    }

    /// Its place in line (1 = next).
    pub fn position(&self, key: &K) -> Option<usize> {
        self.waiting.iter().position(|(k, _)| k == key).map(|i| i + 1)
    }

    pub fn waiting(&self) -> impl Iterator<Item = &K> {
        self.waiting.iter().map(|(k, _)| k)
    }

    pub fn keys(&self) -> impl Iterator<Item = &K> {
        self.running.iter().map(|(k, _)| k).chain(self.waiting())
    }

    pub fn is_empty(&self) -> bool {
        self.running.is_empty() && self.waiting.is_empty()
    }

    fn take(&mut self, key: K) -> u64 {
        let ticket = self.next_ticket;
        self.next_ticket += 1;
        self.running.push((key, ticket));
        ticket
    }

    fn advance(&mut self) -> Vec<Turn<K, T>> {
        let mut out = vec![];
        while !self.closed && self.running.len() < self.limit {
            let Some((key, work)) = self.waiting.pop_front() else { break };
            let ticket = self.take(key.clone());
            out.push((key, ticket, work));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn started(e: Entered<i32>) -> u64 {
        match e {
            Entered::Start(t, _) => t,
            other => panic!("expected a start, got {other:?}"),
        }
    }

    #[test]
    fn runs_up_to_the_limit_and_starts_the_rest_in_order() {
        let mut q = Queue::new(2);
        let a = started(q.enter("a", 1));
        let b = started(q.enter("b", 2));
        assert_eq!(q.enter("c", 3), Entered::Waiting(1));
        assert_eq!(q.enter("d", 4), Entered::Waiting(2));
        assert_eq!(q.position(&"d"), Some(2));

        let next = q.finish(b);
        assert_eq!(next.iter().map(|(k, _, w)| (*k, *w)).collect::<Vec<_>>(), [("c", 3)]);
        assert_eq!(q.position(&"d"), Some(1));
        let next = q.finish(a);
        assert_eq!(next[0].0, "d");
        assert!(q.is_running(&"c") && q.is_running(&"d"));
    }

    #[test]
    fn refuses_a_second_job_for_the_same_project() {
        let mut q = Queue::new(1);
        let a = started(q.enter("a", 1));
        assert_eq!(q.enter("a", 2), Entered::Refused(Refusal::Running));
        assert_eq!(q.enter("b", 3), Entered::Waiting(1));
        assert_eq!(q.enter("b", 4), Entered::Refused(Refusal::Waiting));
        q.finish(a);
        assert_eq!(q.enter("a", 5), Entered::Waiting(1), "free again, after b");
    }

    #[test]
    fn withdraws_from_the_line_without_starting_or_stopping_anything() {
        let mut q = Queue::new(1);
        let a = started(q.enter("a", 1));
        q.enter("b", 2);
        q.enter("c", 3);
        assert_eq!(q.withdraw(&"b"), Some(2));
        assert_eq!(q.withdraw(&"b"), None);
        assert_eq!(q.withdraw(&"a"), None, "running work is stopped, not withdrawn");
        assert!(q.is_running(&"a"));
        assert_eq!(q.finish(a)[0].0, "c");
    }

    #[test]
    fn an_old_ticket_never_frees_a_new_place() {
        let mut q = Queue::new(1);
        let first = started(q.enter("a", 1));
        q.finish(first);
        let second = started(q.enter("a", 2));
        q.enter("b", 3);
        assert!(q.finish(first).is_empty());
        assert!(q.is_running(&"a"));
        assert_eq!(q.finish(second)[0].0, "b");
    }

    #[test]
    fn a_new_limit_starts_more_or_lets_the_running_ones_end() {
        let mut q = Queue::new(1);
        let a = started(q.enter("a", 1));
        q.enter("b", 2);
        q.enter("c", 3);
        q.enter("d", 4);
        let next = q.set_limit(3);
        assert_eq!(next.iter().map(|(k, ..)| *k).collect::<Vec<_>>(), ["b", "c"]);
        assert!(q.set_limit(1).is_empty());
        assert!(q.finish(a).is_empty(), "still two running");
        assert!(q.finish(next[0].1).is_empty());
        assert_eq!(q.finish(next[1].1)[0].0, "d");
    }

    #[test]
    fn nothing_starts_once_closed() {
        let mut q = Queue::new(1);
        let a = started(q.enter("a", 1));
        q.enter("b", 2);
        assert_eq!(q.close(), ["b"]);
        assert!(q.finish(a).is_empty());
        assert_eq!(q.enter("c", 3), Entered::Refused(Refusal::Closed));
    }
}
