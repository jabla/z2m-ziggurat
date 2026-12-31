//! Ziggurat as a WebAssembly module. ts/stack.ts is the other side.
//!
//! One instance runs one network. After a panic it is dead.

mod executor;
mod host;
mod link;
mod logging;

use std::cell::RefCell;
use std::sync::Arc;
use std::time::Duration;

use ziggurat_driver::virtual_nvram::VirtualNvram;
use ziggurat_driver::ziggurat::{StartError, Ziggurat};
use ziggurat_driver::ziggurat_zigbee::zcl::application::Application;
use ziggurat_phy::RadioPhy;
use ziggurat_phy_spinel::SpinelPhy;
use ziggurat_protocol::dispatch::Server;
use ziggurat_runtime::runtime::Runtime;

use crate::executor::{Spawner, WasmRuntime, spawn};
use crate::link::{Client, Outlet, SerialReader, SerialWriter};

/// Between two questions to an RCP that still boots.
const RETRY_INTERVAL: Duration = Duration::from_secs(1);

thread_local! {
    /// What the host passes in with the next call.
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Room for `length` bytes that the next `serial_in` or `frame_in` takes.
#[unsafe(no_mangle)]
pub extern "C" fn input(length: usize) -> *mut u8 {
    INPUT.with_borrow_mut(|input| {
        input.clear();
        input.resize(length, 0);
        input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn serial_in() {
    INPUT.with_borrow(|input| link::serial_in(input));
}

/// Protocol frame from the client.
#[unsafe(no_mangle)]
pub extern "C" fn frame_in() {
    link::frame_in(INPUT.take());
}

/// Returns milliseconds to the next call or infinity to wait for input.
#[unsafe(no_mangle)]
pub extern "C" fn poll() -> f64 {
    executor::run_ready()
}

/// Called once. Protocol hello follows as soon as the radio answers.
#[unsafe(no_mangle)]
pub extern "C" fn start(log_level: u32) {
    std::panic::set_hook(Box::new(|panic| host::log(0, &format!("Internal error: {panic}"))));
    logging::install(log_level);
    spawn(serve());
}

async fn serve() {
    let phy = Arc::new(SpinelPhy::<WasmRuntime>::new());
    let link = phy.clone();
    spawn(async move {
        let error = link.run_link(SerialReader, SerialWriter).await;
        host::link_ended(&format!("The RCP link failed ({error})"));
    });

    while let Err(e) = phy.hw_eui64().await {
        tracing::warn!("The RCP did not answer ({e}), asking again");
        WasmRuntime::sleep(RETRY_INTERVAL).await;
    }
    // From here on a radio that stops answering ends the link, even with its port open
    phy.set_close_when_unresponsive(true);

    let ziggurat = Arc::new(Ziggurat::<_, WasmRuntime, _>::new(
        phy,
        Spawner::default(),
        Application::default,
        VirtualNvram::new,
    ));
    let run = ziggurat.clone();
    spawn(async move { run.run().await });
    match ziggurat.start().await {
        Ok(_) | Err(StartError::NoNetwork) => {}
        Err(e) => tracing::error!("The radio is not ready ({e})"),
    }

    Server::new(ziggurat, "WASM", None).serve(Client, &mut Outlet).await;
}
