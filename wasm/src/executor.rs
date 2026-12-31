//! Single-threaded executor that JavaScript drives through `run_ready`.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::ops::Add;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll, Wake, Waker};
use std::time::Duration;

use ziggurat_runtime::runtime::{RtInstant, Runtime, Spawn, SpawnedTask};

use crate::host;

/// Microseconds on the host's monotonic clock.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Instant(u64);

impl Instant {
    pub fn now() -> Self {
        Self((host::now() * 1000.0) as u64)
    }
}

impl Add<Duration> for Instant {
    type Output = Self;

    fn add(self, duration: Duration) -> Self {
        let micros = u64::try_from(duration.as_micros()).unwrap_or(u64::MAX);
        Self(self.0.saturating_add(micros))
    }
}

impl RtInstant for Instant {
    fn saturating_duration_since(self, earlier: Self) -> Duration {
        Duration::from_micros(self.0.saturating_sub(earlier.0))
    }
}

/// Slot and generation: tells a task from an earlier one in the same slot.
type TaskId = (usize, u64);

struct TaskWaker {
    id: TaskId,
    queued: AtomicBool,
}

impl Wake for TaskWaker {
    fn wake(self: Arc<Self>) {
        self.wake_by_ref();
    }

    fn wake_by_ref(self: &Arc<Self>) {
        if !self.queued.swap(true, Ordering::Relaxed) {
            READY.with_borrow_mut(|ready| ready.push_back(self.clone()));
        }
    }
}

struct Task {
    group: u64,
    generation: u64,
    /// `None` while polled.
    future: Option<SpawnedTask>,
    waker: Waker,
}

/// Number tells timers with equal deadlines apart.
type TimerKey = (Instant, u64);

thread_local! {
    static TASKS: RefCell<Vec<Option<Task>>> = const { RefCell::new(Vec::new()) };
    static FREE: RefCell<Vec<usize>> = const { RefCell::new(Vec::new()) };
    static READY: RefCell<VecDeque<Arc<TaskWaker>>> = const { RefCell::new(VecDeque::new()) };
    static TIMERS: RefCell<BTreeMap<TimerKey, Waker>> = const { RefCell::new(BTreeMap::new()) };
    /// For timers, groups and generations.
    static NUMBER: Cell<u64> = const { Cell::new(1) };
}

fn number() -> u64 {
    let number = NUMBER.get();
    NUMBER.set(number + 1);
    number
}

fn spawn_in(group: u64, future: SpawnedTask) {
    let index = FREE.with_borrow_mut(Vec::pop);
    let generation = number();
    TASKS.with_borrow_mut(|tasks| {
        let index = index.unwrap_or_else(|| {
            tasks.push(None);
            tasks.len() - 1
        });
        let waker = Arc::new(TaskWaker {
            id: (index, generation),
            queued: AtomicBool::new(false),
        });
        waker.wake_by_ref();
        tasks[index] = Some(Task {
            group,
            generation,
            future: Some(future),
            waker: waker.into(),
        });
    });
}

/// `shutdown` never stops this task.
pub fn spawn(future: impl Future<Output = ()> + Send + 'static) {
    spawn_in(0, Box::pin(future));
}

fn free(index: usize) {
    TASKS.with_borrow_mut(|tasks| tasks[index] = None);
    FREE.with_borrow_mut(|free| free.push(index));
}

fn poll_task((index, generation): TaskId) {
    // A wake can outlive its task
    let taken = TASKS.with_borrow_mut(|tasks| {
        let task = tasks[index].as_mut().filter(|task| task.generation == generation)?;
        Some((task.future.take()?, task.waker.clone()))
    });
    let Some((mut future, waker)) = taken else {
        return;
    };
    if future.as_mut().poll(&mut Context::from_waker(&waker)).is_ready() {
        free(index);
        return;
    }
    TASKS.with_borrow_mut(|tasks| {
        if let Some(task) = tasks[index].as_mut() {
            task.future = Some(future);
        }
    });
}

/// Polls tasks until none can run. Returns milliseconds to the next timer or infinity without one.
pub fn run_ready() -> f64 {
    loop {
        while let Some(waker) = READY.with_borrow_mut(VecDeque::pop_front) {
            waker.queued.store(false, Ordering::Relaxed);
            poll_task(waker.id);
        }

        let now = Instant::now();
        let due = TIMERS.with_borrow_mut(|timers| {
            let later = timers.split_off(&(now, u64::MAX));
            std::mem::replace(timers, later)
        });
        if due.is_empty() {
            let next = TIMERS.with_borrow(|timers| timers.first_key_value().map(|((deadline, _), _)| *deadline));
            return next.map_or(f64::INFINITY, |deadline| {
                deadline.saturating_duration_since(now).as_secs_f64() * 1000.0
            });
        }
        due.into_values().for_each(Waker::wake);
    }
}

pub struct Sleep {
    deadline: Instant,
    /// Number of the set timer and the task it wakes.
    timer: Option<(u64, Waker)>,
}

impl Sleep {
    fn clear(&mut self) {
        if let Some((number, _)) = self.timer.take() {
            TIMERS.with_borrow_mut(|timers| timers.remove(&(self.deadline, number)));
        }
    }
}

impl Future for Sleep {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<()> {
        if Instant::now() >= self.deadline {
            self.clear();
            return Poll::Ready(());
        }
        let waits = |(_, waker): &(u64, Waker)| waker.will_wake(context.waker());
        if !self.timer.as_ref().is_some_and(waits) {
            self.clear();
            let (number, waker) = (number(), context.waker().clone());
            TIMERS.with_borrow_mut(|timers| timers.insert((self.deadline, number), waker.clone()));
            self.timer = Some((number, waker));
        }
        Poll::Pending
    }
}

impl Drop for Sleep {
    fn drop(&mut self) {
        self.clear();
    }
}

pub struct WasmRuntime;

impl Runtime for WasmRuntime {
    type Instant = Instant;
    type Spawner = Spawner;

    fn now() -> Instant {
        Instant::now()
    }

    fn fill_random(buffer: &mut [u8]) {
        host::fill_random(buffer);
    }

    fn sleep(duration: Duration) -> impl Future<Output = ()> + Send {
        Self::sleep_until(Instant::now() + duration)
    }

    fn sleep_until(deadline: Instant) -> impl Future<Output = ()> + Send {
        Sleep { deadline, timer: None }
    }
}

/// Tasks of one stack, stopped together.
pub struct Spawner(u64);

impl Default for Spawner {
    fn default() -> Self {
        Self(number())
    }
}

// New group: each stack stops only its own tasks
impl Clone for Spawner {
    fn clone(&self) -> Self {
        Self::default()
    }
}

impl Spawn for Spawner {
    fn spawn(&self, task: SpawnedTask) {
        spawn_in(self.0, task);
    }

    async fn shutdown(&self) {
        let group = self.0;
        let stopped: Vec<Task> = TASKS.with_borrow_mut(|tasks| {
            let of_group = |slot: &mut Option<Task>| slot.take_if(|task| task.group == group && task.future.is_some());
            let mut stopped = Vec::new();
            for (index, slot) in tasks.iter_mut().enumerate() {
                if let Some(task) = of_group(slot) {
                    FREE.with_borrow_mut(|free| free.push(index));
                    stopped.push(task);
                }
            }
            stopped
        });
        // Outside of the borrow: dropping a future may use the executor
        drop(stopped);
    }
}
