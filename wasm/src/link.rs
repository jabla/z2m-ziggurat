//! Queues between host and stack: the radio's bytes and the client's frames.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::future::poll_fn;
use std::task::{Poll, Waker};

use embedded_io_async::{ErrorKind, ErrorType, Read, Write};
use ziggurat_protocol::dispatch::{Closed, Frames, Requests};

use crate::host;

/// Per read. After a pause the host hands over thousands of bytes at once.
const READ_SIZE: usize = 512;

/// Items from the host for one waiting task.
struct Inbox<T> {
    items: VecDeque<T>,
    waiter: Option<Waker>,
}

impl<T> Inbox<T> {
    const fn new() -> Self {
        Self {
            items: VecDeque::new(),
            waiter: None,
        }
    }
}

thread_local! {
    static SERIAL: RefCell<Inbox<u8>> = const { RefCell::new(Inbox::new()) };
    static FRAMES: RefCell<Inbox<Vec<u8>>> = const { RefCell::new(Inbox::new()) };
}

pub fn serial_in(bytes: &[u8]) {
    let waiter = SERIAL.with_borrow_mut(|serial| {
        serial.items.extend(bytes);
        serial.waiter.take()
    });
    waiter.into_iter().for_each(Waker::wake);
}

pub fn frame_in(frame: Vec<u8>) {
    let waiter = FRAMES.with_borrow_mut(|frames| {
        frames.items.push_back(frame);
        frames.waiter.take()
    });
    waiter.into_iter().for_each(Waker::wake);
}

/// Lets every other ready task run once.
async fn yield_now() {
    let mut yielded = false;
    poll_fn(|context| {
        if yielded {
            return Poll::Ready(());
        }
        yielded = true;
        context.waker().wake_by_ref();
        Poll::Pending
    })
    .await;
}

pub struct SerialReader;

impl ErrorType for SerialReader {
    type Error = ErrorKind;
}

impl Read for SerialReader {
    async fn read(&mut self, buffer: &mut [u8]) -> Result<usize, ErrorKind> {
        // Stack handles the frames of the last read first: its queues drop what does not fit
        yield_now().await;
        poll_fn(|context| {
            SERIAL.with_borrow_mut(|serial| {
                if serial.items.is_empty() {
                    serial.waiter = Some(context.waker().clone());
                    return Poll::Pending;
                }
                let count = serial.items.len().min(buffer.len()).min(READ_SIZE);
                for (target, byte) in buffer.iter_mut().zip(serial.items.drain(..count)) {
                    *target = byte;
                }
                Poll::Ready(Ok(count))
            })
        })
        .await
    }
}

/// Host queues what is written: a write never waits.
pub struct SerialWriter;

impl ErrorType for SerialWriter {
    type Error = ErrorKind;
}

impl Write for SerialWriter {
    async fn write(&mut self, bytes: &[u8]) -> Result<usize, ErrorKind> {
        host::serial_out(bytes);
        Ok(bytes.len())
    }

    async fn flush(&mut self) -> Result<(), ErrorKind> {
        Ok(())
    }
}

pub struct Client;

impl Requests for Client {
    async fn recv(&mut self) -> Option<Vec<u8>> {
        poll_fn(|context| {
            FRAMES.with_borrow_mut(|frames| match frames.items.pop_front() {
                Some(frame) => Poll::Ready(Some(frame)),
                None => {
                    frames.waiter = Some(context.waker().clone());
                    Poll::Pending
                }
            })
        })
        .await
    }
}

pub struct Outlet;

impl Frames for Outlet {
    async fn send(&mut self, frame: Vec<u8>) -> Result<(), Closed> {
        host::frame_out(&frame);
        Ok(())
    }
}
