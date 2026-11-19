//! Explicit-only CPU bridge over the host's MatMulNBits kernel. No runtime is linked or downloaded.
//!
//! PROVENANCE: Original VITRIOL Rust adapter (2026-11-19); ort-sys supplies the
//! MIT/Apache-2.0 C ABI declarations. Quantized arithmetic remains in the host ORT.

use ort_sys as sys;
use std::ffi::{CStr, c_char, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr;
use std::sync::{Mutex, OnceLock};

type Result<T> = std::result::Result<T, Failure>;
static API: OnceLock<&'static sys::OrtApi> = OnceLock::new();
static DOMAIN: Mutex<Option<Domain>> = Mutex::new(None);
static OP: OnceLock<sys::OrtCustomOp> = OnceLock::new();

// The registered domain/vtable are immutable. ORT requires their lifetime to
// cover every session. Retain one domain per loaded library (not per session).
struct Domain(*mut sys::OrtCustomOpDomain);
// SAFETY: access is mutex-protected; ORT only reads the completed domain afterward.
unsafe impl Send for Domain {}

struct Failure {
    api: &'static sys::OrtApi,
    status: sys::OrtStatusPtr,
}
impl Failure {
    fn new(api: &'static sys::OrtApi, message: &'static CStr) -> Self {
        // SAFETY: host API and the static NUL-terminated message remain valid.
        Self {
            api,
            status: unsafe { (api.CreateStatus)(sys::OrtErrorCode::ORT_FAIL, message.as_ptr()) },
        }
    }
    fn into_raw(mut self) -> sys::OrtStatusPtr {
        std::mem::take(&mut self.status)
    }
}
impl Drop for Failure {
    fn drop(&mut self) {
        if !self.status.0.is_null() {
            // SAFETY: a status returned by this API has one owner here.
            unsafe { (self.api.ReleaseStatus)(self.status.0) };
        }
    }
}
fn checked(api: &'static sys::OrtApi, status: sys::OrtStatusPtr) -> Result<()> {
    if status.0.is_null() {
        Ok(())
    } else {
        Err(Failure { api, status })
    }
}
fn boundary(api: &'static sys::OrtApi, work: impl FnOnce() -> Result<()>) -> sys::OrtStatusPtr {
    match catch_unwind(AssertUnwindSafe(work)) {
        Ok(Ok(())) => sys::OrtStatusPtr::default(),
        Ok(Err(error)) => error.into_raw(),
        Err(_) => Failure::new(api, c"Rust native bridge panic rejected").into_raw(),
    }
}

struct Shape {
    api: &'static sys::OrtApi,
    raw: *mut sys::OrtTensorTypeAndShapeInfo,
}
impl Drop for Shape {
    fn drop(&mut self) {
        // SAFETY: this shape handle is owned and non-null after successful creation.
        unsafe { (self.api.ReleaseTensorTypeAndShapeInfo)(self.raw) };
    }
}
fn dimensions(api: &'static sys::OrtApi, value: *const sys::OrtValue) -> Result<Vec<i64>> {
    if value.is_null() {
        return Err(Failure::new(api, c"Missing native bridge tensor"));
    }
    let mut raw = ptr::null_mut();
    // SAFETY: ORT supplied the tensor; output pointer is writable and checked.
    unsafe { checked(api, (api.GetTensorTypeAndShape)(value, &mut raw))? };
    let shape = Shape { api, raw };
    let mut rank = 0;
    // SAFETY: shape owns the API-created handle; rank output is initialized.
    unsafe { checked(api, (api.GetDimensionsCount)(shape.raw, &mut rank))? };
    if rank > 4 {
        return Err(Failure::new(api, c"Unsupported native bridge rank"));
    }
    let mut dims = vec![0; rank];
    // SAFETY: dims has exactly rank writable entries.
    unsafe { checked(api, (api.GetDimensions)(shape.raw, dims.as_mut_ptr(), rank))? };
    Ok(dims)
}

#[derive(Debug, Clone, Copy)]
struct Layout {
    k: i64,
    n: i64,
}
impl Layout {
    fn valid(k: i64, n: i64, bits: i64, block: i64, accuracy: i64) -> bool {
        k > 0
            && k <= 8192
            && k % 32 == 0
            && n > 0
            && n <= 16384
            && bits == 4
            && block == 32
            && accuracy == 4
    }
    fn activation(self, dims: &[i64]) -> bool {
        dims.len() == 3 && dims[0] == 1 && (1..=512).contains(&dims[1]) && dims[2] == self.k
    }
    fn constants(self, weights: &[i64], scales: &[i64]) -> bool {
        weights == [self.n, self.k / 32, 16] && scales == [self.n * self.k / 32]
    }
}

struct Attr {
    api: &'static sys::OrtApi,
    raw: *mut sys::OrtOpAttr,
}
impl Drop for Attr {
    fn drop(&mut self) {
        // SAFETY: the API-created attribute has one owner; CreateOp copies it.
        unsafe { (self.api.ReleaseOpAttr)(self.raw) };
    }
}
const ATTR_NAMES: [&CStr; 5] = [c"K", c"N", c"bits", c"block_size", c"accuracy_level"];
fn read_layout(
    api: &'static sys::OrtApi,
    info: *const sys::OrtKernelInfo,
) -> Result<(Layout, [i64; 5])> {
    let mut values = [0_i64; 5];
    for (name, value) in ATTR_NAMES.iter().zip(&mut values) {
        // SAFETY: info is valid during kernel creation; value is writable.
        unsafe {
            checked(
                api,
                (api.KernelInfoGetAttribute_int64)(info, name.as_ptr(), value),
            )?
        };
    }
    let [k, n, bits, block, accuracy] = values;
    if !Layout::valid(k, n, bits, block, accuracy) {
        return Err(Failure::new(
            api,
            c"Unsupported Pebble quantization attributes",
        ));
    }
    let layout = Layout { k, n };
    Ok((layout, values))
}
fn validate_constants(
    api: &'static sys::OrtApi,
    info: *const sys::OrtKernelInfo,
    layout: Layout,
) -> Result<()> {
    let mut constants = [ptr::null(); 2];
    for (index, value) in constants.iter_mut().enumerate() {
        let mut is_constant = 0;
        // SAFETY: constant values are borrowed from this kernel's host session.
        unsafe {
            checked(
                api,
                (api.KernelInfoGetConstantInput_tensor)(info, index + 1, &mut is_constant, value),
            )?
        };
        if is_constant == 0 || value.is_null() {
            return Err(Failure::new(api, c"Pebble weights/scales must be constant"));
        }
    }
    if !layout.constants(
        &dimensions(api, constants[0])?,
        &dimensions(api, constants[1])?,
    ) {
        return Err(Failure::new(api, c"Unsupported Pebble weight/scale layout"));
    }
    Ok(())
}
fn integer_attr(api: &'static sys::OrtApi, name: &CStr, value: &i64) -> Result<Attr> {
    let mut raw = ptr::null_mut();
    // SAFETY: CreateOpAttr copies the live integer payload synchronously.
    unsafe {
        checked(
            api,
            (api.CreateOpAttr)(
                name.as_ptr(),
                (value as *const i64).cast(),
                1,
                sys::OrtOpAttrType::ORT_OP_ATTR_INT,
                &mut raw,
            ),
        )?
    };
    Ok(Attr { api, raw })
}
fn create_inner(
    api: &'static sys::OrtApi,
    info: *const sys::OrtKernelInfo,
    values: &[i64; 5],
) -> Result<*mut sys::OrtOp> {
    let attrs: Vec<Attr> = ATTR_NAMES
        .iter()
        .zip(values)
        .map(|(name, value)| integer_attr(api, name, value))
        .collect::<Result<_>>()?;
    let raw_attrs: Vec<_> = attrs.iter().map(|a| a.raw.cast_const()).collect();
    let mut types = [c"T1".as_ptr(), c"T2".as_ptr()];
    let element_types = [
        sys::ONNXTensorElementDataType::ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
        sys::ONNXTensorElementDataType::ONNX_TENSOR_ELEMENT_DATA_TYPE_UINT8,
    ];
    let mut raw = ptr::null_mut();
    // SAFETY: all attribute/type arrays remain alive for this synchronous call.
    unsafe {
        checked(
            api,
            (api.CreateOp)(
                info,
                c"MatMulNBits".as_ptr(),
                c"com.microsoft".as_ptr(),
                1,
                types.as_mut_ptr(),
                element_types.as_ptr(),
                2,
                raw_attrs.as_ptr(),
                5,
                3,
                1,
                &mut raw,
            ),
        )?
    };
    Ok(raw)
}

struct Kernel {
    api: &'static sys::OrtApi,
    raw: *mut sys::OrtOp,
    layout: Layout,
}
impl Drop for Kernel {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            // SAFETY: ORT destroys a kernel only after its invocations finish.
            unsafe { (self.api.ReleaseOp)(self.raw) };
        }
    }
}
impl Kernel {
    fn new(api: &'static sys::OrtApi, info: *const sys::OrtKernelInfo) -> Result<Self> {
        let (layout, values) = read_layout(api, info)?;
        validate_constants(api, info, layout)?;
        let raw = create_inner(api, info, &values)?;
        Ok(Self { api, raw, layout })
    }

    fn compute(&self, context: *mut sys::OrtKernelContext) -> Result<()> {
        let mut inputs = [ptr::null(); 3];
        for (index, value) in inputs.iter_mut().enumerate() {
            // SAFETY: context and input indices are supplied by the registered schema.
            unsafe {
                checked(
                    self.api,
                    (self.api.KernelContext_GetInput)(context, index, value),
                )?
            };
        }
        let mut shape = dimensions(self.api, inputs[0])?;
        if !self.layout.activation(&shape) {
            return Err(Failure::new(
                self.api,
                c"Unsupported Pebble activation shape",
            ));
        }
        shape[2] = self.layout.n;
        let mut output = ptr::null_mut();
        // SAFETY: output is host-owned and shape has three checked positive dimensions.
        unsafe {
            checked(
                self.api,
                (self.api.KernelContext_GetOutput)(
                    context,
                    0,
                    shape.as_ptr(),
                    shape.len(),
                    &mut output,
                ),
            )?
        };
        // SAFETY: the inner native kernel receives the original unmodified tensors.
        // No quantized bytes, scales, activations or accumulation are reimplemented.
        unsafe {
            checked(
                self.api,
                (self.api.InvokeOp)(context, self.raw, inputs.as_ptr(), 3, &output, 1),
            )
        }
    }
}

unsafe extern "system" fn name(_: *const sys::OrtCustomOp) -> *const c_char {
    c"VitriolMatMulNBits".as_ptr()
}
unsafe extern "system" fn provider(_: *const sys::OrtCustomOp) -> *const c_char {
    c"CPUExecutionProvider".as_ptr()
}
unsafe extern "system" fn input_count(_: *const sys::OrtCustomOp) -> usize {
    3
}
unsafe extern "system" fn output_count(_: *const sys::OrtCustomOp) -> usize {
    1
}
unsafe extern "system" fn input_type(
    _: *const sys::OrtCustomOp,
    index: usize,
) -> sys::ONNXTensorElementDataType {
    if index == 1 {
        sys::ONNXTensorElementDataType::ONNX_TENSOR_ELEMENT_DATA_TYPE_UINT8
    } else {
        sys::ONNXTensorElementDataType::ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT
    }
}
unsafe extern "system" fn output_type(
    _: *const sys::OrtCustomOp,
    _: usize,
) -> sys::ONNXTensorElementDataType {
    sys::ONNXTensorElementDataType::ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT
}
unsafe extern "system" fn required(
    _: *const sys::OrtCustomOp,
    _: usize,
) -> sys::OrtCustomOpInputOutputCharacteristic {
    sys::OrtCustomOpInputOutputCharacteristic::INPUT_OUTPUT_REQUIRED
}
unsafe extern "system" fn memory(_: *const sys::OrtCustomOp, _: usize) -> sys::OrtMemType {
    sys::OrtMemType::OrtMemTypeDefault
}
unsafe extern "system" fn create(
    _: *const sys::OrtCustomOp,
    api: *const sys::OrtApi,
    info: *const sys::OrtKernelInfo,
    out: *mut *mut c_void,
) -> sys::OrtStatusPtr {
    // SAFETY: ORT guarantees API/info/out pointers during CreateKernelV2.
    let api = unsafe { &*api };
    boundary(api, || {
        let kernel = Kernel::new(api, info)?;
        // SAFETY: ownership transfers to ORT and is recovered once in destroy.
        unsafe { *out = Box::into_raw(Box::new(kernel)).cast() };
        Ok(())
    })
}
unsafe extern "system" fn compute(
    kernel: *mut c_void,
    context: *mut sys::OrtKernelContext,
) -> sys::OrtStatusPtr {
    // SAFETY: ORT passes the live kernel created above; computation uses shared state only.
    let kernel = unsafe { &*kernel.cast::<Kernel>() };
    boundary(kernel.api, || kernel.compute(context))
}
unsafe extern "system" fn destroy(kernel: *mut c_void) {
    if !kernel.is_null() {
        // SAFETY: ORT calls this once, after outstanding invocations complete.
        drop(unsafe { Box::from_raw(kernel.cast::<Kernel>()) });
    }
}
fn operator() -> &'static sys::OrtCustomOp {
    OP.get_or_init(|| {
        // SAFETY: every optional callback is represented by Option<fn>, so zero
        // initializes absent callbacks; required callbacks/version are set below.
        let mut op: sys::OrtCustomOp = unsafe { std::mem::zeroed() };
        op.version = sys::ORT_API_VERSION;
        op.GetName = Some(name);
        op.GetExecutionProviderType = Some(provider);
        op.GetInputTypeCount = Some(input_count);
        op.GetOutputTypeCount = Some(output_count);
        op.GetInputType = Some(input_type);
        op.GetOutputType = Some(output_type);
        op.GetInputCharacteristic = Some(required);
        op.GetOutputCharacteristic = Some(required);
        op.GetInputMemoryType = Some(memory);
        op.CreateKernelV2 = Some(create);
        op.KernelComputeV2 = Some(compute);
        op.KernelDestroy = Some(destroy);
        op
    })
}

/// ORT's custom library entry point. No network, runtime loading or application globals are changed.
///
/// # Safety
/// Called only by ORT with live options/API base; the library remains loaded for its sessions.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn RegisterCustomOps(
    options: *mut sys::OrtSessionOptions,
    base: *const sys::OrtApiBase,
) -> sys::OrtStatusPtr {
    if base.is_null() {
        return sys::OrtStatusPtr::default();
    }
    // SAFETY: a valid API base comes from the host; request only the pinned ABI version.
    let raw = unsafe { ((*base).GetApi)(sys::ORT_API_VERSION) };
    if raw.is_null() {
        return sys::OrtStatusPtr::default();
    }
    // SAFETY: the host retains its API table throughout all kernel lifetimes.
    let api = unsafe { &*raw };
    boundary(api, || {
        if options.is_null() {
            return Err(Failure::new(api, c"Null native bridge session options"));
        }
        let selected = API.get_or_init(|| api);
        if !ptr::eq(*selected, api) {
            return Err(Failure::new(api, c"Cannot mix ORT runtimes in one bridge"));
        }
        let mut domain = DOMAIN
            .lock()
            .map_err(|_| Failure::new(api, c"Native bridge registration poisoned"))?;
        if domain.is_none() {
            let mut raw = ptr::null_mut();
            // SAFETY: domain and operator are process-lifetime, immutable after registration.
            unsafe {
                checked(
                    api,
                    (api.CreateCustomOpDomain)(c"vitriol.pebble".as_ptr(), &mut raw),
                )?;
                let status = (api.CustomOpDomain_Add)(raw, operator());
                if !status.0.is_null() {
                    (api.ReleaseCustomOpDomain)(raw);
                    return checked(api, status);
                }
            }
            *domain = Some(Domain(raw));
        }
        if let Some(domain) = domain.as_ref() {
            // SAFETY: the retained domain outlives every session and is no longer mutated.
            unsafe { checked(api, (api.AddCustomOpDomain)(options, domain.0))? };
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::Layout;
    #[test]
    fn pinned_quantization_only() {
        assert!(Layout::valid(1024, 4096, 4, 32, 4));
        for (k, n, b, s, a) in [
            (0, 4096, 4, 32, 4),
            (1025, 4096, 4, 32, 4),
            (1024, 0, 4, 32, 4),
            (1024, 4096, 8, 32, 4),
            (1024, 4096, 4, 64, 4),
            (1024, 4096, 4, 32, 0),
        ] {
            assert!(!Layout::valid(k, n, b, s, a));
        }
    }
    #[test]
    fn activation_bounds_and_layout() {
        let shape = Layout { k: 1024, n: 4096 };
        assert!(shape.activation(&[1, 1, 1024]));
        assert!(shape.activation(&[1, 64, 1024]));
        for dims in [
            &[2, 1, 1024][..],
            &[1, 0, 1024],
            &[1, 513, 1024],
            &[1, 1, 512],
            &[1, 1024],
        ] {
            assert!(!shape.activation(dims));
        }
        assert!(shape.constants(&[4096, 32, 16], &[131072]));
        assert!(!shape.constants(&[4096, 32, 16], &[4096, 32]));
        assert!(!shape.constants(&[4096, 32, 15], &[131072]));
    }
}
