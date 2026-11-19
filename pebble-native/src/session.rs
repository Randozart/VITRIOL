//! Retained native sessions ensure ORT's normal constant-weight prepacking runs.
use super::{Failure, Layout, Result, checked, model, sys};
use std::{ffi::c_void, ptr, sync::Mutex};

static ENVIRONMENT: Mutex<Option<Environment>> = Mutex::new(None);
struct Environment {
    api: &'static sys::OrtApi,
    raw: *mut sys::OrtEnv,
}
// SAFETY: creation is mutex-protected; ORT environments support concurrent sessions.
unsafe impl Send for Environment {}
impl Drop for Environment {
    fn drop(&mut self) {
        // SAFETY: this owner releases only its own environment handle.
        unsafe { (self.api.ReleaseEnv)(self.raw) };
    }
}
struct Threading {
    api: &'static sys::OrtApi,
    raw: *mut sys::OrtThreadingOptions,
}
impl Drop for Threading {
    fn drop(&mut self) {
        // SAFETY: the threading options are owned until environment creation finishes.
        unsafe { (self.api.ReleaseThreadingOptions)(self.raw) };
    }
}
struct Options {
    api: &'static sys::OrtApi,
    raw: *mut sys::OrtSessionOptions,
}
impl Drop for Options {
    fn drop(&mut self) {
        // SAFETY: CreateSessionFromArray copies options; this handle has one owner.
        unsafe { (self.api.ReleaseSessionOptions)(self.raw) };
    }
}
fn environment(api: &'static sys::OrtApi) -> Result<*mut sys::OrtEnv> {
    let mut current = ENVIRONMENT
        .lock()
        .map_err(|_| Failure::new(api, c"Native environment lock poisoned"))?;
    if let Some(env) = current.as_ref() {
        return Ok(env.raw);
    }
    let mut raw = ptr::null_mut();
    // SAFETY: all handles are initialized by the host API; option values are bounded constants.
    unsafe { checked(api, (api.CreateThreadingOptions)(&mut raw))? };
    let threading = Threading { api, raw };
    let mut env = ptr::null_mut();
    // SAFETY: options live through the call; the retained environment outlives all inner sessions.
    unsafe {
        checked(api, (api.SetGlobalIntraOpNumThreads)(threading.raw, 2))?;
        checked(api, (api.SetGlobalInterOpNumThreads)(threading.raw, 1))?;
        checked(api, (api.SetGlobalSpinControl)(threading.raw, 0))?;
        checked(
            api,
            (api.CreateEnvWithGlobalThreadPools)(
                sys::OrtLoggingLevel::ORT_LOGGING_LEVEL_WARNING,
                c"vitriol-pebble-native".as_ptr(),
                threading.raw,
                &mut env,
            ),
        )?;
    }
    let created = Environment { api, raw: env };
    // SAFETY: telemetry is disabled only for this explicitly selected private runtime environment.
    unsafe { checked(api, (api.DisableTelemetryEvents)(created.raw))? };
    *current = Some(created);
    Ok(env)
}
fn options(api: &'static sys::OrtApi) -> Result<Options> {
    let mut raw = ptr::null_mut();
    // SAFETY: API creates a new owned session-options handle.
    unsafe { checked(api, (api.CreateSessionOptions)(&mut raw))? };
    let options = Options { api, raw };
    // SAFETY: these options are mutated only during construction, before session use.
    unsafe {
        checked(api, (api.DisablePerSessionThreads)(raw))?;
        checked(
            api,
            (api.SetSessionGraphOptimizationLevel)(
                raw,
                sys::GraphOptimizationLevel::ORT_ENABLE_ALL,
            ),
        )?;
        checked(
            api,
            (api.AddSessionConfigEntry)(
                raw,
                c"session.intra_op.allow_spinning".as_ptr(),
                c"0".as_ptr(),
            ),
        )?;
        checked(
            api,
            (api.AddSessionConfigEntry)(
                raw,
                c"session.inter_op.allow_spinning".as_ptr(),
                c"0".as_ptr(),
            ),
        )?;
    }
    Ok(options)
}
fn bytes(
    api: &'static sys::OrtApi,
    tensor: *const sys::OrtValue,
    length: usize,
) -> Result<Vec<u8>> {
    let mut data: *mut c_void = ptr::null_mut();
    // SAFETY: validated constant shapes/dtypes establish length. The API getter
    // exposes a pointer without mutating the tensor; Rust copies and never writes it.
    unsafe {
        checked(
            api,
            (api.GetTensorMutableData)(tensor.cast_mut(), &mut data),
        )?
    };
    if data.is_null() {
        return Err(Failure::new(api, c"Missing native constant bytes"));
    }
    // SAFETY: CPU UInt8/Float32 constants have the checked element counts and remain host-owned.
    Ok(unsafe { std::slice::from_raw_parts(data.cast::<u8>(), length) }.to_vec())
}
pub(super) fn create(
    api: &'static sys::OrtApi,
    layout: Layout,
    constants: [*const sys::OrtValue; 2],
) -> Result<*mut sys::OrtSession> {
    if !cfg!(target_endian = "little") {
        return Err(Failure::new(
            api,
            c"Native bridge requires little-endian tensors",
        ));
    }
    let weights = bytes(api, constants[0], (layout.n * layout.k / 2) as usize)?;
    let scales = bytes(api, constants[1], (layout.n * layout.k / 32 * 4) as usize)?;
    let serialized = model::matrix(layout.k, layout.n, &weights, &scales);
    let env = environment(api)?;
    let options = options(api)?;
    let mut raw = ptr::null_mut();
    // SAFETY: model bytes/options stay alive throughout synchronous session creation.
    // Initializers are private exact copies; normal ORT prepacking runs once here.
    unsafe {
        checked(
            api,
            (api.CreateSessionFromArray)(
                env,
                serialized.as_ptr().cast(),
                serialized.len(),
                options.raw,
                &mut raw,
            ),
        )?
    };
    Ok(raw)
}

pub(super) fn initialize(api: &'static sys::OrtApi) -> Result<()> {
    environment(api).map(|_| ())
}

pub(super) fn run(
    api: &'static sys::OrtApi,
    session: *mut sys::OrtSession,
    input: *const sys::OrtValue,
    output: *mut sys::OrtValue,
) -> Result<()> {
    let mut returned = output;
    // SAFETY: the retained one-node model has these exact names. The caller owns
    // the live activation and shape-checked preallocated output for the full call.
    let status = unsafe {
        (api.Run)(
            session,
            ptr::null(),
            [c"X".as_ptr()].as_ptr(),
            &input,
            1,
            [c"Y".as_ptr()].as_ptr(),
            1,
            &mut returned,
        )
    };
    if returned != output {
        if !returned.is_null() {
            // SAFETY: a replacement is API-owned, distinct from the caller's borrowed output.
            unsafe { (api.ReleaseValue)(returned) };
        }
        checked(api, status)?;
        return Err(Failure::new(
            api,
            c"Native session replaced a preallocated output",
        ));
    }
    checked(api, status)
}
