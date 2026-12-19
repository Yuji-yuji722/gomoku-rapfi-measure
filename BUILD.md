# Build instructions
1. Clone https://github.com/dotb1ue/rapfi and check out commit 1387d11312190ec66665d361ff07a7c70221b78a.
2. Initialise the Networks submodule (rapfi-networks commit 7eeb19b).
3. Apply patches/rapfi-modifications.patch.
4. Install Emscripten SDK, activate it, then:
   mkdir -p Rapfi/build/wasm-single-simd128 && cd Rapfi/build/wasm-single-simd128
   emcmake cmake ../.. -DCMAKE_BUILD_TYPE=Release -DNO_COMMAND_MODULES=ON -DUSE_WASM_SIMD=ON -DUSE_WASM_SIMD_RELAXED=OFF -DNO_MULTI_THREADING=ON
   emmake cmake --build .
