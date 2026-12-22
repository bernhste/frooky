# Under the Hood: Objective-C Hooks (iOS)

How frooky hooks methods of Objective-C classes (`objcClass:` collections) on iOS. What all hook kinds share, e.g. reloading, events and user scripts, is in [Under the Hood](./README.md). How to write Objective-C hooks is in [Objective-C Hook Declaration](../objc-hook-declaration.md).

<!-- TOC -->

- [Overview](#overview)
- [Life of a Hook](#life-of-a-hook)
  - [Resolve the Class](#resolve-the-class)
  - [Resolve the Method](#resolve-the-method)
  - [Install the Hook](#install-the-hook)
  - [Swizzling](#swizzling)
    - [When frooky Swizzles](#when-frooky-swizzles)
    - [The Swizzle](#the-swizzle)
  - [Timing](#timing)
- [Filters](#filters)
  - [Caller Filters](#caller-filters)
    - [Which Listener a Method Gets](#which-listener-a-method-gets)
  - [Argument Filters](#argument-filters)
- [Decoders](#decoders)
  - [Structs](#structs)
  - [Objects](#objects)
- [Capture](#capture)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`ObjcHookManager` resolves and installs Objective-C hooks. It uses [frida-objc-bridge](https://github.com/frida/frida-objc-bridge) to look up classes and methods and to read objects, but not to hook: an Objective-C method is native code, its **implementation** (IMP), which frooky hooks like a native function. An Objective-C hook declaration names a class (or a class pattern) and a method (or a selector pattern); it installs one hook per implementation it resolves to, e.g. one for `-init` and one for `+init` if the declaration doesn't say which.

frooky hooks an implementation in one of two ways:

- **Interceptor:** Frida's Interceptor patches the implementation's code, with one listener per implementation for all its hooks (`FunctionListeners`, see [Several Hooks on One Method or Function](./README.md#several-hooks-on-one-method-or-function)). Used wherever it can patch the implementation: the app's own classes, and on a jailbroken device or in the iOS Simulator also Apple's frameworks.
- **Swizzling:** frooky points the method at a `NativeCallback` of its own, which calls the original implementation (`class_replaceMethod()`). Used where the Interceptor can't patch the code, e.g. Apple's frameworks in the dyld shared cache with Frida Gadget on a device that isn't jailbroken, see [Swizzling](#swizzling).

The Interceptor records more: methods of other classes that share the implementation are recorded too. It can also check a `callerFilter` in native code, see [Which Listener a Method Gets](#which-listener-a-method-gets). frooky logs at debug level which one each implementation got and why (`frooky -vv`), e.g. `+[NSString stringWithUTF8String:]: swizzled, as the Interceptor can't patch its implementation: ...`.

The types of a method's arguments come from its **type encoding**, e.g. `v32@0:8@16q24`, which the runtime keeps for every method. The decoders read the argument registers themselves, by these types, see [Decoders](#decoders).

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts)
- [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts)
- [`iosHookKinds.ts`](../../frooky/agent/src/ios/iosHookKinds.ts), [`inputObjcHookCollection.ts`](../../frooky/agent/src/shared/inputParsing/inputObjcHookCollection.ts)

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|class| loaded{"registered in the<br/>Objective-C runtime?"}
    loaded -->|yes| found(["found"])
    loaded -->|no| wait(["waiting"])
    wait -->|"a module loads<br/>that has it"| found
    pat(( )) -->|"pattern or<br/>includeSubclasses"| match["match the loaded classes,<br/>then those of each module<br/>that loads"]
    match -->|a match| found
    match -->|no match| wait
    found --> m["the methods the class<br/>implements itself"]
    m -->|exists| hooks(["one hook per<br/>implementation"])
    m -->|missing| nf(["not found"])
```

### Resolve the Class

`ObjcHookManager.resolveHooks()` groups the declarations by their class, and by `includeSubclasses`, and looks each group up once, no matter how many hooks target it. The lookup goes through `lookUpTypes()`, which looks the class up right away and, if needed, again whenever a module loads (see [iOS](./README.md#ios-no-targetready)):

- **A class name**, e.g. `NSUserDefaults`, is looked up in the runtime with `ObjC.classes[name]`. If it isn't registered, the declaration is `waiting` until a module load brings it. A class registered at run time without a module load, e.g. with `objc_allocateClassPair()`, isn't found until the next module load.
- **A class pattern**, e.g. `MyApp*Controller`, is matched against the names of every registered class (`objc_getClassList()` via `loadedObjcClassNames()`), listed once per resolution pass and shared by all patterns of the hook file; `ObjC.enumerateLoadedClassesSync()` isn't used because `ModuleMap.findPath(class_getName(cls))` misses dyld shared cache classes whose name strings live in `__OBJC_RO`. After that, it keeps matching for the rest of the session: on each module load, against the classes of the newly loaded images (`objc_copyImageNames()` and `objc_copyClassNamesForImage()` in `objcClassNamesInModules()`), or against `loadedObjcClassNames()` when more than two Objective-C images load at once (each `objc_copyClassNamesForImage()` call scans the full runtime class table). The hooks of later matches are added to the same declaration.
- **`includeSubclasses: true`** adds every loaded subclass of the class, direct or not, including subclasses registered at run time (`loadedSubclasses()`). It keeps looking on module loads like a pattern, so subclasses that load later are hooked too.

A lookup that found its class and has no pattern and no `includeSubclasses` stops: it doesn't listen to module loads any more.

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`resolveHooks()`, `loadedClassesMatching()`)
- [`objcClasses.ts`](../../frooky/agent/src/ios/objc/objcClasses.ts) (`loadedObjcClassNames()`, `objcClassNamesInModules()`)
- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (`lookUpTypes()`)
- [`moduleRegistry.ts`](../../frooky/agent/src/gum/moduleRegistry.ts) (`onLoadSettled()`)
- [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts) (`loadedSubclasses()`)

### Resolve the Method

For each class found, `resolveMethods()` finds the methods the class **implements itself**, not the ones it inherits:

1. The method is split into its kind and selector (`parseObjcMethodName()`): `- setObject:forKey:` is an instance method, `+ defaultManager` a class method, `init` either.
2. **A selector** is registered (`sel_registerName()`) and looked up as an instance method on the class and as a class method on its metaclass. A class implements it itself if `class_getInstanceMethod()` returns another method than for its superclass (`implementsOwnSelector()`).
3. **A selector pattern**, e.g. `set*`, is matched against the class's own methods (`$ownMethods`).
4. For each method, `resolveMethod()` reads its type encoding (`method.types`) and parses it (`parseObjcMethodEncoding()`) into a return type and the types of the explicit arguments, without `self` and `_cmd`. Without `params`, the parameters are built from these types, with the decoder settings of the declaration. With `params`, there must be one per argument, else the method is skipped with a warning. The declared types are then the ones the values are decoded as. A method returning `void` gets no return value.

The hook keeps the encoded types as well (`encodedArgTypes`, `encodedReturnType`). They, not the declared ones, decide where each value is: in a floating-point register (`float`, `double`), a general-purpose one, or on the stack once these are used up (`planMethodArgSlots()`). If a declared type would be in the other kind of register, e.g. `int` for a `double`, frooky warns, reads the value from the register the encoding gives and decodes its bits as the declared type.

The hook keeps the method's implementation (its IMP, the code) and its handle (the `Method` of the class). Two warnings tell what a hook won't or will also record:

- **Overriding subclasses:** without a pattern and without `includeSubclasses`, frooky warns once per hook if loaded subclasses implement the method again (`subclassesOverriding()`), e.g. the private subclasses of a class cluster like `NSData`: their calls run another implementation and aren't recorded. For more than 10 methods, e.g. of a selector pattern, it reads the method lists of the subclasses once instead of looking up each method in each subclass.
- **Shared implementations:** frooky warns if other methods of the class share the hooked implementation (`ownMethodsByImplementation()`), e.g. as the linker of a release build folds methods of the same machine code into one. The Interceptor hooks the code, so the hook records their calls too, as calls of its own method. Methods of other classes may share it too; frooky doesn't look for them.

A class without the method logs `No class matching '...' implements ...`, and the declaration is `not found`.

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`resolveMethods()`, `resolveMethod()`, `warnAboutOverridingSubclasses()`, `warnAboutSharedImplementations()`)
- [`objcTypeEncoding.ts`](../../frooky/agent/src/ios/objc/objcTypeEncoding.ts) (`parseObjcMethodEncoding()`)
- [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts) (`subclassesOverriding()`)
- [`objcMethodImplementations.ts`](../../frooky/agent/src/ios/objc/objcMethodImplementations.ts)

### Install the Hook

`registerHooks()` installs each hook (`install()`): it resolves the decoders of the parameters and the return value once (see [Decoders](#decoders)), creates its `NativeCallerFilter` if it has a `callerFilter`, and builds the hook's `enter` and `leave` callbacks (`createCallbacks()`), which plan once where each argument is from the encoded types (`planArgSlots()`) and whether the event is recorded on enter or on leave. Then it decides how to hook:

- If the method is swizzled already, it adds the hook to the method's swizzle; if the implementation has an Interceptor listener already, to the listener. The first hook of an implementation decides for the later ones.
- Otherwise it picks the mechanism (`addHook()`, see [When frooky Swizzles](#when-frooky-swizzles)), adds the hook and logs the choice at debug level.

A hook is described as `-[Class selector]` or `+[Class selector]` in logs and the hook statistics. Unhooking removes the hook from its listener or swizzle; the last hook of a method detaches the listener or restores the original implementation.

**Source:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`install()`, `createCallbacks()`, `unregisterHooks()`)

### Swizzling

The implementations of Apple's frameworks are in the dyld shared cache. On a device that isn't jailbroken, with Frida Gadget, the Interceptor can't patch that code. Swizzling changes the `Method` in the Objective-C runtime's writable metadata instead, which works there.

Every method is a `Method` in the runtime, `{ selector, type encoding, IMP }`, where the IMP points to its code. A message such as `[NSString stringWithUTF8String:s]` is a call of `objc_msgSend()`, which looks the selector's `Method` up in the receiver's class and jumps to its IMP. The Interceptor patches the code the IMP points to; a swizzle changes the IMP of the `Method` and leaves the code as it is:

**Interceptor:**

```mermaid
sequenceDiagram
    participant app as App code
    participant rt as objc_msgSend()
    participant frida as Frida trampoline
    participant code as Original code (IMP)
    app->>rt: [NSString stringWithUTF8String:s]
    rt->>rt: look up the Method (IMP unchanged)
    rt->>code: jump to the IMP
    code->>frida: patched first instructions jump away
    frida->>frida: onEnter: callerFilter on the return address,<br/>unsafe-context check, stack trace, decode arguments
    frida->>code: relocated first instructions, then the rest
    code-->>frida: return
    frida->>frida: onLeave: decode return value and out arguments
    frida-->>app: return
```

**Swizzle:**

```mermaid
sequenceDiagram
    participant app as App code
    participant rt as objc_msgSend()
    participant cb as frooky's NativeCallback
    participant code as Original code (IMP)
    app->>rt: [NSString stringWithUTF8String:s]
    rt->>rt: look up the Method (IMP = NativeCallback)
    rt->>cb: jump to the NativeCallback
    cb->>cb: callerFilter on the return address,<br/>unsafe-context check, stack trace, decode arguments
    cb->>code: call the original IMP (NativeFunction)
    code-->>cb: return (code unchanged)
    cb->>cb: decode return value and out arguments
    cb-->>app: return
```

- **Interceptor:** every call of the code runs the hook, also through another `Method` with the same IMP. Frida passes the call's CPU context and return address, so the caller filter needs no stack walk.
- **Swizzle:** only the calls through this `Method` run the hook, also those of subclasses that inherit it; a `Method` of another class with the same IMP still jumps to the original code. `objc_msgSend()` jumps into the `NativeCallback`, so the callback's return address is the caller's, which the caller filter needs, but there is no CPU context of the call to walk the stack from (see [Stack Traces](#stack-traces)). Unhooking points the `Method` at the original IMP again.

#### When frooky Swizzles

Frida has no API that tells whether the Interceptor can patch an address: Gadget's `Process.codeSigningPolicy` comes from its config (`code_signing`, default `optional`) and is `optional` on a jailbroken device and on a jailed one with a debugger attached alike, and nothing tells Gadget from frida-server. So frooky tries the Interceptor and swizzles where it fails. A method can be swizzled if Frida can pass on every argument and the return value of its type encoding (`swizzleCallTypes()`). It can't for a union, a bit field, a vector or a C++ class by value. Such a method gets the Interceptor, or no hook and a warning if it belongs to iOS and `Process.codeSigningPolicy` is `required`: attaching wouldn't fail there, but no call would be seen. A method that can be swizzled is swizzled without trying the Interceptor:

- if `Process.codeSigningPolicy` is `required`, as the Interceptor isn't available then, also for the app's own methods;
- if the Interceptor failed to patch another implementation of the same module before, e.g. of the dyld shared cache's `Foundation`.

Otherwise frooky attaches the Interceptor and swizzles the method if `Interceptor.attach()` throws, and remembers the module. A patch that succeeds but makes the app crash when the code runs, e.g. with Gadget on a jailed device without a debugger and `code_signing: optional`, can't be detected.

The agent tests force swizzling with `new ObjcHookManager(..., { mechanism: "swizzle" })`, so the swizzled path is tested in the iOS Simulator, where the Interceptor works.

#### The Swizzle

`ObjcSwizzler` keeps one swizzle per `Method`, for all its hooks:

1. It builds a `NativeCallback` with the method's signature: `self` and `_cmd` as pointers, then one slot per argument, `float`, `double` or a pointer-sized integer (`argSlotType()`), and the return type the same way. An integer on the stack has its own size instead (`callbackArgTypes()`), as iOS packs the arguments there and the original implementation must get them in the same place. A method with a struct by value is called with the exact types of its type encoding instead, a struct as the list of its fields (`layoutFromEncoding()`, `fridaTypeOf()`): `{CGSize=dd}` becomes `["double", "double"]`, from which libffi knows the registers. Frida gives the callback such a struct as an array, which `writeStruct()` writes back into memory for the decoder. Frida's libffi puts a struct whose fields are all smaller than 8 bytes (except 1 to 4 `float`) on the stack in another place than Clang does, so frooky doesn't swizzle a method that gets one there (`canPassOnStructs()`). The signature comes from the method's type encoding, never from declared `params`: a declared type in another register than the real one would make the callback and the call of the original implementation pass the arguments in the wrong registers. So every hook on the method shares it, whatever its `params` declare.
2. It builds a `NativeFunction` for the original implementation with the same signature, and points the method at the callback with `class_replaceMethod()`. `method_setImplementation()` would do the same, but doesn't know the method's class and so flushes the method caches of all classes, about 2 ms per method on an iPhone.
3. On each call, the callback enters the re-entry guard, and while it holds it, checks each hook's `callerFilter` against its own return address. For the first hook that passes and records stack traces, it checks for [unsafe calls](#stack-traces) and, if the walk is safe, walks the stack once for all hooks (`swizzledStackFrames()`). Each hook that passes decodes its `in` arguments, each from the raw bits of its register, by the hook's declared types. Then it calls the original implementation, and lets each hook decode its return value and `out` arguments.
4. The last hook removed restores the original implementation. Before frooky detaches, `prepareDetach()` restores every swizzled method (`restoreAll()`), and nothing is swizzled afterwards.

A restored method's callback is kept until no thread can be inside it: a thread that `objc_msgSend` already sent to it, or that is in the original implementation, still returns through the callback, whose code is freed when the script unloads. It is released once no call is in it and none has left it for 1s; `prepareDetach()` waits up to 3s for that, see [Detaching](./README.md#detaching).

A swizzle hooks the method of one class: a subclass that inherits the method runs the swizzled one, but a method of another class that shares the implementation isn't recorded, unlike with the Interceptor.

**Sources:**

- [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) (`canSwizzleObjcMethod()`, `ObjcSwizzler`, `restoreAll()`)
- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`addHook()`, `swizzleReason()`, `prepareDetach()`)
- [`nativeStackTrace.ts`](../../frooky/agent/src/gum/nativeStackTrace.ts) (`swizzledStackFrames()`)

### Timing

iOS has no `targetReady` point (see [iOS](./README.md#ios-no-targetready)):

- A class that is registered when the hook file loads is hooked right away, before `loadFrookyConfigs` returns, i.e. before a spawned app is resumed. That covers the classes of the app's main executable and of the frameworks it links.
- A class of a module that loads later is hooked on the JS thread, 50ms after the last module load settled. Its first calls, e.g. from the module's `+load` methods or initializers, can happen before that and are missed.

## Filters

### Caller Filters

An Objective-C hook's `callerFilter` matches the module of the **direct caller**, like a native hook's, with the same `NativeCallerFilter` and its address ranges (see [Native Hooks: Caller Filters](./native.md#caller-filters)).

- **Interceptor:** the filter compares the call's return address with the ranges, before the re-entry guard and before anything is decoded. Where it can, frooky does this in native code, with the CModule listener of native hooks: a call of a hot method like `-[NSString length]` that no filter matches then never enters JavaScript. See [Which Listener a Method Gets](#which-listener-a-method-gets).
- **Swizzled:** the callback compares its own return address with the ranges, in JavaScript and before anything is decoded or any stack is walked. `objc_msgSend()` jumps to the implementation, so that address is in the code that sent the message. It is known in every call, also in [unsafe calls](#stack-traces).

Messages sent through `objc_msgSend` have their sender's code as the direct caller, e.g. `MyApp` for `[defaults setObject:forKey:]` in the app's code; a call through a framework method has that framework as the caller. See [Caller Filters](../filters-and-stack-traces.md#caller-filters) for examples.

#### Which Listener a Method Gets

A method hooked with the Interceptor gets one listener for all of its hooks (`FunctionListeners`). That is a `NativeFilteredListener`, the CModule listener of [native hooks](./native.md#the-path-of-a-native-call), if all of its hooks allow it, else a JS listener that checks each hook's filter in `enter`:

| All hooks of the method...                          | Why                                                                                                                                                                                                |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| have a `callerFilter`                               | a hook without one records every call, which has to enter JavaScript anyway                                                                                                                        |
| don't record stack traces                           | the stack walk needs Frida's own `CpuContext` of the call, which only the JS listener has                                                                                                          |
| set no values ([`set`](../set-values.md))           | the CModule passes copies of the arguments and the return value, so writing them changes nothing                                                                                                   |
| read no `float` or `double` values, or run on arm64 | they are in the FP registers: the CModule passes the address of the call's registers on, which frooky reads only on arm64 (`cpuContextAt()`), as on every iOS device and Simulator frooky supports |
| read at most 16 arguments                           | the CModule passes up to 16 arguments on: `self`, `_cmd` and the arguments in general-purpose registers                                                                                            |

Swizzled methods aren't affected: they check the filter in their callback, see above. With a custom `attach` (`ObjcHookOptions`, in the agent tests), frooky checks the filters in JavaScript, as the `NativeFilteredListener` attaches with Frida's Interceptor itself.

As for native hooks, frooky checks the rules again when hooks are added or removed, and swaps the listener, e.g. to the JS listener while a second hook file adds a hook with `nativeStackTrace: true` to the same method, and back once it's removed. The calls the CModule drops are counted in the `Filtered` column of the hook statistics, and with `-vv` frooky logs which listener a method got and why:

```text
DEBUG  Caller filter on -[NSString length]: checked in native code
DEBUG  Caller filter on -[NSUserDefaults setObject:forKey:]: checked in JS, as a hook records stack traces
```

If the CModule can't be compiled, as on an iPhone without a jailbreak, every method gets the JS listener, see [Compiled C Code](./README.md#compiled-c-code).

**Sources:**

- [`functionListeners.ts`](../../frooky/agent/src/gum/functionListeners.ts) (which listener a method gets)
- [`nativeFilteredListener.ts`](../../frooky/agent/src/gum/nativeFilteredListener.ts) (the CModule, `cpuContextAt()`)

### Argument Filters

`argFilter` works as for every hook kind, see [Argument Filters](./README.md#argument-filters). An object declared as `id` is decoded with its class (`{ type: "NSString", value: "abc" }`), which the filter unwraps to the value. There are no blocked Objective-C methods.

## Decoders

`ObjcDecoderResolver` picks each decoder when the hook is installed, from the parameter's type: the one in the type encoding, e.g. `id`, `NSString *`, `q` or `B`, or the declared one. `objcValueKind()` sorts the type into one of these kinds:

| Kind            | Types, e.g.                                                               | Decoder                                                                          | Output                                                                    |
| --------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `c`             | `int`, `long long`, `BOOL`, `NSInteger`, `CGFloat`, `char *`, `SecKeyRef` | the native decoder of its C type, e.g. `bool` for `BOOL`, `long` for `NSInteger` | as for a [native hook](./native.md#decoders), with the declared type name |
| `object`        | `id`, `instancetype`, `NSString *`, `id<NSCopying>`                       | `ObjcObjectDecoder`                                                              | the object by its runtime class, see [Objects](#objects)                  |
| `objectPointer` | `NSError **`, `id *`                                                      | `ObjcObjectPointerDecoder`                                                       | the object it points to, e.g. an `out` error                              |
| `selector`      | `SEL`                                                                     | `ObjcSelectorDecoder`                                                            | its name, e.g. `setObject:forKey:`                                        |
| `class`         | `Class`                                                                   | `ObjcClassDecoder`                                                               | its name                                                                  |
| `block`         | a block (`@?`)                                                            | `NativeFallbackDecoder`                                                          | its address                                                               |
| `unsupported`   | a struct passed by value, e.g. `CGRect`                                   | `ObjcStructDecoder`                                                              | its fields, see [Structs](#structs)                                       |
|                 | a union, bit field, vector or C++ class passed by value                   | `ObjcUnsupportedDecoder`                                                         | `[union Value not decoded]`                                               |

A Foundation or CoreGraphics name of a C type is mapped to it first (`C_TYPE_ALIASES`), e.g. `BOOL` to `bool` (on arm64, `BOOL` is a C `bool`), `CGFloat` and `NSTimeInterval` to `double`, `unichar` to `uint16`. A type name frooky doesn't know, e.g. a typedef such as `SecKeyRef` or an enum such as `NSComparisonResult`, is decoded as its raw value by the native decoders. So `slice` and the native decoders, e.g. `decoder: fd`, work for C values as for native hooks.

A `decoder:` of an object is one of `string` (`ObjcDescriptionDecoder`: an `NSData` as UTF-8 text, any other object as its `-description`), `hex` (`ObjcHexDecoder`: the bytes of an `NSData`, or the UTF-8 of a string or a `-description`) or `base64` (`ObjcBase64Decoder`); any other decoder on an object is an error when the hook is installed.

**Sources:**

- [`objcDecoderResolver.ts`](../../frooky/agent/src/ios/objc/decoders/objcDecoderResolver.ts)
- [`objcTypes.ts`](../../frooky/agent/src/ios/objc/objcTypes.ts) (`objcValueKind()`, `C_TYPE_ALIASES`, `argSlotType()`)
- [`objcTypeEncoding.ts`](../../frooky/agent/src/ios/objc/objcTypeEncoding.ts) (type encodings to type names and struct layouts)

### Structs

`layoutFromEncoding()` works out the size, the alignment and the offset of each field from the type encoding, e.g. `{_NSRange=QQ}`. `ObjcStructDecoder` reads the fields at these offsets and adds the names it knows (`FIELD_NAMES`), as the encoding of a method has none.

With the Interceptor, frooky reads the registers itself, so `planArgPlaces()` follows [Apple's arm64 calling convention](https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms):

| Struct                            | Argument                                                                | Return value                                      |
| --------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------- |
| 1 to 4 `float` or 1 to 4 `double` | one floating-point register each, or all on the stack if they don't fit | `s0` to `s3` or `d0` to `d3`                      |
| any other, up to 16 bytes         | one or two general-purpose registers, or on the stack                   | `x0` and `x1`                                     |
| any other, larger                 | the address of a copy, passed like a pointer                            | at the address in `x8` when the method is entered |

frooky can't work that out for a union, a bit field, a vector or a C++ class. So the arguments after one get the `ObjcUnsupportedDecoder` too, e.g. `[id not decoded]`.

**Sources:**

- [`objcStructs.ts`](../../frooky/agent/src/ios/objc/objcStructs.ts) (`planArgPlaces()`, `readStructArg()`, `readReturnedStruct()`)
- [`objcStructDecoder.ts`](../../frooky/agent/src/ios/objc/decoders/objcStructDecoder.ts) (`FIELD_NAMES`)

### Objects

The declared type of an object says little (`id`, or a class cluster's public class while the object has a private one), so `ObjcObjectDecoder` decodes each object by its runtime class, like a Java `ReferenceTypeDecoder`. It sends the messages for that, e.g. `length` and `UTF8String`, straight through `objc_msgSend()` (`objcMessages.ts`), as every new `ObjC.Object` looks its methods up again. `classInfo()` walks the object's class and its superclasses once per runtime class and finds the first Foundation class it knows; the object's type in the output is that public class, e.g. `NSString` for `__NSCFString`, `NSTaggedPointerString` or `NSPathStore2`:

| Family                             | Output                                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `NSString`                         | the text, at most `maxLength` UTF-16 code units, only that much copied out                   |
| `NSData`                           | printable UTF-8 text or hex (`byteFormat`), at most `maxLength` bytes                        |
| `NSNumber`                         | a boolean, a number, or a decimal string for a 64-bit integer beyond 2^53, by its `objCType` |
| `NSArray`, `NSOrderedSet`, `NSSet` | the elements, each decoded by its class, up to `maxItems` and `maxDepth`                     |
| `NSDictionary`                     | an object of the entries, the keys by their `-description`, up to `maxItems` and `maxDepth`  |
| `NSURL`                            | its `absoluteString`                                                                         |
| `NSNull`                           | `null`                                                                                       |
| anything else                      | its `-description`, at most `maxLength` characters                                           |

A value declared as `id` or `instancetype` keeps its class in the output, e.g. `{ type: "NSString", value: "abc" }`; a value declared with a class, e.g. `NSString *`, is just its value. A class object (as opposed to an instance) is output as `{ type: "Class", value: "<name>" }`.

Decoding sends messages to the app's objects, e.g. `-length`, `-count` or `-description`, on the app's thread. They run without frooky's hooks (see [Capture an Event](./README.md#capture-an-event)). `-description` of the app's own classes is the app's code and can do anything. See [Decoders for Objective-C Hooks](../decoders-objc.md).

**Source:**

- [`objcObjectDecoder.ts`](../../frooky/agent/src/ios/objc/decoders/objcObjectDecoder.ts) (`decodeObject()`, `classInfo()`)

## Capture

A recorded call of an Objective-C hook goes through the [common steps](./README.md#capture-an-event). With the Interceptor (`enter` and `leave` in `createCallbacks()`):

1. **On enter:** the `callerFilter` first, then the re-entry guard. The arguments are read from the call's registers and stack: the integer and pointer arguments and those on the stack from Frida's `args`, after `self` and `_cmd`, the `float` and `double` arguments in FP registers from the CPU context (`collectArgs()`), the same way as for native hooks. Then the `in` arguments are decoded and checked against their `argFilter`, then the stack trace is built if the hook needs one, so an `argFilter` saves the stack walk.
2. **The original runs** and returns to the Interceptor.
3. **On leave:** a `float` or `double` return value is read from the FP register, any other from Frida's return value. The return value is decoded first, then the `out` arguments, e.g. an `NSError **`, whose pointer was kept from enter.
4. **Event:** `ObjcHookEvent` with `objcClass`, `method` (the selector) and `methodType` (`instance` or `class`), and for an instance method a hash of `self`'s address as `hashCode`, which tells calls on the same object apart.

A method returning `void` without `out` parameters records its event on enter and has no leave callback. A swizzled method goes through the same decoding in `enterSwizzled()` and `leaveSwizzled()`, with the arguments the `NativeCallback` received.

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`createCallbacks()`, `leave()`)
- [`nativeFloatArgs.ts`](../../frooky/agent/src/gum/nativeFloatArgs.ts) (`planArgSlots()`, `collectArgs()`, `readFloatArgBits()`)
- [`objcHookEvent.ts`](../../frooky/agent/src/ios/objc/hook/objcHookEvent.ts)

## Stack Traces

An Objective-C hook captures native frames only, with `nativeStackTrace: true`; `javaStackTrace` has no effect. `IosStackTrace` symbolizes the frames, so Objective-C methods show up by their names, e.g. `-[NSURLSession dataTaskWithRequest:] (CFNetwork:0x1a2b3c)`.

- **Interceptor:** the stack is walked from the call's CPU context (`nativeStackFrames()`), after `detectUnsafeContext()`. On `signal-stack` or `low-stack`, the stack trace is skipped with that reason; `linker-busy` and `before-ready` don't occur on iOS (see [Native Hooks: Unsafe Calls](./native.md#unsafe-calls)).
- **Swizzled:** there is no CPU context of the call, so the stack is walked from inside the `NativeCallback` (`swizzledStackFrames()`), and the frames before the first one in a loaded module (Frida's detour) are dropped. One walk serves all hooks of the call that pass their `callerFilter`, up to the largest `maxStackFrames` of them. Before it, `detectUnsafeContext()` checks the call once, with the callback's context (Frida's `CallbackContext`), whose `sp` is on the calling thread's stack. On `signal-stack` or `low-stack` nothing is walked: the stack trace is skipped with that reason, as on the Interceptor path.

**Sources:**

- [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)
- [`nativeStackTrace.ts`](../../frooky/agent/src/gum/nativeStackTrace.ts) (`swizzledStackFrames()`)
- [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts), [`unsafeContext.ts`](../../frooky/agent/src/gum/unsafeContext.ts) (`detectUnsafeContext()`)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                         | Cached per                                                     | Where                                              |
| ------------------------------------------------------------ | -------------------------------------------------------------- | -------------------------------------------------- |
| Class lookup                                                 | class name and `includeSubclasses`, for all hooks that name it | `ObjcHookManager.resolveHooks()`                   |
| Names of the loaded classes, for patterns                    | resolution pass, and number of loaded classes                  | `ObjcHookManager.resolveHooks()`, `objcClasses.ts` |
| Own methods of a class by implementation                     | class, per resolution pass                                     | `ownMethodsByImplementation()`                     |
| Index of direct subclasses                                   | number of loaded classes: rebuilt when it changes              | `objcSubclasses.ts`                                |
| Subclasses of a class                                        | class, until the index is rebuilt                              | `objcSubclasses.ts`                                |
| Argument slots, decoders and whether to record on leave      | hook, when it is installed                                     | `ObjcHookManager.createCallbacks()`                |
| Family and public name of an object's class                  | runtime class                                                  | `classInfo()`                                      |
| Signature, original implementation and callback of a swizzle | method                                                         | `ObjcSwizzler`                                     |

**Source:** the files in the `Where` column
