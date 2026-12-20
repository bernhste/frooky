// Numbered workarounds for frida-gum's Interceptor; remove each section once fixed upstream.

// Issue 1 (frida-gum `gum/backend-arm64/guminterceptor-arm64.c`: `_gum_interceptor_backend_destroy_trampoline()`):
//   Symptom: where code signing is required, the app crashes with an access violation at 0x30 or 0xc8 when it calls a
//     function prepared with gum-graft that is hooked again right after its last listener was detached.
//   Root cause: both hooks share one `GumGraftedHook` in the binary. While a call is in flight, Gum delays destroying the old
//     `GumFunctionContext`, and then sets `user_data` to 0 although it already points to the new context.
//   Workaround: `FunctionListeners` never detaches the last listener of a function, and uses it again for its next hook.
//   Upstream PR: clear `user_data` only if it still points to the destroyed context (imports: `gum_import_target_clear_user_data()`).
export const KEEP_LAST_LISTENER = Process.codeSigningPolicy === "required";
