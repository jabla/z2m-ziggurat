//! What JavaScript provides. The functions copy what they are given before they return.

mod imports {
    #[link(wasm_import_module = "host")]
    unsafe extern "C" {
        pub safe fn now() -> f64;
        pub fn random(pointer: *mut u8, length: usize);
        pub fn serial_out(pointer: *const u8, length: usize);
        pub fn frame_out(pointer: *const u8, length: usize);
        pub fn link_ended(pointer: *const u8, length: usize);
        pub fn log(level: u32, pointer: *const u8, length: usize);
    }
}

/// Milliseconds on a monotonic clock.
pub fn now() -> f64 {
    imports::now()
}

pub fn fill_random(buffer: &mut [u8]) {
    // SAFETY: the host writes `length` bytes there
    unsafe { imports::random(buffer.as_mut_ptr(), buffer.len()) }
}

pub fn serial_out(bytes: &[u8]) {
    // SAFETY: the host only reads `length` bytes there
    unsafe { imports::serial_out(bytes.as_ptr(), bytes.len()) }
}

pub fn frame_out(frame: &[u8]) {
    // SAFETY: as in `serial_out`
    unsafe { imports::frame_out(frame.as_ptr(), frame.len()) }
}

/// Link to the radio is gone for good.
pub fn link_ended(reason: &str) {
    // SAFETY: as in `serial_out`
    unsafe { imports::link_ended(reason.as_ptr(), reason.len()) }
}

/// Levels: 0 error, 1 warning, 2 info, 3 debug, 4 trace.
pub fn log(level: u32, line: &str) {
    // SAFETY: as in `serial_out`
    unsafe { imports::log(level, line.as_ptr(), line.len()) }
}
