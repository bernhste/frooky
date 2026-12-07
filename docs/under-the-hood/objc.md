# Under the Hood: Objective-C Hooks (iOS, Beta)

How frooky hooks methods of Objective-C classes (`objcClass:` collections) on iOS. Objective-C hooks are beta: this page describes what the source does, not all of it is tested on devices yet. What all hook kinds share, e.g. reloading, events and user scripts, is in [Under the Hood](./README.md). How to write Objective-C hooks is in [Objective-C Hook Declaration](../objc-hook-declaration.md).

<!-- TOC -->

- [Overview](#overview)
- [Life of a Hook](#life-of-a-hook)
  - [Resolve the Class](#resolve-the-class)
  - [Resolve the Method](#resolve-the-method)
  - [Install the Hook](#install-the-hook)
  - [Swizzling](#swizzling)
  - [Timing](#timing)
- [Filters](#filters)
  - [Caller Filters](#caller-filters)
  - [Argument Filters](#argument-filters)
- [Decoders](#decoders)
  - [Objects](#objects)
- [Capture](#capture)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`ObjcHookManager` resolves and installs Objective-C hooks. It uses [frida-objc-bridge](https://github.com/frida/frida-objc-bridge) to look up classes and methods and to read objects, but not to hook: an Objective-C method is native code, its **implementation** (IMP), which frooky hooks like a native function. An Objective-C hook declaration names a class (or a class pattern) and a method (or a selector pattern); it installs one hook per implementation it resolves to, e.g. one for `-init` and one for `+init` if the declaration doesn't say which.

frooky hooks an implementation in one of two ways:

- **Interceptor:** Frida's Interceptor patches the implementation's code, with one listener per implementation for all its hooks (`FunctionListeners`, see [Several Hooks on One Method or Function](./README.md#several-hooks-on-one-method-or-function)). Used for the app's own classes.
- **Swizzling:** frooky points the method at a `NativeCallback` of its own, which calls the original implementation (`method_setImplementation()`). Used for the classes of Apple's frameworks, whose code is in the dyld shared cache, see [Swizzling](#swizzling).

The types of a method's arguments come from its **type encoding**, e.g. `v32@0:8@16q24`, which the runtime keeps for every method. The decoders read the argument registers themselves, by these types, see [Decoders](#decoders).

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts)
- [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts)
- [`objcHookNormalizer.ts`](../../frooky/agent/src/ios/objc/hook/objcHookNormalizer.ts), [`inputObjcHookCollection.ts`](../../frooky/agent/src/shared/inputParsing/inputObjcHookCollection.ts)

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

`ObjcHookManager.resolveHooks()` groups the declarations by their class, and by `includeSubclasses`, and looks each group up once, no matter how many hooks target it. The lookup goes through `lookUpTypes()`, which looks the class up right away and, if needed, again whenever a module loads (see [iOS](./README.md#ios-beta)):

- **A class name**, e.g. `NSUserDefaults`, is looked up in the runtime with `ObjC.classes[name]`. If it isn't registered, the declaration is `waiting` until a module load brings it. A class registered at run time without a module load, e.g. with `objc_allocateClassPair()`, isn't found until the next module load.
- **A class pattern**, e.g. `MyApp*Controller`, is matched against the names of every loaded class (`ObjC.enumerateLoadedClassesSync()`), listed once per resolution pass and shared by all patterns of the hook file. After that, it keeps matching for the rest of the session: on each module load, against the classes of the newly loaded modules only (`ownedBy` a `ModuleMap` of them). The hooks of later matches are added to the same declaration.
- **`includeSubclasses: true`** adds every loaded subclass of the class, direct or not, also subclasses registered at run time, which `enumerateLoadedClassesSync()` doesn't list (`loadedSubclasses()`). It keeps looking on module loads like a pattern, so subclasses that load later are hooked too.

A lookup that found its class and has no pattern and no `includeSubclasses` stops: it doesn't listen to module loads any more.

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`resolveHooks()`, `loadedClassesMatching()`)
- [`typeLookup.ts`](../../frooky/agent/src/ios/typeLookup.ts) (`lookUpTypes()`)
- [`moduleLoads.ts`](../../frooky/agent/src/ios/moduleLoads.ts)
- [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts) (`loadedSubclasses()`)

### Resolve the Method

For each class found, `resolveMethods()` finds the methods the class **implements itself**, not the ones it inherits:

1. The method is split into its kind and selector (`parseObjcMethodName()`): `- setObject:forKey:` is an instance method, `+ defaultManager` a class method, `init` either.
2. **A selector** is registered (`sel_registerName()`) and looked up as an instance method on the class and as a class method on its metaclass. A class implements it itself if `class_getInstanceMethod()` returns another method than for its superclass (`implementsOwnSelector()`).
3. **A selector pattern**, e.g. `set*`, is matched against the class's own methods (`$ownMethods`).
4. For each method, `resolveMethod()` reads its type encoding (`method.types`) and parses it (`parseObjcMethodEncoding()`) into a return type and the types of the explicit arguments, without `self` and `_cmd`. Without `params`, the parameters are built from these types, with the declaration's `decoderSettings`. With `params`, there must be one per argument, else the method is skipped with a warning. The declared types are then the ones the values are decoded as. A method returning `void` gets no return value.

The hook keeps the encoded types as well (`encodedArgTypes`, `encodedReturnType`). They, not the declared ones, decide where each value is: in a floating-point register (`float`, `double`) or a general-purpose one (`argSlotType()`). If a declared type would be in the other kind of register, e.g. `int` for a `double`, frooky warns, reads the value from the register the encoding gives and decodes its bits as the declared type.

The hook keeps the method's implementation (its IMP, the code) and its handle (the `Method` of the class). Two warnings tell what a hook won't or will also record:

- **Overriding subclasses:** without a pattern and without `includeSubclasses`, frooky warns once per hook if loaded subclasses implement the method again (`subclassesOverriding()`), e.g. the private subclasses of a class cluster like `NSData`: their calls run another implementation and aren't recorded.
- **Shared implementations:** frooky warns if other methods of the class share the hooked implementation (`ownMethodsByImplementation()`), e.g. as the linker of a release build folds methods of the same machine code into one. The Interceptor hooks the code, so the hook records their calls too, as calls of its own method. Methods of other classes may share it too; frooky doesn't look for them.

A class without the method logs `No class matching '...' implements ...`, and the declaration is `not found`.

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`resolveMethods()`, `resolveMethod()`, `warnAboutOverridingSubclasses()`, `warnAboutSharedImplementations()`)
- [`objcTypeEncoding.ts`](../../frooky/agent/src/ios/objc/objcTypeEncoding.ts) (`parseObjcMethodEncoding()`)
- [`objcSubclasses.ts`](../../frooky/agent/src/ios/objc/objcSubclasses.ts) (`subclassesOverriding()`)
- [`objcMethodImplementations.ts`](../../frooky/agent/src/ios/objc/objcMethodImplementations.ts)

### Install the Hook

`registerHooks()` installs each hook (`install()`): it resolves the decoders of the parameters and the return value once (see [Decoders](#decoders)), creates its `NativeCallerFilter` if it has a `callerFilter`, and builds the hook's `enter` and `leave` callbacks (`createCallbacks()`), which plan once where each argument is from the encoded types (`planArgSlots()`) and whether the event is recorded on enter or on leave. Then it decides how to hook:

- If the method should be swizzled (`shouldSwizzleObjcMethod()`), it adds the hook to the method's swizzle, see [Swizzling](#swizzling).
- Otherwise it adds the hook to the Interceptor listener of the implementation's address.

A hook is described as `-[Class selector]` or `+[Class selector]` in logs and the hook statistics. Unhooking removes the hook from its listener or swizzle; the last hook of a method detaches the listener or restores the original implementation.

**Source:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`install()`, `createCallbacks()`, `unregisterHooks()`)

### Swizzling

The implementations of Apple's frameworks are in the dyld shared cache. On a device that isn't jailbroken, with Frida Gadget, the Interceptor can't patch that code. Swizzling changes the `Method` in the Objective-C runtime's writable metadata instead, which works there.

`shouldSwizzleObjcMethod()` swizzles a method if its implementation is in a module under `/System/Library/` or `/usr/lib/` and none of the arguments or the return value of its type encoding is a struct, union or array passed by value. It decides by the module's path only, so system methods are swizzled on every device, also where the Interceptor would work.

`ObjcSwizzler` keeps one swizzle per `Method`, for all its hooks:

1. It builds a `NativeCallback` with the method's signature: `self` and `_cmd` as pointers, then one slot per argument, `float`, `double` or a pointer-sized integer (`argSlotType()`), and the return type the same way. The signature comes from the method's type encoding, never from declared `params`: a declared type in another register than the real one would make the callback and the call of the original implementation pass the arguments in the wrong registers. So every hook on the method shares it, whatever its `params` declare.
2. It builds a `NativeFunction` for the original implementation with the same signature, and points the method at the callback (`method_setImplementation()`).
3. On each call, the callback enters the re-entry guard, and while it holds it: if any hook has a `callerFilter` or a stack trace, it takes one stack walk for all of them (`swizzledCaller()`), checks each hook's filter against the first frame that is in a module (the caller, behind Frida's detour frames), and lets each hook that passes decode its `in` arguments, each from the raw bits of its register, by the hook's declared types. Then it calls the original implementation, and lets each hook decode its return value and `out` arguments.
4. The last hook removed restores the original implementation. Before frooky detaches, `prepareDetach()` restores every swizzled method (`restoreAll()`), and nothing is swizzled afterwards.

A restored method's callback is kept until no thread can be inside it: a thread that `objc_msgSend` already sent to it, or that is in the original implementation, still returns through the callback, whose code is freed when the script unloads. It is released once no call is in it and none has left it for 1s; `prepareDetach()` waits up to 3s for that, see [Detaching](./README.md#detaching).

A swizzle hooks the method of one class: a subclass that inherits the method runs the swizzled one, but a method of another class that shares the implementation isn't recorded, unlike with the Interceptor.

**Sources:**

- [`objcSwizzle.ts`](../../frooky/agent/src/ios/objc/hook/objcSwizzle.ts) (`shouldSwizzleObjcMethod()`, `ObjcSwizzler`, `restoreAll()`)
- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`prepareDetach()`)
- [`nativeStackTrace.ts`](../../frooky/agent/src/native/nativeStackTrace.ts) (`swizzledCaller()`, `symbolizeSwizzledFrames()`)

### Timing

iOS has no `targetReady` point (see [iOS](./README.md#ios-beta)):

- A class that is registered when the hook file loads is hooked right away, before `loadFrookyConfigs` returns, i.e. before a spawned app is resumed. That covers the classes of the app's main executable and of the frameworks it links.
- A class of a module that loads later is hooked on the JS thread, 50ms after the last module load settled. Its first calls, e.g. from the module's `+load` methods or initializers, can happen before that and are missed.

## Filters

### Caller Filters

An Objective-C hook's `callerFilter` matches the module of the **direct caller**, like a native hook's, with the same `NativeCallerFilter` and its address ranges (see [Native Hooks: Caller Filters](./native.md#caller-filters)). Objective-C hooks always check it in JavaScript: there is no CModule listener for them.

- **Interceptor:** the filter compares the call's return address (`context.returnAddress`) with the ranges, before the re-entry guard and before anything is decoded.
- **Swizzled:** the callback runs inside `objc_msgSend`'s call, without Interceptor's return address. frooky walks the stack (`swizzledCaller()`, accurate backtracer, else fuzzy) and takes the first frame that is in a loaded module as the caller. So a swizzled hook with a `callerFilter` costs a stack walk per call.

Messages sent through `objc_msgSend` have their sender's code as the direct caller, e.g. `MyApp` for `[defaults setObject:forKey:]` in the app's code; a call through a framework method has that framework as the caller. See [Caller Filters](../additional-features.md#caller-filters) for examples.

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
| `unsupported`   | a struct, union, array or bit field passed by value, e.g. `CGRect`        | `ObjcUnsupportedDecoder`                                                         | `[struct CGRect not decoded]`                                             |

A Foundation or CoreGraphics name of a C type is mapped to it first (`C_TYPE_ALIASES`), e.g. `BOOL` to `bool` (on arm64, `BOOL` is a C `bool`), `CGFloat` and `NSTimeInterval` to `double`, `unichar` to `uint16`. A type name frooky doesn't know, e.g. a typedef such as `SecKeyRef` or an enum such as `NSComparisonResult`, is decoded as its raw value by the native decoders. So `length`, `offset` and the native decoders, e.g. `decoder: fd`, work for C values as for native hooks.

A `decoder:` of an object is one of `string` (`ObjcDescriptionDecoder`: an `NSData` as UTF-8 text, any other object as its `-description`), `hex` (`ObjcHexDecoder`: the bytes of an `NSData`, or the UTF-8 of a string or a `-description`) or `base64` (`ObjcBase64Decoder`); any other decoder on an object is an error when the hook is installed.

The type encoding doesn't describe a struct's layout, so after a struct passed by value frooky can't tell which registers the following arguments are in: these arguments get a null value instead of being read, and decode as `null` or `0`.

**Sources:**

- [`objcDecoderResolver.ts`](../../frooky/agent/src/ios/objc/decoders/objcDecoderResolver.ts)
- [`objcTypes.ts`](../../frooky/agent/src/ios/objc/objcTypes.ts) (`objcValueKind()`, `C_TYPE_ALIASES`, `argSlotType()`)
- [`objcTypeEncoding.ts`](../../frooky/agent/src/ios/objc/objcTypeEncoding.ts) (type encodings to type names)

### Objects

The declared type of an object says little (`id`, or a class cluster's public class while the object has a private one), so `ObjcObjectDecoder` decodes each object by its runtime class, like a Java `ReferenceTypeDecoder`. `classInfo()` walks the object's class and its superclasses once per runtime class and finds the first Foundation class it knows; the object's type in the output is that public class, e.g. `NSString` for `__NSCFString`, `NSTaggedPointerString` or `NSPathStore2`:

| Family                             | Output                                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `NSString`                         | the text, at most `maxItems` UTF-16 code units, only that much copied out                    |
| `NSData`                           | the bytes as hex, at most `maxItems`                                                         |
| `NSNumber`                         | a boolean, a number, or a decimal string for a 64-bit integer beyond 2^53, by its `objCType` |
| `NSArray`, `NSOrderedSet`, `NSSet` | the elements, each decoded by its class, up to `maxItems` and `maxDepth`                     |
| `NSDictionary`                     | an object of the entries, the keys by their `-description`, up to `maxItems` and `maxDepth`  |
| `NSURL`                            | its `absoluteString`                                                                         |
| `NSNull`                           | `null`                                                                                       |
| anything else                      | its `-description`, at most `maxItems` characters                                            |

A value declared as `id` or `instancetype` keeps its class in the output, e.g. `{ type: "NSString", value: "abc" }`; a value declared with a class, e.g. `NSString *`, is just its value. A class object (as opposed to an instance) is output as `{ type: "Class", value: "<name>" }`.

Decoding sends messages to the app's objects, e.g. `-length`, `-count` or `-description`, on the app's thread. They run without frooky's hooks (see [Capture an Event](./README.md#capture-an-event)). `-description` of the app's own classes is the app's code and can do anything. See [Decoders for Objective-C Hooks](../decoders-objc.md).

**Source:**

- [`objcObjectDecoder.ts`](../../frooky/agent/src/ios/objc/decoders/objcObjectDecoder.ts) (`decodeObject()`, `classInfo()`)

## Capture

A recorded call of an Objective-C hook goes through the [common steps](./README.md#capture-an-event). With the Interceptor (`enter` and `leave` in `createCallbacks()`):

1. **On enter:** the `callerFilter` first, then the re-entry guard. The arguments are read from the call's registers: the integer and pointer arguments from Frida's `args`, after `self` and `_cmd`, the `float` and `double` arguments from the FP registers of the CPU context (`collectArgs()`), the same way as for native hooks. Then the stack trace, if the hook needs one, then the `in` arguments are decoded and checked against their `argFilter`. Unlike a native hook, the stack trace is built before decoding.
2. **The original runs** and returns to the Interceptor.
3. **On leave:** a `float` or `double` return value is read from the FP register, any other from Frida's return value. The return value is decoded first, then the `out` arguments, e.g. an `NSError **`, whose pointer was kept from enter.
4. **Event:** `ObjcHookEvent` with `objcClass`, `method` (the selector) and `methodType` (`instance` or `class`), and for an instance method a hash of `self`'s address as `hashCode`, which tells calls on the same object apart.

A method returning `void` without `out` parameters records its event on enter and has no leave callback. A swizzled method goes through the same decoding in `enterSwizzled()` and `leaveSwizzled()`, with the arguments the `NativeCallback` received.

**Sources:**

- [`objcHookManager.ts`](../../frooky/agent/src/ios/objc/hook/objcHookManager.ts) (`createCallbacks()`, `leave()`)
- [`nativeFloatArgs.ts`](../../frooky/agent/src/native/hook/nativeFloatArgs.ts) (`planArgSlots()`, `collectArgs()`, `readFloatArgBits()`)
- [`objcHookEvent.ts`](../../frooky/agent/src/ios/objc/hook/objcHookEvent.ts)

## Stack Traces

An Objective-C hook captures native frames only, with `nativeStackTrace: true`; `javaStackTrace` is ignored. `IosStackTrace` symbolizes the frames, so Objective-C methods show up by their names, e.g. `-[NSURLSession dataTaskWithRequest:] (CFNetwork:0x1a2b3c)`.

- **Interceptor:** the stack is walked from the call's CPU context (`nativeStackFrames()`), after `detectUnsafeContext()`. On `signal-stack` or `low-stack`, the stack trace is skipped with that reason; `linker-busy` and `before-ready` don't occur on iOS (see [Native Hooks: Unsafe Calls](./native.md#unsafe-calls)).
- **Swizzled:** there is no CPU context of the call, so the stack is walked from inside the `NativeCallback` (`swizzledCaller()`), and the frames before the first one in a loaded module (Frida's detour) are dropped. One walk serves all hooks of the call, symbolized once up to the largest `maxStackFrames` of them. There is no check for unsafe calls on this path.

**Sources:**

- [`iosStackTrace.ts`](../../frooky/agent/src/ios/iosStackTrace.ts)
- [`nativeStackTrace.ts`](../../frooky/agent/src/native/nativeStackTrace.ts) (`swizzledCaller()`)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                         | Cached per                                                     | Where                               |
| ------------------------------------------------------------ | -------------------------------------------------------------- | ----------------------------------- |
| Class lookup                                                 | class name and `includeSubclasses`, for all hooks that name it | `ObjcHookManager.resolveHooks()`    |
| Names of the loaded classes, for patterns                    | resolution pass                                                | `ObjcHookManager.resolveHooks()`    |
| Own methods of a class by implementation                     | class, per resolution pass                                     | `ownMethodsByImplementation()`      |
| Index of direct subclasses                                   | number of loaded classes: rebuilt when it changes              | `objcSubclasses.ts`                 |
| Subclasses of a class                                        | class, until the index is rebuilt                              | `objcSubclasses.ts`                 |
| Argument slots, decoders and whether to record on leave      | hook, when it is installed                                     | `ObjcHookManager.createCallbacks()` |
| Family and public name of an object's class                  | runtime class                                                  | `classInfo()`                       |
| Signature, original implementation and callback of a swizzle | method                                                         | `ObjcSwizzler`                      |

**Source:** the files in the `Where` column
