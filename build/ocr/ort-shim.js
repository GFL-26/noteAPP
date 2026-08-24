// onnxruntime-web is loaded as a UMD build (ort.wasm.min.js) which exposes
// globalThis.ort. esbuild aliases the package import to this shim.
module.exports = globalThis.ort;
