use std::fmt::{Debug, Write};
use std::sync::atomic::{AtomicU32, Ordering};

use tracing::field::{Field, Visit};
use tracing::level_filters::LevelFilter;
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Level, Metadata, Subscriber};

use crate::host;

const LEVELS: [Level; 5] = [Level::ERROR, Level::WARN, Level::INFO, Level::DEBUG, Level::TRACE];

/// An index into `LEVELS`.
static MAX_LEVEL: AtomicU32 = AtomicU32::new(2);

pub fn install(level: u32) {
    MAX_LEVEL.store(level.min(4), Ordering::Relaxed);
    let _ = tracing::subscriber::set_global_default(Forward);
}

fn max_level() -> Level {
    LEVELS[MAX_LEVEL.load(Ordering::Relaxed) as usize]
}

struct Forward;

impl Subscriber for Forward {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        *metadata.level() <= max_level()
    }

    fn max_level_hint(&self) -> Option<LevelFilter> {
        Some(LevelFilter::from_level(max_level()))
    }

    fn event(&self, event: &Event<'_>) {
        let level = LEVELS.iter().position(|level| level == event.metadata().level());
        let mut line = Line::default();
        event.record(&mut line);
        host::log(level.unwrap_or(4) as u32, &(line.message + &line.fields));
    }

    // Spans are not logged
    fn new_span(&self, _attributes: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }

    fn record(&self, _span: &Id, _values: &Record<'_>) {}

    fn record_follows_from(&self, _span: &Id, _follows: &Id) {}

    fn enter(&self, _span: &Id) {}

    fn exit(&self, _span: &Id) {}
}

#[derive(Default)]
struct Line {
    message: String,
    fields: String,
}

impl Visit for Line {
    fn record_debug(&mut self, field: &Field, value: &dyn Debug) {
        let _ = if field.name() == "message" {
            write!(self.message, "{value:?}")
        } else {
            write!(self.fields, " {}={value:?}", field.name())
        };
    }
}
